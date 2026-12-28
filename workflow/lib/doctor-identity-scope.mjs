// Doctor check config.identityScope: `identity: app` where every repository reads it.
import fs from "node:fs";
import { check } from "./doctor.mjs";
import { configStore } from "./config.mjs";
import { parseYamlFile } from "./config/store.mjs";
import { parseSettings, settingsValues } from "./config/settings.mjs";

// The top level of settings.yml, or the profile that profiles.default selects. The App belongs in repos.<owner/repo>.
// Warn only; nothing is rewritten.
export function identityScopeCheck(config, env = process.env) {
  const store = configStore(config.root, env);
  if (store.layout() === "legacy") return null;
  const where = [];
  try {
    const raw = parseSettings(store.env).raw;
    if (settingsValues(raw).identity === "app") where.push("the top level of settings.yml");
    const def = raw?.profiles?.default;
    if (typeof def === "string") {
      const file = store.machineProfileFile(def);
      if (fs.existsSync(file) && parseYamlFile(file, `profile ${def}`)?.identity === "app") where.push(`the profile ${def} (profiles.default)`);
    }
  } catch {
    return null;
  }
  if (!where.length) return null;
  const app = config.appSlug ? JSON.stringify(config.appSlug) : "\"<slug>\"";
  const unset = where.some((w) => w.startsWith("the top")) ? "apm-flow settings unset identity and apm-flow settings unset appSlug" : "removing identity and appSlug from that profile file";
  return check("config.identityScope", false, `identity: app is set in ${where.join(" and ")}, so every repository on this machine, also a scratch folder, reads it`, `apm-flow settings edit --repo ${store.slug} --changes '{"identity":"app","appSlug":${app}}', then ${unset}`, "warn");
}
