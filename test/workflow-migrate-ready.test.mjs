// The state rename PendingPick -> Ready: the one-time migration, the engine's refusal of old state, the config
// error, and the permission rule. Everything runs on a temporary config home and state directory; the gh client is an
// in-memory fake, so nothing reaches GitHub.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { migrate } from "../workflow/lib/config/commands.mjs";
import { configTargets, formatReady, planReady, readyIsEmpty, stateTargets } from "../workflow/lib/config/migrate-ready.mjs";
import { readRepoBase, writeRepoBase } from "../workflow/lib/config/repo-base.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { validateConfig } from "../workflow/lib/config.mjs";
import { bindAgent, beginTurn, readBinding } from "../workflow/lib/engine/implementers.mjs";
import { acquireLease, releaseLease } from "../workflow/lib/engine/lease.mjs";
import { createRun, newRun, readRun, updateRun } from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { readHealth, tick } from "../workflow/lib/engine/tick.mjs";
import { assertStateMigrated, INCOMPATIBLE_STATE_VERSION, STATE_NEEDS_MIGRATION, STATE_VERSION, upgradeState } from "../workflow/lib/engine/upgrade.mjs";
import { stateVersionWarning } from "../workflow/lib/engine/state/version.mjs";
import { formatEngineStatus, formatStatusSections } from "../workflow/lib/engine/cli.mjs";
import { stateVersionCheck } from "../workflow/lib/preflight.mjs";
import { enqueue } from "../workflow/lib/engine/signals.mjs";
import { requestDecision } from "../workflow/lib/engine/decisions.mjs";
import { readJson, writeJson } from "../workflow/lib/state.mjs";

const OLD = "PendingPick";
const T0 = Date.parse("2026-12-17T10:00:00Z");
const tmp = (t, p = "apm-ready-") => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

// The whole repository: a checkout with the example config, a config home with two profiles, a state directory at
// version 4, and an in-memory GitHub.
function fixture(t) {
  const home = tmp(t);
  const stateHome = tmp(t);
  const root = tmp(t);
  const env = { ...process.env, APM_CONFIG_HOME: home, XDG_STATE_HOME: stateHome };
  fs.mkdirSync(path.join(root, ".github"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), `board:\n  unblockTo: ${OLD}\nlabels:\n  - {name: ${OLD}, group: state, color: "0E8A16", description: "Ready for an agent to pick up"}\n`);
  const store = new ConfigStore({ root, slug: "acme/widgets", env, now: () => T0 });
  fs.mkdirSync(store.profilesDir, { recursive: true });
  fs.writeFileSync(store.profileFile("main"), `# main\nboard:\n  unblockTo: ${OLD}\n`);
  fs.writeFileSync(store.profileFile("quiet"), "dispatch:\n  capacity:\n    implementer: 1\n");
  fs.writeFileSync(path.join(store.dir, "active"), "main\n");
  const dir = store.stateDir;
  fs.mkdirSync(dir, { recursive: true });
  const st = filesState(dir);

  // Records that name the old state, live and finished.
  createRun(dir, newRun({ repo: "acme/widgets", role: "implementer", issue: 7, run: "live1", provider: "claude", model: "sonnet" }, T0), T0);
  updateRun(dir, "live1", { note: `back in ${OLD}` }, T0);
  createRun(dir, newRun({ repo: "acme/widgets", role: "verifier", pr: 9, run: "done1", provider: "claude", model: "sonnet" }, T0), T0);
  updateRun(dir, "done1", { state: "recorded", routed: { at: new Date(T0).toISOString(), next: "none" }, note: `was ${OLD}` }, T0);
  bindAgent(st, 7, { agent: { kind: "paseo", agentId: "ag-7" }, provider: "claude", model: "sonnet" }, "test", T0);
  beginTurn(st, 7, { run: "live1", kind: "implement" }, T0);
  requestDecision(dir, { key: "k1", kind: "stalled", ref: { issue: 7 }, question: `Move #7 to ${OLD}?`, options: [{ id: "a", label: `To ${OLD}`, effect: "retry" }, { id: "b", label: "Hold", effect: "hold" }] }, T0);
  fs.mkdirSync(path.join(dir, "decisions"), { recursive: true });
  writeJson(path.join(dir, "decisions", "d-old.json"), { v: 1, id: "d-old", status: "answered", question: `from ${OLD}`, options: [] });
  enqueue(dir, { key: "sig-open", kind: "ready", text: `${OLD} again`, ref: { issue: 7 } }, T0);
  fs.mkdirSync(path.join(dir, "signals"), { recursive: true });
  writeJson(path.join(dir, "signals", "sig-acked.json"), { key: "sig-acked", kind: "ready", text: `${OLD} once`, ack: { at: "x" } });
  writeJson(path.join(dir, "queue.json"), { items: [{ issue: 8, state: OLD }] });
  fs.mkdirSync(path.join(dir, "events"), { recursive: true });
  const eventFile = path.join(dir, "events", "2026-12-16.jsonl");
  fs.writeFileSync(eventFile, `${JSON.stringify({ at: "2026-12-16T00:00:00Z", kind: "note", text: `${OLD} was the state` })}\n`);
  writeJson(path.join(dir, "state.json"), { v: 4, at: "2026-12-10T00:00:00Z", changes: [] });

  // GitHub: the old label on issue 7 (bound), issue 8, PR 9; an unrelated open issue; a closed issue with the old label.
  const gh = fakeGh({ labels: [{ name: OLD, color: "0E8A16", description: "Ready for an agent to pick up" }, { name: "Blocked", color: "B60205" }], items: [
    { number: 7, state: "open", labels: [OLD], updated_at: "2026-12-17T09:00:00Z" },
    { number: 8, state: "open", labels: [OLD, "Size:S"], updated_at: "2026-12-17T09:00:00Z" },
    { number: 9, state: "open", pull_request: {}, labels: [OLD], updated_at: "2026-12-17T09:00:00Z" },
    { number: 10, state: "open", labels: ["Blocked"], updated_at: "2026-12-17T09:00:00Z" },
    { number: 3, state: "closed", labels: [OLD], updated_at: "2026-12-01T09:00:00Z" },
  ] });
  return { home, root, store, dir, st, gh, eventFile, pause: () => store.addRuntime({ kind: "pause", by: "test" }) };
}

// The slice of makeGh the migration uses, over memory. Every write is recorded in `calls`.
function fakeGh({ labels, items }) {
  const calls = [];
  let tick = 0;
  const fail = { on: null, read: null };
  const prs = [];
  const branches = {};
  const touch = (i) => { tick += 1; i.updated_at = `2026-12-17T12:00:0${tick}Z`; };
  const api = {
    calls,
    fail,
    labels,
    items,
    prs,
    branches,
    openPrs: () => prs,
    list: (p) => {
      if (p.startsWith("repos/{owner}/{repo}/labels")) return labels.map((l) => ({ ...l }));
      const m = /labels=([^&]+)/.exec(p);
      const want = m ? decodeURIComponent(m[1]) : null;
      return items.filter((i) => i.state === "open" && (!want || i.labels.includes(want))).map((i) => ({ number: i.number, updated_at: i.updated_at, ...(i.pull_request ? { pull_request: {} } : {}) }));
    },
    json: (...a) => {
      const ref = /contents\/.*\?ref=(.+)$/.exec(a[1])?.[1];
      if (ref) {
        const text = branches[decodeURIComponent(ref)];
        if (text === undefined) throw new Error("not found");
        return { content: Buffer.from(text).toString("base64") };
      }
      const n = Number(/issues\/(\d+)$/.exec(a[1])?.[1]);
      if (fail.read === n) throw new Error(`gh: read failed on #${n}`);
      const i = items.find((x) => x.number === n);
      return { number: n, labels: i.labels.map((name) => ({ name })), updated_at: i.updated_at };
    },
    gh: (...a) => {
      calls.push(a.join(" "));
      if (a.includes("repos/{owner}/{repo}/labels")) labels.push({ name: a.find((x) => x.startsWith("name=")).slice(5), color: a.find((x) => x.startsWith("color=")).slice(6), description: a.find((x) => x.startsWith("description=")).slice(12) });
    },
    setState: (n, states, to) => {
      if (fail.on === n) throw new Error(`gh: boom on #${n}`);
      const i = items.find((x) => x.number === n);
      calls.push(`setState ${n} ${to}`);
      if (!i.labels.includes(to)) i.labels.push(to);
      i.labels = i.labels.filter((l) => !states.includes(l) || l === to);
      touch(i);
    },
  };
  return api;
}

const snapshot = (dir) => {
  const out = {};
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else out[path.relative(dir, f)] = fs.readFileSync(f, "utf8"); } };
  walk(dir);
  return out;
};
// These tests cover the state rename. The layout step has its own tests (workflow-config-migrate-layout-apply.test.mjs).
const run = (fx, opts = {}) => migrate(fx.store, { stateDir: fx.dir, ghFor: () => fx.gh, layout: false, ...opts });

test("AC-3: a dry run lists every change and writes nothing to GitHub or to disk", (t) => {
  const fx = fixture(t);
  const before = snapshot(fx.dir);
  const homeBefore = snapshot(fx.home);
  const rootBefore = snapshot(fx.root);
  const out = run(fx).out;
  assert.match(out, /would create the label Ready \(color 0E8A16/);
  for (const n of [7, 8]) assert.match(out, new RegExp(`would move issue #${n} from ${OLD} to Ready`));
  assert.match(out, new RegExp(`would move PR #9 from ${OLD} to Ready`));
  assert.doesNotMatch(out, /#3\b|#10\b/);
  assert.match(out, /would rewrite \d+ mention\(s\) in state /);
  assert.match(out, /profile main\.yml \(a backup is kept\)/);
  assert.match(out, /example/);
  assert.match(out, /would upgrade the state directory to version 5 \(now 4\)/);
  assert.deepEqual(snapshot(fx.dir), before);
  assert.deepEqual(snapshot(fx.home), homeBefore);
  assert.deepEqual(snapshot(fx.root), rootBefore);
  assert.deepEqual(fx.gh.calls, []);
});

test("AC-4, AC-5, AC-9: --apply creates the label, moves open items, rewrites live state and config; history stays", (t) => {
  const fx = fixture(t);
  fx.pause();
  const doneRun = readRun(fx.dir, "done1");
  const answered = fs.readFileSync(path.join(fx.dir, "decisions", "d-old.json"), "utf8");
  const acked = fs.readFileSync(path.join(fx.dir, "signals", "sig-acked.json"), "utf8");
  const events = fs.readFileSync(fx.eventFile, "utf8");
  const activeBefore = fs.readFileSync(path.join(fx.store.dir, "active"), "utf8");

  const out = run(fx, { apply: true, by: "alice" }).out;
  assert.match(out, /Next: apm-flow doctor/);

  // GitHub: the label is created from the old one, open items moved, closed and unrelated ones untouched, old label kept.
  assert.deepEqual(fx.gh.labels.map((l) => l.name).sort(), ["Blocked", OLD, "Ready"].sort());
  assert.equal(fx.gh.labels.find((l) => l.name === "Ready").color, "0E8A16");
  assert.equal(fx.gh.labels.find((l) => l.name === "Ready").description, "Ready for an agent to pick up");
  const labelsOf = (n) => fx.gh.items.find((i) => i.number === n).labels;
  assert.deepEqual(labelsOf(7), ["Ready"]);
  assert.deepEqual(labelsOf(8).sort(), ["Ready", "Size:S"]);
  assert.deepEqual(labelsOf(9), ["Ready"]);
  assert.deepEqual(labelsOf(10), ["Blocked"]);
  assert.deepEqual(labelsOf(3), [OLD], "a closed issue keeps the old label");

  // Live state is rewritten; finished runs, answered decisions, acknowledged signals and the event log are not.
  const all = JSON.stringify(snapshot(fx.dir), (k, v) => v);
  assert.equal(readRun(fx.dir, "live1").note, "back in Ready");
  assert.deepEqual(readRun(fx.dir, "done1"), doneRun);
  assert.equal(fs.readFileSync(path.join(fx.dir, "decisions", "d-old.json"), "utf8"), answered);
  assert.equal(fs.readFileSync(path.join(fx.dir, "signals", "sig-acked.json"), "utf8"), acked);
  assert.ok(fs.readFileSync(fx.eventFile, "utf8").startsWith(events), "the event log keeps what it had; the migration only appends");
  assert.deepEqual(readJson(path.join(fx.dir, "queue.json")), { items: [{ issue: 8, state: "Ready" }] });
  assert.equal(stateTargets(fx.dir).length, 0, "no live record names the old state");
  assert.ok(all.includes(OLD), "history still does");
  const open = fs.readdirSync(path.join(fx.dir, "decisions")).map((f) => readJson(path.join(fx.dir, "decisions", f))).filter((d) => d.status === "open");
  assert.equal(open.length, 1);
  assert.match(open[0].question, /to Ready\?/);
  assert.equal(readJson(path.join(fx.dir, "state.json")).v, STATE_VERSION);

  // Config: the example, and each profile with a backup; the active profile is the same one; an untouched profile has none.
  assert.doesNotMatch(fs.readFileSync(path.join(fx.root, ".github", "apm.example.yml"), "utf8"), new RegExp(OLD));
  assert.match(fs.readFileSync(fx.store.profileFile("main"), "utf8"), /unblockTo: Ready/);
  assert.equal(fs.readFileSync(path.join(fx.store.dir, "active"), "utf8"), activeBefore);
  const backups = fs.readdirSync(path.join(fx.store.dir, "backup"));
  assert.equal(backups.length, 1);
  assert.match(backups[0], /^main\.yml\./);
  assert.match(fs.readFileSync(path.join(fx.store.dir, "backup", backups[0]), "utf8"), new RegExp(OLD));
  assert.equal(configTargets(fx.store).length, 0);
});

test("AC-6: a run in flight keeps its id, state and agent, and the label change posts no new turn", (t) => {
  const fx = fixture(t);
  fx.pause();
  const before = readBinding(fx.st, 7);
  run(fx, { apply: true, by: "alice" });
  const after = readBinding(filesState(fx.dir), 7);
  assert.equal(after.agent.agentId, before.agent.agentId);
  assert.equal(after.turn.run, "live1");
  assert.equal(readRun(fx.dir, "live1").state, "queued");
  const at = fx.gh.items.find((i) => i.number === 7).updated_at;
  assert.ok(after.seen.includes(`ready:7@${at}`), "the engine's own key for the new updated_at is already seen");
  assert.equal(readBinding(filesState(fx.dir), 8), null, "an issue with no binding gets none");
});

test("AC-7: a second run changes nothing, and a run after a partial failure completes", (t) => {
  const fx = fixture(t);
  fx.pause();
  fx.gh.fail.on = 8;
  assert.throws(() => run(fx, { apply: true, by: "alice" }), /boom on #8/);
  assert.equal(readJson(path.join(fx.dir, "state.json")).v, 4, "the version is stamped last: a failure leaves the engine refusing");
  assert.deepEqual(fx.gh.items.find((i) => i.number === 7).labels, ["Ready"]);
  assert.deepEqual(fx.gh.items.find((i) => i.number === 8).labels.sort(), [OLD, "Size:S"]);
  assert.equal(fs.existsSync(path.join(fx.dir, "engine.lease")) && readJson(path.join(fx.dir, "engine.lease")), false, "the lease is released after a failure");
  fx.gh.fail.on = null;
  run(fx, { apply: true, by: "alice" });
  assert.deepEqual(fx.gh.items.find((i) => i.number === 8).labels.sort(), ["Ready", "Size:S"]);
  assert.equal(readJson(path.join(fx.dir, "state.json")).v, STATE_VERSION);

  const state = snapshot(fx.dir);
  const home = snapshot(fx.home);
  const calls = fx.gh.calls.length;
  const out = run(fx, { apply: true, by: "alice" }).out;
  assert.match(out, /nothing to migrate for the state rename/);
  assert.equal(fx.gh.calls.length, calls);
  assert.deepEqual(snapshot(fx.dir), state);
  assert.deepEqual(snapshot(fx.home), home);
});

test("AC-8: --apply refuses without a dispatch-wide pause and while another process holds the lease", (t) => {
  const fx = fixture(t);
  const before = snapshot(fx.dir);
  assert.throws(() => run(fx, { apply: true, by: "alice" }), /Pause dispatch first/);
  assert.deepEqual(fx.gh.calls, []);
  assert.deepEqual(snapshot(fx.dir), before);
  // A provider pause is not a dispatch-wide pause.
  fx.store.addRuntime({ kind: "pause", provider: "claude", by: "test" });
  assert.throws(() => run(fx, { apply: true, by: "alice" }), /Pause dispatch first/);
  fx.pause();
  const held = acquireLease(fx.dir, { unmigrated: true });
  assert.ok(held.ok);
  assert.throws(() => run(fx, { apply: true, by: "alice" }), /engine lease is held/);
  assert.deepEqual(fx.gh.calls, []);
  releaseLease(fx.dir, held.lease);
  run(fx, { apply: true, by: "alice" });
  assert.equal(readJson(path.join(fx.dir, "state.json")).v, STATE_VERSION);
});

test("AC-9: with an active profile and no .github/apm.yml, migrate keeps the profile and imports nothing from v1", (t) => {
  const fx = fixture(t);
  fx.pause();
  const profile = fs.readFileSync(fx.store.profileFile("main"), "utf8");
  const dry = run(fx).out;
  assert.doesNotMatch(dry, /local profile default/);
  run(fx, { apply: true, by: "alice" });
  assert.equal(fx.store.active(), "main");
  assert.equal(fx.store.hasProfile("default"), false);
  assert.equal(fs.readFileSync(fx.store.profileFile("main"), "utf8"), profile.replaceAll(OLD, "Ready"));
});

test("AC-11: a tick on version 4 state refuses with the migration's name and starts nothing; fresh state starts at 5", async (t) => {
  const fx = fixture(t);
  const before = snapshot(fx.dir);
  const engine = { dir: fx.dir, config: { repo: "acme/widgets", dispatch: {} }, now: () => T0, host: "h" };
  await assert.rejects(() => tick(engine), (e) => e.code === STATE_NEEDS_MIGRATION && /apm-flow migrate/.test(e.message));
  await assert.rejects(() => tick({ ...engine, dryRun: true }), (e) => e.code === STATE_NEEDS_MIGRATION);
  assert.deepEqual(snapshot(fx.dir), before, "a refused tick writes nothing");
  assert.equal(STATE_VERSION, 5);
  const fresh = tmp(t);
  await tick({ dir: fresh, config: { repo: "acme/widgets", dispatch: {} }, now: () => T0, host: "h" });
  assert.equal(readJson(path.join(fresh, "state.json")).v, 5);
});

test("AC-10: a config that lists the old state is an error that names the migration", () => {
  const base = { maintainers: ["alice"], labels: [{ name: OLD, group: "state", color: "0E8A16", description: "" }, { name: "Blocked", group: "state", color: "B60205", description: "" }], board: { unblockTo: OLD } };
  const { errors } = validateConfig(base);
  assert.ok(errors.some((e) => /^labels\[0\]: .*apm-flow migrate/.test(e)), errors.join("\n"));
  assert.ok(errors.some((e) => /^board\.unblockTo: .*apm-flow migrate/.test(e)), errors.join("\n"));
  assert.ok(!validateConfig({ ...base, labels: [{ name: "Ready", group: "state", color: "0E8A16", description: "" }, { name: "Blocked", group: "state", color: "B60205", description: "" }], board: { unblockTo: "Ready" } }).errors.some((e) => /migrate/.test(e)));
  // A custom label of that name is a repository's own business, not the renamed state.
  assert.ok(!validateConfig({ ...base, board: { unblockTo: "Blocked" }, labels: [{ name: OLD, group: "custom", color: "0E8A16", description: "" }, { name: "Ready", group: "state", color: "0E8A16", description: "" }, { name: "Blocked", group: "state", color: "B60205", description: "" }] }).errors.some((e) => /migrate/.test(e)));
});

test("a repository without GitHub origin skips the label, and the plan says so", (t) => {
  const fx = fixture(t);
  const plan = planReady({ store: fx.store, stateDir: fx.dir, gh: null });
  assert.match(formatReady(plan), /no GitHub origin/);
  assert.equal(readyIsEmpty(plan), false);
});

test("AC-10: the board reports a config that lists the old state as an error that names the migration", async () => {
  const { resolveWorkflow } = await import("../server/workflow.ts");
  const bad = resolveWorkflow(`board:\n  unblockTo: ${OLD}\nlabels:\n  - {name: ${OLD}, group: state, color: "0E8A16"}\n  - {name: Blocked, group: state, color: "B60205"}\n`);
  assert.match(bad.error ?? "", /apm-flow migrate/);
  const good = resolveWorkflow(`board:\n  unblockTo: Ready\nlabels:\n  - {name: Ready, group: state, color: "0E8A16"}\n  - {name: Blocked, group: state, color: "B60205"}\n`);
  assert.equal(good.error, null);
});

test("review 1 and 2: the rename runs first; a v1 file does not block it or change the active profile", (t) => {
  const fx = fixture(t);
  fx.pause();
  fs.rmSync(path.join(fx.store.dir, "active"));
  fs.writeFileSync(path.join(fx.root, ".github", "apm.yml"), "dispatch:\n  capacity:\n    implementer: 2\n");
  // The toy config of this fixture cannot take the v1 import (it lacks maintainers); that failure is reported, and the rename is done.
  assert.throws(() => run(fx, { apply: true, by: "alice" }), /v1 import: not migrated/);
  assert.equal(readJson(path.join(fx.dir, "state.json")).v, STATE_VERSION);
  assert.doesNotMatch(fs.readFileSync(path.join(fx.root, ".github", "apm.example.yml"), "utf8"), new RegExp(OLD));
  assert.deepEqual(fx.gh.items.find((i) => i.number === 7).labels, ["Ready"]);
  // With a profile active, the v1 file stays unread unless asked for.
  const fy = fixture(t);
  fy.pause();
  fs.writeFileSync(path.join(fy.root, ".github", "apm.yml"), "dispatch:\n  capacity:\n    implementer: 2\n");
  const dry = run(fy).out;
  assert.doesNotMatch(dry, /local profile default/);
  run(fy, { apply: true, by: "alice" });
  assert.equal(fy.store.active(), "main");
  assert.equal(fy.store.hasProfile("default"), false);
});

// A state directory of an older version whose live records do not name the old state: only finished runs and the event log do.
function cleanOldState(t, v) {
  const dir = tmp(t);
  createRun(dir, newRun({ repo: "acme/widgets", role: "verifier", pr: 9, run: "done1", provider: "claude", model: "sonnet" }, T0), T0);
  updateRun(dir, "done1", { state: "recorded", routed: { at: new Date(T0).toISOString(), next: "none" }, note: `was ${OLD}` }, T0);
  fs.mkdirSync(path.join(dir, "events"), { recursive: true });
  fs.writeFileSync(path.join(dir, "events", "2026-12-16.jsonl"), `${JSON.stringify({ at: "2026-12-16T00:00:00Z", kind: "note", text: `${OLD} was the state` })}\n`);
  writeJson(path.join(dir, "state.json"), { v, at: "2026-12-01T00:00:00Z", changes: [] });
  return dir;
}

test("AC-1 (#2093): an older state with no live old-state record ticks with a warning that names apm-flow migrate, and stays below 5", async (t) => {
  for (const v of [2, 4]) {
    const dir = cleanOldState(t, v);
    assert.equal(assertStateMigrated(dir), v);
    assert.match(stateVersionWarning(dir), /apm-flow migrate/);
    const res = await tick({ dir, config: { repo: "acme/widgets", dispatch: {} }, now: () => T0, host: "h" });
    assert.match(res.health.stateWarning, /version \d.*apm-flow migrate --apply/, `version ${v}`);
    assert.equal(readHealth(dir).stateWarning, res.health.stateWarning);
    // The older steps ran, but only apm-flow migrate stamps the renamed state's version.
    assert.equal(readJson(path.join(dir, "state.json")).v, 4, `version ${v}`);
    assert.match(formatEngineStatus(dir, [], T0), /State {8}.*apm-flow migrate/);
    const check = stateVersionCheck(dir);
    assert.deepEqual([check.id, check.ok, check.level], ["state.version", false, "warn"]);
    assert.match(check.fix, /apm-flow migrate --apply/);
    // The warning stays tick after tick, and the migration then clears it.
    await tick({ dir, config: { repo: "acme/widgets", dispatch: {} }, now: () => T0 + 60_000, host: "h" });
    assert.equal(readJson(path.join(dir, "state.json")).v, 4);
  }
  // A current state, and a new directory, have no warning.
  const fresh = tmp(t);
  const res = await tick({ dir: fresh, config: { repo: "acme/widgets", dispatch: {} }, now: () => T0, host: "h" });
  assert.equal(res.health.stateWarning, undefined);
  assert.equal(stateVersionCheck(fresh).ok, true);
});

test("AC-1 (#2093): a live record that names the old state refuses; a newer state refuses with the reason and the fix", async (t) => {
  const fx = fixture(t);
  assert.throws(() => assertStateMigrated(fx.dir), (e) => e.code === STATE_NEEDS_MIGRATION && /live record still names the state PendingPick/.test(e.message) && /apm-flow migrate --apply/.test(e.message));
  // One live record is enough, in each place the migration rewrites.
  const dir = cleanOldState(t, 4);
  writeJson(path.join(dir, "queue.json"), { items: [{ issue: 8, state: OLD }] });
  assert.throws(() => assertStateMigrated(dir), (e) => e.code === STATE_NEEDS_MIGRATION);
  fs.rmSync(path.join(dir, "queue.json"));
  assert.equal(assertStateMigrated(dir), 4);
  // Without state.json a live old-state record refuses too.
  const bare = cleanOldState(t, 4);
  fs.rmSync(path.join(bare, "state.json"));
  assert.equal(assertStateMigrated(bare), null);
  writeJson(path.join(bare, "works.json"), { works: [{ state: OLD }] });
  assert.throws(() => assertStateMigrated(bare), (e) => e.code === STATE_NEEDS_MIGRATION);
  const newer = cleanOldState(t, STATE_VERSION + 1);
  await assert.rejects(() => tick({ dir: newer, config: { repo: "acme/widgets", dispatch: {} }, now: () => T0, host: "h" }), (e) => e.code === INCOMPATIBLE_STATE_VERSION && /Install or update apm-flow/.test(e.message));
  assert.equal(stateVersionWarning(newer), null);
});

test("review (#2093): the live-record scan trusts no run index, reads claimed files, and covers a state object and the doctor check", async (t) => {
  // A live run that names the old state, in a day folder that a stale index {} does not list.
  const stale = cleanOldState(t, 4);
  createRun(stale, newRun({ repo: "acme/widgets", role: "implementer", issue: 7, run: "live2", provider: "claude", model: "sonnet" }, T0), T0);
  updateRun(stale, "live2", { note: `back in ${OLD}` }, T0);
  writeJson(path.join(stale, "runs", "active.json"), {});
  assert.throws(() => assertStateMigrated(stale), (e) => e.code === STATE_NEEDS_MIGRATION);
  assert.ok(stateTargets(stale).some((s) => s.file.includes("live2")));
  // A run that a crashed migration left in the claim folder.
  const claimed = cleanOldState(t, 4);
  fs.mkdirSync(path.join(claimed, "runs", "_migrating"), { recursive: true });
  writeJson(path.join(claimed, "runs", "_migrating", "live3.json"), { v: 1, run: "live3", state: "running", note: OLD });
  assert.throws(() => assertStateMigrated(claimed), (e) => e.code === STATE_NEEDS_MIGRATION);
  assert.ok(stateTargets(claimed).some((s) => s.file.includes("_migrating")));
  // upgradeState on a files backend object refuses like a path does, and stamps nothing.
  const bare = cleanOldState(t, 4);
  fs.rmSync(path.join(bare, "state.json"));
  writeJson(path.join(bare, "queue.json"), { items: [{ issue: 8, state: OLD }] });
  assert.throws(() => upgradeState(filesState(bare), { now: T0 }), (e) => e.code === STATE_NEEDS_MIGRATION);
  assert.equal(fs.existsSync(path.join(bare, "state.json")), false);
  // The doctor check reports the gate's refusal as an error with the reason and the fix.
  const refused = stateVersionCheck(bare);
  assert.deepEqual([refused.ok, refused.level], [false, "error"]);
  assert.match(refused.detail, /live record still names/);
  assert.match(refused.fix, /apm-flow migrate --apply/);
  const newer = stateVersionCheck(cleanOldState(t, STATE_VERSION + 1));
  assert.deepEqual([newer.ok, newer.level], [false, "error"]);
  assert.match(newer.fix, /update apm-flow/);
  // apm-flow status carries the state warning of the last tick.
  const older = cleanOldState(t, 4);
  await tick({ dir: older, config: { repo: "acme/widgets", dispatch: {} }, now: () => T0, host: "h" });
  const sections = formatStatusSections({ dir: older, live: [], attention: [], queued: [], pauses: [], stoppedRuns: [], held: [], promotions: [] });
  assert.match(sections.driftText, /State version:\n.*apm-flow migrate --apply/s);
});

test("review 3 and 4: every version below 5, and records without state.json, are refused; the migration runs the older steps", async (t) => {
  for (const v of [1, 3, 4]) {
    const fx = fixture(t);
    writeJson(path.join(fx.dir, "state.json"), { v, at: "2026-12-01T00:00:00Z", changes: [] });
    await assert.rejects(() => tick({ dir: fx.dir, config: { repo: "acme/widgets", dispatch: {} }, now: () => T0, host: "h" }), (e) => e.code === STATE_NEEDS_MIGRATION, `version ${v}`);
  }
  const bare = fixture(t);
  fs.rmSync(path.join(bare.dir, "state.json"));
  await assert.rejects(() => tick({ dir: bare.dir, config: { repo: "acme/widgets", dispatch: {} }, now: () => T0, host: "h" }), (e) => e.code === STATE_NEEDS_MIGRATION);
  // A version 2 directory: a run awaiting approval goes back to queued by the older step, then the version is stamped.
  const old = fixture(t);
  old.pause();
  updateRun(old.dir, "live1", { state: "awaiting_approval" }, T0);
  writeJson(path.join(old.dir, "state.json"), { v: 2, at: "2026-12-01T00:00:00Z", changes: [] });
  run(old, { apply: true, by: "alice" });
  assert.equal(readRun(old.dir, "live1").state, "queued");
  assert.equal(readJson(path.join(old.dir, "state.json")).v, STATE_VERSION);
});

test("review 5 and 6: the key of the new time survives a stop in between, and is recorded only for a binding that had handled the state", (t) => {
  const fx = fixture(t);
  fx.pause();
  bindAgent(fx.st, 8, { agent: { kind: "paseo", agentId: "ag-8" }, provider: "claude", model: "sonnet" }, "test", T0);
  fx.gh.fail.read = 7;
  assert.throws(() => run(fx, { apply: true, by: "alice" }), /read failed on #7/);
  assert.deepEqual(fx.gh.items.find((i) => i.number === 7).labels, ["Ready"], "the label moved before the read failed");
  fx.gh.fail.read = null;
  run(fx, { apply: true, by: "alice" });
  const at = fx.gh.items.find((i) => i.number === 7).updated_at;
  const b7 = readBinding(filesState(fx.dir), 7);
  assert.ok(b7.seen.includes(`ready:7@${at}`));
  assert.ok(!b7.seen.some((k) => k.startsWith("migrate:")), "the marker is gone");
  const b8 = readBinding(filesState(fx.dir), 8);
  assert.ok(!(b8.seen || []).some((k) => k.startsWith("ready:8@") || k.startsWith("migrate:")), "an idle binding that never handled the state gets its turn from the engine");
});

test("review 7: a label that exists with another case blocks the migration with its name", (t) => {
  const fx = fixture(t);
  fx.pause();
  fx.gh.labels.push({ name: "ready", color: "ffffff", description: "" });
  const out = run(fx).out;
  assert.match(out, /blocked: the label "ready" exists: rename it to exactly "Ready"/);
  assert.throws(() => run(fx, { apply: true, by: "alice" }), /rename it to exactly/);
  assert.deepEqual(fx.gh.calls, []);
});

test("review 10: with --all a failed repository gives a non-zero exit and no Next line", (t) => {
  const fx = fixture(t);
  const repoOf = { path: fx.root, slug: "acme/widgets" };
  const r = run(fx, { apply: true, by: "alice", all: true, repos: [repoOf], storeFor: () => fx.store });
  assert.equal(r.exit, 1);
  assert.match(r.out, /failed: .*Pause dispatch first/);
  assert.doesNotMatch(r.out, /Next: apm-flow doctor/);
  fx.pause();
  const ok = run(fx, { apply: true, by: "alice", all: true, repos: [repoOf], storeFor: () => fx.store });
  assert.equal(ok.exit, 0);
});

test("review 11: the dry run names the open PRs whose branch still has the old example file", (t) => {
  const fx = fixture(t);
  fx.gh.prs.push({ number: 21, headRefName: "agent/issue-21", isCrossRepository: false }, { number: 22, headRefName: "agent/issue-22", isCrossRepository: false });
  fx.gh.branches["agent/issue-21"] = `board:\n  unblockTo: ${OLD}\n`;
  fx.gh.branches["agent/issue-22"] = "board:\n  unblockTo: Ready\n";
  const out = run(fx).out;
  assert.match(out, /branch still has the old .*#21 \(agent\/issue-21\)/);
  assert.doesNotMatch(out, /#22/);
});

// A git origin for the fixture's checkout (a local bare repository), with the example file merged on its default branch.
function withOrigin(t, fx) {
  const g = (cwd, ...args) => execFileSync("git", ["-c", "user.name=octocat", "-c", "user.email=octocat@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const origin = tmp(t, "apm-ready-origin-");
  g(origin, "init", "-q", "--bare", "-b", "main");
  g(fx.root, "init", "-q", "-b", "main");
  g(fx.root, "remote", "add", "origin", origin);
  g(fx.root, "add", "-A");
  g(fx.root, "commit", "-qm", "old example");
  g(fx.root, "push", "-q", "origin", "main");
  const old = g(fx.root, "rev-parse", "HEAD");
  writeRepoBase(fx.dir, { branch: "main", sha: old });
  fx.gh.defaultBranch = () => "main";
  return { g, old };
}

test("AC-2, AC-7: after --apply the recorded base is the default branch's tip; a later resume keeps it moving", (t) => {
  const fx = fixture(t);
  const { g, old } = withOrigin(t, fx);
  fx.pause();
  // The renamed example file is merged on the default branch (here: pushed from another clone) after the record was made.
  const other = tmp(t, "apm-ready-other-");
  g(other, "clone", "-q", g(fx.root, "remote", "get-url", "origin"), ".");
  fs.writeFileSync(path.join(other, ".github", "apm.example.yml"), fs.readFileSync(path.join(other, ".github", "apm.example.yml"), "utf8").replaceAll(OLD, "Ready"));
  g(other, "commit", "-qam", "rename");
  g(other, "push", "-q", "origin", "main");
  const tip = g(other, "rev-parse", "HEAD");
  assert.equal(readRepoBase(fx.dir).sha, old);
  const out = run(fx, { apply: true, by: "alice" }).out;
  assert.match(out, new RegExp(`acme/widgets: recorded origin/main@${tip.slice(0, 12)}`));
  assert.deepEqual(readRepoBase(fx.dir), { branch: "main", sha: tip });
});

test("AC-2: without --all, migrate records the base in the primary checkout, not in the invoking worktree", (t) => {
  const fx = fixture(t);
  fx.pause();
  const roots = [];
  run(fx, { apply: true, by: "alice", primary: "/apm-test-primary", ghFor: (r) => { roots.push(r); return fx.gh; } });
  assert.deepEqual(roots, ["/apm-test-primary"]);
});

test("AC-2: a fetch that fails is a warning, and the migration still counts as done", (t) => {
  const fx = fixture(t);
  fx.pause();
  const out = run(fx, { apply: true, by: "alice" }).out;
  assert.match(out, /acme\/widgets: warning: the default branch could not be recorded/);
  assert.match(out, /Next: apm-flow doctor/);
  assert.equal(readRepoBase(fx.dir), null);
});
