// Role policies and the per-provider compiler (spec: workflow/spec/permissions.md).
//
// A policy is a list of capabilities. Each run role has one kit policy; a local profile may replace a policy's list
// (`permissions.policies.<policy>`). The compiler turns a policy into what one provider understands:
//   claude, codebuddy  a settings object { permissions: { allow, deny } } of tool rules, plus a permission mode
//   codex              sandbox arguments (read-only or workspace-write, network, git metadata), plus a mode
//   agy                a settings object { permissions: { allow, deny } } of action(target) rules, plus a mode
//   muse               sandbox arguments (writes off without `write`, network by capability)
// The apm-flow commands a role may run come from the command manifest (manifest.mjs), so no allowlist names an
// apm-flow command by hand. Rule paths are placeholders filled in per run ({worktree}, {repo}, ...): an allow rule
// whose placeholder is empty on this machine is left out, a deny rule never is (compiling fails instead).
import path from "node:path";
import { CAPABILITY_NAMES, POLICY_NAMES } from "../../shared/config-schema.mjs";
import { apmRules } from "./manifest.mjs";
import { PROVIDER_IDS, providerFor, WORKTREE_SETTINGS } from "./providers/index.mjs";

export { CAPABILITY_NAMES, POLICY_NAMES };

// What a run may do. The kit's policies use read, test, write, git, push, gh-read, gh-write and state; primary, install,
// paseo-plugin and admin are never in a kit policy. There is no merge capability: no agent merges, whatever its policy
// or grants; the engine process does (Tier 0: rules.mjs and the deny rules below).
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

const bash = (...cmds) => cmds.map((c) => `Bash(${c}:*)`);
// The repository's own checks (config `checks`, name to command) are what the test capability runs besides commands.test
// and commands.setup; the broker classifies the same commands as test (broker.mjs). A check is one plain command
// (coherence() refuses a value that joins or hides commands), so it becomes a prefix rule. For tool rules
// `node --test <files>` is left to the broker, which refuses its other flags (`-e`); agy cannot ask, so its rules spell
// both out (AGY_RULES).
export const checkCommands = (config) => [...new Set(Object.values(config?.checks && typeof config.checks === "object" && !Array.isArray(config.checks) ? config.checks : {}).filter((c) => typeof c === "string" && c.trim()).map((c) => c.trim()))];
const regexEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// The rules a provider's test capability gains from the configured checks: the command and plain-word arguments.
const checkRules = (provider, config) => (provider === "agy" ? checkCommands(config).map((c) => `command(regex:${regexEscape(c)}( (--|-?-?${WORD}))*)`) : bash(...checkCommands(config)));
// Tool rules (Claude Code, CodeBuddy Code: the same settings format).
const TOOL_RULES = {
  read: ["Read", "Grep", "Glob", "LS", ...bash("git status", "git diff", "git log", "git show", "git rev-parse", "git merge-base", "git ls-files", "git ls-remote", "git diff-tree")],
  test: bash("{test}", "{setup}"),
  write: ["Edit(/{worktree}/**)", "Write(/{worktree}/**)", "MultiEdit(/{worktree}/**)", "NotebookEdit(/{worktree}/**)"],
  git: bash("git add", "git commit", "git fetch", "git pull", "git merge", "git rebase", "git cherry-pick", "git stash", "git checkout", "git switch", "git reset", "git restore", "git rm", "git mv", "git branch", "git worktree"),
  push: bash("git push"),
  "gh-read": bash("gh pr view", "gh pr diff", "gh pr checks", "gh pr list", "gh issue view", "gh issue list", "gh run view", "gh run list", "gh repo view"),
  // `gh issue create`/`edit` and `apm-flow issue-state` are left to the broker (BROKER_JUDGED): a prefix rule cannot
  // tell a label that approves work (PendingPick, Backlog: Tier 0 approve-work-maintainer-only) from any other.
  "gh-write": bash("gh pr create", "gh pr edit", "gh pr comment", "gh issue comment", "gh run rerun"),
  state: [],
  primary: ["Edit(/{repo}/**)", "Write(/{repo}/**)", "MultiEdit(/{repo}/**)"],
  install: bash("npm install -g", "npm i -g"),
  "paseo-plugin": bash("paseo plugin"),
  admin: [],
};
// Paseo's own state under ~/.paseo: its credentials, the daemon database, its launchers and agent records. Paseo also
// creates the runs' worktrees there (~/.paseo/worktrees), and a deny rule wins over every allow, so a blanket
// ~/.paseo/** deny would refuse a run its own files: the state is named entry by entry instead. The broker's
// Tier 0 check (rules.mjs) still guards everything under ~/.paseo but the worktrees.
export const PASEO_STATE = [
  "local-credential", "cli-client-id", "daemon-keypair.json", "*.json*", "*.bak*", "*.log", "*.txt", "*.pid", "paseo.db*",
  "bin/**", "agents/**", "agent-requests/**", "creations/**", "paseo-attachments/**", "desktop-attachments/**", "models/**", "cache/**", "opencode-home/**",
];
// What a tool-rule policy denies when it lacks the capability (a deny rule wins over every allow).
// What no role may do (Tier 0, rules.mjs): the provider's own deny rules say it before the broker is asked. A deny wins
// over every allow, so no grant or mode lifts them.
export const TIER0_TOOL_DENY = [
  ...["main", "master"].flatMap((b) => bash(`git push origin ${b}`, `git push origin HEAD:${b}`, `git push origin +${b}`, `git push origin --delete ${b}`)),
  ...bash("git push --mirror", "git push --all"),
  "Read(~/.config/apm/**)", "Edit(~/.config/apm/**)", "Write(~/.config/apm/**)",
  ...PASEO_STATE.flatMap((p) => [`Read(~/.paseo/${p})`, `Edit(~/.paseo/${p})`, `Write(~/.paseo/${p})`]),
  ...WORKTREE_SETTINGS.flatMap((f) => [`Edit(**/${f})`, `Write(**/${f})`]),
  "Read(**/.git/hooks/**)", "Edit(**/.git/hooks/**)", "Write(**/.git/hooks/**)", "Edit(**/.git/config)", "Write(**/.git/config)",
  // Only the engine process merges (merge-engine-only).
  ...bash("gh pr merge", "apm-flow merge", "node bin/apm-flow.mjs merge"),
];
// The apm-flow commands whose arguments the broker must read (Tier 0 approve-work-maintainer-only): never pre-allowed
// by a prefix rule. agy cannot ask, so it keeps them and denies the approving form with AGY_APPROVE_WORK_DENY.
const BROKER_JUDGED_APM = ["issue-state"];
// agy: an agent other than the overseer never puts an issue in PendingPick or Backlog (a regex rule reads the whole line).
export const AGY_APPROVE_WORK_DENY = [
  "command(regex:.*gh issue (create|edit) .*(-l ?|--label[= ]|--add-label[= ])['\"]?([^ '\"]*,)?(PendingPick|Backlog)(['\",].*| .*)?)",
  "command(regex:.*apm-flow issue-state [^ ]+ (PendingPick|Backlog)( .*)?)",
];
// The same merge invariant for agy, in every role's group of the kit's agy settings.
export const AGY_TIER0_DENY = ["command(gh pr merge)", "command(apm-flow merge)", "command(node bin/apm-flow.mjs merge)"];
const TOOL_DENY = { write: ["Edit", "Write", "MultiEdit", "NotebookEdit"], push: bash("git push") };

// agy (Antigravity CLI) rules: action(target); a command rule matches word by word from the start, a regex rule the
// whole raw command line. The read rules refuse write flags and anything the shell could expand (see the git and gh
// regexes): agy matches before the shell runs.
const WORD = "[A-Za-z0-9_./:@~%=+][A-Za-z0-9_./:@~%=+-]*";
const AGY_RULES = {
  read: [
    "read_file({repo})", "read_file({worktree})", "read_file({state})", "read_file({skills})",
    `command(regex:git (diff|show|log|diff-tree)( (--|${WORD}|-${WORD}|--[A-Za-np-z0-9_./:@~%=+-][A-Za-z0-9_./:@~%=+-]*|--o[A-Za-tv-z0-9_./:@~%+-][A-Za-z0-9_./:@~%=+-]*|--ou[A-Za-su-z0-9_./:@~%=+-][A-Za-z0-9_./:@~%=+-]*))*)`,
    "command(git status)", "command(git rev-parse)", "command(git merge-base)", "command(git ls-files)", "command(git ls-remote)",
  ],
  // agy matches word by word (`lint:skills` is not the word `lint`) and a headless run cannot ask, so the broker's test
  // classifiers are regex rules here, every word limited to plain characters (no shell operators, quotes or globs).
  test: [
    "command({test})", "command({setup})",
    `command(regex:node( --[A-Za-z0-9-]+(=${WORD})?| --import ${WORD})* --test( ${WORD})+)`,
  ],
  write: ["write_file({worktree})"],
  git: [
    ...["add", "commit", "fetch", "pull", "merge", "rebase", "cherry-pick", "stash", "checkout", "switch", "reset", "restore", "rm", "mv", "branch", "worktree"].map((c) => `command(git ${c})`),
    // A linked worktree's own git directory and the shared objects, refs and logs; never the shared config or hooks.
    "write_file({gitdir})", "write_file({gitcommon}/objects)", "write_file({gitcommon}/refs)", "write_file({gitcommon}/logs)", "write_file({gitcommon}/packed-refs)",
  ],
  push: ["command(git push)"],
  "gh-read": [
    "command(regex:gh api repos/(\\{owner\\}|\\{repo\\}|[A-Za-z0-9_/:@~%=+-]|\\.[A-Za-z0-9_:@~%=+-])+( --paginate| --slurp)*)",
    "command(regex:gh pr view( [0-9]+)?( --json [A-Za-z,]+| --comments)*)",
    "command(regex:gh issue view( [0-9]+)?( --json [A-Za-z,]+| --comments)*)",
    "command(regex:gh pr diff( [0-9]+)?( --name-only| --patch)*)",
    "command(regex:gh pr checks( [0-9]+)?( --required)?)",
    "command(regex:gh run view [0-9]+( --log-failed| --log| --job [0-9]+)*)",
    "command(regex:gh run list( --branch [A-Za-z0-9_./:@~%+][A-Za-z0-9_./:@~%+-]*| --limit [0-9]+| --workflow [A-Za-z0-9_./:@~%+][A-Za-z0-9_./:@~%+-]*| --status [a-z_]+)*)",
  ],
  "gh-write": ["command(gh pr create)", "command(gh pr edit)", "command(gh pr comment)", "command(gh issue create)", "command(gh issue edit)", "command(gh issue comment)", "command(gh run rerun)"],
  state: [],
  primary: ["write_file({repo})"],
  install: ["command(npm install -g)", "command(npm i -g)"],
  "paseo-plugin": ["command(paseo plugin)"],
  admin: [],
};

// Permission modes (APM's words; providers.mjs maps them to each CLI's own). Read-only policies run where the
// provider asks or stays read-only, writers accept edits in their worktree.
const writes = (caps) => caps.includes("write");
export function modeFor(provider, caps) {
  if (writes(caps)) return "accept-edits";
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

// The rule grammar of the tool-rule providers (spec: permissions.md section 3). Claude Code and CodeBuddy Code match every
// file read (Read, Grep, Glob, LS) against Read(path) rules and every file write (Write, MultiEdit, NotebookEdit) against
// Edit(path) rules only; a path on any other tool never matches. Tool names: Claude Code's tools reference
// (https://code.claude.com/docs/en/tools-reference), plus the older names the kit and CodeBuddy still use.
const KNOWN_TOOLS = [
  "Agent", "AskUserQuestion", "Bash", "Edit", "EnterPlanMode", "EnterWorktree", "ExitPlanMode", "ExitWorktree", "Glob", "Grep", "LSP", "Monitor",
  "NotebookEdit", "PowerShell", "Read", "Skill", "TodoWrite", "WebFetch", "WebSearch", "Write",
  "LS", "MultiEdit", "Task", "BashOutput", "KillShell", "SlashCommand",
];
const PATH_TOOLS = ["Read", "Edit"];
// A path rule on these tools never matches: the tool whose path rule covers it instead.
const PATH_TWIN = { Write: "Edit", MultiEdit: "Edit", NotebookEdit: "Edit", Grep: "Read", Glob: "Read", LS: "Read", LSP: "Read" };
// Tools whose argument is not a path: free text (a URL pattern, a skill or agent name) or a command.
const FREE_ARG_TOOLS = ["WebFetch", "WebSearch", "Task", "Agent", "Skill", "SlashCommand", "PowerShell", "Monitor"];
const ABSOLUTE_ROOT = /^\/(Users|home|root|tmp|var|private|opt|usr|etc|mnt|Volumes|[A-Za-z]:)(\/|$)/;

// The Read or Edit rule that stands in for a path rule on a tool the providers do not match by path (null for any other rule).
const twinOf = (rule) => {
  const m = /^([A-Za-z_]\w*)(\(.+\))$/s.exec(rule);
  return m && PATH_TWIN[m[1]] ? `${PATH_TWIN[m[1]]}${m[2]}` : null;
};

// The problems of one compiled tool rule ([] when the provider reads it as written).
function ruleProblems(provider, rule) {
  const m = /^([A-Za-z_][\w]*)(?:\((.*)\))?$/s.exec(rule);
  if (!m) return [`rule ${rule} is not Tool or Tool(argument)`];
  const [, tool, arg] = m;
  if (arg !== undefined && arg.replace(/[^()]/g, "").length % 2 && tool !== "Bash") return [`rule ${rule} has unbalanced parentheses`];
  if (tool.startsWith("mcp__")) return [];
  if (!KNOWN_TOOLS.includes(tool)) return [`rule ${rule} names unknown tool ${tool}`];
  if (arg === undefined || FREE_ARG_TOOLS.includes(tool)) return [];
  if (tool === "Bash") {
    const at = arg.indexOf(":*");
    return at !== -1 && at !== arg.length - 2 ? [`rule ${rule}: :* is the prefix wildcard and must end the Bash rule`] : [];
  }
  if (!PATH_TOOLS.includes(tool)) return [`rule ${rule}: ${provider} does not match a path on ${tool} (use ${PATH_TWIN[tool] ?? "Read or Edit"}(path))`];
  if (arg === "") return [`rule ${rule} has an empty path`];
  if (arg.startsWith("~") && !arg.startsWith("~/")) return [`rule ${rule}: a home path starts with ~/`];
  if (ABSOLUTE_ROOT.test(arg) && !arg.startsWith("//")) return [`rule ${rule}: /path is relative to the settings source, an absolute path starts with //`];
  return [];
}

// Checks every allow, ask and deny rule of a compiled { permissions } settings object against the provider's rule
// grammar. Returns the problems as strings ([] when every rule means what it says).
export function validateRules(provider, settings) {
  if (provider !== "claude" && provider !== "codebuddy") return [];
  const out = [];
  for (const list of ["allow", "ask", "deny"])
    for (const rule of settings?.permissions?.[list] ?? []) for (const p of ruleProblems(provider, rule)) out.push(`${list} ${p}`);
  return out;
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
  const out = { provider, role, policy, caps: known, mode: modeFor(provider, known), problems };
  const apm = apmRules(role);
  if (provider === "codex") {
    const network = known.some((c) => ["push", "gh-read", "gh-write"].includes(c));
    const args = ["--sandbox", writes(known) ? "workspace-write" : "read-only"];
    if (writes(known)) {
      args.push("-c", `sandbox_workspace_write.network_access=${network}`);
      if (known.includes("git") && vars.gitcommon) args.push("-c", `sandbox_workspace_write.writable_roots=${JSON.stringify([vars.gitcommon])}`);
    }
    out.args = args;
    return out;
  }
  if (provider === "muse") {
    // Muse Code has no tool-rule settings file: its OS sandbox is set by flags. A role without `write` gets
    // file writes off (the built-in :read-only profile refuses to combine with --disable-approval, so a headless
    // run cannot use it); network follows the gh/push capabilities, because the default proxy-only mode can stop
    // for an approval that a headless run (approvals off) can never give, which would strand `gh` and `git push`
    // instead of asking the broker.
    const network = known.some((c) => ["push", "gh-read", "gh-write"].includes(c));
    const args = [...(writes(known) ? [] : ["--disable-write"]), "--sandbox-network", network ? "enabled" : "restricted"];
    out.args = args;
    return out;
  }
  const table = provider === "agy" ? AGY_RULES : TOOL_RULES;
  if (!COMPILED_PROVIDERS.includes(provider)) {
    problems.push(`no compiler for provider "${provider}" (compiled: ${COMPILED_PROVIDERS.join(", ")})`);
    return out;
  }
  const apmRule = (c) => (provider === "agy" ? `command(apm-flow ${c})` : `Bash(apm-flow ${c}:*)`);
  const allowRaw = [...known.flatMap((c) => [...(table[c] || []), ...(c === "test" ? checkRules(provider, config) : [])]),...apm.allow.filter((c) => provider === "agy" || !BROKER_JUDGED_APM.includes(c)).map(apmRule)];
  const denyRaw = [...(provider === "agy" ? [...AGY_TIER0_DENY, ...(role === "overseer" ? [] : AGY_APPROVE_WORK_DENY)] : TIER0_TOOL_DENY), ...(provider === "agy" ? [] : Object.entries(TOOL_DENY).filter(([c]) => !known.includes(c)).flatMap(([, r]) => r)), ...apm.deny.map(apmRule)];
  // Claude Code and CodeBuddy match file writes (Write, MultiEdit, NotebookEdit) against Edit(path) rules and file reads
  // (Grep, Glob, LS) against Read(path) rules only: a path rule on another tool never matches and warns at every start.
  // Such a rule is dropped when its Edit or Read twin on the same path stays in the same list, so no protection is
  // lost; without a twin it stays and validateRules flags it.
  const keptIn = (list) => (r) => {
    const twin = twinOf(r);
    return !twin || !list.includes(twin);
  };
  const allow = [...new Set(allowRaw.filter(keptIn(allowRaw)).map((r) => fill(r, vars)).filter(Boolean))];
  const deny = [];
  for (const r of new Set(denyRaw.filter(keptIn(denyRaw)))) {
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

// The kit's agy rule file, generated from the policies (replaces the hand-written template): one group per
// capability and per role's apm-flow commands, each agy role naming the groups of its policy.
export function agyKitSpec(config = {}) {
  const groups = {};
  for (const c of CAPABILITY_NAMES) if (AGY_RULES[c].length) groups[c] = { description: CAPABILITIES[c], allow: [...AGY_RULES[c], ...(c === "test" ? checkRules("agy", config) : [])] };
  const roles = {};
  for (const role of ["implementer", "verifier", "reviewer", "planner"]) {
    const { caps } = rolePolicy(config, role);
    const own = `apm-${role}`;
    const apm = apmRules(role);
    const deny = [...new Set([...AGY_TIER0_DENY, ...AGY_APPROVE_WORK_DENY, ...apm.deny.map((c) => `command(apm-flow ${c})`)])];
    groups[own] = { description: `apm-flow commands the ${role} may run (command manifest); no role merges`, allow: apm.allow.map((c) => `command(apm-flow ${c})`), deny };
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
