// What the board shows in a screenshot: a small, fixed set of cards, checked against the real contracts so the data
// cannot drift from what the server sends.
import { boardIssues, boardPrs, configGet, DEFAULT_STATES, DEFAULT_WORKFLOW, listRepos, repoFormats, repoWorkflows, requestProviders, settingsSchema, webhookStatus, whoami } from "../../shared/contracts.ts";
import { statsCheckouts } from "../../shared/stats.ts";

export const REPO = "acme/widgets";
const at = "2026-12-11T01:00:00Z";
const issue = (number: number, title: string, state: string, over: object = {}) =>
  ({ repo: REPO, number, title, url: `https://github.com/${REPO}/issues/${number}`, state, updatedAt: at, blocker: null, context: null, unblockTo: null, ...over });
const pr = (number: number, title: string, column: string, over: object = {}) =>
  ({
    repo: REPO, number, title, url: `https://github.com/${REPO}/pull/${number}`, author: "agent", column, draft: false, changes: false, verdict: "pass", checks: "pass",
    state: "PendingReview", blocked: false, headSha: `abc${number}00`, updatedAt: at, mine: false, selfApprove: null, ...over,
  });

export const settings = settingsSchema.parse({ repos: [REPO] });
const out = {
  [whoami.name]: { user: "maintainer", error: null },
  [listRepos.name]: { repos: [] },
  [repoWorkflows.name]: { workflows: [{ repo: REPO, source: "defaults", file: null, url: `https://github.com/${REPO}`, error: null, workflow: DEFAULT_WORKFLOW }] },
  // Settings: the Board pane's status reads and the APM pane's configuration of one repository.
  [requestProviders.name]: { providers: [{ id: "claude", label: "Claude", mode: "plan", available: true }, { id: "codex", label: "Codex", mode: "plan", available: true }], current: "claude", models: [{ id: "opus", label: "Opus" }] },
  [repoFormats.name]: { formats: [{ repo: REPO, source: "kit", names: ["Bug", "Feature", "Task"], error: null }] },
  [webhookStatus.name]: { listening: true, address: "127.0.0.1:8787", error: null, lastDelivery: null, repos: [{ repo: REPO, lastDelivery: null, lastEvent: null }], recent: [] },
  [statsCheckouts.name]: { checkouts: [{ repo: REPO, path: "/work/widgets", source: "workspace" }] },
  [configGet.name]: {
    repo: REPO, profile: "claude-only", revision: "r1", warnings: [], errors: [], file: "profiles/claude-only.yml",
    config: { dispatch: { maxImplementers: 2, provider: "claude", permissionMode: "accept-edits", backlog: { enabled: true } }, quota: { enabled: true, pausePercent: 90 }, review: { maxReviewers: 1 }, maintainers: ["maintainer"] },
    sources: {
      "dispatch.maxImplementers": { layer: "runtime", id: "o1", by: "maintainer", reason: "land one at a time", until: "2026-12-11T18:00:00Z" },
      "dispatch.provider": { layer: "profile", profile: "claude-only" }, "dispatch.backlog.enabled": { layer: "kit" }, "dispatch.permissionMode": { layer: "profile", profile: "claude-only" },
      "quota.enabled": { layer: "kit" }, "quota.pausePercent": { layer: "profile", profile: "claude-only" }, "review.maxReviewers": { layer: "kit" }, maintainers: { layer: "repo", file: ".github/apm.example.yml" },
    },
    profiles: [{ name: "claude-only", kind: "local", active: true, file: "claude-only.yml" }, { name: "repo:fast", kind: "template", active: false, file: "fast.yml" }],
    grants: [{ id: "g1", role: "implementer", pattern: "npm test", by: "maintainer", at: "2026-12-09T10:00:00Z" }],
  },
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
export const fixtureFor = (method: string): unknown => {
  if (!(method in out)) throw new Error(`No screenshot fixture for ${method}`);
  return out[method];
};
