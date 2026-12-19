// One tick reads each run record from disk at most once (the per-tick run cache, state/common.mjs runs.withCache).
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { issue, setup } from "./engine-tick-helper.mjs";

test("tick: each run record is read from disk at most once per tick (AC-2)", async (t) => {
  const { engine } = setup(t, { issues: [issue(12, ["Backlog"]), issue(13, ["Backlog"]), issue(14, ["Backlog"])] });
  const T0 = engine.now();
  // Settled runs: terminal and routed, so no step writes them and every read in the tick is a read of the run space.
  for (let i = 1; i <= 6; i += 1) {
    const rec = runs.newRun({ issue: 10 + (i % 3), role: "planner", run: `done${i}` }, T0 - 3_600_000);
    engine.state.runs.create({ ...rec, state: "recorded", routed: { at: new Date(T0).toISOString(), next: "none" } });
  }
  await tick(engine); // a first tick settles what it settles
  const reads = new Map();
  const real = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...rest) => {
    if (typeof file === "string" && /[\\/]runs[\\/]\d{4}-\d{2}-\d{2}[\\/][^\\/]+\.json$/.test(file)) reads.set(file, (reads.get(file) ?? 0) + 1);
    return real(file, ...rest);
  });
  const result = await tick(engine);
  assert.deepEqual(result.errors, []);
  assert.ok(reads.size >= 6, `the tick read the run files (${reads.size})`);
  for (const [file, n] of reads) assert.ok(n <= 1, `${file} was read ${n} times`);
});
