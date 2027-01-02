// The capability a permission request needs (spec: workflow/spec/permissions.md): the command classifiers, the
// substitution and variable resolution of a shell line, and the per-part classification. Pure, like broker.mjs.
// classifyPart, prepare, resolve and isReadPart call each other, so they live in this one module.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { awkRead as awkReadOf } from "./broker-awk.mjs";
import { jqRead } from "./broker-jq.mjs";
import { bareAssignment, followPlain, looseSafe, plainLine, unresolved, zshSuffix } from "./broker-vars.mjs";
import { SPAWN_IN_CODE } from "./broker-local.mjs";
import { checkEntries } from "../../shared/config-schema.mjs";
import { npmRunScript } from "./broker-npm.mjs";
import { testRunner } from "./test-runners.mjs";
import { READ_UNSAFE, SORT_WRITE, cdTarget, dataEnv, expands, findStarts, inGitDir, inScratch, inTempArea, inTree, pathWords, readTarget, readable, realOrAncestor, sedPrint } from "./broker-paths.mjs";
import { lookup } from "./manifest.mjs";
import { parseArgs } from "./cli-args.mjs";
import { FLAGS } from "./cli-flags.mjs";
import { fileReads, fileWrites, literalWords, parseCommand, simples, stripGitGlobals } from "./parse-cmd.mjs";
import { GO_MODULE_HOSTS, NPM_ROOT, NPM_VIEW, PASEO_READ, dryRunQuery, goRegistryQuery, helpQuery, isQuery, npmViewQuery, providerInfoQuery, pyRegistryQuery } from "./read-queries.mjs";
import { hostIn } from "./fetch-host.mjs";
import { optionCommands, plainTiming, runs, throughXargs, withoutNodeProfiling, withoutWrappers } from "./rules.mjs";
import { isInside } from "./paths.mjs";
import { dotGlob, inDoubleQuotes, writeOut } from "./shell-loop.mjs";

// Commands by capability, matched on the whole command line (first words). `find` is not here: -delete and -exec make
// it a write or an execution. Its listing form has a check of its own (byProgram, findStarts).
// A nested provider CLI (an in-session agent spawn) in command position, with or without a package runner
// (`npx`, `bunx`, `pnpm dlx`, `yarn dlx`, each with flags such as `-y`) or a path.
const SPAWN_AGENT = /^(?:(?:npx|bunx|pnpm\s+dlx|yarn\s+dlx)(?:\s+-[^\s]+(?:\s+[^\s]+)?)*\s+)?(?:\S*\/)?(claude|codex|agy|antigravity|opencode|gemini|codebuddy|muse)(?:\s|$)/;
// The same names anywhere in a line the parser could not read (a substitution, an unknown wrapper): only used there,
// so a read command searching for the word is not mistaken for a spawn.
const SPAWN_AGENT_TEXT = /(?:^|[\s;&|(`!])(?:\S*\/)?(claude|codex|agy|antigravity|opencode|gemini|codebuddy|muse)(?=$|[\s);&|`])/;
const CLASSIFIERS = [
  [/^git (status|diff|log|show|rev-parse|merge-base|ls-files|ls-tree|ls-remote|diff-tree|blame|describe|cat-file|grep|rev-list|for-each-ref|name-rev|shortlog)\b/, "read"],
  // reflog reads unless it expires or deletes; branch, tag and worktree only in their listing forms.
  [/^git reflog( (show|--date=\S+|--oneline|-\d+|-n \d+|HEAD|\S+\/\S+))*$/, "read"],
  [/^git branch( (-a|-r|-v|-vv|--list|--show-current|--all|--remotes|--verbose|--contains \S+|--merged( \S+)?))*$/, "read"],
  [/^git tag( (-l|--list|-n\d*|--sort=\S+|\S+\*))*$/, "read"],
  [/^git worktree list\b/, "read"],
  // Image size and format of a screenshot (`sips -g pixelWidth file.png`); the editing flags (-s, -c, -z, --out) are not here:
  // no key or file operand starts with `-`.
  [/^sips( -g [^\s-]\S*)+( [^\s-]\S*)+$/, "read"],
  // Read forms only: `git remote add|remove|set-url` and a `git config` that sets a value stay unclassified.
  [/^git remote( -v| --verbose| show\b| get-url\b|$)/, "read"],
  [/^git config (--get|--get-all|--get-regexp|--list|-l)\b/, "read"],
  // One ref reads it; a second argument would set it.
  [/^git symbolic-ref( (-q|--quiet|--short))* \S+$/, "read"],
  [/^git push\b/, "push"],
  [/^git (add|commit|fetch|pull|merge|rebase|cherry-pick|revert|stash|checkout|switch|reset|restore|rm|mv|branch|worktree|tag)\b/, "git"],
  [/^gh (pr|issue) (view|list|diff|checks|status)\b/, "gh-read"],
  [/^gh (run (view|list)|repo view)\b/, "gh-read"],
  [/^gh api\b/, "gh-api"],
  [/^gh (pr (create|edit|comment|ready|close|reopen)|issue (create|edit|comment|close|reopen)|run rerun|label)\b/, "gh-write"],
  [/^(npm (install|i) (-g|--global)|pnpm add -g|yarn global add|brew install|pip3? install)\b/, "install"],
  [PASEO_READ, "read"], // before `paseo plugin`: every other plugin form keeps `paseo-plugin`
  [/^paseo plugin\b/, "paseo-plugin"],
  [SPAWN_AGENT, "spawn-agent"],
  // A test runner pointed at files (the worktree's own): `node --test test/x.mjs`, never `node -e`.
  [/^node( --[\w-]+(=\S+)?| --import \S+)* --test( \S+)+$/, "test"],
  [/^(cat|head|tail|wc|ls|pwd|grep|rg|stat|file|diff|sort|cut|tr|echo|basename|dirname|which|true)\b/, "read"],
  // A pause (no path); `uniq` with at most one path word (a second word is its output file); `cmp` and `md5` of readable
  // files. `jq` has its own check (broker-jq.mjs).
  [/^sleep \d+(?:\.\d+)?$/, "read"],
  [/^uniq(?: -[cdui]+)*(?: [^\s-]\S*)?$/, "read"],
  [/^cmp(?: -[slb]+)* [^\s-]\S* [^\s-]\S*$/, "read"],
  [/^md5(?: -[qrs]+)*(?: [^\s-]\S*)*$/, "read"],
  // `base64` as a stdin-to-stdout decode filter (`gh api … --jq .content | base64 -d | grep …`): only the bare decode
  // flag, so no file operand, `-i`/`-o` or `--input`/`--output` form is a read. A redirect makes the part a write.
  [/^base64 (-d|-D|--decode)$/, "read"],
  [/^cd( |$)/, "read"], // to a readable directory (the paths check below); then npm's read-only questions
  [/^npm (ls|list|explain|why)\b/, "read"],
  [NPM_ROOT, "read"], [NPM_VIEW, "read"],
];
// A configured verification command (config `verification`): the command alone, or `--` and `--flag [plain words]`
// (`--open Open details`), each word relative: none starts with `/` or `-` or holds `..`, so `--out /etc` and
// `--out ../x` stay questions.
const verificationRe = (command) => new RegExp(`^${command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?: --(?: --[a-z]+(?: (?![\\w,./-]*\\.\\.)[\\w,.][\\w,./-]*)*)*)?$`);
// The same match on the parsed words, which keeps an empty value (`--scenarios ""`) and a quoted free-text value
// (`--steps "flip: click .card[data-key=x] .lim"`) as the one word each. A value word is empty or plain text: each
// space-separated token starts with `[\w,.]`, holds no `..` and no expansion or operator character, and has no `=/`,
// `=~` (a path hidden behind a key) or `:/` (a URL). `[` and `]` count only in a literal (quoted) word: unquoted, the
// shell reads them as a glob, and `.[.]/.[.]/x` can match `../../x` (bash before 5.2, macOS bash 3.2).
const VERIFICATION_FLAG = /^--[a-z]+$/;
const VERIFICATION_TOKEN = /^(?!.*\.\.)(?!.*=[/~])(?!.*:\/)[\w,.][\w,.:=@+%/-]*$/;
const VERIFICATION_TOKEN_LITERAL = /^(?!.*\.\.)(?!.*=[/~])(?!.*:\/)[\w,.][\w,.:=[\]@+%/-]*$/;
function verificationWords(command, words, literal = null) {
  const head = command.split(" ");
  if (words.length < head.length || head.some((h, i) => words[i] !== h)) return false;
  const rest = words.slice(head.length);
  if (!rest.length) return true;
  if (rest[0] !== "--") return false;
  let flagged = false;
  for (const [j, w] of rest.entries()) {
    if (j === 0) continue;
    if (VERIFICATION_FLAG.test(w)) flagged = true;
    else {
      const token = literal?.[head.length + j] ? VERIFICATION_TOKEN_LITERAL : VERIFICATION_TOKEN;
      if (!flagged || (w !== "" && !w.split(" ").every((t) => token.test(t)))) return false;
    }
  }
  return true;
}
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
// The kit's own apm-flow script (workflow/lib/ -> ../../bin).
const KIT_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "apm-flow.mjs");
// The `node <script> …` form counts as apm-flow only when the script is the kit script, by real path: any other script is a
// plain `node <script>` line. A `bin/apm-flow.mjs` in the worktree is never trusted: a worker can write that file (and, in
// the kit repository, the branch copy of the kit code it imports), so it is not reviewed code. A relative word is taken from
// the line's directory (ctx.cwd, after a `cd`) or the worktree. A word that expands, holds `~` or has a `..` segment is never
// trusted. The whole script argument must be the script (`bin/apm-flow.mjs.bak` and `'bin/apm-flow.mjs version'` are other
// files). Fail closed: a script word that a variable, a substitution or a brace expanded (ctx.apmScript.rewritten), and a
// relative one when the directory is not known (after `env -C`, or after a `cd` the broker cannot follow:
// ctx.apmScript.dirUnknown), are not trusted.
// `npx` is never trusted (`npx apm-flow`, `npx node <script>`): npm runs a `node_modules/.bin/<name>` of the directory or a
// parent first, which a worker can write, and else it can fetch a package of that name from the registry.
// The bare `apm-flow` is not a script path and passes: the shell finds it on the agent's PATH, which no approved line changes.
function trustedApmScript(cmd, ctx, words) {
  const w = words || cmd.split(/\s+/);
  if (w[0] === "apm-flow") return true;
  const word = w[0] === "node" ? w[1] : undefined;
  if (!word || !/^(?:\S*\/)?bin\/apm-flow\.mjs$/.test(word) || ctx.apmScript?.rewritten) return false;
  if (expands(word) || word.includes("~") || word.split("/").includes("..")) return false;
  const relative = !path.isAbsolute(word);
  if (relative && ctx.apmScript?.dirUnknown) return false;
  // A role with no worktree (the supervisor) runs in the repository.
  const tree = ctx.worktree || ctx.repo;
  const base = "cwd" in ctx ? ctx.cwd : tree;
  if (relative && !base) return false;
  return kitScript(path.resolve(base || "/", word), ctx);
}
function kitScript(script, ctx) {
  // A script that exists counts by its real path: a symlink to another file does not. One that does not exist cannot run.
  const real = ctx.realpath?.(script) ?? null;
  if (real === null) return script === KIT_SCRIPT;
  return real === (ctx.realpath(KIT_SCRIPT) ?? KIT_SCRIPT);
}
// `apm-flow <cmd> [<sub>]` (also `node bin/apm-flow.mjs`, `npx apm-flow`): [cmd, sub] or null. It matches a node script path
// of any directory and the npx form on purpose: the callers that deny or ask use it, where a broad match is safer.
// `classifyWords` approves only the bare form and the node form of the kit script (`trustedApmScript`).
export function apmFlowCommand(cmd, words = null) {
  const m = /^(?:npx\s+)?(?:apm-flow|node\s+(?:\S*\/)?bin\/apm-flow\.mjs)(?:\s+(\S+))?(?:\s+-\S+)*(?:\s+([a-z][\w-]*))?/.exec(cmd);
  if (m?.[1] === "repos") {
    // The CLI takes the action from the positionals after consuming --scan values.
    const tokens = words ?? cmd.split(/\s+/);
    const argv = tokens.slice(tokens.indexOf("repos"));
    const { positional } = parseArgs(argv, FLAGS);
    return ["repos", positional[1] ?? null];
  }
  return m ? [m[1] || "help", m[2] || null] : null;
}
const APM_VERSION = /^(?:apm-flow|node (?:\S*\/)?bin\/apm-flow\.mjs) --version$/;
const APM_HELP = /^(?:apm-flow|node\s+(?:\S*\/)?bin\/apm-flow\.mjs)(?: [a-z][\w-]*){0,2} (?:--help|-h)$/;
// The capability a normalized request needs, or null when the broker cannot tell. ctx: { worktree, repo, checks (config `checks`), verification (config `verification`), commands:
// { test, setup } }. A command naming an apm-flow command answers { apm: entry } instead.
export function classify(req, ctx = {}) {
  if (req.kind === "read") {
    const p = readTarget(req);
    return p != null && readable(p, ctx) ? { cap: "read" } : null;
  }
  if (req.kind === "edit") {
    if (!req.path) return null;
    const file = path.resolve(ctx.worktree || "/", req.path);
    if (isInside(file, ctx.worktree)) return { cap: "write" };
    if (isInside(file, ctx.repo)) return { cap: "primary" };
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
// `basename` or `dirname` of one worktree path (basename may take a suffix to cut).
function nameValue(base, plain, ctx) {
  if (plain.length < 1 || plain.length > (base ? 2 : 1) || !treePath(plain[0], ctx)) return {};
  if (plain[1] != null && (plain[1].includes("/") || expands(plain[1]))) return {};
  return { path: base ? path.basename(plain[0], plain[1]) : path.dirname(plain[0]) };
}
// The only filter after `ls`: `head -1`, whose line starts at the start of a listed path (`tail` or `grep` can pick the
// end of a file name that holds a newline).
const headOnly = (rest) => rest.length === 0 || (rest.length === 1 && rest[0].words[0] === "head" && !rest[0].redirects.length && /^(?:-1|-n 1)$/.test(rest[0].words.slice(1).join(" ")));
function lsValue(inner, first, args, plain, ctx) {
  if (inner.tree.kind === "list" || (inner.tree.kind === "pipeline" && inner.tree.ops.some((o) => o !== "|"))) return {};
  // Only `ls -d` prints the path words themselves (without it the names are relative to the listed directory), and only
  // options that keep each line the path alone: -l, -n, -o, -g print `name -> target` for a symlink.
  const opts = args.filter((w) => w.startsWith("-"));
  if (first.words[0] !== "ls" || !plain.length || !opts.some((w) => w.includes("d")) || !optionless(opts, /^-[dtr1Scu]+$/) || !plain.every((w) => treePath(w, ctx))) return {};
  return headOnly(inner.parts.slice(1)) ? { path: plain[0] } : {};
}
function subValue(inner, ctx) {
  const [first] = inner.parts;
  if (inner.extras.length || !first || first.redirects.length) return {};
  const args = first.words.slice(1);
  const plain = args.filter((w) => !w.startsWith("-"));
  if (inner.tree.kind === "simple" && /^(?:basename|dirname)$/.test(first.words[0]) && !args.some((w) => w.startsWith("-"))) {
    return nameValue(first.words[0] === "basename", plain, ctx);
  }
  return lsValue(inner, first, args, plain, ctx);
}

// A part with its substitutions and known variables resolved. extras collects the inner commands; scope the variables
// holding a worktree path.
// What each substitution of a part stands for: { path }, {} (opaque) or null (unsafe). Its inner commands go to extras.
function subValues(part, ctx, scope, extras, depth) {
  return part.subs.map(({ text, proc }) => {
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
}

// The `gh` read shapes (the same two as READ_SHAPES) whose argument may be a substituted value, and the options that consume
// the next word as their value. `gh api` is not here: an argument of it can change the HTTP method. -q/--jq and -t/--template
// are not here either: a dynamic filter or template can read the environment. -w/--web opens a browser.
const GH_SUB_COMMAND = /^gh (?:(?:pr|issue) (?:view|list|diff|checks|status)|run (?:view|list)|repo view)$/;
// Long options only, plus `-R`: a short option such as `-a` means a value in one subcommand and a flag in another.
const GH_VALUE_OPTION = /^(?:--(?:branch|repo|limit|status|state|event|commit|user|author|label|base|head|assignee|search|json)|-R)$/;
// Whether the opaque value of `sub` is data where it stands in a fixed `gh` read: the whole word, double-quoted, and either
// the value of a fixed option that takes one (`--branch "$(..)"`, `--branch="$(..)"`) or, when the inner command is an
// `echo` of plain digits, a positional (`gh pr checks "$(echo 2275)"`). Output that starts with `-` would be an option.
// The words before the substitution are walked: a value option takes the next word whatever it looks like, so a value slot
// counts only when no earlier option consumed it, and any other option word makes the position unknown.
function ghReadData(part, sub) {
  if (!sub.quoted || sub.proc || part.words[0] !== "gh") return false;
  const rest = part.words.slice(1);
  if (rest.length < 2 || !GH_SUB_COMMAND.test(`gh ${rest[0]} ${rest[1]}`)) return false;
  // The substitution appears in exactly one word, and no other word is a web, filter or template option.
  const marks = (w) => [...w.matchAll(MARK)].map((m) => Number(m[1]));
  const at = part.words.findIndex((w) => marks(w).includes(sub.n));
  if (at < 3 || part.words.some((w, i) => i !== at && marks(w).length)) return false;
  const word = part.words[at];
  const value = word.replace(/^--[a-z-]+=/, "");
  if (!new RegExp(MARK.source).test(value) || marks(value).length !== 1 || value.replace(MARK, "") !== "") return false;
  if (value !== word) return GH_VALUE_OPTION.test(word.slice(0, word.indexOf("="))) && walkGhOptions(part.words, at) !== null;
  const slot = walkGhOptions(part.words, at);
  return slot === "value" || (slot === "positional" && /^echo [0-9]+$/.test(sub.text.trim()));
}
// What the word at `at` is, after the words before it: "value" (the value of an option), "positional", or null when an
// option the broker does not know comes first (it may take the next word, so the position is not known).
function walkGhOptions(words, at) {
  for (let i = 3; i < at; i++) {
    const w = words[i];
    if (GH_VALUE_OPTION.test(w)) {
      if (++i === at) return "value";
    } else if (/^--[a-z-]+=/.test(w) ? !GH_VALUE_OPTION.test(w.slice(0, w.indexOf("="))) : w.startsWith("-")) return null;
  }
  return "positional";
}

// Whether the substitution `sub` (value `value`) is safe where it stands: in an assignment value (never word-split) any
// read; in a word of `echo`/`printf` (text only) any read; in a word of a program that takes paths, a worktree path
// inside double quotes (unquoted, the output is split into words).
function subSafe(part, sub, value, inWord) {
  if (!value) return false;
  if (!inWord || /^(?:echo|printf)$/.test(part.words[0] ?? "")) return true;
  if (!value.path && ghReadData(part, sub)) return true;
  if (!takesPaths(part) || !value.path) return false;
  return Boolean(sub.quoted || (sub.proc && !/^(?:node|python3?)$/.test(path.basename(part.words[0]))));
}

// The part with each substitution written out: by what it stands for when that is safe where it stands, else as the
// shell line wrote it.
function placeSubs(part, values) {
  const at = (n) => part.subs.findIndex((x) => x.n === Number(n));
  // A part that stays unsafe shows the substitution's text again, as the shell line wrote it.
  const text = (s) => s.replace(MARK, (m, n) => `${part.subs[at(n)]?.proc ? "<" : "$"}(${part.subs[at(n)]?.text ?? ""})`);
  const inWords = new Set(part.words.flatMap((w) => [...w.matchAll(MARK)].map((m) => at(m[1]))));
  const safe = part.subsReadable && part.subs.every((sub, i) => subSafe(part, sub, values[i], inWords.has(i)));
  if (!safe) return { ...part, words: part.words.map(text), env: part.env.map((e) => ({ ...e, value: text(e.value) })) };
  // An opaque value that ghReadData accepted is data the broker never reads: a plain `0` stands for it in the checks that follow.
  const fill = (s) => s.replace(MARK, (m, n) => values[at(n)]?.path ?? (ghReadData(part, part.subs[at(n)]) ? "0" : m));
  return { ...part, hasSubstitution: false, rewritten: true, words: part.words.map(fill), env: part.env.map((e) => ({ ...e, value: fill(e.value) })) };
}

// A variable stands for its path in an assignment value, and in a word only when the program takes paths and every
// reference is in double quotes (unquoted: split, globbed) or its value is a plain one without such characters.
function withScope(p, part, scope) {
  const seen = {};
  for (const w of p.words.slice(1)) for (const m of w.matchAll(REF)) seen[m[1] ?? m[2]] = (seen[m[1] ?? m[2]] ?? 0) + 1;
  // A plain assignment's value is written in only for a `$name` the shell expands (not single-quoted or escaped).
  const inWord = (m, a, b, off, str) => {
    const n = a ?? b;
    const quoted = part.qrefs[n] ?? 0;
    const ok = scope.has(`plain:${n}`) ? seen[n] === quoted + (part.urefs[n] ?? 0) && (seen[n] === quoted || looseSafe(scope.get(n))) : seen[n] === quoted;
    return takesPaths(p) && ok && !(b && zshSuffix(str, off + m.length)) ? scope.get(n) ?? m : m;
  };
  const words = p.words.map((w, i) => (i ? w.replace(REF, inWord) : w));
  return { ...p, rewritten: p.rewritten || words.some((w, i) => w !== p.words[i]), words, env: p.env.map((e) => ({ ...e, value: e.value.replace(REF, (m, a, b) => (scope.has(`plain:${a ?? b}`) ? m : scope.get(a ?? b) ?? m)) })) };
}

// Whether the part only assigns the values of substitutions that run nothing but reads.
const assignsOnly = (p, part) => !p.words.length && p.env.length > 0 && part.subs.length > 0 && !p.hasSubstitution && !p.redirects.length && p.env.every((e) => !expands(e.value.replace(MARK, "")));

// A variable set in front of the part is dropped from the scope, or kept when it holds a worktree path.
function trackEnv(p, part, scope, free) {
  for (const e of p.env) {
    scope.delete(`plain:${e.name}`);
    if (p.assignOnly && part.subs.length && !/[\s"'`$]/.test(e.value) && e.value && free(e.name)) scope.set(e.name, e.value);
    else scope.delete(e.name);
  }
}

function resolve(part, ctx, scope, extras, depth, vars, free, plain) {
  let p = part.subs.length ? placeSubs(part, subValues(part, ctx, scope, extras, depth)) : part;
  const bare = vars && plain.follow && bareAssignment(part);
  const untouched = !p.hasSubstitution && !part.subs.length && !scope.size && !bare && !plain.names.size;
  if (untouched) return p;
  if (vars && scope.size) p = withScope(p, part, scope);
  if (assignsOnly(p, part)) p = { ...p, assignOnly: true };
  if (bare) return followPlain(part, p, ctx, scope, (n) => free(n) && plain.counts.get(n) === 1);
  if (vars) trackEnv(p, part, scope, free);
  return plain.names.size ? unresolved(p, plain.names) : p;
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
// An `xargs` stage with no variable, redirect or substitution of its own.
const plainXargs = (x) => x.words[0] === "xargs" && !x.env.length && !x.redirects.length && !x.hasSubstitution && !x.hasBrace && !x.subs.length;
// The options of `xargs` up to the shell word: the replace string (null for none) and the index of the shell word.
function xargsOptions(words) {
  let repl = null;
  let i = 1;
  for (; i < words.length; i++) {
    const w = words[i];
    if (w === "-I" && words[i + 1] != null) repl = words[++i];
    else if (/^-I./.test(w)) repl = w.slice(2);
    else if (w === "--replace") repl = "{}";
    else if (w.startsWith("--replace=")) repl = w.slice(10);
    else if (w === "-r" || w === "--no-run-if-empty") continue;
    else break;
  }
  return { repl, i };
}
// The script with its placeholder replaced by the item name, or null when the form is not one the broker reads.
function scriptText(script, repl, rest) {
  if (repl != null) {
    if (!/^[^\s'"$`\\]+$/.test(repl) || rest.length) return null;
    return script.split(repl).join(XARGS_ITEM);
  }
  // `sh -c '<script>' name`: the paths arrive as $1…, so every reference must sit in double quotes.
  if (rest.length !== 1 || !/^[\w.-]+$/.test(rest[0])) return null;
  const ref = /\$(?:\{[1-9@*]\}|[1-9@*])/g;
  if ([...script.matchAll(ref)].some((m) => !inDoubleQuotes(script, m.index))) return null;
  return script.replace(ref, XARGS_ITEM);
}
function xargsScript(top, ctx, depth) {
  if (depth >= 3 || top.length !== 2) return null;
  const [producer, x] = top;
  if (!plainXargs(x) || !listsTreePaths(producer, ctx)) return null;
  const { repl, i } = xargsOptions(x.words);
  const [shell, dashC, script, ...rest] = x.words.slice(i);
  if (!/^(?:sh|bash)$/.test(shell ?? "") || dashC !== "-c" || script == null) return null;
  // The script must be one single-quoted word, nothing unquoted next to it: a double-quoted one is expanded by the shell
  // before xargs runs it, and an unquoted part (`'cat '*`) is globbed into file names.
  if (!x.single?.[i + 2]) return null;
  const text = scriptText(script, repl, rest);
  if (text === null) return null;
  const inner = prepare(text, ctx, new Map(), depth + 1);
  if (!inner) return null;
  const all = [...inner.parts, ...inner.extras];
  return all.length && all.every((p) => isReadPart(p, ctx)) ? all : null;
}

// The parts of a command line (a loop written out, substitutions resolved) and, in `extras`, the inner commands of its
// substitutions; null when the line cannot be read.
function prepare(command, ctx, scope = new Map(), depth = 0) {
  const out = writeOut(command, ctx, { readable: (p) => readable(p, ctx) });
  const expanded = out?.text ?? command;
  const tree = parseCommand(expanded);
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
  const free = (name) => !top.some((p) => [...p.words, ...p.env.map((e) => e.value)].some((w) => new RegExp(`\\b${name}\\b`).test(w.replace(REF, (m, a, b) => ((a ?? b) === name ? "" : m))) || (/^-[A-Za-z]/.test(w) && w.endsWith(name))));
  const plain = plainLine(command, out, tree, top, [...scope.keys()].filter((k) => k.startsWith("unres:")).map((k) => k.slice(6)));
  for (const n of plain.names) own.set(`unres:${n}`, "1");
  const parts = top.map((p) => resolve(p, ctx, own, extras, depth, vars, free, plain));
  // A pipeline into `xargs sh -c` whose script is all reads: its commands are judged as units, and the xargs stage is marked.
  const script = tree.kind === "pipeline" && tree.ops.length === 1 && tree.ops[0] === "|" ? xargsScript(top, ctx, depth) : null;
  if (script) {
    extras.push(...script);
    parts[1] = { ...parts[1], xargsOk: true };
  }
  return { tree, parts, extras };
}

// Whether a simple command of a parsed line hides or writes something the broker cannot see: a substitution, a brace
// expansion, a variable that changes how it runs, a file written or a file read from outside.
const unsafePart = (part, ctx, { treeWrites = false } = {}) =>
  part.hasSubstitution || part.hasBrace || (!part.assignOnly && part.env.some((e) => !dataEnv(e, ctx))) ||
  (treeWrites ? !writesIntoTree(part, ctx) : fileWrites(part).length > 0) || fileReads(part).some((r) => !readable(r.target, ctx));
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

// What the part settles before its words are read; undefined when the words must be read (null is a decision: unknown).
function settledPart(part, ctx) {
  // git and gh options that run a command (rebase --exec, alias '!…', core.editor, ...) are judged by that command: a
  // provider is a spawn-agent, anything else is unclassified, so no rule allows it.
  const opts = optionCommands(withoutWrappers(part.words), part.env);
  if (opts.length) return opts.some(spawnsAgent) ? { cap: "spawn-agent" } : null;
  // `codex --version` starts no agent: a read, as long as the part has nothing else (a redirect, a variable, a substitution, a brace).
  if (providerInfoQuery(part.words) && !part.env.length && !part.redirects.length && !part.hasSubstitution && !part.hasBrace) return { cap: "read" };
  // `B=$(<reads>)` runs only the reads inside it (prepare checked them): a read itself.
  if (part.assignOnly) return { cap: "read" };
  if (unsafePart(part, ctx, { treeWrites: true })) return null;
  // A listed command with `--dry-run` changes nothing: a read, as the part's own command only.
  if (dryRunQuery(part, ctx.npmScripts?.npmrcSame)) return { cap: "read" };
  // A help or version lookup is a read before the subcommand's own class (`gh pr create --help` is no `gh-write`), on the
  // same terms: the part's own command, no variable, substitution, brace or redirect to a file.
  if (!part.env.length && !part.hasSubstitution && !part.hasBrace && !part.redirects.some((r) => r.target != null && r.target !== "/dev/null") && helpQuery(part.words, ctx.npmScripts?.npmrcSame)) return { cap: "read" };
  return undefined;
}

// git run on a repository outside the worktree (`-C <dir>`, or after a `cd` out of it) may only read there: a reset,
// commit or push would change a directory the worktree's rules never covered (a `permissions.readable` entry).
const leavesWorktree = (git, ctx) => Boolean(ctx.leaves || (git.dir && !(ctx.worktree && inTree(git.dir, ctx))));

// `git diff|log|show|diff-tree … --output=<file>` (or `--output <file>`): the words without the option and its value, and
// the file. Null for any other command, or when the option appears more than once (the line stays unclassified).
const GIT_OUTPUT_CMDS = new Set(["diff", "log", "show", "diff-tree"]);
function gitOutput(words) {
  if (words[0] !== "git" || !GIT_OUTPUT_CMDS.has(words[1]) || words.includes("--")) return null;
  // `--no-index` has a read shape of its own (noIndexDiff): with --output it stays unclassified, like --ext-diff and --textconv.
  if (words.some((w) => w === "--no-index" || w === "--ext-diff" || w === "--textconv")) return null;
  const at = words.findIndex((w, i) => i > 1 && (w === "--output" || w.startsWith("--output=")));
  if (at < 0) return null;
  const spaced = words[at] === "--output";
  if (spaced && at + 1 >= words.length) return null;
  // A value that starts with `-` may be taken by git as an option's value or as another option: not classified.
  if (spaced && words[at + 1].startsWith("-")) return null;
  // Exactly one `--output` over all the words, the value word too: git may take a bare `--output` as the value of an
  // option before it (`git log --author --output --output=/x`) and still write the second one.
  if (words.filter((w) => w === "--output" || w.startsWith("--output=")).length !== 1) return null;
  const rest = words.filter((_, i) => i !== at && !(spaced && i === at + 1));
  return { rest, target: spaced ? words[at + 1] : words[at].slice("--output=".length) };
}
// Whether the git read's `--output` file is allowed: a plain literal path inside the worktree, on a line that has not left it.
const outputInTree = (target, git, ctx) => !git.dir && !ctx.leaves && !!target && inTree(target, ctx);
// A git read whose only unsafe option is `--output`, with a file outside the worktree (or in its `.git`): refused with a hint.
function outputOutside(git, ctx) {
  const out = gitOutput(git.words);
  if (!out) return false;
  const c = classifyWords(out.rest.join(" "), { ...ctx, npmScripts: null }, out.rest, null);
  if (c?.cap !== "read" || c.redirect) return false;
  // Where git runs is not known (`git -C <dir>`, after a `cd` out, an unknown directory): a relative file keeps today's wait.
  // Only a file that is outside wherever git runs is denied: absolute, home-relative or expanding.
  if (git.dir || ctx.leaves || ("cwd" in ctx && !ctx.cwd)) {
    const t = out.target;
    return t.includes("~") || expands(t) || (t.startsWith("/") && !inTree(t, { ...ctx, cwd: ctx.worktree }));
  }
  return !(ctx.worktree && inTree(out.target, ctx));
}

// The class of the part's words, git's safe global options removed.
function requiresDirectCall(words) {
  return words[0] === "find" || words[0] === "base64" || words[0] === "fold" || APM_VERSION.test(words.join(" "));
}

// Resolve a directory physically from the effective working directory (`ctx.cwd` or `ctx.worktree`) and verify
// that both the lexical path and its real path lie inside the worktree, outside `.git`.
function physicalDir(dir, base, ctx) {
  let cur = path.isAbsolute(dir) ? path.sep : base;
  for (const seg of dir.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      const real = ctx.realpath(cur);
      if (real === null) return null;
      cur = path.dirname(real);
    } else {
      cur = path.join(cur, seg);
    }
  }
  return ctx.realpath(cur);
}
function dirInWorktree(dir, ctx) {
  const base = "cwd" in ctx ? ctx.cwd : ctx.worktree;
  if (!ctx.worktree || ctx.leaves || !base || !ctx.realpath || !dir || /[*?[]/.test(dir) || !inTree(dir, ctx)) return false;
  const realRoot = ctx.realpath(ctx.worktree);
  const realDir = physicalDir(dir, base, ctx);
  if (!realRoot || !realDir || !isInside(realDir, realRoot)) return false;
  if (path.relative(realRoot, realDir).split(path.sep)[0].toLowerCase() === ".git") return false;
  return !ctx.isDir || ctx.isDir(realDir);
}
const goHostTrusted = (host, trustedDomains) => [...GO_MODULE_HOSTS, ...(trustedDomains || [])].some((d) => hostIn(host, d));
function registryQuery(part, ctx) {
  if (part.env.length || ctx.leaves) return null;
  if (ctx.worktree && "cwd" in ctx && ctx.cwd && path.resolve(ctx.cwd) !== path.resolve(ctx.worktree) && !dirInWorktree(".", ctx)) return null;
  const py = pyRegistryQuery(part.words);
  if (py) return py === "uv" && ctx.registryConfig?.uvSame !== true ? null : { cap: "read" };
  const go = goRegistryQuery(part.words);
  if (!go || ctx.registryConfig?.goSame !== true || !goHostTrusted(go.host, ctx.trustedDomains)) return null;
  return go.dir === null || dirInWorktree(go.dir, ctx) ? { cap: "read" } : null;
}

const wrappedDirect = (git) => isQuery(git.words.join(" "), git.words) || requiresDirectCall(git.words);

function classifyGit(part, git, ctx) {
  const same = git.words.length === part.words.length;
  // A git read told to write its output to a file in the worktree is a write there, as a redirect would make it.
  const out = same ? gitOutput(git.words) : null;
  if (out) {
    const c = classifyWords(out.rest.join(" "), { ...ctx, npmScripts: null }, out.rest, null);
    return c?.cap === "read" && !c.redirect && outputInTree(out.target, git, ctx) ? { cap: "write", redirect: true } : null;
  }
  // `npm run`, the paseo/npm/go/python queries, `find` and `base64` are judged only as the part's own command: a wrapper (`env`, `xargs`) adds words or env that the pattern never saw.
  if (!same && wrappedDirect(git)) return null;
  const reg = same ? registryQuery(part, ctx) : null;
  if (reg) return reg;
  const c = classifyWords(git.words.join(" "), same ? ctx : { ...ctx, npmScripts: null }, git.words, same ? literalWords(part) : null);
  // No command behind `xargs` has a class from its visible words: the stdin words (`sort -o <path>`, a second `uniq` operand, a file for `cat`) are not visible here. The `xargs sh -c` form is approved through `xargsOk`, not through this class.
  // An apm-flow command keeps a manifest deny for its visible words, but never an approval: `xargs` can add the subcommand (`echo merge 1 | xargs apm-flow`). `judge` makes it wait.
  if (!same && throughXargs(part.words)) return c && "apm" in c ? { ...c, xargs: true } : null;
  return c && ["git", "push"].includes(c.cap) && leavesWorktree(git, ctx) ? null : c;
}

// What the node apm-flow script check (trustedApmScript) cannot see from the words of the command alone.
// `rewritten`: a variable, a substitution or a brace changed the words. `dirUnknown`: a wrapper option moves the directory
// (`env -C`, `--chdir`, `-S`), or the line has a `cd` that the broker did not follow (no ctx.cwd).
function apmScriptFacts(part, ctx) {
  const front = part.words.slice(0, part.words.length - withoutWrappers(part.words).length);
  const rewritten = !!(part.rewritten || part.braced || part.hasBrace);
  const dirUnknown = front.some((w) => /^(?:-C|--chdir|-S|--split-string)/.test(w)) || (ctx.staysPut === false && !("cwd" in ctx));
  return rewritten || dirUnknown ? { ...ctx, apmScript: { rewritten, dirUnknown } } : ctx;
}

function runnerPath(file, ctx) {
  if (file.startsWith("/") || file.split("/").some((part) => part.startsWith("-")) || !treePath(file, ctx)) return false;
  if (!ctx.realpath) return true;
  const root = ctx.realpath(ctx.worktree);
  const target = realOrAncestor(path.resolve(ctx.cwd ?? ctx.worktree, file), ctx);
  return !!root && !!target && isInside(target, root) && !inGitDir(target, { worktree: root });
}

function directTest(part, ctx) {
  return !part.env.length && !ctx.leaves && !part.rewritten && testRunner(part.words, (file) => runnerPath(file, ctx));
}

function classifyPart(part, ctx0) {
  const settled = settledPart(part, ctx0);
  if (settled !== undefined) return settled;
  if (!plainTiming(part.words)) return null;
  const ctx = apmScriptFacts(part, ctx0);
  const stripped = stripGitGlobals(withoutWrappers(part.words));
  if (!stripped || (stripped.dir && !readable(stripped.dir, ctx))) return null;
  const words = withoutNodeProfiling(stripped.words, (d) => inScratch(d, ctx));
  const git = words === stripped.words ? stripped : { ...stripped, words };
  const c = directTest(part, ctx) ? { cap: "test" } : classifyGit(part, git, ctx);
  // A profile is a file the command writes: like a redirect, it needs the role's `write`.
  const profiles = words !== stripped.words;
  if (fileWrites(part).length === 0) return profiles && c && "apm" in c ? (c.apm ? { ...c, redirect: true } : null) : c;
  // An apm-flow command keeps its manifest entry; `judge` asks the role for `write` as for any other redirect.
  if (c && "apm" in c) return c.apm && writesIntoTree(part, ctx) ? { ...c, redirect: true } : null;
  return c && ["read", "gh-read"].includes(c.cap) ? { cap: "write", redirect: true } : null;
}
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
const awkRead = (words, literal, ctx) => awkReadOf(words, literal, (f) => readable(f, ctx));

function foldFilter(words) {
  for (let i = 1; i < words.length; i++) {
    const option = words[i];
    if (/^(?:-[bs]+|--bytes|--spaces|-[bs]*w\d+|--width=\d+)$/.test(option)) continue;
    if (/^(?:-[bs]*w|--width)$/.test(option) && /^\d+$/.test(words[++i])) continue;
    return false;
  }
  return true;
}

function byProgram(words, literal, ctx) {
  if (!words) return undefined;
  if (words[0] === "fold" && foldFilter(words)) return { cap: "read" };
  if (/^(?:awk|gawk|mawk)$/.test(words[0])) return awkRead(words, literal, ctx) ? { cap: "read" } : null;
  if (words[0] === "find") {
    const starts = findStarts(words, literal);
    return starts && starts.every((s) => readable(s, ctx)) ? { cap: "read" } : null;
  }
  if (words[0] === "jq") return jqRead(words, literal, (f) => readable(f, ctx)) ? { cap: "read" } : null;
  if (words[0] === "[" || words[0] === "test") return testRead(words, ctx);
  return undefined;
}

// commands.test, commands.setup, every configured check (config `checks`) and every verification command: the command
// itself or with arguments.
function isConfiguredTest(cmd, ctx, words = null, literal = null) {
  const checks = checkEntries(ctx.checks).map((c) => c.command);
  const configured = [ctx.commands?.test, ctx.commands?.setup, ...checks];
  if (configured.some((c) => typeof c === "string" && c && (cmd === c || cmd.startsWith(`${c} `)))) return true;
  const verification = Array.isArray(ctx.verification) ? ctx.verification : [];
  return verification.some((v) => typeof v?.command === "string" && v.command && (words ? verificationWords(v.command, words, literal) : verificationRe(v.command).test(cmd)));
}

// Whether a command of a known class is still refused for what its words ask: a browser or an environment dump of gh, a
// read option that writes or runs something, or a path that is not readable.
// `git diff --no-index a b` with exactly two path operands is a read of those paths (checked as every path word is); the
// option stays unsafe for any other command or shape, where it reads any file.
const noIndexDiff = (cmd, words) => {
  const w = words || cmd.split(/\s+/);
  return w[0] === "git" && w[1] === "diff" && !w.includes("--") && w.slice(2).filter((x) => !x.startsWith("-")).length === 2;
};
const readUnsafe = (cmd, words) => READ_UNSAFE.test(noIndexDiff(cmd, words) ? cmd.replace(/\s--no-index\b/g, "") : cmd);
const refused = (c, cmd, words, ctx) =>
  (c === "gh-read" && (GH_WEB.test(cmd) || (GH_TEMPLATE.test(cmd) && GH_ENV.test(cmd)))) ||
  (c === "read" && (readUnsafe(cmd, words) || SORT_WRITE.test(cmd) || !pathWords(cmd, words).every((w) => readable(w, ctx))));

// The first listed command shape the line matches; null when none does.
function byShape(cmd, ctx, words) {
  const hit = CLASSIFIERS.find(([re]) => re.test(cmd));
  if (!hit) return null;
  const [re, cap] = hit;
  if (re === NPM_VIEW && (ctx.npmScripts?.npmrcSame !== true || (words && !npmViewQuery(words)))) return null; // the registry may come from a changed .npmrc
  const c = cap === "gh-api" ? ghApiCap(cmd) : cap;
  if (refused(c, cmd, words, ctx)) return null;
  return GIT_PIN.test(cmd) ? { cap: c, pin: true } : { cap: c };
}

function classifyWords(cmd, ctx, words = null, literal = null) {
  const command = apmFlowCommand(cmd, words);
  const apm = command && trustedApmScript(cmd, ctx, words) ? command : null;
  // `apm-flow [<cmd> [<sub>]] --help|-h` prints the usage and exits before the command runs (bin/cli.mjs checkArgs).
  if (apm && APM_VERSION.test(cmd)) return { apm: lookup("version"), name: "version" };
  if (apm && APM_HELP.test(cmd)) return { apm: lookup("help"), name: "help" };
  if (apm) return { apm: lookup(apm[0], apm[1]), name: apm.filter(Boolean).join(" ") };
  const program = byProgram(words, literal, ctx);
  if (program !== undefined) return program;
  if (isConfiguredTest(cmd, ctx, words, literal)) return { cap: "test" };
  const npmRun = npmRunScript(words, ctx);
  if (npmRun) return npmRun;
  if (sedPrint(words || cmd.split(/\s+/))) return pathWords(cmd, words).every((w) => readable(w, ctx)) ? { cap: "read" } : null;
  // `cd`, `cd -`, `cd -P`, `cd --`: home or the previous directory, not a readable directory.
  if (/^cd(?: |$)/.test(cmd) && !cdTarget(words || cmd.split(/\s+/))) return null;
  return byShape(cmd, ctx, words);
}
// A read that only a redirect into a file makes unsafe: the part is a `read` or `gh-read` with its file redirects taken
// away, and has no substitution, brace or non-data variable. Returns the target words, or null for any other part.
const isPlainRead = (c) => !!c && !("apm" in c) && (c.cap === "read" || c.cap === "gh-read");
function redirectedRead(part, ctx) {
  const writes = fileWrites(part);
  if (!writes.length) return null;
  const bare = { ...part, redirects: part.redirects.filter((r) => !writes.includes(r)) };
  return !unsafePart(bare, ctx) && isPlainRead(classifyPart(bare, ctx)) ? writes.map((r) => r.target) : null;
}
// The words of a part that may name a file: not the command, and not a script or pattern. The word after the program of
// `awk`, `jq`, `sed`, `grep` and `rg`, up to the first word that is no option, is text or code (`awk '/tmp/{system("id")}'`).
// The value of `-e`, `-f`, `-F`, `-v` and their long forms is text or a program too.
const SCRIPT_READS = /^(?:awk|gawk|mawk|jq|sed|grep|egrep|fgrep|rg)$/;
const VALUE_OPTION = /^(?:-[A-Za-z]*[efFv]|--(?:expression|regexp|file|assign|arg|argjson))$/;
// A file word has plain path characters only: program text has a space, a quote, a brace or a `;` (`awk -F : '/tmp/;{…}'`).
const PATHISH = /^(?:\$\{?TMPDIR\}?)?[\w./+@%:=,-]*$/;
function fileWordAt(words, i, first) {
  if (i <= first || !PATHISH.test(words[i])) return false;
  if (!SCRIPT_READS.test(path.basename(words[first]))) return true;
  let script = first + 1;
  while (script < words.length && words[script].startsWith("-")) script++;
  return i > script && !VALUE_OPTION.test(words[i - 1]);
}
// A plain read that names a path in the system temporary area which the run may not read: the part is a read once
// each such word is replaced by a readable one. Words the run may read (its own task output) stay as they are.
function tempRead(part, ctx) {
  const first = part.words.length - withoutWrappers(part.words).length;
  let hit = false;
  const words = part.words.map((w, i) => (fileWordAt(part.words, i, first) && inTempArea(w, ctx) && !readable(w, ctx) ? ((hit = true), ".") : w));
  return hit && isPlainRead(classifyPart({ ...part, words }, ctx));
}

export { CLASSIFIERS, SPAWN_AGENT, SPAWN_AGENT_TEXT, ghApiCap, classifyPart, outputOutside, prepare, redirectedRead, tempRead, unsafePart };
