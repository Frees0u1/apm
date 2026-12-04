import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginSettings } from "@getpaseo/plugin/server";
import { settingsSchema, upgradeConfig, type Settings } from "../shared/contracts.ts";

// Plugin settings are stored by Paseo; index.server.ts registers them and hands the handle over here.
let store: PluginSettings<typeof settingsSchema> | null = null;
export const useStore = (s: PluginSettings<typeof settingsSchema>) => { store = s; };

export async function readSettings(): Promise<Settings> {
  if (!store) return settingsSchema.parse({});
  const state = await store.read();
  if (state.status === "invalid") throw new Error(`APM settings are invalid: ${state.error}. Reset them in Settings.`);
  return state.values;
}

// The settings file before 0.2.0. Read only for the one-time import into plugin settings, never written or deleted.
export const legacyPath = () => process.env.APM_CONFIG ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "apm", "config.json");

// The plugin-level part of the old file; its workflow keys now belong in each repository's .github/apm.yml.
export function parseLegacy(text: string): Pick<Settings, "repos" | "ghUser" | "ghPath"> {
  const { repos, ghUser, ghPath } = settingsSchema.parse(upgradeConfig(JSON.parse(text)));
  return { repos, ghUser, ghPath };
}

export async function readLegacy() {
  const path = legacyPath();
  try {
    return { found: parseLegacy(await readFile(path, "utf8")), path, error: null };
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") return { found: null, path, error: null };
    return { found: null, path, error: `Could not import ${path}: ${(e as Error).message}` };
  }
}
