// Written-out `for` loops for the permission broker (spec: workflow/spec/permissions.md): a loop over literal words is
// judged as the commands it runs, once per word.
import path from "node:path";
import { parseCommand, quoteEnd, simples, subEnd } from "./parse-cmd.mjs";
import { neverFollow } from "./broker-vars.mjs";
import { isInside } from "./paths.mjs";

const SHELL_PATH = /^(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh)$/;
// Unwrap a plain single-string `<shell> -c` / `-lc` wrapper (sh, bash, zsh, with or without /bin/ or /usr/bin/).
export function unwrapShellC(command) {
  const tree = parseCommand(command);
  if (!tree || tree.kind !== "simple" || tree.env.length || tree.redirects.length || tree.hasSubstitution || tree.hasBrace) return null;
  if (tree.words.length !== 3 || !SHELL_PATH.test(tree.words[0]) || !/^-[a-z]*c$/.test(tree.words[1])) return null;
  if (!tree.single?.[2] && !tree.plain?.[2]) return null;
  return tree.words[2];
}

// A glob with a path component that starts with `.` and holds a glob character can match `..`.
export const dotGlob = (w) => w.split("/").some((c) => c.startsWith(".") && /[*?[]/.test(c));

// How the character at `at` of a shell text is quoted: "single", "double" or "" (single quotes and escapes respected; the
// text of a `$(..)` starts unquoted again, even inside double quotes).
function quoteAt(text, at) {
  let dq = false;
  const subs = []; // one entry per open `$(`: the enclosing quote state and the paren depth
  for (let i = 0; i < at; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (!dq && c === "'") { const end = text.indexOf("'", i + 1); if (end < 0 || end >= at) return end < 0 ? "" : "single"; i = end; }
    else if (c === "$" && text[i + 1] === "(") { subs.push({ dq, depth: 0 }); dq = false; i++; }
    else if (c === '"') dq = !dq;
    else if (subs.length && !dq && c === "(") subs.at(-1).depth++;
    else if (subs.length && !dq && c === ")") { if (subs.at(-1).depth === 0) dq = subs.pop().dq; else subs.at(-1).depth--; }
  }
  return dq ? "double" : "";
}
export const inDoubleQuotes = (text, at) => quoteAt(text, at) === "double";

// The words of a loop are bare (optionally wrapped in one pair of quotes): no quote, backslash, space or shell
// metacharacter inside, so pasting one into the body cannot open a quote or start a command. The variable name is
// lowercase: `IFS`, `PATH`, `HOME` and the other variables the shell itself reads are never a loop variable.
const BARE = /^[\w./:@=+%,*?-]+$/;
// A list word of a `for` loop is bare text, optionally with quoted parts, and may name the variable of an enclosing loop
// (`$d`, `${d}`): it is filled in, and checked as a bare word, when the loop is written out.
// `_` is never a loop variable: the shell sets `$_` again after every command, to that command's last argument.
const NAME = String.raw`(?!_(?![a-z0-9_]))[a-z_][a-z0-9_]*`;
const REF = String.raw`\$${NAME}(?!\w)|\$\{${NAME}\}`;
const WCH = String.raw`[\w./:@=+%,*?-]|${REF}`;
const FOR_WORD = String.raw`(?:${WCH}|"(?:${WCH})+")+|'[\w./:@=+%,*?-]+'`;
const FOR_HEAD = new RegExp(String.raw`^for (${NAME}) in ((?:${FOR_WORD})(?: +(?:${FOR_WORD}))*)$`);
const LIST_TOKEN = /(?:"[^"]*"|'[^']*'|[^\s"'])+/g;
const REF_IN_WORD = new RegExp(String.raw`\$\{(${NAME})\}|\$(${NAME})`, "g");
// `$(basename $v)` / `$(basename "$v")`: [1..4] the variable name.
const BASENAME_SUB = /\$\(basename +(?:"\$\{(\w+)\}"|"\$(\w+)"|\$\{(\w+)\}|\$(\w+))\)/g;
// `for NAME in $(ls [-1ArtScu...] [dir] [| head -N])`: [2] the options, [3] the directory.
const LS_HEAD = /^for ((?!_(?![a-z0-9_]))[a-z_][a-z0-9_]*) in \$\(ls((?: +-[1ArtScu]+)*)(?: +([\w./:@=+%,~][\w./:@=+%,~-]*))?(?: *\| *head +(?:-n +|-)[1-9]\d*)?\)$/;
const DIR_WORD = /^[\w./:@=+%,~][\w./:@=+%,~-]*$/;
// `for NAME in $(<command>)`: [1] the name, [2] the command (its `$(` must close at the last character: checked with subEnd).
const SUB_HEAD = new RegExp(String.raw`^for (${NAME}) in \$\((.+)\)$`);
// What `$NAME` of a substitution loop stands for: opaque text, so it is never a path (see limitSub).
const SUB_ITEM = "apm-subst-item";
// The options of a `grep` before a `--` that take no value: a word after `--` is then the pattern, not a file.
// (`rg` is not a LIST_PROGRAMS program, so a body with it is not written out.)
const GREP_FLAGS = /^-[rRqFiwxvclLnshHIaEGPozZbTuU]+$/;
// A listed file name may look like an option (`--files0-from=x`): where the body uses `$NAME`, it only runs these.
const LIST_PROGRAMS = new Set(["cat", "head", "tail", "wc", "grep", "ls", "stat", "echo", "printf", "tr", "cut"]);
const readOnlyPrograms = (cmd) => {
  const tree = parseCommand(cmd);
  return !!tree && simples(tree).every((s) => (!s.hasSubstitution || s.subsReadable) && (!s.words.length || LIST_PROGRAMS.has(s.words[0])) && s.subs.every((sub) => readOnlyPrograms(sub.text)));
};
// A `until`/`while` loop is read only as a wait: its condition and body are read-only programs (as LIST_PROGRAMS, plus
// `grep`, `sleep N`, and a `[ … ]` / `test …` condition) with no substitution, redirect (but `2>/dev/null`) or leading assignment, so
// repeating them runs nothing new. The broker judges each emitted `[`/`test` itself: its file operand must be readable.
const WAIT_PROGRAMS = new Set([...LIST_PROGRAMS, "grep", "sleep", "[", "test"]);
const waitOnly = (cmd) => {
  const tree = parseCommand(cmd);
  return !!tree && simples(tree).every((s) => s.words.length && !s.hasSubstitution && s.redirects.every((r) => r.op === "2>" && r.target === "/dev/null") && !s.env.length && WAIT_PROGRAMS.has(s.words[0]) && (s.words[0] !== "sleep" || (s.words.length === 2 && /^\d+$/.test(s.words[1]))) && (s.words[0] !== "[" || s.words.at(-1) === "]"));
};
// The references to `$NAME` in a command: { at, quoted, whole }. `whole`: a word of its own, not glued to other text
// (`../$f/x` would make the written-out path `<dir>/ls-item` normalize somewhere the shell does not go).
const refsOf = (cmd, name) => [...cmd.matchAll(new RegExp(`\\$\\{${name}\\}|\\$${name}(?![A-Za-z0-9_])`, "g"))].map((m) => {
  const quoted = quoteAt(cmd, m.index) === "double";
  const prev = cmd[m.index - 1];
  const next = cmd[m.index + m[0].length];
  const before = prev === undefined || /\s/.test(prev) || (prev === '"' && quoted && quoteAt(cmd, m.index - 1) !== "double");
  const end = m.index + m[0].length;
  const after = next === undefined || /[\s;]/.test(next) || (next === '"' && quoted && (cmd[end + 1] === undefined || /[\s;]/.test(cmd[end + 1])));
  return { quoted, whole: before && after };
});
// Whether a loop in `items` (at any depth) has a list word that names `$name`.
const usedInList = (items, name) => items.some((it) => (it.assign || "cmd" in it ? false : it.arms ? it.arms.some((a) => usedInList(a, name)) : (!it.lsLine && it.words.some((w) => new RegExp(`\\$\\{?${name}(?![A-Za-z0-9_])`).test(w))) || usedInList(it.body, name)));
const cmdsOf = (items) => items.flatMap((it) => (it.assign ? [] : "cmd" in it ? [it.cmd] : it.arms ? it.arms.flatMap(cmdsOf) : cmdsOf(it.body)));
// The output of a loop's substitution is any text (`/etc/passwd`, `-f/etc/x`), so `$name` of a substitution loop may stand
// only where text is harmless: a whole double-quoted word of `echo` or `printf` (not `printf -v`), or the pattern of a
// `grep` (the word after `-e`, or the first word after `--` when every option before it takes no value). Every
// reference of the command must be one of these: a reference in a path, a redirect, an assignment, a substitution or
// glued to other text is counted as not allowed.
function subRefsOk(name, cmd) {
  const refs = refsOf(cmd, name);
  if (!refs.length) return true;
  if (!refs.every((r) => r.quoted && r.whole) || /\$\(|`/.test(cmd)) return false;
  const tree = parseCommand(cmd);
  if (!tree) return false;
  const exact = new Set([`$${name}`, `\${${name}}`]);
  let allowed = 0;
  for (const s of simples(tree)) {
    const [prog] = s.words;
    s.words.forEach((w, i) => {
      if (i === 0 || !exact.has(w)) return;
      // `printf "$k" -v PATH`: a reference in the format position, or after an option-like format, could be `-v`.
      if (prog === "echo" || (prog === "printf" && i >= 2 && !s.words[1].startsWith("-") && !exact.has(s.words[1]))) allowed++;
      // Every word before `-e` or `--` is a flag that takes no value: `grep -- -e "$k"` opens `$k` as a file.
      else if (prog === "grep" && (s.words[i - 1] === "-e" || s.words[i - 1] === "--") && s.words.slice(1, i - 1).every((o) => GREP_FLAGS.test(o))) allowed++;
    });
  }
  return allowed === refs.length;
}
// A body assignment `name=$v`, `name=${v}`, `name=${v%pat}` or `name=${v#pat}` (one pair of double quotes allowed): [1] the
// assigned name, [2] the source name (`${..}` form), [3] `%` or `#`, [4] the pattern, [5] the source name (`$v` form).
const ASSIGN = /^([a-z][a-z0-9_]*)=(?:"(.*)"|(.*))$/;
const ASSIGN_VALUE = /^\$(?:\{((?!_(?![a-z0-9_]))[a-z_][a-z0-9_]*)(?:([%#])([\w./:@=+,*?-]+))?\}|((?!_(?![a-z0-9_]))[a-z_][a-z0-9_]*))$/;
const TRIM_PATTERN = /^[\w./:@=+,*?-]+$/;
// The shell's `%` (shortest matching suffix) and `#` (shortest matching prefix) of a literal value; `*` and `?` are globs.
function trimValue(value, op, pat) {
  const re = new RegExp(`^${[...pat].map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&"))).join("")}$`);
  if (op === "%") {
    for (let i = value.length; i >= 0; i--) if (re.test(value.slice(i))) return value.slice(0, i);
  } else {
    for (let i = 0; i <= value.length; i++) if (re.test(value.slice(0, i))) return value.slice(i);
  }
  return value;
}
// Forms that can set a variable in a way the write-out does not follow.
const SETTERS = /(?<![\w-])(?:read|mapfile|readarray|getopts|export|declare|typeset|local|readonly|unset|let|eval|source|printf)(?![\w-])|(?:^|\s)-v(?:\s|$)|(?<!\$)\(\(/;
// Whether a command mentions the assigned `name` in any form but `$name`, `${name}`, `${name%pat}` and `${name#pat}`.
const misuses = (cmd, name) => {
  const rest = cmd.replace(new RegExp(`\\$\\{${name}(?:[%#][^}]*)?\\}|\\$${name}(?!\\w)`, "g"), "");
  return new RegExp(`\\$\\{?[!#]?${name}(?!\\w)|(?<![\\w-])${name}(?:\\s*(?:[-+*/%&|^]|<<|>>)?=(?!=)|\\+\\+|--|\\[)|(?:\\+\\+|--)${name}(?!\\w)`).test(rest) || (new RegExp(`(?<![\\w$-])${name}(?!\\w)`).test(rest) && SETTERS.test(rest));
};
// Shell keywords: one standing alone as a word of a plain command (`a || for ...`, `while`, `if`) is a construct this
// unroller does not read.
const SHELL_KEYWORDS = new Set(["for", "do", "done", "while", "until", "if", "then", "else", "elif", "fi", "case", "esac", "select", "function", "{", "}", "!", "time", "coproc"]);
export const MAX_LOOP_WORDS = 40;
// A line with a body assignment or a `${v%pat}` / `${v#pat}` trim is written out for at most this many iterations.
export const MAX_TRIM_WORDS = 20;
const FAIL = Symbol("loop");

// `<ls listing> | while read [-r] NAME`: [1] the listing (checked as the list of a `for` loop), [2] the name.
const WHILE_HEAD = /^(ls\b.*?) *\| *while +read(?: +-r)? +((?!_(?![a-z0-9_]))[a-z_][a-z0-9_]*)$/;
// An inline function `NAME(){ BODY; }`, written out at every call. Names the shell gives a meaning of its own stay out.
const FN_HEAD = /^([a-z_][a-z0-9_]*) *\( *\) *\{ *(.*)$/;
const FN_RESERVED = new Set(["cd", "pushd", "popd", "read", "eval", "exec", "source", "set", "unset", "export", "alias", "unalias", "command", "builtin", "type", "trap", "wait", "exit", "return", "shift", "local", "declare", "typeset", "test", "true", "false", "umask", "ulimit", "enable", "hash", "let", "mapfile", "readarray", "getopts", "kill", "fg", "bg", "jobs", "disown", "bind", "complete", "compgen", "caller", "dirs", "history", "logout", "printf", "echo"]);
const FN_ARG = /^[\w./:@=+%,-]+$/;
// Every definition of the segments written out: the calls (a segment that starts with the name) replaced by the body, with
// `$1`…`$9` and `"$@"` filled from the call's literal words. Throws FAIL for what it cannot write out safely (the name
// anywhere but at the start of a later segment, a body that calls itself, `$0`, `$#`, `$*`, an unquoted `$@`, `shift`,
// `local`, `return`, a positional in single quotes or without an argument, a body with a brace, more calls than the cap).
function inlineFunctions(segs, fail) {
  let out = segs;
  let calls = 0;
  for (let guard = 0; guard < 8; guard++) {
    const at = out.findIndex((s) => FN_HEAD.test(s.text));
    if (at < 0) return out;
    const [, name, first] = FN_HEAD.exec(out[at].text);
    if (FN_RESERVED.has(name) || SHELL_KEYWORDS.has(name)) fail();
    const end = out.findIndex((s, i) => i > at && s.text === "}");
    if (end < 0) fail();
    const body = [{ text: first.trim(), sep: out[at].sep }, ...out.slice(at + 1, end)].filter((s) => s.text);
    const nameRe = new RegExp(`(?<!\\w)${name}(?!\\w)`, "g");
    const bodyText = body.map((s) => s.text).join("\n");
    if (!body.length || [...bodyText.matchAll(nameRe)].length || /(?:^|\s)[{}](?:\s|$)/.test(bodyText) || /\b(?:shift|local|return)\b/.test(bodyText)) fail();
    if (/\$(?:0|#|\*|\{[0#*])/.test(bodyText) || [...bodyText.matchAll(/\$@|\$\{@/g)].some((m) => bodyText.slice(m.index - 1, m.index + m[0].length + 1) !== '"$@"')) fail();
    const rest = out.slice(end + 1).flatMap((s) => {
      const occ = [...s.text.matchAll(nameRe)];
      // The command word of every stage must be plain text: `${x:-t}`, `$t`, `?` or `[t]` could run the function's name
      // (or a program a glob finds) without the call being seen.
      if (!FN_HEAD.test(s.text) && s.text.split("|").some((stage) => !/^(?:[\w./+=-]*|\})$/.test(stage.trim().split(/\s+/)[0]))) fail();
      if (!occ.length) return [s];
      const words = s.text.split(/\s+/);
      if (occ.length !== 1 || words[0] !== name || !words.slice(1).every((w) => FN_ARG.test(w)) || ++calls > MAX_LOOP_WORDS) fail();
      const args = words.slice(1);
      const fill = (text) => text.replace(/"\$@"|\$\{([1-9])\}|\$([1-9])/g, (m, braced, bare, idx) => {
        if (m === '"$@"') {
          if (!/(?:^|\s)$/.test(text.slice(0, idx)) || !/^(?:\s|$)/.test(text.slice(idx + 4))) fail();
          return args.join(" ");
        }
        const arg = args[Number(braced ?? bare) - 1];
        if (arg === undefined || quoteAt(text, idx) === "single") fail();
        return arg;
      });
      return body.map((b, i) => ({ text: fill(b.text), sep: i === body.length - 1 ? s.sep : b.sep }));
    });
    out = [...out.slice(0, at), ...rest];
  }
  fail();
}

// The text split at `;`, `&&` and newlines outside quotes and parentheses: [{ text, sep }], or null for what the scan
// cannot read (an unterminated quote, a backtick, a `#` comment, unbalanced parentheses, a `$(` inside double quotes that
// parse-cmd cannot read to its end).
// A `case WORD in PAT) BODY;; ... esac` is one segment (its `;;`, `)` and newlines cut nothing); `;&`, `;;&`, a nested
// `case`, a bare `(` and an unterminated `case` are null.
function splitSegments(text) {
  const segs = [];
  let start = 0;
  let depth = 0;
  let inCase = false;
  const cut = (i, len, sep) => { segs.push({ text: text.slice(start, i).trim(), sep }); start = i + len; };
  const isWord = (i, w) => text.startsWith(w, i) && (i === 0 || /[\s;&|]/.test(text[i - 1])) && (i + w.length >= text.length || /[\s;&|]/.test(text[i + w.length]));
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "c" && !depth && isWord(i, "case")) {
      const pre = text.slice(start, i).trim();
      if (inCase || (pre !== "" && pre !== "do")) return null;
      inCase = true;
      i += 3;
      continue;
    }
    if (c === "e" && inCase && !depth && isWord(i, "esac")) {
      let j = i - 1;
      while (text[j] === " " || text[j] === "\t") j--;
      if (text[j] === ";" || text[j] === "\n") { inCase = false; i += 3; continue; }
    }
    if (inCase && !depth && (c === ";" || c === "&" || c === "\n")) {
      if (c === ";" && (text[i + 1] === "&" || text[i + 1] === "|" || (text[i + 1] === ";" && (text[i + 2] === "&" || text[i + 2] === "|")))) return null;
      if (c === ";" && text[i + 1] === ";") i++;
      continue;
    }
    if (c === "\\") i++;
    else if (c === "'" || c === '"') { i = quoteEnd(text, i); if (i < 0) return null; }
    else if (c === "`") return null;
    else if (c === "#" && (i === 0 || /\s|[;&|(]/.test(text[i - 1]))) return null;
    else if (c === "(") { if (inCase && text[i - 1] !== "$") return null; depth++; }
    else if (c === ")") { if (--depth < 0) { if (!inCase) return null; depth = 0; } }
    else if (!depth && c === ";") { if (text[i + 1] === ";") return null; cut(i, 1, ";"); }
    else if (!depth && c === "&" && text[i + 1] === "&") { cut(i, 2, "&&"); i++; }
    else if (!depth && c === "\n") cut(i, 1, "\n");
  }
  if (depth || inCase) return null;
  cut(text.length, 0, "");
  return segs.filter((s) => s.text || s.sep === "&&");
}

// A shell keyword counts only where a command starts: the first word of the text, or the first word after `|`, `||`,
// `|&`, `&`, `(`, `{`, `!`, `;` or a newline (the text is cut at each of them; a `;` or newline can stay inside
// `$(...)`, where splitSegments does not cut), and the first word after `time` and its options. An argument (`echo
// done`, `grep -q done f`) is plain text. Any other word that is a keyword is still refused, so a keyword hidden behind
// an operator in one segment (`a || for ...`) cannot pass. `time time ...` stays refused.
const keywordInCommandPosition = (t) =>
  t.split(/[|&(){!;\n]/).some((piece) => {
    const w = piece.trim().split(/\s+/);
    if (w[0] === "time") {
      const next = w.slice(1).find((x) => x !== "-p" && x !== "--");
      return next === undefined || SHELL_KEYWORDS.has(next); // a bare `time` (`time(){ ... }`) stays refused
    }
    return SHELL_KEYWORDS.has(w[0]);
  });

// Written out: a `for NAME in <literal words>; do <body>; done` line, once per word, with `$NAME` replaced by the word, so
// each command is judged as the shell will run it. The body may hold more loops, at any depth, and the line may hold
// commands and loops in sequence (split at `;`, `&&` and newlines outside quotes). Null for anything else (a word that
// expands, a variable left over, a `while`/`if`/`case`, a heredoc, a comment, or a nest whose words multiply to more than
// 40), which is then judged as before.
// A list word may be a glob (`*`, `?`) that lies inside the worktree (ctx.worktree, no `..`, not absolute): `$NAME`
// then stands for the glob itself, the representative of every file it matches.
// A `for NAME in $(ls [opts] [dir] [| head -N])` loop is written out once, `$NAME` standing for `<cwd>/ls-item` (cwd: the
// directory of the last plain `cd <dir>` before it, else the worktree; both it and the listed directory must pass
// `opts.readable`), after a line of its own for the listing. `case WORD in PAT) BODY;; ... esac` is written out as the
// commands of every arm.
export const expandLoop = (command, ctx = {}, opts = {}) => writeOut(command, ctx, opts)?.text ?? null;

// expandLoop with what it wrote out: { text, waitsOnly }, or null. `waitsOnly`: the only constructs written out are
// `until`/`while` wait loops (no `for`, `ls | while read`, `case` or inline function) and every separator of the line is
// `;` or a newline, so each command outside the loops runs once and in order, as in the written-out text.
export function writeOut(command, ctx = {}, opts = {}) {
  const text = String(command ?? "").trim();
  // A line that mentions IFS may split an unquoted word anywhere.
  if (!/\b(?:for|case|while|until)\b|\)\s*\{/.test(text) || text.includes("<<") || /\bIFS\b/.test(text)) return null;
  let segs = splitSegments(text);
  if (!segs) return null;
  const sequential = segs.every((s) => s.sep === ";" || s.sep === "\n" || s.sep === "");
  let expanded = false;
  let pos = 0;
  let loops = 0;
  let waits = 0;
  let usesTrim = /\$\{\w+[%#]/.test(text);
  const loopNames = new Set();
  const subNames = new Set();
  const assigned = new Set();
  const fail = () => { throw FAIL; };
  // `name=$v` / `name=${v%pat}` in a loop body: an item { assign, src, op, pat }, or null for any other text.
  const parseAssign = (t) => {
    const a = ASSIGN.exec(t);
    if (!a) return null;
    const v = ASSIGN_VALUE.exec(a[2] ?? a[3]);
    if (!v || (v[2] && !TRIM_PATTERN.test(v[3]))) return null;
    return { assign: a[1], src: v[1] ?? v[4], op: v[2], pat: v[3] };
  };
  // The directory the shell is in (null: unknown) and the directory `dir` names from it.
  let cwd = ctx.worktree ?? ctx.repo ?? ctx.state ?? null;
  const globOk = (w, at = cwd) => {
    if (!/[*?]/.test(w)) return true;
    if (dotGlob(w) || w.split("/").includes("..")) return false;
    if (ctx.worktree && !path.isAbsolute(w) && at && isInside(at, ctx.worktree)) return isInside(path.resolve(at, w), ctx.worktree);
    const target = path.isAbsolute(w) ? path.resolve(w) : at ? path.resolve(at, w) : null;
    return !!target && !!opts.readable?.(target);
  };
  const dirOf = (dir) => {
    if (dir.startsWith("~")) return ctx.home && (dir === "~" || dir.startsWith("~/")) ? path.join(ctx.home, dir.slice(1)) : null;
    return path.isAbsolute(dir) ? path.resolve(dir) : cwd ? path.resolve(cwd, dir) : null;
  };
  // A command of the text: a plain top-level `cd <dir>` moves `cwd`; any other mention of cd, pushd or popd loses it.
  const command1 = (t, inLoop) => {
    if (!t || keywordInCommandPosition(t)) fail();
    const cd = /^cd +(\S+)$/.exec(t);
    if (cd && !inLoop && DIR_WORD.test(cd[1])) cwd = dirOf(cd[1]);
    else if (/(?:^|[^\w-])(?:cd|pushd|popd)(?![\w-])/.test(t)) cwd = null;
    return { cmd: t };
  };
  // `case WORD in PAT[|PAT]) BODY;; ... esac`: the arms' commands. WORD and the patterns are text: no substitution.
  const parseCase = (t) => {
    let i = 4;
    while (/\s/.test(t[i] ?? "")) i++;
    for (; i < t.length && !/\s/.test(t[i]); i++) {
      const c = t[i];
      if (c === "\\") i++;
      else if (c === "'" || c === '"') { i = quoteEnd(t, i, "paren"); if (i < 0) fail(); }
      else if (/[`()<>;&|]/.test(c) || (c === "$" && t[i + 1] === "(")) fail();
    }
    const inM = /^\s+in(?=\s)/.exec(t.slice(i));
    if (!inM || !t.endsWith("esac")) fail();
    const s = t.slice(i + inM[0].length, -4);
    const arms = [];
    for (let p = 0; ;) {
      while (p < s.length && /\s/.test(s[p])) p++;
      if (p >= s.length) break;
      const ps = p;
      for (; p < s.length && s[p] !== ")"; p++) {
        const c = s[p];
        if (c === "\\") p++;
        else if (c === "'" || c === '"') { p = quoteEnd(s, p, "any"); if (p < 0) fail(); }
        else if (/[$`(;&<>\n]/.test(c)) fail();
      }
      if (p >= s.length || !s.slice(ps, p).trim()) fail();
      const bs = ++p;
      let depth = 0;
      for (; p < s.length; p++) {
        const c = s[p];
        if (c === "\\") p++;
        else if (c === "'" || c === '"') { p = quoteEnd(s, p); if (p < 0) fail(); }
        else if (c === "`" || (c === "#" && /\s/.test(s[p - 1] ?? " "))) fail();
        else if (c === "$" && s[p + 1] === "(" && s[p + 2] !== "(") { p = subEnd(s, p); if (p < 0) fail(); }
        else if (c === "(") depth++;
        else if (c === ")") { if (--depth < 0) fail(); }
        else if (!depth && c === ";") {
          if (s[p + 1] === "&" || s[p + 1] === "|" || (s[p + 1] === ";" && (s[p + 2] === "&" || s[p + 2] === "|"))) fail();
          if (s[p + 1] === ";") break;
        }
      }
      const bodySegs = splitSegments(s.slice(bs, p));
      if (!bodySegs) fail();
      arms.push(bodySegs.map((b) => command1(b.text, true)));
      p += 2;
    }
    return { arms };
  };
  // Every program of the body must be a read-only one when the body uses `$NAME` at all: quotes keep a name that looks
  // like an option (`--target-directory=/etc`) from splitting, not from being an option.
  // Every reference is a word of its own. An unquoted one is split at spaces and globbed, so a listed name such as
  // `a .. b` makes it `..`: the parent of the loop's directory must be readable too.
  const limitBody = (name, body, dir) => {
    const cmds = cmdsOf(body);
    const refs = cmds.flatMap((c) => refsOf(c, name));
    if (!refs.length) return;
    if (!refs.every((r) => r.whole) || !cmds.every(readOnlyPrograms)) fail();
    if (refs.some((r) => !r.quoted) && !opts.readable(path.dirname(dir))) fail();
  };
  // A `for NAME in $(<command>)` body: no list word of an inner loop and no other way to set the name, and every use of
  // `$NAME` is one subRefsOk allows, in a body of read-only programs.
  const limitSub = (name, body) => {
    const cmds = cmdsOf(body);
    if (usedInList(body, name) || cmds.some((c) => misuses(c, name))) fail();
    if (cmds.some((c) => refsOf(c, name).length) && !(cmds.every(readOnlyPrograms) && cmds.every((c) => subRefsOk(name, c)))) fail();
  };
  // The commands and loops up to the `done` of the loop being read (or the end of the text at the top level).
  const parse = (inLoop) => {
    const items = [];
    while (pos < segs.length) {
      const t = segs[pos].text;
      if (t === "done") {
        if (!inLoop) fail();
        pos++;
        return items;
      }
      if (/^case\b/.test(t)) {
        loops++;
        items.push(parseCase(t));
        pos++;
        continue;
      }
      // `until COND; do BODY; done` (or `while`): COND and BODY run, each judged once as a plain command, whatever the
      // number of rounds. The condition is one command, the body any commands and loops.
      const wu = /^(?:until|while) +(\S.*)$/.exec(t);
      if (wu && !WHILE_HEAD.test(t)) {
        if (segs[pos].sep !== ";" && segs[pos].sep !== "\n") fail();
        const cond = command1(wu[1], inLoop);
        if (!waitOnly(cond.cmd)) fail();
        pos++;
        const doSeg = segs[pos];
        if (!doSeg || !/^do(?:\s|$)/.test(doSeg.text)) fail();
        const rest = doSeg.text.slice(2).trim();
        if (rest) segs[pos] = { ...doSeg, text: rest }; else pos++;
        loops++;
        waits++;
        const body = parse(true);
        if (!body.every((b) => b.cmd && waitOnly(b.cmd))) fail();
        items.push(cond, { name: "apm_wait", words: ["1"], body, lsLine: null });
        continue;
      }
      // `<ls> | while read NAME` is the `for NAME in $(<ls>)` loop: its body runs once per listed name.
      const wh = WHILE_HEAD.exec(t);
      if (wh || /^for\b/.test(t)) {
        const ls = LS_HEAD.exec(wh ? `for ${wh[2]} in $(${wh[1]})` : t);
        if (wh && !ls) fail();
        const sub = !ls && !wh ? SUB_HEAD.exec(t) : null;
        const m = ls ?? sub ?? FOR_HEAD.exec(t);
        if (!m || (segs[pos].sep !== ";" && segs[pos].sep !== "\n")) fail();
        let words;
        let lsLine = null;
        const cwdAtLoop = cwd;
        if (sub) {
          // The substitution runs once, as a line of its own: each of its commands is judged as a unit.
          if (subEnd(t, t.indexOf("$(")) !== t.length - 1) fail();
          words = [SUB_ITEM];
          lsLine = sub[2];
        } else if (ls) {
          const listed = ls[3] ? dirOf(ls[3]) : cwd;
          if (!cwd || !listed || !opts.readable?.(cwd) || !opts.readable(listed)) fail();
          words = [path.join(cwd, "ls-item")];
          lsLine = `ls${ls[2]}${ls[3] ? ` ${ls[3]}` : ""}`;
        } else {
          words = (m[2].match(LIST_TOKEN) || []).map((w) => w.replace(/["']/g, ""));
          // A word with a variable is checked once the variable is filled in (`emit`).
          if (!words.length || words.length > MAX_LOOP_WORDS || !words.every((w) => w.includes("$") || (BARE.test(w) && globOk(w)))) fail();
        }
        pos++;
        const doSeg = segs[pos];
        if (!doSeg || !/^do(?:\s|$)/.test(doSeg.text)) fail();
        const rest = doSeg.text.slice(2).trim();
        if (rest) segs[pos] = { ...doSeg, text: rest }; else pos++;
        loops++;
        if (assigned.has(m[1]) || neverFollow(m[1])) fail();
        // A substitution loop leaves its last value in the variable: no other loop of the line may use the same name.
        if ((sub && loopNames.has(m[1])) || subNames.has(m[1])) fail();
        if (sub) subNames.add(m[1]);
        loopNames.add(m[1]);
        const body = parse(true);
        const assigns = body.filter((b) => b.assign);
        if (sub) limitSub(m[1], body);
        else if (ls) limitBody(m[1], body, cwdAtLoop);
        else if (usedInList(body, m[1]) || assigns.some((a) => a.src === m[1]) || cmdsOf(body).some((c) => new RegExp(`\\$\\(basename +"?\\$\\{?${m[1]}(?![A-Za-z0-9_])|\\$\\{${m[1]}[%#]`).test(c))) {
          // An inner list word, a trim or a `$(basename $d)` is filled from the loop's own word, so nothing in the body may set the variable again
          // (`d=..`, `read d`, `printf -v d`, `${d:=x}`): every mention must be a plain `$d`, `${d}` or a trim.
          const own = new RegExp(`\\$\\{${m[1]}(?:[%#][^}]*)?\\}|\\$${m[1]}(?![A-Za-z0-9_])`, "g");
          if (cmdsOf(body).some((c) => new RegExp(`(?<![\\w-])${m[1]}(?![\\w])`).test(c.replace(own, "")))) fail();
        } else if (cmdsOf(body).some((c) => misuses(c, m[1]))) fail(); // every loop: the body sets the variable again
        // An assigned name is used only as `$name`, `${name}` or a trim, in this loop, and not after its `done`.
        for (const a of assigns) {
          if (cmdsOf(body).some((c) => misuses(c, a.assign))) fail();
          if (segs.slice(pos).some((s) => new RegExp(`\\$\\{?[!#]?${a.assign}(?!\\w)|(?<![\\w-])${a.assign}\\+?=`).test(s.text))) fail();
        }
        items.push({ name: m[1], words, body, lsLine, cwd: cwdAtLoop });
        continue;
      }
      const as = inLoop ? parseAssign(t) : null;
      if (as) {
        if (loopNames.has(as.assign) || assigned.has(as.assign) || neverFollow(as.assign)) fail();
        // The assignment must always run (the command before it ends in `;` or a newline, not `&&`) and the name is not used earlier on the line.
        const before = segs[pos - 1];
        if (!before || (before.sep !== ";" && before.sep !== "\n")) fail();
        if (segs.slice(0, pos).some((s) => new RegExp(`\\$\\{?[!#]?${as.assign}(?!\\w)|(?<![\\w-])${as.assign}\\+?=`).test(s.text))) fail();
        assigned.add(as.assign);
        usesTrim = true;
        items.push(as);
        pos++;
        continue;
      }
      // An assignment of a trim that is not the plain form above (an uppercase name, a loop variable, text around it) is not written out.
      if (inLoop && /^[A-Za-z_]\w*\+?=.*\$\{\w+[%#]/.test(t)) fail();
      items.push(command1(t, inLoop));
      pos++;
    }
    if (inLoop) fail();
    return items;
  };
  // The commands of the items with the loop variables in `vars` (innermost last) replaced. `product` is the number of
  // words the enclosing loops multiply to.
  const emit = (items, outer, product) => { const vars = [...outer]; return items.flatMap((item) => {
    if (item.arms) return item.arms.flatMap((arm) => emit(arm, vars, product));
    // A body assignment binds its name for the commands after it; the line itself is left out.
    if (item.assign) {
      const v = vars.findLast((x) => x[0] === item.src);
      if (!v || v[2] || /[*?]/.test(v[1])) fail();
      const val = item.op ? trimValue(v[1], item.op, item.pat) : v[1];
      if (!val || !BARE.test(val)) fail();
      vars.push([item.assign, val, false]);
      return [];
    }
    if (!item.cmd) {
      const n = product * item.words.length;
      if (n > (usesTrim ? MAX_TRIM_WORDS : MAX_LOOP_WORDS)) fail();
      // A list word that names an enclosing loop's variable gets that word, and must then be a bare word as any other.
      // Only a literal, non-glob word may be filled in: a glob stands for many names, an `ls` item for any name.
      const words = item.lsLine ? item.words : item.words.map((w) => {
        if (!w.includes("$")) return w;
        const filled = w.replace(REF_IN_WORD, (m, braced, bare) => {
          const v = vars.findLast((x) => x[0] === (braced ?? bare));
          if (!v || v[2] || /[*?]/.test(v[1])) fail();
          return v[1];
        });
        if (filled.includes("$") || !BARE.test(filled) || !globOk(filled, item.cwd)) fail();
        return filled;
      });
      return words.flatMap((w) => [...(item.lsLine ? [item.lsLine] : []), ...emit(item.body, [...vars, [item.name, w, !!item.lsLine]], n)]);
    }
    // One pass over the original text, so a word never runs into the name after it (`$a$b` with b = `1`); the innermost
    // loop's word wins for a repeated name.
    const bound = new Map(vars);
    const refText = (m, braced, bare, at) => {
      const word = bound.get(braced ?? bare);
      if (word === undefined) return m;
      // Inside single quotes the shell leaves the reference alone: the unrolled text would differ from what runs.
      const quote = quoteAt(item.cmd, at);
      if (quote === "single") fail();
      // A glob stands for a file name that may hold spaces: every reference to it must sit inside double quotes.
      if (/[*?]/.test(word) && quote !== "double") fail();
      return word;
    };
    const line = item.cmd.replace(new RegExp(`${BASENAME_SUB.source}|\\$\\{(\\w+)\\}|\\$([A-Za-z_]\\w*)|\\$\\{(\\w+)([%#])([^}]*)\\}`, "g"), (...a) => {
      const m = a[0];
      const at = a.at(-2);
      if (a[7] !== undefined) {
        const v = vars.findLast((x) => x[0] === a[7]);
        if (!v) return m;
        if (v[2] || /[*?]/.test(v[1]) || !TRIM_PATTERN.test(a[9]) || quoteAt(item.cmd, at) === "single") fail();
        const val = trimValue(v[1], a[8], a[9]);
        if (!val || !BARE.test(val)) fail();
        return val;
      }
      if (!m.startsWith("$(basename")) return refText(m, a[5], a[6], at);
      const name = a[1] ?? a[2] ?? a[3] ?? a[4];
      const v = vars.findLast((x) => x[0] === name);
      // A literal word: `basename` of it is text. Any other word (a glob, an `ls` item, no loop variable) is judged as before.
      if (!v || v[2] || /[*?]/.test(v[1])) return m.replace(REF_IN_WORD, (mm, b1, b2, i) => refText(mm, b1, b2, at + i));
      if (quoteAt(item.cmd, at) === "single" || v[1].startsWith("-")) fail();
      const base = path.posix.basename(v[1]);
      if (!base || base === "." || base === ".." || !BARE.test(base)) fail();
      return base;
    });
    if ([...bound.keys()].some((name) => new RegExp(`\\$\\{?[!#]?${name}\\b`).test(line))) fail();
    return [line];
  }); };
  try {
    const before = segs;
    segs = inlineFunctions(segs, fail);
    expanded = segs !== before;
    const items = parse(false);
    if (!loops && !expanded) return null;
    return { text: emit(items, [], 1).join("\n"), waitsOnly: sequential && !expanded && loops === waits };
  } catch (e) {
    if (e === FAIL) return null;
    throw e;
  }
}
