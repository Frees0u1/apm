// The engine pauses itself while every provider of the profile is quota-paused.
import assert from "node:assert/strict";
import test from "node:test";
import { pause } from "../workflow/lib/config/commands.mjs";
import { syncEngineQuotaPause } from "../workflow/lib/engine/quota.mjs";
import { supervisorQuiet } from "../workflow/lib/engine/supervisor-agent.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { attachStore, issue, setup } from "./engine-tick-helper.mjs";

const usage = (engine, usedPct, resetsAt = null) => ({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct, resetsAt }] }] });
const dispatchPauses = (store) => store.runtime({ kind: "pause" }).filter((e) => !e.provider);
const inAnHour = (engine, ms = 3_600_000) => new Date(engine.now() + ms).toISOString();
function guarded(t, opts) {
  const s = setup(t, opts);
  const store = attachStore(t, s.engine);
  s.engine.config = { ...s.engine.config, quota: { ...s.engine.config.quota, enabled: true, pausePercent: 90 } };
  return { ...s, store };
}

test("every provider quota-paused writes one dispatch-wide noNew pause until the earliest reset; recovery removes it", async (t) => {
  const { mem, engine, advance, store } = guarded(t);
  const reset = inAnHour(engine);
  mem.setUsage(usage(engine, 95, reset));
  const first = await tick(engine);
  assert.equal(first.enginePause.action, "pause");
  const [entry] = dispatchPauses(store);
  assert.equal(entry.by, "engine");
  assert.equal(entry.noNew, true);
  assert.ok(entry.reason.startsWith("quota:"));
  assert.equal(entry.until, reset);
  advance(30_000);
  await tick(engine);
  assert.deepEqual(dispatchPauses(store).map((e) => e.id), [entry.id], "a second tick writes no second pause");

  mem.setUsage(usage(engine, 10));
  advance(30_000);
  const last = await tick(engine);
  assert.equal(last.enginePause.action, "clear");
  assert.equal(dispatchPauses(store).length, 0);
});

test("a provider without a quota pause leaves the engine unpaused", (t) => {
  const { engine, store } = guarded(t);
  assert.equal(syncEngineQuotaPause(engine, engine.now()), null);
  assert.equal(dispatchPauses(store).length, 0);
});

test("a maintainer's dispatch-wide pause is never written over or removed", async (t) => {
  const { mem, engine, advance, store } = guarded(t);
  const mine = pause(store, { by: "alice", reason: "maintenance", autoResumeOnQuota: false }).entry;
  mem.setUsage(usage(engine, 95));
  await tick(engine);
  assert.deepEqual(dispatchPauses(store).map((e) => e.id), [mine.id], "the engine adds none beside it");
  mem.setUsage(usage(engine, 10));
  advance(30_000);
  await tick(engine);
  assert.deepEqual(dispatchPauses(store).map((e) => e.id), [mine.id], "and removes none when quota recovers");
});

test("a manual resume holds until the pause's end; then the engine can pause again", async (t) => {
  const { mem, engine, advance, store } = guarded(t);
  const reset = inAnHour(engine, 600_000);
  mem.setUsage(usage(engine, 95, reset));
  await tick(engine);
  store.removeRuntime(dispatchPauses(store)[0].id, { by: "alice", reason: "resume" });
  advance(60_000);
  mem.setUsage(usage(engine, 95, reset));
  await tick(engine);
  assert.equal(dispatchPauses(store).length, 0, "no automatic pause again before the reset");
  advance(600_000);
  mem.setUsage(usage(engine, 95, inAnHour(engine, 600_000)));
  await tick(engine);
  assert.equal(dispatchPauses(store).length, 1, "after the reset time it pauses again");
});

test("a manual resume of a pause with no end holds until quota recovers once", async (t) => {
  const { mem, engine, advance, store } = guarded(t);
  mem.setUsage(usage(engine, 95));
  await tick(engine);
  store.removeRuntime(dispatchPauses(store)[0].id, { by: "alice", reason: "resume" });
  advance(60_000);
  mem.setUsage(usage(engine, 95));
  await tick(engine);
  assert.equal(dispatchPauses(store).length, 0);
  mem.setUsage(usage(engine, 10));
  advance(60_000);
  await tick(engine);
  mem.setUsage(usage(engine, 95));
  advance(60_000);
  await tick(engine);
  assert.equal(dispatchPauses(store).length, 1);
});

test("a maintainer's pause that replaced the engine's is no manual resume: the engine pauses again when it expires", async (t) => {
  const { mem, engine, advance, store } = guarded(t);
  mem.setUsage(usage(engine, 95, inAnHour(engine)));
  await tick(engine);
  const theirs = pause(store, { by: "alice", reason: "freeze", noNew: true, autoResumeOnQuota: false, until: inAnHour(engine, 1_800_000) }).entry;
  advance(60_000);
  mem.setUsage(usage(engine, 95, inAnHour(engine, 3_540_000)));
  await tick(engine);
  assert.deepEqual(dispatchPauses(store).map((e) => e.id), [theirs.id]);
  advance(1_800_000);
  mem.setUsage(usage(engine, 95, inAnHour(engine, 1_740_000)));
  await tick(engine);
  const [entry] = dispatchPauses(store);
  assert.equal(entry.by, "engine", "the engine pauses again once the maintainer's pause is gone");
});

test("a maintainer's extension of the engine pause is kept", async (t) => {
  const { mem, engine, advance, store } = guarded(t);
  mem.setUsage(usage(engine, 95, inAnHour(engine)));
  await tick(engine);
  const [entry] = dispatchPauses(store);
  const longer = inAnHour(engine, 8 * 3_600_000);
  store.extendRuntime(entry.id, longer, { by: "alice" });
  advance(60_000);
  mem.setUsage(usage(engine, 95, inAnHour(engine)));
  await tick(engine);
  assert.equal(dispatchPauses(store)[0].until, longer);
  mem.setUsage(usage(engine, 10));
  advance(60_000);
  await tick(engine);
  assert.equal(dispatchPauses(store)[0].until, longer, "recovery leaves the extended pause alone");
});

test("a failed usage fetch does not keep the engine paused after a provider recovered", async (t) => {
  const { mem, engine, advance, store } = guarded(t);
  mem.setUsage(usage(engine, 95));
  await tick(engine);
  assert.equal(dispatchPauses(store).length, 1);
  store.removeRuntime((e) => e.kind === "pause" && e.provider, { by: "engine", reason: "quota reset" });
  mem.usage = () => { throw new Error("usage unavailable"); };
  advance(60_000);
  await tick(engine);
  assert.equal(dispatchPauses(store).length, 0);
});

test("while the pause stands nothing starts and the supervisor is quiet until its end", async (t) => {
  const { mem, engine, advance, built, store } = guarded(t, { issues: [issue(12, ["Ready", "Size:S"])] });
  const reset = inAnHour(engine);
  mem.setUsage(usage(engine, 95, reset));
  const result = await tick(engine);
  assert.deepEqual(result.started, []);
  assert.deepEqual(result.promoted, []);
  assert.equal(built.length, 0);
  assert.deepEqual(supervisorQuiet(engine, null, engine.now()), { until: reset, reason: "paused" });
  mem.setUsage(usage(engine, 10));
  advance(30_000);
  await tick(engine);
  assert.equal(dispatchPauses(store).length, 0);
});
