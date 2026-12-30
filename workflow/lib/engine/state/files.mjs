// The files backend: the engine state over today's layout (store.mjs documents it), so an old and a new caller can share
// one directory. This is the only code in state/ that knows a path, a file name or a lock name.
import fs from "node:fs";
import path from "node:path";
import { atomicWrite } from "../../atomic-write.mjs";
import { appendEvent, eventDayFiles, fileKey, listSourceDir, locked, migrateEvents, readEvents, readJson, readMigratedEvents, readRecords, writeJson } from "../store.mjs";
import { utcDay } from "../../../../shared/helpers.mjs";
import { ignore } from "../../../../shared/ignore.mjs";
import { TAB_OPENS_DIR, dayFile, firstDayFile, isDayFile } from "../../../../shared/tab-opens.mjs";
import { activitySource } from "./activity.mjs";
import { buildState, byAdmitted, indexed, packable, runDay } from "./common.mjs";
import { assertStateVersion, STATE_VERSION } from "./version.mjs";

// The file names are literals (the same as store.mjs's constants) so store.mjs can import state/ without an import cycle
// reading a constant before it is defined.
const SINGLE_FILES = {
  stalls: "stalls.json",
  merges: "merges.json",
  queue: "queue.json",
  snapshot: "snapshot.json",
  health: "engine.json",
  "engine.lease": "engine.lease",
  drops: "drops.json",
  works: "works.json",
  watch: "watch.json",
  narrative: "narrative.json",
  "supervisor-outbox": "supervisor-outbox.json",
  usage: "usage.json",
  "usage-history": "usage-history.json",
  "quota-refresh": "quota-refresh.json",
  "quota-rejections": "quota-rejections.json",
  preflight: "preflight.json",
  seen: "blocked-seen.json",
  "hand-blocked-seen": "hand-blocked-seen.json",
  "stage-seen": "stage-seen.json",
  cleanup: "cleanup.json",
  "merge-lock": "merge-lock.json",
  "merge-queue": "merge-queue.json",
  "dispatch-order": "dispatch-order.json",
  "card-facts": "card-facts.json",
  version: "state.json",
  "repo-base": "repo-base.json",
  "decision-seq": "decision-seq.json",
  retention: "retention.json",
  supervisor: "supervisor.json",
  quiesce: "quiesce.json",
  "host-health": "host-health.json",
  "host-load": "host-load.json",
  "engine-quota-pause": "engine-quota-pause.json",
  "non-blocking": "non-blocking.json",
  notify: "notify.json",
  filings: "filings.json",
  "follow-ups": "follow-ups.json",
  "duplicate-waivers": "duplicate-waivers.json",
};
const KEYED_FILES = {
  implementers: { dir: "implementers", file: (key) => `${fileKey(key)}.json` },
  reviews: { dir: "reviews", file: (key) => `pr-${fileKey(key)}.json` },
};
const FILE_KEYED = { runs: true, signals: true, decisions: true };
const LINE_FILES = { "dead-letters": "supervisor-dead-letters.jsonl", "test-runs": "test-runs.jsonl" };

// Run records: runs/<YYYY-MM-DD>/<run>.json by the UTC day of times.admitted (a record never changes day), and
// runs/active.json ({run: day}) for the runs that are live or not yet routed (common.mjs `indexed`). The record is
// written before the index, so a crash leaves a record the index misses, and a reader then finds it by its day.
const INDEX = "active.json";
const ARCHIVE = "archive";
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UNMIGRATED = "_unmigrated";
const MIGRATING = "_migrating";

export function runsStore(dir, { now = () => Date.now(), lockTries = 40 } = {}) {
  const root = path.join(dir, "runs");
  const archiveDir = path.join(root, ARCHIVE);
  const list = (sub) => listSourceDir(sub);
  const days = () => list(root).filter((n) => DAY.test(n)).sort().reverse();
  const archiveDays = () => list(archiveDir).filter((n) => n.endsWith(".json") && DAY.test(n.slice(0, -5))).map((n) => n.slice(0, -5)).sort().reverse();
  const archiveFile = (day) => path.join(archiveDir, `${day}.json`);
  const legacy = () => list(root).filter((n) => n.endsWith(".json") && n !== INDEX);
  // Top-level files a migration has claimed and not finished (a crash): still records, read until moved.
  const claimed = () => list(path.join(root, MIGRATING)).filter((n) => n.endsWith(".json"));
  const index = () => readJson(path.join(root, INDEX), {}) ?? {};
  const withIndex = (fn) => locked(dir, "runs-index.lock", () => {
    const idx = index();
    const save = () => {
      fs.mkdirSync(root, { recursive: true });
      writeJson(path.join(root, INDEX), idx);
    };
    const out = fn(idx, save);
    save();
    return out;
  }, { tries: lockTries });
  const name = (id) => `${fileKey(id)}.json`;
  const dayFile = (day, id) => path.join(root, day, name(id));
  const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const readArchive = (day, { strict = false } = {}) => {
    const file = archiveFile(day);
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (e) {
      if (e.code === "ENOENT") return null;
      if (strict) throw e;
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      if (strict) throw new Error(`unreadable run archive ${day}.json: ${e.message}`);
      return null;
    }
    if (!isObject(parsed) || parsed.v !== 1 || !isObject(parsed.runs)) {
      if (strict) throw new Error(`invalid run archive ${day}.json`);
      return null;
    }
    return parsed;
  };
  const archiveRecords = (day) => {
    const arch = readArchive(day);
    return arch ? Object.values(arch.runs).filter(isObject) : [];
  };
  const findArchive = (id) => {
    for (const d of archiveDays()) {
      const arch = readArchive(d);
      if (arch && Object.hasOwn(arch.runs, id) && isObject(arch.runs[id])) return { day: d, record: arch.runs[id] };
    }
    return null;
  };
  const removeFromArchive = (day, id) => {
    const arch = readArchive(day, { strict: true });
    if (!arch || !Object.hasOwn(arch.runs, id)) return;
    const runs = { ...arch.runs };
    delete runs[id];
    if (Object.keys(runs).length === 0) fs.rmSync(archiveFile(day), { force: true });
    else writeJson(archiveFile(day), { v: 1, day, runs });
  };
  // Where a record file is now: the index's day, else the newest day folder holding it, else an unmigrated top-level file.
  const find = (id) => {
    const day = index()[id];
    if (day && fs.existsSync(dayFile(day, id))) return dayFile(day, id);
    for (const d of days()) if (fs.existsSync(dayFile(d, id))) return dayFile(d, id);
    return [path.join(root, name(id)), path.join(root, MIGRATING, name(id))].find((f) => fs.existsSync(f)) ?? null;
  };
  const recordsIn = (files) => files.map((f) => readJson(f, null)).filter(isObject);
  // A record appears once; the newer times.updated wins, and a tie goes to the earlier entry (day file before archive).
  const dedupe = (recs) => {
    const by = new Map();
    for (const r of recs) {
      if (!r?.run) continue;
      const old = by.get(r.run);
      if (!old || String(r.times?.updated ?? "") > String(old.times?.updated ?? "")) by.set(r.run, r);
    }
    return [...by.values()];
  };
  const dayRecords = (d) => list(path.join(root, d)).filter((n) => n.endsWith(".json")).map((n) => path.join(root, d, n));
  const legacyPaths = (flat, pending) => [
    ...flat.map((n) => path.join(root, n)),
    ...pending.map((n) => path.join(root, MIGRATING, n)),
  ];
  const legacyRecords = () => recordsIn(legacyPaths(legacy(), claimed()));
  const peekPaths = ({ strict = false } = {}) => {
    const names = listSourceDir(root, strict);
    const jsonPaths = (folder, entries) => entries.filter((n) => n.endsWith(".json")).map((n) => path.join(folder, n));
    const dated = names.filter((n) => DAY.test(n)).sort().reverse().flatMap((day) => {
      const folder = path.join(root, day);
      return jsonPaths(folder, listSourceDir(folder, strict));
    });
    const archives = listSourceDir(archiveDir, strict)
      .filter((n) => n.endsWith(".json") && DAY.test(n.slice(0, -5)))
      .sort()
      .reverse()
      .map((n) => path.join(archiveDir, n));
    const flat = names.filter((n) => n.endsWith(".json") && n !== INDEX);
    const pending = listSourceDir(path.join(root, MIGRATING), strict).filter((n) => n.endsWith(".json"));
    return [...dated, ...archives, ...legacyPaths(flat, pending)];
  };
  // A top-level file, or a missing or unreadable index next to run records, is for the migration to settle.
  const unsettled = () => legacy().length > 0 || claimed().length > 0 || (list(root).length > 0 && !readJson(path.join(root, INDEX), null));
  const quietly = () => {
    if (!unsettled()) return;
    try {
      migrate();
    } catch (e) {
      ignore("a migration that cannot run now is retried by the tick; the caller goes on", e);
    }
  };

  const migrate = () => {
    if (!unsettled()) return 0;
    return locked(dir, "runs-index.lock", () => {
      let moved = 0;
      // Claim each top-level file with one rename, then read the claimed copy: an old-layout process that replaces the flat
      // file (it takes the run lock, not this one) either did so before the rename, and its newer record is what is read,
      // or after it, and writes a new flat file the next pass migrates. Nothing is read and then deleted unread.
      fs.mkdirSync(path.join(root, MIGRATING), { recursive: true });
      for (const n of legacy()) fs.renameSync(path.join(root, n), path.join(root, MIGRATING, n));
      for (const n of claimed()) {
        const file = path.join(root, MIGRATING, n);
        const rec = readJson(file, null);
        if (!rec || typeof rec !== "object" || !rec.run) {
          // Not a run record: set it aside so a pass ends with no top-level file (and every read is not a migration).
          fs.mkdirSync(path.join(root, UNMIGRATED), { recursive: true });
          fs.renameSync(file, path.join(root, UNMIGRATED, n));          continue;
        }
        const day = runDay(rec) ?? utcDay(fs.statSync(file).mtimeMs);
        const target = dayFile(day, rec.run);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        // A day file written meanwhile by a run update is newer than this record: create it only when absent (a hard link
        // fails with EEXIST), and replace an existing one only by a newer times.updated.
        const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(rec, null, 2)}\n`);
        try {
          fs.linkSync(tmp, target);
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
          const there = readJson(target, null);
          if (!there || String(rec.times?.updated ?? "") > String(there.times?.updated ?? "")) fs.renameSync(tmp, target);
        } finally {
          fs.rmSync(tmp, { force: true });
        }
        fs.rmSync(file, { force: true });
        moved += 1;
      }
      try {
        fs.rmdirSync(path.join(root, MIGRATING));
      } catch (e) {
        ignore("the claim folder is gone or not empty", e);
      }
      const idx = {};
      for (const d of days()) {
        for (const r of recordsIn(dayRecords(d))) if (r.run && indexed(r)) idx[r.run] = d;
      }
      fs.mkdirSync(root, { recursive: true });
      writeJson(path.join(root, INDEX), idx);
      return moved;
    }, { tries: lockTries });
  };

  return {
    get: (id) => {
      quietly();
      const f = find(id);
      const fileRec = f ? readJson(f, null) : null;
      let archRec = null;
      if (isObject(fileRec)) {
        const parent = path.basename(path.dirname(f));
        const d = DAY.test(parent) ? parent : runDay(fileRec);
        if (d) {
          const arch = readArchive(d);
          if (arch && Object.hasOwn(arch.runs, id) && isObject(arch.runs[id])) archRec = arch.runs[id];
        }
      } else {
        archRec = findArchive(id)?.record ?? null;
      }
      const candidates = [fileRec, archRec].filter(isObject);
      return candidates.length ? dedupe(candidates)[0] ?? null : null;
    },
    put: (id, rec) => {
      quietly();
      // Record and index change together under the index lock (a rebuild never sees one without the other). A run that
      // becomes indexed is indexed first, one that leaves it is removed last, so a crash never hides a live run.
      // Resolve the current location inside the lock so a concurrent pack cannot be missed.
      withIndex((idx, save) => {
        const old = find(id);
        const oldDay = old ? path.basename(path.dirname(old)) : null;
        const archHit = findArchive(id);
        const day = DAY.test(oldDay ?? "") ? oldDay : archHit?.day ?? runDay(rec) ?? utcDay(now());
        const file = dayFile(day, id);
        if (indexed(rec)) {
          idx[id] = day;
          save();
        }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        writeJson(file, rec);
        if (old && old !== file) fs.rmSync(old, { force: true });
        if (archHit) removeFromArchive(archHit.day, id);
        if (!indexed(rec)) {
          delete idx[id];
          save();
        }
      });
    },
    del: (id) => {
      quietly();
      withIndex((idx) => {
        const f = find(id);
        if (f) fs.rmSync(f, { force: true });
        const archHit = findArchive(id);
        if (archHit) removeFromArchive(archHit.day, id);
        delete idx[id];
      });
    },
    all: () => {
      quietly();
      return dedupe([
        ...days().flatMap((d) => recordsIn(dayRecords(d))),
        ...archiveDays().flatMap(archiveRecords),
        ...legacyRecords(),
      ]);
    },
    // The index plus the day folders (and optionally archive files) from the UTC day of `ms` on.
    from: (ms, { archives = true } = {}) => {
      quietly();
      const first = utcDay(ms);
      const files = new Set(days().filter((d) => d >= first).flatMap(dayRecords));
      for (const [id, d] of Object.entries(index())) if (d < first) files.add(dayFile(d, id));
      const archived = archives ? archiveDays().filter((d) => d >= first).flatMap(archiveRecords) : [];
      return dedupe([...recordsIn([...files]), ...archived, ...legacyRecords()]);
    },
    live: () => {
      quietly();
      return dedupe([...recordsIn(Object.entries(index()).map(([id, d]) => dayFile(d, id))), ...legacyRecords()]);
    },
    pack: (bound, firstRecent) => {
      quietly();
      return locked(dir, "runs-index.lock", () => {
        let packed = 0;
        for (const d of days().filter((x) => x < firstRecent)) {
          const eligible = [];
          for (const file of dayRecords(d)) {
            const rec = readJson(file, null);
            if (isObject(rec) && packable(rec, bound, firstRecent)) eligible.push({ file, rec });
          }
          if (!eligible.length) continue;
          const existing = readArchive(d, { strict: true });
          const runs = { ...(existing?.runs ?? {}) };
          for (const { rec } of eligible) {
            const prev = runs[rec.run];
            if (!prev || String(rec.times?.updated ?? "") >= String(prev.times?.updated ?? "")) runs[rec.run] = rec;
          }
          fs.mkdirSync(archiveDir, { recursive: true });
          writeJson(archiveFile(d), { v: 1, day: d, runs });
          for (const { file } of eligible) {
            fs.rmSync(file, { force: true });
            packed += 1;
          }
          try {
            fs.rmdirSync(path.join(root, d));
          } catch (e) {
            ignore("a day folder that still holds records stays", e);
          }
        }
        return packed;
      }, { tries: lockTries });
    },
    pruneArchives: (first, bound) => withIndex((idx, save) => {
      let removed = 0;
      for (const d of archiveDays().filter((x) => x < first)) {
        const arch = readArchive(d, { strict: true });
        if (!arch) continue;
        let idxChanged = false;
        for (const [id, rec] of Object.entries(arch.runs)) {
          if (!isObject(rec)) continue;
          if (indexed(rec) || bound.has(id)) {
            const target = dayFile(d, id);
            const existing = fs.existsSync(target) ? readJson(target, null) : null;
            if (!existing || String(rec.times?.updated ?? "") > String(existing.times?.updated ?? "")) {
              fs.mkdirSync(path.dirname(target), { recursive: true });
              writeJson(target, rec);
            }
            if (indexed(rec)) {
              idx[id] = d;
              idxChanged = true;
            }
          } else if (!fs.existsSync(dayFile(d, id))) {
            removed += 1;
          }
        }
        if (idxChanged) save();
        fs.rmSync(archiveFile(d), { force: true });
      }
      return removed;
    }),
    migrate,
    // Every record as it lies, with no migration: a read that must leave the directory as it is.
    peekPaths,
    peek: () => {
      const out = [];
      for (const file of peekPaths()) {
        if (path.dirname(file) === archiveDir) {
          const arch = readJson(file, null);
          if (isObject(arch) && arch.v === 1 && isObject(arch.runs)) out.push(...Object.values(arch.runs).filter(isObject));
        } else {
          const rec = readJson(file, null);
          if (isObject(rec)) out.push(rec);
        }
      }
      return dedupe(out);
    },
    // Removes the empty day folders before `first`, under the index lock: a writer holds it between making a folder and
    // writing into it, so it never loses a folder it just made.
    sweep: (first) => withIndex(() => {
      for (const d of days().filter((x) => x < first)) {
        try {
          fs.rmdirSync(path.join(root, d));
        } catch (e) {
          ignore("a day folder that still holds records stays", e);
        }
      }
    }),
  };
}

// Deletes the files in dir/logs not written since `ms`; a file that cannot be read is left.
function pruneLogs(dir, ms) {
  let n = 0;
  const walk = (sub) => {
    for (const e of fs.readdirSync(sub, { withFileTypes: true })) {
      const f = path.join(sub, e.name);
      try {
        if (e.isDirectory()) walk(f);
        else if (fs.statSync(f).mtimeMs < ms) {
          fs.rmSync(f, { force: true });
          n += 1;
        }
      } catch (err) {
        ignore("a log that cannot be read or removed stays", err);
      }
    }
  };
  try {
    walk(path.join(dir, "logs"));
  } catch (e) {
    ignore("no logs folder", e);
  }
  return n;
}

// A read-only view of a state directory for the line history (engine/history.mjs): events, run records and the days they
// cover. It folds, migrates, locks and creates nothing, so reading never changes the directory (a legacy event file or
// an unmigrated run record is read where it lies). Refuses a directory of a newer layout like every other reader.
export function readOnlyState(dir) {
  assertStateVersion(dir, { maxVersion: STATE_VERSION });
  // The retained review record of one PR ({ planned, why }), or null when it is missing or unreadable. The fold reads it
  // only for a `review.planned` event without its own reason, so a lookup is cached for the life of this source.
  const reviews = new Map();
  const reviewOf = (pr) => {
    if (!reviews.has(pr)) {
      let rec = null;
      try {
        const raw = readJson(path.join(dir, KEYED_FILES.reviews.dir, KEYED_FILES.reviews.file(pr)), null);
        rec = raw?.v === 1 && Number.isSafeInteger(raw.planned) && typeof raw.why === "string" ? { planned: raw.planned, why: raw.why } : null;
      } catch {
        rec = null; // an unreadable record is unknown, not a failure
      }
      reviews.set(pr, rec);
    }
    return reviews.get(pr);
  };
  // A valid projection that both source inventories confirm serves the request; otherwise the source fold does. `projection`
  // says which one (tests read it). Neither path writes.
  const projected = activitySource(dir);
  if (projected) return { ...projected, snapshot: () => readJson(path.join(dir, SINGLE_FILES.snapshot), null), reviewOf, projection: true };
  const runs = runsStore(dir);
  return {
    projection: false,
    events: (filter = {}) => readEvents(dir, filter, { migrate: false }),
    runs: () => runs.peek().filter((r) => r.v === 2 && r.run),
    snapshot: () => readJson(path.join(dir, SINGLE_FILES.snapshot), null),
    reviewOf,
    range: () => {
      const days = [...eventDayFiles(dir).map((n) => n.slice(0, 10)), ...runs.peek().map(runDay)].filter((d) => DAY.test(d ?? "")).sort();
      return { from: days[0] ?? null, to: utcDay(Date.now()) };
    },
  };
}

// One small JSON document by name (SINGLE_FILES), read as it lies: null when absent. Writes nothing; refuses a newer layout.
export function readOnlyDoc(dir, name) {
  assertStateVersion(dir, { maxVersion: STATE_VERSION });
  return readJson(path.join(dir, SINGLE_FILES[name]), null);
}

// Stats uses projection run facts and reads events as they would appear after migration.
export function deliverySource(dir) {
  assertStateVersion(dir, { maxVersion: STATE_VERSION });
  const projected = activitySource(dir);
  const events = (filter) => readMigratedEvents(dir, filter);
  return {
    projection: Boolean(projected),
    runs: () => (projected ? projected.runs() : runsStore(dir).peek()).filter((r) => r.v === 2 && r.run).sort(byAdmitted),
    events,
    merged: (since) => events({ since, kinds: new Set(["merged"]) }),
  };
}

export function filesState(dir, { store = null, now = () => Date.now(), lockTries = 40, maxVersion = STATE_VERSION } = {}) {
  const check = () => assertStateVersion(dir, { maxVersion });
  check();
  const runs = runsStore(dir, { now, lockTries });
  const fileOf = (space, key) => {
    if (SINGLE_FILES[space]) return path.join(dir, SINGLE_FILES[space]);
    if (KEYED_FILES[space]) return path.join(dir, KEYED_FILES[space].dir, KEYED_FILES[space].file(key));
    if (FILE_KEYED[space]) return path.join(dir, space, `${fileKey(key)}.json`);
    throw new Error(`no state space "${space}"`);
  };
  const subdir = (space) => KEYED_FILES[space]?.dir ?? space;

  const prims = {
    get: (space, key) => {
      check();
      return space === "runs" ? runs.get(key) : readJson(fileOf(space, key), null);
    },
    put: (space, key, value) => {
      check();
      if (space === "runs") return runs.put(key, value);
      const file = fileOf(space, key);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeJson(file, value);
    },
    del: (space, key) => {
      check();
      return space === "runs" ? runs.del(key) : fs.rmSync(fileOf(space, key), { force: true });
    },
    all: (space) => {
      check();
      return space === "runs" ? runs.all() : readRecords(dir, subdir(space));
    },
    runsFrom: (ms, opts) => {
      check();
      return runs.from(ms, opts);
    },
    live: () => {
      check();
      return runs.live();
    },
    place: (name) => path.join(dir, name),
    named: (name, fn) => {
      check();
      return locked(dir, `${name}.lock`, fn, { tries: lockTries });
    },
    append: (e, at) => {
      check();
      return JSON.parse(appendEvent(dir, e, at));
    },
    read: (filter) => {
      check();
      return readEvents(dir, filter);
    },
    appendLine: (name, record) => {
      check();
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, LINE_FILES[name]), `${JSON.stringify(record)}\n`);
    },
    pruneLines: (name, keep) => {
      check();
      const file = path.join(dir, LINE_FILES[name]);
      let text;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch (e) {
        if (e.code === "ENOENT") return 0;
        throw e;
      }
      let removed = 0;
      const retained = text.split("\n").filter(line => {
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          return true;
        }
        if (keep(record)) return true;
        removed++;
        return false;
      });
      if (removed) atomicWrite(file, retained.join("\n"));
      return removed;
    },
    readLines: (name) => {
      check();
      let text = "";
      try {
        text = fs.readFileSync(path.join(dir, LINE_FILES[name]), "utf8");
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      const out = [];
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          out.push(JSON.parse(line));
        } catch (e) {
          ignore("a torn dead-letter line is skipped", e);
        }
      }
      return out;
    },
    // The board server is the writer (server/tab-opens.ts, same layout); this one is for the interface's parity and tests.
    appendTabOpen: (record, at) => {
      check();
      const folder = path.join(dir, TAB_OPENS_DIR);
      fs.mkdirSync(folder, { recursive: true });
      fs.appendFileSync(path.join(folder, dayFile(at)), `${JSON.stringify({ at: new Date(at).toISOString(), ...record })}\n`);
    },
    // Reads nothing it does not need: day files from the day of `sinceMs`. A torn line is skipped; a missing folder is no records.
    readTabOpens: (sinceMs) => {
      check();
      const folder = path.join(dir, TAB_OPENS_DIR);
      let names = [];
      try {
        names = fs.readdirSync(folder);
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      const first = firstDayFile(sinceMs);
      const out = [];
      for (const name of names.filter((n) => isDayFile(n) && n >= first).sort()) {
        for (const line of fs.readFileSync(path.join(folder, name), "utf8").split("\n")) {
          if (!line.trim()) continue;
          try {
            const r = JSON.parse(line);
            if (r && typeof r.at === "string" && Date.parse(r.at) >= sinceMs) out.push(r);
          } catch (e) {
            ignore("a torn tab open line is skipped", e);
          }
        }
      }
      return out.sort((a, b) => a.at.localeCompare(b.at));
    },
    migrate: () => {
      check();
      return migrateEvents(dir) + runs.migrate();
    },
    pack: ({ bound, firstRecent }) => {
      check();
      return runs.pack(bound, firstRecent);
    },
    pruneArchives: ({ first, bound }) => {
      check();
      return runs.pruneArchives(first, bound);
    },
    eventDays: () => {
      check();
      return eventDayFiles(dir).map((n) => n.slice(0, 10));
    },
    // The events lock is held only while the day files go; the sweep and the log walk touch nothing it protects.
    prune: ({ first, ms }) => {
      check();
      const events = locked(dir, "events.lock", () => {
        const old = eventDayFiles(dir).filter((n) => n.slice(0, 10) < first);
        for (const n of old) fs.rmSync(path.join(dir, "events", n), { force: true });
        return old.length;
      }, { tries: lockTries });
      runs.sweep(first);
      const testRuns = locked(dir, "test-runs.lock", () => prims.pruneLines("test-runs", record => {
        const started = record?.startedAt;
        const time = typeof started === "number" ? started : Date.parse(started);
        return !Number.isFinite(time) || time >= ms;
      }), { tries: lockTries });
      return { events, logs: pruneLogs(dir, ms), testRuns };
    },
  };
  return Object.assign(buildState(prims, { store, now }), { dir, checkVersion: check });
}
