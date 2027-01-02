// Host-wide slots for full test runs: `apm-flow test` takes a slot, runs the repository's `commands.test` in the checkout
// root, frees the slot when the command ends and exits with the command's exit code or dies of its signal. At most N full
// runs of one user execute tests at one time on the host, so the test runs of several agents do not overload the CPU.
// A slot is a file `slot-<wrapper pid>.json` in a folder of the user in the system temporary folder, shared by every
// checkout and worktree; it names the wrapper pid and the command pid, and is free again when both processes are gone (a
// crash loses no slot). The count is the profile setting `engine.hostLoad.testSlots` (0 turns the slot off); `null` gives
// one slot for each CORES_PER_RUN cores. `CI` set turns the slot off. A folder that cannot be made or written gives one
// warning line and the command runs without a slot: the slot never blocks a run.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ignore } from "../../shared/ignore.mjs";
import { atomicWrite } from "./atomic-write.mjs";
import { parseCommand } from "./parse-cmd.mjs";
import { hostTmp } from "./session-tmp.mjs";
import { withFileLock } from "./mutex.mjs";

// Cores given to one full test run: it keeps about 3.6 busy on average, with peaks above, and the rest of the host
// stays for the engine and the agents (the measurement is in docs/development.md, "Test slots").
export const CORES_PER_RUN = 6;
// The line the implementer writes in the PR body when `commands.test` is empty; the skill and the specs name the same text.
export const SKIP_LINE = "Full test: not configured (commands.test is empty), skipped with a warning";
const POLL_MS = 500;
const LOCK = ".lock";
const SLOT = /^slot-(\d+)\.json$/;
// A temporary file of atomicWrite (`slot-<pid>.json.<writer pid>.<random>.tmp`); a dead writer leaves it behind.
const TMP = /^slot-\d+\.json\.(\d+)\.[0-9a-f]+\.tmp$/;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

const ciOn = (env) => Boolean(env.CI) && env.CI !== "false";

// The slot count: 0 means no slot. `testSlots` is the config value: a whole number of 0 or more, or null.
export function slotCount(testSlots, env, cores) {
  if (ciOn(env)) return 0;
  if (Number.isInteger(testSlots) && testSlots >= 0) return testSlots;
  return Math.max(1, Math.floor(cores / CORES_PER_RUN));
}

export function slotDir(env) {
  if (env.APM_TEST_SLOT_DIR) return env.APM_TEST_SLOT_DIR;
  const who = typeof process.getuid === "function" ? process.getuid() : os.userInfo().username;
  // The host temporary folder, not a provider session folder: the slots count runs of every session. A sandbox that refuses
  // it gets the slots in the temporary folder of the process, as before.
  const host = path.join(hostTmp(), `apm-test-slots-${who}`);
  try {
    prepareDir(host);
    return host;
  } catch {
    return path.join(os.tmpdir(), `apm-test-slots-${who}`);
  }
}

// Makes the folder (only the user can enter it) and refuses one that is a link or belongs to another user.
function prepareDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${dir} belongs to another user`);
}

export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

const slotPath = (dir, pid) => path.join(dir, `slot-${pid}.json`);

// Writes the slot file whole (temporary file, then rename), so a reader never sees half a file.
function writeSlot(dir, pid, data) {
  atomicWrite(slotPath(dir, pid), JSON.stringify(data), { dirMode: 0o700 });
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
// A slot that names a container (`container`) and is freed has its container removed: a tree kill ends the wrapper and the
// `docker run` client, but not the container, which would run on beyond the slot count.
function liveSlots(dir, alive, self, reap) {
  let live = 0;
  for (const name of fs.readdirSync(dir)) {
    const tmp = TMP.exec(name);
    if (tmp && !alive(Number(tmp[1]))) fs.rmSync(path.join(dir, name), { force: true });
    if (!SLOT.test(name)) continue;
    const file = path.join(dir, name);
    const slot = readSlot(file);
    if (!slot) continue;
    if ((slot.pid !== self && alive(slot.pid)) || alive(slot.child)) live++;
    else {
      if (slot.container) reap(slot.container);
      fs.rmSync(file, { force: true });
    }
  }
  return live;
}

// Removes a container by name with the Docker CLI; a failure leaves it for the sweep of the next container run.
function reapContainer(name) {
  try {
    spawnSync("docker", ["rm", "-f", name], { stdio: "ignore", timeout: 15_000 });
  } catch (e) {
    ignore("a container that stays is removed by the sweep of the next container run", e);
  }
}

// Takes a slot for `pid` when fewer than n are in use. Returns { taken, inUse }. A lock held too long counts as a full
// house for this round; any other error (the folder cannot be written) is thrown.
export function acquireSlot(dir, n, { pid = process.pid, alive = isAlive, now = Date.now, reap = reapContainer } = {}) {
  try {
    return withFileLock(dir, LOCK, () => {
      const inUse = liveSlots(dir, alive, pid, reap);
      if (inUse >= n) return { taken: false, inUse };
      writeSlot(dir, pid, { pid, child: null, at: now() });
      return { taken: true, inUse: inUse + 1 };
    }, { timeoutMs: 5_000, dirMode: 0o700 });
  } catch (e) {
    if (e.code === "BUSY") return { taken: false, inUse: n };
    throw e;
  }
}

// Records the command's pid in the slot, so a slot of a wrapper killed with SIGKILL stays taken while its tests run. A
// container run also records the container name, which goes with the slot.
export function recordChild(dir, pid, child, container = null) {
  withFileLock(dir, LOCK, () => {
    const slot = readSlot(slotPath(dir, pid));
    if (slot?.pid === pid) writeSlot(dir, pid, { ...slot, child, ...(container ? { container } : {}) });
  }, { timeoutMs: 5_000 });
}

export function releaseSlot(dir, pid) {
  fs.rmSync(slotPath(dir, pid), { force: true });
}

// The active-test marker: `<cwd>/.apm/test-runs/test-<wrapper pid>.json` ({ pid, child, at }). It exists from before the wait
// for a slot until the run ends, whatever the slot count, so the engine can tell that an implementer still waits for its own
// test run. A marker whose wrapper and command are both gone is a leftover of a crash and is removed on read.
const RUNS = path.join(".apm", "test-runs");
const MARKER = /^test-(\d+)\.json$/;
// The longest a full test run counts as active; a marker older than this is a leftover (a hung run ends the wait too).
export const MARKER_MAX_AGE_MS = 3 * 60 * 60 * 1000;
const markerPath = (cwd, pid) => path.join(cwd, RUNS, `test-${pid}.json`);

// Writes the marker; a folder that cannot be written never blocks the tests. Returns whether it was written.
function writeMarker(cwd, data) {
  try {
    atomicWrite(markerPath(cwd, data.pid), JSON.stringify(data));
    return true;
  } catch (e) {
    ignore("the marker is best effort: the tests run without it", e);
    return false;
  }
}

// The live test runs of the checkout `cwd`: [{ pid, child, at }]. Removes the markers of dead runs.
export function activeTestsIn(cwd, { alive = isAlive, now = Date.now } = {}) {
  if (!cwd) return [];
  const dir = path.join(cwd, RUNS);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    ignore("no marker folder: no test run is active", e);
    return [];
  }
  const live = [];
  for (const name of names) {
    if (!MARKER.test(name)) continue;
    const file = path.join(dir, name);
    const data = readSlot(file);
    if (!data) continue;
    // An old marker is dead even when its pid lives: a killed run leaves its marker, and the OS reuses the pid.
    if (now() - data.at <= MARKER_MAX_AGE_MS && (alive(data.pid) || alive(data.child))) live.push(data);
    else fs.rmSync(file, { force: true });
  }
  return live;
}

export const hasActiveTest = (cwd, opts) => activeTestsIn(cwd, opts).length > 0;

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

async function takeSlot(dir, n, stream) {
  const report = waitReporter(stream);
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

// Sends the signal to the process group of the command (it leads one: see the spawn), else to the command alone.
function killGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch (e) {
    ignore("the group is gone or was never made: signal the command alone", e);
    child.kill(signal);
  }
}

// A plain command (one simple command of plain words: no variable, glob, quote trick, redirect or operator) runs as argv
// through the kit parser; any other command runs through `/bin/sh -c`.
const PLAIN_WORD = /^[\w@%+=:,./-]+$/;
export function commandArgv(command) {
  const tree = parseCommand(command);
  const plain = tree?.kind === "simple" && !tree.env.length && !tree.redirects.length && !tree.hasSubstitution && !tree.hasBrace && !tree.hasHeredoc
    && tree.words.length > 0 && tree.words.every((w) => PLAIN_WORD.test(w));
  return plain ? tree.words : ["/bin/sh", "-c", command];
}

// The container options of `runTest` from a resolved config. The repository key `testContainer` (an empty mapping is
// valid) selects the container runner: only the repository knows whether its tests can run in a Linux container. The
// config fills `commands.setup` with "", so an empty value counts as not set: the install command is
// Only a root package.json selects the npm default.
export function containerSettings(config, root = process.cwd()) {
  const own = config.testContainer;
  const container = own ?? {};
  const fallback = fs.existsSync(path.join(root, "package.json")) ? "npm ci" : "";
  return { runner: own === undefined ? "host" : "container", container, setup: container.setup || config.commands?.setup || fallback };
}

// The prepared container, or null after one warning line that names why the run goes on the host. `fell(reason)` gets the reason.
async function containerBox({ command, setup, cwd, container, env, runtime, stderr, signal, fell }) {
  let reason;
  try {
    const { prepareContainer, dockerRuntime } = await import("./test-container.mjs");
    const prepared = await prepareContainer({ command, setup, cwd, cfg: container ?? {}, env, runtime: runtime ?? dockerRuntime, signal });
    if (prepared.ok) return prepared;
    reason = prepared.reason;
  } catch (e) {
    reason = e.message;
  }
  fell(reason);
  if (!signal.aborted) stderr.write(`test-slot: container runner unavailable: ${reason}; running on the host\n`);
  return null;
}

// The exit code of `docker run` when the daemon or the client fails before the command starts.
const CONTAINER_START_FAILED = 125;

// Runs `command` in `cwd` inside a slot. Resolves with the exit code of the command (0 for an empty command, which prints
// SKIP_LINE and takes no slot); when a signal ends the command, this process dies of that signal.
// `runner: "container"` runs the command in a Linux container on a copy of the checkout (test-container.mjs): `container`
// is the `testContainer` setting, `setup` the install command and `runtime` the container runtime (default: Docker CLI).
// With no runtime that answers, or a container that does not start, one warning line names the reason and the command runs
// on the host.
// `onEnd(record)` (optional) gets one record of a run that started, once, after the slot is freed and before the result
// returns or this process dies of the signal: `{ startedAt, wallMs, runner, fallback?, code, signal }` (`runner` is the
// one that ran the command; `fallback` is the reason a container run went to the host). The clock starts when the slot is
// held. An exception from `onEnd` is ignored. A run that a signal ends before the command starts gives no record.
export async function runTest({ command, cwd, testSlots = null, env = process.env, cores = os.availableParallelism(), stderr = process.stderr, runner = "host", container = {}, setup = "", runtime = null, onEnd = null }) {
  if (!command || !command.trim()) {
    stderr.write(`${SKIP_LINE}\n`);
    return 0;
  }
  const argv = commandArgv(command.trim());
  const count = slotCount(testSlots, env, cores);
  const dir = slotDir(env);
  let held = false;
  const marked = writeMarker(cwd, { pid: process.pid, child: null, at: Date.now() });
  const release = () => {
    if (marked) fs.rmSync(markerPath(cwd, process.pid), { force: true });
    if (!held) return;
    held = false;
    releaseSlot(dir, process.pid);
  };
  let child = null;
  let pending = null;
  let box = null;
  const abort = new AbortController();
  const onSignal = (s) => {
    if (child && child.exitCode === null && child.signalCode === null) {
      pending ??= s;
      // A container stops by name first (the client of the run may be gone), then the client of the run gets the signal.
      try {
        box?.stop();
      } catch (e) {
        ignore("the signal still reaches the client of the run", e);
      }
      killGroup(child, s);
      return;
    }
    abort.abort();
    release();
    // The command already ended and the container clean-up (output copy) still runs: the run counts, with this signal.
    if (child) record(null, pending ?? s);
    die(s);
  };
  const handlers = SIGNALS.map((s) => [s, () => onSignal(s)]);
  for (const [s, h] of handlers) process.on(s, h);
  process.on("exit", release);

  if (count > 0) {
    try {
      prepareDir(dir);
      await takeSlot(dir, count, stderr);
      held = true;
    } catch (e) {
      stderr.write(`test-slot: ${dir} cannot be used (${e.message}); running without a slot\n`);
    }
  }

  const startedAt = Date.now();
  let fallback = null;
  let ended = false;
  // One record per run, after cleanup() and before the result or the death by signal. Never throws.
  const record = (code, signal) => {
    if (ended || typeof onEnd !== "function") return;
    ended = true;
    try {
      const ran = box ? "container" : "host";
      onEnd({ startedAt, wallMs: Date.now() - startedAt, runner: ran, ...(fallback ? { fallback } : {}), code: code ?? null, signal: signal ?? null });
    } catch (e) {
      ignore("the run log never changes the result of the run", e);
    }
  };

  if (runner === "container") {
    box = await containerBox({ command: command.trim(), setup, cwd, container, env, runtime, stderr, signal: abort.signal, fell: (r) => { fallback = r; } });
    // A signal during the preparation already ended this process.
    if (abort.signal.aborted) await new Promise(() => {});
  }

  const cleanup = () => {
    release();
    process.removeListener("exit", release);
    for (const [s, h] of handlers) process.removeListener(s, h);
  };
  const track = () => {
    if (marked && child.pid) writeMarker(cwd, { pid: process.pid, child: child.pid, at: Date.now() });
    if (held && child.pid)
      try {
        recordChild(dir, process.pid, child.pid, box?.name);
      } catch (e) {
        ignore("the slot keeps only the wrapper pid; it frees when the wrapper ends", e);
      }
  };

  // Runs the command on the host. detached: the command leads its own process group, so a signal reaches the whole test
  // tree (a shell does not pass a signal on to its children) before the slot is freed.
  const onHost = () => new Promise((resolve) => {
    child = spawn(argv[0], argv.slice(1), { cwd, stdio: "inherit", env, detached: true });
    track();
    child.on("error", (e) => {
      stderr.write(`test-slot: ${argv[0]}: ${e.message}\n`);
      cleanup();
      record(127, null);
      resolve(127);
    });
    child.on("exit", (code, signal) => {
      cleanup();
      const s = pending ?? signal;
      record(s ? null : (code ?? 1), s);
      if (s) die(s);
      else resolve(code ?? 1);
    });
  });

  // Runs it in the prepared container. Resolves with the code, or with null when the container did not start (the caller
  // then runs on the host).
  const inContainer = () => new Promise((resolve) => {
    let ended = false;
    const end = async (code, signal, failure) => {
      if (ended) return;
      ended = true;
      const s = pending ?? signal;
      try {
        await box.finish({ copy: !s && !failure, warn: (t) => stderr.write(t) });
      } catch (e) {
        stderr.write(`test-slot: container clean-up: ${e.message}\n`);
      }
      if (failure) return resolve(failure);
      cleanup();
      record(s ? null : (code ?? 1), s);
      if (s) die(s);
      else resolve(code ?? 1);
    };
    try {
      child = box.start();
    } catch (e) {
      return void end(null, null, `the container did not start (${e.message})`);
    }
    track();
    child.on("error", (e) => end(null, null, `the container did not start (${e.message})`));
    // 125 is also a code a test command can give: only a container that never started is a start failure.
    child.on("exit", async (code, signal) => {
      const maybe = code === CONTAINER_START_FAILED && !signal && !pending;
      end(code, signal, maybe && !(await box.started()) ? "the container did not start (docker run exit 125)" : null);
    });
  });

  if (box) {
    const r = await inContainer();
    if (typeof r === "number") return r;
    stderr.write(`test-slot: container runner unavailable: ${r}; running on the host\n`);
    fallback = r;
    box = null;
    child = null;
  }
  return onHost();
}
