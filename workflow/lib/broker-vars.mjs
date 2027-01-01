// Plain shell assignments the permission broker follows, and the URL words of a skill script's line.
// Pure helpers: broker.mjs passes in what it knows (the worktree, home, the variables followed so far).
import path from "node:path";
import { isInside } from "./paths.mjs";
import { PROGRAM_ENV } from "./rules.mjs";

// Variables that change how code is loaded or which program runs: a `NAME=value` in front of a command never keeps the
// command's own decision (PROGRAM_ENV names are judged apart: only a harmless editor passes).
export const LOADER_ENV = new RegExp(`^(?:${[
  "PATH", "NODE_OPTIONS", "LD_.*", "DYLD_.*", "BASH_ENV", "ENV", "BASH_FUNC_.*", "IFS", "CDPATH", "PROMPT_COMMAND", "PS4", "HOME", "SHELL", "XDG_.*", "GNUPGHOME",
  "PYTHON.*", "PERL5.*", "PERLLIB", "RUBY.*", "GEM_.*", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "JAVA_HOME", "GOFLAGS", "GOTOOLCHAIN", "RUSTC_WRAPPER", "RUSTFLAGS",
  "RUSTC", "CARGO_.*", "RUSTUP_.*", "CC", "CXX", "CPP", "LD", "AR", "AS", "NM", "MAKE", "MAKEFLAGS", "MFLAGS", "CONFIG_SHELL", "ZDOTDIR",
  "LESSOPEN", "LESSCLOSE", "MANPAGER", "BROWSER", "OPENSSL_CONF", "NLSPATH", "LOCPATH", "RIPGREP_CONFIG_PATH", "GREP_OPTIONS",
  "NODE_REDIRECT_WARNINGS", "NODE_V8_COVERAGE", "NODE_COMPILE_CACHE",
  // The names the identity wrappers and the agent-session check read, and the gh and GitHub credentials and settings.
  "GIT_.*", "GH_.*", "GITHUB_.*", "APM_(?!KEEP_BUILD$).*", "PASEO_.*", "CLAUDE.*", "CODEX_.*", "ANTIGRAVITY_.*",
].join("|")})$|^npm_config_`, "i");

// Names the shell or a child program reads on their own (the working directory, the last argument, temp and module
// paths, locale, special parameters, zsh's tied arrays): an assignment to one is never followed.
const SPECIAL = /^(?:PWD|OLDPWD|_|NODE_.*|TMPDIR|TMP|TEMP|TERM|USER|LOGNAME|LANG|LC_.*|TZ|SHLVL|PS1|PS2|UID|EUID|PPID|RANDOM|SECONDS|LINENO|OPTIND|OPTARG|REPLY|NPM_.*|MAIL.*)$|^(?:path|cdpath|fpath|manpath|module_path|mailpath|watch|ifs)$/i;
export const neverFollow = (name) => LOADER_ENV.test(name) || PROGRAM_ENV.test(name) || SPECIAL.test(name);

// A shell word that sets or exports a name for what runs after it: no assignment on such a line is followed.
export const SHELL_SETTERS = /^(?:export|set|declare|typeset|readonly|local|unset|eval|source|\.)$/;

// Whether a part is only plain assignments (`A=1 B="$PWD/x"`): no program, redirect, substitution or brace.
export const bareAssignment = (part) => part.env.length > 0 && !part.words.length && !part.subs.length && !part.redirects.length && !part.hasSubstitution && !part.hasBrace;

// What the broker knows of the plain assignments of this line: `follow`, whether they may be followed, and `names`,
// the names a bare assignment of the line sets (and `outer`, those of the line around a `$(..)`), whose references must
// all be written in. Following means every assignment is known to run, once and in order: the line is sequential with `;` or newlines only (an `&&` or a case
// arm may skip one), has nothing written out but `until`/`while` wait loops (`out` from writeOut: null when nothing was
// written out; a wait loop holds no assignment, and its line must use `;` or newlines only), no `#` (the lexer reads no
// comments), no `cd`, and no `export`, `set`, `declare` and the like. `counts` is how often any part assigns each name (a
// name assigned twice is not followed).
export function plainLine(command, out, tree, top, outer = []) {
  const seq = tree.kind === "simple" || (tree.kind === "list" && tree.ops.every((o) => o === ";" || o === "\n"));
  const stops = (p) => SHELL_SETTERS.test(p.words[0] ?? "") || /^(?:cd|pushd|popd)$/.test(p.words[0] ?? "");
  const follow = seq && (!out || out.waitsOnly) && !/(?:^|[\s;&|])#/.test(command) && !top.some(stops);
  const counts = new Map();
  for (const p of top) for (const e of p.env) counts.set(e.name, (counts.get(e.name) ?? 0) + 1);
  return { follow, counts, names: new Set([...outer, ...top.filter(bareAssignment).flatMap((p) => p.env.map((e) => e.name))]) };
}

// An unquoted `$NAME` is split into words and globbed: only a value without such characters stands for one word.
export const looseSafe = (v) => v !== "" && !/[\s*?[\]{}\\'"`$~!#&|;<>()]/.test(v);
// zsh applies a modifier or a subscript to an unbraced `$NAME:h` or `$NAME[1]`, also inside double quotes.
export const zshSuffix = (str, end) => /[:[]/.test(str[end] ?? "");

const VAR = /\$\{(\w+)\}|\$(\w+)(?![A-Za-z0-9_])/g;
// The value `NAME=value` stands for in later parts, or null when it is not followed. `e` is the part's env entry (with
// `quoted`: any quote or escape in the word, and `real`: how many `$name` the shell expands in it, from parse-cmd.mjs).
// The value is written out: `$PWD` is the worktree, a leading unquoted `~/` the home directory, a followed variable its
// value. A `$name` the shell does not expand (single-quoted, escaped), a modifier, any other expansion or a `~` elsewhere
// is not followed.
export function plainValue(e, { worktree, home, scope }) {
  if (!worktree || neverFollow(e.name) || e.value === "") return null;
  let v = e.value;
  if (!e.quoted && v.startsWith("~/") && home) v = path.join(home, v.slice(2));
  const refs = (v.match(VAR) ?? []).length;
  if (v.includes("~") || (v.match(/\$/g) ?? []).length !== refs || refs !== e.real) return null;
  let bad = false;
  v = v.replace(VAR, (m, a, b, off, str) => {
    const name = a ?? b;
    if (b && zshSuffix(str, off + m.length)) bad = true;
    if (name === "PWD") return worktree;
    return scope.has(name) ? scope.get(name) : m;
  });
  return bad || /[`$]/.test(v) ? null : v;
}

// Record the plain assignments of a bare part in `scope` (a name and a `plain:name` marker beside it), or forget the
// name. Each value is computed in order, but a value that names a variable the same part assigns is not followed. Returns
// the part marked `assignOnly` (a read) when every assignment is followed: its value then stands in later parts, which
// are judged with the value written out. `free` is the caller's test that the name is assigned once and used in no
// other way.
export function followPlain(part, p, ctx, scope, free) {
  let all = true;
  for (const e of part.env) {
    scope.delete(e.name);
    scope.delete(`plain:${e.name}`);
    const same = part.env.some((o) => new RegExp(`\\$\\{?${o.name}(?![A-Za-z0-9_])`).test(e.value));
    const v = free(e.name) && !same ? plainValue(e, { worktree: ctx.worktree, home: ctx.home, scope }) : null;
    if (v == null) all = false;
    else { scope.set(e.name, v); scope.set(`plain:${e.name}`, "1"); }
  }
  return all ? { ...p, assignOnly: true } : p;
}

// The part marked unsafe when a word, an assigned value or a redirect target still names a variable that a plain
// assignment of the line sets: the value was not written in (a program that takes no paths, a single-quoted or escaped
// `$name`, a modifier, a value with a space), so the broker cannot see what the shell passes.
export function unresolved(p, names) {
  const re = new RegExp(`\\$\\{?(?:${[...names].join("|")})(?![A-Za-z0-9_])`);
  return [...p.words, ...p.env.map((e) => e.value), ...p.redirects.map((r) => r.target ?? "")].some((w) => re.test(w)) ? { ...p, hasSubstitution: true } : p;
}

// A word of a skill script's line that is a URL: `scheme:` with two or more letters (a Windows drive is not one), also
// as the value of `--opt=` or `key=`, and then either `//` follows, or the scheme is one that a browser opens without
// `//` (`http:host` and `https:\\host` are network URLs to a URL parser). Text such as `expand: click` or `cc:x` is no URL.
// A word that holds `scheme://` anywhere (`go: https://x`) is a URL too, and so is a word that holds a listed scheme
// after white space, `=` or `:` (`go: javascript:x`, `--x.y=data:x`, `goto:http:host`). A URL parser drops leading
// control characters and spaces and every tab and newline, so the word is cleaned the same way first.
const SCHEME = /^(?:--?)?(?:[\w-]+=)?[\0-\x20]*([A-Za-z][A-Za-z0-9+.-]+):/;
const EMBEDDED = /[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const INNER = /^([A-Za-z][A-Za-z0-9+.-]+):/;
// The schemes that a browser opens without `//`: the network and script schemes, and the standard schemes of Chromium.
const OPAQUE_SCHEMES = new Set(["http", "https", "ws", "wss", "ftp", "file", "data", "javascript", "vbscript", "blob", "about", "mailto", "view-source", "filesystem",
  "chrome", "chrome-extension", "chrome-untrusted", "devtools"]);
const clean = (w) => w.replace(/[\t\n\r]/g, "").replace(/^[\0-\x20]+/, "");
export function isUrlWord(w) {
  const c = clean(w);
  if (EMBEDDED.test(c)) return true;
  for (let i = 0; i < c.length; i++) {
    if (i > 0 && !/[\s=:]/.test(c[i - 1])) continue;
    const m = INNER.exec(c.slice(i).replace(/^[\0-\x20-]+/, ""));
    if (m && OPAQUE_SCHEMES.has(m[1].toLowerCase())) return true;
  }
  return false;
}

// A word with a space right after the scheme colon and a scheme that no URL loader knows is plain text (a label such
// as `expand: click x` in a `--steps` value), not a URL. Every scheme that can reach the network or run code stays one.
const LOADABLE = new Set(["http", "https", "ws", "wss", "ftp", "file", "data", "blob", "javascript"]);
export function isLabelText(w) {
  const c = clean(w);
  const m = SCHEME.exec(c);
  return !!m && c[m[0].length] === " " && !LOADABLE.has(m[1].toLowerCase());
}

// Whether a URL word names a page in the worktree: a `file:` URL with no host whose path, query and hash removed and
// decoded, lies in the worktree outside `.git`. Any other scheme (http, https, ws, data, ...) is not local.
export function fileUrlInTree(word, worktree) {
  const w = clean(word);
  const m = SCHEME.exec(w);
  if (!m || m[1].toLowerCase() !== "file" || !worktree) return false;
  const rest = w.slice(m[0].length).replace(/[?#].*$/s, "");
  if (!rest.startsWith("///")) return false;
  let file;
  try { file = decodeURIComponent(rest.slice(2)); } catch { return false; }
  if (/[\0\\]/.test(file) || !path.isAbsolute(file)) return false;
  const abs = path.resolve(file);
  return isInside(abs, worktree, { strict: true }) && path.relative(worktree, abs).split(path.sep)[0].toLowerCase() !== ".git";
}
