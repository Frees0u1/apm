// The permission entry model: every permission setting a user writes, read as one list of entries.
//
// Sources, each with its own match grammar (nothing translates one grammar into the other):
//   - repository rules in .github/apm/config.yml and local rules in permissions.yml:
//     grammar "rule" (the predicates and the `command …` and `mcp …` forms of matches() in workflow/lib/rules.mjs)
//   - permissions.yml `grants` (allow-only) and `entries` (any decision): grammar "glob" (grantCovers() in store.mjs)
//
// A pure module: no file access. The store (store.mjs) reads and writes. The decision order and the expiry at decision
// time are not applied here (workflow/spec/config.md).
import crypto from "node:crypto";
import { RULE_DECISIONS, RULE_KEYS } from "../../../shared/config-schema.mjs";
import { sameName } from "../../../shared/helpers.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const ISO_TIME = /^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;

// Whether an entry is in force at `now`: no `until`, or an `until` that parses and has not passed. An `until` that
// does not parse is never in force (as for a grant today), so a damaged expiry never widens an allow.
export function isActive(entry, now = Date.now()) {
  if (entry?.until === undefined || entry.until === null) return true;
  const t = typeof entry.until === "string" ? Date.parse(entry.until) : NaN;
  return !Number.isNaN(t) && t > now;
}

// The configured rules that apply to one role at `now`: the role's own rules, then the `*` rules, each in file order,
// without the rules past `until`. The one list every caller of the broker builds (engine, supervisor, explain, doctor).
export function roleRules(config, role, now = Date.now()) {
  const rules = config?.permissions?.rules;
  const own = Array.isArray(rules?.[role]) ? rules[role] : [];
  const any = role !== "*" && Array.isArray(rules?.["*"]) ? rules["*"] : [];
  return [...own, ...any].filter((r) => isObj(r) && isActive(r, now));
}

const short = (...parts) => crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 6);

// The selector of a rule that has no `id`: its source, role and a short hash of its match and decision. Two equal rules
// share one selector on purpose: selectEntry refuses it, so nothing edits the wrong one.
export function derivedId(source, role, match, decision) {
  const src = source.startsWith("profile:") ? "profile" : source;
  return `rule-${src}-${role === "*" ? "any" : role}-${short(role, match, decision)}`;
}

// Entries of one rules map ({role: [{match, decision, …}]}). Rule order within a role stays.
function ruleEntries(rules, { source, scope, locatorKey }) {
  const out = [];
  if (!isObj(rules)) return out;
  for (const [role, list] of Object.entries(rules)) {
    if (!Array.isArray(list)) continue;
    list.forEach((r, index) => {
      if (!isObj(r) || typeof r.match !== "string" || typeof r.decision !== "string") return;
      const explicit = typeof r.id === "string" && r.id ? r.id : null;
      out.push(clean({ id: explicit || derivedId(source, role, r.match, r.decision), role, match: r.match, grammar: "rule", decision: r.decision, scope, source, until: r.until, reason: r.reason, by: r.by, at: r.at, legacy: !explicit, locator: { list: `${locatorKey}.${role}`, index } }));
    });
  }
  return out;
}

function localEntries(list, { source, legacy, slug }) {
  const out = [];
  if (!Array.isArray(list)) return out;
  list.forEach((g, index) => {
    if (!isObj(g) || typeof g.role !== "string" || typeof g.pattern !== "string") return;
    // An item for another repository does not apply here, as for grants() today.
    if (g.scope?.repo && slug && !sameRepo(g.scope.repo, slug)) return;
    out.push(clean({ id: g.id || `${legacy ? "grant" : "perm"}-${short(g.role, g.pattern)}`, role: g.role, match: g.pattern, grammar: "glob", decision: legacy ? "allow" : g.decision, scope: "local", source, until: g.until, reason: g.reason, by: g.by, at: g.at, provider: g.provider, repo: g.scope?.repo, legacy, locator: { list: source === "grants" ? "grants" : "entries", index } }));
  });
  return out;
}

const sameRepo = (a, b) => sameName(String(a), String(b));
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

// One list from the raw parts. Order: the local rules, the profile's rules, the repository's rules, then grants and local entries.
// repoRules / profileRules: the `permissions.rules` mapping of that layer (or undefined). localRules: the `rules` mapping
// of permissions.yml (machine layout only).
export function normalizeEntries({ repoRules, profileRules, profile, localRules, grants, entries, slug } = {}) {
  return [
    ...ruleEntries(localRules, { source: "local-rules", scope: "local", locatorKey: "rules" }),
    ...ruleEntries(profileRules, { source: `profile:${profile ?? "?"}`, scope: "local", locatorKey: "permissions.rules" }),
    ...ruleEntries(repoRules, { source: "repo", scope: "repo", locatorKey: "permissions.rules" }),
    ...localEntries(grants, { source: "grants", legacy: true, slug }),
    ...localEntries(entries, { source: "entries", legacy: false, slug }),
  ];
}

// Entries in force at `now`, or every entry with includeExpired.
export const activeEntries = (list, { now = Date.now(), includeExpired = false } = {}) => (includeExpired ? list : list.filter((e) => isActive(e, now)));

// The entries that use an old format (a grant, a rule with no id), as data. A caller prints the warning.
export const legacyEntries = (list) => list.filter((e) => e.legacy);

// One entry by its ID. Throws, with the candidates named, when nothing or several entries match.
export function selectEntry(list, selector) {
  if (typeof selector !== "string" || !selector) throw new Error("no entry selector given");
  const hits = list.filter((e) => e.id === selector);
  if (hits.length === 1) return hits[0];
  if (!hits.length) {
    const near = list.filter((e) => e.id.startsWith(selector) || selector.startsWith(e.id));
    throw new Error(`no permission entry ${selector}${near.length ? `; did you mean ${near.map((e) => e.id).join(", ")}?` : ""}`);
  }
  throw new Error(`${selector} matches ${hits.length} entries; nothing was changed:\n${hits.map((e) => `- ${e.source} ${e.role} ${e.decision} ${JSON.stringify(e.match)}`).join("\n")}\nGive a rule an id in its file to tell them apart.`);
}

// The bare command glob of a local glob entry that starts with `command `, else null. A local entry matches the command
// text itself, so the prefix (the `rules` form) matches no request. Mirrored by client/permission-settings.ts.
export function localCommandBare(match) {
  if (typeof match !== "string") return null;
  const bare = /^command\s+(.+)$/s.exec(match.trim())?.[1].trim();
  // `command -v node` is the shell builtin with a flag: a real command line, not the rule form.
  return bare && !bare.startsWith("-") ? bare : null;
}

// The refusal of a `command ` prefix on a local glob entry. `skip` leaves it out: an edit that keeps an old match.
export function prefixErrors(e, skip) {
  const glob = e.grammar === "glob" || (e.grammar === undefined && e.scope === "local");
  const bare = glob && !skip ? localCommandBare(e.match) : null;
  return bare ? [`match: a local entry matches the command text, so drop the \`command \` prefix: ${JSON.stringify(bare)}. A \`command <glob>\` rule goes in the repository config (\`entry add --scope repo\`)`] : [];
}

// Errors of one entry (the model's shape), as strings. Used before every write. `skipPrefix` leaves out the prefix check.
export function validateEntry(e, skipPrefix) {
  const errors = [];
  if (!isObj(e)) return ["entry: must be a mapping"];
  errors.push(...prefixErrors(e, skipPrefix));
  if (!RULE_DECISIONS.includes(e.decision)) errors.push(`decision: one of ${RULE_DECISIONS.join(", ")}`);
  if (!RULE_KEYS.includes(e.role)) errors.push(`role: one of ${RULE_KEYS.join(", ")}`);
  if (typeof e.match !== "string" || !e.match.trim()) errors.push("match: required");
  if (e.until !== undefined && e.until !== null && !(typeof e.until === "string" && ISO_TIME.test(e.until) && !Number.isNaN(Date.parse(e.until)))) errors.push(`until: not an ISO time: ${JSON.stringify(e.until)}`);
  for (const k of ["reason", "by", "at", "provider"]) if (e[k] !== undefined && typeof e[k] !== "string") errors.push(`${k}: must be a string`);
  if (e.scope !== undefined && e.scope !== "repo" && e.scope !== "local") errors.push("scope: repo or local");
  return errors;
}
