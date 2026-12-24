import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { gen, makeRepo, makeState, put, read, runRec, store, useEvaTmp } from "./eva-report-helper.mjs";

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
  // A larger limit never fails where a smaller one passes, so a binary search finds the same limit as a scan from 1.
  let probes = 0;
  const passes = async (limit) => (await gen({ repo, stateDir, storeDir: store(`probe-${probes++}`), rest: { limits: { maxRecords: limit } } })).complete;
  let lo = 1;
  let hi = 399;
  assert.ok(await passes(hi));
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (await passes(mid)) hi = mid;
    else lo = mid + 1;
  }
  const limit = lo;
  assert.ok(limit === 1 || !(await passes(limit - 1)));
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
