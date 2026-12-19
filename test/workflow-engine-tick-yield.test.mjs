// A tick gives the event loop a turn between steps (the heartbeat timer runs), and records the time of each step.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { formatEngineStatus } from "../workflow/lib/engine/cli.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { issue, setup } from "./engine-tick-helper.mjs";

const busy = (ms) => { const end = performance.now() + ms; while (performance.now() < end); };

test("tick: a timer that is due runs between steps while every state read blocks (AC-2)", async (t) => {
  const { engine } = setup(t, { issues: [issue(12, ["Backlog"])] });
  const real = fs.readFileSync;
  // A slow state: each file read blocks the thread, so the whole tick blocks far longer than the timer interval.
  t.mock.method(fs, "readFileSync", (...args) => { busy(1); return real(...args); });
  const fires = [];
  const timer = setInterval(() => fires.push(performance.now()), 5);
  const begin = performance.now();
  try { await tick(engine); } finally { clearInterval(timer); }
  const end = performance.now();
  assert.ok(end - begin > 50, `the tick blocked long enough (${Math.round(end - begin)} ms)`);
  assert.ok(fires.length >= 5, `the timer fired ${fires.length} times during the tick`);
  const marks = [begin, ...fires, end];
  const gap = Math.max(...marks.slice(1).map((m, i) => m - marks[i]));
  assert.ok(gap <= 2000, `the longest gap was ${Math.round(gap)} ms`);
});

test("tick: engine.json records the ms of every step, snapshot included (AC-3)", async (t) => {
  const { dir, engine } = setup(t);
  const result = await tick(engine);
  const steps = result.health.steps;
  assert.ok(steps && typeof steps === "object");
  for (const name of ["snapshot", "reconcile", "route", "fill", "signals"]) assert.equal(typeof steps[name], "number", name);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "engine.json"), "utf8")).steps, steps);
});

test("engine status: Slowest lists the 3 slowest steps, and nothing without steps (AC-4)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-steps-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse("2026-12-19T10:00:00Z");
  const health = { v: 1, host: "mira", lastTick: new Date(now - 10_000).toISOString(), durationMs: 900, error: null, runs: {}, snapshotAt: null, intervalSeconds: 30 };
  const write = (h) => fs.writeFileSync(path.join(dir, "engine.json"), JSON.stringify(h));
  write({ ...health, steps: { collect: 900, merge: 2210, reconcile: 4120, route: 5, snapshot: 40 } });
  assert.match(formatEngineStatus(dir, [], now, { currentVersion: "0.7.1" }), /^Slowest\s+reconcile 4120 ms · merge 2210 ms · collect 900 ms$/m);
  write(health);
  assert.doesNotMatch(formatEngineStatus(dir, [], now, { currentVersion: "0.7.1" }), /Slowest/);
});
