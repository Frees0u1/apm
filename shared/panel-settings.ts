// Settings helpers for the APM status panel (effective config with sources).
// Extracted from shared/panel.ts and re-exported there so panel.ts stays within the line limit.
import { DISPATCH_ROLES, joinKey, nodeAt, notAKey, splitKey, validateValue } from "./config-schema.mjs";
import { ENGLISH, type Translate, type Values } from "./i18n/render.mjs";
import type { KitMessageKey } from "./i18n/catalogs/en.mjs";
import { untilText, type ConfigView, type Source } from "./panel.ts";
import { nextDayAt } from "./time-zone.mjs";

const say = (tr: Translate, key: KitMessageKey, fallback: string, vars?: Values) => tr.message({ key, vars }, fallback);

// The source badge: kit, repo, settings.yml, profile: <name>, grant · all profiles, override · until 18:00.
export type Badge = { text: string; kind: "kit" | "repo" | "host" | "settings" | "profile" | "grant" | "override" };
export function sourceBadge(s: Source | "grant", now: number, tr: Translate = ENGLISH, timeZone?: string): Badge {
  if (s === "grant") return { text: say(tr, "kit.panel.runs.source.grant", "grant · all profiles"), kind: "grant" };
  if (s.layer === "runtime") {
    const text = s.until
      ? say(tr, "kit.panel.runs.source.overrideUntil", `override · ${untilText(s.until, now, ENGLISH, timeZone)}`, { until: untilText(s.until, now, tr, timeZone) })
      : say(tr, "kit.panel.runs.source.overrideNoExpiry", "override · no expiry");
    return { text, kind: "override" };
  }
  if (s.layer === "profile") {
    const profile = s.profile ?? "?";
    return { text: say(tr, "kit.panel.runs.source.profile", `profile: ${profile}`, { profile }), kind: "profile" };
  }
  if (s.layer === "settings") {
    const repo = s.repo;
    return { text: repo ? say(tr, "kit.panel.runs.source.settingsRepo", `settings.yml · ${repo}`, { repo }) : say(tr, "kit.panel.runs.source.settings", "settings.yml"), kind: "settings" };
  }
  if (s.layer === "host-zone") return { text: say(tr, "kit.panel.runs.source.hostZone", "Host time zone"), kind: "host" };
  if (s.layer === "host") {
    // The host layer names the file it came from: settings.yml, or the old preferences.json.
    const inSettings = /(^|[/\\])settings\.yml$/.test(s.file ?? "");
    return { text: inSettings ? say(tr, "kit.panel.runs.source.settings", "settings.yml") : say(tr, "kit.panel.runs.source.host", "preferences.json"), kind: "host" };
  }
  return { text: s.layer, kind: s.layer };
}

export const CONFIG_GROUPS = ["Providers and policy", "Roles and models", "Capacity", "Quota", "Review", "Permissions", "Engine and notify", "From the repository"] as const;
export type ConfigGroup = (typeof CONFIG_GROUPS)[number];
// The file that holds a key (workflow/spec/config.md, P2): the repository file, settings.yml, or a machine profile.
export type KeyHome = "repo" | "settings" | "profile";
export type ConfigRow = { key: string; value: unknown; source: Source; editable: boolean; doc: string | null; home: KeyHome | null };

// The home of a key from its schema node. A node with no home keeps the old rule: scope `repo` is a repository fact.
export function homeOfKey(key: string): KeyHome | null {
  const n = nodeAt(key);
  return (n?.home as KeyHome | undefined) ?? (n?.scope === "repo" ? "repo" : null);
}

const GROUP_OF: [RegExp, ConfigGroup][] = [
  [/^dispatch\.(provider|providers)$|^providers\./, "Providers and policy"],
  [/^dispatch\.roles\.|^supervisor\./, "Roles and models"],
  [/^dispatch\.(capacity|backlog|maxOpenIssues$)/, "Capacity"],
  [/^quota\./, "Quota"],
  [/^review\./, "Review"],
  [/^permissions\.|^dispatch\.permissionMode$/, "Permissions"],
];
function groupIn(key: string, machine: boolean): ConfigGroup {
  return (isRepoFact(key, machine) ? "From the repository" : GROUP_OF.find(([re]) => re.test(key))?.[1]) ?? "Engine and notify";
}
// The group in the old layout, where the scope of a key decides which keys are repository facts.
export const groupOf = (key: string): ConfigGroup => groupIn(key, false);
// A key the repository file holds, read-only here. The new layout decides by the home of the key. The old layout decides by the
// scope, so a key such as submit.language, which a profile may replace there, stays editable in it.
const isRepoFact = (key: string, machine: boolean) => (machine ? homeOfKey(key) === "repo" : nodeAt(key)?.scope === "repo");
// Every value with its winning source, grouped; a repository fact is read-only. A view with no `selection` (an older apm-flow) is the old layout.
export function configRows(view: Pick<ConfigView, "config" | "sources" | "selection">): Map<ConfigGroup, ConfigRow[]> {
  const out = new Map<ConfigGroup, ConfigRow[]>(CONFIG_GROUPS.map((g) => [g, []]));
  const machine = view.selection?.layout === "machine";
  for (const key of Object.keys(view.sources).sort()) {
    const n = nodeAt(key);
    const row = { key, value: valueAt(view.config, key), source: view.sources[key], editable: !!n && !isRepoFact(key, machine), doc: n?.doc ?? null, home: homeOfKey(key) };
    out.get(groupIn(key, machine))!.push(row);
  }
  return out;
}

// The file the repository layer read: its path inside the checkout (a recorded commit `origin/<branch>@<sha>:<path>` keeps the
// path only). Use .github/apm/config.yml when the view has no repository layer.
export const REPO_FILE = ".github/apm/config.yml";
export function repoFileOf(view: Pick<ConfigView, "sources">): string {
  const file = Object.values(view.sources).find((s) => s.layer === "repo" && s.file)?.file;
  return file ? file.replace(/^.*@[0-9a-f]+:/, "") : REPO_FILE;
}
// Where one key is saved. In the old layout, or when the view has no `selection` (an older apm-flow), every key goes to the
// profile, as before: the old layout reads settings.yml for report.language and report.timeZone. In the new layout a settings key goes to
// settings.yml, and to `repos.<owner/repo>` when that layer wins the key now.
export type SaveTarget = { to: "profile" } | { to: "settings"; repo?: string };
export function saveTargetOf(view: Pick<ConfigView, "selection" | "sources">, key: string): SaveTarget {
  if (key === "report.timeZone") return { to: "settings" };
  if (view.selection?.layout !== "machine" || homeOfKey(key) !== "settings") return { to: "profile" };
  const s = view.sources[key];
  return s?.layer === "settings" && s.repo ? { to: "settings", repo: s.repo } : { to: "settings" };
}
// The file label and key path that a save writes, matching the key list labels (workflow/lib/config/key-levels.mjs).
export type SaveFile = { file: string; keyPath: string };
export function saveFileOf(view: Pick<ConfigView, "profile" | "selection" | "sources">, key: string): SaveFile {
  const target = saveTargetOf(view, key);
  if (target.to === "profile") {
    const profile = view.profile || "?";
    const file = profile.startsWith("repo:") ? `templates/${profile.slice(5)}.yml` : `profiles/${profile}.yml`;
    return { file, keyPath: key };
  }
  return {
    file: "settings.yml",
    keyPath: target.repo ? joinKey(["repos", target.repo, ...splitKey(key)]) : key,
  };
}
// The layer that "Reset to base" removes a key from: the override, the profile, or settings.yml (new layout only). null when
// the row is read-only or its winning layer holds no value that a reset can remove.
export function resetLayerOf(view: Pick<ConfigView, "selection" | "sources">, row: Pick<ConfigRow, "key" | "editable" | "source">): "runtime" | "profile" | "settings" | null {
  const layer = row.source.layer;
  if (!row.editable) return null;
  if (layer === "settings") return saveTargetOf(view, row.key).to === "settings" ? "settings" : null;
  return layer === "runtime" || layer === "profile" ? layer : null;
}
// One draft split into its writes: the profile keys, and the settings keys by repository ("" is the top level).
export type SaveSplit = { profile: Record<string, unknown>; settings: Record<string, Record<string, unknown>> };
export function splitSave(view: Pick<ConfigView, "selection" | "sources">, changes: Record<string, unknown>): SaveSplit {
  const out: SaveSplit = { profile: {}, settings: {} };
  for (const [key, value] of Object.entries(changes)) {
    const t = saveTargetOf(view, key);
    if (t.to === "profile") out.profile[key] = value;
    else (out.settings[t.repo ?? ""] ??= {})[key] = value;
  }
  return out;
}
// The Capacity group (docs/design.md 9.4.2): the keys with a stepper come first (each role's capacity in DISPATCH_ROLES
// order, then maxOpenIssues); the rest stay generic rows. The two lists never share a key.
export const isStepperKey = (key: string) => key === "dispatch.maxOpenIssues" || /^dispatch\.capacity\.[^.]+$/.test(key);
export function capacityRows(rows: ConfigRow[]): { steppers: ConfigRow[]; rest: ConfigRow[] } {
  const rank = (k: string) => {
    const i = k === "dispatch.maxOpenIssues" ? DISPATCH_ROLES.length : DISPATCH_ROLES.indexOf(k.slice("dispatch.capacity.".length));
    return i < 0 ? DISPATCH_ROLES.length + 1 : i;
  };
  const steppers = rows.filter((r) => r.editable && isStepperKey(r.key)).sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key));
  return { steppers, rest: rows.filter((r) => !steppers.includes(r)) };
}
// The smallest value a stepper key takes, from its schema node (a union takes its integer variant's minimum).
export function stepMin(key: string): number {
  const n = nodeAt(key) as { t?: string; min?: number; variants?: { t: string; min?: number }[] } | null;
  const m = n?.t === "union" ? n.variants?.find((v) => v.t === "integer")?.min : n?.min;
  return m ?? 0;
}
// A stepper's value as shown: maxOpenIssues at null reads `auto`.
export const stepText = (v: unknown) => (v === null || v === undefined ? "auto" : String(v));
// One press: +1 or -1. maxOpenIssues: + on null gives its minimum, - on its minimum gives null (auto). Elsewhere never below the minimum.
export function stepValue(key: string, v: unknown, dir: 1 | -1): unknown {
  const min = stepMin(key);
  const nullable = key === "dispatch.maxOpenIssues";
  if (v === null || v === undefined) return dir > 0 ? min : null;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return v;
  if (dir < 0 && n <= min) return nullable ? null : min;
  return n + dir;
}
// A press at the minimum does nothing for a capacity role; maxOpenIssues steps down to null, then stays.
export const canStepDown = (key: string, v: unknown) => (key === "dispatch.maxOpenIssues" ? v !== null && v !== undefined : typeof v === "number" && v > stepMin(key));
export function valueAt(obj: unknown, key: string): unknown {
  let o: unknown = obj;
  for (const p of splitKey(key)) {
    if (!o || typeof o !== "object") return undefined;
    o = (o as Record<string, unknown>)[p];
  }
  return o;
}

// A value as the row's text field shows it, and the text read back for the key's schema node.
export function showValue(v: unknown): string {
  if (v === undefined) return "";
  if (typeof v === "string") return v;
  return JSON.stringify(v);
}
export function parseValue(text: string, key: string): unknown {
  const t = nodeAt(key)?.t;
  const s = text.trim();
  if (t === "string" || t === "enum") return text;
  if (s === "") return t === "list" ? [] : null;
  try {
    return JSON.parse(s);
  } catch {
    // A bare list of words: "codebuddy, claude".
    if (t === "list") return s.split(",").map((x) => x.trim()).filter(Boolean);
    return text;
  }
}
// Override for a while: the choices of the override form and the CLI's --for/--until value for each.
export const OVERRIDE_FOR = ["1h", "2h", "tomorrow", "custom"] as const;
export type OverrideFor = (typeof OVERRIDE_FOR)[number];
// A duration, tomorrow 09:00 in `timeZone` (the report zone; undefined: the zone of the runtime), or what the maintainer typed.
export function overrideUntil(choice: OverrideFor, custom: string, now: number, timeZone?: string): string {
  if (choice === "1h" || choice === "2h") return choice;
  if (choice === "custom") return custom.trim();
  return new Date(nextDayAt(now, timeZone, 9)).toISOString();
}
// The schema's errors for setting key to value (the confirm dialog shows them inline; the server checks again).
export function changeErrors(key: string, value: unknown): string[] {
  const n = nodeAt(key);
  if (!n) return [notAKey(key)];
  if (n.scope === "repo") return [`${key} is a repository fact; change it by PR`];
  if (value === null) return [];
  return validateValue(value, n, splitKey(key)).errors;
}
