// What the user did on the board is laid over the server's list until the server shows it (client/applied.ts):
// pure, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { APPLIED_TTL_MS, createApplied, optimisticPr, type PrList } from "../client/applied.ts";
import { reconcileReviews } from "../client/format.ts";
import type { Issue, Pr } from "../shared/contracts.ts";

const mkPr = (number: number, over: Partial<Pr> = {}): Pr => ({
  repo: "o/r", number, title: "t", url: "", author: "a", column: "review", draft: false, changes: false, verdict: "pass", checks: "pass",
  state: "PendingReview", blocked: false, headSha: "abc", updatedAt: "", mine: false, selfApprove: null, issues: [], blocker: null,
  progress: null, agents: [], manual: false, ...over,
}) as Pr;
const mkIssue = (number: number, over: Partial<Issue> = {}): Issue => ({
  repo: "o/r", number, title: "t", url: "", state: null, manual: false, ...over,
}) as Issue;
const list = (...prs: Pr[]): PrList => ({ prs, errors: [], supervisors: [] });
const issues = (...i: Issue[]) => ({ issues: i });
const col = (l: PrList, n: number) => l.prs.find((p) => p.number === n)!.column;
const st = (l: { issues: Issue[] }, n: number) => l.issues.find((i) => i.number === n)!.state;
const T = 1_000_000;
const ref = { repo: "o/r", number: 1 };
const approve = { kind: "approve", headSha: "abc" } as const;

test("revise: shows under Agents revising at once, settles when the server moves on, and a refusal puts the row back", () => {
  const revise = { kind: "revise", headSha: "abc", body: "Rename the flag" } as const;
  assert.equal(optimisticPr(mkPr(1), "revise").column, "revise");
  const a = createApplied();
  const id = a.prAct(mkPr(1), revise, T);
  assert.equal(col(a.overlayPrs(list(mkPr(1)), T + 10), 1), "revise"); // the server still shows To review
  a.settlePrs(list(mkPr(1, { column: "working" })), T + 20); // the engine moved the label: the server's own section
  assert.equal(col(a.overlayPrs(list(mkPr(1, { column: "working" })), T + 30), 1), "working");
  const b = createApplied();
  const rid = b.prAct(mkPr(1), revise, T);
  assert.equal(b.drop(rid), true);
  assert.equal(col(b.overlayPrs(list(mkPr(1)), T + 10), 1), "review");
  assert.ok(id > 0);
});

test("Hand back restores the verification wait before the server refreshes", () => {
  const a = createApplied();
  const server = mkPr(1, { manual: true, managed: false, verdict: "none" });
  const id = a.prManual(server, false, T);
  const reconcile = () => reconcileReviews(a.overlayPrs(list(server), T + 10).prs, new Map())[0];
  assert.equal(reconcile().reason, "Awaiting verification");
  a.drop(id);
  assert.equal(reconcile().column, "review");
  assert.equal(server.manual, true);
  assert.equal(server.managed, false);
});

test("optimisticPr: approve and own go to Pending merge, accept readies the draft in Working", () => {
  const d = mkPr(1, { draft: true });
  assert.equal(optimisticPr(d, "approve").column, "merge");
  assert.equal(optimisticPr(d, "own").column, "merge");
  const a = optimisticPr(d, "accept");
  assert.deepEqual([a.draft, a.column], [false, "working"]);
});

test("a move is shown at once, other cards untouched", () => {
  const a = createApplied();
  a.state(ref, null, "Ready", T);
  const out = a.overlayIssues(issues(mkIssue(1), mkIssue(2)), T + 10);
  assert.deepEqual([st(out, 1), st(out, 2)], ["Ready", null]);
});

test("a refetch that is still behind (the old label) does not move the card back", () => {
  const a = createApplied();
  a.state(ref, null, "Ready", T);
  const behind = issues(mkIssue(1), mkIssue(2));
  a.settleIssues(behind, T + 5_000);
  assert.equal(st(a.overlayIssues(behind, T + 5_000), 1), "Ready");
  assert.equal(st(a.overlayIssues(behind, T + 9 * 60_000), 1), "Ready");
});

test("a move is forgotten when the server shows the new label, so a later change shows as it is", () => {
  const a = createApplied();
  a.state(ref, null, "Ready", T);
  a.settleIssues(issues(mkIssue(1, { state: "Ready" })), T + 1_000);
  assert.equal(st(a.overlayIssues(issues(mkIssue(1, { state: "Working" })), T + 2_000), 1), "Working");
});

test("a refused move, an old move or a gone issue stop the overlay", () => {
  const a = createApplied();
  const id = a.state(ref, null, "Ready", T);
  assert.equal(a.drop(id), true);
  assert.equal(st(a.overlayIssues(issues(mkIssue(1)), T + 10), 1), null);
  a.state(ref, null, "Ready", T);
  assert.equal(st(a.overlayIssues(issues(mkIssue(1)), T + APPLIED_TTL_MS), 1), null);
  a.settleIssues(issues(mkIssue(2)), T + 10); // issue 1 closed
  assert.equal(st(a.overlayIssues(issues(mkIssue(1)), T + 20), 1), null);
});

test("the server showing some other state than the start or the result ends the overlay (Start, then Blocked)", () => {
  const a = createApplied();
  a.state(ref, "Ready", "Working", T);
  assert.equal(st(a.overlayIssues(issues(mkIssue(1, { state: "Ready" })), T + 10), 1), "Working");
  const moved = issues(mkIssue(1, { state: "Blocked" }));
  assert.equal(st(a.overlayIssues(moved, T + 20), 1), "Blocked");
  a.settleIssues(moved, T + 20);
  assert.equal(st(a.overlayIssues(issues(mkIssue(1, { state: "Ready" })), T + 30), 1), "Ready");
});

test("a Manual toggle does not replace a pending move, and an approve does not replace a pending PR toggle", () => {
  const a = createApplied();
  a.state(ref, "Ready", "Working", T);
  a.issueManual(ref, true, T + 1);
  const i = a.overlayIssues(issues(mkIssue(1, { state: "Ready" })), T + 10).issues[0];
  assert.deepEqual([i.state, i.manual], ["Working", true]);
  a.prManual(ref, true, T);
  a.prAct(mkPr(1), approve, T + 1);
  const p = a.overlayPrs(list(mkPr(1)), T + 10).prs[0];
  assert.deepEqual([p.column, p.manual], ["merge", true]);
});

test("moves A->B then B->C: B->C refused shows B again while the server is behind", () => {
  const a = createApplied();
  a.state(ref, "A", "B", T);
  const second = a.state(ref, "B", "C", T + 1);
  const behind = issues(mkIssue(1, { state: "A" }));
  assert.equal(st(a.overlayIssues(behind, T + 10), 1), "C");
  assert.equal(a.drop(second), true); // the card goes back to B
  assert.equal(st(a.overlayIssues(behind, T + 20), 1), "B");
});

test("moves A->B then B->C: the server showing B settles A->B only; showing C settles both", () => {
  const a = createApplied();
  a.state(ref, "A", "B", T);
  a.state(ref, "B", "C", T + 1);
  const atB = issues(mkIssue(1, { state: "B" }));
  a.settleIssues(atB, T + 10);
  assert.equal(st(a.overlayIssues(atB, T + 10), 1), "C");
  const atC = issues(mkIssue(1, { state: "C" }));
  a.settleIssues(atC, T + 20);
  assert.equal(st(a.overlayIssues(issues(mkIssue(1, { state: "B" })), T + 30), 1), "B");
});

test("moves A->B then B->C: A->B refused leaves the card in C, and C is still shown while the server shows A", () => {
  const a = createApplied();
  const first = a.state(ref, "A", "B", T);
  a.state(ref, "B", "C", T + 1);
  assert.equal(a.drop(first), false); // the card did not go back anywhere
  assert.equal(st(a.overlayIssues(issues(mkIssue(1, { state: "A" })), T + 10), 1), "C");
});

test("a reply that unblocks and a Manual toggle use the same store", () => {
  const a = createApplied();
  a.state(ref, "Blocked", "Ready", T);
  a.issueManual({ repo: "o/r", number: 3 }, true, T);
  const out = a.overlayIssues(issues(mkIssue(1, { state: "Blocked" }), mkIssue(3)), T + 10);
  assert.deepEqual(out.issues.map((i) => i.number), [3, 1]); // the moved card goes to the tail
  assert.deepEqual([st(out, 1), out.issues.find((i) => i.number === 3)!.manual], ["Ready", true]);
  a.settleIssues(issues(mkIssue(1, { state: "Ready" }), mkIssue(3, { manual: true })), T + 20);
  assert.equal(st(a.overlayIssues(issues(mkIssue(1, { state: "Blocked" })), T + 30), 1), "Blocked");
});

const order = (l: { issues: Issue[] }) => l.issues.map((i) => i.number);
const at = (n: number) => ({ repo: "o/r", number: n });

test("an issue moved on the board goes to the tail, in move order; Manual alone keeps its place", () => {
  const server = issues(mkIssue(1, { state: "A" }), mkIssue(2, { state: "A" }), mkIssue(3, { state: "A" }), mkIssue(4, { state: "B" }));
  const a = createApplied();
  a.state(at(3), "A", "B", T);
  a.state(at(1), "A", "B", T + 1);
  assert.deepEqual(order(a.overlayIssues(server, T + 10)), [2, 4, 3, 1]);
  const m = createApplied();
  m.issueManual(at(2), true, T);
  assert.deepEqual(order(m.overlayIssues(server, T + 10)), [1, 2, 3, 4]);
  m.state(at(2), "A", "B", T + 1); // state and Manual together: both shown, at the tail
  const out = m.overlayIssues(server, T + 10);
  assert.deepEqual([order(out), st(out, 2), out.issues[3].manual], [[1, 3, 4, 2], "B", true]);
});

test("a refused move puts the card back; chained moves and a settle restore server order", () => {
  const server = issues(mkIssue(1, { state: "A" }), mkIssue(2, { state: "A" }));
  const a = createApplied();
  const first = a.state(at(1), "A", "B", T);
  const second = a.state(at(1), "B", "C", T + 1);
  const out = a.overlayIssues(server, T + 10);
  assert.deepEqual([order(out), st(out, 1)], [[2, 1], "C"]);
  a.drop(second);
  assert.deepEqual([order(a.overlayIssues(server, T + 11)), st(a.overlayIssues(server, T + 11), 1)], [[2, 1], "B"]);
  a.drop(first);
  assert.deepEqual(order(a.overlayIssues(server, T + 12)), [1, 2]);
  a.state(at(1), "A", "B", T + 13);
  const settled = issues(mkIssue(2, { state: "A" }), mkIssue(1, { state: "B" }));
  a.settleIssues(settled, T + 14);
  assert.deepEqual(order(a.overlayIssues(settled, T + 15)), [2, 1]);
});

test("a PR action is shown at once, other cards untouched", () => {
  const a = createApplied();
  a.prAct(mkPr(1), approve, T);
  const out = a.overlayPrs(list(mkPr(1), mkPr(2)), T + 10);
  assert.deepEqual([col(out, 1), col(out, 2)], ["merge", "review"]);
});

test("an approve that resolves later shows Pending merge at once; a refusal gives the server's column back", () => {
  const a = createApplied();
  const id = a.prAct(mkPr(1), approve, T); // the click; the request is still running
  const behind = list(mkPr(1));
  a.settlePrs(behind, T + 5_000);
  assert.equal(col(a.overlayPrs(behind, T + 5_000), 1), "merge");
  a.drop(id); // the request was refused
  assert.equal(col(a.overlayPrs(behind, T + 6_000), 1), "review");
});

test("a PR action is forgotten once the server shows the result", () => {
  const a = createApplied();
  a.prAct(mkPr(1), approve, T);
  a.settlePrs(list(mkPr(1, { column: "merge" })), T + 1_000);
  // The approval is dismissed later: the board says review again.
  assert.equal(col(a.overlayPrs(list(mkPr(1)), T + 2_000), 1), "review");
});

test("new commits, a gone PR or an old action stop the PR overlay", () => {
  const a = createApplied();
  a.prAct(mkPr(1), approve, T);
  assert.equal(col(a.overlayPrs(list(mkPr(1, { headSha: "def" })), T + 10), 1), "review");
  assert.equal(col(a.overlayPrs(list(mkPr(1)), T + APPLIED_TTL_MS), 1), "review");
  a.settlePrs(list(mkPr(2)), T + 10); // PR 1 merged or closed
  assert.equal(col(a.overlayPrs(list(mkPr(1)), T + 20), 1), "review");
});

test("accept shows the design ready in Working; a PR Manual toggle shows; subscribers hear every change", () => {
  const a = createApplied();
  let heard = 0;
  a.subscribe(() => heard++);
  const id = a.prAct(mkPr(1, { draft: true }), { kind: "accept", headSha: "abc" }, T);
  const p = a.overlayPrs(list(mkPr(1, { draft: true })), T + 10).prs[0];
  assert.deepEqual([p.draft, p.column], [false, "working"]);
  a.drop(id);
  a.prManual(mkPr(2), true, T);
  assert.equal(a.overlayPrs(list(mkPr(2)), T + 10).prs[0].manual, true);
  assert.equal(heard, 3);
});

test("an issue and a PR with the same number do not share a record", () => {
  const a = createApplied();
  a.state(ref, null, "Working", T);
  assert.equal(col(a.overlayPrs(list(mkPr(1)), T + 10), 1), "review");
  a.settlePrs(list(mkPr(2)), T + 10);
  assert.equal(st(a.overlayIssues(issues(mkIssue(1)), T + 20), 1), "Working");
});

test("an answer that covers one repository leaves the records of another repository in place (AC-3)", () => {
  const a = createApplied();
  const other = { repo: "o/other", number: 1 };
  a.state(ref, null, "Ready", T);
  a.state(other, null, "Ready", T);
  // The list of o/r does not hold the other repository's first issue; that is not "gone".
  a.settleIssues(issues(mkIssue(2)), T + 10, ["o/r"]);
  const out = a.overlayIssues(issues(mkIssue(1, { repo: "o/other" })), T + 20);
  assert.equal(st(out, 1), "Ready");
  // The covered repository's record is settled: its first issue is gone from its answer.
  assert.equal(st(a.overlayIssues(issues(mkIssue(1)), T + 20), 1), null);
  // A PR list names the repositories it covers.
  a.prAct(mkPr(1, { repo: "o/other" }), approve, T);
  a.settlePrs({ ...list(mkPr(2)), repos: ["o/r"] }, T + 10);
  assert.equal(col(a.overlayPrs(list(mkPr(1, { repo: "o/other" })), T + 20), 1), "merge");
  // The repository name matches case-insensitively.
  a.settleIssues(issues(), T + 30, ["O/OTHER"]);
  assert.equal(st(a.overlayIssues(issues(mkIssue(1, { repo: "o/other" })), T + 40), 1), null);
});
