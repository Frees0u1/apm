// The APM status panel (docs/design.md section 9): the shapes the server reads from
// `apm-flow engine panel --json` and `apm-flow config --sources --json`, and the pure steps the panel draws from them.
// No Node imports: the client loads it. The RPC contracts are in contracts.ts.
import { z } from "zod";
import { DISPATCH_ROLES, nodeAt, notAKey, splitKey, validateValue } from "./config-schema.mjs";
import { poolName } from "./burn-rate.ts";
import { shortSha as rawShortSha } from "./helpers.mjs";
import { formatNonBlockingWait, nonBlockingSchema, userWaitSuspendedSchema } from "./non-blocking.ts";
export {
  formatNonBlockingWait, NON_BLOCKING_DEFAULT_MINUTES, NON_BLOCKING_MAX_MINUTES, NON_BLOCKING_MIN_MINUTES,
  nonBlockingSchema, parseNonBlockingWait, userWaitSuspendedSchema,
  type NonBlockingState, type UserWaitSuspended,
} from "./non-blocking.ts";

/* ---------- Shapes ---------- */

const ref = z.object({ issue: z.number().nullable().optional(), pr: z.number().nullable().optional() }).nullable();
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

export const runRowSchema = z.object({
  run: z.string(), role: z.string(), phase: z.string().nullable().optional(), ref, state: z.string(), attempt: z.number(),
  provider: z.string().nullable(), model: z.string().nullable(),
  // The title of the issue or PR the run works on, and whether the run holds a capacity slot (older engines send neither).
  title: z.string().nullable().optional(), slot: z.boolean().optional(),
  startedBy: z.object({ kind: z.string(), cause: z.string().nullable().optional(), by: z.string().optional() }).passthrough().nullable(),
  times: z.record(z.string(), z.string().nullable()), note: z.string().nullable(), agentId: z.string().nullable(),
  result: z.object({ status: z.string().nullable(), summary: z.string().nullable() }).nullable(),
  delivery: z.object({
    source: z.string().nullable(), checked: z.unknown().nullable().optional(), lastError: z.string().nullable(), publishError: z.string().nullable(),
    // What each turn that ended without a report left behind (workflow/lib/engine/evidence.mjs).
    evidence: z.array(z.object({ at: z.string(), seconds: z.number().nullable(), text: z.string().nullable(), error: z.string().nullable() })).nullable().optional(),
  }).nullable(),
  denials: z.array(denialSchema).nullable().optional(),
  routed: z.object({ at: z.string().optional(), next: z.string().optional(), by: z.string().optional() }).passthrough().nullable(),
  queueReason: queueReasonSchema.nullable().optional(),
  // A run waiting for quota: the other providers of the profile it can be handed off to, with their quota now.
  handoff: z.array(z.object({ target: z.string(), available: z.boolean(), detail: z.string().nullable() })).nullable().optional(),
  // Non-blocking mode: a run suspended while waiting on user judgment (slot released), or answered and queued to resume.
  userWaitSuspended: userWaitSuspendedSchema.nullable().optional(),
});
export type RunRow = z.infer<typeof runRowSchema>;

// A decision (docs/architecture-v3 section 10): implementer-handoff (a model change, maintainer-only), quota-handoff (a run
// waiting 2 hours for quota, moved to another provider or kept waiting, maintainer-only), stalled
// (retry or hold), host-fault (repeated Paseo connection errors at start, one card; retry is maintainer-only) or ask (a worker's question, maintainer-only; context.role is the worker). Its facts and each
// option's effect are shown on the card; the recommendation, when someone made one, is the primary button. An option
// with needsNote is answered only with a note.
export const decisionSchema = z.object({
  id: z.string(), kind: z.string(), title: z.string().nullable().optional(), question: z.string(),
  // Why the engine refused the last answer (it reopened the card); `question` still ends with the same line.
  refused: z.string().nullable().optional(),
  facts: z.object({ original: z.string().nullable(), proposed: z.string().nullable(), quota: z.string().nullable(), failure: z.object({ summary: z.string().nullable(), error: z.string().nullable(), run: z.string().nullable(), report: z.string().nullable(), denials: z.array(denialSchema).nullish() }).nullish() }).nullable(),
  options: z.array(z.object({ id: z.string(), label: z.string(), effect: z.string(), maintainerOnly: z.boolean().optional(), needsNote: z.boolean().optional(), pros: z.array(z.string()).optional(), cons: z.array(z.string()).optional() })), ref, run: z.string().nullable(), agentId: z.string().nullable().optional(), at: z.string(),
  context: z.object({
    role: z.string().nullable().optional(),
    shape: z.string().nullable().optional(),
    pattern: z.string().nullable().optional(),
    count: z.number().nullable().optional(),
    rule: z.string().nullable().optional(),
  }).nullable().optional(),
  maintainerOnly: z.boolean(), notifySupervisor: z.boolean().optional(), notifyOverseer: z.boolean().optional(), recommendation: z.object({ option: z.string(), why: z.string(), by: z.string().nullable(), at: z.string() }).nullable(),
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
export const askSchema = z.object({
  run: z.string(), request: z.string(), role: z.string(), provider: z.string().nullable(), model: z.string().nullable(), ref, agentId: z.string().nullable(),
  subject: z.string().nullable(), rule: z.string().nullable(), pattern: z.string().nullable(), at: z.string().nullable(),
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

// history: the engine's recent readings of the window (5-minute samples, up to 12 hours); an older engine sends none.
export const usageSampleSchema = z.object({ at: z.number(), usedPercent: z.number() });
// pool: the agy pool the window bills to (null when none); blocked: the quota gate treats it as unusable. Both optional for an older engine.
const windowSchema = z.object({ id: z.string().nullish(), name: z.string(), usedPercent: z.number().nullable(), resetsAt: z.string().nullable(), pool: z.string().nullish(), blocked: z.boolean().nullish(), history: z.array(usageSampleSchema).optional() });
export const providerSchema = z.object({
  name: z.string(), allowed: z.boolean(), running: z.array(z.object({ run: z.string(), role: z.string(), ref, provider: z.string().nullable().optional() })),
  targets: z.array(z.string()).optional(),
  pause: runtimeEntrySchema.nullable(), quota: z.object({
    error: z.string().nullable(), windows: z.array(windowSchema), plan: z.string().nullish(),
    poolWindows: z.record(z.string(), z.array(windowSchema)).optional(),
  }).nullable(),
  // The quota gate admission applies on Paseo's usage (kind: threshold when not available); null: no target names it.
  status: z.object({ available: z.boolean(), kind: z.string().nullable(), detail: z.string().nullable(), pausePercent: z.number().nullable(), resetsAt: z.string().nullable() }).nullable().optional(),
});
export type ProviderBlock = z.infer<typeof providerSchema>;

export function providerPauses(providers: ProviderBlock[], runtime: RuntimeEntry[] | null) {
  const pauses = new Map<string, RuntimeEntry>();
  for (const entry of runtime ?? providers.flatMap(({ pause }) => pause ? [pause] : [])) {
    if (entry.kind === "pause" && !entry.expired && entry.provider && !pauses.has(entry.provider)) {
      pauses.set(entry.provider, entry);
    }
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
  head: z.string().nullable(), approvedHead: z.string().nullable(), approvedBy: z.string().nullable().optional(),
  approvedVia: z.enum(["supervisor", "maintainer"]).nullable().optional(),
  stage: z.enum(HOLD_STAGES), why: z.string(), clears: z.string().nullable().optional(), needsYou: z.boolean(),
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
export const mergeQueueSchema = z.object({
  v: z.number().optional(), at: z.string().nullable().optional(), snapshotAt: z.string().nullable(), paused: z.string().nullable().optional(),
  prs: z.array(mergeEntrySchema),
  holds: z.array(mergeEntrySchema).default([]),
  // The PRs that left the queue in the last 15 minutes, with the reason.
  recent: z.array(z.object({ pr: z.number(), issue: z.number().nullable().optional(), reason: z.string(), at: z.union([z.string(), z.number()]) })).optional(),
  merged: z.array(z.object({ pr: z.number(), issue: z.number().nullable().optional(), title: z.string().nullable().optional(), sha: z.string().nullable().optional(), at: z.union([z.string(), z.number()]) })).default([]),
});
export type MergeQueue = z.infer<typeof mergeQueueSchema>;

// A job waiting in the engine's queue.json (panel `queued`): `reasons` is admission's refusal, empty until its first try.
export const queuedJobSchema = z.object({
  role: z.string().nullable(), phase: z.string().nullable().default(null), issue: z.number().nullable().default(null), pr: z.number().nullable().default(null),
  attempt: z.number().default(1), at: z.string().nullable().default(null), reasons: z.array(z.string()).default([]), selfClearing: z.boolean().default(false),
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
  quiet: z.object({ until: z.string().nullable(), reason: z.string() }).optional(), // the provider is out of quota or paused: no brief until `until`
  stale: z.object({
    pending: z.number(),
    oldestAt: z.string(),
    lastDeliveredAt: z.string().nullable(),
  }).nullable().optional(), // briefs wait too long with no delivery: the board shows a warning banner
  previousAgentId: z.string().nullable().optional(),
  provider: z.string().nullable().optional(),
  providerReason: z.string().optional(),
});

export const panelSchema = z.object({
  at: z.string(),
  health: z.object({
    host: z.string().optional(), lastTick: z.string().optional(), durationMs: z.number().optional(), error: z.string().nullable().optional(), intervalSeconds: z.number().optional(),
    rateLimit: z.object({ limit: z.number(), remaining: z.number(), resetAt: z.string().nullable().optional(), cost: z.number().nullable().optional(), identity: z.string().optional() }).nullable().optional(),
    rateLimitBackoff: z.object({ attempts: z.number(), until: z.string(), at: z.string().optional() }).nullable().optional(),
  }).passthrough().nullable(),
  stale: z.boolean().nullable(),
  // Engine health alerts (workflow/lib/engine/tick.mjs engineAlerts); absent in a panel from an older engine.
  alerts: z.array(z.object({ kind: z.enum(["stale", "slow-tick"]), text: z.string() })).optional(),
  overseerMode: z.enum(["on", "recommend", "off"]).optional(), // legacy: a panel from an older engine
  supervisorMode: z.enum(["idle", "copilot", "autopilot"]).optional(),
  supervisorDeadLetters: z.number().optional(), // events the supervisor never acked within the delivery window
  overseer: supervisorSchema.nullable().optional(), // legacy: a panel from an older engine
  supervisor: supervisorSchema.nullable().optional(),
  nonBlocking: nonBlockingSchema.optional(),
  preflight: z.object({ at: z.string().nullable(), failed: z.array(z.object({ id: z.string(), level: z.string(), detail: z.string(), fix: z.string().nullable(), command: z.string().nullable().optional() })) }).nullable(),
  profile: z.object({ name: z.string().nullable(), overrides: z.number() }),
  runtime: z.array(runtimeEntrySchema),
  runtimeError: z.string().nullable(),
  decisions: z.array(decisionSchema),
  permissions: z.array(askSchema),
  noVerdict: z.array(z.object({ pr: z.number(), issue: z.number().nullable(), title: z.string().nullable(), since: z.string().nullable(), waiting: z.string().nullable().default(null), selfClearing: z.boolean().default(false) })),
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

// apm.engine.status: the header, providers and capacity. error: the panel could not be read (the CLI failed).
export const engineStatusSchema = z.object({
  repo: z.string(), at: z.string(), host: hostSchema.nullable(), error: z.string().nullable(),
  panel: panelSchema.pick({ health: true, stale: true, alerts: true, supervisorMode: true, supervisorDeadLetters: true, supervisor: true, nonBlocking: true, preflight: true, profile: true, providers: true, capacity: true, attention: true, queue: true, narrative: true, outbox: true, watch: true, models: true }).nullable(),
  pauses: z.array(runtimeEntrySchema),
  overrides: z.array(runtimeEntrySchema),
  openDecisions: z.number(), // only the decisions routed to the supervisor (notifySupervisor is not false)
  counts: z.object({ runs: z.number(), waits: z.number() }),
});
export type EngineStatus = z.infer<typeof engineStatusSchema>;
export const inboxSchema = z.object({ repo: z.string(), decisions: z.array(decisionSchema), permissions: z.array(askSchema), noVerdict: panelSchema.shape.noVerdict, mergeQueue: mergeQueueSchema.nullable().default(null), error: z.string().nullable() });
export type Inbox = z.infer<typeof inboxSchema>;
export const runsFeedSchema = z.object({ repo: z.string(), runs: z.array(runRowSchema), runsTotal: z.number().default(0), runsMore: z.number().default(0), runsCursor: z.string().nullable().default(null), queued: z.array(queuedJobSchema).default([]), error: z.string().nullable() });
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
// `mergeQueue` is the raw record without the merged tail.
export const livePanelSchema = panelSchema.extend({ live: z.literal(true).optional() });
export type LivePanel = z.infer<typeof livePanelSchema>;
// The parts of the live panel (`engine panel --live --part <name>`, the `panel-<name>` ops of `engine serve`): the fields
// of `livePanelState` that one subscription reads. `liveRuns` counts the live runs (the status part carries no run rows).
export const liveStatusSchema = panelSchema.pick({ at: true, health: true, stale: true, alerts: true, supervisorMode: true, supervisorDeadLetters: true, supervisor: true, nonBlocking: true, preflight: true, profile: true, runtime: true, narrative: true, outbox: true, watch: true, models: true, decisions: true, permissions: true, mergeQueue: true, attention: true, capacity: true, providers: true, queue: true }).extend({ liveRuns: z.number() });
export const liveInboxSchema = panelSchema.pick({ at: true, decisions: true, permissions: true, noVerdict: true, mergeQueue: true });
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
export const runtimeFeedSchema = z.object({ repo: z.string(), entries: z.array(runtimeEntrySchema), error: z.string().nullable() });

// One link of a value's chain (`config --sources`, `config explain`): the layer and what qualifies it.
export const sourceSchema = z.object({
  layer: z.enum(["kit", "repo", "profile", "runtime"]), file: z.string().optional(), profile: z.string().optional(), id: z.string().optional(),
  until: untilSchema, by: z.string().optional(), reason: z.string().optional(), value: z.unknown().optional(), replaced: z.string().optional(),
});
export type Source = z.infer<typeof sourceSchema>;
export const grantSchema = z.object({ id: z.string(), role: z.string(), pattern: z.string(), by: z.string(), at: z.string(), reason: z.string().optional(), provider: z.string().optional() });
export type Grant = z.infer<typeof grantSchema>;
export const profileEntrySchema = z.object({ name: z.string(), kind: z.enum(["local", "template"]), active: z.boolean(), file: z.string() });
export type ProfileEntry = z.infer<typeof profileEntrySchema>;
// One entry of the notification log (`apm-flow notify log --json`), newest first. `at` is epoch milliseconds; `repo` and `ref` are null on an older entry.
export const notifyLogEntrySchema = z.object({
  at: z.number(), channel: z.string(), event: z.string(), repo: z.string().nullable(),
  ref: z.object({ kind: z.enum(["issue", "pr"]), number: z.number() }).nullable(),
  title: z.string(), message: z.string(),
});
export type NotifyLogEntry = z.infer<typeof notifyLogEntrySchema>;
export const notifyLogSchema = z.array(notifyLogEntrySchema);
export const configViewSchema = z.object({
  repo: z.string(), profile: z.string().nullable(), revision: z.string(), config: z.record(z.string(), z.unknown()),
  sources: z.record(z.string(), sourceSchema), warnings: z.array(z.string()), errors: z.array(z.string()),
  profiles: z.array(profileEntrySchema), grants: z.array(grantSchema), file: z.string().nullable(),
});
export type ConfigView = z.infer<typeof configViewSchema>;

/* ---------- The engine header ---------- */

export const ENGINE_STATES = ["running", "no-new", "draining", "paused", "quota", "stopped", "error", "supervisor-missing", "unset"] as const;
export type EngineState = (typeof ENGINE_STATES)[number];
export const ENGINE: Record<EngineState, { icon: string; word: string; color: "statusSuccess" | "statusWarning" | "statusDanger" | "foregroundMuted" }> = {
  running: { icon: "Activity", word: "Running", color: "statusSuccess" },
  "no-new": { icon: "CirclePause", word: "No new work", color: "statusWarning" },
  draining: { icon: "CirclePause", word: "Draining", color: "statusWarning" },
  paused: { icon: "CirclePause", word: "Paused", color: "statusWarning" },
  quota: { icon: "CirclePause", word: "Paused (quota)", color: "statusWarning" },
  stopped: { icon: "CircleStop", word: "Off", color: "foregroundMuted" },
  error: { icon: "AlertCircle", word: "Engine error", color: "statusDanger" },
  "supervisor-missing": { icon: "UserX", word: "Supervisor missing", color: "statusWarning" },
  unset: { icon: "CircleHelp", word: "Not set up", color: "foregroundMuted" },
};

// "12 s ago", "3 min ago", "2 h ago", "4 d ago".
export function ago(iso: string | number | null | undefined, now: number): string {
  const t = typeof iso === "number" ? iso : iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return "never";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
// "17:20" today, else "Mon 17:20".
export function clock(iso: string, now: number): string {
  const d = new Date(iso);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return new Date(now).toDateString() === d.toDateString() ? hm : `${d.toLocaleDateString("en", { weekday: "short" })} ${hm}`;
}
export const untilText = (u: RuntimeEntry["until"], now: number) => (u == null ? "no expiry" : typeof u === "string" ? `until ${clock(u, now)}` : `until labelled ${u.labelled}`);

export const SUPERVISOR_MODES = ["idle", "copilot", "autopilot"] as const;
export type SupervisorMode = (typeof SUPERVISOR_MODES)[number];
export const panelSupervisorMode = (p?: { supervisorMode?: SupervisorMode; overseerMode?: "on" | "recommend" | "off" } | null): SupervisorMode =>
  p?.supervisorMode ?? (p?.overseerMode === "off" ? "idle" : p?.overseerMode === "on" ? "autopilot" : "copilot");

// The header's state and its detail line; the first rule that matches wins.
export function engineHeader(s: EngineStatus, now: number): { state: EngineState; line: string } {
  const p = s.panel;
  const tick = p?.health?.lastTick ? `tick ${ago(p.health.lastTick, now)}` : null;
  const mode = panelSupervisorMode(p);
  const sup = p?.supervisor;
  const supervisor = mode === "idle" ? "supervisor idle" : sup ? (sup.online ? `supervisor ${mode}` : `supervisor seen ${ago(sup.seen, now)}`) : "no supervisor";
  if (!s.host?.checkout && !p?.health) return { state: "unset", line: s.error ?? "no APM engine for this repository on this host" };
  const failed = s.host?.error || p?.health?.error || s.error;
  if (!p?.health && !failed) return { state: "unset", line: "the engine has not ticked in this repository yet" };
  if (failed || p?.stale) {
    const when = p?.health?.lastTick ? ` · stale since ${clock(p.health.lastTick, now)}` : "";
    return { state: "error", line: `${failed ? `last tick failed: ${failed}` : "no tick for three intervals"}${when}` };
  }
  const all = s.pauses.find((e) => !e.provider && !e.expired);
  if (all) {
    const reason = all.reason ? ` · ${all.reason}` : "";
    const until = typeof all.until === "string" ? ` · ${untilText(all.until, now)}` : "";
    if (all.noNew) {
      const active = s.counts.runs > 0 ? `${s.counts.runs} ${s.counts.runs === 1 ? "run" : "runs"} active · ` : "";
      return { state: "no-new", line: `no new work: finishing in-flight · ${active}by ${all.by}${until}${reason}` };
    }
    if (!all.hard && s.counts.runs > 0) {
      return { state: "draining", line: `draining: ${s.counts.runs} ${s.counts.runs === 1 ? "run" : "runs"} left · by ${all.by}${until}${reason}` };
    }
    if (typeof all.until === "string") {
      return { state: "paused", line: `off since ${clock(all.at, now)} by ${all.by} ${untilText(all.until, now)}${reason}` };
    }
    const stoppedCount = all.stopped?.length ?? 0;
    const stoppedNote = stoppedCount ? ` · ${stoppedCount} stopped ${stoppedCount === 1 ? "run" : "runs"}` : "";
    return { state: "stopped", line: `off since ${clock(all.at, now)} by ${all.by}${all.hard ? " (hard off)" : ""}${reason}${stoppedNote}` };
  }
  const allowed = p?.providers.filter((x) => x.allowed) ?? [];
  if (allowed.length && allowed.every((x) => x.pause && !isQuotaPause(x.pause))) {
    const first = allowed[0].pause!;
    return { state: "paused", line: `every provider paused: ${allowed.map((x) => `${x.name} ${untilText(x.pause!.until, now)}`).join(", ")}${first.reason ? ` · ${first.reason}` : ""}` };
  }
  // Every allowed provider paused or out for quota, at least one for quota: admission starts nothing.
  if (allowed.length && allowed.every((x) => x.pause || quotaOut(x))) {
    const out = allowed.filter(quotaOut);
    const resumes = out.map((x) => (x.pause && typeof x.pause.until === "string" ? x.pause.until : x.status?.resetsAt)).filter((t): t is string => !!t).sort()[0];
    return { state: "quota", line: `quota: ${out.map(quotaText).join(", ")}${resumes ? ` · resumes ${clock(resumes, now)}` : ""}` };
  }
  if (mode !== "idle" && !sup?.online && (s.openDecisions > 0 || mode === "autopilot")) {
    const waiting = sup?.waiting === "quota";
    const pending = Boolean(sup?.authorizePending);
    const detail = waiting
      ? (pending ? "authorized · waiting for provider quota" : "waiting for provider quota")
      : pending
        ? "starting · authorization pending"
        : s.openDecisions > 0
          ? `${s.openDecisions} decision${s.openDecisions === 1 ? "" : "s"} wait`
          : "re-authorize to start";
    return { state: "supervisor-missing", line: `no supervisor agent · ${detail}` };
  }
  const slow = p?.alerts?.find((a) => a.kind === "slow-tick")?.text;
  return { state: "running", line: [tick, slow, supervisor, `${p?.attention ?? 0} need attention`].filter(Boolean).join(" · ") };
}

// The provider pause the engine writes and clears from Paseo's usage (workflow/lib/engine/quota.mjs): by engine,
// reason "quota: …".
export const isQuotaPause = (e: RuntimeEntry | null | undefined) => !!e && e.by === "engine" && (e.reason ?? "").startsWith("quota:");
// Out for quota: the engine's quota pause, or (between ticks) over the gate admission applies.
export const quotaOut = (x: ProviderBlock) => isQuotaPause(x.pause) || (!x.pause && x.status?.available === false);

// A provider out for quota, as the header and its block say it: `claude 5h 92%` (the windows at or over the
// threshold), else the gate's or the pause's detail.
export function quotaText(x: ProviderBlock): string {
  const at = x.status?.pausePercent;
  const over = at == null ? [] : (x.quota?.windows ?? []).filter((w) => (w.usedPercent ?? 0) >= at);
  if (over.length) return `${x.name} ${over.map((w) => `${w.name} ${Math.round(w.usedPercent ?? 0)}%`).join(", ")}`;
  if (isQuotaPause(x.pause)) return `${x.name} ${x.pause!.reason!.replace(/^quota:\s*/, "")}`;
  return `${x.name} ${x.status?.detail ?? "unavailable"}`;
}
// The provider block's state word: paused for quota, paused by someone, not in profile, or allowed.
export function providerWord(x: ProviderBlock): { text: string; tone: "warning" | "muted" | "success" } {
  if (quotaOut(x)) return { text: "paused · quota", tone: "warning" };
  if (x.pause) return { text: `paused${x.pause.reason ? ` · ${x.pause.reason}` : ""}`, tone: "warning" };
  if (!x.allowed) return { text: "not in profile", tone: x.running.length ? "warning" : "muted" };
  return { text: "allowed", tone: "success" };
}

// The Capacity row's override marker (`override → 1 until 18:00`): a live override of dispatch.capacity.<role>.
export function capacityOverride(role: string, overrides: RuntimeEntry[], now: number): string | null {
  const e = overrides.find((x) => !x.expired && x.key === `dispatch.capacity.${role}`);
  return e ? `override → ${showValue(e.value)}${e.until ? ` ${untilText(e.until, now)}` : ""}` : null;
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

/* ---------- Merge queue ---------- */

export const MERGE_STAGE: Record<MergeStage, { icon: string; word: string; color: "statusSuccess" | "statusWarning" | "statusDanger" | "foregroundMuted" }> = {
  merging: { icon: "GitMerge", word: "merging", color: "statusSuccess" },
  syncing: { icon: "RefreshCw", word: "syncing", color: "statusSuccess" },
  next: { icon: "ArrowRight", word: "next", color: "statusSuccess" },
  "backing-off": { icon: "RotateCw", word: "backing off", color: "statusWarning" },
  held: { icon: "CirclePause", word: "held", color: "statusWarning" },
};
export const shortSha = (s: string | null | undefined) => rawShortSha(s) || "-";
// The hold card's title and meta. "approved" only when the approval covers the current head: a Blocked hold is
// checked before any approval, so the entry can carry an older approval or none.
export const holdTitle = (e: MergeEntry) => `PR #${e.pr} ${e.approvedHead && e.approvedHead === e.head ? "approved, held" : "held"}: ${e.why}`;
export const holdMeta = (e: MergeEntry) => [
  e.clears ? `clears when ${e.clears}` : null, `head ${shortSha(e.head)}`,
  e.approvedHead ? `approved ${shortSha(e.approvedHead)}${e.approvedHead !== e.head ? " (stale)" : ""}` : "not approved", e.issue ? `#${e.issue}` : null,
].filter(Boolean).join(" · ");
// A queue row's title: the PR number and its title on one line; a PR with no title shows the number.
export const mergeTitle = (e: { pr: number; title?: string | null }) => `#${e.pr}${e.title ? ` ${e.title}` : ""}`;
// What the merge is doing now: the engine's step ("1/3 syncing with main"), else the detail the stage chip lacks.
// The chip already says the stage, so `next` has no text and the other stages do not repeat their word.
// A held row whose reason is the queue's pause text has no step: the header already says "paused: <reason>".
export function mergeStepText(e: MergeEntry, now: number, paused?: string | null): string | null {
  if (e.step) return `${e.step.n}/${e.step.of} ${e.step.doing}`;
  if (e.stage === "backing-off") return e.until ? `retry in ${Math.max(1, Math.ceil((Date.parse(e.until) - now) / 60_000))} m` : null;
  if (e.stage === "held") return e.why && e.why !== paused ? e.why : null;
  return null;
}
// The row's second line after the step: head vs approved head (a stale approval says so), the retry count with its end, partial.
export function mergeMeta(e: MergeEntry, now: number): string {
  const stale = !!e.approvedHead && e.approvedHead !== e.head;
  const approved = e.approvedHead ? `approved ${shortSha(e.approvedHead)}${e.approvedBy ? ` by ${e.approvedBy}` : ""}${stale ? " (stale)" : ""}` : "not approved";
  return [
    `head ${shortSha(e.head)}`, approved,
    e.attempts ? `attempt ${e.attempts} of ${MERGE_ATTEMPTS}${e.until ? ` · until ${clock(e.until, now)}` : ""}` : null,
    e.partial ? "partial: comments not read this tick" : null,
  ].filter(Boolean).join(" · ");
}
// The structured parts of a queue row, so the panel draws chips instead of one dotted line. Badges: what needs a look
// (`needs you`, `outside APM`, a stale approval, a duplicate) in warning, `partial` in muted.
export type MergeBadge = { key: "needs-you" | "outside" | "stale" | "duplicate" | "partial"; text: string; tone: "warning" | "muted" };
export function mergeBadges(e: MergeEntry): MergeBadge[] {
  const out: MergeBadge[] = [];
  if (e.needsYou) out.push({ key: "needs-you", text: "needs you", tone: "warning" });
  if (e.outside) out.push({ key: "outside", text: "outside APM", tone: "warning" });
  if (e.approvedHead && e.approvedHead !== e.head) out.push({ key: "stale", text: "stale approval", tone: "warning" });
  if (e.duplicateOf?.length) out.push({ key: "duplicate", text: `duplicate of ${e.duplicateOf.map((p) => `PR #${p}`).join(", ")}`, tone: "warning" });
  if (e.partial) out.push({ key: "partial", text: "partial: comments not read", tone: "muted" });
  return out;
}
// Who approved the current head, for the approve icon under a queue row: the name shown (`Supervisor` for a delegated
// approval, else the login) and the accessible label. Null without an approval of the current head (a stale approval is a
// badge and a fact), or without a name (an old record).
export function mergeApprover(e: MergeEntry): { name: string; a11y: string } | null {
  if (!e.approvedHead || e.approvedHead !== e.head || !e.approvedBy) return null;
  return e.approvedVia === "supervisor"
    ? { name: "Supervisor", a11y: `Approved by Supervisor for ${e.approvedBy}` }
    : { name: e.approvedBy, a11y: `Approved by ${e.approvedBy}` };
}
// The quiet facts under a queue row, each a short piece: head, queue age, and the retry count with its end. A current
// approval is the approve icon (mergeApprover), so only a stale approval or none is a fact here.
export function mergeFacts(e: MergeEntry, now: number): string[] {
  const stale = !!e.approvedHead && e.approvedHead !== e.head;
  return [
    `head ${shortSha(e.head)}`,
    stale ? `approved ${shortSha(e.approvedHead)}` : !e.approvedHead ? "not approved" : e.approvedBy ? null : "approved",
    e.enqueuedAt ? `queued ${ago(e.enqueuedAt, now)}` : null,
    // A backing-off row's step line already says when the retry comes, so the end shows once.
    e.attempts ? `attempt ${e.attempts} of ${MERGE_ATTEMPTS}${e.until && !(e.stage === "backing-off" && !e.step) ? ` · until ${clock(e.until, now)}` : ""}` : null,
  ].filter((x): x is string => !!x);
}
// A queued row's accessible name: the label of a press row hides its content from screen readers, so it carries the PR, position,
// stage word, step, "clears when" and the badge texts.
export const mergeRowLabel = (e: MergeEntry, word: string, step: string | null): string =>
  [`Open PR #${e.pr}${e.title ? ` ${e.title}` : ""} on GitHub`, e.position ? `position ${e.position}` : null, word, step, e.clears ? `clears when ${e.clears}` : null, ...mergeBadges(e).map((b) => b.text), mergeApprover(e)?.a11y]
    .filter(Boolean).join(", ");
// The merges the Merge queue panel shows.
export const MERGED_SHOWN = 2;
// The queue in FIFO order: `position`, else `enqueuedAt`, then the PR number. A v1 record has neither, so it keeps PR
// order. Only the queue's own stages are listed: an old record may also hold the hold-only stages (refused,
// awaiting-approval, ...) in `prs`, and those are not queued.
export function queueOrder(q: Pick<MergeQueue, "prs"> | null | undefined): MergeEntry[] {
  const at = (e: MergeEntry) => (e.enqueuedAt ? Date.parse(e.enqueuedAt) : NaN);
  return (q?.prs ?? []).filter((e) => (MERGE_STAGES as readonly string[]).includes(e.stage)).sort((a, b) =>
    (a.position ?? Infinity) - (b.position ?? Infinity) || (Number.isFinite(at(a)) && Number.isFinite(at(b)) ? at(a) - at(b) : 0) || a.pr - b.pr);
}
// The APM tab's Merge queue reads as one sequence: the queued PRs tail first with the head (the next to merge) last,
// then the merges newest first. `head` is the PR number of the queue head, or null with no queued PR.
export function mergePanelRows(q: Pick<MergeQueue, "prs" | "merged"> | null | undefined): { queued: MergeEntry[]; head: number | null; merged: MergeQueue["merged"] } {
  const order = queueOrder(q);
  const time = (m: { at: string | number }) => (typeof m.at === "number" ? m.at : Date.parse(m.at));
  const merged = [...(q?.merged ?? [])].sort((a, b) => (Number.isFinite(time(b)) ? time(b) : -Infinity) - (Number.isFinite(time(a)) ? time(a) : -Infinity));
  return { queued: [...order].reverse(), head: order[0]?.pr ?? null, merged: merged.slice(0, MERGED_SHOWN) };
}
// The queued rows that show while the list animates. A row that is leaving because its PR merged (it is now under Recently
// merged) goes at once, so the PR is never in both groups, even for the length of an exit fade. `leaving` rows of PRs that
// did not merge still fade out. `dropped` holds the keys to release from the presence list.
export function queuedRowsShown<T extends { key: string; leaving: boolean; item: { pr: number } }>(shown: T[], merged: { pr: number }[]): { rows: T[]; dropped: string[] } {
  const mergedPrs = new Set(merged.map((m) => m.pr));
  const dropped = shown.filter((e) => e.leaving && mergedPrs.has(e.item.pr)).map((e) => e.key);
  return { rows: shown.filter((e) => !dropped.includes(e.key)), dropped };
}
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
export function slotWhere(slots: RoleSlots[], r: RunRow): string {
  const s = slots.find((x) => x.role === r.role);
  const i = s ? s.filled.findIndex((f) => f.run === r.run) : -1;
  if (s && i >= 0) return `${s.role}, slot ${i + 1} of ${s.max}`;
  if (r.userWaitSuspended?.pendingResume) return `${r.role}, answered — queued to resume when a slot opens`;
  if (r.userWaitSuspended) return `${r.role}, suspended waiting on you (slot released)`;
  return FINISHED_STATES.includes(r.state) ? "ended, holds no slot" : `${r.role}, holds no slot`;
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
// The state pill: word plus icon. family: a client/tint.ts state family name; outline: a status token
// drawn as a 1px outline and text; neither: muted.
export type Pill = { word: string; icon: string; family?: "working" | "blocked" | "ready"; outline?: "statusDanger" };
export function runPill(state: string, run?: Pick<RunRow, "queueReason" | "userWaitSuspended"> | null): Pill {
  if (state === "waiting" && run?.userWaitSuspended) {
    return run.userWaitSuspended.pendingResume
      ? { word: "queued: resume", icon: "Clock", family: "ready" }
      : { word: "suspended: waiting on you", icon: "Hand", family: "blocked" };
  }
  const pill = Object.hasOwn(RUN_PILLS, state) ? RUN_PILLS[state]! : { icon: "Circle" };
  return { ...pill, word: pill.word ?? state };
}
const RUN_PILLS: Record<string, Omit<Pill, "word"> & { word?: string }> = {
  queued: { icon: "Clock", family: "ready" }, starting: { icon: "Clock", family: "ready" },
  running: { word: "running", icon: "Activity", family: "working" },
  waiting: { word: "waiting on you", icon: "Hand", family: "blocked" },
  suspended: { word: "queued: quota", icon: "Clock", family: "ready" },
  lost: { word: "lost", icon: "CircleDashed", outline: "statusDanger" },
  no_report: { word: "no report", icon: "FileX", outline: "statusDanger" },
  failed: { word: "failed", icon: "CircleX", outline: "statusDanger" },
  ended: { icon: "Hourglass" }, reported: { icon: "Hourglass" },
  published: { word: "published", icon: "Check" },
  recorded: { word: "done", icon: "Check" },
  cancelled: { word: "cancelled", icon: "Ban" },
};
export const startedByText = (r: RunRow, me: string | null) =>
  !r.startedBy || r.startedBy.kind === "engine" ? "engine" : r.startedBy.by && r.startedBy.by === me ? "you" : r.startedBy.kind === "overseer" || r.startedBy.kind === "supervisor" ? `supervisor${r.startedBy.by ? ` ${r.startedBy.by}` : ""}` : r.startedBy.by ?? r.startedBy.kind;
export const canRetry = (r: RunRow) => ["failed", "lost", "no_report", "cancelled"].includes(r.state);
// Only a run that still works can be cancelled: cancelling an ended or published one would drop its report.
// Only a run waiting for quota is handed off, and only by the maintainer (the engine waits in place).
export const canHandOff = (r: RunRow) => r.state === "suspended";
export const canCancel = (r: RunRow) => ["queued", "starting", "running", "waiting", "suspended"].includes(r.state);

/* ---------- Settings: effective config with sources ---------- */

export const CONFIG_GROUPS = ["Providers and policy", "Roles and models", "Capacity", "Quota", "Review", "Permissions", "Engine and notify", "From the repository"] as const;
export type ConfigGroup = (typeof CONFIG_GROUPS)[number];
export type ConfigRow = { key: string; value: unknown; source: Source; editable: boolean; doc: string | null };

const GROUP_OF: [RegExp, ConfigGroup][] = [
  [/^dispatch\.(provider|providers)$|^providers\./, "Providers and policy"],
  [/^dispatch\.roles\.|^supervisor\./, "Roles and models"],
  [/^dispatch\.(capacity|backlog|maxOpenIssues$)/, "Capacity"],
  [/^quota\./, "Quota"],
  [/^review\./, "Review"],
  [/^permissions\.|^dispatch\.permissionMode$/, "Permissions"],
];
export function groupOf(key: string): ConfigGroup {
  if (nodeAt(key)?.scope === "repo") return "From the repository";
  return GROUP_OF.find(([re]) => re.test(key))?.[1] ?? "Engine and notify";
}
// Every value with its winning source, grouped; repository facts are read-only.
export function configRows(view: Pick<ConfigView, "config" | "sources">): Map<ConfigGroup, ConfigRow[]> {
  const out = new Map<ConfigGroup, ConfigRow[]>(CONFIG_GROUPS.map((g) => [g, []]));
  for (const key of Object.keys(view.sources).sort()) {
    const n = nodeAt(key);
    const row = { key, value: valueAt(view.config, key), source: view.sources[key], editable: !!n && n.scope !== "repo", doc: n?.doc ?? null };
    out.get(groupOf(key))!.push(row);
  }
  return out;
}
// The Capacity group (docs/design.md 9.4.2): the keys with a stepper come first (each role's capacity in DISPATCH_ROLES
// order, then maxOpenIssues); the rest stay generic rows. The two lists never share a key.
export const isStepperKey = (key: string) => key === "dispatch.maxOpenIssues" || /^dispatch\.capacity\.[^.]+$/.test(key);
export function capacityRows(rows: ConfigRow[]): { steppers: ConfigRow[]; rest: ConfigRow[] } {
  const rank = (k: string) => {
    const i = k === "dispatch.maxOpenIssues" ? DISPATCH_ROLES.length : DISPATCH_ROLES.indexOf(k.slice("dispatch.capacity.".length));
    return i < 0 ? DISPATCH_ROLES.length + 1 : i;
  };
  const steppers = rows.filter((r) => r.editable && isStepperKey(r.key)).sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key));
  return { steppers, rest: rows.filter((r) => !steppers.includes(r)) };
}
// The smallest value a stepper key takes, from its schema node (a union takes its integer variant's minimum).
export function stepMin(key: string): number {
  const n = nodeAt(key) as { t?: string; min?: number; variants?: { t: string; min?: number }[] } | null;
  const m = n?.t === "union" ? n.variants?.find((v) => v.t === "integer")?.min : n?.min;
  return m ?? 0;
}
// A stepper's value as shown: maxOpenIssues at null reads `auto`.
export const stepText = (v: unknown) => (v === null || v === undefined ? "auto" : String(v));
// One press: +1 or -1. maxOpenIssues: + on null gives its minimum, - on its minimum gives null (auto). Elsewhere never below the minimum.
export function stepValue(key: string, v: unknown, dir: 1 | -1): unknown {
  const min = stepMin(key);
  const nullable = key === "dispatch.maxOpenIssues";
  if (v === null || v === undefined) return dir > 0 ? min : null;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return v;
  if (dir < 0 && n <= min) return nullable ? null : min;
  return n + dir;
}
// A press at the minimum does nothing for a capacity role; maxOpenIssues steps down to null, then stays.
export const canStepDown = (key: string, v: unknown) => (key === "dispatch.maxOpenIssues" ? v !== null && v !== undefined : typeof v === "number" && v > stepMin(key));
export function valueAt(obj: unknown, key: string): unknown {
  let o: unknown = obj;
  for (const p of splitKey(key)) {
    if (!o || typeof o !== "object") return undefined;
    o = (o as Record<string, unknown>)[p];
  }
  return o;
}
// The source badge: kit, repo, profile: <name>, grant · all profiles, override · until 18:00.
export type Badge = { text: string; kind: "kit" | "repo" | "profile" | "grant" | "override" };
export function sourceBadge(s: Source | "grant", now: number): Badge {
  if (s === "grant") return { text: "grant · all profiles", kind: "grant" };
  if (s.layer === "runtime") return { text: `override · ${s.until ? untilText(s.until, now).replace(/^until /, "until ") : "no expiry"}`, kind: "override" };
  if (s.layer === "profile") return { text: `profile: ${s.profile ?? "?"}`, kind: "profile" };
  return { text: s.layer, kind: s.layer };
}

// A value as the row's text field shows it, and the text read back for the key's schema node.
export const showValue = (v: unknown) => (v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v));
export function parseValue(text: string, key: string): unknown {
  const t = nodeAt(key)?.t;
  const s = text.trim();
  if (t === "string" || t === "enum") return text;
  if (s === "") return t === "list" ? [] : null;
  try {
    return JSON.parse(s);
  } catch {
    // A bare list of words: "codebuddy, claude".
    if (t === "list") return s.split(",").map((x) => x.trim()).filter(Boolean);
    return text;
  }
}
// The schema's errors for setting key to value (the confirm dialog shows them inline; the server checks again).
export function changeErrors(key: string, value: unknown): string[] {
  const n = nodeAt(key);
  if (!n) return [notAKey(key)];
  if (n.scope === "repo") return [`${key} is a repository fact; change it by PR`];
  if (value === null) return [];
  return validateValue(value, n, splitKey(key)).errors;
}

/* ---------- Override for a while ---------- */

export const OVERRIDE_FOR = ["1h", "2h", "tomorrow", "custom"] as const;
export type OverrideFor = (typeof OVERRIDE_FOR)[number];
// The CLI's --for/--until value: a duration, tomorrow 09:00 local time, or what the maintainer typed.
export function overrideUntil(choice: OverrideFor, custom: string, now: number): string {
  if (choice === "1h" || choice === "2h") return choice;
  if (choice === "custom") return custom.trim();
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d.toISOString();
}

/* ---------- Runtime entries ---------- */

// What an entry does, as its row's title: `capacity.implementer = 1`, `claude paused`, `#135`, `PR #110`, the rule.
export const runtimeWhat = (e: RuntimeEntry): string => RUNTIME_WHAT[e.kind](e);
const RUNTIME_WHAT: Record<RuntimeEntry["kind"], (e: RuntimeEntry) => string> = {
  override: (e) => `${(e.key ?? "").replace(/^dispatch\./, "")} = ${showValue(e.value)}`,
  pause: (e) => (e.provider && `${e.provider} paused`) || (e.hard && "engine off (hard off)") || (e.drain && "engine draining") || "dispatch paused",
  defer: (e) => `#${e.issue}`,
  hold: (e) => (e.pr ? `PR #${e.pr}` : `#${e.issue}`),
  rule: (e) => e.text ?? "",
  drain: (e) => `${e.provider} draining`,
  "unattended-allow": (e) => (e.run && `unattended-allow · run ${e.run}`) || (e.role && `unattended-allow · ${e.role}`) || "unattended-allow",
};
// The Holds section: a hold that has not expired, against the rest of the runtime entries.
export function splitHolds(entries: RuntimeEntry[]): { holds: RuntimeEntry[]; rest: RuntimeEntry[] } {
  const isHold = (e: RuntimeEntry) => e.kind === "hold" && !e.expired;
  return { holds: entries.filter(isHold), rest: entries.filter((e) => !isHold(e)) };
}
// Who set a hold: "by supervisor after decision d-245".
export const holdWho = (e: RuntimeEntry) => `by ${e.by}${e.decision ? ` after decision ${e.decision}` : ""}`;
const holdWork = (e: RuntimeEntry) => (e.pr ? `PR #${e.pr}` : `#${e.issue}`);
// What releasing does and when it is safe, from what the hold records (release signal, time or waitFor); else says none is recorded.
export function holdRelease(e: RuntimeEntry, now: number): string {
  const does = `Releasing lets the engine start work on ${holdWork(e)} again.`;
  const when = e.release ? `Lifts itself when ${e.release.signal}${e.release.target ? ` #${e.release.target}` : ""}.`
    : typeof e.until === "string" ? `Lifts itself at ${clock(e.until, now)}.`
    : e.waitFor?.length && !e.closing ? `Resumes when ${e.waitFor.map((n) => `#${n}`).join(", ")} completes.`
    : "No release condition recorded.";
  return `${does} ${when}`;
}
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
export type RunDetail = { run: Record<string, unknown>; events: { at?: string; kind?: string; from?: string | null; to?: string; note?: string; by?: string; decision?: string; rule?: string; subject?: string; answer?: string; provider?: string | null; model?: string | null; why?: string; thresholdMinutes?: number; reason?: string }[] };
type RunEvent = RunDetail["events"][number];
const EVENT_TEXT: Record<string, (e: RunEvent) => string> = {
  "run.created": (e) => `created${e.provider ? ` on ${e.provider}${e.model ? ` (${e.model})` : ""}` : ""}${e.why ? ` · ${e.why}` : ""}`,
  run: (e) => `${e.from ? `${e.from} → ` : ""}${e.to}${e.note ? ` · ${e.note}` : ""}`,
  permission: (e) => `permission ${e.decision}: ${e.subject}${e.decision === "deny" && e.rule ? ` (${e.rule})` : ""}`,
  "permission.answer": (e) => `${e.by} answered ${e.answer}: ${e.subject ?? ""}`,
  "non-blocking.suspend": (e) => `suspended waiting on you${e.thresholdMinutes ? ` after ${formatNonBlockingWait(e.thresholdMinutes)}` : ""} (slot released)`,
  "non-blocking.resume": (e) => `resumed after answer${e.answer ? ` (${e.answer})` : ""}`,
  "non-blocking.clear": (e) => `suspension cleared${e.reason ? ` (${e.reason})` : ""}`,
  "run.cancel": (e) => `cancelled by ${e.by}`, "run.retry": (e) => `retry queued by ${e.by}`,
};
export const eventText = (e: RunEvent) => (e.kind !== undefined && Object.hasOwn(EVENT_TEXT, e.kind) ? EVENT_TEXT[e.kind]!(e) : e.kind ?? "");
// The row's action word: rules are marked done, deferrals undone, the rest released.
export const runtimeAction = (e: RuntimeEntry) => (e.kind === "rule" ? "Done" : e.kind === "defer" ? "Undefer" : "Release");
