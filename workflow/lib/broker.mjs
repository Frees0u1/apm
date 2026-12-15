// The permission broker's decision (spec: workflow/spec/permissions.md). A pure
// function: given the run's role policy, the grants in permissions.yml and one Paseo permission request, it answers
//   approve  inside the policy, or a grant covers it
//   deny     clearly forbidden for the role (a capability in FORBIDDEN_UNLESS_GRANTED, or an apm-flow command the
//            manifest does not give the role), with the rule's name
//   pending  anything else: left for the maintainer to allow once or always
// The engine's hook (engine/permissions.mjs) applies it; nothing here reads files or talks to Paseo.
import path from "node:path";
import { npmRunScript } from "./broker-npm.mjs";
import { grantCovers } from "./config/store.mjs";
import { allows, lookup } from "./manifest.mjs";
import { fileReads, fileWrites, parseCommand, simples, stripGitGlobals } from "./parse-cmd.mjs";
import { sedPrint as sedPrintOf } from "./broker-sed.mjs";
import { dotGlob, expandLoop, inDoubleQuotes, inside } from "./shell-loop.mjs";

export { expandLoop };
import { FORBIDDEN_UNLESS_GRANTED } from "./policy.mjs";
import { OPTION_ROLES } from "./report.mjs";
import { providerFor, toolsFor } from "./providers/index.mjs";
import { DENY_HINTS, HARMLESS_EDITOR, KIT_RULES, PROGRAM_ENV, UNREADABLE_COMMAND, firstRule, invariant, optionCommands, runs, withoutWrappers } from "./rules.mjs";

// Whether a grant or "Always allow" may use a glob for this line: only a plain one-command line, never one that
// joins or hides commands.
const isPlain = (cmd) => {
  const t = parseCommand(cmd);
  return !!t && t.kind === "simple" && !t.hasSubstitution && !t.redirects.length;
};

// Commands by capability, matched on the whole command line (first words). `find` is not here: -delete and -exec make
// it a write or an execution.
// A nested provider CLI (an in-session agent spawn) in command position, with or without a package runner
// (`npx`, `bunx`, `pnpm dlx`, `yarn dlx`, each with flags such as `-y`) or a path.
const SPAWN_AGENT = /^(?:(?:npx|bunx|pnpm\s+dlx|yarn\s+dlx)(?:\s+-[^\s]+(?:\s+[^\s]+)?)*\s+)?(?:\S*\/)?(claude|codex|agy|antigravity|opencode|gemini|codebuddy|muse)(?:\s|$)/;
// The same names anywhere in a line the parser could not read (a substitution, an unknown wrapper): only used there,
// so a read command searching for the word is not mistaken for a spawn.
const SPAWN_AGENT_TEXT = /(?:^|[\s;&|(`!])(?:\S*\/)?(claude|codex|agy|antigravity|opencode|gemini|codebuddy|muse)(?=$|[\s);&|`])/;

// Programs that never run their quoted arguments as commands. Any other program (tmux, screen, watch, a shell) may,
// so a line with one is scanned raw, and so is a multi-line or unparsed line (a `#` comment or a heredoc body can
// hide a quote from the scan below).
const DATA_PROGRAMS = new Set(["sed", "git", "gh", "echo", "printf"]);

function spawnText(line, units) {
  // A unit that runs a command the broker cannot read (`gh alias set x -` takes it from stdin) makes any quoted text of the line code.
  const data = !line.includes("\n") && !units.some((u) => u.rawScan) && units.every((u) => u.kind === "command" && !u.unparsed && DATA_PROGRAMS.has(u.words[0]));
  // The raw scan reads quote characters as spaces, so a name right after a quote (`watch "claude ..."`) still matches.
  return SPAWN_AGENT_TEXT.test(data ? unquoted(line) : line.replace(/['"]/g, " ")) || SPAWN_IN_CODE.test(line);
}

// The line without quoted text, which is data (a sed replacement, a commit message), not a command word: single-quoted
// text goes, and double-quoted text keeps only its `$(..)` and backtick parts, which run. An unterminated quote is kept.
function unquoted(line) {
  let out = "";
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (c === "\\") { out += line.slice(i, i + 2); i += 2; continue; }
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) { out += line.slice(i); break; }
      out += " "; i = end + 1; continue;
    }
    if (c !== '"') { out += c; i++; continue; }
    let j = i + 1;
    let kept = "";
    while (j < line.length && line[j] !== '"') {
      if (line[j] === "\\") { j += 2; continue; }
      if (line.startsWith("$(", j)) {
        let depth = 0;
        const from = j;
        for (; j < line.length; j++) {
          if (line[j] === "(") depth++;
          else if (line[j] === ")" && --depth === 0) { j++; break; }
        }
        kept += ` ${line.slice(from, j)} `;
      } else if (line[j] === "`") {
        const end = line.indexOf("`", j + 1);
        const stop = end < 0 ? line.length : end + 1;
        kept += ` ${line.slice(j, stop)} `;
        j = stop;
      } else j++;
    }
    if (j >= line.length) { out += line.slice(i); break; }
    out += ` ${kept} `; i = j + 1;
  }
  return out;
}
const CLASSIFIERS = [
  [/^git (status|diff|log|show|rev-parse|merge-base|ls-files|ls-tree|ls-remote|diff-tree|blame|describe|cat-file|grep|rev-list|for-each-ref|name-rev|shortlog)\b/, "read"],
  // reflog reads unless it expires or deletes; branch, tag and worktree only in their listing forms.
  [/^git reflog( (show|--date=\S+|--oneline|-\d+|-n \d+|HEAD|\S+\/\S+))*$/, "read"],
  [/^git branch( (-a|-r|-v|-vv|--list|--show-current|--all|--remotes|--verbose|--contains \S+|--merged( \S+)?))*$/, "read"],
  [/^git tag( (-l|--list|-n\d*|--sort=\S+|\S+\*))*$/, "read"],
  [/^git worktree list\b/, "read"],
  // Image size and format of a screenshot (`sips -g pixelWidth file.png`); the editing flags (-s, -c, -z, --out) are not here.
  [/^sips( -g \S+)+( \S+)+$/, "read"],
  // Read forms only: `git remote add|remove|set-url` and a `git config` that sets a value stay unclassified.
  [/^git remote( -v| --verbose| show\b| get-url\b|$)/, "read"],
  [/^git config (--get|--get-all|--get-regexp|--list|-l)\b/, "read"],
  // One ref reads it; a second argument would set it.
  [/^git symbolic-ref( (-q|--quiet|--short))* \S+$/, "read"],
  [/^git push\b/, "push"],
  [/^git (add|commit|fetch|pull|merge|rebase|cherry-pick|stash|checkout|switch|reset|restore|rm|mv|branch|worktree|tag)\b/, "git"],
  [/^gh (pr|issue) (view|list|diff|checks|status)\b/, "gh-read"],
  [/^gh (run (view|list)|repo view)\b/, "gh-read"],
  [/^gh api\b/, "gh-api"],
  [/^gh (pr (create|edit|comment|ready|close|reopen)|issue (create|edit|comment|close|reopen)|run rerun|label)\b/, "gh-write"],
  [/^(npm (install|i) (-g|--global)|pnpm add -g|yarn global add|brew install|pip3? install)\b/, "install"],
  [/^paseo plugin\b/, "paseo-plugin"],
  [SPAWN_AGENT, "spawn-agent"],
  // A test runner pointed at files (the worktree's own): `node --test test/x.mjs`, never `node -e`.
  [/^node( --[\w-]+(=\S+)?| --import \S+)* --test( \S+)+$/, "test"],
  [/^(npx vitest run|pytest|cargo test|go test)\b/, "test"],
  [/^(cat|head|tail|wc|ls|pwd|grep|rg|stat|file|diff|sort|cut|tr|echo|basename|dirname|which|true)\b/, "read"],
  // `cd` to a readable directory (the paths check below), and npm's read-only questions about the installed packages (`npm view` reaches the network and stays a question).
  [/^cd( |$)/, "read"],
  [/^npm (ls|list|explain|why)\b/, "read"],
];
// A configured verification command (config `verification`): the command alone, or `--` and `--flag [plain words]`
// (`--open Open details`), each word relative: none starts with `/` or `-` or holds `..`, so `--out /etc` and
// `--out ../x` stay questions.
const verificationRe = (command) => new RegExp(`^${command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?: --(?: --[a-z]+(?: (?![\\w,./-]*\\.\\.)[\\w,.][\\w,./-]*)*)*)?$`);
// A line that joins commands (`&&`, `||`, `;`, `|`), hides one (`$(..)`, backticks) or writes a file is judged part by
// part (parse-cmd.mjs); quotes protect an operator, so `rg "a|b"` is one command.
// What the verifier does to pin the PR head before reading its diff.
const GIT_PIN = /^git (fetch origin( \S+)?|(checkout|switch) --detach \S+)$/;

// `gh api` is a read only without a method other than GET and without fields or input (also written attached:
// `-fbody=x`, `-Fx=@file`).
const ghApiCap = (cmd) => (/\s(-X|--method)\s*(?!GET\b)\S+|\s(-[fF]\S*|--field\b|--raw-field\b|--input\b)/.test(cmd) ? "gh-write" : "gh-read");
// --web opens a browser, and a gh output template (-q/--jq, -t/--template) that names the environment can print GH_TOKEN:
// such a read is not classified. A template that does not mention env (`-q '.default_branch'`) is a read.
const GH_WEB = /\s(-w\S*|--web\b)/;
const GH_TEMPLATE = /\s(-[qt]\S*|--jq\b|--template\b)/;
const GH_ENV = /\benv\b|\$ENV|getenv/i;
// sort writes with -o / --output.
const SORT_WRITE = /^sort\b.*\s-o\S*|^file\b.*\s(?:-[A-Za-z]*f\b|--files-from)/;
// Read commands that write or run something: git's --output / --no-index (reads any file), rg --pre (runs a program).
const READ_UNSAFE = /\s(--output\b|--files0-from\b|--files-from\b|--no-index\b|--pre\b|--pre-glob\b|--ext-diff\b|--textconv\b)/;

// Whether a word (quotes removed) holds something the shell expands: a backtick, or a `$` before a name, a digit, a
// special parameter, `{` or `(`. A `$` before anything else stays literal (`grep "^$"`, `sed 's/x$//'`).
const EXPANDS = /`|\$[A-Za-z_0-9{(@*#?!$-]/;
// Pure arithmetic `$((l-6))` expands to a number and runs nothing: it counts as the plain word `0`.
const ARITH = /\$\(\([\w\s+\-*/%()<>=!&|^~?:,]*\)\)/g;
const expands = (w) => EXPANDS.test(w.replace(ARITH, "0"));


// `apm-flow <cmd> [<sub>]` (also `node bin/apm-flow.mjs`, `npx apm-flow`): [cmd, sub] or null.
export function apmFlowCommand(cmd) {
  const m = /^(?:npx\s+)?(?:apm-flow|node\s+(?:\S*\/)?bin\/apm-flow\.mjs)(?:\s+(\S+))?(?:\s+([a-z][\w-]*))?/.exec(cmd);
  return m ? [m[1] || "help", m[2] || null] : null;
}

// Whether every path a read names lies in the run's worktree, the repository, the APM state or the kit the agent
// follows (ctx.worktree, ctx.repo, ctx.state, ctx.kit: its provider's skills and agents directories, the apm-flow package). Relative paths are taken from the worktree (the run's working directory); a path the shell would
// expand ($VAR, ~) is never inside.
// The run's own Claude project directory (~/.claude/projects/<worktree path with / and . as ->): its tool-results files
// hold the output of its own earlier tool calls, which the agent may read again.
export const ownProjectDir = (ctx) => (ctx.worktree && ctx.home ? path.join(ctx.home, ".claude", "projects", ctx.worktree.replace(/[/.]/g, "-")) : null);
// ctx.readOnly: directories a read may name but a script may not run from, a path may not be loaded from (NODE_PATH) and
// that may hold symlinks to anywhere (the global npm root): a path there must have no `..` and, by ctx.realpath (the
// caller's disk check; without it nothing there is readable), must resolve to a file inside the same directory.
// ctx.worktrees (the overseer's recorded run worktrees) are checked the same way: another agent's worktree may hold a symlink to a credential.
const readableIn = (file, p, ctx) => [...(ctx.readOnly || []), ...(ctx.worktrees || [])].some((d) => {
  if (!inside(file, d) || !ctx.realpath || p.split("/").includes("..")) return false;
  const real = ctx.realpath(file);
  const root = ctx.realpath(d);
  return !!real && !!root && inside(real, root);
});
const readable = (p, ctx, { readOnly = true } = {}) => {
  const own = ownProjectDir(ctx);
  // The maintainer's `permissions.readable` directories are read-only like ctx.readOnly: a NODE_PATH may not load from them.
  // The state directory is also readable by its real path (engine.dir may be a symlink).
  const dirs = [ctx.worktree, ctx.repo, ctx.state, ctx.state && ctx.realpath?.(ctx.state), own, ...(ctx.kit || []), ...(readOnly ? (ctx.readable || []).flatMap((r) => r.dirs) : [])].filter(Boolean);
  if (!dirs.length && !(readOnly && (ctx.readOnly?.length || ctx.worktrees?.length))) return false;
  if (expands(p)) return false;
  // `~` and `~/x` are the home directory (ctx.home), as the shell expands them; `~user` is not.
  const raw = p;
  if (p.startsWith("~")) {
    if (!ctx.home || !(p === "~" || p.startsWith("~/"))) return false;
    p = path.join(ctx.home, p.slice(1));
  }
  const file = path.resolve(ctx.worktree || ctx.repo || ctx.state, p);
  return dirs.some((d) => inside(file, d)) || (readOnly && readableIn(file, raw, ctx));
};
// The `permissions.readable` entry that makes `p` readable, or null (for `permissions explain`).
export const readableEntry = (p, ctx) => {
  if (!ctx.readable?.length || expands(p)) return null;
  if (p.startsWith("~")) {
    if (!ctx.home || !(p === "~" || p.startsWith("~/"))) return null;
    p = path.join(ctx.home, p.slice(1));
  }
  const file = path.resolve(ctx.worktree || ctx.repo || ctx.state || "/", p);
  return ctx.readable.find((r) => r.dirs.some((d) => inside(file, d)))?.entry ?? null;
};
export { pathWords };
// The arguments of a read command that may be paths: every word but the command itself, quotes removed; an option
// that carries a value (`--file=x`, `-f/etc/x`) contributes that value.
const TEXT_ONLY = /^(echo|printf|true|which|basename|dirname)\b/;
// The pattern of a search (`grep -nE "<re>" paths`, `rg`, `git grep`) is text, not a path: the first word that is not an
// option, or the value of -e.
const searchPattern = (words) => {
  const i = /^(grep|rg|sed)$/.test(words[0]) ? 1 : words[0] === "git" && words[1] === "grep" ? 2 : -1;
  if (i < 0) return -1;
  // sed's script is text, but `-f` makes the next word a file to read.
  if (words[0] === "sed" && words.some((w) => /^-[A-Za-z]*f|^--file/.test(w))) return -1;
  for (let j = i; j < words.length; j++) {
    if (words[j] === "--") return j + 1 < words.length ? j + 1 : -1;
    if (words[j] === "-e" || words[j] === "--regexp") return j + 1;
    if (!words[j].startsWith("-")) return j;
  }
  return -1;
};
const pathWords = (cmd, words = null) => {
  if (TEXT_ONLY.test(cmd)) return [];
  const all = words || cmd.split(/\s+/);
  const skip = searchPattern(all);
  return all
    .slice(1)
    .filter((_, k) => k + 1 !== skip)
    .map((w) => w.replace(/["']/g, ""))
    .map((w) => (!w.startsWith("-") ? w : w.includes("=") ? w.slice(w.indexOf("=") + 1) : /[/~$.]/.test(w) ? w.replace(/^-+[A-Za-z]*/, "") : ""))
    .filter(Boolean);
};

// What a request asks for: { kind: "command" | "edit" | "read" | "other", subject, command?, path? }. provider: the run's
// provider id; its adapter names the tools it sends (providers/). A provider with no list of its own (opencode, muse, one
// that exists only in a profile, none) is read by the union of every adapter's names.
export function normalize(request = {}, provider = null) {
  const tools = toolsFor(provider);
  const tool = String(request.name || "");
  const input = request.input || {};
  if (request.kind && request.kind !== "tool") return { kind: "other", subject: `${request.kind}: ${request.title || tool}` };
  // ACP providers (CodeBuddy) send no input: the tool call is in Paseo's `detail` (name `execute`, detail shell, read,
  // edit or write).
  const detail = request.detail || {};
  const rawCommand = input.command ?? input.CommandLine;
  const rawFile = input.file_path ?? input.path ?? input.notebook_path ?? input.Path ?? input.TargetFile ?? input.AbsolutePath ?? input.DirectoryPath ?? input.SearchPath ?? input.SearchDirectory ?? null;
  if (detail.type === "shell" && typeof detail.command === "string" && rawCommand == null) return { kind: "command", command: detail.command.trim(), subject: detail.command.trim() };
  if (["read", "edit", "write"].includes(detail.type) && detail.filePath && !rawFile) {
    const kind = detail.type === "read" ? "read" : "edit";
    return { kind, path: detail.filePath, subject: `${kind === "read" ? "Read" : "Edit"} ${detail.filePath}` };
  }
  const command = typeof rawCommand === "string" ? rawCommand : Array.isArray(rawCommand) ? rawCommand.join(" ") : null;
  if (command != null && (tools.shell.includes(tool) || !tools.edit.includes(tool))) return { kind: "command", command: command.trim(), subject: command.trim() };
  const file = rawFile;
  if (tools.edit.includes(tool)) return { kind: "edit", path: file, subject: `${tool} ${file ?? ""}`.trim() };
  if (tools.read.includes(tool)) return { kind: "read", path: file, subject: `${tool} ${file ?? input.pattern ?? ""}`.trim() };
  const url = input.url ?? input.Url ?? null;
  const query = input.query ?? input.Query ?? null;
  if (tools.fetch.includes(tool)) return { kind: "fetch", url, query, subject: `${tool} ${url ?? query ?? ""}`.trim() };
  if (detail.type === "sub_agent") return { kind: "sub_agent", subAgentType: input.subagent_type ?? input.type ?? detail.subAgentType ?? null, subject: `${tool} ${input.subagent_type ?? input.description ?? detail.subAgentType ?? ""}`.trim() };
  if (tools.subagent.includes(tool)) return { kind: "sub_agent", subAgentType: input.subagent_type ?? input.type ?? null, subject: `${tool} ${input.subagent_type ?? input.description ?? ""}`.trim() };
  const mcp = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(tool) || /^mcp_([a-z0-9-]+)_(.+)$/i.exec(tool);
  if (mcp) return { kind: "mcp", server: mcp[1], tool: mcp[2], input, subject: `mcp ${mcp[1]}/${mcp[2]}` };
  return { kind: "other", subject: `${tool}${request.title ? `: ${request.title}` : ""}` };
}

// The capability a normalized request needs, or null when the broker cannot tell. ctx: { worktree, repo, checks (config `checks`), verification (config `verification`), commands:
// { test, setup } }. A command naming an apm-flow command answers { apm: entry } instead.
const FILE_READ_SUBJECT = /^(?:Read|NotebookRead|read_file|view_file)(?: |$)/;
const readTarget = (req) => (req.path ?? (FILE_READ_SUBJECT.test(req.subject || "") ? null : "."));

export function classify(req, ctx = {}) {
  if (req.kind === "read") {
    const p = readTarget(req);
    return p != null && readable(p, ctx) ? { cap: "read" } : null;
  }
  if (req.kind === "edit") {
    if (!req.path) return null;
    const file = path.resolve(ctx.worktree || "/", req.path);
    if (inside(file, ctx.worktree)) return { cap: "write" };
    if (inside(file, ctx.repo)) return { cap: "primary" };
    return null;
  }
  if (req.kind !== "command") return null;
  const prep = prepare(req.command, ctx);
  if (!prep) return null;
  if (prep.tree.kind !== "simple") {
    // Every part is judged as its own command; the line is as strict as its strictest part (decide combines them).
    return { parts: [...prep.parts, ...prep.extras].map((p) => classifyPart(p, ctx) || { unknown: true }) };
  }
  return classifyPart(prep.parts[0], ctx);
}

// Command substitutions. `$(..)` whose inner commands all run only reads no longer hides the command around it: each
// inner command is a unit of its own (so Tier 0, the deny rules and spawn detection see it), and the outer part is judged
// with the substitution replaced by what it stands for. A value the broker can place in the worktree (`ls` without -a
// over worktree paths, then head/tail/sort/grep on stdin; basename or dirname of a worktree path) is replaced by that
// path, and an assignment `B=$(..)` of one lets later parts of the line use `$B`. Any other read is opaque: its marker
// stays in the word, which still expands, so it is never taken for a path. A substitution with any other inner command
// (a write, a network read, a spawn, text the parser cannot read) leaves the part as it was: unsafe.
const MARK = /\$\((\d+)\)/g;
const isReadPart = (p, ctx) => {
  const c = classifyPart(p, ctx);
  return !!c && c.cap === "read" && !c.redirect && !/^(?:cd|pushd|popd)$/.test(p.words[0] ?? "");
};
// A read or a gh read (no redirect, not cd): what a substitution may run to settle an `echo` word or an assignment value.
// Each inner command is still judged on its own as a unit, so a role without `gh-read` is not settled by this.
const isReadOrGhPart = (p, ctx) => {
  const c = classifyPart(p, ctx);
  return !!c && (c.cap === "read" || c.cap === "gh-read") && !c.redirect && !/^(?:cd|pushd|popd)$/.test(p.words[0] ?? "");
};
const optionless = (words, re) => words.every((w) => re.test(w));
// A glob component that starts with `.` can match `..` (bash before 5.2: `.?`, `.*`).
const treePath = (w, ctx) => inTree(w, ctx) && !w.split("/").includes("..") && !dotGlob(w);
// The programs a substituted worktree path may be an argument of (it is taken as a path, never as a branch, a ref or an
// API route); `git`, `gh` and the like keep a substitution unsafe.
const PATH_PROGRAM = /^(?:echo|printf|cat|head|tail|wc|ls|grep|rg|stat|file|diff|sort|cut|sed|basename|dirname|cp|mv|mkdir|rm|node|python3?|touch)$/;
const takesPaths = (p) => PATH_PROGRAM.test(path.basename(p.words[0] ?? ""));
const REF = /\$\{(\w+)\}|\$(\w+)(?![A-Za-z0-9_])/g;
const PROC_ITEM = "proc-sub";
// What an all-read substitution stands for: { path } or {} (opaque).
function subValue(inner, ctx) {
  const [first] = inner.parts;
  const args = (first?.words ?? []).slice(1);
  const plain = args.filter((w) => !w.startsWith("-"));
  if (inner.extras.length || !first || first.redirects.length) return {};
  if (inner.tree.kind === "simple" && /^(?:basename|dirname)$/.test(first.words[0]) && !args.some((w) => w.startsWith("-"))) {
    const base = first.words[0] === "basename";
    if (plain.length < 1 || plain.length > (base ? 2 : 1) || !treePath(plain[0], ctx) || (plain[1] != null && (plain[1].includes("/") || expands(plain[1])))) return {};
    return { path: base ? path.basename(plain[0], plain[1]) : path.dirname(plain[0]) };
  }
  if (inner.tree.kind === "list" || (inner.tree.kind === "pipeline" && inner.tree.ops.some((o) => o !== "|"))) return {};
  // Only `ls -d` prints the path words themselves (without it the names are relative to the listed directory), and only
  // options that keep each line the path alone: -l, -n, -o, -g print `name -> target` for a symlink.
  const opts = args.filter((w) => w.startsWith("-"));
  if (first.words[0] !== "ls" || !plain.length || !opts.some((w) => w.includes("d")) || !optionless(opts, /^-[dtr1Scu]+$/) || !plain.every((w) => treePath(w, ctx))) return {};
  // The only filter: `head -1`, whose line starts at the start of a listed path (`tail` or `grep` can pick the end of a
  // file name that holds a newline).
  const rest = inner.parts.slice(1);
  if (rest.length > 1 || (rest.length === 1 && !(rest[0].words[0] === "head" && !rest[0].redirects.length && /^(?:-1|-n 1)$/.test(rest[0].words.slice(1).join(" "))))) return {};
  return { path: plain[0] };
}

// A part with its substitutions and known variables resolved. extras collects the inner commands; scope the variables
// holding a worktree path.
function resolve(part, ctx, scope, extras, depth, vars, free) {
  let p = part;
  if (part.subs.length) {
    const values = part.subs.map(({ text, proc }) => {
      const inner = depth < 3 ? prepare(text, ctx, scope, depth + 1) : null;
      if (!inner) { extras.push({ kind: "simple", words: text.split(/\s+/), env: [], redirects: [], hasSubstitution: true, hasBrace: false, subs: [], subsReadable: false, qrefs: {} }); return null; }
      extras.push(...inner.parts, ...inner.extras);
      const all = [...inner.parts, ...inner.extras];
      // A `<(..)` stands for a file in the worktree whatever it runs: the outer command reads a file there. Every inner
      // command is a unit of its own (extras), so a write, a network call or an outside path in it is judged as such.
      if (proc) return ctx.worktree ? { path: path.join(ctx.worktree, PROC_ITEM) } : null;
      if (all.every((x) => isReadPart(x, ctx))) return subValue(inner, ctx);
      // With gh reads inside: an opaque value, never a path (subValue is not asked), so it settles only an echo word or an assignment value.
      return all.every((x) => isReadOrGhPart(x, ctx)) ? {} : null;
    });
    const at = (n) => part.subs.findIndex((x) => x.n === Number(n));
    // A part that stays unsafe shows the substitution's text again, as the shell line wrote it.
    const text = (s) => s.replace(MARK, (m, n) => `${part.subs[at(n)]?.proc ? "<" : "$"}(${part.subs[at(n)]?.text ?? ""})`);
    // The part is settled by what the substitutions stand for only when that is safe in the place they stand: in an
    // assignment value (never word-split) any read; in a word of `echo`/`printf` (text only) any read; in a word of a
    // program that takes paths, a worktree path inside double quotes (unquoted, the output is split into words).
    const inWords = new Set(part.words.flatMap((w) => [...w.matchAll(MARK)].map((m) => at(m[1]))));
    const textOnly = /^(?:echo|printf)$/.test(part.words[0] ?? "");
    const safe = part.subsReadable && part.subs.every((sub, i) => values[i] && (!inWords.has(i) || textOnly || (takesPaths(part) && values[i].path && (sub.quoted || (sub.proc && !/^(?:node|python3?)$/.test(path.basename(part.words[0])))))));
    if (safe) {
      const fill = (s) => s.replace(MARK, (m, n) => values[at(n)]?.path ?? m);
      p = { ...part, hasSubstitution: false, words: part.words.map(fill), env: part.env.map((e) => ({ ...e, value: fill(e.value) })) };
    } else p ={ ...part, words: part.words.map(text), env: part.env.map((e) => ({ ...e, value: text(e.value) })) };
  }
  if (!p.hasSubstitution && !part.subs.length && !scope.size) return p;
  if (vars && scope.size) {
    // A variable stands for its path in an assignment value, and in a word only when the program takes paths and every
    // reference to it in the part is inside double quotes (unquoted, the value is split into words and globbed).
    const seen = {};
    for (const w of p.words.slice(1)) for (const m of w.matchAll(REF)) seen[m[1] ?? m[2]] = (seen[m[1] ?? m[2]] ?? 0) + 1;
    const inWord = (m, a, b) => ((takesPaths(p) && seen[a ?? b] === (part.qrefs[a ?? b] ?? 0)) ? scope.get(a ?? b) ?? m : m);
    p = { ...p, words: p.words.map((w, i) => (i ? w.replace(REF, inWord) : w)), env: p.env.map((e) => ({ ...e, value: e.value.replace(REF, (m, a, b) => scope.get(a ?? b) ?? m) })) };
  }
  if (!p.words.length && p.env.length && part.subs.length && !p.hasSubstitution && !p.redirects.length && p.env.every((e) => !expands(e.value.replace(MARK, "")))) p = { ...p, assignOnly: true };
  if (vars) {
    for (const e of p.env) {
      if (p.assignOnly && part.subs.length && !/[\s"'`$]/.test(e.value) && e.value && free(e.name)) scope.set(e.name, e.value);
      else scope.delete(e.name);
    }
  }
  return p;
}

// `<producer> | xargs [-I{}] sh -c '<script>' [name]`. The producer lists worktree paths only (`git ls-files`, `ls`,
// `grep -l`, `rg -l`, `rg --files`, every path word in the worktree); the script is a single-quoted word whose placeholder
// (the -I string, else `$1`/`$@` inside double quotes) stands for one such path. Returns the commands the script runs, written
// out with a worktree path for the placeholder, or null for any other form (the line then keeps today's decision). The
// caller needs every returned part to be a read; the xargs stage itself is a local command for a writer only, because the
// file names it substitutes become script text.
const XARGS_ITEM = "xargs-item";
const LISTS_PATHS = /^(?:grep|rg)$/;
function listsTreePaths(p, ctx) {
  if (!isReadPart(p, ctx) || p.hasSubstitution || p.env.length || p.redirects.length) return false;
  const git = stripGitGlobals(p.words);
  if (!git || git.dir) return false;
  const w = git.words;
  const opts = w.slice(1).filter((x) => x.startsWith("-"));
  const lists = (w[0] === "git" && w[1] === "ls-files") ||
    (w[0] === "ls" && optionless(opts, /^-[1AdrtSU]+$/)) ||
    (LISTS_PATHS.test(w[0]) && opts.some((x) => /^-[A-Za-z]*l[A-Za-z]*$/.test(x) || x === "--files-with-matches" || (w[0] === "rg" && x === "--files")));
  return lists && pathWords(w.join(" "), w).every((x) => treePath(x, ctx));
}
function xargsScript(top, ctx, depth) {
  if (depth >= 3 || top.length !== 2) return null;
  const [producer, x] = top;
  if (x.words[0] !== "xargs" || x.env.length || x.redirects.length || x.hasSubstitution || x.hasBrace || x.subs.length) return null;
  if (!listsTreePaths(producer, ctx)) return null;
  let repl = null;
  let i = 1;
  for (; i < x.words.length; i++) {
    const w = x.words[i];
    if (w === "-I" && x.words[i + 1] != null) repl = x.words[++i];
    else if (/^-I./.test(w)) repl = w.slice(2);
    else if (w === "--replace") repl = "{}";
    else if (w.startsWith("--replace=")) repl = w.slice(10);
    else if (w === "-r" || w === "--no-run-if-empty") continue;
    else break;
  }
  const [shell, dashC, script, ...rest] = x.words.slice(i);
  if (!/^(?:sh|bash)$/.test(shell ?? "") || dashC !== "-c" || script == null) return null;
  // The script must be one single-quoted word, nothing unquoted next to it: a double-quoted one is expanded by the shell
  // before xargs runs it, and an unquoted part (`'cat '*`) is globbed into file names.
  if (!x.single?.[i + 2]) return null;
  let text;
  if (repl != null) {
    if (!/^[^\s'"$`\\]+$/.test(repl) || rest.length) return null;
    text = script.split(repl).join(XARGS_ITEM);
  } else {
    // `sh -c '<script>' name`: the paths arrive as $1…, so every reference must sit in double quotes.
    if (rest.length !== 1 || !/^[\w.-]+$/.test(rest[0])) return null;
    const ref = /\$(?:\{[1-9@*]\}|[1-9@*])/g;
    if ([...script.matchAll(ref)].some((m) => !inDoubleQuotes(script, m.index))) return null;
    text = script.replace(ref, XARGS_ITEM);
  }
  const inner = prepare(text, ctx, new Map(), depth + 1);
  if (!inner) return null;
  const all = [...inner.parts, ...inner.extras];
  return all.length && all.every((p) => isReadPart(p, ctx)) ? all : null;
}

// The parts of a command line (a loop written out, substitutions resolved) and, in `extras`, the inner commands of its
// substitutions; null when the line cannot be read.
function prepare(command, ctx, scope = new Map(), depth = 0) {
  const tree = parseCommand(expandLoop(command, ctx, { readable: (p) => readable(p, ctx) }) ?? command);
  if (!tree) return null;
  const own = new Map(scope);
  const extras = [];
  const top = simples(tree);
  // A substitution as the program (`$(which apm-flow) grant`, `$(echo rm) -rf x`) is never settled by what it prints: the
  // line stays one unparsed unit, read whole by Tier 0.
  if (top.some((p) => (p.words[0] ?? "").includes("$("))) return null;
  // A `cd` changes what a relative path means: no variable carries a path across it.
  // A variable also travels only across `;`, `&&` and newlines: in a pipeline or after `&` the assignment may run in a
  // subshell and never set it in the shell that runs the later parts.
  const seq = tree.kind === "simple" || (tree.kind === "list" && tree.ops.every((o) => o === ";" || o === "&&" || o === "\n"));
  const vars = seq && !top.some((p) => /^(?:cd|pushd|popd)$/.test(p.words[0]));
  if (!vars) own.clear();
  // No part may name the variable other than as `$B` or `${B}`: `read B`, `mapfile B`, `B+=x`, `$((B=5))` assign it too.
  const free = (name) => !top.some((p) => [...p.words, ...p.env.map((e) => e.value)].some((w) => new RegExp(`\\b${name}\\b`).test(w.replace(REF, (m, a, b) => ((a ?? b) === name ? "" : m)))));
  const parts = top.map((p) => resolve(p, ctx, own, extras, depth, vars, free));
  // A pipeline into `xargs sh -c` whose script is all reads: its commands are judged as units, and the xargs stage is marked.
  const script = tree.kind === "pipeline" && tree.ops.length === 1 && tree.ops[0] === "|" ? xargsScript(top, ctx, depth) : null;
  if (script) {
    extras.push(...script);
    parts[1] = { ...parts[1], xargsOk: true };
  }
  return { tree, parts, extras };
}

// Variables that change how code is loaded or which program runs: a `NAME=value` in front of a command never keeps the
// command's own decision (PROGRAM_ENV names are judged apart: only a harmless editor passes).
const LOADER_ENV = new RegExp(`^(?:${[
  "PATH", "NODE_OPTIONS", "LD_.*", "DYLD_.*", "BASH_ENV", "ENV", "BASH_FUNC_.*", "IFS", "CDPATH", "PROMPT_COMMAND", "PS4", "HOME", "SHELL", "XDG_.*", "GNUPGHOME",
  "PYTHON.*", "PERL5.*", "PERLLIB", "RUBY.*", "GEM_.*", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "JAVA_HOME", "GOFLAGS", "GOTOOLCHAIN", "RUSTC_WRAPPER", "RUSTFLAGS",
  "RUSTC", "CARGO_.*", "RUSTUP_.*", "CC", "CXX", "CPP", "LD", "AR", "AS", "NM", "MAKE", "MAKEFLAGS", "MFLAGS", "CONFIG_SHELL", "ZDOTDIR",
  "LESSOPEN", "LESSCLOSE", "MANPAGER", "BROWSER", "OPENSSL_CONF", "NLSPATH", "LOCPATH", "RIPGREP_CONFIG_PATH", "GREP_OPTIONS",
  "NODE_REDIRECT_WARNINGS", "NODE_V8_COVERAGE", "NODE_COMPILE_CACHE",
  // The names the identity wrappers and the agent-session check read, and the gh and GitHub credentials and settings.
  "GIT_.*", "GH_.*", "GITHUB_.*", "APM_(?!KEEP_BUILD$).*", "PASEO_.*", "CLAUDE.*", "CODEX_.*", "ANTIGRAVITY_.*",
].join("|")})$|^npm_config_`, "i");
// `$PWD` is the worktree while no part of the line changes directory (ctx.staysPut, from unitsOf).
const withPwd = (v, ctx) => (ctx.staysPut && ctx.worktree ? v.replace(/\$\{PWD\}|\$PWD(?![A-Za-z0-9_])/g, ctx.worktree) : v);
// Whether a `NAME=value` in front of a command only sets data. A harmless editor (`GIT_EDITOR=true`) is data. NODE_PATH
// is data when every `:`-separated entry is a readable directory (not a read-only one: node loads code from it). Any
// other value may not expand, except `$PWD`, and a value that is a path (starts with `/` or `.`, has a `..` segment or a
// `~`) must lie in the worktree: a name the list does not know may still hold a program or an output file.
const dataEnv = (e, ctx) => {
  if (PROGRAM_ENV.test(e.name)) return HARMLESS_EDITOR.test(e.value.trim());
  if (LOADER_ENV.test(e.name)) return false;
  const value = withPwd(e.value, ctx);
  if (e.name === "NODE_PATH") return value.split(":").every((d) => d !== "" && readable(d, ctx, { readOnly: false }));
  if (expands(value)) return false;
  const pathLike = /^[/.]/.test(value) || value.includes("~") || value.split("/").includes("..");
  return !pathLike || value === "/dev/null" || (!!ctx.worktree && !value.includes("~") && inside(path.resolve(ctx.worktree, value), ctx.worktree));
};

// Whether a simple command of a parsed line hides or writes something the broker cannot see: a substitution, a brace
// expansion, a variable that changes how it runs, a file written or a file read from outside.
const unsafePart = (part, ctx, { treeWrites = false } = {}) =>
  part.hasSubstitution || part.hasBrace || (!part.assignOnly && part.env.some((e) => !dataEnv(e, ctx))) ||
  (treeWrites ? !writesIntoTree(part, ctx) : fileWrites(part).length > 0) || fileReads(part).some((r) => !readable(r.target, ctx));
// Whether a path (absolute, inside the worktree) lies in the worktree's `.git`. The first component is compared without
// case: the file systems macOS and Windows use by default treat `.GIT` as `.git`.
const inGitDir = (file, ctx) => path.relative(ctx.worktree, file).split(path.sep)[0].toLowerCase() === ".git";
// Whether every file the part writes (its redirects) lies in the run's worktree, outside its `.git`. After a `cd` out of
// the worktree (ctx.leaves) a relative target names another place.
const writesIntoTree = (part, ctx) => fileWrites(part).length === 0 || (!!ctx.worktree && !ctx.leaves && fileWrites(part).every((r) => inTree(r.target, ctx)));

// One simple command: its words as the shell runs them (git's safe global options removed) and what it is, or null.
// A read whose output goes to a file in the worktree (`gh pr view 1 --json body --jq .body > .apm/tmp/body.md`) is a
// write there; `redirect` lets a role without `write` wait for the maintainer as before instead of being denied.
// Whether a command string (the value of a git or gh option that runs a program) starts a provider CLI.
function spawnsAgent(cmd) {
  const tree = parseCommand(cmd);
  if (!tree) return SPAWN_AGENT_TEXT.test(cmd) || SPAWN_IN_CODE.test(cmd);
  return simples(tree).some((s) => runs(s.words).some((w) => SPAWN_AGENT.test(w.join(" ")))) || SPAWN_IN_CODE.test(cmd);
}

// A provider CLI asked only for its version or help: the bare provider name and exactly one such argument. A path
// (`./codex`) or a package runner (`npx codex`) is not this form: it may be any binary, or one that is downloaded.
const PROVIDER_NAME = /^(?:claude|codex|agy|antigravity|opencode|gemini|codebuddy|muse)$/;
// Option forms only: a bare `help` or `version` is a prompt or a directory for most of these CLIs (`claude help`, `opencode help`).
const PROVIDER_INFO_ARG = /^(?:--version|-V|--help|-h)$/;
const providerInfoQuery = (words) => words.length === 2 && PROVIDER_NAME.test(words[0]) && PROVIDER_INFO_ARG.test(words[1]);

function classifyPart(part, ctx) {
  // git and gh options that run a command (rebase --exec, alias '!…', core.editor, ...) are judged by that command: a
  // provider is a spawn-agent, anything else is unclassified, so no rule allows it.
  const opts = optionCommands(withoutWrappers(part.words), part.env);
  if (opts.length) return opts.some(spawnsAgent) ? { cap: "spawn-agent" } : null;
  // `codex --version` starts no agent: a read, as long as the part has nothing else (a redirect, a variable, a substitution, a brace).
  if (providerInfoQuery(part.words) && !part.env.length && !part.redirects.length && !part.hasSubstitution && !part.hasBrace) return { cap: "read" };
  // `B=$(<reads>)` runs only the reads inside it (prepare checked them): a read itself.
  if (part.assignOnly) return { cap: "read" };
  const writes = fileWrites(part).length > 0;
  if (unsafePart(part, ctx, { treeWrites: true })) return null;
  const git = stripGitGlobals(withoutWrappers(part.words));
  if (!git || (git.dir && !readable(git.dir, ctx))) return null;
  // `npm run` is judged only as the part's own command: a wrapper (`env npm_config_…=x npm run`, `env -C`, `xargs`) is dropped by withoutWrappers.
  const c = classifyWords(git.words.join(" "), git.words.length === part.words.length ? ctx : { ...ctx, npmScripts: null }, git.words, git.words.length === part.words.length ? part.single?.map((s, i) => s || !!part.plain?.[i]) ?? null : null);
  // git run on a repository outside the worktree (`-C <dir>`, or after a `cd` out of it) may only read there: a reset,
  // commit or push would change a directory the worktree's rules never covered (a `permissions.readable` entry).
  if (c && ["git", "push"].includes(c.cap) && (ctx.leaves || (git.dir && !(ctx.worktree && inTree(git.dir, ctx))))) return null;
  if (!writes) return c;
  return c && ["read", "gh-read"].includes(c.cap) ? { cap: "write", redirect: true } : null;
}

const sedPrint = (words) => sedPrintOf(words, (s) => expands(s.replace(ARITH, "0")));
// `[ … ]` and `test …` only compare text or look at a file: a read. A string operand may expand (`"$n" != 0`); the operand
// of a file test (`-f`, `-d`, …) is a path and must be readable. The file-comparing forms (-nt, -ot, -ef) are not here.
const FILE_TESTS = /^-[bcdefghLkpOGrsSuwxN]$/;
const TEST_TEXT_OPS = /^(?:!|-a|-o|-z|-n|=|==|!=|<|>|-eq|-ne|-lt|-le|-gt|-ge)$/;
function testRead(words, ctx) {
  const args = words[0] === "[" ? (words.at(-1) === "]" ? words.slice(1, -1) : null) : words.slice(1);
  if (!args) return null;
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    // `-a` and `-o` join two tests in the middle; first, or after `!`, `-a FILE` is a file test and `-o OPT` a shell-option test.
    const unary = i === 0 || args[i - 1] === "!";
    if (unary && w === "-o") return null;
    if (FILE_TESTS.test(w) || (unary && w === "-a")) {
      if (i + 1 >= args.length || !readable(args[++i], ctx)) return null;
    } else if (/^-(?:nt|ot|ef|[A-Za-z])$/.test(w) && !TEST_TEXT_OPS.test(w)) return null;
  }
  return { cap: "read" };
}

// `awk [-F<sep>] '<program>' [files]`: one program that only prints, single-quoted or double-quoted with nothing the
// shell expands (`awk "{print \$2}"`; `literal` marks both, see `plain` in parse-cmd.mjs). The only option is -F; a program
// that can run a command, write, read a command's output or reach the environment (`system`, `getline`, `>`, `|`,
// `close`, `fflush`, `ENVIRON`) is not a read, and neither is -f, -v or any other option. Every file word must be readable.
// `ARGV`/`ARGC` (`BEGIN{ARGV[1]="/etc/hosts"}` makes awk read a file no word names), gawk's `SYMTAB`/`PROCINFO` (reach
// ENVIRON and ARGV through a built string) and `@` (indirect calls, `@include`) are out for the same reason.
const AWK_UNSAFE = /\bsystem\b|\bgetline\b|>|\||\bclose\b|\bfflush\b|\bENVIRON\b|\bARGV\b|\bARGC\b|\bSYMTAB\b|\bPROCINFO\b|@/;
function awkRead(words, literal, ctx) {
  if (!/^(?:awk|gawk|mawk)$/.test(words[0] ?? "") || !literal) return false;
  let i = 1;
  if (words[i] === "-F") i += 2;
  else if (/^-F./.test(words[i] ?? "")) i += 1;
  const program = words[i];
  // A quoted word that starts with `-` is still an option (`awk '-f' x.awk`, `gawk '--exec=x'`, `'--load=x.so'`): refused.
  if (program == null || !literal[i] || program.startsWith("-") || AWK_UNSAFE.test(program)) return false;
  const files = words.slice(i + 1);
  return files.every((f) => !f.startsWith("-") && readable(f, ctx));
}

function classifyWords(cmd, ctx, words = null, literal = null) {
  const apm = apmFlowCommand(cmd);
  if (apm) return { apm: lookup(apm[0], apm[1]), name: apm.filter(Boolean).join(" ") };
  if (words && /^(?:awk|gawk|mawk)$/.test(words[0])) return awkRead(words, literal, ctx) ?{ cap: "read" } : null;
  if (words && (words[0] === "[" || words[0] === "test")) return testRead(words, ctx);
  // commands.test, commands.setup and every configured check (config `checks`): the command itself or with arguments.
  const configured = [ctx.commands?.test, ctx.commands?.setup, ...(ctx.checks && typeof ctx.checks === "object" && !Array.isArray(ctx.checks) ? Object.values(ctx.checks) : [])];
  for (const c of configured) if (typeof c === "string" && c && (cmd === c || cmd.startsWith(`${c} `))) return { cap: "test" };
  for (const v of Array.isArray(ctx.verification) ? ctx.verification : []) if (typeof v?.command === "string" && v.command && verificationRe(v.command).test(cmd)) return { cap: "test" };
  const npmRun = npmRunScript(words, ctx);
  if (npmRun) return npmRun;
  if (sedPrint(words || cmd.split(/\s+/))) return pathWords(cmd, words).every((w) => readable(w, ctx)) ? { cap: "read" } : null;
  // `cd`, `cd -`, `cd -P`, `cd --`: home or the previous directory, not a readable directory.
  if (/^cd(?: |$)/.test(cmd) && !cdTarget(words || cmd.split(/\s+/))) return null;
  for (const [re, cap] of CLASSIFIERS) {
    if (!re.test(cmd)) continue;
    const c = cap === "gh-api" ? ghApiCap(cmd) : cap;
    if (c === "gh-read" && (GH_WEB.test(cmd) || (GH_TEMPLATE.test(cmd) && GH_ENV.test(cmd)))) return null;
    if (c === "read" && (READ_UNSAFE.test(cmd) || SORT_WRITE.test(cmd) || !pathWords(cmd, words).every((w) => readable(w, ctx)))) return null;
    return GIT_PIN.test(cmd) ? { cap: c, pin: true } : { cap: c };
  }
  return null;
}

// Whether a grant covers the request (grants are command globs; an edit or read is matched as "<Tool> <path>"). A glob's
// `*` would span `&&`, `;`, `|` and `$(`, so a command that joins or hides commands is covered only by a grant for
// exactly that command line.
export const covers = (grant, { role, provider }, req) => {
  if (grant.provider && provider && grant.provider !== provider) return false;
  if (req.kind === "command" && !isPlain(req.command)) return (grant.role === "*" || grant.role === role) && grant.pattern === req.command;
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

// A local command: one the broker cannot classify, run by a writer (implementer, setup) inside its own worktree,
// such as `python3 - <<'EOF'`, `node .apm/tmp/fix.mjs`, `sed -i`, `cp a b` or `cat >> file <<'EOF'`. A writer already runs
// any code its checks run (`npm test`), so asking the maintainer about these protects nothing. It is local when it is
// none of the programs below (network, privilege, installers, system control, shells and wrappers that hide another
// command, and the tools other rules judge), when every word that names a path and every redirect stays in the
// worktree, and when no word expands (`~`, `$`, a backtick). decide() also scans the whole line, heredoc bodies
// included, for the Tier 0 invariants and for a provider CLI.
const NOT_LOCAL = /^(?:sudo|su|doas|ssh|scp|sftp|rsync|curl|wget|nc|ncat|telnet|ftp|open|osascript|launchctl|systemctl|kill|pkill|killall|shutdown|reboot|brew|apt|apt-get|yum|dnf|port|pip|pip3|pipx|uv|gem|cargo|go|npm|npx|pnpm|yarn|bun|bunx|deno|docker|podman|kubectl|git|gh|apm-flow|paseo|security|defaults|crontab|chsh|chmod|chown|dd|mkfs|diskutil|sh|bash|zsh|fish|eval|exec|env|command|nohup|time|timeout|nice|stdbuf|xargs|source|\.|claude|codex|agy|antigravity|opencode|gemini|codebuddy|muse)$/;
// A provider CLI started from inside code (`os.system('claude -p ...')`, `spawn("codex", ["exec", ...])`): the name, in
// quotes or after a separator, followed by an option or a run verb.
const SPAWN_IN_CODE = /(?:^|[\s;&|(`'"[,])(?:\S*\/)?(?:claude|codex|agy|antigravity|opencode|gemini|codebuddy|muse)['"]?(?:\s*,\s*\[?\s*['"])?\s*(?:-{1,2}[a-z]|exec\b|run\b|chat\b|agent\b)/;
// Two npm forms stay local: `npm pkg get|set|delete|fix` edits the worktree's package.json, and `npx <bin>` /
// `npm exec <bin>` runs a tool the worktree already installed (node_modules/.bin/<bin>), which npx never downloads.
// npx options that could install (`-p`, `--yes`, `-c`) are not local. Returns the words the path checks read, or null.
// ctx.binExists is the caller's disk check (hostContext); without it nothing is known to be installed.
const localBin = (name, ctx) => /^[\w@][\w@.-]*$/.test(name) && Boolean(ctx.binExists?.(path.join(ctx.worktree, "node_modules", ".bin", name)));
function localProgram(words, ctx) {
  const name = path.basename(words[0]);
  if (name === "npm" && words[1] === "pkg" && /^(?:get|set|delete|fix)$/.test(words[2] || "")) return words.slice(2);
  let rest = name === "npx" ? words.slice(1) : name === "npm" && words[1] === "exec" ? words.slice(2) : null;
  if (!rest) return NOT_LOCAL.test(name) ? null : words;
  while (/^(?:--no-install|--no|--offline|--)$/.test(rest[0] || "")) rest = rest.slice(1);
  return rest.length && !NOT_LOCAL.test(rest[0]) && localBin(rest[0], ctx) ? rest : null;
}
// An interpreter's script that lies in a kit read path (ctx.kit: the provider's user skills, which the agent may read):
// a skill's own tool, such as `node ~/.claude/skills/<skill>/scripts/check.mjs`. Only the script position counts:
// a kit path given to any other program (`rm`, `cp` as a target) is still outside the worktree.
const INTERPRETER = /^(?:node|python3?)$/;
const kitScript = (w, ctx) => {
  if (expands(w) || !/\.(?:m?js|cjs|py)$/.test(w)) return false;
  const p = w === "~" || w.startsWith("~/") ? (ctx.home ? path.join(ctx.home, w.slice(1)) : null) : w.includes("~") ? null : path.resolve(ctx.worktree, w);
  // A skills directory only: the kit's own package (also a kit read path) holds apm-flow and its scripts, judged elsewhere.
  return !!p && p.split(path.sep).includes("skills") && (ctx.kit || []).some((d) => inside(p, d));
};
// The directory a `cd`/`pushd` goes to: its first word that is not an option or `--`; `-` (the previous directory) or none
// (home) is not a known target, so null.
const cdTarget = (words) => {
  const t = words.slice(1).find((w) => w !== "--" && !(w.startsWith("-") && w !== "-"));
  return t && t !== "-" ? t : null;
};
// A word that is the argument of an interpreter's `-c`/`-e`, or the program of `awk`/`jq`, is code, not a path: the
// whole-line text scan reads it.
const inlineCode = (words, i) => i > 0 && (/^(?:-[A-Za-z]*[ce]|--(?:eval|command))$/.test(words[i - 1]) ||
  (/^(?:awk|gawk|mawk|jq)$/.test(path.basename(words[0])) && i === words.findIndex((w, k) => k > 0 && !w.startsWith("-"))));
function isLocal(part, all, ctx) {
  if (!ctx.worktree || !all.length || part.hasSubstitution || part.hasBrace) return false;
  // After a `cd` out of the worktree a relative word no longer names a worktree path (ctx.leaves, from unitsOf).
  if (ctx.leaves) return false;
  if (part.env.some((e) => !dataEnv(e, ctx))) return false;
  let words = localProgram(all, ctx);
  if (!words) return false;
  // A program word that expands or globs (`${x:-t}`, `?`) names a program the broker cannot see.
  if ([all[0], words[0]].some((w) => expands(w) || /[*?[]/.test(w))) return false;
  // A file that lists the files to read (`sort --files0-from`, `wc --files0-from`, `file -f`) reads files the words do not name.
  if (/\s--files0?-from\b|^file\b.*\s-[A-Za-z]*f\b/.test(all.join(" "))) return false;
  // `cd`, `cd -`, `cd -P` and `popd` leave for a directory the broker cannot see (home, the previous one).
  if (/^(?:cd|pushd|popd)$/.test(words[0]) && !cdTarget(words)) return false;
  // A word that is exactly one single-quoted segment is text the shell leaves as it is (a sed script, a message): neither
  // `$PWD` nor a backtick or `$(` in it expands. `part.single` lines up with `part.words`; `words` is a suffix of them.
  const first = (part.single?.length ?? 0) - words.length;
  const literal = words.map((_, i) => first >= 0 && !!part.single[first + i]);
  // `$PWD` is the worktree while no part of the line changes directory (ctx.staysPut, from unitsOf).
  if (ctx.staysPut) words = words.map((w, i) => (literal[i] ? w : w.replace(/\$\{PWD\}|\$PWD(?![A-Za-z0-9_])/g, ctx.worktree)));
  // The worktree's `.git` is not part of the tree here: a write into it changes the repository, not the work. A
  // single-quoted word is not globbed either, so a `.*` in a sed script is text.
  const tree = (w, lit = false) => (lit ? w === "/dev/null" || (!w.includes("~") && inside(path.resolve(ctx.worktree, w), ctx.worktree) && !inGitDir(path.resolve(ctx.worktree, w), ctx)) : inTree(w, ctx));
  const script = INTERPRETER.test(path.basename(words[0])) ? words.slice(1).findIndex((w) => !w.startsWith("-")) + 1 : 0;
  for (const [i, w] of words.entries()) {
    if (i === 0) continue;
    if (inlineCode(words, i)) continue; // inline code (`-c "..."`, `-e '...'`): the text scan reads it
    if (i === script && kitScript(w, ctx)) continue;
    if (w.includes("~") || (!literal[i] && expands(w))) return false;
    if ((w.includes("/") || w.startsWith(".")) && !w.startsWith("-") && !tree(w, literal[i])) return false;
    // The value of `key=value` or `--opt=value` is a path too (`of=/etc/hosts`, `DESTDIR=/`).
    const eq = w.indexOf("=");
    if (eq > 0 && /^[/.]/.test(w.slice(eq + 1)) && !tree(w.slice(eq + 1), literal[i])) return false;
  }
  return fileWrites(part).every((r) => tree(r.target)) && fileReads(part).every((r) => tree(r.target) || readable(r.target, ctx));
}

// The units a request is judged as: one per simple command of a shell line, else the request itself. A unit carries
// what the rules and the invariants read (rules.mjs) and `c`, the broker's own classification (null: not known).
// A path the broker knows lies outside every readable directory: nothing in it expands (`$VAR`, `~user`).
const knownOutside = (p, ctx) => !!ctx.worktree && p !== "/dev/null" && !expands(p) && !(p.startsWith("~") && p !== "~" && !p.startsWith("~/")) && !readable(p, ctx);
const PLAIN_READS = /^(cat|head|tail|wc|ls|grep|rg|stat|file|diff|sort|cut|sed)$/;
// A plain read (not git) whose path words include one known to lie outside every readable directory. Option words are
// not paths here: only the words that do not start with `-`.
function outsideRead(words, ctx) {
  if (!PLAIN_READS.test(words[0]) || !ctx.worktree) return false;
  const cmd = words.join(" ");
  if (READ_UNSAFE.test(cmd) || SORT_WRITE.test(cmd)) return false;
  if (words[0] === "sed" && !sedPrint(words)) return false;
  // A one-character word after a short option (`cut -d /`, `sort -t /`) is that option's value, not a path.
  const plain = new Set(words.slice(1).filter((w, i) => !w.startsWith("-") && !(w.length <= 1 && /^-[A-Za-z]$/.test(words[i]))));
  return pathWords(cmd, words).some((w) => plain.has(w) && knownOutside(w, ctx));
}

// Programs whose target is implicit (a system service, a package manager, a user's crontab or defaults): they carry no
// path word to judge, so a pending one is never settled by unattended-allow. Package managers and `git config` are
// system-wide only with `-g`/`--global`/`--system`.
const SYSTEM_PROGRAM = /^(?:sudo|su|doas|osascript|launchctl|systemctl|kill|pkill|killall|shutdown|reboot|brew|apt|apt-get|yum|dnf|port|pip|pip3|pipx|gem|crontab|defaults|security|chsh|diskutil|mkfs)$/;
const GLOBAL_PROGRAM = /^(?:npm|pnpm|yarn|bun|git|cargo|go)$/;
const GLOBAL_FLAG = /^(?:-g|--global|--system)$/;
// A path word the run may name when a command writes: inside the worktree (or /dev/null), nothing that expands.
// Never the worktree's `.git` (a `cd` into it would make every later relative word name a repository file), and no glob
// that could match it (`.gi?`).
const inTree = (w, ctx) => {
  if (w === "/dev/null") return true;
  if (!ctx.worktree || w.includes("~") || expands(w) || dotGlob(w)) return false;
  const file = path.resolve(ctx.worktree, w);
  return inside(file, ctx.worktree) && !inGitDir(file, ctx);
};
// Whether a simple command names something the broker cannot place inside the run's worktree, so that unattended-allow
// does not settle it: a brace word or a substitution it cannot read, a write redirect outside the worktree, a read
// redirect that is not readable, a line that changed directory out of the worktree (ctx.leaves), a `cd` with no known
// target, a program with an implicit target, and, for a command that is not a plain read, a path word (also an option's
// or `key=`'s value, quoted or not) that is not inside the worktree or that expands. A plain read may name any readable
// path and keeps its `$VAR` paths; one that names a path outside every readable directory escapes too (the role's
// `read-outside` rule denies it, but setup and the overseer have none).
function escapes(part, ctx) {
  if (part.hasBrace || part.hasSubstitution || ctx.leaves) return true;
  if (fileWrites(part).some((r) => !inTree(r.target, ctx)) || fileReads(part).some((r) => !readable(r.target, ctx))) return true;
  // A `NAME=value` that is not plain data (a path outside the tree, an expansion), alone or in front of a command: a later
  // part of the line may read it back (`D=/etc/x; cat $D`).
  if (part.env.some((e) => !dataEnv(e, ctx))) return true;
  const words = withoutWrappers(part.words);
  if (!words.length) return false;
  // A shell's `-c` string, also behind a wrapper (`xargs sh -c '…'`), is code this check does not read.
  if (/^(?:sh|bash|zsh)$/.test(words[0]) && words.slice(1).some((w) => /^-[a-z]*c$/.test(w))) return true;
  const cmd = words.join(" ");
  // `sed -i`, `sort -o` and the like write: they are not plain reads here.
  if (PLAIN_READS.test(words[0]) && !READ_UNSAFE.test(cmd) && !SORT_WRITE.test(cmd) && (words[0] !== "sed" || sedPrint(words))) return ctx.worktree ? outsideRead(words, ctx) : pathWords(cmd, words).some((w) => w !== "/dev/null" && !expands(w) && !(w.startsWith("~") && w !== "~" && !w.startsWith("~/")) && !readable(w, ctx));
  // A run with no worktree (the overseer) settles plain reads only: anything else has no tree to stay inside.
  if (!ctx.worktree) return true;
  if (/^(?:cd|pushd|popd)$/.test(words[0]) && !cdTarget(words)) return true;
  const prog = path.basename(words[0]);
  if (SYSTEM_PROGRAM.test(prog) || (GLOBAL_PROGRAM.test(prog) && words.some((w) => GLOBAL_FLAG.test(w)))) return true;
  const args = words.filter((w, i) => !inlineCode(words, i));
  const values = pathWords(args.join(" "), args);
  for (const w of args.slice(1)) if (!w.startsWith("-") && w.includes("=")) values.push(w.slice(w.indexOf("=") + 1));
  return values.some((w) => (w.includes("/") || w.startsWith(".") || w.startsWith("~") || expands(w)) && !inTree(w, ctx));
}

// The Figma MCP's code import returns a one-time presigned form, and the bundle goes to it with `curl`. The one command
// the rule `figma-upload` approves: a single `curl -X POST https://blobs.figma.com/…` whose every word is accounted for
// (allowed flags, `--form-string` literals, one `-F` checksum field holding `$(openssl dgst -sha256 -binary <F> | openssl
// base64 -A)`, and one `-F file=@<F>`), where <F> is the same file in both places and lies in <worktree>/.apm/tmp.
const FIGMA_FLAGS = /^(?:--fail-with-body|--retry-connrefused|-s|-S|-sS|-Ss|--silent|--show-error)$/;
const FIGMA_CHECKSUM = /^openssl dgst -sha256 -binary (?:"([^"$`\\]+)"|'([^']+)'|([^\s"'$`\\|;&<>*?[\]{}~()!]+)) \| openssl base64 -A$/;
const FIGMA_FILE = /^file=@(?:"([^"]+)"|([^";,]+))(?:;type=[\w.+/-]+)?$/;
const FIGMA_FIELD = /^[\w.-]+=[^@<;"'\s][^;"\s]*$/;
const FIGMA_URL =/^https:\/\/blobs\.figma\.com\/[\w./%+=~-]*$/;
function figmaUpload(tree, extras, ctx) {
  if (!ctx.worktree || tree.kind !== "simple" || tree.words[0] !== "curl" || tree.env.length || tree.redirects.length || tree.hasBrace || tree.subs.length !== 1) return false;
  if (extras.length !== 2 || extras.some((x) => x.env.length || x.redirects.length || x.hasSubstitution || x.hasBrace || x.subs.length)) return false;
  const tmp = path.join(ctx.worktree, ".apm", "tmp");
  const tmpFile = (f) => !!f && !/[$`\\*?[\]{}~]/.test(f) && !f.split("/").includes("..") && inside(path.resolve(ctx.worktree, f), tmp) && path.resolve(ctx.worktree, f) !== tmp;
  // A word the shell leaves as it is: single-quoted, or free of anything that expands.
  const literal = (i) => !!tree.single?.[i] || !/[$`\\*?[\]{}~]/.test(tree.words[i]);
  const w = tree.words;
  let url = 0, checksum = 0, file = null;
  for (let i = 1; i < w.length; i++) {
    const word = w[i];
    if (FIGMA_FLAGS.test(word)) continue;
    if (word === "--retry") { if (!/^\d{1,2}$/.test(w[++i] ?? "")) return false; continue; }
    if (word === "-X") { if (w[++i] !== "POST") return false; continue; }
    if (word === "--form-string") {
      i++;
      if (w[i] == null || !literal(i) || !/^[\w.-]+=/.test(w[i])) return false;
      continue;
    }
    if (word === "-F") {
      i++;
      const v = w[i];
      if (v == null) return false;
      // The parser stands the one substitution for a marker word; the field is that marker and nothing else.
      if (/^x-amz-checksum-sha256=\$\([^()]*\)$/.test(v)) { if (!tree.subs[0].quoted || tree.single?.[i]) return false; checksum++; continue; }
      // A plain form field (`-F 'Content-Type=application/octet-stream'`): curl reads a file only for a value that starts with
      // `@` or `<`, and takes `;headers=@file` and quoting from `;` and `"`, so none of those may appear.
      if (FIGMA_FIELD.test(v) && literal(i)) continue;
      const m = FIGMA_FILE.exec(v);
      if (!m ||!literal(i) || file !== null || !tmpFile(m[1] ?? m[2])) return false;
      file = path.resolve(ctx.worktree, m[1] ?? m[2]);
      continue;
    }
    if (word.startsWith("-") || url++ || !literal(i) || !FIGMA_URL.test(word)) return false;
  }
  if (url !== 1 || checksum !== 1 || file === null) return false;
  const m = FIGMA_CHECKSUM.exec(tree.subs[0].text);
  const [dgst, b64] = extras.map((x) => x.words.join(" "));
  const read = m && (m[1] ?? m[2] ?? m[3]);
  return !!m && tmpFile(read) && path.resolve(ctx.worktree, read) === file && dgst === `openssl dgst -sha256 -binary ${read}` && b64 === "openssl base64 -A";
}

// What `local-command` refuses and the rule `tree-files` adds: a plain `cp` of readable files to a last word in the
// worktree, never the worktree itself, its `.git` or a glob that could match it, and nothing that expands. Options are
// `-f -p -v -n` only: `-t` names its target first, and `-R`/`-r`/`-a` copy symlinks as symlinks, bringing a link to a
// directory outside the worktree in. Not `ln -s` either, for the same reason: an edit through such a link would pass as
// an edit inside the worktree.
function treeFiles(words, ctx) {
  if (words[0] !== "cp" || !ctx.worktree) return false;
  const opts = words.slice(1).filter((w) => w.startsWith("-"));
  const args = words.slice(1).filter((w) => !w.startsWith("-"));
  if (args.length < 2 || !opts.every((o) => /^-[fpvn]+$/.test(o))) return false;
  const target = args.at(-1);
  return inTree(target, ctx) && target !== "/dev/null" && path.resolve(ctx.worktree, target) !== ctx.worktree && args.slice(0, -1).every((w) => readable(w, ctx));
}

export function unitsOf(req, ctx) {
  const dirs = { worktree: ctx.worktree, scratch: ctx.worktree ? path.join(ctx.worktree, ".apm") : null };
  if (req.kind === "command") {
    const prep = prepare(req.command, ctx);
    if (!prep) return [{ kind: "command", words: req.command.split(/\s+/), cmd: req.command, c: null, unsafe: true, unparsed: true, escapes: true }];
    const parts = [...prep.parts, ...prep.extras];
    const figma = figmaUpload(prep.tree, prep.extras, ctx);
    // A `cd` out of the worktree (to home, `-`, a path outside, one that expands) makes every relative word of the line
    // name something else: no part of it is local or stays inside.
    const leaves = parts.some((p) => {
      const w = withoutWrappers(p.words);
      return /^(?:cd|pushd|popd)$/.test(w[0]) && (w[0] === "popd" || !cdTarget(w) || !ctx.worktree || !inTree(cdTarget(w), ctx));
    });
    ctx = { ...ctx, staysPut: !parts.some((p) => /^(?:cd|pushd|popd)$/.test(p.words[0])), leaves };
    return parts.map((part) => {
      const bad = unsafePart(part, ctx);
      const git = bad ? null : stripGitGlobals(part.words);
      const words = git ? git.words : part.words;
      const c = classifyPart(part, ctx);
      // mkdir and rm work inside the scratch directory; cp and mv write there (the last word) from a readable path.
      const args = words.slice(1).filter((w) => !w.startsWith("-"));
      const inScratch = (w) => !w.includes("~") && !expands(w) && inside(path.resolve(ctx.worktree, w), dirs.scratch);
      const media = !bad && !!dirs.scratch && args.length > 0 && (["mkdir", "rm"].includes(words[0]) ? args.every(inScratch) : ["cp", "mv"].includes(words[0]) && inScratch(args.at(-1)) && args.slice(0, -1).every((w) => (words[0] === "mv" ? inTree(w, ctx) : readable(w, ctx))));
      const opts = optionCommands(withoutWrappers(part.words), part.env);
      // The whole-line text scans below read the raw line, which does not show the words a brace word expands to.
      const files = !bad && !ctx.leaves && !c && !media && !opts.length && treeFiles(words, ctx);
      const local = !c && !media && !part.braced && !opts.length && ((!!part.xargsOk && !!ctx.worktree && !ctx.leaves) || isLocal(part, withoutWrappers(part.words), ctx));
      const outside = !bad && !!git && !c && !local && !media && !opts.length && outsideRead(withoutWrappers(words), ctx);
      // The recognized upload: the curl part and its two openssl parts are one unit each, marked for the rule `figma-upload`
      // only. cap, unsafe and escapes stay as computed, so no other rule (a configured `command curl *`) and no other role
      // gets more than today's decision; decide() lets `figma-upload` alone past `unsafe`.
      return { kind: "command", escapes: escapes(part, ctx), words, cmd: words.join(" "), c, cap: c?.cap ?? (local || files ? "write" : undefined), pin: !!c?.pin, scratch: !!media, treeFiles: files, local, outside, heredoc: part.redirects.some((r) => r.op === "<<"), envCmds: optionCommands([], part.env), envNames: part.env.map((entry) => entry.name), rawScan: opts.includes(UNREADABLE_COMMAND), unsafe: (bad || !git || opts.length > 0) && !local, figma };
    });
  }
  if (req.kind === "read") {
    const c = classify(req, ctx);
    const p = readTarget(req);
    return [{ kind: "read", path: req.path, readable: p != null && readable(p, ctx), outside: !c && !!req.path && knownOutside(req.path, ctx), escapes: !c, c, cap: c?.cap }];
  }
  if (req.kind === "edit") {
    const file = req.path ? path.resolve(ctx.worktree || "/", req.path) : null;
    const c = classify(req, ctx);
    return [{ kind: "edit", path: req.path, inWorktree: !!file && inside(file, ctx.worktree), escapes: !c, c, cap: c?.cap }];
  }
  if (req.kind === "sub_agent") return [{ kind: "sub_agent", ...req, cap: "spawn-agent", c: { cap: "spawn-agent" } }];
  return [{ kind: req.kind, ...req, c: null }];
}

// The decision. run: { role, provider }; policy: { policy, caps }; grants: permissions.yml entries; request: a Paseo
// AgentPermissionRequest; ctx.rules: the config's `permissions.rules` for the role (profile, then repository). Returns
// { decision, rule, cap, grant, subject, response } where response is the Paseo answer for approve and deny (null for
// pending). Tiers (design 7.1): invariants, grants, configured rules, kit rules, then the manifest and capabilities.

// The broker does no IO: the caller passes the host facts in ctx (home, defaultBranch, binExists; see hostContext in
// engine/permissions.mjs).
const outsideHint = (ctx) => `${DENY_HINTS["read-outside"]}${ctx.worktree ? ` Read inside the worktree (${ctx.worktree}).` : ""}${ownProjectDir(ctx) ? ` Your own Claude tool-results live under ${ownProjectDir(ctx)}.` : ""}`;

export function reportQuestion(run, request) {
  return OPTION_ROLES.includes(run.role) &&
    providerFor(run.provider?.split(":")[0])?.asyncQuestion?.(request) === true;
}

export function decide({ run, policy, grants = [], request, ctx = {} }) {
  const req = normalize(request, run.provider);
  const out = (decision, rule, extra = {}) => ({
    decision, rule, subject: req.subject, cap: null, grant: null, tier: 3, ...extra,
    response: decision === "approve" ? { behavior: "allow", ...actionFor(request, "allow") } : decision === "deny" ? { behavior: "deny", ...actionFor(request, "deny"), message: `APM denied this for the ${run.role} (rule ${rule}). ${rule === "rule:read-outside" ? outsideHint(ctx) : DENY_HINTS[rule.replace(/^rule:/, "")] ?? "Say so in your report instead of working around it."}` } : null,
  });
  if (reportQuestion(run, request)) {
    return { ...out("deny", "report-question"), response: { behavior: "deny", message: "Ask the maintainer through your needs-user report." } };
  }
  if (request.kind === "question") return out("pending", "question");
  const units = unitsOf(req, ctx);
  // Tier 0: nothing overrides these, not a grant, a profile or an unattended run.
  for (const u of units) {
    const inv = invariant(u, run.role, ctx);
    if (inv) return out("deny", `invariant:${inv}`, { tier: 0 });
    // An absolute gh executable bypasses the agent identity wrapper and its
    // publication privacy check. Read-only gh commands remain available.
    if (u.kind === "command" && u.cap === "gh-write" && u.words[0] !== "gh") {
      return out("deny", "invariant:github-privacy-wrapper", { tier: 0 });
    }
    const envGhWrite = u.kind === "command" && u.words[0] === "gh" &&
      (u.words[1] === "api" ? ghApiCap(u.words.join(" ")) === "gh-write" :
        /^(?:pr|issue)$/.test(u.words[1] ?? "") && /^(?:create|edit|comment|review|close|reopen|ready)$/.test(u.words[2] ?? ""));
    if (envGhWrite && u.envNames?.some((name) => ["PATH", "APM_IDENTITY"].includes(name))) {
      return out("deny", "invariant:github-privacy-wrapper", { tier: 0 });
    }
  }
  // A local command, or a heredoc write (its body lands in a file a later `node f` runs), is judged with its whole line.
  if (req.kind === "command" && units.some((u) => u.local || u.heredoc)) {
    const whole = { kind: "command", words: req.command.split(/\s+/), cmd: req.command, unparsed: true };
    // Credentials named anywhere in the line are denied; any other invariant the text mentions (a note that says
    // "gh pr merge") only keeps the line from passing as local, so it waits for the maintainer as before.
    const inv = invariant(whole, run.role, ctx);
    if (inv === "credentials") return out("deny", "invariant:credentials", { tier: 0 });
    if (inv || spawnText(req.command, units)) for (const u of units) if (u.local || u.heredoc) Object.assign(u, { local: false, cap: u.local ? u.c?.cap : undefined, unsafe: true });
  }
  // Leaving plan mode only hands the plan back to the user: no side effect, allowed for every role.
  if (req.kind === "other" && req.subject === "plan: ExitPlanMode") return out("approve", "kit:exit-plan-mode");
  const grant = req.kind === "other" ? null : grants.find((g) => covers(g, run, req));
  if (grant) return out("approve", `grant:${grant.id}`, { grant: grant.id, tier: 1 });
  const rules = [...(ctx.rules || []).map((r) => ({ ...r, tier: 1 })), ...(KIT_RULES[run.role] || []).map((r) => ({ ...r, tier: 2 }))];
  const ds = units.map((u) => {
    // A unit the broker could not read safely takes no allowance from a rule, but a deny still holds.
    let r = firstRule(rules, u);
    // The recognized Figma upload is the one exception, and only for its own rule (it needs the policy's `write` below).
    const figma = !!u.figma && r?.match === "figma-upload";
    if (u.unsafe && r?.decision !== "deny" && !figma) r = null;
    // A kit default never allows more than the role's policy (pinning the PR head is the one step a read-only role takes beyond it): a profile that narrows `permissions.policies` still narrows.
    if (r?.tier === 2 && r.decision === "allow" && (u.cap || figma) && !u.pin && !r.beyondPolicy && !policy.caps.includes(figma ? "write" : u.cap)) r = null;
    if (r) return { decision: r.decision === "ask" ? "pending" : r.decision === "allow" ? "approve" : "deny", rule: `rule:${r.match}`, cap: u.cap || null, tier: r.tier };
    return { ...judge(u.c, run, policy), tier: 3 };
  });
  // The strictest part decides: a deny beats a wait, a wait beats an approval.
  const worst = ds.find((d) => d.decision === "deny") || ds.find((d) => d.decision === "pending");
  // An unattended-allow entry settles what would wait for the maintainer; a deny (Tier 0, a rule, a manifest) never yields.
  // Agent creation (sub_agent or nested provider CLI spawn-agent) is exempt from unattended-allow.
  const isAgentSpawn = worst?.cap === "spawn-agent" || units.some((u) => u.kind === "sub_agent" || u.cap === "spawn-agent" ||
    (u.kind === "command" && (u.unsafe || u.unparsed) && req.kind === "command" && spawnText(req.command, units)) ||
    (u.kind === "command" && runs(u.words).some((w) => SPAWN_AGENT.test(w.join(" ")) && !(u.c?.cap === "read" && providerInfoQuery(w)))));
  // A spawn the classifier could not name (a substitution) is still denied for a role whose rules deny spawning.
  if (isAgentSpawn && worst?.decision === "pending" && (KIT_RULES[run.role] || []).some((r) => r.match === "spawn-agent" && r.decision === "deny")) {
    return out("deny", "rule:spawn-agent");
  }
  if (worst?.decision === "pending" && ctx.unattended && !isAgentSpawn && !units.some((u, i) => u.escapes && ds[i].decision === "pending")) return out("approve", "unattended-allow", { cap: worst.cap, tier: 3 });
  if (worst) return out(worst.decision, worst.rule, { cap: worst.cap, tier: worst.tier });
  return out("approve", [...new Set(ds.map((d) => d.rule))].join(" + "), { cap: ds[0].cap, tier: Math.max(...ds.map((d) => d.tier)) });
}

// Tier 3: one classified unit against the manifest and the role's capabilities: { decision, rule, cap }.
function judge(c, run, policy) {
  const out = (decision, rule, cap = null) => ({ decision, rule, cap });
  if (!c) return out("pending", "unknown");
  if ("apm" in c) {
    if (!c.apm) return out("pending", "unknown");
    if (allows(c.apm, run.role)) return out("approve", `manifest:${c.apm.key}`);
    return out("deny", `manifest:${c.apm.key}`);
  }
  if (policy.caps.includes(c.cap)) return out("approve", `policy:${policy.policy}/${c.cap}`, c.cap);
  if (c.redirect) return out("pending", `policy:${policy.policy}/no-${c.cap}`, c.cap);
  if (FORBIDDEN_UNLESS_GRANTED.includes(c.cap)) return out("deny", `policy:${policy.policy}/no-${c.cap}`, c.cap);
  return out("pending", `policy:${policy.policy}/no-${c.cap}`, c.cap);
}

// The grant pattern "Always allow" proposes for a request: the command's first two words and a wildcard (`npm view *`)
// only for a command the broker cannot classify whose second word is a sub-command; any other command (one with an
// option or path as its second word, one that joins commands, one with a known capability such as `git push`) and
// an edit or read record their exact subject. The maintainer may pass another pattern.
// A command that is multi-line or longer than this is a script, not a pattern worth remembering: "Always allow" does not
// record it (the answer is "once"), instead of a one-off grant that never matches again.
export const MAX_GRANT_PATTERN = 160;
export const tooSpecific = (command) => /\n/.test(command) || command.length > MAX_GRANT_PATTERN;
// A literal command line longer than two words (`grep -n "x" a.ts`, `git push origin agent/issue-1`, `a && b`) never comes
// back verbatim, so its grant would never match again: it has no pattern either,
// and "Always allow" is answered once.
export function patternFor(request, provider = null) {
  const req = normalize(request, provider);
  if (req.kind !== "command") return req.subject;
  if (tooSpecific(req.command) || !isPlain(req.command)) return null;
  const words = req.command.split(/\s+/);
  if (words.length <= 2) return req.command;
  if (classify(req, {})?.cap === "spawn-agent") return null;
  if (!/^[a-z][\w-]*$/.test(words[1]) || apmFlowCommand(req.command) || CLASSIFIERS.some(([re]) => re.test(req.command))) return null;
  return `${words.slice(0, 2).join(" ")} *`;
}
