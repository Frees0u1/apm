// settings.yml of the config home (section P1 of workflow/spec/config.md): the machine settings, the profile selection
// of each repository (`profiles`, P3) and the per-repository values (`repos`, P4). A read never throws: a file that
// cannot be read or checked comes back as errors, and the caller decides what an error means for its layout.
import fs from "node:fs";
import { validateHomeFile } from "../../../shared/config-schema.mjs";
import { settingsPath } from "./paths.mjs";
import { parseYamlFile } from "./store.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Returns { raw, file, errors, warnings }. raw is null when the file does not exist or is not a valid mapping.
export function readSettings(env = process.env) {
  const file = settingsPath(env);
  if (!fs.existsSync(file)) return { raw: null, file, errors: [], warnings: [] };
  let raw;
  try {
    raw = parseYamlFile(file, "settings.yml");
  } catch (e) {
    return { raw: null, file, errors: [e.message], warnings: [] };
  }
  const checked = validateHomeFile(raw, { home: "settings", label: "settings.yml" });
  return { raw, file, errors: checked.errors, warnings: checked.warnings };
}

// The profile that settings.yml selects for a repository (P3): `profiles.repos.<slug>` first, then `profiles.default`.
// { name, selectedBy }, or null when neither names a profile.
export function selectProfile(raw, slug) {
  const profiles = isObj(raw?.profiles) ? raw.profiles : {};
  const own = isObj(profiles.repos) ? profiles.repos[slug] : undefined;
  if (typeof own === "string" && own) return { name: own, selectedBy: `profiles.repos.${slug}` };
  if (typeof profiles.default === "string" && profiles.default) return { name: profiles.default, selectedBy: "profiles.default" };
  return null;
}

// The part of settings.yml that is config values: everything but `profiles` and `repos`.
export function settingsValues(raw) {
  if (!isObj(raw)) return {};
  const { profiles, repos, ...rest } = raw;
  return rest;
}

// The `repos.<slug>` values of one repository (P4), or {}.
export function repoSettings(raw, slug) {
  const entry = isObj(raw?.repos) ? raw.repos[slug] : undefined;
  return isObj(entry) ? entry : {};
}
