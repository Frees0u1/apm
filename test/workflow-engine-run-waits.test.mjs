// A planner, reviewer or verifier that subscribes: a failed report's `subscribe`, or a decision option's, is stored
// as a wait on the run; when the signal holds the role starts again once. Everything is fake: records in a temp state dir.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { askStep, openAsk } from "../workflow/lib/engine/asks.mjs";
import { decide } from "../workflow/lib/engine/decisions.mjs";
import { pendingReviewJobs } from "../workflow/lib/engine/delivery.mjs";
import { planJobs } from "../workflow/lib/engine/planning.mjs";
import { bindAgent, setWait } from "../workflow/lib/engine/implementers.mjs";
import { readReview, reviewGate, reviewStep } from "../workflow/lib/engine/reviews.mjs";
import { createRun, listRuns, newRun, readRun, updateRun } from "../workflow/lib/engine/runs.mjs";
import { readStalls } from "../workflow/lib/engine/stalls.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { readQueue, route } from "../workflow/lib/engine/tick.mjs";
import { enqueueJobs } from "../workflow/lib/engine/queue.mjs";
import { listWaits, waitStep } from "../workflow/lib/engine/waits.mjs";
import { rolePrompt } from "../workflow/lib/engine/launcher.mjs";
import { formatSummary, summarize } from "../workflow/lib/status.mjs";
import { planItem, PLAN } from "./plan-helper.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: ["claude", "codex"], roles: { reviewer: ["claude", "codex"] } } };
const T0 = Date.parse("2026-12-12T10:00:00Z");
const H0 = "a".repeat(40);
const H1 = "b".repeat(40);
const SHA = "abc1234" + "0".repeat(33);
const ONE = { ...PLAN, review: { reviewers: [{ focus: "lease", paths: ["src/a.mjs"] }], why: "one area" } };

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-runwaits-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = T0;
  const engine = { dir, state: filesState(dir), config, repo: "acme/widgets", now: () => clock, dryRun: false, backends: {}, gh: { json: async () => { throw new Error("no REST in this test"); } } };
  return { dir, engine, advance: (ms) => (clock += ms) };
}
const issue = (n = 12, plan = null) => ({ number: n, title: "x", body: "", labels: [{ name: "PendingReview" }], items: plan ? [planItem({ plan })] : [], complete: true, updated_at: "2026-12-12T09:00:00Z" });
const pr = (n = 30, head = H0, extra = {}) => ({ number: n, title: "x", headRefName: "agent/issue-12", headRefOid: head, isDraft: false, labels: [{ name: "PendingReview" }], comments: [], reviewItems: [], complete: true, ...extra });
const snapOf = (at, extra = {}) => ({ at: new Date(at).toISOString(), defaultBranch: "main", issues: [issue()], prs: [pr()], main: { oid: SHA, ci: "red", failed: [] }, ...extra });

// A run that reported `failed`, optionally with a subscription, as route() sees it.
function failedRun(dir, role, subscribe, { issueNo = 12, prNo = role === "planner" ? null : 30, id = `${role}-1`, cause = null, now = T0 } = {}) {
  const rec = newRun({ run: id, repo: "acme/widgets", issue: issueNo, pr: prNo, role, startedBy: { kind: "engine", cause }, backend: { kind: "memory" } }, now);
  createRun(dir, rec, now);
  const result = { v: 1, role, issue: issueNo, pr: prNo, status: "failed", next: role === "reviewer" ? "review" : "retry", needs: null, summary: "main is red", ...(subscribe ? { subscribe } : {}) };
  return updateRun(dir, id, { state: "reported", result }, now);
}
const queued = (dir) => readQueue(dir).map((q) => q.job);

for (const role of ["planner", "verifier"]) {
  test(`${role}: a failed report with subscribe records a wait on its run, no stall, and one new run starts once the signal holds (#635 AC-2)`, async (t) => {
    const { dir, engine, advance } = setup(t);
    failedRun(dir, role, { signal: "main-green", target: null });
    const routed = route(engine, listRuns(dir));
    assert.equal(routed.routed[0].next, "wait");
    assert.deepEqual(readStalls(filesState(dir)), [], "no stall");
    const run = readRun(dir, `${role}-1`);
    assert.deepEqual([run.wait.signal, run.wait.target, run.wait.by], ["main-green", null, role]);
    advance(60_000);
    // Not before the signal holds.
    assert.deepEqual(await waitStep(engine, snapOf(T0 + 120_000)), []);
    assert.deepEqual(queued(dir), []);
    advance(60_000);
    const green = snapOf(T0 + 180_000, { main: { oid: SHA, ci: "green", failed: [] } });
    assert.equal((await waitStep(engine, green)).length, 1);
    const [job] = queued(dir);
    assert.deepEqual([job.role, job.issue, job.pr ?? null, job.attempt], [role, 12, role === "planner" ? null : 30, 2]);
    assert.match(job.note, /main is green at abc1234.*main-green.*is over/);
    // Once: the next tick adds nothing.
    assert.equal((await waitStep(engine, green)).length, 0);
    assert.equal(queued(dir).length, 1);
    assert.equal(readRun(dir, `${role}-1`).wait, null);
    assert.equal(readEvents(dir).filter((e) => e.kind === "run.wait.fired").length, 1);
  });
}

test("a failed report without subscribe still stalls (#635)", (t) => {
  const { dir, engine } = setup(t);
  failedRun(dir, "verifier", null);
  assert.equal(route(engine, listRuns(dir)).routed[0].next, "stall");
  assert.equal(readStalls(filesState(dir)).length, 1);
});

test("reviewer: a subscribed failure parks its slot (no missing slot, no stall, the gate stays closed); the slot reviews the current head with the note once the signal holds (#635 AC-2, AC-5)", async (t) => {
  const { dir, engine, advance } = setup(t);
  bindAgent(filesState(dir), 12, { agent: { kind: "memory", agentId: "impl" }, provider: "claude", model: "opus", pr: 30 }, "new", T0);
  const snap = (at, p = pr(), extra = {}) => ({ ...snapOf(at, extra), issues: [issue(12, ONE)], prs: [p] });
  const { jobs } = await reviewStep(engine, snap(T0), []);
  assert.equal(jobs.length, 1);
  failedRun(dir, "reviewer", { signal: "pr-merged", target: 99 }, { id: "rv-1", cause: jobs[0].cause });
  assert.equal(route(engine, listRuns(dir)).routed[0].next, "review");
  assert.equal(readRun(dir, "rv-1").wait.signal, "pr-merged");
  await reviewStep(engine, snap(T0), listRuns(dir));
  const slot = readReview(filesState(dir), 30).slots[0];
  assert.deepEqual([slot.status, slot.wait, slot.attempts], ["waiting", { signal: "pr-merged", target: 99 }, 1]);
  assert.deepEqual(readStalls(filesState(dir)), [], "no stall");
  assert.match(reviewGate(filesState(dir), 30, 12), /waiting for 1 of 1 reviewer \(waiting\)/);
  // Another tick starts nothing and does not mark it missing.
  assert.deepEqual((await reviewStep(engine, snap(T0 + 1000), listRuns(dir))).jobs, []);
  // The signal holds (PR 99 merged, read over REST); the PR head moved meanwhile.
  advance(120_000);
  engine.gh.json = async () => ({ number: 99, state: "closed", merged_at: "2026-12-12T10:01:00Z" });
  const later = snap(T0 + 120_000, pr(30, H1));
  assert.equal((await waitStep(engine, later)).length, 1);
  assert.equal(readReview(filesState(dir), 30).slots[0].status, "pending");
  const again = await reviewStep(engine, later, listRuns(dir));
  assert.equal(again.jobs.length, 1);
  assert.deepEqual([again.jobs[0].review.head, again.jobs[0].attempt], [H1, 2]);
  assert.match(again.jobs[0].note, /#99 merged/);
  assert.notEqual(again.jobs[0].cause, jobs[0].cause, "a cause of its own");
  assert.equal((await waitStep(engine, later)).length, 0, "once");
});

test("a maintainer's approval of the head skips a waiting reviewer slot and drops its wait (#635 AC-4)", async (t) => {
  const { dir, engine } = setup(t);
  bindAgent(filesState(dir), 12, { agent: { kind: "memory", agentId: "impl" }, provider: "claude", model: "opus", pr: 30 }, "new", T0);
  const snap = (p = pr()) => ({ ...snapOf(T0), issues: [issue(12, ONE)], prs: [p] });
  const { jobs } = await reviewStep(engine, snap(), []);
  failedRun(dir, "reviewer", { signal: "pr-merged", target: 99 }, { id: "rv-1", cause: jobs[0].cause });
  route(engine, listRuns(dir));
  await reviewStep(engine, snap(), listRuns(dir));
  const approved = pr(30, H0, { reviewItems: [{ at: "2026-12-12T10:05:00Z", body: "", login: "alice", bot: false, approved: true, commit: H0 }] });
  const out = await reviewStep(engine, snap(approved), listRuns(dir));
  assert.deepEqual(out.released, [30]);
  assert.equal(readReview(filesState(dir), 30).slots[0].status, "skipped");
  await waitStep(engine, snap(approved));
  assert.equal(readRun(dir, "rv-1").wait, null);
  assert.equal(readEvents(dir).filter((e) => e.kind === "run.wait.dropped").length, 1);
  assert.equal(readEvents(dir).filter((e) => e.kind === "run.wait.fired").length, 0);
});

test("closing the issue (planner) or the PR (verifier) drops the wait; a newer run of the role drops it too (#635 AC-4)", async (t) => {
  const { dir, engine, advance } = setup(t);
  failedRun(dir, "planner", { signal: "main-green" });
  failedRun(dir, "verifier", { signal: "main-green" });
  route(engine, listRuns(dir));
  advance(60_000);
  const green = (extra) => snapOf(T0 + 120_000, { main: { oid: SHA, ci: "green", failed: [] }, ...extra });
  advance(60_000);
  await waitStep(engine, green({ issues: [], prs: [] }));
  assert.deepEqual(listRuns(dir).map((r) => r.wait), [null, null]);
  assert.deepEqual(queued(dir), [], "nothing starts after");
  assert.equal(readEvents(dir).filter((e) => e.kind === "run.wait.dropped").length, 2);
  // A newer run of the role on the same target.
  failedRun(dir, "verifier", { signal: "main-green" }, { id: "verifier-2", now: T0 });
  route(engine, listRuns(dir));
  const older = readRun(dir, "verifier-2");
  createRun(dir, newRun({ run: "verifier-3", issue: 12, pr: 30, role: "verifier" }, T0 + 90_000), T0 + 90_000);
  assert.ok(older.wait);
  await waitStep(engine, green());
  assert.equal(readRun(dir, "verifier-2").wait, null);
  assert.deepEqual(queued(dir), []);
});

test("while a verifier run carries a wait no verifier starts on its PR; a subscribed planner blocks a second planner (#635 AC-5)", async (t) => {
  const { dir, engine } = setup(t);
  const snap = { ...snapOf(T0), prs: [pr()], issues: [issue(12)] };
  assert.equal(pendingReviewJobs(engine, snap, [], []).length, 1, "control: a verifier would start");
  failedRun(dir, "verifier", { signal: "pr-ci-finished", target: 30 });
  route(engine, listRuns(dir));
  assert.deepEqual(pendingReviewJobs(engine, snap, listRuns(dir), []), []);
  const unplanned = { ...snapOf(T0), issues: [{ ...issue(12), labels: [{ name: "Ready" }], updated_at: "2026-12-12T11:00:00Z" }], prs: [] };
  assert.equal(planJobs(engine, unplanned, listRuns(dir), []).length, 1, "control: a planner would start");
  failedRun(dir, "planner", { signal: "main-green" });
  route(engine, listRuns(dir));
  assert.deepEqual(planJobs(engine, unplanned, listRuns(dir), []), []);
});

test("a decision option's subscribe on a planner's or verifier's card registers the wait on the asking run, starts nothing, and is registered once (#635 AC-3)", async (t) => {
  for (const role of ["planner", "verifier"]) {
    const { dir, engine, advance } = setup(t);
    const run = failedRun(dir, role, null, { id: `${role}-ask` });
    updateRun(dir, run.run, { result: { ...run.result, status: "needs-user", next: "maintainer", needs: "Wait?" } }, T0);
    const written = { comments: [] };
    engine.mergeGh = { issueItems: () => [], json: () => ({ state: "open", labels: [] }), comment: (n, body) => written.comments.push([n, body]), setState() {} };
    const res = { role, status: "needs-user", needs: "Wait?", issue: 12, pr: role === "verifier" ? 30 : null, head: H0, options: [{ id: "A", label: "Wait for main", does: "wait", subscribe: { signal: "main-green", target: null } }, { id: "B", label: "Go on", does: "go" }] };
    const d = openAsk(engine, { run: run.run, ref: { issue: 12, pr: res.pr }, delivery: {} }, res, T0);
    assert.deepEqual(d.options[0].subscribe, { signal: "main-green", target: null });
    decide(dir, d.id, "A", { by: "alice" });
    const snap = { ...snapOf(T0), issues: [issue(12)], prs: [pr(30, H0)] };
    assert.deepEqual(await askStep(engine, snap), [], role);
    assert.deepEqual(queued(dir), [], "no job now");
    const waiting = readRun(dir, run.run).wait;
    assert.deepEqual([waiting.signal, waiting.by, waiting.decision], ["main-green", "maintainer", d.id]);
    assert.match(written.comments[0][1], /The work waits on main-green/);
    await askStep(engine, snap);
    assert.equal(readRun(dir, run.run).waitDecisions.length, 1, "once");
    // Then the resume follows.
    advance(60_000);
    assert.equal((await waitStep(engine, snapOf(T0 + 120_000, { main: { oid: SHA, ci: "green", failed: [] } }))).length, 1);
    assert.equal(queued(dir)[0].role, role);
    assert.equal(readRun(dir, run.run).wait, null);
    // Even a retried askStep after it fired registers nothing again.
    await askStep(engine, snap);
    assert.equal(readRun(dir, run.run).wait, null);
  }
});

test("status lists each waiting run on the Waiting on line with its role, not under Blocked (#635 AC-6)", (t) => {
  const { dir } = setup(t);
  failedRun(dir, "verifier", null, { id: "v1" });
  updateRun(dir, "v1", { wait: { signal: "pr-merged", target: 627, since: new Date(T0).toISOString(), by: "verifier", why: "w" } }, T0);
  failedRun(dir, "planner", null, { id: "p1" });
  updateRun(dir, "p1", { wait: { signal: "main-green", target: null, since: new Date(T0).toISOString(), by: "planner", why: "w" } }, T0);
  const waits = listWaits(dir);
  assert.deepEqual(waits.map((w) => [w.role, w.issue, w.pr]).sort(), [["planner", 12, null], ["verifier", 12, 30]]);
  const sum = summarize({ prs: [], blocked: [{ number: 12, title: "x" }], unanswered: [], ready: [], waiting: [] }, { waits });
  assert.deepEqual(sum.blocked, []);
  const text = formatSummary(sum);
  assert.match(text, /Waiting on .*verifier of PR #30 \(waiting on pr-merged #627\)/);
  assert.match(text, /planner of issue #12 \(waiting on main-green\)/);
});

test("a resumed run's prompt carries the note, and every one of the three roles may subscribe (#635 AC-2)", () => {
  for (const role of ["planner", "reviewer", "verifier"]) {
    const p = rolePrompt({ role, issue: 12, pr: role === "planner" ? null : 30, note: "main is green at abc1234. Your wait is over.", review: role === "reviewer" ? { focus: "x", head: H0, slot: 0 } : undefined }, "run-9", config);
    assert.match(p, /Resumed: main is green at abc1234/, role);
    assert.match(p, /top-level `subscribe`/, role);
  }
  assert.doesNotMatch(rolePrompt({ role: "planner", issue: 12 }, "run-9", config), /Resumed:/);
  assert.doesNotMatch(rolePrompt({ role: "implementer", issue: 12 }, "run-9", config), /top-level `subscribe`/);
});

test("a resume repeated after a failure before the wait was cleared queues no second job", async (t) => {
  const { dir, engine, advance } = setup(t);
  failedRun(dir, "planner", { signal: "main-green" });
  route(engine, listRuns(dir));
  const wait = readRun(dir, "planner-1").wait;
  advance(120_000);
  const green = snapOf(T0 + 180_000, { main: { oid: SHA, ci: "green", failed: [] } });
  await waitStep(engine, green);
  updateRun(dir, "planner-1", { wait }, T0); // as if the clear had not happened
  await waitStep(engine, green);
  assert.equal(queued(dir).length, 1, "the queue keys the job");
});

test("a planner's wait does not stop a re-plan after a later maintainer comment", async (t) => {
  const { dir, engine } = setup(t);
  failedRun(dir, "planner", { signal: "pr-merged", target: 627 });
  route(engine, listRuns(dir));
  const of = (items) => ({ ...snapOf(T0), issues: [{ ...issue(12), labels: [{ name: "Ready" }], created_at: "2026-12-12T09:00:00Z", updated_at: "2026-12-12T12:00:00Z", items }], prs: [] });
  assert.deepEqual(planJobs(engine, of([]), listRuns(dir), []), [], "parked: no plan, nothing changed since the planner run");
  const plan = planItem({ at: "2026-12-12T09:30:00Z" });
  const comment = { body: "plan without #627", at: "2026-12-12T12:00:00Z", login: "alice", bot: false };
  assert.equal(planJobs(engine, of([plan, comment]), listRuns(dir), []).length, 1, "a maintainer comment after the plan plans again; the newer run then drops the wait");
});

test("a verifier's wait holds back other verifiers only while the PR is at the head it waited on", async (t) => {
  const { dir, engine } = setup(t);
  failedRun(dir, "verifier", { signal: "pr-merged", target: 99 });
  updateRun(dir, "verifier-1", { targetHead: H0 }, T0);
  route(engine, listRuns(dir));
  updateRun(dir, "verifier-1", { state: "recorded" }, T0);
  assert.equal(readRun(dir, "verifier-1").wait.head, H0);
  assert.deepEqual(pendingReviewJobs(engine, { ...snapOf(T0), prs: [pr(30, H0)] }, listRuns(dir), []), []);
  assert.equal(pendingReviewJobs(engine, { ...snapOf(T0), prs: [pr(30, H1)] }, listRuns(dir), []).length, 1);
});

test("a resumed reviewer slot keeps its head and note when its job is dropped before it starts", async (t) => {
  const { rewindReviewer } = await import("../workflow/lib/engine/reviews.mjs");
  const { dir, engine, advance } = setup(t);
  bindAgent(filesState(dir), 12, { agent: { kind: "memory", agentId: "impl" }, provider: "claude", model: "opus", pr: 30 }, "new", T0);
  const snap = (at, p = pr(), extra = {}) => ({ ...snapOf(at, extra), issues: [issue(12, ONE)], prs: [p] });
  const { jobs } = await reviewStep(engine, snap(T0), []);
  failedRun(dir, "reviewer", { signal: "main-green" }, { id: "rv-1", cause: jobs[0].cause });
  route(engine, listRuns(dir));
  await reviewStep(engine, snap(T0), listRuns(dir));
  advance(120_000);
  const later = snap(T0 + 180_000, pr(30, H1), { main: { oid: SHA, ci: "green", failed: [] } });
  assert.equal((await waitStep(engine, later)).length, 1);
  const first = (await reviewStep(engine, later, listRuns(dir))).jobs[0];
  assert.deepEqual([first.review.head, /main is green/.test(first.note)], [H1, true]);
  // Its run starts, then the maintainer stops it: the slot goes back to pending.
  const started = { run: "rv-2", role: "reviewer", ref: { issue: 12, pr: 30 }, state: "starting", startedBy: { kind: "engine", cause: first.cause } };
  await reviewStep(engine, later, [...listRuns(dir), started]);
  assert.equal(rewindReviewer(filesState(dir), 30, started), true);
  const again = (await reviewStep(engine, later, listRuns(dir))).jobs[0];
  assert.deepEqual([again.review.head, again.note], [H1, first.note]);
});

test("apm-flow status reads waiting planners, reviewers and verifiers, not only bindings", async () => {
  const cli = await import("../workflow/lib/engine/cli.mjs");
  assert.equal(cli.listWaits, listWaits);
});

test("a dry run writes nothing", async (t) => {
  const { dir, engine, advance } = setup(t);
  failedRun(dir, "planner", { signal: "main-green" });
  route(engine, listRuns(dir));
  advance(120_000);
  engine.dryRun = true;
  assert.equal((await waitStep(engine, snapOf(T0 + 180_000, { main: { oid: SHA, ci: "green", failed: [] } }))).length, 1);
  assert.deepEqual(queued(dir), []);
  assert.ok(readRun(dir, "planner-1").wait);
  enqueueJobs(dir, [], T0);
});

test("summarize: a split parent is not listed as waiting on a maintainer, but a reply on it still reaches toAct (#837)", () => {
  const blocked = [{ number: 12, title: "split", breakdown: true }, { number: 13, title: "split, replied", breakdown: true, reply: "2026-12-16T01:00:00Z" }, { number: 14, title: "plain" }];
  const sum = summarize({ prs: [], blocked, unanswered: [], ready: [], waiting: [] });
  assert.deepEqual(sum.blocked.map((b) => b.number), [14]);
  assert.deepEqual(sum.toAct.map((a) => a.number), [13]);
});

test("listWaits reads indexed runs without opening unindexed day folders or archives and accepts preloaded runs and bindings (#2448)", (t) => {
  const { dir } = setup(t);
  const OLD = Date.parse("2026-11-01T10:00:00Z");
  const UNINDEXED = Date.parse("2026-10-20T10:00:00Z");

  bindAgent(filesState(dir), 10, { agent: { kind: "memory", agentId: "impl-10" }, provider: "claude", model: "opus", pr: 20 }, "new", OLD);
  setWait(filesState(dir), 10, { signal: "main-green", target: null, by: "implementer", why: "main red" }, OLD);

  for (const [id, role, prNo] of [["p-old", "planner", null], ["r-old", "reviewer", 30], ["v-old", "verifier", 31]]) {
    failedRun(dir, role, null, { id, issueNo: 12, prNo, now: OLD });
    updateRun(dir, id, { state: "recorded", routed: true, wait: { signal: "main-green", target: null, since: new Date(OLD).toISOString(), by: role, why: "red" } }, OLD + 1);
  }

  // Unindexed routed terminal run and archive file.
  const done = createRun(dir, newRun({ run: "old-done", issue: 99, role: "implementer" }, UNINDEXED), UNINDEXED);
  updateRun(dir, done.run, { state: "recorded", routed: true }, UNINDEXED + 1);
  const archiveDir = path.join(dir, "runs", "archive");
  fs.mkdirSync(archiveDir, { recursive: true });
  fs.writeFileSync(path.join(archiveDir, "2026-10-01.json"), JSON.stringify({
    v: 1,
    day: "2026-10-01",
    runs: { "arch-1": { ...newRun({ run: "arch-1", issue: 100, role: "implementer" }, Date.parse("2026-10-01T10:00:00Z")), state: "recorded", routed: true } },
  }));

  const touched = [];
  const origRead = fs.readFileSync;
  const origReaddir = fs.readdirSync;
  t.mock.method(fs, "readFileSync", (p, ...rest) => {
    touched.push(String(p));
    return origRead.call(fs, p, ...rest);
  });
  t.mock.method(fs, "readdirSync", (p, ...rest) => {
    touched.push(String(p));
    return origReaddir.call(fs, p, ...rest);
  });

  const expected = [["implementer", 10, 20], ["planner", 12, null], ["reviewer", 12, 30], ["verifier", 12, 31]];
  assert.deepEqual(listWaits(dir).map((w) => [w.role, w.issue, w.pr]).sort(), expected);
  assert.deepEqual(listWaits(dir, filesState(dir)).map((w) => [w.role, w.issue, w.pr]).sort(), expected);
  assert.equal(touched.some((p) => p.includes("2026-10-20") || p.includes(`${path.sep}archive`)), false, `unexpected reads: ${touched.join(", ")}`);

  // Preloaded { runs, bindings } bypasses disk reads on state.
  const unusedState = {
    runs: { indexed: () => { throw new Error("should not read runs"); } },
    keyed: () => ({ all: () => { throw new Error("should not read bindings"); } }),
  };
  const preloaded = listWaits(dir, unusedState, {
    bindings: [{ issue: 40, pr: 41, wait: { signal: "pr-merged", target: 50 } }],
    runs: [{ role: "verifier", ref: { issue: 42, pr: 43 }, wait: { signal: "main-green", target: null } }],
  });
  assert.deepEqual(preloaded.map((w) => [w.role, w.issue, w.pr]), [["implementer", 40, 41], ["verifier", 42, 43]]);
});
