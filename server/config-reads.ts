// The one-shot config reads of the board server: each runs the bundled apm-flow once in the checkout when a page opens.
// None polls, so the one-shot CLI is enough (no worker op).
import { configKeysSchema, notifyLogSchema, type ConfigKeys } from "../shared/panel.ts";
import { redact } from "./about.ts";

type ReadOnly = (repo: string, args: string[]) => Promise<{ json: unknown }>;

export function configReads(readOnly: ReadOnly) {
  return {
    explain: async (repo: string, key: string) => (await readOnly(repo, ["config", "explain", key, "--json"])).json as { key: string; value?: unknown },
    // Every key with its level, layer, file label and change path (`config --keys --json`). The kit emits labels only;
    // the texts still pass through redact, as the About read does.
    keys: async (repo: string): Promise<ConfigKeys> => {
      const out = (await readOnly(repo, ["config", "--keys", "--json"])).json as { warnings?: string[]; errors?: string[] };
      return configKeysSchema.parse({ ...out, repo, warnings: (out.warnings ?? []).map((w) => redact(w)), errors: (out.errors ?? []).map((e) => redact(e)) });
    },
    // The notification log, newest first (`notify log --json`).
    notifyLog: async (repo: string) => ({ entries: notifyLogSchema.parse((await readOnly(repo, ["notify", "log", "--json"])).json) }),
  };
}
