// The activity projection (`line/activity.json`, docs/design.md 10.12.2): its format, the check both readers apply, and
// the read-only source over a valid projection that the line history fold (shared/line-history.mjs) reads. It imports
// no Node built-in.
import { utcDay } from "./helpers.mjs";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const runDay = (r) => {
  const t = Date.parse(r?.times?.admitted ?? "");
  return Number.isFinite(t) ? utcDay(t) : null;
};

// The read-only source over a valid projection (`line/activity.json`, parsed): { events(filter), runs(), range() }. The CLI
// (state/activity.mjs `activitySource`) and the board server (server/line.ts) both build it here, so the two paths fold the
// same rows. `today()` is the UTC day the range ends on, read at each `range()` call.
export function projectionSource(cache, today = () => utcDay(Date.now())) {
  const dayOf = (rel) => rel.slice("events/".length, "events/".length + 10);
  // The projection cannot change under this source, so the unfiltered events and the runs are built once. The fold only
  // reads them (it never changes what `events` and `runs` return).
  let allEvents = null;
  let allRuns = null;
  const events = (filter = {}) => {
    const { since = null, run = null, kind = null } = filter;
    if (since == null && !run && !kind) return (allEvents ??= build(filter));
    return build(filter);
  };
  const build = ({ since = null, run = null, kind = null } = {}) => {
    const from = since == null ? null : typeof since === "number" ? since : Date.parse(since);
    const first = from == null || !Number.isFinite(from) ? null : utcDay(from);
    const seen = new Set();
    const out = [];
    for (const group of cache.events) {
      if (first !== null && group.path.startsWith("events/") && dayOf(group.path) < first) continue;
      for (const { digest: id, event } of group.rows) {
        if (seen.has(id)) continue;
        seen.add(id);
        if (from != null && !(Date.parse(event.at) >= from)) continue;
        if (run && event.run !== run) continue;
        if (kind && event.kind !== kind) continue;
        out.push(event);
      }
    }
    return out.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
  };
  // A record appears once; the copy with the newer times.updated wins, as runsStore.peek does.
  const records = () => {
    const by = new Map();
    for (const group of cache.runs) {
      const list = Array.isArray(group.rows) ? group.rows : [group.row];
      for (const row of list) {
        if (!row) continue;
        const old = by.get(row.run);
        if (!old || String(row.times?.updated ?? "") > String(old.times?.updated ?? "")) by.set(row.run, row);
      }
    }
    return [...by.values()];
  };
  const runs = () => (allRuns ??= records().filter((r) => r.v === 2 && r.run).map((r) => {
    if (!object(r.result) || !Object.hasOwn(r.result, "findings")) return r;
    return { ...r, result: { ...r.result, findings: Array.from({ length: r.result.findings }) } };
  }));
  const range = () => {
    const days = [
      ...cache.events.filter((g) => g.path.startsWith("events/")).map((g) => dayOf(g.path)),
      ...records().map(runDay),
    ].filter((d) => DAY.test(d ?? "")).sort();
    return { from: days[0] ?? null, to: today() };
  };
  // `immutable` tells the reads that the events and runs never change under this source, so they keep the fold of it.
  return { events, runs, range, immutable: true };
}

// The projection's format (docs/design.md 10.12.2): the keys a compact row may hold, and the check both readers apply.
export const PROJECTION_VERSION = 2;
export const RUN_KEYS = ["v", "run", "role", "phase", "profile", "ref", "provider", "model", "attempt", "state", "times", "note", "backend", "result"];
export const EVENT_KEYS = [
  "at", "kind", "type", "run", "from", "to", "note", "issue", "pr", "title", "pool", "requeued",
  "decision", "again", "request", "subject", "answer", "resolution", "by", "waitMs", "entry",
  "id", "head", "ref", "eventKind", "reason", "role", "for", "file", "provider", "mode", "failure", "agentId",
  "decidedAt",
  "event", "source", "key", "sha", "mergedAt",
];
export const HOLD_KEYS = ["kind", "id", "issue", "pr", "by", "paused", "reason"];
const IDENTITY_KEYS = ["dev", "ino", "size", "mtimeNs", "ctimeNs"];
export const RUN_PATH = /^runs\/(?:(?:\d{4}-\d{2}-\d{2}|_migrating)\/)?[^/]+\.json$/;
export const RUN_ARCHIVE_PATH = /^runs\/archive\/\d{4}-\d{2}-\d{2}\.json$/;
const EVENT_PATH = /^(?:events\/\d{4}-\d{2}-\d{2}|events(?:\.1)?)\.jsonl$/;
const HEX = /^[0-9a-f]{64}$/;
const DECIMAL = /^-?(?:0|[1-9]\d*)$/;
const fits = (row, keys) => object(row) && Object.keys(row).every((key) => keys.includes(key));
const validRun = (row) => row === null || (fits(row, RUN_KEYS) &&
  (!object(row.result) || (fits(row.result, ["status", "head", "findings"]) &&
    (!Object.hasOwn(row.result, "findings") ||
      (Number.isSafeInteger(row.result.findings) && row.result.findings >= 0 && row.result.findings <= 0xffffffff)))));
const validEvent = (row) => object(row) && typeof row.digest === "string" && HEX.test(row.digest) &&
  fits(row.event, EVENT_KEYS) && (!Object.hasOwn(row.event, "entry") || fits(row.event.entry, HOLD_KEYS));
const validGroups = (groups, paths, valid) => Array.isArray(groups) && groups.length === paths.length &&
  groups.every((group, index) => object(group) && group.path === paths[index] && valid(group));

// "valid", "newer" (a format this build does not read) or "invalid" for a parsed `line/activity.json`. `digest(text)` is the
// SHA-256 hex of a string (the caller's own: this module imports no Node built-in). A newer format is detected before any v1 field is read.
export function checkProjection(cache, digest) {
  const { meta, runs, events, checksum } = cache ?? {};
  if (Number.isInteger(meta?.v) && meta.v > PROJECTION_VERSION) return "newer";
  if (meta?.v !== PROJECTION_VERSION || !Array.isArray(meta.files) || typeof checksum !== "string") return "invalid";
  const seen = new Set();
  const runPaths = [];
  const eventPaths = [];
  for (const file of meta.files) {
    if (!object(file) || typeof file.path !== "string" || seen.has(file.path) ||
        !IDENTITY_KEYS.every((key) => typeof file[key] === "string" && DECIMAL.test(file[key])) ||
        file.ino === "0" || file.ctimeNs === "0" || file.size.startsWith("-")) return "invalid";
    if ((RUN_PATH.test(file.path) || RUN_ARCHIVE_PATH.test(file.path)) && file.path !== "runs/active.json") runPaths.push(file.path);
    else if (EVENT_PATH.test(file.path)) eventPaths.push(file.path);
    else return "invalid";
    seen.add(file.path);
  }
  if (!validGroups(runs, runPaths, (group) => RUN_ARCHIVE_PATH.test(group.path) ? Array.isArray(group.rows) && group.rows.every(validRun) : validRun(group.row)) ||
      !validGroups(events, eventPaths, (group) => Array.isArray(group.rows) && group.rows.every(validEvent)) ||
      digest(JSON.stringify({ meta, runs, events })) !== checksum) return "invalid";
  return "valid";
}
