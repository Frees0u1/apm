// `apm-flow engine quiesce [--for <dur>] [--reason <text>] [--wait [--timeout <dur>]] | --off`: a hot update's quiet window
// (engine/quiesce.mjs). The wait is here, not in the engine: the engine never waits.
import os from "node:os";
import { durationMs } from "./engine/asktimeout.mjs";
import { pidAlive } from "./report.mjs";
import { LEASE, LEASE_MS } from "./engine/lease.mjs";
import { DEFAULT_QUIESCE_MS, endQuiesce, startQuiesce } from "./engine/quiesce.mjs";
import { stateOf } from "./engine/state/index.mjs";

// How long `--wait` waits for a running tick: the engine host's tick timeout.
export const DEFAULT_WAIT_MS = LEASE_MS;
const fail = (message, usage = false) => Object.assign(new Error(message), { usage });
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// True when no tick holds the engine lease: none, an expired one, or one whose holder died on this host (the cases in
// which acquireLease takes it over).
export function leaseFree(where, now = Date.now(), { host = os.hostname(), alive = pidAlive } = {}) {
  const cur = stateOf(where).doc(LEASE).get(null);
  return !cur || now - Date.parse(cur.at) >= LEASE_MS || (cur.host === host && !alive(cur.pid));
}

// True once the lease is free, false at the timeout.
export function waitLeaseFree(where, { timeoutMs, pollMs = 1000, now = Date.now, sleep = sleepSync } = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    if (leaseFree(where, now())) return true;
    if (now() >= deadline) return false;
    sleep(pollMs);
  }
}

// args: { flag, option } as in engine/reads.mjs. Returns { out } to print; throws to exit non-zero.
export function quiesceCommand(dir, { flag, option }, opts = {}) {
  if (flag("--off")) return { out: endQuiesce(dir) ? "quiesce marker removed" : "no quiesce marker" };
  const rawFor = option("--for", null);
  const rawTimeout = option("--timeout", null);
  const reason = option("--reason", "");
  const wait = flag("--wait");
  const forMs = rawFor === null ? DEFAULT_QUIESCE_MS : durationMs(rawFor);
  if (!forMs) throw fail("--for takes a duration such as 15m or 2h", true);
  const timeoutMs = rawTimeout === null ? DEFAULT_WAIT_MS : durationMs(rawTimeout);
  if (!timeoutMs) throw fail("--timeout takes a duration such as 10m", true);
  const q = startQuiesce(dir, { by: "hot-update", reason, forMs });
  const out = `quiesced until ${q.until}${q.reason ? ` (${q.reason})` : ""}`;
  if (!wait) return { out };
  if (waitLeaseFree(dir, { timeoutMs, ...opts })) return { out: `${out}\nno tick is running` };
  endQuiesce(dir);
  throw fail(`a tick still held the engine lease after ${rawTimeout ?? "10m"}; the marker is removed`);
}
