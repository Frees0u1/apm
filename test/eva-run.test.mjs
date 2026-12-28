import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createBudget, DEFAULT_LIMITS } from "../scripts/eva/budget.mjs";
import { guardWrite, runCollectors } from "../scripts/eva/run.mjs";
import { DEFAULT_LIMITS as SNAP_LIMITS, readSnapshot } from "../scripts/eva/snapshot.mjs";

const snapshot = { revision: "abc123" };
let tmp;
let store;
let scratchRoot;
let netCalls;
const saved = {};

// Hash of every file under `dir` (names and bytes), to show a tree did not change.
function hashTree(dir) {
  const h = crypto.createHash("sha256");
  const walk = (d) => {
    for (const n of fs.readdirSync(d).sort()) {
      const p = path.join(d, n);
      if (fs.statSync(p).isDirectory()) walk(p);
      else h.update(path.relative(dir, p)).update(fs.readFileSync(p));
    }
  };
  walk(dir);
  return h.digest("hex");
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eva-run-"));
  store = path.join(tmp, "store");
  scratchRoot = path.join(tmp, "scratch");
  netCalls = 0;
  const trap = () => {
    netCalls++;
    throw new Error("network is not allowed in this test");
  };
  saved.fetch = globalThis.fetch;
  globalThis.fetch = trap;
});

afterEach(() => {
  globalThis.fetch = saved.fetch;
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(netCalls, 0);
});

const run = (collectors, extra = {}) => runCollectors({ snapshot, collectors, storeDir: store, scratchRoot, ...extra });
const ok = (id, value = id) => ({ id, version: 1, run: async () => value });
const reportPath = () => path.join(store, "report.json");

test("the shared limits keep the snapshot defaults and add three", () => {
  assert.deepEqual(Object.keys(DEFAULT_LIMITS), ["maxBytes", "maxFileBytes", "maxRecords", "maxElapsedMs", "maxConcurrency", "maxOutputBytes"]);
  assert.equal(SNAP_LIMITS, DEFAULT_LIMITS);
});

test("a complete run writes report.json and removes the scratch directory", async () => {
  const c = { id: "a", version: 2, run: async (ctx) => (ctx.scratch("x/y.txt", "hi"), "done") };
  const r = await run([c, ok("b")]);
  assert.equal(r.complete, true);
  const report = JSON.parse(fs.readFileSync(reportPath(), "utf8"));
  assert.equal(report.coverage.complete, true);
  assert.deepEqual(report.collectors, [{ id: "a", version: 2, result: "done" }, { id: "b", version: 1, result: "b" }]);
  assert.deepEqual(fs.readdirSync(scratchRoot), []);
  assert.deepEqual(fs.readdirSync(store), ["report.json"]);
});

test("more collectors than slots never run more than maxConcurrency at once", async () => {
  let now = 0;
  let max = 0;
  const mk = (id) => ({
    id,
    run: async () => {
      now++;
      max = Math.max(max, now);
      await new Promise((r) => setTimeout(r, 5));
      now--;
    },
  });
  const r = await run(["a", "b", "c", "d", "e"].map(mk), { limits: { maxConcurrency: 2 } });
  assert.equal(r.complete, true);
  assert.equal(max, 2);
});

test("maxConcurrency 0 admits nothing and records each collector", async () => {
  const r = await run([ok("a"), ok("b")], { limits: { maxConcurrency: 0 } });
  assert.equal(r.complete, false);
  assert.deepEqual(r.collectors.map((c) => [c.status, c.reason]), [["notStarted", "budget:maxConcurrency"], ["notStarted", "budget:maxConcurrency"]]);
});

test("an exhausted record limit marks the collector partial and starts no more", async () => {
  const taker = { id: "t", run: async (ctx) => [ctx.take(), ctx.take(), ctx.take()] };
  const r = await run([taker, ok("later")], { limits: { maxRecords: 2, maxConcurrency: 1 } });
  assert.equal(r.complete, false);
  assert.equal(r.collectors[0].status, "partial");
  assert.equal(r.collectors[0].reason, "budget:truncated");
  assert.deepEqual([r.collectors[1].status, r.collectors[1].reason], ["notStarted", "budget:maxRecords"]);
});

test("an exhausted byte limit stops the collectors after it", async () => {
  const f = path.join(tmp, "data.txt");
  fs.writeFileSync(f, "0123456789");
  const reader = { id: "r", run: async (ctx) => ctx.read(f) };
  const r = await run([reader, ok("later")], { limits: { maxBytes: 10, maxConcurrency: 1 } });
  assert.equal(r.collectors[0].status, "ok");
  assert.equal(r.collectors[0].coverage.bytes, 10);
  assert.deepEqual([r.collectors[1].status, r.collectors[1].reason], ["notStarted", "budget:maxBytes"]);
  assert.equal(r.complete, false);
});

test("a very large time limit does not fire the deadline early", async () => {
  const slow = { id: "s", run: async () => new Promise((r) => setTimeout(() => r("done"), 30)) };
  const r = await run([slow], { limits: { maxElapsedMs: Number.MAX_SAFE_INTEGER } });
  assert.equal(r.complete, true);
});

test("a spent elapsed limit starts no more workers (injected clock)", async () => {
  let t = 0;
  const first = { id: "a", run: async () => void (t += 100) };
  const r = await run([first, ok("b")], { limits: { maxElapsedMs: 50, maxConcurrency: 1 }, now: () => t });
  assert.equal(r.collectors[0].status, "ok");
  assert.deepEqual([r.collectors[1].status, r.collectors[1].reason], ["notStarted", "budget:maxElapsedMs"]);
});

test("the deadline cancels a worker that ignores the abort and drops its late writes", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  let lateError = null;
  let started = 0;
  let lateAttempted;
  const lateDone = new Promise((r) => (lateAttempted = r));
  const stubborn = {
    id: "s",
    run: async (ctx) => {
      started++;
      await gate; // ignores ctx.signal
      try {
        ctx.scratch("late.txt", "x");
      } catch (e) {
        lateError = e;
      }
      lateAttempted();
      return "late";
    },
  };
  // A frozen budget clock: slow setup under load cannot spend the budget before admission.
  // Only the deadline timer ends the run.
  const r = await run([stubborn], { limits: { maxElapsedMs: 20 }, now: () => 0 });
  assert.equal(started, 1);
  assert.deepEqual([r.collectors[0].status, r.collectors[0].reason], ["cancelled", "budget:maxElapsedMs"]);
  release();
  await lateDone;
  assert.match(lateError.message, /no longer part of this run/);
  assert.equal(fs.existsSync(reportPath()), false);
  assert.deepEqual(fs.readdirSync(scratchRoot), []);
});

test("an outer abort cancels only the harness workers", async () => {
  const outside = new AbortController();
  const outer = new AbortController();
  const waits = (id) => ({ id, run: (ctx) => new Promise((_, rej) => ctx.signal.addEventListener("abort", () => rej(new Error("aborted")))) });
  const p = run([waits("a"), waits("b")], { signal: outer.signal });
  await new Promise((r) => setTimeout(r, 10));
  outer.abort();
  const r = await p;
  assert.deepEqual(r.collectors.map((c) => [c.status, c.reason]), [["cancelled", "cancelled"], ["cancelled", "cancelled"]]);
  assert.equal(outside.signal.aborted, false);
});

test("a collector that throws is an error without its message", async () => {
  const bad = { id: "bad", run: async () => { throw new Error("/home/someone/secret"); } };
  const r = await run([bad, ok("good")]);
  assert.deepEqual([r.collectors[0].status, r.collectors[0].reason], ["error", "error"]);
  assert.equal(r.collectors[1].status, "ok");
  assert.equal(fs.readFileSync(path.join(store, "incomplete.json"), "utf8").includes("secret"), false);
});

test("an incomplete run keeps the last good report byte for byte, and a later complete run recovers", async () => {
  await run([ok("a")]);
  const before = fs.readFileSync(reportPath());
  const r = await run([ok("a"), { id: "bad", run: async () => { throw new Error("x"); } }]);
  assert.equal(r.complete, false);
  assert.deepEqual(fs.readFileSync(reportPath()), before);
  const inc = JSON.parse(fs.readFileSync(path.join(store, "incomplete.json"), "utf8"));
  assert.equal(inc.coverage.complete, false);
  assert.deepEqual(inc.coverage.collectors.map((c) => c.id), ["a", "bad"]);
  const again = await runCollectors({ snapshot: { revision: "next" }, collectors: [ok("a")], storeDir: store, scratchRoot });
  assert.equal(again.complete, true);
  assert.equal(JSON.parse(fs.readFileSync(reportPath(), "utf8")).snapshot, "next");
  assert.equal(fs.existsSync(path.join(store, "incomplete.json")), false);
});

test("output over maxOutputBytes is incomplete and leaves the report alone", async () => {
  await run([ok("a")]);
  const before = fs.readFileSync(reportPath());
  const r = await run([ok("big", "x".repeat(500))], { limits: { maxOutputBytes: 100 } });
  assert.equal(r.complete, false);
  assert.equal(r.reason, "budget:maxOutputBytes");
  assert.deepEqual(fs.readFileSync(reportPath()), before);
  assert.equal(JSON.parse(fs.readFileSync(path.join(store, "incomplete.json"), "utf8")).coverage.reason, "budget:maxOutputBytes");
});

test("a failed rename leaves the old report and no temp file", async () => {
  await run([ok("a")]);
  const before = fs.readFileSync(reportPath());
  const io = { rename: () => { throw new Error("rename failed"); } };
  await assert.rejects(run([ok("b")], { io }), /rename failed/);
  assert.deepEqual(fs.readFileSync(reportPath()), before);
  assert.deepEqual(fs.readdirSync(store), ["report.json"]);
  assert.deepEqual(fs.readdirSync(scratchRoot), []);
});

test("the write guard refuses .. paths and symlink escapes", async () => {
  const root = path.join(tmp, "root");
  const outside = path.join(tmp, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(root, "link"));
  assert.doesNotThrow(() => guardWrite(root, path.join(root, "a/b.txt")));
  assert.throws(() => guardWrite(root, path.join(root, "../outside/x")), /refused/);
  assert.throws(() => guardWrite(root, path.join(root, "link/x.txt")), /refused/);
  assert.throws(() => guardWrite(root, "/etc/passwd"), /refused/);
  const esc = { id: "e", run: async (ctx) => ctx.scratch("../../escape.txt", "x") };
  const link = { id: "l", run: async (ctx) => { fs.symlinkSync(outside, path.join(scratchRoot, "unused"), "dir"); ctx.scratch("../unused/x.txt", "x"); } };
  const r = await run([esc, link]);
  assert.deepEqual(r.collectors.map((c) => c.status), ["error", "error"]);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(fs.existsSync(path.join(tmp, "escape.txt")), false);
});

test("snapshot read and collectors draw from one budget; the state directory is unchanged", async () => {
  const state = path.join(tmp, "state");
  fs.mkdirSync(path.join(state, "runs", "2026-12-01"), { recursive: true });
  fs.writeFileSync(path.join(state, "runs", "2026-12-01", "r1.json"), JSON.stringify({ run: "r1", times: { admitted: "2026-12-01T01:00:00Z" } }));
  const before = hashTree(state);
  const budget = createBudget({ ...DEFAULT_LIMITS, maxRecords: 1 });
  const snap = readSnapshot(state, { since: "2026-12-01T00:00:00Z", until: "2026-12-02T00:00:00Z", budget });
  assert.equal(snap.runs.length, 1);
  const r = await run([ok("a")], { budget });
  assert.equal(r.complete, false);
  assert.equal(r.collectors[0].reason, "budget:maxRecords");
  assert.equal(hashTree(state), before);
});

test("the deadline latches: a collector waiting for a slot is not started after the timer fired", async () => {
  let started = 0;
  const never = (id) => ({ id, run: () => { started++; return new Promise(() => {}); } });
  const r = await run([never("a"), never("b")], { limits: { maxElapsedMs: 20, maxConcurrency: 1 }, now: () => 0 });
  assert.equal(started, 1);
  assert.deepEqual(r.collectors.map((c) => [c.status, c.reason]), [["cancelled", "budget:maxElapsedMs"], ["notStarted", "budget:maxElapsedMs"]]);
});

test("a dangling symlink is refused, so no file is created outside the roots", async () => {
  const root = path.join(tmp, "root");
  const outside = path.join(tmp, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.symlinkSync(path.join(outside, "new.txt"), path.join(root, "out"));
  assert.throws(() => guardWrite(root, path.join(root, "out")), /refused/);
  const w = { id: "w", run: async (ctx) => { fs.symlinkSync(path.join(outside, "new.txt"), path.join(scratchRoot, "dangling-run", "out")); ctx.scratch("out", "x"); } };
  const r = await run([w], { runId: "dangling-run" });
  assert.equal(r.collectors[0].status, "error");
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("runId is validated and a scratch directory that exists is never reused or removed", async () => {
  fs.mkdirSync(path.join(scratchRoot, "other"), { recursive: true });
  fs.writeFileSync(path.join(scratchRoot, "other", "keep.txt"), "keep");
  for (const bad of ["..", "", ".", "a/b", "x".repeat(65)]) await assert.rejects(run([ok("a")], { runId: bad }), /runId/);
  await assert.rejects(run([ok("a")], { runId: "other" }), /EEXIST/);
  assert.equal(fs.readFileSync(path.join(scratchRoot, "other", "keep.txt"), "utf8"), "keep");
  assert.equal(fs.existsSync(tmp), true);
});

test("an aborted worker cannot spend the budget, so it cannot change another worker's result", async () => {
  const b = {
    id: "b",
    run: async (ctx) => {
      await new Promise((r) => setTimeout(r, 5));
      ctx.take();
      ctx.take();
      return "b";
    },
  };
  let cleanupError = null;
  const c = {
    id: "c",
    run: (ctx) =>
      new Promise((_, rej) =>
        ctx.signal.addEventListener("abort", () => {
          try {
            ctx.take();
          } catch (e) {
            cleanupError = e;
          }
          rej(new Error("aborted"));
        }),
      ),
  };
  const r = await run([b, c], { limits: { maxRecords: 1, maxConcurrency: 2 } });
  assert.deepEqual([r.collectors[0].status, r.collectors[1].status], ["partial", "cancelled"]);
  assert.match(cleanupError.message, /no longer part of this run/);
});

test("a write that fails half way leaves no temp file and the old report", async () => {
  await run([ok("a")]);
  const before = fs.readFileSync(reportPath());
  const io = {
    write: (fd, text) => {
      fs.writeSync(fd, text.slice(0, 5)); // a partial file is on disk when the write fails
      throw new Error("disk full");
    },
  };
  await assert.rejects(run([ok("b")], { io }), /disk full/);
  assert.deepEqual(fs.readFileSync(reportPath()), before);
  assert.deepEqual(fs.readdirSync(store), ["report.json"]);
});

test("the report is flushed before the rename", async () => {
  const calls = [];
  const io = {
    write: (fd, text) => (calls.push("write"), fs.writeSync(fd, text)),
    fsync: (fd) => (calls.push("fsync"), fs.fsyncSync(fd)),
    rename: (a, b) => (calls.push("rename"), fs.renameSync(a, b)),
  };
  await run([ok("a")], { io });
  assert.deepEqual(calls, ["write", "fsync", "rename"]);
});

test("a file over maxFileBytes is truncated coverage; the sibling worker is not aborted", async () => {
  const big = path.join(tmp, "big.txt");
  fs.writeFileSync(big, "x".repeat(50));
  const reader = { id: "r", run: async (ctx) => ctx.read(big) };
  const sibling = { id: "s", run: async () => new Promise((r) => setTimeout(() => r("s"), 20)) };
  const r = await run([reader, sibling], { limits: { maxFileBytes: 10 } });
  assert.deepEqual(r.collectors.map((c) => c.status), ["partial", "ok"]);
  assert.equal(r.collectors[0].coverage.truncated, 1);
});

test("a spent byte limit aborts the sibling workers with its own reason", async () => {
  const f = path.join(tmp, "data.txt");
  fs.writeFileSync(f, "0123456789");
  const reader = { id: "r", run: async (ctx) => (await new Promise((res) => setTimeout(res, 5)), ctx.read(f)) };
  const sibling = { id: "s", run: (ctx) => new Promise((_, rej) => ctx.signal.addEventListener("abort", () => rej(new Error("aborted")))) };
  const r = await run([reader, sibling], { limits: { maxBytes: 10, maxConcurrency: 2 } });
  assert.deepEqual(r.collectors.map((c) => [c.status, c.reason ?? null]), [["ok", null], ["cancelled", "budget:maxBytes"]]);
});

test("the harness and the budget import no network or engine module", () => {
  for (const f of ["run.mjs", "budget.mjs"]) {
    const src = fs.readFileSync(new URL(`../scripts/eva/${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /from "node:(net|http|https|http2|dgram|tls|child_process)"|workflow\/lib/);
  }
});

test("the harness writes only inside its two roots", async () => {
  const work = path.join(tmp, "work");
  fs.mkdirSync(work);
  const marker = path.join(work, "keep.txt");
  fs.writeFileSync(marker, "keep");
  const before = hashTree(work);
  await run([{ id: "a", run: async (ctx) => ctx.scratch("n.txt", "x") }]);
  assert.equal(hashTree(work), before);
  assert.deepEqual(fs.readdirSync(tmp).sort(), ["scratch", "store", "work"]);
});

test("a dependent collector starts after its dependencies and reads their results", async () => {
  let order = "";
  const slow = { id: "a", run: async () => (await new Promise((r) => setTimeout(r, 20)), (order += "a"), { n: 1 }) };
  const dep = {
    id: "b",
    dependsOn: ["a"],
    run: async (ctx) => {
      order += "b";
      return { seen: ctx.results.a };
    },
  };
  const r = await run([slow, dep]);
  assert.equal(r.complete, true);
  assert.equal(order, "ab");
  assert.deepEqual(JSON.parse(fs.readFileSync(reportPath(), "utf8")).collectors[1].result, { seen: { n: 1 } });
});

test("a dependency that is not ok leaves the dependent notStarted with the reason dependency:<id>", async () => {
  let started = false;
  const bad = { id: "a", run: async () => { throw new Error("x"); } };
  const dep = { id: "b", dependsOn: ["a"], run: async () => (started = true) };
  const r = await run([bad, dep]);
  assert.equal(started, false);
  assert.equal(r.complete, false);
  assert.deepEqual(r.collectors.map((c) => [c.id, c.status, c.reason]), [["a", "error", "error"], ["b", "notStarted", "dependency:a"]]);
});

test("a dependency that is listed after the dependent is refused", async () => {
  await assert.rejects(run([{ id: "b", dependsOn: ["a"], run: async () => 1 }, ok("a")]), /must be listed before/);
});

test("write: false writes no report file and returns the report", async () => {
  const r = await run([ok("a")], { write: false });
  assert.equal(r.complete, true);
  assert.deepEqual(r.files, []);
  assert.equal(r.report.collectors[0].id, "a");
  assert.equal(fs.existsSync(reportPath()), false);
});
