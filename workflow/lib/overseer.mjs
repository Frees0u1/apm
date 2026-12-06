// One overseer per repository at a time. `apm-flow overseer claim` takes the lock in the state directory and prints
// its id. Only the holder refreshes it, by id: `apm-flow overseer claim --id <id>` at every loop pass and
// `apm-flow watch --id <id>` while it waits. A lock not refreshed for STALE_MS belongs to an overseer that is gone.
// A new overseer starts from its own records: the previous one's agents.md and handled.txt move to previous/<time>/,
// because GitHub (labels, markers, reports) is the shared truth.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJson, writeJson } from "./state.mjs";

export const LOCK = "overseer.json";
export const STALE_MS = 60 * 60_000;
export const DISPATCH_LOCK = "dispatch.lock";
// An overseer's own records (acks/ is handled signals, holds/ is held signals); dispatch.json (the dispatcher's),
// deferred.txt (issue deferral decisions) and PAUSED* stay.
export const OWN_RECORDS = ["agents.md", "handled.txt", "acks", "holds"];
// A claim in progress, so two claims at the same moment cannot both win; an older one was interrupted.
const MUTEX = "overseer.claiming";
// agents.md is changed under this one (bin/apm-flow.mjs editLedger).
export const LEDGER_MUTEX = "agents.md.lock";
const MUTEX_STALE_MS = 30_000;

const lockFile = (dir) => path.join(dir, LOCK);

// The lock if an overseer is online (refreshed within STALE_MS), else null.
export function activeOverseer(dir, now = Date.now()) {
  const lock = readJson(lockFile(dir), null);
  return lock && now - Date.parse(lock.seen) < STALE_MS ? lock : null;
}

export function activeDispatcher(dir) {
  let pid;
  try {
    pid = Number(fs.readFileSync(path.join(dir, DISPATCH_LOCK), "utf8"));
    if (!Number.isInteger(pid) || pid <= 0) return null;
    process.kill(pid, 0);
    return pid;
  } catch (e) {
    return e.code === "EPERM" ? pid : null;
  }
}

// Serialize the transition between an overseer and a scheduled dispatcher on this host.
export function claimDispatcher(dir, { dryRun = false, now = Date.now() } = {}) {
  return withMutex(dir, now, () => {
    const overseer = activeOverseer(dir, now);
    const dispatcher = activeDispatcher(dir);
    if (overseer || dispatcher) return { ok: false, overseer, dispatcher };
    if (!dryRun) fs.writeFileSync(path.join(dir, DISPATCH_LOCK), String(process.pid));
    return { ok: true };
  });
}

// The current claim as written, fresh or stale, or null: the id a holder's refresh (and watch --id) must match.
export const currentClaim = (dir) => readJson(lockFile(dir), null);

// Runs fn while holding the mutex file `name` (created exclusively), or returns {ok: false, busy: true} while another
// holds it. A mutex older than MUTEX_STALE_MS was left by an interrupted process and is taken over. The file holds
// "<time> <pid> <random>", so a holder removes only its own mutex.
export function withMutex(dir, now, fn, name = MUTEX) {
  const m = path.join(dir, name);
  const mine = `${now} ${process.pid} ${crypto.randomBytes(4).toString("hex")}`;
  const read = () => {
    try {
      return fs.readFileSync(m, "utf8");
    } catch {
      return null;
    }
  };
  const take = (flag) => {
    try {
      fs.writeFileSync(m, mine, { flag });
      return true;
    } catch {
      return false;
    }
  };
  // When the holder took it: the time it wrote, else (created but not written yet) the file's mtime, so a mutex being
  // written is never mistaken for a stale one.
  const since = (held) => {
    const t = Number(held.split(" ")[0]);
    if (t) return t;
    try {
      return fs.statSync(m).mtimeMs;
    } catch {
      return now;
    }
  };
  if (!take("wx")) {
    const held = read();
    // Released between our create and our read: try once more. Fresh: busy. Stale: take it over.
    if (held === null ? !take("wx") : now - since(held) < MUTEX_STALE_MS || !take("w") || read() !== mine) return { ok: false, busy: true };
  }
  try {
    return fn();
  } finally {
    if (read() === mine) fs.rmSync(m, { force: true });
  }
}

// {ok, lock, other?, archived, resumed?, busy?}.
// paseoAgentId: the claiming session's Paseo agent id (PASEO_AGENT_ID), recorded so the board can open the overseer's
// conversation; a refresh with one replaces it, a refresh without one keeps it.
// mine: the id this overseer holds. If the lock still carries it (fresh or stale: nobody took over), it is refreshed
// and the records stay. Otherwise a new claim is refused while another overseer is online, unless force (the
// maintainer's take-over); it gets a new id, which the overseer must use from then on.
export function claimOverseer(dir, { force = false, mine = null, now = Date.now(), host = os.hostname(), id = crypto.randomBytes(4).toString("hex"), paseoAgentId = null } = {}) {
  return withMutex(dir, now, () => {
    const dispatcher = activeDispatcher(dir);
    if (dispatcher) return { ok: false, dispatcher };
    const current = readJson(lockFile(dir), null);
    const at = new Date(now).toISOString();
    if (mine && current?.id === mine) {
      const lock = { ...current, seen: at, ...(paseoAgentId ? { paseoAgentId } : {}) };
      writeJson(lockFile(dir), lock);
      return { ok: true, lock, archived: [], resumed: true };
    }
    const other = activeOverseer(dir, now);
    if (other && !force) return { ok: false, other };
    const archived = [];
    // Under the ledger's mutex too, so a record being written (apm-flow editLedger) is not recreated after the move.
    const moved = withMutex(dir, now, () => {
      const present = OWN_RECORDS.filter((f) => fs.existsSync(path.join(dir, f)));
      if (present.length) {
        const to = path.join(dir, "previous", at.replace(/[:.]/g, "-"));
        fs.mkdirSync(to, { recursive: true });
        for (const f of present) {
          fs.renameSync(path.join(dir, f), path.join(to, f));
          archived.push(path.join(to, f));
        }
      }
      return { ok: true };
    }, LEDGER_MUTEX);
    if (moved.busy) return { ok: false, busy: true };
    const lock = { id, host, since: at, seen: at, ...(paseoAgentId ? { paseoAgentId } : {}) };
    writeJson(lockFile(dir), lock);
    return { ok: true, lock, other, archived };
  });
}

// The holder's refresh while it waits (watch --id): only for the lock that still carries its id.
// Under the claim mutex, so it never writes back a claim another overseer just took. While a claim is in progress it
// does not refresh and answers from the lock as it stands; the next refresh decides.
export function touchOverseer(dir, id, now = Date.now()) {
  const r = withMutex(dir, now, () => {
    if (activeDispatcher(dir)) return false;
    const lock = readJson(lockFile(dir), null);
    if (!lock || lock.id !== id) return false;
    writeJson(lockFile(dir), { ...lock, seen: new Date(now).toISOString() });
    return true;
  });
  return typeof r === "object" ? currentClaim(dir)?.id === id : r;
}

// Releases the lock only for its holder (its id), so a stale session cannot drop a newer overseer's lock.
export function releaseOverseer(dir, id) {
  const lock = readJson(lockFile(dir), null);
  if (!lock) return "no overseer is online";
  if (lock.id !== id) return `the lock belongs to overseer ${lock.id}, not ${id}`;
  fs.rmSync(lockFile(dir), { force: true });
  return null;
}

export const describe = (lock, now = Date.now()) => `overseer ${lock.id} on ${lock.host}, since ${lock.since}, last seen ${Math.round((now - Date.parse(lock.seen)) / 60_000)} min ago`;
