// Written-out `for` loops for the permission broker (spec: workflow/spec/permissions.md): a loop over literal words is
// judged as the commands it runs, once per word.
import path from "node:path";
import { subEnd } from "./parse-cmd.mjs";

export const inside = (file, dir) => {
  if (!dir) return false;
  const rel = path.relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};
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
const FOR_HEAD = /^for ([a-z_][a-z0-9_]*) in ((?:[\w./:@=+%,*?-]+|"[\w./:@=+%,*?-]+"|'[\w./:@=+%,*?-]+')(?: +(?:[\w./:@=+%,*?-]+|"[\w./:@=+%,*?-]+"|'[\w./:@=+%,*?-]+'))*)$/;
// Shell keywords: one standing alone as a word of a plain command (`a || for ...`, `while`, `if`) is a construct this
// unroller does not read.
const SHELL_KEYWORDS = new Set(["for", "do", "done", "while", "until", "if", "then", "else", "elif", "fi", "case", "esac", "select", "function", "{", "}", "!", "time", "coproc"]);
export const MAX_LOOP_WORDS = 40;
const FAIL = Symbol("loop");

// The text split at `;`, `&&` and newlines outside quotes and parentheses: [{ text, sep }], or null for what the scan
// cannot read (an unterminated quote, a backtick, a `#` comment, unbalanced parentheses, a `$(` inside double quotes that
// parse-cmd cannot read to its end).
function splitSegments(text) {
  const segs = [];
  let start = 0;
  let depth = 0;
  const cut = (i, len, sep) => { segs.push({ text: text.slice(start, i).trim(), sep }); start = i + len; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (c === "'") { i = text.indexOf("'", i + 1); if (i < 0) return null; }
    else if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === "\\") i++;
        else if (text[i] === "`") return null;
        else if (text[i] === "$" && text[i + 1] === "(" && text[i + 2] !== "(") { i = subEnd(text, i); if (i < 0) return null; }
      }
      if (i >= text.length) return null;
    } else if (c === "`") return null;
    else if (c === "#" && (i === 0 || /\s|[;&|(]/.test(text[i - 1]))) return null;
    else if (c === "(") depth++;
    else if (c === ")") { if (--depth < 0) return null; }
    else if (!depth && c === ";") { if (text[i + 1] === ";") return null; cut(i, 1, ";"); }
    else if (!depth && c === "&" && text[i + 1] === "&") { cut(i, 2, "&&"); i++; }
    else if (!depth && c === "\n") cut(i, 1, "\n");
  }
  if (depth) return null;
  cut(text.length, 0, "");
  return segs.filter((s) => s.text || s.sep === "&&");
}

// Written out: a `for NAME in <literal words>; do <body>; done` line, once per word, with `$NAME` replaced by the word, so
// each command is judged as the shell will run it. The body may hold more loops, at any depth, and the line may hold
// commands and loops in sequence (split at `;`, `&&` and newlines outside quotes). Null for anything else (a word that
// expands, a variable left over, a `while`/`if`/`case`, a heredoc, a comment, or a nest whose words multiply to more than
// 40), which is then judged as before.
// A list word may be a glob (`*`, `?`) that lies inside the worktree (ctx.worktree, no `..`, not absolute): `$NAME`
// then stands for the glob itself, the representative of every file it matches.
export function expandLoop(command, ctx = {}) {
  const text = String(command ?? "").trim();
  // A line that mentions IFS may split an unquoted word anywhere.
  if (!/\bfor\b/.test(text) || text.includes("<<") || /\bIFS\b/.test(text)) return null;
  const segs = splitSegments(text);
  if (!segs) return null;
  const globOk = (w) => !/[*?]/.test(w) || (!!ctx.worktree && !path.isAbsolute(w) && !w.split("/").includes("..") && !dotGlob(w) && inside(path.resolve(ctx.worktree, w), ctx.worktree));
  let pos = 0;
  let loops = 0;
  const fail = () => { throw FAIL; };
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
      if (/^for\b/.test(t)) {
        const m = FOR_HEAD.exec(t);
        if (!m || segs[pos].sep !== ";") fail();
        const words = (m[2].match(/"[^"]*"|'[^']*'|\S+/g) || []).map((w) => w.replace(/^["']|["']$/g, ""));
        if (!words.length || words.length > MAX_LOOP_WORDS || !words.every((w) => BARE.test(w) && globOk(w))) fail();
        pos++;
        const doSeg = segs[pos];
        if (!doSeg || !/^do(?:\s|$)/.test(doSeg.text)) fail();
        const rest = doSeg.text.slice(2).trim();
        if (rest) segs[pos] = { ...doSeg, text: rest }; else pos++;
        loops++;
        items.push({ name: m[1], words, body: parse(true) });
        continue;
      }
      if (!t || t.split(/\s+/).some((w) => SHELL_KEYWORDS.has(w))) fail();
      items.push({ cmd: t });
      pos++;
    }
    if (inLoop) fail();
    return items;
  };
  // The commands of the items with the loop variables in `vars` (innermost last) replaced. `product` is the number of
  // words the enclosing loops multiply to.
  const emit = (items, vars, product) => items.flatMap((item) => {
    if (!item.cmd) {
      const n = product * item.words.length;
      if (n > MAX_LOOP_WORDS) fail();
      return item.words.flatMap((w) => emit(item.body, [...vars, [item.name, w]], n));
    }
    // One pass over the original text, so a word never runs into the name after it (`$a$b` with b = `1`); the innermost
    // loop's word wins for a repeated name.
    const bound = new Map(vars);
    const line = item.cmd.replace(/\$\{(\w+)\}|\$([A-Za-z_]\w*)/g, (m, braced, bare, at) => {
      const word = bound.get(braced ?? bare);
      if (word === undefined) return m;
      // Inside single quotes the shell leaves the reference alone: the unrolled text would differ from what runs.
      const quote = quoteAt(item.cmd, at);
      if (quote === "single") fail();
      // A glob stands for a file name that may hold spaces: every reference to it must sit inside double quotes.
      if (/[*?]/.test(word) && quote !== "double") fail();
      return word;
    });
    if ([...bound.keys()].some((name) => new RegExp(`\\$\\{?${name}\\b`).test(line))) fail();
    return [line];
  });
  try {
    const items = parse(false);
    return loops ? emit(items, [], 1).join("\n") : null;
  } catch (e) {
    if (e === FAIL) return null;
    throw e;
  }
}
