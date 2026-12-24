// Host-wide slots for full test runs: `node scripts/test-slot.mjs -- <command> [args...]`.
// `npm test` runs through this wrapper, so at most N full runs of one user execute tests at one time on the host. The
// wrapper takes a slot, runs the command (argv, no shell, inherited stdio), frees the slot when the command ends and exits
// with the command's exit code or dies of its signal. A slot is a file `slot-<wrapper pid>.json` in a folder of the user in
// the system temporary folder, shared by every checkout and worktree; it names the wrapper pid and the command pid, and
// is free again when both processes are gone (a crash loses no slot). The count is `APM_TEST_SLOTS` (0 turns the slot
// off); the default is one slot for each CORES_PER_RUN cores. `CI` set turns the slot off. A folder that cannot be made
// or written gives one warning line and the command runs without a slot: the slot never blocks a run.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ignore } from "../shared/ignore.mjs";
import { withFileLock } from "../workflow/lib/mutex.mjs";
import { compileCacheDir, isAlive, makeRunDir, recordRunChild, REPO_PATTERN, repoBase, SYSTEM_PATTERN, sweepRunDirs } from "./test-tmp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sweepBases = (env) => [
  { dir: fs.realpathSync(os.tmpdir()), pattern: SYSTEM_PATTERN },
  { dir: repoBase(ROOT, env), pattern: REPO_PATTERN },
];

// Cores given to one full `npm test`: it keeps about 3.6 busy on average, with peaks above, and the rest of the host
// stays for the engine and the agents (the measurement is in docs/development.md, "Test slots").
export const CORES_PER_RUN = 6;
const POLL_MS = 500;
const LOCK = ".lock";
const SLOT = /^slot-(\d+)\.json$/;
const TMP = /^slot-(\d+)\.tmp$/;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

const ciOn = (env) => Boolean(env.CI) && env.CI !== "false";

// The slot count: 0 means no slot. `warning` is set when APM_TEST_SLOTS holds a value that is not a count.
export function slotCount(env, cores) {
  if (ciOn(env)) return { count: 0 };
  const fallback = Math.max(1, Math.floor(cores / CORES_PER_RUN));
  const raw = (env.APM_TEST_SLOTS ?? "").trim();
  if (raw === "") return { count: fallback };
  if (/^\d+$/.test(raw)) return { count: Number(raw) };
  return { count: fallback, warning: `APM_TEST_SLOTS=${raw} is not a whole number; using ${fallback}` };
}

function slotDir(env) {
  if (env.APM_TEST_SLOT_DIR) return env.APM_TEST_SLOT_DIR;
  const who = typeof process.getuid === "function" ? process.getuid() : os.userInfo().username;
  return path.join(os.tmpdir(), `apm-test-slots-${who}`);
}

// Makes the folder (only the user can enter it) and refuses one that is a link or belongs to another user.
function prepareDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${dir} belongs to another user`);
}

export { isAlive };

const slotPath = (dir, pid) => path.join(dir, `slot-${pid}.json`);

// Writes the slot file whole (temporary file, then rename), so a reader never sees half a file.
function writeSlot(dir, pid, data) {
  const tmp = path.join(dir, `slot-${pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, slotPath(dir, pid));
}

function readSlot(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    return {}; // an unreadable file has no live owner
  }
}

// Under the lock: removes the slots whose owners are gone and counts the rest. A slot that names `self` as its wrapper
// is a leftover of a dead wrapper whose pid this process got again: only its command can keep it alive.
function liveSlots(dir, alive, self) {
  let live = 0;
  for (const name of fs.readdirSync(dir)) {
    const tmp = TMP.exec(name);
    if (tmp && !alive(Number(tmp[1]))) fs.rmSync(path.join(dir, name), { force: true });
    if (!SLOT.test(name)) continue;
    const file = path.join(dir, name);
    const slot = readSlot(file);
    if (!slot) continue;
    if ((slot.pid !== self && alive(slot.pid)) || alive(slot.child)) live++;
    else fs.rmSync(file, { force: true });
  }
  return live;
}

// Takes a slot for `pid` when fewer than n are in use. Returns { taken, inUse }. A lock held too long counts as a full
// house for this round; any other error (the folder cannot be written) is thrown.
export function acquireSlot(dir, n, { pid = process.pid, alive = isAlive, now = Date.now } = {}) {
  try {
    return withFileLock(dir, LOCK, () => {
      const inUse = liveSlots(dir, alive, pid);
      if (inUse >= n) return { taken: false, inUse };
      writeSlot(dir, pid, { pid, child: null, at: now() });
      return { taken: true, inUse: inUse + 1 };
    }, { timeoutMs: 5_000, dirMode: 0o700 });
  } catch (e) {
    if (e.code === "BUSY") return { taken: false, inUse: n };
    throw e;
  }
}

// Records the command's pid in the slot, so a slot of a wrapper killed with SIGKILL stays taken while its tests run.
export function recordChild(dir, pid, child) {
  withFileLock(dir, LOCK, () => {
    const slot = readSlot(slotPath(dir, pid));
    if (slot?.pid === pid) writeSlot(dir, pid, { ...slot, child });
  }, { timeoutMs: 5_000 });
}

export function releaseSlot(dir, pid) {
  fs.rmSync(slotPath(dir, pid), { force: true });
}

const seconds = (ms) => `${Math.round(ms / 1000)}s`;

// The wait line: on a terminal one line updated in place; otherwise one line when the wait starts and one at its end.
export function waitReporter(stream, now = Date.now) {
  const since = now();
  let shown = false;
  return {
    tick(inUse, n) {
      const text = `test-slot: all ${n} slots are in use (${inUse}); waiting for a free slot`;
      if (stream.isTTY) stream.write(`\r${text}, ${seconds(now() - since)}\x1b[K`);
      else if (!shown) stream.write(`${text}\n`);
      shown = true;
    },
    done() {
      if (!shown) return;
      const text = `test-slot: got a slot after ${seconds(now() - since)}`;
      stream.write(stream.isTTY ? `\r${text}\x1b[K\n` : `${text}\n`);
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function takeSlot(dir, n) {
  const report = waitReporter(process.stderr);
  for (;;) {
    const r = acquireSlot(dir, n);
    if (r.taken) {
      report.done();
      return;
    }
    report.tick(r.inUse, n);
    await sleep(POLL_MS);
  }
}

// Dies of the signal. Node ignores SIGPIPE and starts its inspector on SIGUSR1, so a signal that does not end the
// process gives the shell's exit code 128 + n; the timer also keeps the process alive until the signal arrives.
function die(signal) {
  for (const s of SIGNALS) process.removeAllListeners(s);
  process.kill(process.pid, signal);
  setTimeout(() => process.exit(128 + (os.constants.signals[signal] ?? 0)), 1000);
}

async function main(argv, env = process.env) {
  const sep = argv.indexOf("--");
  const command = sep === -1 ? [] : argv.slice(sep + 1);
  if (!command.length) {
    process.stderr.write("usage: node scripts/test-slot.mjs -- <command> [args...]\n");
    return process.exit(2);
  }
  const { count, warning } = slotCount(env, os.availableParallelism());
  if (warning) process.stderr.write(`test-slot: ${warning}\n`);
  const dir = slotDir(env);
  let held = false;
  let runDir = null;
  const release = () => {
    // The slot goes first, and the run folder never decides the exit code: a process that outlives the tests (a daemon, an
    // orphan file process) can still write in the folder, and the remove then fails (ENOTEMPTY). The next run sweeps it.
    if (held) {
      held = false;
      releaseSlot(dir, process.pid);
    }
    if (!runDir) return;
    const d = runDir;
    runDir = null;
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
    } catch (e) {
      ignore("the run folder stays until the next run sweeps it; the exit code does not depend on it", e);
    }
  };
  let child = null;
  let pending = null;
  for (const s of SIGNALS)
    process.on(s, () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        pending ??= s;
        child.kill(s);
        return;
      }
      release();
      die(s);
    });
  process.on("exit", release);

  if (count > 0) {
    try {
      prepareDir(dir);
      await takeSlot(dir, count);
      held = true;
    } catch (e) {
      process.stderr.write(`test-slot: ${dir} cannot be used (${e.message}); running without a slot\n`);
    }
  }

  // One folder for the whole run: the runner does not load test/setup.mjs, so without this each test file makes its own.
  const childEnv = { ...env };
  if (!env.APM_TEST_TMP)
    try {
      sweepRunDirs({ bases: sweepBases(env) });
      runDir = makeRunDir(fs.realpathSync(os.tmpdir()), "apm-test-");
      childEnv.APM_TEST_TMP = runDir;
    } catch (e) {
      process.stderr.write(`test-slot: no run folder (${e.message}); the tests make their own\n`);
    }

  // The compile cache must be set before the runner and the file processes start: test/setup.mjs is too late for them.
  if (!env.NODE_COMPILE_CACHE) {
    const cache = compileCacheDir();
    if (cache) childEnv.NODE_COMPILE_CACHE = cache;
  }

  child = spawn(command[0], command.slice(1), { stdio: "inherit", env: childEnv });
  if (runDir && child.pid)
    try {
      recordRunChild(runDir, child.pid);
    } catch (e) {
      ignore("the folder keeps only the wrapper pid; it is swept when the wrapper ends", e);
    }
  if (held && child.pid)
    try {
      recordChild(dir, process.pid, child.pid);
    } catch (e) {
      ignore("the slot keeps only the wrapper pid; it frees when the wrapper ends", e);
    }
  child.on("error", (e) => {
    process.stderr.write(`test-slot: ${command[0]}: ${e.message}\n`);
    release();
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    release();
    const s = pending ?? signal;
    if (s) die(s);
    else process.exit(code ?? 1);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
