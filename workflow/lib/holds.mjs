// Signals the overseer intentionally holds without handling yet: `apm-flow hold <key>... --reason <text> [--for <dur>]`.
// Separate from acks (acks.mjs): every watch skips active holds so unrelated signals and ended workers still wake the
// overseer, while `apm-flow status` and `apm-flow hold list` surface held signals with their reason and optional expiry
// so nothing is silently forgotten. A hold ends when released, when its expiry passes, when the signal is acked, or
// once GitHub no longer shows that exact signal (a newer signal on the same PR/issue wakes immediately).
import fs from "node:fs";
import path from "node:path";
import { readJson, writeJson } from "./state.mjs";

export const HOLDS = "holds";

const DURATION_RE = /^(\d+(?:\.\d+)?)(s|m|h|d)$/i;
const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const MAX_DURATION_MS = 365 * 86_400_000;

// Parses durations like "30s", "15m", "2h", "1d" into positive milliseconds (up to 365d), or null when invalid.
export function parseDuration(input) {
  const m = DURATION_RE.exec(String(input ?? "").trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = Math.round(n * UNIT_MS[m[2].toLowerCase()]);
  return ms > 0 && ms <= MAX_DURATION_MS ? ms : null;
}

const fileOf = (dir, key) => path.join(dir, HOLDS, encodeURIComponent(key));

// Records or updates a hold for each signal key. Unlike addAcks, re-holding updates reason and expiry.
export function addHolds(dir, keys, { reason, forMs = null, id = null, now = Date.now() } = {}) {
  const cleanReason = String(reason ?? "").trim();
  if (!cleanReason) throw new Error("hold requires a non-empty --reason");
  if (forMs != null && !(Number.isFinite(forMs) && forMs > 0)) throw new Error("--for must be a positive duration (e.g. 30m, 2h, 1d)");
  fs.mkdirSync(path.join(dir, HOLDS), { recursive: true });
  const at = new Date(now).toISOString();
  const until = forMs ? new Date(now + forMs).toISOString() : null;
  const written = [];
  for (const key of keys) {
    const rec = { key, reason: cleanReason, id, at, until };
    writeJson(fileOf(dir, key), rec);
    written.push(rec);
  }
  return written;
}

const safeDecode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

// All hold records on disk, sorted by creation time then key.
function records(dir) {
  try {
    return fs
      .readdirSync(path.join(dir, HOLDS))
      .filter((f) => !f.endsWith(".tmp"))
      .map((f) => {
        const raw = readJson(path.join(dir, HOLDS, f), null);
        const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
        return { reason: "", id: null, at: null, until: null, ...obj, key: safeDecode(f), _file: f };
      })
      .sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")) || a.key.localeCompare(b.key));
  } catch {
    return [];
  }
}

const isExpired = (r, now) => r.until != null && !(Date.parse(r.until) > now);

// Active (non-expired) holds on disk.
export const readHolds = (dir, now = Date.now()) => records(dir).filter((r) => !isExpired(r, now)).map(({ _file, ...h }) => h);

export const readHeldKeys = (dir, now = Date.now()) => new Set(readHolds(dir, now).map((r) => r.key));

// Earliest expiry timestamp (epoch ms) among active timed holds, or null when none have an expiry.
export function earliestHoldExpiry(dir, now = Date.now()) {
  const times = readHolds(dir, now)
    .map((r) => (r.until ? Date.parse(r.until) : NaN))
    .filter((t) => Number.isFinite(t) && t > now);
  return times.length ? Math.min(...times) : null;
}

// Removes holds for the given keys. Returns { released, missing }.
export function releaseHolds(dir, keys) {
  const released = [];
  const missing = [];
  for (const key of keys) {
    const file = fileOf(dir, key);
    if (fs.existsSync(file)) {
      fs.rmSync(file, { force: true });
      released.push(key);
    } else {
      missing.push(key);
    }
  }
  return { released, missing };
}

// Deletes holds that expired at or before `scannedAt`, or whose signal is no longer in `live` (unless written at or
// after `scannedAt`, so a hold written during a scan is never pruned by that scan). Returns { expired, gone }.
export function pruneHolds(dir, live, scannedAt = Date.now()) {
  const expired = [];
  const gone = [];
  for (const r of records(dir)) {
    const file = path.join(dir, HOLDS, r._file);
    if (isExpired(r, scannedAt)) {
      fs.rmSync(file, { force: true });
      expired.push(r.key);
    } else if (!live.has(r.key) && !(Date.parse(r.at) >= scannedAt)) {
      fs.rmSync(file, { force: true });
      gone.push(r.key);
    }
  }
  return { expired, gone };
}

const shortIso = (iso) => (iso ? `${String(iso).slice(0, 16)}Z` : "unknown");

export function formatHold(h) {
  const meta = [`since ${shortIso(h.at)}`, ...(h.until ? [`expires ${shortIso(h.until)}`] : [])].join(", ");
  return `${h.key} — ${h.reason || "(no reason)"} (${meta})`;
}
