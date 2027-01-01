// Limits and housekeeping of the Eva intake command (workflow/spec/report.md, "Intake command"). An experiment module:
// scripts/eva/intake.mjs loads it with import() only after the gate said yes. It holds the finite limits, the day ledger, the
// run lock and the prune. Every path comes from experimentDir, and the gate is asked again before each write and each removal.
import fs from "node:fs";
import path from "node:path";
import { experimentDir } from "../../../workflow/lib/eva-gate.mjs";
import { stateDirOf } from "../../../workflow/lib/config/paths.mjs";
import { utcDay } from "../../../shared/helpers.mjs";
import { atomicWrite, guardWrite } from "../fsutil.mjs";
import { acquireLock as acquireReplayLock } from "./replay-limits.mjs";

export const DEFAULT_INTAKE_LIMITS = Object.freeze({
  maxPerInvocation: 2,
  maxPerDay: 2,
  minIntervalMs: 60_000,
  maxAttempts: 2,
});
export const QUOTA_FILE = "quota.json";
export const LOCK_FILE = "intake.lock";
const QUOTA_KIND = "eva.intake-quota";
const DAY = /^\d{4}-\d{2}-\d{2}$/;
// The temp names of atomicWrite (`.<file>.<8 hex>.tmp`) for the files of the folder, and the temp name of the lock.
const SCRATCH_FILE = /^\.(?:(?:journal|live-journal|simulated|paused|live-paused|quota)\.json|intake\.lock)\.[0-9a-f]{8}\.tmp$/;

// The limits to use: each flag is a finite positive integer that is not above its default. Throws on anything else.
export function resolveLimits(given = {}) {
  const out = { ...DEFAULT_INTAKE_LIMITS };
  for (const [key, max] of Object.entries(DEFAULT_INTAKE_LIMITS)) {
    if (given[key] == null) continue;
    const v = given[key];
    if (!Number.isSafeInteger(v) || v <= 0) throw new Error(`${key} must be a positive integer`);
    if (v > max) throw new Error(`${key} must not be above ${max}`);
    out[key] = v;
  }
  return out;
}

// The state folder of the repository: the place of the supervisor mode record.
export const stateFolder = ({ env = process.env, slug } = {}) => stateDirOf(slug, env);

const dayOf = (clock) => utcDay(clock());

// The day ledger of the grant: { day, published }. A missing file is a new ledger. A damaged ledger, or one of another repository,
// throws and stays as it is. A ledger of an earlier day counts as 0 for today.
export function readLedger({ env = process.env, slug, clock = Date.now } = {}) {
  const dir = experimentDir({ env, slug, capability: "issueIntake" });
  const file = guardWrite(dir, path.join(dir, QUOTA_FILE));
  const today = dayOf(clock);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return { day: today, published: 0 };
    throw e;
  }
  const bad = (why) => new Error(`${QUOTA_FILE} is damaged (${why}). Move the file away to start a new ledger.`);
  let rec;
  try {
    rec = JSON.parse(text);
  } catch {
    throw bad("not-json");
  }
  if (rec?.kind !== QUOTA_KIND || rec.v !== 1 || typeof rec.day !== "string" || !DAY.test(rec.day) || !Number.isSafeInteger(rec.published) || rec.published < 0) throw bad("bad-header");
  if (rec.repository !== slug) throw new Error(`${QUOTA_FILE} belongs to ${String(rec.repository)}, not to ${slug}. Refused: two repositories share this folder key.`);
  return rec.day === today ? { day: today, published: rec.published } : { day: today, published: 0 };
}

// Writes the ledger. The gate and the signal are asked again just before the rename.
export function writeLedger({ env = process.env, slug, ledger, signal, io = {} } = {}) {
  signal?.throwIfAborted();
  const dir = experimentDir({ env, slug, capability: "issueIntake" });
  const rename = io.rename ?? fs.renameSync;
  const text = `${JSON.stringify({ v: 1, kind: QUOTA_KIND, repository: slug, day: ledger.day, published: ledger.published })}\n`;
  atomicWrite(dir, QUOTA_FILE, text, {
    ...io,
    rename: (from, to) => {
      signal?.throwIfAborted();
      experimentDir({ env, slug, capability: "issueIntake" });
      rename(from, to);
    },
  });
}

// The reservations of one invocation. `reserve()` answers before each publication: true, or the name of the first spent limit,
// "maxPerInvocation" or "maxPerDay". An allowed publication is counted and written to the ledger at once, before the publisher is
// called, so a crash during it still counts it. Throws when the ledger is damaged: the run is then refused before any write.
export function createReservations({ env = process.env, slug, limits, clock = Date.now, signal, io } = {}) {
  const lim = resolveLimits(limits);
  const ledger = readLedger({ env, slug, clock });
  let reserved = 0;
  // The name of the first spent limit, or null. A new UTC day starts the day count at 0.
  const spent = () => {
    const today = dayOf(clock);
    if (ledger.day !== today) {
      ledger.day = today;
      ledger.published = 0;
    }
    if (reserved >= lim.maxPerInvocation) return "maxPerInvocation";
    return ledger.published >= lim.maxPerDay ? "maxPerDay" : null;
  };
  return {
    spent,
    reserve() {
      signal?.throwIfAborted();
      const limit = spent();
      if (limit) return limit;
      reserved++;
      ledger.published++;
      writeLedger({ env, slug, ledger, signal, io });
      return true;
    },
    usage: () => ({ reserved, day: ledger.day, publishedToday: ledger.published }),
  };
}

// The run lock of the intake folder: intake.lock, with the pid rules of the replay lock.
export function acquireLock({ env = process.env, slug, pid, alive, io } = {}) {
  return acquireReplayLock({ env, slug, pid, alive, io, capability: "issueIntake", lockFile: LOCK_FILE, label: "intake" });
}

// Removes the leftovers of an interrupted run: the temp files of the intake folder and a stale lock. It never removes journal.json,
// paused.json, simulated.json, quota.json, live-journal.json or live-paused.json. It touches no other name, no symlink and nothing outside the intake folder. A live
// lock refuses it.
export function pruneIntake({ env = process.env, slug, signal, pid, alive } = {}) {
  signal?.throwIfAborted();
  const lock = acquireLock({ env, slug, pid, alive });
  try {
    const dir = experimentDir({ env, slug, capability: "issueIntake" });
    let names;
    try {
      names = fs.readdirSync(dir).sort();
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
      names = [];
    }
    const scratch = [];
    for (const name of names.filter((n) => SCRATCH_FILE.test(n))) {
      // lstat does not follow a link: a symlink or a folder with this name is not ours, and it stays.
      if (!fs.lstatSync(path.join(dir, name)).isFile()) continue;
      const file = guardWrite(dir, path.join(dir, name));
      signal?.throwIfAborted();
      experimentDir({ env, slug, capability: "issueIntake" });
      fs.rmSync(file, { force: true });
      scratch.push(name);
    }
    return { scratch, lock: lock.tookOver };
  } finally {
    lock.release();
  }
}
