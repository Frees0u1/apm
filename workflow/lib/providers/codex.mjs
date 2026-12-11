// Codex: compiled to sandbox arguments (headless) and to the same sandbox as Paseo `providerOptions` (engine runs, which
// Paseo starts with no extra arguments), plus the role's command rules as a Codex execpolicy file (`prefix_rule(...)`)
// the engine writes into the run's worktree (`.codex/rules/apm.rules`, see `worktreeFiles`).
import path from "node:path";
import { fill, needsNetwork, writes } from "./common.mjs";
import { compileToolRules } from "./tool-rules.mjs";

export const RULES_FILE = ".codex/rules/apm.rules";

// A one-word allow of these hands the run a way to run anything (a shell, an interpreter, a launcher, the git and gh
// programs themselves): the grammar check refuses it.
const OPEN_ENDED = ["sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh", "env", "sudo", "doas", "node", "deno", "bun", "npx", "python", "python2", "python3", "ruby", "perl", "php", "lua", "xargs", "eval", "exec", "nohup", "time", "command", "git", "gh"];
const DECISIONS = ["allow", "forbidden"];
const RULE_LINE = /^prefix_rule\(pattern=(\[.*\]), decision="([^"]*)"\)$/;

// The execpolicy text of a role: the `Bash(x:*)` rules of the shared tool rules (allow and deny) as argv-prefix rules; a
// rule on a path or another tool (Edit, Read) has no Codex form and stays with the sandbox and the broker. Codex takes
// the most restrictive decision of the rules a command matches, so a `forbidden` beats an `allow`.
function rulesText(raw, vars) {
  const prefixes = (list) => [...new Set(list.map((r) => /^Bash\((.+):\*\)$/.exec(r)?.[1]).filter(Boolean).map((c) => fill(c, vars)).filter(Boolean))];
  const line = (cmd, decision) => `prefix_rule(pattern=${JSON.stringify(cmd.split(/\s+/).filter(Boolean))}, decision="${decision}")`;
  return `${[
    "# Written by APM for this run's role; the engine rewrites it before every turn. Do not edit.",
    ...prefixes(raw.allow).map((c) => line(c, "allow")),
    ...prefixes(raw.deny).map((c) => line(c, "forbidden")),
  ].join("\n")}\n`;
}

// The problems of an execpolicy text ([] when Codex reads it as written): one `prefix_rule` per line, a literal
// pattern of non-empty words, a known decision, and no one-word allow of an open-ended program.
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
    if (!DECISIONS.includes(m[2])) out.push(`${at}: unknown decision "${m[2]}" (one of ${DECISIONS.join(", ")})`);
    else if (m[2] === "allow" && Array.isArray(pattern) && pattern.length === 1 && OPEN_ENDED.includes(pattern[0])) out.push(`${at}: a one-word allow of ${pattern[0]} lets the run run anything`);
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
  const roots = caps.includes("git") && vars.gitcommon ? [vars.gitcommon] : null;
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
  modes: { cli: undefined, flag: null, paseo: {}, bypass: ["full-access", "fullAccess", "danger-full-access"] },
  localProfile: { init: true, binary: "codex", worktreeFile: null, settingsDir: null },
  capabilities: { rules: "supported", paths: "broker-only", sandbox: "supported", askChannel: "supported", modes: "supported", engineRules: "supported" },
  protectedPaths: () => [RULES_FILE],
  compile,
  validateRules: validateRulesText,
  launchOptions: (compiled) => compiled.launch ?? null,
  // The text files the engine writes whole into a run's worktree: APM owns them, so a worktree reused by another role
  // keeps none of the old role's rules.
  worktreeFiles: (compiled) => (typeof compiled.rules === "string" ? [{ rel: RULES_FILE, text: compiled.rules }] : []),
  tools: { shell: ["exec_command"], edit: ["apply_patch"], read: [], fetch: [], subagent: ["spawn_agent"] },
  headlessGaps(read, root, local = {}, env = {}) {
    const config = read(path.join(env.codexHome, "config.toml")) || "";
    // The section runs up to the next header line; values such as `writable_roots = [...]` may contain brackets.
    const section = /^\[sandbox_workspace_write\][ \t]*(?:#.*)?$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(config)?.[1] ?? "";
    return (local.networkAccess ?? /^\s*network_access\s*=\s*true\b/m.test(section)) ? [] : ["the workspace-write sandbox has no network, so push and gh fail (networkAccess: true in the local profile, or [sandbox_workspace_write] network_access = true in Codex settings)"];
  },
};
