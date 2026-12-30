// Stall facts (docs/architecture-v3 sections 9 and 11): a stall is a recorded fact that some work cannot go on by rule
// (a turn budget spent, no report after the re-asks, a session that could not be recovered). The engine writes it here
// and never resolves it by guessing. Every stall gets one `stalled` decision (stalled.mjs: retry or hold, answered by the
// supervisor or the maintainer); the maintainer's next instruction also lifts it. One entry per key.
//
//   state.stalls  { v: 1, stalls: [{ key, kind, issue, pr, run, role, provider, model, reason, retry, ask, at }] }
//   kind: implementer | reviewer | merge | orphan | quota | <role> (a verifier or planner run past its retry)
//   ask: "implementer-handoff" when only a model change ends the stall (the decision asks for one instead)
//   cause: a host fault the stall belongs to ("paseo-transport", host-health.mjs); the fault's one card replaces its per-run cards
//   retry: the job a `retry` answer queues (a fresh run of the same role), and the run it cancels, when the kind has one

export const UNKNOWN_MODEL_KEY = "executor-unknown-model-key";
export const readStalls = (state) => state.stalls.get({ v: 1, stalls: [] }).stalls || [];

// Records (or refreshes) the stall under `key`. Returns the entry.
export function recordStall(state, { key, kind, issue = null, pr = null, run = null, provider = null, model = null, reason, retry = null, role = null, ask = null, sessionGone = false, notStarted = false, cause = null }, now = Date.now()) {
  const entry = { key, kind, issue, pr, run, role, provider, model, reason, retry, ask, ...(cause ? { cause } : {}), ...(sessionGone ? { sessionGone: true } : {}), ...(notStarted ? { notStarted: true } : {}), at: new Date(now).toISOString() };
  // The record and its event are written under one lock, as before: the log order matches the document's.
  state.lock("stalls", () => {
    state.stalls.update((doc) => ({ v: 1, stalls: [...(doc?.stalls || []).filter((s) => s.key !== key), entry] }));
    state.events.append({ kind: "stall", key, issue, pr, reason }, now);
  });
  return entry;
}

// Drops the stall under `key`; returns whether there was one.
export function clearStall(state, key, now = Date.now(), why = null) {
  return state.lock("stalls", () => {
    let cleared = false;
    state.stalls.update((doc) => {
      const stalls = doc?.stalls || [];
      if (!stalls.some((s) => s.key === key)) return undefined;
      cleared = true;
      return { v: 1, stalls: stalls.filter((s) => s.key !== key) };
    });
    if (cleared) state.events.append({ kind: "stall.cleared", key, ...(why ? { why } : {}) }, now);
    return cleared;
  });
}
