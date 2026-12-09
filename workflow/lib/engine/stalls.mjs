// Stall facts (docs/architecture-v3 sections 9 and 11): a stall is a recorded fact that some work cannot go on by rule
// (a turn budget spent, no report after the re-asks, a session that could not be recovered). The engine writes it here
// and never resolves it by guessing; the maintainer's next instruction lifts it. One entry per key.
//
//   stalls.json  { v: 1, stalls: [{ key, kind, issue, pr, reason, at }] }
import path from "node:path";
import { appendEvent, locked, readJson, writeJson } from "./store.mjs";

export const STALLS = "stalls.json";
const file = (dir) => path.join(dir, STALLS);

export const readStalls = (dir) => readJson(file(dir), { v: 1, stalls: [] }).stalls || [];

// Records (or refreshes) the stall under `key`. Returns the entry.
export function recordStall(dir, { key, kind, issue = null, pr = null, reason }, now = Date.now()) {
  return locked(dir, "stalls.lock", () => {
    const stalls = readStalls(dir).filter((s) => s.key !== key);
    const entry = { key, kind, issue, pr, reason, at: new Date(now).toISOString() };
    writeJson(file(dir), { v: 1, stalls: [...stalls, entry] });
    appendEvent(dir, { kind: "stall", key, issue, pr, reason }, now);
    return entry;
  });
}

// Drops the stall under `key`; returns whether there was one.
export function clearStall(dir, key, now = Date.now(), why = null) {
  return locked(dir, "stalls.lock", () => {
    const stalls = readStalls(dir);
    if (!stalls.some((s) => s.key === key)) return false;
    writeJson(file(dir), { v: 1, stalls: stalls.filter((s) => s.key !== key) });
    appendEvent(dir, { kind: "stall.cleared", key, ...(why ? { why } : {}) }, now);
    return true;
  });
}
