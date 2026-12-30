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

// A proposed `question` and `hints` for the Edit sheet, from a light agent. `question` and `hints` in the input are the text of the
// sheet now, edits that are not saved included. The output is text only: nothing is saved here, and the sheet runs its own checks
// on it before Save. `fromMissing` adds the items of the `follow-up-missing` card to the context of the agent.
export const followUpRewrite = defineRpc({
  name: "apm.follow-up.rewrite",
  input: z.object({
    repo: z.string(), id: followUpId,
    instruction: z.string().trim().min(1).max(2000),
    question: z.string().max(20000), hints: z.array(z.string().max(20000)).max(100),
    fromMissing: z.boolean().default(false),
  }),
  output: z.object({ question: z.string(), hints: z.array(z.string()) }),
});

// Changes the five fields of the sheet through `follow-up edit`. The board keeps no copy of the record.
export const followUpEdit = defineRpc({
  name: "apm.follow-up.edit",
  input: z.object({ repo: z.string(), id: followUpId, ...followUpFields }),
  output: z.object({ ok: z.literal(true), message: z.string() }),
});
