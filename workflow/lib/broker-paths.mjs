// Path facts of the permission broker (spec: workflow/spec/permissions.md): what a word expands to, which paths a
// run may read or write, and where a command's path words are. Pure, like broker.mjs; this module imports no other
// broker module.
import path from "node:path";
import { sedPrint as sedPrintOf } from "./broker-sed.mjs";
import { LOADER_ENV } from "./broker-vars.mjs";
import { HARMLESS_EDITOR, PROGRAM_ENV } from "./rules.mjs";
import { ownTaskDirs, ownTaskIn } from "./task-dir.mjs";
import { isInside } from "./paths.mjs";
import { MemoMap } from "./memo-map.mjs";
import { dotGlob } from "./shell-loop.mjs";

// sort writes with -o / --output, runs a program with --compress-program and writes temporary files with -T. Short flags
// may be bundled (`-no x`, `-nT/tmp`) and long ones abbreviated (`--o`, `--compress`, `--te`).
const SORT_WRITE = /^sort\b.*\s(?:-[A-Za-z]*[oT]|--(?:o|co|te))|^file\b.*\s(?:-[A-Za-z]*f\b|--files-from)/;
// Read commands that write or run something: git's --output / --no-index (reads any file), rg --pre and --hostname-bin
// (run a program), and git grep's -O / --open-files-in-pager (runs a program; `-O` is anchored to git grep because
// `ls -O` is a plain read).
// Also the options that follow symlinks inside a named directory (rg -L/--follow, grep -R/-S/--dereference-recursive,
// diff -r): the words name only the directory, so a planted link would reach a file the path check never sees.
const FOLLOW_LINKS = /\s(?:--follow\b|--dereference-recursive\b)|^rg\b.*\s-[A-Za-z]*L|^grep\b.*\s-[A-Za-z]*[RS]|^diff\b(?!.*--no-dereference).*\s(?:-[A-Za-z]*r|--recursive\b)/;
const READ_UNSAFE = new RegExp(`\\s(--output\\b|--files0-from\\b|--files-from\\b|--no-index\\b|--pre\\b|--pre-glob\\b|--hostname-bin\\b|--ext-diff\\b|--textconv\\b)|^git grep\\b.*\\s(?:-[A-Za-z0-9]*O|--op)|${FOLLOW_LINKS.source}`);

// Whether a word (quotes removed) holds something the shell expands: a backtick, or a `$` before a name, a digit, a
// special parameter, `{` or `(`. A `$` before anything else stays literal (`grep "^$"`, `sed 's/x$//'`).
const EXPANDS = /`|\$[A-Za-z_0-9{(@*#?!$-]/;
// Pure arithmetic `$((l-6))` expands to a number and runs nothing: it counts as the plain word `0`.
const ARITH = /\$\(\([\w\s+\-*/%()<>=!&|^~?:,]*\)\)/g;
const expands = (w) => EXPANDS.test(w.replace(ARITH, "0"));
// Whether every path a read names lies in the run's worktree, the repository, the APM state or the kit the agent
// follows (ctx.worktree, ctx.repo, ctx.state, ctx.kit: its provider's skills and agents directories, the apm-flow package). Relative paths are taken from the worktree (the run's working directory); a path the shell would
// expand ($VAR, ~) is never inside.
// The run's own Claude project directory (~/.claude/projects/<worktree path with / and . as ->): its tool-results files
// hold the output of its own earlier tool calls, which the agent may read again.
export const ownProjectDir = (ctx) => (ctx.worktree && ctx.home ? path.join(ctx.home, ".claude", "projects", ctx.worktree.replace(/[/.]/g, "-")) : null);
// The supervisor's auto-memory directory is ctx.memoryDir (set by brokerContext from the provider adapter).
// Whether a path word names a file in ctx.memoryDir: no `..`, nothing the shell expands or globs, and by ctx.realpath
// (the caller's disk check) the file, or its directory for a new file, resolves inside the directory's real path, so a
// symlink that points out of the directory is refused. `cwd` is the directory a relative word is taken from.
export function inMemoryDir(word, ctx, cwd) {
  if (!ctx.memoryDir || !ctx.realpath || !word || expands(word) || /[*?[~]/.test(word) || word.split("/").includes("..")) return false;
  const file = path.isAbsolute(word) ? path.resolve(word) : cwd ? path.resolve(cwd, word) : null;
  if (!file || !isInside(file, ctx.memoryDir) || file === path.resolve(ctx.memoryDir)) return false;
  const root = ctx.realpath(ctx.memoryDir);
  const real = ctx.realpath(file);
  // A name that does not resolve but exists is a dangling symlink: a write through it would create its target.
  if (real === null && ctx.lexists?.(file) !== false) return false;
  const parent = real ?? ctx.realpath(path.dirname(file));
  return !!root && !!parent && isInside(parent, root);
}
// The run's own background task output directory (task-dir.mjs) is readable too, read-only like ctx.readOnly.
// ctx.readOnly: directories a read may name but a script may not run from, a path may not be loaded from (NODE_PATH) and
// that may hold symlinks to anywhere (the global npm root): a path there must have no `..` and, by ctx.realpath (the
// caller's disk check; without it nothing there is readable), must resolve to a file inside the same directory.
// ctx.worktrees (the supervisor's recorded run worktrees) are checked the same way: another agent's worktree may hold a symlink to a credential.
const readableIn = (file, p, ctx) => [...(ctx.readOnly || []), ...(ctx.worktrees || []), ...(ctx.memoryDir ? [ctx.memoryDir] : [])].some((d) => {
  if (!isInside(file, d) || !ctx.realpath || p.split("/").includes("..")) return false;
  const real = ctx.realpath(file);
  const root = ctx.realpath(d);
  return !!real && !!root && isInside(real, root);
});
// The built-in skills directories hold third-party content (plugins), which may hold symlinks to anywhere: like
// ctx.readOnly, a path there has no `..` and resolves, by ctx.realpath, to a file inside the directory's real path.
const skillsIn = (file, p, ctx) => (ctx.readable || []).some((r) => {
  if (!r.checked || !isInside(file, r.dirs[0]) || !ctx.realpath || p.split("/").includes("..")) return false;
  const real = ctx.realpath(file);
  return !!real && isInside(real, r.dirs.at(-1));
});
// `~` and `~/x` are the home directory (ctx.home), as the shell expands them; `~user` is not. Returns the path with the
// home directory written in, or null for a `~` form that is not known.
const withHome = (p, ctx) => {
  if (!p.startsWith("~")) return p;
  return ctx.home && (p === "~" || p.startsWith("~/")) ? path.join(ctx.home, p.slice(1)) : null;
};
// The maintainer's `permissions.readable` directories are read-only like ctx.readOnly: a NODE_PATH may not load from them.
// The state directory is also readable by its real path (engine.dir may be a symlink).
const readableDirs = (ctx, readOnly) => {
  const own = ownProjectDir(ctx);
  const configured = readOnly ? (ctx.readable || []).filter((r) => !r.checked).flatMap((r) => r.dirs) : [];
  return [ctx.worktree, ctx.repo, ctx.state, ctx.state && ctx.realpath && realRoot(ctx.state, ctx), own, ...(ctx.kit || []), ...configured].filter(Boolean);
};
const hasReadOnlyDirs = (ctx) => Boolean(ctx.memoryDir || ctx.readOnly?.length || ctx.worktrees?.length || ctx.readable?.length || ownTaskDirs(ctx).length);
// The absolute path of a word: a relative one is taken from the directory the line is in (ctx.cwd) or the run's worktree;
// null when there is no such directory.
const absoluteOf = (full, ctx) => {
  if (path.isAbsolute(full)) return path.resolve(full);
  const base = "cwd" in ctx ? ctx.cwd : (ctx.worktree || ctx.repo || ctx.state);
  return base ? path.resolve(base, full) : null;
};
const inReadOnly = (file, p, ctx) => readableIn(file, p, ctx) || skillsIn(file, p, ctx) || ownTaskIn(file, p, ctx);
// Real paths of the readable root directories, cached per realpath function: the roots do not change during a run. A
// root that does not resolve is not cached (it may be created later).
// The inner map is capped: the realpath function is module-level in the engine, so the WeakMap frees nothing.
const ROOT_CACHE_MAX = 256;
const rootCache = new WeakMap();
const realRoot = (d, ctx) => {
  let m = rootCache.get(ctx.realpath);
  if (!m) rootCache.set(ctx.realpath, (m = new MemoMap(ROOT_CACHE_MAX)));
  if (m.has(d)) return m.get(d);
  const r = ctx.realpath(d);
  if (r !== null) m.set(d, r);
  return r;
};
// The path a word names with every `..` taken physically: a `..` after a symlink goes to the link target's parent.
const physicalPath = (full, ctx) => {
  let cur = path.isAbsolute(full) ? path.sep : "cwd" in ctx ? ctx.cwd : (ctx.worktree || ctx.repo || ctx.state);
  if (!cur) return null;
  for (const seg of full.split("/")) {
    if (seg === "" || seg === ".") continue;
    cur = seg === ".." ? path.dirname(ctx.realpath(cur) ?? cur) : path.join(cur, seg);
  }
  return cur;
};
// The real path of a file, or of its nearest existing ancestor when it does not exist (a new file, a glob word).
export const realOrAncestor = (file, ctx) => {
  for (let f = file; ; f = path.dirname(f)) {
    const r = ctx.realpath(f);
    if (r !== null || path.dirname(f) === f) return r;
  }
};
// A file lexically in the worktree, repository or state directory is readable only when its real path is inside the
// real path of a readable directory, so a symlink planted in PR content cannot reach a file outside them.
// The state directory counts by its real path too (engine.dir may be a symlink).
const realReadable = (file, dirs, ctx) => {
  const lexical = [ctx.worktree, ctx.repo, ctx.state, ctx.state && realRoot(ctx.state, ctx)].filter((d) => d && isInside(file, d));
  if (!lexical.length) return true;
  // A directory that does not exist yet has no real path to compare: the lexical match stands.
  if (lexical.every((d) => realRoot(d, ctx) === null)) return true;
  const real = realOrAncestor(file, ctx);
  return real !== null && dirs.some((d) => { const r = realRoot(d, ctx); return r !== null && isInside(real, r); });
};
// A glob word: the shell expands it to the files that exist, so each match must pass the real-path check, not the
// literal prefix. ctx.glob (the caller's disk check) returns the matches, or null for more than it will list; without
// it the check falls back to the nearest existing ancestor of the word.
const GLOB = /[*?[]/;
const globReadable = (file, dirs, ctx) => {
  if (!ctx.glob) return realReadable(file, dirs, ctx);
  const matches = ctx.glob(file);
  if (matches === null) return false;
  return matches.length ? matches.every((m) => realReadable(m, dirs, ctx)) : realReadable(file, dirs, ctx);
};
const readable = (p, ctx, { readOnly = true } = {}) => {
  const dirs = readableDirs(ctx, readOnly);
  if (!dirs.length && !(readOnly && hasReadOnlyDirs(ctx))) return false;
  if (expands(p)) return false;
  const full = withHome(p, ctx);
  let file = full === null ? null : absoluteOf(full, ctx);
  if (!file) return false;
  if (ctx.realpath && full.split("/").includes("..")) file = physicalPath(full, ctx) ?? file;
  if (dirs.some((d) => isInside(file, d)) && (!ctx.realpath || (GLOB.test(file) ? globReadable(file, dirs, ctx) : realReadable(file, dirs, ctx)))) return true;
  return readOnly && inReadOnly(file, p, ctx);
};
// The readable entry ({ entry, source, dirs }) that makes `p` readable, or null (for `permissions explain`).
export const readableMatch = (p, ctx) => {
  if (!ctx.readable?.length || expands(p)) return null;
  const full = withHome(p, ctx);
  if (full === null) return null;
  const file = path.resolve(ctx.worktree || ctx.repo || ctx.state || "/", full);
  return ctx.readable.find((r) => r.dirs.some((d) => isInside(file, d))) ?? null;
};
export const readableEntry = (p, ctx) => readableMatch(p, ctx)?.entry ?? null;
export { pathWords };
// The arguments of a read command that may be paths: every word but the command itself, quotes removed; an option
// that carries a value (`--file=x`, `-f/etc/x`) contributes that value.
const TEXT_ONLY = /^(echo|printf|true|which|basename|dirname|sleep)\b/;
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
const FILE_READ_SUBJECT = /^(?:Read|NotebookRead|read_file|view_file)(?: |$)/;
const readTarget = (req) => (req.path ?? (FILE_READ_SUBJECT.test(req.subject || "") ? null : "."));
// `$PWD` is the worktree while no part of the line changes directory (ctx.staysPut, from unitsOf).
const withPwd = (v, ctx) => (ctx.staysPut && ctx.worktree ? v.replace(/\$\{PWD\}|\$PWD(?![A-Za-z0-9_])/g, ctx.worktree) : v);
// Whether a path (absolute, inside the worktree) lies in the worktree's `.git`. The first component is compared without
// case: the file systems macOS and Windows use by default treat `.GIT` as `.git`.
const inGitDir = (file, ctx) => path.relative(ctx.worktree, file).split(path.sep)[0].toLowerCase() === ".git";
const sedPrint = (words) => sedPrintOf(words, (s) => expands(s.replace(ARITH, "0")));
// The directory a `cd`/`pushd` goes to: its first word that is not an option or `--`; `-` (the previous directory) or none
// (home) is not a known target, so null.
// zsh's `cd old new` swaps `old` for `new` in the directory name: more than one such word is no known target.
const cdTarget = (words) => {
  const targets = words.slice(1).filter((w) => w !== "--" && !(w.startsWith("-") && w !== "-"));
  return targets.length === 1 && targets[0] !== "-" ? targets[0] : null;
};
// A path the broker knows lies outside every readable directory: nothing in it expands (`$VAR`, `~user`).
const knownOutside = (p, ctx) => !!ctx.worktree && p !== "/dev/null" && !expands(p) && !(p.startsWith("~") && p !== "~" && !p.startsWith("~/")) && !readable(p, ctx);
// (`uniq` is not here: with a second path word it writes it, and these checks only read path words.)
const PLAIN_READS = /^(cat|head|tail|wc|ls|grep|rg|stat|file|diff|sort|cut|sed|sleep|cmp|md5)$/;
// The start paths of a `find` that only lists names, or null for any other form. No option before the start paths (`-L`,
// `-H`, `-P`), and only predicates that neither write, run a program nor read another file: a name or path pattern, a type,
// a depth, `-print`, `-print0` and the operators. `-newer`, `-exec`, `-delete`, `-fprint` and the rest are not listed.
const FIND_PATTERN = /^-(?:name|iname|path|ipath)$/;
const FIND_FLAG = /^(?:-print0?|-not|!|-o|-a|-or|-and)$/;
// A word with a glob character must be quoted (`literal`): the shell expands an unquoted one into the file names of the
// directory, and a file named `-delete` or `-exec` would then become a predicate of the `find`.
const findStarts = (words, literal) => {
  if (words[0] !== "find") return null;
  if (words.some((w, i) => i > 0 && /[*?[]/.test(w) && !literal?.[i])) return null;
  let i = 1;
  const starts = [];
  while (i < words.length && !words[i].startsWith("-") && words[i] !== "!" && words[i] !== "(") starts.push(words[i++]);
  for (; i < words.length; i++) {
    const w = words[i];
    if (FIND_PATTERN.test(w)) { if (++i >= words.length) return null; }
    else if (w === "-type") { if (!/^[fdl]$/.test(words[++i] ?? "")) return null; }
    else if (/^-(?:max|min)depth$/.test(w)) { if (!/^\d+$/.test(words[++i] ?? "")) return null; }
    else if (!FIND_FLAG.test(w)) return null;
  }
  return starts.length ? starts : ["."];
};
// A path word the run may name when a command writes: inside the worktree (or /dev/null), nothing that expands.
// Never the worktree's `.git` (a `cd` into it would make every later relative word name a repository file), and no glob
// that could match it (`.gi?`).
const inTree = (w, ctx) => {
  if (w === "/dev/null") return true;
  const base = "cwd" in ctx ? ctx.cwd : ctx.worktree;
  if (!ctx.worktree || !base || w.includes("~") || expands(w) || dotGlob(w)) return false;
  const file = path.resolve(base, w);
  return isInside(file, ctx.worktree) && !inGitDir(file, ctx);
};

// Whether a path word names a place in the system temporary area: ctx.tmp and the real paths of its entries (macOS /tmp
// is a link), or a literal `$TMPDIR` / `${TMPDIR}` prefix. Nothing else may expand, and no `..` stays in the word.
const TMPDIR_WORD = /^\$(?:TMPDIR|\{TMPDIR\})(\/.*)?$/;
const inTempArea = (w, ctx) => {
  if (!ctx.tmp?.length || w.includes("~") || w.split("/").includes("..")) return false;
  const m = TMPDIR_WORD.exec(w);
  if (m) return !expands(m[1] ?? "");
  if (expands(w) || !path.isAbsolute(w)) return false;
  const file = path.resolve(w);
  return ctx.tmp.flatMap((t) => [t, ctx.realpath?.(t)]).filter(Boolean).some((d) => isInside(file, d));
};
// Whether an absolute path word lies in one of the supervisor's recorded run worktrees (ctx.worktrees).
const inRecordedWorktree = (w, ctx) => path.isAbsolute(w) && !w.includes("~") && !expands(w) && (ctx.worktrees || []).some((d) => isInside(path.resolve(w), d));

export { ARITH, FOLLOW_LINKS, inRecordedWorktree, inTempArea, PLAIN_READS, READ_UNSAFE, SORT_WRITE, cdTarget, dataEnv, expands, findStarts, inGitDir, inScratch, inTree, knownOutside, readable, readTarget, sedPrint, withPwd };
// Whether a `NAME=value` in front of a command only sets data. A harmless editor (`GIT_EDITOR=true`) is data. NODE_PATH
// is data when every `:`-separated entry is a readable directory (not a read-only one: node loads code from it). Any
// other value may not expand, except `$PWD`, and a value that is a path (starts with `/` or `.`, has a `..` segment or a
// `~`) must lie in the worktree: a name the list does not know may still hold a program or an output file.
// A literal relative path that lies in the worktree's `.apm/tmp` (nothing expands, no `~`, no `..`), on a line that has
// not left the worktree. Names the scratch directories a state, cache or data variable and a profiler may use.
const inScratch = (value, ctx) => {
  const base = "cwd" in ctx ? ctx.cwd : ctx.worktree;
  if (!ctx.worktree || !base || ctx.leaves || !value || value.startsWith("/") || value.includes("~") || expands(value) || value.split("/").includes("..")) return false;
  return isInside(path.resolve(base, value), path.join(ctx.worktree, ".apm", "tmp"));
};
// Where git, gh and apm-flow keep state, cache and data: a scratch directory when it is in `.apm/tmp`. XDG_CONFIG_HOME
// stays a loader variable: git and gh read programs (`core.fsmonitor`, aliases) from the config it names.
const SCRATCH_ENV = /^XDG_(?:STATE|CACHE|DATA)_HOME$/;
const dataEnv = (e, ctx) => {
  if (PROGRAM_ENV.test(e.name)) return HARMLESS_EDITOR.test(e.value.trim());
  if (SCRATCH_ENV.test(e.name)) return inScratch(e.value, ctx);
  if (LOADER_ENV.test(e.name)) return false;
  const value = withPwd(e.value, ctx);
  if (e.name === "NODE_PATH") return value.split(":").every((d) => d !== "" && readable(d, ctx, { readOnly: false }));
  if (expands(value)) return false;
  const pathLike = /^[/.]/.test(value) || value.includes("~") || value.split("/").includes("..");
  return !pathLike || value === "/dev/null" || (!!ctx.worktree && !value.includes("~") && isInside(path.resolve(ctx.worktree, value), ctx.worktree));
};
