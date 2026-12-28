import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// Saves keys whose home is settings.yml (`apm-flow settings edit --changes`). `settingsRepo` names the repository section:
// it writes `repos.<owner/repo>` in settings.yml (`--repo`). Without it the keys go to the top level of the file.
// changes: key -> new value, null removes the key ("Reset to base"). The profile keys of the same draft use `apm.profile.save`.
export const settingsSave = defineRpc({
  name: "apm.settings.save",
  input: z.object({ repo: z.string(), changes: z.record(z.string(), z.unknown()), settingsRepo: z.string().regex(/^[^/\s]+\/[^/\s]+$/).optional() }),
  output: z.object({ ok: z.literal(true), message: z.string() }),
});
