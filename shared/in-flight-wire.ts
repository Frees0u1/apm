// The In flight wire shapes (docs/design.md 2.3, workflow/spec/merge.md 3b).
// Split from shared/panel.ts by responsibility: the For you In flight row and its merge and wait facts.
// No Node imports: the client loads it.
import { z } from "zod";
import { IN_FLIGHT_STAGES } from "./for-you.mjs";
import { wireMessageSchema } from "./wire-message.ts";

export const inFlightStageSchema = z.enum(IN_FLIGHT_STAGES as [typeof IN_FLIGHT_STAGES[number], ...typeof IN_FLIGHT_STAGES[number][]]);
// The quota recovery probe that holds a provider. `awaiting` is "permission" while the probe run waits on an ask.
// `usage` is "below" only when fresh usage for the target is under its threshold.
export const probeFactSchema = z.object({
  provider: z.string(),
  run: z.string(),
  issue: z.number().nullable(),
  role: z.string().nullable(),
  awaiting: z.literal("permission").nullable(),
  usage: z.enum(["below", "unknown"]),
});
// One structured admission fact beside an admission reason string.
export const inFlightAdmissionFactSchema = z.object({
  kind: z.enum(["capacity", "quota", "paused", "probe"]),
  role: z.string().nullable().default(null),
  busy: z.number().nullable().default(null),
  cap: z.number().nullable().default(null),
  provider: z.string().nullable().default(null),
  window: z.string().nullable().default(null),
  percent: z.number().nullable().default(null),
  threshold: z.number().nullable().default(null),
  resetsAt: z.string().nullable().default(null),
  by: z.string().nullable().default(null),
  probe: probeFactSchema.optional(),
});
export type InFlightAdmissionFact = z.infer<typeof inFlightAdmissionFactSchema>;
// Structured reviewer wait facts: open slots, planned slots, open statuses in slot order.
export const inFlightReviewersSchema = z.object({
  open: z.number(),
  planned: z.number(),
  statuses: z.array(z.string()),
});
export type InFlightReviewers = z.infer<typeof inFlightReviewersSchema>;
// Structured inbox facts: event count, kinds in inbox order, first admission fact or null.
export const inFlightInboxSchema = z.object({
  count: z.number(),
  kinds: z.array(z.string()),
  refusal: inFlightAdmissionFactSchema.nullable().default(null),
});
export type InFlightInbox = z.infer<typeof inFlightInboxSchema>;
// One queued row's wait: what the PR waits on in the engine queue.
export const inFlightWaitSchema = z.object({
  kind: z.enum(["ci-fix", "sync", "review", "review-fix", "fix"]),
  position: z.number().nullable().default(null),
  why: z.string().nullable().default(null),
  fact: inFlightAdmissionFactSchema.nullable().optional(),
});
export type InFlightWait = z.infer<typeof inFlightWaitSchema>;
// A compact row leaves out each null fact, so each one defaults to null.
export const inFlightMergeSchema = z.object({
  why: z.string().nullable().default(null),
  // What clears the hold; optional so a feed of an older engine still parses.
  clears: z.string().nullable().optional(),
  code: z.string().nullable().optional(),
  until: z.string().nullable().default(null),
  step: z.object({ n: z.number(), of: z.number(), doing: z.string() }).nullable().default(null),
  attempts: z.number().nullable().default(null),
  position: z.number().nullable().default(null),
  paused: z.string().nullable().default(null),
  reviewers: inFlightReviewersSchema.nullable().optional(),
  inbox: inFlightInboxSchema.nullable().optional(),
});
export type InFlightMerge = z.infer<typeof inFlightMergeSchema>;
// The Approved stamp fact (shared/for-you.mjs approvalOf): present only while the approval holds at the current head.
// `by` is the approver's login and `via` who approved; both are null while the record lacks them. Optional, so a feed of an
// older engine still parses and shows no stamp.
export const approvalFactSchema = z.object({
  by: z.string().nullable().default(null),
  via: z.enum(["maintainer", "supervisor"]).nullable().default(null),
  // The head the fact holds at: the review sheet uses the fact only for the head it shows.
  head: z.string().nullable().optional(),
});
export type ApprovalFact = z.infer<typeof approvalFactSchema>;
export const inFlightRowSchema = z.object({
  pr: z.number(),
  title: z.string().nullable(),
  stage: inFlightStageSchema,
  // A compact row leaves out `reason`, `reasonMsg`, `position` and `updatedAt`, which the In flight list does not read.
  reason: z.string().default(""),
  reasonMsg: wireMessageSchema.optional(),
  position: z.number().default(0),
  merge: inFlightMergeSchema.nullable().default(null),
  wait: inFlightWaitSchema.nullable().default(null),
  issues: z.array(z.number()),
  updatedAt: z.string().nullable().default(null),
  approval: approvalFactSchema.optional(),
});
export type InFlightRow = z.infer<typeof inFlightRowSchema>;
export const inFlightIssueRowSchema = z.object({
  issue: z.number(),
  stage: z.enum(["planning", "coding"]),
  title: z.string().nullable().default(null),
  agentId: z.string().nullable().default(null),
});
export type InFlightIssueRow = z.infer<typeof inFlightIssueRowSchema>;
