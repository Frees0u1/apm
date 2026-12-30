// The In flight wire shapes (docs/design.md 2.3, workflow/spec/merge.md 3b).
// Split from shared/panel.ts by responsibility: the For you In flight row and its merge and wait facts.
// No Node imports: the client loads it.
import { z } from "zod";
import { IN_FLIGHT_STAGES } from "./for-you.mjs";
import { wireMessageSchema } from "./wire-message.ts";

export const inFlightStageSchema = z.enum(IN_FLIGHT_STAGES as [typeof IN_FLIGHT_STAGES[number], ...typeof IN_FLIGHT_STAGES[number][]]);
// One queued row's wait: what the PR waits on in the engine queue.
export const inFlightWaitSchema = z.object({
  kind: z.enum(["ci-fix", "sync", "review", "review-fix", "fix"]),
  position: z.number().nullable().default(null),
  why: z.string().nullable().default(null),
});
export type InFlightWait = z.infer<typeof inFlightWaitSchema>;
// A compact row leaves out each null fact, so each one defaults to null.
export const inFlightMergeSchema = z.object({
  why: z.string().nullable().default(null),
  // What clears the hold; optional so a feed of an older engine still parses.
  clears: z.string().nullable().optional(),
  until: z.string().nullable().default(null),
  step: z.object({ n: z.number(), of: z.number(), doing: z.string() }).nullable().default(null),
  attempts: z.number().nullable().default(null),
  position: z.number().nullable().default(null),
  paused: z.string().nullable().default(null),
});
export type InFlightMerge = z.infer<typeof inFlightMergeSchema>;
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
});
export type InFlightRow = z.infer<typeof inFlightRowSchema>;
export const inFlightIssueRowSchema = z.object({
  issue: z.number(),
  stage: z.enum(["planning", "coding"]),
  title: z.string().nullable().default(null),
  agentId: z.string().nullable().default(null),
});
export type InFlightIssueRow = z.infer<typeof inFlightIssueRowSchema>;
