// The engine's files in the repository's state directory (workflow/spec/engine.md). Everything here belongs to the
// repository, not to an supervisor session: `supervisor claim` never moves these files.
//
//   runs/<day>/<run>.json  one record per run (runs.mjs) by the UTC day it was admitted, rewritten atomically under a
//                     per-run mutex; runs/active.json indexes the live and unrouted ones (state/files.mjs)
//   events/<day>.jsonl  append-only log of every transition, decision and signal, one file per UTC day
//   signals/          durable signal queue with acks (signals.mjs)
//   decisions/        open and answered decision requests (decisions.mjs)
//   snapshot.json     the last GitHub snapshot (snapshot.mjs)
//   engine.json       engine health: host, pid, last tick, duration, error (tick.mjs)
//   queue.json        jobs routing made that could not start yet (queue.mjs): retried on every tick
//   implementers/     one binding per issue: its implementer session, inbox and budgets (implementers.mjs)
//   stalls.json       stall facts the engine recorded (stalls.mjs)
//   merges.json       the engine's merges in flight: intent, backoff, a head GitHub refused (merge.mjs)
import crypto from "node:crypto";
import { utcDay } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import fs from "node:fs";
import path from "node:path";
import { syncDir } from "../fs-sync.mjs";
import { MemoMap } from "../memo-map.mjs";
import { withFileLock } from "../mutex.mjs";
import { readJson, writeJson } from "../state.mjs";
import { stateOf } from "./state/index.mjs";

export const RUNS = "runs";
export const EVENTS = "events";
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

// Why a queued job has not started: { reasons, reasonFacts, selfClearing } as admit() refused it on the last tick, or null when no
// such job waits or none was refused yet. slot narrows a reviewer to its slot.
export function queuedRefusal(where, { role, pr, slot = null }) {
  const entry = readQueue(where).find((e) => e.job?.role === role && e.job?.pr === pr && (slot == null || e.job?.review?.slot === slot));
  if (!entry?.reasons?.length) return null;
  return { reasons: entry.reasons, ...(Array.isArray(entry.reasonFacts) ? { reasonFacts: entry.reasonFacts } : {}), selfClearing: Boolean(entry.selfClearing) };
}

// The words for a queued verifier's refusal, or null: `verifier not started: <admit's reasons>[; resumes by itself]`.
export function verifierRefusalText(where, pr) {
  const r = queuedRefusal(where, { role: "verifier", pr });
  return r ? `verifier not started: ${r.reasons.join("; ")}${r.selfClearing ? "; resumes by itself" : ""}` : null;
}

// Whether two paths name the same place (a worktree against `git worktree list`'s entry).
export const samePath = (a, b) => path.resolve(a) === path.resolve(b);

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

// The event log is one file per UTC day, events/<YYYY-MM-DD>.jsonl (the day of the event's `at`). The pre-day layout
// (events.jsonl, events.1.jsonl) is folded into day files by migrateEvents().
export const LEGACY_EVENTS = ["events.1.jsonl", "events.jsonl"];
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const isEventDayFile = (name, first) => DAY_FILE.test(name) && (first == null || name.slice(0, 10) >= first);
export const eventDay = utcDay;

// The day files in dir/events, oldest first; with `since` (ms) only those of its UTC day or later.
export function listSourceDir(dir, strict = false) {
  try {
    return fs.readdirSync(dir);
  } catch (error) {
    if (strict && error.code !== "ENOENT") throw error;
    return [];
  }
}

export function eventDayFiles(dir, since = null, { strict = false } = {}) {
  const names = listSourceDir(path.join(dir, EVENTS), strict);
  const first = since == null || !Number.isFinite(since) ? null : eventDay(since);
  return names.filter((name) => isEventDayFile(name, first)).sort();
}

export function* eventLines(text, seen = null) {
  for (const line of text.split("\n")) {
    if (!line.trim() || seen?.has(line)) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    seen?.add(line);
    yield [line, event];
  }
}

// A migrated old file is moved (never deleted) into ARCHIVE_DIR: an old-layout writer that still holds it open (it takes
// no lock) keeps appending there, and those lines are folded into the day files too, once each, until the file has been
// still for ARCHIVE_KEEP_MS and goes. `folded` remembers the size this process last folded (the size read, not the size at
// the end), so a read costs a stat per archived file, not a read of it.
const ARCHIVE_DIR = "events-migrated";
const ARCHIVE_KEEP_MS = 24 * 3600_000;
// An entry whose file is gone leaves at the next listing of its directory; the cap bounds the rest.
const folded = new MemoMap(4096);
const archives = (dir) => {
  let names = [];
  try {
    names = fs.readdirSync(path.join(dir, ARCHIVE_DIR)).sort();
  } catch (e) {
    ignore("no archive directory: every entry of this directory is stale", e);
  }
  const prefix = path.join(dir, ARCHIVE_DIR) + path.sep;
  const live = new Set(names.map((n) => prefix + n));
  folded.sweep((file) => file.startsWith(prefix) && !live.has(file));
  return names.map((n) => path.join(ARCHIVE_DIR, n));
};
const signature = (dir, rel) => {
  const s = fs.statSync(path.join(dir, rel), { throwIfNoEntry: false });
  return s ? s.size : null;
};
const hasLegacy = (dir) => LEGACY_EVENTS.some((f) => fs.existsSync(path.join(dir, f)))
  || archives(dir).some((rel) => folded.get(path.join(dir, rel)) !== signature(dir, rel));

// Appends one event line with a single write(2) on an O_APPEND descriptor. On a local file system each such write lands
// at the end in one piece; this is what local file systems do, not a POSIX promise for regular files (PIPE_BUF is a
// pipe guarantee), and readEvents() skips a line that does not parse. `line` is the JSON text; `now` picks the day file.
export function appendEventLine(dir, line, now = Date.now()) {
  migrateQuietly(dir);
  const sub = path.join(dir, EVENTS);
  fs.mkdirSync(sub, { recursive: true });
  fs.appendFileSync(path.join(sub, `${eventDay(now)}.jsonl`), `${line}\n`);
  return line;
}

export function appendEvent(dir, event, now = Date.now()) {
  return appendEventLine(dir, JSON.stringify({ at: new Date(now).toISOString(), ...event }), now);
}

// Folds events.1.jsonl (older) and events.jsonl into the day files by each line's `at`; a line without a usable `at`
// (a torn line) goes to the day of the line before it, or the earliest day when it comes first. A day file is only
// appended to, never replaced, so an event appended meanwhile is kept; the appended lines are fsynced before the legacy
// files are moved into events-migrated/ (renamed; deleted only a day after the last write), and a crash re-runs to the same result (a line already in its day file is not added twice). Returns the
// number of lines moved.
export function migrateEvents(dir) {
  if (!hasLegacy(dir)) return 0;
  return locked(dir, "events.lock", () => {
    let total = 0;
    // Another pass when a writer of the old layout appended while this one ran; a repeat adds nothing already moved.
    for (let pass = 0; pass < 5; pass++) {
      const { moved, stable } = foldLegacy(dir);
      total += moved;
      if (stable) break;
    }
    return total;
  });
}

function groupLegacy(texts, today) {
  const byDay = new Map();
  let moved = 0;
  let lastDay = null;
  const pending = [];
  const put = (day, l) => {
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(l);
    moved += 1;
  };
  for (const text of texts) {
    for (const l of text.split("\n")) {
      if (!l.trim()) continue;
      let at = NaN;
      try {
        at = Date.parse(JSON.parse(l).at);
      } catch {
        at = NaN;
      }
      if (Number.isFinite(at)) {
        lastDay = eventDay(at);
        put(lastDay, l);
      } else if (lastDay) put(lastDay, l);
      else pending.push(l);
    }
  }
  if (pending.length) {
    const earliest = [...byDay.keys()].sort()[0] ?? today;
    for (const l of pending) put(earliest, l);
  }
  return { byDay, moved };
}

function* legacyTexts(dir, sources, sizes) {
  for (const f of sources) {
    let raw;
    try {
      raw = fs.readFileSync(path.join(dir, f));
    } catch {
      continue;
    }
    sizes?.set(f, raw.length);
    yield raw.toString("utf8");
  }
}

function missingLegacy(lines, text) {
  const have = new Map();
  for (const l of text.split("\n")) if (l.trim()) have.set(l, (have.get(l) ?? 0) + 1);
  return lines.filter((l) => {
    const n = have.get(l) ?? 0;
    if (n > 0) have.set(l, n - 1);
    return n === 0;
  });
}

function foldLegacy(dir) {
  const sub = path.join(dir, EVENTS);
  const sizes = new Map();
  const sources = [...archives(dir), ...LEGACY_EVENTS];
  const { byDay, moved } = groupLegacy(legacyTexts(dir, sources, sizes), eventDay(Date.now()));
  fs.mkdirSync(sub, { recursive: true });
  // A day file is only ever appended to (never replaced), so an append racing the migration is kept. A legacy line
  // already in the day file (a crash after the append, before the removal) is not added twice; a line that really
  // repeats is, as many times as it repeats.
  for (const [day, lines] of byDay) {
    const file = path.join(sub, `${day}.jsonl`);
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (e) {
      ignore("no day file yet: nothing to keep", e);
    }
    const add = missingLegacy(lines, text);
    if (!add.length) continue;
    const fd = fs.openSync(file, "a");
    try {
      fs.writeSync(fd, `${add.join("\n")}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  syncDir(sub);
  for (const f of sources) {
    // A writer of the old layout may still have appended since the read: finish only when each file is as read.
    if (fs.statSync(path.join(dir, f), { throwIfNoEntry: false })?.size !== sizes.get(f)) return { moved, stable: false };
  }
  // A live old file is moved into ARCHIVE_DIR, not deleted: a writer that appends after the check above still writes
  // into the moved file, and the next fold (a tick, or any read or append that sees it change) takes the line. What is
  // remembered as folded is the size that was read, never the size at the time of the rename.
  for (const f of LEGACY_EVENTS) {
    if (!sizes.has(f)) continue;
    try {
      fs.mkdirSync(path.join(dir, ARCHIVE_DIR), { recursive: true });
      const rel = path.join(ARCHIVE_DIR, `${f}.${Date.now()}`);
      fs.renameSync(path.join(dir, f), path.join(dir, rel));
      folded.set(path.join(dir, rel), sizes.get(f));
    } catch (e) {
      ignore("an old file that is already gone needs no archive", e);
    }
  }
  const now = Date.now();
  for (const rel of sources) {
    if (!rel.startsWith(ARCHIVE_DIR)) continue;
    const file = path.join(dir, rel);
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st) {
      folded.delete(file);
      continue;
    }
    // Kept ARCHIVE_KEEP_MS after the later of its move (the number ending its name) and its last write.
    const movedAt = Number(rel.match(/\.(\d+)$/)?.[1] ?? now);
    const age = now - Math.max(movedAt, st.mtimeMs);
    if (age > ARCHIVE_KEEP_MS && sizes.get(rel) === st.size) {
      fs.rmSync(file, { force: true });
      folded.delete(file);
    } else folded.set(file, sizes.get(rel));
  }
  try {
    fs.rmdirSync(path.join(dir, ARCHIVE_DIR));
  } catch (e) {
    ignore("the archive directory is not empty or not there", e);
  }
  return { moved, stable: true };
}

// The read and append paths migrate when they find an old file, but never fail on it: another process migrating (BUSY)
// or an error leaves the old file for the tick's migration, and the event or read goes on.
function migrateQuietly(dir) {
  if (!hasLegacy(dir)) return;
  try {
    migrateEvents(dir);
  } catch (e) {
    ignore("a migration that cannot run now is retried by the tick; the caller goes on", e);
  }
}

// Events, oldest first; filter by `since` (ISO or ms), `run` or `kind`. With `since` only the day files of its UTC day
// and later are opened. A torn last line is skipped. `migrate: false` is the read-only path (the line history): it folds
// nothing and writes nothing, and reads a pre-day file (events.jsonl, events.1.jsonl) in place, beside the day files.
export function readEvents(dir, { since = null, run = null, kind = null } = {}, { migrate = true } = {}) {
  if (migrate) migrateQuietly(dir);
  const from = since == null ? null : typeof since === "number" ? since : Date.parse(since);
  const out = [];
  const seen = new Set();
  const files = eventDayFiles(dir, from).map((name) => path.join(dir, EVENTS, name));
  if (!migrate) files.push(...LEGACY_EVENTS.map((f) => path.join(dir, f)));
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const [, e] of eventLines(text, migrate ? null : seen)) {
      if (from != null && !(Date.parse(e.at) >= from)) continue;
      if (run && e.run !== run) continue;
      if (kind && e.kind !== kind) continue;
      out.push(e);
    }
  }
  return out.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
}

// Read what migration would append, including repeated lines and the bytes joined to a torn tail.
export function readMigratedEvents(dir, { since = null, kinds }) {
  const from = typeof since === "string" ? Date.parse(since) : since;
  if (Number.isNaN(from)) return [];
  const first = from == null ? null : eventDay(from);
  const inventory = () => ({
    sources: [...archives(dir), ...LEGACY_EVENTS].map((rel) => [rel, signature(dir, rel)]),
    days: eventDayFiles(dir, from).map((name) => [name, signature(dir, path.join(EVENTS, name))]),
  });
  let out;
  for (let pass = 0; pass < 5; pass++) {
    const before = inventory();
    out = [];
    const needsFold = before.sources.some(([rel, size]) => LEGACY_EVENTS.includes(rel)
      ? size != null : folded.get(path.join(dir, rel)) !== size);
    const { byDay } = needsFold
      ? groupLegacy(legacyTexts(dir, before.sources.map(([rel]) => rel)), eventDay(Date.now()))
      : { byDay: new Map() };
    const names = new Set(before.days.map(([name]) => name));
    for (const day of byDay.keys()) {
      const name = `${day}.jsonl`;
      if (isEventDayFile(name, first)) names.add(name);
    }
    for (const name of [...names].sort()) {
      let raw = Buffer.alloc(0);
      try {
        raw = fs.readFileSync(path.join(dir, EVENTS, name));
      } catch (e) {
        ignore("a day file is missing or unreadable", e);
      }
      let text = raw.toString("utf8");
      const lines = byDay.get(name.slice(0, 10));
      const add = lines ? missingLegacy(lines, text) : [];
      if (add.length) text = Buffer.concat([raw, Buffer.from(`${add.join("\n")}\n`)]).toString("utf8");
      for (const [, event] of eventLines(text, null)) {
        if (!event || !kinds.has(event.kind)) continue;
        if (from == null || Date.parse(event.at) >= from) out.push(event);
      }
    }
    if (JSON.stringify(before) === JSON.stringify(inventory())) break;
  }
  return out.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
}

// Runs fn under a named mutex in dir, retrying briefly while another writer holds it. Throws when it stays busy, so a
// caller never writes without the lock.
export function locked(dir, name, fn, { now = () => Date.now(), tries = 40, waitMs = 50 } = {}) {
  return withFileLock(dir, name, fn, {
    now,
    tries,
    waitMs,
    onTimeout: () => Object.assign(new Error(`${name} is held by another apm-flow; try again`), { code: "BUSY" }),
  });
}

// An id source: only the run trace (scripts/trace) sets one, so its run ids repeat; production leaves it null.
let idSource = null;
export const setIdSource = (fn) => {
  idSource = typeof fn === "function" ? fn : null;
};
export const newId = (bytes = 6) => (idSource ? idSource(bytes) : crypto.randomBytes(bytes).toString("hex"));
