import assert from "node:assert/strict";
import test from "node:test";
import { waitForSettled } from "../scripts/screenshots/settle.mjs";

function run(readings, options = {}) {
  let calls = 0;
  let slept = 0;
  const sample = () => readings[Math.min(calls++, readings.length - 1)];
  const sleep = async (ms) => { slept += ms; };
  const done = waitForSettled(sample, { intervalMs: 100, quietSamples: 3, timeoutMs: 1000, sleep, ...options });
  return { done, calls: () => calls, slept: () => slept };
}

test("readings that change and then stop return after the quiet window", async () => {
  const r = run([{ a: [0, 10] }, { a: [0, 20] }, { a: [0, 30] }, { a: [0, 30] }, { a: [0, 30] }, { a: [0, 99] }]);
  await r.done;
  assert.equal(r.calls(), 5, "two changes, then three equal readings");
});

test("an unchanging page returns after the quiet window only", async () => {
  const r = run([{ a: 1 }]);
  await r.done;
  assert.equal(r.calls(), 3);
});

test("a reading that never stops throws and names the entry", async () => {
  let n = 0;
  const sample = () => ({ still: 1, crate: n++ });
  await assert.rejects(
    waitForSettled(sample, { intervalMs: 100, quietSamples: 3, timeoutMs: 500, sleep: async () => {} }),
    /did not settle within 500 ms.*crate/,
  );
});

test("a new entry restarts the quiet window", async () => {
  const r = run([{ a: 1 }, { a: 1 }, { a: 1, mark: 1 }, { a: 1, mark: 1 }, { a: 1, mark: 1 }]);
  await r.done;
  assert.equal(r.calls(), 5);
});

test("a changed opacity restarts the quiet window", async () => {
  const r = run([{ a: [0, 0, 5, 5, 100] }, { a: [0, 0, 5, 5, 100] }, { a: [0, 0, 5, 5, 60] }, { a: [0, 0, 5, 5, 60] }, { a: [0, 0, 5, 5, 60] }]);
  await r.done;
  assert.equal(r.calls(), 5);
});
