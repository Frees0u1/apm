// Signals the overseer has handled, on disk: `apm-flow ack <number:signal|number:comment@time>`. One file per ack in
// acks/ in the state directory, so an ack and a watch's pruning never overwrite each other. Every watch rereads them on
// each pass and skips those signals; it deletes an ack once its signal is gone from GitHub, so the same signal coming
// back later (a second revise after new feedback) wakes the overseer again.
import fs from "node:fs";
import path from "node:path";
import { readJson, writeJson } from "./state.mjs";

export const ACKS = "acks";
const ACK_RE = /^#?(\d+):([a-z][a-z-]*|comment@\S+)$/;

// "27:comment@2026-12-04T10:00:00Z" or "420:land" (a leading # is dropped), else null.
export function parseAck(entry) {
  const m = ACK_RE.exec(String(entry).trim());
  return m ? `${Number(m[1])}:${m[2]}` : null;
}

const fileOf = (dir, key) => path.join(dir, ACKS, encodeURIComponent(key));

// Records each key, with who acked it and when. Acking again keeps the first record.
export function addAcks(dir, keys, { id = null, now = Date.now() } = {}) {
  fs.mkdirSync(path.join(dir, ACKS), { recursive: true });
  for (const key of keys) if (!fs.existsSync(fileOf(dir, key))) writeJson(fileOf(dir, key), { key, id, at: new Date(now).toISOString() });
  return keys;
}

// [{key, id, at}], one per ack file.
function records(dir) {
  try {
    return fs
      .readdirSync(path.join(dir, ACKS))
      .filter((f) => !f.endsWith(".tmp"))
      .map((f) => ({ key: decodeURIComponent(f), at: null, ...readJson(path.join(dir, ACKS, f), {}) }));
  } catch {
    return [];
  }
}

export const readAcks = (dir) => new Set(records(dir).map((r) => r.key));

// Deletes the acks whose signal is not in `live` (the keys GitHub showed in a scan started at `scannedAt`); returns
// them. An ack written after the scan started is kept: its signal may be newer than what the scan saw.
export function pruneAcks(dir, live, scannedAt = Date.now()) {
  const gone = records(dir)
    .filter((r) => !live.has(r.key) && !(Date.parse(r.at) >= scannedAt))
    .map((r) => r.key);
  for (const key of gone) fs.rmSync(fileOf(dir, key), { force: true });
  return gone;
}
