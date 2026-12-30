import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// The board preferences: the language (report.language in settings.yml of the config home)
// and the host time zone (report.timeZone). Each also sets its key for every repository on the host.
// A legacy tag alone gives needsMigration and a null language. `timeZone` is the effective zone, `hostTimeZone` the zone of this
// machine, and `timeZoneSource` says which one decides ("settings" for a stored zone, "host-zone" for the default).
// The three zone fields are absent from an older server.
export const preferencesGet = defineRpc({
  name: "apm.preferences.get", input: z.object({}),
  output: z.object({
    language: z.string().nullable(),
    needsMigration: z.boolean().optional(),
    timeZone: z.string().optional(), hostTimeZone: z.string().optional(), timeZoneSource: z.enum(["settings", "host-zone"]).optional(),
  }),
});
// One key per call: a language or a zone. `timeZone: null` removes report.timeZone (back to the host zone). An older client sends a language only.
export const preferencesSet = defineRpc({
  name: "apm.preferences.set",
  input: z.object({ language: z.string().optional(), timeZone: z.string().nullable().optional() })
    .refine((v) => v.language !== undefined || v.timeZone !== undefined, { message: "give a language or a time zone" }),
  output: z.object({ ok: z.literal(true) }),
});
