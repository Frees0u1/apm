// The RPC that sends a finished tab open to the board server's log (shared/tab-opens.mjs, server/tab-opens.ts). The server checks
// the record against an allowlist and may drop it; it answers ok either way.
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const tabOpenRecord = defineRpc({ name: "apm.tab-opens.record", input: z.object({ repo: z.string(), record: z.unknown() }), output: z.object({ ok: z.literal(true) }) });
