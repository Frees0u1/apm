// The tool-rule format of Claude Code and CodeBuddy Code (the same settings file): { permissions: { allow, deny } }
// of Tool or Tool(argument) rules. Both adapters compile through compileToolRules and check through validateToolRules.
// Rule paths are placeholders ({worktree}, {repo}, ...) that policy.mjs fills per run.
//
// Claude Code and CodeBuddy Code match every file write (Write, MultiEdit, NotebookEdit) against Edit(path) rules and
// every file read (Grep, Glob, LS) against Read(path) rules only; a path rule on another tool never matches and warns at
// every start. So the tables below name Edit and Read only for a path.
import path from "node:path";
import { originHead } from "../default-branch.mjs";
import { GUARDED } from "../rules.mjs";
import { configuredSkills, skillAllowOverridden } from "../skill-names.mjs";
import { bash, checkCommands, hasOption, ruleLists } from "./common.mjs";

// A prefix rule cannot see options, and the provider runs an allowed command without asking the broker. So a read
// prefix stays only when its command has no option that writes a file, runs a program or prints the environment.
// Left out, for the broker to judge: git diff, log, show, diff-tree (--output, --ext-diff, --textconv), git ls-remote
// (--upload-pack) and every gh read (--jq, --template, --web). A deny rule cannot close the gap: git accepts a unique
// prefix of a long option, an option can follow any argument, and :* is only a trailing wildcard.
export const SAFE_READ_PREFIXES = ["git status", "git rev-parse", "git merge-base", "git ls-files"];

const TOOL_RULES = {
  read: ["Read", "Grep", "Glob", "LS", ...bash(...SAFE_READ_PREFIXES)],
  test: bash("{test}", "{setup}"),
  write: ["Edit(/{worktree}/**)"],
  git: bash("git add", "git commit", "git fetch", "git pull", "git merge", "git rebase", "git cherry-pick", "git revert", "git stash", "git checkout", "git switch", "git reset", "git restore", "git rm", "git mv", "git branch", "git worktree"),
  push: bash("git push"),
  "gh-read": [],
  // `gh issue|pr create|edit` and `apm-flow issue-state|pr-label` are left to the broker (BROKER_JUDGED_APM): a prefix
  // rule cannot tell a label that approves work (Ready, Backlog: Tier 0 approve-work-maintainer-only) or sets Blocked
  // (Tier 0 blocked-engine-only) from any other.
  "gh-write": bash("gh pr comment", "gh issue comment", "gh run rerun"),
  state: [],
  primary: ["Edit(/{repo}/**)"],
  install: bash("npm install -g", "npm i -g"),
  "paseo-plugin": bash("paseo plugin"),
  admin: [],
};
// The apm-flow commands whose arguments the broker must read (Tier 0 approve-work-maintainer-only, blocked-engine-only):
// never pre-allowed by a prefix rule.
const BROKER_JUDGED_APM = ["issue-state", "pr-label"];
// What a policy denies when it lacks the capability (a deny rule wins over every allow).
const TOOL_DENY = { write: ["Edit", "Write", "MultiEdit", "NotebookEdit"], push: bash("git push") };

// Paseo's own state under ~/.paseo: its credentials, the daemon database, its launchers and agent records. Paseo also
// creates the runs' worktrees there (~/.paseo/worktrees), and a deny rule wins over every allow, so a blanket
// ~/.paseo/** deny would refuse a run its own files: the state is named entry by entry instead. The broker's
// Tier 0 check (rules.mjs) still guards everything under ~/.paseo but the worktrees.
export const PASEO_STATE = [
  "local-credential", "cli-client-id", "daemon-keypair.json", "*.json*", "*.bak*", "*.log", "*.txt", "*.pid", "paseo.db*",
  "bin/**", "agents/**", "agent-requests/**", "creations/**", "paseo-attachments/**", "desktop-attachments/**", "models/**", "cache/**", "opencode-home/**",
];
// Maps one Tier 0 GUARDED entry (workflow/lib/rules.mjs) to Claude/CodeBuddy path globs. Throws on any unmapped shape
// so a new guarded path cannot silently miss the compiled deny list.
export function guardedGlobs(entry) {
  if (!Array.isArray(entry) || !entry.length || !entry.every((s) => typeof s === "string" && s.length > 0))
    throw new Error(`unmapped GUARDED entry: ${JSON.stringify(entry)}`);
  const isDir = entry.at(-1) === "*";
  const base = isDir ? entry.slice(0, -1) : entry;
  if (!base.length || base.some((s) => s === "." || s === ".." || /[/\\*?[\]]/.test(s)))
    throw new Error(`unmapped GUARDED entry: ${JSON.stringify(entry)}`);
  const [head] = base;
  if (head === ".paseo") {
    if (entry.length === 2 && isDir) return PASEO_STATE.map((p) => `~/.paseo/${p}`);
    throw new Error(`unmapped GUARDED entry: ${JSON.stringify(entry)}`);
  }
  if (head === ".git") {
    if (base.length < 2) throw new Error(`unmapped GUARDED entry: ${JSON.stringify(entry)}`);
    return [`**/${base.join("/")}${isDir ? "/**" : ""}`];
  }
  if (head.startsWith(".")) return [`~/${base.join("/")}${isDir ? "/**" : ""}`];
  throw new Error(`unmapped GUARDED entry: ${JSON.stringify(entry)}`);
}

// The agent config paths of invariant `agent-config` (AGENT_CONFIG in rules.mjs) as globs relative to a folder.
// The local settings files are not here: each provider's protectedPaths already denies them.
const AGENT_CONFIG_GLOBS = [".claude/settings.json", ".codebuddy/settings.json",
  ...[".claude", ".codebuddy"].flatMap((d) => ["agents", "skills", "commands", "hooks"].map((x) => `${d}/${x}/**`)), ".codex/**", ".mcp.json", "mcp.json"];
// The provider-side edit denies of agent config (invariant `agent-config`, rules.mjs). A writer's `acceptEdits` mode accepts
// an edit in its worktree without asking the broker, so only these rules stop it there. The primary checkout's file leaves
// them out (engine/confine.mjs sharedDeny): the maintainer's own session in that checkout may edit the config.
export const AGENT_CONFIG_DENY = AGENT_CONFIG_GLOBS.map((g) => `Edit(**/${g})`);

// What no role may do (Tier 0, rules.mjs): the provider's own deny rules say it before the broker is asked. A deny wins
// over every allow, so no grant or mode lifts them. protectedFiles: the providers' local settings files in a worktree.
const pushDeny = (b) => bash(`git push origin ${b}`, `git push origin HEAD:${b}`, `git push origin +${b}`, `git push origin --delete ${b}`);
export const tier0ToolDeny = (protectedFiles, guarded = GUARDED) => [
  ...["main", "master"].flatMap(pushDeny),
  ...bash("git push --mirror", "git push --all"),
  ...guarded.flatMap(guardedGlobs).flatMap((g) => [`Read(${g})`, `Edit(${g})`]),
  ...protectedFiles.map((f) => `Edit(**/${f})`),
  ...AGENT_CONFIG_DENY,
  // Only the engine process merges (merge-engine-only).
  ...bash("gh pr merge", "apm-flow merge", "node bin/apm-flow.mjs merge"),
];

// The raw (placeholders unfilled) allow and deny rules of a role. c: { caps, config, apm, tier0 } (tier0: the Tier 0 deny
// list; apm: the role's apm-flow commands from the manifest).
export function compileToolRules({ role, caps, config, apm, tier0 }) {
  const apmRule = (c) => `Bash(apm-flow ${c}:*)`;
  const head = originHead(config?.root);
  // Tier 0 already denies main and master; the repository's own default branch is added when it is another name.
  const headDeny = head && !["main", "master"].includes(head) ? pushDeny(head) : [];
  return {
    allow: [
      ...caps.flatMap((c) => [...(TOOL_RULES[c] || []), ...(c === "test" ? bash(...checkCommands(config)) : [])]),
      ...apm.allow.filter((c) => !BROKER_JUDGED_APM.includes(c)).map(apmRule),
      // One exact-name rule per configured or kit skill; never a bare `Skill` or `Skill(*)`.
      // A maintainer rule that denies or asks for `skill configured` removes them: the provider would otherwise load the skill before the broker is asked.
      ...(skillAllowOverridden(config, role) ? [] : configuredSkills(config).map((n) => `Skill(${n})`)),
    ],
    deny: [...tier0, ...headDeny,...Object.entries(TOOL_DENY).filter(([c]) => !caps.includes(c)).flatMap(([, r]) => r), ...apm.deny.map(apmRule)],
    // The commands the maintainer answers a card for (`apm-flow request file`): the provider asks, Paseo relays it to the broker. An ask rule outranks an allow rule.
    ask: (apm.ask || []).map(apmRule),
  };
}

// The rule grammar (spec: permissions.md section 3). Tool names: Claude Code's tools reference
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

// Checks every allow, ask and deny rule of a compiled { permissions } settings object against the grammar. Returns the
// problems as strings ([] when every rule means what it says).
export function validateToolRules(provider, settings) {
  const out = [];
  for (const list of ["allow", "ask", "deny"])
    for (const rule of settings?.permissions?.[list] ?? []) for (const p of ruleProblems(provider, rule)) out.push(`${list} ${p}`);
  return out;
}

const allowFrom = (read, file) => {
  try {
    const allow = JSON.parse(read(file) || "{}").permissions?.allow;
    return Array.isArray(allow) ? allow.filter((rule) => typeof rule === "string") : [];
  } catch {
    return [];
  }
};

// The settings files of a tool-rule provider, user then repository then the compiled local file.
export const toolRuleFiles = (localProfile, root, home) => [path.join(home, localProfile.settingsDir, "settings.json"), path.join(root, localProfile.settingsDir, "settings.json"), path.join(root, localProfile.worktreeFile)];

// What a headless run still cannot do, judged from the settings files: `git push` and `gh` need an allow rule.
// shortcut: a text check of the settings files, not the provider's full permission evaluation.
export function toolRuleGaps(localProfile, read, root, local = {}, env = {}) {
  const allow = [...toolRuleFiles(localProfile, root, env.home).flatMap((file) => allowFrom(read, file)), ...(local.permissions?.allow || [])];
  const has = (re) => allow.some((rule) => re.test(rule));
  return [
    ...(has(/^Bash\(git push\b/) || has(/^Bash\(git\b[: ]?\*?\)$/) ? [] : ["`git push` is not allowed (permissions.allow: \"Bash(git push:*)\")"]),
    ...(has(/^Bash\(gh\b/) ? [] : ["`gh` is not allowed (permissions.allow: \"Bash(gh:*)\")"]),
  ];
}

// The local profile members of Claude Code and CodeBuddy Code: { permissions: { allow, deny, ask } }, loaded with --settings.
// `example(compileImplementer)` keeps only the command rules of the compiled implement policy (path rules need a worktree).
export const toolRuleProfile = {
  initial: { permissions: { allow: [] } },
  expected: "permissions with allow, deny or ask lists of strings",
  validate: (settings) => Object.keys(settings).length === 1 && ruleLists(settings.permissions, ["allow", "deny", "ask"]),
  example: (compileImplementer) => ({ permissions: { allow: compileImplementer().permissions.allow.filter((r) => r.startsWith("Bash(")) } }),
  supports: (options) => !hasOption(options, ["--settings"]),
  apply: (command, profile) => Object.values(profile.settings.permissions).some((rules) => rules.length) ? [command[0], "--settings", profile.file, ...command.slice(1)] : command,
};

// What the shared tool names of Claude Code and CodeBuddy Code mean to the broker (see each adapter's `tools`).
export const TOOL_NAMES = {
  shell: ["Bash"],
  edit: ["Edit", "Write", "MultiEdit", "NotebookEdit"],
  read: ["Read", "Grep", "Glob", "LS"],
  fetch: ["WebFetch", "WebSearch"],
  subagent: ["Agent", "Task"],
};
