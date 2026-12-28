// A catalog message on the wire: the key under `kit.*` and its values. The board renders it in its language.
import { z } from "zod";

export const wireMessageSchema = z.object({
  key: z.string(),
  vars: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});
