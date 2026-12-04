// One overseer per repository at a time. `apm-flow overseer claim` takes the lock in the state directory; the
// overseer's own apm-flow calls (status, pool, watch, report parse) keep it fresh, and a lock not seen for STALE_MS
// belongs to an overseer that is gone. A new overseer starts from its own records: the previous one's agents.md and
// handled.txt are moved to previous/<time>/, because GitHub (labels, markers, reports) is the shared truth.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJson, writeJson } from "./state.mjs";

export const LOCK = "overseer.json";
export const STALE_MS = 60 * 60_000;
// An overseer's own records; dispatch.json (the dispatcher's), deferred.txt (deferral decisions) and PAUSED* stay.
export const OWN_RECORDS = ["agents.md", "handled.txt"];

const lockFile = (dir) => path.join(dir, LOCK);

// The lock if an overseer is online (seen within STALE_MS), else null.
export function activeOverseer(dir, now = Date.now()) {
  const lock = readJson(lockFile(dir), null);
  return lock && now - Date.parse(lock.seen) < STALE_MS ? lock : null;
}

// {ok, lock, other?, archived?}: refused while another overseer is online, unless force (the maintainer's take-over).
// mine: the id of a claim this overseer already holds (after a context reset): refreshed, records kept.
export function claimOverseer(dir, { force = false, mine = null, now = Date.now(), host = os.hostname(), id = crypto.randomBytes(4).toString("hex") } = {}) {
  const current = readJson(lockFile(dir), null);
  if (mine && current?.id === mine) {
    const lock = { ...current, seen: new Date(now).toISOString() };
    writeJson(lockFile(dir), lock);
    return { ok: true, lock, archived: [], resumed: true };
  }
  const other = activeOverseer(dir, now);
  if (other && !force) return { ok: false, other };
  const at = new Date(now).toISOString();
  const archived = [];
  const present = OWN_RECORDS.filter((f) => fs.existsSync(path.join(dir, f)));
  if (present.length) {
    const to = path.join(dir, "previous", at.replace(/[:.]/g, "-"));
    fs.mkdirSync(to, { recursive: true });
    for (const f of present) {
      fs.renameSync(path.join(dir, f), path.join(to, f));
      archived.push(path.join(to, f));
    }
  }
  const lock = { id, host, pid: process.ppid, since: at, seen: at };
  writeJson(lockFile(dir), lock);
  return { ok: true, lock, other, archived };
}

// Called by the overseer's own commands: refreshes `seen` of the current lock, if any.
export function touchOverseer(dir, now = Date.now()) {
  const lock = readJson(lockFile(dir), null);
  if (lock) writeJson(lockFile(dir), { ...lock, seen: new Date(now).toISOString() });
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
