import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EVENTS, eventDayFiles, eventLines, LEGACY_EVENTS } from "../store.mjs";
import { withActivityLock } from "./activity-lock.mjs";
import { checkProjection, EVENT_KEYS as eventKeys, HOLD_KEYS as holdKeys, PROJECTION_VERSION as VERSION, projectionSource, RUN_ARCHIVE_PATH as runArchivePath, RUN_KEYS as runKeys, RUN_PATH as runPath } from "../../../../shared/line-history.mjs";
import { runsStore } from "./files.mjs";
import { assertStateVersion, STATE_VERSION } from "./version.mjs";

const FILE = "activity.json";
const TEMP = /^activity\..+\.tmp$/;
const identityKeys = ["dev", "ino", "size", "mtimeNs", "ctimeNs"];
const digest = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const pick = (value, keys) => Object.fromEntries(keys.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]]));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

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
  // The same check the board server applies (shared/line-history.mjs).
  const status = checkProjection(cache, digest);
  return status === "valid" ? { status, cache } : { status };
}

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
  // The same builder the board server uses (shared/line-history.mjs).
  return projectionSource(cache);
}

function compactRunRecord(record) {
  if (!object(record)) return null;
  const row = pick(record, runKeys);
  if (object(record.backend)) row.backend = pick(record.backend, ["agentId"]);
  if (object(record.result)) {
    row.result = pick(record.result, ["status", "head"]);
    if (Array.isArray(record.result.findings)) row.result.findings = record.result.findings.length;
  }
  return row;
}

function compactRun(text) {
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return null;
  }
  return compactRunRecord(record);
}

function compactArchive(text) {
  let archive;
  try {
    archive = JSON.parse(text);
  } catch {
    return [];
  }
  if (!object(archive) || archive.v !== 1 || !object(archive.runs)) return [];
  return Object.values(archive.runs).map(compactRunRecord).filter(Boolean);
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
    const isArchive = runArchivePath.test(rel);
    const isRun = isArchive || runPath.test(rel);
    let group = groups.get(rel);
    if (!group || !same(identities.get(rel), file)) {
      const text = sampleSource(() => fs.readFileSync(path.join(dir, rel), "utf8"));
      if (text === undefined) return "changed";
      group = isArchive ? { path: rel, rows: compactArchive(text) } : isRun ? { path: rel, row: compactRun(text) } : { path: rel, rows: compactEvents(text) };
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
