// The follow-up report as the board reads it (workflow/spec/follow-up-report.schema.json, `follow-ups.mjs` in the engine). The
// panel schema in shared/panel.ts uses it for the follow-up rows and the Needs you card.
import { z } from "zod";

// A reference to an issue or a PR of the selected repository (the report format v2 and v3).
export const followUpRefSchema = z.object({ kind: z.enum(["issue", "pr"]), number: z.number() });
export type FollowUpRef = z.infer<typeof followUpRefSchema>;

// A report of format v2 has `needsYou`, `items` and `metrics`. An entry of format v1, or one with no `v` (stored before v2),
// has none of them: each defaults to an empty list.
export const followUpReportSchema = z.object({
  at: z.string(), run: z.string().nullable().optional(), v: z.number().optional(), status: z.string(), summary: z.string().default(""),
  needsYou: z.array(z.object({ ref: followUpRefSchema.nullable().default(null), reason: z.string(), action: z.string() })).default([]),
  items: z.array(z.object({
    ref: followUpRefSchema, title: z.string(), stage: z.string(),
    blocker: z.string().nullable().default(null),
    next: z.string().min(1).refine((text) => [...text].length <= 100, "Next step must have at most 100 characters").nullable().default(null),
  })).default([]),
  metrics: z.array(z.object({ label: z.string(), value: z.string() })).default([]),
  // Format v3: what the run could not read. An entry of format v1 or v2 has none: it defaults to an empty list.
  missing: z.array(z.object({ what: z.string(), reason: z.string(), provider: z.string(), source: z.enum(["sandbox", "broker", "other"]) })).default([]),
  changes: z.array(z.string()).default([]), action: z.string().nullable().default(null),
  // Format v4: the long Markdown answer. Only the newest 5 stored entries keep it; any other entry defaults to null.
  details: z.string().nullable().default(null), error: z.string().optional(),
  // Only the compact For you feed sets it: it leaves out `details` and says that the report has some (true).
  hasDetails: z.boolean().optional(),
});
