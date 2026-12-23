// A named lock file in a directory: created atomically with a hard link from a private temp file. A lock is only ever
// removed under a short-lived guard file (`.<name>.reclaim`, created with `wx`): stale reclaim and release both read
// the lock under the guard and unlink it only when its content is the one they expect, so a live lock is never moved
// aside and no process can remove another holder's lock. Used by engine/store.mjs, config/store.mjs, repos.mjs, and
// supervisor-session.mjs.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../../shared/ignore.mjs";

const MUTEX_STALE_MS = 30_000;
const GUARD_SPIN_MS = 500;
const GUARD_WAIT_MS = 2;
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

// Takes the guard file, or returns false. A guard older than staleMs (its owner died) is removed once and retaken.
function takeGuard(guardPath, now, staleMs, spinMs) {
  const deadline = Date.now() + spinMs;
  for (;;) {
    try {
      fs.writeFileSync(guardPath, `${process.pid}`, { flag: "wx" });
      return true;
    } catch (e) {
      if (e.code !== "EEXIST") {
        ignore("guard file could not be created; treat the lock as busy", e);
        return false;
      }
    }
    const mtime = statMtime(guardPath, now);
    if (mtime !== null && now - mtime >= staleMs) {
      fs.rmSync(guardPath, { force: true });
      continue;
    }
    if (Date.now() >= deadline) return false;
    sleepSync(GUARD_WAIT_MS);
  }
}

// Deletes leftovers of killed processes (`.<name>.*.tmp|stale|rel`) older than staleMs.
function sweepLeftovers(dir, name, now, staleMs, keep) {
  const prefix = `.${name}.`;
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (e) {
    ignore("directory could not be listed for the leftover sweep", e);
    return;
  }
  for (const entry of entries) {
    if (entry === keep || !entry.startsWith(prefix) || !/\.(tmp|stale|rel)$/.test(entry)) continue;
    const full = path.join(dir, entry);
    const mtime = statMtime(full, null);
    if (mtime !== null && now - mtime >= staleMs) fs.rmSync(full, { recursive: true, force: true });
  }
}

// Under the guard: removes the lock if it is still the stale one that was inspected. True when the path is free.
function removeStale(lockPath, info, now, staleMs) {
  const cur = inspectLock(lockPath, now);
  if (cur.kind === "missing") return true;
  if (cur.kind === "file" && info.kind === "file" && cur.content === info.content && now - cur.since >= staleMs) {
    fs.unlinkSync(lockPath);
    return true;
  }
  if (cur.kind === "dir" && now - cur.since >= staleMs) {
    // Legacy directory lock of an old-version writer that has been idle past the stale window.
    fs.rmSync(lockPath, { recursive: true, force: true });
    return true;
  }
  return false;
}

// Takes the guard without waiting and clears the stale lock under it. True when the lock path is free.
function reclaimStale(guardPath, lockPath, info, now, staleMs) {
  if (!takeGuard(guardPath, now, staleMs, 0)) return false;
  try {
    return removeStale(lockPath, info, now, staleMs);
  } finally {
    fs.rmSync(guardPath, { force: true });
  }
}

function releaseLock(guardPath, lockPath, mine, now, staleMs) {
  if (!takeGuard(guardPath, now, staleMs, GUARD_SPIN_MS)) return;
  try {
    if (fs.readFileSync(lockPath, "utf8") === mine) fs.unlinkSync(lockPath);
  } catch (e) {
    ignore("lock already gone or not readable as our lock file", e);
  } finally {
    fs.rmSync(guardPath, { force: true });
  }
}

// Runs fn while holding the mutex file `name` (created atomically via hard link), or returns {ok: false, busy: true}
// while another holds it. A lock older than staleMs is reclaimed by one process at a time under a guard file. The file
// holds "<time> <pid> <token>", so a holder removes only its own lock.
export function withMutex(dir, now, fn, name, { staleMs = MUTEX_STALE_MS, mode } = {}) {
  const lockPath = path.join(dir, name);
  const token = crypto.randomBytes(8).toString("hex");
  const mine = `${now} ${process.pid} ${token}`;
  const tmp = path.join(dir, `.${name}.${process.pid}.${token}.tmp`);
  const guardPath = path.join(dir, `.${name}.reclaim`);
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
        // The path is free after the guard is gone; a racing process that links first just makes us busy.
        if (reclaimStale(guardPath, lockPath, info, now, staleMs)) acquired = tryLink();
        sweepLeftovers(dir, name, now, staleMs, path.basename(tmp));
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }

  if (!acquired) return { ok: false, busy: true };
  try {
    return fn();
  } finally {
    releaseLock(guardPath, lockPath, mine, now, staleMs);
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
