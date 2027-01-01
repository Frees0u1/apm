// What the board shows in a screenshot: a small, fixed set of cards, checked against the real contracts so the data
// cannot drift from what the server sends.
import { acceptDesign, approvePr, requestChangesPr, boardIssues, boardPrs, prSummary, selfApprovePr, configGet, DEFAULT_STATES, DEFAULT_WORKFLOW, engineStatusSchema, inboxSchema, legacyConfig, listRepos, prSchema, repoFormats, repoWorkflows, requestProviders, runsFeedSchema, runtimeFeedSchema, settingsSchema, webhookStatus, whoami } from "../../shared/contracts.ts";
// The shared classifier, not server/for-you.ts: a --ref run copies only client/ and shared/ of the base.
import { classifyForYou } from "../../shared/for-you.mjs";
// Not dayStart: a --ref run copies the shared code of the base, which may not export it yet.
import { localParts, localToInstant } from "../../shared/time-zone.mjs";
import * as placement from "../../shared/review-placement.mjs";
// The GitHub group of Settings. Method names are strings, so a --ref run still builds against a base without the RPC.
const GH_ACCOUNTS = "apm.gh.accounts";
import { lineBriefSchema } from "../../shared/agents-line.ts";
import { agentStats, agentStatsOk, statsCheckouts } from "../../shared/stats.ts";
import { evaAnswer, statsAnswer, statsFixture } from "./stats-fixtures.ts";
import { inboxItems } from "../../shared/panel.ts";
import { requestRowSchema } from "../../shared/request.ts";
import { failedRow } from "./failed-row-fixture.ts";
import { machineDecision, machineFixture } from "./machine-fixture.ts";

export const REPO = "acme/widgets";
// The live Paseo snapshots (what `useAgents` returns, as the groups the cards read): one live agent on PR 73.
export const liveAgents = [{ id: "a7", provider: "claude", model: null, status: "running", requiresAttention: false, attentionReason: null, createdAt: "2026-12-11T01:00:00Z", labels: { "apm.repo": "acme/widgets", "apm.issue": "", "apm.pr": "73", "apm.role": "implementer" } }]
  .map((a) => ({ key: JSON.stringify(a) }));
const at = "2026-12-11T01:00:00Z";
const issue = (number: number, title: string, state: string, over: object = {}) =>
  ({ repo: REPO, number, title, url: `https://github.com/${REPO}/issues/${number}`, state, updatedAt: at, blocker: null, context: null, unblockTo: null, ...over });
const pr = (number: number, title: string, column: string, over: object = {}) =>
  ({
    repo: REPO, number, title, url: `https://github.com/${REPO}/pull/${number}`, author: "agent", column, draft: false, changes: false, verdict: "pass", checks: "pass",
    state: "PendingReview", blocked: false, headSha: `abc${number}00`, updatedAt: at, mine: false, selfApprove: null, ...over,
  });

// supervisor-stale shows the stale supervisor banner on the APM view (two briefs wait, the oldest 45 minutes); bind-claim shows the Bind this chat banner (autopilot, a fresh claim not yet bound).
// ?scenario= picks a non-happy state: loading (board reads never answer), empty (no issues, no PRs), error (board reads fail),
// login (the gh login read never answers, the board reads do), login-slow (it answers after LOGIN_DELAY_MS), quiet (nothing waits on you: an empty inbox), onboarding (no repository), signedout (onboarding with gh signed out),
// prs-slow (only the PR list answers after LOGIN_DELAY_MS), prs-error (the PR list and the login fail; the local PR preview answers in every scenario),
// issues-slow (only the full issue list answers after LOGIN_DELAY_MS: Tasks shows the local issue preview first), issues-error (the issue list fails; the preview stays under the error and Retry),
// repos (two repositories: the title is a picker; the engine feeds answer the same for both),
// gh-several, gh-stale, gh-signedout, gh-missing (the GitHub group of Settings; use with --views settings),
// queue-paused (the merge queue is paused with a long reason: its In flight rows say so), providers-none (no provider tile: the empty line),
// supervisor-empty (a quiet day: the popup shows its empty line), supervisor-error (the first Supervisor today read fails; Retry recovers),
// pr-agents-stale (the PR summary's Agents section shows a saved read with the old-data mark; use with --views reviews --open),
// recovery-probe and recovery-probe-legacy (a quota recovery probe holds the only provider; use with --views apm),
// feeds-down (harness.tsx refuses every subscription: each view that waits on one shows its error with Retry),
// homes-machine and homes-legacy (the APM configuration page in the new and the old layout; use with --views apm-config).
export const scenario = new URLSearchParams(globalThis.location?.search ?? "").get("scenario") ?? "";
// The report day (docs/board.md "Report day"): the zone the harness reports. `?zone=` sets it; `window.__setZone` changes it live.
// The counts of Today and Supervisor today come from events at fixed ages on both sides of midnight, so a zone switch moves them.
export const reportZone = { zone: new URLSearchParams(globalThis.location?.search ?? "").get("zone") ?? "Asia/Tokyo" };
const HOUR = 3_600_000;
const OPENED_AGES = [1, 3, 5, 8, 11, 14, 17, 20, 23, 25];
const MERGED_AGES = [2, 6, 12, 18, 22, 24];
const SWAP_AGES = [1, 4, 9, 13, 19, 24];
const countFrom = (ages: number[], start: number) => ages.filter((h) => Date.now() - h * HOUR >= start).length;
// What the server answers for a start: the sidebar totals counted from it, with the start named in the event.
export const sidebarToday = (start: number) => ({ dayStart: start, todayOpened: countFrom(OPENED_AGES, start), todayMerged: countFrom(MERGED_AGES, start) });
const zoneDayStart = () => {
  const { year, month, day } = localParts(Date.now(), reportZone.zone);
  return localToInstant({ year, month, day }, reportZone.zone);
};
const top3 = scenario === "providers-top3" || scenario === "providers-top3-paused-pool";
const noProfile = scenario === "providers-no-profile";
const activeProfile = top3 ? "Top3" : "claude-only";
// homes-machine: the new layout (a repository selects its profile in settings.yml; each key saves to its home: a mixed draft writes the
// profile and settings.yml). homes-legacy: the old layout, where every key saves to the active profile.
const homesMachine = scenario === "homes-machine";
const homesSelection = ({ "homes-machine": { name: activeProfile, layout: "machine", selectedBy: `profiles.repos.${REPO}` }, "homes-legacy": { name: activeProfile, layout: "legacy", selectedBy: "active" } } as Record<string, unknown>)[scenario];
export const LOGIN_DELAY_MS = 3000;
// A shared config that still has the renamed key intake.language (what the CLI reports and the board shows).
const RENAMED_WARNING = ".github/apm.example.yml: intake.language: renamed to submit.language; its value is used as submit.language; run `apm-flow migrate` to rewrite the file";
export const REPO2 = "acme/docs-site";
export const settings = settingsSchema.parse({ repos: scenario === "onboarding" || scenario === "signedout" ? [] : scenario === "repos" ? [REPO, REPO2] : [REPO], ...(scenario === "gh-stale" ? { ghUser: "maintainer-old" } : {}) });
const out = {
  [whoami.name]: { user: "maintainer", error: null },
  [listRepos.name]: { repos: [] },
  [GH_ACCOUNTS]: { accounts: [{ login: "maintainer", active: true }], json: true, missing: false, error: null },
  // The shared file still has intake.language: the board warns and applies its value (a base without `warning` ignores it).
  [repoWorkflows.name]: { workflows: [{ repo: REPO, source: "file", file: ".github/apm.example.yml", url: `https://github.com/${REPO}/blob/HEAD/.github/apm.example.yml`, error: null, warning: `the APM config: ${RENAMED_WARNING.replace(/^[^:]+: /, "")}`, workflow: DEFAULT_WORKFLOW }] },
  // Settings and About: the status reads; the APM configuration page and About's repository values: the configuration of one repository.
  [requestProviders.name]: { providers: [{ id: "claude", label: "Claude", mode: "plan", available: true, usedPct: 20, suggested: true }, { id: "codex", label: "Codex", mode: "plan", available: true, usedPct: 55, suggested: false }], current: "claude", suggestion: { provider: "claude", model: "haiku", modelLabel: "Haiku", thinking: "low" }, models: [{ id: "opus", label: "Opus" }] },
  [repoFormats.name]: { formats: [{ repo: REPO, source: "kit", names: ["Bug", "Feature", "Task"], error: null }] },
  [webhookStatus.name]: { listening: true, address: "127.0.0.1:8787", error: null, lastDelivery: null, lastRejected: null, repos: [{ repo: REPO, lastDelivery: null, lastEvent: null }], recent: [] },
  "apm.about": ({
    github: { ok: true, error: null, rows: [
      { label: "Account", value: "maintainer", copy: "signed in", source: "detected", problem: null, repair: null },
      { label: "gh command", value: "gh", copy: "default", source: "default", problem: null, repair: null },
    ] },
    live: { ok: true, error: null, rows: [
      { label: "Live updates", value: "Off", copy: "off", source: "default", problem: null, repair: null },
      { label: "Listener address", value: "127.0.0.1:8787/apm/webhook", copy: "default", source: "default", problem: null, repair: null },
      { label: "Delivery", value: "Off", copy: "off", source: null, problem: null, repair: null },
      { label: "Secret", value: "Not set", copy: "not set", source: "default", problem: null, repair: null },
      { label: "Payload URL", value: "Not set", copy: "not set", source: "default", problem: null, repair: null },
    ] },
    repository: { ok: true, error: null, rows: [
      { label: `${REPO} checkout`, value: "/work/widgets", copy: "found (workspace)", source: "detected", problem: null, repair: null },
      { label: `${REPO} workflow file`, value: "Not configured, using defaults", copy: "defaults", source: "default", problem: null, repair: null },
    ] },
    apm: { ok: true, error: null, rows: [
      { label: "Board plugin and apm-flow", value: "0.7.1", copy: "0.7.1", source: "detected", problem: null, repair: null },
      { label: "Web board", value: "Off", copy: "off", source: "default", problem: null, repair: null },
    ] },
    secretSet: false,
    text: "APM board diagnostics",
  }),
  // The notifications page: the log newest first (one entry from an older run has no repo and no ref).
  "apm.notify.log": {
    entries: [
      { at: Date.now() - 4 * 60_000, channel: "push", event: "pr.ready", repo: REPO, ref: { kind: "pr", number: 214 }, title: "Ready for approval", message: "PR #214 Board: notifications page with history" },
      { at: Date.now() - 52 * 60_000, channel: "push", event: "issue.blocked", repo: REPO, ref: { kind: "issue", number: 198 }, title: "Blocked", message: "#198 Which provider should take the retry?" },
      { at: Date.now() - 180 * 60_000, channel: "inbox", event: "pr.merged", repo: REPO, ref: { kind: "pr", number: 207 }, title: "Merged", message: "PR #207 Settings: one place for the Live updates flow" },
      { at: Date.now() - 1560 * 60_000, channel: "push", event: "report.status", repo: null, ref: null, title: "APM status", message: "2 PRs to approve, 1 issue blocked" },
    ],
  },
  // The Docs view. Method names are strings, so a --ref run still builds against a base without the RPC.
  "apm.docs.list": { status: "ok", files: ["README.md", "CONTRIBUTING.md", "docs/board.md", "docs/design.md", "docs/running-agents.md", "workflow/spec/states.md", "workflow/spec/merge.md"] },
  [statsCheckouts.name]: { checkouts: [{ repo: REPO, path: "/work/widgets", source: "workspace" }] },
  [agentStats.name]: agentStatsOk.parse(scenario === "alltime" ? { ...statsFixture(scenario), since: null, delivery: null } : scenario === "nodelivery" ? { ...statsFixture(scenario), delivery: null } : statsFixture(scenario)),
  [configGet.name]: {
    repo: REPO, profile: activeProfile, revision: "r1",
    ...(homesSelection ? { selection: homesSelection } : {}),
    warnings: [RENAMED_WARNING], errors: [], file: `profiles/${activeProfile}.yml`,
    config: { dispatch: { capacity: { implementer: 2, planner: 1, verifier: 2 }, maxOpenIssues: null, provider: top3 ? "codex" : "claude", ...(top3 ? { providers: ["codex", "claude", "agy:gemini"] } : {}), permissionMode: "accept-edits", backlog: { enabled: true } }, quota: { enabled: true, pausePercent: 90 }, review: { maxReviewers: 1 }, maintainers: ["maintainer"], ...(scenario === "follow-ups-paused" ? { followUps: { schedule: false } } : {}), notifications: { events: { "pr.merged": { channel: "inbox" }, "report.status": { channel: "off" }, "engine.stalled": { channel: "push", modes: { autopilot: "inbox" } } } } },
    sources: {
      "dispatch.capacity.implementer": { layer: "runtime", id: "o1", by: "maintainer", reason: "land one at a time", until: "2026-12-11T18:00:00Z" },
      "dispatch.capacity.planner": { layer: "profile", profile: activeProfile }, "dispatch.capacity.verifier": { layer: "kit" }, "dispatch.maxOpenIssues": { layer: "kit" },
      "dispatch.provider": { layer: "profile", profile: activeProfile }, "dispatch.backlog.enabled": { layer: "kit" }, "dispatch.permissionMode": { layer: "profile", profile: activeProfile },
      "quota.enabled": { layer: "kit" }, "quota.pausePercent": { layer: "profile", profile: activeProfile }, "review.maxReviewers": { layer: "kit" }, maintainers: { layer: "repo", file: homesMachine ? ".github/apm/config.yml" : ".github/apm.example.yml" },
      // In the new layout these keys have their home in settings.yml: the top level, and the section of this repository.
      ...(homesMachine ? { "quota.pausePercent": { layer: "settings" }, "dispatch.permissionMode": { layer: "settings", repo: REPO } } : {}),
    },
    profiles: [
      { name: activeProfile, kind: "local", active: true, file: `${activeProfile}.yml`, ...(homesMachine ? { default: true, repos: [REPO] } : {}) },
      ...(homesMachine ? [{ name: "fast", kind: "local", active: false, file: "fast.yml", repos: [REPO2] }] : []),
      { name: "repo:fast", kind: "template", active: false, file: "fast.yml" },
    ],
    grants: [{ id: "g1", role: "implementer", pattern: "npm test", by: "maintainer", at: "2026-12-09T10:00:00Z" }],
  },
  // The permission panel: the effective list of two roles and the user entries behind some of its rows. The name is a string so a --ref run still builds against a base without the RPC.
  "apm.permissions.get": {
    permissionRules: (scenario === "missing" ? ["follow-up"] : ["implementer", "planner"]).map((role) => ({
      role, policy: role === "planner" ? "read" : "implement",
      entries: [
        ...(role === "follow-up" ? [{ order: 0, layer: "entry", decision: "allow", pattern: "git status", source: "entry", file: "permissions.yml", note: "perm-fu1" }] : []),
        { order: 1, layer: "tier0", decision: "deny", pattern: "invariant:credentials", source: "kit", file: "workflow/lib/rules.mjs" },
        { order: 2, layer: "tier0", decision: "deny", pattern: "invariant:merge-engine-only", source: "kit", file: "workflow/lib/rules.mjs" },
        { order: 3, layer: "entry", decision: "deny", pattern: "npm publish *", source: "entry", file: "permissions.yml", note: "perm-a1b2c3; any role" },
        { order: 4, layer: "entry", decision: "ask", pattern: "curl *", source: "entry", file: "permissions.yml", note: "perm-d4e5f6" },
        { order: 9, layer: "config", decision: "allow", pattern: "command npm test", source: "repo", file: ".github/apm.example.yml", note: "any role" },
        { order: 10, layer: "runtime", decision: "allow", pattern: "unattended-allow", source: "runtime", file: null, note: "settles asks, never a deny; until 2027-01-01T12:00:00Z" },
        { order: 5, layer: "grant", decision: "allow", pattern: "npm test", source: "grant", file: "permissions.yml", note: "g1" },
        { order: 6, layer: "config", decision: "allow", pattern: "command npm view *", source: "repo", file: null },
        { order: 7, layer: "kit", decision: "allow", pattern: "read-search", source: "kit", file: "workflow/lib/rules.mjs" },
        { order: 8, layer: "capability", decision: "ask", pattern: "install", source: "kit", file: "workflow/lib/policy.mjs", note: `policy ${role === "planner" ? "read" : "implement"}` },
      ],
    })),
    permissionEntries: [
      { id: "perm-fu1", role: "follow-up", match: "git status", grammar: "glob", decision: "allow", scope: "local", source: "entries" },
      { id: "perm-a1b2c3", role: "*", match: "npm publish *", grammar: "glob", decision: "deny", scope: "local", source: "entries", reason: "Publishing is a release step", by: "maintainer" },
      { id: "perm-d4e5f6", role: "implementer", match: "curl *", grammar: "glob", decision: "ask", scope: "local", source: "entries", until: "2026-12-12T09:00:00Z" },
      { id: "g1", role: "implementer", match: "npm test", grammar: "glob", decision: "allow", scope: "local", source: "grants", legacy: true, by: "maintainer" },
      { id: "rule-repo-implementer-1a2b3c", role: "implementer", match: "command npm view *", grammar: "rule", decision: "allow", scope: "repo", source: "repo", legacy: true },
    ],
  },
  "apm.profile.save": { ok: true },
  "apm.settings.save": { ok: true, message: "ok" },
  "apm.follow-up.add": { ok: true, id: "fu-6", message: "Added fu-6." },
  "apm.follow-up.schedule": { ok: true, message: "Updated schedule." },
  "apm.follow-up.seen": { ok: true, message: "ok" },
  "apm.follow-up.edit": { ok: true, message: "Updated fu-1." },
  "apm.follow-up.missing.get": { followUp: "fu-1", items: [
    { key: "git status", pattern: "git status", shape: "git status", grantable: true, count7d: 4, reason: "The run could not read the working tree." },
    { key: "git log *", pattern: "git log *", shape: "git log *", grantable: true, count7d: 2, reason: null },
    { key: "git fetch", pattern: null, shape: "git fetch", grantable: false, count7d: 0, sandboxNote: "The Codex sandbox refuses this command.", reason: "The sandbox has no network.", whyMsg: { key: "kit.followUpMissing.why.sandbox", vars: { id: "fu-1" } } },
    { key: "Daemon log", pattern: null, shape: "Daemon log", grantable: false, count7d: 0, reason: "The run could not read ~/.paseo/daemon.log.", whyMsg: { key: "kit.followUpMissing.why.tier0", vars: { id: "fu-1" } } },
    { key: "gh issue view <n> --repo <owner>/<repo>", pattern: null, shape: "gh issue view <n> --repo <owner>/<repo>", grantable: false, count7d: 0, reason: "GraphQL could not resolve the repository", whyMsg: { key: "kit.followUpMissing.why.unmatched", vars: { id: "fu-1" } } },
  ] },
  "apm.follow-up.rewrite": { question: "Does every PR in the merge queue show on the board within one tick? Read the tab open records, not the daemon log.", hints: ["Compare apm-flow merge-queue with the board", "Use the tab open records"] },
  "apm.follow-up.get": { title: "Do all queued PRs appear on the board?", question: "Does every PR in the merge queue show on the board within one tick?", subject: 12, hints: ["Compare apm-flow merge-queue with the board", "Check the queue after a restart"], until: "2027-02-28" },
  // The match count of the Add permission entry sheet. The names are strings so a --ref run still builds against a base without the RPC.
  "apm.permissions.replay": { matched: 3, total: 41, unjudged: 0, skipped: 0 },
  // The match count of the entry editor on a permission card (`--open "Edit entry"` shows it open).
  "apm.permissions.match": { count: 4, window: "7d", coversRequest: true },
  "apm.permissions.entry.add": { ok: true, message: "added" },
  // The review sheet of the first PR to review: a long summary, so the pinned footer is visible, and the actions it can take.
  [prSummary.name]: {
    headSha: "abc5100", stats: { additions: 412, deletions: 96, changedFiles: 14 },
    checks: [{ name: "build", state: "success" }, { name: "lint", state: "success" }, { name: "typecheck", state: "success" }, { name: "test", state: "success" }],
    files: Array.from({ length: 14 }, (_, i) => `client/components/Section${i + 1}.tsx`), verdict: "pass",
    body: Array.from({ length: 8 }, (_, i) => `Paragraph ${i + 1}. The card now stays in its new column after Approve, until the server's view has caught up with the action; a refusal puts it back. This is long on purpose so that the sheet has to scroll.`).join("\n\n"),
    // The images of the full body, in body order (image 4 stands after character 1,500). Image 2 is a link, image 3 fails with `access`.
    // `--views review-sheet-images` shows the thumbnails, `--views review-sheet-viewer` the open viewer, `--frames image-viewer` films it.
    images: [
      { index: 0, caption: "Before: the card in To review", kind: "asset", url: "https://github.com/acme/web/pull/51/files/before.png" },
      { index: 1, caption: "After: the card in Merge", kind: "asset", url: "https://github.com/acme/web/pull/51/files/after.png" },
      { index: 2, caption: "Flow diagram", kind: "link", url: "https://example.com/flow.png" },
      { index: 3, caption: "Private upload", kind: "asset", url: "https://github.com/acme/web/pull/51/files/private.png" },
      { index: 4, caption: "Wide table after the excerpt", kind: "asset", url: "https://github.com/acme/web/pull/51/files/table.png" },
    ],
  },
  [legacyConfig.name]: { found: null, path: "", error: null },
  [approvePr.name]: { ok: true },
  [selfApprovePr.name]: { ok: true },
  [requestChangesPr.name]: { ok: true },
  [acceptDesign.name]: { ok: true },
  [boardIssues.name]: {
    issues: [
      issue(41, "Export the board as CSV", "Backlog"), issue(42, "Dark theme contrast on cards", "Triage"),
      issue(43, "Retry a failed webhook delivery", "Ready", { planned: true, chips: { shown: [{ kind: "priority", text: "P2", emphasis: null }, { kind: "size", text: "Size M", emphasis: null }], more: [] } }),
      issue(44, "Cards flicker when the list refreshes", "Working", { chips: { shown: [{ kind: "priority", text: "P0", emphasis: 0 }, { kind: "size", text: "Size S", emphasis: null }], more: [] },
        // 4 agents of 4 providers: the card shows 2 avatars and the `+2` chip, which opens the agents list (views agents-sheet, agent-profile).
        agents: [{ id: "a4", role: "planner", status: "idle", since: at, provider: "claude" }, { id: "a5", role: "implementer", status: "running", since: at, provider: "codebuddy" },
          { id: "a6", role: "reviewer", status: "idle", since: at, provider: "agy" }, { id: "a10", role: "verifier", status: "idle", since: at, provider: "codex" }] }),
      issue(45, "Review list shows stale approvals", "PendingReview"), issue(49, "Group agents by repository", "Working", { manual: true }),
      issue(47, "Webhook retries during the release freeze", "Blocked"),
      issue(48, "Rework the notification settings", "Blocked", { breakdown: { done: 1, total: 3 } }),
      // An epic is in Backlog and shows in the Trackers section. Its Backlog and Blocked items show on its card only. Its Ready item also stays in Ready.
      // A released epic (the first) and a parked one (the second): the epic switch shows each value.
      issue(40, "Board redesign", "Backlog", { epic: { parked: false, done: 1, total: 4, items: [
        { number: 36, title: "Group cards by repository", state: "closed", breakdown: null },
        { number: 41, title: "Export the board as CSV", state: "Backlog", breakdown: null },
        { number: 43, title: "Retry a failed webhook delivery", state: "Ready", breakdown: null },
        { number: 48, title: "Rework the notification settings", state: "Blocked", breakdown: { done: 1, total: 3 } },
      ] } }),
      issue(56, "Permissions rework", "Backlog", { epic: { parked: true, done: 0, total: 2, items: [
        { number: 57, title: "Group allow rules by program", state: "Backlog", breakdown: null },
        { number: 58, title: "Explain a refused command", state: "Backlog", breakdown: null },
      ] } }),
      // A standalone split parent (no epic): Blocked, with its child progress, in the Trackers section.
      issue(50, "Split the import pipeline", "Blocked", { breakdown: { done: 0, total: 2 } }),
      issue(46, "Move opens the wrong sheet on phones", "Blocked", { blocker: { body: "Which sheet should open for a card that is already in Working?", author: "agent", createdAt: at, url: "" }, context: "On a phone the Move control opens…", unblockTo: "Ready" }),
    ],
    errors: [], states: DEFAULT_STATES, repoStates: { [REPO]: DEFAULT_STATES }, blocked: "Blocked", blockedLabels: ["Blocked"], supervisors: [],
  },
  [boardPrs.name]: {
    prs: [
      // 4 agents of 3 providers: its review sheet shows 2 avatars and the `+2` chip.
      pr(51, "Board: keep the card moved after Approve", "review", { agents: [{ id: "a0", role: "planner", status: "idle", since: at, provider: "codex" }, { id: "a1", role: "implementer", status: "idle", since: at, provider: "claude" }, { id: "a2", role: "reviewer", status: "running", since: at, provider: "agy" }, { id: "a3", role: "verifier", status: "idle", since: at, provider: "claude" }] }), pr(52,"Design: Reviews board layout", "review", { draft: true, verdict: "none", state: "PendingDesign", designSince: at }),
      // A review row with agents (PRs in Needs you show none): the Agent column of the table.
      pr(53, "Engine: coalesce webhook refreshes", "revise", { verdict: "fail", checks: "fail",
        agents: [{ id: "a11", role: "implementer", status: "running", since: at, provider: "opencode" }, { id: "a12", role: "verifier", status: "idle", since: at, provider: "claude" }] }), pr(54, "Client: settings sheet", "working", { state: "Working", verdict: "none", checks: "pending" }),
      pr(55, "Docs: refresh the install guide", "revise", { state: "Working", verdict: "none", conflicting: true }),
      pr(63, "Broker: retry a refused merge", "merge"), pr(61, "Broker: allow arithmetic expansion", "merge"), pr(62, "Docs: describe the merge queue", "merge"),
      pr(66, "Tests: cover queued verification", "review", { verdict: "none" }), pr(68, "Docs: tidy the install steps", "review", { manual: true }),
      pr(67, "Docs: clarify reviewer access", "review", { author: "maintainer", mine: true }),
      // Your own PR with 3 agents, a checks chip, a verifier chip and a live agent: the action is Open agent (the longest compact second line).
      pr(73, "Board: keep the phone row action in view", "review", { author: "maintainer", mine: true, agents: [{ id: "a7", role: "implementer", status: "running", since: at, provider: "claude" }, { id: "a8", role: "reviewer", status: "idle", since: at, provider: "claude" }, { id: "a9", role: "verifier", status: "idle", since: at, provider: "claude" }] }),
      pr(70, "Engine: retry a failed dispatch", "working", { state: "Blocked", blocked: true, verdict: "fail", blocker: "**Needed**\n\nChoose how to handle retries before rework resumes." }),
      pr(681, "Engine: approved PR with failed CI", "merge", { checks: "fail", verdict: "pass", headSha: "bdb9585d0000" }),
      pr(687, "Board: PendingReview with queued ci-fix", "review", { checks: "fail", verdict: "none", state: "PendingReview", headSha: "10bd02ea0000" }),
    ],
    errors: [], supervisors: [],
  },
} as Record<string, unknown>;
const board = (method: string) => method === boardIssues.name || method === boardPrs.name || method.startsWith("apm.docs.");
// The scenario "kept" (docs/board.md "Kept data"): the board reads of the tabs never answer, as in a slow refresh, and the kept
// store of this repository holds their fixture answers. A client that keeps nothing shows loading blocks there; one that keeps
// them shows the answers with the old-data mark. The pairs are the store name (client/kept-data.ts) and the answer.
const KEPT_WINDOW = "7d"; // DEFAULT_WINDOW: the window Stats opens on
// The reads that hang in this scenario besides `board`: the previews, the Stats figures and the supervisor's day. The login read answers.
const keptMethods = new Set(["apm.issues.preview", "apm.prs.preview", agentStats.name, "apm.supervisor.summary"]);
export const keptAnswers = (): [string, unknown][] => (scenario !== "kept" ? [] : [
  ["boardIssues", out[boardIssues.name]], ["boardPrs", out[boardPrs.name]], ["boardIssuePreview", out["apm.issues.preview"]], ["boardPrPreview", out["apm.prs.preview"]],
  ["docsList", out["apm.docs.list"]], ["agentStats", { window: KEPT_WINDOW, data: out[agentStats.name] }], ["supervisorSummary", out["apm.supervisor.summary"]], ["whoami", out[whoami.name]],
]);
// The second repository's own cards, so the picker has something to switch to.
if (scenario === "repos") {
  const docs = (number: number, title: string, state: string) => ({ ...issue(number, title, state), repo: REPO2, url: `https://github.com/${REPO2}/issues/${number}` });
  const issues = out[boardIssues.name] as { issues: object[]; repoStates: Record<string, string[]> };
  issues.issues.push(docs(11, "Document the merge queue", "Working"), docs(12, "Fix the install guide links", "PendingReview"), docs(13, "Translate the quick start", "Backlog"));
  issues.repoStates[REPO2] = DEFAULT_STATES;
  const prs = out[boardPrs.name] as { prs: object[] };
  prs.prs.push({ ...pr(21, "Docs: describe the merge queue", "review"), repo: REPO2, url: `https://github.com/${REPO2}/pull/21` });
}

// The APM view: what the four subscriptions push and what the webhook status says, relative to now so ages read
// the same whenever the page is rendered. Parsed by the contracts the server and client share. Only contracts that
// exist on main are imported, so `--ref` can render the Before image with this file; a field the ref's schema does
// not know (the merge queue) is stripped there.
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const minute = 60_000;
// A decision message as the engine sends it: the board renders it in the chosen language.
const msg = (key: string, vars?: Record<string, string | number>) => (vars ? { key, vars } : { key });
// The follow-up scenarios (docs/design.md section 12): follow-ups (the list, a report with History, a no-quota skip), follow-ups-running,
// follow-ups-queued, follow-ups-paused (Pause all: each active next time shows Paused) and follow-ups-resumed (the times passed: Due now).
// Open the list with `--open "Open the follow-up list"`, then for the removal confirmation `--open "Open the follow-up list > Remove"`.
const followUpScenario = scenario.startsWith("follow-ups");
const hour = 3600_000;
// A report of format v1 (summary, changes, action) and of format v2 (the parts of workflow/spec/follow-up-report.schema.json). The shared
// schema defaults the v2 parts of a v1 entry, so this file stays valid for `--ref` trees from before v2.
const followUpReport = (status: string, hoursAgo: number, summary: string, changes: string[], action: string | null) => ({ at: ago(hoursAgo * hour), run: null, status, summary, changes, action });
const prRef = (number: number) => ({ kind: "pr", number });
const issueRef = (number: number) => ({ kind: "issue", number });
// Long text on purpose: the report must wrap at 320 and 390 pixels and never scroll sideways.
const v2Latest = {
  ...followUpReport("needs-attention", 2, "Two PRs wait on you; one queued PR is still missing from the board.", ["Two of three PRs came back.", "PR 61 merged after its verifier pass."], "Check the issue link of #211."),
  v: 2,
  needsYou: [
    { ref: prRef(72), reason: "Approval waits on the current head for two hours.", action: "Approve the head or ask for a change." },
    { ref: null, reason: "The permission asks rise: nine new asks since Tuesday.", action: "Decide which rule to keep in the Permissions view." },
  ],
  items: [
    { ref: issueRef(211), title: "Queued PR missing from the board after a long queue wait", stage: "Working", blocker: "No issue link on the PR; the queue skips it.", next: "Add the issue link." },
    { ref: prRef(203), title: "Board: queue rows", stage: "PendingReview", blocker: null, next: "Verifier pass, then merge." },
  ],
  metrics: [{ label: "Permission asks since Tuesday", value: "9 new, up 4 vs last wk" }, { label: "Open PRs waiting on a verifier", value: "3, oldest 2 days" }, { label: "Merged today", value: "2" }],
};
// Format v4: the long `details` Markdown. 83 PRs in tables by category (the count, the lines added and deleted), then a check section
// of the container runner with a wide table (the page must not scroll sideways: the table scrolls in its own box).
const CATEGORIES: [string, number][] = [["Board", 31], ["Kit", 22], ["Docs", 14], ["Tests", 9], ["Engine", 7]];
const prTable = (name: string, count: number, from: number) => [
  `### ${name}: ${count} PRs`, "", "| PR | Title | Added | Deleted | Verdict |", "| --- | --- | ---: | ---: | --- |",
  ...Array.from({ length: count }, (_, i) => `| #${from + i} | ${name}: change number ${i + 1} of this week, with a long title that wraps | ${40 + ((from + i) * 7) % 300} | ${(from + i) * 3 % 90} | Pass |`),
].join("\n");
const v4Details = [
  "## Merged this week: 83 PRs", "",
  "| Category | PRs | Added | Deleted |", "| --- | ---: | ---: | ---: |",
  ...CATEGORIES.map(([n, c]) => `| ${n} | ${c} | ${c * 120} | ${c * 45} |`), "",
  ...CATEGORIES.map(([n, c], i) => prTable(n, c, 2000 + CATEGORIES.slice(0, i).reduce((s, [, k]) => s + k, 0) + i)).flatMap((t) => [t, ""]),
  "## Container runner check", "",
  "| Check | Image | Runner | Started | Finished | Result | Note |", "| --- | --- | --- | --- | --- | --- | --- |",
  "| unit tests | node:26 with the repository cache mounted | container-runner-01 | 2026-12-28 09:00 | 2026-12-28 09:04 | Pass | See #2268 and `npm test` |",
  "| typecheck | node:26 with the repository cache mounted | container-runner-01 | 2026-12-28 09:04 | 2026-12-28 09:06 | Pass | No `#1` link in code |", "",
  "```", "#2268 stays plain in a code block", "```",
].join("\n");
const v3Entry = { ...followUpReport("on-track", 14, "Nothing waits on you; all queued PRs appear.", ["One PR merged."], null), v: 3, needsYou: [], items: [{ ref: prRef(203), title: "Board: queue rows", stage: "PendingReview", blocker: null, next: "Verifier pass, then merge." }], metrics: [{ label: "Merged today", value: "1" }] };
const stillWaiting = scenario === "follow-ups-paused" || scenario === "follow-ups-resumed";
const nextAt = (hoursAhead: number) => new Date(Date.now() + (stillWaiting ? -3 : hoursAhead) * hour).toISOString();
const followUpStored = followUpScenario ? [
  {
    id: "fu-1", title: "Do all queued PRs appear on the board?", subject: 58, schedule: { time: "09:00", days: ["daily"] }, scheduleOn: true, nextReportAt: nextAt(20), lastSkip: null, seenAt: null,
    reports: [
      followUpReport("on-track", 50, "All eight queued PRs appear on the board.", ["No change since the last report."], null),
      followUpReport("needs-attention", 26, "Three queued PRs are missing from the board.", ["Two PRs left the queue.", "One PR has no issue link."], "Check the issue links of #203, #207 and #211."),
      { ...v2Latest, at: ago(20 * hour) },
      v3Entry,
      { ...v2Latest, v: 4, details: v4Details },
    ],
  },
  {
    id: "fu-2", title: "Live updates rollout", subject: 207, schedule: { time: "15:20", days: ["daily"] }, scheduleOn: true, nextReportAt: nextAt(6), lastSkip: null, seenAt: null,
    reports: [followUpReport("done", 3, "All 24 clients use the new flow.", ["The last two clients switched today."], "Remove this follow-up.")],
  },
  {
    id: "fu-3", title: "Weekly agent cost", subject: null, schedule: { time: "14:30", days: ["mon", "thu"] }, scheduleOn: false, nextReportAt: null, lastSkip: null, seenAt: null,
    reports: [followUpReport("on-track", 30, "This week's total is $54.", ["Costs fell by $6."], null)],
  },
  {
    id: "fu-4", title: "Queue documentation", subject: 57, schedule: { time: "09:00", days: ["mon", "tue", "wed", "thu", "fri"] }, scheduleOn: true, nextReportAt: nextAt(22),
    lastSkip: { at: ago(4 * hour), reason: "no quota: claude 98%; codex paused: manual" }, seenAt: null,
    reports: [followUpReport("unknown", 40, "No support data since Tuesday.", ["The daily export stopped."], "Check the export.")],
  },
  { id: "fu-5", title: "Docs search usage", subject: null, schedule: null, scheduleOn: false, nextReportAt: null, lastSkip: null, seenAt: null, reports: [] },
] : [];
// The compact feed carries only the latest report of each row (the last one here); `apm.follow-up.reports` returns the stored history.
// Like the server: no `details` text, and `hasDetails: true` for a report that has some.
const followUpRows = followUpStored.map((f) => ({
  ...f, reports: f.reports.slice(-1).map((r) => {
    const { details, ...rest } = r as typeof r & { details?: string };
    return details ? { ...rest, hasDetails: true } : rest;
  }),
}));
const followUpRun =scenario === "follow-ups-running" || scenario === "follow-ups-queued" ? [{
  run: "r9", role: "follow-up", phase: "follow-up", ref: { issue: null, pr: null, followUp: scenario === "follow-ups-queued" ? "fu-3" : "fu-1" }, state: "running", attempt: 1, provider: "claude", model: "sonnet", startedBy: { kind: "maintainer" },
  times: { admitted: ago(minute), updated: ago(4_000) }, note: null, agentId: "a9", title: null, slot: true, result: null, delivery: null, routed: null,
}] : [];
const followUpQueued = scenario === "follow-ups-queued" ? [{ role: "follow-up", phase: "follow-up", issue: null, pr: null, followUp: "fu-1", attempt: 1, at: ago(30_000), reasons: [], selfClearing: false }] : [];
const entry = (pr: number, stage: string, why: string, over: object = {}) =>
  // The head is the fixture PR's head (pr() above), so the For you model matches a queued PR to its entry.
  ({ pr, issue: pr * 10, title: `Change ${pr}`, head: `abc${pr}00`, approvedHead: `abc${pr}00`, approvedBy: "maintainer", approvedVia: "maintainer", stage, why, clears: null, needsYou: false, attempts: null, until: null, ...over });
const mergedTitle = new URLSearchParams(globalThis.location?.search ?? "").get("lang") === "zh-CN"
  ? "[codex] 修复评审人在看板刷新期间要求修改代码时合并队列顺序发生变化的问题，并在刷新后保留当前选中的拉取请求"
  : "[codex] Keep the merge queue in order when a reviewer requests changes during a board refresh";
const mergeQueue = {
  v: 2, at: ago(5_000), snapshotAt: ago(40_000), paused: null,
  prs: [
    entry(61, "merging", "merging now", { position: 1, enqueuedAt: ago(12 * minute), step: { n: 3, of: 3, doing: "merging" } }),
    entry(62, "next", "every gate passes; merges when its turn comes", { position: 2, enqueuedAt: ago(8 * minute), clears: "its turn comes (one merge per tick)" }),
    entry(63, "backing-off", "the last merge attempt failed: base branch moved", { approvedVia: "supervisor", position: 3, enqueuedAt: ago(5 * minute), clears: "the back-off ends", attempts: 2, until: new Date(Date.now() + 3 * minute).toISOString() }),
    entry(72, "next", "every gate passes; merges when its turn comes", { position: 4, enqueuedAt: ago(2 * minute), approvedHead: "0f9e8d7c6b5a4", needsYou: true, duplicateOf: [60] }),
  ],
  holds: [
    entry(71, "waiting", "no verifier verdict yet (outside APM)", { issue: null, outside: true, linkedBy: "closes", linkedIssue: 710, duplicateOf: [70], clears: "the verifier is started and reports on this head" }),
    entry(67, "held", "a runtime hold on the PR or its issue", { clears: "the maintainer lifts the hold" }),
    entry(70, "waiting", "rework is blocked on a maintainer decision", { approvedHead: null, approvedBy: null, needsYou: true, clears: "the maintainer answers the blocker" }),
    entry(64, "stale-approval", "approved an older commit", { approvedHead: "0f9e8d7c6b5a4", clears: "a maintainer approves this head" }),
    entry(65, "awaiting-approval", "no maintainer approval yet", { approvedHead: null, approvedBy: null, clears: "a maintainer approves this head" }),
    entry(66, "waiting", "checks are pending", { clears: "the checks finish or register" }),
    entry(68, "refused", "GitHub refused this head: branch protection", { clears: "the branch is updated and the new head approved" }),
    entry(69, "unknown", "the snapshot cut this PR's comments", { partial: true }),
    entry(681, "waiting", "CI failed on approved head", { head: "bdb9585d0000", approvedHead: "bdb9585d0000", needsYou: false, clears: "CI passes after fix" }),
  ],
  merged: [
    { pr: 58, issue: 580, title: mergedTitle, sha: "5b7c129aa", at: ago(3 * minute), commits: 3, additions: 120, deletions: 45, priority: "P1", epic: true, rework: 2 },
    { pr: 57, issue: 570, title: "Docs: describe the merge queue", sha: "9d41e0c3b", at: ago(9 * minute), commits: 1, additions: 18, deletions: 4 },
    { pr: 56, issue: 560, title: "Keep the queue order after a refresh", sha: null, at: ago(25 * minute) },
  ],
};
// Usage history (5-minute samples, newest last): the claude session fills fast, agy's Gemini session sits idle, and the
// claude weekly window has one reading so no speed.
const samples = (used: number[]) => used.map((usedPercent, i) => ({ at: Date.now() - (used.length - 1 - i) * 5 * minute, usedPercent }));
const providers = [
  { name: "claude", allowed: true, running: [{ run: "r1", role: "implementer", ref: { issue: 98, pr: null }, provider: "claude" }, { run: "r2", role: "reviewer", ref: { issue: 101, pr: null }, provider: "claude" }], pause: null, quota: { error: null, plan: "Team 5x", windows: [
    { id: "five_hour", name: "Session", usedPercent: 41, resetsAt: ago(-2 * 60 * minute), pool: null, blocked: false, history: samples([36, 37.5, 39, 41]) },
    { id: "seven_day", name: "Weekly", usedPercent: 38, resetsAt: ago(-3 * 24 * 60 * minute), pool: null, blocked: false, history: samples([38]) },
    // Fable is its own row under the dial, never a ring
    { id: "weekly_model_fable", name: "Weekly · Fable", usedPercent: 12, resetsAt: ago(-3 * 24 * 60 * minute), pool: null, blocked: false },
  ] }, status: { available: true, kind: null, detail: null, pausePercent: 90, resetsAt: null } },
  // agy has independent pools: one dial each. The claude-gpt weekly window is spent, so its whole dial is grey with the weekly
  // reset; the flash pool reports a weekly window only, so its dial has one outer ring and no speed
  { name: "agy", allowed: true, running: [], pause: null, quota: { error: null, windows: [
    { id: "gemini_session", name: "Gemini · Session", usedPercent: 28, resetsAt: ago(-90 * minute), pool: "gemini", blocked: false, history: samples([28, 28, 28, 28]) },
    { id: "gemini_weekly", name: "Gemini · Weekly", usedPercent: 35, resetsAt: ago(-4 * 24 * 60 * minute), pool: "gemini", blocked: false },
    { id: "claude_gpt_session", name: "Claude and GPT · Session", usedPercent: 64, resetsAt: ago(-3 * 60 * minute), pool: "claude-gpt", blocked: false },
    { id: "claude_gpt_weekly", name: "Claude and GPT · Weekly", usedPercent: 100, resetsAt: ago(-2 * 24 * 60 * minute), pool: "claude-gpt", blocked: true },
    { id: "flash_weekly", name: "Gemini Flash · Weekly", usedPercent: 52, resetsAt: ago(-5 * 24 * 60 * minute), pool: "flash", blocked: false },
  ] }, status: { available: true, kind: null, detail: null, pausePercent: 90, resetsAt: null } },
  // 85% used with an hour left, filling at 1.2 %/min (a full window lasts about 80 min: yellow-orange) against a 0.25 %/min red line
  { name: "codebuddy", allowed: true, running: [], pause: null, quota: { error: null, windows: [
    { id: "five_hour", name: "Session", usedPercent: 85, resetsAt: ago(-60 * minute), pool: null, blocked: false, history: samples([67, 74, 80, 85]) },
  ] }, status: { available: true, kind: null, detail: null, pausePercent: 90, resetsAt: null } },
  // one reading only: no speed. The session has 87% left but the weekly window only 2%: the dial leads with the weekly window
  { name: "codex", allowed: true, running: [], pause: null, quota: { error: null, plan: "plus", windows: [
    { id: "five_hour", name: "Session", usedPercent: 13, resetsAt: ago(-180 * minute), pool: null, blocked: false, history: samples([13]) },
    { id: "seven_day", name: "Weekly", usedPercent: 98, resetsAt: ago(-26 * 60 * minute), pool: null, blocked: false },
  ] }, status: { available: true, kind: null, detail: null, pausePercent: 90, resetsAt: null } },
];
const inboxAll = inboxSchema.parse(scenario === "quiet" || scenario.startsWith("prs-") ? {
  repo: REPO, permissions: [], error: null, decisions: [], noVerdict: [], toApprove: [], mergeQueue: null,
} : {
  repo: REPO,
  permissions: [{
    run: "r1", request: "q-690", role: "implementer", provider: "claude", model: "claude-sonnet",
    ref: { issue: 690, pr: null }, agentId: "a1", subject: "AskUserQuestion", rule: "question", pattern: null, at: ago(4 * minute),
    kind: "question",
    question: {
      questions: [{
        header: "Approach",
        question: "Which rollout path should we take for #690?",
        multiSelect: false,
        allowFreeText: true,
        options: [
          { label: "Patch in place", description: "Update the existing handler directly" },
          { label: "Add migration", description: "Backfill old records on startup" },
        ],
      }],
      input: { questions: [] },
    },
  }, {
    run: "supervisor", request: "q-sup", role: "supervisor", provider: "claude", model: null,
    ref: null, agentId: "agent-o", subject: "git fetch origin", rule: "policy:default-deny", pattern: "git fetch *", at: ago(2 * minute),
  }, {
    // A page fetch outside the trusted domains: Always allow names the domain.
    run: "r-fetch", request: "q-fetch", role: "implementer", provider: "claude", model: "claude-sonnet",
    ref: { issue: 703, pr: null }, agentId: "a6", subject: "WebFetch https://wavesurfer.xyz/docs/", rule: "needs:fetch", pattern: "fetch wavesurfer.xyz", at: ago(2 * minute),
  }, {
    run: "r2", request: "q-note", role: "implementer", provider: "claude", model: "claude-sonnet",
    ref: { issue: 701, pr: null }, agentId: "a2", subject: "node .apm/tmp/migrate.mjs", rule: "policy:default-deny", pattern: null, at: ago(3 * minute),
    supervisor: { note: "the script calls an unknown host; maintainer decides", by: "supervisor:a1b2c3d4", at: ago(2 * minute) },
  }, {
    // A held `apm-flow request file`: the card shows the draft and offers File, Edit and Decline.
    run: "r3", request: "q-file", role: "planner", provider: "claude", model: "claude-sonnet",
    ref: { issue: 712, pr: null }, agentId: "a4", subject: "apm-flow request file --file .apm/tmp/draft.json", rule: "rule:intake-file", pattern: null, at: ago(1 * minute),
    held: "intake-file",
    draft: {
      repo: REPO, title: "Board: the stats tab shows no weekly total", type: "Bug", labels: ["Priority:P2", "Area:Board"],
      body: "The Stats tab lists each day but never adds them up.\n\nSteps\n1. Open Stats.\n2. Read the last column.\n\nExpected: a weekly total row. Seen: no total. The total is easy to compute from the same runs the tab already reads, so no new data is needed. Please add one row under the table and cover it with a test.",
      file: ".apm/tmp/draft.json", noEdit: null,
    },
  }, {
    // A held `apm-flow request file` whose draft the engine could not read: the card shows the error and the raw command.
    run: "r4", request: "q-file-error", role: "verifier", provider: "claude", model: "claude-sonnet",
    ref: { issue: 713, pr: 714 }, agentId: "a5", subject: "apm-flow request file --title 'Fix parser' --body 'Use `npm test`, not $x' --type Bug --state Triage", rule: "rule:intake-file", pattern: null, at: ago(1 * minute),
    held: "intake-file",
    draft: {
      repo: REPO, error: "the command uses a shell expansion, so the draft is what the shell makes of it when the command runs",
      file: null, noEdit: "the command has no --file, so there is no draft file to edit",
    },
  }],
  error: null,
  decisions: [{
    id: "d-11", kind: "ask", title: "Settings: merge the two theme stores", question: "Both stores hold the theme. Which one stays?",
    facts: null, ref: { issue: 73, pr: null }, run: "r4", agentId: "a2", at: ago(2 * minute), maintainerOnly: true, context: { role: "planner" },
    options: [
      { id: "A", label: "Keep the new store", effect: "the old store is removed and its callers move to the new one",
        pros: ["one source of truth"], cons: ["touches six files"] },
      { id: "B", label: "Keep both", effect: "the stores stay and a sync step copies the theme between them",
        pros: ["no caller changes"], cons: ["two stores can drift apart"] },
      { id: "C", label: "Keep the old store", effect: "the new store is removed and its callers move back",
        pros: ["smallest risk now"], cons: ["the new features need a rewrite"] },
      { id: "D", label: "Compare them first", effect: "the planner runs the theme comparison, then decides",
        allows: { pattern: "npm run compare-theme-stores -- --report", run: "resume" } },
      { id: "reply", label: "Reply", labelMsg: msg("kit.decision.option.reply.label"), needsNote: true, effect: "your answer (the note) is posted on the issue and the worker goes on with it", effectMsg: msg("kit.decision.option.replyWorker.effect") },
    ],
    recommendation: { option: "A", why: "one store removes the drift risk for good", by: "supervisor", at: ago(1 * minute) },
  }, {
    id: "d-6", kind: "ask", title: "Board: show held PRs in their own section", question: "Who takes #930? Waiting: verifier fail on the head (verifier)",
    questionMsg: msg("kit.decision.handback.question", { target: "#930", events: "verifier fail on the head (verifier)" }),
    refused: "agent a9 is archived", facts: null, ref: { issue: 930, pr: 931 }, run: null, agentId: null, at: ago(4 * minute), maintainerOnly: true, context: { role: "handback" },
    options: [
      { id: "new", label: "Start a new agent", labelMsg: msg("kit.decision.handback.new.label"), effect: "a new implementer agent takes the waiting events of #930 on its next turn", effectMsg: msg("kit.decision.handback.new.effect", { issue: 930 }) },
      { id: "manual", label: "I do it myself", labelMsg: msg("kit.decision.handback.manual.label"), effect: "adds Manual to #930 and drops the waiting events; no agent starts", effectMsg: msg("kit.decision.handback.manual.effect", { issue: 930 }) },
      { id: "mine", label: "Use my session", labelMsg: msg("kit.decision.handback.mine.label"), needsNote: true, maintainerOnly: true, effect: "the agent whose ID is in your note becomes the implementer of #930 and takes the waiting events; the engine refuses an agent it cannot check and asks again", effectMsg: msg("kit.decision.handback.mine.effect", { issue: 930 }) },
    ],
    recommendation: null,
  }, {
    id: "d-7", kind: "ask", title: "Rename legacy export in shared helpers", question: "The plan says to rename the export, but two callers outside the repo import it. Rename anyway or keep an alias?",
    facts: null, ref: { issue: 72, pr: 51 }, run: "r1", agentId: "a1", at: ago(6 * minute), maintainerOnly: true, context: { role: "implementer" },
    options: [
      { id: "alias", label: "Keep an alias", effect: "the old name stays as an alias and the worker goes on",
        pros: ["the two outside callers keep working"], cons: ["the old name stays exported"] },
      { id: "reply", label: "Reply", labelMsg: msg("kit.decision.option.reply.label"), needsNote: true, effect: "your answer (the note) is posted on the issue and the worker goes on with it", effectMsg: msg("kit.decision.option.replyWorker.effect") },
      { id: "drop", label: "Give up", labelMsg: msg("kit.decision.option.giveUp.label"), effect: "the work is given up: its runs stop, its PR closes and the issue goes back to Triage", effectMsg: msg("kit.decision.option.giveUpWorker.effect") },
      { id: "block", label: "Block (park)", labelMsg: msg("kit.decision.option.block.label"), effect: "the issue is parked in Blocked and its runs stop until you resume it", effectMsg: msg("kit.decision.option.block.effect") },
      { id: "close", label: "Close issue as not planned", labelMsg: msg("kit.decision.option.close.label"), effect: "the engine stops all work on #72, closes its open PR with a closed note, deletes its branch and worktree, and closes the issue as not planned", effectMsg: msg("kit.decision.option.close.effect", { issue: 72 }) },
    ],
    recommendation: { option: "alias", why: "the two outside callers keep working", by: "supervisor", at: ago(5 * minute) },
  }, {
    id: "d-8", kind: "stalled", title: "Fix flaky startup test", question: "The implementer stopped: ended without a report.",
    questionMsg: msg("kit.decision.stalled.question", { who: "The implementer", reason: "ended without a report" }),
    facts: { original: "claude/sonnet", proposed: "claude/sonnet", quota: "claude available", failure: { summary: "tests would not start", error: "Process exited with code 1", run: "r3", report: "https://github.com/acme/widgets/issues/71#issuecomment-1", denials: [{ shape: "git fetch", rule: "policy:read-only/no-git" }] } }, ref: { issue: 71, pr: null }, run: "r3", agentId: null, at: ago(20 * minute), maintainerOnly: false,
    options: [
      { id: "retry", label: "Retry", labelMsg: msg("kit.decision.option.retry.label"), effect: "resumes the current session on claude/sonnet for #71 to try again", effectMsg: msg("kit.decision.stalled.retryResumeOn.effect", { issue: 71, model: "claude/sonnet" }) },
      { id: "hold", label: "Park it", labelMsg: msg("kit.decision.option.hold.label"), effect: "pauses #71 so nothing runs on it until you release it (or until a chosen signal fires)", effectMsg: msg("kit.decision.option.hold.effect", { target: "#71" }) },
    ], recommendation: null,
  }, {
    id: "d-426", kind: "stalled", title: "Board: decision card shows engine options in one row", question: "The verifier stopped on PR #2102: it ended without a verdict.",
    facts: { original: "the profile's choice when the run starts", proposed: "the profile's choice when the run starts", quota: "codex available", failure: { summary: "verifier ended without a verdict", error: null, run: "9f4304321f82", report: null, denials: [] } },
    ref: { issue: 2214, pr: 2102 }, run: "9f4304321f82", agentId: "a6", at: ago(12 * minute), maintainerOnly: false,
    options: [
      { id: "retry", label: "Run verifier again", labelMsg: msg("kit.decision.stalled.retryRole.label", { role: "verifier" }), maintainerOnly: true, effect: "starts a fresh verifier run for PR #2102 when a provider is available", effectMsg: msg("kit.decision.stalled.retryRole.effect", { role: "verifier", target: "PR #2102" }) },
      { id: "hold", label: "Park it", labelMsg: msg("kit.decision.option.hold.label"), effect: "pauses #2214 so nothing runs on it until you release it (or until a chosen signal fires)", effectMsg: msg("kit.decision.option.hold.effect", { target: "#2214" }) },
      { id: "drop", label: "Give up", labelMsg: msg("kit.decision.option.giveUp.label"), maintainerOnly: true, effect: "the work is given up: its runs stop, its PR closes and the issue goes back to Triage", effectMsg: msg("kit.decision.option.giveUpWorker.effect") },
    ],
    recommendation: null,
  }, {
    id: "d-9", kind: "rule-gap", title: "implementer: git fetch", question: "Denied 3 times in the last 24h (policy:default-deny). Allow `git fetch *`?",
    questionMsg: msg("kit.decision.ruleGap.question", { count: 3, window: "24h", rule: "policy:default-deny", pattern: "git fetch *" }),
    facts: null, ref: null, run: null, agentId: null, at: ago(12 * minute), maintainerOnly: true,
    context: { role: "implementer", shape: "git fetch", pattern: "git fetch *", count: 3, rule: "policy:default-deny" },
    options: [
      { id: "allow", label: "Allow", labelMsg: msg("kit.decision.ruleGap.allow.label"), effect: "Add this permission grant", effectMsg: msg("kit.decision.ruleGap.allow.effect") },
      { id: "ignore", label: "Ignore", labelMsg: msg("kit.decision.ruleGap.ignore.label"), effect: "Close; do not ask again for this shape", effectMsg: msg("kit.decision.ruleGap.ignore.effect") },
    ],
    recommendation: null,
  }, {
    id: "d-9b", kind: "rule-gap", title: "implementer: uv run pytest", question: "Allowed once 3 times in the last 24h (once). Allow `uv run pytest *`?",
    questionMsg: msg("kit.decision.ruleGap.once.question", { count: 3, window: "24h", rule: "once", pattern: "uv run pytest *" }),
    facts: null, ref: null, run: null, agentId: null, at: ago(9 * minute), maintainerOnly: true,
    context: { role: "implementer", shape: "uv run pytest", pattern: "uv run pytest *", count: 3, rule: "once" },
    options: [
      { id: "allow", label: "Allow", labelMsg: msg("kit.decision.ruleGap.allow.label"), effect: "Add this permission grant", effectMsg: msg("kit.decision.ruleGap.allow.effect") },
      { id: "ignore", label: "Ignore", labelMsg: msg("kit.decision.ruleGap.ignore.label"), effect: "Close; do not ask again for this shape", effectMsg: msg("kit.decision.ruleGap.ignore.effect") },
    ],
    recommendation: null,
  }, {
    id: "d-10", kind: "quota-handoff", title: "Fix flaky startup test", question: "The implementer run r2 has waited for agy:gemini quota since 2 hours ago; claude or codex has quota now.",
    questionMsg: msg("kit.decision.quotaHandoff.run.question", { role: "implementer", run: "r2", since: "2 hours ago", own: "agy:gemini", proposed: "claude or codex" }),
    facts: { original: "agy:gemini", proposed: "claude or codex", quota: "agy:gemini unavailable (quota exhausted); claude, codex available", failure: null }, ref: { issue: 71, pr: null }, run: "r2", agentId: null, at: ago(3 * minute), maintainerOnly: true,
    options: [
      { id: "model-1", label: "Move to claude", labelMsg: msg("kit.decision.handoff.move.label", { target: "claude" }), effect: "cancels the waiting implementer run r2 and continues the work on claude", effectMsg: msg("kit.decision.quotaHandoff.runMove.effect", { role: "implementer", run: "r2", target: "claude" }) },
      { id: "model-2", label: "Move to codex", labelMsg: msg("kit.decision.handoff.move.label", { target: "codex" }), effect: "cancels the waiting implementer run r2 and continues the work on codex", effectMsg: msg("kit.decision.quotaHandoff.runMove.effect", { role: "implementer", run: "r2", target: "codex" }) },
      { id: "wait", label: "Wait for agy:gemini", labelMsg: msg("kit.decision.handoff.wait.label", { provider: "agy:gemini" }), effect: "keeps run r2 waiting on agy:gemini until its quota returns; this card is not asked again", effectMsg: msg("kit.decision.quotaHandoff.runWait.effect", { run: "r2", own: "agy:gemini" }) },
    ],
    recommendation: null,
  }, machineDecision(ago(5 * minute))],
  noVerdict: [{ pr: 66, issue: 660, title: "Change 66", since: ago(10 * minute) }],
  // The base client still reads this field when the screenshot runner uses --ref.
  toApprove: [{ pr: 51, title: "Board: keep the card moved after Approve", head: "abc5100" }, { pr: 67, title: "Docs: clarify reviewer access", head: "abc6700" }],
  // queue-paused: the queue is paused with a long reason, and its In flight rows say so.
  mergeQueue: scenario === "queue-paused" ? { ...mergeQueue, paused: "main is red: the Release workflow failed on the last merge; fix main, then resume the queue" } : mergeQueue,
});
// The scenario "decision-card": one stalled-verifier decision card (the primary choice, Park and Give up, Start discussion, Open chat, Details) and no other card.
// `--open Details` shows its details, `--open "Give up"` its confirm block. The scenario "kept" keeps the card of an ask.
const missingInbox = {
  ...inboxAll, permissions: [], noVerdict: [], toApprove: [], decisions: [{
    id: "d-8", kind: "follow-up-missing", title: "fu-1: missing permissions", question: "Allow read-only commands?",
    ref: null, facts: null, recommendation: null, run: null, at: ago(minute), maintainerOnly: true, context: { followUp: "fu-1" },
    options: [{ id: "allow", label: "Allow", effect: "Allow all read-only commands" }, { id: "ignore", label: "Ignore", effect: "Ignore all items" }],
  }],
};
const regularInbox = scenario === "decision-card" || scenario === "kept"
  ? { ...inboxAll, permissions: [], decisions: inboxAll.decisions.filter((d) => d.id === (scenario === "kept" ? "d-7" : "d-426")), noVerdict: [], toApprove: [] }
  : inboxAll;
const inbox = scenario === "missing" ? missingInbox : regularInbox;
// The scenario "failed": two failed requests (an agent failure and a GitHub failure); Clear removes one.
let failedRows = scenario === "failed" ? [
  failedRow(REPO, "req-0001-aaaa", "The login button is grey in dark mode", "The agent stopped: provider quota exhausted", "agent"),
  failedRow(REPO, "req-0002-bbbb", "Export fails with a timeout on big boards", "HTTP 422: Label does not exist", "github"),
] : scenario === "preview" ? [
  requestRowSchema.parse({
    id: "req-prev-0001", repo: REPO, text: "The login button is grey in dark mode", startedAt: ago(3 * minute), agentId: "agent-prev-0001",
    status: "preview", archived: false, number: null, url: null, title: "Login button is grey in dark mode", state: "Triage",
    draft: { type: "Bug", title: "Login button is grey in dark mode", body: "### What happened\nThe login button renders grey instead of accent blue in dark mode.\n\n### Expected\nUses the accent token.", labels: ["Priority:P2", "Area:Board"], state: "Triage" },
    issueType: null, githubState: null, similar: [], error: null, retry: null, updatedAt: ago(2 * minute),
  }),
] : scenario === "type-mismatch" ? [
  requestRowSchema.parse({
    id: "req-type-0001", repo: REPO, text: "Add keyboard shortcut to jump to Requests", startedAt: ago(5 * minute), agentId: "agent-type-0001",
    status: "filed", archived: false, number: 108, url: `https://github.com/${REPO}/issues/108`, title: "Add keyboard shortcut to jump to Requests", state: "Triage",
    draft: null, issueType: null, typeDiscrepancy: { requested: "Feature", observed: null }, githubState: "open", similar: [], error: null, retry: null, updatedAt: ago(4 * minute),
  }),
] : [];
const poolPause = scenario === "pool-pause-no-quota"
  ? { id: "p1", kind: "pause" as const, provider: "agy:gemini", at: ago(minute), by: "engine", reason: "quota: session limit" }
  : null;
const quotaPauses = scenario === "provider-countdown" ? [
  { id: "quota-claude", kind: "pause" as const, provider: "claude", at: ago(minute), by: "engine", reason: "quota: session limit", until: providers[0].quota.windows[0].resetsAt },
  { id: "quota-agy", kind: "pause" as const, provider: "agy:gemini", at: ago(minute), by: "engine", reason: "quota: session limit", until: providers[1].quota.windows[0].resetsAt },
] : [];
const shownProviders = providers.filter(({ name }) => {
  if (scenario === "providers-none") return false;
  if (noProfile) return name === "claude";
  return !top3 || name !== "codebuddy";
}).map((provider) => {
  if (poolPause && provider.name === "agy") return { ...provider, quota: null, pause: poolPause };
  const windows = provider.quota.windows.map((window) => {
    if (!quotaPauses.some((pause) => pause.until === window.resetsAt)) return window;
    return { ...window, usedPercent: 93, blocked: true, history: samples([77, 79, 86, 93]) };
  });
  if (top3) {
    return {
      ...provider,
      targets: [provider.name === "agy" ? "agy:gemini" : provider.name],
      quota: { ...provider.quota, windows: windows.filter((window) => window.pool !== "flash") },
    };
  }
  if (noProfile) return { ...provider, targets: ["claude"] };
  return { ...provider, quota: { ...provider.quota, windows } };
});
const apmEvents = {
  // Live updates on, as with a webhook listener.
  "apm.board.changes": { version: 0, live: true, repo: null, events: [] },
  "apm.requests": { requests: failedRows },
  "apm.engine.status": engineStatusSchema.parse({
    repo: REPO, at: ago(0), host: { checkout: "/src/widgets", running: true, lastTick: Date.now() - 12_000, error: null }, error: null,
    panel: {
      health: { host: "mira", lastTick: ago(12_000), durationMs: 900, error: null, intervalSeconds: 30 }, stale: false,
      nonBlocking: { enabled: true, waitMinutes: 15, updatedAt: ago(10 * minute), updatedBy: "maintainer", source: "runtime" },
      supervisor: { id: "o1", host: "mira", since: ago(3600_000), seen: ago(minute), agentId: "agent-o", online: true, provider: "claude", providerReason: "balancer: claude: 62% headroom, load 1", quiet: { until: new Date(Date.now() + 2 * 3600_000).toISOString(), reason: "exhausted", provider: "claude" }, ...(scenario === "norights" ? { needsAuthorization: true } : {}), ...(scenario === "bind-claim" ? { claim: { agentId: "agent-c", bound: false } } : {}) },
      ...(scenario === "bind-claim" ? { supervisorMode: "autopilot" } : {}),
      preflight: { at: ago(minute), failed: [] }, profile: { name: noProfile ? null : activeProfile, overrides: 0 },
      providers: shownProviders,
      capacity: [{ role: "implementer", active: 1, max: 2 }, { role: "verifier", active: 1, max: 1 }, { role: "reviewer", active: 0, max: 2 }], attention: 1, queue: 0, narrative: { at: ago(4 * minute), by: "supervisor:ab", now: "#98 is being implemented; #101 waits for its verifier", stuck: "nothing is stuck", needs: "nothing", watch: null },
      outbox: [
        { at: ago(4 * minute), by: "supervisor:ab", now: "#98 is being implemented; #101 waits for its verifier", stuck: "nothing is stuck", needs: "nothing", watch: null },
        { at: ago(52 * minute), by: "supervisor:ab", now: "#98 started on the shared parser", stuck: "#87 used all its turns", needs: "answer the retry or hold card for #87", watch: null },
      ],
      watch: { at: null, digest: null, facts: [{ key: "idle:issue-87", kind: "idle", issue: 87, pr: null, text: "#87 has been Working for 3 h with nothing running on it", since: ago(3 * 60 * minute) }] }, models: [],
    },
    pauses: [], overrides: [], openDecisions: 0, counts: { runs: 3, waits: inboxItems(inbox).length },
  }),
  "apm.inbox": inbox,
  // The machine feed (Toolbar › Machine): one machine decision and one actionable health item, so the badge shows 2.
  "apm.machine": machineFixture(REPO, activeProfile),
  // The sidebar's states: loading sends nothing, quiet has only zeros, error has a failed engine.
  "apm.sidebar": scenario === "loading" ? undefined : scenario === "quiet"
    ? { repos: 1, engine: { running: 1, stopped: 0, error: 0 }, supervisor: { idle: 1, copilot: 0, autopilot: 0, offline: 0 }, needsYou: 0, inFlight: 0, byRepo: [{ repo: REPO, needsYou: 0, inFlight: 0 }], running: 0, todayOpened: 0, todayMerged: 0, errors: [] }
    : { repos: 2, engine: scenario === "error" ? { running: 1, stopped: 0, error: 1 } : { running: 2, stopped: 0, error: 0 }, supervisor: scenario === "error" ? { idle: 0, copilot: 0, autopilot: 1, offline: 1 } : { idle: 0, copilot: 0, autopilot: 2, offline: 0 }, needsYou: 5, inFlight: 3, byRepo: [{ repo: REPO, needsYou: 3, inFlight: 2 }, { repo: REPO2, needsYou: 2, inFlight: 1 }], running: 4, todayOpened: 12, todayMerged: 23, errors: [] },
  "apm.runs": runsFeedSchema.parse({
    repo: REPO, error: null, runsTotal: 3, runsMore: 0, runsCursor: null,
    queued: [
      ...followUpQueued,
      { role: "implementer", phase: "revise", issue: 43, pr: null, attempt: 1, at: ago(4 * minute), reasons: ["capacity: 2 of 2 implementer slots busy"], selfClearing: false },
      { role: "verifier", phase: null, issue: null, pr: 66, attempt: 1, at: ago(2 * minute), reasons: ["verifier not started: claude paused (quota)"], selfClearing: true },
      { role: "implementer", phase: "revise", issue: 530, pr: 53, attempt: 1, at: ago(3 * minute), reasons: ["capacity: 2 of 2 implementer slots busy"], reasonFacts: [{ kind: "capacity", role: "implementer", busy: 2, cap: 2, provider: null, window: null, percent: null, threshold: null, resetsAt: null, by: null }], selfClearing: false },
      { role: "implementer", phase: "ci-fix", issue: 686, pr: 687, attempt: 1, at: ago(2 * minute), reasons: ["capacity: 2 of 2 implementer slots busy"], reasonFacts: [{ kind: "capacity", role: "implementer", busy: 2, cap: 2, provider: null, window: null, percent: null, threshold: null, resetsAt: null, by: null }], selfClearing: false },
    ],
    runs: [...followUpRun, {
      run: "r1", role: "implementer", phase: "implement", ref: { issue: 70, pr: null }, state: "running", attempt: 1, provider: "claude", model: "sonnet", startedBy: { kind: "engine" },
      times: { admitted: ago(5 * minute), updated: ago(5_000) }, note: null, agentId: "a1", title: "Board: show merge queue rows", slot: true, result: null, delivery: null, routed: null,
    }, {
      run: "r4", role: "planner", phase: "plan", ref: { issue: 74, pr: null }, state: "running", attempt: 1, provider: "claude", model: "sonnet", startedBy: { kind: "engine" },
      times: { admitted: ago(minute), updated: ago(4_000) }, agentId: null, title: "Board: group tasks by owner",
    }, {
      run: "r2", role: "verifier", phase: "verify", ref: { issue: 68, pr: 65 }, state: "running", attempt: 1, provider: "claude", model: "sonnet", startedBy: { kind: "engine" },
      times: { admitted: ago(2 * minute), updated: ago(4_000) }, note: null, agentId: "a2", title: "Board: show merge queue rows", slot: true, result: null, delivery: null, routed: null,
    }, {
      run: "r3", role: "implementer", phase: "implement", ref: { issue: 71, pr: null }, state: "waiting", attempt: 1, provider: "claude", model: "opus", startedBy: { kind: "engine" },
      times: { admitted: ago(25 * minute), updated: ago(9_000) }, note: "permission: git fetch", agentId: "a3", title: "Docs: clarify reviewer access", slot: false, result: null, delivery: null, denials: [{ shape: "git fetch", rule: "policy:read-only/no-git" }], routed: null,
      userWaitSuspended: { at: ago(5 * minute), since: ago(20 * minute), reason: "permission", thresholdMinutes: 15, pendingResume: null },
    }],
  }),
  // One paused piece of work (the Blocked card 47): its card shows who paused it and why, with Resume.
  "apm.runtime": runtimeFeedSchema.parse({ repo: REPO, entries: [
    ...(poolPause ? [poolPause] : []),
    ...quotaPauses,
    ...(noProfile ? [{ id: "defaults-pause", kind: "pause", provider: "claude", at: ago(minute), by: "maintainer", reason: "maintenance" }] : []),
    ...(scenario === "providers-top3-paused-pool" ? [{ id: "dropped-pool", kind: "pause", provider: "agy:claude-gpt", at: ago(minute), by: "maintainer", reason: "maintenance" }] : []),
    { id: "h1", kind: "hold", at: ago(2 * 3600_000), by: "maintainer", reason: "release freeze", issue: 47, paused: true },
    { id: "h2", kind: "hold", at: ago(40 * minute), by: "supervisor", reason: "stall hold (decision d-245) held until pr-merged #951", pr: 930, title: "Board: show held PRs in their own section", decision: "d-245", release: { signal: "pr-merged", target: 951, since: ago(40 * minute) } },
  ], error: null }),
  "apm.epic.park": { issue: 40, parked: true, changed: true },
  "apm.work.pause": { ok: true, message: "pause recorded; the engine stops its runs at its next tick" },
  "apm.work.resume": { ok: true, message: "resume recorded" },
  "apm.work.close": { ok: true, message: "close recorded" },
  "apm.work.handback.check": {
    engine: true, ok: false, agent: null, refused: [], missing: ["screenshots: Before and After screenshots of the views the change affects"], state: { problems: [], issue: 930, pr: 931 },
    actions: ["set PendingReview on #930 and PR #931"], suggestions: [{ option: "agent-a1", agentId: "a1", title: "Fix held PR section" }],
  },
  "apm.work.handback": { ok: true, message: "recorded; the engine does this at its next tick" },
} as Record<string, unknown>;
// Scenario "quiet-noend": the quiet period has no known end, so the Quiet row names the provider, the reason, and the unknown end.
const quietPanel = (apmEvents["apm.engine.status"] as { panel?: { supervisor?: Record<string, unknown> } }).panel;
if (scenario === "quiet-noend" && quietPanel?.supervisor) quietPanel.supervisor = { ...quietPanel.supervisor, quiet: { until: null, reason: "exhausted", provider: "claude" } };
// Scenario "recovery-probe": the only allowed provider is held by a quota recovery probe while a run is active, and the supervisor is quiet
// for the check. "recovery-probe-legacy" sends only the detail text of an older engine, with no probe fact.
if (scenario === "recovery-probe" || scenario === "recovery-probe-legacy") {
  const status = apmEvents["apm.engine.status"] as { panel: { supervisor: Record<string, unknown>; providers: Record<string, unknown>[] } | null };
  const claude = providers.find(({ name }) => name === "claude")!;
  const gate = { available: false, kind: scenario === "recovery-probe" ? "probe" : "threshold", detail: "waiting for the quota recovery probe", pausePercent: null, resetsAt: null };
  const probe = { provider: "claude", run: "r1", issue: 98, role: "implementer", awaiting: "permission", usage: "below" };
  if (status.panel) {
    status.panel.providers = [{ ...claude, status: scenario === "recovery-probe" ? { ...gate, probe } : gate }];
    status.panel.supervisor = { ...status.panel.supervisor, quiet: { until: null, reason: "exhausted", provider: "claude", ...(scenario === "recovery-probe" ? { cause: "probe", probe } : null) } };
  }
}
// The stale-supervisor banner: two briefs wait with the oldest 45 minutes old, and health.error names the brief error.
if (scenario === "supervisor-stale") {
  const status = apmEvents["apm.engine.status"] as { panel: { supervisor: Record<string, unknown>; health: Record<string, unknown> } | null };
  if (status.panel) {
    const supervisor = { ...(status.panel.supervisor as Record<string, unknown>) };
    delete supervisor.quiet;
    supervisor.stale = { pending: 2, oldestAt: ago(45 * minute), lastDeliveredAt: null };
    status.panel.supervisor = supervisor;
    status.panel.health = { ...(status.panel.health as Record<string, unknown>), error: "supervisor brief b1: connection reset (try 2 of 5)" };
  }
}
// The scenario "autopilot": the supervisor runs in autopilot. The classifier derives Pending (d-8), Out of scope (the
// question), Escalated (d-11, q-note) and Failed (d-10, from `byKey`); two rows were handled in the last 10 minutes.
const autopilotInbox = {
  byKey: {
    "d:d-10": { state: "failed", note: "answer refused: the run already ended", at: ago(2 * minute) },
    // A PR the supervisor skipped (`--skip-approval`) and a PR whose approval a gate refused. A base without noteMsg shows the plain note.
    "pr:51:abc5100": { state: "escalated", note: "The supervisor did not approve: the verifier proof is stale. Review this PR.", noteMsg: { key: "kit.forYou.supervisor.skipped", vars: { reason: "the verifier proof is stale" } }, at: ago(4 * minute) },
    "pr:73:abc7300": { state: "failed", note: "The verifier proof is stale. Review this PR or wait for a new verifier run.", noteMsg: { key: "kit.forYou.supervisor.approveFailed.verifier-proof" }, details: "PR #73 at abc7300 failed verifier proof (recorded=false, verdict=pass, live=false, newer=true)", at: ago(2 * minute) },
  },
  handled: [
    { key: "p:r9:q-ok", kind: "permission", category: "approval", title: "implementer asks to run git fetch origin", summary: "Allowed once: read-only command", ref: { issue: 705, pr: null }, pr: null, head: null, at: ago(3 * minute), supervisorStatus: { state: "handled", note: "read-only command", at: ago(3 * minute) } },
    { key: "d:d-5", kind: "decision", category: "run", title: "Stalled · Fix flaky parser test", summary: "retried on claude", ref: { issue: 70, pr: null }, pr: null, head: null, at: ago(6 * minute), supervisorStatus: { state: "handled", note: "retried the run", at: ago(6 * minute) } },
    // The real shape of a handled decision: the summary is "<option label>: <note>" and the status holds the same note.
    { key: "d:d-14", kind: "decision", category: "question", title: "Which branch should the fix target?", summary: "Park it: the change waits for the release", ref: { issue: 71, pr: null }, pr: null, head: null, at: ago(8 * minute), supervisorStatus: { state: "handled", note: "the change waits for the release", at: ago(8 * minute) } },
  ],
};
// The For you model (`apm.for-you`): the shared classifier over the fixture PRs, the inbox and the runs, with the PR
// input that server/for-you.ts `forYouPr` builds. A merge-column PR is approved (the server reads that from GitHub).
// The engine records come from the Paseo agents, which the screenshots do not have.
const forYouEvent = () => {
  const listed = scenario === "empty" ? [] : (out[boardPrs.name] as { prs: { column: string }[] }).prs;
  const prs = listed.map((raw) => {
    const p = prSchema.parse({ ...raw, approved: raw.column === "merge" });
    const states = p.state ? [p.state] : [];
    return {
      repo: p.repo, pr: p.number, title: p.title, headSha: p.headSha, isDraft: p.draft, states, blocked: p.blocked, manual: p.manual,
      // A --ref build can use a base that predates boardPrManaged.
      managed: placement.boardPrManaged?.({ ...p, states }) ?? (!p.manual && (states.length > 0 || p.issues.length > 0)),
      checks: p.checks, conflicting: p.conflicting,
      verdict: p.verdict, approved: p.approved, changesRequested: p.changes, issues: p.issues, updatedAt: p.updatedAt,
    };
  });
  const box = apmEvents["apm.inbox"] as typeof inbox;
  const runs = apmEvents["apm.runs"] as { runs: unknown[]; queued?: unknown[] };
  const forYou = classifyForYou({
    prs, decisions: box.decisions, permissions: box.permissions, noVerdict: box.noVerdict, mergeQueue: box.mergeQueue,
    runs: runs.runs, queued: runs.queued ?? [], bindings: new Map(), reviews: new Map(),
    ...(scenario === "autopilot" ? { supervisorMode: "autopilot", supervisorInbox: autopilotInbox } : {}),
    followUps: followUpRows, excludeMachineDecisions: true, // as server/for-you.ts; a --ref build that predates the flag ignores it
  } as Parameters<typeof classifyForYou>[0]);
  return { repo: REPO, forYou: { ...forYou, followUps: followUpRows }, error: null };
};
const initialForYou = forYouEvent();
apmEvents["apm.for-you"] = initialForYou;
if (scenario === "repos") {
  const { forYou } = initialForYou;
  const needsYou = forYou.needsYou.total;
  const inFlight = forYou.inFlight.length + forYou.inFlightIssues.length;
  apmEvents["apm.sidebar"] = {
    ...apmEvents["apm.sidebar"] as object,
    needsYou: needsYou + 2, inFlight: inFlight + 1,
    byRepo: [{ repo: REPO, needsYou, inFlight }, { repo: REPO2, needsYou: 2, inFlight: 1 }],
  };
}
// The autopilot scenario has one repository: its sidebar and byRepo carry the counted total of the For you model, so
// the sidebar and the heading agree (a pending or handled card adds nothing).
if (scenario === "autopilot") {
  const { forYou } = initialForYou;
  const needsYou = forYou.needsYou.total;
  const inFlight = forYou.inFlight.length + forYou.inFlightIssues.length;
  apmEvents["apm.sidebar"] = {
    ...apmEvents["apm.sidebar"] as object,
    repos: 1, engine: { running: 1, stopped: 0, error: 0 }, supervisor: { idle: 0, copilot: 0, autopilot: 1, offline: 0 },
    needsYou, inFlight, byRepo: [{ repo: REPO, needsYou, inFlight }],
  };
}
// The on-demand Runs sections (client/useRunsPaging.ts): the attention page holds the live feed's waiting run, and
// the history pages the ended runs the live feed no longer carries. The first page reads with no `before`; a page
// with a `before` reads older than it, and an unknown one restarts at the first page.
const endedRows = [{
  run: "r4", role: "verifier", phase: "verify", ref: { issue: 60, pr: 61 }, state: "published", attempt: 1, provider: "claude", model: "sonnet", startedBy: { kind: "engine" },
  times: { admitted: ago(3 * 3600_000), started: ago(3 * 3600_000), updated: ago(2 * 3600_000) }, note: null, agentId: "a4", title: "Board: keep the card moved after Approve", slot: false, result: null, delivery: null, routed: null,
}, {
  run: "r5", role: "implementer", phase: "implement", ref: { issue: 72, pr: null }, state: "recorded", attempt: 2, provider: "claude", model: "sonnet", startedBy: { kind: "engine" },
  times: { admitted: ago(5 * 3600_000), started: ago(5 * 3600_000), updated: ago(4 * 3600_000) }, note: null, agentId: "a5", title: "Docs: clarify reviewer access", slot: false, result: { status: "pass", summary: null }, delivery: { source: "comment", lastError: null, publishError: null }, routed: null,
}, {
  run: "r6", role: "verifier", phase: "verify", ref: { issue: 60, pr: 61 }, state: "failed", attempt: 1, provider: "claude", model: "sonnet", startedBy: { kind: "engine" },
  times: { admitted: ago(6 * 3600_000), started: ago(6 * 3600_000), updated: ago(6 * 3600_000) }, note: null, agentId: "a6", title: "Board: keep the card moved after Approve", slot: false, result: { status: "fail", summary: null }, delivery: null, routed: { at: ago(6 * 3600_000) },
}];
const historyPage = (before: string | undefined) => {
  if (!before) return { runs: endedRows.slice(0, 2), more: endedRows.length - 2, cursor: endedRows[1].run };
  const at = endedRows.findIndex((r) => r.run === before);
  if (at === -1) return { runs: endedRows.slice(0, 2), more: endedRows.length - 2, cursor: endedRows[1].run, restarted: true };
  return { runs: endedRows.slice(at + 1, at + 3), more: Math.max(0, endedRows.length - at - 3), cursor: endedRows[at + 2]?.run ?? null };
};
// The run sheet's read of one run (the call a row's press makes).
out["apm.run.get"] = {
  run: { run: "r1" },
  events: [
    { at: ago(5 * minute), kind: "run", to: "queued" },
    { at: ago(5 * minute - 4_000), kind: "run", from: "queued", to: "starting" },
    { at: ago(5 * minute - 9_000), kind: "run", from: "starting", to: "running" },
  ],
};
// The task brief's read of one item (the call the run sheet makes): four rounds' worth in two, with a review fail, a verify
// fail, a quota wait, a permission wait and a merge. The pressed run, r1, is its newest implement run.
const bt = (min: number) => ago((200 - min) * minute);
const briefRun = (run: string, role: string, min: number, over: object = {}) => ({
  kind: "run", at: bt(min), sinceMs: null, round: 1, issue: 70, run, role, station: null, provider: "claude", model: "sonnet", attempt: 1, pr: null,
  queued: bt(min), started: bt(min), ended: null, reported: null, status: null, findings: null, head: null, note: null, quotaWaits: [], permissionWaits: [], ...over,
});
out["apm.line.brief"] = lineBriefSchema.parse({
  issue: 70,
  entries: [
    briefRun("p1", "planner", 0, { status: "planned" }),
    briefRun("i1", "implementer", 12, { sinceMs: 12 * minute, status: "awaiting-approval", pr: 71, head: "a1b2c3d4e5f6" }),
    briefRun("rv1", "reviewer", 40, { sinceMs: 28 * minute, status: "reviewed", findings: 3, pr: 71 }),
    briefRun("i2", "implementer", 55, { round: 2, sinceMs: 15 * minute, pr: 71, quotaWaits: [{ from: bt(55), to: bt(85), pool: "claude", ms: 30 * minute }] }),
    briefRun("v1", "verifier", 110, { round: 2, sinceMs: 25 * minute, status: "fail", pr: 71, permissionWaits: [{ from: bt(112), to: bt(118), request: "q1", subject: "gh pr checks", decision: "allow", answer: null, by: "maintainer", waitMs: 6 * minute }] }),
    briefRun("r1", "implementer", 140, { round: 3, sinceMs: 30 * minute, pr: 71 }),
    briefRun("v2", "verifier", 170, { round: 3, sinceMs: 30 * minute, status: "pass", pr: 71 }),
    { kind: "approval", at: bt(180), sinceMs: 10 * minute, round: 3, issue: 70, pr: 71, by: "octocat", role: "human", outcome: "approved", text: "human approved PR 71" },
    { kind: "approval", at: bt(185), sinceMs: 5 * minute, round: 3, issue: 70, pr: 71, by: "frees0u1", role: "supervisor", outcome: "approved", text: "supervisor approved PR 71" },
    { kind: "merge", at: bt(195), sinceMs: 25 * minute, round: 3, issue: 70, text: "PR 71 merged", pr: 71 },
  ],
  durations: { rounds: [], maintainerWait: { totalMs: 15 * minute, spans: [{ why: "pass", from: bt(175), to: bt(190), ms: 15 * minute }] } },
  range: { from: "2026-12-10", to: "2026-12-18" }, truncated: false,
});
// The local PR preview (the method name is a string, so a --ref run builds against a base without it).
out["apm.prs.preview"] = {
  repo: REPO,
  preview: { at: new Date(Date.now() - 4 * 60_000).toISOString(), prs: [
    { number: 51, title: "Board: keep the card moved after Approve", url: `https://github.com/${REPO}/pull/51` },
    { number: 52, title: "Design: Reviews board layout", url: `https://github.com/${REPO}/pull/52` },
  ] },
};
// The local issue preview: the happy path's cards from the engine's snapshot, without blocker text (same string-name rule).
{
  const full = out[boardIssues.name] as { issues: Record<string, unknown>[]; states: string[]; repoStates: Record<string, string[]>; blocked: string; blockedLabels: string[] };
  out["apm.issues.preview"] = {
    repo: REPO,
    preview: {
      at: new Date(Date.now() - 4 * 60_000).toISOString(),
      issues: full.issues.map((i) => ({ ...i, blocker: null, context: null, unblockTo: null, breakdown: null, epic: null })),
      states: full.states, repoStates: full.repoStates, blocked: full.blocked, blockedLabels: full.blockedLabels,
    },
  };
}
out[webhookStatus.name] = { listening: true, address: "0.0.0.0:7842", error: null, lastDelivery: Date.now() - 20_000, lastRejected: null, repos: [{ repo: REPO, lastDelivery: Date.now() - 20_000, lastEvent: "pull_request" }], recent: [] };

// A Docs file reads as a short document with a heading, a list, a table and code, whatever its path.
const docText = (path: string) => [
  `# ${path}`, "", "The board reads this file from the checkout on this host. It is **read only**.", "",
  "## What it covers", "", "- Tracked Markdown files, listed by folder", "- One file at a time, rendered as `Markdown`", "- Light and dark themes", "",
  "| State | Meaning |", "| --- | --- |", "| Ready | An agent can pick the issue up |", "| Working | An agent is on it |", "",
  "```", "npm run screenshots -- --views docs", "```", "",
  ...["Layout", "Themes", "Keeping the place"].flatMap((h) => [
    `## ${h}`, "", "The board keeps one view on the screen at a time. A long file scrolls inside its own view, and the rest of the screen stays where it is.", "",
    "- The list opens at the place where it was left", "- Each file opens at its top", "",
  ]),
].join("\n");

// Supervisor today (`apm.supervisor.summary`, a string name for the same reason). supervisor-empty: a quiet day with no defect (the
// popup's empty line). supervisor-error: the first read fails, Retry recovers.
const defect = (issue: number, title: string, hours: number) => ({ issue, title, at: ago(hours * 60 * minute) });
// The day names the report-day start it counted from (`since`), as the CLI does, and its swaps and defects move with the zone.
const supervisorToday = () => {
  const start = zoneDayStart();
  const since = new Date(start).toISOString();
  if (scenario === "supervisor-empty") return { since, swaps: 0, permissions: { approved: 0, escalated: 0 }, code: { approved: 0, escalated: 0 }, defects: [] };
  const defects = [defect(1561, "Engine: a refused push leaves the run waiting with no card", 6), defect(1563, "Kit: supervisor answers a card it should escalate", 2)];
  return { since, swaps: countFrom(SWAP_AGES, start), permissions: { approved: 41, escalated: 4 }, code: { approved: 6, escalated: 2 }, defects: defects.filter((d) => Date.parse(d.at) >= start) };
};
const supervisorSummaryNow = () => ({ status: "ok", computedAt: new Date().toISOString(), day: supervisorToday() });
out["apm.supervisor.summary"] = supervisorSummaryNow();
let supervisorReads = 0;

// One image of the PR body (`apm.pr.image`; a string name, so a --ref run still builds against a base without the RPC). The bytes are
// drawn in the page on a canvas: no file and no network. Image 3 is refused with `access`, so the screenshots show the error state.
const IMAGE_SIZES = [[960, 600], [960, 600], [0, 0], [0, 0], [1400, 520]] as const;
function imageAnswer(index: number): unknown {
  if (index === 3) return { ok: false, reason: "access" };
  const [w, h] = IMAGE_SIZES[index] ?? [960, 600];
  const canvas = (globalThis as { document?: { createElement(t: "canvas"): { width: number; height: number; getContext(t: "2d"): Record<string, unknown> | null; toDataURL(t: string): string } } }).document?.createElement("canvas");
  const ctx = canvas?.getContext("2d") as (Record<string, unknown> & { fillRect(...a: number[]): void; fillText(t: string, x: number, y: number): void }) | null | undefined;
  if (!canvas || !ctx) return { ok: false, reason: "failed" };
  canvas.width = w; canvas.height = h;
  const hues = [210, 140, 0, 0, 30];
  ctx.fillStyle = `hsl(${hues[index] ?? 210} 45% 88%)`; ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = `hsl(${hues[index] ?? 210} 45% 62%)`; ctx.fillRect(40, 40, w - 80, 70);
  for (let row = 0; row < 4; row++) { ctx.fillStyle = `hsl(${hues[index] ?? 210} 30% ${72 + row * 4}%)`; ctx.fillRect(40, 150 + row * 90, w - 80, 64); }
  ctx.fillStyle = "#1f2933"; ctx.font = "28px sans-serif"; ctx.fillText(`Fixture image ${index + 1} (${w} × ${h})`, 56, 86);
  return { ok: true, mimeType: "image/png", data: canvas.toDataURL("image/png").replace(/^data:[^,]*,/, "") };
}

export const fixtureFor = (method: string, input?: unknown): unknown => {
  if (method === "apm.pr.image") return imageAnswer(Number((input as { index?: number } | undefined)?.index ?? 0));
  // The method name is a string, so a --ref run still builds against a base that has no apm.eva.
  if (method === "apm.eva") return evaAnswer(scenario, input as Parameters<typeof evaAnswer>[1]);
  if (method === agentStats.name && !(input as { pr?: number } | undefined)?.pr && scenario !== "kept" && scenario !== "pr-agents-stale") return statsAnswer(scenario, statsFixture(scenario), input as Parameters<typeof statsAnswer>[2]);
  if (method === "apm.supervisor.summary" && scenario === "supervisor-error" && supervisorReads++ === 0) throw new Error("apm-flow supervisor summary exited 1");
  if (method === "apm.supervisor.summary" && scenario !== "loading" && scenario !== "kept") return supervisorSummaryNow();
  // The first page has two rows. The last page has one older row without diff facts or tags.
  if (method === "apm.merged.page") return { rows: mergeQueue.merged.slice(2), more: false };
  // Docs states: no checkout on this host, and a checkout with no tracked Markdown file.
  if (method === "apm.docs.list" && scenario === "docs-nocheckout") return { status: "no-checkout" };
  if (method === "apm.docs.list" && scenario === "docs-empty") return { status: "ok", files: [] };
  if (method === "apm.follow-up.reports") return { reports: followUpStored.find((f) => f.id === (input as { id?: string } | undefined)?.id)?.reports ?? [] };
  if (method === "apm.docs.read") { const path = String((input as { path?: string } | undefined)?.path ?? ""); return { path, text: docText(path) }; }
  // The on-demand Runs sections read one page at a time: attention from the live feed's waiting runs, history from
  // the ended rows. The names stay strings (as `apm.supervisor.summary` above does): a --ref run bundles the base's
  // contracts, which may not export these RPCs yet.
  if (method === "apm.attention.page") {
    const live = (apmEvents["apm.runs"] as { runs: { run: string; state: string }[] } | undefined)?.runs ?? [];
    const waiting = live.filter((r) => r.state === "waiting");
    return { runs: waiting, more: 0, cursor: waiting.at(-1)?.run ?? null };
  }
  if (method === "apm.runs.page") return historyPage((input as { before?: string } | undefined)?.before);
  // A threshold save on the Machine page fails, so the back shows its failed state (docs/design.md 14.5).
  if (method === "apm.machine.quota.set") throw new Error("settings.yml is locked by another apm-flow; try again");
  if (!(method in out)) throw new Error(`No screenshot fixture for ${method}`);
  if ((scenario === "loading" || scenario === "kept") && (board(method) || (scenario === "kept" && keptMethods.has(method)))) return new Promise(() => {});
  if (scenario === "error" && board(method)) throw new Error("GitHub returned 502");
  if (scenario === "empty" && method === boardIssues.name) return { ...(out[method] as object), issues: [] };
  if (scenario === "empty" && method === boardPrs.name) return { ...(out[method] as object), prs: [] };
  if (scenario === "empty" && method === "apm.issues.preview") return { repo: REPO, preview: null };
  // issues-slow: only the full issue list answers late, so the local preview shows first; issues-error: it fails, the preview stays.
  if (scenario === "issues-slow" && method === boardIssues.name) return new Promise((resolve) => setTimeout(() => resolve(out[method]), LOGIN_DELAY_MS));
  if (scenario === "issues-error" && method === boardIssues.name) throw new Error("GitHub returned 502");
  if (scenario === "prs-slow" && method === boardPrs.name) return new Promise((resolve) => setTimeout(() => resolve(out[method]), LOGIN_DELAY_MS));
  if (scenario === "prs-error" && (method === boardPrs.name || method === whoami.name)) throw new Error("GitHub returned 502");
  if (scenario === "login" && method === whoami.name) return new Promise(() => {});
  if (scenario === "login-slow" && method === whoami.name) return new Promise((resolve) => setTimeout(() => resolve(out[method]), LOGIN_DELAY_MS));
  if (scenario === "signedout" && method === whoami.name) return { user: null, error: null };
  // GitHub group states: several accounts, a saved account that is signed out, no account, no gh.
  if (method === GH_ACCOUNTS) {
    const base = { json: true, missing: false, error: null };
    if (scenario === "gh-several" || scenario === "gh-stale") return { ...base, accounts: [{ login: "maintainer", active: true }, { login: "maintainer-work", active: false }] };
    if (scenario === "gh-signedout") return { ...base, accounts: [] };
    if (scenario === "gh-missing") return { ...base, accounts: [], missing: true };
  }
  if (scenario === "gh-signedout" && method === whoami.name) return { user: null, error: null };
  return out[method];
};
// What a subscription pushes once on subscribing; undefined for the ones the screenshots leave quiet.
export const eventFor = (name: string): unknown => apmEvents[name];

// Calls that change what the board shows. A moved card stays in its new state and answering a decision drops it from the inbox,
// so a frame sequence of the interaction shows the real result. Method names are strings, not imports, so --ref runs still build
// against a base whose contracts lack one. Returns the answer and the subscription events to push (name, payload).
// The data is replaced, never edited in place: the client holds the old objects, so only a refetch or a pushed event can show the change.
export const ACTS = new Set(["apm.issue.move", "apm.decide", "apm.request.clear", "apm.request.set-type"]);
export function act(method: string, input: Record<string, unknown>): { result: unknown; push: [string, unknown][] } | null {
  if (method === "apm.issue.move") {
    const board = out[boardIssues.name] as { issues: { number: number; state: string }[] };
    const card = board.issues.find((i) => i.number === input.number);
    if (!card) return null;
    const moved = { ...card, state: String(input.to) };
    out[boardIssues.name] = { ...board, issues: board.issues.map((i) => (i === card ? moved : i)) };
    return { result: moved, push: [] };
  }
  if (method === "apm.request.clear") {
    failedRows = failedRows.filter((r) => r.id !== input.requestId);
    apmEvents["apm.requests"] = { requests: failedRows };
    return { result: { ok: true }, push: [["apm.requests", apmEvents["apm.requests"]]] };
  }
  if (method === "apm.request.set-type") {
    const target = failedRows.find((r) => r.id === input.requestId);
    if (!target || !target.number) return null;
    const requested = (target as { typeDiscrepancy?: { requested: string } | null }).typeDiscrepancy?.requested ?? null;
    failedRows = failedRows.map((r) => (r.id === input.requestId ? { ...r, issueType: requested, typeDiscrepancy: null } : r));
    apmEvents["apm.requests"] = { requests: failedRows };
    return { result: { number: target.number, issueType: requested, typeDiscrepancy: null }, push: [["apm.requests", apmEvents["apm.requests"]]] };
  }
  if (method === "apm.decide") {
    const inboxNow = apmEvents["apm.inbox"] as { decisions: { id: string }[] };
    const next = { ...inboxNow, decisions: inboxNow.decisions.filter((d) => d.id !== input.id) };
    apmEvents["apm.inbox"] = next;
    // The For you model is classified again without the answered decision, as the server pushes it after an engine change.
    apmEvents["apm.for-you"] = forYouEvent();
    return { result: { ok: true, message: "answered" }, push: [["apm.inbox", next], ["apm.for-you", apmEvents["apm.for-you"]]] };
  }
  return null;
}
