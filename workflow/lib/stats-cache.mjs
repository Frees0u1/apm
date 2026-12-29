// Per-file transcript digest cache for `apm-flow stats`. Stored under $XDG_CACHE_HOME/apm/stats/transcripts.json
// (outside the engine state directory so plain `stats` leaves state unchanged). Keyed by (path, mtimeMs, size);
// invalidated as a whole when the kit version or digest schema changes. Read or write errors never fail stats.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ignore } from "../../shared/ignore.mjs";
import { atomicWrite } from "./atomic-write.mjs";

export const STATS_CACHE_SCHEMA = 1;
export const STATS_CACHE_MAX_ENTRIES = 10_000;
export const KIT_VERSION = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

const homeOf = (env) => env.HOME || os.homedir();

export function statsCachePath(env = process.env) {
  const base = path.resolve(env.XDG_CACHE_HOME || path.join(homeOf(env), ".cache"));
  return path.join(base, "apm", "stats", "transcripts.json");
}

function isCacheEntry(v) {
  return Boolean(v && typeof v === "object" && typeof v.mtimeMs === "number" && typeof v.size === "number" && v.digest && typeof v.digest === "object");
}

function loadCacheEntries(file, version, schema) {
  const entries = Object.create(null);
  let invalidOnDisk = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const validHeader = parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.schema === schema && parsed.version === version && parsed.entries && typeof parsed.entries === "object" && !Array.isArray(parsed.entries);
    if (!validHeader) return { entries, invalidOnDisk: true };
    for (const [k, v] of Object.entries(parsed.entries)) {
      if (isCacheEntry(v)) entries[k] = v;
      else invalidOnDisk = true;
    }
  } catch (e) {
    if (e?.code !== "ENOENT") invalidOnDisk = true;
    ignore("missing, unreadable or corrupt stats cache starts empty", e);
  }
  return { entries, invalidOnDisk };
}

export function openStatsCache({
  file = statsCachePath(),
  version = KIT_VERSION,
  schema = STATS_CACHE_SCHEMA,
  maxEntries = STATS_CACHE_MAX_ENTRIES,
} = {}) {
  let { entries, invalidOnDisk } = loadCacheEntries(file, version, schema);
  const touched = new Set();
  let dirty = false;

  return {
    file,
    get(filePath, stat) {
      touched.add(filePath);
      const hit = entries[filePath];
      if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.digest;
      return null;
    },
    set(filePath, stat, digest) {
      touched.add(filePath);
      entries[filePath] = { mtimeMs: stat.mtimeMs, size: stat.size, digest };
      dirty = true;
    },
    save() {
      for (const filePath of Object.keys(entries)) {
        if (touched.has(filePath)) continue;
        try {
          fs.statSync(filePath);
        } catch {
          delete entries[filePath];
          dirty = true;
        }
      }
      const keys = Object.keys(entries);
      if (keys.length > maxEntries) {
        keys.sort((a, b) => entries[b].mtimeMs - entries[a].mtimeMs || a.localeCompare(b));
        const kept = Object.create(null);
        for (const k of keys.slice(0, maxEntries)) kept[k] = entries[k];
        entries = kept;
        dirty = true;
      }
      if (!dirty && !(invalidOnDisk && Object.keys(entries).length > 0)) return;
      try {
        atomicWrite(file, JSON.stringify({ schema, version, entries }));
        dirty = false;
        invalidOnDisk = false;
      } catch (e) {
        ignore("unwritable stats cache does not fail stats", e);
      }
    },
  };
}
