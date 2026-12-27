import { z } from "zod";

// The input fields of the follow-up write RPCs (`apm-flow follow-up add|schedule`). The RPC definitions stay in contracts.ts.

export const followUpId = z.string().regex(/^fu-\d+$/);
const followUpTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const followUpDays = z.string().regex(/^(daily|(mon|tue|wed|thu|fri|sat|sun)(,(mon|tue|wed|thu|fri|sat|sun))*)$/);
// bin/cli.mjs checkArgs refuses any option value matching /^--[a-z]|^-[a-zA-Z]$/ as an unexpected flag.
const followUpText = z.string().trim().min(1).refine((s) => !/^--[a-z]|^-[a-zA-Z]$/.test(s), "Value cannot start with a CLI flag");

export const followUpAddShape = {
  title: followUpText,
  question: followUpText,
  subject: z.number().int().positive().optional(),
  at: followUpTime.optional(),
  days: followUpDays.optional(),
  // Also queue one trial report run after the add (`follow-up add --try`).
  try: z.boolean().optional(),
};
// The outcome of that trial: the record stays whatever the outcome is.
export const followUpTrial = z.object({ queued: z.boolean(), why: z.string().optional() });
// `days` needs `at`: the CLI refuses a day set without a time.
export const daysNeedAt = (v: { at?: string; days?: string }) => v.days === undefined || v.at !== undefined;
export const followUpAtDays = { at: followUpTime, days: followUpDays };
