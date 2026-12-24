// One fixture through both readers of the For you classifier: the board server's model (server/for-you.ts) and
// `apm-flow status` (workflow/lib/status.mjs summarize). The PRs that wait on the maintainer are the same, in the same
// order.
import assert from "node:assert/strict";
import test from "node:test";
import { forYouOf } from "../server/for-you.ts";
import { placePr } from "../server/logic.ts";
import { mergeQueueSchema, prSchema, type Pr, type RunRow } from "../shared/contracts.ts";

// The CLI module has no type declarations: a string path keeps the type checker out of it.
const statusModule: string = "../workflow/lib/status.mjs";
const { summarize, scan } = (await import(statusModule)) as {
  summarize: (s: object, opts: object) => { awaitingReview: { number: number }[] };
  scan: (config: object, gh: object) => { prs: { number: number; approved: boolean }[] };
};

const REPO = "acme/widgets";
const AT = "2026-12-24T10:00:00.000Z";

// One PR's facts, in the words of both readers.
type Fact = { number: number; issue: number; head: string; draft?: boolean; verdict: "pass" | "fail" | "none"; checks: "pass" | "fail" | "pending"; approved?: boolean };
const FACTS: Fact[] = [
  { number: 10, issue: 9, head: "h10", verdict: "pass", checks: "pass" }, // waits for approval
  { number: 11, issue: 21, head: "h11", verdict: "pass", checks: "pass", approved: true }, // next in the merge queue
  { number: 12, issue: 22, head: "h12", verdict: "pass", checks: "pass", approved: true }, // a needsYou merge hold
  { number: 13, issue: 23, head: "h13", verdict: "pass", checks: "pass" }, // a live implementer run
  { number: 14, issue: 24, head: "h14", verdict: "pass", checks: "pass" }, // a binding with a turn
  { number: 15, issue: 25, head: "h15", verdict: "none", checks: "pass", draft: true }, // a design draft that waits
  { number: 16, issue: 26, head: "h16", verdict: "fail", checks: "pass" }, // verification failed
  { number: 17, issue: 27, head: "h17", verdict: "pass", checks: "pass" }, // waits for approval
];

const entry = (pr: number, head: string, stage: string, needsYou: boolean, why = "") =>
  ({ pr, head, approvedHead: head, stage, why, needsYou });
const mergeQueue = mergeQueueSchema.parse({
  snapshotAt: AT,
  prs: [entry(11, "h11", "next", false)],
  holds: [entry(12, "h12", "refused", true, "GitHub refused the merge")],
});
const runs: RunRow[] = [{
  run: "r13", role: "implementer", phase: "review-fix", ref: { issue: 23, pr: 13 }, state: "running", attempt: 1, provider: "claude", model: "opus",
  startedBy: { kind: "engine" }, times: { admitted: AT }, note: null, agentId: "a13", result: null, delivery: null, routed: null,
}];
const binding = { issue: 24, pr: 14, turn: { kind: "ci-fix" }, inbox: [] };

const boardPrs: Pr[] = FACTS.map((f) => prSchema.parse({
  repo: REPO, number: f.number, title: `PR ${f.number}`, url: `https://github.com/${REPO}/pull/${f.number}`, author: "bot",
  column: "review", approved: Boolean(f.approved), draft: Boolean(f.draft), changes: false, verdict: f.verdict, checks: f.checks,
  state: f.draft ? "PendingDesign" : "PendingReview", blocked: false, headSha: f.head, updatedAt: AT, mine: false, selfApprove: null,
  issues: [f.issue],
}));
const scanned = {
  prs: FACTS.map((f) => ({
    number: f.number, issue: f.issue, title: `PR ${f.number}`, isDraft: Boolean(f.draft), working: false, headSha: f.head,
    phase: f.draft ? "design-review" : "awaiting-approval", verdict: f.verdict, ci: f.checks, conflicting: false, approved: Boolean(f.approved), signal: null,
  })),
  blocked: [], ready: [], waiting: [], open: new Set(), unanswered: [],
};

test("for-you parity: the server's needs-you PR items and summarize().awaitingReview name the same PRs in the same order (AC-5)", () => {
  const model = forYouOf(boardPrs, { decisions: [], permissions: [], noVerdict: [], mergeQueue }, { runs, queued: [] }, {
    bindings: new Map([[24, binding]]),
    reviews: new Map(),
  });
  const server = model.needsYou.items.flatMap((i) => (i.category === "pr" ? [i.pr] : []));
  const status = summarize(scanned, { queue: mergeQueue, runs, queued: [], bindings: [binding] }).awaitingReview.map((p) => p.number);
  assert.deepEqual(server, [10, 12, 15, 17]);
  assert.deepEqual(status, server);
  // The rest is In flight on the server.
  assert.deepEqual(model.inFlight.map((r) => [r.pr, r.stage]).sort((a, b) => Number(a[0]) - Number(b[0])), [[11, "next"], [13, "coding"], [14, "coding"], [16, "verify-failed"]]);
});

test("for-you parity: a needsYou hold of a PR the status scan left out stays out of Your review", () => {
  const withOrphan = mergeQueueSchema.parse({ ...mergeQueue, holds: [...mergeQueue.holds, entry(99, "h99", "refused", true, "Manual PR")] });
  const model = forYouOf(boardPrs, { decisions: [], permissions: [], noVerdict: [], mergeQueue: withOrphan }, { runs, queued: [] }, { bindings: new Map([[24, binding]]), reviews: new Map() });
  assert.ok(model.needsYou.items.some((i) => i.category === "pr" && i.pr === 99), "the board shows the hold");
  const status = summarize(scanned, { queue: withOrphan, runs, queued: [], bindings: [binding] }).awaitingReview.map((p) => p.number);
  assert.deepEqual(status, [10, 12, 15, 17]);
});

test("for-you parity: the scan and the board read the same approval from the same reviews", async () => {
  // The maintainer "m" is the board user. "x" is another account.
  type R = { login: string; state: "APPROVED" | "CHANGES_REQUESTED"; commit: string; at: string };
  const review = (login: string, state: R["state"], commit: string, minute: number): R => ({ login, state, commit, at: `2026-12-24T10:${String(minute).padStart(2, "0")}:00Z` });
  const cases: [string, R[], boolean][] = [
    ["a maintainer Approve on the head", [review("m", "APPROVED", "h1", 1)], true],
    ["an Approve by another account on the head", [review("x", "APPROVED", "h1", 1)], false],
    ["a maintainer Approve, then Request changes on the head", [review("m", "APPROVED", "h1", 1), review("m", "CHANGES_REQUESTED", "h1", 2)], false],
    ["a maintainer Approve on an older commit", [review("m", "APPROVED", "h0", 1)], false],
    ["another account's Approve after the maintainer's Request changes", [review("m", "CHANGES_REQUESTED", "h1", 1), review("x", "APPROVED", "h1", 2)], false],
  ];
  const config = { maintainers: ["m"], branchPrefix: "agent/issue-", dependsPattern: "Depends on #(\\d+)", labels: [] };
  for (const [name, reviews, want] of cases) {
    const items = reviews.map((r) => ({ body: "", at: r.at, login: r.login, bot: false, approved: r.state === "APPROVED", changes: r.state === "CHANGES_REQUESTED", commit: r.commit }));
    const gh = {
      openIssues: () => [],
      openPrs: () => [{ number: 40, title: "PR 40", headRefName: "agent/issue-39", headRefOid: "h1", isDraft: false, author: { login: "bot" }, labels: [] }],
      prItems: () => items,
      issueItems: () => [],
    };
    const cli = scan(config, gh).prs.find((p) => p.number === 40)?.approved;
    const boardReviews = reviews.map((r) => ({ author: { login: r.login }, state: r.state, commit: { oid: r.commit } }));
    const board = (await placePr({ isDraft: false, headRefOid: "h1", reviews: boardReviews, states: ["PendingReview"], verdict: "pass" }, { me: "m", mine: false, selfApprove: "/approve" }, () => Promise.reject(new Error("no read")))).approved;
    assert.equal(cli, want, `scan: ${name}`);
    assert.equal(board, want, `board: ${name}`);
  }
});
