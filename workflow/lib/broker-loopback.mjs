// Loopback curl matcher for the permission broker (rule `loopback-curl`, spec: workflow/spec/permissions.md).
// Approves only curl to an explicit declared loopback port (127.0.0.1, [::1], localhost), never a reserved port,
// with a strict flag allow-list and every file operand inside the worktree (or /dev/null for -o).
import path from "node:path";
import { DEFAULT_RESERVED_LOOPBACK_PORTS } from "../../shared/config-schema.mjs";
import { isInside } from "./paths.mjs";

const SHORT_BOOL = /^-[sSfiIv]+$/;
const LONG_BOOL = new Set(["--silent", "--show-error", "--fail", "--fail-with-body", "--retry-connrefused"]);
const INT_VAL = /^\d+$/;
const NUM_VAL = /^\d+(?:\.\d+)?$/;
const METHOD_VAL = /^[A-Za-z][A-Za-z0-9_-]*$/;
const LOOPBACK_URL = /^(https?):\/\/(127\.0\.0\.1|\[::1\]|localhost):([1-9]\d{0,4})(?:[/?#]|$)/i;
const FORM_NAME = /^[\w.-]+$/;
const FORM_FILE = /^[@<](?:"([^"]+)"|([^";,]+))(?:;(?:type=[\w.+/-]+|filename=[\w.-]+))*$/;
const WRITE_OUT_OK = /^(?:[^%]|%%|%\{[A-Za-z0-9_.-]+\})*$/;
const SHELL_META = /[$`\\*?[\]{}~]/;

const hasGit = (p) => p.split(/[/\\]/).some((s) => s.toLowerCase() === ".git");

function inRealWorktree(abs, realRoot, ctx) {
  const real = ctx.realpath(abs);
  if (real !== null) return isInside(real, realRoot) && real !== realRoot && !hasGit(path.relative(realRoot, real));
  if (ctx.lexists?.(abs)) return false;
  for (let cur = path.dirname(abs); ; cur = path.dirname(cur)) {
    const r = ctx.realpath(cur);
    if (r !== null) return isInside(r, realRoot) && !hasGit(path.relative(realRoot, r));
    if (path.dirname(cur) === cur) return false;
  }
}

function isTreeFile(f, base, root, realRoot, ctx) {
  if (!base || !f || f === "-" || f.includes("\0") || SHELL_META.test(f)) return false;
  if (f.split("/").includes("..") || hasGit(f)) return false;
  const abs = path.resolve(base, f);
  if (!isInside(abs, root) || abs === root) return false;
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith("..") || hasGit(rel)) return false;
  return !realRoot || inRealWorktree(abs, realRoot, ctx);
}

function isLoopbackUrl(word, i, part, allowed, reserved) {
  if (!word || /[\s\0]/.test(word)) return false;
  if (!part.single?.[i] && !part.plain?.[i] && /[$`\\~*?]/.test(word)) return false;
  const m = LOOPBACK_URL.exec(word);
  if (!m) return false;
  const port = Number(m[3]);
  if (!allowed.has(port) || reserved.has(port)) return false;
  if (/[{}[\]]/.test(word.slice(m[1].length + 3 + m[2].length))) return false;
  try {
    const parsed = new URL(word);
    const host = parsed.hostname.toLowerCase();
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password && (host === "127.0.0.1" || host === "[::1]" || host === "localhost");
  } catch {
    return false;
  }
}

function checkFormField(val, i, literal, treeFile) {
  if (val == null || !literal(i)) return false;
  const eq = val.indexOf("=");
  if (eq <= 0) return false;
  const name = val.slice(0, eq);
  const rhs = val.slice(eq + 1);
  if (!FORM_NAME.test(name)) return false;
  if (rhs.startsWith("@") || rhs.startsWith("<")) {
    const m = FORM_FILE.exec(rhs);
    return !!m && treeFile(m[1] ?? m[2]);
  }
  return !rhs.includes(";");
}

function splitLongEq(word) {
  const eq = word.indexOf("=");
  return eq > 2 && word.startsWith("--") ? [word.slice(0, eq), word.slice(eq + 1)] : null;
}

const isIntOpt = (val) => INT_VAL.test(val);
const isNumOpt = (val) => NUM_VAL.test(val);
const isMethodOpt = (val, idx, literal) => literal(idx) && METHOD_VAL.test(val);
const isPlainTextOpt = (val, idx, literal) => literal(idx) && !val.startsWith("@");
const isWriteOutOpt = (val, idx, literal) => literal(idx) && !val.startsWith("@") && WRITE_OUT_OK.test(val);
const isDataOpt = (val, idx, literal, treeFile) => literal(idx) && (!val.startsWith("@") || treeFile(val.slice(1)));
const isLiteralOpt = (_val, idx, literal) => literal(idx);
const isUploadOpt = (val, idx, literal, treeFile) => literal(idx) && treeFile(val);
const isOutputOpt = (val, idx, literal, treeFile) => literal(idx) && (val === "/dev/null" || treeFile(val));

const OPT_CHECKS = new Map([
  ["--retry", isIntOpt],
  ["--retry-delay", isIntOpt],
  ["-m", isNumOpt],
  ["--max-time", isNumOpt],
  ["--connect-timeout", isNumOpt],
  ["-X", isMethodOpt],
  ["-H", isPlainTextOpt],
  ["-w", isWriteOutOpt],
  ["-d", isDataOpt],
  ["--data", isDataOpt],
  ["--data-binary", isDataOpt],
  ["--data-raw", isLiteralOpt],
  ["--form-string", isLiteralOpt],
  ["-F", checkFormField],
  ["-T", isUploadOpt],
  ["--upload-file", isUploadOpt],
  ["-o", isOutputOpt],
  ["--output", isOutputOpt],
]);
const EQ_OPTS = new Set(["--retry", "--retry-delay", "--max-time", "--connect-timeout", "--data", "--data-binary", "--data-raw", "--form-string", "--upload-file", "--output"]);

function consumeFlag(words, i, literal, treeFile) {
  const word = words[i];
  if (SHORT_BOOL.test(word) || LONG_BOOL.has(word)) return i;
  const check = OPT_CHECKS.get(word);
  if (check) return words[i + 1] != null && check(words[i + 1], i + 1, literal, treeFile) ? i + 1 : -1;
  const eq = splitLongEq(word);
  if (eq && EQ_OPTS.has(eq[0])) return OPT_CHECKS.get(eq[0])(eq[1], i, literal, treeFile) ? i : -1;
  return -1;
}

const validPart = (part, ctx) =>
  !!ctx?.worktree && !ctx.leaves && !ctx.hasSetter && part?.kind === "simple" && part.words?.[0] === "curl" &&
  (part.words[1] === "-q" || part.words[1] === "--disable") &&
  !part.env.length && !part.redirects.length && !part.hasSubstitution && !part.hasBrace && !part.subs.length;

const SAFE_WORD = /^[\w@%+=:,./-]+$/;
const quoted = (w) => (SAFE_WORD.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`);
const withDisableFirst = (a) => (Array.isArray(a) ? [a[0], false, ...a.slice(1)] : a);

// The text of a `curl` that fails `loopback-curl` only because `-q` or `--disable` is not its first argument, written with
// `-q` first; null for every other curl. It reuses `loopbackCurl` on the same part with `-q` inserted, so every other
// check (port, flag, file, setter, redirect, substitution) is the same one. Shell quotes of the original are not kept:
// a word with a character outside the plain set is shown in single quotes.
export function loopbackCurlFix(part, ctx) {
  if (part?.kind !== "simple" || part.words?.[0] !== "curl" || part.words[1] === "-q" || part.words[1] === "--disable") return null;
  const fixed = { ...part, words: ["curl", "-q", ...part.words.slice(1)], single: withDisableFirst(part.single), plain: withDisableFirst(part.plain) };
  return loopbackCurl(fixed, ctx) ? fixed.words.map(quoted).join(" ") : null;
}

export function loopbackCurl(part, ctx) {
  if (!validPart(part, ctx) || !Array.isArray(ctx.loopbackPorts) || !ctx.loopbackPorts.length) return false;
  const allowed = new Set(ctx.loopbackPorts.filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535));
  if (!allowed.size) return false;
  const reserved = new Set([...DEFAULT_RESERVED_LOOPBACK_PORTS, ...(Array.isArray(ctx.reservedPorts) ? ctx.reservedPorts : [])]);

  const words = part.words;
  const base = "cwd" in ctx ? ctx.cwd : ctx.worktree;
  const root = path.resolve(ctx.worktree);
  const realRoot = ctx.realpath ? ctx.realpath(root) : null;
  const literal = (i) => !!part.single?.[i] || !!part.plain?.[i] || !SHELL_META.test(words[i]);
  const treeFile = (f) => isTreeFile(f, base, root, realRoot, ctx);

  let urls = 0;
  let endOpts = false;
  for (let i = 2; i < words.length; i++) {
    const word = words[i];
    if (!endOpts && word === "--") { endOpts = true; continue; }
    if (!endOpts && word.startsWith("-")) {
      i = consumeFlag(words, i, literal, treeFile);
      if (i < 0) return false;
      continue;
    }
    if (!isLoopbackUrl(word, i, part, allowed, reserved)) return false;
    urls++;
  }
  return urls > 0;
}
