import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { addPrevious, gen, makeRepo, makeState, put, read, runRec, store, useEvaTmp } from "./eva-report-helper.mjs";

useEvaTmp();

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

test("the default record limit covers both windows together", async () => {
  const repo = makeRepo();
  const stateDir = addPrevious(makeState());
  // Only the previous window reads Dec 7. The current lookback starts on Dec 8.
  for (const [day, count] of [["2026-12-07", 45_000], ["2026-12-11", 60_000]]) {
    const event = { at: `${day}T10:00:00Z`, kind: "merged", pr: 8, issue: 6, sha: "abcdef1234567", base: "main" };
    const events = `${JSON.stringify(event)}\n`.repeat(count);
    fs.appendFileSync(path.join(stateDir, "events", `${day}.jsonl`), events);
  }
  const result = await gen({ repo, stateDir });
  assert.equal(result.complete, true, result.reason);
  const report = JSON.parse(read("report.json"));
  const records = ({ snapshotCoverage, coverage }) =>
    [...Object.values(snapshotCoverage), ...coverage.collectors.map((c) => c.coverage)]
      .reduce((sum, c) => sum + c.records, 0);
  const current = records(report);
  const previous = records(report.previous);
  assert.ok(current < 100_000 && previous < 100_000);
  assert.ok(current + previous > 100_000);

  const limited = await gen({ repo, stateDir, rest: { limits: { maxRecords: 100_000 } } });
  assert.equal(limited.reason, "budget:maxRecords");
  assert.equal(JSON.parse(read("incomplete.json")).window, "previous");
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
