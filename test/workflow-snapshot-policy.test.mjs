// The snapshot refresh policy: the decision and the record with a fake clock, the engine's reuse of the cached
// snapshot with a fake gh, the status text, and the age the board and orphans readers accept. No network.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { heartbeatStale, snapshotReadMaxAgeMs } from "../shared/snapshot-age.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { cliEngine, formatEngineStatus } from "../workflow/lib/engine/cli.mjs";
import { snapshotProblem } from "../workflow/lib/orphans.mjs";
import { decide, fixedRecord, formatPolicy, isActive, modeFromEnv, readActivity, settle } from "../workflow/lib/engine/snapshot-policy.mjs";
import { liveRunSet } from "../workflow/lib/engine/panel.mjs";
import { createRun, newRun } from "../workflow/lib/engine/runs.mjs";
import { engineStale, readHealth, tick } from "../workflow/lib/engine/tick.mjs";
import { stateOf } from "../workflow/lib/engine/state/index.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const T0 = Date.parse("2026-12-06T10:00:00Z");
const config = (engine = {}) => ({ ...base, engine: { ...base.engine, ...engine } });

test("decide: verified deliveries: active 600 s, idle starts at 600 s and takes the cap; a lower cap applies from the first interval", () => {
  assert.deepEqual(decide({ mode: "webhook", active: true, config: config() }), { mode: "webhook", reason: "active", maxAgeSec: 600, stepSec: 600 });
  assert.deepEqual(decide({ mode: "webhook", active: false, config: config() }), { mode: "webhook", reason: "idle", maxAgeSec: 600, stepSec: 600 });
  const prev = { v: 1, mode: "webhook", stepSec: 2400 };
  assert.equal(decide({ mode: "webhook", active: false, prev, config: config() }).maxAgeSec, 2400);
  assert.equal(decide({ mode: "webhook", active: false, prev, config: config({ snapshotIdleWebhookMaxSeconds: 1800 }) }).maxAgeSec, 1800, "the cap clamps the step");
  assert.equal(decide({ mode: "webhook", active: false, config: config({ snapshotIdleWebhookMaxSeconds: 300 }) }).maxAgeSec, 300, "a cap under 600 applies from the start");
  assert.equal(decide({ mode: "webhook", active: true, config: config({ snapshotIdleWebhookMaxSeconds: 300 }) }).maxAgeSec, 300, "and to active ticks");
});

test("decide: no verified deliveries: active ticks read every time, idle starts at the tick interval and stops at the cap", () => {
  assert.deepEqual(decide({ mode: "no-webhook", active: true, config: config(), intervalSeconds: 30 }), { mode: "no-webhook", reason: "active", maxAgeSec: 0, stepSec: 30 });
  assert.deepEqual(decide({ mode: "no-webhook", active: false, config: config(), intervalSeconds: 30 }), { mode: "no-webhook", reason: "idle", maxAgeSec: 30, stepSec: 30 });
  const prev = { v: 1, mode: "no-webhook", stepSec: 480 };
  assert.equal(decide({ mode: "no-webhook", active: false, prev, config: config({ snapshotIdleNoWebhookMaxSeconds: 120 }) }).maxAgeSec, 120);
  assert.equal(decide({ mode: "no-webhook", active: false, prev, config: config(), intervalSeconds: 30 }).maxAgeSec, 480);
});

test("decide: a forced tick reads now; a record of another mode, version or shape restarts the back-off; a config without the keys uses the defaults", () => {
  assert.deepEqual(decide({ mode: "forced", active: false, config: config() }), { mode: "forced", reason: "forced", maxAgeSec: 0, stepSec: null });
  const idle = (prev) => decide({ mode: "webhook", active: false, prev, config: config() }).maxAgeSec;
  assert.equal(idle({ v: 1, mode: "no-webhook", stepSec: 3000 }), 600, "a change of mode");
  assert.equal(idle({ v: 2, mode: "webhook", stepSec: 3000 }), 600, "an unknown version");
  assert.equal(idle({ v: 1, mode: "webhook", stepSec: "x" }), 600, "an unreadable step");
  assert.equal(idle(null), 600, "no record");
  assert.equal(decide({ mode: "webhook", active: false, prev: { v: 1, mode: "webhook", stepSec: 99999 }, config: {} }).maxAgeSec, 3600, "the default cap");
  assert.equal(decide({ mode: "no-webhook", active: false, prev: { v: 1, mode: "no-webhook", stepSec: 99999 }, config: {} }).maxAgeSec, 600);
});

// Ticks of an idle repository with a fake clock: the decision, a read only when the cached snapshot is older than the limit, then the record.
function idleRun({ mode, config: cfg = config(), intervalSeconds = 30, ticks, outcomeAt = () => null, activeAt = () => false }) {
  let prev = null;
  let snapshotAt = null;
  const reads = [];
  const limits = [];
  for (let i = 0; i < ticks; i++) {
    const now = T0 + i * intervalSeconds * 1000;
    const decision = decide({ mode, active: activeAt(i), prev, config: cfg, intervalSeconds });
    const stale = snapshotAt === null || decision.maxAgeSec === 0 || now - snapshotAt > decision.maxAgeSec * 1000;
    const outcome = !stale ? "cache" : snapshotAt === null ? "cold" : outcomeAt(i) ?? "refreshed";
    if (stale) { snapshotAt = now; reads.push(i); }
    limits.push(decision.maxAgeSec);
    prev = settle({ decision, outcome, activeAfter: activeAt(i), config: cfg, intervalSeconds, now });
  }
  return { reads, limits, prev };
}

test("back-off with verified deliveries: 600, 1200, 2400, 3600 s, then it stays at 3600 s", () => {
  const { reads, limits } = idleRun({ mode: "webhook", ticks: 400 });
  const gaps = reads.slice(1).map((r, i) => (r - reads[i]) * 30);
  assert.deepEqual(gaps.slice(0, 5), [630, 1230, 2430, 3630, 3630], "each gap is the limit plus the tick that notices it");
  assert.equal(Math.max(...limits), 3600);
});

test("back-off without deliveries: the tick interval doubles to the default 600 s cap; a lower setting stops earlier", () => {
  assert.equal(Math.max(...idleRun({ mode: "no-webhook", ticks: 100 }).limits), 600);
  assert.equal(Math.max(...idleRun({ mode: "no-webhook", ticks: 100, config: config({ snapshotIdleNoWebhookMaxSeconds: 120 }) }).limits), 120);
  assert.equal(Math.max(...idleRun({ mode: "no-webhook", ticks: 100, intervalSeconds: 60, config: config({ snapshotIdleNoWebhookMaxSeconds: 30 }) }).limits), 30);
});

test("the step doubles only after a successful routine idle refresh: cache hits, failures and rate limits keep it", () => {
  const decision = decide({ mode: "webhook", active: false, prev: { v: 1, mode: "webhook", stepSec: 1200 }, config: config() });
  const after = (outcome, extra = {}) => settle({ decision, outcome, config: config(), now: T0, ...extra }).stepSec;
  assert.equal(after("refreshed"), 2400);
  assert.equal(after("cache"), 1200);
  assert.equal(after("failed"), 1200);
  assert.equal(after("rate-limited"), 1200);
  assert.equal(after("refreshed", { activeAfter: true }), 600, "work that started in the tick resets it");
  assert.equal(after("refreshed", { reset: true }), 600, "a reconcile read inside the tick resets it");
  const forced = settle({ decision: decide({ mode: "forced", active: false, config: config() }), outcome: "refreshed", config: config(), now: T0 });
  assert.equal(forced.stepSec, null, "a forced refresh clears it");
  assert.equal(decide({ mode: "webhook", active: false, prev: forced, config: config() }).maxAgeSec, 600, "the tick after a forced one starts again");
  assert.equal(settle({ decision: { ...decision, stepSec: 3600 }, outcome: "refreshed", config: config(), now: T0 }).stepSec, 3600, "the cap holds");
});

test("activity resets the back-off at once and idle starts it again; a delivery burst is one forced read", () => {
  const active = (i) => i >= 100 && i < 103;
  const { limits } = idleRun({ mode: "webhook", ticks: 260, activeAt: active });
  assert.ok(limits[99] > 600, "the back-off had grown before the activity");
  assert.deepEqual(limits.slice(100, 103), [600, 600, 600], "active ticks use 600 s");
  assert.equal(limits[103], 600, "and the first idle tick after them starts again");
});

test("a delivery burst: the host runs one forced tick, so one read, and the next tick starts the back-off again", () => {
  const { reads } = idleRun({ mode: "webhook", ticks: 100, outcomeAt: () => null });
  assert.deepEqual(reads.slice(0, 1), [0]);
  const forcedTick = settle({ decision: decide({ mode: "forced", active: false, config: config() }), outcome: "refreshed", config: config(), now: T0 });
  assert.deepEqual([forcedTick.mode, forcedTick.stepSec], ["forced", null]);
  assert.equal(decide({ mode: "webhook", active: false, prev: forcedTick, config: config() }).maxAgeSec, 600);
});

test("a loss of webhook health changes the mode: the no-webhook cap applies at once and the back-off restarts", () => {
  let prev = { v: 1, mode: "webhook", reason: "idle", maxAgeSec: 3600, stepSec: 3600 };
  const d = decide({ mode: "no-webhook", active: false, prev, config: config(), intervalSeconds: 30 });
  assert.equal(d.maxAgeSec, 30);
  prev = settle({ decision: d, outcome: "refreshed", config: config(), intervalSeconds: 30, now: T0 });
  assert.equal(prev.stepSec, 60);
  const back = decide({ mode: "webhook", active: false, prev, config: config() });
  assert.equal(back.maxAgeSec, 600, "and back again: a new start");
});

test("activity sources: a live run, a queued job, a refused turn, a merge queue PR, a wait and an open decision each count", () => {
  const dirs = [];
  const fresh = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "apm-policy-")); dirs.push(d); return d; };
  try {
    const none = fresh();
    assert.equal(isActive(readActivity(none)), false);
    const run = fresh();
    createRun(run, newRun({ repo: "acme/widgets", issue: 1, role: "planner", run: "r1" }, T0), T0);
    assert.deepEqual(readActivity(run), { runs: 1, queued: 0, mergeQueue: 0, waits: 0, decisions: 0 }, "a live run");
    const queued = fresh();
    stateOf(queued).queue.set({ v: 1, jobs: [{ key: "k", job: { role: "planner", issue: 2 }, at: new Date(T0).toISOString(), reasons: [] }] });
    assert.equal(readActivity(queued).queued, 1, "a queued job");
    const merge = fresh();
    stateOf(merge).doc("merge-queue").set({ v: 2, prs: [{ pr: 5, stage: "next" }], holds: [] });
    assert.equal(readActivity(merge).mergeQueue, 1, "a merge queue PR");
    const wait = fresh();
    const v = newRun({ repo: "acme/widgets", issue: 1, pr: 3, role: "verifier", run: "v1" }, T0);
    createRun(wait, { ...v, state: "failed", wait: { signal: "pr-merged", target: 3, since: new Date(T0).toISOString(), by: "verifier" } }, T0);
    assert.equal(readActivity(wait).waits, 1, "a recorded wait");
    const refused = fresh();
    stateOf(refused).bindings.set(7, { v: 1, issue: 7, inbox: [{ kind: "revise" }], refusal: { kind: "revise", reasons: ["no free slot"], selfClearing: true, at: new Date(T0).toISOString() } });
    assert.deepEqual(readActivity(refused), { runs: 0, queued: 1, mergeQueue: 0, waits: 0, decisions: 0 }, "a refused turn only");
    const decision = fresh();
    stateOf(decision).decisions.put({ id: "d-1", seq: 1, status: "open", kind: "ask", question: "q", options: [] });
    assert.deepEqual(readActivity(decision), { runs: 0, queued: 0, mergeQueue: 0, waits: 0, decisions: 1 }, "an open decision only");
  } finally {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("formatPolicy: the limit and the reason; unknown records show nothing", () => {
  assert.equal(formatPolicy({ v: 1, mode: "webhook", reason: "idle", maxAgeSec: 3600 }), "limit 60m (idle back-off, webhook)");
  assert.equal(formatPolicy({ v: 1, mode: "webhook", reason: "active", maxAgeSec: 600 }), "limit 10m (active, webhook)");
  assert.equal(formatPolicy({ v: 1, mode: "no-webhook", reason: "idle", maxAgeSec: 90 }), "limit 90s (idle back-off, no webhook)");
  assert.equal(formatPolicy({ v: 1, mode: "no-webhook", reason: "active", maxAgeSec: 0 }), "read every tick (active, no webhook)");
  assert.equal(formatPolicy({ v: 1, mode: "forced", reason: "forced", maxAgeSec: 0 }), "forced refresh");
  assert.equal(formatPolicy(fixedRecord({ maxAgeMs: 600_000, now: T0 })), "limit 10m (fixed by --snapshot-max-age)");
  assert.equal(formatPolicy(fixedRecord({ maxAgeMs: 0, now: T0 })), "read every tick");
  assert.equal(formatPolicy(undefined), "");
  assert.equal(formatPolicy({ v: 9 }), "");
});

test("modeFromEnv: only the three modes count", () => {
  assert.equal(modeFromEnv({ APM_SNAPSHOT_MODE: "webhook" }), "webhook");
  assert.equal(modeFromEnv({ APM_SNAPSHOT_MODE: "forced" }), "forced");
  assert.equal(modeFromEnv({ APM_SNAPSHOT_MODE: "no-webhook" }), "no-webhook");
  assert.equal(modeFromEnv({ APM_SNAPSHOT_MODE: "always" }), null);
  assert.equal(modeFromEnv({}), null);
});

// A fake gh that answers the snapshot query and counts the reads.
function fakeGh() {
  const reads = [];
  const gh = (...args) => {
    assert.equal(args[0], "api", "only the snapshot query");
    reads.push(args);
    return JSON.stringify({ data: { rateLimit: { limit: 5000, remaining: 4970, cost: 1 }, repository: { defaultBranchRef: { name: "main", target: { oid: "b".repeat(40) } }, issues: { pageInfo: { hasNextPage: false }, nodes: [] }, pullRequests: { pageInfo: { hasNextPage: false }, nodes: [] } } } });
  };
  return { gh: { gh }, reads };
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-policy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the engine: idle ticks of a webhook repository reuse the snapshot, and the record shows the limit and the reason", async (t) => {
  const dir = tmpDir(t);
  const g = fakeGh();
  let clock = T0;
  const run = async (mode, opts = {}) => {
    const engine = cliEngine({ ...config(), root: dir }, g.gh, dir, { refresh: true, snapshotMode: mode, now: () => clock, ...opts });
    const r = await tick(engine);
    clock += 30_000;
    return r;
  };
  await run("webhook");
  assert.equal(g.reads.length, 1, "the first tick reads");
  assert.equal(readHealth(dir).snapshotPolicy.reason, "idle");
  await run("webhook");
  await run("webhook");
  assert.equal(g.reads.length, 1, "idle ticks inside the limit read nothing");
  assert.equal(readHealth(dir).snapshotPolicy.maxAgeSec, 600);
  clock = T0 + 601_000;
  await run("webhook");
  assert.equal(g.reads.length, 2, "past the limit the tick reads");
  assert.equal(readHealth(dir).snapshotPolicy.stepSec, 1200, "and the step doubled");
  await run("forced");
  assert.equal(g.reads.length, 3, "a forced tick reads");
  assert.equal(readHealth(dir).snapshotPolicy.stepSec, null);
  const text = formatEngineStatus(dir, [], clock);
  assert.match(text, /Snapshot .*forced refresh/);
  await run("no-webhook");
  assert.equal(readHealth(dir).snapshotPolicy.mode, "no-webhook");
  assert.match(formatEngineStatus(dir, [], clock), /Snapshot .*idle back-off, no webhook/);
});

test("the engine: activity makes the tick read in no-webhook mode and resets the step", async (t) => {
  const dir = tmpDir(t);
  const g = fakeGh();
  let clock = T0;
  const run = async (mode) => {
    const engine = cliEngine({ ...config(), root: dir }, g.gh, dir, { refresh: true, snapshotMode: mode, now: () => clock });
    await tick(engine);
    clock += 30_000;
  };
  await run("no-webhook");
  await run("no-webhook");
  await run("no-webhook");
  const idleReads = g.reads.length;
  assert.ok(idleReads < 3, "idle ticks read less than every tick");
  createRun(dir, newRun({ repo: "acme/widgets", issue: 9, role: "planner", run: "live1" }, clock), clock);
  await run("no-webhook");
  await run("no-webhook");
  assert.equal(g.reads.length, idleReads + 2, "a live run: every tick reads");
  assert.equal(readHealth(dir).snapshotPolicy.reason, "active");
});

test("the engine: a hand-run tick and an older host keep the flags; the mode overrides --snapshot-max-age", async (t) => {
  const dir = tmpDir(t);
  const g = fakeGh();
  let clock = T0;
  const run = async (opts) => {
    const engine = cliEngine({ ...config(), root: dir }, g.gh, dir, { refresh: true, now: () => clock, ...opts });
    await tick(engine);
    clock += 30_000;
  };
  await run({ snapshotMaxAgeMs: 120_000 });
  await run({ snapshotMaxAgeMs: 120_000 });
  assert.equal(g.reads.length, 1, "--snapshot-max-age reuses the cache as before");
  assert.deepEqual([readHealth(dir).snapshotPolicy.reason, readHealth(dir).snapshotPolicy.maxAgeSec], ["fixed", 120]);
  await run({});
  assert.equal(g.reads.length, 2, "no flag: read every tick");
  assert.equal(readHealth(dir).snapshotPolicy.reason, "fresh");
  await run({ snapshotMaxAgeMs: 600_000, snapshotMode: "forced" });
  assert.equal(g.reads.length, 3, "the mode wins over the flag an older CLI would use");
  await run({ refresh: false });
  assert.equal(g.reads.length, 3, "--no-refresh reads nothing");
  assert.equal(readHealth(dir).snapshotPolicy, undefined, "and records no policy");
});

test("the engine: a rate-limited tick does not advance the step; a failed read neither", async (t) => {
  const dir = tmpDir(t);
  let clock = T0;
  let fail = null;
  const g = fakeGh();
  const gh = { gh: (...a) => { if (fail) throw Object.assign(new Error(fail), { stderr: fail }); return g.gh.gh(...a); } };
  const run = async () => {
    const engine = cliEngine({ ...config(), root: dir }, gh, dir, { refresh: true, snapshotMode: "no-webhook", now: () => clock });
    const r = await tick(engine);
    clock += 30_000;
    return r;
  };
  await run();
  const before = readHealth(dir).snapshotPolicy.stepSec;
  clock += 60_000;
  fail = "HTTP 500 boom";
  await run();
  assert.equal(readHealth(dir).snapshotPolicy.stepSec, before, "a failed read");
  fail = "API rate limit exceeded";
  clock += 60_000;
  await run();
  assert.equal(readHealth(dir).snapshotPolicy.stepSec, before, "a rate-limited read");
  await run();
  assert.equal(readHealth(dir).snapshotPolicy.stepSec, before, "inside the back-off window");
});

test("two repositories keep their own record", async (t) => {
  const a = tmpDir(t);
  const b = tmpDir(t);
  const g = fakeGh();
  let clock = T0;
  const run = (dir, mode) => tick(cliEngine({ ...config(), root: dir }, g.gh, dir, { refresh: true, snapshotMode: mode, now: () => clock }));
  await run(a, "webhook");
  await run(b, "no-webhook");
  clock += 30_000;
  await run(a, "webhook");
  await run(b, "no-webhook");
  assert.equal(readHealth(a).snapshotPolicy.mode, "webhook");
  assert.equal(readHealth(b).snapshotPolicy.mode, "no-webhook");
  assert.equal(readHealth(a).snapshotPolicy.stepSec, 600, "a starts at 600 s");
  assert.equal(readHealth(b).snapshotPolicy.stepSec, 30, "b starts at the tick interval");
});

const health = (extra = {}) => ({ lastTick: new Date(T0).toISOString(), intervalSeconds: 30, snapshotPolicy: { v: 1, mode: "webhook", reason: "idle", maxAgeSec: 3600 }, ...extra });

test("readers: a live engine's limit plus one tick spacing, else the reader's own floor", () => {
  const floor = 15 * 60_000;
  assert.equal(snapshotReadMaxAgeMs(health(), T0 + 1000, floor), 3630_000);
  assert.equal(snapshotReadMaxAgeMs(health({ minTickGapSeconds: 90 }), T0 + 1000, floor), 3690_000, "the minimum gap counts as the spacing");
  assert.equal(snapshotReadMaxAgeMs(health({ snapshotPolicy: undefined }), T0, floor), floor, "an old engine.json");
  assert.equal(snapshotReadMaxAgeMs(health({ snapshotPolicy: { v: 1, maxAgeSec: null } }), T0, floor), floor);
  assert.equal(snapshotReadMaxAgeMs(health({ snapshotPolicy: { v: 1, maxAgeSec: 0 } }), T0, floor), floor, "read every tick");
  assert.equal(snapshotReadMaxAgeMs(health(), T0 + 91_000, floor), floor, "a stale heartbeat");
  assert.equal(snapshotReadMaxAgeMs(null, T0, floor), floor);
  assert.equal(snapshotReadMaxAgeMs(health({ snapshotPolicy: { v: 1, maxAgeSec: 60 } }), T0, floor), floor, "never below the floor");
});

test("the heartbeat rule is the engine's own", () => {
  for (const h of [null, {}, health(), health({ minTickGapSeconds: 90 }), health({ intervalSeconds: 5 })]) {
    for (const dt of [0, 89_000, 91_000, 271_000, 1_000_000]) assert.equal(heartbeatStale(h, T0 + dt), engineStale(h, T0 + dt));
  }
});

test("the panel's card facts: a 40-minute-old file counts while the live engine's limit holds, else the 15-minute limit", (t) => {
  const dir = tmpDir(t);
  const s = stateOf(dir);
  s.doc("card-facts").set({ v: 1, at: new Date(T0).toISOString(), runs: [{ run: "f1", role: "planner", state: "done", times: { updated: new Date(T0).toISOString() } }] });
  const now = T0 + 40 * 60_000;
  const ids = () => liveRunSet(s, now).map((r) => r.run);
  assert.deepEqual(ids(), [], "no engine record");
  s.health.set(health({ lastTick: new Date(now - 10_000).toISOString() }));
  assert.deepEqual(ids(), ["f1"], "a live engine with a 1 h limit");
  s.health.set(health({ lastTick: new Date(now - 20 * 60_000).toISOString() }));
  assert.deepEqual(ids(), [], "a stale engine");
});

test("orphans: the 10-minute limit stays with a live engine that backs off, because a removal cannot be undone", (t) => {
  const dir = tmpDir(t);
  const snapshot = { v: 1, repo: "acme/widgets", at: new Date(T0).toISOString(), defaultBranch: "main", issues: [], prs: [] };
  const s = stateOf(dir);
  s.snapshot.set(snapshot);
  const at = (ms) => T0 + ms;
  assert.equal(snapshotProblem(dir, at(9 * 60_000)), null);
  assert.match(snapshotProblem(dir, at(11 * 60_000)), /11 minutes old/, "no engine record");
  s.health.set(health({ lastTick: new Date(at(40 * 60_000)).toISOString() }));
  assert.match(snapshotProblem(dir, at(40 * 60_000 + 1000)) ?? "", /minutes old/, "a live engine with a 1 h limit");
});

test("a fixed record of a hand-run tick gives the readers no extended limit", () => {
  const floor = 15 * 60_000;
  const fixed = health({ snapshotPolicy: fixedRecord({ maxAgeMs: 3600_000, now: T0 }) });
  assert.equal(snapshotReadMaxAgeMs(fixed, T0 + 1000, floor), floor);
  assert.equal(snapshotReadMaxAgeMs(health({ snapshotPolicy: { v: 1, mode: "forced", reason: "forced", maxAgeSec: 3600 } }), T0 + 1000, floor), floor);
  assert.equal(snapshotReadMaxAgeMs(health({ snapshotPolicy: { v: 1, mode: "no-webhook", reason: "idle", maxAgeSec: 1800 } }), T0 + 1000, floor), 1830_000);
});

test("formatPolicy shows seconds unless the limit is an exact number of minutes or hours; a fractional flag keeps its value", () => {
  const p = (sec) => formatPolicy({ v: 1, mode: "webhook", reason: "idle", maxAgeSec: sec });
  assert.equal(p(150), "limit 150s (idle back-off, webhook)");
  assert.equal(p(180), "limit 3m (idle back-off, webhook)");
  assert.equal(p(119), "limit 119s (idle back-off, webhook)");
  assert.equal(p(7200), "limit 2h (idle back-off, webhook)");
  assert.equal(p(7260), "limit 121m (idle back-off, webhook)");
  assert.deepEqual([fixedRecord({ maxAgeMs: 400, now: T0 }).maxAgeSec, formatPolicy(fixedRecord({ maxAgeMs: 400, now: T0 }))], [0.4, "limit 0.4s (fixed by --snapshot-max-age)"]);
});

test("the engine: a refresh with force reads GitHub with a mode, and is the flag's cache without one", async (t) => {
  const dir = tmpDir(t);
  const g = fakeGh();
  let clock = T0;
  const make = (opts) => cliEngine({ ...config(), root: dir }, g.gh, dir, { refresh: true, now: () => clock, ...opts });
  make({ snapshotMode: "webhook" }).github.refresh();
  assert.equal(g.reads.length, 1);
  clock += 1000;
  make({ snapshotMode: "webhook" }).github.refresh();
  assert.equal(g.reads.length, 1, "the cache");
  make({ snapshotMode: "webhook" }).github.refresh({ force: true });
  assert.equal(g.reads.length, 2, "forced with a mode");
  make({ snapshotMaxAgeMs: 120_000 }).github.refresh({ force: true });
  assert.equal(g.reads.length, 2, "an older host: the fresh cache stays, as before");
});
