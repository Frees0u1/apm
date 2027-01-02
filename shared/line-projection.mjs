// The activity projection (`line/activity.json` and `line/shards/`, docs/design.md 10.12.2): the v3 manifest and shard
// format, the self-contained hot projection format, the checks both readers apply, and the read-only source over a valid
// projection that the line history fold (shared/line-history.mjs) reads. It imports no Node built-in.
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

// The projection's format (docs/design.md 10.12.2): the keys a compact row may hold, and the checks both readers apply.
export const PROJECTION_VERSION = 4;
export const RUN_KEYS = ["v", "run", "role", "phase", "profile", "ref", "provider", "model", "attempt", "state", "times", "note", "backend", "result", "providerSessionKey", "cwd", "blocking", "outcomes"];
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
const DATED_RUN_PATH = /^runs\/(\d{4}-\d{2}-\d{2})\/[^/]+\.json$/;
const FLAT_RUN_PATH = /^runs\/(?!active\.json$)[^/]+\.json$/;
const MIGRATING_RUN_PATH = /^runs\/_migrating\/[^/]+\.json$/;
const DATED_EVENT_PATH = /^events\/(\d{4}-\d{2}-\d{2})\.jsonl$/;
const EVENT_PATH = /^(?:events\/\d{4}-\d{2}-\d{2}|events(?:\.1)?)\.jsonl$/;
const SHARD_KEY = /^(?:\d{4}-\d{2}-\d{2}|current)$/;
const HEX = /^[0-9a-f]{64}$/;
const DECIMAL = /^-?(?:0|[1-9]\d*)$/;
const fits = (row, keys) => object(row) && Object.keys(row).every((key) => keys.includes(key));
const OUTCOME_KEYS = ["fixed", "rejected", "open"];
const validOutcomes = (o) => object(o) && Object.keys(o).length === OUTCOME_KEYS.length && OUTCOME_KEYS.every((k) => Number.isSafeInteger(o[k]) && o[k] >= 0);
const validRun = (row) => row === null || (fits(row, RUN_KEYS) &&
  (!Object.hasOwn(row, "blocking") || (Number.isSafeInteger(row.blocking) && row.blocking >= 0)) &&
  (!Object.hasOwn(row, "outcomes") || validOutcomes(row.outcomes)) &&
  (!object(row.result) || (fits(row.result, ["status", "head", "findings"]) &&
    (!Object.hasOwn(row.result, "findings") ||
      (Number.isSafeInteger(row.result.findings) && row.result.findings >= 0 && row.result.findings <= 0xffffffff)))));
const validEvent = (row) => object(row) && typeof row.digest === "string" && HEX.test(row.digest) &&
  fits(row.event, EVENT_KEYS) && (!Object.hasOwn(row.event, "entry") || fits(row.event.entry, HOLD_KEYS));
const validGroups = (groups, paths, valid) => Array.isArray(groups) && groups.length === paths.length &&
  groups.every((group, index) => object(group) && group.path === paths[index] && valid(group));
const validIdentity = (file) => object(file) && typeof file.path === "string" &&
  IDENTITY_KEYS.every((key) => typeof file[key] === "string" && DECIMAL.test(file[key])) &&
  file.ino !== "0" && file.ctimeNs !== "0" && !file.size.startsWith("-");
const sameIdentities = (a, b) => a.length === b.length && a.every((x, i) => x.path === b[i].path && IDENTITY_KEYS.every((k) => x[k] === b[i][k]));

// The shard key of a source path: the UTC day for dated run folders, run archives and event day files; "current" for
// undated runs, `_migrating` runs and legacy event files; null for any other path.
export function shardKeyOf(rel) {
  if (typeof rel !== "string") return null;
  if (DATED_RUN_PATH.test(rel)) return rel.slice(5, 15);
  if (RUN_ARCHIVE_PATH.test(rel)) return rel.slice(13, 23);
  if (DATED_EVENT_PATH.test(rel)) return rel.slice(7, 17);
  if (FLAT_RUN_PATH.test(rel) || MIGRATING_RUN_PATH.test(rel) || rel === "events.1.jsonl" || rel === "events.jsonl") return "current";
  return null;
}

// Comparator that restores the v2 inventory order across assembled shards: dated run folders newest day first, then run
// archives newest day first, then flat legacy runs, then `_migrating` runs, then event day files oldest day first, then
// `events.1.jsonl`, then `events.jsonl`. A stable sort keeps the order of files within each shard.
const groupRank = (rel) => {
  if (DATED_RUN_PATH.test(rel)) return [0, rel.slice(5, 15)];
  if (RUN_ARCHIVE_PATH.test(rel)) return [1, rel.slice(13, 23)];
  if (FLAT_RUN_PATH.test(rel)) return [2, ""];
  if (MIGRATING_RUN_PATH.test(rel)) return [3, ""];
  if (DATED_EVENT_PATH.test(rel)) return [4, rel.slice(7, 17)];
  if (rel === "events.1.jsonl") return [5, ""];
  return [6, ""];
};
export function groupOrder(a, b) {
  const pa = typeof a === "string" ? a : a.path;
  const pb = typeof b === "string" ? b : b.path;
  const [ra, da] = groupRank(pa);
  const [rb, db] = groupRank(pb);
  if (ra !== rb) return ra - rb;
  if (da === db) return 0;
  if (ra === 0 || ra === 1) return da < db ? 1 : -1;
  if (ra === 4) return da < db ? -1 : 1;
  return 0;
}

// "valid", "newer" (a format this build does not read) or "invalid" for a parsed self-contained projection body (such as
// `line/hot.json` or a single shard). `digest(text)` is the SHA-256 hex of a string (the caller's own: this module imports
// no Node built-in). A newer format is detected before any field is read.
export function checkProjection(cache, digest) {
  const { meta, runs, events, checksum } = cache ?? {};
  if (Number.isInteger(meta?.v) && meta.v > PROJECTION_VERSION) return "newer";
  if (meta?.v !== PROJECTION_VERSION || !Array.isArray(meta.files) || typeof checksum !== "string") return "invalid";
  const seen = new Set();
  const runPaths = [];
  const eventPaths = [];
  for (const file of meta.files) {
    if (!validIdentity(file) || seen.has(file.path)) return "invalid";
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

// Validates a single shard body ({ meta: { v: 4, files }, runs, events, checksum }).
export function checkShard(body, digest) {
  return checkProjection(body, digest);
}

// The optional per-shard index of a manifest entry (docs/design.md 10.12.2): what the hot projection needs to choose the
// shards to read. A reader that does not know it ignores it; an entry without it reads as "not indexed".
const scalar = (v) => typeof v === "string" || (typeof v === "number" && Number.isFinite(v));
const scalars = (list) => Array.isArray(list) && list.every(scalar);
const validLink = (l) => object(l) && typeof l.path === "string" && (RUN_PATH.test(l.path) || RUN_ARCHIVE_PATH.test(l.path) || EVENT_PATH.test(l.path)) && scalar(l.pr) && scalar(l.issue);
const validSupervisor = (s) => object(s) && Object.entries(s).every(([kind, row]) => (kind === "agent" || kind === "mode") &&
  object(row) && Number.isFinite(row.t) && typeof row.digest === "string" && HEX.test(row.digest));
const validIndex = (ix) => object(ix) && scalars(ix.issues) && scalars(ix.prs) && scalars(ix.runs) && scalars(ix.open) &&
  (ix.latest === null || Number.isFinite(ix.latest)) && Array.isArray(ix.links) && ix.links.every(validLink) && validSupervisor(ix.supervisor);

// "valid", "newer", "old" or "invalid" for a parsed v3 manifest (`line/activity.json`).
export function checkManifest(manifest, digest) {
  const { meta, checksum } = manifest ?? {};
  if (Number.isInteger(meta?.v) && meta.v > PROJECTION_VERSION) return "newer";
  if (Number.isInteger(meta?.v) && meta.v >= 1 && meta.v < PROJECTION_VERSION) return "old";
  if (meta?.v !== PROJECTION_VERSION || !Array.isArray(meta.shards) || typeof checksum !== "string" || !HEX.test(checksum)) return "invalid";
  const seenKeys = new Set();
  const seenPaths = new Set();
  for (const entry of meta.shards) {
    if (!object(entry) || typeof entry.key !== "string" || !SHARD_KEY.test(entry.key) || seenKeys.has(entry.key) ||
        typeof entry.checksum !== "string" || !HEX.test(entry.checksum) ||
        entry.name !== `${entry.key}.${entry.checksum}.json` ||
        !Array.isArray(entry.files) || entry.files.length === 0 ||
        (Object.hasOwn(entry, "index") && !validIndex(entry.index))) return "invalid";
    for (const file of entry.files) {
      if (!validIdentity(file) || seenPaths.has(file.path) || shardKeyOf(file.path) !== entry.key) return "invalid";
      seenPaths.add(file.path);
    }
    seenKeys.add(entry.key);
  }
  if (digest(JSON.stringify({ meta })) !== checksum) return "invalid";
  return "valid";
}

// Parses and checks `manifestText` only. Returns `{ status: "valid", manifest }` or `{ status: "invalid" | "newer" | "old" }`.
export function loadManifest(manifestText, digest) {
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    return { status: "invalid" };
  }
  const status = checkManifest(manifest, digest);
  return status === "valid" ? { status, manifest } : { status };
}

// The parsed body of one shard from its text, or null when the text does not match its manifest entry: the digest of the
// text, the body checks and the file list. With `verify: false` the body checks are left out: the digest of the text, which
// the entry checks and the name carries, already says that the text is the one the writer made. The writer reads the shards
// of its own manifest that way; a reader of another process verifies.
export function parseShard(raw, entry, digest, { verify = true } = {}) {
  if (typeof raw !== "string" || digest(raw) !== entry.checksum) return null;
  let shard;
  try {
    shard = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!object(shard) || !object(shard.meta) || !Array.isArray(shard.meta.files) || !Array.isArray(shard.runs) || !Array.isArray(shard.events)) return null;
  if (verify && checkShard(shard, digest) !== "valid") return null;
  return sameIdentities(shard.meta.files, entry.files) ? shard : null;
}

// Pure loader for a v3 sharded projection: parses `manifestText`, checks the manifest, reads each referenced shard via
// `readShard(name)`, checks each shard's digest, body and file list, and assembles the v2-shaped cache in inventory order.
// Returns `{ status: "valid", cache, manifest }`, or `{ status: "invalid" | "newer" | "old" | "missing-shard" }`.
export function loadProjection(manifestText, readShard, digest) {
  const loaded = loadManifest(manifestText, digest);
  if (loaded.status !== "valid") return loaded;
  const { manifest } = loaded;
  const files = [];
  const runs = [];
  const events = [];
  for (const entry of manifest.meta.shards) {
    const raw = readShard(entry.name);
    if (raw === null || raw === undefined) return { status: "missing-shard" };
    const shard = parseShard(raw, entry, digest);
    if (shard === null) return { status: "invalid" };
    files.push(...shard.meta.files);
    runs.push(...shard.runs);
    events.push(...shard.events);
  }
  files.sort(groupOrder);
  runs.sort(groupOrder);
  events.sort(groupOrder);
  return { status: "valid", cache: { meta: { v: PROJECTION_VERSION, files }, runs, events }, manifest };
}
