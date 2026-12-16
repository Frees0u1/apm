// The durable signal queue, signals/. One file per signal key, so nothing is lost between two
// wake-ups and nothing wakes twice: enqueueing a key that is already queued (acked or not) is a no-op unless the new
// signal names an `at` newer than the queued one (the same situation came back), which re-opens it.
//
// Keys use the ack format (`<n>:<signal>`, `<n>:comment@<time>`) for GitHub signals, and `run:<id>:<state>`,
// `decision:<id>`, `ready:<role>` for engine signals.
import { stateOf } from "./state/index.mjs";

export const SIGNAL_KINDS = ["github", "run", "decision", "ready", "quota", "engine", "permission", "merged"];
const KEY = /^[\w#@.:+-]{1,200}$/;

export const validKey = (key) => KEY.test(String(key || ""));

// The first argument of each function is the engine state (or a directory, through the temporary stateOf seam).
// Adds a signal { key, kind, text, ref?, at? }. Returns { added, reopened, signal }.
export function enqueue(st, sig, now = Date.now()) {
  const state = stateOf(st);
  return state.lock("signals", () => {
    const r = state.signals.put(sig, now);
    if (r.added || r.reopened) state.events.append({ kind: "signal", key: sig.key, signal: sig.kind, reopened: r.reopened }, now);
    return r;
  });
}

export const allSignals = (st) => stateOf(st).signals.all();
export const pendingSignals = (st) => stateOf(st).signals.pending();

// Acks keys: { acked: [...], missing: [...] }. Acking twice keeps the first ack.
export function ackSignals(st, keys, { by = null, now = Date.now() } = {}) {
  const state = stateOf(st);
  return state.lock("signals", () => {
    const pending = new Set(state.signals.pending().map((s) => s.key));
    const r = state.signals.ack(keys, by, now);
    for (const key of r.acked) if (pending.delete(key)) state.events.append({ kind: "signal.ack", key, by }, now);
    return r;
  });
}

// The key of a permission signal: the run (or "supervisor") and the cleaned request id. The queueing code and the expiry
// check build it here, so a waiting request is always recognised.
export const permissionKey = (run, id) => `permission:${run}:${String(id ?? "request").replace(/[^\w#@.:+-]/g, "_")}`.slice(0, 200);

export const SIGNAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const EXPIRING_KINDS = ["run", "permission", "merged", "engine", "decision", "quota"];

// Drops signals of the kinds nobody acks (EXPIRING_KINDS), acked or not, that were queued before `before` (ms), whose
// key is not in `live` (the tick queued it again) and that are either settled (`settled(signal)`) or older than
// `maxAgeMs`. Github and ready signals stay with pruneSignals. Returns the dropped keys.
export function expireSignals(st, { live = null, before = Date.now(), now = Date.now(), settled = () => false, maxAgeMs = SIGNAL_MAX_AGE_MS } = {}) {
  const state = stateOf(st);
  const expired = (s) => {
    if (!EXPIRING_KINDS.includes(s.kind)) return false;
    if (!(Date.parse(s.queued ?? s.at) < before)) return false;
    if (live && live.has(s.key)) return false;
    const old = now - Date.parse(s.at) > maxAgeMs;
    return s.kind === "permission" ? settled(s) : old || settled(s);
  };
  return state.signals.remove(state.signals.all().filter(expired).map((s) => s.key), expired);
}

// Drops acked signals acked before `before` (ms) whose key is not in `live` (GitHub no longer shows it), so the same
// signal coming back later is new again. `kinds` limits the pruning to those kinds. Returns the dropped keys.
export function pruneSignals(st, { live = null, before = Date.now(), kinds = null } = {}) {
  const state = stateOf(st);
  const prunable = (s) => s.ack && Date.parse(s.ack.at) < before && (!kinds || kinds.includes(s.kind)) && !live?.has(s.key);
  return state.signals.remove(state.signals.all().filter(prunable).map((s) => s.key), prunable);
}
