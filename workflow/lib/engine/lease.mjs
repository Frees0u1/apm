// The single-engine lease (engine.lease): one tick at a time per repository, so two `engine tick`s never both admit
// and launch the same job. A lease whose holder is gone (same host, dead pid) or older than LEASE_MS is taken over.
import os from "node:os";
import { pidAlive } from "../report.mjs";
import { stateOf } from "./state/index.mjs";
import { assertStateMigrated } from "./state/version.mjs";

// A tick checks the quiesce marker right after it takes the lease (quiesce.mjs).
export { quiescedTick } from "./quiesce.mjs";
export const LEASE = "engine.lease";
export const LEASE_MS = 10 * 60_000;

// A state directory from before the state rename is refused here, so no tick (also one in hard off or a dry run) writes to it:
// apm-flow migrate takes the lease with `unmigrated`.
export function acquireLease(where, { now = Date.now(), host = os.hostname(), pid = process.pid, alive = pidAlive, unmigrated = false } = {}) {
  if (!unmigrated && typeof (where?.dir ?? where) === "string") assertStateMigrated(where?.dir ?? where);
  let out = null;
  // The decision runs inside the document's lock (`engine.lease`, the file engine.lease.lock): returning undefined writes nothing.
  stateOf(where).doc(LEASE).update((cur) => {
    const held = cur && now - Date.parse(cur.at) < LEASE_MS && !(cur.host === host && !alive(cur.pid));
    if (held) {
      out = { ok: false, holder: cur };
      return undefined;
    }
    const lease = { v: 1, host, pid, at: new Date(now).toISOString(), token: `${host}:${pid}:${now}` };
    out = { ok: true, lease };
    return lease;
  });
  return out;
}

export function releaseLease(where, lease) {
  const state = stateOf(where);
  state.lock(LEASE, () => state.doc(LEASE).get()?.token === lease?.token && state.doc(LEASE).delete());
}
