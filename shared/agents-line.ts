// The Agents tab's production line (docs/design.md section 10) as the engine reports it: the line at a time and the
// brief of one item (`apm-flow engine line`, workflow/lib/engine/history.mjs). One definition for the engine JSON, the
// server and the client: zod schemas with the types inferred from them. The objects are not strict, so a field the engine
// adds later does not break an older board.
import { z } from "zod";
import { AGENT_PROVIDERS, AGENT_ROLES } from "./agents.ts";

// A time the board sends to `engine line`: it parses as a date, so a value such as `--issue` never becomes a CLI flag.
// It starts with a digit: `Date.parse` alone accepts `-1` and `--since-merge 1`.
export const isoTimeSchema = z.string().regex(/^\d/, "not an ISO time").refine((s) => !Number.isNaN(Date.parse(s)), "not an ISO time");

export const STATIONS = ["plan", "implement", "review", "verify", "approval", "merge"] as const;
export type Station = (typeof STATIONS)[number];
const stationSchema = z.enum(STATIONS);

export const toneSchema = z.enum(["ok", "warn", "danger", "muted"]);
export type Tone = z.infer<typeof toneSchema>;

// The agent on a crate: `name` is the phase or role and the issue; the engine sets `open` to "self" for a live run with a Paseo agent.
// `run` is the run's id (`id` is the Paseo agent's id when there is one); optional, so the output of an older engine parses.
export const cardAgentSchema = z.object({
  id: z.string(), run: z.string().nullable().optional(), name: z.string(), role: z.enum(AGENT_ROLES), provider: z.enum([...AGENT_PROVIDERS, "other"]), model: z.string().nullable(),
  status: z.enum(["running", "idle", "attention"]), since: z.string().nullable(), open: z.enum(["self", "supervisor"]).nullable(),
});

// A station's mark on the item when it handed it on: done, or failed (a verdict that sends it back). `at` is epoch ms;
// `pr` is the PR it handled there, if any.
export const stampSchema = z.object({ station: stationSchema, outcome: z.enum(["done", "fail"]), at: z.number(), pr: z.number().nullable() });
export type Stamp = z.infer<typeof stampSchema>;

// An approval decision on a crate: the outcome and who made it, or the wait
// for it. `state` is one of `Awaiting approval`, `Human approved`,
// `Human rejected`, `Supervisor approved`, `Supervisor rejected`; `by` is the
// actor's login, `actor` is `human` or `supervisor`, `at` is the decision
// time. Optional, so the output of an older engine still parses.
export const approvalSchema = z.object({
  state: z.string(), by: z.string().nullable(), actor: z.string().nullable(), pr: z.number().nullable(), head: z.string().nullable(), at: z.string(),
});
export type Approval = z.infer<typeof approvalSchema>;
// A recorded zero-reviewer plan for the crate's PR: the review station was deliberately skipped, with the plan's reason
// and the time it was recorded (epoch ms). Absent when the review is pending, unknown, or ran.
export const reviewSkipSchema = z.object({ pr: z.number(), at: z.number(), reason: z.string() });
export type ReviewSkip = z.infer<typeof reviewSkipSchema>;
// A recorded merge hand-back for rework on the crate's PR: the PR and when the
// engine sent it back (epoch ms). The fold sets it only from a recorded
// merge-related `sync-main` hand-back for the active PR at or before the frame
// time. Old payloads without `rework` still parse.
export const reworkSchema = z.object({ pr: z.number(), at: z.number() });
export type Rework = z.infer<typeof reworkSchema>;

// A merge attempt in progress on the crate's PR: the PR, the head the engine tries to merge, and when the attempt
// started (epoch ms). Absent when no attempt is active: approval, queueing, and branch sync alone leave it unset, and a
// matching failure, moved head, unknown outcome, or confirmed merge ends it.
export const mergeStateSchema = z.object({ pr: z.number(), head: z.string(), since: z.number() });
export type MergeState = z.infer<typeof mergeStateSchema>;

// One confirmed PR shipment: the PR number, the issue it closed (null when the branch maps to no issue), the display
// title, and the merge time (GitHub's merge time when the engine recorded it, else the confirmation time), as an ISO time.
// Closure and snapshot absence yield no item. Later work on the same issue keeps the first PR's item.
export const shipItemSchema = z.object({ pr: z.number(), issue: z.number().nullable(), title: z.string(), at: z.string() });
export type ShipItem = z.infer<typeof shipItemSchema>;

// Why a crate with no agent stands still, on the live line only (client/agents-plates.ts): `status` is the head word
// (client/agents-line.ts `laneState` decides it), `reason` the pause or the admission refusal behind it (null when nothing
// holds it back), `tone` its color. `queued`: the reason is a wait for a resource (a hold, a refused or admitted job, an
// engine pause), the second tier of the lane order; a wait on the maintainer is not. Optional, so the engine's output parses unchanged.
export const crateIdleSchema = z.object({ status: z.string(), reason: z.string().nullable(), tone: toneSchema, queued: z.boolean().optional(), waitsOnYou: z.boolean().optional() });
export type CrateIdle = z.infer<typeof crateIdleSchema>;

// A crate's place in the live merge queue, joined by the client (client/agents-plates.ts `liveLine`); the engine never writes
// it, so old payloads parse. `position`: the queue place (null when the entry has none); `first`: the first entry of the queue
// (merging now, or next to merge); `merging`: the entry merges or syncs now.
const crateQueueSchema = z.object({ position: z.number().nullable(), first: z.boolean(), merging: z.boolean() });

// One item on the line. `prs` oldest first; `since` is when it reached its station (epoch ms); `trail` its stamps, oldest
// first; `waitsOnYou` marks a crate held for the maintainer; `paused`, its run waits for quota; `planOnly`, every run it had
// up to the frame time is a planner's (the live line hides it while nothing is dispatched).
export const crateSchema = z.object({
  issue: z.number(), title: z.string(), prs: z.array(z.number()), station: z.union([stationSchema, z.literal("shipped")]),
  agents: z.array(cardAgentSchema), since: z.number(), trail: z.array(stampSchema), waitsOnYou: z.boolean().optional(), paused: z.boolean().optional(),
  planOnly: z.boolean().optional(), idle: crateIdleSchema.optional(),
  approval: approvalSchema.optional(), rework: reworkSchema.optional(),
  reviewSkip: reviewSkipSchema.optional(), merge: mergeStateSchema.optional(), queue: crateQueueSchema.optional(),
});
export type Crate = z.infer<typeof crateSchema>;

// What the engine does at a station, in two or three words, and its slots (`2 of 3`).
export const stationStateSchema = z.object({ station: stationSchema, word: z.string(), tone: toneSchema, slots: z.string().nullable() });
export type StationState = z.infer<typeof stationStateSchema>;
// `facts`: the booth's text (the accessible label, and the engine's string facts); `chips`: the live engine's facts as labels
// (shared/panel.ts `engineChips`). A line with chips draws them; a line with none (the engine's own output, before the status
// feed speaks) draws its facts as muted chips.
const engineChipSchema = z.object({ key: z.string(), label: z.string(), icon: z.string().optional(), tone: toneSchema, action: z.enum(["attention"]).optional() });
export const engineHeadSchema = z.object({ word: z.string(), tone: toneSchema, facts: z.array(z.string()), chips: z.array(engineChipSchema).optional(), subtitle: z.string().nullable().optional(), tick: z.string().nullable().optional(), running: z.boolean() });
export type EngineHead = z.infer<typeof engineHeadSchema>;

// The repository's supervisor, drawn in the control booth: its Paseo agent (null for no agent id), provider, mode and, live,
// its state (`attention`: it waits for the maintainer). `since` is when its agent started.
export const supervisorSchema = z.object({
  agentId: z.string().nullable(), provider: z.enum([...AGENT_PROVIDERS, "other"]), mode: z.enum(["idle", "copilot", "autopilot"]),
  since: z.string().nullable(), status: z.enum(["running", "idle", "attention"]).default("running"),
});
export type Supervisor = z.infer<typeof supervisorSchema>;

// `repo`: agents that work for the repository rather than an item (setup), shown in the control booth. `supervisor`: null
// with no supervisor agent; the default keeps the output of an older engine parsing. `shipped` counts the merged PRs;
// `shipItems` lists one item per confirmed PR merge. Old payloads without `shipItems` still parse.
export const lineDataSchema = z.object({
  crates: z.array(crateSchema), stations: z.array(stationStateSchema), engine: engineHeadSchema, shipped: z.number(), shipItems: z.array(shipItemSchema).default([]), repo: z.array(cardAgentSchema),
  supervisor: supervisorSchema.nullable().default(null),
});
export type LineData = z.infer<typeof lineDataSchema>;

// What the history holds, as UTC days (YYYY-MM-DD): `from` is the first day kept, null when the history is empty; `to` is
// today's day, never null.
const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const lineRangeSchema = z.object({ from: daySchema.nullable(), to: daySchema });
// `truncated`: the time asked for lies before the first day kept.
export const lineAtSchema = lineDataSchema.extend({ at: z.string(), range: lineRangeSchema, truncated: z.boolean() });
export type LineAt = z.infer<typeof lineAtSchema>;

// The brief of one item (`engine line --brief --issue <n>`): its runs and the events between them as one list. Times are
// ISO strings, durations ms. A run entry has `kind: "run"`; any other entry is an item event with its `text`.
const waitSpanSchema = z.object({ from: z.string(), to: z.string().nullable() });
const briefBaseSchema = z.object({ at: z.string(), sinceMs: z.number().nullable(), round: z.number(), issue: z.number() });
export const briefRunSchema = briefBaseSchema.extend({
  kind: z.literal("run"), run: z.string(), role: z.string(), station: stationSchema.nullable(), provider: z.string().nullable(), model: z.string().nullable(), attempt: z.number(),
  pr: z.number().nullable(), queued: z.string(), started: z.string().nullable(), ended: z.string().nullable(), reported: z.string().nullable(),
  status: z.string().nullable(), findings: z.number().nullable(), head: z.string().nullable(), note: z.string().nullable(),
  quotaWaits: z.array(waitSpanSchema.extend({ pool: z.string().nullable(), ms: z.number().nullable() })),
  permissionWaits: z.array(waitSpanSchema.extend({ request: z.string().nullable(), subject: z.string().nullable(), decision: z.string().nullable(), answer: z.string().nullable(), by: z.string().nullable(), waitMs: z.number().nullable() })),
  // Why the run came when it did (see The brief in workflow/spec/engine.md). Optional, so an older payload still parses.
  slotWait: z.object({ ms: z.number(), busy: z.array(z.number()) }).optional(),
  cause: z.enum(["rework", "review-fix", "verify-fix"]).optional(),
  stale: z.boolean().optional(),
});
// `actor` names who made the step (`engine`); a `rework` entry has `reason` (`conflict` or `merge-refused`) and `count`.
export const briefEventSchema = briefBaseSchema.extend({
  kind: z.string(), text: z.string(), pr: z.number().nullable().optional(), role: z.string().nullable().optional(), run: z.string().nullable().optional(), by: z.string().nullable().optional(), head: z.string().nullable().optional(), outcome: z.string().nullable().optional(),
  actor: z.string().optional(), reason: z.string().optional(), count: z.number().optional(),
});
export const lineBriefSchema = z.object({
  issue: z.number(),
  entries: z.array(z.union([briefRunSchema, briefEventSchema])),
  durations: z.object({
    rounds: z.array(z.object({ round: z.number(), roles: z.record(z.string(), z.number()), quotaWait: z.number(), permissionWait: z.number() })),
    maintainerWait: z.object({ totalMs: z.number(), spans: z.array(z.object({ why: z.enum(["pass", "needs-user", "design-review"]), from: z.string(), to: z.string().nullable(), ms: z.number().nullable() })) }),
  }),
  range: lineRangeSchema, truncated: z.boolean(),
});
export type LineBrief = z.infer<typeof lineBriefSchema>;
