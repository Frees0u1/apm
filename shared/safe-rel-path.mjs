// True when `p` is a relative path inside a repository: non-empty string, no NUL, no leading / or \, no Windows drive
// prefix, not dot-only, and no `..` or `.git` segment. Pure ESM with zero Node built-in imports.
export function safeRelPath(p) {
  if (typeof p !== "string" || !p || p.includes("\0")) return false;
  if (p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p)) return false;
  const parts = p.split(/[\\/]/).filter(Boolean);
  if (!parts.length || parts.every((seg) => seg === ".")) return false;
  return !parts.some((seg) => seg === ".." || seg === ".git");
}
