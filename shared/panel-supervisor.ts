// The autopilot supervisor status of one card. panel.ts re-exports these names.
import { z } from "zod";
import { wireMessageSchema } from "./wire-message.ts";

export const SUPERVISOR_CARD_STATES = ["pending", "out-of-scope", "handled", "escalated", "failed"] as const;
export type SupervisorCardState = typeof SUPERVISOR_CARD_STATES[number];
export const supervisorCardStatusSchema = z.object({
  state: z.enum(SUPERVISOR_CARD_STATES),
  note: z.string().nullable().default(null),
  at: z.string().nullable().default(null),
  // The wire message of `note` (the board localizes it, with `note` as the fallback) and the raw text behind the note.
  noteMsg: wireMessageSchema.optional(),
  details: z.string().optional(),
});
export type SupervisorCardStatus = z.infer<typeof supervisorCardStatusSchema>;
