// A small, dependency-free POSIX shell lexer for the permission broker (spec: workflow/spec/permissions.md).
// It turns a command line into a tree the broker judges part by part:
//   { kind: "simple", words, env, redirects, hasSubstitution, hasBrace, hasHeredoc }
//   { kind: "pipeline" | "list", ops, parts }       `|` joins a pipeline; `&&`, `||`, `;`, a newline or `&` a list
// Single quotes are literal; in double quotes only an unescaped `$(` or backtick substitutes; an unquoted `{a,b}` is a
// brace expansion: plain path alternatives (absolute and `..` ones too) are expanded into the words the shell passes, any other stays `hasBrace`. Anything the lexer cannot read (an unterminated quote, a subshell) answers `null`: the broker then
// leaves the line pending instead of guessing.

const OPS = ["&&", "||", "|&", "|", ";", "&", "\n"];
// Compound/control-flow shell keywords in command position: when unquoted as a part's program,
// the line is unreadable unless expandLoop already rewrote the construct into plain commands.
// `time` is excluded because rules.mjs WRAPPERS handles it as a timing wrapper.
const SHELL_KEYWORDS = new Set([
  "while", "until", "if", "then", "do", "done", "else", "elif", "fi",
  "{", "}", "for", "case", "esac", "select", "function", "coproc", "!", "[[", "]]",
]);
const REDIRECT = /^(\d*|&)(>>?|<)(&\d+|)$/;

// The end index of an arithmetic expansion `$((..))` starting at i, or -1. Pure arithmetic runs nothing: only digits,
// names, operators and grouping, with no `$`, backtick or `;`, so `$((l-6))` stays a literal word like any other.
function arithEnd(src, i) {
  if (!src.startsWith("$((", i)) return -1;
  let depth = 2;
  for (let j = i + 3; j < src.length; j++) {
    if (src[j] === "(") depth++;
    else if (src[j] === ")") {
      if (--depth === 1) return src[j + 1] === ")" && /^[\w\s+\-*/%()<>=!&|^~?:,]*$/.test(src.slice(i + 3, j)) ? j + 1 : -1;
    }
  }
  return -1;
}

// The index of the quote that closes the single or double quote opening at src[i], or -1 when none closes it or the broker
// cannot read what is inside (a backtick, or a `$` the mode below refuses). Backslash escapes are respected. The text of
// a double quote may hold `$(..)`; `dollar` says how a `$` there is read:
//   "sub"      `$(..)` is read to its end with subEnd (`$((` is plain text); one the broker cannot read gives -1
//   "sub-all"  like "sub", and `$((` gives -1 too
//   "paren"    any `$(` gives -1 (a `$` before another character is plain text)
//   "any"      any `$` gives -1
export function quoteEnd(src, i, dollar = "sub") {
  if (src[i] === "'") return src.indexOf("'", i + 1);
  let j = i + 1;
  for (; j < src.length && src[j] !== '"'; j++) {
    const c = src[j];
    if (c === "\\") j++;
    else if (c === "`") return -1;
    else if (c === "$") {
      if (dollar === "any") return -1;
      if (src[j + 1] !== "(") continue;
      if (dollar === "paren") return -1;
      if (dollar === "sub" && src[j + 2] === "(") continue;
      j = subEnd(src, j);
      if (j < 0) return -1;
    }
  }
  return j < src.length ? j : -1;
}

// The end index (of the closing `)`) of a command substitution `$(` starting at i, or -1 when the broker cannot read
// it: backticks, a `#` comment or a heredoc inside could hide the real end, and an unterminated quote or paren has none.
export function subEnd(src, i) {
  if (!(src.startsWith("$(", i) || src.startsWith("<(", i)) || src.startsWith("$((", i) || src.startsWith("<((", i)) return -1;
  let depth = 1;
  for (let j = i + 2; j < src.length; j++) {
    const c = src[j];
    if (c === "\\") j++;
    else if (c === "'" || c === '"') { j = quoteEnd(src, j, "sub-all"); if (j < 0) return -1; }
    else if (c === "`" || (c === "<" && src[j + 1] === "<") || (c === "#" && /\s/.test(src[j - 1] ?? " "))) return -1;
    else if (c === "$" && src[j + 1] === "(" && src[j + 2] !== "(") { const e = subEnd(src, j); if (e < 0) return -1; j = e; }
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return j;
  }
  return -1;
}

// Split a line into words and operators. A word keeps what the shell would pass: quotes removed, escapes resolved. A
// readable `$(..)` leaves the marker `$(N)` in the word and its inner source in the token's `subs` ({ n, text }).
function lex(src, lits = []) {
  const tokens = [];
  let word = null;
  // single: the word is exactly one single-quoted segment, with nothing unquoted or double-quoted next to it.
  // plain: the word is exactly one double-quoted segment in which nothing expands (no unescaped `$`, no backtick), so
  // the shell passes its text unchanged; an escaped `\$`, `\"`, `\\` or `` \` `` is fine.
  // qpre: a quote or escape came before the first `=` (`"X=1"` is a command name, not an assignment); eq: an unquoted `=` was read.
  const flags = { sub: false, brace: false, quoted: false, single: false, plain: false, qpre: false, eq: false, glob: false };
  let subs = [];
  let qrefs = {}; // variables referenced inside double quotes: name -> count
  let urefs = {}; // the same for unquoted references
  const quote = () => { flags.quoted = true; if (!flags.eq) flags.qpre = true; };
  let count = 0;
  const push = () => {
    if (word !== null) tokens.push({ word, ...flags, subs, qrefs, urefs });
    word = null;
    subs = [];
    qrefs = {};
    urefs = {};
    flags.sub = flags.brace = flags.quoted = flags.single = flags.plain = flags.qpre = flags.eq = flags.glob = false;
  };
  const addSub = (i, quoted = false, proc = false) => {
    const e = subEnd(src, i);
    if (e < 0) return -1;
    subs.push({ n: count, text: src.slice(i + 2, e), quoted, ...(proc ? { proc } : {}) });
    add(`$(${count++})`);
    return e;
  };
  const add = (s) => { word = (word ?? "") + s; flags.single = flags.plain = false; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) return null;
      const first = word === null;
      quote();
      add(src.slice(i + 1, end));
      flags.single = first;
      i = end;
    } else if (c === '"') {
      const first = word === null;
      let expands = false;
      quote();
      add("");
      for (i++; i < src.length && src[i] !== '"'; i++) {
        if (src[i] === MARK_OPEN) { const e = src.indexOf(MARK_CLOSE, i); add(lits[Number(src.slice(i + 1, e))]); i = e; continue; }
        if (src[i] === "$" || src[i] === "`") expands = true;
        if (src[i] === "\\" && i + 1 < src.length && '"\\$`\n'.includes(src[i + 1])) { expands = expands || src[i + 1] === "\n"; add(src[++i] === "\n" ? "" : src[i]); }
        else if (arithEnd(src, i) > 0) { const e = arithEnd(src, i); add(src.slice(i, e + 1)); i = e; }
        else if (src[i] === "$" && src[i + 1] === "(" && subEnd(src, i) > 0) i = addSub(i, true);
        else if (src[i] === "`" || (src[i] === "$" && src[i + 1] === "(")) { flags.sub = true; add(src[i]); }
        else if (src[i] === "$" && /^\$(?:\{\w+\}|\w)/.test(src.slice(i, i + 3 + 64))) {
          const m = /^\$(?:\{(\w+)\}|(\w+))/.exec(src.slice(i));
          qrefs[m[1] ?? m[2]] = (qrefs[m[1] ?? m[2]] ?? 0) + 1;
          add("$");
        }
        else add(src[i]);
      }
      if (src[i] !== '"') return null;
      flags.plain = first && !expands;
    } else if (c === "\\") {
      if (i + 1 >= src.length) return null;
      quote();
      if (src[i + 1] !== "\n") add(src[i + 1]);
      i++;
    } else if (c === "$" && arithEnd(src, i) > 0) {
      const e = arithEnd(src, i);
      add(src.slice(i, e + 1));
      i = e;
    } else if (c === "$" && src[i + 1] === "(" && subEnd(src, i) > 0) {
      i = addSub(i);
    } else if (c === "`" || (c === "$" && (src[i + 1] === "(" || src[i + 1] === "'" || src[i + 1] === '"'))) {
      // `$'..'` and `$"..."` change what the quoted text becomes: no word built from them can be read as written.
      flags.sub = true;
      add(c);
    } else if (c === " " || c === "\t") {
      push();
    } else if (c === "(" || c === ")") {
      return null;
    } else if (c === "<" && src[i + 1] === "(" && word === null && subEnd(src, i) > 0) {
      // An unquoted `<(..)` at the start of a word: a process substitution, a `$(..)`-like entry marked `proc` (it stands
      // for a file name). Inside a word, or `>(..)`, it stays unreadable.
      i = addSub(i, false, true);
    } else if (c === ">" || c === "<") {
      // A redirection: an fd number or `&` just before it belongs to it; `>&2`, `2>&1` and `<<` stay one token.
      let op = c;
      while (src[i + 1] === c || (src[i + 1] === "&" && op.length === 1 && c === ">")) op += src[++i];
      if (/^\d+$/.test(word ?? "") || word === "&") { op = word + op; word = null; } else push();
      while (/\d/.test(src[i + 1] || "") && op.endsWith("&")) op += src[++i];
      tokens.push({ op });
    } else if (c === "$" && /^\$(?:\{\w+\}|\w)/.test(src.slice(i, i + 67))) {
      const m = /^\$(?:\{(\w+)\}|(\w+))/.exec(src.slice(i));
      urefs[m[1] ?? m[2]] = (urefs[m[1] ?? m[2]] ?? 0) + 1;
      add("$");
    } else if (c === "&" && src[i + 1] === ">") {
      push();
      word = "&"; // the `>` branch joins it: `&>file` and `&>>file` write a file
    } else {
      const op = OPS.find((o) => src.startsWith(o, i));
      if (op) {
        push();
        tokens.push({ op });
        i += op.length - 1;
      } else {
        // A comma group or a `{x..y}` sequence: the shell turns either into several words.
        if (c === "{") flags.brace ||= /^\{[^}]*(?:,|\.\.)[^}]*\}/.test(src.slice(i));
        if (c === "=") flags.eq = true;
        // An unquoted glob character, or a `~` that starts the word: the shell turns the word into other words.
        if (c === "*" || c === "?" || c === "[" || (c === "~" && word === null)) flags.glob = true;
        add(c);
      }
    }
  }
  push();
  // A marker left in a word was outside a double-quoted word: not a literal the shell passes as written.
  if (tokens.some((t) => t.word?.includes(MARK_OPEN) || t.word?.includes(MARK_CLOSE))) return null;
  return tokens;
}

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

// The words an unquoted brace word stands for (`dir/{a,b}.mjs` -> `dir/a.mjs`, `dir/b.mjs`), or null when the broker
// cannot be sure what the shell passes: a nested group, a group with one alternative, an empty alternative, text
// outside the plain path characters, or more than 64 words. An absolute or `..` alternative expands like any other: the
// caller judges every expanded word, so a path outside the worktree is seen as one.
const PLAIN = /^[\w.@+/-]+$/;
function expandBraces(word) {
  let out = [""];
  let groups = 0;
  for (let i = 0; i < word.length; ) {
    if (word[i] !== "{") {
      let j = i;
      while (j < word.length && word[j] !== "{") j++;
      const lit = word.slice(i, j);
      if (lit.includes("}") || !PLAIN.test(lit)) return null;
      out = out.map((p) => p + lit);
      i = j;
      continue;
    }
    const end = word.indexOf("}", i);
    if (end < 0) return null;
    const alts = word.slice(i + 1, end).split(",");
    if (alts.length < 2 || alts.some((a) => !PLAIN.test(a))) return null;
    out = out.flatMap((p) => alts.map((a) => p + a));
    if (out.length > 64) return null;
    groups++;
    i = end + 1;
  }
  return groups ? out : null;
}

// Words and redirections of one simple command, or null for an empty or unreadable one.
function simple(tokens) {
  const env = [];
  const words = [];
  const single = []; // per word: it is exactly one single-quoted segment
  const plain = []; // per word: it is exactly one double-quoted segment in which nothing expands
  const redirects = [];
  let hasSubstitution = false;
  let hasBrace = false;
  let hasGlob = false;
  let braced = false;
  let braceTarget = false;
  // subs: the readable `$(..)` of the words ({ n, text }); subsReadable: nothing else in the command substitutes
  // (an unreadable one, a heredoc body, a redirect target).
  const subs = [];
  const qrefs = {};
  const urefs = {};
  let subsReadable = true;
  const quoted = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.op) {
      if (!REDIRECT.test(t.op) && t.op !== "<<" && t.op !== "<<<" && !/^\d*<<-?$/.test(t.op)) return null;
      const target = tokens[i + 1];
      if (/&\d+$/.test(t.op)) { redirects.push({ op: t.op, target: null }); continue; }
      if (!target || target.op) return null;
      redirects.push({ op: t.op, target: target.word });
      hasSubstitution ||= target.sub || target.subs.length > 0;
      if (target.sub || target.subs.length) { subsReadable = false; subs.push(...target.subs); }
      // zsh expands a brace group in a redirect target too; the broker does not expand it, so the line stays hidden.
      if (target.brace && !target.quoted) hasBrace = braceTarget = true;
      i++;
      continue;
    }
    hasSubstitution ||= t.sub || t.subs.length > 0;
    if (t.sub) subsReadable = false;
    subs.push(...t.subs);
    if (!words.length && ASSIGN.test(t.word) && !t.qpre) {
      const eq = t.word.indexOf("=");
      env.push({ name: t.word.slice(0, eq), value: t.word.slice(eq + 1), quoted: t.quoted, real: [...Object.values(t.qrefs), ...Object.values(t.urefs)].reduce((x, y) => x + y, 0) });
      continue;
    }
    hasGlob ||= t.glob;
    for (const [k, v] of Object.entries(t.qrefs)) qrefs[k] = (qrefs[k] ?? 0) + v;
    for (const [k, v] of Object.entries(t.urefs)) urefs[k] = (urefs[k] ?? 0) + v;
    // Brace expansion matters only for a word the shell would expand: it was flagged as unquoted by the lexer.
    const expanded = t.brace && !t.quoted && !t.sub ? expandBraces(t.word) : null;
    if (expanded) { words.push(...expanded); single.push(...expanded.map(() => false)); plain.push(...expanded.map(() => false)); quoted.push(...expanded.map(() => false)); braced = true; }
    else {
      hasBrace ||= t.brace;
      words.push(t.word);
      single.push(t.single);
      plain.push(t.plain && !t.sub && !t.subs.length);
      quoted.push(t.quoted);
    }
  }
  if (!words.length) return env.length ? { kind: "simple", words, env, redirects, hasSubstitution, hasBrace, subs, subsReadable, qrefs, urefs } : null;
  if (!quoted[0] && SHELL_KEYWORDS.has(words[0])) return null;
  if (!quoted[0] && words[0] === "time") {
    let j = 1;
    while (j < words.length && (words[j] === "-p" || words[j] === "--")) j++;
    if (j < words.length && !quoted[j] && SHELL_KEYWORDS.has(words[j])) return null;
  }
  return { kind: "simple", words, single, plain, env, redirects, hasSubstitution, hasBrace, hasGlob, braceTarget, braced, subs, subsReadable, qrefs, urefs };
}

// Heredoc bodies are stdin text: cut them out before lexing, noting whether the delimiter was quoted (literal body).
// A literal heredoc substitution is `$(cat <<'X'`, a body, `X` and a line that starts with `)`. The delimiter is quoted
// and `cat` has no other word, so the output is exactly the body. Inside a double-quoted word the shell passes that
// text as part of one word. The span becomes the marker MARK_OPEN + index + MARK_CLOSE; `lex` turns it back into the
// body text, and refuses a marker anywhere else. Any other heredoc form keeps the plain cut below.
// (U+E000 already marks a command substitution in `lex`, so these use U+E002 and U+E003.)
const MARK_OPEN = "\uE002";
const MARK_CLOSE = "\uE003";
const CAT_HEREDOC = /\$\(\s*cat\s+<<\s*(['"])([A-Za-z_][\w-]*)\1\s*$/;

// True when `text` (the command up to a `$(cat <<'X'`) ends inside an open double-quoted word and nothing before it can
// change that reading: no unquoted `#` comment (the shell would then run the following lines as commands), no earlier
// substitution or backtick (their own quotes are not tracked here). Anything unclear answers false: the span is not read.
function opensDoubleQuote(text) {
  let state = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && state !== "'") i++;
    else if (state === "'") { if (c === "'") state = ""; }
    else if (c === "`" || (c === "$" && text[i + 1] === "(")) return false;
    else if (state === '"') { if (c === '"') state = ""; }
    else if (c === "$" && text[i + 1] === "'") return false; // `$'..'` has its own escapes: not tracked
    else if (c === "'" || c === '"') state = c;
    else if (c === "#" && /^[\s;&|(]?$/.test(text[i - 1] ?? "")) return false;
  }
  return state === '"';
}

function cutHeredocs(src) {
  const bodies = [];
  const lits = [];
  const lines = src.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const c = CAT_HEREDOC.exec(lines[i]);
    if (c && lines[i].indexOf("<<") === c.index + c[0].indexOf("<<") && !/(?:^|[^\\])(?:\\\\)*\\$/.test(lines[i].slice(0, c.index))) {
      let j = i + 1;
      // The shell ends a `<<` heredoc only on a line that is exactly the delimiter: no blank, no carriage return.
      while (j < lines.length && lines[j] !== c[2]) j++;
      const close = j + 1 < lines.length ? /^\s*\)(.*)$/.exec(lines[j + 1]) : null;
      if (close && !close[1].includes("<<")) {
        // The span has the literal shape but does not sit in an open double-quoted word (a comment, a single quote, an
        // earlier substitution): the shell may run its lines as commands, so the line is unreadable.
        if (!opensDoubleQuote([...out, lines[i].slice(0, c.index)].join("\n"))) return null;
        lits.push(lines.slice(i + 1, j).join("\n").replace(/\n+$/, ""));
        out.push(lines[i].slice(0, c.index) + MARK_OPEN + (lits.length - 1) + MARK_CLOSE + close[1]);
        i = j + 1;
        continue;
      }
    }
    const m = /<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/.exec(lines[i]);
    out.push(m ? lines[i].replace(m[0], "<<HEREDOC") : lines[i]);
    if (!m) continue;
    const body = [];
    let j = i + 1;
    while (j < lines.length && lines[j].trim() !== m[2]) body.push(lines[j++]);
    if (j >= lines.length) return null;
    bodies.push({ quoted: m[1] !== "", text: body.join("\n") });
    i = j;
  }
  return { src: out.join("\n"), bodies, lits };
}

export function parseCommand(src) {
  // The markers are private: input that holds one could forge a literal word.
  if (/[\uE002\uE003]/.test(String(src))) return null;
  const cut = cutHeredocs(String(src));
  if (!cut) return null;
  const tokens = lex(cut.src.replace(/<<HEREDOC/g, "<< HEREDOC"), cut.lits);
  if (!tokens) return null;
  const parts = [];
  const ops = [];
  let cur = [];
  const flush = () => {
    const s = simple(cur);
    cur = [];
    return s;
  };
  for (const t of tokens) {
    if (t.op && OPS.includes(t.op)) {
      if (!cur.length) { if (t.op === "\n" || t.op === ";") continue; return null; }
      const s = flush();
      if (!s) return null;
      parts.push(s);
      ops.push(t.op);
    } else cur.push(t);
  }
  if (cur.length) {
    const last = flush();
    if (!last) return null;
    parts.push(last);
  } else if (ops.length && ops.at(-1) !== "&" && ops.at(-1) !== ";" && ops.at(-1) !== "\n") return null;
  if (!parts.length) return null;
  const heredocSub = cut.bodies.some((b) => !b.quoted && /`|\$\(/.test(b.text));
  for (const p of parts) if (heredocSub) { p.hasSubstitution = true; p.subsReadable = false; }
  const list = ops.slice(0, parts.length - 1);
  const kind = parts.length === 1 ? "simple" : list.every((o) => o === "|" || o === "|&") ? "pipeline" : "list";
  return kind === "simple" ? parts[0] : { kind, ops: list, parts };
}

// The simple commands of a tree, in order.
export const simples = (tree) => (!tree ? [] : tree.kind === "simple" ? [tree] : tree.parts.flatMap(simples));

// The quote marks of the part's words that a word check may read as literal text.
export const literalWords = (part) => part.single?.map((s, i) => s || !!part.plain?.[i]) ?? null;

// Whether the shell expands something in the part's words: a substitution, an unquoted glob character (`*`, `?`, `[`)
// or leading `~`, or a `$` or backtick in a word that is not literal text (single-quoted, or double-quoted with nothing
// that expands).
export function expandsInWords(part) {
  if (part.hasSubstitution || part.hasGlob) return true;
  const literal = literalWords(part);
  return part.words.some((w, i) => !literal?.[i] && /[$`]/.test(w));
}

// A redirection that writes to a file other than /dev/null (an fd duplicate such as 2>&1 writes nothing).
export const fileWrites = (s) => s.redirects.filter((r) => r.target != null && />/.test(r.op) && r.target !== "/dev/null");
export const fileReads = (s) => s.redirects.filter((r) => r.target != null && r.op === "<");

// The words of a simple command with git's safe global options removed (`git -C dir status`, `git --no-pager log`),
// so `git log` is recognised however it is written. `-c k=v` stays refused: it can run a program. Returns
// { words, dir } or null for a refused option.
export function stripGitGlobals(words) {
  if (words[0] !== "git") return { words, dir: null };
  let dir = null;
  const rest = [];
  let i = 1;
  for (; i < words.length; i++) {
    const w = words[i];
    if (w === "--no-pager" || w === "--no-optional-locks" || w === "-P") continue;
    if (w === "-C" && words[i + 1] != null) { dir = words[++i]; continue; }
    if (w === "-c") return null;
    break;
  }
  rest.push("git", ...words.slice(i));
  return { words: rest, dir };
}

