// Settings helpers for the APM status panel (effective config with sources).
// Extracted from shared/panel.ts and re-exported there so panel.ts stays within the line limit.
import { DISPATCH_ROLES, nodeAt, notAKey, splitKey, validateValue } from "./config-schema.mjs";
import { ENGLISH, type Translate, type Values } from "./i18n/render.mjs";
import type { KitMessageKey } from "./i18n/catalogs/en.mjs";
import { untilText, type ConfigView, type Source } from "./panel.ts";

const say = (tr: Translate, key: KitMessageKey, fallback: string, vars?: Values) => tr.message({ key, vars }, fallback);

// The source badge: kit, repo, settings.yml, profile: <name>, grant · all profiles, override · until 18:00.
export type Badge = { text: string; kind: "kit" | "repo" | "host" | "settings" | "profile" | "grant" | "override" };
export function sourceBadge(s: Source | "grant", now: number, tr: Translate = ENGLISH): Badge {
  if (s === "grant") return { text: say(tr, "kit.panel.runs.source.grant", "grant · all profiles"), kind: "grant" };
  if (s.layer === "runtime") {
    const text = s.until
      ? say(tr, "kit.panel.runs.source.overrideUntil", `override · ${untilText(s.until, now)}`, { until: untilText(s.until, now, tr) })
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
  if (s.layer === "host") {
    // The host layer names the file it came from: settings.yml, or the old preferences.json.
    const inSettings = /(^|[/\\])settings\.yml$/.test(s.file ?? "");
    return { text: inSettings ? say(tr, "kit.panel.runs.source.settings", "settings.yml") : say(tr, "kit.panel.runs.source.host", "preferences.json"), kind: "host" };
  }
  return { text: s.layer, kind: s.layer };
}

export const CONFIG_GROUPS = ["Providers and policy", "Roles and models", "Capacity", "Quota", "Review", "Permissions", "Engine and notify", "From the repository"] as const;
export type ConfigGroup = (typeof CONFIG_GROUPS)[number];
export type ConfigRow = { key: string; value: unknown; source: Source; editable: boolean; doc: string | null };

const GROUP_OF: [RegExp, ConfigGroup][] = [
  [/^dispatch\.(provider|providers)$|^providers\./, "Providers and policy"],
  [/^dispatch\.roles\.|^supervisor\./, "Roles and models"],
  [/^dispatch\.(capacity|backlog|maxOpenIssues$)/, "Capacity"],
  [/^quota\./, "Quota"],
  [/^review\./, "Review"],
  [/^permissions\.|^dispatch\.permissionMode$/, "Permissions"],
];
export function groupOf(key: string): ConfigGroup {
  if (nodeAt(key)?.scope === "repo") return "From the repository";
  return GROUP_OF.find(([re]) => re.test(key))?.[1] ?? "Engine and notify";
}
// Every value with its winning source, grouped; repository facts are read-only.
export function configRows(view: Pick<ConfigView, "config" | "sources">): Map<ConfigGroup, ConfigRow[]> {
  const out = new Map<ConfigGroup, ConfigRow[]>(CONFIG_GROUPS.map((g) => [g, []]));
  for (const key of Object.keys(view.sources).sort()) {
    const n = nodeAt(key);
    const row = { key, value: valueAt(view.config, key), source: view.sources[key], editable: !!n && n.scope !== "repo", doc: n?.doc ?? null };
    out.get(groupOf(key))!.push(row);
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
// A duration, tomorrow 09:00 local time, or what the maintainer typed.
export function overrideUntil(choice: OverrideFor, custom: string, now: number): string {
  if (choice === "1h" || choice === "2h") return choice;
  if (choice === "custom") return custom.trim();
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d.toISOString();
}
// The schema's errors for setting key to value (the confirm dialog shows them inline; the server checks again).
export function changeErrors(key: string, value: unknown): string[] {
  const n = nodeAt(key);
  if (!n) return [notAKey(key)];
  if (n.scope === "repo") return [`${key} is a repository fact; change it by PR`];
  if (value === null) return [];
  return validateValue(value, n, splitKey(key)).errors;
}
