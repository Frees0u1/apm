// Machine-level APM repository registry (${XDG_CONFIG_HOME:-~/.config}/apm/repositories.json) and read-only
// directory scan fallback. Stores only slug, canonical primary checkout path and lastSeen timestamp — never secrets.
import { execFileSync } from "node:child_process";
import { ignore } from "../../shared/ignore.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONFIG_PATH, EXAMPLE_PATH } from "./config.mjs";
import { configHome } from "./config/paths.mjs";

const SKIP_DIRS = new Set([
  ".git",
  ".worktrees",
  "node_modules",
  ".cache",
  ".npm",
  ".pnpm-store",
  ".yarn",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  "target",
  "vendor",
  ".next",
  ".nuxt",
  ".Trash",
]);

const DEFAULT_MAX_DEPTH = 6;
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 2_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

const sleepSync = (ms) => {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
};

const isFile = (file) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

const isDir = (dir) => {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

const realPath = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

const expandHome = (p, env = process.env) => {
  const home = env.HOME || os.homedir();
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
};

// Strip ambient git override env vars (e.g. inside git hooks) so inspecting arbitrary checkouts always targets `cwd`.
function gitIn(cwd, args) {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function cleanRepoSlug(root) {
  try {
    const url = gitIn(root, ["remote", "get-url", "origin"]);
    const m = /[/:]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
    if (m) return `${m[1]}/${m[2]}`;
  } catch (e) {
    ignore("no origin remote: the repository is named after its folder", e);
  }
  return `local/${path.basename(root)}`;
}

function cleanGitRoots(dir) {
  const toplevel = realPath(gitIn(dir, ["rev-parse", "--show-toplevel"]));
  const common = realPath(gitIn(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  const primary = path.basename(common) === ".git" ? realPath(path.dirname(common)) : toplevel;
  return { toplevel, primary };
}

// Exclusive lockfile around read-modify-write of repositories.json so concurrent CLI runs never drop each other's updates.
function withRegistryLock(target, fn) {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const lock = `${target}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lock, "wx", 0o600);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lock, { force: true });
          continue;
        }
      } catch (e) {
        ignore("the lock vanished between the failed open and the stat: retry", e);
      }
      if (Date.now() >= deadline) throw new Error(`timed out waiting for registry lock ${lock}`);
      sleepSync(15);
    }
  }
  try {
    fs.writeFileSync(fd, `${process.pid}\n`);
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch (e) {
      ignore("a lock descriptor that cannot be closed is released with the process; the lock file is removed next", e);
    }
    fs.rmSync(lock, { force: true });
  }
}

// Registry file in APM's config home, beside the per-repository profiles: ${APM_CONFIG_HOME:-${XDG_CONFIG_HOME:-~/.config}/apm}.
export function registryPath(env = process.env) {
  if (env.APM_CONFIG_HOME) return path.join(configHome(env), "repositories.json");
  // A relative XDG_CONFIG_HOME is ignored, as the XDG spec says.
  const xdg = env.XDG_CONFIG_HOME || "";
  const base = path.isAbsolute(xdg) ? xdg : path.join(env.HOME || os.homedir(), ".config");
  return path.resolve(base, "apm", "repositories.json");
}

export function hasApmConfig(dir) {
  return isFile(path.join(dir, EXAMPLE_PATH)) || isFile(path.join(dir, CONFIG_PATH));
}

export function readRegistry({ file, env = process.env } = {}) {
  const target = file || registryPath(env);
  let text;
  try {
    text = fs.readFileSync(target, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { version: 1, repos: [] };
    throw e;
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${target}: expected valid JSON`);
  }
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.repos)) {
    throw new Error(`${target}: expected { version, repos: [...] }`);
  }
  if (raw.version !== 1) {
    throw new Error(`${target}: unsupported registry version ${JSON.stringify(raw.version)}`);
  }
  const repos = raw.repos
    .filter((r) => r && typeof r === "object" && typeof r.slug === "string" && r.slug && typeof r.path === "string" && r.path)
    .map((r) => ({ slug: r.slug, path: r.path, lastSeen: typeof r.lastSeen === "string" ? r.lastSeen : null }));
  return { version: 1, repos };
}

export function writeRegistry(data, { file, env = process.env } = {}) {
  const target = file || registryPath(env);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const payload = { version: 1, repos: Array.isArray(data?.repos) ? data.repos : [] };
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return target;
}

// Records (or refreshes) the primary checkout of `root` in the machine registry.
// Returns the written entry, or null when the checkout has no APM config.
export function registerRepo(root, { file, env = process.env, now = new Date() } = {}) {
  const { primary } = cleanGitRoots(root);
  if (!hasApmConfig(primary)) return null;
  const slug = cleanRepoSlug(primary);
  const lastSeen = (now instanceof Date ? now : new Date(now)).toISOString();
  const target = file || registryPath(env);
  return withRegistryLock(target, () => {
    const reg = readRegistry({ file: target, env });
    const key = slug.toLowerCase();
    const next = reg.repos.filter((r) => r.slug.toLowerCase() !== key && realPath(r.path) !== primary);
    const entry = { slug, path: primary, lastSeen };
    next.push(entry);
    next.sort((a, b) => a.slug.toLowerCase().localeCompare(b.slug.toLowerCase()));
    writeRegistry({ version: 1, repos: next }, { file: target, env });
    return entry;
  });
}

// Best-effort refresh on use: never breaks a CLI command when the config dir is read-only or unavailable.
export function tryRegisterRepo(root, options = {}) {
  try {
    return registerRepo(root, options);
  } catch {
    return null;
  }
}

// Validates that a directory is a live git checkout with APM config.
// When `allowWorktree` is false (registry entries), the directory itself must be an absolute primary checkout root.
export function inspectCheckout(dir, { allowWorktree = false } = {}) {
  if (!allowWorktree && !path.isAbsolute(dir)) return { ok: false, reason: "path must be absolute" };
  if (!fs.existsSync(dir)) return { ok: false, reason: "checkout not found" };
  if (!isDir(dir)) return { ok: false, reason: "not a directory" };
  const resolved = realPath(dir);
  const dotGit = path.join(resolved, ".git");
  if (!fs.existsSync(dotGit)) return { ok: false, reason: "not a git checkout" };
  let roots;
  try {
    roots = cleanGitRoots(resolved);
  } catch {
    return { ok: false, reason: "not a git checkout" };
  }
  if (roots.toplevel !== resolved) {
    return { ok: false, reason: "not a git checkout" };
  }
  if (!allowWorktree && roots.primary !== resolved) {
    return { ok: false, reason: "not a primary checkout" };
  }
  if (!hasApmConfig(roots.primary)) return { ok: false, reason: "no APM config found" };
  return { ok: true, slug: cleanRepoSlug(roots.primary), path: roots.primary };
}

// Read-only recursive scan of one or more root directories for git checkouts containing APM config.
export function scanRepos(dirs, { env = process.env, maxDepth = DEFAULT_MAX_DEPTH } = {}) {
  const repos = [];
  const skipped = [];
  const visited = new Set();

  const walk = (dir, depth) => {
    const resolved = realPath(dir);
    if (visited.has(resolved)) return;
    visited.add(resolved);

    const hasGit = fs.existsSync(path.join(resolved, ".git"));
    if (hasApmConfig(resolved)) {
      const check = inspectCheckout(resolved, { allowWorktree: true });
      if (check.ok) repos.push({ slug: check.slug, path: check.path, source: "scan", lastSeen: null });
      else skipped.push({ slug: null, path: resolved, source: "scan", reason: check.reason });
      return;
    }
    // Do not descend into non-APM git repositories.
    if (hasGit || depth >= maxDepth) return;

    let entries;
    try {
      entries = fs.readdirSync(resolved, { withFileTypes: true });
    } catch (e) {
      if (depth === 0) skipped.push({ slug: null, path: resolved, source: "scan", reason: `unreadable directory (${e.code || e.message})` });
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(resolved, entry.name), depth + 1);
    }
  };

  for (const raw of dirs || []) {
    if (typeof raw !== "string" || !raw.trim()) {
      skipped.push({ slug: null, path: String(raw ?? ""), source: "scan", reason: "empty scan path" });
      continue;
    }
    const target = path.resolve(expandHome(raw, env));
    if (!fs.existsSync(target) || !isDir(target)) {
      skipped.push({ slug: null, path: target, source: "scan", reason: "scan directory not found" });
      continue;
    }
    walk(target, 0);
  }
  return { repos, skipped };
}

// Combines registered repositories and optional scan roots, de-duplicated by slug (registry wins over scan).
// Missing, moved, non-git, or unconfigured checkouts are reported in `skipped` and never fatal.
export function discoverRepos({ scanDirs = [], file, env = process.env, maxDepth = DEFAULT_MAX_DEPTH } = {}) {
  const seen = new Map();
  const skipped = [];
  const targetFile = file || registryPath(env);

  let reg = { version: 1, repos: [] };
  try {
    reg = readRegistry({ file: targetFile, env });
  } catch (e) {
    skipped.push({ slug: null, path: targetFile, source: "registry", reason: e.message });
  }

  for (const entry of reg.repos) {
    const check = inspectCheckout(entry.path, { allowWorktree: false });
    if (!check.ok) {
      skipped.push({ slug: entry.slug, path: entry.path, source: "registry", reason: check.reason });
      continue;
    }
    const key = check.slug.toLowerCase();
    if (!seen.has(key)) {
      seen.set(key, { slug: check.slug, path: check.path, source: "registry", lastSeen: entry.lastSeen ?? null });
    }
  }

  if (scanDirs.length) {
    const scanned = scanRepos(scanDirs, { env, maxDepth });
    skipped.push(...scanned.skipped);
    for (const r of scanned.repos) {
      const key = r.slug.toLowerCase();
      if (!seen.has(key)) seen.set(key, r);
    }
  }

  const repos = [...seen.values()].sort((a, b) => a.slug.toLowerCase().localeCompare(b.slug.toLowerCase()));
  return { repos, skipped };
}

export function formatRepos({ repos, skipped }) {
  const lines = [];
  if (repos.length) {
    const slugW = Math.max(...repos.map((r) => r.slug.length));
    const pathW = Math.max(...repos.map((r) => r.path.length));
    for (const r of repos) {
      lines.push(`${r.slug.padEnd(slugW)}  ${r.path.padEnd(pathW)}  ${r.source}`);
    }
  } else {
    lines.push("no APM repositories found (run apm-flow init or apm-flow setup in a repository, or pass --scan <dir>)");
  }
  if (skipped.length) {
    lines.push("");
    lines.push("skipped:");
    for (const s of skipped) {
      const label = s.slug ? `${s.slug}  ${s.path}` : s.path;
      lines.push(`  ${label} (${s.source}: ${s.reason})`);
    }
  }
  return lines.join("\n");
}
