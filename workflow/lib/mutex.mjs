// A named lock file in a directory: created atomically with a hard link from a private temp file, reclaimed atomically
// when stale via rename-and-verify, and released only when its owner token still matches. Used by engine/store.mjs,
// config/store.mjs, repos.mjs, and supervisor-session.mjs.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../../shared/ignore.mjs";

const MUTEX_STALE_MS = 30_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export function sleepSync(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function parseLockTime(text) {
  const parts = text.trim().split(" ");
  if (parts.length !== 3) return null;
  const t = Number(parts[0]);
  return Number.isFinite(t) && t > 0 ? t : null;
}

function statMtime(filePath, fallback) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch (e) {
    if (e.code === "ENOENT") return null;
    return fallback;
  }
}

function inspectLock(lockPath, now) {
  try {
    const content = fs.readFileSync(lockPath, "utf8");
    const parsed = parseLockTime(content);
    if (parsed !== null) return { kind: "file", content, since: parsed };
    const mtime = statMtime(lockPath, now);
    if (mtime === null) return { kind: "missing" };
    return { kind: "file", content, since: mtime };
  } catch (e) {
    if (e.code === "ENOENT") return { kind: "missing" };
    if (e.code === "EISDIR") {
      const mtime = statMtime(lockPath, now);
      if (mtime === null) return { kind: "missing" };
      return { kind: "dir", since: mtime };
    }
    return { kind: "busy" };
  }
}

function restoreLock(fromPath, lockPath, isDir) {
  try {
    if (isDir) fs.renameSync(fromPath, lockPath);
    else fs.linkSync(fromPath, lockPath);
  } catch (e) {
    ignore("another holder already claimed the lock path while restoring", e);
  }
}

function reclaimStale(dir, name, lockPath, info, now, staleMs) {
  const stalePath = path.join(dir, `.${name}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.stale`);
  try {
    fs.renameSync(lockPath, stalePath);
  } catch (e) {
    if (e.code === "ENOENT") return true;
    ignore("stale lock could not be renamed aside; treat as busy", e);
    return false;
  }
  try {
    if (info.kind === "file") {
      let actual;
      try {
        actual = fs.readFileSync(stalePath, "utf8");
      } catch (e) {
        if (e.code === "EISDIR") {
          const mtime = statMtime(stalePath, now);
          if (mtime === null || now - mtime < staleMs) {
            restoreLock(stalePath, lockPath, true);
            return false;
          }
          return true;
        }
        ignore("renamed stale file could not be read; treat as busy", e);
        return false;
      }
      if (actual !== info.content) {
        restoreLock(stalePath, lockPath, false);
        return false;
      }
      return true;
    }
    // Legacy directory lock.
    let st;
    try {
      st = fs.lstatSync(stalePath);
    } catch (e) {
      ignore("renamed stale directory vanished before verification", e);
      return true;
    }
    if (st.isDirectory()) {
      if (now - st.mtimeMs < staleMs) {
        restoreLock(stalePath, lockPath, true);
        return false;
      }
      return true;
    }
    // Replaced by a file between inspect and rename: restore it if fresh.
    let actual = null;
    try {
      actual = fs.readFileSync(stalePath, "utf8");
    } catch (e) {
      ignore("replaced lock file could not be read; restore it", e);
    }
    const since = actual !== null ? (parseLockTime(actual) ?? st.mtimeMs) : st.mtimeMs;
    if (now - since < staleMs) {
      restoreLock(stalePath, lockPath, false);
      return false;
    }
    return true;
  } finally {
    fs.rmSync(stalePath, { recursive: true, force: true });
  }
}

function releaseLock(dir, name, lockPath, mine) {
  try {
    if (fs.readFileSync(lockPath, "utf8") !== mine) return;
  } catch (e) {
    ignore("lock already gone or not readable as our lock file", e);
    return;
  }
  const relPath = path.join(dir, `.${name}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.rel`);
  try {
    fs.renameSync(lockPath, relPath);
  } catch (e) {
    if (e.code === "ENOENT") return;
    ignore("lock could not be renamed for release; leave it in place", e);
    return;
  }
  try {
    const actual = fs.readFileSync(relPath, "utf8");
    if (actual !== mine) restoreLock(relPath, lockPath, false);
  } catch (e) {
    if (e.code === "EISDIR") restoreLock(relPath, lockPath, true);
    else ignore("moved release file could not be read; remove it in finally", e);
  } finally {
    fs.rmSync(relPath, { recursive: true, force: true });
  }
}

// Runs fn while holding the mutex file `name` (created atomically via hard link), or returns {ok: false, busy: true}
// while another holds it. A lock older than staleMs is reclaimed atomically via rename-and-verify. The file holds
// "<time> <pid> <token>", so a holder removes only its own lock.
export function withMutex(dir, now, fn, name, { staleMs = MUTEX_STALE_MS, mode } = {}) {
  const lockPath = path.join(dir, name);
  const token = crypto.randomBytes(8).toString("hex");
  const mine = `${now} ${process.pid} ${token}`;
  const tmp = path.join(dir, `.${name}.${process.pid}.${token}.tmp`);
  fs.writeFileSync(tmp, mine, mode !== undefined ? { flag: "wx", mode } : { flag: "wx" });

  const tryLink = () => {
    try {
      fs.linkSync(tmp, lockPath);
      return true;
    } catch (e) {
      if (e.code === "EEXIST") return false;
      throw e;
    }
  };

  let acquired = false;
  try {
    acquired = tryLink();
    if (!acquired) {
      const info = inspectLock(lockPath, now);
      if (info.kind === "missing") {
        acquired = tryLink();
      } else if ((info.kind === "file" || info.kind === "dir") && now - info.since >= staleMs) {
        if (reclaimStale(dir, name, lockPath, info, now, staleMs)) acquired = tryLink();
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }

  if (!acquired) return { ok: false, busy: true };
  try {
    return fn();
  } finally {
    releaseLock(dir, name, lockPath, mine);
  }
}

// Retrying wrapper around withMutex for callers that wait briefly while another writer holds the lock.
export function withFileLock(
  dir,
  name,
  fn,
  {
    now = () => Date.now(),
    staleMs = MUTEX_STALE_MS,
    tries = null,
    timeoutMs = null,
    waitMs = 20,
    mode,
    dirMode,
    onTimeout,
  } = {},
) {
  fs.mkdirSync(dir, dirMode !== undefined ? { recursive: true, mode: dirMode } : { recursive: true });
  const deadline = timeoutMs !== null ? now() + timeoutMs : null;
  const maxTries = tries ?? (deadline === null ? 1 : Infinity);
  for (let i = 0; ; i++) {
    const r = withMutex(dir, now(), () => ({ ok: true, value: fn() }), name, { staleMs, mode });
    if (!r?.busy) return r.value;
    const exhausted = i + 1 >= maxTries || (deadline !== null && now() >= deadline);
    if (exhausted) {
      if (onTimeout) throw onTimeout();
      const e = new Error(`${path.join(dir, name)} is held by another apm-flow; try again`);
      e.code = "BUSY";
      throw e;
    }
    sleepSync(waitMs);
  }
}
