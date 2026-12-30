// Split scratch fixture values by home. Migration tests create their old files separately.
import fs from "node:fs";
import YAML from "yaml";
import { keysOfHome } from "../shared/config-schema.mjs";
import { getIn, setIn } from "../workflow/lib/config/resolve.mjs";
import { selectMachineProfile } from "../server/settings.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { repoSlug } from "../workflow/lib/state.mjs";

export function useLocalProfile(root, { text = "# test profile\n{}\n", name = "default", env = process.env } = {}) {
  const store = new ConfigStore({ root, slug: repoSlug(root), env });
  const raw = YAML.parse(text) ?? {};
  const profile = {};
  const settings = {};
  for (const key of keysOfHome(raw, "profile")) setIn(profile, key, getIn(raw, key));
  for (const key of keysOfHome(raw, "settings")) settings[key] = getIn(raw, key);
  fs.mkdirSync(store.dir, { recursive: true });
  store.writeMachineProfile(name, YAML.stringify(profile), { by: "test", replace: true });
  if (Object.keys(settings).length) store.editSettings(settings, { by: "test" });
  selectMachineProfile(env, undefined, name);
  return store;
}
