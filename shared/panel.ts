// The APM status panel (docs/design.md section 9): the shapes the server reads from
// `apm-flow engine panel --json` and `apm-flow config --sources --json`, and the pure steps the panel draws from them.
// No Node imports: the client loads it. The RPC contracts are in contracts.ts.
import { z } from "zod";
import { poolName } from "./burn-rate.ts";
import { followUpRefSchema, followUpReportSchema, type FollowUpRef } from "./follow-up-report.ts";
import { shortSha as rawShortSha } from "./helpers.mjs";
import { FOR_YOU_CATEGORIES } from "./for-you.mjs";
import { showValue } from "./panel-settings.ts";
import { supervisorCardStatusSchema } from "./panel-supervisor.ts";
import { isQuotaPause, pauseOutranks, pauseRank, providerMode } from "./provider-pause.ts";
import { wireMessageSchema } from "./wire-message.ts";
import { hhmm, localParts, sameLocalDay } from "./time-zone.mjs";
import { permissionEntrySchema, ruleListSchema } from "./permission-panel.ts";
import { ENGLISH, type Translate, type Values } from "./i18n/render.mjs";
import type { KitMessageKey } from "./i18n/catalogs/en.mjs";
export {
  CONFIG_GROUPS, OVERRIDE_FOR, capacityRows, canStepDown, changeErrors, configRows, groupOf, homeOfKey, isStepperKey, overrideUntil, parseValue, REPO_FILE, repoFileOf, resetLayerOf, saveTargetOf, showValue, splitSave, stepMin, stepText, stepValue, valueAt,
  type ConfigGroup, type ConfigRow, type KeyHome, type OverrideFor, type SaveSplit, type SaveTarget,
} from "./panel-settings.ts";
import { inFlightIssueRowSchema, inFlightRowSchema, probeFactSchema } from "./in-flight-wire.ts";
import { PROBE_WAIT_DETAIL, probeHeld, probeOf, recoveringLine } from "./probe-view.ts";
import { nonBlockingSchema, userWaitSuspendedSchema } from "./non-blocking.ts";
export { inFlightAdmissionFactSchema, inFlightInboxSchema, inFlightIssueRowSchema, inFlightMergeSchema, inFlightReviewersSchema, inFlightRowSchema, inFlightStageSchema, inFlightWaitSchema, type InFlightAdmissionFact, type InFlightInbox, type InFlightIssueRow, type InFlightMerge, type InFlightReviewers, type InFlightRow, type InFlightWait } from "./in-flight-wire.ts";
export {
  formatNonBlockingWait, NON_BLOCKING_DEFAULT_MINUTES, NON_BLOCKING_MAX_MINUTES, NON_BLOCKING_MIN_MINUTES,
  nonBlockingSchema, parseNonBlockingWait, userWaitSuspendedSchema,
  type NonBlockingState, type UserWaitSuspended,
} from "./non-blocking.ts";

/* ---------- Shapes ---------- */

// `followUp`: the id of the follow-up a `follow-up` run reports on (absent in a panel from an older engine).
const ref = z.object({ issue: z.number().nullable().optional(), pr: z.number().nullable().optional(), followUp: z.string().nullable().optional() }).nullable();
const untilSchema = z.union([z.string(), z.object({ labelled: z.string() })]).nullable().optional();

export const stoppedRunSchema = z.object({
  run: z.string(), role: z.string(), phase: z.string().nullable().optional(),
  issue: z.number().nullable().optional(), pr: z.number().nullable().optional(),
  attempt: z.number().optional(), provider: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(), backendKind: z.string().nullable().optional(),
});
export type StoppedRun = z.infer<typeof stoppedRunSchema>;

export const runtimeEntrySchema = z.object({
  id: z.string(), kind: z.enum(["override", "pause", "hold", "defer", "rule", "unattended-allow", "drain"]), at: z.string(), by: z.string(),
  reason: z.string().optional(), until: untilSchema, scope: z.unknown().optional(), key: z.string().optional(), value: z.unknown().optional(),
  provider: z.string().optional(), drain: z.boolean().optional(), noNew: z.boolean().optional(), autoResumeOnQuota: z.boolean().optional(), quotaArmed: z.boolean().optional(), quotaTargets: z.array(z.string()).optional(), hard: z.boolean().optional(), stopped: z.array(stoppedRunSchema).optional(),
  issue: z.number().optional(), pr: z.number().optional(), text: z.string().optional(), expired: z.boolean().optional(),
  role: z.string().optional(), run: z.string().optional(),
  paused: z.boolean().optional(), closing: z.boolean().optional(), waitFor: z.array(z.number().int().min(1)).optional(),
  // A hold's work title (the panel adds it from the snapshot) and what a stall hold records: the signal that lifts it and its decision.
  title: z.string().nullable().optional(),
  release: z.object({ signal: z.string(), target: z.number().nullable().optional(), since: z.string().optional() }).optional(),
  decision: z.string().optional(), stall: z.unknown().optional(),
});
export type RuntimeEntry = z.infer<typeof runtimeEntrySchema>;

export const queueReasonSchema = z.object({
  substate: z.string(),
  kind: z.string(),
  pool: z.string(),
  provider: z.string().nullable().optional(),
  observedAt: z.string().nullable().optional(),
  retryAt: z.string().nullable().optional(),
  resetsAt: z.string().nullable().optional(),
  failures: z.number().optional(),
  detail: z.string().nullable().optional(),
});
export type QueueReason = z.infer<typeof queueReasonSchema>;

export const denialSchema = z.object({ shape: z.string(), rule: z.string() });
export type Denial = z.infer<typeof denialSchema>;

// A compact `apm.runs` row leaves out each null field (`compactRun` in server/compact.ts), so each one defaults to null here.
const handoffTargetSchema = z.object({ target: z.string(), available: z.boolean(), detail: z.string().nullable() });
export type HandoffTarget = z.infer<typeof handoffTargetSchema>;

export const runRowSchema = z.object({
  run: z.string(), role: z.string(), phase: z.string().nullable().optional(), ref: ref.default(null), state: z.string(), attempt: z.number(),
  provider: z.string().nullable().default(null), model: z.string().nullable().default(null),
  // The title of the issue or PR the run works on, and whether the run holds a capacity slot (older engines send neither).
  title: z.string().nullable().optional(), slot: z.boolean().optional(),
  startedBy: z.object({ kind: z.string(), cause: z.string().nullable().optional(), by: z.string().optional() }).passthrough().nullable().default(null),
  times: z.record(z.string(), z.string().nullable()), note: z.string().nullable().default(null), agentId: z.string().nullable().default(null),
  result: z.object({ status: z.string().nullable().default(null), summary: z.string().nullable().default(null) }).nullable().default(null),
  delivery: z.object({
    source: z.string().nullable().default(null), checked: z.unknown().nullable().optional(), lastError: z.string().nullable().default(null), publishError: z.string().nullable().default(null),
    // What each turn that ended without a report left behind (workflow/lib/engine/evidence.mjs).
    evidence: z.array(z.object({ at: z.string(), seconds: z.number().nullable(), text: z.string().nullable(), error: z.string().nullable() })).nullable().optional(),
  }).nullable().default(null),
  denials: z.array(denialSchema).nullable().optional(),
  routed: z.object({ at: z.string().optional(), next: z.string().optional(), by: z.string().optional() }).passthrough().nullable().default(null),
  queueReason: queueReasonSchema.nullable().optional(),
  // A run waiting for quota: the other providers of the profile it can be handed off to, with their quota now.
  handoff: z.array(handoffTargetSchema).nullable().optional(),
  // Non-blocking mode: a run suspended while waiting on user judgment (slot released), or answered and queued to resume.
  userWaitSuspended: userWaitSuspendedSchema.nullable().optional(),
});
export type RunRow = z.infer<typeof runRowSchema>;

// A decision (docs/architecture-v3 section 10): implementer-handoff (a model change, maintainer-only), quota-handoff (a run
// waiting 2 hours for quota, moved to another provider or kept waiting, maintainer-only), stalled
// (retry or hold), host-fault (repeated Paseo connection errors at start, one card; retry is maintainer-only) or ask (a worker's question, maintainer-only; context.role is the worker). Its facts and each
// option's effect are shown on the card; the recommendation, when someone made one, is the primary button. An option
// with needsNote is answered only with a note.

// A compact `apm.inbox` card (`compactInbox` in server/compact.ts) keeps `id`, `ref`, `at`, plus optional `key`,
// `target`, and `notifySupervisor` when set, so the other fields default here: the shell reads the inbox for counts
// and placement, and the Needs you card reads `apm.for-you`.
export const decisionSchema = z.object({
  id: z.string(), kind: z.string().default(""), key: z.string().optional(), target: z.string().optional(), title: z.string().nullable().optional(), titleMsg: wireMessageSchema.nullable().optional(),
  question: z.string().default(""), questionMsg: wireMessageSchema.nullable().optional(),
  // Why the engine refused the last answer (it reopened the card); `question` still ends with the same line.
  refused: z.string().nullable().optional(),
  facts: z.object({ original: z.string().nullable(), proposed: z.string().nullable(), quota: z.string().nullable(), failure: z.object({ summary: z.string().nullable(), error: z.string().nullable(), run: z.string().nullable(), report: z.string().nullable(), denials: z.array(denialSchema).nullish() }).nullish() }).nullable().default(null),
  options: z.array(z.object({ id: z.string(), label: z.string(), labelMsg: wireMessageSchema.nullable().optional(), effect: z.string(), effectMsg: wireMessageSchema.nullable().optional(), maintainerOnly: z.boolean().optional(), needsNote: z.boolean().optional(), pros: z.array(z.string()).optional(), cons: z.array(z.string()).optional(), allows: z.object({ pattern: z.string(), run: z.string() }).optional() })).default([]), ref, run: z.string().nullable().default(null), agentId: z.string().nullable().optional(), at: z.string(),
  context: z.object({
    followUp: z.string().regex(/^fu-\d+$/).optional().catch(undefined),
    role: z.string().nullable().optional(),
    shape: z.string().nullable().optional(),
    pattern: z.string().nullable().optional(),
    count: z.number().nullable().optional(),
    rule: z.string().nullable().optional(),
  }).nullable().optional(),
  maintainerOnly: z.boolean().default(false), notifySupervisor: z.boolean().optional(), notifyOverseer: z.boolean().optional(), recommendation: z.object({ option: z.string(), why: z.string(), by: z.string().nullable(), at: z.string() }).nullable().default(null),
});
// What `apm-flow work handback <n> --check --json` prints (workflow/lib/engine/handback-check.mjs): the agent the engine
// would bind, why it refuses, the evidence the PR body lacks, the state problems, what the engine will do and the
// sessions it suggests. The board reads it before the write.
export const handbackCheckSchema = z.object({
  ok: z.boolean(),
  agent: z.string().nullable(),
  refused: z.array(z.string()),
  missing: z.array(z.string()),
  state: z.object({ problems: z.array(z.string()) }).passthrough(),
  actions: z.array(z.string()),
  suggestions: z.array(z.object({ option: z.string(), agentId: z.string(), title: z.string().nullable() })),
});
export type HandbackCheck = z.infer<typeof handbackCheckSchema>;
// The hand-back check as the board gets it: `engine: false` when this host runs no engine for the repository (the label toggle).
export const handbackCheckResultSchema = z.union([z.object({ engine: z.literal(false) }), handbackCheckSchema.extend({ engine: z.literal(true) })]);

export const askQuestionOptionSchema = z.object({
  label: z.string(),
  description: z.string().nullable().optional(),
});
export const askQuestionItemSchema = z.object({
  question: z.string(),
  header: z.string().nullable().optional(),
  options: z.array(askQuestionOptionSchema).default([]),
  multiSelect: z.boolean().default(false),
  allowFreeText: z.boolean().default(true),
});
export const askQuestionSchema = z.object({
  questions: z.array(askQuestionItemSchema),
  input: z.record(z.string(), z.unknown()).optional(),
});
export const askDeliveryErrorSchema = z.object({
  message: z.string(),
  at: z.string(),
});
// The draft a held filing would file; the board sends it back with the answer as what the maintainer saw.
export const askDraftSchema = z.object({ repo: z.string().nullable(), title: z.string().nullable().optional(), type: z.string().nullable().optional(), labels: z.array(z.string()).optional(), body: z.string().nullable().optional(), error: z.string().optional(), file: z.string().nullable().optional(), noEdit: z.string().nullable().optional() });
export type AskDraft = z.infer<typeof askDraftSchema>;
// A compact `apm.inbox` permission keeps `run`, `request`, `role`, `ref` and `at`; the other fields default.
export const askSchema = z.object({
  run: z.string(), request: z.string(), role: z.string(), provider: z.string().nullable().default(null), model: z.string().nullable().default(null), ref, agentId: z.string().nullable().default(null),
  subject: z.string().nullable().default(null), rule: z.string().nullable().default(null), pattern: z.string().nullable().default(null), at: z.string().nullable().default(null),
  kind: z.enum(["permission", "question"]).optional(),
  question: askQuestionSchema.nullable().optional(),
  deliveryError: askDeliveryErrorSchema.nullable().optional(),
  // A held wait (`intake-file`: an `apm-flow request file`) and the draft it would file; `error` when the draft cannot be read.
  held: z.string().nullable().optional(),
  draft: askDraftSchema.nullable().optional(),
  // The Autopilot supervisor could not decide and left the request to the maintainer (`supervisor answer … ask`).
  supervisor: z.object({ note: z.string(), by: z.string(), at: z.string() }).nullable().optional(),
});
export type Ask = z.infer<typeof askSchema>;
// The maintainer's edit of a held filing's draft (what `engine permission … once --draft` takes).
export const intakeDraftEditSchema = z.object({ title: z.string().optional(), type: z.string().nullable().optional(), labels: z.array(z.string()).optional(), body: z.string().optional() });
export type IntakeDraftEdit = z.infer<typeof intakeDraftEditSchema>;
export type Decision = z.infer<typeof decisionSchema>;

// history: the engine's recent readings of the window (5-minute samples, up to 12 hours); an older engine or a compact
// status event sends none. speed: the scalar burn speed from those readings, sent by a compact status event so the
// client can still apply the 20-minute staleness rule without the full history.
export const usageSampleSchema = z.object({ at: z.number(), usedPercent: z.number() });
export const windowSpeedSchema = z.object({ perMinute: z.number(), at: z.number() });
// pool: the agy pool the window bills to (null when none); blocked: the quota gate treats it as unusable. Both optional for an older engine.
const windowSchema = z.object({ id: z.string().nullish(), name: z.string(), usedPercent: z.number().nullable(), resetsAt: z.string().nullable(), pool: z.string().nullish(), blocked: z.boolean().nullish(), history: z.array(usageSampleSchema).optional(), speed: windowSpeedSchema.nullable().optional() });
export const providerSchema = z.object({
  name: z.string(), allowed: z.boolean(), running: z.array(z.object({ run: z.string(), role: z.string(), ref, provider: z.string().nullable().optional() })),
  targets: z.array(z.string()).optional(),
  pause: runtimeEntrySchema.nullable(), quota: z.object({
    error: z.string().nullable(), windows: z.array(windowSchema), plan: z.string().nullish(),
    poolWindows: z.record(z.string(), z.array(windowSchema)).optional(),
  }).nullable(),
  // The quota gate admission applies on Paseo's usage (kind: threshold when not available); null: no target names it.
  status: z.object({ available: z.boolean(), kind: z.string().nullable(), detail: z.string().nullable(), pausePercent: z.number().nullable(), resetsAt: z.string().nullable(), probe: probeFactSchema.optional() }).nullable().optional(),
});
export type ProviderBlock = z.infer<typeof providerSchema>;

export function providerPauses(
  providers: readonly (ProviderBlock & { pauses?: readonly RuntimeEntry[] })[],
  runtime: readonly RuntimeEntry[] | null,
) {
  const pauses = new Map<string, RuntimeEntry>();
  const entries = runtime ?? providers.flatMap(({ pause, pauses: list }) => [
    ...(list ?? []),
    ...(pause ? [pause] : []),
  ]);
  for (const entry of entries) {
    if (entry.kind !== "pause" || entry.expired || !entry.provider) continue;
    const held = pauses.get(entry.provider);
    if (!held || pauseOutranks(entry, held)) pauses.set(entry.provider, entry);
  }
  return pauses;
}

export function providerTiles(
  providers: ProviderBlock[],
  pauses: ReadonlyMap<string, RuntimeEntry>,
  pauseFor = (key: string) => pauses.get(key) ?? null,
) {
  return providers.flatMap((provider) => {
    const targets = provider.targets;
    const quota = provider.quota;
    const prefix = `${provider.name}:`;
    const pools = new Set(targets?.length
      ? targets.map((target) => target === provider.name ? "" : target.slice(prefix.length))
      : quota?.windows.map((w) => w.pool ?? ""));
    // A bare base tile is redundant next to the same base's pool tiles (the engine normalizes its own `targets`
    // the same way, but an older engine can still send the mix): the pools already track the base separately.
    // A bare-only profile keeps its single tile, and a pool tile inherits a base-wide pause below.
    if (targets?.length && pools.has("") && [...pools].some((p) => p !== "")) pools.delete("");
    if (!pools.size) pools.add("");
    if (targets?.length) {
      // Keep an exact Resume control for pools dropped by the profile.
      for (const key of pauses.keys()) {
        if (key.startsWith(prefix) && pauseFor(key)) pools.add(key.slice(prefix.length));
      }
    }
    return [...pools].map((pool) => {
      const key = poolName(provider.name, pool);
      let pause = pauseFor(key) ?? (pool ? pauseFor(provider.name) : null);
      // A person's pause on the base stops its pools too, also when a pool holds only the engine's quota pause.
      if (pool && pause && isQuotaPause(pause)) {
        const base = pauseFor(provider.name);
        if (base && !isQuotaPause(base)) pause = base;
      }
      // Older engines can report a pool pause without reporting the pool's quota.
      if (!targets?.length && !pause && !pool && pools.size === 1) {
        for (const candidate of pauses.keys()) {
          if (!candidate.startsWith(prefix)) continue;
          pause = pauseFor(candidate);
          if (pause) break;
        }
      }
      let tileQuota = quota;
      if (quota && (targets?.length || pool || pools.size > 1)) {
        let windows = quota.poolWindows?.[key];
        if (!windows) {
          windows = quota.windows.filter((w) => (w.pool ?? "") === pool);
          if (!windows.length && pool && targets?.includes(key)) windows = quota.windows.filter((w) => !w.pool);
        }
        tileQuota = { ...quota, windows };
      }
      // Each tile shows its own pool's runs: an exact target match, plus runs with no recorded provider (older
      // engines) and bare-base runs, which bill the shared account behind every pool of the base.
      const runs = provider.running.filter((r) => r.provider == null || r.provider === key || r.provider === provider.name);
      return {
        key,
        block: { ...provider, pause, quota: tileQuota, running: runs },
      };
    });
  });
}

export const promotionSchema = z.object({
  at: z.string(),
  issue: z.number(),
  title: z.string().nullable().optional(),
  why: z.string(),
  quota: z.string(),
});
export const relaySchema = z.object({
  at: z.string(),
  issue: z.number(),
  relayedBy: z.string().nullable(),
  origin: z.string().nullable(),
  text: z.string(),
});
export const narrativeSchema = z.object({ at: z.string(), by: z.string().nullable(), now: z.string(), stuck: z.string(), needs: z.string(), watch: z.string().nullable() });
export type Narrative = z.infer<typeof narrativeSchema>;
export const watchFactSchema = z.object({ key: z.string(), kind: z.string(), issue: z.number().nullable(), pr: z.number().nullable(), text: z.string(), since: z.string().nullable() });
export type WatchFact = z.infer<typeof watchFactSchema>;
export const watchSchema = z.object({ at: z.string().nullable(), digest: z.string().nullable(), facts: z.array(watchFactSchema) });
export const modelRateSchema = z.object({ role: z.string(), provider: z.string(), model: z.string().nullable(), runs: z.number(), noReport: z.number(), rate: z.number() });

// The merge queue record (workflow/spec/merge.md section 3a): one entry per PR that waits to merge, plus the 2 most
// recent merges. Null: the engine has not written a record.
export const MERGE_STAGES = ["merging", "syncing", "next", "backing-off", "held"] as const;
export type MergeStage = (typeof MERGE_STAGES)[number];
// The stages of a PR outside the queue (`holds`): what keeps it from being queued. An old record may also list them in `prs`.
export const HOLD_STAGES = [...MERGE_STAGES, "refused", "stale-approval", "awaiting-approval", "waiting", "unknown"] as const;
export const MERGE_ATTEMPTS = 5;
export const mergeEntrySchema = z.object({
  pr: z.number(), issue: z.number().nullable().optional(), title: z.string().nullable().optional(),
  head: z.string().nullable(), approvedHead: z.string().nullable().default(null), approvedBy: z.string().nullable().optional(),
  approvedVia: z.enum(["supervisor", "maintainer"]).nullable().optional(),
  // A compact `apm.inbox` entry sends `why` only where the placement reads it (a hold, or a queue entry in stage `held`).
  stage: z.enum(HOLD_STAGES), code: z.string().nullable().optional(), why: z.string().default(""), clears: z.string().nullable().optional(), needsYou: z.boolean(),
  step: z.object({ n: z.number(), of: z.number(), doing: z.string() }).nullable().optional(),
  attempts: z.number().nullable().optional(), until: z.string().nullable().optional(), partial: z.boolean().optional(),
  // A PR whose branch maps to no issue (no implementer), the issue its closing reference links it to (a verifier runs
  // for it), and the open PRs on the same issue family.
  outside: z.boolean().optional(), linkedBy: z.string().nullable().optional(), linkedIssue: z.number().nullable().optional(),
  duplicateOf: z.array(z.number()).optional(),
  // FIFO place of a queued PR: 1-based `position`, ordered by `enqueuedAt` (ISO time).
  position: z.number().optional(), enqueuedAt: z.string().optional(),
});
export type MergeEntry = z.infer<typeof mergeEntrySchema>;
const mergedFacts = { commits: z.number().optional(), additions: z.number().optional(), deletions: z.number().optional(), priority: z.string().optional(), epic: z.boolean().optional(), rework: z.number().optional() }; // optional: an older engine has none
export const mergeQueueSchema = z.object({
  v: z.number().optional(), at: z.string().nullable().optional(), snapshotAt: z.string().nullable().default(null), paused: z.string().nullable().optional(),
  prs: z.array(mergeEntrySchema),
  holds: z.array(mergeEntrySchema).default([]),
  // The PRs that left the queue in the last 15 minutes, with the reason.
  recent: z.array(z.object({ pr: z.number(), issue: z.number().nullable().optional(), reason: z.string(), at: z.union([z.string(), z.number()]) })).optional(),
  merged: z.array(z.object({ pr: z.number(), issue: z.number().nullable().optional(), title: z.string().nullable().optional(), sha: z.string().nullable().optional(), at: z.union([z.string(), z.number()]), ...mergedFacts })).default([]),
});
export type MergeQueue = z.infer<typeof mergeQueueSchema>;

// A job waiting in the engine's queue.json (panel `queued`): `reasons` is admission's refusal, empty until its first try.
export const queuedJobSchema = z.object({
  role: z.string().nullable().default(null), phase: z.string().nullable().default(null), issue: z.number().nullable().default(null), pr: z.number().nullable().default(null),
  // The follow-up a `follow-up` job reports on; null for other jobs and in a panel from an older engine.
  followUp: z.string().nullable().optional(),
  attempt: z.number().default(1), at: z.string().nullable().default(null), reasons: z.array(z.string()).default([]), reasonFacts: z.array(z.unknown().nullable()).optional(), selfClearing: z.boolean().default(false),
  // A refused bound implementer whose pinned provider cannot take work: its pinned provider, quota reset time, and eligible handoff targets.
  provider: z.string().nullable().optional(),
  resetsAt: z.string().nullable().optional(),
  handoff: z.array(handoffTargetSchema).nullable().optional(),
});
export type QueuedJob = z.infer<typeof queuedJobSchema>;

// `engine panel --json` (workflow/lib/engine/panel.mjs).
const supervisorSchema = z.object({
  id: z.string().nullable(),
  host: z.string().nullable(),
  since: z.string().nullable(),
  seen: z.string().nullable(),
  agentId: z.string().nullable(),
  online: z.boolean(),
  authorizePending: z.boolean().optional(),
  needsAuthorization: z.boolean().optional(),
  claim: z.object({ agentId: z.string(), bound: z.boolean() }).optional(), // the chat with the fresh claim; bound: autopilot rights are already its own
  waiting: z.string().nullable().optional(),
  quiet: z.object({ until: z.string().nullable(), reason: z.string(), provider: z.string().nullable().optional(), cause: z.literal("probe").optional(), probe: probeFactSchema.optional() }).optional(), // the provider is out of quota or paused: no brief until `until`
  stale: z.object({
    pending: z.number(),
    oldestAt: z.string(),
    lastDeliveredAt: z.string().nullable(),
  }).nullable().optional(), // briefs wait too long with no delivery: the board shows a warning banner
  previousAgentId: z.string().nullable().optional(),
  provider: z.string().nullable().optional(),
  providerReason: z.string().optional(),
});

export { SUPERVISOR_CARD_STATES, supervisorCardStatusSchema, type SupervisorCardState, type SupervisorCardStatus } from "./panel-supervisor.ts";
export const forYouCategorySchema = z.enum(FOR_YOU_CATEGORIES as [typeof FOR_YOU_CATEGORIES[number], ...typeof FOR_YOU_CATEGORIES[number][]]);
export const supervisorHandledSchema = z.object({
  key: z.string(),
  kind: z.enum(["permission", "decision", "pr"]),
  // The supervisor never handles a follow-up card, so a handled card has no `followUp` category.
  category: forYouCategorySchema.exclude(["followUp"]),
  title: z.string().nullable(),
  summary: z.string().nullable(),
  ref: z.object({ issue: z.number().nullable().optional(), pr: z.number().nullable().optional() }).nullable().default(null),
  pr: z.number().nullable().default(null),
  head: z.string().nullable().default(null),
  at: z.string(),
  supervisorStatus: supervisorCardStatusSchema,
});export type SupervisorHandled = z.infer<typeof supervisorHandledSchema>;
export const supervisorInboxSchema = z.object({
  byKey: z.record(z.string(), supervisorCardStatusSchema),
  handled: z.array(supervisorHandledSchema),
  quietPrStatus: supervisorCardStatusSchema.optional(),
});
export type SupervisorInbox = z.infer<typeof supervisorInboxSchema>;

// One follow-up record for the board (workflow/lib/engine/panel.mjs `followUpRows`). It leaves out `question` and `hints`.
export { followUpReportSchema, followUpRefSchema, type FollowUpRef };
export const followUpRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  // A compact row (`compactFollowUp` in server/for-you.ts) leaves out each null field and the report fields no view reads.
  subject: z.number().nullable().default(null),
  schedule: z.object({ time: z.string(), days: z.array(z.string()) }).nullable().default(null),
  scheduleOn: z.boolean().default(false),
  nextReportAt: z.string().nullable().default(null),
  lastSkip: z.object({ at: z.string(), reason: z.string() }).nullable().default(null),
  seenAt: z.string().nullable().default(null),
  reports: z.array(followUpReportSchema).default([]),
});
export type FollowUpRow = z.infer<typeof followUpRowSchema>;

export const panelSchema = z.object({
  at: z.string(),
  // The follow-up records; absent in a panel from an older engine.
  followUps: z.array(followUpRowSchema).optional(),
  health: z.object({
    host: z.string().optional(), lastTick: z.string().optional(), durationMs: z.number().optional(), error: z.string().nullable().optional(), intervalSeconds: z.number().optional(), minTickGapSeconds: z.number().optional(),
    rateLimit: z.object({ limit: z.number(), remaining: z.number(), resetAt: z.string().nullable().optional(), cost: z.number().nullable().optional(), identity: z.string().optional() }).nullable().optional(),
    rateLimitBackoff: z.object({ attempts: z.number(), until: z.string(), at: z.string().optional() }).nullable().optional(),
  }).passthrough().nullable(),
  stale: z.boolean().nullable(),
  // Engine health alerts (workflow/lib/engine/tick.mjs engineAlerts); absent in a panel from an older engine.
  // `msg` is absent in a panel from an older engine; callers fall back to `text`.
  alerts: z.array(z.object({ kind: z.enum(["stale", "slow-tick"]), text: z.string(), msg: wireMessageSchema.optional() })).optional(),
  overseerMode: z.enum(["on", "recommend", "off"]).optional(), // legacy: a panel from an older engine
  supervisorMode: z.enum(["idle", "copilot", "autopilot"]).optional(),
  supervisorDeadLetters: z.number().optional(), // events the supervisor never acked within the delivery window
  supervisorInbox: supervisorInboxSchema.nullable().optional(), // autopilot card status and 10-minute handled list; null outside autopilot
  overseer: supervisorSchema.nullable().optional(), // legacy: a panel from an older engine
  supervisor: supervisorSchema.nullable().optional(),
  nonBlocking: nonBlockingSchema.optional(),
  // The host start budget (workflow/lib/engine/host-load.mjs hostThrottle): little CPU headroom, one new start per
  // window. null or absent: no limit (or a panel from an older engine).
  hostThrottle: z.object({ at: z.string(), cpuPercent: z.number(), limit: z.number(), left: z.number(), reason: z.string() }).nullable().optional(),
  // The fseventsd memory while it is over its limit (host-load.mjs hostFseventsd): a signal, no pause. null or absent:
  // none (or a panel from an older engine).
  hostFseventsd: z.object({ at: z.string(), rssMB: z.number(), limitMB: z.number() }).nullable().optional(),
  preflight: z.object({ at: z.string().nullable(), failed: z.array(z.object({ id: z.string(), level: z.string(), detail: z.string(), fix: z.string().nullable(), command: z.string().nullable().optional() })) }).nullable(),
  profile: z.object({ name: z.string().nullable(), overrides: z.number() }),
  runtime: z.array(runtimeEntrySchema),
  runtimeError: z.string().nullable(),
  decisions: z.array(decisionSchema),
  permissions: z.array(askSchema),
  noVerdict: z.array(z.object({ pr: z.number(), issue: z.number().nullable().default(null), title: z.string().nullable().default(null), since: z.string().nullable().default(null), waiting: z.string().nullable().default(null), selfClearing: z.boolean().default(false) })),
  toApprove: z.array(z.object({ pr: z.number(), title: z.string().nullable(), head: z.string().nullable() })),
  mergeQueue: mergeQueueSchema.nullable().default(null),
  runs: z.array(runRowSchema),
  // The 24 h window's size, how many of its runs `runs` leaves out and the cursor to read them from (`apm.runs.page`).
  runsTotal: z.number().default(0),
  runsMore: z.number().default(0),
  runsCursor: z.string().nullable().default(null),
  // Epoch ms of the issues opened and the PRs merged in the 24 h window; the sidebar counts its local "today" from them.
  day: z.object({ opened: z.array(z.number()).default([]), merged: z.array(z.number()).default([]) }).default({ opened: [], merged: [] }),
  attention: z.number(),
  capacity: z.array(z.object({ role: z.string(), active: z.number(), max: z.number() })),
  providers: z.array(providerSchema),
  queue: z.number(),
  queued: z.array(queuedJobSchema).default([]),
  signals: z.number(),
  promotions: z.array(promotionSchema).default([]),
  relays: z.array(relaySchema).default([]),
  // The standby supervisor's last status (apm-flow supervisor say), the engine's watch facts and the report rates per
  // role x provider x model (workflow/lib/engine/watch.mjs).
  narrative: narrativeSchema.nullable().default(null),
  outbox: z.array(narrativeSchema).default([]),
  watch: watchSchema.default({ at: null, digest: null, facts: [] }),
  models: z.array(modelRateSchema).default([]),
});
export type Panel = z.infer<typeof panelSchema>;

// What the engine host knows of a repository (server/engine-host.ts status()).
export const hostSchema = z.object({ checkout: z.string().nullable(), running: z.boolean(), lastTick: z.number().nullable(), error: z.string().nullable() });
export type HostState = z.infer<typeof hostSchema>;

export const outboxSummarySchema = z.object({ count: z.number(), newestAt: z.string().nullable() });
export type OutboxSummary = z.infer<typeof outboxSummarySchema>;

// apm.engine.status: the header, providers and capacity. error: the panel could not be read (the CLI failed).
export const engineStatusSchema = z.object({
  repo: z.string(), at: z.string(), host: hostSchema.nullable(), error: z.string().nullable(),
  panel: panelSchema.pick({ health: true, stale: true, alerts: true, supervisorMode: true, supervisorDeadLetters: true, supervisor: true, nonBlocking: true, hostThrottle: true, hostFseventsd: true, preflight: true, profile: true, providers: true, capacity: true, attention: true, queue: true, narrative: true, outbox: true, watch: true, models: true }).extend({ outboxSummary: outboxSummarySchema.optional() }).nullable(),
  pauses: z.array(runtimeEntrySchema),
  overrides: z.array(runtimeEntrySchema),
  openDecisions: z.number(), // only the decisions routed to the supervisor (notifySupervisor is not false)
  counts: z.object({ runs: z.number(), waits: z.number() }),
});
export type EngineStatus = z.infer<typeof engineStatusSchema>;
// A compact event (`compact: true`, server/compact.ts) leaves out each empty or default field, so each one defaults here:
// both a compact and a full event parse with the same schema.
export const inboxSchema = z.object({ repo: z.string(), decisions: z.array(decisionSchema).default([]), permissions: z.array(askSchema).default([]), noVerdict: panelSchema.shape.noVerdict.default([]), mergeQueue: mergeQueueSchema.nullable().default(null), supervisorMode: panelSchema.shape.supervisorMode, supervisorInbox: supervisorInboxSchema.nullable().optional(), error: z.string().nullable().default(null) });
export type Inbox = z.infer<typeof inboxSchema>;
export const runsFeedSchema = z.object({ repo: z.string(), runs: z.array(runRowSchema).default([]), runsTotal: z.number().default(0), runsMore: z.number().default(0), runsCursor: z.string().nullable().default(null), queued: z.array(queuedJobSchema).default([]), error: z.string().nullable().default(null) });
// How many older runs one `apm.runs.page` reads.
export const RUNS_PAGE = 50;
// One page of older runs (`engine runs --rows`): `more` runs remain after it, `cursor` is where the next page starts.
// `restarted` marks a page that restarted at the first row because `before` named no stored run (the run left the page
// set or storage): the client drops its old pages. A first page read with no `before` leaves it unset.
export const runsPageSchema = z.object({ runs: z.array(runRowSchema), more: z.number(), cursor: z.string().nullable(), restarted: z.boolean().optional() });
export type RunsPage = z.infer<typeof runsPageSchema>;
// One page of the attention rows (`engine runs --rows --attention --json`): the runs `attentionRuns` selects, admitted
// time descending, then run id descending, from the live run set (the index plus the card facts, no history read).
export const attentionPageSchema = z.object({ runs: z.array(runRowSchema), more: z.number(), cursor: z.string().nullable(), restarted: z.boolean().optional() });
export type AttentionPage = z.infer<typeof attentionPageSchema>;
// The live panel (`engine panel --live --json`, workflow/lib/engine/panel.mjs `livePanelState`): the same shape as the
// full panel, with `live: true` marking it. It carries the live run set only: history fields hold the live count with a
// null cursor (`runsMore: 0`), `day.merged` is populated from `merge-queue.json`'s `dayMerged`, `promotions` and `relays` are empty, `models` covers the live set, and
// `mergeQueue` is the queue view (`queueViewOf`): `merged` holds the 2 newest merges, `prs` leaves out the PRs merged in the last 15 minutes, and there is no `dayMerged`.
export const livePanelSchema = panelSchema.extend({ live: z.literal(true).optional() });
export type LivePanel = z.infer<typeof livePanelSchema>;
// The parts of the live panel (`engine panel --live --part <name>`, the `panel-<name>` ops of `engine serve`): the fields
// of `livePanelState` that one subscription reads. `liveRuns` counts the live runs (the status part carries no run rows).
export const liveStatusSchema = panelSchema.pick({ at: true, health: true, stale: true, alerts: true, supervisorMode: true, supervisorDeadLetters: true, supervisor: true, nonBlocking: true, hostThrottle: true, hostFseventsd: true, preflight: true, profile: true, runtime: true, narrative: true, outbox: true, watch: true, models: true, decisions: true, permissions: true, mergeQueue: true, attention: true, capacity: true, providers: true, queue: true }).extend({ liveRuns: z.number() });
export const liveInboxSchema = panelSchema.pick({ at: true, followUps: true, decisions: true, permissions: true, noVerdict: true, mergeQueue: true, supervisorMode: true, supervisorInbox: true });
export const forYouItemSchema = z.discriminatedUnion("kind", [
  z.object({
    key: z.string(),
    category: z.enum(["question", "approval"]),
    kind: z.literal("permission"),
    ask: askSchema,
    supervisorStatus: supervisorCardStatusSchema.optional(),
  }),
  z.object({
    key: z.string(),
    category: z.enum(["question", "run"]),
    kind: z.literal("decision"),
    decision: decisionSchema,
    supervisorStatus: supervisorCardStatusSchema.optional(),
  }),
  z.object({
    key: z.string(),
    category: z.literal("pr"),
    kind: z.literal("pr"),
    pr: z.number(),
    title: z.string().nullable(),
    reason: z.string(),
    reasonMsg: wireMessageSchema.optional(),
    // A compact `apm.for-you` item (`compactForYou` in server/for-you.ts) leaves out `code`, `draft` and `hold`, which no view reads.
    code: z.string().default(""),
    draft: z.boolean().default(false),
    issues: z.array(z.number()),
    updatedAt: z.string().nullable().default(null),
    hold: mergeEntrySchema.nullable().default(null),
    supervisorStatus: supervisorCardStatusSchema.optional(),
  }),
  z.object({
    key: z.string(),
    category: z.literal("pr"),
    kind: z.literal("mergeHold"),
    pr: z.number(),
    title: z.string().nullable(),
    reason: z.string(),
    reasonMsg: wireMessageSchema.optional(),
    entry: mergeEntrySchema,
    supervisorStatus: supervisorCardStatusSchema.optional(),
  }),
  // A follow-up whose latest report needs the maintainer (needs-attention or done) and came after `seenAt`.
  z.object({
    key: z.string(),
    category: z.literal("followUp"),
    kind: z.literal("followUp"),
    followUp: z.object({ id: z.string(), title: z.string(), subject: z.number().nullable() }),
    report: followUpReportSchema,
    supervisorStatus: supervisorCardStatusSchema.optional(),
  }),
]);
export type ForYouItem = z.infer<typeof forYouItemSchema>;
// One merged PR of the Recently merged section. A page of older merges (`apm.merged.page`) has the same rows.
export const mergedRowSchema = z.object({ pr: z.number(), title: z.string().nullable(), sha: z.string().nullable(), at: z.string(), ...mergedFacts });
export type MergedRow = z.infer<typeof mergedRowSchema>;
export const mergedPageSchema = z.object({ rows: z.array(mergedRowSchema), more: z.boolean() });
export type MergedPage = z.infer<typeof mergedPageSchema>;
export const MERGED_PAGE = 2;
// A compact `apm.for-you` model leaves out empty `handled`, `followUps` and `recentlyMerged` lists (they default here).
export const forYouSchema = z.object({
  needsYou: z.object({
    items: z.array(forYouItemSchema),
    handled: z.array(supervisorHandledSchema).optional(),
    counts: z.object({
      question: z.number(),
      approval: z.number(),
      run: z.number(),
      pr: z.number(),
      followUp: z.number().optional(), // absent in a model that has no follow-up part
    }),
    total: z.number(),
  }),
  inFlight: z.array(inFlightRowSchema).default([]),
  inFlightIssues: z.array(inFlightIssueRowSchema).default([]),
  // The follow-up records of the repository for the list (apm.for-you); absent in a panel from an older engine.
  followUps: z.array(followUpRowSchema).optional(),
  // The 2 newest merges, newest first. `at` is an ISO time.
  recentlyMerged: z.array(mergedRowSchema).default([]),
});
export type ForYou = z.infer<typeof forYouSchema>;
// One push of `apm.for-you`: the repository's For you model (server/for-you.ts). `error` names the first source that
// failed (the PR list, the inbox or the runs part); the model then holds what the other sources gave.
export const forYouFeedSchema = z.object({ repo: z.string(), forYou: forYouSchema, error: z.string().nullable() });
export type ForYouFeed = z.infer<typeof forYouFeedSchema>;
export const liveRunsSchema = panelSchema.pick({ at: true, runs: true, runsTotal: true, runsMore: true, runsCursor: true, queued: true });
export const liveRuntimeSchema = panelSchema.pick({ at: true, runtime: true, runtimeError: true });
// What the sidebar totals for one repository. `paused`: an unexpired all-provider pause. `supervisorDecisions`: the open
// decisions routed to the supervisor. `runs`: the live runs.
export const liveSidebarSchema = z.object({
  at: z.string(), stale: z.boolean().nullable(), paused: z.boolean(), supervisorMode: z.enum(["idle", "copilot", "autopilot"]), supervisorOnline: z.boolean(),
  decisions: z.number(), supervisorDecisions: z.number(), toApprove: z.number(), runs: z.number(), day: panelSchema.shape.day,
});
export type LiveStatus = z.infer<typeof liveStatusSchema>;
export type LiveInbox = z.infer<typeof liveInboxSchema>;
export type LiveRuns = z.infer<typeof liveRunsSchema>;
export type LiveRuntime = z.infer<typeof liveRuntimeSchema>;
export type LiveSidebar = z.infer<typeof liveSidebarSchema>;
export const runtimeFeedSchema = z.object({ repo: z.string(), entries: z.array(runtimeEntrySchema).default([]), error: z.string().nullable().default(null) });

// One link of a value's chain (`config --sources`, `config explain`): the layer and what qualifies it.
export const sourceSchema = z.object({
  layer: z.enum(["kit", "repo", "host", "host-zone", "settings", "profile", "runtime"]), file: z.string().optional(), profile: z.string().optional(), repo: z.string().optional(), id: z.string().optional(),
  until: untilSchema, by: z.string().optional(), reason: z.string().optional(), value: z.unknown().optional(), replaced: z.string().optional(),
});
export type Source = z.infer<typeof sourceSchema>;
export const grantSchema = z.object({ id: z.string(), role: z.string(), pattern: z.string(), by: z.string(), at: z.string(), reason: z.string().optional(), provider: z.string().optional() });
export type Grant = z.infer<typeof grantSchema>;
// `default` and `repos` come from `profile ls --json` in the new layout: the profile settings.yml picks by default, and the repositories that use it.
export const profileEntrySchema = z.object({ name: z.string(), kind: z.enum(["local", "template"]), active: z.boolean(), file: z.string(), default: z.boolean().optional(), repos: z.array(z.string()).optional() });
export type ProfileEntry = z.infer<typeof profileEntrySchema>;
// One entry of the notification log (`apm-flow notify log --json`), newest first. `at` is epoch milliseconds; `repo` and `ref` are null on an older entry.
export const notifyLogEntrySchema = z.object({
  at: z.number(), channel: z.string(), event: z.string(), repo: z.string().nullable(),
  ref: z.object({ kind: z.enum(["issue", "pr"]), number: z.number() }).nullable(),
  title: z.string(), message: z.string(),
});
export type NotifyLogEntry = z.infer<typeof notifyLogEntrySchema>;
export const notifyLogSchema = z.array(notifyLogEntrySchema);
// The profile this repository runs (`config --sources --json`): the layout says where a key is saved. An older apm-flow sends none.
export const selectionSchema = z.object({ name: z.string().nullable(), layout: z.enum(["legacy", "machine"]), selectedBy: z.string().nullable() });
export type Selection = z.infer<typeof selectionSchema>;
export const configViewSchema = z.object({
  repo: z.string(), profile: z.string().nullable(), selection: selectionSchema.optional(), revision: z.string(), config: z.record(z.string(), z.unknown()),
  sources: z.record(z.string(), sourceSchema), warnings: z.array(z.string()), errors: z.array(z.string()),
  profiles: z.array(profileEntrySchema), grants: z.array(grantSchema), file: z.string().nullable(),
});
export type ConfigView = z.infer<typeof configViewSchema>;
// The permission panel's data, read apart on open (`apm.permissions.get`); an older apm-flow sends neither key.
export const permissionViewSchema = z.object({ permissionRules: z.array(ruleListSchema).optional(), permissionEntries: z.array(permissionEntrySchema).optional() });
export type PermissionView = z.infer<typeof permissionViewSchema>;

/* ---------- The engine header ---------- */

export const ENGINE_STATES = ["running", "no-new", "draining", "paused", "quota", "recovering", "stopped", "error", "supervisor-missing", "unset"] as const;
export type EngineState = (typeof ENGINE_STATES)[number];
export const ENGINE: Record<EngineState, { icon: string; word: string; color: "statusSuccess" | "statusWarning" | "statusDanger" | "foregroundMuted" }> = {
  running: { icon: "Activity", word: "Running", color: "statusSuccess" },
  "no-new": { icon: "CirclePause", word: "No new work", color: "statusWarning" },
  draining: { icon: "CirclePause", word: "Draining", color: "statusWarning" },
  paused: { icon: "CirclePause", word: "Paused", color: "statusWarning" },
  quota: { icon: "CirclePause", word: "Paused (quota)", color: "statusWarning" },
  recovering: { icon: "Activity", word: "Checking quota", color: "statusWarning" },
  stopped: { icon: "CircleStop", word: "Off", color: "foregroundMuted" },
  error: { icon: "AlertCircle", word: "Engine error", color: "statusDanger" },
  "supervisor-missing": { icon: "UserX", word: "Supervisor missing", color: "statusWarning" },
  unset: { icon: "CircleHelp", word: "Not set up", color: "foregroundMuted" },
};

// The helpers below take an optional translator as the last parameter. With none, they return the English text.
// Each builds its English text first, then sends the message with the parts already rendered with the same `tr`.
const say = (tr: Translate, key: KitMessageKey, fallback: string, vars?: Values) => tr.message({ key, vars }, fallback);
const plural = (n: number, one: string, other: string) => (n === 1 ? one : other);

// The state word of the engine header: "Running", "No new work", …
export const engineWord = (state: EngineState, tr: Translate = ENGLISH) => say(tr, `kit.panel.status.state.${state}`, ENGINE[state].word);

// "12 s", "3 min", "2 h", "4 d"; "never" when there is no time.
export function age(iso: string | number | null | undefined, now: number, tr: Translate = ENGLISH): string {
  const t = typeof iso === "number" ? iso : iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return say(tr, "kit.panel.status.never", "never");
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return say(tr, "kit.panel.status.age.s", `${s} s`, { n: s });
  if (s < 3600) return say(tr, "kit.panel.status.age.min", `${Math.round(s / 60)} min`, { n: Math.round(s / 60) });
  if (s < 172800) return say(tr, "kit.panel.status.age.h", `${Math.round(s / 3600)} h`, { n: Math.round(s / 3600) });
  return say(tr, "kit.panel.status.age.d", `${Math.round(s / 86400)} d`, { n: Math.round(s / 86400) });
}
// "12 s ago", "3 min ago", "2 h ago", "4 d ago"; "never" when there is no time.
export function ago(iso: string | number | null | undefined, now: number, tr: Translate = ENGLISH): string {
  const t = typeof iso === "number" ? iso : iso ? Date.parse(iso) : NaN;
  const a = age(iso, now, tr);
  return Number.isFinite(t) ? say(tr, "kit.panel.status.ago", `${age(iso, now)} ago`, { age: a }) : a;
}
const clockIn = (iso: string, now: number, tr: Translate, timeZone?: string) => clock(iso, now, tr, timeZone);
const untilIn = (u: RuntimeEntry["until"], now: number, tr: Translate, timeZone?: string) => untilText(u, now, tr, timeZone);
const WEEKDAYS_EN =["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
// "17:20" today, else "Mon 17:20". The hour, the day test and the weekday come from `timeZone` (the report zone);
// undefined means the zone of the runtime.
export function clock(iso: string, now: number, tr: Translate = ENGLISH, timeZone?: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  const hm = hhmm(t, timeZone);
  if (sameLocalDay(now, t, timeZone)) return hm;
  const weekday = localParts(t, timeZone).weekday as 0 | 1 | 2 | 3 | 4 | 5 | 6;
  const en = WEEKDAYS_EN[weekday]!;
  const day = say(tr, `kit.panel.status.weekday.${weekday}`, en);
  return say(tr, "kit.panel.status.clock.day", `${en} ${hm}`, { day, time: hm });
}
export function untilText(u: RuntimeEntry["until"], now: number, tr: Translate = ENGLISH, timeZone?: string): string {
  if (u == null) return say(tr, "kit.panel.status.until.none", "no expiry");
  if (typeof u === "string") return say(tr, "kit.panel.status.until.time", `until ${clock(u, now, ENGLISH, timeZone)}`, { time: clock(u, now, tr, timeZone) });
  return say(tr, "kit.panel.status.until.labelled", `until labelled ${u.labelled}`, { label: u.labelled });
}

export const SUPERVISOR_MODES = ["idle", "copilot", "autopilot"] as const;
export type SupervisorMode = (typeof SUPERVISOR_MODES)[number];
export const panelSupervisorMode = (p?: { supervisorMode?: SupervisorMode; overseerMode?: "on" | "recommend" | "off" } | null): SupervisorMode =>
  p?.supervisorMode ?? (p?.overseerMode === "off" ? "idle" : p?.overseerMode === "on" ? "autopilot" : "copilot");

// The header's state and its detail line; the first rule that matches wins.
export function engineHeader(s: EngineStatus, now: number, tr: Translate = ENGLISH, timeZone?: string): { state: EngineState; line: string } {
  const p = s.panel;
  const clock = (iso: string, at: number, t: Translate = ENGLISH) => clockIn(iso, at, t, timeZone);
  const untilText = (u: RuntimeEntry["until"], at: number, t: Translate = ENGLISH) => untilIn(u, at, t, timeZone);
  const msg = (key: KitMessageKey, fallback: string, vars?: Values) => say(tr, key, fallback, vars);
  const tick = p?.health?.lastTick ? msg("kit.panel.status.header.tick", `tick ${ago(p.health.lastTick, now)}`, { ago: ago(p.health.lastTick, now, tr) }) : null;
  const mode = panelSupervisorMode(p);
  const sup = p?.supervisor;
  const supervisor = mode === "idle" ? msg("kit.panel.status.header.supervisorIdle", "supervisor idle")
    : sup ? (sup.online ? msg("kit.panel.status.header.supervisorMode", `supervisor ${mode}`, { mode }) : msg("kit.panel.status.header.supervisorSeen", `supervisor seen ${ago(sup.seen, now)}`, { ago: ago(sup.seen, now, tr) }))
    : msg("kit.panel.status.header.noSupervisor", "no supervisor");
  if (!s.host?.checkout && !p?.health) return { state: "unset", line: s.error ?? msg("kit.panel.status.header.noEngine", "no APM engine for this repository on this host") };
  const failed = s.host?.error || p?.health?.error || s.error;
  if (!p?.health && !failed) return { state: "unset", line: msg("kit.panel.status.header.notTicked", "the engine has not ticked in this repository yet") };
  if (failed || p?.stale) {
    const what = failed ? msg("kit.panel.status.header.tickFailed", `last tick failed: ${failed}`, { error: failed }) : msg("kit.panel.status.header.noTick", "no tick for three intervals");
    const when = p?.health?.lastTick ? msg("kit.panel.status.header.staleSince", `stale since ${clock(p.health.lastTick, now)}`, { time: clock(p.health.lastTick, now, tr) }) : null;
    return { state: "error", line: [what, when].filter(Boolean).join(" · ") };
  }
  const all = s.pauses.find((e) => !e.provider && !e.expired);
  if (all) {
    const reason = all.reason || null;
    const until = typeof all.until === "string" ? untilText(all.until, now, tr) : null;
    const by = msg("kit.panel.status.header.by", `by ${all.by}`, { who: all.by });
    const runs = s.counts.runs;
    if (all.noNew) {
      const active = runs > 0 ? msg("kit.panel.status.header.runsActive", `${runs} ${plural(runs, "run", "runs")} active`, { count: runs }) : null;
      return { state: "no-new", line: [msg("kit.panel.status.header.noNew", "no new work: finishing in-flight"), active, by, until, reason].filter(Boolean).join(" · ") };
    }
    if (!all.hard && runs > 0) {
      return { state: "draining", line: [msg("kit.panel.status.header.draining", `draining: ${runs} ${plural(runs, "run", "runs")} left`, { count: runs }), by, until, reason].filter(Boolean).join(" · ") };
    }
    const offVars = { time: clock(all.at, now, tr), who: all.by };
    if (typeof all.until === "string") {
      const off = msg("kit.panel.status.header.offSinceUntil", `off since ${clock(all.at, now)} by ${all.by} ${untilText(all.until, now)}`, { ...offVars, until: untilText(all.until, now, tr) });
      return { state: "paused", line: [off, reason].filter(Boolean).join(" · ") };
    }
    const stoppedCount = all.stopped?.length ?? 0;
    const stoppedNote = stoppedCount ? msg("kit.panel.status.header.stoppedRuns", `${stoppedCount} stopped ${plural(stoppedCount, "run", "runs")}`, { count: stoppedCount }) : null;
    const off = `${msg("kit.panel.status.header.offSince", `off since ${clock(all.at, now)} by ${all.by}`, offVars)}${all.hard ? ` ${msg("kit.panel.status.header.hardOff", "(hard off)")}` : ""}`;
    return { state: "stopped", line: [off, reason, stoppedNote].filter(Boolean).join(" · ") };
  }
  const allowed = p?.providers.filter((x) => x.allowed) ?? [];
  if (allowed.length && allowed.every((x) => x.pause && !isQuotaPause(x.pause))) {
    const first = allowed[0].pause!;
    const list = (t: Translate) => allowed.map((x) => `${x.name} ${untilText(x.pause!.until, now, t)}`).join(", ");
    return { state: "paused", line: [msg("kit.panel.status.header.providersPaused", `every provider paused: ${list(ENGLISH)}`, { list: list(tr) }), first.reason || null].filter(Boolean).join(" · ") };
  }
  // Every allowed provider paused, out for quota or held by a recovery probe, at least one by a probe: the probe
  // checks the quota, so the header says a check runs and keeps the live runs visible.
  const probing = allowed.filter(probeHeld);
  if (probing.length && allowed.every((x) => x.pause || quotaOut(x) || probeHeld(x))) return { state: "recovering", line: recoveringLine(probing[0], s.counts.runs, msg) };
  // Every allowed provider paused or out for quota, at least one for quota: admission starts nothing.
  if (allowed.length && allowed.every((x) => x.pause || quotaOut(x))) {
    const out = allowed.filter(quotaOut);
    const resumes = out.map((x) => (x.pause && typeof x.pause.until === "string" ? x.pause.until : x.status?.resetsAt)).filter((t): t is string => !!t).sort()[0];
    const list = (t: Translate) => out.map((x) => quotaText(x, t)).join(", ");
    const head = msg("kit.panel.status.header.quota", `quota: ${list(ENGLISH)}`, { list: list(tr) });
    return { state: "quota", line: [head, resumes ? msg("kit.panel.status.header.resumes", `resumes ${clock(resumes, now)}`, { time: clock(resumes, now, tr) }) : null].filter(Boolean).join(" · ") };
  }
  if (mode !== "idle" && !sup?.online && (s.openDecisions > 0 || mode === "autopilot")) {
    const waiting = sup?.waiting === "quota";
    const pending = Boolean(sup?.authorizePending);
    const n = s.openDecisions;
    const detail = waiting
      ? (pending ? msg("kit.panel.status.header.authorizedWaiting", "authorized · waiting for provider quota") : msg("kit.panel.status.header.waitingQuota", "waiting for provider quota"))
      : pending
        ? msg("kit.panel.status.header.startingAuth", "starting · authorization pending")
        : n > 0
          ? msg("kit.panel.status.header.decisionsWait", `${n} ${plural(n, "decision wait", "decisions wait")}`, { count: n })
          : msg("kit.panel.status.header.reauthorize", "re-authorize to start");
    return { state: "supervisor-missing", line: msg("kit.panel.status.header.noSupervisorAgent", `no supervisor agent · ${detail}`, { detail }) };
  }
  const slowAlert = p?.alerts?.find((a) => a.kind === "slow-tick");
  let slow: string | undefined;
  if (slowAlert) {
    slow = slowAlert.msg ? msg(slowAlert.msg.key as KitMessageKey, slowAlert.text, slowAlert.msg.vars) : slowAlert.text;
  }
  const attention = p?.attention ?? 0;
  return { state: "running", line: [tick, slow, supervisor, msg("kit.panel.status.header.attention", `${attention} ${plural(attention, "needs", "need")} attention`, { count: attention })].filter(Boolean).join(" · ") };
}

// The provider pause the engine writes and clears from Paseo's usage (workflow/lib/engine/quota.mjs): by engine,
// reason "quota: …".
export { isQuotaPause, pauseOutranks, pauseRank, providerMode };
// Out for quota: the engine's quota pause, or (between ticks) over the gate admission applies.
export const quotaOut = (x: ProviderBlock) => isQuotaPause(x.pause) || (!x.pause && x.status?.available === false && !probeHeld(x));
export { PROBE_WAIT_DETAIL, probeHeld, probeOf };

// A provider out for quota, as the header and its block say it: `claude 5h 92%` (the windows at or over the
// threshold), else the gate's or the pause's detail.
export function quotaText(x: ProviderBlock, tr: Translate = ENGLISH): string {
  const at = x.status?.pausePercent;
  const over = at == null ? [] : (x.quota?.windows ?? []).filter((w) => (w.usedPercent ?? 0) >= at);
  if (over.length) return `${x.name} ${over.map((w) => `${w.name} ${Math.round(w.usedPercent ?? 0)}%`).join(", ")}`;
  if (isQuotaPause(x.pause)) return `${x.name} ${x.pause!.reason!.replace(/^quota:\s*/, "")}`;
  return `${x.name} ${x.status?.detail ?? say(tr, "kit.panel.status.quota.unavailable", "unavailable")}`;
}
// The provider block's state word: paused for quota, paused by someone, not in profile, or allowed.
export function providerWord(x: ProviderBlock, tr: Translate = ENGLISH): { text: string; tone: "warning" | "muted" | "success" } {
  if (probeHeld(x)) return { text: say(tr, "kit.panel.status.provider.probing", "checking quota"), tone: "warning" };
  if (quotaOut(x)) return { text: say(tr, "kit.panel.status.provider.pausedQuota", "paused · quota"), tone: "warning" };
  if (x.pause) {
    const reason = x.pause.reason;
    return { text: reason ? say(tr, "kit.panel.status.provider.pausedReason", `paused · ${reason}`, { reason }) : say(tr, "kit.panel.status.provider.paused", "paused"), tone: "warning" };
  }
  if (!x.allowed) return { text: say(tr, "kit.panel.status.provider.notInProfile", "not in profile"), tone: x.running.length ? "warning" : "muted" };
  return { text: say(tr, "kit.panel.status.provider.allowed", "allowed"), tone: "success" };
}

// The Capacity row's override marker (`override → 1 until 18:00`): a live override of dispatch.capacity.<role>.
export function capacityOverride(role: string, overrides: RuntimeEntry[], now: number, tr: Translate = ENGLISH, timeZone?: string): string | null {
  const e = overrides.find((x) => !x.expired && x.key === `dispatch.capacity.${role}`);
  if (!e) return null;
  const value = showValue(e.value);
  return e.until
    ? say(tr, "kit.panel.status.overrideUntil", `override → ${value} ${untilText(e.until, now, ENGLISH, timeZone)}`, { value, until: untilText(e.until, now, tr, timeZone) })
    : say(tr, "kit.panel.status.override", `override → ${value}`, { value });
}

/* ---------- Needs you ---------- */

export type InboxItem =
  | { kind: "permission"; key: string; ask: Ask }
  | { kind: "decision"; key: string; decision: Decision }
  | { kind: "mergeHold"; key: string; entry: MergeEntry };

// Permissions and decisions are independent of a PR's verification or merge state.
export function inboxItems(i: Pick<Inbox, "decisions" | "permissions"> & { mergeQueue?: MergeQueue | null }): InboxItem[] {
  const newest = <T extends { at?: string | null }>(xs: T[]) => [...xs].sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
  const holds = [...(i.mergeQueue?.prs ?? []), ...(i.mergeQueue?.holds ?? [])].filter((e) => e.needsYou);
  return [
    ...newest(i.permissions).map((ask) => ({ kind: "permission" as const, key: `p:${ask.run}:${ask.request}`, ask })),
    ...newest(i.decisions).map((decision) => ({ kind: "decision" as const, key: `d:${decision.id}`, decision })),
    ...holds.map((entry) => ({ kind: "mergeHold" as const, key: `m:${entry.pr}`, entry })),
  ];
}

/* ---------- Merge holds ---------- */

const shortSha = (s: string | null | undefined) => rawShortSha(s) || "-";
// The hold card's title and meta. "approved" only when the approval covers the current head: a Blocked hold is
// checked before any approval, so the entry can carry an older approval or none.
export const holdTitle = (e: MergeEntry, tr: Translate = ENGLISH) => e.approvedHead && e.approvedHead === e.head
  ? say(tr, "kit.panel.holds.titleApproved", `PR #${e.pr} approved, held: ${e.why}`, { pr: e.pr, why: e.why })
  : say(tr, "kit.panel.holds.titleHeld", `PR #${e.pr} held: ${e.why}`, { pr: e.pr, why: e.why });
// The meta shows only what the title does not say: a stale approval, and the issue.
export const holdMeta = (e: MergeEntry, tr: Translate = ENGLISH) => [
  e.approvedHead && e.approvedHead !== e.head
    ? say(tr, "kit.panel.holds.staleApproval", `approved ${shortSha(e.approvedHead)} (stale)`, { sha: shortSha(e.approvedHead) })
    : null,
  e.issue ? `#${e.issue}` : null,
].filter(Boolean).join(" · ");
// The PR card's meta: the server's reason and the PR's issues. The reason already says what the PR waits on, hold included.
export const prCardMeta = (it: { reason: string; issues: number[] }) => [it.reason, it.issues.map((n) => `#${n}`).join(" ") || null].filter(Boolean).join(" · ");
export const refText = (r: z.infer<typeof ref> | undefined, role?: string) =>
  r?.pr && role !== "implementer" ? `PR #${r.pr}` : r?.issue ? `#${r.issue}` : r?.pr ? `PR #${r.pr}` : role ?? "";
// "<ref> <role>", or the role alone when the run has no issue or PR (refText would repeat it).
export const runLabel = (r: z.infer<typeof ref> | undefined, role: string, sep = " ") => (r?.pr || r?.issue ? `${role}${sep}${refText(r, role)}` : role);
export const actorText = (r: z.infer<typeof ref> | undefined, role: string, sep = " ") => (r?.pr || r?.issue ? `${refText(r, role)}${sep}${role}` : role.charAt(0).toUpperCase() + role.slice(1));

/* ---------- Runs ---------- */

export const RUN_FILTERS = ["active", "attention", "all"] as const;
export type RunFilter = (typeof RUN_FILTERS)[number];
const ACTIVE = ["queued", "starting", "running", "waiting", "suspended", "ended", "reported", "published"];
export const needsAttention = (r: RunRow) =>
  (r.state === "waiting" && !r.userWaitSuspended?.pendingResume) || (["lost", "no_report", "failed"].includes(r.state) && !r.routed);
// The ring a run's avatar draws (docs/design.md 2.6): the breathing ring while it runs, the dashed ring when it needs you, none otherwise.
export const runAvatarState = (r: RunRow): "running" | "attention" | "idle" => (r.state === "running" ? "running" : needsAttention(r) ? "attention" : "idle");
export function filterRuns(runs: RunRow[], f: RunFilter): RunRow[] {
  if (f === "all") return runs;
  if (f === "attention") return runs.filter(needsAttention);
  return runs.filter((r) => ACTIVE.includes(r.state) || needsAttention(r));
}
// The slot cells of the Runs panel (docs/design.md 9.3.1): per capacity role, the runs that hold a slot, oldest first
// (so a cell keeps its place while others come and go), and how many of them are past `max`. The engine says which runs
// hold a slot (`slot`). A row without it (an older engine) counts as the engine's rule does, as far as the row shows it:
// queued, starting and running runs, and a run waiting on a permission answer (its note starts with `permission:`).
export type RoleSlots = { role: string; max: number; filled: RunRow[]; over: number };
export function runSlots(capacity: { role: string; max: number }[], runs: RunRow[]): RoleSlots[] {
  const holds = (r: RunRow) => r.slot ?? (["queued", "starting", "running"].includes(r.state) || (r.state === "waiting" && (r.note ?? "").startsWith("permission:")));
  const started = (r: RunRow) => r.times.started ?? r.times.admitted ?? "";
  return capacity.map(({ role, max }) => {
    const filled = runs.filter((r) => r.role === role && holds(r)).sort((a, b) => started(a).localeCompare(started(b)) || a.run.localeCompare(b.run));
    return { role, max, filled, over: Math.max(0, filled.length - max) };
  });
}
// The states of a run that is over: it holds no slot and nothing more will happen to it.
export const FINISHED_STATES = ["ended", "reported", "published", "recorded", "failed", "lost", "no_report", "cancelled"];
// The runs that fill a cell (the Active count), and the runs of the "Ended in the last 24 h" block: finished ones with no slot.
export const slotRuns = (slots: RoleSlots[]): Set<string> => new Set(slots.flatMap((s) => s.filled.map((r) => r.run)));
export const endedRuns = (runs: RunRow[], slots: RoleSlots[]): RunRow[] => {
  const holding = slotRuns(slots);
  return runs.filter((r) => !holding.has(r.run) && FINISHED_STATES.includes(r.state));
};
// Live runs temporarily suspended while waiting on user judgment (slot released) or answered and queued to resume.
export const userWaitSuspendedRuns = (runs: RunRow[], slots: RoleSlots[]): RunRow[] => {
  const holding = slotRuns(slots);
  return runs.filter((r) => !holding.has(r.run) && !FINISHED_STATES.includes(r.state) && Boolean(r.userWaitSuspended));
};
// The cell caption: the issue for an implementer and the PR for the other roles (as `refText` does), else the role.
export const runCaption = (r: RunRow): string => {
  const n = r.role === "implementer" ? r.ref?.issue ?? r.ref?.pr : r.ref?.pr ?? r.ref?.issue;
  return n ? `#${n}` : r.role;
};
// The Role row of the run card, from the run's newest row: its slot, or why it holds none.
export function slotWhere(slots: RoleSlots[], r: RunRow, tr: Translate = ENGLISH): string {
  const s = slots.find((x) => x.role === r.role);
  const i = s ? s.filled.findIndex((f) => f.run === r.run) : -1;
  if (s && i >= 0) return say(tr, "kit.panel.runs.slot.inSlot", `${s.role}, slot ${i + 1} of ${s.max}`, { role: s.role, n: i + 1, max: s.max });
  if (r.userWaitSuspended?.pendingResume) return say(tr, "kit.panel.runs.slot.queuedResume", `${r.role}, answered — queued to resume when a slot opens`, { role: r.role });
  if (r.userWaitSuspended) return say(tr, "kit.panel.runs.slot.suspended", `${r.role}, suspended waiting on you (slot released)`, { role: r.role });
  return FINISHED_STATES.includes(r.state)
    ? say(tr, "kit.panel.runs.slot.ended", "ended, holds no slot")
    : say(tr, "kit.panel.runs.slot.noSlot", `${r.role}, holds no slot`, { role: r.role });
}
// For the cells of one role in order, where `leaving[i]` is true while a run's exit plays: a leaving cell keeps its place but
// takes no slot, so a cell is `over` only when `max` runs that stay come before it, and the divider sits before the first such cell.
export function cellPlan(leaving: boolean[], max: number): { over: boolean; divider: boolean }[] {
  let kept = 0;
  return leaving.map((gone) => {
    const over = !gone && kept >= max;
    const divider = over && kept === max;
    if (!gone) kept++;
    return { over, divider };
  });
}
// The line under the groups when nothing shows: Needs attention is empty only without an attention run, the others without a filled cell or suspended run.
export const runsEmpty = (filter: RunFilter, attention: number, filled: number, suspended = 0): boolean =>
  (filter === "attention" ? attention === 0 : filled === 0 && suspended === 0);
// On-demand Runs sections (client/useRunsPaging.ts): a section read answers for one repository, filter and page
// base. A late answer writes no row: the repository, the filter or the base moved on while the request ran. The
// history base is the live feed's attention set: a run that leaves attention between pages would otherwise vanish
// from the history pages, so the pages start over.
export type SectionAsk = { repo: string; filter: RunFilter; base: string };
export function isCurrent(req: SectionAsk, cur: SectionAsk): boolean {
  return req.repo === cur.repo && req.filter === cur.filter && req.base === cur.base;
}
// The Needs attention filter label: the loaded row count once its page arrived whole, otherwise the live panel count,
// which still holds every attention run when the page left more rows unread.
export function attentionLabelCount(rows: RunRow[] | null, error: string | null, more: number, panelCount: number): number {
  return rows === null || error !== null || more > 0 ? panelCount : rows.length;
}
// Join a new history or attention page into the kept rows: a restarted page starts over (its cursor named no stored
// run), and a run id the kept rows or the live list already holds is dropped, so no run shows twice and a state
// change between pages leaves no gap the list can show.
export function joinPage(kept: RunRow[], page: RunRow[], restarted: boolean | undefined, liveIds: Set<string>): RunRow[] {
  const next = restarted ? [] : [...kept];
  const ids = new Set<string>([...liveIds, ...next.map((r) => r.run)]);
  for (const r of page) {
    if (ids.has(r.run)) continue;
    ids.add(r.run);
    next.push(r);
  }
  return next;
}
// The state pill and the "started by" word: shared/run-pill.ts.
export { runPill, startedByText, type Pill } from "./run-pill.ts";
export const canRetry = (r: RunRow) => ["failed", "lost", "no_report", "cancelled"].includes(r.state);
// Only a run that still works can be cancelled: cancelling an ended or published one would drop its report.
// Only a run waiting for quota is handed off, and only by the maintainer (the engine waits in place).
export const canHandOff = (r: RunRow) => r.state === "suspended";
export const canCancel = (r: RunRow) => ["queued", "starting", "running", "waiting", "suspended"].includes(r.state);

/* ---------- Settings: effective config with sources ---------- */

// The source badge (kit, repo, settings.yml, profile: <name>, grant · all profiles, override · until 18:00): shared/panel-settings.ts.
export { sourceBadge, type Badge } from "./panel-settings.ts";

/* ---------- Runtime entries ---------- */

// Runtime entry, hold release and run timeline text helpers: shared/panel-runtime.ts.
export { eventText, holdRelease, holdWho, runtimeAction, runtimeWhat, splitHolds, type RunDetail } from "./panel-runtime.ts";
// One run's read (`engine run --json`) and the words of one event on its timeline.
// A run's registry record (apm.run.get) as a Runs list row, for a run the feed does not carry; null when it does not fit.
export function rowOfRecord(r: Record<string, unknown>): RunRow | null {
  const backend = r.backend as { agentId?: string | null } | null | undefined;
  const result = r.result as Record<string, unknown> | null | undefined;
  const d = r.delivery as Record<string, unknown> | null | undefined;
  const parsed = runRowSchema.safeParse({
    ...r, attempt: r.attempt ?? 1, startedBy: r.startedBy ?? null, note: r.note ?? null, routed: r.routed ?? null, agentId: backend?.agentId ?? null, provider: r.provider ?? null, model: r.model ?? null,
    result: result ? { status: result.status ?? null, summary: result.summary ?? null } : null,
    delivery: d ? { source: d.source ?? null, checked: d.checked ?? null, lastError: d.lastError ?? null, publishError: d.publishError ?? null, evidence: d.evidence ?? null } : null,
    denials: Array.isArray(r.denials) && r.denials.length ? r.denials : null,
    userWaitSuspended: r.userWaitSuspended ?? null,
  });
  return parsed.success ? parsed.data : null;
}
