// `npm run eva:replay -- --repo <owner/repo>`: replays the cases of the replay case store of one granted repository in disposable
// clones, under finite limits (workflow/spec/report.md, "Replay command"). The first step is the gate. With no grant the command
// prints the reason and stops: it reads no case, loads no experiment module, starts no process and makes no file. This file
// imports only Node built-ins and the gate. The experiment modules and the config of the source checkout load through import() after a yes.
import { spawn as nodeSpawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { experimentGrant } from "../../workflow/lib/eva-gate.mjs";

const USAGE =
  "usage: eva:replay --repo <owner/repo> [--source <path>] [--max-wall-ms <n>] [--max-cpu-seconds <n>] [--max-memory-mib <n>] [--max-disk-bytes <n>] [--concurrency <n>] [--max-runs <n>] [--max-runs-per-day <n>] [--yield-wait-ms <n>] [--prune-only]";
const VALUE_FLAGS = { "--repo": "repo", "--source": "source" };
const LIMIT_FLAGS = {
  "--max-wall-ms": "wallMs",
  "--max-cpu-seconds": "cpuSeconds",
  "--max-memory-mib": "memoryMiB",
  "--max-disk-bytes": "diskBytes",
  "--concurrency": "concurrency",
  "--max-runs": "maxRunsPerInvocation",
  "--max-runs-per-day": "maxRunsPerDay",
  "--yield-wait-ms": "yieldWaitMs",
};
const GRANT_CHECK_MS = 1000;
const PROBE_MS = 5000;

function parseArgs(argv) {
  const opts = { pruneOnly: false, limits: {} };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--prune-only") opts.pruneOnly = true;
    else if (VALUE_FLAGS[argv[i]] && argv[i + 1] != null) opts[VALUE_FLAGS[argv[i]]] = argv[++i];
    else if (LIMIT_FLAGS[argv[i]] && argv[i + 1] != null) {
      const key = LIMIT_FLAGS[argv[i]];
      const value = argv[++i];
      opts.limits[key] = /^\d+$/.test(value) ? Number(value) : NaN;
    } else throw new Error(USAGE);
  }
  if (!opts.repo) throw new Error(`--repo is required. ${USAGE}`);
  return opts;
}

// A sleep that the abort signal ends early: it rejects with the abort reason.
function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const importModules = async () => {
  const [store, replay, limits] = await Promise.all([import("./experiments/case-store.mjs"), import("./experiments/replay.mjs"), import("./experiments/replay-limits.mjs")]);
  return { store, replay, limits };
};

// The commands that replay runs for a failures case, from the config of the source checkout (never of the clone): setup, the
// plain checks (no `paths`) and the test command. The config loads through import() here, after the gate. A config that cannot
// load gives no command, so a failures case is unreplayable (command-missing).
async function readCommands(root, env) {
  try {
    const [{ loadConfig }, { checkEntries }] = await Promise.all([import("../../workflow/lib/config.mjs"), import("../../shared/config-schema.mjs")]);
    const config = loadConfig(root, { env });
    const checks = checkEntries(config.checks).filter((e) => e.paths === null).map((e) => e.command);
    return { setup: config.commands?.setup, checks, test: config.commands?.test, coverage: config.commands?.coverage };
  } catch {
    return {};
  }
}

// Every effect of the command. A test replaces them, so it can count them and needs no real time or process.
const DEFAULT_DEPS = {
  env: process.env,
  clock: Date.now,
  sleep: abortableSleep,
  spawn: nodeSpawn,
  signal: null,
  platform: process.platform,
  cwd: process.cwd(),
  // Whether each child runs under the kernel limits (`ulimit`). A test with a fake spawn turns it off.
  kernelLimits: true,
  load: importModules,
  readCommands,
  makeMeter: (mods, args) => mods.limits.createMeter(args),
  probe: null,
  timers: { setInterval, clearInterval },
  out: process.stdout,
  err: process.stderr,
};

// The children of this process that have not closed. A second signal ends their process groups at once (see killTracked).
export const liveChildren = new Set();
function trackChild(child) {
  liveChildren.add(child);
  child.once("close", () => liveChildren.delete(child));
  child.once("error", () => liveChildren.delete(child));
  return child;
}

// SIGKILL to the process group of each tracked child. On POSIX each child leads its own group (the library starts it detached).
export function killTracked() {
  for (const c of liveChildren) {
    try {
      if (Number.isInteger(c.pid) && process.platform !== "win32") process.kill(-c.pid, "SIGKILL");
      else c.kill("SIGKILL");
    } catch (e) {
      // ESRCH: the group is already gone. Any other error: end the child itself.
      if (e?.code !== "ESRCH") c.kill("SIGKILL");
    }
  }
}

// The first SIGINT, SIGTERM or SIGHUP aborts the run: the library stops its children and the command releases the lock.
// A second signal ends the children at once and exits with 130, so no detached child group outlives the command.
export function handleSignals({ proc, ctl, exit }) {
  let signals = 0;
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    proc.on(sig, () => {
      if (++signals === 1) return ctl.abort(new Error(`cancelled (${sig})`));
      killTracked();
      return exit(130);
    });
  }
}

// Stops the run at once when the grant is revoked while a child runs, not at the next step. Returns the timer handle.
function watchGrant({ env, timers }, slug, ctl) {
  return timers.setInterval(() => {
    const g = experimentGrant({ env, slug, capability: "replay" });
    if (!g.allowed) ctl.abort(new Error(`Eva experiment storage is refused: ${g.reason}`));
  }, GRANT_CHECK_MS);
}

// The hook that gives way to live engine work: before each case, wait up to yieldWaitMs, probing every PROBE_MS.
function yieldHook(d, slug, limits, ctl, mods) {
  const live = d.probe ?? ((a) => mods.limits.probeEngine(a));
  return async () => {
    let since = null;
    for (;;) {
      ctl.signal.throwIfAborted();
      if (!live({ env: d.env, slug })) return true;
      since ??= d.clock();
      const left = limits.yieldWaitMs - (d.clock() - since);
      if (left <= 0) return "yielded";
      await d.sleep(Math.min(PROBE_MS, left), ctl.signal);
    }
  };
}

// The replay itself, after the gate, the modules and the limits. `state.lock` and `state.timer` are released by the caller.
async function replayRun(d, opts, mods, limits, handles) {
  const { ctl, state } = handles;
  state.lock = mods.limits.acquireLock({ env: d.env, slug: opts.repo });
  const cases = mods.store.readStore({ env: d.env, slug: opts.repo, signal: d.signal }).map((e) => e.case);
  if (cases.length === 0) {
    d.out.write("no cases in the store; run eva:cases first\n");
    return 0;
  }
  state.timer = watchGrant(d, opts.repo, ctl);
  const meter = d.makeMeter(mods, { env: d.env, slug: opts.repo, limits, clock: d.clock, signal: ctl.signal });
  // `repoCommand` marks a repository command: the library sets it, and it never reaches the real spawn.
  const run = (cmd, args, { repoCommand = false, ...o } = {}) => trackChild(d.kernelLimits ? d.spawn(...mods.limits.limitedCommand(limits, cmd, args, { repoCommand }), o) : d.spawn(cmd, args, o));
  const beforeCase = yieldHook(d, opts.repo, limits, ctl, mods);
  const sourceRoot = opts.source ?? d.cwd;
  const commands = await d.readCommands(sourceRoot, d.env);
  const { result } = await mods.replay.runReplay({ env: d.env, slug: opts.repo, cases, sourceRoot, commands, spawn: run, clock: d.clock, meter, beforeCase, signal: ctl.signal });
  d.out.write(`replayed ${result.cases.length} case(s); stopped: ${result.stopped ?? "no"}; limit: ${result.limit ?? "none"}\n`);
  return 0;
}

// Returns the exit code.
export async function main(argv, deps = {}) {
  const d = { ...DEFAULT_DEPS, ...deps };
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    d.err.write(`${e.message}\n`);
    return 1;
  }
  // The gate is the first step. Nothing is read, imported, started or written before it says yes.
  const grant = experimentGrant({ env: d.env, slug: opts.repo, capability: "replay" });
  if (!grant.allowed) {
    d.err.write(`eva:replay is off: ${grant.reason}\n`);
    return 1;
  }
  if (d.platform === "win32") {
    d.err.write("eva:replay does not run on Windows: the CPU and memory limits need POSIX ulimit\n");
    return 1;
  }
  // `timer` is a number, an object or a fake id such as 0: test it against null only.
  const state = { lock: null, timer: null };
  const ctl = new AbortController();
  const onOuter = () => ctl.abort(d.signal.reason);
  if (d.signal?.aborted) ctl.abort(d.signal.reason);
  d.signal?.addEventListener("abort", onOuter, { once: true });
  try {
    const mods = await d.load();
    const limits = mods.limits.resolveLimits(opts.limits);
    if (opts.pruneOnly) {
      const r = mods.limits.pruneReplay({ env: d.env, slug: opts.repo, signal: ctl.signal });
      d.out.write(`pruned ${r.clones.length} clone folder(s), ${r.scratch.length} scratch file(s)${r.lock ? " and a stale lock" : ""}\n`);
      return 0;
    }
    return await replayRun(d, opts, mods, limits, { ctl, state });
  } catch (e) {
    d.err.write(`eva:replay stopped: ${e?.message ?? e}\n`);
    return 1;
  } finally {
    if (state.timer !== null) d.timers.clearInterval(state.timer);
    d.signal?.removeEventListener("abort", onOuter);
    state.lock?.release();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const ctl = new AbortController();
  handleSignals({ proc: process, ctl, exit: (code) => process.exit(code) });
  main(process.argv.slice(2), { signal: ctl.signal }).then((code) => process.exit(code));
}
