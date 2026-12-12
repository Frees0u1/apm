// The durable signal queue, signals/. One file per signal key, so nothing is lost between two
// wake-ups and nothing wakes twice: enqueueing a key that is already queued (acked or not) is a no-op unless the new
// signal names an `at` newer than the queued one (the same situation came back), which re-opens it.
//
// Keys use the ack format (`<n>:<signal>`, `<n>:comment@<time>`) for GitHub signals, and `run:<id>:<state>`,
// `decision:<id>`, `ready:<role>` for engine signals.
import fs from "node:fs";
import path from "node:path";
import { appendEvent, fileKey, locked, readJson, readRecords, SIGNALS, writeJson } from "./store.mjs";

export const SIGNAL_KINDS = ["github", "run", "decision", "ready", "quota", "engine", "permission", "merged"];
const KEY = /^[\w#@.:+-]{1,200}$/;
const MUTEX = "signals.lock";
const fileOf = (dir, key) => path.join(dir, SIGNALS, `${fileKey(key)}.json`);

export const validKey = (key) => KEY.test(String(key || ""));

// Adds a signal { key, kind, text, ref?, at? }. Returns { added, reopened, signal }.
export function enqueue(dir, sig, now = Date.now()) {
  if (!validKey(sig.key)) throw new Error(`signal key "${sig.key}": 1-200 of letters, digits and # @ . : + - _`);
  if (!SIGNAL_KINDS.includes(sig.kind)) throw new Error(`signal kind is one of ${SIGNAL_KINDS.join(", ")}`);
  return locked(dir, MUTEX, () => {
    fs.mkdirSync(path.join(dir, SIGNALS), { recursive: true });
    const file = fileOf(dir, sig.key);
    const old = readJson(file, null);
    const at = sig.at ?? new Date(now).toISOString();
    if (old && (sig.at == null || !(Date.parse(at) > Date.parse(old.at)))) return { added: false, reopened: false, signal: old };
    const signal = { key: sig.key, kind: sig.kind, text: sig.text ?? "", ref: sig.ref ?? null, at, queued: new Date(now).toISOString(), ack: null };
    writeJson(file, signal);
    appendEvent(dir, { kind: "signal", key: sig.key, signal: sig.kind, reopened: Boolean(old) }, now);
    return { added: !old, reopened: Boolean(old), signal };
  });
}

export const allSignals = (dir) => readRecords(dir, SIGNALS).sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.key.localeCompare(b.key));
export const pendingSignals = (dir) => allSignals(dir).filter((s) => !s.ack);

// Acks keys: { acked: [...], missing: [...] }. Acking twice keeps the first ack.
export function ackSignals(dir, keys, { by = null, now = Date.now() } = {}) {
  return locked(dir, MUTEX, () => {
    const acked = [];
    const missing = [];
    for (const key of keys) {
      const file = fileOf(dir, key);
      const s = readJson(file, null);
      if (!s) {
        missing.push(key);
        continue;
      }
      if (!s.ack) {
        writeJson(file, { ...s, ack: { by, at: new Date(now).toISOString() } });
        appendEvent(dir, { kind: "signal.ack", key, by }, now);
      }
      acked.push(key);
    }
    return { acked, missing };
  });
}

// The key of a permission signal: the run (or "overseer") and the cleaned request id. The queueing code and the expiry
// check build it here, so a waiting request is always recognised.
export const permissionKey = (run, id) => `permission:${run}:${String(id ?? "request").replace(/[^\w#@.:+-]/g, "_")}`.slice(0, 200);

export const SIGNAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const EXPIRING_KINDS = ["run", "permission", "merged", "engine", "decision", "quota"];

// Drops signals of the kinds nobody acks (EXPIRING_KINDS), acked or not, that were queued before `before` (ms), whose
// key is not in `live` (the tick queued it again) and that are either settled (`settled(signal)`) or older than
// `maxAgeMs`. Github and ready signals stay with pruneSignals. Returns the dropped keys.
export function expireSignals(dir, { live = null, before = Date.now(), now = Date.now(), settled = () => false, maxAgeMs = SIGNAL_MAX_AGE_MS } = {}) {
  return locked(dir, MUTEX, () => {
    const gone = [];
    for (const s of allSignals(dir)) {
      if (!EXPIRING_KINDS.includes(s.kind)) continue;
      if (!(Date.parse(s.queued ?? s.at) < before)) continue;
      if (live && live.has(s.key)) continue;
      const old = now - Date.parse(s.at) > maxAgeMs;
      if (s.kind === "permission" ? !settled(s) : !(old || settled(s))) continue;
      fs.rmSync(fileOf(dir, s.key), { force: true });
      gone.push(s.key);
    }
    return gone;
  });
}

// Drops acked signals acked before `before` (ms) whose key is not in `live` (GitHub no longer shows it), so the same
// signal coming back later is new again. `kinds` limits the pruning to those kinds. Returns the dropped keys.
export function pruneSignals(dir, { live = null, before = Date.now(), kinds = null } = {}) {
  return locked(dir, MUTEX, () => {
    const gone = [];
    for (const s of allSignals(dir)) {
      if (!s.ack || !(Date.parse(s.ack.at) < before)) continue;
      if (kinds && !kinds.includes(s.kind)) continue;
      if (live && live.has(s.key)) continue;
      fs.rmSync(fileOf(dir, s.key), { force: true });
      gone.push(s.key);
    }
    return gone;
  });
}
