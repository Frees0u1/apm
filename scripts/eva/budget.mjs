// Eva shared run budget: one pool of limits for the snapshot read and for every collector of a run.
// Offline: it touches only the files it is asked to read (workflow/spec/report.md, "Run budget").
import fs from "node:fs";

export const DEFAULT_LIMITS = {
  maxBytes: 64 * 1024 * 1024,
  maxFileBytes: 8 * 1024 * 1024,
  maxRecords: 100_000,
  maxElapsedMs: 60_000,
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
