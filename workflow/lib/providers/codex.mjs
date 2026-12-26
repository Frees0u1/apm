// Codex: compiled to sandbox arguments (headless) and to the same sandbox as Paseo `providerOptions` (engine runs, which
// Paseo starts with no extra arguments), plus the role's command rules as a Codex execpolicy file (`prefix_rule(...)`)
// the engine writes into the run's worktree (`.codex/rules/apm.rules`, see `worktreeFiles`).
import path from "node:path";
import { parseToml } from "../config-formats.mjs";
import { fill, hasValue, needsNetwork, writes } from "./common.mjs";
import { compileToolRules } from "./tool-rules.mjs";

const BOOLEAN_KEYS = ["networkAccess", "allowGitMetadata"];
// The local profile: { networkAccess, allowGitMetadata }, loaded as `-c` sandbox_workspace_write overrides.
const localProfile = {
  init: true, binary: "codex", worktreeFile: null, settingsDir: null,
  initial: {},
  expected: "networkAccess and allowGitMetadata booleans",
  validate: (settings) => Object.entries(settings).every(([key, value]) => BOOLEAN_KEYS.includes(key) && typeof value === "boolean"),
  example: () => ({ networkAccess: true, allowGitMetadata: true }),
  // The folder a `permissions run` starts in: codex takes it from --cd/-C.
  runCwd(args) {
    let cwd;
    for (let i = 0; i < args.length && args[i] !== "--"; i++) {
      const arg = args[i];
      if (arg === "--cd" || arg === "-C") cwd = args[++i];
      else if (arg.startsWith("--cd=")) cwd = arg.slice(5);
      else if (arg.startsWith("-C")) cwd = arg.slice(2).replace(/^=/, "");
    }
    return cwd;
  },
  supports(options) {
    const exec = options.indexOf("exec");
    return exec > 0 && options[exec + 1] !== "review" && hasValue(options, ["--sandbox", "-s"], "workspace-write");
  },
  apply(command, profile) {
    const args = [];
    if (Object.hasOwn(profile.settings, "networkAccess")) args.push("-c", `sandbox_workspace_write.network_access=${profile.settings.networkAccess}`);
    // The common git dir, plus the git dir of a linked worktree: Codex makes the latter read-only, which overrides the former.
    if (profile.settings.allowGitMetadata) args.push("-c", `sandbox_workspace_write.writable_roots=${JSON.stringify([profile.gitDir, profile.worktreeGitDir].filter(Boolean))}`);
    return args.length ? [command[0], ...args, ...command.slice(1)] : command;
  },
};

const RULES_DIR = ".codex/rules/**";
export const RULES_FILE = ".codex/rules/apm.rules";

// Only `forbidden` and `prompt` are ever emitted: Codex runs a command that matches an `allow` rule without asking, outside
// its sandbox, and an argv prefix cannot see the options (`--upload-pack`, `-x`, `--output`, `git push -f origin main:main`)
// or the script (`npm test`) that make a command do more than its words say. Allowed commands run in the sandbox and the
// broker judges what Codex asks. `prompt` is for the manifest's ask commands (`apm-flow request file`): Codex asks Paseo,
// and the broker holds the request for the maintainer.
const DECISIONS = ["forbidden", "prompt"];
const RULE_LINE = /^prefix_rule\(pattern=(\[.*\]), decision="([^"]*)"\)$/;

// The execpolicy text of a role: the `Bash(x:*)` deny rules of the shared tool rules (Tier 0, the missing-capability
// denies and the manifest's denied `apm-flow` commands) as argv-prefix `forbidden` rules; a rule on a path or another tool
// (Edit, Read) has no Codex form and stays with the sandbox and the broker.
function rulesText(raw, vars) {
  const prefixes = (rules) => [...new Set((rules ?? []).map((r) => /^Bash\((.+):\*\)$/.exec(r)?.[1]).filter(Boolean).map((c) => fill(c, vars)).filter(Boolean))];
  const line = (decision) => (c) => `prefix_rule(pattern=${JSON.stringify(c.split(/\s+/).filter(Boolean))}, decision="${decision}")`;
  return `${[
    "# Written by APM for this run's role; the engine rewrites it before every turn. Do not edit.",
    ...prefixes(raw.deny).map(line("forbidden")),
    ...prefixes(raw.ask).map(line("prompt")),
  ].join("\n")}\n`;
}

// The problems of an execpolicy text ([] when Codex reads it as written): one `prefix_rule` per line, a literal
// pattern of non-empty words, and the decision `forbidden` (an `allow` would leave the sandbox).
export function validateRulesText(text) {
  const out = [];
  if (typeof text !== "string") return out;
  for (const [i, raw] of text.split("\n").entries()) {
    const l = raw.trim();
    if (!l || l.startsWith("#")) continue;
    const at = `rules line ${i + 1}`;
    const m = RULE_LINE.exec(l);
    if (!m) {
      out.push(`${at}: not a prefix_rule(pattern=[...], decision="...") line`);
      continue;
    }
    let pattern;
    try {
      pattern = JSON.parse(m[1]);
    } catch {
      out.push(`${at}: the pattern is not a literal list`);
      continue;
    }
    if (!Array.isArray(pattern) || !pattern.length) out.push(`${at}: the pattern is empty`);
    else if (!pattern.every((w) => typeof w === "string")) out.push(`${at}: the pattern is not a list of literal words`);
    else if (pattern.some((w) => !w.trim() || /\s/.test(w))) out.push(`${at}: the pattern has an empty word or a word with a space`);
    if (!DECISIONS.includes(m[2])) out.push(`${at}: unknown decision "${m[2]}" (only ${DECISIONS.join(", ")}: an allow runs outside the sandbox)`);
  }
  return out;
}

// The sandbox of a role: read-only, or workspace-write with network by capability and the shared git directory writable
// when the policy has `git`. `args` is what a headless command line takes. `launch` is the same as Paseo's Codex
// providerOptions (sandbox_mode, sandbox_workspace_write) with one difference: an engine run of a role without `write`
// stays workspace-write (network by capability), because a read-only sandbox would refuse its writes under `.apm/`
// (scratch files, the outbox report), which every agent may write; the broker keeps denying it any other write.
// `rules` is the execpolicy text of the role's command rules, from the same source as the Claude and CodeBuddy rules.
// c: { caps, vars, config, apm, tier0 }.
function compile({ caps, vars, config, apm, tier0 }) {
  const args = ["--sandbox", writes(caps) ? "workspace-write" : "read-only"];
  const network = needsNetwork(caps);
  // {gitdir} (a linked worktree's own git directory) is a root too: Codex adds it read-only, which overrides the writable
  // {gitcommon} above it. It is "" in a primary checkout, so only {gitcommon} is writable there.
  const roots = caps.includes("git") && vars.gitcommon ? [vars.gitcommon, vars.gitdir].filter(Boolean) : null;
  const launch = { sandbox_mode: "workspace-write", sandbox_workspace_write: { network_access: network, ...(roots && writes(caps) ? { writable_roots: roots } : {}) } };
  if (writes(caps)) {
    args.push("-c", `sandbox_workspace_write.network_access=${network}`);
    if (roots) args.push("-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`);
  }
  return { args, launch, rules: rulesText(compileToolRules({ caps, config, apm, tier0 }), vars) };
}

export default {
  id: "codex",
  paseoId: "codex",
  // Codex uses the workspace directory as a sandbox root and rejects paths through symlinks.
  requiresCanonicalCheckout: true,
  modes: { cli: undefined, flag: null, paseo: {}, bypass: ["full-access", "fullAccess", "danger-full-access"] },
  localProfile,
  // projectRules: Codex loads a project's `.codex/rules/` only when it trusts the project, and a worktree Paseo creates is a
  // new path APM cannot show trusted, so the delivered file is a first layer and the broker the authority.
  capabilities: { rules: "supported", paths: "broker-only", sandbox: "supported", askChannel: "supported", modes: "supported", engineRules: "supported", projectRules: "broker-only" },
  // The whole rules folder: Codex loads every `*.rules` file in it, so a run's own file there would be a rule too.
  protectedPaths: () => [RULES_DIR],
  // Paseo create takes an outputSchema and Codex enforces it (Antigravity fails on one, the others ignore it).
  outputSchema: true,
  observableSkills: true,
  // Paseo dismisses this non-blocking widget on deny. Allow requires structured answers and can start a second turn.
  asyncQuestion: (request) => request.kind === "question" && request.name === "request_user_input_async",
  compile,
  validateRules: validateRulesText,
  launchOptions: (compiled) => compiled.launch ?? null,
  // The text files the engine writes whole into a run's worktree: APM owns them, so a worktree reused by another role
  // keeps none of the old role's rules.
  worktreeFiles: (compiled) => (typeof compiled.rules === "string" ? [{ rel: RULES_FILE, text: compiled.rules }] : []),
  tools: { shell: ["exec_command"], edit: ["apply_patch"], read: [], fetch: [], subagent: ["spawn_agent"] },
  mcp: {
    format: "toml",
    serversKey: "mcp_servers",
    localProjects: false,
    userFiles: (env, home) => [path.join(env.CODEX_HOME || path.join(home, ".codex"), "config.toml")],
    projectFiles: (repoPath) => [path.join(repoPath, ".codex", "config.toml")],
    // Server keys that name an env var holding a credential: a bearer token, and a header-name -> env var map.
    envAuth: { tokenVar: "bearer_token_env_var", headerVars: "env_http_headers" },
    credentialAuth: null,
    probe: { command: "codex", args: ["mcp", "list", "--json"], format: "json-list", stdoutOnError: false },
    unknownDetail: "OAuth token lives in credential store; live status not exposed without connecting",
    login: { command: "codex", args: (name) => ["mcp", "login", name] },
  },
  headlessGaps(read, root, local = {}, env = {}) {
    const config = read(path.join(env.codexHome, "config.toml")) || "";
    let fileAccess;
    try {
      fileAccess = parseToml(config).sandbox_workspace_write?.network_access === true;
    } catch {
      fileAccess = false; // An invalid file sets nothing: report the gap.
    }
    return (local.networkAccess ?? fileAccess) ? [] : ["the workspace-write sandbox has no network, so push and gh fail (networkAccess: true in the local profile, or [sandbox_workspace_write] network_access = true in Codex settings)"];
  },
};
