// `sed -n` that only prints: options -n (required), -E, -r, -e, and a script of line or pattern ranges ending in `p`
// (`1,80p`, `/re/p`, `/a/,/b/p`, several joined by `;`). Any other script command (`w`, `e`, `r`, `s`) or option (-i,
// -f) is not a read. `scriptExpands(text)` says whether the shell would expand the script text.
const SED_ADDR = String.raw`(?:\d+|/(?:[^/\\]|\\.)*/)`;
const SED_PRINT = new RegExp(String.raw`^(?:\s*(?:${SED_ADDR}(?:\s*,\s*${SED_ADDR})?)?\s*p\s*)(?:;(?:\s*(?:${SED_ADDR}(?:\s*,\s*${SED_ADDR})?)?\s*p\s*))*;?$`);
export function sedPrint(words, scriptExpands) {
  if (words[0] !== "sed") return false;
  let quiet = false;
  let script = null;
  const rest = [];
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (script === null && (w === "-e" || w === "--expression")) { script = words[++i] ?? ""; continue; }
    if (/^-[nEr]+$/.test(w)) { if (w.includes("n")) quiet = true; continue; }
    if (w === "--quiet" || w === "--silent") { quiet = true; continue; }
    if (w.startsWith("-")) return false;
    if (script === null) script = w;
    else rest.push(w);
  }
  return quiet && script !== null && !scriptExpands(script) && SED_PRINT.test(script.replace(ARITH_ZERO, "0"));
}
const ARITH_ZERO = /\$\(\([\w\s+\-*/%()<>=!&|^~?:,]*\)\)/g;

// `sed -i` and friends: the script word of an editing `sed`, as an allowlist. The script is accepted only when it is made
// of addresses (a number, `$`, `/re/` or `\cREc`, a range of two, `!`), the commands `d` and `p`, `s` and `y` (the `s` flags
// are `g p i I` and digits only), `a\`, `i\` and `c\` with their text, and `{ … }` blocks, joined by `;` or newlines. Every
// other command is refused: `w`, `W`, `r`, `R` and `e` write, read or run something, and `s///w` and `s///e` do the same.
// A bracket expression that holds the delimiter is refused: BSD sed reads a delimiter inside brackets as text and GNU sed
// as the end, so the same script would mean two things.
const SED_FLAGS = /^[gpiI\d]*$/;
// The text of a delimited part starting at `i` (after the opening delimiter): the index of the closing delimiter, or -1.
function sedDelimited(s, i, delim, { allowNewline = false } = {}) {
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") { i++; continue; }
    if (c === delim) return i;
    if (c === "\n" && !allowNewline) return -1;
    if (c === "[") {
      // A bracket expression: skip it whole, and refuse one that holds the delimiter or a newline, or is not closed.
      let j = i + 1;
      if (s[j] === "^") j++;
      if (s[j] === "]") j++;
      for (; j < s.length && s[j] !== "]"; j++) {
        if (s[j] === "[" && /[:.=]/.test(s[j + 1] ?? "")) {
          const close = s.indexOf(`${s[j + 1]}]`, j + 2);
          if (close < 0) return -1;
          j = close + 1;
        } else if (s[j] === delim || s[j] === "\n") return -1;
      }
      if (j >= s.length) return -1;
      i = j;
    }
  }
  return -1;
}
// Whether `script` is in the grammar above.
export function sedScriptOk(script) {
  let i = 0;
  let depth = 0;
  const n = script.length;
  const skip = (re) => { while (i < n && re.test(script[i])) i++; };
  while (true) {
    skip(/[\s;]/);
    if (i >= n) return depth === 0;
    // Address.
    for (let k = 0; k < 2; k++) {
      let matched = true;
      if (/\d/.test(script[i])) skip(/\d/);
      else if (script[i] === "$") i++;
      else if (script[i] === "/" || (script[i] === "\\" && i + 1 < n && !/[\\\n[]/.test(script[i + 1]))) {
        const delim = script[i] === "/" ? "/" : script[i + 1];
        const end = sedDelimited(script, i + (script[i] === "/" ? 1 : 2), delim);
        if (end < 0) return false;
        i = end + 1;
        if (script[i] === "I") i++;
      } else matched = false;
      if (!matched) { if (k === 0) break; return false; }
      skip(/ /);
      if (k === 0 && script[i] === ",") { i++; skip(/ /); } else break;
    }
    skip(/ /);
    if (script[i] === "!") { i++; skip(/ /); }
    const cmd = script[i++];
    if (cmd === "{") { depth++; continue; }
    if (cmd === "}") { if (--depth < 0) return false; }
    else if (cmd === "d" || cmd === "p") { /* no argument */ }
    else if (cmd === "s" || cmd === "y") {
      const delim = script[i];
      if (delim == null || /[\s\\;]/.test(delim) || delim === "[") return false;
      const mid = sedDelimited(script, i + 1, delim);
      if (mid < 0) return false;
      const end = sedDelimited(script, mid + 1, delim, { allowNewline: cmd === "s" });
      if (end < 0) return false;
      i = end + 1;
      if (cmd === "s") {
        const f = /^[gpiI\d]*/.exec(script.slice(i))[0];
        if (!SED_FLAGS.test(f)) return false;
        i += f.length;
      }
    } else if (cmd === "a" || cmd === "i" || cmd === "c") {
      // `a\` and a newline, then the text up to a line that does not end in a backslash.
      if (script[i] !== "\\" || script[i + 1] !== "\n") return false;
      i += 2;
      let text = false;
      while (i < n) {
        const eol = script.indexOf("\n", i);
        const stop = eol < 0 ? n : eol;
        const line = script.slice(i, stop);
        if (line.length) text = true;
        i = stop + 1;
        if (!/(?:^|[^\\])(?:\\\\)*\\$/.test(line)) break;
      }
      if (!text) return false;
      continue;
    } else return false;
    skip(/ /);
    if (i < n && !/[;\n}]/.test(script[i])) return false;
  }
}
// The script words of a `sed` line: { idx, bad }. `idx` lists the words that hold a script (each `-e` value, else the first
// word that is not an option) and passed the grammar and `wordOk` (the caller's test that the shell leaves the word as it
// is); `bad` says one such word did not, or an option is not in the list. A line with `-f` or `--file` has no script words
// and is not `bad`: its file stays a path word. A bare `-i` takes the next word as the backup suffix on BSD (macOS) sed and
// the script is the word after it, so that word must be `''` or a plain suffix (`.bak`), never a script: a script read as a
// suffix (`-i p 'w ../x' f`) would hide the real one from the grammar.
// `sed -i <script> <files>` with no suffix reads on GNU sed as script and files, and on BSD sed as suffix, script and
// files: the script word is the suffix and the first file word the script. It is accepted only when the script is in the
// grammar, a file word follows, none is an option, and the first file word, read as a script, cannot write, read or run
// a file outside the worktree (`bsdFirstOk`).
const bsdFirstOk = (word) => {
  if (sedScriptOk(word)) return true;
  if (!/^[A-Za-z._]/.test(word) || /[;\n{}]/.test(word)) return false;
  const c = word[0];
  if (c === "e") return false;
  // `w`, `W`, `r`, `R`: the rest is a file name; it must stay below the worktree and outside `.git` (compared without case).
  if (/[wWrR]/.test(c)) {
    const f = word.slice(1).trimStart();
    return !f.startsWith("/") && !f.startsWith("~") && !f.split("/").some((p) => p === ".." || p.toLowerCase() === ".git");
  }
  // `s`, `y`: not a command unless the delimiter (the second character) comes twice more (three times in all).
  if (c === "s" || c === "y") return word.length > 1 && word.split(word[1]).length - 1 < 3;
  return true;
};
export function sedScripts(words, wordOk) {
  const out = { idx: [], bad: false };
  if (words[0] !== "sed") return out;
  if (words.some((w) => w === "-f" || w === "--file" || /^-[A-Za-z]*f$/.test(w) || w.startsWith("--file="))) return out;
  const take = (i) => { if (i < words.length && wordOk(i) && sedScriptOk(words[i])) out.idx.push(i); else out.bad = true; };
  let eScript = false;
  let i = 1;
  for (; i < words.length; i++) {
    const w = words[i];
    if (/^-[nErsuz]*i$/.test(w)) {
      const next = words[i + 1] ?? "";
      // BSD sed reads `-e` here as the suffix and the script word after it as the script: the same script as GNU's. That
      // holds for one `-e` only and no option after it: BSD stops reading options there, so a later `-e` value is a file.
      if (next === "-e") {
        if (eScript || words.slice(i + 3).some((f) => f.startsWith("-"))) return { idx: [], bad: true };
        continue;
      }
      if (next !== "" && !/^[\w.~]+$/.test(next)) {
        const files = words.slice(i + 2);
        // BSD sed makes the script word the backup suffix: `<file><suffix>` must not leave the worktree by a `..`.
        if (eScript || next.includes("..") || !wordOk(i + 1) || !sedScriptOk(next) || !files.length || files.some((f) => f === "" || f.startsWith("-")) || !bsdFirstOk(files[0])) return { idx: [], bad: true };
        return { idx: [i + 1], bad: false };
      }
      i++;
      continue;
    }
    if (/^-[nErsuz]+$/.test(w) || /^-i[\w.~]+$/.test(w)) continue;
    if (w === "--in-place" || w === "--quiet" || w === "--silent" || w === "--regexp-extended") continue;
    if (w === "-e" || w === "--expression") { eScript = true; take(++i); continue; }
    if (w.startsWith("-")) return { idx: [], bad: true };
    break;
  }
  if (!eScript && i < words.length) take(i);
  return out;
}
