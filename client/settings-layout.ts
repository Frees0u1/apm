// The layout of the Settings page (docs/design/settings-layout.md): the key list of one repository (`apm.config.keys`) grouped by
// level (Kit, Repository, This machine) and, on this machine, by layer; the change path of each row; and the check that a read
// belongs to the repository on screen. Pure, so node tests it.
import { sameName } from "../shared/helpers.mjs";
import type { ConfigKeyRow, ConfigKeys, ConfigView } from "../shared/panel.ts";
import type { SettingsTarget } from "./screen-nav.ts";

export type Level = ConfigKeyRow["level"];
export const LEVELS: readonly Level[] = ["kit", "repo", "machine"];

// The groups of This machine: the top-level settings (settings.yml, the host preferences and the local permission rules),
// the repository's own part of settings.yml, the selected profile and the runtime overrides.
export type MachineLayer = "settings" | "repoSettings" | "profile" | "runtime";
export const MACHINE_LAYERS: readonly MachineLayer[] = ["settings", "repoSettings", "profile", "runtime"];

export function machineLayerOf(row: ConfigKeyRow): MachineLayer {
  if (row.layer === "runtime") return "runtime";
  if (row.layer === "profile") return "profile";
  if (row.layer.startsWith("settings:")) return "repoSettings";
  return "settings";
}

// The sections of This machine, and the group and section each shortcut opens.
export type Group = "kit" | "repo" | "machine";
export type Section = "board" | "runs" | "permissions" | "sources";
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
  return uniqueRows(rows).filter((r) => r.level === level);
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

// A row is writable from the board only on this machine and only through an existing control (Run settings, Board preferences).
export const readOnly = (row: ConfigKeyRow) => row.level !== "machine" || row.change === "hand" || row.change === "none" || row.change === "pr";

// What a row shows as its value: a secret shows only Set or Not set, never the value behind it.
export type ShownValue = { kind: "secret"; state: "set" | "not set" } | { kind: "unset" } | { kind: "value"; value: unknown };
export function shownValue(row: ConfigKeyRow): ShownValue {
  if (row.secret) return { kind: "secret", state: row.secret };
  if (row.value === null || row.value === undefined) return { kind: "unset" };
  return { kind: "value", value: row.value };
}

// A key read counts only for the repository on screen. A late answer for another repository is dropped (the caller reads again),
// and controls link to rows only when the value read (`config.get`) carries the same revision.
export function keysFor(keys: ConfigKeys | undefined, repo: string): ConfigKeys | undefined {
  return keys && sameName(keys.repo, repo) ? keys : undefined;
}
export function keysLinked(keys: ConfigKeys | undefined, view: ConfigView | undefined, repo: string): boolean {
  return !!keysFor(keys, repo) && !!view && sameName(view.repo, repo) && view.revision === keys!.revision;
}

// The query key of the key list: under ["apm", "config"], so a refresh of the configuration reads it again.
export const configKeysKey = (repo: string) => ["apm", "config", "keys", repo] as const;
