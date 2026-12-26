// Engine ticks that launch and send turns: createAgent and confinement, create failures, reused implementers, the start hold and the launch gates (workflow/lib/engine/launch.mjs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ignore } from "../shared/ignore.mjs";
import { placeholderValues } from "../workflow/lib/agysettings.mjs";
import { compile } from "../workflow/lib/policy.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { archiveAgents } from "../workflow/lib/engine/merge.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import * as signals from "../workflow/lib/engine/signals.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { readEvents, writeJson } from "../workflow/lib/engine/store.mjs";
import { attentionRuns } from "../workflow/lib/engine/cli.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import { readStalls } from "../workflow/lib/engine/stalls.mjs";
import { readQueue, tick } from "../workflow/lib/engine/tick.mjs";
import { enqueueJobs } from "../workflow/lib/engine/queue.mjs";
import { bare, config, issue, report, setup, stalledDecisions } from "./engine-tick-helper.mjs";

test("tick: an implementer launch whose create() throws is retried on the same turn, then stalls (never silent)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  mem.create = () => {
    throw new Error("boom");
  };
  const t1 = await tick(engine);
  const first = t1.started[0].run;
  assert.equal(runs.readRun(dir, first).state, "failed");
  assert.deepEqual(attentionRuns(runs.listRuns(dir)).map((r) => r.run), [first]);
  advance(30_000);
  const t2 = await tick(engine);
  assert.equal(runs.readRun(dir, first).routed.next, "retry");
  assert.ok(signals.pendingSignals(dir).some((s) => s.key === `run:${first}:failed`));
  assert.equal(t2.started.length, 1, "the turn is sent again");
  advance(30_000);
  assert.equal((await tick(engine)).started.length, 1);
  advance(30_000);
  assert.equal((await tick(engine)).started.length, 0);
  assert.match(implementers.readBinding(filesState(dir), 12).stall.reason, /could not be recovered 3 times in a row \(failed to start \(start failed: boom\)\)/);
  assert.deepEqual(stalledDecisions(dir), [["stalled", "issue-12", "retry,hold,drop,close"]]);
  assert.deepEqual(attentionRuns(runs.listRuns(dir)), []);
});

test("a revision reuses its implementer, rejects the previous turn, and reconciles a lost send receipt", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])], prs: [bare(55, 12)] });
  const build = engine.launcher.build;
  engine.launcher.build = (...args) => ({ ...build(...args), worktreeKey: "issue-12" });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "design-review", next: "maintainer" }), new Date(engine.now()).toISOString());
  await tick(engine);
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  const send = mem.send;
  mem.send = (...args) => { send(...args); throw new Error("reply disconnected"); };
  const revision = (await tick(engine)).started[0].run;
  assert.equal(runs.readRun(dir, revision).state, "starting");
  assert.equal(mem.agents.size, 1);
  mem.send = send;
  await tick(engine);
  assert.equal(runs.readRun(dir, revision).state, "running");
  assert.deepEqual(await archiveAgents(engine, { issue: 12 }), [], "the prior run cannot archive the shared agent");
  assert.equal(mem.byRun(first).archived, false);
  assert.equal(mem.sent.length, 1);
  advance(1000);
  mem.byRun(first).status = "idle";
  assert.deepEqual((await tick(engine)).collected, []);
  mem.finish(first, report({ role: "implementer", run: revision, issue: 12, pr: 55, status: "awaiting-approval", next: "verify" }), new Date(engine.now()).toISOString());
  await tick(engine);
  assert.equal(runs.readRun(dir, revision).result.run, revision);
});

test("a revise falls back to an earlier reusable implementer when the latest attempt failed (#243)", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])], prs: [bare(55, 12)] });
  const build = engine.launcher.build;
  engine.launcher.build = (...args) => ({ ...build(...args), worktreeKey: "issue-12" });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "design-review", next: "maintainer" }), new Date(engine.now()).toISOString());
  await tick(engine);
  // A later attempt that failed to start (no handle) must not block reuse of the earlier session.
  const bad = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 55, role: "implementer", phase: "revise", run: "bad1" }, engine.now()), engine.now());
  runs.transition(dir, bad.run, "failed", { note: "start failed" }, engine.now());
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  const revision = (await tick(engine)).started[0].run;
  assert.equal(runs.readRun(dir, revision).backend.agentId, runs.readRun(dir, first).backend.agentId);
  assert.equal(mem.agents.size, 1);
});

test("memory backend: create() invokes preConfine with the worktree dir before the agent exists", async () => {
  const mem = memoryBackend();
  const seen = [];
  const handle = mem.create({
    labels: { "apm.repo": "acme/widgets", "apm.run": "r1" }, prompt: "work", cwd: "/tmp/wt-1",
    preConfine: (dir) => { seen.push([dir, mem.agents.size]); },
  });
  assert.deepEqual(seen, [["/tmp/wt-1", 0]], "confined before any agent was created");
  assert.ok(mem.agents.has(handle.agentId));
});

test("createAgent: a fresh-worktree build is confined before the agent starts", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-wt-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // A linked worktree (the primary checkout gets only the deny rules every role shares).
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
  fs.mkdirSync(path.join(base, "primary"));
  git(path.join(base, "primary"), "init", "-q");
  git(path.join(base, "primary"), "commit", "-q", "--allow-empty", "-m", "x");
  const wt = path.join(base, "wt");
  git(path.join(base, "primary"), "worktree", "add", "-q", "-b", "agent/issue-12", wt);
  // A fresh worktree: the engine does not confine before create (the backend makes the worktree), so the
  // backend's preConfine call is the only confinement before the first turn.
  engine.launcher.build = () => ({ prompt: "work", cwd: wt, worktree: { branch: "agent/issue-12" }, worktreeKey: "issue-12", title: "Fix it" });
  const started = (await tick(engine)).started;
  assert.equal(started.length, 1);
  const run = runs.readRun(dir, started[0].run);
  assert.equal(run.state, "running");
  const file = path.join(wt, ".claude", "settings.local.json");
  assert.ok(fs.existsSync(file), "the confinement settings were written into the worktree");
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  const expected = compile(engine.config, "implementer", "claude", placeholderValues(engine.config, wt));
  assert.deepEqual(written.permissions.deny, expected.settings.permissions.deny, "the implementer deny list, before the first turn");
  assert.equal(mem.agents.size, 1);
});

test("createAgent: a confinement failure after create archives the agent, and a failed archive is named in the note", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "apm-wt-"));
  t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
  // A directory that looks like a worktree, with local settings that are not valid JSON: confinement reports a problem.
  execFileSync("git", ["init", "-q"], { cwd: wt });
  fs.mkdirSync(path.join(wt, ".claude"));
  fs.writeFileSync(path.join(wt, ".claude", "settings.local.json"), "{ not json");
  // A backend that makes its own worktree: the engine does not confine before create, and this one never calls preConfine.
  engine.launcher.build = () => ({ prompt: "work", cwd: wt, worktree: { branch: "agent/issue-12" }, worktreeKey: "issue-12", title: "Fix it" });
  mem.create = () => ({ agentId: "a1", cwd: wt });
  mem.archive = async () => {
    throw new Error("daemon unreachable");
  };
  const started = (await tick(engine)).started;
  const run = runs.readRun(dir, started[0].run);
  assert.equal(run.state, "failed");
  assert.match(run.note, /confinement failed: .*settings\.local\.json/);
  assert.match(run.note, /could not be archived and may still be running: daemon unreachable/);
  assert.equal(fs.readFileSync(path.join(wt, ".claude", "settings.local.json"), "utf8"), "{ not json", "the user's file is left untouched");
  const ev = readEvents(dir, { run: run.run }).find((e) => e.kind === "run.archive-failed");
  assert.equal(ev?.agentId, "a1", "an event records the agent that may still be running");
  assert.match(ev.error, /daemon unreachable/);
});

// One start hold for a verifier and a reviewer on every start path.
const reviewable = (number, issueNo) => ({ ...bare(number, issueNo), labels: [{ name: "PendingReview" }] });
const holdSetup = (t) => {
  const s = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [reviewable(30, 12)] });
  implementers.bindAgent(filesState(s.dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", model: "opus", pr: 30 }, "test", s.engine.now());
  return s;
};
const reviewerJob = { role: "reviewer", issue: 12, pr: 30, cause: "review:pr-30:0", attempt: 1, review: { focus: "x", paths: [], head: "f".repeat(40), slot: 0 } };
const reviewerIntent = { provider: "claude", model: "", thinking: null, permission: { mode: "plan" }, paseo: { provider: "claude", model: "", thinking: null } };
const syncEvent = { key: "sync-main:x", kind: "sync-main", head: "f".repeat(40), source: "engine", pr: 30, text: "sync" };

test("start hold: a sync-main event waiting for the implementer keeps the verifier and the reviewer queued; they start once its turn is over (#521)", async (t) => {
  const { dir, engine, advance } = holdSetup(t);
  implementers.postEvent(filesState(dir), 12, syncEvent, engine.now());
  // A stalled binding keeps its event waiting (no turn is sent), so the hold stays visible across the tick.
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, stall: { reason: "x", at: new Date(engine.now()).toISOString() } }));
  enqueueJobs(dir, [{ role: "verifier", issue: 12, pr: 30, cause: "x" }, reviewerJob], engine.now());
  const t1 = await tick(engine);
  assert.deepEqual(t1.errors, []);
  assert.deepEqual(runs.listRuns(dir).filter((r) => ["verifier", "reviewer"].includes(r.role)), [], "no verifier or reviewer starts beside the implementer's waiting event");
  assert.equal(readQueue(dir).length, 2);
  assert.ok(readQueue(dir).every((q) => /implementer of #12/.test(q.reasons?.[0] ?? "")), "each job keeps its hold reason");
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, inbox: [], stall: null }));
  advance(30_000);
  await tick(engine);
  const started = runs.listRuns(dir).map((r) => r.role);
  assert.ok(started.includes("reviewer"), "the reviewer starts once the implementer has no turn and an empty inbox");
  assert.ok(started.includes("verifier"));
});

test("start hold: a PR the snapshot shows CONFLICTING or red holds a reviewer before the event is posted (#521)", async (t) => {
  const { engine } = holdSetup(t);
  const { startHold } = await import("../workflow/lib/engine/delivery.mjs");
  const snap = (pr) => ({ issues: [issue(12, ["PendingReview"])], prs: [{ ...reviewable(30, 12), ...pr }] });
  assert.match(startHold(engine, snap({ mergeable: "CONFLICTING" }), reviewerJob).why, /conflicts/);
  assert.match(startHold(engine, snap({ checkState: "FAILURE" }), reviewerJob).why, /CI is red/);
  assert.equal(startHold(engine, snap({ checkState: "FAILURE" }), { role: "verifier", pr: 30 }).red, true);
  assert.equal(startHold(engine, snap({}), reviewerJob), null);
});

test("start hold: a held reviewer's create intent stays starting, and a suspended one is not re-created (#521)", async (t) => {
  const { dir, mem, engine, advance } = holdSetup(t);
  implementers.postEvent(filesState(dir), 12, syncEvent, engine.now());
  const mk = (id) => runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "reviewer", provider: "claude", run: id }, engine.now()), engine.now());
  const a = mk("rv-start");
  runs.transition(dir, a.run, "starting", { backend: { kind: "memory" }, startIntent: { job: reviewerJob, decision: reviewerIntent } }, engine.now());
  const b = mk("rv-susp");
  runs.transition(dir, b.run, "starting", { startIntent: { job: reviewerJob, decision: reviewerIntent } }, engine.now());
  runs.transition(dir, b.run, "suspended", { backend: { kind: "memory" }, suspension: { pool: "claude", failures: 1 } }, engine.now());
  advance(60_000);
  await tick(engine);
  const startRun = runs.readRun(dir, a.run);
  assert.equal(startRun.state, "starting");
  assert.match(startRun.note, /^waiting: the implementer of #12/);
  assert.equal(runs.readRun(dir, b.run).state, "suspended");
  assert.equal([...mem.agents.values()].filter((x) => ["rv-start", "rv-susp"].includes(x.labels?.["apm.run"])).length, 0);
});

test("run.confine names the role whose profile the implementer's turn replaced (#521)", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])], prs: [bare(55, 12)] });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-wt-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
  fs.mkdirSync(path.join(base, "primary"));
  git(path.join(base, "primary"), "init", "-q");
  git(path.join(base, "primary"), "commit", "-q", "--allow-empty", "-m", "x");
  const wt = path.join(base, "wt");
  git(path.join(base, "primary"), "worktree", "add", "-q", "-b", "agent/issue-12", wt);
  engine.launcher.build = () => ({ prompt: "work", cwd: wt, worktreeKey: "issue-12", title: "Fix it" });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "design-review", next: "maintainer" }), new Date(engine.now()).toISOString());
  await tick(engine);
  // A reviewer's compiled profile is in the shared worktree file now.
  const file = path.join(wt, ".claude", "settings.local.json");
  const reviewer = compile(engine.config, "reviewer", "claude", placeholderValues(engine.config, wt)).settings.permissions;
  fs.writeFileSync(file, JSON.stringify({ permissions: { allow: reviewer.allow, deny: reviewer.deny } }));
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  await tick(engine);
  assert.deepEqual(readEvents(dir).filter((e) => e.kind === "run.confine" && e.replaced).map((e) => e.replaced), ["reviewer"]);
  const implementer = compile(engine.config, "implementer", "claude", placeholderValues(engine.config, wt)).settings.permissions;
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).permissions.deny, implementer.deny);
});

test("start hold: a verifier waiting on the hold does not time out; without a snapshot it waits; a moved head cancels it once the hold lifts", async (t) => {
  const { reconcile } = await import("../workflow/lib/engine/tick.mjs");
  const { verifierTimeouts } = await import("../workflow/lib/engine/delivery.mjs");
  const { dir, engine, advance } = holdSetup(t);
  const job = { role: "verifier", issue: 12, pr: 30, cause: "x" };
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "verifier", provider: "claude", run: "v-wait" }, engine.now()), engine.now());
  runs.transition(dir, r.run, "starting", { backend: { kind: "memory" }, targetHead: "a".repeat(40), startIntent: { job, decision: reviewerIntent } }, engine.now());
  implementers.postEvent(filesState(dir), 12, syncEvent, engine.now());
  const snap = { issues: [issue(12, ["PendingReview"])], prs: [reviewable(30, 12)] };
  await reconcile(engine, runs.listRuns(dir), snap);
  assert.match(runs.readRun(dir, r.run).note, /^waiting: /);
  // The wait is longer than the verifier timeout, and still not a timeout.
  advance(60 * 60_000);
  assert.deepEqual(await verifierTimeouts(engine, runs.listRuns(dir)), []);
  // No snapshot this tick: the run waits (the hold reads the PR from the snapshot).
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, inbox: [] }));
  await reconcile(engine, runs.listRuns(dir), null);
  assert.equal(runs.readRun(dir, r.run).state, "starting");
  assert.match(runs.readRun(dir, r.run).note, /no GitHub snapshot/);
  // No review record yet:the verifier still waits, and a snapshot without the PR holds it too.
  await reconcile(engine, runs.listRuns(dir), snap);
  assert.equal(runs.readRun(dir, r.run).state, "starting");
  assert.match(runs.readRun(dir, r.run).note, /reviewers of PR #30 are not recorded yet/);
  await reconcile(engine, runs.listRuns(dir), { issues: snap.issues, prs: [] });
  assert.match(runs.readRun(dir, r.run).note, /PR #30 is not in the snapshot yet/);
  // The record is written (a plan with no reviewer): the hold lifted and the PR head moved on (f..., not a...): the verifier is cancelled, not created for the old head.
  writeJson(path.join(dir, "reviews", "pr-30.json"), { v: 1, pr: 30, issue: 12, planned: 0, h0: "f".repeat(40), sent: true, slots: [] });
  await reconcile(engine, runs.listRuns(dir), snap);
  assert.equal(runs.readRun(dir, r.run).state, "cancelled");
});

test("same reviewer cause launched twice in one tick and across two ticks creates only one job and one run (#734 AC-2, AC-3)", async (t) => {
  const { dir, engine } = setup(t, { issues: [], prs: [] });
  const head = "359149cadcf8dda86894b06756a9f09a74e20493";
  const jobA = { role: "reviewer", issue: 296, pr: 729, cause: "review:pr-729:0:0", attempt: 1, review: { focus: "f", paths: ["client/**"], head, slot: 0 } };
  // Same cause with differing optional fields (phase set, issue omitted).
  const jobB = { role: "reviewer", pr: 729, phase: "review", cause: "review:pr-729:0:0", attempt: 1, review: { head, slot: 0 } };
  enqueueJobs(dir, [jobA, jobB], engine.now());
  assert.equal(readQueue(dir).length, 1, "one tick: two jobs for the same reviewer cause and head collapse to one queued job");
  // Same PR, slot, and attempt for a different head stays distinct in the queue.
  const jobOtherHead = { role: "reviewer", issue: 296, pr: 729, cause: "review:pr-729:0:0", attempt: 1, review: { focus: "f", paths: ["client/**"], head: "b".repeat(40), slot: 0 } };
  enqueueJobs(dir, [jobOtherHead], engine.now());
  assert.equal(readQueue(dir).length, 2, "a reviewer job for a different head is not dropped by jobKey");

  // Across two ticks: first run is in `starting` with no `review` field yet and no agent handle.
  const starting = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 296, pr: 729, role: "reviewer", provider: "claude", startedBy: { kind: "engine", cause: "review:pr-729:0:0" }, run: "rv-starting" }, engine.now()), engine.now());
  runs.transition(dir, starting.run, "starting", {}, engine.now());
  const { fill } = await import("../workflow/lib/engine/queue.mjs");
  const out = await fill(engine, [jobA, jobB], null);
  assert.equal(out.started.length, 0, "second tick starts no duplicate while first run is in starting without review/handle");
  assert.equal(runs.listRuns(dir, { role: "reviewer", pr: 729 }).length, 1);
});

test("a starting run whose backend.create returns no agent handle fails with a recorded reason instead of staying silently in starting (#734 AC-4)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [], prs: [] });
  const head = "359149cadcf8dda86894b06756a9f09a74e20493";
  const job = { role: "reviewer", issue: 296, pr: 729, cause: "review:pr-729:0:0", attempt: 1, review: { focus: "f", paths: ["client/**"], head, slot: 0 } };
  const origCreate = mem.create.bind(mem);
  mem.create = async () => ({ cwd: dir }); // no agentId

  const { reconcile } = await import("../workflow/lib/engine/tick.mjs");
  const { fill } = await import("../workflow/lib/engine/queue.mjs");
  const out = await fill(engine, [job], null);
  assert.equal(out.started.length, 1);
  const r1 = runs.readRun(dir, out.started[0].run);
  assert.equal(r1.state, "failed", "launch transitions to failed when backend.create returns no handle");
  assert.match(r1.note, /no agent handle/i);
  assert.equal(readEvents(dir).some((e) => e.run === r1.run && e.kind === "run.created"), false, "no run.created event without a handle");

  // Also when reconcile retries a starting run's startIntent (after a transient timeout) and backend.create returns no handle.
  const job2 = { role: "reviewer", issue: 296, pr: 729, cause: "review:pr-729:0:1", attempt: 2, review: { focus: "f", paths: ["client/**"], head, slot: 0 } };
  mem.create = async () => { throw new Error("request timed out"); };
  const out2 = await fill(engine, [job2], null);
  assert.equal(out2.started.length, 1);
  const r2Id = out2.started[0].run;
  assert.equal(runs.readRun(dir, r2Id).state, "starting", "transient timeout keeps the run in starting with startIntent");

  mem.create = async () => ({ cwd: dir }); // no agentId on retry
  advance(31_000); // the first start retry waits 30 s
  await reconcile(engine, runs.listRuns(dir), { issues: [issue(296, ["PendingReview"])], prs: [{ ...bare(729, 296), headRefOid: head }] });
  const after = runs.readRun(dir, r2Id);
  assert.equal(after.state, "failed", "reconcile moves a startIntent with no handle to failed instead of leaving it in starting");
  assert.match(after.note, /no agent handle/i);
  mem.create = origCreate;
});

test("skillsDrift gate holds new starts and bound implementer turns without stalling, then resumes once cleared (#369)", async (t) => {
  let drift = [];
  const { dir, mem, engine, advance } = setup(t, {
    issues: [issue(3692, ["Ready"]), issue(3690, ["Backlog"])],
    prs: [bare(4691, 3692), bare(4690, 3690)],
    cfg: { dispatch: { capacity: { implementer: 2 } } },
  });
  engine.skillsDrift = () => drift;

  // Bind an implementer on the second issue before drift begins.
  enqueueJobs(dir, [{ role: "implementer", issue: 3692, phase: "implement" }], engine.now());
  await tick(engine);
  const seed = runs.listRuns(dir, { role: "implementer", issue: 3692 }).at(-1);
  mem.finish(seed.run, report({ role: "implementer", issue: 3692, pr: 4691, status: "awaiting-approval", next: "verify", head: "a".repeat(40) }));

  // Skills drift starts: a revise event arrives for the bound implementer, and a verifier is queued.
  drift = [{ provider: "claude", scope: "user", count: 2, installed: "0.1.0", cli: "0.2.0", detail: "claude (2 unit(s) built for 0.1.0, CLI is 0.2.0)" }];
  implementers.postEvent(engine.state, 3692, { key: "revise:4691:1", kind: "revise", head: null, pr: 4691, source: "maintainer", text: "Fix nit" }, engine.now());
  enqueueJobs(dir, [{ role: "verifier", issue: 3690, pr: 4690, cause: "test-drift" }], engine.now());

  // Tick 1: skills drift active -> nothing starts, queued verifier carries selfClearing: true, bound implementer waits quietly (no pin stall).
  advance(10_000);
  const t1 = await tick(engine);
  assert.equal(t1.started.length, 0, "no runs start while skills drift is active");
  assert.equal(readStalls(engine.state).length, 0, "skills drift never stalls bound implementers");
  assert.equal(decisions.openDecisions(dir).length, 0, "skills drift opens no decisions");
  const q1 = readQueue(dir).find((e) => e.job.pr === 4690);
  assert.ok(q1, "queued verifier remains in queue");
  assert.equal(q1.selfClearing, true);
  assert.match(q1.reasons.join("; "), /skills drift:/);

  // Tick 2: drift clears -> queued verifier and bound implementer turn both admit and start.
  drift = [];
  advance(10_000);
  const t2 = await tick(engine);
  assert.ok(t2.started.some((s) => s.job.role === "verifier" && s.job.pr === 4690), "queued verifier starts once drift clears");
  assert.ok(t2.started.some((s) => s.job.role === "implementer" && s.job.issue === 3692), "bound implementer turn starts once drift clears");
});

test("verifier doctor failure during or after hot update auto-retries once, then stalls on repeat or persistent non-drift failure (#369)", async (t) => {
  // Case A: mid-flight verifier fails doctor while skillsDrift is still active -> queued as doctor-retry:<run>, held until drift clears, then runs.
  {
    let drift = [];
    const { dir, mem, engine, advance } = setup(t, {
      issues: [issue(3693, ["PendingReview"])],
      prs: [bare(4693, 3693)],
    });
    engine.skillsDrift = () => drift;
    engine.offlineDoctorOk = () => false;

    enqueueJobs(dir, [{ role: "verifier", issue: 3693, pr: 4693, cause: "initial" }], engine.now());
    await tick(engine);
    const v1 = runs.listRuns(dir, { role: "verifier", pr: 4693 }).at(-1);
    assert.equal(v1.state, "running");

    // Hot update happens mid-flight: skills drift appears, verifier fails doctor.
    drift = [{ provider: "claude", scope: "user", count: 1, installed: "0.1.0", cli: "0.2.0", detail: "claude (1 unit(s) built for 0.1.0, CLI is 0.2.0)" }];
    mem.finish(v1.run, report({ run: v1.run, role: "verifier", issue: 3693, pr: 4693, status: "failed", next: "retry", summary: "apm-flow doctor failed; run apm-setup" }));
    advance(10_000);
    await tick(engine);

    assert.equal(runs.readRun(dir, v1.run).routed?.next, "retry", "doctor failure during drift routes to retry");
    assert.equal(readStalls(engine.state).length, 0, "no stall recorded during drift");
    assert.equal(decisions.openDecisions(dir).length, 0, "no maintainer decision opened");
    const q = readQueue(dir);
    assert.equal(q.length, 1);
    assert.equal(q[0].job.cause, `doctor-retry:${v1.run}`);
    assert.equal(q[0].selfClearing, true);

    // Drift clears -> doctor-retry runs.
    drift = [];
    advance(10_000);
    await tick(engine);
    const v2 = runs.listRuns(dir, { role: "verifier", pr: 4693 }).at(-1);
    assert.notEqual(v2.run, v1.run);
    assert.equal(v2.startedBy?.cause, `doctor-retry:${v1.run}`);

    // If the doctor-retry run ALSO fails doctor (even with offlineDoctorOk true), it must stall (bounded to 1 auto-retry).
    engine.offlineDoctorOk = () => true;
    mem.finish(v2.run, report({ run: v2.run, role: "verifier", issue: 3693, pr: 4693, status: "failed", next: "retry", summary: "apm-flow doctor failed; run apm-setup" }));
    advance(10_000);
    await tick(engine);
    assert.equal(runs.readRun(dir, v2.run).routed?.next, "stall", "second doctor failure stalls normally");
    assert.equal(readStalls(engine.state).length, 1);
    assert.equal(decisions.openDecisions(dir).length, 1);
  }

  // Case B: drift already cleared before route() runs (skillsDrift empty, offlineDoctorOk true) -> auto-retries once immediately.
  {
    const { dir, mem, engine, advance } = setup(t, {
      issues: [issue(3694, ["PendingReview"])],
      prs: [bare(4694, 3694)],
    });
    engine.skillsDrift = () => [];
    engine.offlineDoctorOk = () => true;

    enqueueJobs(dir, [{ role: "verifier", issue: 3694, pr: 4694, cause: "initial" }], engine.now());
    await tick(engine);
    const v1 = runs.listRuns(dir, { role: "verifier", pr: 4694 }).at(-1);
    mem.finish(v1.run, report({ run: v1.run, role: "verifier", issue: 3694, pr: 4694, status: "failed", next: "retry", summary: "apm-flow doctor failed; run apm-setup" }));
    advance(10_000);
    await tick(engine);

    assert.equal(runs.readRun(dir, v1.run).routed?.next, "retry");
    assert.equal(readStalls(engine.state).length, 0);
    const v2 = runs.listRuns(dir, { role: "verifier", pr: 4694 }).at(-1);
    assert.equal(v2.startedBy?.cause, `doctor-retry:${v1.run}`);
    assert.equal(v2.state, "running");
  }

  // Case C: persistent non-drift doctor failure (skillsDrift empty, offlineDoctorOk false) -> stalls immediately.
  {
    const { dir, mem, engine, advance } = setup(t, {
      issues: [issue(3695, ["PendingReview"])],
      prs: [bare(4695, 3695)],
    });
    engine.skillsDrift = () => [];
    engine.offlineDoctorOk = () => false;

    enqueueJobs(dir, [{ role: "verifier", issue: 3695, pr: 4695, cause: "initial" }], engine.now());
    await tick(engine);
    const v1 = runs.listRuns(dir, { role: "verifier", pr: 4695 }).at(-1);
    mem.finish(v1.run, report({ run: v1.run, role: "verifier", issue: 3695, pr: 4695, status: "failed", next: "retry", summary: "apm-flow doctor failed; run apm-setup" }));
    advance(10_000);
    await tick(engine);

    assert.equal(runs.readRun(dir, v1.run).routed?.next, "stall");
    assert.equal(readStalls(engine.state).length, 1);
    assert.equal(decisions.openDecisions(dir).length, 1);
  }
});

test("run.created carries why for a balancer pick and none for a plain first choice (#838 AC-5)", async (t) => {
  const { dir, engine } = setup(t, { issues: [], prs: [] });
  const { fill } = await import("../workflow/lib/engine/queue.mjs");
  engine.config = { ...config, balancer: { enabled: true, loadWeight: 10, unknownHeadroom: 50 }, dispatch: { ...config.dispatch, providers: ["claude", "codex"], roles: { verifier: ["claude", "codex"] }, capacity: { verifier: 2 } } };
  const out = await fill(engine, [{ role: "verifier", issue: 296, pr: 729, cause: "verify:pr-729", attempt: 1 }], null);
  assert.equal(out.started.length, 1);
  const created = readEvents(dir, { run: out.started[0].run }).find((e) => e.kind === "run.created");
  assert.equal(created.provider, "claude");
  assert.equal(created.why, "balancer: claude: 50% headroom, load 0");
  engine.config = { ...engine.config, balancer: { enabled: false } };
  const plain = await fill(engine, [{ role: "verifier", issue: 297, pr: 730, cause: "verify:pr-730", attempt: 1 }], null);
  const plainCreated = readEvents(dir, { run: plain.started[0].run }).find((e) => e.kind === "run.created");
  assert.equal("why" in plainCreated, false);
});

// A start that fails on the connection is retried by the engine; a stalled card opens only after the last retry.
async function startingPlanner(t, failures) {
  const { sessionPolicy } = await import("../workflow/lib/engine/recovery.mjs");
  const env = setup(t, { issues: [issue(13, ["Backlog"])] });
  const decision = { provider: "claude", model: null, thinking: "medium", permission: { policy: "read", caps: ["read", "gh-read"], mode: "plan" }, paseo: { provider: "claude", model: "", thinking: "medium" } };
  const job = { role: "planner", issue: 13, phase: "plan" };
  const r = runs.createRun(env.dir, runs.newRun({ repo: "acme/widgets", issue: 13, role: "planner", phase: "plan", provider: "claude", run: "retry-1", backend: { kind: "memory" } }, env.engine.now()), env.engine.now());
  runs.transition(env.dir, r.run, "starting", { startIntent: { job, decision }, sessionPolicy: sessionPolicy(env.engine.config, decision, "planner") }, env.engine.now());
  const create = env.mem.create.bind(env.mem);
  const errors = [...failures];
  const calls = [];
  // An entry "lost: <error>" creates the agent and then throws: the reply was lost.
  env.mem.create = async (spec) => {
    calls.push(spec.idempotencyKey);
    const e = errors.shift();
    if (e?.startsWith("lost: ")) { await create(spec); throw new Error(e.slice(6)); }
    if (e) throw new Error(e);
    return create(spec);
  };
  return { ...env, run: r.run, calls };
}

test("a start that fails twice on the connection is retried after each delay and then runs, with no stall (#1141 AC-1)", async (t) => {
  const { dir, engine, advance, run, calls } = await startingPlanner(t, ["Transport closed (code 1006)", "cannot list modes of claude: Transport not connected"]);
  await tick(engine);
  const first = runs.readRun(dir, run);
  assert.equal(first.state, "starting");
  assert.match(first.note, /^waiting: start retry 1 of 2 after: Transport closed/);
  advance(31_000);
  await tick(engine);
  assert.match(runs.readRun(dir, run).note, /start retry 2 of 2/);
  advance(121_000);
  await tick(engine);
  const done = runs.readRun(dir, run);
  assert.equal(done.state, "running");
  assert.equal(done.attempt, 1);
  assert.deepEqual(calls, [run, run, run], "every retry reuses the idempotency key");
  assert.deepEqual(decisions.openDecisions(dir), []);
  assert.equal(readStalls(filesState(dir)).length, 0);
});

test("three failed starts leave the run failed and open one stalled card that lists every error (#1141 AC-2)", async (t) => {
  const { dir, engine, advance, run } = await startingPlanner(t, ["Transport closed (code 1006)", "websocket disconnected", "Transport not connected"]);
  await tick(engine);
  advance(31_000);
  await tick(engine);
  advance(121_000);
  await tick(engine);
  const settling = runs.readRun(dir, run);
  assert.equal(settling.state, "starting", "the last create may have made the agent: the run waits to find out");
  assert.deepEqual(decisions.openDecisions(dir), []);
  advance(121_000);
  await tick(engine);
  const failed = runs.readRun(dir, run);
  assert.equal(failed.state, "failed");
  assert.deepEqual(failed.startRetries.map((x) => x.error), ["Transport closed (code 1006)", "websocket disconnected", "Transport not connected"]);
  const open = decisions.openDecisions(dir);
  assert.deepEqual(open.map((d) => d.kind), ["stalled"]);
  assert.match(JSON.stringify(open[0]), /start failed after 3 tries: 1\) Transport closed \(code 1006\) 2\) websocket disconnected 3\) Transport not connected/);
  // The failed start is noted for the host fault, and its stall carries the cause.
  assert.deepEqual(filesState(dir).doc("host-health").get(null).failures.map((f) => f.run), [run]);
  assert.equal(readStalls(filesState(dir))[0].cause, "paseo-transport");
});

test("a later error of another kind ends the run with no transport mark, so its stall has no host-fault cause", async (t) => {
  const { dir, engine, advance, run } = await startingPlanner(t, ["Transport closed (code 1006)", "worktree is dirty"]);
  await tick(engine);
  advance(31_000);
  await tick(engine);
  const failed = runs.readRun(dir, run);
  assert.equal(failed.state, "failed");
  assert.equal(failed.startRetries.length, 1, "the old connection error is the only entry");
  assert.equal(failed.startFailedOn, undefined);
  assert.deepEqual(filesState(dir).doc("host-health").get(null)?.failures ?? [], [], "not counted for the host fault");
  assert.equal(readStalls(filesState(dir))[0].cause, undefined);
});

test("a last create whose reply was lost but made the agent is adopted, never failed beside a live agent (#1141 review)", async (t) => {
  const { dir, mem, engine, advance, run } = await startingPlanner(t, ["Transport closed (code 1006)", "websocket disconnected", "lost: Transport not connected"]);
  await tick(engine);
  advance(31_000);
  await tick(engine);
  advance(121_000);
  await tick(engine);
  assert.equal(mem.agents.size, 1);
  advance(121_000);
  await tick(engine);
  const adopted = runs.readRun(dir, run);
  assert.equal(adopted.state, "running");
  assert.equal(adopted.backend.agentId, [...mem.agents.keys()][0]);
  assert.equal(mem.agents.size, 1, "no second agent");
  assert.deepEqual(decisions.openDecisions(dir), []);
});

test("with startRetry.count 0 a lost create reply is still checked before the run fails (#1141 review)", async (t) => {
  const { dir, mem, engine, advance, run } = await startingPlanner(t, ["lost: Transport closed (code 1006)"]);
  engine.config = { ...engine.config, engine: { ...engine.config.engine, startRetry: { count: 0, delaysSeconds: [30] } } };
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "starting");
  advance(31_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "running");
  assert.equal(mem.agents.size, 1);
});

test("a start error that is not a connection error fails at once, with no retry (#1141 AC-3)", async (t) => {
  const { dir, engine, run, calls } = await startingPlanner(t, ["confinement failed: bad rule"]);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "failed");
  assert.equal(calls.filter((key) => key === run).length, 1);
  assert.equal(runs.readRun(dir, run).startRetries?.length ?? 0, 0);
});

test("no start retry runs before retryAt, or on a tick where the host does not answer (#1141 AC-4)", async (t) => {
  const { dir, mem, engine, advance, run, calls } = await startingPlanner(t, ["Transport closed (code 1006)"]);
  await tick(engine);
  advance(10_000);
  await tick(engine);
  assert.equal(calls.length, 1, "before retryAt");
  advance(30_000);
  const list = mem.list.bind(mem);
  mem.list = () => { throw new Error("Transport not connected"); };
  await tick(engine).catch((e) => ignore("the tick may fail while the host is down; the next assert checks the effect", e));
  assert.equal(calls.length, 1, "the host did not answer");
  mem.list = list;
  await tick(engine);
  assert.equal(calls.length, 2);
  assert.equal(runs.readRun(dir, run).state, "running");
});
