import assert from "node:assert/strict";
import test from "node:test";
import { flowStats, formatFlow, percentile } from "../workflow/lib/flow-stats.mjs";

const at = (min) => new Date(Date.UTC(2026, 11, 12, 10, min)).toISOString();
const impl = (pr, phase, min, status = "awaiting-approval") => ({ role: "implementer", phase, ref: { pr, issue: pr - 10 }, times: { reported: at(min) }, result: { status } });
const ver = (pr, min) => ({ role: "verifier", phase: "verify", ref: { pr }, times: { started: at(min) } });

test("flowStats: turns by kind, handover to first verifier, handovers no verifier ran on (#586)", () => {
  const runs = [
    impl(30, "implement", 0), ver(30, 10), impl(30, "review-fix", 20), impl(30, "sync-main", 30), ver(30, 45),
    impl(31, "implement", 5), impl(31, "ci-fix", 15, "failed"),
    { role: "planner", ref: { issue: 1 }, times: {} },
  ];
  const { prs, totals } = flowStats(runs);
  assert.deepEqual(prs.map((p) => p.pr), [30, 31]);
  assert.deepEqual(prs[0].turns, { implement: 1, revise: 0, "review-fix": 1, "sync-main": 1, "ci-fix": 0 });
  assert.equal(prs[0].handovers, 3);
  assert.equal(prs[0].unverified, 1, "the review-fix handover was replaced before a verifier started");
  assert.equal(prs[0].firstHandoverToVerifierMin, 10);
  assert.equal(prs[1].firstHandoverToVerifierMin, null);
  assert.equal(prs[1].unverified, 1);
  assert.equal(totals.implementerTurns, 5);
  assert.equal(totals.handovers, 4);
  assert.equal(totals.unverified, 2);
  assert.equal(totals.unverifiedShare, 0.5);
  assert.deepEqual(totals.firstHandoverToVerifierMin, { n: 1, p50: 10, p90: 10 });
  assert.match(formatFlow({ prs, totals }), /Handovers no verifier ran on: 2 of 4 \(50%\)/);
});

const rev = (pr, min, extra = {}) => ({ role: "reviewer", phase: "review", ref: { pr }, times: { started: at(min) }, ...extra });

test("flowStats: a handover that reviewers take is reviewed, not unverified; the wait starts after it (#2216)", () => {
  const runs = [
    // With reviewers: implement -> reviewers -> review-fix -> verifier.
    impl(40, "implement", 0), rev(40, 2), rev(40, 3), impl(40, "review-fix", 20), ver(40, 26),
    // A reviewer run known only by its cause (no ref.pr) still counts for its PR.
    impl(42, "implement", 0), { role: "reviewer", startedBy: { cause: "review:pr-42:1:0" }, times: { started: at(4) } }, impl(42, "review-fix", 15), ver(42, 18),
    // Without reviewers: the old numbers.
    impl(41, "implement", 0), ver(41, 7), impl(41, "revise", 30),
  ];
  const { prs, totals } = flowStats(runs);
  const [a, c, b] = [prs.find((p) => p.pr === 40), prs.find((p) => p.pr === 42), prs.find((p) => p.pr === 41)];
  assert.deepEqual([a.handovers, a.reviewed, a.unverified, a.firstHandoverToVerifierMin], [2, 1, 0, 6]);
  assert.deepEqual([c.handovers, c.reviewed, c.unverified, c.firstHandoverToVerifierMin], [2, 1, 0, 3]);
  assert.deepEqual([b.handovers, b.reviewed, b.unverified, b.firstHandoverToVerifierMin], [2, 0, 1, 7]);
  assert.deepEqual([totals.handovers, totals.reviewed, totals.unverified, totals.unverifiedShare], [6, 2, 1, 0.25]);
  assert.match(formatFlow({ prs, totals }), /Handovers no verifier ran on: 1 of 4 \(25%\); 2 went to reviewers first\./);
});

test("flowStats: every handover to reviewers leaves no share and no wait (#2216)", () => {
  const { prs, totals } = flowStats([impl(50, "implement", 0), rev(50, 1)]);
  assert.deepEqual([prs[0].reviewed, prs[0].unverified, prs[0].firstHandoverToVerifierMin], [1, 0, null]);
  assert.equal(totals.unverifiedShare, null);
});

test("flowStats: since drops PRs first handed over earlier; no runs prints a note (#586)", () => {
  const runs = [impl(30, "implement", 0), impl(31, "implement", 90)];
  assert.deepEqual(flowStats(runs, { since: Date.parse(at(60)) }).prs.map((p) => p.pr), [31]);
  assert.match(formatFlow(flowStats([])), /No PR with a handover/);
  assert.equal(percentile([1, 2, 3, 4, 10], 90), 10);
  assert.equal(percentile([], 50), null);
});
