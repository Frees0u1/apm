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
const MAX_PATTERN_EXPANSIONS = 64;
const SHELL_UNSAFE = /[\s"'\\$`|&;<>()[\]{}*?~#]/;
const ESCAPES = { n: "\n", t: "\t", r: "\r" };

function quoteArg(word) {
  if (!word) return "''";
  return SHELL_UNSAFE.test(word) ? `'${word.replace(/'/g, "'\\''")}'` : word;
}

function readStringToken(text, start, raw) {
  let i = raw ? start + 1 : start;
  const quote = text[i];
  const delim = text.startsWith(quote.repeat(3), i) ? quote.repeat(3) : quote;
  i += delim.length;
  let value = "";
  while (i < text.length && !text.startsWith(delim, i)) {
    if (!raw && text[i] === "\\" && i + 1 < text.length) {
      const esc = text[++i];
      value += ESCAPES[esc] ?? esc;
      i++;
    } else {
      value += text[i++];
    }
  }
  return { token: { kind: "str", value }, next: i < text.length ? i + delim.length : i };
}

// Tokenize a Starlark execpolicy file into identifiers, string literals and punctuation, skipping `#` comments.
function tokenizeRules(text) {
  const tokens = [];
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "#") { i = text.indexOf("\n", i); if (i < 0) break; continue; }
    const raw = (ch === "r" || ch === "R") && (text[i + 1] === '"' || text[i + 1] === "'");
    if (raw || ch === '"' || ch === "'") {
      const { token, next } = readStringToken(text, i, raw);
      tokens.push(token);
      i = next;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j++;
      tokens.push({ kind: "ident", value: text.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ kind: "punct", value: ch });
    i++;
  }
  return tokens;
}

const isPunct = (t, ch) => t?.kind === "punct" && t.value === ch;

// Split tokens at top-level commas (outside nested brackets).
function splitTopLevel(tokens) {
  const parts = [];
  let cur = [];
  let depth = 0;
  for (const t of tokens) {
    if (t.kind === "punct" && "([{".includes(t.value)) depth++;
    else if (t.kind === "punct" && ")]}".includes(t.value)) depth--;
    if (depth === 0 && isPunct(t, ",")) {
      if (cur.length) parts.push(cur);
      cur = [];
    } else {
      cur.push(t);
    }
  }
  if (cur.length) parts.push(cur);
  return parts;
}

function parsePatternSlot(item) {
  if (item.length === 1 && item[0].kind === "str" && item[0].value) return [item[0].value];
  if (item.length < 2 || !isPunct(item[0], "[") || !isPunct(item.at(-1), "]")) return null;
  const alts = splitTopLevel(item.slice(1, -1));
  if (!alts.length || !alts.every((a) => a.length === 1 && a[0].kind === "str" && a[0].value)) return null;
  return alts.map((a) => a[0].value);
}

function expandSlots(slots) {
  let expanded = [[]];
  for (const slot of slots) {
    const next = [];
    for (const prefix of expanded) {
      for (const word of slot) {
        if (next.length >= MAX_PATTERN_EXPANSIONS) break;
        next.push([...prefix, word]);
      }
    }
    expanded = next;
  }
  return expanded;
}

// Parse a Starlark pattern list: strings and alternation lists of strings, e.g. ["git", ["push", "reset"]].
function parsePatternValue(tokens) {
  if (tokens.length < 2 || !isPunct(tokens[0], "[") || !isPunct(tokens.at(-1), "]")) return [];
  const items = splitTopLevel(tokens.slice(1, -1));
  if (!items.length) return [];
  const slots = items.map(parsePatternSlot);
  return slots.every(Boolean) ? expandSlots(slots) : [];
}

function findMatchingParen(tokens, start) {
  let depth = 1;
  for (let j = start; j < tokens.length; j++) {
    if (isPunct(tokens[j], "(")) depth++;
    else if (isPunct(tokens[j], ")")) depth--;
    if (depth === 0) return j;
  }
  return -1;
}

function parseRuleCall(innerTokens) {
  const kw = new Map();
  let positionalPattern = null;
  for (const [idx, part] of splitTopLevel(innerTokens).entries()) {
    if (part.length >= 3 && part[0].kind === "ident" && isPunct(part[1], "=")) kw.set(part[0].value, part.slice(2));
    else if (idx === 0) positionalPattern = part;
  }
  const dec = kw.get("decision");
  // In Codex execpolicy Starlark, `decision` defaults to "allow" when omitted.
  if (dec !== undefined && (dec.length !== 1 || dec[0].kind !== "str" || dec[0].value !== "allow")) return [];
  return parsePatternValue(kw.get("pattern") ?? positionalPattern ?? []);
}

// Extract user-level `prefix_rule(..., decision="allow")` entries from a Codex `.rules` file.
// Returns [{ words, command }], deduplicated by command. Read-only parser: never throws on malformed user files.
export function parseAllowRules(text) {
  if (typeof text !== "string" || !text.includes("prefix_rule")) return [];
  const tokens = tokenizeRules(text);
  const seen = new Set();
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].kind !== "ident" || tokens[i].value !== "prefix_rule") continue;
    if (i > 0 && isPunct(tokens[i - 1], ".")) continue;
    if (!isPunct(tokens[i + 1], "(")) continue;
    const end = findMatchingParen(tokens, i + 2);
    if (end < 0) break;
    for (const words of parseRuleCall(tokens.slice(i + 2, end))) {
      const command = words.map(quoteArg).join(" ");
      if (!seen.has(command)) {
        seen.add(command);
        out.push({ words, command });
      }
    }
    i = end;
  }
  return out;
}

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
  // browser: on macOS Chrome stops inside the Seatbelt sandbox (it registers a Mach service, which the policy denies, and no
  // Codex setting allows it). The run asks to run the command outside the sandbox (`sandbox_permissions:
  // "require_escalated"`), and the broker decides the request as it does for the other providers.
  // sessionMcp: Paseo 0.22.2 `providers/codex-app-server-agent.js` sets `supportsMcpServers: true` (`toCodexMcpConfig` maps stdio
  // to command/args/env and http to url/http_headers).
  capabilities: { sessionMcp: "supported", rules: "supported", paths: "broker-only", sandbox: "supported", askChannel: "supported", modes: "supported", engineRules: "supported", projectRules: "broker-only", browser: "escalate" },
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
  // User-level execpolicy rules Codex loads on engine runs (app-server has no flag to skip them). Read-only: APM never
  // edits or deletes files in this folder.
  userRules: {
    name: "Codex",
    dir: (env = {}, home = "") => path.join(env.CODEX_HOME || path.join(home, ".codex"), "rules"),
    displayDir: "$CODEX_HOME/rules",
    ext: ".rules",
    parseAllowRules,
  },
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
