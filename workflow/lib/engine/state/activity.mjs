import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { syncDir } from "../../fs-sync.mjs";
import { EVENTS, eventDayFiles, eventLines, LEGACY_EVENTS, SNAPSHOT } from "../store.mjs";
import { withActivityLock } from "./activity-lock.mjs";
import { EVENT_KEYS as eventKeys, groupOrder, HOLD_KEYS as holdKeys, loadProjection, PROJECTION_VERSION as VERSION, projectionSource, RUN_ARCHIVE_PATH as runArchivePath, RUN_KEYS as runKeys, RUN_PATH as runPath, shardKeyOf } from "../../../../shared/line-history.mjs";
import { runsStore } from "./files.mjs";
import { assertStateVersion, STATE_VERSION } from "./version.mjs";

const FILE = "activity.json";
// The hot projection (docs/design.md 10.12.2): a self-contained v3 body with only the rows the live line reads.
const HOT = "hot.json";
const SHARDS = "shards";
const TEMP = /^(?:activity|hot)\..+\.tmp$/;
const SHARD_TEMP = /\.tmp$/;
const DAY_MS = 24 * 60 * 60 * 1000;
// The run states after which a run does nothing more (workflow/lib/engine/runs.mjs RUN_STATES).
const FINAL = ["recorded", "failed", "lost", "no_report", "cancelled"];
const SUPERVISOR_KIND = Object.assign(Object.create(null), { "supervisor.created": "agent", "supervisor.off": "agent", "supervisor.mode": "mode" });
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

// Reads the v3 manifest (`line/activity.json`) and its shards (`line/shards/*.json`) via the shared loader.
// A newer format is detected before any v3 field is read; a v2 file reads as "old".
export function readActivity(dir) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(dir, "line", FILE), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { status: "invalid" };
    throw error;
  }
  const shardsDir = path.join(dir, "line", SHARDS);
  const readShard = (name) => {
    try {
      return fs.readFileSync(path.join(shardsDir, name), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };
  // The same loader the board server applies (shared/line-history.mjs).
  const loaded = loadProjection(raw, readShard, digest);
  return loaded.status === "valid" ? { status: "valid", cache: loaded.cache, manifest: loaded.manifest } : { status: loaded.status };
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

function syncPublication(dir, line) {
  syncDir(line, { strict: true });
  syncDir(dir, { strict: true });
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

// The body of the hot projection (`line/hot.json`): the full body with only the rows the live line at `now` reads. The
// format, the meta and every group stay; a dropped single-run group has `row: null`. It keeps:
// - every event row of the last day (from `now` minus 24 hours);
// - every run that was active in the last day or is not final, and every event row of such a run;
// - every run and event row of a hot issue: an issue the snapshot lists as open, or one with a kept run or an event of the
//   last day. A PR maps to its issue through the run records and the `merged` events, as the fold does (shared/line-history.mjs);
// - the newest supervisor start or stop and the newest supervisor mode, which the line's supervisor reads.
// Without a snapshot of the open issues it keeps every row: an open issue with old work must stay on the live line.
export function hotBody(body, snapshot, now) {
  if (!Array.isArray(snapshot?.issues)) return body;
  const since = now - DAY_MS;
  const recent = (t) => typeof t === "string" && Date.parse(t) >= since;
  const records = body.runs.flatMap((group) => (Array.isArray(group.rows) ? group.rows : [group.row])).filter((r) => object(r) && r.run);
  const rows = body.events.flatMap((group) => group.rows);
  const { runIssue, eventIssue } = issueLinks(records, rows);
  const runs = new Set(records.filter((r) => (typeof r.state === "string" && !FINAL.includes(r.state)) || Object.values(r.times ?? {}).some(recent)).map((r) => r.run));
  for (const { event: e } of rows) if (e.run && recent(e.at)) runs.add(e.run);
  const issues = new Set(snapshot.issues.map((i) => i?.number).filter(Number.isInteger));
  const hot = [...records.filter((r) => runs.has(r.run)).map(runIssue), ...rows.filter((row) => recent(row.event.at)).map((row) => eventIssue(row.event))];
  for (const issue of hot) if (issue != null) issues.add(issue);
  for (const r of records) if (issues.has(runIssue(r))) runs.add(r.run);
  const supervisor = newestSupervisor(rows, now);
  const keep = ({ digest: id, event: e }) => recent(e.at) || runs.has(e.run) || issues.has(eventIssue(e)) || supervisor.has(id);
  const kept = (r) => object(r) && runs.has(r.run);
  return {
    meta: body.meta,
    runs: body.runs.map((group) => (Array.isArray(group.rows) ? { path: group.path, rows: group.rows.filter(kept) } : { path: group.path, row: kept(group.row) ? group.row : null })),
    events: body.events.map((group) => ({ path: group.path, rows: group.rows.filter(keep) })),
  };
}

// The issue of a run record and of an event row. A PR maps to its issue through the run records and the `merged` events.
function issueLinks(records, rows) {
  const issueOfPr = new Map();
  for (const r of records) if (r.ref?.issue && r.ref?.pr) issueOfPr.set(r.ref.pr, r.ref.issue);
  for (const { event: e } of rows) if (e.kind === "merged" && e.issue && e.pr) issueOfPr.set(e.pr, e.issue);
  return {
    runIssue: (r) => r.ref?.issue ?? issueOfPr.get(r.ref?.pr) ?? null,
    eventIssue: (e) => e.issue ?? e.ref?.issue ?? e.entry?.issue ?? issueOfPr.get(e.pr ?? e.ref?.pr ?? e.entry?.pr) ?? null,
  };
}

// The digests of the newest supervisor start or stop and of the newest supervisor mode at or before `now`, by time:
// the rows the fold reads for the supervisor of the line.
function newestSupervisor(rows, now) {
  const newest = new Map();
  for (const { digest: id, event: e } of rows) {
    const kind = SUPERVISOR_KIND[e.kind];
    const t = Date.parse(e.at);
    if (!kind || !(t <= now)) continue;
    if (!newest.has(kind) || t >= newest.get(kind).t) newest.set(kind, { t, id });
  }
  return new Set([...newest.values()].map((x) => x.id));
}

function readSnapshot(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, SNAPSHOT), "utf8"));
  } catch {
    // A missing or unreadable snapshot: the hot projection keeps every row.
    return null;
  }
}

// Writes `text` as line/<name> atomically: a temp file, fsync, rename, then the directory syncs. `ready()` runs after the
// fsync; when it returns false nothing is published. Returns whether it published.
function publish(dir, line, name, text, ready = () => true) {
  const tmp = path.join(line, `${name.replace(/\.json$/, "")}.${randomUUID()}.tmp`);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (!ready()) return false;
    fs.renameSync(tmp, path.join(line, name));
    syncPublication(dir, line);
    return true;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function hasValidShard(file, expectedHash) {
  try {
    return digest(fs.readFileSync(file, "utf8")) === expectedHash;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function writeShard(shardsDir, key, name, text) {
  const tmp = path.join(shardsDir, `${key}.${randomUUID()}.tmp`);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, path.join(shardsDir, name));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function cleanupTemps(line, shardsDir) {
  for (const name of fs.readdirSync(line)) {
    if (TEMP.test(name)) fs.rmSync(path.join(line, name), { force: true });
  }
  if (fs.existsSync(shardsDir)) {
    for (const name of fs.readdirSync(shardsDir)) {
      if (SHARD_TEMP.test(name)) fs.rmSync(path.join(shardsDir, name), { force: true });
    }
  }
}

function removeUnreferencedShards(shardsDir, keep) {
  if (!fs.existsSync(shardsDir)) return;
  for (const name of fs.readdirSync(shardsDir)) {
    if (!keep.has(name)) fs.rmSync(path.join(shardsDir, name), { force: true });
  }
}

// Publishes the hot projection of `body` (a full body without its checksum) when its text differs from line/hot.json,
// so a tick that changes nothing for the live line leaves the file and its identity as they are.
function reconcileHot(dir, line, body, now) {
  const hot = hotBody(body, readSnapshot(dir), now);
  const text = JSON.stringify({ ...hot, checksum: digest(JSON.stringify(hot)) });
  let current = null;
  try {
    current = fs.readFileSync(path.join(line, HOT), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (current !== text) publish(dir, line, HOT, text);
}

// Caller holds the writer lock. No source locks may be held while sampling the inventory.
// Publication order: write new shards (temp, fsync, rename) and sync line/shards/; replace manifest (temp, fsync, inventory
// check, rename); sync line/ and the state directory; remove unreferenced shards and stale temp files.
// The hot projection follows the full one: it is published after it, from the same body, also when the full one is unchanged.
export function reconcileActivity(dir, line, { rebuild = false, now = Date.now() } = {}) {
  const shardsDir = path.join(line, SHARDS);
  cleanupTemps(line, shardsDir);
  const prior = readActivity(dir);
  if (prior.status === "newer") return "newer";
  const old = rebuild || prior.status !== "valid" ? null : prior.cache;
  const oldShards = rebuild || prior.status !== "valid" ? new Map() : new Map(prior.manifest.meta.shards.map((s) => [s.key, s]));
  const inventory = () => sampleSource(() => activityInventory(dir));
  const files = inventory();
  if (files === undefined) return "changed";
  if (files === null) return "unsupported";
  if (old && same(old.meta.files, files)) {
    // The previous writer may have exited after rename, before the directory syncs or unreferenced shard removal.
    if (fs.existsSync(shardsDir)) syncDir(shardsDir, { strict: true });
    syncPublication(dir, line);
    removeUnreferencedShards(shardsDir, new Set(prior.manifest.meta.shards.map((s) => s.name)));
    // The day moves and issues close between ticks, so the hot projection is checked again.
    reconcileHot(dir, line, { meta: old.meta, runs: old.runs, events: old.events }, now);
    return "unchanged";
  }
  const byKey = new Map();
  for (const file of files) {
    const key = shardKeyOf(file.path);
    if (!key) return "unsupported";
    const list = byKey.get(key);
    if (list) list.push(file);
    else byKey.set(key, [file]);
  }
  const identities = new Map(old?.meta.files.map((file) => [file.path, file]));
  const groups = new Map([...(old?.runs ?? []), ...(old?.events ?? [])].map((group) => [group.path, group]));
  const manifestEntries = [];
  const newShards = [];
  const runs = [];
  const events = [];
  for (const key of [...byKey.keys()].sort()) {
    const shardFiles = byKey.get(key);
    const prev = oldShards.get(key);
    if (prev && same(prev.files, shardFiles)) {
      manifestEntries.push(prev);
      for (const file of shardFiles) {
        const group = groups.get(file.path);
        const isRun = runArchivePath.test(file.path) || runPath.test(file.path);
        (isRun ? runs : events).push(group);
      }
      continue;
    }
    const shardRuns = [];
    const shardEvents = [];
    for (const file of shardFiles) {
      const rel = file.path;
      const isArchive = runArchivePath.test(rel);
      const isRun = isArchive || runPath.test(rel);
      let group = groups.get(rel);
      if (!group || !same(identities.get(rel), file)) {
        const text = sampleSource(() => fs.readFileSync(path.join(dir, rel), "utf8"));
        if (text === undefined) return "changed";
        group = isArchive ? { path: rel, rows: compactArchive(text) } : isRun ? { path: rel, row: compactRun(text) } : { path: rel, rows: compactEvents(text) };
      }
      (isRun ? shardRuns : shardEvents).push(group);
      (isRun ? runs : events).push(group);
    }
    const shardBody = { meta: { v: VERSION, files: shardFiles }, runs: shardRuns, events: shardEvents };
    const shardChecksum = digest(JSON.stringify(shardBody));
    const shardText = JSON.stringify({ ...shardBody, checksum: shardChecksum });
    const textHash = digest(shardText);
    const name = `${key}.${textHash}.json`;
    newShards.push({ key, name, checksum: textHash, text: shardText });
    manifestEntries.push({ key, files: shardFiles, name, checksum: textHash });
  }
  const createdShardsDir = Boolean(fs.mkdirSync(shardsDir, { recursive: true }));
  for (const shard of newShards) {
    const target = path.join(shardsDir, shard.name);
    if (rebuild || prior.status !== "valid" || !hasValidShard(target, shard.checksum)) {
      writeShard(shardsDir, shard.key, shard.name, shard.text);
    }
  }
  syncDir(shardsDir, { strict: true });
  if (createdShardsDir) syncDir(line, { strict: true });
  const manifestMeta = { v: VERSION, shards: manifestEntries };
  const manifestText = JSON.stringify({ meta: manifestMeta, checksum: digest(JSON.stringify({ meta: manifestMeta })) });
  if (!publish(dir, line, FILE, manifestText, () => same(files, inventory()))) return "changed";
  removeUnreferencedShards(shardsDir, new Set(manifestEntries.map((s) => s.name)));
  runs.sort(groupOrder);
  events.sort(groupOrder);
  const body = { meta: { v: VERSION, files }, runs, events };
  reconcileHot(dir, line, body, now);
  return "published";
}

export function updateActivity(dir, { rebuild = false, maxVersion = STATE_VERSION, now = Date.now() } = {}) {
  assertStateVersion(dir, { maxVersion });
  return withActivityLock(dir, (line) => reconcileActivity(dir, line, { rebuild, now }));
}
