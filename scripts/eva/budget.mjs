// Eva shared run budget: one pool of limits for the snapshot read and for every collector of a run.
// Offline: it touches only the files it is asked to read (workflow/spec/report.md, "Run budget").
import crypto from "node:crypto";
import fs from "node:fs";

export const DEFAULT_LIMITS = {
  maxBytes: 256 * 1024 * 1024,
  maxFileBytes: 8 * 1024 * 1024,
  maxRecords: 100_000,
  maxElapsedMs: 300_000,
  maxConcurrency: 4,
  maxOutputBytes: 8 * 1024 * 1024,
};

// Merges `limits` over the defaults; a limit must be a non-negative integer (`maxConcurrency` at least 1 is not forced:
// 0 admits nothing, which is a valid way to run a dry coverage check).
export function resolveLimits(limits = {}, keys = Object.keys(DEFAULT_LIMITS)) {
  const lim = {};
  for (const k of keys) lim[k] = DEFAULT_LIMITS[k];
  for (const k of keys) {
    if (limits[k] != null) {
      if (!Number.isSafeInteger(limits[k]) || limits[k] < 0) throw new Error(`limit ${k} must be a non-negative integer`);
      lim[k] = limits[k];
    }
  }
  return lim;
}

const HASH_CHUNK_BYTES = 64 * 1024;

// Feeds the first `count` bytes of the open file into `hash`; false when the file ends early.
function hashInto(fd, hash, count) {
  const chunk = Buffer.alloc(Math.min(count, HASH_CHUNK_BYTES));
  let pos = 0;
  while (pos < count) {
    const r = fs.readSync(fd, chunk, 0, Math.min(chunk.length, count - pos), pos);
    if (r === 0) return false;
    hash.update(chunk.subarray(0, r));
    pos += r;
  }
  return true;
}

// Every file is stat-ed before it is read; a file that does not fit is not opened. `now` is injectable for tests.
export function createBudget(limits, now = Date.now) {
  const lim = { ...DEFAULT_LIMITS, ...limits };
  const startedAt = now();
  let bytes = 0;
  let records = 0;
  let running = 0;
  return {
    limits: lim,
    // Returns the file's text, or null with the coverage counters set.
    read(file, cov) {
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        cov.missing++;
        return null;
      }
      if (!st.isFile()) {
        cov.missing++;
        return null;
      }
      if (st.size > lim.maxFileBytes || bytes + st.size > lim.maxBytes || records >= lim.maxRecords) {
        cov.truncated++;
        return null;
      }
      try {
        const text = fs.readFileSync(file, "utf8");
        bytes += st.size;
        cov.bytes += st.size;
        cov.files++;
        return text;
      } catch {
        cov.missing++;
        return null;
      }
    },
    // Reads the raw bytes of `file` from byte `from` through one descriptor, so the head check and the read see one file.
    // When `from` > 0 and the first `from` bytes no longer hash to `expectHead` (or the file is shorter), the file is
    // read from 0 and `rotated` is true. Only the bytes that are read are charged. At most min(maxFileBytes, free
    // maxBytes) bytes are read, so a large unread tail is consumed over several runs; `partial` is true then.
    // Returns { buf, from, size, rotated, partial, headAt(n) } or null with the coverage counters set. `headAt(n)` is the
    // SHA-256 of the first n bytes of the file, n >= from, from the bytes that were read.
    readFrom(file, from, expectHead, cov) {
      let fd;
      try {
        fd = fs.openSync(file, "r");
      } catch {
        cov.missing++;
        return null;
      }
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) {
          cov.missing++;
          return null;
        }
        const room = Math.min(lim.maxFileBytes, lim.maxBytes - bytes);
        if (room <= 0 || records >= lim.maxRecords) {
          cov.truncated++;
          return null;
        }
        let start = from;
        let rotated = false;
        let hash = crypto.createHash("sha256");
        if (start > 0) {
          const ok = st.size >= start && hashInto(fd, hash, start) && hash.copy().digest("hex") === expectHead;
          if (!ok) {
            start = 0;
            rotated = true;
            hash = crypto.createHash("sha256");
          }
        }
        const want = st.size - start;
        const n = Math.min(want, room);
        const buf = Buffer.alloc(n);
        let got = 0;
        while (got < n) {
          const r = fs.readSync(fd, buf, got, n - got, start + got);
          if (r === 0) break;
          got += r;
        }
        bytes += got;
        cov.bytes += got;
        cov.files++;
        const partial = n < want;
        if (partial) cov.truncated++;
        const data = buf.subarray(0, got);
        return { buf: data, from: start, size: st.size, rotated, partial, headAt: (k) => hash.copy().update(data.subarray(0, k - start)).digest("hex") };
      } catch {
        cov.missing++;
        return null;
      } finally {
        fs.closeSync(fd);
      }
    },
    // One record is about to be taken; false once the limit is reached.
    take(cov) {
      if (records >= lim.maxRecords) {
        cov.truncated++;
        return false;
      }
      records++;
      cov.records++;
      return true;
    },
    elapsedMs: () => now() - startedAt,
    // The first spent limit, or null. Checked before more work starts.
    spent() {
      if (now() - startedAt >= lim.maxElapsedMs) return "maxElapsedMs";
      if (bytes >= lim.maxBytes) return "maxBytes";
      if (records >= lim.maxRecords) return "maxRecords";
      return null;
    },
    // One synchronous check-and-take of a worker slot: `{ ok: true, release }` or `{ ok: false, reason }`.
    admit() {
      const reason = this.spent() ?? (running >= lim.maxConcurrency ? "maxConcurrency" : null);
      if (reason) return { ok: false, reason };
      running++;
      let done = false;
      return {
        ok: true,
        release() {
          if (!done) {
            done = true;
            running--;
          }
        },
      };
    },
    outputFits: (n) => n <= lim.maxOutputBytes,
  };
}
