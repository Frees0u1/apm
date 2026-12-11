// Role policies and the provider-neutral part of the compiler (spec: workflow/spec/permissions.md).
//
// A policy is a list of capabilities. Each run role has one kit policy; a local profile may replace a policy's list
// (`permissions.policies.<policy>`). compile() resolves the role's capabilities and the apm-flow commands its manifest gives
// it, then asks the provider's adapter (providers/) to turn them into what that provider understands:
//   claude, codebuddy  tool rules { permissions: { allow, deny } }, plus a permission mode
//   codex              sandbox arguments (read-only or workspace-write, network, git metadata), plus a mode
//   agy                action(target) rules { permissions: { allow, deny } }, plus a mode
//   muse               sandbox arguments (writes off without `write`, network by capability)
// The apm-flow commands a role may run come from the command manifest (manifest.mjs), so no allowlist names an
// apm-flow command by hand. Rule paths are placeholders filled in per run ({worktree}, {repo}, ...): an allow rule
// whose placeholder is empty on this machine is left out, a deny rule never is (compiling fails instead).
import path from "node:path";
import { CAPABILITY_NAMES, POLICY_NAMES } from "../../shared/config-schema.mjs";
import { apmRules } from "./manifest.mjs";
import { AGY_APPROVE_WORK_DENY, AGY_TIER0_DENY } from "./providers/agy.mjs";
import { checkCommands } from "./providers/common.mjs";
import { PROVIDER_IDS, providerFor, WORKTREE_SETTINGS } from "./providers/index.mjs";
import { PASEO_STATE, tier0ToolDeny } from "./providers/tool-rules.mjs";

export { CAPABILITY_NAMES, POLICY_NAMES };
export { AGY_APPROVE_WORK_DENY, AGY_TIER0_DENY, checkCommands, PASEO_STATE };

// What a run may do. The kit's policies use read, test, write, git, push, gh-read, gh-write and state; primary, install,
// paseo-plugin and admin are never in a kit policy. There is no merge capability: no agent merges, whatever its policy
// or grants; the engine process does (Tier 0: rules.mjs and the deny rules of the adapters).
// Only the implement policy has test: the implementer runs the local checks in its worktree; every other role reads CI.
export const CAPABILITIES = {
  read: "read files in the repository, its worktrees and the APM state; read-only git",
  test: "run the repository's checks in the run's worktree: commands.test, commands.setup, every configured check, node --test ... (implement policy only)",
  write: "edit files in the run's own worktree",
  git: "git commands that change the worktree's branch: add, commit, rebase, merge, reset ...",
  push: "push the run's branch",
  "gh-read": "read issues, pull requests, checks and runs on GitHub",
  "gh-write": "write to GitHub: comments, labels, pull requests, issues",
  state: "change the APM state: locks, decisions, runtime entries",
  primary: "edit files in the primary checkout",
  install: "install packages globally",
  "paseo-plugin": "manage Paseo plugins",
  admin: "change this machine's APM setup: profiles, grants, skills, schedules, identity",
};

export const POLICIES = {
  read: ["read", "gh-read"],
  review: ["read", "gh-read"],
  implement: ["read", "test", "write", "git", "push", "gh-read", "gh-write"],
  // The apm-setup agent: the implementer's writes without test (only the implementer runs the checks).
  setup: ["read", "write", "git", "push", "gh-read", "gh-write"],
  overseer: ["read", "gh-read", "gh-write", "state"],
};

// Every role an agent can have, and its policy.
export const ROLE_POLICY = { planner: "read", reviewer: "review", verifier: "review", implementer: "implement", setup: "setup", overseer: "overseer" };
export const POLICY_ROLES = Object.keys(ROLE_POLICY);

// Capabilities a broker denies outright when the role's policy lacks them ("clearly forbidden": a verifier editing
// files, an implementer editing the primary checkout, a reviewer or verifier running tests). Anything else outside the policy is left for the
// maintainer.
export const FORBIDDEN_UNLESS_GRANTED = ["write", "git", "push", "gh-write", "primary", "test"];

// The providers with a compiler: the registry's `rules` capability (providers/index.mjs).
export const COMPILED_PROVIDERS = PROVIDER_IDS.filter((id) => providerFor(id).capabilities.rules === "supported");
export const PLACEHOLDERS = ["repo", "worktree", "state", "skills", "gitdir", "gitcommon", "test", "setup"];

// What every tool-rule policy denies (Tier 0, rules.mjs; the Claude and CodeBuddy rule format): the provider's own deny
// rules say it before the broker is asked. A deny wins over every allow, so no grant or mode lifts them.
export const TIER0_TOOL_DENY = tier0ToolDeny(WORKTREE_SETTINGS);

// Permission modes (APM's words; providers.mjs maps them to each CLI's own). Read-only policies run where the
// provider asks or stays read-only, writers accept edits in their worktree.
export function modeFor(caps) {
  if (caps.includes("write")) return "accept-edits";
  return "plan";
}

// The capabilities of a policy, with the active profile's override (permissions.policies.<policy>) when it has one.
export function policyCaps(config, policy) {
  const own = config?.permissions?.policies?.[policy];
  if (Array.isArray(own)) return [...new Set(own)];
  const kit = POLICIES[policy];
  if (!kit) throw new Error(`unknown permission policy "${policy}" (one of ${POLICY_NAMES.join(", ")})`);
  return [...kit];
}

// { role, policy, caps } for a run role.
export function rolePolicy(config, role) {
  const policy = ROLE_POLICY[role];
  if (!policy) throw new Error(`no permission policy for role "${role}" (roles: ${POLICY_ROLES.join(", ")})`);
  return { role, policy, caps: policyCaps(config, policy) };
}

// Fills {placeholders}; null when an allow rule's value is empty (the rule is left out).
export function fill(rule, vars) {
  let empty = false;
  const out = rule.replace(/\{(\w+)\}/g, (m, k) => {
    if (!PLACEHOLDERS.includes(k)) return m; // {owner} and {repo} inside a gh regex are literal for gh
    const v = vars[k] ?? "";
    if (v === "") empty = true;
    return v;
  });
  return empty ? null : out;
}

// Whether a Claude Code file deny rule (`Read(~/x/**)`, `Edit(//abs/**)`) covers the directory dir: only plain
// directory prefixes are judged; a rule with a glob before its trailing `/**` never covers a whole directory.
export function denyCovers(rule, dir, home) {
  const m = /^(?:Read|Edit|Write|MultiEdit|NotebookEdit)\((.+)\)$/.exec(rule);
  if (!m || !dir || !m[1].endsWith("/**")) return false;
  const p = m[1].slice(0, -3);
  if (p.startsWith("~/") && !home) return false;
  const prefix = p.startsWith("~/") ? path.join(home, p.slice(2)) : p.startsWith("//") ? p.slice(1) : null;
  if (!prefix || /[*?[]/.test(prefix)) return false;
  return dir === prefix || dir.startsWith(`${prefix}/`);
}

// A rule that matches everything in its namespace: never allowed.
export const isWildcard = (rule) => /^[A-Za-z_]+\(\s*[*/]*\s*(:\*)?\s*\)$/.test(rule) || rule === "Bash";

// Checks a compiled { permissions } settings object against the provider's rule grammar, through its adapter. Returns the
// problems as strings ([] when every rule means what it says or the provider has no grammar to check).
export const validateRules = (provider, settings) => providerFor(provider)?.validateRules?.(settings) ?? [];

// The provider-neutral input of an adapter's compile for one role: its capabilities, apm-flow commands and config.
function adapterInput(config, role, caps, vars) {
  return { role, caps, config, vars, apm: apmRules(role), tier0: TIER0_TOOL_DENY };
}

// Compiles a role's policy for one provider. vars: placeholder values for the run (worktree, repo, state, skills,
// gitdir, gitcommon, test, setup). Returns { provider, role, policy, caps, mode, settings | args, problems }.
// problems lists what makes the result unusable; it never throws for a policy problem.
export function compile(config, role, provider, vars = {}) {
  const problems = [];
  let rp;
  try {
    rp = rolePolicy(config, role);
  } catch (e) {
    return { provider, role, policy: null, caps: [], mode: null, problems: [e.message] };
  }
  const { policy, caps } = rp;
  const unknown = caps.filter((c) => !CAPABILITY_NAMES.includes(c));
  if (unknown.length) problems.push(`policy ${policy} names unknown capabilities: ${unknown.join(", ")}`);
  const known = caps.filter((c) => CAPABILITY_NAMES.includes(c));
  const out = { provider, role, policy, caps: known, mode: modeFor(known), problems };
  const adapter = providerFor(provider);
  if (!adapter?.compile || !COMPILED_PROVIDERS.includes(provider)) {
    problems.push(`no compiler for provider "${provider}" (compiled: ${COMPILED_PROVIDERS.join(", ")})`);
    return out;
  }
  const raw = adapter.compile(adapterInput(config, role, known, vars));
  if (raw.args) {
    out.args = raw.args;
    if (raw.launch) out.launch = raw.launch;
    return out;
  }
  const allow = [...new Set(raw.allow.map((r) => fill(r, vars)).filter(Boolean))];
  const deny = [];
  for (const r of new Set(raw.deny)) {
    const f = fill(r, vars);
    if (f === null) problems.push(`deny rule ${r} has an empty placeholder`);
    else deny.push(f);
  }
  // A deny rule that covers the run's own worktree leaves the agent unable to read its files: refuse the launch
  // rather than start an agent that can only report it is blocked.
  const covering = deny.filter((r) => denyCovers(r, vars.worktree, vars.home));
  if (covering.length) problems.push(`deny rules cover the run's worktree ${vars.worktree}: ${covering.join(", ")}`);
  const wide = allow.filter(isWildcard);
  if (wide.length) problems.push(`allows everything with ${wide.join(", ")}`);
  out.settings = { permissions: { allow, ...(deny.length ? { deny } : {}) } };
  problems.push(...validateRules(provider, out.settings));
  return out;
}

// Problems compiling every role for each provider ([] when all compile). Used by doctor and the engine's preflight.
export function policyProblems(config, providers, vars = {}) {
  const out = [];
  for (const provider of providers)
    for (const role of POLICY_ROLES) for (const p of compile(config, role, provider, vars).problems) out.push(`${role} on ${provider}: ${p}`);
  return [...new Set(out)];
}

// The kit's agy rule file, generated from the agy adapter's compile for every role: one group per capability and per
// role's apm-flow commands, each agy role naming the groups of its policy.
export function agyKitSpec(config = {}) {
  const agy = providerFor("agy");
  const groups = {};
  for (const c of CAPABILITY_NAMES) if (agy.allRules[c].length) groups[c] = { description: CAPABILITIES[c], allow: [...agy.allRules[c], ...(c === "test" ? agy.checkRules(config) : [])] };
  const roles = {};
  for (const role of POLICY_ROLES) {
    const { caps } = rolePolicy(config, role);
    const own = `apm-${role}`;
    const compiled = agy.compile(adapterInput(config, role, caps.filter((c) => CAPABILITY_NAMES.includes(c)), {}));
    groups[own] = { description: `apm-flow commands the ${role} may run (command manifest); no role merges`, allow: compiled.apmAllow, deny: [...new Set(compiled.deny)] };
    roles[role] = [...caps.filter((c) => groups[c]), own];
  }
  return { $comment: ["Generated from the kit's role policies (workflow/lib/policy.mjs); do not edit. A local profile changes a policy with permissions.policies.<policy>."], groups, roles };
}

// The example local permission profile of a provider (`apm-flow permissions init <p> --example`), compiled from the
// implement policy instead of a hand-written file.
export function exampleProfile(provider, config = {}) {
  if (provider === "codex") return { networkAccess: true, allowGitMetadata: true };
  // Muse's sandbox keeps .git and everything outside the worktree read-only, so the implement policy's git and
  // gh work needs the sandbox off in the local profile (the maintainer's reviewed opt-in, never a kit default).
  if (provider === "muse") return { sandboxNetwork: "enabled", disableSandbox: true };
  if (provider === "agy") return { roles: { implementer: { allow: [] } } };
  const { settings } = compile(config, "implementer", provider, { test: config.commands?.test || "npm test", setup: config.commands?.setup || "" });
  // Path rules need a run's worktree, so the example keeps only the command rules.
  return { permissions: { allow: settings.permissions.allow.filter((r) => r.startsWith("Bash(")) } };
}
