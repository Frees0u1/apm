import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { followUpId } from "./follow-up-panel.ts";
import { wireMessageSchema } from "./wire-message.ts";

const key = z.string().min(1).refine((value) => value.trim() !== "" && !value.includes("\0"));
const allowKey = key.refine((value) => !/^\s*-/.test(value));
const item = z.object({
  key,
  shape: z.string().min(1),
  pattern: z.string().min(1).nullable(),
  grantable: z.boolean(),
  count7d: z.number().int().nonnegative(),
  sandboxNote: z.string().min(1).optional(),
  why: z.string().min(1).optional(),
  whyMsg: wireMessageSchema.optional(),
  // Absent on an older engine and on a card that opened before the reason was kept.
  reason: z.string().nullable().optional(),
}).refine((i) => i.grantable ? i.pattern === i.key : i.pattern === null && i.key === i.shape);

const items = z.array(item).refine((list) => new Set(list.map((i) => i.key)).size === list.length);
const target = { repo: z.string().min(1), id: followUpId };
export const missingAnswer = z.union([
  z.object({ ...target, allow: z.array(allowKey).min(1) }).strict(),
  z.object({ ...target, ignore: key }).strict(),
]);
export type MissingAnswer = z.infer<typeof missingAnswer>;

export const followUpMissingGet = defineRpc({
  name: "apm.follow-up.missing.get",
  input: z.object(target),
  output: z.object({ followUp: followUpId, items }),
});

export const followUpMissingAnswer = defineRpc({
  name: "apm.follow-up.missing.answer",
  input: missingAnswer,
  output: z.object({ followUp: followUpId, left: items }),
});
