// Reviewers (engine/reviews.mjs): once per PR on its first head, the reviewer gate, the maintainer's skip, retry then
// stall, and one review-fix turn with every finding.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { verifierHold } from "../workflow/lib/engine/delivery.mjs";
import { bindAgent, readBinding } from "../workflow/lib/engine/implementers.mjs";
import { pickProvider, readReview, reviewGate, reviewStep, reviewSummary } from "../workflow/lib/engine/reviews.mjs";
import { decide, readDecision } from "../workflow/lib/engine/decisions.mjs";
import { applyDecision, openStallDecisions } from "../workflow/lib/engine/stalled.mjs";
import { readStalls } from "../workflow/lib/engine/stalls.mjs";
import { planItem, PLAN } from "./plan-helper.mjs";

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
  const engine = { dir, config, now: () => clock, backends: {} };
  bindAgent(dir, 12, { agent: { kind: "memory", agentId: "impl" }, provider: "claude", model: "opus", pr: 30 }, "new", clock);
  return { dir, engine, snap: (p = pr()) => ({ issues: [issue(plan)], prs: [p] }), advance: (ms) => (clock += ms) };
}
const run = (job, state, result = null) => ({ run: `r-${job.review.slot}-${job.attempt}`, role: "reviewer", ref: { issue: 12, pr: 30 }, state, startedBy: { kind: "engine", cause: job.cause }, provider: job.provider, result });
const reviewed = (findings) => ({ v: 1, role: "reviewer", issue: 12, pr: 30, status: "reviewed", next: "review", needs: null, summary: "ok", head: H0, findings });

test("reviewers: the plan's reviewers start once on the PR's first head, on providers other than the implementer's", async (t) => {
  const { dir, engine, snap } = setup(t);
  const first = await reviewStep(engine, snap(), []);
  assert.deepEqual(first.jobs.map((j) => [j.role, j.review.slot, j.review.head, j.provider]), [["reviewer", 0, H0, "codex"], ["reviewer", 1, H0, "codex"]]);
  assert.deepEqual(reviewSummary(readReview(dir, 30)), { planned: 2, returned: 0, skipped: 0, missing: 0, waiting: 2, released: null, head: H0 });
  // A later head starts nothing: reviewers run once per PR.
  const again = await reviewStep(engine, snap(pr(H1)), []);
  assert.deepEqual(again.jobs, []);
  assert.equal(readReview(dir, 30).h0, H0);
});

test("reviewer gate: the verifier waits for every reviewer, then for the implementer to address the findings", async (t) => {
  const { dir, engine, snap } = setup(t);
  const { jobs } = await reviewStep(engine, snap(), []);
  assert.match(reviewGate(dir, 30, 12), /waiting for 2 of 2 reviewers/);
  assert.match(verifierHold(engine, snap(), 30).why, /reviewer gate/);
  const runs = [run(jobs[0], "recorded", reviewed([{ file: "src/a.mjs", line: 3, scenario: "two ticks take the lease", suggestion: "check the pid" }])), run(jobs[1], "running")];
  await reviewStep(engine, snap(), runs);
  assert.match(reviewGate(dir, 30, 12), /waiting for 1 of 2 reviewers \(running\)/);
  assert.equal(readBinding(dir, 12).inbox.length, 0, "nothing is sent before every reviewer is in");
  runs[1] = run(jobs[1], "recorded", reviewed([]));
  const done = await reviewStep(engine, snap(), runs);
  assert.deepEqual(done.sent, [30]);
  const inbox = readBinding(dir, 12).inbox;
  assert.equal(inbox.length, 1, "one review-fix turn for all findings");
  assert.equal(inbox[0].kind, "review-fix");
  assert.equal(inbox[0].head, null, "findings are not dropped when the head moves");
  assert.match(inbox[0].text, /2 of 2[\s\S]*1\. \[lease\] src\/a\.mjs:3: two ticks take the lease Suggestion: check the pid/);
  assert.match(reviewGate(dir, 30, 12), /not addressed the reviewers' findings yet/);
  // Sent once only.
  assert.deepEqual((await reviewStep(engine, snap(), runs)).sent, []);
});

test("reviewers: a failed reviewer is started once more on another provider, then it is missing: a stall", async (t) => {
  const { dir, engine, snap } = setup(t, { ...PLAN, review: { reviewers: [{ focus: "lease", paths: ["src/a.mjs"] }], why: "one" } });
  const [j1] = (await reviewStep(engine, snap(), [])).jobs;
  const [j2] = (await reviewStep(engine, snap(), [run(j1, "no_report")])).jobs;
  assert.equal(j2.attempt, 2);
  assert.equal(j2.provider, "claude", "the retry takes a provider not tried yet");
  const out = await reviewStep(engine, snap(), [run(j1, "no_report"), run(j2, "failed")]);
  assert.deepEqual(out.jobs, []);
  assert.deepEqual(out.stalled, [30]);
  assert.equal(readReview(dir, 30).slots[0].status, "missing");
  assert.match(readStalls(dir).find((s) => s.kind === "reviewer").reason, /did not report after 2 attempts/);
  assert.match(reviewGate(dir, 30, 12), /waiting for 1 of 1 reviewer \(missing\)/);
  // The stall's decision: a retry starts the missing reviewer again, with a cause of its own and two more attempts.
  const opened = openStallDecisions(engine, snap());
  assert.equal(opened.length, 1);
  const d = readDecision(dir, opened[0]);
  assert.deepEqual([d.kind, d.target, d.options.map((o) => o.label)], ["stalled", "pr-30", ["Retry the missing reviewers", "Hold PR #30", "Give up PR #30"]]);
  assert.deepEqual(d.options.filter((o) => o.maintainerOnly).map((o) => o.id), ["retry", "drop"], "new reviewer agents and giving up are the maintainer's");
  assert.equal(d.facts.original, "claude");
  assert.throws(() => decide(dir, d.id, "retry", { by: "overseer:1", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  decide(dir, d.id, "retry", { by: "alice" });
  assert.deepEqual(applyDecision(engine, readDecision(dir, d.id), { authorized: true }), []);
  assert.deepEqual(readStalls(dir), []);
  const runs = [run(j1, "no_report"), run(j2, "failed")];
  const [j3] = (await reviewStep(engine, snap(), runs)).jobs;
  assert.deepEqual([j3.attempt, j3.cause], [3, "review:pr-30:0:2"]);
  const [j4] = (await reviewStep(engine, snap(), [...runs, run(j3, "lost")])).jobs;
  assert.equal(j4.attempt, 4, "the retry has two attempts of its own");
  assert.deepEqual((await reviewStep(engine, snap(), [...runs, run(j3, "lost"), run(j4, "lost")])).stalled, [30]);
});

test("reviewers: the maintainer's approval of the current head skips the open reviewers and lifts the stall", async (t) => {
  const { dir, engine, snap } = setup(t);
  const { jobs } = await reviewStep(engine, snap(), []);
  const runs = [run(jobs[0], "recorded", reviewed([{ file: "src/a.mjs", line: null, scenario: "s", suggestion: "f" }])), run(jobs[1], "running")];
  const approved = pr(H0, { reviewItems: [{ login: "alice", approved: true, commit: H0, at: "2026-12-09T11:00:00Z" }] });
  const out = await reviewStep(engine, snap(approved), runs);
  assert.deepEqual(out.released, [30]);
  const rec = readReview(dir, 30);
  assert.deepEqual(rec.slots.map((s) => [s.status, s.by]), [["returned", null], ["skipped", "alice"]]);
  assert.deepEqual(rec.released, { by: "alice", at: "2026-12-09T11:00:00Z", head: H0 });
  assert.match(readBinding(dir, 12).inbox[0].text, /1 of 2; 1 skipped by alice/, "the findings that came back still go to the implementer");
});

test("reviewers: a plan without reviewers opens no gate; a PR with no bound implementer is not followed", async (t) => {
  const { dir, engine, snap } = setup(t, PLAN);
  assert.deepEqual((await reviewStep(engine, snap(), [])).jobs, []);
  assert.equal(reviewGate(dir, 30, 12), null);
  const other = await reviewStep(engine, { issues: [], prs: [{ ...pr(), number: 31, headRefName: "agent/issue-99" }] }, []);
  assert.deepEqual(other.jobs, []);
  assert.equal(readReview(dir, 31), null);
  assert.equal(pickProvider({ ...config, dispatch: { ...config.dispatch, roles: { reviewer: ["claude"] } } }, { i: 0, providers: [] }, "claude"), "claude", "the implementer's provider when it is the only one");
});
