// What the board shows in a screenshot: a small, fixed set of cards, checked against the real contracts so the data
// cannot drift from what the server sends.
import { boardIssues, boardPrs, DEFAULT_STATES, DEFAULT_WORKFLOW, listRepos, repoWorkflows, settingsSchema, whoami } from "../../shared/contracts.ts";

export const REPO = "acme/widgets";
const at = "2026-12-11T01:00:00Z";
const issue = (number: number, title: string, state: string, over: object = {}) =>
  ({ repo: REPO, number, title, url: `https://github.com/${REPO}/issues/${number}`, state, updatedAt: at, blocker: null, context: null, unblockTo: null, ...over });
const pr = (number: number, title: string, column: string, over: object = {}) =>
  ({
    repo: REPO, number, title, url: `https://github.com/${REPO}/pull/${number}`, author: "agent", column, draft: false, changes: false, verdict: "pass", checks: "pass",
    state: "PendingReview", blocked: false, headSha: `abc${number}00`, updatedAt: at, mine: false, selfApprove: null, ...over,
  });

// ?scenario= picks a non-happy state: loading (board reads never answer), empty (no issues, no PRs), error (board reads fail),
// onboarding (no repository), signedout (onboarding with gh signed out).
export const scenario = new URLSearchParams(globalThis.location?.search ?? "").get("scenario") ?? "";
export const settings = settingsSchema.parse({ repos: scenario === "onboarding" || scenario === "signedout" ? [] : [REPO] });
const out = {
  [whoami.name]: { user: "maintainer", error: null },
  [listRepos.name]: { repos: [] },
  [repoWorkflows.name]: { workflows: [{ repo: REPO, source: "defaults", file: null, url: `https://github.com/${REPO}`, error: null, workflow: DEFAULT_WORKFLOW }] },
  [boardIssues.name]: {
    issues: [
      issue(41, "Export the board as CSV", "Backlog"), issue(42, "Dark theme contrast on cards", "Triage"),
      issue(43, "Retry a failed webhook delivery", "PendingPick"), issue(44, "Cards flicker when the list refreshes", "Working"),
      issue(45, "Review list shows stale approvals", "PendingReview"),
      issue(46, "Move opens the wrong sheet on phones", "Blocked", { blocker: { body: "Which sheet should open for a card that is already in Working?", author: "agent", createdAt: at, url: "" }, context: "On a phone the Move control opens…", unblockTo: "PendingPick" }),
    ],
    errors: [], states: DEFAULT_STATES, repoStates: { [REPO]: DEFAULT_STATES }, blocked: "Blocked", blockedLabels: ["Blocked"], overseers: [],
  },
  [boardPrs.name]: {
    prs: [
      pr(51, "Board: keep the card moved after Approve", "review"), pr(52, "Design: Reviews board layout", "review", { draft: true, verdict: "none", state: "PendingDesign" }),
      pr(53, "Engine: coalesce webhook refreshes", "revise", { verdict: "fail", checks: "fail" }), pr(54, "Client: settings sheet", "working", { state: "Working", verdict: "none", checks: "pending" }),
      pr(55, "Broker: allow arithmetic expansion", "merge"),
    ],
    errors: [], overseers: [],
  },
} as Record<string, unknown>;
const board = (method: string) => method === boardIssues.name || method === boardPrs.name;
export const fixtureFor = (method: string): unknown => {
  if (!(method in out)) throw new Error(`No screenshot fixture for ${method}`);
  if (scenario === "loading" && board(method)) return new Promise(() => {});
  if (scenario === "error" && board(method)) throw new Error("GitHub returned 502");
  if (scenario === "empty" && method === boardIssues.name) return { ...(out[method] as object), issues: [] };
  if (scenario === "empty" && method === boardPrs.name) return { ...(out[method] as object), prs: [] };
  if (scenario === "signedout" && method === whoami.name) return { user: null, error: null };
  return out[method];
};
