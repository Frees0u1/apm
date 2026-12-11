// What the user did on a review card is laid over the server's list until the server shows it (client/prAction.ts):
// pure, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { APPLIED_TTL_MS, createApplied, optimisticPr, type PrList } from "../client/prAction.ts";
import type { Pr } from "../shared/contracts.ts";

const mkPr = (number: number, over: Partial<Pr> = {}): Pr => ({
  repo: "o/r", number, title: "t", url: "", author: "a", column: "review", draft: false, changes: false, verdict: "pass", checks: "pass",
  state: "PendingReview", blocked: false, headSha: "abc", updatedAt: "", mine: false, selfApprove: null, issues: [], blocker: null,
  progress: null, agents: [], manual: false, ...over,
}) as Pr;
const list = (...prs: Pr[]): PrList => ({ prs, errors: [], overseers: [] });
const col = (l: PrList, n: number) => l.prs.find((p) => p.number === n)!.column;
const T = 1_000_000;

test("optimisticPr: approve and own go to Pending merge, accept readies the draft in Working", () => {
  const d = mkPr(1, { draft: true });
  assert.equal(optimisticPr(d, "approve").column, "merge");
  assert.equal(optimisticPr(d, "own").column, "merge");
  const a = optimisticPr(d, "accept");
  assert.deepEqual([a.draft, a.column], [false, "working"]);
});

test("an action is shown at once, other cards untouched", () => {
  const a = createApplied();
  a.add(mkPr(1), "approve", T);
  const out = a.overlay(list(mkPr(1), mkPr(2)), T + 10);
  assert.deepEqual([col(out, 1), col(out, 2)], ["merge", "review"]);
});

test("a refetch that is still behind (the stale snapshot) does not bring the card back", () => {
  const a = createApplied();
  a.add(mkPr(1), "approve", T);
  const stale = list(mkPr(1), mkPr(2));
  a.settle(stale, T + 5_000);
  assert.equal(col(a.overlay(stale, T + 5_000), 1), "merge");
  assert.equal(col(a.overlay(stale, T + 9 * 60_000), 1), "merge");
});

test("once the server shows the result the record is forgotten, so a later change shows as it is", () => {
  const a = createApplied();
  a.add(mkPr(1), "approve", T);
  a.settle(list(mkPr(1, { column: "merge" })), T + 1_000);
  // The approval is dismissed later: the board says review again.
  assert.equal(col(a.overlay(list(mkPr(1)), T + 2_000), 1), "review");
});

test("a refusal drops the record: the card is what the server says", () => {
  const a = createApplied();
  a.add(mkPr(1), "approve", T);
  a.drop(mkPr(1));
  assert.equal(col(a.overlay(list(mkPr(1)), T + 10), 1), "review");
});

test("new commits, a gone PR or an old action stop the overlay", () => {
  const a = createApplied();
  a.add(mkPr(1), "approve", T);
  assert.equal(col(a.overlay(list(mkPr(1, { headSha: "def" })), T + 10), 1), "review");
  assert.equal(col(a.overlay(list(mkPr(1)), T + APPLIED_TTL_MS), 1), "review");
  a.settle(list(mkPr(2)), T + 10); // PR 1 merged or closed
  assert.equal(col(a.overlay(list(mkPr(1)), T + 20), 1), "review");
});

test("accept shows the design ready in Working until the server agrees; subscribers hear every change", () => {
  const a = createApplied();
  let heard = 0;
  a.subscribe(() => heard++);
  a.add(mkPr(1, { draft: true }), "accept", T);
  const p = a.overlay(list(mkPr(1, { draft: true })), T + 10).prs[0];
  assert.deepEqual([p.draft, p.column], [false, "working"]);
  a.drop(mkPr(1));
  assert.equal(heard, 2);
});
