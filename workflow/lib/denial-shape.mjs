// Closed-allowlist denial shape normalizer (spec: workflow/spec/permissions.md).
// Broker permission denials are recorded and surfaced only as normalized shapes
// (program + subcommand / tool kind), never raw command text, paths, arguments,
// quoted strings, env values, or command substitutions.
// Rendered denial text is also scrubbed through server/github-privacy.mjs as a
// second line of defense.
import { privateContent } from "../../server/github-privacy.mjs";
import { lookup } from "./manifest.mjs";
import { parseCommand, simples, stripGitGlobals } from "./parse-cmd.mjs";
import { withoutWrappers } from "./rules.mjs";
import { PROVIDER_IDS } from "./providers/index.mjs";

export const MAX_DENIAL_COMMAND_LENGTH = 4096;

const ALLOWED_CAPS = new Set([
  "read", "write", "primary", "git", "push", "gh-read", "gh-write", "gh-api",
  "install", "paseo-plugin", "spawn-agent", "test", "state", "admin", "network",
]);

const GIT_SUBCOMMANDS = new Set([
  "status", "diff", "log", "show", "rev-parse", "merge-base", "ls-files", "ls-tree",
  "ls-remote", "diff-tree", "blame", "describe", "cat-file", "grep", "rev-list",
  "for-each-ref", "name-rev", "shortlog", "reflog", "branch", "tag", "worktree",
  "remote", "config", "symbolic-ref", "push", "add", "commit", "fetch", "pull",
  "merge", "rebase", "cherry-pick", "revert", "stash", "checkout", "switch", "reset",
  "restore", "rm", "mv", "clone", "bisect", "submodule", "filter-branch",
  "difftool", "mergetool", "clean", "init", "am", "apply", "format-patch",
]);

const GH_SUBCOMMANDS = {
  pr: new Set(["view", "list", "diff", "checks", "status", "create", "edit", "comment", "ready", "close", "reopen", "merge", "review", "checkout"]),
  issue: new Set(["view", "list", "status", "create", "edit", "comment", "close", "reopen", "delete"]),
  run: new Set(["view", "list", "rerun", "watch", "cancel"]),
  repo: new Set(["view", "clone", "create", "delete", "edit", "fork"]),
  alias: new Set(["set", "import", "list", "delete"]),
  extension: new Set(["exec", "install", "list", "remove"]),
  ext: new Set(["exec", "install", "list", "remove"]),
  auth: new Set(["status", "login", "logout", "token"]),
  release: new Set(["view", "list", "create", "delete", "edit"]),
};
const GH_SINGLE = new Set(["api", "label", "status", "browse", "search"]);

const NPM_SUBCOMMANDS = new Set(["install", "i", "ci", "run", "test", "ls", "list", "explain", "why", "view", "publish", "exec", "uninstall"]);
const PNPM_SUBCOMMANDS = new Set(["add", "install", "run", "test", "dlx", "remove"]);
const YARN_SUBCOMMANDS = new Set(["add", "global", "run", "test", "dlx", "remove"]);
const BREW_SUBCOMMANDS = new Set(["install", "uninstall", "upgrade", "list", "info"]);
const PIP_SUBCOMMANDS = new Set(["install", "uninstall", "list", "show"]);
const CARGO_SUBCOMMANDS = new Set(["test", "build", "run", "check", "clippy"]);
const GO_SUBCOMMANDS = new Set(["test", "build", "run", "vet", "mod"]);

const PROVIDER_CLIS = new Set([...PROVIDER_IDS, "antigravity", "gemini"]);

const KNOWN_TOOLS = new Set([
  "cat", "head", "tail", "wc", "ls", "pwd", "grep", "egrep", "fgrep", "rg",
  "stat", "file", "diff", "sort", "cut", "tr", "echo", "printf", "basename",
  "dirname", "which", "true", "cd", "find", "sed", "awk", "gawk", "mawk", "jq",
  "curl", "wget", "rm", "mv", "cp", "mkdir", "chmod", "chown", "touch", "ln",
  "tar", "zip", "unzip", "ssh", "scp", "rsync", "sips", "sudo", "su", "kill",
  "pkill", "killall", "open", "osascript", "pbcopy", "pbpaste", "tee", "dd",
  "mktemp", "tmux", "screen", "watch", "npx", "bunx", "pytest", "ruby", "perl",
]);

const SAFE_MCP_PART = /^[a-zA-Z0-9._-]{1,64}$/;

const capLabel = (cap) => (typeof cap === "string" && ALLOWED_CAPS.has(cap) ? cap : "unknown");
const unrecognized = (cap) => `unrecognized command (${capLabel(cap)})`;

// Second line of defense: run any rendered denial text through server/github-privacy.mjs.
export function sanitizeDenialText(text, fallback = "unrecognized command (redacted)", options = undefined) {
  if (typeof text !== "string" || !text) return fallback;
  return privateContent(text, options).length > 0 ? fallback : text;
}

function normalizeApmFlow(words) {
  let args = null;
  if (words[0] === "apm-flow") args = words.slice(1);
  else if (words[0] === "npx" && words[1] === "apm-flow") args = words.slice(2);
  else if (words[0] === "node" && /(?:^|\/)bin\/apm-flow\.mjs$/.test(words[1] || "")) args = words.slice(2);
  if (!args) return null;
  const cmd = args[0] || "help";
  const sub = args[1] && /^[a-z][\w-]*$/.test(args[1]) ? args[1] : null;
  const entry = lookup(cmd, sub);
  return entry ? `apm-flow ${entry.key}` : null;
}

function normalizeSimple(s) {
  const rawWords = s?.words ?? [];
  if (!rawWords.length) return s?.redirects?.length ? "shell redirect" : null;
  const w = withoutWrappers(rawWords);
  if (!w.length) return s?.redirects?.length ? "shell redirect" : null;

  const apm = normalizeApmFlow(w);
  if (apm) return apm;

  const prog = w[0];
  if (prog === "git") {
    const stripped = stripGitGlobals(w);
    const gw = stripped ? stripped.words : w;
    const sub = gw[1];
    if (!sub || !GIT_SUBCOMMANDS.has(sub)) return null;
    const rest = gw.slice(2);
    if ((sub === "checkout" || sub === "switch") && rest.includes("--detach")) return `git ${sub} --detach`;
    if (sub === "push" && rest.some((a) => a === "--force" || a === "-f" || a.startsWith("--force-with-lease"))) return "git push --force";
    if (sub === "reset" && rest.includes("--hard")) return "git reset --hard";
    if (sub === "worktree" && ["list", "add", "remove", "prune"].includes(rest[0])) return `git worktree ${rest[0]}`;
    if (sub === "remote" && ["show", "get-url", "add", "remove", "set-url"].includes(rest[0])) return `git remote ${rest[0]}`;
    return `git ${sub}`;
  }

  if (prog === "gh") {
    const gw = w.slice(1).filter((x, i, a) => !(/^(-R.*|--repo(=.*)?)$/.test(x) || /^(-R|--repo)$/.test(a[i - 1] || "")));
    const sub = gw[0];
    if (!sub) return null;
    if (GH_SINGLE.has(sub)) return `gh ${sub}`;
    if (Object.hasOwn(GH_SUBCOMMANDS, sub)) {
      const sub2 = gw[1];
      const canonical = sub === "ext" ? "extension" : sub;
      return sub2 && GH_SUBCOMMANDS[sub].has(sub2) ? `gh ${canonical} ${sub2}` : `gh ${canonical}`;
    }
    return null;
  }

  if (prog === "node") {
    if (w.slice(1).some((a) => a === "-e" || a === "--eval" || a === "-p" || a === "--print")) return "node -e";
    if (w.includes("--test")) return "node --test";
    return "node";
  }

  if (prog === "python" || prog === "python3") {
    return w.slice(1).includes("-c") ? `${prog} -c` : prog;
  }

  if (prog === "sh" || prog === "bash" || prog === "zsh") {
    return w.slice(1).includes("-c") ? `${prog} -c` : prog;
  }

  if (prog === "npm") return w[1] && NPM_SUBCOMMANDS.has(w[1]) ? `npm ${w[1]}` : "npm";
  if (prog === "pnpm") return w[1] && PNPM_SUBCOMMANDS.has(w[1]) ? `pnpm ${w[1]}` : "pnpm";
  if (prog === "yarn") return w[1] && YARN_SUBCOMMANDS.has(w[1]) ? `yarn ${w[1]}` : "yarn";
  if (prog === "brew") return w[1] && BREW_SUBCOMMANDS.has(w[1]) ? `brew ${w[1]}` : "brew";
  if (prog === "pip" || prog === "pip3") return w[1] && PIP_SUBCOMMANDS.has(w[1]) ? `${prog} ${w[1]}` : prog;
  if (prog === "cargo") return w[1] && CARGO_SUBCOMMANDS.has(w[1]) ? `cargo ${w[1]}` : "cargo";
  if (prog === "go") return w[1] && GO_SUBCOMMANDS.has(w[1]) ? `go ${w[1]}` : "go";
  if (prog === "paseo") return w[1] === "plugin" ? "paseo plugin" : "paseo";
  if (PROVIDER_CLIS.has(prog)) return prog;
  if (KNOWN_TOOLS.has(prog)) return prog;
  return null;
}

// Normalize a broker request + decision into a privacy-safe closed-allowlist shape.
// Never returns raw command text, paths, arguments, quoted strings, env values,
// substitutions, or command length.
export function normalizeDenialShape(req, decision = null) {
  if (!req || typeof req !== "object") return unrecognized(decision?.cap);
  const cap = decision?.cap ?? null;
  if (req.kind === "read") return "Read";
  if (req.kind === "edit") return "Edit";
  if (req.kind === "fetch") return "Fetch";
  if (req.kind === "sub_agent") return "sub_agent";
  if (req.kind === "mcp") {
    const ok = SAFE_MCP_PART.test(String(req.server ?? "")) && SAFE_MCP_PART.test(String(req.tool ?? ""));
    return ok ? sanitizeDenialText(`mcp ${req.server}/${req.tool}`, "mcp") : "mcp";
  }
  if (req.kind === "other") {
    return decision?.rule === "report-question" ? "question" : "other";
  }
  if (req.kind !== "command") return unrecognized(cap);

  const raw = typeof req.command === "string" ? req.command.trim() : "";
  if (!raw || raw.length > MAX_DENIAL_COMMAND_LENGTH) return unrecognized(cap);

  const tree = parseCommand(raw);
  if (!tree) return unrecognized(cap);

  const parts = simples(tree);
  if (!parts.length) return unrecognized(cap);

  // If the denial is specifically for a redirect or a single command with a redirect
  // whose base command is otherwise a read/echo, surface "shell redirect".
  const hasRedirect = parts.some((p) => (p.redirects?.length ?? 0) > 0);
  if (hasRedirect && /redirect|no-write/.test(String(decision?.rule ?? ""))) {
    return "shell redirect";
  }

  const shapes = [];
  for (const part of parts) {
    const shape = normalizeSimple(part) || (part.redirects?.length ? "shell redirect" : null);
    if (shape && !shapes.includes(shape)) shapes.push(shape);
    else if (!shape && parts.length > 1) {
      const unk = unrecognized(cap);
      if (!shapes.includes(unk)) shapes.push(unk);
    }
    if (shapes.length >= 4) break;
  }
  if (shapes.length) return sanitizeDenialText(shapes.join(" && "), unrecognized(cap));
  if (hasRedirect) return "shell redirect";
  return unrecognized(cap);
}

// Format a list of { shape, rule } denials for failure/stall reasons and cards,
// running the rendered string through server/github-privacy.mjs.
export function formatDenials(denials, options = undefined) {
  if (!Array.isArray(denials) || !denials.length) return "";
  const rendered = denials
    .map((d) => {
      const shape = sanitizeDenialText(String(d?.shape ?? ""), "unrecognized command (redacted)", options);
      const rule = sanitizeDenialText(String(d?.rule ?? "unknown"), "unknown", options);
      return `\`${shape}\` (${rule})`;
    })
    .join(", ");
  return sanitizeDenialText(rendered, "`unrecognized command (redacted)` (redacted)", options);
}

// The `missing:` lines of a follow-up report or run: one line for each item. `what` and `reason` come from an agent, so
// each goes through the same privacy check as a denial (a path of a home folder or a token gives the placeholder).
export function formatMissing(items, options = undefined) {
  const clean = (x) => sanitizeDenialText(String(x ?? ""), "(redacted)", options);
  return (Array.isArray(items) ? items : []).map((m) => `  missing: ${clean(m?.what)} (${clean(m?.source)}, ${clean(m?.provider)}): ${clean(m?.reason)}${m?.allowed === true ? " (allowed)" : ""}`);
}

const NON_GRANTABLE_SHAPES =new Set([
  "Read", "Edit", "Fetch", "sub_agent", "question", "other", "mcp", "shell redirect",
  "node", "node -e", "python", "python -c", "python3", "python3 -c", "ruby", "perl",
  "sh", "bash", "zsh", "sh -c", "bash -c", "zsh -c",
  "sudo", "su",
]);
const SAFE_COMMAND_SHAPE = /^[a-zA-Z0-9._-]+(?: [a-zA-Z0-9._-]+)*$/;

// Map a privacy-safe normalized denial shape to a safe permission grant pattern,
// or null when the shape must never be offered as an Allow grant.
export function grantPatternForShape(shape) {
  if (typeof shape !== "string") return null;
  const s = shape.trim();
  if (!s || NON_GRANTABLE_SHAPES.has(s)) return null;
  if (s.startsWith("unrecognized command") || s.includes("&&")) return null;
  if (s.startsWith("mcp ")) {
    const rest = s.slice(4);
    const slash = rest.indexOf("/");
    if (slash <= 0 || rest.indexOf("/", slash + 1) !== -1) return null;
    const server = rest.slice(0, slash);
    const tool = rest.slice(slash + 1);
    if (!SAFE_MCP_PART.test(server) || !SAFE_MCP_PART.test(tool)) return null;
    return sanitizeDenialText(s, "") === s ? s : null;
  }
  if (!SAFE_COMMAND_SHAPE.test(s)) return null;
  if (sanitizeDenialText(s, "") !== s) return null;
  return `${s} *`;
}
