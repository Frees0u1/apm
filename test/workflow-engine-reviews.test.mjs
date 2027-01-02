// Reviewers (engine/reviews.mjs): once per PR on its first head, the reviewer gate, the maintainer's skip, retry then
// stall, and one review-fix turn with every finding.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { startHold } from "../workflow/lib/engine/delivery.mjs";
import { bindAgent, readBinding } from "../workflow/lib/engine/implementers.mjs";
import { findingsText, pickProvider, readReview, reviewGate, reviewHold, reviewStep, reviewSummary } from "../workflow/lib/engine/reviews.mjs";
import { createRun, listRuns, newRun, transition } from "../workflow/lib/engine/runs.mjs";
import { fill } from "../workflow/lib/engine/queue.mjs";
import { writeJson } from "../workflow/lib/engine/store.mjs";
import { decide, readDecision } from "../workflow/lib/engine/decisions.mjs";
import { applyDecision, openStallDecisions } from "../workflow/lib/engine/stalled.mjs";
import { readStalls } from "../workflow/lib/engine/stalls.mjs";
import { planItem, PLAN } from "./plan-helper.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: ["claude", "codex"], roles: { reviewer: ["claude", "codex"] } } };
const H0 = "a".repeat(40);
const H1 = "b".repeat(40);
const TWO = { ...PLAN, review: { reviewers: [{ focus: "lease", paths: ["src/a.mjs"] }, { focus: "errors", paths: ["src/b.mjs"] }], why: "two areas" } };
const issue = (plan = TWO) => ({ number: 12, title: "x", body: "", labels: [{ name: "Working" }], items: [planItem({ plan })], complete: true });
const pr = (head = H0, extra = {}) => ({ number: 30, title: "x", headRefName: "agent/issue-12", headRefOid: head, isDraft: false, labels: [], comments: [], reviewItems: [], complete: true, ...extra });

function setup(t, plan = TWO) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-reviews-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = Date.parse("2026-12-09T10:00:00Z");
  const engine = { dir, state: filesState(dir), config, now: () => clock, backends: {} };
  bindAgent(filesState(dir), 12, { agent: { kind: "memory", agentId: "impl" }, provider: "claude", model: "opus", pr: 30 }, "new", clock);
  return { dir, engine, snap: (p = pr()) => ({ issues: [issue(plan)], prs: [p] }), advance: (ms) => (clock += ms) };
}
const run = (job, state, result = null) => ({ run: `r-${job.review.slot}-${job.attempt}`, role: "reviewer", ref: { issue: 12, pr: 30 }, state, startedBy: { kind: "engine", cause: job.cause }, provider: job.provider ?? job.prefer, result });
const reviewed = (findings) => ({ v: 1, role: "reviewer", issue: 12, pr: 30, status: "reviewed", next: "review", needs: null, summary: "ok", head: H0, findings });

test("reviewers: the plan's reviewers start once on the PR's first head, on providers other than the implementer's", async (t) => {
  const { dir, engine, snap } = setup(t);
  const first = await reviewStep(engine, snap(), []);
  assert.deepEqual(first.jobs.map((j) => [j.role, j.review.slot, j.review.head, j.prefer, j.provider]), [["reviewer", 0, H0, "codex", undefined], ["reviewer", 1, H0, "codex", undefined]], "the pick is a preference, not a fixed provider (#2233)");
  assert.deepEqual(first.jobs.map((j) => j.avoid), ["claude", "claude"], "the implementer's provider travels with the preference, so a fallback keeps the reviewer apart from it");
  assert.deepEqual(reviewSummary(readReview(filesState(dir), 30)), { planned: 2, returned: 0, skipped: 0, missing: 0, waiting: 2, released: null, head: H0 });
  // A later head starts nothing: reviewers run once per PR.
  const again = await reviewStep(engine, snap(pr(H1)), []);
  assert.deepEqual(again.jobs, []);
  assert.equal(readReview(filesState(dir), 30).h0, H0);
});

test("review.planned carries the plan's reason only for a valid zero-reviewer plan, so the line can show the skip", async (t) => {
  const none = setup(t, PLAN); // zero reviewers with a recorded reason
  await reviewStep(none.engine, none.snap(), []);
  assert.deepEqual(filesState(none.dir).events.read({ kind: "review.planned" }).map((e) => ({ pr: e.pr, reviewers: e.reviewers, reason: e.reason ?? null })),
    [{ pr: 30, reviewers: 0, reason: "a small change" }]);

  const two = setup(t); // a plan that names reviewers records no skip reason
  await reviewStep(two.engine, two.snap(), []);
  const planned = filesState(two.dir).events.read({ kind: "review.planned" });
  assert.equal(planned.length, 1);
  assert.equal(planned[0].reviewers, 2);
  assert.ok(!("reason" in planned[0]));
});

test("reviewer gate: the verifier waits for every reviewer, then for the implementer to address the findings", async (t) => {
  const { dir, engine, snap } = setup(t);
  const { jobs } = await reviewStep(engine, snap(), []);
  assert.match(reviewGate(filesState(dir), 30, 12), /waiting for 2 of 2 reviewers/);
  assert.match(startHold(engine, snap(), { role: "verifier", pr: 30 }).why, /reviewer gate/);
  const runs = [run(jobs[0], "recorded", reviewed([{ file: "src/a.mjs", line: 3, scenario: "two ticks take the lease", suggestion: "check the pid" }])), run(jobs[1], "running")];
  await reviewStep(engine, snap(), runs);
  assert.match(reviewGate(filesState(dir), 30, 12), /waiting for 1 of 2 reviewers \(running\)/);
  assert.equal(readBinding(filesState(dir), 12).inbox.length, 0, "nothing is sent before every reviewer is in");
  runs[1] = run(jobs[1], "recorded", reviewed([]));
  const done = await reviewStep(engine, snap(), runs);
  assert.deepEqual(done.sent, [30]);
  const inbox = readBinding(filesState(dir), 12).inbox;
  assert.equal(inbox.length, 1, "one review-fix turn for all findings");
  assert.equal(inbox[0].kind, "review-fix");
  assert.equal(inbox[0].head, null, "findings are not dropped when the head moves");
  assert.match(inbox[0].text, /2 of 2[\s\S]*1\. \(\S+:f1\) \[lease\] src\/a\.mjs:3: two ticks take the lease Suggestion: check the pid/);
  assert.match(reviewGate(filesState(dir), 30, 12), /not addressed the reviewers' findings yet/);
  // Sent once only.
  assert.deepEqual((await reviewStep(engine, snap(), runs)).sent, []);
});

const queueRefusal = (dir, jobs, reasons, selfClearing) => writeJson(path.join(dir, "queue.json"), { v: 1, jobs: jobs.map((j) => ({ key: `reviewer:12:30:-:1:slot-${j.review.slot}`, job: j, at: "2026-12-09T10:00:00Z", reasons, selfClearing })) });

test("reviewers: a slot whose job is queued reads queued, becomes running once its run exists, and a legacy running slot with no run reads queued (#543)", async (t) => {
  const { dir, engine, snap } = setup(t);
  const { jobs } = await reviewStep(engine, snap(), []);
  assert.deepEqual(readReview(filesState(dir), 30).slots.map((s) => s.status), ["queued", "queued"]);
  assert.match(reviewGate(filesState(dir), 30, 12), /waiting for 2 of 2 reviewers \(queued, queued\)/);
  assert.equal(reviewSummary(readReview(filesState(dir), 30)).waiting, 2, "a queued slot is open");
  await reviewStep(engine, snap(), [run(jobs[0], "starting")]);
  assert.deepEqual(readReview(filesState(dir), 30).slots.map((s) => [s.status, s.run]), [["running", "r-0-1"], ["queued", null]]);
  // A record written before `queued` existed.
  const rec = readReview(filesState(dir), 30);
  rec.slots[1].status = "running";
  writeJson(path.join(dir, "reviews", "pr-30.json"), rec);
  await reviewStep(engine, snap(), [run(jobs[0], "starting")]);
  assert.deepEqual(readReview(filesState(dir), 30).slots.map((s) => s.status), ["running", "queued"]);
  // A queued reviewer still holds the verifier, and a maintainer approval still skips it.
  assert.match(startHold(engine, snap(), { role: "verifier", pr: 30 }).why, /reviewer gate/);
  const approved = pr(H0, { reviewItems: [{ login: "alice", approved: true, commit: H0, at: "2026-12-09T11:00:00Z" }] });
  await reviewStep(engine, snap(approved), [run(jobs[0], "starting")]);
  assert.deepEqual(readReview(filesState(dir), 30).slots.map((s) => s.status), ["skipped", "skipped"]);
});

test("reviewer gate: reviewers held only by a quota pause say why, resume by themselves and carry no approval hint (#543)", async (t) => {
  const { dir, engine, snap } = setup(t);
  const { jobs } = await reviewStep(engine, snap(), []);
  const why = "no reviewer provider available (claude paused (quota: Session 95% >= 90% until 2026-12-12T01:29:59Z, by engine))";
  queueRefusal(dir, jobs, [why], true);
  assert.deepEqual(reviewHold(filesState(dir), 30, 12), { why: `reviewer not started: ${why}; resumes by itself`, selfClearing: true });
  assert.doesNotMatch(reviewGate(filesState(dir), 30, 12), /approval/);
  assert.match(reviewGate(filesState(dir), 30, 12), /01:29:59Z/);
  assert.match(startHold(engine, snap(), { role: "verifier", pr: 30 }).why, /reviewer gate: reviewer not started: .*resumes by itself/);
});

test("reviewer gate: a refusal that does not clear by itself, or a reviewer with no refusal yet, keeps the approval hint (#543)", async (t) => {
  const { dir, engine, snap } = setup(t);
  const { jobs } = await reviewStep(engine, snap(), []);
  queueRefusal(dir, jobs, ["capacity: 4 of 4 reviewer slots busy"], false);
  assert.deepEqual(reviewHold(filesState(dir), 30, 12), { why: "reviewer not started: capacity: 4 of 4 reviewer slots busy; a maintainer approval of the current head skips them", selfClearing: false });
  // One slot refused for a pause and the other not refused at all: the second is not held by anything that clears itself.
  queueRefusal(dir, [jobs[0]], ["no reviewer provider available (claude paused (quota: x))"], true);
  const mixed = reviewHold(filesState(dir), 30, 12);
  assert.equal(mixed.selfClearing, false);
  assert.match(mixed.why, /resumes by itself; a maintainer approval of the current head skips them/);
  // No refusal recorded: as before, with the slot statuses.
  writeJson(path.join(dir, "queue.json"), { v: 1, jobs: [] });
  assert.match(reviewGate(filesState(dir), 30, 12), /^waiting for 2 of 2 reviewers \(queued, queued\); a maintainer approval of the current head skips them$/);
});

test("reviewers: a failed reviewer is missing at once: a stall; only the maintainer's retry starts it again, once", async (t) => {
  const { dir, engine, snap } = setup(t, { ...PLAN, review: { reviewers: [{ focus: "lease", paths: ["src/a.mjs"] }], why: "one" } });
  const [j1] = (await reviewStep(engine, snap(), [])).jobs;
  const out = await reviewStep(engine, snap(), [run(j1, "no_report")]);
  assert.deepEqual(out.jobs, [], "no new reviewer agent by itself");
  assert.deepEqual(out.stalled, [30]);
  assert.equal(readReview(filesState(dir), 30).slots[0].status, "missing");
  assert.match(readStalls(filesState(dir)).find((s) => s.kind === "reviewer").reason, /reviewer "lease" did not report \(run .* no_report on /);
  assert.match(reviewGate(filesState(dir), 30, 12), /waiting for 1 of 1 reviewer \(missing\)/);
  // The stall's decision: a retry (the maintainer's) starts the missing reviewer again, with a cause of its own.
  const opened = openStallDecisions(engine, snap());
  assert.equal(opened.length, 1);
  const d = readDecision(dir, opened[0]);
  assert.deepEqual([d.kind, d.target, d.options.map((o) => o.label)], ["stalled", "pr-30", ["Retry missing reviewers", "Park it", "Give up"]]);
  assert.deepEqual(d.options.filter((o) => o.maintainerOnly).map((o) => o.id), ["retry", "drop"], "new reviewer agents and giving up are the maintainer's");
  assert.throws(() => decide(dir, d.id, "retry", { by: "supervisor:1", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  decide(dir, d.id, "retry", { by: "alice" });
  assert.deepEqual(applyDecision(engine, readDecision(dir, d.id), { authorized: true }), []);
  assert.deepEqual(readStalls(filesState(dir)), []);
  const runs = [run(j1, "no_report")];
  const [j2] = (await reviewStep(engine, snap(), runs)).jobs;
  assert.deepEqual([j2.attempt, j2.cause], [2, "review:pr-30:0:1"]);
  assert.deepEqual((await reviewStep(engine, snap(), [...runs, run(j2, "lost")])).stalled, [30], "one attempt per retry");
});

test("reviewers: a run lost at quota resume because its agent is gone gets one more attempt on that head, with no stall; lost again it is missing", async (t) => {
  const { dir, engine, snap } = setup(t, { ...PLAN, review: { reviewers: [{ focus: "lease", paths: ["src/a.mjs"] }], why: "one" } });
  const [j1] = (await reviewStep(engine, snap(), [])).jobs;
  const gone = { ...run(j1, "lost"), lostCause: "quota-resume-gone", note: "quota resume: The original agent is no longer available." };
  const out = await reviewStep(engine, snap(), [gone]);
  assert.deepEqual(out.stalled, [], "no stall");
  assert.deepEqual(readStalls(filesState(dir)), []);
  assert.equal(out.jobs.length, 1, "exactly one new reviewer run");
  const [j2] = out.jobs;
  assert.deepEqual([j2.attempt, j2.cause], [2, "review:pr-30:0:1"]);
  assert.equal(readReview(filesState(dir), 30).slots[0].quotaRetry.run, gone.run);
  const [ev] = filesState(dir).events.read({ kind: "run.quota-retry" });
  assert.deepEqual([ev.run, ev.role, ev.pr], [gone.run, "reviewer", 30]);
  assert.match(ev.reason, /no longer available/);
  // Lost the same way again on the same head: the normal path, missing and a stall.
  const again = await reviewStep(engine, snap(), [gone, { ...run(j2, "lost"), lostCause: "quota-resume-gone" }]);
  assert.deepEqual(again.stalled, [30]);
  assert.deepEqual(again.jobs, []);
  assert.equal(readReview(filesState(dir), 30).slots[0].status, "missing");
  assert.equal(filesState(dir).events.read({ kind: "run.quota-retry" }).length, 1);
});

test("reviewers: a run that is lost for another reason is missing at once, with no quota retry", async (t) => {
  const { dir, engine, snap } = setup(t, { ...PLAN, review: { reviewers: [{ focus: "lease", paths: ["src/a.mjs"] }], why: "one" } });
  const [j1] = (await reviewStep(engine, snap(), [])).jobs;
  const out = await reviewStep(engine, snap(), [run(j1, "lost")]);
  assert.deepEqual(out.stalled, [30]);
  assert.deepEqual(out.jobs, []);
  assert.deepEqual(filesState(dir).events.read({ kind: "run.quota-retry" }), []);
});

test("reviewers: the maintainer's approval of the current head skips the open reviewers and lifts the stall", async (t) => {
  const { dir, engine, snap } = setup(t);
  const { jobs } = await reviewStep(engine, snap(), []);
  const runs = [run(jobs[0], "recorded", reviewed([{ file: "src/a.mjs", line: null, scenario: "s", suggestion: "f" }])), run(jobs[1], "running")];
  const approved = pr(H0, { reviewItems: [{ login: "alice", approved: true, commit: H0, at: "2026-12-09T11:00:00Z" }] });
  const out = await reviewStep(engine, snap(approved), runs);
  assert.deepEqual(out.released, [30]);
  const rec = readReview(filesState(dir), 30);
  assert.deepEqual(rec.slots.map((s) => [s.status, s.by]), [["returned", null], ["skipped", "alice"]]);
  assert.deepEqual(rec.released, { by: "alice", at: "2026-12-09T11:00:00Z", head: H0 });
  assert.match(readBinding(filesState(dir), 12).inbox[0].text, /1 of 2; 1 skipped by alice/, "the findings that came back still go to the implementer");
});

test("reviewers: a plan without reviewers opens no gate; a PR with no bound implementer is not followed", async (t) => {
  const { dir, engine, snap } = setup(t, PLAN);
  assert.deepEqual((await reviewStep(engine, snap(), [])).jobs, []);
  assert.equal(reviewGate(filesState(dir), 30, 12), null);
  const other = await reviewStep(engine, { issues: [], prs: [{ ...pr(), number: 31, headRefName: "agent/issue-99" }] }, []);
  assert.deepEqual(other.jobs, []);
  assert.equal(readReview(filesState(dir), 31), null);
  assert.equal(pickProvider({ ...config, dispatch: { ...config.dispatch, roles: { reviewer: ["claude"] } } }, { i: 0, providers: [] }, "claude"), "claude", "the implementer's provider when it is the only one");
});

test("reviewers: a live run in starting, queued, running, waiting or suspended blocks a duplicate job even without a review field (#733)", async (t) => {
  for (const state of ["queued", "starting", "running", "waiting", "suspended"]) {
    const { dir, engine, snap } = setup(t);
    // Slot 0 already has a live run whose `review` field is not yet written (only startedBy.cause names the slot).
    const existing = { run: `r-live-${state}`, role: "reviewer", ref: { issue: 12, pr: 30 }, state, startedBy: { kind: "engine", cause: "review:pr-30:0:0" }, provider: "codex", result: null };
    const first = await reviewStep(engine, snap(), [existing]);
    // Slot 0 is adopted as running with no new job; slot 1 still starts once.
    assert.deepEqual(first.jobs.map((j) => j.review.slot), [1], `${state}: only the unstarted slot gets a job`);
    const rec = readReview(filesState(dir), 30);
    assert.deepEqual(rec.slots.map((s) => [s.status, s.run]), [["running", existing.run], ["queued", null]], `${state}: slot 0 adopts the live run`);
    assert.deepEqual(readStalls(filesState(dir)), [], `${state}: a live/suspended reviewer is not marked missing`);
    // Repeated ticks create no second job for either slot.
    const second = await reviewStep(engine, snap(), [existing]);
    assert.deepEqual(second.jobs, [], `${state}: repeated tick creates no duplicate job`);
  }
});

test("reviewers: fill drops a queued duplicate reviewer job when a starting run exists without a review field (#733)", async (t) => {
  const { dir, engine, snap } = setup(t);
  const now = engine.now();
  const r = newRun({ repo: "a/b", issue: 12, pr: 30, role: "reviewer", startedBy: { kind: "engine", cause: "review:pr-30:0:0" } }, now);
  createRun(engine.state, r, now);
  transition(engine.state, r.run, "starting", {}, now);
  const dupJob = { role: "reviewer", issue: 12, pr: 30, cause: "review:pr-30:0:0", attempt: 1, review: { focus: "lease", paths: ["src/a.mjs"], head: H0, slot: 0 }, provider: "codex" };
  const otherSlotJob = { role: "reviewer", issue: 12, pr: 30, cause: "review:pr-30:1:0", attempt: 1, review: { focus: "errors", paths: ["src/b.mjs"], head: H0, slot: 1 }, provider: "codex" };
  const out = await fill(engine, [dupJob, otherSlotJob], snap());
  assert.equal(out.started.length, 0);
  assert.deepEqual(out.admitted.map((a) => a.job.review.slot), [1], "distinct slot is admitted");
  assert.equal(out.refused.length, 1);
  assert.equal(out.refused[0].job.review.slot, 0);
  assert.match(out.refused[0].reasons.join("; "), /already running/);
  // The duplicate job was dropped from the durable queue.
  const queue = JSON.parse(fs.readFileSync(path.join(dir, "queue.json"), "utf8")).jobs;
  assert.deepEqual(queue.map((e) => e.job.review.slot), [1]);
});

test("reviewers: an adopted live run with a different cause is still followed to completion (#733)", async (t) => {
  const { dir, engine, snap } = setup(t, { ...PLAN, review: { reviewers: [{ focus: "lease", paths: ["src/a.mjs"] }], why: "one" } });
  const manual = { run: "r-manual-0", role: "reviewer", ref: { issue: 12, pr: 30 }, state: "starting", startedBy: { kind: "cli", cause: "manual-start" }, review: { slot: 0, head: H0 }, provider: "codex", result: null };
  const first = await reviewStep(engine, snap(), [manual]);
  assert.deepEqual(first.jobs, []);
  assert.deepEqual(readReview(filesState(dir), 30).slots.map((s) => [s.status, s.run]), [["running", "r-manual-0"]]);
  // Next tick while still running: stays running (does not reset to queued).
  await reviewStep(engine, snap(), [{ ...manual, state: "running" }]);
  assert.deepEqual(readReview(filesState(dir), 30).slots.map((s) => [s.status, s.run]), [["running", "r-manual-0"]]);
  // Once reported and recorded, the slot finishes and closes the gate.
  const done = await reviewStep(engine, snap(), [{ ...manual, state: "recorded", result: reviewed([]) }]);
  assert.deepEqual(done.sent, [30]);
  assert.equal(readReview(filesState(dir), 30).slots[0].status, "returned");
});

test("retargetReviewer rewinds superseded slot to current head without stalling or duplicating (#718)", async (t) => {
  const { retargetReviewer } = await import("../workflow/lib/engine/reviews.mjs");
  const NEW = "b".repeat(40);
  const { dir, engine, snap } = setup(t, { ...PLAN, review: { reviewers: [{ focus: "lease", paths: ["src/a.mjs"] }], why: "one" } });
  const step1 = await reviewStep(engine, snap(), []);
  assert.equal(step1.jobs.length, 1);
  const r1 = { run: "rv-old", role: "reviewer", ref: { issue: 12, pr: 30 }, state: "suspended", targetHead: H0, startedBy: { cause: step1.jobs[0].cause }, review: { slot: 0, head: H0 }, suspension: { pool: "claude", failures: 1 } };
  await reviewStep(engine, snap(), [r1]);
  assert.equal(readReview(filesState(dir), 30).slots[0].status, "running");

  // Supersede and retarget to NEW head.
  assert.equal(retargetReviewer(filesState(dir), 30, r1, NEW), true);
  const slotAfter = readReview(filesState(dir), 30).slots[0];
  assert.equal(slotAfter.status, "pending");
  assert.equal(slotAfter.head, NEW);
  assert.equal(slotAfter.attempts, 1);
  assert.equal(slotAfter.run, null);

  // Next reviewStep schedules exactly one job for NEW; repeated tick while queued schedules no duplicate.
  const baseSnap = snap();
  const snapNew = { ...baseSnap, prs: [{ ...baseSnap.prs[0], headRefOid: NEW }] };
  const step2 = await reviewStep(engine, snapNew, [{ ...r1, state: "cancelled" }]);
  assert.equal(step2.jobs.length, 1);
  assert.equal(step2.jobs[0].review.head, NEW);
  assert.equal(step2.stalled.length, 0);
  const step3 = await reviewStep(engine, snapNew, [{ ...r1, state: "cancelled" }]);
  assert.equal(step3.jobs.length, 0, "repeated tick while queued does not duplicate");
});

const ONE = { ...PLAN, review: { reviewers: [{ focus: "lease", paths: ["src/a.mjs"] }], why: "one" } };

test("reviewers: a missing slot starts again once on a new head, and is missing again (no loop) if it fails there (#835)", async (t) => {
  const { dir, engine, snap } = setup(t, ONE);
  const [j1] = (await reviewStep(engine, snap(), [])).jobs;
  await reviewStep(engine, snap(), [run(j1, "no_report")]);
  assert.equal(readReview(filesState(dir), 30).slots[0].status, "missing");
  assert.equal((await reviewStep(engine, snap(), [run(j1, "no_report")])).jobs.length, 0, "the same head starts nothing");
  const out = await reviewStep(engine, snap(pr(H1)), [run(j1, "no_report")]);
  assert.deepEqual(out.jobs.map((j) => [j.review.slot, j.review.head, j.attempt]), [[0, H1, 2]]);
  assert.deepEqual(readStalls(filesState(dir)), [], "the obsolete stall is cleared");
  const j2 = out.jobs[0];
  const failed = await reviewStep(engine, snap(pr(H1)), [run(j1, "no_report"), run(j2, "lost")]);
  assert.deepEqual([failed.jobs, failed.stalled], [[], [30]]);
  assert.equal(readReview(filesState(dir), 30).slots[0].status, "missing");
  assert.equal((await reviewStep(engine, snap(pr(H1)), [run(j1, "no_report"), run(j2, "lost")])).jobs.length, 0);
});

test("reviewers: a missing slot of a Manual PR is left alone on a new head (#835)", async (t) => {
  const { dir, engine, snap } = setup(t, ONE);
  const [j1] = (await reviewStep(engine, snap(), [])).jobs;
  await reviewStep(engine, snap(), [run(j1, "no_report")]);
  const out = await reviewStep(engine, snap(pr(H1, { labels: [{ name: "Manual" }] })), [run(j1, "no_report")]);
  assert.deepEqual(out.jobs, []);
  assert.equal(readReview(filesState(dir), 30).slots[0].status, "missing");
});

test("reviewers: a missing slot whose stall is gone gets a fresh stall once, and a fresh card (#835)", async (t) => {
  const { dir, engine, snap, advance } = setup(t, ONE);
  const [j1] = (await reviewStep(engine, snap(), [])).jobs;
  await reviewStep(engine, snap(), [run(j1, "no_report")]);
  const [d1] = openStallDecisions(engine, snap());
  // The card is closed and its stall lifted (a hold, then released).
  const { clearStall } = await import("../workflow/lib/engine/stalls.mjs");
  clearStall(filesState(dir), "reviewer:pr-30", engine.now(), "released");
  openStallDecisions(engine, snap());
  advance(1000);
  const out = await reviewStep(engine, snap(), [run(j1, "no_report")]);
  assert.deepEqual(out.stalled, [30]);
  const [d2] = openStallDecisions(engine, snap());
  assert.ok(d2 && d2 !== d1, "a new card opens");
  assert.equal((await reviewStep(engine, snap(), [run(j1, "no_report")])).stalled.length, 0, "idempotent while the card is open");
  assert.equal(readStalls(filesState(dir)).length, 1);
});

test("reviewHold: a missing reviewer does not clear by itself (#835)", async (t) => {
  const { dir, engine, snap } = setup(t, ONE);
  const [j1] = (await reviewStep(engine, snap(), [])).jobs;
  assert.equal(reviewHold(filesState(dir), 30, 12).selfClearing, true);
  await reviewStep(engine, snap(), [run(j1, "no_report")]);
  assert.equal(reviewHold(filesState(dir), 30, 12).selfClearing, false);
});

test("a bound PR with no review record holds the verifier until reviewStep records it; the planned reviewer is queued first (#2015)", async (t) => {
  const { dir, engine, snap } = setup(t, ONE);
  const state = filesState(dir);
  // AC-2: a bound issue's PR with no record holds, by itself; a draft PR and an unbound issue do not.
  assert.deepEqual(reviewHold(state, 30, 12), { why: "the reviewers of PR #30 are not recorded yet", selfClearing: true });
  assert.equal(reviewHold(state, 30, 12, true), null);
  assert.equal(reviewHold(state, 30, null), null);
  assert.equal(reviewHold(state, 30, 99), null);
  // AC-1: the verifier waits for a PR the snapshot does not show, and for the missing record; a reviewer job keeps the old rule.
  const verifier = { role: "verifier", issue: 12, pr: 30 };
  assert.match(startHold(engine, { issues: [], prs: [] }, verifier).why, /PR #30 is not in the snapshot yet/);
  assert.equal(startHold(engine, { issues: [], prs: [] }, { role: "reviewer", issue: 12, pr: 30 }), null);
  assert.match(startHold(engine, snap(), verifier).why, /reviewer gate: the reviewers of PR #30 are not recorded yet/);
  // AC-4: the next tick records the plan and queues the reviewer; the verifier still waits on it.
  const out = await reviewStep(engine, snap(), []);
  assert.equal(out.jobs.length, 1);
  assert.equal(readReview(state, 30).planned, 1);
  assert.match(startHold(engine, snap(), verifier).why, /waiting for 1 of 1 reviewer/);
});

test("retryRun and handOffRun keep a planned reviewer's slot, so the findings reach the implementer (#835)", async (t) => {
  const { retryRun } = await import("../workflow/lib/engine/control.mjs");
  const { readQueue } = await import("../workflow/lib/engine/store.mjs");
  const { dir, engine, snap } = setup(t, ONE);
  const [j1] = (await reviewStep(engine, snap(), [])).jobs;
  const r = newRun({ run: "rv-1", repo: "a/b", issue: 12, pr: 30, role: "reviewer", startedBy: { kind: "engine", cause: j1.cause } }, engine.now());
  createRun(engine.state, { ...r, review: j1.review, state: "no_report" }, engine.now());
  await reviewStep(engine, snap(), listRuns(engine.state));
  assert.equal(readReview(filesState(dir), 30).slots[0].status, "missing");
  const job = retryRun(dir, "rv-1", { by: "alice", now: engine.now() });
  assert.deepEqual([job.review, job.cause, job.attempt], [{ focus: "lease", paths: ["src/a.mjs"], head: H0, slot: 0 }, "review:pr-30:0:1", 2]);
  assert.deepEqual(readStalls(filesState(dir)), []);
  assert.equal(readReview(filesState(dir), 30).slots[0].status, "queued");
  assert.equal(readQueue(filesState(dir)).length, 1);
  const done = newRun({ run: "rv-2", repo: "a/b", issue: 12, pr: 30, role: "reviewer", startedBy: { kind: "engine", cause: job.cause } }, engine.now());
  const finished = { ...done, state: "recorded", result: reviewed([{ file: "src/a.mjs", line: 3, scenario: "s", suggestion: "f" }]) };
  const out = await reviewStep(engine, snap(), [...listRuns(engine.state), finished]);
  assert.deepEqual(out.sent, [30]);
  assert.equal(readReview(filesState(dir), 30).slots[0].status, "returned");
  assert.match(readBinding(filesState(dir), 12).inbox[0].text, /Address every finding/);
});


test("retryRun refuses a reviewer run its slot has moved past, and starts nothing (#835)", async (t) => {
  const { retryRun } = await import("../workflow/lib/engine/control.mjs");
  const { readQueue } = await import("../workflow/lib/engine/store.mjs");
  const { retargetReviewer } = await import("../workflow/lib/engine/reviews.mjs");
  const { dir, engine, snap } = setup(t, ONE);
  const [j1] = (await reviewStep(engine, snap(), [])).jobs;
  const r1 = { ...newRun({ run: "rv-1", repo: "a/b", issue: 12, pr: 30, role: "reviewer", startedBy: { kind: "engine", cause: j1.cause } }, engine.now()), review: j1.review, state: "running" };
  await reviewStep(engine, snap(), [r1]);
  retargetReviewer(filesState(dir), 30, r1, H1);
  createRun(engine.state, { ...r1, state: "cancelled" }, engine.now());
  const before = JSON.stringify(readReview(filesState(dir), 30));
  assert.throws(() => retryRun(dir, "rv-1", { by: "alice", now: engine.now() }), (e) => e.code === "SUPERSEDED");
  assert.equal(JSON.stringify(readReview(filesState(dir), 30)), before, "the slot is untouched");
  assert.equal(readQueue(filesState(dir)).length, 0);
});

test("reviewers: no stall is recorded again for a PR whose drop is pending or done (#835)", async (t) => {
  const { requestDrop } = await import("../workflow/lib/engine/drop.mjs");
  const { unbind } = await import("../workflow/lib/engine/implementers.mjs");
  const { dir, engine, snap } = setup(t, ONE);
  const [j1] = (await reviewStep(engine, snap(), [])).jobs;
  await reviewStep(engine, snap(), [run(j1, "no_report")]);
  const { clearStall } = await import("../workflow/lib/engine/stalls.mjs");
  clearStall(filesState(dir), "reviewer:pr-30", engine.now(), "x");
  requestDrop(filesState(dir), { issue: 12, pr: 30, by: "alice" }, engine.now());
  assert.deepEqual((await reviewStep(engine, snap(), [run(j1, "no_report")])).stalled, [], "pending drop");
  assert.deepEqual(readStalls(filesState(dir)), []);
  await filesState(dir).doc("drops").update(() => ({ v: 1, drops: [] }));
  unbind(filesState(dir), 12, engine.now(), "given up");
  assert.deepEqual((await reviewStep(engine, snap(), [run(j1, "no_report")])).stalled, [], "drop done: no binding");
});

test("findingsText: a legacy slot finding with no id gets one from the slot run, a slot with no run gets none (AC-3, AC-4)", () => {
  const f = { file: "a.mjs", scenario: "s", suggestion: "x" };
  const rec = { pr: 30, h0: "a".repeat(40), planned: 2, slots: [
    { status: "returned", focus: "one", run: "r9", findings: [f, { ...f, id: "r9:f2" }] },
    { status: "returned", focus: "two", run: null, findings: [f] },
  ] };
  const text = findingsText(rec);
  assert.match(text, /1\. \(r9:f1\) \[one\]/);
  assert.match(text, /2\. \(r9:f2\) \[one\]/);
  assert.match(text, /3\. \[two\] a\.mjs/);
});
