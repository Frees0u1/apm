import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { followUpFields, followUpId, followUpRecordSchema } from "./follow-up-panel.ts";

// The record of one follow-up for the Edit sheet, read on demand (`follow-up show <id> --json`). A record from an older kit can
// lack `hints` or `until`: they load as `[]` and `null`.
export const followUpGet = defineRpc({
  name: "apm.follow-up.get",
  input: z.object({ repo: z.string(), id: followUpId }),
  output: followUpRecordSchema,
});

// Changes the five fields of the sheet through `follow-up edit`. The board keeps no copy of the record.
export const followUpEdit = defineRpc({
  name: "apm.follow-up.edit",
  input: z.object({ repo: z.string(), id: followUpId, ...followUpFields }),
  output: z.object({ ok: z.literal(true), message: z.string() }),
});
