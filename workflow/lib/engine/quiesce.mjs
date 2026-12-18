// The quiesce marker (quiesce.json): while it is active, `engine tick` takes the lease and runs no step, so a hot update
// can swap the CLI and the plugin between two ticks. It expires (`until`), so a crashed update never leaves the engine
// stopped. The permission broker does not read it. Running agents are not touched: they live in the Paseo daemon.
import { ignore } from "../../../shared/ignore.mjs";
import { stateOf } from "./state/index.mjs";

export const QUIESCE = "quiesce";
export const DEFAULT_QUIESCE_MS = 15 * 60_000;

// The active marker, or null (none, or past its `until`).
export function quiesced(where, now = Date.now()) {
  const q = stateOf(where).doc(QUIESCE).get(null);
  return q && Date.parse(q.until) > now ? q : null;
}

export function startQuiesce(where, { by = "hot-update", reason = "", forMs = DEFAULT_QUIESCE_MS, now = Date.now() } = {}) {
  const q = { v: 1, by, reason, at: new Date(now).toISOString(), until: new Date(now + forMs).toISOString() };
  stateOf(where).doc(QUIESCE).set(q);
  return q;
}

export function endQuiesce(where) {
  const doc = stateOf(where).doc(QUIESCE);
  const had = doc.get(null) !== null;
  if (had) doc.delete();
  return had;
}

// The tick's result while the marker is active, or null. `tick` calls it under the lease: a tick that began before the
// marker holds the lease until it ends, and one that begins after sees the marker. `broker` (local state only) still
// runs, so a permission request that reaches the tick instead of the fast path is answered during the window.
export async function quiescedTick(where, now = Date.now(), broker = null) {
  const q = quiesced(where, now);
  if (!q) return null;
  const brokered = await Promise.resolve().then(() => broker?.()).catch((e) => ignore("a failed broker pass is retried by the next tick", e));
  return { skipped: "quiesced", reason: q.reason, until: q.until, brokered: brokered ?? null, errors: [] };
}
