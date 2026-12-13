// Stall facts (docs/architecture-v3 sections 9 and 11): a stall is a recorded fact that some work cannot go on by rule
// (a turn budget spent, no report after the re-asks, a session that could not be recovered). The engine writes it here
// and never resolves it by guessing. Every stall gets one `stalled` decision (stalled.mjs: retry or hold, answered by the
// overseer or the maintainer); the maintainer's next instruction also lifts it. One entry per key.
//
//   stalls.json  { v: 1, stalls: [{ key, kind, issue, pr, run, role, provider, model, reason, retry, ask, at }] }
//   kind: implementer | reviewer | merge | orphan | quota | <role> (a verifier or planner run past its retry)
//   ask: "implementer-handoff" when only a model change ends the stall (the decision asks for one instead)
//   retry: the job a `retry` answer queues (a fresh run of the same role), and the run it cancels, when the kind has one
import { stateOf } from "./state/index.mjs";
import path from "node:path";
import { locked, readJson, writeJson } from "./store.mjs";

export const STALLS = "stalls.json";
const file = (dir) => path.join(dir, STALLS);

export const readStalls = (dir) => readJson(file(dir), { v: 1, stalls: [] }).stalls || [];

// Records (or refreshes) the stall under `key`. Returns the entry.
export function recordStall(dir, { key, kind, issue = null, pr = null, run = null, provider = null, model = null, reason, retry = null, role = null, ask = null, sessionGone = false }, now = Date.now()) {
  return locked(dir, "stalls.lock", () => {
    const stalls = readStalls(dir).filter((s) => s.key !== key);
    const entry = { key, kind, issue, pr, run, role, provider, model, reason, retry, ask, ...(sessionGone ? { sessionGone: true } : {}), at: new Date(now).toISOString() };
    writeJson(file(dir), { v: 1, stalls: [...stalls, entry] });
    stateOf(dir).events.append({ kind: "stall", key, issue, pr, reason }, now);
    return entry;
  });
}

// Drops the stall under `key`; returns whether there was one.
export function clearStall(dir, key, now = Date.now(), why = null) {
  return locked(dir, "stalls.lock", () => {
    const stalls = readStalls(dir);
    if (!stalls.some((s) => s.key === key)) return false;
    writeJson(file(dir), { v: 1, stalls: stalls.filter((s) => s.key !== key) });
    stateOf(dir).events.append({ kind: "stall.cleared", key, ...(why ? { why } : {}) }, now);
    return true;
  });
}
