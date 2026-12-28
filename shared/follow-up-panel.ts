import { z } from "zod";

// The input fields of the follow-up write RPCs (`apm-flow follow-up add|schedule`). The RPC definitions stay in contracts.ts.

export const followUpId = z.string().regex(/^fu-\d+$/);
const followUpTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const followUpDays = z.string().regex(/^(daily|(mon|tue|wed|thu|fri|sat|sun)(,(mon|tue|wed|thu|fri|sat|sun))*)$/);
// bin/cli.mjs checkArgs refuses any option value matching /^--[a-z]|^-[a-zA-Z]$/, or equal to `--`, as an unexpected flag.
const followUpText = z.string().trim().min(1).refine((s) => !/^--[a-z]|^-[a-zA-Z]$|^--$/.test(s), "Value cannot start with a CLI flag");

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

// The fields of the Edit sheet (`apm-flow follow-up edit`). An empty value is `null` or `[]`, never left out:
// the CLI keeps a field that no flag names, so the write always sends the full set.
const followUpUntil =z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const followUpFields = {
  title: followUpText,
  question: followUpText,
  subject: z.number().int().positive().nullable(),
  hints: z.array(followUpText),
  until: followUpUntil.nullable(),
};

// `follow-up show <id> --json`, as the sheet reads it. A record from an older kit can lack `hints` or `until`: they load as `[]` and `null`.
export const followUpRecordSchema = z.object({
  title: z.string(),
  question: z.string(),
  subject: z.number().int().positive().nullable().catch(null),
  hints: z.array(z.string()).catch([]),
  until: z.string().nullable().catch(null),
});
export type FollowUpEditInput = { title: string; question: string; subject: number | null; hints: string[]; until: string | null };
