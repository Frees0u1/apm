// The layout of the Settings page (docs/design/settings-layout.md): the key list of one repository (`apm.config.keys`) grouped by
// home and level and, on this machine, by layer; the change path of each row; and the check that a read
// belongs to the repository on screen. Pure, so node tests it.
import { sameName } from "../shared/helpers.mjs";
import type { ConfigKeyRow, ConfigKeys } from "../shared/panel.ts";
import type { SettingsTarget } from "./screen-nav.ts";

export type Level = ConfigKeyRow["level"];

// The groups of This machine: the top-level settings (settings.yml, the host preferences and the local permission rules),
// the repository's own part of settings.yml, the selected profile and the runtime overrides.
export type MachineLayer = "settings" | "repoSettings" | "profile" | "runtime";
const MACHINE_LAYERS: readonly MachineLayer[] = ["settings", "repoSettings", "profile", "runtime"];

export function machineLayerOf(row: ConfigKeyRow): MachineLayer {
  if (row.layer === "runtime") return "runtime";
  if (row.layer === "profile") return "profile";
  if (row.layer.startsWith("settings:")) return "repoSettings";
  return "settings";
}

// The sections of This machine, and the group and section each shortcut opens.
export type Group = "kit" | "repo" | "machine";
type Section = "board" | "runs" | "permissions" | "sources";
export const SECTIONS: readonly Section[] = ["board", "runs", "permissions", "sources"];
export function placeOf(target: SettingsTarget | null): { group: Group; section: Section } {
  switch (target) {
    case "repository": return { group: "repo", section: "board" };
    case "runs": case "profile": return { group: "machine", section: "runs" };
    case "permissions": return { group: "machine", section: "permissions" };
    default: return { group: "machine", section: "board" };
  }
}

// One row for each key, in the order of the read. A key that a read repeats keeps its first row.
export function uniqueRows(rows: readonly ConfigKeyRow[]): ConfigKeyRow[] {
  const seen = new Set<string>();
  return rows.filter((r) => (seen.has(r.key) ? false : (seen.add(r.key), true)));
}

export function rowsOfLevel(rows: readonly ConfigKeyRow[], level: Level): ConfigKeyRow[] {
  return uniqueRows(rows).filter((row) => {
    if (row.level === "machine") return level === "machine";
    if (row.home === "repo") return level === "repo";
    return level === "kit" && row.level === "kit";
  });
}

export function rowFile(row: ConfigKeyRow, repoFile?: string): string {
  if (row.home === "repo" && row.level !== "machine" && (row.layer === "kit" || row.note === "not set")) {
    return repoFile ?? row.file;
  }
  return row.file;
}

export function machineGroups(rows: readonly ConfigKeyRow[]): { layer: MachineLayer; rows: ConfigKeyRow[] }[] {
  const machine = rowsOfLevel(rows, "machine");
  return MACHINE_LAYERS.map((layer) => ({ layer, rows: machine.filter((r) => machineLayerOf(r) === layer) })).filter((g) => g.rows.length);
}

// How a row changes. `none` is a kit default the schema does not place: no change path. `hand` has no write action. A key
// whose winning layer is the kit still names the home a change would go to: the board route is a description, not an editor.
export type ChangePath = "pr" | "settings" | "profile" | "override" | "hand" | "none";
export function changePathOf(row: ConfigKeyRow): ChangePath {
  if (row.change === "pr") return "pr";
  if (row.change === "hand") return "hand";
  if (row.change === "none") return "none";
  if (row.layer === "runtime") return "override";
  return row.home === "profile" ? "profile" : "settings";
}

// What a row shows as its value: a secret shows only Set or Not set, never the value behind it.
type ShownValue = { kind: "secret"; state: "set" | "not set" } | { kind: "unset" } | { kind: "value"; value: unknown };
export function shownValue(row: ConfigKeyRow): ShownValue {
  if (row.secret) return { kind: "secret", state: row.secret };
  if (row.value === null || row.value === undefined) return { kind: "unset" };
  return { kind: "value", value: row.value };
}

// A key read counts only for the repository on screen. A late answer for another repository is dropped (the caller reads again).
export function keysFor(keys: ConfigKeys | undefined, repo: string): ConfigKeys | undefined {
  return keys && sameName(keys.repo, repo) ? keys : undefined;
}

// The query key of the key list: under ["apm", "config"], so a refresh of the configuration reads it again.
export const configKeysKey = (repo: string) => ["apm", "config", "keys", repo] as const;
// The query key of the configuration read that Run settings and Permissions use.
export const configViewKey = (repo: string) => ["apm", "config", repo] as const;

// The query key of the permission rule lists.
export const permissionsKey = (repo: string) => ["apm", "permissions", repo] as const;
// The reads of one repository that a write in Run settings or Permissions makes out of date: the configuration, the rule lists and the key list.
export const writeRefreshKeys = (repo: string) => [configViewKey(repo), permissionsKey(repo), configKeysKey(repo)] as const;

// What a key list reports: its own errors, then a failed refresh that leaves the cached rows on screen. Each shows with Retry.
export function keyProblems(keys: ConfigKeys | undefined, refreshError: string | null): string[] {
  return [...(keys?.errors ?? []), ...(keys && refreshError ? [refreshError] : [])];
}

// The configuration read counts only for the repository on screen, like the key list.
export function viewFor<T extends { repo: string }>(view: T | undefined, repo: string): T | undefined {
  return view && sameName(view.repo, repo) ? view : undefined;
}

// Two reads of one repository (the configuration and the key list) come from one resolve, so their revisions agree. A profile
// switch between the two reads leaves them apart. An empty revision (a read that could not resolve) has nothing to compare.
export function readsDiffer(view: { revision: string } | undefined, keys: { revision: string } | undefined): boolean {
  return !!view && !!keys && view.revision !== "" && keys.revision !== "" && view.revision !== keys.revision;
}
