// The PR summary, with the images of the PR body, and the RPC that serves one image (re-exported by shared/contracts.ts).
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { IMAGE_TYPES } from "./request.ts";

const ref = { repo: z.string(), number: z.number() };
const count = z.number().int().nonnegative();
// `group` and, for a table image, `column`, `row` and `cell` place the image (docs/design/pr-images-grouping.md). An older
// server omits them, and the client then shows one flat group.
const prImageSchema = z.object({
  index: count, caption: z.string(), kind: z.enum(["asset", "link"]), url: z.string(),
  group: z.object({ id: count, label: z.string().nullable(), table: z.boolean() }).optional(),
  column: z.string().nullable().optional(),
  row: z.string().nullable().optional(),
  cell: z.object({ row: count, column: count }).optional(),
});
export const prSummary = defineRpc({
  name: "apm.summary",
  input: z.object(ref),
  output: z.object({
    headSha: z.string(),
    stats: z.object({ additions: count, deletions: count, changedFiles: count }),
    checks: z.array(z.object({ name: z.string(), state: z.string() })),
    files: z.array(z.string()),
    verdict: z.string().nullable(),
    body: z.string(),
    // Every image of the full body (`body` is cut), in body order. An older server omits it.
    images: z.array(prImageSchema).default([]),
  }),
});
export type PrSummary = z.infer<typeof prSummary.output>;
// The bytes of image `index` of the PR body, only for an image on the PR's pr-assets files. The server reads them with the user's gh login.
export const prImage = defineRpc({
  name: "apm.pr.image",
  input: z.object({ ...ref, index: count }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), mimeType: z.enum(IMAGE_TYPES), data: z.string() }),
    z.object({ ok: z.literal(false), reason: z.enum(["missing", "access", "too-large", "not-image", "failed"]) }),
  ]),
});
export type PrImageOutput = z.infer<typeof prImage.output>;
