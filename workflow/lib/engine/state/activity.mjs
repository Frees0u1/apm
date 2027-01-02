import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { syncDir } from "../../fs-sync.mjs";
import { EVENTS, eventDayFiles, eventLines, LEGACY_EVENTS, SNAPSHOT } from "../store.mjs";
import { withActivityLock } from "./activity-lock.mjs";
import { EVENT_KEYS as eventKeys, groupOrder, HOLD_KEYS as holdKeys, loadManifest, loadProjection, parseShard, PROJECTION_VERSION as VERSION, projectionSource, RUN_ARCHIVE_PATH as runArchivePath, RUN_KEYS as runKeys, RUN_PATH as runPath, shardKeyOf } from "../../../../shared/line-history.mjs";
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

function fileIdentity(file) {
  let stat;
  try {
    stat = fs.statSync(file, { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || !stat.ino || !stat.ctimeNs) return null;
  return identityKeys.map((key) => String(stat[key])).join(":");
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

// Reads and checks the manifest only, not its shards: `{ status: "valid", manifest }` or `{ status }` as `readActivity`.
function readManifest(dir) {
  try {
    return loadManifest(fs.readFileSync(path.join(dir, "line", FILE), "utf8"), digest);
  } catch (error) {
    if (error.code === "ENOENT") return { status: "invalid" };
    throw error;
  }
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
  if (Object.hasOwn(row, "blocking") && !(Number.isSafeInteger(row.blocking) && row.blocking >= 0)) delete row.blocking;
  delete row.outcomes; // a raw `outcomes` key on the record is not the projected counts
  if (Array.isArray(record.findingOutcomes)) {
    // Counts only: no reason, id or resolvedByRun text. Other statuses are not counted.
    row.outcomes = { fixed: 0, rejected: 0, open: 0 };
    for (const o of record.findingOutcomes) if (object(o) && Object.hasOwn(row.outcomes, o.status)) row.outcomes[o.status]++;
  }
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
// This is the reference: `hotFromIndex` selects the same rows without reading every shard.
export function hotBody(body, snapshot, now) {
  if (!Array.isArray(snapshot?.issues)) return body;
  const records = body.runs.flatMap((group) => (Array.isArray(group.rows) ? group.rows : [group.row])).filter((r) => object(r) && r.run);
  const rows = body.events.flatMap((group) => group.rows);
  const issueOfPr = new Map();
  for (const r of records) if (r.ref?.issue && r.ref?.pr) issueOfPr.set(r.ref.pr, r.ref.issue);
  for (const { event: e } of rows) if (e.kind === "merged" && e.issue && e.pr) issueOfPr.set(e.pr, e.issue);
  const { keepRun, keepRow } = hotRules({ records, rows, issueOfPr }, snapshot, now);
  return {
    meta: body.meta,
    runs: body.runs.map((group) => (Array.isArray(group.rows) ? { path: group.path, rows: group.rows.filter(keepRun) } : { path: group.path, row: keepRun(group.row) ? group.row : null })),
    events: body.events.map((group) => ({ path: group.path, rows: group.rows.filter(keepRow) })),
  };
}

// The hot sets over `records` and event `rows` and the two row filters. `issueOfPr` maps a PR to its issue through the run
// records and the `merged` events. The sets are exact when the rows hold every row that the filters keep.
function hotRules({ records, rows, issueOfPr }, snapshot, now, supervisorOf = () => newestSupervisor(rows, now)) {
  const since = now - DAY_MS;
  const recent = (t) => typeof t === "string" && Date.parse(t) >= since;
  const runIssue = (r) => r.ref?.issue ?? issueOfPr.get(r.ref?.pr) ?? null;
  const eventIssue = (e) => e.issue ?? e.ref?.issue ?? e.entry?.issue ?? issueOfPr.get(e.pr ?? e.ref?.pr ?? e.entry?.pr) ?? null;
  const runs = new Set(records.filter((r) => (typeof r.state === "string" && !FINAL.includes(r.state)) || Object.values(r.times ?? {}).some(recent)).map((r) => r.run));
  for (const { event: e } of rows) if (e.run && recent(e.at)) runs.add(e.run);
  const issues = new Set(snapshot.issues.map((i) => i?.number).filter(Number.isInteger));
  const hot = [...records.filter((r) => runs.has(r.run)).map(runIssue), ...rows.filter((row) => recent(row.event.at)).map((row) => eventIssue(row.event))];
  for (const issue of hot) if (issue != null) issues.add(issue);
  for (const r of records) if (issues.has(runIssue(r))) runs.add(r.run);
  // The supervisor rows are needed only by the row filter, so the sets alone do not scan the rows for them.
  let supervisor = null;
  const supervisorIds = () => (supervisor ??= supervisorOf());
  return {
    runs,
    issues,
    runIssue,
    eventIssue,
    keepRun: (r) => object(r) && runs.has(r.run),
    keepRow: ({ digest: id, event: e }) => recent(e.at) || runs.has(e.run) || issues.has(eventIssue(e)) || supervisorIds().has(id),
  };
}

const scalar = (v) => typeof v === "string" || (typeof v === "number" && Number.isFinite(v));

// The index of one shard body (docs/design.md 10.12.2): what `hotFromIndex` needs to choose the shards to read. Each list
// is a superset of what the hot rules look up. A value that is not a number or a string is not indexed.
// - issues, prs: the issues a row names directly, and the PR that a row without an issue maps through;
// - runs, open: the run ids of the records and events, and the ids of records that are not final;
// - latest: the newest event time or run time (ms), or null;
// - links: the PR to issue pairs, with the group path, in fold order;
// - supervisor: the newest supervisor start or stop (`agent`) and the newest mode row (`mode`), as `{ t, digest }`.
function shardIndex(shard) {
  const ix = { issues: new Set(), prs: new Set(), runs: new Set(), open: new Set(), links: [], supervisor: {}, latest: null };
  for (const group of shard.runs) {
    for (const r of Array.isArray(group.rows) ? group.rows : [group.row]) if (object(r) && r.run) indexRun(ix, group.path, r);
  }
  for (const group of shard.events) {
    for (const row of group.rows) indexEvent(ix, group.path, row);
  }
  const list = (set) => [...set];
  return { issues: list(ix.issues), prs: list(ix.prs), runs: list(ix.runs), open: list(ix.open), latest: ix.latest, links: ix.links, supervisor: ix.supervisor };
}

const addScalar = (set, v) => {
  if (scalar(v)) set.add(v);
};
const addTime = (ix, t) => {
  const ms = typeof t === "string" ? Date.parse(t) : NaN;
  if (Number.isFinite(ms) && (ix.latest === null || ms > ix.latest)) ix.latest = ms;
};
const addLink = (ix, path, pr, issue) => {
  if (pr && issue && scalar(pr) && scalar(issue)) ix.links.push({ path, pr, issue });
};

function indexRun(ix, path, r) {
  addScalar(ix.runs, r.run);
  if (typeof r.state === "string" && !FINAL.includes(r.state)) addScalar(ix.open, r.run);
  for (const t of Object.values(r.times ?? {})) addTime(ix, t);
  addScalar(ix.issues, r.ref?.issue);
  addScalar(ix.prs, r.ref?.pr);
  addLink(ix, path, r.ref?.pr, r.ref?.issue);
}

function indexEvent(ix, path, { digest: id, event: e }) {
  addTime(ix, e.at);
  if (e.run) addScalar(ix.runs, e.run);
  for (const issue of [e.issue, e.ref?.issue, e.entry?.issue]) addScalar(ix.issues, issue);
  addScalar(ix.prs, e.pr ?? e.ref?.pr ?? e.entry?.pr);
  if (e.kind === "merged") addLink(ix, path, e.pr, e.issue);
  const kind = SUPERVISOR_KIND[e.kind];
  const t = Date.parse(e.at);
  if (kind && Number.isFinite(t) && (!ix.supervisor[kind] || t >= ix.supervisor[kind].t)) ix.supervisor[kind] = { t, digest: id };
}

// The hot body (the same text as `hotBody` over the full body) from the manifest `entries` (all indexed) and `shard(entry)`,
// which returns a shard body or null. It reads the shards that can hold a kept row and no others: the shards with a row
// of the last day or a run that is not final, the shards of the newest supervisor rows, and then, until nothing is added,
// the shards that name a hot run, a hot issue, or a PR that maps to a hot issue. A group of a shard that it does not read
// is empty. `files` is the watermark. Returns null when a shard it needs cannot be read.
function hotFromIndex({ files, entries, shard }, snapshot, now) {
  const since = now - DAY_MS;
  const links = entries.flatMap((e) => e.index.links).sort(groupOrder);
  const issueOfPr = new Map(links.map((l) => [l.pr, l.issue]));
  const read = new Map();
  const load = (entry) => {
    if (read.has(entry.key)) return true;
    const body = shard(entry);
    if (!body) return false;
    read.set(entry.key, body);
    return true;
  };
  const newest = {};
  const future = entries.some((e) => Object.values(e.index.supervisor).some((s) => s.t > now));
  for (const entry of entries) {
    for (const [kind, s] of Object.entries(entry.index.supervisor)) if (!newest[kind] || s.t >= newest[kind].t) newest[kind] = { t: s.t, key: entry.key, digest: s.digest };
  }
  const supervisorKeys = new Set(Object.values(newest).map((s) => s.key));
  for (const entry of entries) {
    const ix = entry.index;
    const recent = ix.latest !== null && ix.latest >= since;
    // A supervisor row after `now` is skipped by the rule: the shards that hold any supervisor row decide.
    const supervisor = future ? Object.keys(ix.supervisor).length > 0 : supervisorKeys.has(entry.key);
    if ((recent || ix.open.length > 0 || supervisor) && !load(entry)) return null;
  }
  const rowsOf = () => {
    const bodies = entries.filter((e) => read.has(e.key)).map((e) => read.get(e.key));
    return {
      records: bodies.flatMap((b) => b.runs).flatMap((g) => (Array.isArray(g.rows) ? g.rows : [g.row])).filter((r) => object(r) && r.run),
      rows: bodies.flatMap((b) => b.events).flatMap((g) => g.rows),
    };
  };
  // Without a supervisor row after `now`, the newest rows are the ones the index names; otherwise the read rows decide.
  const supervisorOf = future ? undefined : () => new Set(Object.values(newest).map((s) => s.digest));
  let rules;
  let loaded;
  for (;;) {
    loaded = rowsOf();
    rules = hotRules({ ...loaded, issueOfPr }, snapshot, now, supervisorOf);
    const { runs, issues } = rules;
    const more = entries.filter((e) => !read.has(e.key) && (e.index.runs.some((r) => runs.has(r)) || e.index.issues.some((i) => issues.has(i)) ||
      e.index.prs.some((pr) => issues.has(issueOfPr.get(pr)))));
    if (more.length === 0) break;
    for (const entry of more) if (!load(entry)) return null;
  }
  const { keepRun, keepRow } = rules;
  const groups = new Map([...read.values()].flatMap((b) => [...b.runs, ...b.events]).map((g) => [g.path, g]));
  const isRun = (p) => runArchivePath.test(p) || runPath.test(p);
  const paths = files.map((f) => f.path);
  return {
    body: {
      meta: { v: VERSION, files },
      runs: paths.filter(isRun).map((p) => {
        const g = groups.get(p);
        if (runArchivePath.test(p)) return { path: p, rows: g ? g.rows.filter(keepRun) : [] };
        return { path: p, row: g && keepRun(g.row) ? g.row : null };
      }),
      events: paths.filter((p) => !isRun(p)).map((p) => ({ path: p, rows: (groups.get(p)?.rows ?? []).filter(keepRow) })),
    },
    until: hotUntil(loaded.records, loaded.rows, now),
  };
}

// First instant at which a time rule (rolling 24 h window or a future supervisor row) can change the hot body.
function hotUntil(records, rows, now) {
  const since = now - DAY_MS;
  let until = Infinity;
  const noteRecent = (t) => {
    const ms = typeof t === "string" ? Date.parse(t) : NaN;
    if (Number.isFinite(ms) && ms >= since) {
      const exp = ms + DAY_MS;
      if (exp < until) until = exp;
    }
  };
  for (const r of records) {
    for (const t of Object.values(r.times ?? {})) noteRecent(t);
  }
  for (const { event: e } of rows) {
    noteRecent(e.at);
    if (SUPERVISOR_KIND[e.kind]) {
      const ms = typeof e.at === "string" ? Date.parse(e.at) : NaN;
      if (Number.isFinite(ms) && ms > now && ms < until) until = ms;
    }
  }
  return until;
}

// The full body from every shard of the manifest entries, in the order of the fold. Null when a shard cannot be read.
function fullBody({ files, entries, shard }) {
  const bodies = entries.map((entry) => shard(entry));
  if (bodies.includes(null)) return null;
  return {
    meta: { v: VERSION, files },
    runs: bodies.flatMap((b) => b.runs).sort(groupOrder),
    events: bodies.flatMap((b) => b.events).sort(groupOrder),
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

// Reads shards for one reconcile: `memory` holds the bodies of the shards it just built, the others come from disk and are
// checked against their manifest entry. A missing or invalid shard reads as null.
function shardReader(shardsDir) {
  const memory = new Map();
  const disk = new Map();
  const read = (entry) => {
    if (memory.has(entry.key)) return memory.get(entry.key);
    if (!disk.has(entry.key)) {
      let raw = null;
      try {
        raw = fs.readFileSync(path.join(shardsDir, entry.name), "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      disk.set(entry.key, raw === null ? null : parseShard(raw, entry, digest, { verify: false }));
    }
    return disk.get(entry.key);
  };
  return { memory, read };
}

// The watermark of a manifest: the identities of the files of its shards, in the order of the full body.
const watermark = (entries) => entries.flatMap((entry) => entry.files).sort(groupOrder);

// Reads the sorted open-issue numbers from snapshot.json, caching by file identity so unchanged snapshots are not re-parsed.
function snapshotInfo(dir) {
  const file = path.join(dir, SNAPSHOT);
  const id = fileIdentity(file);
  if (id !== null) {
    const cached = snapshotMemo.get(dir);
    if (cached && cached.id === id) return cached;
  }
  const snapshot = readSnapshot(dir);
  const issues = Array.isArray(snapshot?.issues)
    ? [...new Set(snapshot.issues.map((i) => i?.number).filter(Number.isInteger))].sort((a, b) => a - b)
    : null;
  const info = { id, key: issues === null ? null : issues.join(","), issues };
  if (id !== null) snapshotMemo.set(dir, info);
  else snapshotMemo.delete(dir);
  return info;
}

function hotMemoHits(memo, manifestId, openKey, hotId, now) {
  return Boolean(
    memo &&
    manifestId !== null &&
    hotId !== null &&
    memo.manifestId === manifestId &&
    memo.openKey === openKey &&
    memo.hotId === hotId &&
    now >= memo.at &&
    now < memo.until,
  );
}

// Publishes the hot projection when its text differs from line/hot.json, so a tick that changes nothing for the live line
// leaves the file and its identity as they are. `view` is { files, entries, shard(entry) }: the watermark, the indexed
// manifest entries and their shard bodies. With the snapshot's open issues the hot body comes from the index (it reads
// only the shards that can hold a kept row); without it every row is kept, so it reads every shard. Skips recomputation
// when the manifest identity, open-issue key, and hot.json identity match the process-local memo and `now` is in
// `[memo.at, memo.until)`. When the memo misses and `current === text` for a hot.json identity this process has not synced
// yet (for example after an EIO during syncPublication or another writer's rename), it runs syncPublication before storing
// the memo unless `syncedDir` says the caller already synced line/ and dir on this tick. Returns false, and publishes
// nothing, when a shard cannot be read: the caller rebuilds.
function reconcileHot(dir, line, view, { now, manifestId, syncedDir }) {
  const { key: openKey, issues } = snapshotInfo(dir);
  const hotPath = path.join(line, HOT);
  const memo = hotMemo.get(dir);
  const hotId = fileIdentity(hotPath);
  if (hotMemoHits(memo, manifestId, openKey, hotId, now)) return true;
  let hot;
  let until = Infinity;
  if (issues !== null) {
    const built = hotFromIndex(view, { issues: issues.map((number) => ({ number })) }, now);
    if (!built) return false;
    ({ body: hot, until } = built);
  } else {
    const body = fullBody(view);
    hot = body && hotBody(body, null, now);
  }
  if (!hot) return false;
  const text = JSON.stringify({ ...hot, checksum: digest(JSON.stringify(hot)) });
  let current = null;
  try {
    current = fs.readFileSync(hotPath, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (current !== text) {
    publish(dir, line, HOT, text);
  } else if (!syncedDir && (!memo || memo.hotId !== hotId)) {
    syncPublication(dir, line);
  }
  const nextHotId = current !== text ? fileIdentity(hotPath) : hotId;
  if (manifestId !== null && nextHotId !== null) {
    hotMemo.set(dir, { manifestId, openKey, hotId: nextHotId, at: now, until });
  } else {
    hotMemo.delete(dir);
  }
  return true;
}

// When this process last checked the text of each shard file against its manifest checksum: state directory, then shard
// name, then the tick time in ms. A shard that this process wrote counts as checked at the time of the write.
const checkedShards = new Map();
// Process-local memos keyed by state directory (one entry per directory, no row data):
// - syncedManifest: file identity of line/activity.json last synced or published by this process.
// - snapshotMemo: { id, key, issues } for snapshot.json so a rewrite with the same open issues skips hot rebuild.
// - hotMemo: { manifestId, openKey, hotId, at, until } for line/hot.json.
const syncedManifest = new Map();
const snapshotMemo = new Map();
const hotMemo = new Map();
const checkedAt = (shardsDir) => {
  if (!checkedShards.has(shardsDir)) checkedShards.set(shardsDir, new Map());
  return checkedShards.get(shardsDir);
};

// Whether every shard file that the manifest names exists and, at most once a day for each shard in this process, holds the
// text that its entry names. A tick does not read a shard when the hot memo hits or no hot row or changed source needs it,
// so this finds a cut or damaged shard (cold or hot) within a day (and at the first tick of a process). A false result
// makes the writer rebuild every shard.
function shardsIntact(shardsDir, manifest, now) {
  const checked = checkedAt(shardsDir);
  const next = new Map();
  for (const entry of manifest.meta.shards) {
    const file = path.join(shardsDir, entry.name);
    if (!fs.existsSync(file)) return false;
    const at = checked.get(entry.name);
    if (at !== undefined && now - at < DAY_MS && now >= at) {
      next.set(entry.name, at);
      continue;
    }
    if (!hasValidShard(file, entry.checksum)) return false;
    next.set(entry.name, now);
  }
  // Keep only the shards of this manifest, so the map does not grow with each new shard name.
  checkedShards.set(shardsDir, next);
  return true;
}

// The body of the shard for `shardFiles`: the groups of `before` (the prior shard of the key, or null) for the files whose
// identity did not change, and the source files read again for the others. Undefined when a source file vanished.
function buildShard(dir, shardFiles, before) {
  const identities = new Map(before?.meta.files.map((file) => [file.path, file]));
  const groups = new Map([...(before?.runs ?? []), ...(before?.events ?? [])].map((group) => [group.path, group]));
  const shardRuns = [];
  const shardEvents = [];
  for (const file of shardFiles) {
    const rel = file.path;
    const isArchive = runArchivePath.test(rel);
    const isRun = isArchive || runPath.test(rel);
    let group = groups.get(rel);
    if (!group || !same(identities.get(rel), file)) {
      const text = sampleSource(() => fs.readFileSync(path.join(dir, rel), "utf8"));
      if (text === undefined) return undefined;
      group = isArchive ? { path: rel, rows: compactArchive(text) } : isRun ? { path: rel, row: compactRun(text) } : { path: rel, rows: compactEvents(text) };
    }
    (isRun ? shardRuns : shardEvents).push(group);
  }
  return { meta: { v: VERSION, files: shardFiles }, runs: shardRuns, events: shardEvents };
}

// The manifest entry for one shard key, with the new shard to write when the key changed: `{ entry, shard? }`, or "changed"
// when a source file vanished. An entry with the same files and an index keeps its shard unread. One with the same files and
// no index (written before the index) gets it from the shard it names, once.
function shardEntry({ dir, reader }, key, shardFiles, prev) {
  const unchanged = prev && same(prev.files, shardFiles);
  if (unchanged && prev.index) return { entry: prev };
  const before = prev ? reader.read(prev) : null;
  if (unchanged && before) return { entry: { ...prev, index: shardIndex(before) } };
  const body = buildShard(dir, shardFiles, before);
  if (body === undefined) return "changed";
  const text = JSON.stringify({ ...body, checksum: digest(JSON.stringify(body)) });
  const checksum = digest(text);
  const name = `${key}.${checksum}.json`;
  reader.memory.set(key, body);
  return { entry: { key, files: shardFiles, name, checksum, index: shardIndex(body) }, shard: { key, name, checksum, text } };
}

function clearMemos(dir) {
  syncedManifest.delete(dir);
  snapshotMemo.delete(dir);
  hotMemo.delete(dir);
}

function recordManifestIdentity(dir, line) {
  const manifestId = fileIdentity(path.join(line, FILE));
  if (manifestId) syncedManifest.set(dir, manifestId);
  else syncedManifest.delete(dir);
  return manifestId;
}

function syncUnchangedManifest(dir, line, shardsDir, oldEntries) {
  const manifestId = fileIdentity(path.join(line, FILE));
  const syncedDir = !manifestId || syncedManifest.get(dir) !== manifestId;
  if (syncedDir) {
    // The previous writer may have exited after rename, before the directory syncs or unreferenced shard removal.
    if (fs.existsSync(shardsDir)) syncDir(shardsDir, { strict: true });
    syncPublication(dir, line);
    removeUnreferencedShards(shardsDir, new Set(oldEntries.map((s) => s.name)));
    if (manifestId) syncedManifest.set(dir, manifestId);
    else syncedManifest.delete(dir);
  }
  return { manifestId, syncedDir };
}

function groupFilesByShard(files) {
  const byKey = new Map();
  for (const file of files) {
    const key = shardKeyOf(file.path);
    if (!key) return null;
    const list = byKey.get(key);
    if (list) list.push(file);
    else byKey.set(key, [file]);
  }
  return byKey;
}

function writeNewShards(shardsDir, newShards, reuse, now) {
  const createdShardsDir = Boolean(fs.mkdirSync(shardsDir, { recursive: true }));
  for (const shard of newShards) {
    const target = path.join(shardsDir, shard.name);
    if (!reuse || !hasValidShard(target, shard.checksum)) {
      writeShard(shardsDir, shard.key, shard.name, shard.text);
    }
  }
  if (!reuse) checkedShards.delete(shardsDir);
  for (const shard of newShards) checkedAt(shardsDir).set(shard.name, now);
  syncDir(shardsDir, { strict: true });
  return createdShardsDir;
}

// Caller holds the writer lock. No source locks may be held while sampling the inventory.
// Publication order: write new shards (temp, fsync, rename) and sync line/shards/; replace manifest (temp, fsync, inventory
// check, rename); sync line/ and the state directory; remove unreferenced shards and stale temp files.
// The hot projection follows the manifest: it is published after it, also when the manifest is unchanged, unless the
// process-local hot memo hits. When it runs, it reads only the manifest, the shards of changed keys and the shards that can
// hold a hot row. A hot rebuild that hits an unreadable shard makes the writer rebuild every shard from the sources; a
// shard damaged in place while the hot memo hits is found on the next hot rebuild or within a day by shardsIntact.
export function reconcileActivity(dir, line, { rebuild = false, now = Date.now() } = {}) {
  const shardsDir = path.join(line, SHARDS);
  if (rebuild) clearMemos(dir);
  cleanupTemps(line, shardsDir);
  const prior = readManifest(dir);
  if (prior.status === "newer") return "newer";
  const reuse = !rebuild && prior.status === "valid" && shardsIntact(shardsDir, prior.manifest, now);
  const oldEntries = reuse ? prior.manifest.meta.shards : [];
  const oldShards = new Map(oldEntries.map((s) => [s.key, s]));
  const reader = shardReader(shardsDir);
  const afterRebuild = () => reconcileActivity(dir, line, { rebuild: true, now });
  const inventory = () => sampleSource(() => activityInventory(dir));
  const files = inventory();
  if (files === undefined) return "changed";
  if (files === null) return "unsupported";
  if (reuse && oldEntries.every((s) => s.index) && same(watermark(oldEntries), files)) {
    const { manifestId, syncedDir } = syncUnchangedManifest(dir, line, shardsDir, oldEntries);
    // The day moves and issues close between ticks, so the hot projection is checked again when an input changes.
    return reconcileHot(dir, line, { files, entries: oldEntries, shard: reader.read }, { now, manifestId, syncedDir }) ? "unchanged" : afterRebuild();
  }
  const byKey = groupFilesByShard(files);
  if (!byKey) return "unsupported";
  const manifestEntries = [];
  const newShards = [];
  for (const key of [...byKey.keys()].sort()) {
    const made = shardEntry({ dir, reader }, key, byKey.get(key), oldShards.get(key));
    if (made === "changed") return "changed";
    manifestEntries.push(made.entry);
    if (made.shard) newShards.push(made.shard);
  }
  if (writeNewShards(shardsDir, newShards, reuse, now)) syncDir(line, { strict: true });
  const manifestMeta = { v: VERSION, shards: manifestEntries };
  const manifestText = JSON.stringify({ meta: manifestMeta, checksum: digest(JSON.stringify({ meta: manifestMeta })) });
  if (!publish(dir, line, FILE, manifestText, () => same(files, inventory()))) return "changed";
  removeUnreferencedShards(shardsDir, new Set(manifestEntries.map((s) => s.name)));
  const manifestId = recordManifestIdentity(dir, line);
  return reconcileHot(dir, line, { files, entries: manifestEntries, shard: reader.read }, { now, manifestId, syncedDir: true }) ? "published" : afterRebuild();
}

export function updateActivity(dir, { rebuild = false, maxVersion = STATE_VERSION, now = Date.now() } = {}) {
  assertStateVersion(dir, { maxVersion });
  return withActivityLock(dir, (line) => reconcileActivity(dir, line, { rebuild, now }));
}
