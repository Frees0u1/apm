import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EVENTS, eventDayFiles, eventLines, LEGACY_EVENTS } from "../store.mjs";
import { withActivityLock } from "./activity-lock.mjs";
import { runDay } from "./common.mjs";
import { runsStore } from "./files.mjs";
import { assertStateVersion, STATE_VERSION } from "./version.mjs";

const VERSION = 1;
const FILE = "activity.json";
const TEMP = /^activity\..+\.tmp$/;
const identityKeys = ["dev", "ino", "size", "mtimeNs", "ctimeNs"];
const digest = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const pick = (value, keys) => Object.fromEntries(keys.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]]));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const runKeys = ["v", "run", "role", "phase", "profile", "ref", "provider", "model", "attempt", "state", "times", "note", "backend", "result"];
const eventKeys = [
  "at", "kind", "type", "run", "from", "to", "note", "issue", "pr", "title", "pool", "requeued",
  "decision", "again", "request", "subject", "answer", "resolution", "by", "waitMs", "entry",
  "id", "head", "ref", "eventKind", "reason", "role", "for", "file", "provider", "mode", "failure", "agentId",
];
const holdKeys = ["kind", "id", "issue", "pr", "by", "paused", "reason"];
const runPath = /^runs\/(?:(?:\d{4}-\d{2}-\d{2}|_migrating)\/)?[^/]+\.json$/;
const eventPath = /^(?:events\/\d{4}-\d{2}-\d{2}|events(?:\.1)?)\.jsonl$/;
const hex = /^[0-9a-f]{64}$/;
const decimal = /^-?(?:0|[1-9]\d*)$/;

function identity(rel, stat, device) {
  if (!stat.isFile() || stat.dev !== device || !stat.ino || !stat.ctimeNs) return null;
  return { path: rel, ...Object.fromEntries(identityKeys.map((key) => [key, String(stat[key])])) };
}

// The order within each kind matches the source fold. Keep empty files in the watermark.
// Return null if the filesystem does not supply a usable identity for every source file.
export function activityInventory(dir) {
  const device = fs.statSync(dir, { bigint: true }).dev;
  const runs = runsStore(dir).peekPaths({ strict: true }).map((file) => path.relative(dir, file).split(path.sep).join("/"));
  const days = eventDayFiles(dir, null, { strict: true }).map((name) => `${EVENTS}/${name}`);
  const files = [...runs, ...days].map((rel) => identity(rel, fs.statSync(path.join(dir, rel), { bigint: true }), device));
  for (const rel of LEGACY_EVENTS) {
    const stat = fs.statSync(path.join(dir, rel), { bigint: true, throwIfNoEntry: false });
    if (stat) files.push(identity(rel, stat, device));
  }
  return files.includes(null) ? null : files;
}

const fits = (row, keys) => object(row) && Object.keys(row).every((key) => keys.includes(key));
const validRun = (row) => row === null || (fits(row, runKeys) &&
  (!object(row.result) || (fits(row.result, ["status", "head", "findings"]) &&
    (!Object.hasOwn(row.result, "findings") ||
      (Number.isSafeInteger(row.result.findings) && row.result.findings >= 0 && row.result.findings <= 0xffffffff)))));
const validEvent = (row) => object(row) && typeof row.digest === "string" && hex.test(row.digest) &&
  fits(row.event, eventKeys) && (!Object.hasOwn(row.event, "entry") || fits(row.event.entry, holdKeys));

function validGroups(groups, paths, valid) {
  return Array.isArray(groups) && groups.length === paths.length &&
    groups.every((group, index) => object(group) && group.path === paths[index] && valid(group));
}

// A newer cache has its own format. Detect its version before validating any v1 fields.
export function readActivity(dir) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(dir, "line", FILE), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { status: "invalid" };
    throw error;
  }
  let cache;
  try {
    cache = JSON.parse(raw);
  } catch {
    return { status: "invalid" };
  }
  const { meta, runs, events, checksum } = cache ?? {};
  if (Number.isInteger(meta?.v) && meta.v > VERSION) return { status: "newer" };
  const invalid = { status: "invalid" };
  if (meta?.v !== VERSION || !Array.isArray(meta.files) || typeof checksum !== "string") return invalid;
  const seen = new Set();
  const runPaths = [];
  const eventPaths = [];
  for (const file of meta.files) {
    if (!object(file) || typeof file.path !== "string" || seen.has(file.path) ||
        !identityKeys.every((key) => typeof file[key] === "string" && decimal.test(file[key])) ||
        file.ino === "0" || file.ctimeNs === "0" || file.size.startsWith("-")) return invalid;
    if (runPath.test(file.path) && file.path !== "runs/active.json") runPaths.push(file.path);
    else if (eventPath.test(file.path)) eventPaths.push(file.path);
    else return invalid;
    seen.add(file.path);
  }
  if (!validGroups(runs, runPaths, (group) => validRun(group.row)) ||
      !validGroups(events, eventPaths, (group) => Array.isArray(group.rows) && group.rows.every(validEvent)) ||
      digest(JSON.stringify({ meta, runs, events })) !== checksum) return invalid;
  return { status: "valid", cache };
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

// The read-only source for the line history: the same events, runs and range as the source fold, from a projection that
// both source inventories (before and after the read) confirm. Returns null in every other case (no file, invalid, newer,
// unsupported inventory, a source change, a listing error); the caller then folds the source. It writes nothing.
export function activitySource(dir) {
  let cache;
  try {
    const before = activityInventory(dir);
    if (before === null) return null;
    const read = readActivity(dir);
    if (read.status !== "valid" || !same(read.cache.meta.files, before)) return null;
    if (!same(read.cache.meta.files, activityInventory(dir))) return null;
    cache = read.cache;
  } catch {
    return null;
  }
  const dayOf = (rel) => rel.slice("events/".length, "events/".length + 10);
  const events = ({ since = null, run = null, kind = null } = {}) => {
    const from = since == null ? null : typeof since === "number" ? since : Date.parse(since);
    const first = from == null || !Number.isFinite(from) ? null : new Date(from).toISOString().slice(0, 10);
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
    for (const { row } of cache.runs) {
      if (!row) continue;
      const old = by.get(row.run);
      if (!old || String(row.times?.updated ?? "") > String(old.times?.updated ?? "")) by.set(row.run, row);
    }
    return [...by.values()];
  };
  const runs = () => records().filter((r) => r.v === 2 && r.run).map((r) => {
    if (!object(r.result) || !Object.hasOwn(r.result, "findings")) return r;
    return { ...r, result: { ...r.result, findings: Array.from({ length: r.result.findings }) } };
  });
  const range = () => {
    const days = [
      ...cache.events.filter((g) => g.path.startsWith("events/")).map((g) => dayOf(g.path)),
      ...records().map(runDay),
    ].filter((d) => DAY.test(d ?? "")).sort();
    return { from: days[0] ?? null, to: new Date().toISOString().slice(0, 10) };
  };
  return { events, runs, range };
}

function compactRun(text) {
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return null;
  }
  if (!object(record)) return null;
  const row = pick(record, runKeys);
  if (object(record.backend)) row.backend = pick(record.backend, ["agentId"]);
  if (object(record.result)) {
    row.result = pick(record.result, ["status", "head"]);
    if (Array.isArray(record.result.findings)) row.result.findings = record.result.findings.length;
  }
  return row;
}

function compactEvents(text) {
  const rows = [];
  for (const [line, original] of eventLines(text)) {
    if (!object(original)) continue;
    const event = pick(original, eventKeys);
    if (original.entry?.kind === "hold") event.entry = pick(original.entry, holdKeys);
    else delete event.entry;
    rows.push({ digest: digest(line), event });
  }
  return rows;
}

function syncDir(dir) {
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function syncPublication(dir, line) {
  syncDir(line);
  syncDir(dir);
}

function sampleSource(read) {
  try {
    return read();
  } catch (error) {
    // A source writer can rename or remove a file between listing, stat and read.
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

// Caller holds the writer lock. No source locks may be held while sampling the inventory.
export function reconcileActivity(dir, line, { rebuild = false } = {}) {
  for (const name of fs.readdirSync(line)) {
    if (TEMP.test(name)) fs.rmSync(path.join(line, name), { force: true });
  }
  const prior = readActivity(dir);
  if (prior.status === "newer") return "newer";
  const old = rebuild ? null : prior.cache;
  const inventory = () => sampleSource(() => activityInventory(dir));
  const files = inventory();
  if (files === undefined) return "changed";
  if (files === null) return "unsupported";
  if (old && same(old.meta.files, files)) {
    // The previous writer may have exited after rename, before the directory syncs.
    syncPublication(dir, line);
    return "unchanged";
  }
  const identities = new Map(old?.meta.files.map((file) => [file.path, file]));
  const groups = new Map([...(old?.runs ?? []), ...(old?.events ?? [])].map((group) => [group.path, group]));
  const runs = [];
  const events = [];
  for (const file of files) {
    const rel = file.path;
    const isRun = runPath.test(rel);
    let group = groups.get(rel);
    if (!group || !same(identities.get(rel), file)) {
      const text = sampleSource(() => fs.readFileSync(path.join(dir, rel), "utf8"));
      if (text === undefined) return "changed";
      group = isRun ? { path: rel, row: compactRun(text) } : { path: rel, rows: compactEvents(text) };
    }
    (isRun ? runs : events).push(group);
  }
  const body = { meta: { v: VERSION, files }, runs, events };
  const checksum = digest(JSON.stringify(body));
  const tmp = path.join(line, `activity.${randomUUID()}.tmp`);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify({ ...body, checksum }));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (!same(files, inventory())) return "changed";
    fs.renameSync(tmp, path.join(line, FILE));
    syncPublication(dir, line);
    return "published";
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function updateActivity(dir, { rebuild = false, maxVersion = STATE_VERSION } = {}) {
  assertStateVersion(dir, { maxVersion });
  return withActivityLock(dir, (line) => reconcileActivity(dir, line, { rebuild }));
}
