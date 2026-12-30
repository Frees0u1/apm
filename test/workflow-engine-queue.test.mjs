// Engine ticks that queue and fill work: capacity, queued jobs, runtime pause/hold/deferral and Backlog promotion (workflow/lib/engine/queue.mjs).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runLabels } from "../workflow/lib/engine/backend.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { pause as pauseCmd } from "../workflow/lib/config/commands.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import { readQueue, tick } from "../workflow/lib/engine/tick.mjs";
import { enqueueJobs, GONE_GRACE_MS } from "../workflow/lib/engine/queue.mjs";
import { planItem } from "./plan-helper.mjs";
import { attachStore, bare, config, issue, report, setup } from "./engine-tick-helper.mjs";

test("tick: a job refused for capacity waits in the queue and starts when a slot frees", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [], prs: [bare(109, 9)] });
  engine.config = { ...config, dispatch: { ...config.dispatch, capacity: { ...config.dispatch.capacity, implementer: 3 } } };
  // Three verifiers' worth of PRs fill the verifier slots (default 3), then a fourth implementer report asks for one.
  const mk = (n) => {
    const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: n, pr: 100 + n, role: "verifier", run: `v${n}` }, engine.now()), engine.now());
    runs.transition(dir, r.run, "starting", {}, engine.now());
    runs.transition(dir, r.run, "running", { backend: mem.create({ labels: runLabels(r), idempotencyKey: r.run }) }, engine.now());
  };
  [1, 2, 3].forEach(mk);
  const impl = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 9, role: "implementer", run: "i9" }, engine.now()), engine.now());
  runs.transition(dir, "i9", "starting", {}, engine.now());
  runs.transition(dir, "i9", "running", { backend: mem.create({ labels: runLabels(impl), idempotencyKey: "i9" }) }, engine.now());
  mem.finish("i9", report({ role: "implementer", issue: 9, pr: 109, status: "awaiting-approval", next: "verify" }));
  advance(30_000);
  const t1 = await tick(engine);
  assert.match(t1.refused.find((r) => r.job.role === "verifier").reasons.join(), /capacity: 3 of 3 verifier/);
  assert.equal(readQueue(dir).length, 1);
  mem.finish("v1", report({ role: "verifier", issue: null, pr: 101, status: "pass", next: "maintainer", head: "a".repeat(40) }));
  advance(30_000);
  const t2 = await tick(engine);
  assert.ok(t2.started.some((s) => s.job.pr === 109 && s.job.role === "verifier"));
  assert.equal(readQueue(dir).length, 0);
});

test("tick: a queued job refused only for a pause with an end time is stored selfClearing; a pause without one is not (#543)", async (t) => {
  const { dir, engine, advance } = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [bare(30, 12)] });
  const store = attachStore(t, engine);
  enqueueJobs(dir, [{ role: "verifier", issue: 12, pr: 30 }], engine.now());
  const until = new Date(engine.now() + 3_600_000).toISOString();
  const timed = store.addRuntime({ kind: "pause", reason: "release day", by: "alice", until });
  await tick(engine);
  assert.deepEqual(readQueue(dir).map((q) => q.selfClearing), [true]);
  store.removeRuntime(timed.id, { by: "alice" });
  store.addRuntime({ kind: "pause", reason: "release day", by: "alice" });
  advance(30_000);
  await tick(engine);
  assert.deepEqual(readQueue(dir).map((q) => q.selfClearing), [false]);
});

test("tick: without a launcher, a queued job admitted after a refusal keeps no stale refusal (#543)", async (t) => {
  const { dir, engine, advance } = setup(t, { launcher: false, issues: [issue(12, ["PendingReview"])], prs: [bare(30, 12)] });
  const store = attachStore(t, engine);
  enqueueJobs(dir, [{ role: "verifier", issue: 12, pr: 30 }], engine.now());
  const timed = store.addRuntime({ kind: "pause", reason: "release day", by: "alice", until: new Date(engine.now() + 3_600_000).toISOString() });
  await tick(engine);
  assert.deepEqual(readQueue(dir).map((q) => [q.reasons.length > 0, q.selfClearing]), [[true, true]]);
  store.removeRuntime(timed.id, { by: "alice" });
  advance(30_000);
  await tick(engine);
  const left = readQueue(dir);
  assert.ok(left.length === 0 || left.every((q) => q.reasons.length === 0 && q.selfClearing === false), "admitted: the old refusal is gone");
});

test("tick: a runtime pause, hold or deferral keeps ready work from starting; lifting it starts the work", async (t) => {
  const { dir, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const store = attachStore(t, engine);
  const pause = store.addRuntime({ kind: "pause", reason: "release day", by: "alice" });
  const t1 = await tick(engine);
  assert.equal(t1.started.length, 0);
  assert.match(t1.refused[0].reasons.join(), /paused: release day/);
  store.removeRuntime(pause.id, { by: "alice" });
  const defer = store.addRuntime({ kind: "defer", issue: 12, reason: "no size", by: "alice" });
  advance(30_000);
  assert.match((await tick(engine)).refused[0].reasons.join(), /deferred: #12/);
  store.removeRuntime(defer.id, { by: "alice" });
  // v1 files are never read.
  fs.writeFileSync(path.join(dir, "PAUSED_DISPATCH"), "x");
  fs.writeFileSync(path.join(dir, "deferred.txt"), "12\n");
  advance(30_000);
  assert.equal((await tick(engine)).started.length, 1);
});

test("fill: without a launcher an admitted queued job stays queued until a run for it exists", async (t) => {
  const { dir, engine, advance } = setup(t, { launcher: false, prs: [bare(30, 12)] });
  enqueueJobs(dir, [{ role: "verifier", issue: 12, pr: 30, cause: "x" }], engine.now());
  const t1 = await tick(engine);
  assert.deepEqual(t1.signals, ["ready:verifier:pr-30"]);
  assert.equal(readQueue(dir).length, 1);
  advance(30_000);
  await tick(engine);
  assert.equal(readQueue(dir).length, 1);
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "verifier", run: "v1" }, engine.now()), engine.now());
  runs.transition(dir, r.run, "starting", {}, engine.now());
  advance(30_000);
  await tick(engine);
  assert.equal(readQueue(dir).length, 0);
});

test("tick: queued jobs of closed work start nothing and are dropped; a PR role queued by issue finds its open PR (A12)", async (t) => {
  const openPr = { number: 70, title: "PR 70", isDraft: false, author: { login: "bot" }, headRefName: "agent/issue-7", baseRefName: "main", isCrossRepository: false, headRefOid: "a".repeat(40), labels: [{ name: "PendingReview" }], comments: [], reviewItems: [], complete: true };
  const { dir, engine, built, advance } = setup(t, { issues: [issue(7, ["Working"])], prs: [openPr] });
  engine.config = { ...config, dispatch: { ...config.dispatch, capacity: { ...config.dispatch.capacity, implementer: 3 } } };
  enqueueJobs(dir, [
    { role: "implementer", issue: 64, phase: "implement", continuation: true },
    { role: "verifier", issue: 43, continuation: true },
    { role: "verifier", issue: 7, continuation: true },
  ], engine.now());
  const t1 = await tick(engine);
  assert.deepEqual(t1.errors, []);
  // Only the open work starts: issue 7's verifier on its PR (the PendingReview rule then has nothing to add).
  assert.deepEqual(t1.started.map((s) => [s.job.role, s.job.pr]).sort(), [["verifier", 70]]);
  assert.ok(built.every((b) => b.job.issue === 7));
  assert.deepEqual(readQueue(dir).map((q) => q.reasons[0].split(" (")[0]).sort(), ["#43 has no open PR", "#64 is not open"]);
  advance(GONE_GRACE_MS);
  const t2 = await tick(engine);
  assert.deepEqual(t2.started, []);
  assert.deepEqual(t2.dropped.map((d) => d.reason).sort(), ["#43 has no open PR", "#64 is not open"]);
  assert.deepEqual(readQueue(dir), []);
});

test("tick: work the supervisor queues with apm-flow start goes before other ready work (A11, a rule such as Size:S first)", async (t) => {
  // Issue 20 (Size:M) comes first in pick order; the supervisor applies "Size:S first" by queueing issue 21 (Size:S).
  const { dir, engine } = setup(t, { issues: [issue(20, ["Ready", "Size:M"]), issue(21, ["Ready", "Size:S"])] });
  enqueueJobs(dir, [{ role: "implementer", issue: 21, phase: "implement", cause: "rule" }], engine.now());
  const t1 = await tick(engine);
  assert.deepEqual(t1.started.map((s) => s.job.issue), [21]);
  assert.match(t1.refused.find((r) => r.job.issue === 20).reasons.join(), /capacity/);
});

test("fill: a job queued before the snapshot whose PR has merged waits, then is dropped, and never starts (live acceptance)", async (t) => {
  const { dir, engine, built, advance } = setup(t, { prs: [] });
  // The engine queued a verifier for release PR 198; the PR merged before the verifier started.
  enqueueJobs(dir, [{ role: "verifier", issue: null, pr: 198, cause: "pending-review" }], engine.now());
  advance(30_000);
  await tick(engine);
  assert.equal(built.length, 0);
  assert.equal(readQueue(dir).length, 1);
  advance(GONE_GRACE_MS);
  const t2 = await tick(engine);
  assert.equal(built.length, 0);
  assert.deepEqual(t2.dropped.map((d) => d.job.pr), [198]);
  assert.equal(readQueue(dir).length, 0);
});

test("tick: Backlog promotion promotes best eligible issue when Ready is empty, records event, and starts it next tick", async (t) => {
  const bIssue = (number, labels, { type = "Bug", body = "", login = "alice" } = {}) => ({
    number, title: `Issue ${number}`, body, labels: labels.map((name) => ({ name })),
    type: type ? { name: type } : null, user: { login, type: "User" }, items: [planItem()], complete: true,
  });
  // Live-check scenario (issues 152 and 154): issue 154 depends on issue 152; issue 155 is Size:L (planner, skipped); issue 156 is lower priority.
  const issues = [
    bIssue(154, ["Backlog", "Priority:P0", "Size:S"], { body: "Depends on #152" }),
    bIssue(152, ["Backlog", "Priority:P1", "Size:S"]),
    bIssue(155, ["Backlog", "Priority:P0", "Size:L"]),
    bIssue(156, ["Backlog", "Priority:P2", "Size:S"]),
  ];
  const { dir, mem, engine, advance, snapshot } = setup(t, { issues });
  engine.config = { ...config, dispatch: { ...config.dispatch, capacity: { ...config.dispatch.capacity, implementer: 2 }, backlog: { ...config.dispatch.backlog, maxPerRun: 1 } } };
  const calls = [];
  engine.gh = {
    setState: (n, _states, to) => {
      calls.push(["state", n, to]);
      const target = snapshot.issues.find((x) => x.number === n);
      if (target) target.labels = [...target.labels.filter((l) => l.name !== "Backlog"), { name: to }];
    },
    comment: (n, body) => calls.push(["comment", n, body]),
    labeler: () => null,
  };

  // Tick 1: Ready empty, maxPerRun: 1 -> promotes issue 152 only (issue 154 depends on issue 152, issue 155 is Size:L).
  const t1 = await tick(engine);
  assert.deepEqual(t1.promoted.map((p) => p.issue), [152]);
  assert.deepEqual(calls, [
    ["state", 152, "Ready"],
    ["comment", 152, "<!-- apm:promoted -->\n[apm] Picked from Backlog with capacity free; rank 2 of 3: Priority:P1, then lowest issue number."],
  ]);
  const ev = readEvents(dir, { kind: "backlog.promote" });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].issue, 152);
  assert.equal(ev[0].why, "rank 2 of 3: Priority:P1, then lowest issue number"); // rank 1 is the Size:L issue waiting for a planner
  assert.match(ev[0].quota, /below 70%/);

  // Tick 2: issue 152 is now Ready -> fill starts issue 152; 1 slot still free, so issue 156 is promoted (issue 154 still waits on issue 152).
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.started.map((s) => s.job.issue), [152]);
  assert.deepEqual(t2.promoted.map((p) => p.issue), [156]);

  // Tick 3: issue 152 finishes and closes, issue 156 starts -> 1 slot free, issue 154's dependency is closed -> issue 154 is promoted!
  const r152 = t2.started[0].run;
  mem.finish(r152, report({ role: "implementer", issue: 152, pr: 200, status: "awaiting-approval", next: "verify" }));
  snapshot.issues = snapshot.issues.filter((i) => i.number !== 152);
  advance(30_000);
  const t3 = await tick(engine);
  assert.deepEqual(t3.started.filter((s) => s.job.role === "implementer").map((s) => s.job.issue), [156]);
  assert.deepEqual(t3.promoted.map((p) => p.issue), [154]);
});

test("tick: Backlog promotion respects Ready capacity, quota, pause/drain, hold, defer, disabled, and stale snapshot", async (t) => {
  const bIssue = (number, labels, { type = "Bug", body = "", login = "alice" } = {}) => ({
    number, title: `Issue ${number}`, body, labels: labels.map((name) => ({ name })),
    type: type ? { name: type } : null, user: { login, type: "User" }, items: [planItem()], complete: true,
  });
  const makeCase = (t, { issues, prs = [], cfg = {}, usagePct = null, storeSetup = null, refresh = true } = {}) => {
    const { dir, mem, engine, advance, snapshot } = setup(t, { issues, prs });
    const store = attachStore(t, engine);
    engine.config = {
      ...config,
      dispatch: { ...config.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 1 }, ...cfg.dispatch },
      quota: { ...config.quota, ...cfg.quota },
    };
    if (!refresh) engine.github = null;
    if (usagePct != null) {
      mem.setUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: usagePct, resetsAt: new Date(engine.now() + 3600_000).toISOString() }] }] });
    }
    if (storeSetup) storeSetup(store);
    const calls = [];
    engine.gh = { setState: (n, _s, to) => calls.push(["state", n, to]), comment: (n, b) => calls.push(["comment", n, b]), labeler: () => null };
    return { dir, mem, engine, advance, snapshot, calls };
  };

  // 1. Ready work takes the capacity -> Backlog not promoted.
  {
    const { engine, calls } = makeCase(t, { issues: [bIssue(1, ["Ready"]), bIssue(2, ["Backlog", "Size:S"])] });
    const res = await tick(engine);
    assert.deepEqual(res.started.map((s) => s.job.issue), [1]);
    assert.deepEqual(res.promoted, []);
    assert.deepEqual(calls, []);
  }

  // 2. Dependent Ready does NOT block Backlog promotion.
  {
    const { engine } = makeCase(t, { issues: [bIssue(1, ["Ready"], { body: "Depends on #9" }), bIssue(9, ["Working"]), bIssue(2, ["Backlog", "Size:S"])] });
    const res = await tick(engine);
    assert.deepEqual(res.promoted.map((p) => p.issue), [2]);
  }

  // 3. Over dispatch.backlog.quotaPercent -> not promoted.
  {
    const { engine } = makeCase(t, { issues: [bIssue(2, ["Backlog", "Size:S"])], cfg: { quota: { enabled: true, pausePercent: 90 } }, usagePct: 75 });
    const res = await tick(engine);
    assert.deepEqual(res.promoted, []);
  }

  // 4. Over quota.startWorkPercent (when lower than backlog.quotaPercent) -> not promoted.
  {
    const { engine } = makeCase(t, { issues: [bIssue(2, ["Backlog", "Size:S"])], cfg: { quota: { enabled: true, pausePercent: 90, startWorkPercent: 50 } }, usagePct: 55 });
    const res = await tick(engine);
    assert.deepEqual(res.promoted, []);
  }

  // 5. Dispatch-wide pause (including drain) -> not promoted.
  {
    const { engine } = makeCase(t, {
      issues: [bIssue(2, ["Backlog", "Size:S"])],
      storeSetup: (s) => s.addRuntime({ kind: "pause", reason: "draining", by: "alice" }),
    });
    const res = await tick(engine);
    assert.deepEqual(res.promoted, []);
  }

  // 6. Held or deferred issue -> skipped, next eligible issue promoted instead.
  {
    const { engine } = makeCase(t, {
      issues: [bIssue(2, ["Backlog", "Priority:P0", "Size:S"]), bIssue(3, ["Backlog", "Priority:P1", "Size:S"]), bIssue(4, ["Backlog", "Priority:P2", "Size:S"])],
      storeSetup: (s) => {
        s.addRuntime({ kind: "hold", issue: 2, reason: "wait", by: "alice" });
        s.addRuntime({ kind: "defer", issue: 3, reason: "later", by: "alice" });
      },
    });
    const res = await tick(engine);
    assert.deepEqual(res.promoted.map((p) => p.issue), [4]);
  }

  // 7. Issue with an open PR -> skipped.
  {
    const { engine } = makeCase(t, { issues: [bIssue(2, ["Backlog", "Size:S"])], prs: [bare(20, 2)] });
    const res = await tick(engine);
    assert.deepEqual(res.promoted, []);
  }

  // 8. Disabled via dispatch.backlog.enabled: false -> not promoted.
  {
    const { engine } = makeCase(t, {
      issues: [bIssue(2, ["Backlog", "Size:S"])],
      cfg: { dispatch: { backlog: { ...config.dispatch.backlog, enabled: false } } },
    });
    const res = await tick(engine);
    assert.deepEqual(res.promoted, []);
  }

  // 9. Stale snapshot (no refresh) does not promote the same issue twice.
  {
    const { engine, advance } = makeCase(t, { issues: [bIssue(2, ["Backlog", "Size:S"])], refresh: false });
    const t1 = await tick(engine);
    assert.deepEqual(t1.promoted.map((p) => p.issue), [2]);
    advance(30_000);
    const t2 = await tick(engine);
    assert.deepEqual(t2.promoted, []);
  }
});

test("pause --no-new blocks new issues and Backlog promotion while allowing revise, verifier and continuations (#219)", async (t) => {
  const { admit, runtimeGates } = await import("../workflow/lib/engine/admit.mjs");
  const { pause } = await import("../workflow/lib/config/commands.mjs");
  const { dir, mem, engine, advance } = setup(t, {
    issues: [
      issue(10, ["Ready", "Size:S"]),
      issue(11, ["Backlog", "Size:S"]),
      issue(12, ["Working", "Size:S"]),
    ],
    prs: [
      { number: 50, headRefName: "agent/issue-12", state: "OPEN", isDraft: false, labels: [{ name: "PendingReview" }] },
    ],
  });
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: dir, XDG_STATE_HOME: dir, HOME: "/nonexistent" }, now: engine.now });
  // Mutually exclusive flag guards.
  assert.throws(() => pause(store, { by: "alice", now: true, noNew: true }), /cannot both be set/);
  assert.throws(() => pause(store, { by: "alice", provider: "claude", noNew: true }), /cannot be combined with --provider/);

  const res = pause(store, { by: "alice", noNew: true, reason: "wind down" });
  assert.equal(res.entry.noNew, true);
  assert.equal(res.entry.drain, false);
  assert.match(res.out, /no new work.*finishing in-flight/);

  const gates = runtimeGates(store);
  assert.equal(gates.paused.all, null);
  assert.match(gates.paused.noNew, /wind down, by alice/);

  // Direct admission checks: new implementer/planner blocked; revise, verifier, continuation allowed.
  const baseCtx = { config: engine.config, now: engine.now(), activeRuns: [], active: {}, ...gates, issue: null, openIssues: new Set([10, 11, 12]), providerStatus: null };
  assert.equal(admit({ role: "implementer", issue: 10, phase: "implement" }, baseCtx).ok, false);
  assert.match(admit({ role: "implementer", issue: 10, phase: "implement" }, baseCtx).reasons[0], /^paused \(no new work\):/);
  assert.equal(admit({ role: "planner", issue: 10, phase: "plan" }, baseCtx).ok, false);
  assert.equal(admit({ role: "implementer", issue: 12, pr: 50, phase: "revise" }, baseCtx).ok, true);
  assert.equal(admit({ role: "implementer", issue: 12, phase: "implement", continuation: true }, baseCtx).ok, true);
  assert.equal(admit({ role: "verifier", issue: 12, pr: 50 }, baseCtx).ok, true);

  // Tick with store + a queued verifier: new Ready issue 10 and Backlog issue 11 do not start/promote, while the queued
  // in-flight verifier starts normally.
  const promoted = [];
  const eng = {
    ...engine,
    store,
    promoteGh: { promote: (n) => promoted.push(n) },
  };
  enqueueJobs(dir, [
    { role: "verifier", issue: 12, pr: 50 },
  ], engine.now());
  advance(1000);
  const t1 = await tick(eng);
  assert.deepEqual(t1.started.map((s) => `${s.job.role}:${s.job.pr ?? s.job.issue}`).sort(), ["verifier:50"]);
  assert.equal(t1.started.some((s) => s.job.issue === 10), false, "new Ready issue #10 must not start");
  assert.deepEqual(t1.promoted, [], "Backlog promotion must be blocked under --no-new");
  assert.deepEqual(promoted, []);
  void mem;
});

test("capacity: permission wait reserves implementer slot under cap=1 + no-new and releases on completion (#700)", async (t) => {
  const { panelState } = await import("../workflow/lib/engine/panel.mjs");
  const { answerPermission } = await import("../workflow/lib/engine/permissions.mjs");
  const { dir, mem, engine, advance, snapshot } = setup(t, {
    issues: [
      issue(665, ["Ready"]),
      issue(678, ["Ready"]),
    ],
    prs: [bare(693, 665), bare(689, 678)],
  });
  engine.config = {
    ...engine.config,
    dispatch: { ...engine.config.dispatch, capacity: { ...engine.config.dispatch.capacity, implementer: 1 } },
  };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-tick-700-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: home, HOME: "/nonexistent" }, now: engine.now });
  engine.store = store;

  const implCap = () => panelState({ config: engine.config, dir, store, now: engine.now() }).capacity.find((c) => c.role === "implementer");

  // Establish two existing implementer bindings.
  enqueueJobs(dir, [
    { role: "implementer", issue: 665, phase: "implement" },
    { role: "implementer", issue: 678, phase: "implement" },
  ], engine.now());
  await tick(engine);
  const seed1 = runs.listRuns(dir, { role: "implementer", issue: 665 }).at(-1);
  assert.equal(seed1.state, "running");
  mem.finish(seed1.run, report({ role: "implementer", issue: 665, pr: 693, status: "awaiting-approval", next: "verify", head: "a".repeat(40) }));
  advance(10_000);
  await tick(engine);
  const seed2 = runs.listRuns(dir, { role: "implementer", issue: 678 }).at(-1);
  assert.equal(seed2.state, "running");
  mem.finish(seed2.run, report({ role: "implementer", issue: 678, pr: 689, status: "awaiting-approval", next: "verify", head: "b".repeat(40) }));
  advance(10_000);
  await tick(engine);
  assert.deepEqual(implCap(), { role: "implementer", active: 0, max: 1 });

  // Enable no-new and add a new Ready issue that must stay blocked.
  implementers.settleHandover(engine.state, 665, "a".repeat(40), engine.now());
  implementers.settleHandover(engine.state, 678, "b".repeat(40), engine.now());
  pauseCmd(store, { noNew: true, by: "alice", reason: "drain" });
  snapshot.issues = [issue(665, ["Working"]), issue(678, ["Working"]), issue(701, ["Ready"])];

  // First binding starts ci-fix; the new Ready issue is blocked by no-new.
  implementers.postEvent(engine.state, 665, { key: "ci-fix:693:1", kind: "ci-fix", head: "f".repeat(40), pr: 693, source: "ci", text: "Fix CI" }, engine.now());
  advance(10_000);
  await tick(engine);
  const r1 = runs.listRuns(dir, { role: "implementer", issue: 665 }).at(-1);
  assert.equal(r1.state, "running");
  assert.equal(runs.listRuns(dir, { role: "implementer", issue: 701 }).length, 0, "no-new blocks new issue #701");
  assert.deepEqual(implCap(), { role: "implementer", active: 1, max: 1 });

  // First binding hits two pending permission requests -> moves to waiting with waitReason: "permission".
  const ask = (cmd, id) => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command: cmd } });
  mem.ask(seed1.run, ask("npm pack a version", "req-1"));
  mem.ask(seed1.run, ask("npm pack b version", "req-2"));
  advance(10_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, r1.run).state, "waiting");
  assert.equal(runs.readRun(dir, r1.run).waitReason, "permission");
  assert.deepEqual(implCap(), { role: "implementer", active: 1, max: 1 });

  // Second binding gets sync-main while the first waits for permission: it must stay queued across ticks.
  const before678 = runs.listRuns(dir, { role: "implementer", issue: 678 }).length;
  implementers.postEvent(engine.state, 678, { key: "sync-main:689:1", kind: "sync-main", head: "f".repeat(40), pr: 689, source: "merge", text: "Sync main" }, engine.now());
  advance(10_000);
  await tick(engine);
  assert.equal(runs.listRuns(dir, { role: "implementer", issue: 678 }).length, before678, "#678 stays queued while #665 waits on permission");
  assert.deepEqual(implCap(), { role: "implementer", active: 1, max: 1 });

  // Answer req-1 on the board and req-2 on the backend (Paseo): still reserved in the answer-to-reconcile window.
  await answerPermission(engine, r1.run, "req-1", "once", { by: "alice", backend: mem });
  mem.answer(seed1.run, "req-2");
  assert.equal(runs.readRun(dir, r1.run).state, "waiting");
  assert.equal(runs.readRun(dir, r1.run).waitReason, "permission");
  assert.deepEqual(implCap(), { role: "implementer", active: 1, max: 1 });

  // Next tick reconciles the first run back to running: no double counting, second binding still queued.
  advance(10_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, r1.run).state, "running");
  assert.equal(runs.readRun(dir, r1.run).waitReason, undefined);
  assert.equal(runs.listRuns(dir, { role: "implementer", issue: 678 }).length, before678, "#678 stays queued after #665 resumes");
  assert.deepEqual(implCap(), { role: "implementer", active: 1, max: 1 });

  // First binding finishes its turn -> releases the slot -> second binding starts sync-main; new issue still blocked.
  mem.finish(seed1.run, report({ run: r1.run, role: "implementer", issue: 665, pr: 693, status: "awaiting-approval", next: "verify", head: "c".repeat(40) }));
  advance(10_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, r1.run).state, "reported");
  const r2 = runs.listRuns(dir, { role: "implementer", issue: 678 }).at(-1);
  assert.equal(runs.listRuns(dir, { role: "implementer", issue: 678 }).length, before678 + 1, "#678 starts once #665 releases the slot");
  assert.equal(r2.state, "running");
  assert.equal(runs.listRuns(dir, { role: "implementer", issue: 701 }).length, 0, "no-new still blocks #701");
  assert.deepEqual(implCap(), { role: "implementer", active: 1, max: 1 });
});

test("capacity: cap > 1 allows other runs up to cap and unrelated roles while one waits on permission (#700)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, {
    issues: [
      issue(10, ["Ready"]),
      issue(11, ["Ready"]),
      issue(12, ["Ready"]),
    ],
    prs: [bare(20, 99)],
  });
  engine.config = {
    ...engine.config,
    dispatch: { ...engine.config.dispatch, capacity: { ...engine.config.dispatch.capacity, implementer: 2, verifier: 1 } },
  };
  // Start first implementer and put it in permission wait.
  enqueueJobs(dir, [{ role: "implementer", issue: 10, phase: "implement" }], engine.now());
  await tick(engine);
  const r10 = runs.listRuns(dir, { role: "implementer", issue: 10 }).at(-1);
  assert.equal(r10.state, "running");
  mem.ask(r10.run, { id: "req-10", provider: "claude", name: "Bash", kind: "tool", input: { command: "npm pack x version" } });
  advance(10_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, r10.run).state, "waiting");
  assert.equal(runs.readRun(dir, r10.run).waitReason, "permission");

  // Enqueue two more implementers and a verifier.
  enqueueJobs(dir, [
    { role: "implementer", issue: 11, phase: "implement" },
    { role: "implementer", issue: 12, phase: "implement" },
    { role: "verifier", issue: 99, pr: 20, phase: "verify" },
  ], engine.now());
  advance(10_000);
  await tick(engine);
  assert.equal(runs.listRuns(dir, { role: "implementer", issue: 11 }).at(-1)?.state, "running", "second implementer starts up to cap=2");
  assert.equal(runs.listRuns(dir, { role: "implementer", issue: 12 }).length, 0, "third implementer stays queued at cap=2");
  assert.equal(runs.listRuns(dir, { role: "verifier", pr: 20 }).at(-1)?.state, "running", "unrelated verifier role is unaffected");
});

test("promoteBacklog: weekly 77%-91% promotes nothing; session 61% promotes at most one issue per tick", async (t) => {
  const { mem, engine } = setup(t, {
    issues: [
      { ...issue(40, ["Backlog", "Priority:P1", "Size:S"]), user: { login: "alice", type: "User" }, type: { name: "Bug" } },
      { ...issue(41, ["Backlog", "Priority:P1", "Size:S"]), user: { login: "alice", type: "User" }, type: { name: "Bug" } },
    ],
  });
  const T0 = engine.now();
  engine.config = {
    ...config,
    quota: { enabled: true, pausePercent: 90 },
    dispatch: { ...config.dispatch, capacity: { ...config.dispatch.capacity, implementer: 4 } },
  };
  const ghCalls = [];
  engine.promoteGh = {
    setState: (n, _states, to) => ghCalls.push(["state", n, to]),
    comment: (n, body) => ghCalls.push(["comment", n, body]),
  };

  // High weekly usage (77%): promotes nothing even though session usage is low (20%).
  mem.setUsage({
    providers: [
      {
        providerId: "claude",
        status: "available",
        fetchedAt: new Date(T0 - 60_000).toISOString(),
        windows: [
          { id: "five_hour", label: "5h", usedPct: 20, resetsAt: new Date(T0 + 3 * 3600_000).toISOString() },
          { id: "seven_day", label: "7d", usedPct: 77, resetsAt: new Date(T0 + 5 * 86400_000).toISOString() },
        ],
        error: null,
      },
    ],
  });
  const t1 = await tick(engine);
  assert.deepEqual(t1.promoted, [], "77% weekly usage promotes nothing");

  // Session usage at 61% with 0 running turns: promotes the first issue, then +1 planned turn pushes 61% + 10% = 71% >= 70% so the second waits.
  mem.setUsage({
    providers: [
      {
        providerId: "claude",
        status: "available",
        fetchedAt: new Date(T0 - 60_000).toISOString(),
        windows: [
          { id: "five_hour", label: "5h", usedPct: 61, resetsAt: new Date(T0 + 3 * 3600_000).toISOString() },
          { id: "seven_day", label: "7d", usedPct: 40, resetsAt: new Date(T0 + 5 * 86400_000).toISOString() },
        ],
        error: null,
      },
    ],
  });
  const t2 = await tick(engine);
  assert.deepEqual(t2.promoted.map((p) => p.issue), [40], "61% session usage promotes at most one issue");
  assert.equal(ghCalls.filter(([kind]) => kind === "state").length, 1);
});

test("promoteBacklog: +1 planned turn adds 5% with a covered start across same-tick promotions", async (t) => {
  const { dir, mem, engine } = setup(t, {
    issues: [
      { ...issue(50, ["Backlog", "Priority:P1", "Size:S"]), user: { login: "alice", type: "User" }, type: { name: "Bug" } },
      { ...issue(51, ["Backlog", "Priority:P1", "Size:S"]), user: { login: "alice", type: "User" }, type: { name: "Bug" } },
    ],
  });
  const T0 = engine.now();
  const MIN = 60_000;
  engine.config = {
    ...config,
    quota: { enabled: true, pausePercent: 90 },
    dispatch: { ...config.dispatch, capacity: { ...config.dispatch.capacity, implementer: 4 } },
  };
  engine.promoteGh = { setState: () => {}, comment: () => {} };

  // 1 active running turn on claude, plus usage-history showing 1.0%/min burn speed (10% over 10m horizon).
  const active = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 99, role: "implementer", provider: "claude", run: "r-active" }, T0 - 20 * MIN), T0 - 20 * MIN);
  runs.transition(dir, active.run, "starting", {}, T0 - 20 * MIN);
  runs.transition(dir, active.run, "running", { backend: mem.create({ labels: runLabels(active), idempotencyKey: active.run }) }, T0 - 20 * MIN);
  engine.state.doc("usage-history").set({
    v: 1,
    providers: {
      claude: {
        fetchedAt: new Date(T0 - MIN).toISOString(),
        windows: {
          five_hour: [
            { at: T0 - 11 * MIN, usedPercent: 45 },
            { at: T0 - MIN, usedPercent: 55 },
          ],
        },
      },
    },
  });
  mem.setUsage({
    providers: [
      {
        providerId: "claude",
        status: "available",
        fetchedAt: new Date(T0 - MIN).toISOString(),
        windows: [
          { id: "five_hour", label: "5h", usedPct: 60, resetsAt: new Date(T0 + 3 * 3600_000).toISOString() },
          { id: "seven_day", label: "7d", usedPct: 30, resetsAt: new Date(T0 + 5 * 86400_000).toISOString() },
        ],
        error: null,
      },
    ],
  });

  // The read covers the active turn. Only one promotion fits below 70%.
  const t1 = await tick(engine);
  assert.deepEqual(t1.promoted.map((p) => p.issue), [50], "second candidate waits because +1 planned turn adds 5% to the next turn");
});

test("tick: Ready and Backlog duplicates open one ask card, start no work, drop duplicate queued jobs, waive on reply, and make zero API calls on idle ticks (#2564 AC-3, AC-4, AC-6)", async (t) => {
  const decisions = await import("../workflow/lib/engine/decisions.mjs");
  const { isDuplicateCard } = await import("../workflow/lib/engine/duplicate-work.mjs");

  // 1. Idle tick performs zero GitHub API calls for duplicate lookup.
  {
    let gqlCalls = 0;
    const { engine } = setup(t, { issues: [], prs: [] });
    engine.gh = { graphql: () => { gqlCalls++; return { repository: { defaultBranchRef: { name: "main" }, issues: { nodes: [] }, pullRequests: { nodes: [] } } }; } };
    const t1 = await tick(engine);
    assert.equal(t1.started.length, 0);
    assert.equal(gqlCalls, 0, "idle tick makes zero GitHub API calls for duplicate lookup");
  }

  // 2. Ready duplicate (without plan -> planning, and with plan -> fill) + Backlog duplicate + queued job drop + reply waiver.
  {
    let gqlCalls = 0;
    const gh = {
      graphql: () => {
        gqlCalls++;
        return {
          repository: {
            defaultBranchRef: { name: "main" },
            issues: {
              nodes: [
                { number: 5, title: "Fix cache bug", stateReason: "COMPLETED", closedAt: "2026-12-01T00:00:00Z" },
                { number: 6, title: "Not planned task", stateReason: "NOT_PLANNED", closedAt: "2026-12-01T00:00:00Z" },
              ],
            },
            pullRequests: {
              nodes: [
                { number: 15, title: "[agy] Backlog duplicate task", baseRefName: "main", mergedAt: "2026-12-01T00:00:00Z" },
              ],
            },
          },
        };
      },
      issueItems: () => [],
      comment: () => {},
      json: () => ({ state: "open", labels: [] }),
      setState: () => {},
    };
    const readyDup = { ...issue(60, ["Ready", "Priority:P1"]), title: "[codex] Fix cache bug" };
    const backlogDup = { ...issue(61, ["Backlog", "Priority:P1", "Size:S"]), title: "Backlog duplicate task", user: { login: "alice", type: "User" }, type: { name: "Bug" } };
    const backlogOk = { ...issue(62, ["Backlog", "Priority:P2", "Size:S"]), title: "Not planned task", user: { login: "alice", type: "User" }, type: { name: "Bug" } };
    const { dir, engine, advance } = setup(t, { issues: [readyDup, backlogDup, backlogOk] });
    engine.gh = gh;
    engine.mergeGh = gh;
    engine.promoteGh = { setState: () => {}, comment: () => {} };

    // Also enqueue a manual start job for the Ready duplicate to verify queued jobs refused for duplicate: are dropped.
    enqueueJobs(dir, [{ role: "implementer", issue: 60, phase: "implement", cause: "start" }], engine.now());

    const t1 = await tick(engine);
    assert.equal(gqlCalls, 1, "shared per-tick lookup queries GitHub at most once across planning, fill, and promoteBacklog");
    assert.equal(t1.started.some((s) => s.job.issue === 60), false, "Ready duplicate does not start");
    assert.equal(readQueue(dir).some((q) => q.job.issue === 60), false, "queued job refused for duplicate: is dropped");
    assert.deepEqual(t1.promoted.map((p) => p.issue), [62], "Backlog duplicate is skipped while non-duplicate (NOT_PLANNED) promotes");

    const open = decisions.openDecisions(dir).filter(isDuplicateCard);
    assert.deepEqual(open.map((d) => [d.target, d.key]).sort(), [
      ["issue-60", "ask:duplicate:issue-60:issue-5"],
      ["issue-61", "ask:duplicate:issue-61:pr-15"],
    ]);

    // Next tick: both cards are open, so waitingIssues skips them and zero extra GitHub calls happen.
    advance(30_000);
    await tick(engine);
    assert.equal(gqlCalls, 1, "no extra GitHub calls while duplicate cards are open");

    // Maintainer answers reply on issue-60 -> waives match -> next tick starts issue-60.
    const card60 = open.find((d) => d.target === "issue-60");
    decisions.decide(dir, card60.id, "reply", { by: "alice", note: "New regression, proceed" });
    advance(30_000);
    const t3 = await tick(engine);
    assert.equal(t3.started.some((s) => s.job.issue === 60 && s.job.role === "implementer"), true, "waived issue starts on next tick");
    assert.equal(gqlCalls, 1, "cross-tick cache reused within TTL without extra GitHub call");

    // A new local merged event invalidates the cross-tick cache.
    engine.state.events.append({ kind: "merged", pr: 99, issue: 90, title: "Something else", base: "main", sha: "c".repeat(40) }, engine.now() + 1_000);
    advance(30_000);
    // Add a fresh Ready issue so a new-work candidate is evaluated after cache invalidation.
    engine.github.refresh = () => ({ at: new Date(engine.now()).toISOString(), defaultBranch: "main", issues: [{ ...issue(63, ["Ready"]), title: "Brand new feature" }], prs: [] });
    await tick(engine);
    assert.equal(gqlCalls, 2, "new merged event invalidated cross-tick remote cache");
  }
});


