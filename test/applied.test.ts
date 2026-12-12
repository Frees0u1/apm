// What the user did on the board is laid over the server's list until the server shows it (client/applied.ts):
// pure, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { APPLIED_TTL_MS, createApplied, optimisticPr, type PrList } from "../client/applied.ts";
import type { Issue, Pr } from "../shared/contracts.ts";

const mkPr = (number: number, over: Partial<Pr> = {}): Pr => ({
  repo: "o/r", number, title: "t", url: "", author: "a", column: "review", draft: false, changes: false, verdict: "pass", checks: "pass",
  state: "PendingReview", blocked: false, headSha: "abc", updatedAt: "", mine: false, selfApprove: null, issues: [], blocker: null,
  progress: null, agents: [], manual: false, ...over,
}) as Pr;
const mkIssue = (number: number, over: Partial<Issue> = {}): Issue => ({
  repo: "o/r", number, title: "t", url: "", state: null, manual: false, ...over,
}) as Issue;
const list = (...prs: Pr[]): PrList => ({ prs, errors: [], overseers: [] });
const issues = (...i: Issue[]) => ({ issues: i });
const col = (l: PrList, n: number) => l.prs.find((p) => p.number === n)!.column;
const st = (l: { issues: Issue[] }, n: number) => l.issues.find((i) => i.number === n)!.state;
const T = 1_000_000;

test("optimisticPr: approve and own go to Pending merge, accept readies the draft in Working", () => {
  const d = mkPr(1, { draft: true });
  assert.equal(optimisticPr(d, "approve").column, "merge");
  assert.equal(optimisticPr(d, "own").column, "merge");
  const a = optimisticPr(d, "accept");
  assert.deepEqual([a.draft, a.column], [false, "working"]);
});

test("a move is shown at once, other cards untouched", () => {
  const a = createApplied();
  a.issue(mkIssue(1), { state: "PendingPick" }, T);
  const out = a.overlayIssues(issues(mkIssue(1), mkIssue(2)), T + 10);
  assert.deepEqual([st(out, 1), st(out, 2)], ["PendingPick", null]);
});

test("a refetch that is still behind (the old label) does not move the card back", () => {
  const a = createApplied();
  a.issue(mkIssue(1), { state: "PendingPick" }, T);
  const behind = issues(mkIssue(1), mkIssue(2));
  a.settleIssues(behind, T + 5_000);
  assert.equal(st(a.overlayIssues(behind, T + 5_000), 1), "PendingPick");
  assert.equal(st(a.overlayIssues(behind, T + 9 * 60_000), 1), "PendingPick");
});

test("a move is forgotten when the server shows the new label, so a later change shows as it is", () => {
  const a = createApplied();
  a.issue(mkIssue(1), { state: "PendingPick" }, T);
  a.settleIssues(issues(mkIssue(1, { state: "PendingPick" })), T + 1_000);
  assert.equal(st(a.overlayIssues(issues(mkIssue(1, { state: "Working" })), T + 2_000), 1), "Working");
});

test("a refused move, an old move or a gone issue stop the overlay", () => {
  const a = createApplied();
  const id = a.issue(mkIssue(1), { state: "PendingPick" }, T);
  a.drop(id);
  assert.equal(st(a.overlayIssues(issues(mkIssue(1)), T + 10), 1), null);
  a.issue(mkIssue(1), { state: "PendingPick" }, T);
  assert.equal(st(a.overlayIssues(issues(mkIssue(1)), T + APPLIED_TTL_MS), 1), null);
  a.settleIssues(issues(mkIssue(2)), T + 10); // issue 1 closed
  assert.equal(st(a.overlayIssues(issues(mkIssue(1)), T + 20), 1), null);
});

test("a refusal drops only its own record: a newer write on the same card stays", () => {
  const a = createApplied();
  const first = a.issue(mkIssue(1), { state: "PendingPick" }, T);
  a.issue(mkIssue(1), { state: "Working" }, T + 1);
  a.drop(first);
  assert.equal(st(a.overlayIssues(issues(mkIssue(1)), T + 10), 1), "Working");
});

test("a reply that unblocks, Start and a Manual toggle use the same store", () => {
  const a = createApplied();
  a.issue(mkIssue(1, { state: "Blocked" }), { state: "PendingPick" }, T);
  a.issue(mkIssue(2), { state: "Working" }, T);
  a.issue(mkIssue(3), { manual: true }, T);
  const out = a.overlayIssues(issues(mkIssue(1, { state: "Blocked" }), mkIssue(2), mkIssue(3)), T + 10);
  assert.deepEqual([st(out, 1), st(out, 2), out.issues[2].manual], ["PendingPick", "Working", true]);
  a.settleIssues(issues(mkIssue(1, { state: "PendingPick" }), mkIssue(2), mkIssue(3, { manual: true })), T + 20);
  assert.equal(st(a.overlayIssues(issues(mkIssue(1, { state: "Blocked" })), T + 30), 1), "Blocked");
});

test("a PR action is shown at once, other cards untouched", () => {
  const a = createApplied();
  a.pr(mkPr(1), { act: { kind: "approve", headSha: "abc" } }, T);
  const out = a.overlayPrs(list(mkPr(1), mkPr(2)), T + 10);
  assert.deepEqual([col(out, 1), col(out, 2)], ["merge", "review"]);
});

test("an approve that resolves later shows Pending merge at once; a refusal gives the server's column back", () => {
  const a = createApplied();
  const id = a.pr(mkPr(1), { act: { kind: "approve", headSha: "abc" } }, T); // the click; the request is still running
  const behind = list(mkPr(1));
  a.settlePrs(behind, T + 5_000);
  assert.equal(col(a.overlayPrs(behind, T + 5_000), 1), "merge");
  a.drop(id); // the request was refused
  assert.equal(col(a.overlayPrs(behind, T + 6_000), 1), "review");
});

test("a PR action is forgotten once the server shows the result", () => {
  const a = createApplied();
  a.pr(mkPr(1), { act: { kind: "approve", headSha: "abc" } }, T);
  a.settlePrs(list(mkPr(1, { column: "merge" })), T + 1_000);
  // The approval is dismissed later: the board says review again.
  assert.equal(col(a.overlayPrs(list(mkPr(1)), T + 2_000), 1), "review");
});

test("new commits, a gone PR or an old action stop the PR overlay", () => {
  const a = createApplied();
  a.pr(mkPr(1), { act: { kind: "approve", headSha: "abc" } }, T);
  assert.equal(col(a.overlayPrs(list(mkPr(1, { headSha: "def" })), T + 10), 1), "review");
  assert.equal(col(a.overlayPrs(list(mkPr(1)), T + APPLIED_TTL_MS), 1), "review");
  a.settlePrs(list(mkPr(2)), T + 10); // PR 1 merged or closed
  assert.equal(col(a.overlayPrs(list(mkPr(1)), T + 20), 1), "review");
});

test("accept shows the design ready in Working; a PR Manual toggle shows; subscribers hear every change", () => {
  const a = createApplied();
  let heard = 0;
  a.subscribe(() => heard++);
  const id = a.pr(mkPr(1, { draft: true }), { act: { kind: "accept", headSha: "abc" } }, T);
  const p = a.overlayPrs(list(mkPr(1, { draft: true })), T + 10).prs[0];
  assert.deepEqual([p.draft, p.column], [false, "working"]);
  a.drop(id);
  a.pr(mkPr(2), { manual: true }, T);
  assert.equal(a.overlayPrs(list(mkPr(2)), T + 10).prs[0].manual, true);
  assert.equal(heard, 3);
});

test("an issue and a PR with the same number do not share a record", () => {
  const a = createApplied();
  a.issue(mkIssue(1), { state: "Working" }, T);
  assert.equal(col(a.overlayPrs(list(mkPr(1)), T + 10), 1), "review");
  a.settlePrs(list(mkPr(2)), T + 10);
  assert.equal(st(a.overlayIssues(issues(mkIssue(1)), T + 20), 1), "Working");
});
