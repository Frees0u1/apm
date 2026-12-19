// One tick reads each run record from disk at most once (the per-tick run cache, state/common.mjs runs.withCache).
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { route, tick } from "../workflow/lib/engine/tick.mjs";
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

test("route: a run another process routed after the tick's cached list is not routed again", (t) => {
  const { dir, engine } = setup(t);
  const rec = runs.newRun({ issue: 12, pr: 30, role: "verifier", run: "v1" }, engine.now());
  engine.state.runs.create({ ...rec, state: "lost", note: "agent gone" });
  const other = filesState(dir); // a second process, such as `apm-flow engine retry`
  engine.state.runs.withCache(() => {
    const listed = runs.listRuns(engine.state);
    other.runs.update("v1", (r) => ({ ...r, routed: { at: new Date(engine.now()).toISOString(), next: "retry" } }));
    const out = route(engine, listed);
    assert.deepEqual(out.routed, []);
    assert.deepEqual(out.jobs, []);
    assert.deepEqual(out.signals, []);
  });
  assert.equal(runs.readRun(dir, "v1").routed.next, "retry");
});
