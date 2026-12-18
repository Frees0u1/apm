// `apm-flow engine quiesce [--for <dur>] [--reason <text>] [--wait [--timeout <dur>]] | --off`: a hot update's quiet window
// (engine/quiesce.mjs). The wait is here, not in the engine: the engine never waits.
// The plugin's engine host ticks every repository of the board with one CLI and one plugin directory, so the window covers
// every repository state directory of this machine (the siblings of this repository's), not only this one.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { durationMs } from "./engine/asktimeout.mjs";
import { LEASE, LEASE_MS } from "./engine/lease.mjs";
import { DEFAULT_QUIESCE_MS, endQuiesce, startQuiesce } from "./engine/quiesce.mjs";
import { stateOf } from "./engine/state/index.mjs";
import { pidAlive } from "./report.mjs";

// How long `--wait` waits for a running tick: the engine host's tick timeout.
export const DEFAULT_WAIT_MS = LEASE_MS;
const fail = (message, usage = false) => Object.assign(new Error(message), { usage });
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

// This state directory and its siblings that hold an engine state (the other repositories of this machine).
export function engineStateDirs(dir) {
  const base = path.dirname(dir);
  const siblings = isDir(base) ? fs.readdirSync(base).map((n) => path.join(base, n)).filter((p) => isDir(p) && ["state.json", "engine.json"].some((f) => fs.existsSync(path.join(p, f)))) : [];
  return [...new Set([dir, ...siblings])];
}

// True when no tick holds the engine lease: none, an expired one, or one whose holder died on this host (the cases in
// which acquireLease takes it over).
export function leaseFree(where, now = Date.now(), { host = os.hostname(), alive = pidAlive } = {}) {
  const cur = stateOf(where).doc(LEASE).get(null);
  return !cur || now - Date.parse(cur.at) >= LEASE_MS || (cur.host === host && !alive(cur.pid));
}

// True once the lease of every directory is free, false at the timeout.
export function waitLeaseFree(dirs, { timeoutMs, pollMs = 1000, now = Date.now, sleep = sleepSync } = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    if ([].concat(dirs).every((d) => { try { return leaseFree(d, now()); } catch { return true; } })) return true;
    if (now() >= deadline) return false;
    sleep(pollMs);
  }
}

// A directory this CLI cannot read (an incompatible state version) cannot tick either: it is skipped.
const each = (dirs, fn) => dirs.forEach((d) => {
  try {
    fn(d);
  } catch (e) {
    if (d === dirs[0]) throw e;
  }
});

// args: { flag, option } as in engine/reads.mjs. Returns { out } to print; throws to exit non-zero.
export function quiesceCommand(dir, { flag, option }, opts = {}) {
  const dirs = engineStateDirs(dir);
  if (flag("--off")) {
    let had = false;
    each(dirs, (d) => { had = endQuiesce(d) || had; });
    return { out: had ? "quiesce marker removed" : "no quiesce marker" };
  }
  const rawFor = option("--for", null);
  const rawTimeout = option("--timeout", null);
  const reason = option("--reason", "");
  const wait = flag("--wait");
  const forMs = rawFor === null ? DEFAULT_QUIESCE_MS : durationMs(rawFor);
  if (!forMs) throw fail("--for takes a duration such as 15m or 2h", true);
  const timeoutMs = rawTimeout === null ? DEFAULT_WAIT_MS : durationMs(rawTimeout);
  if (!timeoutMs) throw fail("--timeout takes a duration such as 10m", true);
  const mark = () => {
    let q = null;
    each(dirs, (d) => { q = startQuiesce(d, { by: "hot-update", reason, forMs }) ?? q; });
    return q;
  };
  mark();
  if (wait && !waitLeaseFree(dirs, { timeoutMs, ...opts })) {
    each(dirs, endQuiesce);
    throw fail(`a tick still held an engine lease after ${rawTimeout ?? "10m"}; the marker is removed`);
  }
  // The window starts when the last tick has ended, not when the command began: the wait does not use it up.
  const q = wait ? mark() : null;
  const at = q ?? stateOf(dir).doc("quiesce").get(null);
  const out = `quiesced until ${at.until}${reason ? ` (${reason})` : ""}${dirs.length > 1 ? `, ${dirs.length} repositories` : ""}`;
  return { out: wait ? `${out}\nno tick is running` : out };
}
