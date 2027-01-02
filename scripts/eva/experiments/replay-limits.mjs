// Limits and housekeeping of the Eva replay command (workflow/spec/report.md, "Replay command"). An experiment module:
// scripts/eva/replay.mjs loads it with import() only after the gate said yes. It holds the finite limits, the resource
// meter, the day ledger, the read-only probe of engine work, the run lock and the prune. Every path comes from experimentDir,
// and the gate is asked again before each write and each removal.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { experimentDir } from "../../../workflow/lib/eva-gate.mjs";
import { stateDirOf } from "../../../workflow/lib/config/paths.mjs";
import { utcDay } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { atomicWrite, guardWrite } from "../fsutil.mjs";

const MIB = 1024 * 1024;
export const DEFAULT_REPLAY_LIMITS = Object.freeze({
  wallMs: 120_000,
  cpuSeconds: 60,
  memoryMiB: 1024,
  diskBytes: 512 * MIB,
  concurrency: 1,
  maxRunsPerInvocation: 200,
  maxRunsPerDay: 1000,
  yieldWaitMs: 600_000,
});
// The time between two probes of the engine, and between two size walks of the scratch folder.
export const PROBE_INTERVAL_MS = 5000;
export const DISK_INTERVAL_MS = 1000;

export const QUOTA_FILE = "quota.json";
export const LOCK_FILE = "replay.lock";
const QUOTA_KIND = "eva.replay-quota";
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CLONE_NAME = /^[0-9a-f]{8}-\d+$/;
const SCRATCH_FILE = /^\.(?:(?:replay|quota)\.json|replay\.lock)\.[0-9a-f]{8}\.tmp$/;
// The run states of the engine that count as live work (workflow/lib/engine/runs.mjs).
const LIVE_STATES = ["queued", "starting", "running"];

// The limits to use: each flag is a finite positive integer that is not above its default. Throws on anything else.
// The concurrency default is 1, so 1 is its only value.
export function resolveLimits(given = {}) {
  const out = { ...DEFAULT_REPLAY_LIMITS };
  for (const [key, max] of Object.entries(DEFAULT_REPLAY_LIMITS)) {
    if (given[key] == null) continue;
    const v = given[key];
    if (!Number.isSafeInteger(v) || v <= 0) throw new Error(`${key} must be a positive integer`);
    if (v > max) throw new Error(`${key} must not be above ${max}`);
    out[key] = v;
  }
  return out;
}

// The command and arguments of one child with the kernel limits. The shell sets a soft CPU limit (SIGXCPU) and a soft limit of
// virtual memory, then replaces itself with the child, so the child is the process that the library tracks. `ulimit -v` is not
// enforced on macOS, so the shell ignores its failure. The node worker gets only a V8 heap limit: its address space holds thread
// stacks, malloc arenas and the code range, which the heap flag does not count, so the same number as an address-space limit
// would stop an ordinary worker. Other children (git) get the address-space limit. A repository command (`repoCommand`) starts
// node, npm and other tools in nested processes, so it gets no address-space limit either and no heap flag: the CPU limit, the
// wall time and the disk limit bound it.
export function limitedCommand(limits, cmd, args, { execPath = process.execPath, repoCommand = false } = {}) {
  const worker = cmd === execPath;
  const heap = worker ? [`--max-old-space-size=${limits.memoryMiB}`] : [];
  const script = 'ulimit -S -t "$1"; [ "$2" = 0 ] || ulimit -S -v "$2" 2>/dev/null; shift 2; exec "$@"';
  return ["sh", ["-c", script, "sh", String(limits.cpuSeconds), worker || repoCommand ? "0" : String(limits.memoryMiB * 1024), cmd, ...heap, ...args]];
}

// The bytes of a folder tree. It uses lstat, so a symlink counts as itself and is never followed. A missing name is 0 bytes.
export function dirBytes(root) {
  let total = 0;
  const walk = (p) => {
    let st;
    try {
      st = fs.lstatSync(p);
    } catch (e) {
      if (e?.code === "ENOENT") return;
      throw e;
    }
    total += st.size;
    if (!st.isDirectory()) return;
    let names;
    try {
      names = fs.readdirSync(p);
    } catch (e) {
      if (e?.code === "ENOENT") return;
      throw e;
    }
    for (const n of names) walk(path.join(p, n));
  };
  walk(root);
  return total;
}

const dayOf = (clock) => utcDay(clock());

// The day ledger of the grant: { day, runs }. A missing file is a new ledger. A damaged ledger, or one of another repository,
// throws and stays as it is. A ledger of an earlier day counts as 0 runs for today.
export function readLedger({ env = process.env, slug, clock = Date.now } = {}) {
  const dir = experimentDir({ env, slug, capability: "replay" });
  const file = guardWrite(dir, path.join(dir, QUOTA_FILE));
  const today = dayOf(clock);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return { day: today, runs: 0 };
    throw e;
  }
  const bad = (why) => new Error(`${QUOTA_FILE} is damaged (${why}). Move the file away to start a new ledger.`);
  let rec;
  try {
    rec = JSON.parse(text);
  } catch {
    throw bad("not-json");
  }
  if (rec?.kind !== QUOTA_KIND || rec.v !== 1 || typeof rec.day !== "string" || !DAY.test(rec.day) || !Number.isSafeInteger(rec.runs) || rec.runs < 0) throw bad("bad-header");
  if (rec.repository !== slug) throw new Error(`${QUOTA_FILE} belongs to ${String(rec.repository)}, not to ${slug}. Refused: two repositories share this folder key.`);
  return rec.day === today ? { day: today, runs: rec.runs } : { day: today, runs: 0 };
}

// Writes the ledger. The gate and the signal are asked again just before the rename.
export function recordRun({ env = process.env, slug, ledger, signal, io = {} } = {}) {
  signal?.throwIfAborted();
  const dir = experimentDir({ env, slug, capability: "replay" });
  const rename = io.rename ?? fs.renameSync;
  const text = `${JSON.stringify({ v: 1, kind: QUOTA_KIND, repository: slug, day: ledger.day, runs: ledger.runs })}\n`;
  atomicWrite(dir, QUOTA_FILE, text, {
    ...io,
    rename: (from, to) => {
      signal?.throwIfAborted();
      experimentDir({ env, slug, capability: "replay" });
      rename(from, to);
    },
  });
}

const realTimers = { setTimeout, clearTimeout, setInterval, clearInterval };

// The resource meter of one invocation. `allow()` answers before each attempt: true, or the name of the first spent limit:
// "runs" (the invocation quota), "runsPerDay" (the day ledger) or "disk" (the scratch folder). An allowed attempt is counted and
// written to the ledger at once, so a crash during the attempt still counts it. `watch(child, ...)` guards one child: a timer for the
// wall time ("wallTime") and a size walk of its scratch folder ("disk"); the exit of the child names "cpuTime" (SIGXCPU) or
// "memory" (a V8 heap abort). The clock, the timers, the size walk and the ledger writer come from the caller, so a test needs
// no real time. Throws when the ledger is damaged: the run is then refused before any case.
export function createMeter({ env = process.env, slug, limits, clock = Date.now, signal, measure = dirBytes, timers = realTimers, ledger, record = recordRun, io } = {}) {
  const lim = resolveLimits(limits);
  const led = ledger ?? readLedger({ env, slug, clock });
  const clones = () => path.join(experimentDir({ env, slug, capability: "replay" }), "clones");
  let runs = 0;
  return {
    allow() {
      signal?.throwIfAborted();
      const today = dayOf(clock);
      if (led.day !== today) {
        led.day = today;
        led.runs = 0;
      }
      if (runs >= lim.maxRunsPerInvocation) return "runs";
      if (led.runs >= lim.maxRunsPerDay) return "runsPerDay";
      if (measure(clones()) > lim.diskBytes) return "disk";
      runs++;
      led.runs++;
      record({ env, slug, ledger: led, signal, io });
      return true;
    },
    watch(child, { scratch, report }) {
      const over = () => scratch != null && measure(scratch) > lim.diskBytes;
      const wall = timers.setTimeout(() => report("wallTime"), lim.wallMs);
      let poll = null;
      const sample = () => {
        if (over()) report("disk");
      };
      if (scratch != null) {
        poll = timers.setInterval(sample, DISK_INTERVAL_MS);
        sample();
      }
      return {
        stop({ code = null, signal: sig = null } = {}) {
          timers.clearTimeout(wall);
          if (poll) timers.clearInterval(poll);
          if (sig === "SIGXCPU") return "cpuTime";
          if (sig === "SIGABRT" || code === 134) return "memory";
          return null;
        },
      };
    },
    usage: () => ({ runs, day: led.day, runsToday: led.runs }),
  };
}

// The read-only probe of live engine work. It reads <state directory>/runs/active.json ({run: day}) and the records of
// runs/<day>/*.json, and takes no lock and writes nothing. True when an indexed run is queued, starting or running. A missing
// file or a partial JSON file counts as "no answer yet": the next probe reads it again.
export function probeEngine({ env = process.env, slug } = {}) {
  const root = path.join(stateDirOf(slug, env), "runs");
  const readJson = (file) => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      ignore("a missing or partial engine file is read again by the next probe", e);
      return null;
    }
  };
  const index = readJson(path.join(root, "active.json"));
  if (index === null || typeof index !== "object" || Array.isArray(index)) return false;
  const days = new Set(Object.values(index).filter((d) => typeof d === "string" && DAY.test(d)));
  for (const day of days) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(root, day));
    } catch (e) {
      ignore("a day folder that is gone has no live record", e);
    }
    for (const name of names.filter((n) => n.endsWith(".json"))) {
      const rec = readJson(path.join(root, day, name));
      if (rec && typeof rec === "object" && Object.hasOwn(index, rec.run) && LIVE_STATES.includes(rec.state)) return true;
    }
  }
  return false;
}

// True when a process with this pid exists (signal 0 sends nothing). EPERM means that it exists.
export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

// Makes the lock file with its content already in it: the pid goes into a scratch file, and a hard link gives it the lock name.
// `link` fails with EEXIST when the lock exists, so the lock is never visible without its pid. Returns true when it was made.
function createLock(dir, file, pid, io) {
  const tmp = guardWrite(dir, path.join(dir, `.${path.basename(file)}.${crypto.randomBytes(4).toString("hex")}.tmp`));
  fs.writeFileSync(tmp, `${pid}\n`, { flag: "wx" });
  try {
    io.link(tmp, file);
    return true;
  } catch (e) {
    if (e?.code === "EEXIST") return false;
    throw e;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// Takes the run lock of the replay folder: replay.lock, holding the pid. A lock of a pid that is gone, or a lock with no valid pid,
// is taken over. A live lock throws. A lock that the holder removes while this call reads it is created again.
// shortcut: two invocations that take over the same stale lock at the same moment can both win; a replay is a manual command and
// the library is sequential, so the pid check is the whole protection.
// Returns { release, tookOver }. `release` removes the file only when it still holds this pid.
// `capability`, `lockFile` and `label` let another command take the same kind of lock in its own folder (the intake command).
export function acquireLock({ env = process.env, slug, pid = process.pid, alive = pidAlive, io: ioOverride = {}, capability = "replay", lockFile = LOCK_FILE, label = "replay" } = {}) {
  // `io` lets a test stop between the failed create and the read of the lock.
  const io = { link: fs.linkSync, read: fs.readFileSync, ...ioOverride };
  const dir = experimentDir({ env, slug, capability });
  fs.mkdirSync(dir, { recursive: true });
  const file = guardWrite(dir, path.join(dir, lockFile));
  let tookOver = false;
  for (let tries = 0; tries < 5; tries++) {
    if (createLock(dir, file, pid, io)) {
      return {
        tookOver,
        release() {
          try {
            if (fs.readFileSync(file, "utf8").trim() === String(pid)) fs.rmSync(file, { force: true });
          } catch (e) {
            ignore("the lock is already gone", e);
          }
        },
      };
    }
    let text;
    try {
      text = io.read(file, "utf8");
    } catch (e) {
      // The holder released the lock between the failed create and this read: create it again.
      if (e?.code === "ENOENT") continue;
      throw e;
    }
    const held = Number(text.trim());
    if (Number.isSafeInteger(held) && held > 0 && alive(held)) throw new Error(`another ${label} run holds ${lockFile} (pid ${held})`);
    fs.rmSync(file, { force: true });
    tookOver = true;
  }
  throw new Error(`${lockFile} could not be taken`);
}

// Removes the leftovers of an interrupted run: clone folders `clones/<8 hex>-<n>`, the scratch files of the two replay
// files and a stale lock. It touches no other name, no symlink and nothing outside the replay folder. A live lock refuses it.
export function pruneReplay({ env = process.env, slug, signal, pid, alive } = {}) {
  signal?.throwIfAborted();
  const lock = acquireLock({ env, slug, pid, alive });
  try {
    const dir = experimentDir({ env, slug, capability: "replay" });
    const names = (d) => {
      try {
        return fs.readdirSync(d).sort();
      } catch (e) {
        if (e?.code === "ENOENT") return [];
        throw e;
      }
    };
    const clones = [];
    const scratch = [];
    for (const name of names(path.join(dir, "clones")).filter((n) => CLONE_NAME.test(n))) {
      // lstat does not follow a link: a symlink or a file with this name is not ours, and it stays.
      if (!fs.lstatSync(path.join(dir, "clones", name)).isDirectory()) continue;
      const folder = guardWrite(dir, path.join(dir, "clones", name));
      signal?.throwIfAborted();
      experimentDir({ env, slug, capability: "replay" });
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      clones.push(name);
    }
    for (const name of names(dir).filter((n) => SCRATCH_FILE.test(n))) {
      if (!fs.lstatSync(path.join(dir, name)).isFile()) continue;
      const file = guardWrite(dir, path.join(dir, name));
      signal?.throwIfAborted();
      experimentDir({ env, slug, capability: "replay" });
      fs.rmSync(file, { force: true });
      scratch.push(name);
    }
    return { clones, scratch, lock: lock.tookOver };
  } finally {
    lock.release();
  }
}
