// The plain label of a config key, shown in every Settings row (This machine, Repository, Kit). The words come from the
// `settings.keyLabel.*` messages. A key with no message shows the raw key, so every row still renders.
import { joinKey, splitKey } from "../shared/config-schema.mjs";
import type { Translate } from "./i18n";
import en, { type MessageKey } from "./i18n/catalogs/en.ts";

type Values = Record<string, string>;
type Hit = { id: string; values: Values };
type Rule = (p: string[]) => Hit | null;

const has = (id: string): id is MessageKey => Object.hasOwn(en.messages, id);
// A message with a placeholder that the rule did not fill is no hit: it would show "{role}" to the user.
const fills = (id: MessageKey, values: Values) => {
  const text = en.messages[id];
  return typeof text !== "string" || [...text.matchAll(/\{(\w+)\}/g)].every((m) => m[1] in values);
};
const at = (id: string, values: Values = {}): Hit | null => {
  const full = `settings.keyLabel.${id}`;
  return has(full) && fills(full, values) ? { id: full, values } : null;
};
// A key whose parameterized message id is taken by the entries of its map: the key itself has its own message.
const BARE: Record<string, string> = { "permissions.rules": "permissions.rulesAll" };
const rest = (p: string[], from: number) => p.slice(from).join(".");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// The rules for a name inside a map (a role, a provider, an event): the name becomes a value. The first rule that hits wins.
const RULES: Rule[] = [
  // repos.<owner/repo>.<key> holds the key for one repository: it reads as the key.
  (p) => (p[0] === "repos" && p[2] ? hitOf(joinKey(p.slice(2))) : null),
  (p) => (p[0] === "dispatch" && p[1] === "capacity" && p.length === 3 ? at("dispatch.capacity", { role: cap(p[2]) }) : null),
  (p) => (p[0] === "dispatch" && p[1] === "roles" && p.length === 3 ? at("dispatch.roles", { role: p[2] }) : null),
  (p) => (p[0] === "quota" && p[1] === "providers" && p[3] ? at(`quota.providers.${rest(p, 3)}`, { provider: p[2] }) : null),
  (p) => (p[0] === "permissions" && p[1] === "rules" && p[2] ? at("permissions.rules", { role: p[2] }) : null),
  (p) => (p[0] === "permissions" && p[1] === "policies" && p[2] ? at("permissions.policies", { name: p[2] }) : null),
  (p) => (p[0] === "stats" && p[1] === "prices" && p[3] ? at(`stats.prices.${rest(p, 3)}`, { model: p[2] }) : null),
  (p) => (p[0] === "mcp" && p[1] === "servers" && p[3] === "headers" && p[4] ? at("mcp.servers.headerEntry", { name: p[2], header: p[4] }) : null),
  (p) => (p[0] === "mcp" && p[1] === "servers" && p[3] ?at(`mcp.servers.${rest(p, 3)}`, { name: p[2] }) : null),
  (p) => (p[0] === "notifications" && p[1] === "events" && p[3] === "modes" && p[4] ? at("notifications.events.modes", { event: p[2], mode: p[4] }) : null),
  (p) => (p[0] === "notifications" && p[1] === "events" && p[3] ? at(`notifications.events.${p[3]}`, { event: p[2] }) : null),
  // providers.<p>.pools.<pool>.<rest> reads as providers.<p>.<rest>, with the pool named.
  (p) => (p[0] === "providers" && p[2] === "pools" && p[3] && p.length > 4 ? poolHit(p) : null),
  (p) => (p[0] === "providers" && ["tiers", "models", "roles", "efforts"].includes(p[2]) && p[3] ? at(`providers.${p[2]}`, { provider: p[1], name: p[3] }) : null),
  (p) => (p[0] === "providers" && p[2] ? at(`providers.${rest(p, 2)}`, { provider: p[1] }) : null),
  // A map of plain values (checks, docSkills) has one label for all its entries.
  (p) => ((p[0] === "checks" || p[0] === "docSkills") && p[1] ? at(p[0]) : null),
];

// A pool key reads as the key of the provider itself, with the pool named. An unknown key in a pool has no label.
function poolHit(p: string[]): Hit | null {
  const inner = joinKey(["providers", p[1], ...p.slice(4)]);
  return hasSettingLabel(inner) ? { id: "settings.keyLabel.providers.pools", values: { pool: p[3], inner } } : null;
}

// The message id and values of a key, or null.
function hitOf(key: string): Hit | null {
  const p = splitKey(key.replace(/\[\d+\]$/, ""));
  for (const rule of RULES) {
    const hit = rule(p);
    if (hit) return hit;
  }
  return at(BARE[key] ?? key);
}

// Whether the catalog has a label for the key.
export function hasSettingLabel(key: string): boolean {
  const hit = hitOf(key);
  if (!hit) return false;
  return hit.values.inner ? hasSettingLabel(hit.values.inner) : true;
}

// The row props that show the plain label with the key below it. A key with no label keeps the raw key as a mono label.
export function rowLabel(key: string, t: Translate): { label: string; mono: boolean; keyLine?: string } {
  return hasSettingLabel(key) ? { label: settingLabel(key, t), mono: false, keyLine: key } : { label: key, mono: true };
}

// Run settings hide the badge of a value that comes from the kit default. Every other layer shows its badge.
export const showsSourceBadge = (source: { layer: string }): boolean => source.layer !== "kit";

export function settingLabel(key: string, t: Translate): string {
  const hit = hitOf(key);
  if (!hit) return key;
  const values = hit.values.inner ? { ...hit.values, label: settingLabel(hit.values.inner, t) } : hit.values;
  return t(hit.id as MessageKey, values);
}
