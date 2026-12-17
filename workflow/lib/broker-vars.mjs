// Plain shell assignments the permission broker follows, and the URL words of a skill script's line.
// Pure helpers: broker.mjs passes in what it knows (the worktree, home, the variables followed so far).
import path from "node:path";

// Names that change how code is loaded, or that a line sets on purpose for a child program: never followed.
const SHELL_SETTERS = /^(?:export|set|declare|typeset|readonly|local|unset|eval|source|\.)$/;
// A line that exports or declares a name may make it reach a child program: no assignment on it is followed.
export const setsEnvironment = (parts) => parts.some((p) => SHELL_SETTERS.test(p.words[0] ?? ""));

// An unquoted `$NAME` is split into words and globbed: only a value without such characters stands for one word.
export const looseSafe = (v) => v !== "" && !/[\s*?[\]{}\\'"`$~!#&|;<>()]/.test(v);

// The value `NAME=value` stands for in later parts, or null when it is not followed. `e` is the part's env entry (with
// `quoted`: any quote or escape in the word, which parse-cmd.mjs records), `scope` the followed variables, `blocked` a
// test for the names the caller never follows (loader and program variables). The value is written out: `$PWD` is the worktree, a
// leading unquoted `~/` the home directory, a followed variable its value. Anything else that expands is not followed.
export function plainValue(e, { worktree, home, scope, blocked }) {
  if (!worktree || blocked(e.name) || e.value === "") return null;
  let v = e.value;
  if (!e.quoted && v.startsWith("~/") && home) v = path.join(home, v.slice(2));
  if (v.includes("~")) return null;
  v = v.replace(/\$\{(\w+)\}|\$(\w+)(?![A-Za-z0-9_])/g, (m, a, b) => {
    const name = a ?? b;
    if (name === "PWD") return worktree;
    return scope.has(name) ? scope.get(name) : m;
  });
  if (/[`$]|\$\(/.test(v)) return null;
  return v;
}

// Whether a part is only plain assignments (`A=1 B="$PWD/x"`): no program, redirect, substitution or brace.
export const bareAssignment = (part) => part.env.length > 0 && !part.words.length && !part.subs.length && !part.redirects.length && !part.hasSubstitution && !part.hasBrace;

// Record the plain assignments of a bare part in `scope` (a name and a `plain:name` marker beside it), or forget the
// name. Returns the part marked `assignOnly` (a read) when every assignment is followed: its value then stands in later
// parts, which are judged with the value written out. `free` is the caller's test that no part names the variable
// in any other way.
export function followPlain(part, p, ctx, scope, free, blocked) {
  const values = part.env.map((e) => (free(e.name) ? plainValue(e, { worktree: ctx.worktree, home: ctx.home, scope, blocked }) : null));
  part.env.forEach((e, i) => {
    scope.delete(e.name);
    scope.delete(`plain:${e.name}`);
    if (values[i] != null) { scope.set(e.name, values[i]); scope.set(`plain:${e.name}`, "1"); }
  });
  return values.every((v) => v != null) ? { ...p, assignOnly: true } : p;
}

// A word of a skill script's line that is a URL: `scheme:` with two or more letters (a Windows drive is not one), also
// as the value of `--opt=`.
const SCHEME = /^(?:--?[\w-]+=)?([A-Za-z][A-Za-z0-9+.-]+):/;
export const isUrlWord = (w) => SCHEME.test(w);

// Whether a URL word names a page in the worktree: a `file:` URL with no host whose path, query and hash removed and
// decoded, lies in the worktree outside `.git`. Any other scheme (http, https, ws, data, ...) is not local.
export function fileUrlInTree(w, worktree) {
  const m = SCHEME.exec(w);
  if (!m || m[1].toLowerCase() !== "file" || !worktree) return false;
  const rest = w.slice(m[0].length).replace(/[?#].*$/s, "");
  if (!rest.startsWith("///")) return false;
  let file;
  try { file = decodeURIComponent(rest.slice(2)); } catch { return false; }
  if (/[\0\\]/.test(file) || !path.isAbsolute(file)) return false;
  const real = path.resolve(file);
  const rel = path.relative(worktree, real);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) && rel.split(path.sep)[0].toLowerCase() !== ".git";
}
