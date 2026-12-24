// Engine ticks under provider quota: historical probes, reconcile, resume siblings and the superseded verifier (workflow/lib/engine/recovery.mjs, docs/architecture-v2/09 section 9.8).
import assert from "node:assert/strict";
import test from "node:test";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { readStalls, recordStall } from "../workflow/lib/engine/stalls.mjs";
import { readQueue, tick } from "../workflow/lib/engine/tick.mjs";
import { attachStore, issue, report, setup } from "./engine-tick-helper.mjs";

test("Slice 5: a historical run gets at most two quota probes, and is not probed a day after it ended", async (t) => {
  const { reconcileHistoricalQuotaRuns } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const snap = { v: 1, repo: "acme/widgets", defaultBranch: "main", issues: [issue(12, ["Working"])], prs: [] };
  const mk = (id, at) => {
    const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", run: id }, at), at);
    const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": id }, prompt: "work" });
    runs.transition(dir, r.run, "starting", {}, at);
    runs.transition(dir, r.run, "running", { backend: h }, at);
    runs.transition(dir, r.run, "ended", {}, at);
    runs.transition(dir, r.run, "no_report", {}, at);
    return r;
  };
  const r = mk("hist", engine.now());
  await reconcileHistoricalQuotaRuns(engine, snap, engine.now());
  assert.equal(runs.readRun(dir, r.run).quotaChecks, 1);
  await reconcileHistoricalQuotaRuns(engine, snap, engine.now());
  assert.equal(runs.readRun(dir, r.run).quotaChecks, 2);
  await reconcileHistoricalQuotaRuns(engine, snap, engine.now());
  assert.equal(runs.readRun(dir, r.run).quotaChecks, 2, "a run is not probed for ever");
  const old = mk("old", engine.now());
  advance(25 * 60 * 60_000);
  await reconcileHistoricalQuotaRuns(engine, snap, engine.now());
  assert.equal(runs.readRun(dir, old.run).quotaChecks, undefined, "a run older than a day is past every quota window");
});

test("Slice 5: manual pause auto-resumes on quota recovery and respects --no-auto-resume / non-quota pauses", async (t) => {
  const { pause } = await import("../workflow/lib/config/commands.mjs");
  const { normalizeUsage, syncManualQuotaPauses } = await import("../workflow/lib/engine/quota.mjs");
  const { mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const store = attachStore(t, engine);
  engine.config = { ...engine.config, quota: { ...engine.config.quota, enabled: true, pausePercent: 90 } };

  // Non-quota pause (quotaArmed: false) stays manual even when usage is healthy.
  const healthyUsage = normalizeUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: 10, resetsAt: null }] }] }, engine.now());
  pause(store, { by: "alice", reason: "maintenance", autoResumeOnQuota: true });
  assert.deepEqual(syncManualQuotaPauses(engine, healthyUsage, engine.now()), []);
  assert.equal(store.runtime({ kind: "pause" }).length, 1);

  // When quota exhaustion is observed while paused, it arms and lifts once quota recovers.
  const overUsage = normalizeUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: 95, resetsAt: null }] }] }, engine.now());
  assert.deepEqual(syncManualQuotaPauses(engine, overUsage, engine.now()), []);
  assert.equal(store.runtime({ kind: "pause" })[0].quotaArmed, true);

  advance(60_000);
  const recoveredUsage = normalizeUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: 20, resetsAt: null }] }] }, engine.now());
  const lifted = syncManualQuotaPauses(engine, recoveredUsage, engine.now());
  assert.equal(lifted.length, 1);
  assert.equal(store.runtime({ kind: "pause" }).length, 0);

  // --no-auto-resume never lifts automatically.
  pause(store, { by: "alice", reason: "stay off", autoResumeOnQuota: false, quotaTargets: ["claude"], quotaArmed: true });
  assert.deepEqual(syncManualQuotaPauses(engine, recoveredUsage, engine.now()), []);
  assert.equal(store.runtime({ kind: "pause" }).length, 1);
  // A pause written before autoResumeOnQuota existed (the field empty) never lifts itself either, even armed
  // by an observed quota exhaustion: empty counts as off.
  store.addRuntime({ kind: "pause", reason: "release freeze", by: "alice", drain: true, quotaArmed: true, quotaTargets: ["claude"] });
  assert.deepEqual(syncManualQuotaPauses(engine, recoveredUsage, engine.now()), []);
  assert.equal(store.runtime({ kind: "pause" }).length, 2);

  // Through a tick: refreshQuota() calls syncManualQuotaPauses(), so an armed auto-resume pause lifts on a tick
  // once the backend reports recovered usage — the wiring the direct calls above do not cover. Provider-scoped,
  // so it does not replace the dispatch-wide pauses above (pause() replaces pauses of the same scope).
  const tickPause = pause(store, { provider: "claude", by: "alice", reason: "quota pause", autoResumeOnQuota: true, quotaTargets: ["claude"], quotaArmed: true });
  assert.equal(store.runtime({ kind: "pause" }).length, 3);
  mem.setUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: 20, resetsAt: null }] }] });
  advance(30_000);
  const ticked = await tick(engine);
  assert.deepEqual(ticked.quota?.autoResumed, [{ pauseId: tickPause.entry.id, quotaTargets: ["claude"] }]);
  assert.equal(store.runtime({ kind: "pause" }).length, 2, "only the auto-resume pause lifts; the two manual pauses stay");
  assert.equal(store.runtime({ kind: "pause" }).some((e) => e.id === tickPause.entry.id), false);
});

test("Slice 6: a quota probe that resumes restores the Blocked label the engine set, once", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {}, capacity: { implementer: 1 } } };
  const run = (await tick(engine)).started[0].run;
  mem.fail(run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1m0s.");
  advance(10_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");

  // The report that wrote Blocked was quota-caused.
  const blocked = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", provider: "agy:gemini", run: "blocked" }, engine.now()), engine.now());
  runs.transition(dir, blocked.run, "starting", {}, engine.now());
  runs.transition(dir, blocked.run, "running", { backend: { kind: "memory", agentId: "blocked" } }, engine.now());
  runs.transition(dir, blocked.run, "ended", { result: { status: "failed", summary: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits." } }, engine.now());
  runs.transition(dir, blocked.run, "reported", {}, engine.now());
  runs.transition(dir, blocked.run, "published", { delivery: { published: { published: true, state: "Blocked" } } }, engine.now());

  engine.github.refresh = () => ({ v: 1, repo: "acme/widgets", at: new Date(engine.now()).toISOString(), defaultBranch: "main", issues: [issue(12, ["Blocked"])], prs: [] });
  const moved = [];
  engine.quotaGh = () => ({ issueItems: () => [], setState: (n, _states, to) => moved.push([n, to]) });
  advance(61_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.resumed, [{ run, to: "running" }]);
  assert.deepEqual(t2.quotaUnblocked, [{ issue: 12, to: "Working", applied: true }]);
  assert.deepEqual(moved, [[12, "Working"]]);
  // The label is gone from the snapshot, so a later resume does not write it again.
  engine.github.refresh = () => ({ v: 1, repo: "acme/widgets", at: new Date(engine.now()).toISOString(), defaultBranch: "main", issues: [issue(12, ["Working"])], prs: [] });
  advance(30_000);
  const t3 = await tick(engine);
  assert.deepEqual(t3.quotaUnblocked ?? [], []);
  assert.deepEqual(moved, [[12, "Working"]]);
});

test("reconcileQuotaBlockedIssues: a real failure before a quota failure keeps Blocked; an engine marker does not", async (t) => {
  const { reconcileQuotaBlockedIssues } = await import("../workflow/lib/ops.mjs");
  const { dir, engine, advance } = setup(t, { issues: [issue(21, ["Blocked"]), issue(22, ["Blocked"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const banner = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
  const publishedRun = (id, issueNo, { status = "failed", summary = banner, blocked = true } = {}) => {
    const rr = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: issueNo, role: "implementer", provider: "agy:gemini", run: id }, engine.now()), engine.now());
    runs.transition(dir, rr.run, "starting", {}, engine.now());
    runs.transition(dir, rr.run, "running", { backend: { kind: "memory", agentId: id } }, engine.now());
    runs.transition(dir, rr.run, "ended", { result: { status, summary } }, engine.now());
    runs.transition(dir, rr.run, "reported", {}, engine.now());
    runs.transition(dir, rr.run, "published", { delivery: { published: blocked ? { published: true, state: "Blocked" } : { published: true } } }, engine.now());
    return rr;
  };
  // Issue 21: a real failure opened the Blocked period, a quota failure came later. The quota run did not
  // re-publish Blocked (the issue was already Blocked), so the window starts at the real failure and the
  // old latest-only check restored it; the window check keeps it Blocked.
  publishedRun("block-x-first", 21, { summary: "Tests still fail on main." });
  advance(1_000);
  publishedRun("block-q-later", 21, { blocked: false });
  // Issue 22: quota-only, but the issue carries the comment the engine itself posted when it set Blocked.
  // That marker must not count as a maintainer's block.
  publishedRun("block-q-marker", 22);
  const moved = [];
  const fakeG = {
    openIssues: () => [21, 22].map((number) => ({ number, state: "open", labels: [{ name: "Blocked" }] })),
    openPrs: () => [],
    issueItems: (n) => (n === 22 ? [{ body: "<!-- apm:blocked -->\n<!-- apm:engine-blocked -->\n**Reason**\n\n" + banner + "\n\n**Needed**\n\nA maintainer decision on how to continue.\n" }] : []),
    setState: (n, _states, to) => moved.push([n, to]),
  };
  const restored = reconcileQuotaBlockedIssues(engine.config, fakeG, dir, { fix: true, now: engine.now() });
  assert.deepEqual(restored, [{ issue: 22, to: "Working", applied: true }], "real-first keeps Blocked; the engine marker does not block a quota-only restore");
  assert.deepEqual(moved, [[22, "Working"]]);
});

test("Slice 5: reconcileHistoricalQuotaRuns and reconcileQuotaBlockedIssues restore quota-only runs and Blocked issues", async (t) => {
  const { reconcileQuotaBlockedIssues } = await import("../workflow/lib/ops.mjs");
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Blocked"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", provider: "agy:gemini", model: "gemini-4-neon-high", thinking: "high", run: "old-q" }, engine.now()), engine.now());
  const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
  runs.transition(dir, r.run, "starting", {}, engine.now());
  runs.transition(dir, r.run, "running", { backend: h }, engine.now());
  runs.transition(dir, r.run, "ended", { delivery: { backendError: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits." } }, engine.now());
  runs.transition(dir, r.run, "no_report", { note: "no report" }, engine.now());
  recordStall(filesState(dir), { key: "implementer:12", kind: "implementer", issue: 12, run: r.run, reason: "no report" }, engine.now());

  advance(10_000);
  const t1 = await tick(engine);
  assert.deepEqual(t1.quotaReconciled, [{ run: r.run, pool: "agy:gemini" }]);
  assert.equal(runs.readRun(dir, r.run).state, "suspended");
  assert.deepEqual(readStalls(filesState(dir)), [], "a quota wait, not a stall");
  assert.equal(decisions.openDecisions(dir).length, 0);

  // A published failed report whose one-line summary is the provider banner is what set Blocked. The restore reads
  // the run that caused the label, not the newest run of the issue.
  const banner = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
  const publishedRun = (id, issueNo, { status = "failed", summary = banner } = {}) => {
    const rr = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: issueNo, role: "implementer", provider: "agy:gemini", run: id }, engine.now()), engine.now());
    runs.transition(dir, rr.run, "starting", {}, engine.now());
    runs.transition(dir, rr.run, "running", { backend: { kind: "memory", agentId: id } }, engine.now());
    runs.transition(dir, rr.run, "ended", { result: { status, summary } }, engine.now());
    runs.transition(dir, rr.run, "reported", {}, engine.now());
    runs.transition(dir, rr.run, "published", { delivery: { published: { published: true, state: "Blocked" } } }, engine.now());
    return rr;
  };
  publishedRun("block-q", 12);
  publishedRun("block-x", 13, { summary: "Tests still fail on main." });
  publishedRun("block-marker", 15);
  publishedRun("block-q2", 16);
  advance(1_000);
  publishedRun("block-x2", 16, { summary: "Tests still fail on main." }); // later: not quota-caused any more
  const moved = [];
  const fakeG = {
    openIssues: () => [12, 13, 15, 16, 17].map((number) => ({ number, state: "open", labels: [{ name: "Blocked" }] })),
    openPrs: () => [],
    issueItems: (n) => (n === 15 ? [{ body: "<!-- apm:blocked -->" }] : []),
    setState: (n, _states, to) => moved.push([n, to]),
  };
  const restored = reconcileQuotaBlockedIssues(engine.config, fakeG, dir, { fix: true, now: engine.now() });
  assert.deepEqual(restored, [{ issue: 12, to: "Working", applied: true }], "a manual label, a manual marker and a later non-quota failure keep Blocked");
  assert.deepEqual(moved, [[12, "Working"]]);
});

test("reconcile: a failed snapshot reconciles nothing, so dead runs on closed issues stay dead", async (t) => {
  // Quota-detection accuracy case: a failed GitHub snapshot must not resurrect dead runs.
  const { reconcileHistoricalQuotaRuns } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, snapshot } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", provider: "agy:gemini", run: "old-q" }, engine.now()), engine.now());
  const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
  runs.transition(dir, r.run, "starting", {}, engine.now());
  runs.transition(dir, r.run, "running", { backend: h }, engine.now());
  runs.transition(dir, r.run, "ended", { delivery: { backendError: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits." } }, engine.now());
  runs.transition(dir, r.run, "no_report", { note: "no report" }, engine.now());
  assert.deepEqual(await reconcileHistoricalQuotaRuns(engine, null, engine.now()), []);
  assert.equal(runs.readRun(dir, r.run).state, "no_report", "no snapshot, no revival");
  // With a snapshot that still shows the issue open, the same run is revived.
  assert.deepEqual(await reconcileHistoricalQuotaRuns(engine, snapshot, engine.now()), [{ run: r.run, pool: "agy:gemini" }]);
  assert.equal(runs.readRun(dir, r.run).state, "suspended");
});

test("reconcile: agent prose that only mentions quota is not revived as a quota wall (#255, #17)", async (t) => {
  const { reconcileHistoricalQuotaRuns } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, snapshot } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", provider: "agy:gemini", run: "prose" }, engine.now()), engine.now());
  const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
  runs.transition(dir, r.run, "starting", {}, engine.now());
  runs.transition(dir, r.run, "running", { backend: h }, engine.now());
  mem.finish(r.run, "The parser test says quota exceeded handling is wrong.", new Date(engine.now()).toISOString());
  runs.transition(dir, r.run, "ended", { result: { status: "failed", failure: "Tests failed: quota exceeded handling in the parser is wrong." } }, engine.now());
  runs.transition(dir, r.run, "no_report", { note: "no report" }, engine.now());
  assert.deepEqual(await reconcileHistoricalQuotaRuns(engine, snapshot, engine.now()), []);
  assert.equal(runs.readRun(dir, r.run).state, "no_report");
});

test("reconcile: an already-published quota-failed report is cancelled and requeued as a continuation", async (t) => {
  // Quota-detection accuracy case: a published quota-failed report resumes the work instead of
  // only getting its label fixed, while a published non-quota failure is left alone.
  const { reconcileHistoricalQuotaRuns } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, snapshot } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const banner = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
  const publishedRun = (id, issueNo, { status = "failed", summary = banner } = {}) => {
    const rr = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: issueNo, role: "implementer", provider: "agy:gemini", run: id }, engine.now()), engine.now());
    const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": rr.run }, prompt: "work" });
    runs.transition(dir, rr.run, "starting", {}, engine.now());
    runs.transition(dir, rr.run, "running", { backend: h }, engine.now());
    runs.transition(dir, rr.run, "ended", { result: { status, summary } }, engine.now());
    runs.transition(dir, rr.run, "reported", {}, engine.now());
    runs.transition(dir, rr.run, "published", { delivery: { published: { published: true, state: "Blocked" } } }, engine.now());
    return rr;
  };
  const q = publishedRun("pub-q", 12);
  const x = publishedRun("pub-x", 13, { summary: "Tests still fail on main." });
  const out = await reconcileHistoricalQuotaRuns(engine, snapshot, engine.now());
  assert.deepEqual(out, [{ run: q.run, pool: "agy:gemini" }], "only the quota-caused report is requeued");
  assert.equal(runs.readRun(dir, q.run).state, "cancelled");
  assert.equal(runs.readRun(dir, x.run).state, "published", "a published non-quota failure is left alone");
  const queued = readQueue(dir);
  assert.equal(queued.length, 1);
  assert.deepEqual([queued[0].job.role, queued[0].job.issue, queued[0].job.continuation], ["implementer", 12, true]);
});

test("resume: one run's backend error does not stall its siblings, and a failed send clears its probe intent", async (t) => {
  // Quota-detection accuracy case: a flaky backend call must not stall every resumption, and a
  // probe that was never delivered must not starve its siblings on the pool.
  const { resumeSuspended } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, snapshot } = setup(t, { issues: [issue(12, ["Ready"]), issue(13, ["Ready"]), issue(14, ["Ready"]), issue(15, ["Ready"]), issue(16, ["Ready"])] });
  // Two pools: the probe gate allows only one resumed run per pool per probe window, so the send-failure half
  // runs on codex, where no claude probe blocks it.
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "claude", providers: ["claude", "codex"], roles: {}, capacity: { ...engine.config.dispatch.capacity, implementer: 5 } } };
  const suspendedRun = (id, issueNo, provider = "claude") => {
    const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: issueNo, role: "implementer", provider, run: id }, engine.now()), engine.now());
    const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
    runs.transition(dir, r.run, "starting", {}, engine.now());
    runs.transition(dir, r.run, "running", { backend: h }, engine.now());
    runs.transition(dir, r.run, "ended", {}, engine.now());
    runs.transition(dir, r.run, "suspended", { suspension: { pool: provider, failures: 1, detail: `${provider} quota exhausted`, autoResume: true } }, engine.now());
    mem.fail(r.run, "backend failure");
    return { run: r.run, handle: h };
  };
  const a = suspendedRun("s-a", 12);
  const b = suspendedRun("s-b", 13);
  const c = suspendedRun("s-c", 14);
  // The first run's backend throws on status: its sibling still resumes. c stays suspended behind the quota
  // probe b just claimed on claude, not behind a's error.
  const realStatus = mem.status.bind(mem);
  mem.status = (h) => {
    if (h.agentId === a.handle.agentId) throw new Error("daemon hiccup");
    return realStatus(h);
  };
  assert.deepEqual((await resumeSuspended(engine, snapshot, null)).map((x) => x.run), [b.run]);
  assert.equal(runs.readRun(dir, a.run).state, "suspended");
  assert.equal(runs.readRun(dir, b.run).state, "running");
  assert.equal(runs.readRun(dir, c.run).state, "suspended");
  mem.status = realStatus;
  // The next run's send throws a non-quota error: it keeps its suspension but loses its probe intent, and its
  // sibling on the same pool still resumes.
  const d = suspendedRun("s-d", 15, "codex");
  const e = suspendedRun("s-e", 16, "codex");
  const realSend = mem.send.bind(mem);
  mem.send = (h, text, opts) => {
    if (h.agentId === d.handle.agentId) throw new Error("send failed");
    return realSend(h, text, opts);
  };
  assert.deepEqual((await resumeSuspended(engine, snapshot, null)).map((x) => x.run), [e.run]);
  assert.equal(runs.readRun(dir, d.run).state, "suspended");
  assert.equal(runs.readRun(dir, d.run).suspension.intent, null, "a failed send leaves no phantom probe");
  assert.equal(runs.readRun(dir, e.run).state, "running");
  mem.send = realSend;
});

test("quota-suspended verifier on changed or unverifiable head is superseded even without quota, queues once, and verifies when quota returns (#718)", async (t) => {
  const { recordQuotaRejection, resumeSuspended } = await import("../workflow/lib/engine/recovery.mjs");
  const { readQueue } = await import("../workflow/lib/engine/store.mjs");
  const { readStalls } = await import("../workflow/lib/engine/stalls.mjs");
  const OLD = "1".repeat(40);
  const NEW = "2".repeat(40);
  const pr = {
    number: 715, title: "Fix", state: "OPEN", isDraft: false,
    headRefName: "agent/issue-715", headRefOid: NEW, mergeable: "MERGEABLE",
    labels: [{ name: "PendingReview" }], comments: [], statusCheckRollup: [{ conclusion: "SUCCESS", status: "COMPLETED" }],
  };
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(715, ["PendingReview"])], prs: [pr] });
  const now = engine.now();

  // Record active quota rejection on claude so quota is unavailable.
  recordQuotaRejection(dir, { pool: "claude", retryAt: now + 30 * 60_000, detail: "claude quota exhausted", failures: 1 }, now);

  // Create a quota-suspended verifier targeting OLD head (changed).
  const vOld = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 715, pr: 715, role: "verifier", provider: "claude", run: "v-old-head" }, now), now);
  const handle = await mem.create({ prompt: "verify", labels: { "apm.run": vOld.run } });
  runs.transition(dir, vOld.run, "starting", { targetHead: OLD, backend: handle }, now);
  runs.transition(dir, vOld.run, "suspended", { suspension: { pool: "claude", retryAt: now + 30 * 60_000, failures: 1 } }, now);

  // Missing snapshot must wait instead of cancelling.
  assert.deepEqual(await resumeSuspended(engine, null, null), []);
  assert.equal(runs.readRun(dir, vOld.run).state, "suspended");

  // With snapshot confirming NEW head, tick supersedes vOld even while quota is unavailable, queues exactly one verifier for NEW, and records no stall.
  advance(10_000);
  await tick(engine);
  const cancelled = runs.readRun(dir, vOld.run);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.routed?.next, "none");
  assert.match(cancelled.note, /obsolete head/);
  assert.equal(mem.byRun(vOld.run).archived, true);
  assert.equal(readStalls(engine.state).length, 0, "superseded run records no stall");
  assert.equal(readQueue(engine.state).filter((q) => q.job.role === "verifier" && q.job.pr === 715).length, 1, "one verifier queued while quota unavailable");

  // Repeated tick while quota is still unavailable keeps exactly one queued job and creates no duplicate runs.
  advance(10_000);
  await tick(engine);
  assert.equal(readQueue(engine.state).filter((q) => q.job.role === "verifier" && q.job.pr === 715).length, 1);
  assert.equal(runs.listRuns(dir, { role: "verifier", pr: 715 }).length, 1);

  // Once quota returns, the queued verifier starts on NEW head and can eventually verify it.
  advance(35 * 60_000);
  await tick(engine);
  const live = runs.listRuns(dir, { role: "verifier", pr: 715 }).find((r) => r.run !== vOld.run);
  assert.ok(live, "fresh verifier started after quota returned");
  assert.equal(live.state, "running");
  assert.equal(live.targetHead, NEW);
  mem.finish(live.run, report({ run: live.run, role: "verifier", issue: 715, pr: 715, status: "pass", next: "maintainer", head: NEW }));
  advance(10_000);
  await tick(engine);
  const done = runs.readRun(dir, live.run);
  assert.equal(done.state, "reported");
  assert.equal(done.result?.status, "pass");
  assert.equal(done.result?.head, NEW);
});

