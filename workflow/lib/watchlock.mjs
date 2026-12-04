// One watch per repository. `apm-flow watch` holds watch.json in the state directory (pid, overseer id, host, a token,
// start time, last pass). It is taken and changed only under the watch.claiming mutex, so two watches starting at
// once cannot both win. While a live watch holds it, a new watch is refused. It can be taken over when its pid is not
// running, when it was not refreshed within the staleness window, when its overseer id no longer holds the claim, or
// when it has no overseer id while an overseer is online.
// The watch checks on every pass that it still holds the lock, and releases it (only its own) when it ends.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { activeOverseer, currentClaim, withMutex } from "./overseer.mjs";
import { readJson, writeJson } from "./state.mjs";

export const WATCH_LOCK = "watch.json";
const MUTEX = "watch.claiming";
// A lock not refreshed for max(WATCH_STALE_MS, 3 intervals) belongs to a watch that hangs or is gone.
export const WATCH_STALE_MS = 30 * 60_000;
// Exit codes: another watch holds the lock; the --id is not the overseer claim.
export const EXIT_WATCHING = 4;
export const EXIT_NOT_CLAIM = 5;

// Thrown from a watch pass to end the watch with an exit code and a line.
export class WatchStop extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const lockFile = (dir) => path.join(dir, WATCH_LOCK);

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM"; // alive, owned by someone else
  }
}

// Why the lock can be taken over, or null while its watch is live. The pid is checked only on the same host.
export function lockGone(dir, lock, { now = Date.now(), host = os.hostname(), alive = pidAlive } = {}) {
  if (lock.host === host && !alive(lock.pid)) return `its pid ${lock.pid} is not running`;
  if (now - Date.parse(lock.seen) > Math.max(WATCH_STALE_MS, 3 * (Number(lock.intervalMs) || 0))) return `it was last refreshed at ${lock.seen}`;
  if (lock.id && currentClaim(dir)?.id !== lock.id) return `its overseer ${lock.id} no longer holds the claim`;
  if (!lock.id && activeOverseer(dir, now)) return "it has no overseer id, and an overseer is online";
  return null;
}

// {ok: true, lock, replaced?: {lock, why}} | {ok: false, other} | {ok: false, busy: true}.
export function takeWatch(dir, { id = null, intervalMs = 120_000, pid = process.pid, host = os.hostname(), now = Date.now(), token = crypto.randomBytes(8).toString("hex"), alive = pidAlive } = {}) {
  return withMutex(
    dir,
    now,
    () => {
      const current = readJson(lockFile(dir), null);
      const why = current && lockGone(dir, current, { now, host, alive });
      if (current && !why) return { ok: false, other: current };
      const at = new Date(now).toISOString();
      const lock = { pid, id, host, token, since: at, seen: at, intervalMs };
      writeJson(lockFile(dir), lock);
      return { ok: true, lock, ...(current ? { replaced: { lock: current, why } } : {}) };
    },
    MUTEX,
  );
}

// A watch pass: "ok" (refreshed), "busy" (someone is taking the lock right now; ownership is checked next pass), or
// the lock that replaced this one (null when it was removed).
export function refreshWatch(dir, token, now = Date.now()) {
  const r = withMutex(
    dir,
    now,
    () => {
      const lock = readJson(lockFile(dir), null);
      if (lock?.token !== token) return { lost: true, other: lock };
      writeJson(lockFile(dir), { ...lock, seen: new Date(now).toISOString() });
      return { lost: false };
    },
    MUTEX,
  );
  return r.busy ? "busy" : r.lost ? { other: r.other } : "ok";
}

// Removes the lock only while it still carries this watch's token, so an ended watch never drops its successor's.
export function releaseWatch(dir, token) {
  if (readJson(lockFile(dir), null)?.token === token) fs.rmSync(lockFile(dir), { force: true });
}

export const describeWatch = (lock) => `pid ${lock.pid} on ${lock.host} since ${lock.since}${lock.id ? ` (overseer ${lock.id})` : ""}`;
