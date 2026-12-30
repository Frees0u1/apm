// `apm-flow permissions rules`: the effective rule list of one role, in the order the broker checks it
// (broker.mjs decide, then settle). It reads the constants the broker reads (TIER0_INVARIANTS and KIT_RULES in rules.mjs,
// the role policy, the grants, the configured rules and the runtime entries), so the list cannot disagree with `decide`.
// Spec: workflow/spec/permissions.md section 4.
import fs from "node:fs";
import { ignore } from "../../shared/ignore.mjs";
import { applyOverrides, getIn, resolveConfig } from "./config/resolve.mjs";
import { parseYamlFile } from "./config/store.mjs";
import { CAPABILITY_NAMES, FORBIDDEN_UNLESS_GRANTED, rolePolicy } from "./policy.mjs";
import { KIT_RULES, TIER0_INVARIANTS } from "./rules.mjs";
import { roleRules } from "./config/permission-entries.mjs";

const KIT_RULES_FILE = "workflow/lib/rules.mjs";
const KIT_POLICY_FILE = "workflow/lib/policy.mjs";
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The layers that can hold `permissions.*` keys, lowest first (the merge order of config/resolve.mjs):
// [{ source: "repo"|"profile"|"local-rules"|"runtime", file, raw, id?, until?, by? }]. Each `raw` is what that layer wrote, not the merge.
export function ruleLayers(store) {
  const layers = [];
  const repo = resolveConfig(store, { includeKit: false, profile: null, runtime: false });
  const repoFile = repo.layers.find((l) => l.layer === "repo");
  if (repoFile) layers.push({ source: "repo", file: repoFile.file ?? null, raw: repo.config });
  const active = store.selection().name;
  if (active) {
    try {
      const p = store.readRef(active);
      layers.push({ source: "profile", file: p.file, raw: p.raw ?? {} });
    } catch (e) {
      ignore("a profile that cannot be read adds no layer; `apm-flow config check` reports it", e);
    }
  }
  // The `rules` list of permissions.yml: a layer in the machine layout only (P10).
  if (store.layout() === "machine" && fs.existsSync(store.permissionsFile)) {
    try {
      const rules = parseYamlFile(store.permissionsFile, "permissions.yml").rules;
      if (rules && typeof rules === "object" && !Array.isArray(rules)) layers.push({ source: "local-rules", file: store.permissionsFile, raw: { permissions: { rules } } });
    } catch (e) {
      ignore("an unreadable permissions.yml adds no layer; `apm-flow config check` reports it", e);
    }
  }
  for (const e of store.runtime({ kind: "override" })) {
    const { config: raw } = applyOverrides({ runtime: () => [e] }, {});
    if (!Object.keys(raw).length) continue;
    layers.push({ source: "runtime", file: store.runtimeFile, raw, id: e.id, until: e.until ?? null, by: e.by });
  }
  return layers;
}

// The highest layer that holds the rule: with `prepend`, a later layer's copy wins the dedupe.
function ruleSource(layers, role, rule) {
  const hit = [...layers].reverse().find((l) => (getIn(l.raw, `permissions.rules.${role}`) ?? []).some((r) => same(r, rule)));
  return hit ?? { source: "repo", file: null };
}

// `permissions.policies.<policy>` replaces the kit's list: the highest layer that sets it names the source.
function policySource(layers, policy) {
  const hit = [...layers].reverse().find((l) => Array.isArray(getIn(l.raw, `permissions.policies.${policy}`)));
  return hit ?? { source: "kit", file: KIT_POLICY_FILE };
}

const untilNote = (until) => (until ? `until ${until}` : null);
const join = (...parts) => parts.filter(Boolean).join("; ") || undefined;

// { role, policy, provider: null, entries: [{ order, layer, decision, pattern, source, file, note? }] } for one role.
// config: the resolved config (broker context rules and policies); layers: ruleLayers(store); grants: store.grants();
// unattended: store.runtime({ kind: "unattended-allow" }); files: { grants, runtime } (the local files that hold them).
export function effectiveRules({ config, layers = [], grants = [], unattended = [], files = {}, role }) {
  const policy = rolePolicy(config, role);
  const rows = [
    ...tierZeroRows(role),
    ...grantRows(grants, role, files.grants),
    ...configRows(config, layers, role),
    ...kitRows(role, policy),
    ...capabilityRows(policy, policySource(layers, policy.policy)),
    ...runtimeRows(unattended, role, files.runtime),
  ];
  return { role, policy: policy.policy, provider: null, entries: rows.map(({ note, ...r }, i) => ({ order: i + 1, ...r, ...(note ? { note } : {}) })) };
}

const tierZeroRows = (role) => TIER0_INVARIANTS.filter((i) => !i.except.includes(role)).map((i) => ({ layer: "tier0", decision: "deny", pattern: `invariant:${i.name}`, source: "kit", file: KIT_RULES_FILE }));

// The local layer, strictest first (deny, ask, allow), as the broker decides: a grant is an allow, an entry has its own decision.
const STRICT = ["deny", "ask", "allow"];
const grantRows = (grants, role, file) => grants.filter((g) => g.role === role || g.role === "*").map((g) => ({ ...g, decision: g.decision ?? "allow" })).sort((a, b) => STRICT.indexOf(a.decision) - STRICT.indexOf(b.decision)).map((g) => ({ layer: g.source === "entries" ? "entry" : "grant", decision: g.decision, pattern: g.pattern, source: g.source === "entries" ? "entry" : "grant", file: file ?? null, note: join(g.id, g.role === "*" ? "any role" : null, g.provider ? `provider ${g.provider}` : null, untilNote(g.until)) }));

// The role's rules, then the `*` rules, without the ones past `until` (as the broker reads them).
const configRows = (config, layers, role) => [role, "*"].filter((key, i) => i === 0 || key !== role).flatMap((key) => roleRules({ permissions: { rules: { [key]: config?.permissions?.rules?.[key] } } }, key).map((rule) => {
  const from = ruleSource(layers, key, rule);
  return { layer: "config", decision: rule.decision, pattern: rule.match, source: from.source, file: from.file ?? null, note: join(key === "*" ? "any role" : null, untilNote(rule.until)) };
}));

// The kit allow rules whose capability is fixed. The broker (`narrowed` in broker.mjs) drops such a rule when the role's
// policy lacks that capability, so the request falls to the capability rows. Other allow rules (`local-command`,
// `skill-script`, `beyondPolicy` ones) have no fixed capability and are always listed.
const RULE_CAPABILITY = { "write worktree": "write", "git-push agent-branch": "push", "git-worktree": "git", "gh-write": "gh-write", "git-read": "read", "gh-read": "gh-read", "read-search": "read" };
const narrowedOut = (rule, policy) => rule.decision === "allow" && !rule.beyondPolicy && RULE_CAPABILITY[rule.match] !== undefined && !policy.caps.includes(RULE_CAPABILITY[rule.match]);

const kitRows = (role, policy) => (KIT_RULES[role] ?? []).filter((rule) => !narrowedOut(rule, policy)).map((rule) => ({ layer: "kit", decision: rule.decision, pattern: rule.match, source: "kit", file: KIT_RULES_FILE, note: rule.beyondPolicy ? "allowed beyond the policy's capabilities" : undefined }));

// A capability in the policy is allowed; one the broker forbids unless granted is denied; any other asks.
function capabilityRows(policy, own) {
  const out = CAPABILITY_NAMES.filter((c) => !policy.caps.includes(c));
  const decided = [...policy.caps.map((c) => [c, "allow"]), ...out.filter((c) => FORBIDDEN_UNLESS_GRANTED.includes(c)).map((c) => [c, "deny"]), ...out.filter((c) => !FORBIDDEN_UNLESS_GRANTED.includes(c)).map((c) => [c, "ask"])];
  return decided.map(([cap, decision]) => ({ layer: "capability", decision, pattern: cap, source: own.source, file: own.file ?? null, note: `policy ${policy.policy}` }));
}

const runtimeRows = (unattended, role, file) => unattended.filter((e) => !e.run && e.role === role).map((e) => ({ layer: "runtime", decision: "allow", pattern: "unattended-allow", source: "runtime", file: file ?? null, note: join("settles asks, never a deny", e.id, e.by ? `by ${e.by}` : null, untilNote(e.until)) }));

// One block per role: the order, the decision, the pattern, the layer and the source, plus the file for a source other than the kit.
export function formatRules(lists) {
  return lists.map((l) => {
    const width = Math.max(...l.entries.map((e) => e.pattern.length), 7);
    const lines = l.entries.map((e) => `${String(e.order).padStart(3)}  ${e.decision.padEnd(5)}  ${e.pattern.padEnd(width)}  ${e.layer.padEnd(10)}  ${e.source}${e.source !== "kit" && e.file ? `  ${e.file}` : ""}${e.note ? `  (${e.note})` : ""}`);
    return [`${l.role} (policy: ${l.policy})`, ...lines].join("\n");
  }).join("\n\n");
}
