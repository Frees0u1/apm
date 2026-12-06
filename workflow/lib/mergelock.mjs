// `apm-flow merge-lock`: orders landers on the same base branch (05 section 5.4). A lander acquires the lock before it
// rebases and releases it after the merge and its cleanup (or whenever it stops), so two landings never rebase onto or
// merge into the same base at once; a second lander waits its turn. The lock never waits for other runs and holds
// nothing else: the fleet hold is retired. A lock not refreshed for STALE_MS is ignored, so a lander that died never
// blocks the queue for long.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { locked } from "./engine/store.mjs";
import { readJson, writeJson } from "./state.mjs";

export const MERGE_LOCK = "merge-lock.json";
// Every read-modify-write of merge-lock.json runs under this mutex (engine/store.mjs locked), so landers on different
// bases never drop each other's lock and two landers on one base never both see it free.
const MUTEX = "merge-lock.mutex";
export const STALE_MS = 2 * 3600_000;
export const DEFAULT_BASE = "main";

// The base a lock names when --base is not given: the repository's default branch as the clone knows it
// (origin/HEAD), else DEFAULT_BASE.
export function defaultBase(cwd = process.cwd()) {
  try {
    const ref = execFileSync("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return ref.replace(/^origin\//, "") || DEFAULT_BASE;
  } catch {
    return DEFAULT_BASE;
  }
}

// merge-lock.json: { v: 2, locks: { <base>: { pr, base, host, since, seen } } }, one lock per base branch.
const file = (dir) => path.join(dir, MERGE_LOCK);
const readLocks = (dir) => {
  const l = readJson(file(dir), null);
  return l?.v === 2 && l.locks && typeof l.locks === "object" ? l.locks : {};
};
const fresh = (l, now) => Boolean(l) && now - Date.parse(l.seen || l.since) < STALE_MS;

// The lock in force on a base, or null (none, or stale).
export function activeLock(dir, now = Date.now(), base = DEFAULT_BASE) {
  const l = readLocks(dir)[base];
  return fresh(l, now) ? l : null;
}
// Every lock in force, one per base.
export const activeLocks = (dir, now = Date.now()) => Object.values(readLocks(dir)).filter((l) => fresh(l, now));

export const describeLock = (l) => `PR #${l.pr} is landing on ${l.base || DEFAULT_BASE} (${l.host}), since ${l.since}`;

// { ok, lock } or { ok: false, other }. The same PR acquiring again refreshes its lock.
// Throws (code BUSY) when the mutex stays held by another apm-flow.
export function takeLock(dir, { pr, base = DEFAULT_BASE, now = Date.now(), host = os.hostname() }) {
  fs.mkdirSync(dir, { recursive: true });
  return locked(dir, MUTEX, () => {
    const locks = readLocks(dir);
    const other = fresh(locks[base], now) ? locks[base] : null;
    if (other && other.pr !== pr) return { ok: false, other };
    const at = new Date(now).toISOString();
    const lock = { pr, base, host, since: other?.since || at, seen: at };
    writeJson(file(dir), { v: 2, locks: { ...locks, [base]: lock } });
    return { ok: true, lock };
  });
}

// Removes the PR's lock on a base, only for the PR that holds it.
export function releaseLock(dir, pr, base = DEFAULT_BASE) {
  if (!fs.existsSync(file(dir))) return null;
  return locked(dir, MUTEX, () => {
    const locks = readLocks(dir);
    const l = locks[base];
    if (!l) return null;
    if (l.pr !== pr) return `the merge lock on ${base} belongs to PR #${l.pr}`;
    delete locks[base];
    writeJson(file(dir), { v: 2, locks });
    return null;
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Waits for the lock (another lander's turn), refreshing nothing else. { ok: true, lock } or, after timeoutMs,
// { ok: false, other } (another lander still holds it).
export async function acquire(dir, { pr, base = DEFAULT_BASE, timeoutMs = 30 * 60_000, intervalMs = 30_000, log = () => {} }) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    let t;
    try {
      t = takeLock(dir, { pr, base });
    } catch (e) {
      if (e.code !== "BUSY") throw e;
      t = { ok: false, other: activeLock(dir, Date.now(), base) ?? { pr: "?", base, host: "?", since: "?" } };
    }
    if (t.ok) return { ok: true, lock: t.lock };
    if (Date.now() >= until) return { ok: false, other: t.other };
    log(`waiting for the merge lock: ${describeLock(t.other)}`);
    await sleep(Math.min(intervalMs, Math.max(0, until - Date.now())));
  }
}
