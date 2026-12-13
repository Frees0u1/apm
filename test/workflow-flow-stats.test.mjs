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

test("flowStats: since drops PRs first handed over earlier; no runs prints a note (#586)", () => {
  const runs = [impl(30, "implement", 0), impl(31, "implement", 90)];
  assert.deepEqual(flowStats(runs, { since: Date.parse(at(60)) }).prs.map((p) => p.pr), [31]);
  assert.match(formatFlow(flowStats([])), /No PR with a handover/);
  assert.equal(percentile([1, 2, 3, 4, 10], 90), 10);
  assert.equal(percentile([], 50), null);
});
