// Upgrade on restart (docs/architecture-v3 section 18): loading the config removes the keys v3 dropped from the local
// profiles, and the first v3 tick upgrades the state directory once; the supervisor's watch reports what changed.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { ConfigStore, validateProfile } from "../workflow/lib/config/store.mjs";
import { upgradeProfiles } from "../workflow/lib/config/upgrade.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { readBinding } from "../workflow/lib/engine/implementers.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { appendEvent, readEvents, readJson, writeJson } from "../workflow/lib/engine/store.mjs";
import { upgradeState, STATE_VERSION } from "../workflow/lib/engine/upgrade.mjs";
import { computeWatch } from "../workflow/lib/engine/watch.mjs";
import { filesState, stateOf, INCOMPATIBLE_STATE_VERSION } from "../workflow/lib/engine/state/index.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { exportState, formatDecisions, formatEngineStatus } from "../workflow/lib/engine/cli.mjs";
import * as signals from "../workflow/lib/engine/signals.mjs";
import { bindAgent, beginTurn } from "../workflow/lib/engine/implementers.mjs";
import { requestWork, readWorks } from "../workflow/lib/engine/work.mjs";

const T0 = Date.parse("2026-12-10T10:00:00Z");

function tmp(t, prefix = "apm-upgrade-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const V2_PROFILE = `dispatch:
  roles:
    implementer: claude
    lander: claude
  capacity:
    implementer: 1
    lander: 1
providers:
  claude:
    roles:
      verifier: light
      lander: light
quota:
  handoffAfter: 2h
permissions:
  agentCreation:
    requireApprovalFor: all
  rules:
    planner: &a1
      - match: command ls *
        decision: allow
    verifier: *a1
    lander: *a1
`;

test("loading the config removes the keys v3 dropped from the local profiles, with a backup and an event", (t) => {
  const dir = tmp(t);
  const env = { APM_CONFIG_HOME: path.join(dir, "config"), XDG_STATE_HOME: path.join(dir, "state") };
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env, now: () => T0 });
  fs.mkdirSync(path.dirname(store.machineProfileFile("old")), { recursive: true });
  fs.mkdirSync(store.dir, { recursive: true });
  fs.writeFileSync(path.join(env.APM_CONFIG_HOME, "settings.yml"), "profiles: {default: old}\n");
  fs.writeFileSync(store.machineProfileFile("old"), V2_PROFILE);
  fs.writeFileSync(store.permissionsFile, "grants:\n  - id: grant-a\n    role: lander\n    pattern: git merge *\n    by: alice\n  - id: grant-b\n    role: implementer\n    pattern: npm test\n    by: alice\n");
  assert.ok(validateProfile(YAML.parse(V2_PROFILE), "old").errors.length > 0);

  const out = upgradeProfiles(store, T0);
  const raw = YAML.parse(fs.readFileSync(store.machineProfileFile("old"), "utf8"));
  assert.deepEqual(validateProfile(raw, "old"), { errors: [], warnings: [] });
  assert.equal(raw.dispatch.roles.implementer, "claude");
  assert.deepEqual(raw.permissions.rules.verifier, [{ match: "command ls *", decision: "allow" }]);
  assert.deepEqual(out.find((r) => r.file === store.machineProfileFile("old")).removed.sort(), [
    "dispatch.capacity.lander", "dispatch.roles.lander", "permissions.agentCreation", "permissions.rules.lander", "providers.claude.roles.lander", "quota.handoffAfter",
  ]);
  assert.deepEqual(store.grants({ includeExpired: true }).map((g) => g.id), ["grant-b"]);
  assert.ok(fs.readdirSync(path.dirname(store.machineProfileFile("old"))).some((f) => f.startsWith("old.yml.bak-")), "a backup stays next to the profile");
  const events = readEvents(store.stateDir);
  assert.equal(events.filter((e) => e.type === "profile.upgrade").length, 2);

  // Idempotent: a clean profile is left alone.
  assert.deepEqual(upgradeProfiles(store, T0 + 1), []);
});

test("the first v3 tick binds a suspended implementer run, cancels unrouted lander runs and clears v2 leftovers, once", (t) => {
  const dir = tmp(t);
  const at = new Date(T0 - 86_400_000).toISOString();
  const mk = (id, fields) => runs.createRun(dir, { ...runs.newRun({ repo: "acme/widgets", provider: "claude", model: "sonnet", run: id, ...fields }, T0 - 86_400_000), ...fields.patch }, T0);
  mk("impl1", {
    role: "implementer", issue: 154,
    patch: {
      state: "suspended", thinking: "medium", worktreeKey: "issue-154", cwd: "/wt/agent-issue-154",
      backend: { kind: "paseo", agentId: "ag-154", cwd: "/wt/agent-issue-154" },
      suspension: { pool: "claude", retryAt: T0, failures: 4, autoResume: true, substate: "paused: profile-mismatch", profileMismatch: true, decisionId: "d-88" },
      queueReason: { substate: "paused: profile-mismatch", kind: "quota", pool: "claude" },
    },
  });
  // A routed lander run is history; an unrouted one is closed (cancelled when unfinished). newRun refuses the removed
  // role: write them raw.
  for (const [id, state, routed] of [["land1", "no_report", { at, next: "none" }], ["land2", "reported", null], ["land3", "lost", null]]) {
    writeJson(path.join(dir, "runs", `${id}.json`), { ...runs.newRun({ role: "verifier", run: id, pr: 260 }, T0 - 86_400_000), role: "lander", phase: "land", state, ...(routed ? { routed } : {}) });
  }
  fs.mkdirSync(path.join(dir, "decisions"), { recursive: true });
  writeJson(path.join(dir, "decisions", "d-88.json"), { v: 1, id: "d-88", seq: 88, kind: "profile-mismatch", status: "open", ref: { issue: 154 }, options: [] });
  writeJson(path.join(dir, "merge-lock.json"), { pr: 260, at });
  appendEvent(dir, { type: "profile.upgrade", file: "/p/muse-only.yml", removed: ["dispatch.roles.lander"] }, T0);

  const changes = upgradeState(dir, { now: T0 });
  const b = readBinding(filesState(dir), 154);
  assert.equal(b.agent.agentId, "ag-154");
  assert.equal(b.provider, "claude");
  assert.equal(b.worktree, "/wt/agent-issue-154");
  assert.equal(b.turn.run, "impl1");
  assert.equal(b.since, new Date(T0 - 86_400_000).toISOString());
  const impl = runs.readRun(dir, "impl1");
  assert.equal(impl.state, "suspended", "the run waits in place and resumes on quota");
  assert.equal(impl.suspension.profileMismatch, undefined);
  assert.equal(impl.suspension.pool, "claude");
  assert.deepEqual(runs.readRun(dir, "land1").routed, { at, next: "none" });
  assert.equal(runs.readRun(dir, "land2").state, "cancelled");
  assert.equal(runs.readRun(dir, "land3").state, "lost");
  assert.equal(runs.readRun(dir, "land3").routed.by, "upgrade");
  assert.equal(decisions.readDecision(dir, "d-88").status, "dismissed");
  assert.equal(fs.existsSync(path.join(dir, "merge-lock.json")), false);
  assert.equal(readJson(path.join(dir, "state.json")).v, STATE_VERSION);
  assert.ok(changes.some((c) => c.includes("muse-only.yml: removed dispatch.roles.lander")));

  // The supervisor's watch carries the report for a day.
  const facts = computeWatch({ dir, state: filesState(dir), config: { dispatch: {} }, now: () => T0 }, null, T0).filter((f) => f.kind === "upgraded");
  assert.equal(facts.length, 1);
  assert.match(facts[0].text, /bound #154 to run impl1/);

  // Once: a second tick changes nothing.
  assert.equal(upgradeState(dir, { now: T0 + 1 }), null);
});

test("a fresh state directory upgrades silently", (t) => {
  const dir = tmp(t);
  assert.deepEqual(upgradeState(dir, { now: T0 }), []);
  assert.deepEqual(computeWatch({ dir, state: filesState(dir), config: { dispatch: {} }, now: () => T0 }, null, T0).filter((f) => f.kind === "upgraded"), []);
});

function snapshotTree(root) {
  const out = {};
  const walk = (cur) => {
    if (!fs.existsSync(cur)) return;
    for (const e of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, e.name);
      const rel = path.relative(root, full);
      if (e.isDirectory()) {
        out[rel] = "<dir>";
        walk(full);
      } else {
        out[rel] = fs.readFileSync(full);
      }
    }
  };
  walk(root);
  return out;
}

function assertUpgradeError(err, { dir, recorded, supported }) {
  assert.equal(err?.code, INCOMPATIBLE_STATE_VERSION);
  assert.equal(err?.recorded, recorded);
  assert.equal(err?.supported, supported);
  assert.ok(err.message.includes(dir), "error names the state directory");
  const text = err.message.replace(dir, " ");
  assert.match(text, new RegExp(`version ${recorded}`));
  assert.match(text, new RegExp(`version ${supported}`));
  assert.match(text, /install or update apm-flow/i);
  assert.match(text, /restart the engine/i);
  assert.doesNotMatch(text, /delete|rm -rf|wipe/i);
}

test("AC-1: a tick on day-partitioned state stamps STATE_VERSION once, and a second tick changes nothing", async (t) => {
  const dir = tmp(t);
  runs.createRun(dir, runs.newRun({ repo: "acme/widgets", role: "implementer", issue: 10, run: "r1" }, T0), T0);
  const engine = { dir, config: { repo: "acme/widgets", dispatch: {} }, now: () => T0, host: "test-host" };
  const r1 = await tick(engine);
  assert.ok(Array.isArray(r1.upgraded), "first tick runs upgrade once");
  const v1 = fs.readFileSync(path.join(dir, "state.json"), "utf8");
  assert.equal(JSON.parse(v1).v, STATE_VERSION);
  assert.equal(readEvents(dir).filter((e) => e.kind === "upgrade").length, 1);

  const r2 = await tick({ ...engine, now: () => T0 + 1000 });
  assert.equal(r2.upgraded, null);
  assert.equal(fs.readFileSync(path.join(dir, "state.json"), "utf8"), v1);
  assert.equal(readEvents(dir).filter((e) => e.kind === "upgrade").length, 1);
});

test("AC-2: simulated old reader fails closed before reading or writing, leaving state byte-for-byte unchanged", async (t) => {
  const dir = tmp(t, "apm-upgrade-wIPE-");
  runs.createRun(dir, runs.newRun({ repo: "acme/widgets", role: "implementer", issue: 42, run: "r42" }, T0), T0);
  decisions.requestDecision(dir, { key: "stall:42", kind: "stalled", ref: { issue: 42 }, question: "stuck", options: [{ id: "retry", label: "Retry", effect: "retry" }, { id: "hold", label: "Hold", effect: "hold" }] }, T0);
  upgradeState(dir, { now: T0 });
  const before = snapshotTree(dir);

  assert.throws(() => filesState(dir, { maxVersion: STATE_VERSION - 1 }), (err) => {
    assertUpgradeError(err, { dir, recorded: STATE_VERSION, supported: STATE_VERSION - 1 });
    return true;
  });
  assert.throws(() => stateOf(dir, { maxVersion: STATE_VERSION - 1 }), (err) => {
    assertUpgradeError(err, { dir, recorded: STATE_VERSION, supported: STATE_VERSION - 1 });
    return true;
  });
  await assert.rejects(
    () => tick({ dir, maxStateVersion: STATE_VERSION - 1, config: { repo: "acme/widgets", dispatch: {} }, now: () => T0 + 1000, host: "old-host" }),
    (err) => {
      assertUpgradeError(err, { dir, recorded: STATE_VERSION, supported: STATE_VERSION - 1 });
      return true;
    },
  );
  assert.deepEqual(snapshotTree(dir), before, "state directory is byte-for-byte unchanged (no lease, migration, health write, or prune)");
});

test("AC-3: both flat state and v3 day-partitioned state upgrade in place preserving runs, bindings, asks, signals, and decisions", (t) => {
  // 1. Older flat state (top-level runs/<run>.json and events.jsonl, no state.json)
  const flatDir = tmp(t);
  const flatRun = {
    ...runs.newRun({ repo: "acme/widgets", role: "implementer", issue: 71, run: "flat1", provider: "claude", model: "sonnet" }, T0),
    state: "waiting",
    waitReason: "permission",
    backend: { kind: "paseo", agentId: "ag-71" },
    asks: { "perm-1": { subject: "git push", rule: "default", at: new Date(T0).toISOString() } },
  };
  fs.mkdirSync(path.join(flatDir, "runs"), { recursive: true });
  writeJson(path.join(flatDir, "runs", "flat1.json"), flatRun);
  fs.writeFileSync(path.join(flatDir, "events.jsonl"), `${JSON.stringify({ at: new Date(T0).toISOString(), kind: "run", run: "flat1" })}\n`);
  signals.enqueue(flatDir, { key: "sig-71", kind: "ready", text: "go", ref: { issue: 71 } }, T0);
  const flatDec = decisions.requestDecision(flatDir, { key: "stall:71", kind: "stalled", ref: { issue: 71 }, question: "check", options: [{ id: "retry", label: "Retry", effect: "retry" }, { id: "hold", label: "Hold", effect: "hold" }] }, T0);

  upgradeState(flatDir, { now: T0 + 1000, migrated: true });
  assert.equal(readJson(path.join(flatDir, "state.json")).v, STATE_VERSION);
  assert.ok(readJson(path.join(flatDir, "runs", "active.json")).flat1, "flat live run is indexed in runs/active.json");
  assert.equal(runs.readRun(flatDir, "flat1").asks["perm-1"].subject, "git push");
  assert.equal(readBinding(filesState(flatDir), 71).agent.agentId, "ag-71");
  assert.equal(signals.pendingSignals(flatDir).length, 1);
  assert.equal(decisions.readDecision(flatDir, flatDec.decision.id).status, "open");

  // 2. Version 3 day-partitioned state
  const v3Dir = tmp(t);
  const v3Run = {
    ...runs.newRun({ repo: "acme/widgets", role: "implementer", issue: 72, run: "v3run", provider: "claude", model: "sonnet" }, T0),
    state: "waiting",
    waitReason: "permission",
    backend: { kind: "paseo", agentId: "ag-72" },
    asks: { "perm-2": { subject: "npm publish", rule: "default", at: new Date(T0).toISOString() } },
  };
  runs.createRun(v3Dir, v3Run, T0);
  bindAgent(filesState(v3Dir), 72, { agent: { kind: "paseo", agentId: "ag-72" }, provider: "claude", model: "sonnet" }, "test", T0);
  beginTurn(filesState(v3Dir), 72, { run: "v3run", kind: "implement" }, T0);
  signals.enqueue(v3Dir, { key: "sig-72", kind: "ready", text: "go", ref: { issue: 72 } }, T0);
  const v3Dec = decisions.requestDecision(v3Dir, { key: "stall:72", kind: "stalled", ref: { issue: 72 }, question: "check", options: [{ id: "retry", label: "Retry", effect: "retry" }, { id: "hold", label: "Hold", effect: "hold" }] }, T0);
  writeJson(path.join(v3Dir, "state.json"), { v: 3, at: new Date(T0).toISOString(), changes: [] });

  upgradeState(v3Dir, { now: T0 + 1000, migrated: true });
  assert.equal(readJson(path.join(v3Dir, "state.json")).v, STATE_VERSION);
  assert.ok(readJson(path.join(v3Dir, "runs", "active.json")).v3run, "v3 live run stays in runs/active.json");
  assert.equal(runs.readRun(v3Dir, "v3run").asks["perm-2"].subject, "npm publish");
  assert.equal(readBinding(filesState(v3Dir), 72).agent.agentId, "ag-72");
  assert.equal(signals.pendingSignals(v3Dir).length, 1);
  assert.equal(decisions.readDecision(v3Dir, v3Dec.decision.id).status, "open");
});

test("AC-4: state directory at a future version refuses tick, upgrade, cached stateOf, and CLI reads (rollback fails closed)", async (t) => {
  const dir = tmp(t, "apm-upgrade-wIPE-");
  // Populate cache first at current version, then simulate a newer process bumping state.json.
  stateOf(dir);
  const future = STATE_VERSION + 1;
  writeJson(path.join(dir, "state.json"), { v: future, at: new Date(T0).toISOString(), changes: [] });
  const before = snapshotTree(dir);

  const check = (err) => {
    assertUpgradeError(err, { dir, recorded: future, supported: STATE_VERSION });
    return true;
  };
  assert.throws(() => stateOf(dir), check);
  assert.throws(() => upgradeState(dir, { now: T0 }), check);
  assert.throws(() => exportState(dir), check);
  assert.throws(() => formatEngineStatus(dir, [], T0), check);
  assert.throws(() => runs.listRuns(dir), check);
  assert.throws(() => formatDecisions(dir), check);
  await assert.rejects(() => tick({ dir, config: { repo: "acme/widgets", dispatch: {} }, now: () => T0, host: "rollback-host" }), check);
  assert.deepEqual(snapshotTree(dir), before, "rollback leaves future state untouched");
});

test("AC-5: concurrent ticks on an older state produce one upgrade and no lost or duplicated run or event", async (t) => {
  const dir = tmp(t);
  fs.mkdirSync(path.join(dir, "runs"), { recursive: true });
  writeJson(path.join(dir, "runs", "c1.json"), runs.newRun({ repo: "acme/widgets", role: "implementer", issue: 80, run: "c1" }, T0));
  fs.writeFileSync(path.join(dir, "events.jsonl"), `${JSON.stringify({ at: new Date(T0).toISOString(), kind: "run", run: "c1" })}\n`);
  // No state.json and no record of the old state name: a directory the first tick upgrades. A version below 5 is refused instead (workflow-migrate-ready test).

  const mkEngine = (host) => ({ dir, config: { repo: "acme/widgets", dispatch: {} }, now: () => T0 + 1000, host });
  const [a, b] = await Promise.all([tick(mkEngine("h1")), tick(mkEngine("h2"))]);
  const upgradedCount = [a, b].filter((r) => Array.isArray(r.upgraded)).length;
  assert.equal(upgradedCount, 1);
  assert.equal(readJson(path.join(dir, "state.json")).v, STATE_VERSION);
  assert.equal(readEvents(dir).filter((e) => e.kind === "upgrade").length, 1);
  assert.equal(runs.listRuns(dir).filter((r) => r.run === "c1").length, 1);
  assert.equal(readEvents(dir).filter((e) => e.kind === "run" && e.run === "c1").length, 1);
});

test("AC-6: after restart, compatible engine keeps live run, re-reads pending permission from backend, and preserves pauses", async (t) => {
  const dir = tmp(t);
  const runRec = {
    ...runs.newRun({ repo: "acme/widgets", role: "implementer", issue: 90, run: "r90", provider: "claude", model: "sonnet" }, T0),
    state: "running",
    backend: { kind: "paseo", agentId: "ag-90" },
    cwd: "/wt/agent-issue-90",
  };
  runs.createRun(dir, runRec, T0);
  requestWork(filesState(dir), { kind: "pause", issue: 91, reason: "manual hold", by: "alice" }, T0);

  // Fake backend that still lists the live agent with a pending permission request.
  const backend = {
    kind: "paseo",
    list: async () => [{
      handle: { agentId: "ag-90" },
      status: "waiting",
      labels: { "apm.repo": "acme/widgets", "apm.run": "r90" },
      pendingPermissions: 1,
      requests: [{ id: "req-90", tool: "Bash", input: { command: "rm -rf /tmp/x" } }],
    }],
    respondToPermission: async () => {},
  };

  // Fresh compatible engine after restart.
  const store = {
    runtime: () => [{ id: "p-manual", kind: "pause", provider: "claude", reason: "manual pause" }],
    grants: () => [],
    pruneGrants: () => [],
  };
  const engine = {
    dir,
    state: filesState(dir, { store, now: () => T0 + 5000 }),
    store,
    config: { repo: "acme/widgets", dispatch: { providers: ["claude"] }, permissions: { rules: {} } },
    backends: { paseo: backend },
    now: () => T0 + 5000,
    host: "compat-host",
  };
  await tick(engine);

  const after = runs.readRun(dir, "r90");
  assert.equal(after.state, "waiting");
  assert.equal(after.waitReason, "permission");
  assert.ok(after.asks["req-90"], "pending permission re-read from backend");
  assert.equal(readWorks(filesState(dir)).length, 1, "work pause record preserved");
  assert.equal(readWorks(filesState(dir))[0].issue, 91);
  assert.equal(store.runtime().length, 1, "manual pause preserved");
});
