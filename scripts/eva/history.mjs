// Eva sample history store and incremental reader: persists validated delivery samples and per-source checkpoints
// in ignored local storage under .apm/eva/history/ (workflow/spec/report.md, "Sample history").
// Offline: it makes no network call, imports no engine code and writes only under its history root.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../../shared/ignore.mjs";
import { atomicWrite, guardWrite } from "./fsutil.mjs";
import { SAMPLE_VERSION, parseSample, serializeSample, validateSample } from "./sample.mjs";
import { ID, SAFE_PATH, parseInstant } from "./snapshot.mjs";

export const DEFAULT_HISTORY_DIR = ".apm/eva/history";
export const DEFAULT_RETENTION_DAYS = 90;
export const DEFAULT_MAX_STORE_BYTES = 64 * 1024 * 1024;
export const CHECKPOINT_VERSION = 1;
export const CHECKPOINT_KIND = "eva.checkpoint";

const DAY_MS = 86_400_000;
const HASH_CHUNK_BYTES = 64 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SOURCE_RE = /^[A-Za-z0-9][\w.:-]{0,63}$/;
const EMPTY_HASH = crypto.createHash("sha256").digest("hex");

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const nonNegInt = (v) => Number.isSafeInteger(v) && v >= 0;
const posInt = (v) => Number.isSafeInteger(v) && v > 0;
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function assertSource(source) {
  if (typeof source !== "string" || !SOURCE_RE.test(source) || source.includes("..")) {
    throw new Error("source must be a safe identifier");
  }
}

function resolveNow(now) {
  const val = typeof now === "function" ? now() : now;
  const ms = parseInstant(val);
  if (ms == null) throw new Error("now must be a valid timestamp");
  return ms;
}

function assertExpect(expect) {
  if (!isObject(expect)) throw new Error("expect must be an object");
  if (!isObject(expect.detector) || typeof expect.detector.id !== "string" || !ID.test(expect.detector.id) || typeof expect.detector.version !== "string" || !ID.test(expect.detector.version)) {
    throw new Error("expect.detector must have valid id and version");
  }
  const sample = expect.sample ?? SAMPLE_VERSION.major;
  if (!posInt(sample)) throw new Error("expect.sample must be a positive integer");
  if (!isObject(expect.input) || typeof expect.input.kind !== "string" || !ID.test(expect.input.kind) || !posInt(expect.input.v)) {
    throw new Error("expect.input must have valid kind and v");
  }
  return {
    detector: { id: expect.detector.id, version: expect.detector.version },
    sample,
    input: { kind: expect.input.kind, v: expect.input.v },
  };
}

function dedupeKey(sample) {
  return `${sample.id}\0${sample.observation.at}\0${sample.observation.revision}`;
}

function compareSamples(a, b) {
  return (
    cmpStr(a.observation.at, b.observation.at) ||
    cmpStr(a.id, b.id) ||
    cmpStr(a.observation.revision, b.observation.revision) ||
    cmpStr(a.source, b.source)
  );
}

function validateCheckpointObject(cp, source) {
  if (!isObject(cp)) return { ok: false, reason: "corrupt:schema" };
  if (cp.v !== CHECKPOINT_VERSION) return { ok: false, reason: "corrupt:version" };
  if (cp.kind !== CHECKPOINT_KIND || cp.source !== source) return { ok: false, reason: "corrupt:schema" };
  if (!isObject(cp.detector) || typeof cp.detector.id !== "string" || !ID.test(cp.detector.id) || typeof cp.detector.version !== "string" || !ID.test(cp.detector.version)) {
    return { ok: false, reason: "corrupt:schema" };
  }
  if (!posInt(cp.sample)) return { ok: false, reason: "corrupt:schema" };
  if (!isObject(cp.input) || typeof cp.input.kind !== "string" || !ID.test(cp.input.kind) || !posInt(cp.input.v)) {
    return { ok: false, reason: "corrupt:schema" };
  }
  if (!isObject(cp.files)) return { ok: false, reason: "corrupt:schema" };
  for (const [name, entry] of Object.entries(cp.files)) {
    if (!SAFE_PATH.test(name)) return { ok: false, reason: "corrupt:schema" };
    if (!isObject(entry)) return { ok: false, reason: "corrupt:schema" };
    if (!nonNegInt(entry.offset) || !nonNegInt(entry.size) || entry.offset > entry.size) {
      return { ok: false, reason: "corrupt:offset" };
    }
    if (typeof entry.head !== "string" || !SHA256_HEX.test(entry.head)) {
      return { ok: false, reason: "corrupt:schema" };
    }
  }
  return { ok: true };
}

function isPidAlive(pid) {
  if (!posInt(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

function acquireLock(root, now) {
  const lockPath = guardWrite(root, path.join(root, ".lock"));
  const payload = `${JSON.stringify({ pid: process.pid, at: new Date(resolveNow(now)).toISOString() })}\n`;
  const tryCreate = () => {
    const fd = fs.openSync(lockPath, "wx");
    try {
      fs.writeSync(fd, payload);
    } finally {
      fs.closeSync(fd);
    }
  };
  try {
    tryCreate();
    return lockPath;
  } catch (e) {
    if (e?.code !== "EEXIST") throw e;
  }
  let ownerPid = null;
  try {
    const existing = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (isObject(existing) && posInt(existing.pid)) ownerPid = existing.pid;
  } catch {
    ownerPid = null;
  }
  if (ownerPid != null && isPidAlive(ownerPid)) {
    throw new Error("history store is locked by another writer");
  }
  fs.rmSync(lockPath, { force: true });
  try {
    tryCreate();
    return lockPath;
  } catch (e) {
    if (e?.code === "EEXIST") throw new Error("history store is locked by another writer");
    throw e;
  }
}

function readSampleFile(filePath, privacyOptions) {
  let buf;
  try {
    buf = fs.readFileSync(filePath);
  } catch (e) {
    if (e?.code === "ENOENT") return { samples: [], safeEnd: 0, hadPartial: false };
    throw e;
  }
  const lastNl = buf.lastIndexOf(0x0a);
  const safeEnd = lastNl === -1 ? 0 : lastNl + 1;
  const hadPartial = safeEnd < buf.length;
  const samples = [];
  if (safeEnd > 0) {
    const text = buf.subarray(0, safeEnd).toString("utf8");
    for (const line of text.split("\n")) {
      if (!line) continue;
      samples.push(parseSample(line, privacyOptions));
    }
  }
  return { samples, safeEnd, hadPartial };
}

function hashPrefix(filePath, byteCount) {
  if (byteCount === 0) return EMPTY_HASH;
  const hash = crypto.createHash("sha256");
  const chunk = Buffer.alloc(Math.min(byteCount, HASH_CHUNK_BYTES));
  const fd = fs.openSync(filePath, "r");
  try {
    let remaining = byteCount;
    let pos = 0;
    while (remaining > 0) {
      const toRead = Math.min(remaining, chunk.length);
      const n = fs.readSync(fd, chunk, 0, toRead, pos);
      if (n === 0) return null;
      hash.update(chunk.subarray(0, n));
      pos += n;
      remaining -= n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function sha256Buffer(buf) {
  return buf.length === 0 ? EMPTY_HASH : crypto.createHash("sha256").update(buf).digest("hex");
}

const DEFAULT_IO = {
  rename: fs.renameSync,
  write: fs.writeSync,
  fsync: fs.fsyncSync,
  ftruncate: fs.ftruncateSync,
};

// Opens a disposable local sample history store under `dir` (default `.apm/eva/history`).
// Acquires a writer lock (`.lock`) that refuses a second live writer and removes a stale lock.
export function openHistory({
  dir = DEFAULT_HISTORY_DIR,
  retentionDays = DEFAULT_RETENTION_DAYS,
  maxStoreBytes = DEFAULT_MAX_STORE_BYTES,
  now = Date.now,
  io: ioOverride = {},
  privacyOptions,
} = {}) {
  if (typeof retentionDays !== "number" || !Number.isFinite(retentionDays) || retentionDays < 0) {
    throw new Error("retentionDays must be a non-negative finite number");
  }
  if (!nonNegInt(maxStoreBytes)) {
    throw new Error("maxStoreBytes must be a non-negative integer");
  }
  const io = { ...DEFAULT_IO, ...ioOverride };
  const root = path.resolve(dir);
  fs.mkdirSync(root, { recursive: true });
  const lockPath = acquireLock(root, now);
  let closed = false;

  const ensureOpen = () => {
    if (closed) throw new Error("history store is closed");
  };
  const sampleRel = (source) => path.join("samples", `${source}.jsonl`);
  const checkpointRel = (source) => path.join("checkpoints", `${source}.json`);

  function resetSource(source) {
    // Remove samples before the checkpoint so a crash between the two still triggers a reset on the next run.
    fs.rmSync(guardWrite(root, path.join(root, sampleRel(source))), { force: true });
    fs.rmSync(guardWrite(root, path.join(root, checkpointRel(source))), { force: true });
  }

  function checkpoint(source, expect) {
    ensureOpen();
    assertSource(source);
    const exp = assertExpect(expect);
    const fresh = {
      v: CHECKPOINT_VERSION,
      kind: CHECKPOINT_KIND,
      source,
      detector: exp.detector,
      sample: exp.sample,
      input: exp.input,
      files: {},
    };
    const cpPath = guardWrite(root, path.join(root, checkpointRel(source)));
    let raw;
    try {
      raw = fs.readFileSync(cpPath, "utf8");
    } catch (e) {
      if (e?.code === "ENOENT") return { checkpoint: fresh, reset: false, reason: null };
      throw e;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      resetSource(source);
      return { checkpoint: fresh, reset: true, reason: "corrupt:json" };
    }
    const valid = validateCheckpointObject(parsed, source);
    if (!valid.ok) {
      resetSource(source);
      return { checkpoint: fresh, reset: true, reason: valid.reason };
    }
    if (parsed.detector.id !== exp.detector.id || parsed.detector.version !== exp.detector.version) {
      resetSource(source);
      return { checkpoint: fresh, reset: true, reason: "version:detector" };
    }
    if (parsed.sample !== exp.sample) {
      resetSource(source);
      return { checkpoint: fresh, reset: true, reason: "version:sample" };
    }
    if (parsed.input.kind !== exp.input.kind || parsed.input.v !== exp.input.v) {
      resetSource(source);
      return { checkpoint: fresh, reset: true, reason: "version:input" };
    }
    return { checkpoint: parsed, reset: false, reason: null };
  }

  function commit(source, incomingSamples, nextCheckpoint) {
    ensureOpen();
    assertSource(source);
    if (!Array.isArray(incomingSamples)) throw new Error("samples must be an array");
    const cpCheck = validateCheckpointObject(nextCheckpoint, source);
    if (!cpCheck.ok) throw new Error(`invalid checkpoint: ${cpCheck.reason}`);

    // Validate all incoming samples before writing anything to disk.
    const validated = [];
    for (const rec of incomingSamples) {
      const r = validateSample(rec, privacyOptions);
      if (!r.ok) throw new Error(`invalid sample: ${r.errors.join("; ")}`);
      validated.push(r.sample);
    }

    const sPath = guardWrite(root, path.join(root, sampleRel(source)));
    const existing = readSampleFile(sPath, privacyOptions);
    const seen = new Set(existing.samples.map(dedupeKey));
    const newLines = [];
    for (const s of validated) {
      const key = dedupeKey(s);
      if (seen.has(key)) continue;
      seen.add(key);
      newLines.push(serializeSample(s));
    }

    // Step 1: append and fsync samples before updating the checkpoint.
    if (newLines.length > 0 || existing.hadPartial) {
      const sDir = guardWrite(root, path.dirname(sPath));
      fs.mkdirSync(sDir, { recursive: true });
      const fd = fs.openSync(sPath, "a+");
      try {
        if (existing.hadPartial) io.ftruncate(fd, existing.safeEnd);
        if (newLines.length > 0) io.write(fd, `${newLines.join("\n")}\n`);
        io.fsync(fd);
      } catch (e) {
        try {
          io.ftruncate(fd, existing.safeEnd);
          fs.fsyncSync(fd);
        } catch (rollbackError) {
          ignore("rollback is best effort; the original write error is rethrown", rollbackError);
        }
        throw e;
      } finally {
        fs.closeSync(fd);
      }
    }

    // Step 2: atomically replace the checkpoint (temp file + fsync + rename).
    atomicWrite(root, checkpointRel(source), `${JSON.stringify(nextCheckpoint, null, 2)}\n`, io);
    return { appended: newLines.length, duplicates: validated.length - newLines.length };
  }

  function samples({ source, since, until } = {}) {
    const sinceMs = since == null ? null : parseInstant(since);
    if (since != null && sinceMs == null) throw new Error("since must be a valid timestamp");
    const untilMs = until == null ? null : parseInstant(until);
    if (until != null && untilMs == null) throw new Error("until must be a valid timestamp");

    const files = [];
    if (source != null) {
      assertSource(source);
      files.push(guardWrite(root, path.join(root, sampleRel(source))));
    } else {
      const sDir = guardWrite(root, path.join(root, "samples"));
      let names = [];
      try {
        names = fs.readdirSync(sDir).filter((n) => n.endsWith(".jsonl")).sort();
      } catch (e) {
        if (e?.code !== "ENOENT") throw e;
      }
      for (const n of names) files.push(guardWrite(root, path.join(sDir, n)));
    }

    const out = [];
    for (const f of files) {
      const { samples: rows } = readSampleFile(f, privacyOptions);
      for (const s of rows) {
        const atMs = Date.parse(s.observation.at);
        if (sinceMs != null && atMs < sinceMs) continue;
        if (untilMs != null && atMs >= untilMs) continue;
        out.push(s);
      }
    }
    return out.sort(compareSamples);
  }

  function prune() {
    ensureOpen();
    const nowMs = resolveNow(now);
    const cutoffMs = nowMs - retentionDays * DAY_MS;

    const cpDir = guardWrite(root, path.join(root, "checkpoints"));
    let checkpointBytes = 0;
    try {
      for (const n of fs.readdirSync(cpDir)) {
        if (!n.endsWith(".json")) continue;
        const st = fs.statSync(path.join(cpDir, n));
        if (st.isFile()) checkpointBytes += st.size;
      }
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }

    const sDir = guardWrite(root, path.join(root, "samples"));
    let sourceNames = [];
    try {
      sourceNames = fs.readdirSync(sDir).filter((n) => n.endsWith(".jsonl")).sort();
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }

    let droppedByAge = 0;
    const perSourceMeta = new Map();
    const kept = [];
    for (const fileName of sourceNames) {
      const source = fileName.slice(0, -".jsonl".length);
      const sPath = guardWrite(root, path.join(sDir, fileName));
      const { samples: rows, hadPartial } = readSampleFile(sPath, privacyOptions);
      let sourceDropped = 0;
      for (const s of rows) {
        if (Date.parse(s.observation.at) < cutoffMs) {
          droppedByAge++;
          sourceDropped++;
          continue;
        }
        const line = `${serializeSample(s)}\n`;
        kept.push({ source, sample: s, line, bytes: Buffer.byteLength(line, "utf8") });
      }
      perSourceMeta.set(source, { hadPartial, dropped: sourceDropped });
    }

    kept.sort((a, b) => compareSamples(a.sample, b.sample));
    let sampleBytes = kept.reduce((acc, item) => acc + item.bytes, 0);
    let droppedBySize = 0;
    let dropIdx = 0;
    while (dropIdx < kept.length && checkpointBytes + sampleBytes > maxStoreBytes) {
      const item = kept[dropIdx++];
      sampleBytes -= item.bytes;
      droppedBySize++;
      perSourceMeta.get(item.source).dropped++;
    }
    const remaining = kept.slice(dropIdx);

    const bySource = new Map();
    for (const source of perSourceMeta.keys()) bySource.set(source, []);
    for (const item of remaining) bySource.get(item.source).push(item.line);

    const rewrittenSources = [];
    for (const [source, meta] of perSourceMeta.entries()) {
      if (meta.dropped === 0 && !meta.hadPartial) continue;
      const content = bySource.get(source).join("");
      atomicWrite(root, sampleRel(source), content, io);
      rewrittenSources.push(source);
    }

    return {
      droppedByAge,
      droppedBySize,
      remainingSamples: remaining.length,
      sampleBytes,
      totalBytes: checkpointBytes + sampleBytes,
      rewrittenSources,
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    fs.rmSync(lockPath, { force: true });
  }

  return { checkpoint, commit, samples, prune, close };
}

// Reads new complete JSONL records from `files` since `checkpoint` under the shared budget (`read`, `take`).
// Never advances a file's offset past a partial trailing line, a truncated record, or a skipped file.
export function readIncremental(files, cpOrState, budget) {
  if (!Array.isArray(files)) throw new Error("files must be an array");
  const cp = cpOrState?.checkpoint ?? cpOrState;
  const resetReason = cpOrState?.reason ?? null;
  if (!isObject(cp) || !isObject(cp.files)) throw new Error("a valid checkpoint is required");
  if (!budget || typeof budget.read !== "function" || typeof budget.take !== "function") {
    throw new Error("budget must provide read and take");
  }

  const baseDir = typeof budget.dir === "string" ? budget.dir : null;
  const entries = files
    .map((f) => {
      if (typeof f === "string") {
        if (!baseDir) throw new Error("string file entries require budget.dir");
        return { name: f, path: path.join(baseDir, f) };
      }
      return { name: f.name, path: f.path };
    })
    .sort((a, b) => cmpStr(a.name, b.name));

  const nextFiles = { ...cp.files };
  const coverage = {
    files: 0,
    records: 0,
    bytes: 0,
    missing: 0,
    invalid: 0,
    truncated: 0,
    skipped: 0,
    partialLines: 0,
    rotated: 0,
    deleted: 0,
    reset: resetReason,
  };

  const presentNames = new Set(entries.map((e) => e.name));
  for (const oldName of Object.keys(nextFiles)) {
    if (!presentNames.has(oldName)) {
      delete nextFiles[oldName];
      coverage.deleted++;
    }
  }

  const budgetCov = { files: 0, records: 0, bytes: 0, missing: 0, invalid: 0, truncated: 0, afterCutoff: 0, nulled: 0 };
  const records = [];
  let recordLimitHit = false;

  for (const { name, path: filePath } of entries) {
    let st;
    try {
      st = fs.statSync(filePath);
    } catch (e) {
      if (e?.code === "ENOENT") {
        if (Object.hasOwn(nextFiles, name)) {
          delete nextFiles[name];
          coverage.deleted++;
        } else {
          coverage.missing++;
        }
        continue;
      }
      coverage.missing++;
      continue;
    }
    if (!st.isFile()) {
      if (Object.hasOwn(nextFiles, name)) {
        delete nextFiles[name];
        coverage.deleted++;
      } else {
        coverage.missing++;
      }
      continue;
    }

    const prev = Object.hasOwn(cp.files, name) ? cp.files[name] : null;
    let startOffset = 0;
    if (prev) {
      if (st.size < prev.offset) {
        startOffset = 0;
        coverage.rotated++;
      } else {
        const curHead = hashPrefix(filePath, prev.offset);
        if (curHead !== prev.head) {
          startOffset = 0;
          coverage.rotated++;
        } else if (st.size === prev.offset) {
          nextFiles[name] = { ...prev };
          continue;
        } else {
          startOffset = prev.offset;
        }
      }
    }

    if (st.size === 0) {
      nextFiles[name] = { offset: 0, size: 0, head: EMPTY_HASH };
      continue;
    }

    if (recordLimitHit) {
      coverage.truncated++;
      coverage.skipped++;
      continue;
    }

    const text = budget.read(filePath, budgetCov);
    if (text == null) {
      coverage.truncated++;
      coverage.skipped++;
      continue;
    }

    const buf = Buffer.from(text, "utf8");
    coverage.files++;
    coverage.bytes += buf.length;

    let pos = startOffset;
    let advancedOffset = startOffset;
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      if (nl === -1) {
        coverage.partialLines++;
        break;
      }
      const lineEnd = nl + 1;
      const raw = buf.subarray(pos, nl).toString("utf8").replace(/\r$/, "");
      if (!raw.trim()) {
        advancedOffset = lineEnd;
        pos = lineEnd;
        continue;
      }
      if (!budget.take(budgetCov)) {
        coverage.truncated++;
        recordLimitHit = true;
        break;
      }
      let value;
      try {
        value = JSON.parse(raw);
      } catch {
        coverage.invalid++;
        advancedOffset = lineEnd;
        pos = lineEnd;
        continue;
      }
      records.push({ file: name, offset: pos, endOffset: lineEnd, value });
      coverage.records++;
      advancedOffset = lineEnd;
      pos = lineEnd;
    }

    if (advancedOffset > 0) {
      nextFiles[name] = {
        offset: advancedOffset,
        size: buf.length,
        head: sha256Buffer(buf.subarray(0, advancedOffset)),
      };
    } else if (prev == null) {
      nextFiles[name] = { offset: 0, size: buf.length, head: EMPTY_HASH };
    }
  }

  return {
    records,
    next: { ...cp, files: nextFiles },
    coverage,
  };
}
