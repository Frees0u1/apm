// `apm-flow stats --slow-rpc`: reads Paseo's daemon.log (and rotated siblings) in-process and prints only time,
// method and durationMs for `ws_slow_request` lines. No other log text, file path or error detail leaves this module.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ignore } from "../../shared/ignore.mjs";

export const NO_DAEMON_LOG = "No Paseo daemon log was found.";
export const SLOW_RPC_MARKER = "ws_slow_request";
export const MAX_LINE_BYTES = 64 * 1024;
export const METHOD_RE = /^[A-Za-z0-9._:/-]{1,200}$/;

const CHUNK_BYTES = 64 * 1024;
const OVERLAP_BYTES = SLOW_RPC_MARKER.length - 1;

// Resolves Paseo's daemon log path from PASEO_HOME (default ~/.paseo) and <PASEO_HOME>/config.json log.file.path.
export function resolveDaemonLogPath({ env = process.env, home = env.HOME || os.homedir() } = {}) {
  const paseoHome = typeof env.PASEO_HOME === "string" && env.PASEO_HOME.trim()
    ? path.resolve(env.PASEO_HOME.trim())
    : path.join(home, ".paseo");
  const fallback = path.join(paseoHome, "daemon.log");
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(paseoHome, "config.json"), "utf8"));
    const configured = cfg?.log?.file?.path;
    if (typeof configured === "string" && configured.trim()) {
      const trimmed = configured.trim();
      return path.isAbsolute(trimmed) ? trimmed : path.resolve(paseoHome, trimmed);
    }
  } catch {
    ignore("missing or invalid Paseo config.json falls back to the default daemon.log path");
  }
  return fallback;
}

// Existing daemon log files: rotated siblings (`*-<basename>`) sorted by name, then the active `<basename>` file.
export function daemonLogFiles({ env = process.env, home = env.HOME || os.homedir() } = {}) {
  const logPath = resolveDaemonLogPath({ env, home });
  const dir = path.dirname(logPath);
  const base = path.basename(logPath);
  const suffix = `-${base}`;
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    try {
      return fs.statSync(logPath).isFile() ? [logPath] : [];
    } catch {
      return [];
    }
  }
  const rotated = [];
  let active = null;
  for (const name of entries) {
    if (name !== base && !name.endsWith(suffix)) continue;
    const full = path.join(dir, name);
    try {
      if (!fs.statSync(full).isFile()) continue;
    } catch {
      continue;
    }
    if (name === base) active = full;
    else rotated.push(full);
  }
  rotated.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
  return active ? [...rotated, active] : rotated;
}

function parseTimeMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Number.isFinite(new Date(value).getTime()) ? value : null;
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function isValidMethod(value) {
  if (typeof value !== "string" || !METHOD_RE.test(value)) return false;
  if (value.startsWith("/")) return false;
  if (value.split("/").includes("..")) return false;
  return true;
}

function parseSlowRpcLine(line) {
  if (!line.includes(SLOW_RPC_MARKER)) return null;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return { skipped: true };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { skipped: true };
  if (obj.msg !== SLOW_RPC_MARKER) return { skipped: true };
  const timeMs = parseTimeMs(obj.time);
  if (timeMs === null) return { skipped: true };
  if (typeof obj.durationMs !== "number" || !Number.isFinite(obj.durationMs) || obj.durationMs < 0) {
    return { skipped: true };
  }
  const rawMethod = obj.method !== undefined && obj.method !== null && obj.method !== ""
    ? obj.method
    : obj.requestType;
  if (!isValidMethod(rawMethod)) return { skipped: true };
  return {
    row: {
      at: new Date(timeMs).toISOString(),
      timeMs,
      method: rawMethod,
      durationMs: obj.durationMs,
    },
  };
}

// Parses NDJSON text into validated slow-RPC rows and a skipped count. Non-matching lines are ignored.
export function parseSlowRpcLines(text) {
  const rows = [];
  let skipped = 0;
  for (const raw of String(text || "").split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
      if (line.includes(SLOW_RPC_MARKER)) skipped++;
      continue;
    }
    const parsed = parseSlowRpcLine(line);
    if (!parsed) continue;
    if (parsed.skipped) skipped++;
    else rows.push({ at: parsed.row.at, method: parsed.row.method, durationMs: parsed.row.durationMs });
  }
  return { rows, skipped };
}

// Reads one log file in bounded chunks so long lines or large files never use unbounded memory.
function readSlowRpcFile(file, onRow, onSkipped) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    onSkipped();
    return;
  }
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  let chunks = [];
  let lineBytes = 0;
  let oversized = false;
  let sawMarker = false;
  let tail = "";

  const finishLine = () => {
    if (oversized) {
      if (sawMarker) onSkipped();
    } else if (lineBytes > 0) {
      const joined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, lineBytes);
      let line = joined.toString("utf8");
      if (line.endsWith("\r")) line = line.slice(0, -1);
      const parsed = parseSlowRpcLine(line);
      if (parsed) {
        if (parsed.skipped) onSkipped();
        else onRow(parsed.row);
      }
    }
    chunks = [];
    lineBytes = 0;
    oversized = false;
    sawMarker = false;
    tail = "";
  };

  const pushSlice = (slice) => {
    if (!slice.length) return;
    if (!oversized && lineBytes + slice.length <= MAX_LINE_BYTES) {
      chunks.push(Buffer.from(slice));
      lineBytes += slice.length;
      return;
    }
    if (!oversized) {
      const prefix = chunks.length ? Buffer.concat(chunks, lineBytes).toString("utf8") : "";
      sawMarker = prefix.includes(SLOW_RPC_MARKER);
      tail = prefix.slice(-OVERLAP_BYTES);
      chunks = [];
      lineBytes = 0;
      oversized = true;
    }
    if (!sawMarker) {
      const text = tail + slice.toString("utf8");
      if (text.includes(SLOW_RPC_MARKER)) sawMarker = true;
      else tail = text.slice(-OVERLAP_BYTES);
    }
  };

  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK_BYTES, null);
      if (n <= 0) break;
      let start = 0;
      while (start < n) {
        const nl = buf.indexOf(0x0a, start);
        if (nl === -1 || nl >= n) {
          pushSlice(buf.subarray(start, n));
          break;
        }
        pushSlice(buf.subarray(start, nl));
        finishLine();
        start = nl + 1;
      }
    }
    finishLine();
  } catch {
    onSkipped();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      ignore("closeSync error after reading daemon log does not affect parsed rows");
    }
  }
}

export function collectSlowRpc(files, { since = 0, method = "" } = {}) {
  const rows = [];
  let skipped = 0;
  for (const file of files) {
    readSlowRpcFile(
      file,
      (row) => {
        if (since > 0 && row.timeMs < since) return;
        if (method && !row.method.startsWith(method)) return;
        rows.push(row);
      },
      () => {
        skipped++;
      },
    );
  }
  rows.sort((a, b) => a.timeMs - b.timeMs || a.method.localeCompare(b.method) || a.durationMs - b.durationMs);
  return {
    rows: rows.map(({ at, method: m, durationMs }) => ({ at, method: m, durationMs })),
    skipped,
  };
}

export function slowRpcReport(files, { since = 0, method = "", json = false } = {}) {
  const sinceIso = since ? new Date(since).toISOString() : null;
  const prefix = method || null;
  if (!files.length) {
    if (json) return JSON.stringify({ since: sinceIso, method: prefix, count: 0, skipped: 0, rows: [] }, null, 2);
    return NO_DAEMON_LOG;
  }
  const { rows, skipped } = collectSlowRpc(files, { since, method });
  if (json) {
    return JSON.stringify({ since: sinceIso, method: prefix, count: rows.length, skipped, rows }, null, 2);
  }
  const lines = [];
  if (rows.length) {
    const methodWidth = Math.max(...rows.map((r) => r.method.length));
    const msWidth = Math.max(...rows.map((r) => String(r.durationMs).length));
    for (const r of rows) {
      lines.push(`${r.at}  ${r.method.padEnd(methodWidth)}  ${String(r.durationMs).padStart(msWidth)} ms`);
    }
  }
  lines.push(`${rows.length} slow RPC${rows.length === 1 ? "" : "s"} (${skipped} skipped)`);
  return lines.join("\n");
}
