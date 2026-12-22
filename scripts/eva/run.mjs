// Eva collector harness: runs in-process collectors under one shared budget (scripts/eva/budget.mjs), cancels only the
// workers it made, and writes only to the Eva store and a per-run scratch directory (workflow/spec/report.md, "Run budget").
// Offline: it makes no network call, imports no engine code and never touches the engine state directory.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createBudget, resolveLimits } from "./budget.mjs";
import { atomicWrite, guardWrite } from "./fsutil.mjs";

export { guardWrite };
export const REPORT_VERSION = 1;
export const DEFAULT_STORE_DIR = ".apm/eva";
export const DEFAULT_SCRATCH_ROOT = ".apm/tmp/eva";

const newCov = () => ({ files: 0, records: 0, bytes: 0, missing: 0, invalid: 0, truncated: 0, afterCutoff: 0, nulled: 0 });

// collectors: [{ id, version, dependsOn?, run(ctx) }]. ctx: { signal, read(file), readFrom(file, from, expectHead), take(), scratch(rel, data), coverage, results }.
// `dependsOn` lists the ids of earlier collectors. The collector starts after they finish, and `ctx.results[id]` holds each result.
// A dependency that does not end `ok` leaves the collector `notStarted` with the reason `dependency:<id>`.
// Returns { complete, reason?, collectors: [{ id, version, status, reason?, coverage }], files }.
// With `write: false` the harness writes no report file: it returns `report` (complete run) or `incomplete`, and the caller commits them.
export async function runCollectors({
  snapshot,
  collectors,
  limits = {},
  budget = null,
  storeDir = DEFAULT_STORE_DIR,
  scratchRoot = DEFAULT_SCRATCH_ROOT,
  signal = null,
  runId = crypto.randomBytes(6).toString("hex"),
  now = Date.now,
  write = true,
  io: ioOverride = {},
} = {}) {
  // The file operations of the report write; tests replace them to fail a write or to check the order.
  const io = { rename: fs.renameSync, write: fs.writeSync, fsync: fs.fsyncSync, ...ioOverride };
  if (!snapshot || typeof snapshot.revision !== "string") throw new Error("a snapshot is required");
  const ids = collectors.map((c) => c.id);
  if (new Set(ids).size !== ids.length) throw new Error("collector ids must be unique");
  collectors.forEach((c, i) => {
    for (const d of c.dependsOn ?? []) {
      if (!ids.slice(0, i).includes(d)) throw new Error(`collector ${c.id} depends on ${d}, which must be listed before it`);
    }
  });
  const b = budget ?? createBudget(resolveLimits(limits), now);
  const lim = b.limits;
  const store = path.resolve(storeDir);
  if (typeof runId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(runId)) throw new Error("runId must be 1-64 letters, digits, _ or -");
  const root = path.resolve(scratchRoot);
  const scratch = path.join(root, runId);
  fs.mkdirSync(store, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  guardWrite(root, scratch);
  fs.mkdirSync(scratch); // refuses a scratch directory that already exists, so a run never reuses or removes another run's files

  const rows = collectors.map((c) => ({ id: c.id, version: c.version ?? 1, status: "notStarted", reason: "notStarted", coverage: newCov(), result: null }));
  const controllers = new Set(); // only the workers this run made
  const running = new Set();
  const settled = new Map(); // collector id -> promise that resolves once its row is final
  const abortAll = (reason, except = null) => {
    for (const w of controllers) if (w !== except && !w.signal.aborted) w.abort(reason);
  };
  const onOuterAbort = () => abortAll("cancelled");
  signal?.addEventListener("abort", onOuterAbort);
  // setTimeout treats a delay above 2^31-1 as 1 ms, so a very large limit must not reach it unchanged.
  const remaining = Math.min(2 ** 31 - 1, Math.max(0, lim.maxElapsedMs - b.elapsedMs()));
  // The timer latches the deadline: admission does not rely on the clock agreeing with the timer.
  let deadlineHit = false;
  const timer = setTimeout(() => {
    deadlineHit = true;
    abortAll("budget:maxElapsedMs");
  }, remaining);

  function start(c, row, slot) {
    const ctl = new AbortController();
    controllers.add(ctl);
    let live = true; // a late write or result from an abandoned worker is dropped
    const alive = () => {
      // An aborted worker may not use the budget or the scratch directory, even before the race settles.
      if (!live || ctl.signal.aborted) throw new Error("worker is no longer part of this run");
    };
    const cov = row.coverage;
    const exhausted = () => {
      const spent = b.spent();
      // The worker that spent the limit finishes with what it has (coverage marks it partial); the others stop.
      if (spent && spent !== "maxElapsedMs") abortAll(`budget:${spent}`, ctl);
    };
    const results = Object.fromEntries((c.dependsOn ?? []).map((d) => [d, rows.find((r) => r.id === d).result]));
    const ctx = {
      signal: ctl.signal,
      coverage: cov,
      results,
      read(file) {
        alive();
        const text = b.read(file, cov);
        exhausted();
        return text;
      },
      readFrom(file, from, expectHead) {
        alive();
        const r = b.readFrom(file, from, expectHead, cov);
        exhausted();
        return r;
      },
      take() {
        alive();
        const ok = b.take(cov);
        exhausted();
        return ok;
      },
      scratch(rel, data) {
        alive();
        const target = guardWrite(scratch, path.join(scratch, rel));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(guardWrite(scratch, target), data);
      },
    };
    const aborted = new Promise((resolve) => {
      const done = () => resolve({ aborted: ctl.signal.reason });
      if (ctl.signal.aborted) done();
      else ctl.signal.addEventListener("abort", done, { once: true });
    });
    const work = (async () => c.run(ctx))().then(
      (result) => ({ result }),
      (error) => ({ error }),
    );
    row.status = "running";
    const p = Promise.race([work, aborted]).then((out) => {
      live = false;
      controllers.delete(ctl);
      slot.release();
      running.delete(p);
      if (out.aborted !== undefined) {
        row.status = "cancelled";
        row.reason = String(out.aborted).startsWith("budget:") ? out.aborted : "cancelled";
      } else if (out.error) {
        row.status = "error";
        row.reason = "error";
      } else {
        row.result = out.result ?? null;
        row.status = cov.truncated > 0 ? "partial" : "ok";
        row.reason = cov.truncated > 0 ? "budget:truncated" : null;
      }
    });
    running.add(p);
    settled.set(c.id, p);
  }

  try {
    for (let i = 0; i < collectors.length; i++) {
      for (;;) {
        if (signal?.aborted) {
          for (let j = i; j < collectors.length; j++) rows[j].reason = "cancelled";
          i = collectors.length;
          break;
        }
        const deps = collectors[i].dependsOn ?? [];
        if (deps.length > 0) {
          await Promise.all(deps.map((d) => settled.get(d)));
          if (signal?.aborted) continue; // the abort check above marks the rest cancelled
          const bad = deps.find((d) => rows.find((r) => r.id === d).status !== "ok");
          if (bad) {
            rows[i].reason = `dependency:${bad}`;
            break;
          }
        }
        const slot = deadlineHit ? { ok: false, reason: "maxElapsedMs" } : b.admit();
        if (slot.ok) {
          start(collectors[i], rows[i], slot);
          break;
        }
        if (slot.reason === "maxConcurrency" && running.size > 0) {
          await Promise.race([...running]);
          continue;
        }
        for (let j = i; j < collectors.length; j++) rows[j].reason = `budget:${slot.reason}`;
        i = collectors.length;
        break;
      }
    }
    await Promise.all([...running]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onOuterAbort);
  }

  const outRows = rows.map((r) => ({ id: r.id, version: r.version, status: r.status, ...(r.reason ? { reason: r.reason } : {}), coverage: r.coverage }));
  let complete = rows.every((r) => r.status === "ok");
  let reason = null;
  let text = null;
  let report = null;
  if (complete) {
    report = {
      v: REPORT_VERSION,
      kind: "eva.report",
      snapshot: snapshot.revision,
      coverage: { complete: true, collectors: outRows },
      collectors: rows.map((r) => ({ id: r.id, version: r.version, result: r.result })),
    };
    text = `${JSON.stringify(report, null, 2)}\n`;
    if (write && !b.outputFits(Buffer.byteLength(text))) {
      complete = false;
      reason = "budget:maxOutputBytes";
    }
  }
  const incomplete = complete
    ? null
    : { v: REPORT_VERSION, kind: "eva.incomplete", snapshot: snapshot.revision, coverage: { complete: false, ...(reason ? { reason } : {}), collectors: outRows } };
  const files = [];
  try {
    if (write) {
      if (complete) {
        atomicWrite(store, "report.json", text, io);
        files.push("report.json");
        fs.rmSync(guardWrite(store, path.join(store, "incomplete.json")), { force: true });
      } else {
        atomicWrite(store, "incomplete.json", `${JSON.stringify(incomplete, null, 2)}\n`, io);
        files.push("incomplete.json");
      }
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  return { complete, ...(reason ? { reason } : {}), collectors: outRows, files, ...(!write ? { report, incomplete } : {}) };
}
