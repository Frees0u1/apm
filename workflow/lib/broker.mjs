// The permission broker's decision (docs/architecture-v2/03 section 3.6, spec: workflow/spec/permissions.md). A pure
// function: given the run's role policy, the grants in permissions.yml and one Paseo permission request, it answers
//   approve  inside the policy, or a grant covers it
//   deny     clearly forbidden for the role (a capability in FORBIDDEN_UNLESS_GRANTED, or an apm-flow command the
//            manifest does not give the role), with the rule's name
//   pending  anything else: left for the maintainer to allow once or always
// The engine's hook (engine/permissions.mjs) applies it; nothing here reads files or talks to Paseo.
import path from "node:path";
import { grantCovers } from "./config/store.mjs";
import { allows, lookup } from "./manifest.mjs";
import { FORBIDDEN_UNLESS_GRANTED } from "./policy.mjs";

const EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit", "write_file"];
const READ_TOOLS = ["Read", "Grep", "Glob", "LS", "read_file"];
const SHELL_TOOLS = ["Bash", "Shell", "shell", "command", "run_shell_command", "exec_command"];
// Shell syntax that joins or hides commands: such a line is never classified by its first command.
const COMPOSED = /&&|\|\||[;|`<>\n]|\$\(/;

// Commands by capability, matched on the whole command line (first words). `find` is not here: -delete and -exec make
// it a write or an execution.
const CLASSIFIERS = [
  [/^git (status|diff|log|show|rev-parse|merge-base|ls-files|ls-remote|diff-tree|blame|describe|cat-file|grep|rev-list|for-each-ref|name-rev|shortlog)\b/, "read"],
  // Read forms only: `git remote add|remove|set-url` and a `git config` that sets a value stay unclassified.
  [/^git remote( -v| --verbose| show\b| get-url\b|$)/, "read"],
  [/^git config (--get|--get-all|--get-regexp|--list|-l)\b/, "read"],
  [/^git push\b/, "push"],
  [/^git (add|commit|fetch|pull|merge|rebase|cherry-pick|stash|checkout|switch|reset|restore|rm|mv|branch|worktree|tag)\b/, "git"],
  [/^gh pr merge\b/, "merge"],
  [/^gh (pr|issue) (view|list|diff|checks|status)\b/, "gh-read"],
  [/^gh (run (view|list)|repo view)\b/, "gh-read"],
  [/^gh api\b/, "gh-api"],
  [/^gh (pr (create|edit|comment|ready|close|reopen)|issue (create|edit|comment|close|reopen)|run rerun|label)\b/, "gh-write"],
  [/^(npm (install|i) (-g|--global)|pnpm add -g|yarn global add|brew install|pip3? install)\b/, "install"],
  [/^paseo plugin\b/, "paseo-plugin"],
  [/^(cat|head|tail|wc|ls|pwd|grep|rg|stat|file|diff)\b/, "read"],
];

// `gh api` is a read only without a method other than GET and without fields or input (also written attached:
// `-fbody=x`, `-Fx=@file`).
const ghApiCap = (cmd) => (/\s(-X|--method)\s*(?!GET\b)\S+|\s(-[fF]\S*|--field\b|--raw-field\b|--input\b)/.test(cmd) ? "gh-write" : "gh-read");
// gh output templates can print the environment (GH_TOKEN), and --web opens a browser: such a read is not classified.
const GH_TEMPLATE = /\s(-[qtw]\S*|--jq\b|--template\b|--web\b)/;
// Read commands that write or run something: git's --output / --no-index (reads any file), rg --pre (runs a program).
const READ_UNSAFE = /\s(--output\b|--no-index\b|--pre\b|--pre-glob\b|--ext-diff\b|--textconv\b)/;

const inside = (file, dir) => {
  if (!dir) return false;
  const rel = path.relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

// `apm-flow <cmd> [<sub>]` (also `node bin/apm-flow.mjs`, `npx apm-flow`): [cmd, sub] or null.
export function apmFlowCommand(cmd) {
  const m = /^(?:npx\s+)?(?:apm-flow|node\s+(?:\S*\/)?bin\/apm-flow\.mjs)(?:\s+(\S+))?(?:\s+([a-z][\w-]*))?/.exec(cmd);
  return m ? [m[1] || "help", m[2] || null] : null;
}

// Whether every path a read names lies in the run's worktree, the repository or the APM state (ctx.worktree, ctx.repo,
// ctx.state). Relative paths are taken from the worktree (the run's working directory); a path the shell would
// expand ($VAR, ~) is never inside.
const readable = (p, ctx) => {
  const dirs = [ctx.worktree, ctx.repo, ctx.state].filter(Boolean);
  if (!dirs.length) return false;
  if (/[$`]/.test(p) || p.startsWith("~")) return false;
  const file = path.resolve(ctx.worktree || ctx.repo || ctx.state, p);
  return dirs.some((d) => inside(file, d));
};
// The arguments of a read command that may be paths: every word but the command itself, quotes removed; an option
// that carries a value (`--file=x`, `-f/etc/x`) contributes that value.
const pathWords = (cmd) =>
  cmd
    .split(/\s+/)
    .slice(1)
    .map((w) => w.replace(/["']/g, ""))
    .map((w) => (!w.startsWith("-") ? w : w.includes("=") ? w.slice(w.indexOf("=") + 1) : /[/~$.]/.test(w) ? w.replace(/^-+[A-Za-z]*/, "") : ""))
    .filter(Boolean);

// What a request asks for: { kind: "command" | "edit" | "read" | "other", subject, command?, path? }.
export function normalize(request = {}) {
  const tool = String(request.name || "");
  const input = request.input || {};
  if (request.kind && request.kind !== "tool") return { kind: "other", subject: `${request.kind}: ${request.title || tool}` };
  // ACP providers (CodeBuddy) send no input: the tool call is in Paseo's `detail` (name `execute`, detail shell, read,
  // edit or write).
  const detail = request.detail || {};
  if (detail.type === "shell" && typeof detail.command === "string" && input.command == null) return { kind: "command", command: detail.command.trim(), subject: detail.command.trim() };
  if (["read", "edit", "write"].includes(detail.type) && detail.filePath && !(input.file_path ?? input.path ?? input.notebook_path)) {
    const kind = detail.type === "read" ? "read" : "edit";
    return { kind, path: detail.filePath, subject: `${kind === "read" ? "Read" : "Edit"} ${detail.filePath}` };
  }
  const command = typeof input.command === "string" ? input.command : Array.isArray(input.command) ? input.command.join(" ") : null;
  if (command != null && (SHELL_TOOLS.includes(tool) || !EDIT_TOOLS.includes(tool))) return { kind: "command", command: command.trim(), subject: command.trim() };
  const file = input.file_path ?? input.path ?? input.notebook_path ?? null;
  if (EDIT_TOOLS.includes(tool)) return { kind: "edit", path: file, subject: `${tool} ${file ?? ""}`.trim() };
  if (READ_TOOLS.includes(tool)) return { kind: "read", path: file, subject: `${tool} ${file ?? input.pattern ?? ""}`.trim() };
  return { kind: "other", subject: `${tool}${request.title ? `: ${request.title}` : ""}` };
}

// The capability a normalized request needs, or null when the broker cannot tell. ctx: { worktree, repo, commands:
// { test, setup } }. A command naming an apm-flow command answers { apm: entry } instead.
export function classify(req, ctx = {}) {
  if (req.kind === "read") return readable(req.path ?? ".", ctx) ? { cap: "read" } : null;
  if (req.kind === "edit") {
    if (!req.path) return null;
    const file = path.resolve(ctx.worktree || "/", req.path);
    if (inside(file, ctx.worktree)) return { cap: "write" };
    if (inside(file, ctx.repo)) return { cap: "primary" };
    return null;
  }
  if (req.kind !== "command") return null;
  const cmd = req.command;
  if (COMPOSED.test(cmd)) return null;
  const apm = apmFlowCommand(cmd);
  if (apm) return { apm: lookup(apm[0], apm[1]), name: apm.filter(Boolean).join(" ") };
  for (const key of ["test", "setup"]) {
    const c = ctx.commands?.[key];
    if (c && (cmd === c || cmd.startsWith(`${c} `))) return { cap: "test" };
  }
  for (const [re, cap] of CLASSIFIERS) {
    if (!re.test(cmd)) continue;
    const c = cap === "gh-api" ? ghApiCap(cmd) : cap;
    if (c === "gh-read" && GH_TEMPLATE.test(cmd)) return null;
    if (c === "read" && (READ_UNSAFE.test(cmd) || !pathWords(cmd).every((w) => readable(w, ctx)))) return null;
    return { cap: c };
  }
  return null;
}

// Whether a grant covers the request (grants are command globs; an edit or read is matched as "<Tool> <path>"). A glob's
// `*` would span `&&`, `;`, `|` and `$(`, so a command that joins or hides commands is covered only by a grant for
// exactly that command line.
export const covers = (grant, { role, provider }, req) => {
  if (grant.provider && provider && grant.provider !== provider) return false;
  if (req.kind === "command" && COMPOSED.test(req.command)) return (grant.role === "*" || grant.role === role) && grant.pattern === req.command;
  return grantCovers(grant, role, req.subject);
};

// The decision. run: { role, provider }; policy: { policy, caps }; grants: permissions.yml entries; request: a Paseo
// AgentPermissionRequest. Returns { decision, rule, cap, grant, subject, response } where response is the Paseo answer
// for approve and deny (null for pending).
// The request's own action for a behavior, when it lists actions (ACP): once, never "always" (grants are APM's).
const actionFor = (request, behavior) => {
  const a = (request?.actions || []).find((x) => x.behavior === behavior && !/always/i.test(x.id));
  return a ? { selectedActionId: a.id } : {};
};

export function decide({ run, policy, grants = [], request, ctx = {} }) {
  const req = normalize(request);
  const out = (decision, rule, extra = {}) => ({
    decision, rule, subject: req.subject, cap: null, grant: null, ...extra,
    response: decision === "approve" ? { behavior: "allow", ...actionFor(request, "allow") } : decision === "deny" ? { behavior: "deny", ...actionFor(request, "deny"), message: `APM denied this for the ${run.role} (rule ${rule}). Say so in your report instead of working around it.` } : null,
  });
  const grant = req.kind === "other" ? null : grants.find((g) => covers(g, run, req));
  if (grant) return out("approve", `grant:${grant.id}`, { grant: grant.id });
  const c = classify(req, ctx);
  if (!c) return out("pending", "unknown");
  if ("apm" in c) {
    if (!c.apm) return out("pending", "unknown");
    if (allows(c.apm, run.role)) return out("approve", `manifest:${c.apm.key}`);
    return out("deny", `manifest:${c.apm.key}`);
  }
  if (policy.caps.includes(c.cap)) return out("approve", `policy:${policy.policy}/${c.cap}`, { cap: c.cap });
  if (FORBIDDEN_UNLESS_GRANTED.includes(c.cap)) return out("deny", `policy:${policy.policy}/no-${c.cap}`, { cap: c.cap });
  return out("pending", `policy:${policy.policy}/no-${c.cap}`, { cap: c.cap });
}

// The grant pattern "Always allow" proposes for a request: the command's first two words and a wildcard (`npm view *`)
// only for a command the broker cannot classify whose second word is a sub-command; any other command (one with an
// option or path as its second word, one that joins commands, one with a known capability such as `git push`) and
// an edit or read record their exact subject. The maintainer may pass another pattern.
export function patternFor(request) {
  const req = normalize(request);
  if (req.kind !== "command") return req.subject;
  if (COMPOSED.test(req.command)) return req.command;
  const words = req.command.split(/\s+/);
  if (words.length <= 2 || !/^[a-z][\w-]*$/.test(words[1]) || apmFlowCommand(req.command) || CLASSIFIERS.some(([re]) => re.test(req.command))) return req.command;
  return `${words.slice(0, 2).join(" ")} *`;
}
