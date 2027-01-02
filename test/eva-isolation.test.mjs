// Isolation checks of the Eva experiment permission gate (docs/development.md, "Testing Eva isolation").
// With no grant, a repository shows no experimental activity. With one grant, only one capability of one exact
// repository is open, and a revoked grant stops at once. Every no-grant check has a control case that shows it can fail.
// Temporary homes only: no port, no socket, no network, no real gh and no model call.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { mock } from "node:test";
import { pathToFileURL } from "node:url";
import { main as casesCommand } from "../scripts/eva/cases.mjs";
import { main as intakeCommand } from "../scripts/eva/intake.mjs";
import { main as replayCommand } from "../scripts/eva/replay.mjs";
import { settingsPath, stateDirOf } from "../workflow/lib/config/paths.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { evaCounts } from "../workflow/lib/cli/eva.mjs";
import { deliveryStats } from "../workflow/lib/delivery-stats.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { scheduleStep } from "../workflow/lib/engine/follow-ups.mjs";
import { nonBlockingStep } from "../workflow/lib/engine/non-blocking.mjs";
import { enqueueJobs } from "../workflow/lib/engine/queue.mjs";
import { readQueue, tick } from "../workflow/lib/engine/tick.mjs";
import { EVA_CAPABILITIES, experimentDir, experimentGrant } from "../workflow/lib/eva-gate.mjs";
import { PACKAGE_ROOT } from "./workflow-cli-helper.mjs";
import { attachStore, setup } from "./engine-tick-helper.mjs";
import { REPO, eva, gen, makeState, useEvaTmp } from "./eva-report-helper.mjs";
import { SLUG, cleanInit, fingerprint, load, loadVariant, machine, snapshot, store, upgrade, writeVariant } from "./scans/scenario-helpers.mjs";

useEvaTmp();

const OTHER = "acme/other";
const FORK = "fork-owner/gadgets";
const GRANT = { repos: { [SLUG]: { experiments: { eva: { enabled: true, replay: true } } } } };
const grantOf = (m, capability, slug = SLUG) => experimentGrant({ env: m.env, slug, capability });

// ---- The import graph ------------------------------------------------------------------------------------------

// A module is an experiment module when a folder of its path, or its own name, says "experiment".
const EXPERIMENT = /(^|\/)experiments?(\/|[.-][^/]*$|$)/;
// Entry points that a shipped command or the engine starts. Only static imports count: a lazy `import()` is a
// call at run time, and no grant has been checked before it. bin/cli.mjs loads each command module with a literal
// lib("cli/<name>") call, so each of those modules is an entry of its own. The server host runs the engine in the board.
const CLI_SOURCE = fs.readFileSync(path.join(PACKAGE_ROOT, "bin", "cli.mjs"), "utf8");
const COMMAND_MODULES = [...new Set([...CLI_SOURCE.matchAll(/lib\("(cli\/[\w-]+)"\)/g)].map((m) => `workflow/lib/${m[1]}.mjs`))];
const ENTRIES = ["bin/apm-flow.mjs", "bin/cli.mjs", "workflow/lib/engine/tick.mjs", "workflow/lib/eva-gate.mjs", "server/engine-host.ts", ...COMMAND_MODULES];
const STATIC_IMPORT = /(?:^|\n)\s*(?:import|export)\s+(?:[^;"']*?\sfrom\s*)?["']([^"']+)["']/g;
const SUFFIXES = ["", ".mjs", ".js", ".ts", ".mts", "/index.mjs", "/index.js"];

// Walks the static imports from `entries` under `root`. Returns the set of reached files (root-relative).
function walkImports(root, entries) {
  const seen = new Set();
  const visit = (rel) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const file = path.join(root, rel);
    if (!/\.(mjs|js|ts|mts)$/.test(rel) || !fs.existsSync(file)) return;
    for (const [, spec] of fs.readFileSync(file, "utf8").matchAll(STATIC_IMPORT)) {
      if (!spec.startsWith(".")) continue;
      const base = path.join(path.dirname(rel), spec);
      const hit = SUFFIXES.map((s) => base + s).find((p) => fs.existsSync(path.join(root, p)) && fs.statSync(path.join(root, p)).isFile());
      if (hit) visit(hit);
    }
  };
  for (const e of entries) visit(e);
  return seen;
}

test("no grant: no static import path from the engine and CLI entry points reaches an experiment module", () => {
  const reached = walkImports(PACKAGE_ROOT, ENTRIES);
  // The walk must see the real program: a wrong entry list or a broken pattern would reach almost nothing.
  assert.ok(reached.size > 150, `the walk reached ${reached.size} modules`);
  assert.ok(COMMAND_MODULES.length >= 5 && COMMAND_MODULES.includes("workflow/lib/cli/engine.mjs"), `the command modules are found: ${COMMAND_MODULES.join(", ")}`);
  for (const must of ["workflow/lib/cli/engine.mjs", "workflow/lib/cli/work.mjs", "server/engine-host.ts", "workflow/lib/engine/tick.mjs", "workflow/lib/engine/follow-ups.mjs", "workflow/lib/eva-gate.mjs", "workflow/lib/config/settings.mjs"]) assert.ok(reached.has(must), `${must} is reached`);
  assert.deepEqual([...reached].filter((f) => EXPERIMENT.test(f)), []);
  // The gate itself imports no module of the engine, of the Eva collectors or of an experiment.
  const gate = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow/lib/eva-gate.mjs"), "utf8");
  const gateImports = [...gate.matchAll(STATIC_IMPORT)].map((m) => m[1]);
  assert.deepEqual(gateImports.sort(), ["./config/paths.mjs", "./config/settings.mjs", "node:path"]);
});

test("control: the import walk finds an experiment module that an entry imports, directly or by a chain, and skips a lazy import", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(eva.tmp, "graph-")));
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  put("main.mjs", 'import "./a.mjs";\nexport * from "./b/index.mjs";\nconst later = () => import("./experiments/lazy.mjs");\n');
  put("a.mjs", 'import { x } from "./chain.mjs";\nexport const a = x;\n');
  put("chain.mjs", 'import { replay } from "./experiments/replay.mjs";\nexport const x = replay;\n');
  put("b/index.mjs", "export const b = 1;\n");
  put("experiments/replay.mjs", "export const replay = 1;\n");
  put("experiments/lazy.mjs", "export const lazy = 1;\n");
  const reached = walkImports(root, ["main.mjs"]);
  assert.deepEqual([...reached].filter((f) => EXPERIMENT.test(f)), ["experiments/replay.mjs"]);
  assert.ok(reached.has("b/index.mjs") && reached.has("chain.mjs"));
  // A command module that the main file loads only lazily is an entry of its own, and its static import is found.
  put("cmd/run.mjs", 'import { later } from "../experiments/lazy.mjs";\nexport const run = later;\n');
  assert.deepEqual([...walkImports(root, ["main.mjs", "cmd/run.mjs"])].filter((f) => EXPERIMENT.test(f)).sort(), ["experiments/lazy.mjs", "experiments/replay.mjs"]);
  assert.equal(reached.has("experiments/lazy.mjs"), false, "a lazy import() is not a static edge");
  // The name pattern: a folder, a file and a prefixed file count. A word that only contains the text does not.
  for (const p of ["a/experiments/x.mjs", "experiment.mjs", "lib/experiments.mjs", "lib/experiment-replay.mjs"]) assert.ok(EXPERIMENT.test(p), p);
  for (const p of ["workflow/lib/eva-gate.mjs", "scripts/eva/report.mjs", "workflow/lib/experimental-notes.mjs"]) assert.equal(EXPERIMENT.test(p), false, p);
});

// ---- No grant: the same product ---------------------------------------------------------------------------------

test("no grant: a fresh install and an upgrade give the prompts, policies, schedule and dispatch of the default config", () => {
  const stack = "stack-go";
  const fresh = machine();
  const old = machine();
  const ref = machine();
  try {
    // The upgrade fixture has an old-layout profile with a capacity of 3: the default is built with the same profile.
    const same = { profile: { dispatch: { capacity: { implementer: 3 } } } };
    const base = loadVariant(ref, stack, same);
    const installed = load(cleanInit(fresh, stack));
    const upgraded = load(upgrade(old, stack));
    assert.deepEqual([installed.errors, upgraded.errors], [[], []]);
    // A fresh install has the kit profile; the upgrade keeps its own capacity. Both agree with the default config on
    // everything that this check compares once the machine profile is the same.
    assert.equal(fingerprint(upgraded.config), fingerprint(base), "the upgrade matches the default config");
    assert.equal(fingerprint(installed.config), fingerprint(loadVariant(ref, stack)), "the fresh install matches the default config");
    for (const { config } of [installed, upgraded]) {
      assert.equal("experiments" in config, false);
      assert.equal(JSON.stringify(config).includes("experiments"), false);
      assert.deepEqual(config.schedule.jobs, []);
      assert.equal(config.dispatch.nonBlocking.enabled, false);
    }
    assert.deepEqual(upgraded.config.schedule, base.schedule);
    assert.deepEqual(upgraded.config.dispatch, base.dispatch);
    // Neither path wrote a grant. The fresh install may write settings.yml; it holds no experiments.
    for (const m of [fresh, old]) {
      const text = fs.existsSync(settingsPath(m.env)) ? fs.readFileSync(settingsPath(m.env), "utf8") : "";
      assert.equal(/experiments/.test(text), false);
      for (const c of EVA_CAPABILITIES) assert.equal(grantOf(m, c).allowed, false);
    }
    // Control: the comparison can fail. A guidance, a scheduled job and a capacity each change what it compares.
    assert.notEqual(fingerprint(loadVariant(ref, stack, { repo: { guidance: "Keep answers short." }, ...same })), fingerprint(base));
    assert.notDeepEqual(loadVariant(ref, stack, { ...same, settings: { schedule: { jobs: ["report"] } } }).schedule, base.schedule);
    assert.notDeepEqual(loadVariant(ref, stack, { profile: { dispatch: { capacity: { implementer: 4 } } } }).dispatch, base.dispatch);
  } finally {
    fresh.cleanup();
    old.cleanup();
    ref.cleanup();
  }
});

// ---- No grant: no activity --------------------------------------------------------------------------------------

// A gh that fails the test: a Proxy that logs each call and throws. `refresh` is the one read the tick makes of its
// own snapshot, so it passes through and is counted apart.
function strictGh(refresh) {
  const calls = [];
  let refreshes = 0;
  const handler = {
    get: (_, name) => {
      if (typeof name !== "string") return undefined;
      if (name === "refresh" && refresh) return (...a) => (refreshes++, refresh(...a));
      return () => {
        calls.push(name);
        throw new Error(`gh.${name} was called`);
      };
    },
  };
  return { gh: new Proxy({}, handler), calls, refreshes: () => refreshes };
}
// The files that a clean tick writes in a new state folder (recorded from the engine; a shard name holds a hash). A
// new file that is not in this list, whatever its name, fails the no-grant test. A change to the engine's own
// bookkeeping changes this list in the same PR.
const CLEAN_TICK_FILES = [
  "blocked-seen.json", "card-facts.json", "dispatch-order.json", "engine.json", "events/2026-12-06.jsonl", "hand-blocked-seen.json",
  "line/activity.json", "line/hot.json", "line/shards/<shard>.json", "line/writer.lock", "merge-queue.json", "queue.json", "retention.json",
  "runs/active.json", "stage-seen.json", "state.json", "supervisor.json", "usage-history.json", "usage.json", "watch.json",
].map((f) => `state/${f}`);
const EXPERIMENT_FILE = /(^|\/)(experiments?|eva)(\/|$)/;
const NOTIFY_FILE = /notif|inbox/;
const shardless = (f) => f.replace(/shards\/.*\.json$/, "shards/<shard>.json");
const unexpectedFiles = (a) => a.added.filter((f) => !CLEAN_TICK_FILES.includes(shardless(f)));

// What one run of the engine left behind. Each field is empty with no grant.
// `plant` runs after the steps and stands for the activity that the checks must catch (the control cases).
async function activityOf(t, plant = () => {}) {
  const { dir, mem, engine, built } = setup(t, { issues: [] });
  const store = attachStore(t, engine);
  const sg = strictGh(engine.github.refresh);
  engine.github = new Proxy({}, { get: (_, n) => (typeof n === "string" ? sg.gh[n] : undefined) });
  engine.gh = sg.gh;
  // Two folders: the engine state folder (`state/`) and the whole config and state home of the store (`home/`). The
  // path that experimentDir gives is under the second one, so a write to the real storage path shows up there.
  const home = store.env.APM_CONFIG_HOME;
  const both = () => ({
    ...Object.fromEntries(Object.entries(snapshot(dir)).map(([f, text]) => [`state/${f}`, text])),
    ...Object.fromEntries(Object.entries(snapshot(home)).map(([f, text]) => [`home/${f}`, text])),
  });
  const before = both();
  await tick(engine);
  const steps = [await scheduleStep(engine), await nonBlockingStep(engine)];
  plant({ dir, engine, built, mem, gh: sg.gh });
  const after = both();
  const events = Object.entries(after).filter(([f]) => f.startsWith("state/events/")).flatMap(([, text]) => text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)));
  return {
    steps,
    ghCalls: sg.calls,
    modelStarts: built.length + (await mem.list()).length,
    queue: readQueue(dir),
    decisions: decisions.openDecisions(dir),
    experimentFiles: Object.keys(after).filter((f) => EXPERIMENT_FILE.test(f)),
    notifyFiles: Object.keys(after).filter((f) => NOTIFY_FILE.test(f)),
    eventKinds: [...new Set(events.map((e) => e.kind))],
    added: Object.keys(after).filter((f) => !(f in before)),
    refreshes: sg.refreshes(),
  };
}

test("no grant: one engine tick and the schedule and non-blocking steps start no experiment and add no job, call, decision or notification", async (t) => {
  const fetchGuard = mock.method(globalThis, "fetch", () => {
    throw new Error("the isolation checks must open no network connection");
  });
  t.after(() => fetchGuard.mock.restore());
  const a = await activityOf(t);
  assert.deepEqual(a.steps[0], [], "scheduleStep schedules nothing");
  assert.deepEqual(a.steps[1], { suspendedRuns: [], suspendedBindings: [], resumedRuns: [], clearedRuns: [], clearedBindings: [] });
  assert.deepEqual(unexpectedFiles(a), [], "a tick writes only its own bookkeeping files");
  assert.deepEqual(a.added.map(shardless).sort(), CLEAN_TICK_FILES, "and it writes all of them");
  assert.deepEqual(a.ghCalls, [], "no gh call beyond the tick's own snapshot read");
  assert.equal(a.refreshes >= 1, true, "the tick ran its own snapshot read");
  assert.equal(a.modelStarts, 0, "no model call");
  assert.deepEqual(a.queue, []);
  assert.deepEqual(a.decisions, []);
  assert.deepEqual(a.experimentFiles, []);
  assert.deepEqual(a.notifyFiles, []);
  assert.deepEqual(a.eventKinds, ["upgrade"], "the only event is the state upgrade of a new folder");
  assert.equal(fetchGuard.mock.callCount(), 0);
});

test("control: each no-activity assertion fails when its activity happens", async (t) => {
  const put = (dir, rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  const clean = await activityOf(t);
  assert.deepEqual([clean.experimentFiles, clean.notifyFiles, clean.queue, clean.decisions, clean.ghCalls, clean.modelStarts], [[], [], [], [], [], 0], "the baseline is empty");
  const planted = {
    "an experiment folder in the engine state folder": [({ dir }) => put(dir, "experiments/eva/replay/case.json", "{}\n"), (a) => a.experimentFiles.length === 1],
    // The path that experimentDir gives: under the state directory of the repository, below the state home.
    "a file in the storage path of experimentDir": [({ engine }) => put(stateDirOf(engine.repo, engine.store.env), "experiments/eva/replay/case.json", "{}\n"), (a) => a.experimentFiles.length === 1],
    "a notification file": [({ dir }) => put(dir, "notify/inbox.json", "{}\n"), (a) => a.notifyFiles.length === 1],
    "an experiment event": [({ dir }) => fs.appendFileSync(path.join(dir, "events/2026-12-06.jsonl"), `${JSON.stringify({ at: "2026-12-06T10:00:00.000Z", kind: "experiment.start" })}\n`), (a) => a.eventKinds.includes("experiment.start")],
    "a new state file with an ordinary name": [({ dir }) => put(dir, "replay-cache.json", "{}\n"), (a) => unexpectedFiles(a).includes("state/replay-cache.json") && a.experimentFiles.length === 0 && a.notifyFiles.length === 0],
    "a gh call": [({ gh }) => assert.throws(() => gh.issues(), /gh\.issues was called/), (a) => a.ghCalls.length === 1],
    "a model start": [({ built }) => built.push({ job: "x" }), (a) => a.modelStarts === 1],
    "a queue entry": [({ dir }) => enqueueJobs(dir, [{ role: "planner", issue: 9 }]), (a) => a.queue.length === 1],
    "a decision": [({ dir }) => decisions.requestDecision(dir, { kind: "ask", key: "control", question: "control?", options: [{ id: "A", effect: "a" }, { id: "B", effect: "b" }] }, Date.parse("2026-12-06T10:00:00Z")), (a) => a.decisions.length === 1],
  };
  for (const [name, [plant, seen]] of Object.entries(planted)) assert.ok(seen(await activityOf(t, plant)), `the check sees ${name}`);
});

// ---- No grant: Phase 1 still works -----------------------------------------------------------------------------

test("no grant: the Phase 1 counts, the offline report and Stats still work", async () => {
  const m = machine();
  try {
    for (const c of EVA_CAPABILITIES) assert.equal(grantOf(m, c).allowed, false, `${c} is denied`);
    const empty = makeState({ empty: true });
    const bounds = { since: "2026-12-10T00:00:00Z", until: "2026-12-12T00:00:00Z", previousSince: "2026-12-08T00:00:00Z" };
    const before = snapshot(empty);
    const counts = await evaCounts({ stateDir: empty, repository: REPO, ...bounds, tmp: path.join(eva.tmp, "work") });
    assert.equal(counts.kind, "eva.counts");
    assert.equal(counts.complete, true, counts.reason);
    assert.deepEqual(snapshot(empty), before, "the counts write nothing to the state folder");
    const filled = makeState();
    const report = await gen({ stateDir: filled });
    assert.equal(report.complete, true, report.reason);
    const stats = deliveryStats([], [], { since: Date.parse(bounds.since), until: Date.parse(bounds.until) });
    assert.equal(stats.merged, 0);
    assert.equal(stats.firstPassRate, null);
    // Control: the counts check can fail. A read limit that cuts a filled state folder gives an incomplete result.
    const cut = await evaCounts({ stateDir: filled, repository: REPO, ...bounds, limits: { maxRecords: 1 }, tmp: path.join(eva.tmp, "work2") });
    assert.equal(cut.complete, false);
  } finally {
    m.cleanup();
  }
});

// ---- One grant ---------------------------------------------------------------------------------------------------

test("one grant opens one capability of one exact repository", () => {
  const m = machine();
  try {
    loadVariant(m, "stack-go", { settings: GRANT });
    assert.equal(grantOf(m, "replay").allowed, true);
    for (const other of EVA_CAPABILITIES.filter((c) => c !== "replay")) {
      assert.equal(grantOf(m, other).allowed, false, other);
      assert.throws(() => experimentDir({ env: m.env, slug: SLUG, capability: other }), /refused: .*is not true/, other);
    }
    for (const slug of [OTHER, FORK, "acme/gadgets-fork", "Acme/gadgets"]) {
      assert.equal(grantOf(m, "replay", slug).allowed, false, slug);
      assert.throws(() => experimentDir({ env: m.env, slug, capability: "replay" }), /refused: .*no repos\./, slug);
    }
    // The control: the same check sees an open capability when the grant has it.
    const two = machine();
    loadVariant(two, "stack-go", { settings: { repos: { [SLUG]: { experiments: { eva: { enabled: true, replay: true, rollout: true } } } } } });
    assert.equal(grantOf(two, "rollout").allowed, true);
    two.cleanup();
  } finally {
    m.cleanup();
  }
});

test("experimentDir gives one folder for each repository and capability, throws with no grant and creates nothing", () => {
  const m = machine();
  try {
    const grants = { repos: {
      [SLUG]: { experiments: { eva: { enabled: true, replay: true, rollout: true } } },
      [OTHER]: { experiments: { eva: { enabled: true, replay: true } } },
    } };
    loadVariant(m, "stack-go", { settings: grants });
    const state = path.join(m.env.XDG_STATE_HOME, "apm");
    const a = experimentDir({ env: m.env, slug: SLUG, capability: "replay" });
    const b = experimentDir({ env: m.env, slug: SLUG, capability: "rollout" });
    const c = experimentDir({ env: m.env, slug: OTHER, capability: "replay" });
    assert.equal(a, path.join(state, "acme-gadgets", "experiments", "eva", "replay"));
    assert.equal(b, path.join(state, "acme-gadgets", "experiments", "eva", "rollout"));
    assert.equal(c, path.join(state, "acme-other", "experiments", "eva", "replay"));
    assert.equal(new Set([a, b, c]).size, 3);
    assert.equal(fs.existsSync(state), false, "the call made no folder, not even the state base");
    assert.equal(fs.existsSync(path.dirname(a)), false);
    // No grant: a throw with the gate's reason, and still no folder.
    const refused = () => experimentDir({ env: m.env, slug: SLUG, capability: "strategyTrials" });
    assert.throws(refused, (e) => e.message.includes(grantOf(m, "strategyTrials").reason));
    assert.throws(() => experimentDir({ env: m.env, slug: SLUG, capability: "deleteEverything" }), /not an Eva capability/);
    assert.throws(() => experimentDir({ env: m.env, slug: "../x", capability: "replay" }), /refused/);
    assert.throws(() => experimentDir({ env: m.env, capability: "replay" }), /owner\/repo/);
    // A state folder that exists stays as it is.
    fs.mkdirSync(path.join(state, "acme-gadgets"), { recursive: true });
    const before = snapshot(state);
    experimentDir({ env: m.env, slug: SLUG, capability: "replay" });
    assert.deepEqual(snapshot(state), before);
    assert.equal(fs.existsSync(path.join(state, "acme-gadgets", "experiments")), false);
    // Control: the paths differ for every capability, so the equality checks above can fail.
    assert.notEqual(a, b);
  } finally {
    m.cleanup();
  }
});

// ---- Revocation and conflicting settings -------------------------------------------------------------------------

// The answer of a fresh node process for one capability: the "restart".
function freshProcess(m, slug, capability) {
  const gate = pathToFileURL(path.join(PACKAGE_ROOT, "workflow", "lib", "eva-gate.mjs")).href;
  const code = `import { experimentGrant } from ${JSON.stringify(gate)};\nconsole.log(JSON.stringify(experimentGrant({ slug: ${JSON.stringify(slug)}, capability: ${JSON.stringify(capability)} })));`;
  const env = { PATH: process.env.PATH, APM_CONFIG_HOME: m.env.APM_CONFIG_HOME, XDG_STATE_HOME: m.env.XDG_STATE_HOME, HOME: "/nonexistent" };
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("revocation: the next check denies, and a fresh process still denies", () => {
  const m = machine();
  try {
    loadVariant(m, "stack-go", { settings: GRANT });
    assert.equal(grantOf(m, "replay").allowed, true);
    assert.equal(freshProcess(m, SLUG, "replay").allowed, true, "control: the fresh process sees the grant before the revocation");
    const dir = experimentDir({ env: m.env, slug: SLUG, capability: "replay" });
    fs.writeFileSync(settingsPath(m.env), "profiles: {default: default}\n");
    assert.equal(grantOf(m, "replay").allowed, false);
    assert.throws(() => experimentDir({ env: m.env, slug: SLUG, capability: "replay" }), /refused/);
    const restarted = freshProcess(m, SLUG, "replay");
    assert.equal(restarted.allowed, false);
    assert.match(restarted.reason, /no repos/);
    assert.equal(fs.existsSync(dir), false);
    // Revoking one capability keeps the others as they were.
    fs.writeFileSync(settingsPath(m.env), `profiles: {default: default}\nrepos:\n  ${SLUG}:\n    experiments:\n      eva: {enabled: true, replay: false, rollout: true}\n`);
    assert.equal(freshProcess(m, SLUG, "replay").allowed, false);
    assert.equal(freshProcess(m, SLUG, "rollout").allowed, true);
  } finally {
    m.cleanup();
  }
});

test("conflicting settings: a profile, the repository file and a runtime override cannot change the settings.yml result", () => {
  const node = { experiments: { eva: { enabled: false, replay: false, issueIntake: true, strategyTrials: true, rollout: true } } };
  const results = (m) => EVA_CAPABILITIES.map((c) => grantOf(m, c));
  const alone = machine();
  const clash = machine();
  const open = machine();
  try {
    writeVariant(alone, "stack-go", { settings: GRANT });
    const root = writeVariant(clash, "stack-go", { settings: GRANT, profile: node, repo: node });
    const s = new ConfigStore({ root, slug: SLUG, env: clash.env });
    assert.throws(() => s.addRuntime({ kind: "override", key: "experiments.eva.enabled", value: false, reason: "x", by: "alice" }), /experiments/);
    assert.throws(() => s.addRuntime({ kind: "override", key: "experiments.eva.rollout", value: true, reason: "x", by: "alice" }), /experiments/);
    assert.deepEqual(results(clash), results(alone), "a profile and a repository file that say no or yes change nothing");
    assert.equal(results(clash)[0].allowed, true);
    assert.deepEqual(results(clash).slice(1).map((r) => r.allowed), [false, false, false]);
    // The other way round: no grant in settings.yml, every other place says yes.
    const root2 = writeVariant(open, "stack-go", { profile: { experiments: { eva: { enabled: true, replay: true } } }, repo: { experiments: { eva: { enabled: true, replay: true } } } });
    const s2 = new ConfigStore({ root: root2, slug: SLUG, env: open.env });
    assert.throws(() => s2.addRuntime({ kind: "override", key: "experiments.eva.enabled", value: true, reason: "x", by: "alice" }), /experiments/);
    assert.deepEqual(results(open).map((r) => r.allowed), [false, false, false, false]);
    // Control: loading the config of the clash machine reaches no grant, yet the grant of settings.yml still holds.
    assert.equal("experiments" in load(store(clash, root)).config, false);
    assert.equal(grantOf(clash, "replay").allowed, true);
  } finally {
    alone.cleanup();
    clash.cleanup();
    open.cleanup();
  }
});

// ---- eva:cases: the replay command ------------------------------------------------------------------------------

const casesMain = async (m, argv, over = {}) => {
  const calls = { read: [], store: 0, out: "", err: "" };
  const code = await casesCommand(argv, {
    env: m.env,
    now: Date.parse("2026-12-20T00:00:00Z"),
    readInput: ({ kind }) => {
      calls.read.push(kind);
      return kind === "history" ? [] : kind === "report" ? JSON.stringify({ collectors: [] }) : null;
    },
    importStore: () => {
      calls.store++;
      return import("../scripts/eva/experiments/case-store.mjs");
    },
    out: { write: (s) => (calls.out += s) },
    err: { write: (s) => (calls.err += s) },
    ...over,
  });
  return { code, ...calls };
};

test("eva:cases: the command statically imports only Node built-ins and the gate, and its walk reaches no experiment module", () => {
  const src = fs.readFileSync(path.join(PACKAGE_ROOT, "scripts/eva/cases.mjs"), "utf8");
  assert.deepEqual([...src.matchAll(STATIC_IMPORT)].map((m) => m[1]).sort(), ["../../workflow/lib/eva-gate.mjs", "node:fs", "node:path", "node:url"]);
  const reached = walkImports(PACKAGE_ROOT, ["scripts/eva/cases.mjs"]);
  assert.ok(reached.has("workflow/lib/eva-gate.mjs"), "the walk sees the gate");
  assert.deepEqual([...reached].filter((f) => EXPERIMENT.test(f)), []);
  // The experiment modules load only through import() calls of the command.
  assert.match(src, /import\("\.\/experiments\/case-store\.mjs"\)/);
  // Control: the same walk finds the store when it starts at the store, so a static edge to it would fail the check above.
  assert.deepEqual([...walkImports(PACKAGE_ROOT, ["scripts/eva/experiments/case-store.mjs"])].filter((f) => EXPERIMENT.test(f)).sort(), ["scripts/eva/experiments/case-store.mjs", "scripts/eva/experiments/cases.mjs", "scripts/eva/experiments/sources.mjs"]);
});

test("eva:cases: with no grant, or for an unselected repository, it makes no file, imports no experiment module and reads no input", async () => {
  const none = machine();
  const wrong = machine();
  const off = machine();
  const ok = machine();
  try {
    loadVariant(wrong, "stack-go", { settings: { repos: { [OTHER]: { experiments: { eva: { enabled: true, replay: true } } } } } });
    loadVariant(off, "stack-go", { settings: { repos: { [SLUG]: { experiments: { eva: { enabled: true, replay: false, rollout: true } } } } } });
    loadVariant(ok, "stack-go", { settings: GRANT });
    for (const [name, m] of [["no grant", none], ["a grant for another repository", wrong], ["another capability", off]]) {
      const before = snapshot(m.base);
      for (const argv of [["--repo", SLUG], ["--repo", SLUG, "--prune-only"]]) {
        const r = await casesMain(m, argv);
        assert.equal(r.code, 1, name);
        assert.match(r.err, /eva:cases is off:/, name);
        assert.deepEqual(r.read, [], `${name}: no input read`);
        assert.equal(r.store, 0, `${name}: no experiment module imported`);
      }
      assert.deepEqual(snapshot(m.base), before, `${name}: no file made`);
    }
    // A missing --repo does no I/O either.
    assert.equal((await casesMain(none, [])).code, 1);
    // Control: with the grant the same command reads its input, imports the store and makes the file.
    const before = snapshot(ok.base);
    const r = await casesMain(ok, ["--repo", SLUG]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.read, ["report", "history"]);
    assert.equal(r.store, 1);
    const added = Object.keys(snapshot(ok.base)).filter((f) => !(f in before));
    assert.deepEqual(added.map((f) => path.basename(f)), ["cases.json"]);
    assert.ok(added[0].includes(path.join("experiments", "eva", "replay")));
    // Control: a revoked grant stops the next run at once.
    fs.writeFileSync(settingsPath(ok.env), "profiles: {default: default}\n");
    assert.equal((await casesMain(ok, ["--repo", SLUG])).code, 1);
  } finally {
    for (const m of [none, wrong, off, ok]) m.cleanup();
  }
});

// ---- eva:replay: the replay command ------------------------------------------------------------------------------

test("eva:replay: the command statically imports only Node built-ins and the gate, and its walk reaches no experiment module", () => {
  const src = fs.readFileSync(path.join(PACKAGE_ROOT, "scripts/eva/replay.mjs"), "utf8");
  assert.deepEqual([...src.matchAll(STATIC_IMPORT)].map((m) => m[1]).sort(), ["../../workflow/lib/eva-gate.mjs", "node:child_process", "node:path", "node:url"]);
  const reached = walkImports(PACKAGE_ROOT, ["scripts/eva/replay.mjs"]);
  assert.ok(reached.has("workflow/lib/eva-gate.mjs"), "the walk sees the gate");
  assert.deepEqual([...reached].filter((f) => EXPERIMENT.test(f)), []);
  // The experiment modules load only through import() calls of the command.
  for (const mod of ["case-store", "replay", "replay-limits"]) assert.ok(src.includes(`import("./experiments/${mod}.mjs")`), mod);
  // The config of the source checkout loads only through import() too, after the gate.
  for (const mod of ["../../workflow/lib/config.mjs", "../../shared/config-schema.mjs"]) assert.ok(src.includes(`import("${mod}")`), mod);
  assert.equal(reached.has("workflow/lib/config.mjs"), false, "no static path to the config loader");
  // Control: the same walk finds the library when it starts there, so a static edge to it would fail the check above.
  assert.ok([...walkImports(PACKAGE_ROOT, ["scripts/eva/experiments/replay-limits.mjs"])].some((f) => EXPERIMENT.test(f)));
});

const replayMain = async (m, argv) => {
  const calls = { load: 0, spawn: 0, probe: 0, out: "", err: "" };
  const code = await replayCommand(argv, {
    env: m.env,
    clock: () => Date.parse("2026-12-20T00:00:00Z"),
    load: async () => {
      calls.load++;
      const [store, replay, limits] = await Promise.all([import("../scripts/eva/experiments/case-store.mjs"), import("../scripts/eva/experiments/replay.mjs"), import("../scripts/eva/experiments/replay-limits.mjs")]);
      return { store, replay, limits };
    },
    spawn: () => {
      calls.spawn++;
      throw new Error("no process may start");
    },
    probe: () => (calls.probe++, false),
    out: { write: (s) => (calls.out += s) },
    err: { write: (s) => (calls.err += s) },
  });
  return { code, ...calls };
};

test("eva:replay: with no grant, or for an unselected repository, it reads no case, loads no experiment module, starts no process and makes no file", async () => {
  const none = machine();
  const wrong = machine();
  const off = machine();
  const ok = machine();
  try {
    loadVariant(wrong, "stack-go", { settings: { repos: { [OTHER]: { experiments: { eva: { enabled: true, replay: true } } } } } });
    loadVariant(off, "stack-go", { settings: { repos: { [SLUG]: { experiments: { eva: { enabled: true, replay: false, rollout: true } } } } } });
    loadVariant(ok, "stack-go", { settings: GRANT });
    for (const [name, m] of [["no grant", none], ["a grant for another repository", wrong], ["another capability", off]]) {
      const before = snapshot(m.base);
      for (const argv of [["--repo", SLUG], ["--repo", SLUG, "--prune-only"]]) {
        const r = await replayMain(m, argv);
        assert.equal(r.code, 1, name);
        assert.match(r.err, /eva:replay is off:/, name);
        assert.equal(r.load, 0, `${name}: no experiment module imported`);
        assert.equal(r.spawn, 0, `${name}: no process started`);
        assert.equal(r.probe, 0, `${name}: the engine state is not probed`);
      }
      assert.deepEqual(snapshot(m.base), before, `${name}: no file made`);
    }
    assert.equal((await replayMain(none, [])).code, 1, "a missing --repo does no I/O either");
    // Control: with the grant the same command loads the modules. A prune of an empty folder leaves no file.
    const before = snapshot(ok.base);
    const pruned = await replayMain(ok, ["--repo", SLUG, "--prune-only"]);
    assert.equal(pruned.code, 0, pruned.err);
    assert.equal(pruned.load, 1);
    assert.deepEqual(snapshot(ok.base), before);
    const run = await replayMain(ok, ["--repo", SLUG]);
    assert.equal(run.code, 0, run.err);
    assert.match(run.out, /no cases in the store/);
    assert.equal(run.load, 1);
    // Control: a revoked grant stops the next run at once.
    fs.writeFileSync(settingsPath(ok.env), "profiles: {default: default}\n");
    assert.equal((await replayMain(ok, ["--repo", SLUG])).code, 1);
  } finally {
    for (const m of [none, wrong, off, ok]) m.cleanup();
  }
});

// ---- eva:intake: the intake command ------------------------------------------------------------------------------

test("eva:intake: the command statically imports only Node built-ins and the gate, and its walk reaches no experiment module", () => {
  const src = fs.readFileSync(path.join(PACKAGE_ROOT, "scripts/eva/intake.mjs"), "utf8");
  assert.deepEqual([...src.matchAll(STATIC_IMPORT)].map((m) => m[1]).sort(), ["../../workflow/lib/eva-gate.mjs", "node:child_process", "node:fs", "node:path", "node:url"]);
  const reached = walkImports(PACKAGE_ROOT, ["scripts/eva/intake.mjs"]);
  assert.ok(reached.has("workflow/lib/eva-gate.mjs"), "the walk sees the gate");
  assert.deepEqual([...reached].filter((f) => EXPERIMENT.test(f)), []);
  // The experiment modules and the supervisor mode module load only through import() calls of the command.
  for (const mod of ["intake-journal", "intake-limits", "case-store", "replay", "intake", "intake-publish"]) assert.ok(src.includes(`import("./experiments/${mod}.mjs")`), mod);
  assert.ok(src.includes('import("../../workflow/lib/supervisor-mode.mjs")'));
  // Control: the same walk finds the library when it starts there, so a static edge to it would fail the check above.
  assert.ok([...walkImports(PACKAGE_ROOT, ["scripts/eva/experiments/intake-limits.mjs"])].some((f) => EXPERIMENT.test(f)));
});

const INTAKE_GRANT = { repos: { [SLUG]: { experiments: { eva: { enabled: true, replay: true, issueIntake: true } } } } };

const intakeMain = async (m, argv) => {
  const calls = { load: 0, read: 0, out: "", err: "" };
  const code = await intakeCommand(argv, {
    env: m.env,
    clock: () => Date.parse("2026-12-20T00:00:00Z"),
    revision: () => "a".repeat(40),
    readFile: () => (calls.read++, JSON.stringify({ collectors: [{ id: "proposals", result: { v: 2, kind: "eva.proposals", repository: SLUG, proposals: [] } }] })),
    load: async () => {
      calls.load++;
      const [journal, limits, store, replay, check, mode] = await Promise.all([
        import("../scripts/eva/experiments/intake-journal.mjs"),
        import("../scripts/eva/experiments/intake-limits.mjs"),
        import("../scripts/eva/experiments/case-store.mjs"),
        import("../scripts/eva/experiments/replay.mjs"),
        import("../scripts/eva/experiments/intake.mjs"),
        import("../workflow/lib/supervisor-mode.mjs"),
      ]);
      return { journal, limits, store, replay, check, mode };
    },
    out: { write: (s) => (calls.out += s) },
    err: { write: (s) => (calls.err += s) },
  });
  return { code, ...calls };
};

test("eva:intake: with no grant, another repository, another capability or no replay grant, it reads no input, loads no experiment module and makes no file", async () => {
  const none = machine();
  const wrong = machine();
  const off = machine();
  const noReplay = machine();
  const ok = machine();
  try {
    loadVariant(wrong, "stack-go", { settings: { repos: { [OTHER]: { experiments: { eva: { enabled: true, replay: true, issueIntake: true } } } } } });
    loadVariant(off, "stack-go", { settings: { repos: { [SLUG]: { experiments: { eva: { enabled: true, replay: true, issueIntake: false, rollout: true } } } } } });
    loadVariant(noReplay, "stack-go", { settings: { repos: { [SLUG]: { experiments: { eva: { enabled: true, replay: false, issueIntake: true } } } } } });
    loadVariant(ok, "stack-go", { settings: INTAKE_GRANT });
    for (const [name, m] of [["no grant", none], ["a grant for another repository", wrong], ["another capability", off], ["no replay grant", noReplay]]) {
      const before = snapshot(m.base);
      for (const argv of [["--repo", SLUG], ["--repo", SLUG, "--prune-only"]]) {
        const r = await intakeMain(m, argv);
        assert.equal(r.code, 1, name);
        assert.match(r.err, /eva:intake is off:/, name);
        assert.equal(r.load, 0, `${name}: no experiment module imported`);
        assert.equal(r.read, 0, `${name}: no input read`);
      }
      assert.deepEqual(snapshot(m.base), before, `${name}: no file made`);
    }
    assert.equal((await intakeMain(none, [])).code, 1, "a missing --repo does no I/O either");
    // Control: with both grants the same command loads the modules. A prune of an empty folder leaves no file.
    const before = snapshot(ok.base);
    const pruned = await intakeMain(ok, ["--repo", SLUG, "--prune-only"]);
    assert.equal(pruned.code, 0, pruned.err);
    assert.equal(pruned.load, 1);
    assert.deepEqual(snapshot(ok.base), before);
    const run = await intakeMain(ok, ["--repo", SLUG]);
    assert.equal(run.code, 0, run.err);
    assert.match(run.out, /published 0 simulated issue\(s\) of 0 candidate/);
    assert.equal(run.load, 1);
    assert.ok(run.read > 0);
    // Control: a revoked grant stops the next run at once.
    fs.writeFileSync(settingsPath(ok.env), "profiles: {default: default}\n");
    assert.equal((await intakeMain(ok, ["--repo", SLUG])).code, 1);
  } finally {
    for (const m of [none, wrong, off, noReplay, ok]) m.cleanup();
  }
});

test("eva:intake --live: with no grant, or another repository or capability, it makes no gh call, loads no module, reads no label and makes no file", async () => {
  const none = machine();
  const wrong = machine();
  const noReplay = machine();
  try {
    loadVariant(wrong, "stack-go", { settings: { repos: { [OTHER]: { experiments: { eva: { enabled: true, replay: true, issueIntake: true } } } } } });
    loadVariant(noReplay, "stack-go", { settings: { repos: { [SLUG]: { experiments: { eva: { enabled: true, replay: false, issueIntake: true } } } } } });
    for (const [name, m] of [["no grant", none], ["a grant for another repository", wrong], ["no replay grant", noReplay]]) {
      const before = snapshot(m.base);
      const spy = { gh: 0, loadLive: 0, labels: 0, load: 0, read: 0, err: "" };
      const code = await intakeCommand(["--repo", SLUG, "--live"], {
        env: m.env,
        gh: async () => (spy.gh++, ""),
        loadLive: async () => (spy.loadLive++, {}),
        labels: async () => (spy.labels++, { priority: "Priority:P3", triage: "Triage" }),
        load: async () => (spy.load++, {}),
        readFile: () => (spy.read++, "{}"),
        err: { write: (s) => (spy.err += s) },
      });
      assert.equal(code, 1, name);
      assert.match(spy.err, /eva:intake is off:/, name);
      assert.deepEqual({ ...spy, err: "" }, { gh: 0, loadLive: 0, labels: 0, load: 0, read: 0, err: "" }, `${name}: no effect at all`);
      assert.deepEqual(snapshot(m.base), before, `${name}: no file made`);
    }
  } finally {
    for (const m of [none, wrong, noReplay]) m.cleanup();
  }
});
