import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { addPrevious, gen, makeRepo, makeState, put, read, runRec, store, useEvaTmp } from "./eva-report-helper.mjs";

useEvaTmp();

const PREV_IDS = ["ci-recovery", "quality", "intervention", "permissions", "failures"];

// Two more runs in [2026-12-06, 2026-12-08): only the snapshot of the previous window reads them (its lookback).
function addBeforePrevious(dir) {
  for (const id of ["b1", "b2", "b3"]) put(dir, { [`runs/2026-12-07/${id}.json`]: JSON.stringify(runRec(id, "implementer", "done", null, "2026-12-07T07:00:00Z")) });
  return dir;
}

test("AC-6: an exhausted budget in the previous window keeps the pair and commits nothing", async () => {
  const repo = makeRepo();
  const stateDir = makeState();
  // The smallest record limit that the run passes without the data that only the previous window reads.
  let limit = 1;
  for (; limit < 400; limit++) {
    const r = await gen({ repo, stateDir, storeDir: store(`probe-${limit}`), rest: { limits: { maxRecords: limit } } });
    if (r.complete) break;
  }
  assert.ok(limit < 400);
  await gen({ repo, stateDir });
  const before = { report: read("report.json"), summary: read("summary.md") };
  const samples = fs.readdirSync(path.join(store(), "history", "samples")).length;
  addBeforePrevious(stateDir);
  const r = await gen({ repo, stateDir, rest: { limits: { maxRecords: limit } } });
  assert.equal(r.complete, false);
  const inc = JSON.parse(read("incomplete.json"));
  assert.match(inc.coverage.reason, /^budget:/);
  // The file says that the previous window failed: its five collectors and the mark.
  assert.equal(inc.window, "previous");
  assert.deepEqual(inc.coverage.collectors.map((c) => c.id), PREV_IDS);
  assert.equal(read("report.json"), before.report);
  assert.equal(read("summary.md"), before.summary);
  assert.equal(fs.readdirSync(path.join(store(), "history", "samples")).length, samples);
});

test("AC-6: a run cancelled during the previous window keeps the pair and says which window stopped", async () => {
  const repo = makeRepo();
  const stateDir = addPrevious(makeState());
  await gen({ repo, stateDir });
  const before = read("report.json");
  // A signal that reports "aborted" from its k-th read on. Some k falls in the previous window.
  let found = null;
  for (let k = 1; k < 80 && !found; k++) {
    let n = 0;
    const signal = { get aborted() { return ++n > k; }, addEventListener() {}, removeEventListener() {} };
    const r = await gen({ repo, stateDir, rest: { signal } });
    if (!r.complete) {
      const inc = JSON.parse(read("incomplete.json"));
      if (inc.window === "previous") found = inc;
    }
  }
  assert.ok(found, "a cancel reached the previous window");
  assert.equal(found.coverage.reason, "cancelled");
  assert.equal(read("report.json"), before);
});

test("an output that is too large because of the previous window commits nothing to the history", async () => {
  const repo = makeRepo();
  const stateDir = addPrevious(makeState());
  // The largest output limit that fails: find the size of a complete report, then stay under it.
  await gen({ repo, stateDir, storeDir: store("full") });
  const size = Buffer.byteLength(read("report.json", store("full")));
  const r = await gen({ repo, stateDir, rest: { limits: { maxOutputBytes: size - 1 } } });
  assert.equal(r.complete, false);
  assert.equal(JSON.parse(read("incomplete.json")).coverage.reason, "budget:maxOutputBytes");
  assert.equal(fs.existsSync(path.join(store(), "history", "samples")), false);
  assert.equal(fs.existsSync(path.join(store(), "history", "checkpoints")), false);
});

test("default limits complete a two-window run whose snapshots read more than 64 MiB", async () => {
  const repo = makeRepo();
  const stateDir = addPrevious(makeState());
  const pad = "x".repeat(6 * 1024 * 1024);
  const archive = (id, at) => JSON.stringify({ v: 1, day: at.slice(0, 10), runs: { [id]: { ...runRec(id, "implementer", "done", null, at), pad } } });
  const eventLine = `${JSON.stringify({ kind: "noop", pad })}\n`;
  // Each archive and event file is ~6 MiB (under maxFileBytes = 8 MiB).
  // Current window [2026-12-10, 2026-12-12) reads lookback [2026-12-08, 2026-12-12): ~48 MiB.
  // Previous window [2026-12-08, 2026-12-10) reads lookback [2026-12-06, 2026-12-10): ~48 MiB.
  // Together the two snapshots read ~96 MiB (> 64 MiB) while each window stays under 64 MiB.
  for (const day of ["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) {
    put(stateDir, { [`runs/archive/${day}.json`]: archive(`arch-${day}`, `${day}T05:00:00Z`) });
    fs.appendFileSync(path.join(stateDir, "events", `${day}.jsonl`), eventLine);
  }
  const r = await gen({ repo, stateDir });
  assert.equal(r.complete, true);
  const report = JSON.parse(read("report.json"));
  const snapBytes = (s) => s.runs.bytes + s.events.bytes + s.decisions.bytes;
  const currentBytes = snapBytes(report.snapshotCoverage);
  const previousBytes = snapBytes(report.previous.snapshotCoverage);
  assert.ok(currentBytes < 64 * 1024 * 1024, `current window stays under 64 MiB: ${currentBytes}`);
  assert.ok(currentBytes + previousBytes > 64 * 1024 * 1024, `both windows exceed 64 MiB: ${currentBytes + previousBytes}`);
});
