import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { DEFAULT_ASSET_BRANCH } from "./config-schema.mjs";
import { z } from "zod";
import { progressSchema } from "./progress.ts";
import { withHeartbeat } from "./heartbeat.ts";
import { withDelta } from "./feed-delta.ts";
import { AGENT_ROLES } from "./agents.ts";
import { sameName } from "./helpers.mjs";
import { WATCHED_EVENT_LIST } from "./webhook-events.mjs";
import { isoTimeSchema, lineAtSchema, lineBriefSchema } from "./agents-line.ts";
import { askDraftSchema, attentionPageSchema, configKeysSchema, configViewSchema, engineStatusSchema, forYouFeedSchema, handbackCheckResultSchema, inboxSchema, intakeDraftEditSchema, mergedPageSchema, narrativeSchema, notifyLogSchema, permissionViewSchema, runsFeedSchema, runsPageSchema, runtimeFeedSchema, sourceSchema, usageSampleSchema } from "./panel.ts";
import { permissionAnswerEntryShape, permissionEntryInput, permissionMatchShape, permissionMatchSchema, replayPreviewSchema } from "./permission-panel.ts";
import { daysNeedAt, followUpAddShape, followUpAtDays, followUpId, followUpTrial } from "./follow-up-panel.ts";
import { intakeSchema, submitSchema, labelSchema, MAX_IMAGES, requestIdPattern, requestImageSchema, requestRowSchema, typeDiscrepancySchema } from "./request.ts";
import { machineFeedSchema } from "./machine-rpc.ts";

export * from "./request.ts";
export * from "./stats.ts";
export * from "./panel.ts";
export * from "./settings-save-rpc.ts";
export * from "./preferences-rpc.ts";
export * from "./permission-panel.ts";
export * from "./follow-up-reports-rpc.ts";
export * from "./engine-chips.ts";
export * from "./cards.ts"; export * from "./waiting.ts"; export * from "./machine-rpc.ts"; export * from "./pr-image-rpc.ts";
// A blocker comment's first line must start with the marker, so a comment merely quoting it does not count.
export const markerRegex = (pattern: string) => new RegExp(`^(?:${pattern})`, "i");

// Comment posted when a card moves into the blocked state; its first line is the marker that finds it again.
// Markers follow the workflow kit's protocol (workflow/spec/states.md): `<!-- apm:blocked -->` from people,
// `<!-- apm:needs-user -->` from an agent that got stuck.
export const BLOCKED_TEMPLATE = "<!-- apm:blocked -->\n**Reason**\n\n{reason}\n\n**Needed**\n\n{needed}\n";
// The kit's default states, in catalog order (the board shows them in BOARD_ORDER).
export const DEFAULT_STATES = ["Backlog", "Triage", "Ready", "Working", "PendingDesign", "PendingReview", "Blocked"];

/* ---------- Tasks board: column order and the moves the state machine allows (workflow/spec/states.md) ---------- */

// The kit's states in board order: what agents pick up, what they work on, what waits on me, then the queues.
// Other state labels follow in config order.
export const BOARD_ORDER = ["Ready", "Working", "Blocked", "PendingReview", "Backlog", "Triage"];
// A design waiting on review is still the agent's work in progress: shown in Working, chipped Design.
const FOLDED: Record<string, string> = { PendingDesign: "Working" };
// The column a state shows in, given its repository's states (the fold needs that repository to have Working).
export const columnOf = (state: string, states: string[]) => (FOLDED[state] && states.includes(FOLDED[state]) ? FOLDED[state] : state);
// The board's columns for one repository's states, or for several repositories' (each folded by its own states).
export function boardColumns(...repos: string[][]): string[] {
  const cols = [...new Set(repos.flatMap((states) => states.map((s) => columnOf(s, states))))];
  const rank = (s: string) => (BOARD_ORDER.includes(s) ? BOARD_ORDER.indexOf(s) : BOARD_ORDER.length + cols.indexOf(s));
  return [...cols].sort((a, b) => rank(a) - rank(b));
}
// The issue card's chip in the Working column: what the agent is on.
export const issueStage = (state: string | null, states: string[]) =>
  state === null || columnOf(state, states) !== "Working" ? null : state === "PendingDesign" ? "Design" : state === "Working" ? "Coding" : null;

// Edges of the state diagram in states.md section 1, plus two steps from its table: any state to Blocked, and
// PendingReview to Triage (/reject). null is an open issue with no state, which enters the workflow like a new one.
// Only a repository with all of the kit's states is held to it: a workflow of its own (fewer or renamed states)
// would have cards it cannot move, so it moves freely, as do states outside the kit.
export const BOARD_TRANSITIONS: Record<string, string[]> = {
  "": ["Backlog", "Triage", "Ready"],
  Backlog: ["Ready"],
  Triage: ["Ready", "Backlog"],
  Ready: ["Working"],
  Working: ["PendingDesign", "PendingReview"],
  PendingDesign: ["Working"],
  PendingReview: ["Working", "Triage"],
  Blocked: ["Working", "Ready"],
};
const isKit = (s: string) => DEFAULT_STATES.includes(s);
// states: the issue's repository's state labels.
export function canMove(from: string | null, to: string, states: string[]): boolean {
  if (from === to) return false;
  if (!DEFAULT_STATES.every((s) => states.includes(s))) return true;
  if (!isKit(to) || (from !== null && !isKit(from))) return true;
  return to === "Blocked" || BOARD_TRANSITIONS[from ?? ""].includes(to);
}
// A Move onto a column: one the repository shows as a column of its own (not folded, e.g. another repository's
// PendingDesign column), allowed from the card's state. A PendingDesign card may move to Working, its own column
// (the design accepted, or feedback); a drop needs another column (dropTarget).
export const canMoveTo = (from: string | null, column: string, states: string[]) =>
  states.includes(column) && columnOf(column, states) === column && canMove(from, column, states);
export const dropTarget = (from: string | null, column: string, states: string[]) =>
  (from === null || columnOf(from, states) !== column) && canMoveTo(from, column, states);
// The server's check on the issue's fresh labels: null when the move may go ahead, else why not. An issue with two
// state labels is not checked: which one it is in is unclear, and the move repairs it to one.
export function moveRefusal(states: string[], labels: string[], to: string): string | null {
  const current = states.filter((s) => labels.includes(s));
  const from = current[0] ?? null;
  return current.length > 1 || from === to || canMove(from, to, states) ? null : `The workflow does not allow ${from ?? "No state"} → ${to}.`;
}
const blockedSchema = z
  .object({
    // The state label that means "waiting on me". The feature is off when it is not one of stateLabels.
    label: z.string().default("Blocked"),
    // Regex for the first line of the comment that explains a block; the newest match is shown on the card.
    markerPattern: z.string().default("<!-- apm:(blocked|needs-user)"),
    template: z.string().default(BLOCKED_TEMPLATE),
    // Where "Reply & unblock" moves the card; empty means the first state label that is not the blocked one.
    unblockTo: z.string().default("Ready"),
  })
  .superRefine((b, ctx) => {
    let re: RegExp;
    try {
      re = markerRegex(b.markerPattern);
    } catch {
      return ctx.addIssue({ code: "custom", path: ["markerPattern"], message: "Not a valid regular expression" });
    }
    if (!re.test(b.template.split("\n", 1)[0].trim())) ctx.addIssue({ code: "custom", path: ["template"], message: "The first line must match the marker pattern" });
    else if (!b.template.includes("{reason}") || !b.template.includes("{needed}")) ctx.addIssue({ code: "custom", path: ["template"], message: "Include {reason} and {needed}" });
  });

export const repoName = z.string().regex(/^[\w.-]+\/[\w.-]+$/, "Use owner/name");

// Repository names are case-insensitive on GitHub: keep the first spelling of each.
export const uniqRepos = (repos: string[]) => repos.filter((r, i) => repos.findIndex((x) => sameName(x, r)) === i);

// The legacy config file had a single `repo` at first; read it as `repos: [repo]`. `repos`, when present, wins.
export function upgradeConfig(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const { repo, ...rest } = raw as Record<string, unknown>;
  if (!("repos" in rest) && typeof repo === "string" && repo) rest.repos = [repo];
  return rest;
}

// Plugin-level settings only, stored by Paseo (host scope). Workflow rules live in each repository's .github/apm.yml.
// The base object keeps `.pick` working (zod 4 refuses it on an object with a refinement); the exported schema adds the
// cross-field check.
const settingsBase = z.object({
  // The boards merge every repository listed here; empty means not set up yet.
  repos: z.array(repoName).default([]).transform(uniqRepos),
  // Which logged-in gh account to act as; empty = the active one. GH_TOKEN/GITHUB_TOKEN in the environment are
  // always ignored, so a bot token inherited by the daemon is never used by accident.
  ghUser: z.string().default(""),
  ghPath: z.string().min(1, "Enter the gh command or its full path").default("gh"),
  // Set once the old ~/.config/apm/config.json was imported (or found absent); it is never read again.
  legacyImported: z.boolean().default(false),
  // New request (docs/design.md 6.9): the agent that drafts issues on this host, as a provider id and an optional
  // model id; empty provider = Automatic (the usable providers are ranked and tried in turn, server/intake-agent.ts), empty model =
  // the provider's default.
  requests: z.object({ provider: z.string().default(""), model: z.string().default("") }).prefault({}),
  // Agent statistics (docs/design.md 8.6): a checkout path per repository ("owner/name") that wins over the one found
  // from Paseo's workspaces. Not `stats`, which in a repository's config names stats.prices.
  statsCheckouts: z.record(z.string(), z.string()).default({}),
  // The sidebar entry (docs/board.md "Sidebar"): lite is the icon row alone and reads nothing; rich adds a row each for the
  // engine, Needs you, In flight, runs and merges today, totalled over every board repository.
  sidebar: z.enum(["lite", "rich"]).default("lite"),
  // GitHub webhooks (docs/board.md "Live updates"): a listener on this host that GitHub reaches through a reverse
  // proxy or tunnel you run. Off by default; the board then only polls. host 127.0.0.1 accepts local connections only;
  // use this machine's private network address or 0.0.0.0 when a proxy on another machine forwards to this one.
  webhook: z.object({
    enabled: z.boolean().default(false),
    host: z.string().trim().min(1, "Enter an address to listen on").default("127.0.0.1"),
    port: z.number().int("Use a whole number").min(1, "Use a port from 1 to 65535").max(65535, "Use a port from 1 to 65535").default(8787),
    path: z.string().trim().regex(/^\/\S*$/, "Start the path with /").default("/apm/webhook"),
    secret: z.string().trim().default(""),
    // The address GitHub posts to (the reverse proxy or tunnel in front of this listener); only used to build the
    // setup command in the settings panel, never by the listener.
    publicUrl: z.string().trim().refine((v) => v === "" || /^https?:\/\/\S+$/.test(v), "Use an http:// or https:// address, or leave it empty").default(""),
    // Push notifications for a PR ready for approval, a merge and an issue entering Blocked; off by default.
    notify: z.boolean().default(false),
  }).refine((w) => !w.enabled || w.secret.length > 0, { path: ["secret"], message: "Set a secret: GitHub signs each delivery with it" }).prefault({}),
  // The web board (docs/board.md "Web server"): an HTTP server in this process that gives the board data to a browser.
  // Off by default. host must be a private address unless allowPublic is true (server/web-board.ts).
  web: z.object({
    enabled: z.boolean().default(false),
    host: z.string().trim().min(1, "Enter an address to listen on").default("127.0.0.1"),
    port: z.number().int("Use a whole number").min(1, "Use a port from 1 to 65535").max(65535, "Use a port from 1 to 65535").default(8790),
    allowPublic: z.boolean().default(false),
  }).prefault({}),
});
export const settingsSchema = settingsBase.refine(
  (s) => !(s.web.enabled && s.webhook.enabled && s.web.port === s.webhook.port && sameName(s.web.host, s.webhook.host)),
  { path: ["web", "port"], message: "Use a port that the webhook does not use" },
);
export type Settings = z.infer<typeof settingsSchema>;
// The one-time import: the old file's repos and gh account fill empty settings; either way it is never read again.
export const importLegacy = (current: Settings, found: Pick<Settings, "repos" | "ghUser" | "ghPath"> | null): Settings =>
  ({ ...current, ...(found && !current.repos.length ? found : {}), legacyImported: true });
export const apmSettings = defineSettings({ id: "apm", scope: "host", version: 1, schema: settingsSchema });
// Board view choices, kept apart from the settings the Settings form edits (docs/design.md 7.1): saving one never
// conflicts with or resets the other. repo: the repository the Board shows ("" until one is chosen). A document saved
// with the old `collapsed` key still loads: the object drops the key it no longer knows.
export const viewSchema = z.object({ repo: z.string().default("") });
export const apmView = defineSettings({ id: "apm-view", scope: "host", version: 1, schema: viewSchema });

/* ---------- The APM status panel (docs/design.md section 9) ---------- */

const repoIn = z.object({ repo: z.string() });
const compactRepoIn = repoIn.extend({ compact: z.boolean().optional() });
// The five feeds also take `delta`: after the first event, push only what changed (shared/feed-delta.ts).
const feedIn = compactRepoIn.extend({ delta: z.boolean().optional() });
// A result message in the board language: a `kit.*` catalog key and its values; the English `message` stays beside it.
const wireMessageSchema = z.object({ key: z.string(), vars: z.record(z.string(), z.union([z.string(), z.number()])).optional() });
const ok = z.object({ ok: z.literal(true), message: z.string(), msg: wireMessageSchema.optional() });
export const startWorkResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    alreadyRunning: z.literal(true),
    message: z.string(),
    msg: wireMessageSchema.optional(),
    run: z.string().nullable(),
    state: z.string().nullable(),
    agentId: z.string().nullable(),
  }),
  z.object({
    ok: z.literal(true),
    alreadyRunning: z.literal(false).optional(),
    message: z.string(),
    msg: wireMessageSchema.optional(),
  }),
]);
export type StartWorkResult = z.infer<typeof startWorkResultSchema>;
// Reads: one subscription per part, each pushed again after a write and every few seconds while the panel is open.
// Every subscription's event schema accepts the heartbeat too (`withHeartbeat`, docs/board.md "Subscription heartbeat"):
// the server sends one every HEARTBEAT_MS and test/board-heartbeat.test.ts refuses a subscription without it.
export const engineStatus = defineSubscription({ name: "apm.engine.status", input: feedIn, event: withHeartbeat(withDelta(engineStatusSchema)) });
export const inbox = defineSubscription({ name: "apm.inbox", input: feedIn, event: withHeartbeat(withDelta(inboxSchema)) });
export const runsFeed = defineSubscription({ name: "apm.runs", input: feedIn, event: withHeartbeat(withDelta(runsFeedSchema)) });
export const runtimeFeed = defineSubscription({ name: "apm.runtime", input: feedIn, event: withHeartbeat(withDelta(runtimeFeedSchema)) });
// The For you model (Needs you and In flight) of one repository: the PR list joined with the inbox and runs parts. An
// engine change pushes it again from the kept PR list; only its timer and a board change read the PR list again.
export const forYouFeed = defineSubscription({ name: "apm.for-you", input: feedIn, event: withHeartbeat(withDelta(forYouFeedSchema)) });
// The rich sidebar (docs/board.md "Sidebar"): the board repositories' panels, totalled. dayStart: the start of the report day (epoch ms), from
// the report time zone (the host zone by default); the client sends it, and the server echoes it in each event so the client can drop
// an event of an earlier cutoff. An older server leaves it out.
export const sidebarSummarySchema = z.object({
  dayStart: z.number().optional(),
  repos: z.number(),
  engine: z.object({ running: z.number(), stopped: z.number(), error: z.number() }),
  // Repositories per supervisor mode; offline: the mode needs its agent now and none is online.
  supervisor: z.object({ idle: z.number(), copilot: z.number(), autopilot: z.number(), offline: z.number() }),
  needsYou: z.number(), inFlight: z.number(),
  byRepo: z.array(z.object({ repo: z.string(), needsYou: z.number(), inFlight: z.number() })),
  running: z.number(), todayOpened: z.number(), todayMerged: z.number(),
  errors: z.array(z.object({ repo: z.string(), message: z.string() })),
});
export type SidebarSummary = z.infer<typeof sidebarSummarySchema>;
export const sidebarSummary = defineSubscription({ name: "apm.sidebar", input: z.object({ dayStart: z.number() }), event: withHeartbeat(sidebarSummarySchema) });
export const machineFeed = defineSubscription({ name: "apm.machine", input: z.object({}), event: withHeartbeat(machineFeedSchema) });
export const configGet = defineRpc({ name: "apm.config.get", input: repoIn, output: configViewSchema });
// Every key of one repository with its level, layer, file label and change path (`config --keys --json`).
export const configKeys = defineRpc({ name: "apm.config.keys", input: repoIn, output: configKeysSchema });
export const permissionsGet =defineRpc({ name: "apm.permissions.get", input: repoIn, output: permissionViewSchema });
export const configExplain = defineRpc({ name: "apm.config.explain", input: repoIn.extend({ key: z.string().min(1) }), output: z.object({ key: z.string(), value: z.unknown().optional(), chain: z.array(sourceSchema).optional(), leaves: z.record(z.string(), z.array(sourceSchema)).optional() }) });
export const notifyLog = defineRpc({ name: "apm.notify.log", input: repoIn, output: z.object({ entries: notifyLogSchema }) });
export const outboxList = defineRpc({ name: "apm.outbox.list", input: repoIn, output: z.object({ messages: z.array(narrativeSchema) }) });
export const quotaHistory = defineRpc({
  name: "apm.quota.history",
  input: z.object({ repo: z.string().min(1).optional(), provider: z.string().min(1) }),
  output: z.object({ windows: z.array(z.object({ id: z.string().nullish(), name: z.string(), pool: z.string().nullish(), history: z.array(usageSampleSchema) })) }),
});
export const runGet = defineRpc({ name: "apm.run.get", input: repoIn.extend({ run: z.string() }), output: z.object({ run: z.record(z.string(), z.unknown()), events: z.array(z.record(z.string(), z.unknown())) }) });
// The next page of the Runs list's All filter: the first page with no `before` (50 non-pinned rows with `more` and
// `cursor`), then older than `before` (the feed's runsCursor, then the last page's cursor). A `before` that names no
// stored run restarts at the first page with `restarted` true. Rows stay in admitted time, then run id, order.
export const mergedPage = defineRpc({ name: "apm.merged.page", input: repoIn.extend({ before: z.string(), exclude: z.array(z.number()).max(200).default([]) }), output: mergedPageSchema });
export const runsPage =defineRpc({ name: "apm.runs.page", input: repoIn.extend({ before: z.string().optional() }), output: runsPageSchema });
// The attention rows of the live run set, newest first (`engine runs --rows --attention`): the runs `attentionRuns`
// selects, as the board server reads them. `before` pages and restarts like `apm.runs.page`.
export const attentionPage = defineRpc({ name: "apm.attention.page", input: repoIn.extend({ before: z.string().optional(), limit: z.number().int().positive().optional() }), output: attentionPageSchema });
// The Agents line (docs/design.md section 10): the live line now. The board has no replay, so the read takes no time.
export const lineAt = defineRpc({ name: "apm.line.at", input: repoIn, output: lineAtSchema });
// The line moved: the server sends one event when the activity projection changed (after a tick, or a rebuild). The tab
// reads the line again on it and does not poll. Nothing is sent when the feed opens.
export const lineChangedSchema = z.object({ repo: z.string(), at: isoTimeSchema });
export type LineChanged = z.infer<typeof lineChangedSchema>;
export const lineChanged = defineSubscription({ name: "apm.line.changed", input: repoIn, event: withHeartbeat(lineChangedSchema) });
// One item's brief: its runs, waits and events as one ordered list with rounds and durations (`engine line --brief`).
export const lineBrief = defineRpc({ name: "apm.line.brief", input: repoIn.extend({ issue: z.number().int().positive() }), output: lineBriefSchema });
export const profileDiff =defineRpc({ name: "apm.profile.diff", input: repoIn.extend({ a: z.string().min(1), b: z.string().optional() }), output: z.object({ a: z.string(), b: z.string(), diff: z.array(z.object({ key: z.string(), a: z.unknown().optional(), b: z.unknown().optional() })) }) });
export const profileExport = defineRpc({ name: "apm.profile.export", input: repoIn.extend({ name: z.string().min(1) }), output: z.object({ text: z.string() }) });
// The Docs view (docs/design.md 11): the tracked Markdown files of the repository's checkout on the host, and one of them.
export const docsList = defineRpc({
  name: "apm.docs.list",
  input: repoIn,
  output: z.union([z.object({ status: z.literal("ok"), files: z.array(z.string()) }), z.object({ status: z.literal("no-checkout") })]),
});
export const docsRead = defineRpc({ name: "apm.docs.read", input: repoIn.extend({ path: z.string().min(1) }), output: z.object({ path: z.string(), text: z.string() }) });
// Writes: each checks the repository is selected in board settings, validates with the shared schema, and is recorded
// in the event log with the maintainer's gh login.
export const decideRpc = defineRpc({ name: "apm.decide", input: repoIn.extend({ id: z.string(), option: z.string(), note: z.string().optional(), pattern: z.string().optional() }), output: ok });
export const discussDecision = defineRpc({
  name: "apm.decision.discuss",
  input: repoIn.extend({ id: z.string().min(1) }),
  output: z.object({ ok: z.literal(true), agentId: z.string() }),
});
// A temporary discussion session for any Needs you card (docs/design.md 9.3.1). `key` is the item key of the For you model.
export const CARD_DISCUSS_KINDS = ["permission", "question", "intake", "followUpMissing", "mergeHold", "pr", "followUpReport", "decision"] as const;
export type CardDiscussKind = (typeof CARD_DISCUSS_KINDS)[number];
export const discussCard = defineRpc({
  name: "apm.card.discuss",
  input: repoIn.extend({ kind: z.enum(CARD_DISCUSS_KINDS), key: z.string().min(1) }),
  output: z.object({ ok: z.literal(true), agentId: z.string() }),
});
export const permissionRespond = defineRpc({
  name: "apm.permission.respond",
  input: repoIn.extend({
    run: z.string(),
    request: z.string(),
    answer: z.enum(["deny", "once", "always", "answer"]),
    answers: z.record(z.string(), z.string()).optional(),
    note: z.string().optional(),
    draft: intakeDraftEditSchema.optional(),
    shown: askDraftSchema.optional(),
    ...permissionAnswerEntryShape,
  }),
  output: ok,
});
export const permissionMatch = defineRpc({ name: "apm.permissions.match", input: repoIn.extend(permissionMatchShape), output: permissionMatchSchema });
export const runRetry = defineRpc({ name: "apm.run.retry", input: repoIn.extend({ run: z.string() }), output: ok });
export const runCancel = defineRpc({ name: "apm.run.cancel", input: repoIn.extend({ run: z.string() }), output: ok });
export const runHandoff = defineRpc({ name: "apm.run.handoff", input: repoIn.extend({ run: z.string(), to: z.string().optional() }), output: ok });
export const providerPause = defineRpc({
  name: "apm.provider.pause",
  input: repoIn.extend({
    provider: z.string().optional(),
    pause: z.boolean(),
    now: z.boolean().optional(),
    noNew: z.boolean().optional(),
    autoResumeOnQuota: z.boolean().optional(),
    quotaArmed: z.boolean().optional(),
    quotaTargets: z.array(z.string()).optional(),
    reason: z.string().optional(),
    restartStopped: z.boolean().optional(),
    dropRuns: z.array(z.string()).optional(),
  }),
  output: ok,
});
export const engineTickNow = defineRpc({ name: "apm.engine.tick", input: repoIn, output: ok });
// "Start now" on a Ready card: checks admission and queues the implementer ahead of other ready
// work, or returns alreadyRunning with the live run's metadata when the same implementer run is already active.
export const startWork = defineRpc({ name: "apm.work.start", input: repoIn.extend({ issue: z.number().int().positive() }), output: startWorkResultSchema });
// Pause, resume and close one piece of work (an issue and its PR) through `apm-flow work`. Close is for good, so it needs a reason.
// The follow-up actions through `apm-flow follow-up add|schedule|report|remove|seen`. Report answers `queued: false` with the engine's reason when a job or a live run exists: no error, the item shows Queued or Running.
const followUpIn = repoIn.extend({ id: followUpId });
export const followUpAdd = defineRpc({ name: "apm.follow-up.add", input: repoIn.extend(followUpAddShape).refine(daysNeedAt, { message: "days needs at", path: ["days"] }), output: ok.extend({ id: followUpId, trial: followUpTrial.optional() }) });
export const followUpSchedule = defineRpc({
  name: "apm.follow-up.schedule",
  input: z.union([followUpIn.extend(followUpAtDays).strict(), followUpIn.extend({ on: z.boolean() }).strict()]),
  output: ok,
});
export const followUpReport = defineRpc({ name: "apm.follow-up.report", input: followUpIn.extend({ try: z.boolean().optional() }), output: ok.extend({ queued: z.boolean(), why: z.string().optional() }) });
export const followUpRemove = defineRpc({ name: "apm.follow-up.remove", input: followUpIn, output: ok });
export const followUpSeen = defineRpc({ name: "apm.follow-up.seen", input: followUpIn.extend({ at: isoTimeSchema.optional() }), output: ok });
export const workPause = defineRpc({ name: "apm.work.pause", input: repoIn.extend({ issue: z.number().int().positive(), reason: z.string().optional() }), output: ok });
export const workResume = defineRpc({ name: "apm.work.resume", input: repoIn.extend({ issue: z.number().int().positive() }), output: ok });
export const workHandoff = defineRpc({
  name: "apm.work.handoff",
  input: repoIn.extend({ issue: z.number().int().positive(), to: z.string().optional() }),
  output: ok.extend({ moved: z.boolean().optional() }),
});
export const workClose = defineRpc({ name: "apm.work.close", input: repoIn.extend({ issue: z.number().int().positive(), reason: z.string().trim().min(1) }), output: ok });
// Hand a Manual item back through `apm-flow work handback`. The check reads the suggested agents, the missing evidence and
// the state problems; it answers `engine: false` when this host runs no engine for the repository (the board then only
// removes the Manual label). The write names the agent that continues (none: the engine decides), and `anyway` hands back with evidence missing.
export const workHandbackCheck = defineRpc({ name: "apm.work.handback.check", input: repoIn.extend({ number: z.number().int().positive() }), output: handbackCheckResultSchema });
export const workHandback = defineRpc({ name: "apm.work.handback", input: repoIn.extend({ number: z.number().int().positive(), agent: z.string().optional(), anyway: z.boolean().optional() }), output: ok });
// "Start supervisor": ticks the engine, which creates the supervisor agent while a decision is open.
export const supervisorStart = defineRpc({ name: "apm.supervisor.start", input: repoIn, output: ok });
// The supervisor's mode switch (idle, copilot, autopilot): written to the runtime state, in force at once.
export const supervisorBindClaim = defineRpc({ name: "apm.supervisor.bind-claim", input: repoIn, output: ok });
export const supervisorMode = defineRpc({ name: "apm.supervisor.mode", input: repoIn.extend({ mode: z.enum(["idle", "copilot", "autopilot"]) }), output: ok });
// Non-blocking mode switch and wait threshold (1m..5h): written to runtime state, in force at once.
export const nonBlockingSet = defineRpc({
  name: "apm.non-blocking.set",
  input: repoIn.extend({ enabled: z.boolean().optional(), wait: z.union([z.number(), z.string()]).optional() }),
  output: ok,
});
export const runtimeRelease = defineRpc({ name: "apm.runtime.release", input: repoIn.extend({ id: z.string() }), output: ok });
export const runtimeExtend = defineRpc({ name: "apm.runtime.extend", input: repoIn.extend({ id: z.string(), for: z.string().min(1) }), output: ok });
export const profileUse = defineRpc({ name: "apm.profile.use", input: repoIn.extend({ name: z.string().min(1), drain: z.boolean().optional() }), output: ok });
export const profileNew = defineRpc({ name: "apm.profile.new", input: repoIn.extend({ name: z.string().min(1), from: z.string().optional() }), output: ok });
// changes: key -> new value, null removes the key from the profile ("Reset to base").
export const profileSave = defineRpc({ name: "apm.profile.save", input: repoIn.extend({ name: z.string().min(1), changes: z.record(z.string(), z.unknown()) }), output: ok });
export const overrideAdd = defineRpc({ name: "apm.override.add", input: repoIn.extend({ key: z.string().min(1), value: z.unknown(), for: z.string().min(1), reason: z.string().min(1) }), output: ok });
export const grantRevoke = defineRpc({ name: "apm.grant.revoke", input: repoIn.extend({ id: z.string() }), output: ok });
// The permission panel's writes (`apm-flow permissions entry add|edit|remove`) and its 7-day match preview
// (`permissions replay --match`). An edit keeps the entry's role and scope, so it takes neither.
export const permissionEntryAdd = defineRpc({ name: "apm.permissions.entry.add", input: repoIn.extend({ entry: permissionEntryInput }), output: ok });
export const permissionEntryEdit = defineRpc({ name: "apm.permissions.entry.edit", input: repoIn.extend({ id: z.string().min(1), changes: permissionEntryInput.pick({ match: true, decision: true, reason: true }).partial().extend({ for: z.string().min(1).optional(), until: z.string().min(1).nullable().optional(), noReason: z.boolean().optional() }) }), output: ok });
export const permissionEntryRemove = defineRpc({ name: "apm.permissions.entry.remove", input: repoIn.extend({ id: z.string().min(1) }), output: ok });
export const permissionReplay = defineRpc({ name: "apm.permissions.replay", input: repoIn.extend({ entry: permissionEntryInput.pick({ role: true, match: true, decision: true, scope: true }) }), output: replayPreviewSchema });

export const workflowSchema = z.object({
  // Board columns = issue state labels, at most one per open issue; the board orders them (BOARD_ORDER).
  stateLabels: z.array(z.string().min(1)).min(1, "Add at least one state label").default(DEFAULT_STATES),
  // The newest PR comment whose start matches this regex is shown as the verdict in the summary.
  verdictPattern: z.string().refine((p) => { try { new RegExp(p); return true; } catch { return false; } }, "Not a valid regular expression").default("verdict|review"),
  blocked: blockedSchema.prefault({}),
  // GitHub forbids approving your own PR; this comment stands in for it.
  selfApprove: z.string().trim().refine((s) => !/[\r\n]/.test(s), "Use a single line").default("/approve"),
  // The repository `guidance` ("" when unset or bad), and New request (6.8): where filed issues start, extra guidance for the drafting agent.
  guidance: z.string().default(""), intake: intakeSchema.prefault({}),
  // The language of GitHub text and repository documents (submit.language).
  submit: submitSchema.prefault({}),
  // Native GitHub issue types; [] when the repository has none.
  issueTypes: z.array(z.string()).default([]),
  // The repository's labels with their groups (workflow/spec/labels.md); the agent suggests from priority and area.
  labels: z.array(labelSchema).default([]),
  // Whose closing keywords link a PR to its issue, with the signed-in user: maintainers ("@owner" = the repository owner).
  maintainers: z.array(z.string()).default([]),
  // The App the agents write as (`identity: app`), whose reports the board shows as the latest verdict; "" otherwise.
  appSlug: z.string().default(""),
  assetBranch: z.string().default(DEFAULT_ASSET_BRANCH),
  // Branch prefix that maps a PR branch back to its issue (e.g. "agent/issue-72" -> `#72`).
  branchPrefix: z.string().min(1).default("agent/issue-"),
});
export type Workflow = z.infer<typeof workflowSchema>;
export const DEFAULT_WORKFLOW: Workflow = workflowSchema.parse({});
// Kept for the pure helpers below, which take a repository's workflow.
export type Config = Workflow;

// Checked on save, not on read: a hand-edited stateLabels must not take the boards down, so reads fall back.
export const unblockProblem = (c: Config) => {
  const to = c.blocked.unblockTo;
  return to && (!c.stateLabels.includes(to) || to === c.blocked.label) ? "Use a state label other than the blocked one" : null;
};
export const unblockTarget = (c: Config) =>
  (!unblockProblem(c) && c.blocked.unblockTo) || c.stateLabels.find((s) => s !== c.blocked.label) || null;
export const blockedLabel = (c: Config) => (c.stateLabels.includes(c.blocked.label) ? c.blocked.label : null);

// Fixed server messages the client recognises to pick a dedicated state.
export const GH_SIGNED_OUT = "gh is not signed in";
export const STALE_HEAD = "New commits since you looked. Not approved.";
export const STALE_DESIGN = "New commits since you looked. Not accepted.";

// Numbers repeat across repositories, so an issue or PR is addressed by repo and number.
export const keyOf = (x: { repo: string; number: number }) => `${x.repo}#${x.number}`;
const ref = { repo: z.string(), number: z.number() };

// One repository failing to load does not hide the others; it is reported here instead.
const repoErrors = z.array(z.object({ repo: z.string(), message: z.string() }));

// One agent from the engine's run registry (runs/): status is "running" while its run is live.
export const ledgerAgentSchema = z.object({
  id: z.string(),
  role: z.enum(AGENT_ROLES),
  status: z.enum(["running", "idle"]),
  since: z.string().nullable(),
  provider: z.string().nullable(),
});
export type LedgerAgentView = z.infer<typeof ledgerAgentSchema>;

const chipSchema = z.object({ kind: z.enum(["priority", "size", "type", "mode"]), text: z.string(), emphasis: z.union([z.literal(0), z.literal(1)]).nullable() });
const chipsSchema = z.object({ shown: z.array(chipSchema), more: z.array(chipSchema) });
export const issueSchema = z.object({
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  state: z.string().nullable(),
  updatedAt: z.string(),
  // Blocked issues only: the newest blocker comment, body without its marker line; null when none (or not blocked).
  blocker: z.object({ body: z.string(), author: z.string(), createdAt: z.string(), url: z.string() }).nullable(),
  // Blocked issues only: the opening of the issue body, so the reason can be read in context.
  context: z.string().nullable(),
  // Blocked issues only: where "Reply & unblock" moves it in its repository; null when nowhere.
  unblockTo: z.string().nullable(),
  // Agents the engine ran for this issue, from its run registry (docs/design.md 2.6).
  agents: z.array(ledgerAgentSchema).default([]),
  // The card's chips (shared/chips.ts): priority, size, issue type and mode, most important first.
  chips: chipsSchema.default({ shown: [], more: [] }),
  // Maintainer-managed lifecycle (Manual mode label): the APM engine starts no automatic workers on it.
  manual: z.boolean().default(false),
  // The issue holds a trusted, valid, current plan (server/logic.ts hasCurrentPlan). False when no fresh engine snapshot backs the read.
  planned: z.boolean().default(false),
  // A Blocked task-breakdown parent (a planner's split): how many of its engine-filed children are closed. Null otherwise.
  breakdown: z.object({ done: z.number().int().min(0), total: z.number().int().min(1) }).nullable().default(null),
  // An open Epic (the Epic label): its items and how many are closed, each item with its state and its own children's progress.
  epic: z.object({
    parked: z.boolean().default(false), // the Epic:Parked label; older data has no field and reads as released
    done: z.number().int().min(0),
    total: z.number().int().min(0), // 0: a hand-filed epic whose body has no tracker checklist
    items: z.array(z.object({
      number: z.number(),
      title: z.string(),
      state: z.string(), // the item's state label, or "closed"
      breakdown: z.object({ done: z.number().int().min(0), total: z.number().int().min(1) }).nullable(),
    })),
  }).nullable().default(null),
});
export type Issue = z.infer<typeof issueSchema>;

// The tracker checklist the engine writes into a split parent (`- [ ] #<n> <title> <!-- apm:child <key> -->`, ticked
// when the child closes; workflow/lib/engine/publisher.mjs) as { done, total }; null when the body lists none.
export function breakdownOf(body: string | null | undefined): Issue["breakdown"] {
  const lines = [...String(body ?? "").matchAll(/^\s*[-*] \[([ xX])\] #\d+\b.*<!-- apm:child \S+ -->/gm)];
  return lines.length ? { done: lines.filter((m) => m[1] !== " ").length, total: lines.length } : null;
}

// An epic's items from its tracker checklist. open: the open issues by number; an item not in it counts as closed
// (the tracker sweep ticks a deleted item the same way). done: the closed items.
const epicLines = (body: string | null | undefined) => [...String(body ?? "").matchAll(/^\s*[-*] \[[ xX]\] #(\d+)\b\s*(.*?)\s*<!-- apm:child \S+ -->/gm)];
// Mode label of a tracker above split items: the engine starts no workers on it (workflow/lib/protocol.mjs EPIC_LABEL).
export const EPIC_LABEL = "Epic";
export const epicItemNumbers = (body: string | null | undefined): number[] => epicLines(body).map((m) => Number(m[1]));
// Call it for an issue with the Epic label only: the label makes the epic, so a body with no checklist gives no items. parked: it also has Epic:Parked.
export function epicOf(
  body: string | null | undefined,
  open: ReadonlyMap<number, { title: string; state: string | null; breakdown: Issue["breakdown"] }>,
  parked = false,
): NonNullable<Issue["epic"]> {
  const items = epicLines(body).map((m) => {
    const n = Number(m[1]);
    const o = open.get(n);
    return o
      ? { number: n, title: o.title, state: o.state ?? "open", breakdown: o.breakdown }
      : { number: n, title: m[2], state: "closed", breakdown: null };
  });
  return { parked, done: items.filter((i) => i.state === "closed").length, total: items.length, items };
}
// The share of done items as a whole percent, for an epic's progress; null when there are no items.
export const progressPercent = (done: number, total: number): number | null => total ? Math.round((100 * done) / total) : null;

// review: waits on me (a code review, or a design review on a draft); revise: the verifier failed its head, so it
// waits on a revision; working: an agent or author is still on it; merge: approved at the head commit, not merged yet.
export const PR_COLUMNS = ["review", "revise", "working", "merge"] as const;
// The verifier's verdict on a PR's current head, as the workflow labels it (workflow/spec/labels.md, group verdict).
export const VERDICT_LABELS = { pass: "Verdict:Pass", fail: "Verdict:Fail" } as const;
// Mode label for maintainer-managed lifecycles: the APM engine starts no automatic workers on items carrying it.
export const MANUAL_LABEL = "Manual";
export const prSchema = z.object({
  // Older board records omit this workflow decision.
  managed: z.boolean().optional(),
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  author: z.string(),
  column: z.enum(PR_COLUMNS),
  // Approved at the head commit: my Approve review on it, or my approve comment on my own PR. The column loses this fact
  // when live engine work moves the PR, so the For you model (server/for-you.ts) places the PR from it.
  approved: z.boolean().default(false),
  // A draft PR: under review it is a design review (Accept), while working it is still being designed.
  draft: z.boolean(),
  // My latest verdict on it is Changes requested.
  changes: z.boolean(),
  // The verifier's verdict on the head, from its Verdict:Pass or Verdict:Fail label, "none" for neither; null when the
  // repository lists no verdict labels (verdicts off: no shield, and stray labels place nothing).
  verdict: z.enum(["pass", "fail", "none"]).nullable(),
  checks: z.enum(["pass", "fail", "pending", "none"]),
  state: z.string().nullable(),
  // state is the repository's blocked label (board.blocked), whatever it is named.
  blocked: z.boolean(),
  headSha: z.string(),
  updatedAt: z.string(),
  // Authored by the signed-in user: GitHub refuses to let you approve it.
  mine: z.boolean(),
  // Own PRs only: the repository's approve comment (approveCommand in .github/apm.yml); null otherwise.
  selfApprove: z.string().nullable(),
  // Linked issue numbers (from the branch name and closing keywords in the PR body), for matching agents.
  issues: z.array(z.number()).default([]),
  // Blocked PRs: the body of the blocking issue's newest blocker comment (its "Needed" section is shown); null when none.
  blocker: z.string().nullable().default(null),
  // Where the PR stands in the pipeline, from the engine's records on this host (shared/progress.ts); null outside it.
  progress: progressSchema.nullable().default(null),
  // Agents the engine ran for this PR and its linked issues, from its run registry (docs/design.md 2.6).
  agents: z.array(ledgerAgentSchema).default([]),
  // Maintainer-managed lifecycle: true when the PR or a linked issue carries Manual.
  manual: z.boolean().default(false),
  // GitHub reports a merge conflict with the base branch.
  conflicting: z.boolean().default(false),
  // Design drafts only: when the newest apm:design-review marker was posted (the draft waits for the maintainer since
  // then); null for any other PR, or once another phase marker follows.
  designSince: z.string().nullable().default(null),
});
export type Pr = z.infer<typeof prSchema>;

export const repoSchema = z.object({ name: z.string(), private: z.boolean(), pushedAt: z.string().nullable() });
export type Repo = z.infer<typeof repoSchema>;
export const listRepos = defineRpc({ name: "apm.repos", input: z.object({}), output: z.object({ repos: z.array(repoSchema) }) });

// The signed-in gh login; user null with no error means "gh is not signed in".
export const whoami = defineRpc({ name: "apm.whoami", input: z.object({}), output: z.object({ user: z.string().nullable(), error: z.string().nullable() }) });
// The gh accounts signed in to github.com, for the account choice in Settings › GitHub. Read-only: only the login and which one is
// active, never a token. `ghPath` tests a path before it is saved. json false: this gh cannot list accounts as JSON, so `accounts` holds
// only the detected login. missing: no gh at that path.
export const ghAccountsResult = z.object({
  accounts: z.array(z.object({ login: z.string(), active: z.boolean() })),
  json: z.boolean(),
  missing: z.boolean(),
  error: z.string().nullable(),
});
export type GhAccountsResult = z.infer<typeof ghAccountsResult>;
export const ghAccounts = defineRpc({ name: "apm.gh.accounts", input: z.object({ ghPath: z.string().min(1).optional() }), output: ghAccountsResult });
// Checked before the settings are saved: repositories this gh login cannot read.
export const checkRepos = defineRpc({
  name: "apm.repos.check",
  input: settingsBase.pick({ repos: true, ghUser: true, ghPath: true }),
  output: z.object({ missing: z.array(z.string()) }),
});
// The old ~/.config/apm/config.json (or APM_CONFIG), for the one-time import; null when there is none.
export const legacyConfig = defineRpc({
  name: "apm.legacy",
  input: z.object({}),
  output: z.object({ found: settingsBase.pick({ repos: true, ghUser: true, ghPath: true }).nullable(), path: z.string(), error: z.string().nullable() }),
});
export const repoWorkflowSchema = z.object({
  repo: z.string(),
  // file: read from the repository; defaults: none of .github/apm/config.yml, .github/apm.example.yml and .github/apm.yml on its default branch.
  source: z.enum(["file", "defaults"]),
  // The shared file or the v1 fallback. An old shared path alone names the file that caused E1.
  file: z.string().nullable(),
  url: z.string(),
  // Problems in the file; the values in effect fall back to defaults for the keys named here.
  error: z.string().nullable(),
  // A renamed key that the file still has: its value applies under the new name. Optional, so an older board build still parses it.
  warning: z.string().nullable().optional(),
  workflow: workflowSchema,
});
export type RepoWorkflow = z.infer<typeof repoWorkflowSchema>;
// fresh: every repository's file is read from GitHub again; without it the server's one-minute cache answers.
export const repoWorkflows = defineRpc({ name: "apm.workflows", input: z.object({ fresh: z.boolean().optional() }), output: z.object({ workflows: z.array(repoWorkflowSchema) }) });
// states: every repository's state labels in order; repoStates: each repository's own (a repository whose workflow
// file could not be read is missing); blocked: the blocked label when any repository has one.
export const boardIssues = defineRpc({
  name: "apm.issues",
  // repo: read only that configured repository; without it, every configured repository.
  // fresh: the config is read again from GitHub (a Retry), not taken from the board's config cache.
  input: z.object({ repo: z.string().optional(), fresh: z.boolean().optional() }),
  output: z.object({
    // The repositories the answer covers (an answer older than a newly added repository does not).
    repos: z.array(z.string()).optional(),
    issues: z.array(issueSchema), errors: repoErrors, states: z.array(z.string()),
    repoStates: z.record(z.string(), z.array(z.string())), blocked: z.string().nullable(),
    // Every repository's blocked label, for the column colors when repositories name it differently.
    blockedLabels: z.array(z.string()),
    // Per repository, the engine's supervisor agent (supervisor-session.json agent, 2.6.1), where a gone agent's avatar leads.
    supervisors: z.array(z.object({ repo: z.string(), agentId: z.string() })).default([]),
  }),
});
// A local, read-only preview of one repository's open issues for Tasks: the engine's snapshot cut to cards (no GitHub
// call; the workflow is the last good one in memory, else the defaults). preview is null for a missing, stale or unusable
// snapshot. Its cards carry no blocker text, so Tasks shows them without actions until the full list answers.
const issuePreviewSchema =z.object({
  at: z.string(), issues: z.array(issueSchema), states: z.array(z.string()), repoStates: z.record(z.string(), z.array(z.string())),
  blocked: z.string().nullable(), blockedLabels: z.array(z.string()),
});
export type IssuePreview = z.infer<typeof issuePreviewSchema>;
export const boardIssuePreview = defineRpc({
  name: "apm.issues.preview",
  input: z.object({ repo: z.string() }),
  output: z.object({ repo: z.string(), preview: issuePreviewSchema.nullable() }),
});
// reason and needed are required when `to` is the blocked label; the server posts the blocker comment before moving.
export const moveIssue = defineRpc({
  name: "apm.issue.move",
  input: z.object({ ...ref, to: z.string(), reason: z.string().optional(), needed: z.string().optional() }),
  output: issueSchema,
});
export const commentIssue = defineRpc({
  name: "apm.issue.comment",
  // unblock: after the comment, move the card from the blocked label to the repository's unblockTarget().
  input: z.object({ ...ref, body: z.string().trim().min(1), unblock: z.boolean().optional() }),
  output: z.object({ movedTo: z.string().nullable() }),
});
// Adds or removes the Manual mode label on an issue or PR (handing off to/from APM).
export const toggleManual = defineRpc({
  name: "apm.manual.toggle",
  input: z.object({ ...ref, kind: z.enum(["issue", "pr"]), manual: z.boolean() }),
  output: z.object({ manual: z.boolean() }),
});
// supervisors: per repository, the engine's supervisor agent (supervisor-session.json agent, 2.6.1), where a gone agent's avatar leads.
// fresh: the config is read again from GitHub (a Retry), not taken from the board's config cache.
export const boardPrs = defineRpc({
  name: "apm.prs",
  // repo: read only that configured repository; without it, every configured repository.
  input: z.object({ fresh: z.boolean().optional(), repo: z.string().optional() }),
  output: z.object({
    prs: z.array(prSchema),
    // The repositories the answer covers (an answer older than a newly added repository does not).
    repos: z.array(z.string()).optional(),
    errors: repoErrors,
    supervisors: z.array(z.object({ repo: z.string(), agentId: z.string() })).default([]),
  }),
});
// A local, read-only preview of one repository's open PRs for For you: the engine's snapshot (no GitHub login, no config
// read), only number, title and GitHub URL per PR. preview is null for a missing, stale or unusable snapshot.
export const prPreviewSchema = z.object({ at: z.string(), prs: z.array(z.object({ number: z.number(), title: z.string(), url: z.string() })) });
export type PrPreview = z.infer<typeof prPreviewSchema>;
export const boardPrPreview = defineRpc({
  name: "apm.prs.preview",
  input: z.object({ repo: z.string() }),
  output: z.object({ repo: z.string(), preview: prPreviewSchema.nullable() }),
});
export const approvePr = defineRpc({
  name: "apm.approve",
  input: z.object({ ...ref, headSha: z.string() }),
  output: z.object({ ok: z.literal(true) }),
});
// Sends the PR back: a GitHub Request changes review with the message, pinned to the head the user saw like approvePr.
export const requestChangesPr = defineRpc({
  name: "apm.pr.request-changes",
  input: z.object({ ...ref, headSha: z.string(), body: z.string().trim().min(1) }),
  output: z.object({ ok: z.literal(true) }),
});
// Posts the repository's approve comment on the user's own open PR, pinned to the head they saw like approvePr.
export const selfApprovePr = defineRpc({
  name: "apm.pr.self-approve",
  input: z.object({ ...ref, headSha: z.string() }),
  output: z.object({ ok: z.literal(true) }),
});
// Accepts a design draft by marking it Ready for review, pinned to the head the user saw like approvePr.
export const acceptDesign = defineRpc({
  name: "apm.pr.accept-design",
  input: z.object({ ...ref, headSha: z.string() }),
  output: z.object({ ok: z.literal(true) }),
});

/* ---------- New request (docs/design.md section 6) ---------- */

const requestId = z.string().regex(requestIdPattern, "Not a request id");
// Starts the drafting agent and returns at once. repo, or cwd: a checkout of a board repository (the /request command).
// images: for the drafting agent only, never uploaded to GitHub.
export const submitRequest = defineRpc({
  name: "apm.request.submit",
  input: z.object({
    repo: z.string().optional(), cwd: z.string().optional(), text: z.string().trim().min(1), requestId,
    images: z.array(requestImageSchema).max(MAX_IMAGES).optional(),
    // The drafting provider chosen in the sheet; omitted = the suggestion.
    provider: z.string().optional(),
  }),
  output: z.object({ repo: z.string() }),
});
// Confirms the current previewed draft and files it on GitHub.
export const confirmRequest = defineRpc({
  name: "apm.request.confirm",
  input: z.object({ requestId }),
  output: z.object({ number: z.number(), url: z.string() }),
});
// Sends user feedback to the drafting agent so it regenerates the draft for preview again.
export const reviseRequest = defineRpc({
  name: "apm.request.revise",
  input: z.object({ requestId, feedback: z.string().trim().min(1) }),
  output: z.object({ ok: z.literal(true) }),
});
// Discards an unfiled draft: archives the agent and cleans up without filing anything on GitHub.
export const discardRequest = defineRpc({
  name: "apm.request.discard",
  input: z.object({ requestId }),
  output: z.object({ ok: z.literal(true) }),
});
// After an agent failure: a new agent (next attempt) with the same words. After a GitHub failure: the stored draft again.
export const retryRequest = defineRpc({ name: "apm.request.retry", input: z.object({ requestId }), output: z.object({ ok: z.literal(true) }) });
// Clear: removes one failed request from the list for good. Nothing is filed, and no issue or label changes.
export const clearRequest = defineRpc({ name: "apm.request.clear", input: z.object({ requestId }), output: z.object({ ok: z.literal(true) }) });
// Undo / Close: closes the issue as not planned, removes its state label, archives the agent.
export const undoRequest = defineRpc({ name: "apm.request.undo", input: z.object({ requestId }), output: z.object({ number: z.number() }) });
// Reopen after Undo: puts intake.state back; the agent stays archived.
export const reopenRequest = defineRpc({ name: "apm.request.reopen", input: z.object({ requestId }), output: z.object({ number: z.number() }) });
// Sets a missing or mismatched native issue type on an already-filed issue (PATCH only, never POST).
export const setRequestType = defineRpc({
  name: "apm.request.set-type",
  input: z.object({ requestId }),
  output: z.object({ number: z.number(), issueType: z.string().nullable(), typeDiscrepancy: typeDiscrepancySchema.nullable() }),
});
// The host's providers for Settings, Default drafting agent, and for the sheet's "no restricted mode" banner.
// usedPct: the highest usage window Paseo reports (null = unknown); suggested: the one the drafting agent would use now.
export const providerOptionSchema = z.object({ id: z.string(), label: z.string(), mode: z.string().nullable(), available: z.boolean(), usedPct: z.number().nullable().default(null), suggested: z.boolean().default(false) });
export const requestProviders = defineRpc({
  name: "apm.request.providers",
  input: z.object({ provider: z.string().optional() }),
  output: z.object({
    providers: z.array(providerOptionSchema),
    // The provider that drafts now (the chosen one, else the first with a restricted mode); null when none.
    current: z.string().nullable(),
    // Over every provider of the host (never the profile): the best one now, with its light model and low thinking.
    suggestion: z.object({ provider: z.string(), model: z.string(), modelLabel: z.string(), thinking: z.string().nullable() }).nullable().default(null),
    models: z.array(z.object({ id: z.string(), label: z.string() })),
  }),
});
// Each repository's issue formats, with where they come from, for the Workflow card in Settings.
export const repoFormats = defineRpc({
  name: "apm.request.formats",
  input: z.object({ fresh: z.boolean().optional() }),
  output: z.object({ formats: z.array(z.object({ repo: z.string(), source: z.enum(["repository", "kit"]), names: z.array(z.string()), error: z.string().nullable() })) }),
});
// Live list of requests; each event is the whole list. The server also reconciles when a subscriber arrives.
export const requestsFeed = defineSubscription({ name: "apm.requests", input: z.object({}), event: withHeartbeat(z.object({ requests: z.array(requestRowSchema) })) });
// GitHub webhook deliveries (server/webhook.ts). One event on subscribing (version 0, no repo) and one per coalesced
// burst for a board repository; the board refetches its lists then. live: the listener is up, so polling can slow
// down. repo/events name the burst, one `event.action` entry per distinct delivery kind (`event` alone when the payload
// has no action), so the client refetches only the lists those can change (webhookScopes).
export const boardChanges = defineSubscription({ name: "apm.board.changes", input: z.object({}), event: withHeartbeat(z.object({ version: z.number(), live: z.boolean(), repo: z.string().nullable(), events: z.array(z.string()) })) });
// What the settings panel shows under the webhook fields: whether the listener is up, when GitHub last reached it,
// each board repository's delivery health, and the newest verified deliveries (newest first).
export const webhookStatus = defineRpc({
  name: "apm.webhook.status",
  input: z.object({}),
  output: z.object({
    listening: z.boolean(), address: z.string().nullable(), error: z.string().nullable(), lastDelivery: z.number().nullable(), lastRejected: z.number().nullable(),
    repos: z.array(z.object({ repo: z.string(), lastDelivery: z.number().nullable(), lastEvent: z.string().nullable() })),
    recent: z.array(z.object({ repo: z.string(), event: z.string(), target: z.number().nullable(), at: z.number() })),
  }),
});

// About (docs/design.md 2.4.2): the effective settings on this host in four groups, each value with where it comes from.
// A group that could not be read has `error` and no rows, so it never hides the others. `secretSet` is the only thing the
// view says about the webhook secret: the value is never in it. `text` is the diagnostics a person may paste in public,
// built on the server from an allowlist (server/about.ts); `copy` of a row is its part of that text.
export const aboutSource = z.enum(["default", "detected", "user"]);
export type AboutSource = z.infer<typeof aboutSource>;
// The flow that repairs a problem: Settings › GitHub, Settings › Web board, the Live updates flow, or Stats (the checkout override).
export const aboutRepair = z.enum(["github", "live", "stats", "web"]);
export type AboutRepair = z.infer<typeof aboutRepair>;
export const aboutRow = z.object({
  label: z.string(), value: z.string(), copy: z.string(), source: aboutSource.nullable(),
  problem: z.string().nullable(), repair: aboutRepair.nullable(),
});
export type AboutRow = z.infer<typeof aboutRow>;
export const aboutGroup = z.object({ ok: z.boolean(), error: z.string().nullable(), rows: z.array(aboutRow) });
export type AboutGroup = z.infer<typeof aboutGroup>;
export const aboutViewSchema = z.object({
  github: aboutGroup, live: aboutGroup, repository: aboutGroup, apm: aboutGroup,
  secretSet: z.boolean(),
  text: z.string(),
});
export type AboutView = z.infer<typeof aboutViewSchema>;
// fresh: the workflow and issue-form reads go to GitHub again (About › Refresh), not to the server's one-minute caches.
export const aboutView = defineRpc({ name: "apm.about", input: z.object({ fresh: z.boolean().optional() }), output: aboutViewSchema });

// A new random signing secret for the webhook (64 lowercase hex characters), made on the server from node:crypto.
// Nothing is stored: the settings panel puts it in the Secret field and it applies on Save.
export const webhookNewSecret = defineRpc({ name: "apm.webhook.new-secret", input: z.object({}), output: z.object({ secret: z.string() }) });

// The GitHub events the listener acts on (server/webhook.ts) and the setup command subscribes to.
export const WEBHOOK_EVENTS: readonly string[] = WATCHED_EVENT_LIST;
// True when any webhook field differs between the saved settings and the form.
export const webhookDirty = (saved: Settings["webhook"], draft: Settings["webhook"]): boolean =>
  saved.enabled !== draft.enabled || saved.host !== draft.host || saved.port !== draft.port || saved.path !== draft.path
  || saved.secret !== draft.secret || saved.publicUrl !== draft.publicUrl;
// The default drafting agent choices of Settings (docs/design.md 2.4.2). Automatic stores an empty provider and model.
export type DraftingPick = { kind: "automatic" } | { kind: "provider"; provider: string } | { kind: "model"; model: string };
export const isAutomatic = (v: Settings["requests"]): boolean => !v.provider;
// The stored value after a choice. A model never pins a provider: under Automatic a model pick leaves the value as it is.
export function draftingChoice(value: Settings["requests"], pick: DraftingPick): Settings["requests"] {
  if (pick.kind === "automatic") return { provider: "", model: "" };
  if (pick.kind === "provider") return { provider: pick.provider, model: "" };
  return value.provider ? { provider: value.provider, model: pick.model } : value;
}
// The fields the Settings form edits.
// `statsCheckouts` is not among them: the Stats view saves it on its own (checkoutPatch), so a Board save never writes it back.
export type BoardDraft = Pick<Settings, "repos" | "ghUser" | "ghPath" | "requests" | "webhook" | "sidebar" | "web">;
// True when the Settings form differs from the saved settings.
export function boardSettingsDirty(saved: BoardDraft, draft: BoardDraft): boolean {
  return saved.sidebar !== draft.sidebar || saved.repos.join("\n") !== draft.repos.join("\n") || saved.ghUser !== draft.ghUser || saved.ghPath !== draft.ghPath
    || saved.requests.provider !== draft.requests.provider || saved.requests.model !== draft.requests.model
    || saved.webhook.notify !== draft.webhook.notify || webhookDirty(saved.webhook, draft.webhook)
    || saved.web.enabled !== draft.web.enabled || saved.web.host !== draft.web.host
    || saved.web.port !== draft.web.port || saved.web.allowPublic !== draft.web.allowPublic;
}
// The HTTP URL of the web board for the configured listen address and port (IPv6 literals are bracketed).
export function webBoardUrl(web: Pick<Settings["web"], "host" | "port">): string {
  const bare = web.host.trim().replace(/^\[|\]$/g, "");
  const host = bare.includes(":") ? `[${bare}]` : bare;
  return `http://${host}:${web.port}`;
}
// The `statsCheckouts` value after Stats sets (or, with an empty path, clears) the override of one repository. Keys match
// the repository case-insensitively, like the server lookup, and the path is stored trimmed. Other repositories stay as saved.
export function checkoutPatch(saved: Record<string, string>, repo: string, path: string): Record<string, string> {
  const next = Object.fromEntries(Object.entries(saved).filter(([r]) => !sameName(r, repo)));
  const p = path.trim();
  return p ? { ...next, [repo]: p } : next;
}
// A choice in the repository sheet moves the board only when it names another repository (the sheet also offers the current
// one). Only a move asks about unsaved edits; names match without regard to case, like the other repository lookups.
export const isRepoSwitch = (name: string, current: string): boolean => !sameName(name, current);
// The saved paths of the repositories that are still on the board. A Board save writes these back, so a removed repository
// leaves nothing behind. Keys match without regard to case, like checkoutPatch and the server lookup.
export function keepCheckouts(saved: Record<string, string>, repos: string[]): Record<string, string> {
  const names = repos.map((r) => r.toLowerCase());
  return Object.fromEntries(Object.entries(saved).filter(([r]) => names.includes(r.toLowerCase())));
}
const shellQuote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
// The command that creates the webhook of one repository, or updates the one with this URL (`apm-flow webhook setup`).
// It carries the secret in the environment, never in argv, and it is only copied.
export function webhookSetupCommand(repo: string, url: string, secret: string): string {
  return `APM_WEBHOOK_SECRET=${shellQuote(secret)} apm-flow webhook setup --url ${shellQuote(url)} --repo ${shellQuote(repo)}`;
}

// The webhook keys the Live updates flow edits. `notify` stays with the Notifications switch of the Board form.
export type LiveUpdatesDraft = Pick<Settings["webhook"], "enabled" | "host" | "port" | "path" | "secret" | "publicUrl">;
export const liveUpdatesDraft = (w: LiveUpdatesDraft): LiveUpdatesDraft =>
  ({ enabled: w.enabled, host: w.host, port: w.port, path: w.path, secret: w.secret, publicUrl: w.publicUrl });
// The keys of `draft` that differ from `base` (what the flow showed when it opened or last saved). Saving only these
// keeps a change made elsewhere meanwhile (another window saving a port) from being written back.
export function changedLiveUpdates(base: LiveUpdatesDraft, draft: LiveUpdatesDraft): Partial<LiveUpdatesDraft> {
  const out: Partial<LiveUpdatesDraft> = {};
  for (const k of ["enabled", "host", "port", "path", "secret", "publicUrl"] as const) if (draft[k] !== base[k]) Object.assign(out, { [k]: draft[k] });
  return out;
}
// The stored settings with only the given Live updates keys replaced: every other key, `notify` included, stays as stored.
export const withLiveUpdates = (saved: Settings, changes: Partial<LiveUpdatesDraft>): Settings =>
  ({ ...saved, webhook: { ...saved.webhook, ...changes } });

// The Payload URL rule of the Live updates flow (docs/board.md "Live updates"). The stored `publicUrl` is not checked
// by settingsSchema (an older host-only value must still load), so the flow checks the raw text here: `new URL` would
// turn `https://a.example` into `https://a.example/`, hiding the missing path. A path is accepted whatever it is (a
// proxy may rewrite it to the local path); an explicit final `/` is a root path; a bare host gets a one-press `fix`.
export type PayloadUrlCheck = { ok: true; url: string } | { ok: false; error: string; fix: string | null };
export function checkPayloadUrl(text: string, localPath: string): PayloadUrlCheck {
  const url = text.trim();
  const m = /^(https?:\/\/[^\s/?#]+)([^?#]*)(.*)$/.exec(url);
  if (!m || /\s/.test(url)) return { ok: false, error: "Use an http:// or https:// address", fix: null };
  try {
    new URL(url);
  } catch {
    return { ok: false, error: "Use an http:// or https:// address", fix: null };
  }
  if (m[2] === "") return { ok: false, error: `Add the path: GitHub posts to exactly this address. Use ${m[1]}${localPath}, or end with / for the root`, fix: `${m[1]}${localPath}${m[3]}` };
  return { ok: true, url };
}

// What the Live updates row of Settings says, and its one action.
export type LiveUpdatesState = { state: "Off" | "Set up" | "Checking" | "Waiting for first delivery" | "Receiving" | "Needs repair"; action: "Set up" | "Repair" | "Manage" };
export type LiveUpdatesStatus = { listening: boolean; error: string | null; lastDelivery: number | null; lastRejected: number | null };
// The Needs repair rule: the listener failed or is down, or the last delivery was rejected after the last good one.
export const liveUpdatesNeedsRepair = (s: LiveUpdatesStatus): boolean => Boolean(s.error || !s.listening || (s.lastRejected !== null && s.lastRejected > (s.lastDelivery ?? 0)));
export function liveUpdatesState(w: Pick<Settings["webhook"], "enabled" | "secret" | "publicUrl">, s: LiveUpdatesStatus | undefined): LiveUpdatesState {
  if (!w.enabled) return { state: "Off", action: "Set up" };
  if (!w.secret || !w.publicUrl) return { state: "Set up", action: "Set up" };
  if (!s) return { state: "Checking", action: "Manage" };
  if (liveUpdatesNeedsRepair(s)) return { state: "Needs repair", action: "Repair" };
  return { state: s.lastDelivery !== null ? "Receiving" : "Waiting for first delivery", action: "Manage" };
}

// Which board lists a burst of webhook deliveries may have changed. Each entry of `events` is `event.action` (just
// `event` when the payload has no action). Check and status events only move PR cards and their summaries; a PR reads
// its linked issue's labels (Blocked, Manual), so an issue's labels, title, body, state or comments move both lists.
// Cards show GitHub's `updated_at`, which assignments, milestones, locks, review requests, auto-merge and merge-queue
// changes and inline review comments and threads also bump, so those refetch only the list of their own item (an
// issue's silent actions never move a PR card; a PR's never move an issue card). Only a new label definition touches
// no card and refetches nothing. An unknown event or action, or an entry with no action, refreshes both lists, so
// nothing new leaves a list stale.
type Scope = { issues: boolean; prs: boolean };
const BOTH: Scope = { issues: true, prs: true };
const PRS: Scope = { issues: false, prs: true };
const ISSUES: Scope = { issues: true, prs: false };
const NONE: Scope = { issues: false, prs: false };
const ISSUE_SILENT = new Set(["assigned", "unassigned", "milestoned", "demilestoned", "pinned", "unpinned", "locked", "unlocked"]);
const PR_ONLY_EVENTS = new Set(["check_run", "check_suite", "status", "workflow_run"]);
function entryScope(entry: string): Scope {
  const dot = entry.indexOf(".");
  const event = dot < 0 ? entry : entry.slice(0, dot);
  const action = dot < 0 ? "" : entry.slice(dot + 1);
  if (PR_ONLY_EVENTS.has(event)) return PRS;
  if (!action) return BOTH;
  if (event === "issues") return ISSUE_SILENT.has(action) ? ISSUES : BOTH;
  if (event === "label") return action === "created" ? NONE : BOTH;
  if (event.startsWith("pull_request")) return PRS; // pull_request, _review, _review_comment, _review_thread
  return BOTH;
}
export function webhookScopes(events: string[]): Scope {
  if (events.length === 0) return { ...BOTH };
  const out = { issues: false, prs: false };
  for (const e of events) {
    const s = entryScope(e);
    out.issues ||= s.issues;
    out.prs ||= s.prs;
  }
  return out;
}
// Merges the scopes of webhook bursts that arrive close together into one refresh (client/Screen.tsx). Scopes are
// OR-ed, never replaced; the flush runs `quietMs` after the last push but never later than `maxMs` after the first, so
// a delivery shows within about 2 s however busy the repository is. `cancel` drops a pending flush (unmount).
export type ScopeMerger = { push(scopes: { issues: boolean; prs: boolean }): void; cancel(): void };
export type MergerTimers = { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void; now(): number };
const realTimers: MergerTimers = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>), now: () => Date.now() };
export function createScopeMerger(
  flush: (scopes: { issues: boolean; prs: boolean }) => void,
  opts: { quietMs?: number; maxMs?: number; timers?: MergerTimers } = {},
): ScopeMerger {
  const quietMs = opts.quietMs ?? 1000;
  const maxMs = opts.maxMs ?? 2000;
  const timers = opts.timers ?? realTimers;
  let pending: { issues: boolean; prs: boolean } | null = null;
  let first = 0;
  let handle: unknown = null;
  const run = () => {
    handle = null;
    const scopes = pending;
    pending = null;
    if (scopes) flush(scopes);
  };
  return {
    push(scopes) {
      const now = timers.now();
      if (pending) { pending = { issues: pending.issues || scopes.issues, prs: pending.prs || scopes.prs }; if (handle !== null) timers.clear(handle); }
      else { pending = { ...scopes }; first = now; }
      handle = timers.set(run, Math.max(0, Math.min(quietMs, first + maxMs - now)));
    },
    cancel() {
      if (handle !== null) timers.clear(handle);
      handle = null;
      pending = null;
    },
  };
}
// Refreshes the Requests list and syncs submitted issues' type, GitHub status and APM state from GitHub.
export const refreshRequests = defineRpc({ name: "apm.requests.refresh", input: z.object({}), output: z.object({ ok: z.literal(true) }) });
