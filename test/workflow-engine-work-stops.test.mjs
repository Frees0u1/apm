// Engine ticks that stop, adopt or drain work: closed work, orphans, drain, hard off and the post-merge sync-main (workflow/lib/engine/work-stops.mjs).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { pause as pauseCmd, resume as resumeCmd } from "../workflow/lib/config/commands.mjs";
import { requeueStoppedRuns } from "../workflow/lib/engine/control.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import * as signals from "../workflow/lib/engine/signals.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { lostRunsFromLedger } from "../workflow/lib/config/migrate.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import { readStalls } from "../workflow/lib/engine/stalls.mjs";
import { readQueue, tick } from "../workflow/lib/engine/tick.mjs";
import { enqueueJobs, GONE_GRACE_MS } from "../workflow/lib/engine/queue.mjs";
import { bare, config, issue, report, setup, stalledDecisions } from "./engine-tick-helper.mjs";

test("tick: a v1 ledger line for closed work rebuilds a lost run through lostRunsFromLedger and starts nothing (A12)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [] });
  fs.writeFileSync(path.join(dir, "agents.md"), `#64 implementer running -> report · since 2026-12-06T09:00:00Z · id:abcdef12 · provider:claude · run:r64\n`);
  const lost = lostRunsFromLedger(dir, { repo: "acme/widgets", now: engine.now() });
  assert.equal(lost.length, 1);
  assert.equal(lost[0].run, "r64");
  assert.equal(lost[0].state, "lost");
  assert.equal(lost[0].role, "implementer");
  assert.equal(lost[0].ref.issue, 64);
  // Create the run records the way applyMigration does.
  for (const r of lost) if (!runs.readRun(dir, r.run)) runs.createRun(dir, r, engine.now());
  const t1 = await tick(engine);
  assert.deepEqual(t1.started, [], "closed work from the ledger starts nothing");
  assert.equal(mem.agents.size, 0);
  assert.equal(runs.readRun(dir, "r64").state, "lost");
  advance(GONE_GRACE_MS);
  const t2 = await tick(engine);
  assert.deepEqual(t2.started, [], "still nothing after the gone grace");
  assert.equal(mem.agents.size, 0);
  assert.equal(runs.readRun(dir, "r64").state, "lost");
});

test("tick: a Working issue without a run takes no slot; it is adopted as a lost run that stalls, never retried by itself (A12)", async (t) => {
  const { dir, engine, advance } = setup(t, { launcher: false, issues: [issue(12, ["Ready"]), issue(88, ["Working"])], prs: [] });
  const t1 = await tick(engine);
  assert.deepEqual(t1.orphans.map((o) => o.issue), [88]);
  assert.deepEqual(t1.signals.filter((s) => s.startsWith("ready:")), ["ready:implementer:issue-12"]);
  const orphan = runs.listRuns(dir, { issue: 88 })[0];
  assert.equal(orphan.state, "lost");
  assert.equal(orphan.startedBy.kind, "orphan");
  assert.equal(orphan.routed.next, "stall");
  const open = decisions.openDecisions(dir);
  assert.deepEqual(stalledDecisions(dir), [["stalled", "issue-88", "retry,hold,drop,close"]]);
  assert.match(open[0].question, /The work stopped: it is Working on GitHub, but no agent works on it/);
  assert.match(runs.readRun(dir, orphan.run).note, new RegExp(`^stalled: decision ${open[0].id}$`), "the run note only points at the decision");
  // Adopted once: later ticks add no run and no decision.
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.orphans, []);
  assert.equal(runs.listRuns(dir, { issue: 88 }).length, 1);
  assert.equal(decisions.openDecisions(dir).length, 1);
  // Starting the orphan's implementer creates an agent: the maintainer's answer, not the supervisor's.
  assert.throws(() => decisions.decide(dir, open[0].id, "retry", { by: "supervisor:1", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  decisions.decide(dir, open[0].id, "retry", { by: "alice" });
  advance(30_000);
  await tick(engine);
  assert.equal(decisions.readDecision(dir, open[0].id).status, "applied");
  assert.deepEqual(readStalls(filesState(dir)), []);
  assert.equal(implementers.readBinding(filesState(dir), 88).inbox[0].key, `decision:${open[0].id}`);
});

test("closed work: a live verifier on a merged PR is stopped after the grace, releasing its workspace (live acceptance)", async () => {
  const { stopClosedWork } = await import("../workflow/lib/engine/work-stops.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-gone-"));
  let clock = Date.parse("2026-12-06T14:44:00Z");
  const archived = [];
  const archivedWorkspaces = [];
  const engine = {
    dir, state: filesState(dir),
    repo: "acme/widgets",
    config,
    now: () => clock,
    backends: {
      memory: {
        archive: async (h) => archived.push(h.agentId),
        archiveWorkspace: async (id) => archivedWorkspaces.push(id),
      },
    },
  };
  const mk = (role, ref, agentId, workspaceId = null) => {
    const r = runs.newRun({ repo: "acme/widgets", ...ref, role, phase: runs.ROLE_PHASE[role], startedBy: { kind: "engine" } }, clock);
    r.state = "running";
    r.backend = { kind: "memory", agentId, ...(workspaceId ? { workspaceId } : {}) };
    runs.createRun(dir, r, clock);
    return r.run;
  };
  const verifier = mk("verifier", { issue: 183, pr: 186 }, "v1", "ws-183");
  const live = mk("implementer", { issue: 7, pr: null }, "i1", "ws-7");
  const snap = (at) => ({ at: new Date(at).toISOString(), issues: [issue(7, ["Working"])], prs: [] });
  assert.deepEqual(await stopClosedWork(engine, snap(clock), runs.listRuns(dir)), []);
  assert.ok(runs.readRun(dir, verifier).goneAt);
  clock += GONE_GRACE_MS;
  const out = await stopClosedWork(engine, snap(clock), runs.listRuns(dir));
  assert.deepEqual(out.map((x) => x.run), [verifier]);
  assert.equal(runs.readRun(dir, verifier).state, "cancelled");
  assert.match(runs.readRun(dir, verifier).note, /PR #186 is not open/);
  assert.deepEqual(archived, ["v1"]);
  assert.deepEqual(archivedWorkspaces, ["ws-183"]);
  assert.equal(runs.readRun(dir, live).state, "running");
});

test("closed work: GitHub saying closed stops a run and retires a binding at once; open or a failed read keeps the grace", async () => {
  const { stopClosedWork } = await import("../workflow/lib/engine/work-stops.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-gone-"));
  const clock = Date.parse("2026-12-06T14:44:00Z");
  const answers = new Map();
  const asked = [];
  const engine = {
    dir, state: filesState(dir), repo: "acme/widgets", config, now: () => clock,
    gh: { json: (...args) => { const n = Number(args[1].split("/").at(-1)); asked.push(n); const a = answers.get(n); if (a instanceof Error) throw a; return a && { number: n, repository_url: "https://api.github.com/repos/Acme/Widgets", ...a }; } },
  };
  const mk = (pr) => {
    const r = runs.newRun({ repo: "acme/widgets", issue: pr, pr, role: "verifier", phase: runs.ROLE_PHASE.verifier, startedBy: { kind: "engine" } }, clock);
    r.state = "running";
    runs.createRun(dir, r, clock);
    return r.run;
  };
  const closed = mk(11), open = mk(12), failed = mk(13), moved = mk(14);
  answers.set(14, { state: "open", repository_url: "https://api.github.com/repos/acme/elsewhere" }); // transferred: redirect answer
  answers.set(11, { state: "closed" });
  answers.set(12, { state: "open" });
  answers.set(13, new Error("HTTP 502"));
  const snap = { at: new Date(clock).toISOString(), issues: [], prs: [] };
  const out = await stopClosedWork(engine, snap, runs.listRuns(dir));
  assert.deepEqual(out.map((x) => x.run), [closed]);
  assert.equal(runs.readRun(dir, closed).state, "cancelled");
  assert.equal(runs.readRun(dir, open).state, "running");
  assert.equal(runs.readRun(dir, open).goneAt ?? null, null);
  assert.equal(runs.readRun(dir, failed).state, "running");
  assert.ok(runs.readRun(dir, failed).goneAt); // a failed read falls back to the grace
  assert.ok(runs.readRun(dir, moved).goneAt); // an answer about another repository is no answer: the grace applies
});

test("tick: drain (graceful off) lets live implementer and verifier finish and report, but starts nothing routed (#199)", async (t) => {
  const openPr = { number: 50, title: "PR 50", isDraft: false, author: { login: "bot" }, headRefName: "agent/issue-11", baseRefName: "main", isCrossRepository: false, headRefOid: "a".repeat(40), labels: [{ name: "PendingReview" }], comments: [], reviewItems: [], complete: true };
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(10, ["Ready"]), issue(11, ["PendingReview"]), issue(12, ["Ready"])], prs: [openPr] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-drain-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  engine.store = store;

  // Start implementer (issue 10) and verifier (PR 50).
  const t1 = await tick(engine);
  assert.deepEqual(t1.started.map((s) => s.job.role).sort(), ["implementer", "verifier"]);
  const imp = t1.started.find((s) => s.job.role === "implementer").run;
  const ver = t1.started.find((s) => s.job.role === "verifier").run;

  // Graceful off (drain).
  const p = pauseCmd(store, { by: "alice", reason: "before release" });
  assert.equal(p.entry.drain, true);

  // Both finish with reports that normally route to verifier and revise.
  mem.finish(imp, report({ role: "implementer", issue: 10, pr: 51, status: "awaiting-approval", next: "verify", run: imp }));
  mem.finish(ver, report({ role: "verifier", issue: 11, pr: 50, status: "fail", next: "implementer", head: "a".repeat(40), run: ver }));
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  assert.equal(runs.readRun(dir, imp).state, "reported");
  assert.equal(runs.readRun(dir, ver).state, "reported");
  assert.equal(t2.routed.length, 2);
  // Nothing starts while draining/off — neither issue 12 nor the routed verifier/revise jobs.
  assert.deepEqual(t2.started, []);
  // Routed work is preserved for when the engine resumes: the verifier in the queue, the revise in issue 11's inbox.
  const qRoles = readQueue(dir).map((q) => `${q.job.role}:${q.job.pr}`).sort();
  assert.deepEqual(qRoles, ["verifier:51"]);
  assert.deepEqual(implementers.readBinding(filesState(dir), 11).inbox.map((e) => [e.kind, e.source, e.head]), [["revise", "verifier", "a".repeat(40)]]);
  // Engine signal notifies the supervisor.
  assert.ok(signals.pendingSignals(dir).some((s) => s.key === `engine:pause:${p.entry.id}` && /never resume without the maintainer/.test(s.text)));
});

test("tick: hard off stops and archives live implementer and verifier within one tick, and resume continues both (#199)", async (t) => {
  const openPr = { number: 50, title: "PR 50", isDraft: false, author: { login: "bot" }, headRefName: "agent/issue-11", baseRefName: "main", isCrossRepository: false, headRefOid: "a".repeat(40), labels: [{ name: "PendingReview" }], comments: [], reviewItems: [], complete: true };
  const { dir, mem, engine, built, advance } = setup(t, { issues: [issue(10, ["Ready"]), issue(11, ["PendingReview"])], prs: [openPr] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-hardoff-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  engine.store = store;

  // Start implementer (issue 10) and verifier (PR 50).
  const t1 = await tick(engine);
  assert.deepEqual(t1.started.map((s) => s.job.role).sort(), ["implementer", "verifier"]);
  const [r1, r2] = t1.started.map((s) => s.run);

  // Hard off (`pause --now`).
  const p = pauseCmd(store, { by: "alice", reason: "release freeze", now: true });
  assert.equal(p.entry.hard, true);
  assert.equal(p.entry.drain, false);

  // Within one tick: both are cancelled with "stopped by alice: hard off", archived on the backend, and recorded on the pause entry.
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  assert.equal(t2.hardStopped.length, 2);
  assert.deepEqual(t2.started, []);
  for (const id of [r1, r2]) {
    const r = runs.readRun(dir, id);
    assert.equal(r.state, "cancelled");
    assert.equal(r.note, "stopped by alice: hard off");
    assert.equal(mem.byRun(id).archived, true);
  }
  const activeAgents = (await mem.list({ labels: { "apm.repo": "acme/widgets" } })).filter((a) => !a.archived);
  assert.equal(activeAgents.length, 0);

  const savedPause = store.runtime({ kind: "pause" }).find((e) => e.id === p.entry.id);
  assert.equal(savedPause.stopped.length, 2);

  // Resume: requeues both as continuations (`continuation: true`), and the next tick starts both.
  const resumed = resumeCmd(store, { by: "alice" });
  const stopped = resumed.removed.flatMap((e) => e.stopped || []);
  const { queued } = requeueStoppedRuns(dir, stopped, { by: "alice", now: engine.now() });
  assert.equal(queued.length, 2);
  assert.ok(queued.every((j) => j.continuation === true && j.attempt === 2 && j.handoffFrom?.agentId));

  advance(30_000);
  const t3 = await tick(engine);
  assert.deepEqual(t3.errors, []);
  assert.deepEqual(t3.started.map((s) => s.job.role).sort(), ["implementer", "verifier"]);
  // The verifier continues as a continuation of PR 50; issue 10's stopped turn goes to its bound implementer's inbox and
  // its next turn replaces the archived session on the same model, carrying the old conversation.
  const continued = built.slice(2);
  const ver = continued.find((b) => b.job.role === "verifier");
  assert.equal(ver.job.continuation, true);
  assert.equal(ver.job.pr, 50);
  const imp = continued.find((b) => b.job.role === "implementer");
  assert.equal(imp.job.issue, 10);
  assert.equal(imp.job.turn.kind, "implement");
  const next = t3.started.find((s) => s.job.role === "implementer").run;
  assert.ok(readEvents(dir, { run: next }).some((e) => e.kind === "run.handoff" && e.context === "fork" && e.from === t1.started.find((s) => s.job.role === "implementer").run));
  assert.equal(implementers.readBinding(filesState(dir), 10).agent.agentId, mem.byRun(next).handle.agentId);
});

test("tick: hard-off stopped snapshots survive plain pause, expiry, and preserve hand-queued provider jobs (#199)", async (t) => {
  const { dir, engine, advance } = setup(t, { issues: [issue(10, ["Ready"])] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-hardoff-edge-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  engine.store = store;

  // pause --now rejects --for / --until.
  assert.throws(() => pauseCmd(store, { by: "alice", now: true, for: "1h" }), /cannot be combined with --for or --until/);

  // Start implementer (issue 10), hard off, stop within one tick.
  const t1 = await tick(engine);
  assert.equal(t1.started.length, 1);
  const p1 = pauseCmd(store, { by: "alice", now: true });
  advance(30_000);
  await tick(engine);
  assert.equal(store.runtime({ kind: "pause" }).find((e) => e.id === p1.entry.id).stopped.length, 1);

  // Plain pause after hard off preserves the stopped snapshots.
  const p2 = pauseCmd(store, { by: "alice", reason: "switch to drain" });
  assert.equal(p2.entry.drain, true);
  assert.equal(p2.entry.stopped.length, 1);

  // Hand-queued job with explicit provider is preserved by requeueStoppedRuns.
  const customJob = { role: "implementer", issue: 10, pr: null, phase: "implement", attempt: 1, provider: "codex" };
  enqueueJobs(dir, [customJob], engine.now());
  requeueStoppedRuns(dir, p2.entry.stopped, { by: "alice", now: engine.now() });
  const q = readQueue(dir);
  assert.equal(q.length, 1);
  assert.equal(q[0].job.provider, "codex");

  // If a pause with stopped runs expires (e.g. via extendRuntime), the next tick requeues them before dropping it.
  store.extendRuntime(p2.entry.id, new Date(engine.now() + 60_000).toISOString(), { by: "alice" });
  advance(120_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  assert.equal(store.runtime({ kind: "pause" }).length, 0);
});

const liveGh = (repo, answers) => ({
  async json(...args) {
    if (args[0] === "api" && Object.hasOwn(answers, args[1])) {
      const v = answers[args[1]];
      if (v instanceof Error) throw v;
      return v;
    }
    return null;
  },
});

test("post-merge sync-main: stale snapshot discards queued sync-main turn without launching or stalling (#711 AC-1)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, {
    issues: [issue(612, ["Ready"])],
    prs: [bare(709, 612)],
  });
  // Seed an existing implementer binding.
  enqueueJobs(dir, [{ role: "implementer", issue: 612, phase: "implement" }], engine.now());
  await tick(engine);
  const seed = runs.listRuns(dir, { role: "implementer", issue: 612 }).at(-1);
  mem.finish(seed.run, report({ role: "implementer", issue: 612, pr: 709, status: "awaiting-approval", next: "verify", head: "a".repeat(40) }));
  advance(10_000);
  await tick(engine);
  const before = runs.listRuns(dir, { role: "implementer", issue: 612 }).length;

  // Snapshot is stale (still shows issue and PR open), but live GitHub confirms PR merged and issue closed.
  engine.gh = liveGh(engine.repo, {
    "repos/{owner}/{repo}/pulls/709": { number: 709, state: "closed", merged_at: "2026-12-14T12:59:02Z", head: { sha: "a".repeat(40) }, base: { repo: { full_name: engine.repo } } },
    "repos/{owner}/{repo}/issues/612": { number: 612, state: "closed", repository_url: `https://api.github.com/repos/${engine.repo}`, labels: [] },
  });
  implementers.postEvent(engine.state, 612, { key: "sync-main:709:1", kind: "sync-main", head: "f".repeat(40), pr: 709, source: "merge", text: "Sync main" }, engine.now());
  advance(10_000);
  const res = await tick(engine);

  assert.equal(runs.listRuns(dir, { role: "implementer", issue: 612 }).length, before, "no sync-main run launched");
  assert.equal(implementers.readBinding(engine.state, 612), null, "binding retired");
  assert.equal(readStalls(engine.state).length, 0, "no stall recorded");
  assert.equal(decisions.openDecisions(dir).length, 0, "no decision opened");
  assert.ok(res.dropped.some((d) => d.job?.issue === 612 && d.job?.phase === "sync-main"), "drop recorded");
});

test("post-merge sync-main: late failed report and no_report settle without stalling or re-creating binding (#711 AC-2)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, {
    issues: [issue(612, ["Ready"])],
    prs: [bare(709, 612)],
  });
  enqueueJobs(dir, [{ role: "implementer", issue: 612, phase: "implement" }], engine.now());
  await tick(engine);
  const seed = runs.listRuns(dir, { role: "implementer", issue: 612 }).at(-1);
  mem.finish(seed.run, report({ role: "implementer", issue: 612, pr: 709, status: "awaiting-approval", next: "verify", head: "a".repeat(40) }));
  advance(10_000);
  await tick(engine);

  // Admit a sync-main turn while PR is still open (no live gh yet).
  implementers.postEvent(engine.state, 612, { key: "sync-main:709:late", kind: "sync-main", head: "f".repeat(40), pr: 709, source: "merge", text: "Sync main" }, engine.now());
  advance(10_000);
  await tick(engine);
  const syncRun = runs.listRuns(dir, { role: "implementer", issue: 612 }).at(-1);
  assert.equal(syncRun.phase, "sync-main");
  assert.equal(syncRun.state, "running");

  // Meanwhile PR merges and issue closes; binding was even retired, and the implementer reports failed.
  implementers.unbind(engine.state, 612, engine.now(), "already retired");
  engine.gh = liveGh(engine.repo, {
    "repos/{owner}/{repo}/pulls/709": { number: 709, state: "closed", merged_at: "2026-12-14T12:59:02Z", head: { sha: "a".repeat(40) }, base: { repo: { full_name: engine.repo } } },
    "repos/{owner}/{repo}/issues/612": { number: 612, state: "closed", repository_url: `https://api.github.com/repos/${engine.repo}`, labels: [] },
  });
  mem.finish(seed.run, report({ run: syncRun.run, role: "implementer", issue: 612, pr: 709, status: "failed", next: "retry", summary: "PR already merged and head branch gone" }));
  advance(10_000);
  await tick(engine);

  const routedRun = runs.readRun(dir, syncRun.run);
  assert.equal(routedRun.routed?.next, "none", "late sync-main failure settled with next=none");
  assert.match(routedRun.note ?? "", /settled without stalling/i);
  assert.equal(implementers.readBinding(engine.state, 612), null, "retired binding is not re-created");
  assert.equal(readStalls(engine.state).length, 0, "no stall recorded");
  assert.equal(decisions.openDecisions(dir).length, 0, "no decision opened");

  // Also cover no_report on a sync-main run when PR merged and issue closed.
  const noRep = runs.createRun(dir, runs.newRun({ repo: engine.repo, issue: 612, pr: 709, role: "implementer", phase: "sync-main" }, engine.now()), engine.now());
  runs.updateRun(dir, noRep.run, { state: "no_report" }, engine.now());
  advance(10_000);
  await tick(engine);
  const routedNoRep = runs.readRun(dir, noRep.run);
  assert.equal(routedNoRep.routed?.next, "none", "late sync-main no_report settled with next=none");
  assert.equal(implementers.readBinding(engine.state, 612), null, "binding still not re-created");
  assert.equal(readStalls(engine.state).length, 0, "no stall recorded for no_report");
});

test("post-merge sync-main: existing implementer stall decision is dismissed on live merge confirmation and closed snapshot, but kept when only PR closed unmerged (#711 AC-3)", async (t) => {
  const { dir, mem, engine, snapshot, advance } = setup(t, {
    issues: [issue(612, ["Ready"]), issue(613, ["Ready"])],
    prs: [bare(709, 612), bare(710, 613)],
  });
  // Create a sync-main implementer stall + open decision.
  enqueueJobs(dir, [{ role: "implementer", issue: 612, phase: "implement" }], engine.now());
  await tick(engine);
  const seed = runs.listRuns(dir, { role: "implementer", issue: 612 }).at(-1);
  mem.finish(seed.run, report({ role: "implementer", issue: 612, pr: 709, status: "awaiting-approval", next: "verify", head: "a".repeat(40) }));
  advance(10_000);
  await tick(engine);
  implementers.postEvent(engine.state, 612, { key: "sync-main:709:stall", kind: "sync-main", head: "f".repeat(40), pr: 709, source: "merge", text: "Sync main" }, engine.now());
  advance(10_000);
  await tick(engine);
  const syncRun = runs.listRuns(dir, { role: "implementer", issue: 612 }).at(-1);
  mem.finish(seed.run, report({ run: syncRun.run, role: "implementer", issue: 612, pr: 709, status: "failed", next: "retry", summary: "head branch gone" }));
  advance(10_000);
  await tick(engine);
  assert.equal(readStalls(engine.state).length, 1, "stall recorded before live confirmation");
  assert.equal(decisions.openDecisions(dir).length, 1, "decision opened before live confirmation");

  // Next tick still has a stale snapshot (issue and PR still open), but live GitHub confirms merged + closed.
  engine.gh = liveGh(engine.repo, {
    "repos/{owner}/{repo}/pulls/709": { number: 709, state: "closed", merged_at: "2026-12-14T12:59:02Z", head: { sha: "a".repeat(40) }, base: { repo: { full_name: engine.repo } } },
    "repos/{owner}/{repo}/issues/612": { number: 612, state: "closed", repository_url: `https://api.github.com/repos/${engine.repo}`, labels: [] },
  });
  advance(10_000);
  await tick(engine);
  assert.equal(readStalls(engine.state).length, 0, "obsolete sync-main stall cleared under stale snapshot");
  assert.equal(implementers.readBinding(engine.state, 612), null, "binding retired");
  assert.equal(decisions.openDecisions(dir).length, 0, "existing stall decision dismissed");

  // Snapshot-based implementer stall reconciliation:
  // 1) PR closed unmerged while its issue stays open -> stall must stay.
  const { openStallDecisions } = await import("../workflow/lib/engine/stalled.mjs");
  implementers.stallBinding(engine.state, 613, "manual stall on issue", engine.now());
  openStallDecisions(engine, snapshot, engine.now());
  assert.equal(readStalls(engine.state).length, 1);
  assert.equal(decisions.openDecisions(dir).length, 1);

  snapshot.prs = []; // PR closed unmerged while the issue stays in snapshot.issues
  openStallDecisions(engine, snapshot, engine.now() + 1000);
  assert.equal(readStalls(engine.state).length, 1, "implementer stall kept when issue is still open");
  assert.equal(decisions.openDecisions(dir).length, 1, "decision kept when issue is still open");

  // 2) Issue closes in snapshot -> stall cleared, binding.stall cleared, decision dismissed.
  snapshot.issues = [];
  openStallDecisions(engine, snapshot, engine.now() + 2000);
  assert.equal(readStalls(engine.state).length, 0, "implementer stall cleared when issue closed in snapshot");
  assert.equal(implementers.readBinding(engine.state, 613)?.stall, null, "binding.stall cleared consistently");
  assert.equal(decisions.openDecisions(dir).length, 0, "decision dismissed when issue closed in snapshot");
});

test("post-merge sync-main: open PR or unmerged PR preserves sync-main retry and stall behavior (#711 AC-4)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, {
    issues: [issue(614, ["Ready"])],
    prs: [bare(711, 614)],
  });
  enqueueJobs(dir, [{ role: "implementer", issue: 614, phase: "implement" }], engine.now());
  await tick(engine);
  const seed = runs.listRuns(dir, { role: "implementer", issue: 614 }).at(-1);
  mem.finish(seed.run, report({ role: "implementer", issue: 614, pr: 711, status: "awaiting-approval", next: "verify", head: "a".repeat(40) }));
  advance(10_000);
  await tick(engine);

  // Live GitHub says PR and issue are still open.
  engine.gh = liveGh(engine.repo, {
    "repos/{owner}/{repo}/pulls/711": { number: 711, state: "open", merged_at: null, head: { sha: "a".repeat(40) }, base: { repo: { full_name: engine.repo } } },
    "repos/{owner}/{repo}/issues/614": { number: 614, state: "open", repository_url: `https://api.github.com/repos/${engine.repo}`, labels: ["Working"] },
  });
  implementers.postEvent(engine.state, 614, { key: "sync-main:711:open", kind: "sync-main", head: "f".repeat(40), pr: 711, source: "merge", text: "Sync main" }, engine.now());
  advance(10_000);
  await tick(engine);

  const syncRun = runs.listRuns(dir, { role: "implementer", issue: 614 }).at(-1);
  assert.equal(syncRun.phase, "sync-main", "sync-main turn admitted for open PR");
  assert.equal(syncRun.state, "running");

  mem.finish(seed.run, report({ run: syncRun.run, role: "implementer", issue: 614, pr: 711, status: "failed", next: "retry", summary: "merge conflict in src/app.ts" }));
  advance(10_000);
  await tick(engine);

  assert.equal(runs.readRun(dir, syncRun.run).routed?.next, "stall", "open PR sync-main failure still stalls");
  assert.equal(readStalls(engine.state).length, 1, "stall recorded for open PR");
  assert.equal(decisions.openDecisions(dir).length, 1, "decision opened for open PR");
});
