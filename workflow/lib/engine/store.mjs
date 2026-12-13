// The engine's files in the repository's state directory (workflow/spec/engine.md). Everything here belongs to the
// repository, not to an overseer session: `overseer claim` never moves these files.
//
//   runs/<run>.json   one record per run (runs.mjs), rewritten atomically under a per-run mutex
//   events.jsonl      append-only log of every transition, decision and signal
//   signals/          durable signal queue with acks (signals.mjs)
//   decisions/        open and answered decision requests (decisions.mjs)
//   snapshot.json     the last GitHub snapshot (snapshot.mjs)
//   engine.json       engine health: host, pid, last tick, duration, error (tick.mjs)
//   queue.json        jobs routing made that could not start yet (tick.mjs): retried on every tick
//   implementers/     one binding per issue: its implementer session, inbox and budgets (implementers.mjs)
//   stalls.json       stall facts the engine recorded (stalls.mjs)
//   merges.json       the engine's merges in flight: intent, backoff, a head GitHub refused (merge.mjs)
import crypto from "node:crypto";
import { ignore } from "../../../shared/ignore.mjs";
import fs from "node:fs";
import path from "node:path";
import { withMutex } from "../mutex.mjs";
import { readJson, writeJson } from "../state.mjs";
import { stateOf } from "./state/index.mjs";

export const RUNS = "runs";
export const EVENTS = "events.jsonl";
export const SIGNALS = "signals";
export const DECISIONS = "decisions";
export const SNAPSHOT = "snapshot.json";
export const ENGINE = "engine.json";
export const QUEUE = "queue.json";
// Everything the engine owns (implementers/, stalls.json, merges.json: implementers.mjs, stalls.mjs, merge.mjs).
export const ENGINE_FILES = [RUNS, EVENTS, SIGNALS, DECISIONS, SNAPSHOT, ENGINE, QUEUE, "implementers", "stalls.json", "merges.json", "reviews", "drops.json"];

export { readJson, writeJson };

// `where` is the engine's state object, or the state directory (callers outside the state interface still pass it).
export const readQueue = (where) => stateOf(where).queue.get({ v: 1, jobs: [] }).jobs || [];

// Why a queued job has not started: { reasons, selfClearing } as admit() refused it on the last tick, or null when no
// such job waits or none was refused yet. slot narrows a reviewer to its slot.
export function queuedRefusal(where, { role, pr, slot = null }) {
  const entry = readQueue(where).find((e) => e.job?.role === role && e.job?.pr === pr && (slot == null || e.job?.review?.slot === slot));
  return entry?.reasons?.length ? { reasons: entry.reasons, selfClearing: Boolean(entry.selfClearing) } : null;
}

// The words for a queued verifier's refusal, or null: `verifier not started: <admit's reasons>[; resumes by itself]`.
export function verifierRefusalText(where, pr) {
  const r = queuedRefusal(where, { role: "verifier", pr });
  return r ? `verifier not started: ${r.reasons.join("; ")}${r.selfClearing ? "; resumes by itself" : ""}` : null;
}

// Whether two paths name the same place (a worktree against `git worktree list`'s entry).
export const samePath = (a, b) => path.resolve(a) === path.resolve(b);

export const ensureDir = (dir, sub) => {
  const p = path.join(dir, sub);
  fs.mkdirSync(p, { recursive: true });
  return p;
};

// A file name for any key (run ids, signal keys, decision ids): safe on every file system, reversible, and distinct on
// a case-insensitive one (APFS, NTFS): capitals are percent-encoded, so `ready:A` and `ready:a` never share a file.
const hex = (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`;
export const fileKey = (key) => Array.from(String(key), (c) => (/[.A-Z]/.test(c) ? hex(c) : encodeURIComponent(c))).join("");
export const unfileKey = (name) => {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
};

// The JSON records in a sub-directory, skipping temp files and unreadable ones.
export function readRecords(dir, sub) {
  let names;
  try {
    names = fs.readdirSync(path.join(dir, sub));
  } catch {
    return [];
  }
  return names
    .filter((f) => f.endsWith(".json") && !f.endsWith(".tmp"))
    .map((f) => readJson(path.join(dir, sub, f), null))
    .filter((r) => r && typeof r === "object" && !Array.isArray(r));
}

// Appends one event line with a single write(2) on an O_APPEND descriptor. On a local file system each such write lands
// at the end in one piece; this is what local file systems do, not a POSIX promise for regular files (PIPE_BUF is a
// pipe guarantee), and readEvents() skips a line that does not parse. The log is bounded: past EVENTS_MAX_BYTES it is
// renamed to events.1.jsonl (the one previous generation kept) and a new log starts.
export const EVENTS_MAX_BYTES = 8 * 1024 * 1024;
export function appendEvent(dir, event, now = Date.now(), { maxBytes = EVENTS_MAX_BYTES } = {}) {
  const line = JSON.stringify({ at: new Date(now).toISOString(), ...event });
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, EVENTS);
  try {
    if (fs.statSync(file).size > maxBytes) fs.renameSync(file, path.join(dir, "events.1.jsonl"));
  } catch (e) {
    ignore("no event log yet: nothing to rotate", e);
  }
  fs.appendFileSync(file, `${line}\n`);
  return line;
}

// Events, oldest first; filter by `since` (ISO or ms), `run` or `kind`. A torn last line is skipped.
export function readEvents(dir, { since = null, run = null, kind = null } = {}) {
  let text;
  try {
    text = fs.readFileSync(path.join(dir, EVENTS), "utf8");
  } catch {
    return [];
  }
  const from = since == null ? null : typeof since === "number" ? since : Date.parse(since);
  const out = [];
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    let e;
    try {
      e = JSON.parse(l);
    } catch {
      continue;
    }
    if (from != null && !(Date.parse(e.at) >= from)) continue;
    if (run && e.run !== run) continue;
    if (kind && e.kind !== kind) continue;
    out.push(e);
  }
  return out;
}

// Runs fn under a named mutex in dir, retrying briefly while another writer holds it. Throws when it stays busy, so a
// caller never writes without the lock.
export function locked(dir, name, fn, { now = () => Date.now(), tries = 40, waitMs = 50 } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < tries; i++) {
    const r = withMutex(dir, now(), () => ({ ok: true, value: fn() }), name);
    if (!r?.busy) return r.value;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  }
  const e = new Error(`${name} is held by another apm-flow; try again`);
  e.code = "BUSY";
  throw e;
}

// An id source: only the run trace (scripts/trace) sets one, so its run ids repeat; production leaves it null.
let idSource = null;
export const setIdSource = (fn) => {
  idSource = typeof fn === "function" ? fn : null;
};
export const newId = (bytes = 6) => (idSource ? idSource(bytes) : crypto.randomBytes(bytes).toString("hex"));
