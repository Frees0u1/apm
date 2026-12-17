// Copy-on-write seeding of configured dependency/build directories from the primary checkout into new implementer
// worktrees. Stack-agnostic: the kit names no default directories. Normative text: workflow/spec/engine.md.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../../../shared/ignore.mjs";
import { confineWorktree } from "./confine.mjs";
import { excludeOutbox } from "./delivery.mjs";
import { engineState } from "./state/index.mjs";

const isSafeRelPath = (p) => {
  if (typeof p !== "string" || !p || p.includes("\0")) return false;
  if (p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p)) return false;
  const parts = p.split(/[\\/]/).filter(Boolean);
  if (!parts.length || parts.every((seg) => seg === ".")) return false;
  return !parts.some((seg) => seg === ".." || seg === ".git");
};

const isContained = (root, candidate) => {
  const rel = path.relative(root, candidate);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
};

const sha256File = (filePath) => {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const hash = crypto.createHash("sha256");
    hash.update(fs.readFileSync(filePath));
    return { hash: hash.digest("hex"), mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
};

// Normalize worktreeSeeds config entries into { path, lockfiles } objects.
export function normalizeSeeds(seeds) {
  if (!Array.isArray(seeds)) return [];
  const out = [];
  for (const entry of seeds) {
    if (typeof entry === "string") {
      out.push({ path: entry, lockfiles: [] });
    } else if (entry && typeof entry === "object" && typeof entry.path === "string") {
      const lockfiles = Array.isArray(entry.lockfiles) ? entry.lockfiles.filter((x) => typeof x === "string") : [];
      out.push({ path: entry.path, lockfiles });
    }
  }
  return out;
}

// Clone a single directory using copy-on-write (APFS on macOS, reflink on Linux) via an atomic sibling temp rename.
// Never falls back to a deep copy: if CoW is unavailable or fails, removes any temp path and returns { ok: false }.
export function cloneDirCow(src, dst, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const exec = opts.exec ?? execFileSync;
  if (platform !== "darwin" && platform !== "linux") {
    return { ok: false, reason: "unsupported-platform" };
  }
  let srcStat;
  try {
    srcStat = fs.lstatSync(src);
  } catch {
    return { ok: false, reason: "missing-source" };
  }
  if (!srcStat.isDirectory()) {
    return { ok: false, reason: "not-a-directory" };
  }
  const parentDir = path.dirname(dst);
  try {
    fs.mkdirSync(parentDir, { recursive: true });
  } catch {
    return { ok: false, reason: "mkdir-failed" };
  }
  let parentStat;
  try {
    parentStat = fs.statSync(parentDir);
  } catch {
    return { ok: false, reason: "stat-failed" };
  }
  if (opts.srcDev !== undefined ? opts.srcDev !== parentStat.dev : srcStat.dev !== parentStat.dev) {
    return { ok: false, reason: "cross-device" };
  }
  const tmpName = `.apm-seed-${path.basename(dst)}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const tmpDst = path.join(parentDir, tmpName);
  const args = platform === "darwin" ? ["-cRp", src, tmpDst] : ["--reflink=always", "-a", src, tmpDst];
  try {
    exec("cp", args, { stdio: "pipe" });
    fs.renameSync(tmpDst, dst);
    return { ok: true };
  } catch (err) {
    try {
      fs.rmSync(tmpDst, { recursive: true, force: true });
    } catch (cleanErr) {
      ignore("failed temp clone directory could not be removed", cleanErr);
    }
    return { ok: false, reason: "cow-unavailable", error: String(err?.message || err) };
  }
}

// Seed configured directories from primaryRoot into targetDir and record outcomes in <targetDir>/.apm/seed.json.
export function seedWorktree(primaryRoot, targetDir, seeds, opts = {}) {
  const normalized = normalizeSeeds(seeds);
  if (!normalized.length) return { seeded: [], skipped: true };
  const primary = path.resolve(primaryRoot);
  const target = path.resolve(targetDir);
  if (primary === target) return { seeded: [], skipped: true, reason: "same-directory" };

  const results = [];
  for (const entry of normalized) {
    if (!isSafeRelPath(entry.path)) {
      results.push({ path: entry.path, status: "fallback", reason: "invalid-path" });
      continue;
    }
    const src = path.resolve(primary, entry.path);
    const dst = path.resolve(target, entry.path);
    if (!isContained(primary, src) || !isContained(target, dst)) {
      results.push({ path: entry.path, status: "fallback", reason: "invalid-path" });
      continue;
    }
    if (fs.existsSync(dst)) {
      results.push({ path: entry.path, status: "exists" });
      continue;
    }
    let srcStat;
    try {
      srcStat = fs.lstatSync(src);
    } catch {
      results.push({ path: entry.path, status: "fallback", reason: "missing-source" });
      continue;
    }
    if (!srcStat.isDirectory()) {
      results.push({ path: entry.path, status: "fallback", reason: "not-a-directory" });
      continue;
    }

    let stale = false;
    let staleReason = null;
    if (entry.lockfiles.length > 0) {
      for (const lf of entry.lockfiles) {
        if (!isSafeRelPath(lf)) {
          stale = true;
          staleReason = "invalid-lockfile";
          break;
        }
        const primaryLf = path.resolve(primary, lf);
        const targetLf = path.resolve(target, lf);
        if (!isContained(primary, primaryLf) || !isContained(target, targetLf)) {
          stale = true;
          staleReason = "invalid-lockfile";
          break;
        }
        const pInfo = sha256File(primaryLf);
        const tInfo = sha256File(targetLf);
        if (!pInfo || !tInfo) {
          stale = true;
          staleReason = "lockfile-missing";
          break;
        }
        if (pInfo.hash !== tInfo.hash) {
          stale = true;
          staleReason = "lockfile-mismatch";
          break;
        }
        if (srcStat.mtimeMs < pInfo.mtimeMs) {
          stale = true;
          staleReason = "primary-seed-older";
          break;
        }
      }
    }

    const cloned = cloneDirCow(src, dst, opts);
    if (!cloned.ok) {
      results.push({ path: entry.path, status: "fallback", reason: cloned.reason });
    } else if (entry.lockfiles.length === 0) {
      results.push({ path: entry.path, status: "seeded" });
    } else if (stale) {
      results.push({ path: entry.path, status: "stale", reason: staleReason });
    } else {
      results.push({ path: entry.path, status: "fresh" });
    }
  }

  const nowMs = typeof opts.now === "function" ? opts.now() : Date.now();
  const record = {
    v: 1,
    at: new Date(nowMs).toISOString(),
    primary,
    seeds: results,
  };
  try {
    const apmDir = path.join(target, ".apm");
    fs.mkdirSync(apmDir, { recursive: true });
    fs.writeFileSync(path.join(apmDir, "seed.json"), JSON.stringify(record, null, 2) + "\n");
  } catch (err) {
    ignore("seed.json could not be written; implementer falls back to commands.setup", err);
  }

  return { seeded: results, skipped: false };
}

// Prepare a worktree before agent launch: exclude outbox, seed configured directories (implementer worktrees only),
// and apply provider confinement. Returns the provider launch options or null.
export function prepareWorktree(engine, run, built, targetDir) {
  if (!targetDir) return null;
  excludeOutbox(targetDir);
  if (built.worktree && engine.config?.root && Array.isArray(engine.config?.worktreeSeeds) && engine.config.worktreeSeeds.length > 0) {
    const seedRes = seedWorktree(engine.config.root, targetDir, engine.config.worktreeSeeds, { now: engine.now });
    if (!seedRes.skipped) engineState(engine).events.append({ kind: "worktree.seed", run: run.run, dir: targetDir, seeds: seedRes.seeded }, engine.now());
  }
  // A worktree that was there before the run keeps what the owner had: files the settings replace are copied aside first.
  const backupDir = built.worktree?.mode === "existing" ? path.join(targetDir, ".apm", "tmp", "backup", run.run) : null;
  const confined = confineWorktree(engine.config, run, targetDir, { backupDir });
  if (confined?.problems?.length) throw new Error(`worktree confinement failed: ${confined.problems.join("; ")}`);
  if (confined) engineState(engine).events.append({ kind: "run.confine", run: run.run, file: confined.file, problems: confined.problems, ...(confined.replaced ? { replaced: confined.replaced } : {}), ...(confined.backedUp ? { backedUp: confined.backedUp } : {}) }, engine.now());
  return confined?.launch ?? null;
}
