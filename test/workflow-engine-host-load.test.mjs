// The engine holds new work while the host is overloaded (host-load.mjs). Every reading is injected.
import assert from "node:assert/strict";
import test from "node:test";
import { pause } from "../workflow/lib/config/commands.mjs";
import { hostOverload, hostLoadConfig, isHostLoadPause, syncHostLoadPause } from "../workflow/lib/engine/host-load.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { attachStore, issue, setup } from "./engine-tick-helper.mjs";

const dispatchPauses = (store) => store.runtime({ kind: "pause" }).filter((e) => !e.provider);
function guarded(t, reading, opts) {
  const s = setup(t, opts);
  const store = attachStore(t, s.engine);
  const host = { ...reading };
  s.engine.hostReading = () => ({ ...host });
  return { ...s, store, host };
}
const calm = { load5: 3, cores: 12, memoryPressure: 1 };

test("a load over the limit writes one noNew pause with an end; recovery removes it", async (t) => {
  const { engine, advance, store, host } = guarded(t, { ...calm, load5: 30 });
  const first = await tick(engine);
  assert.equal(first.hostPause.action, "pause");
  const [entry] = dispatchPauses(store);
  assert.ok(isHostLoadPause(entry));
  assert.equal(entry.noNew, true);
  assert.equal(entry.reason, "host: load 30.0 on 12 cores (limit 18.0)");
  assert.equal(entry.until, new Date(engine.now() + 600_000).toISOString());
  advance(30_000);
  assert.equal((await tick(engine)).hostPause, null, "no new entry early in the hold");
  assert.deepEqual(dispatchPauses(store).map((e) => e.id), [entry.id]);

  host.load5 = 16; // under the limit, over the recovery threshold (14.4): the pause stays
  advance(30_000);
  assert.equal((await tick(engine)).hostPause, null);
  assert.equal(dispatchPauses(store).length, 1);

  host.load5 = 5;
  advance(30_000);
  assert.equal((await tick(engine)).hostPause.action, "clear");
  assert.equal(dispatchPauses(store).length, 0);
});

test("a long overload extends the pause in the second half of the hold", (t) => {
  const { engine, advance, store } = guarded(t, { ...calm, load5: 30 });
  syncHostLoadPause(engine);
  const [first] = dispatchPauses(store);
  advance(6 * 60_000);
  assert.equal(syncHostLoadPause(engine).action, "extend");
  const all = dispatchPauses(store);
  assert.equal(all.length, 1);
  assert.equal(all[0].id, first.id, "the same entry: a long overload is one pause, not a new one each time");
  assert.equal(all[0].until, new Date(engine.now() + 600_000).toISOString());
});

test("memory pressure at the configured level pauses; a lower level and off do not", (t) => {
  const { engine, store, host, advance } = guarded(t, { ...calm, memoryPressure: 2 });
  assert.equal(syncHostLoadPause(engine).detail, "memory pressure warn");
  assert.equal(dispatchPauses(store).length, 1);
  host.memoryPressure = 1;
  assert.equal(syncHostLoadPause(engine), null, "a memory pressure pause runs to its end: the level has no recovery band");
  assert.equal(dispatchPauses(store).length, 1);
  advance(11 * 60_000);
  assert.equal(dispatchPauses(store).length, 0, "lapsed at its end");
  assert.equal(syncHostLoadPause(engine), null);
  host.memoryPressure = 2;
  engine.config = { ...engine.config, engine: { ...engine.config.engine, hostLoad: { memoryPressure: "critical" } } };
  assert.equal(syncHostLoadPause(engine), null);
  host.memoryPressure = 4;
  engine.config = { ...engine.config, engine: { ...engine.config.engine, hostLoad: { memoryPressure: "off" } } };
  assert.equal(syncHostLoadPause(engine), null);
  assert.equal(dispatchPauses(store).length, 0);
});

test("the guard off writes nothing and removes its own pause", (t) => {
  const { engine, store } = guarded(t, { ...calm, load5: 30 });
  syncHostLoadPause(engine);
  engine.config = { ...engine.config, engine: { ...engine.config.engine, hostLoad: { enabled: false } } };
  assert.equal(syncHostLoadPause(engine).action, "clear");
  assert.equal(syncHostLoadPause(engine), null);
  assert.equal(dispatchPauses(store).length, 0);
});

test("a maintainer's dispatch-wide pause is never written over or removed, and none is written beside it", (t) => {
  const { engine, store, host } = guarded(t, { ...calm, load5: 30 });
  const mine = pause(store, { by: "alice", reason: "maintenance", autoResumeOnQuota: false }).entry;
  assert.equal(syncHostLoadPause(engine), null);
  host.load5 = 1;
  assert.equal(syncHostLoadPause(engine), null);
  assert.deepEqual(dispatchPauses(store).map((e) => e.id), [mine.id]);
});

test("an engine without a host reading has no guard", (t) => {
  const s = setup(t);
  const store = attachStore(t, s.engine);
  assert.equal(syncHostLoadPause(s.engine), null);
  assert.equal(dispatchPauses(store).length, 0);
});

test("an overloaded host starts no new issue; the same issue starts after recovery", async (t) => {
  const { engine, mem, advance, host } = guarded(t, { ...calm, load5: 30 }, { issues: [issue(7, ["Ready"])] });
  await tick(engine);
  advance(30_000);
  await tick(engine);
  assert.equal(mem.agents.size, 0, "nothing started while the host is overloaded");
  host.load5 = 2;
  for (let i = 0; i < 3 && mem.agents.size === 0; i++) { advance(30_000); await tick(engine); }
  assert.ok(mem.agents.size > 0, "work starts after recovery");
});

test("hostOverload names each limit that is passed; unreadable values pass", () => {
  const cfg = hostLoadConfig({});
  assert.deepEqual(hostOverload({ load5: 30, cores: 12, memoryPressure: 4 }, cfg), ["load 30.0 on 12 cores (limit 18.0)", "memory pressure critical"]);
  assert.deepEqual(hostOverload({ load5: NaN, cores: 12, memoryPressure: null }, cfg), []);
  assert.deepEqual(hostOverload(null, cfg), []);
});

test("after a resume the next tick writes the pause again while the host is overloaded", (t) => {
  const { engine, store } = guarded(t, { ...calm, load5: 30 });
  syncHostLoadPause(engine);
  store.removeRuntime((e) => e.kind === "pause" && !e.provider, { by: "alice", reason: "resumed" });
  assert.equal(syncHostLoadPause(engine).action, "pause");
  assert.equal(dispatchPauses(store).length, 1);
});

test("the engine's quota pause replaces the host pause, and the host guard then writes none beside it", async (t) => {
  const { engine, mem, store, advance } = guarded(t, { ...calm, load5: 30 });
  engine.config = { ...engine.config, quota: { ...engine.config.quota, enabled: true, pausePercent: 90 } };
  await tick(engine);
  assert.ok(isHostLoadPause(dispatchPauses(store)[0]));
  mem.setUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: 95, resetsAt: new Date(engine.now() + 3_600_000).toISOString() }] }] });
  advance(30_000);
  await tick(engine);
  const all = dispatchPauses(store);
  assert.equal(all.length, 1);
  assert.ok(all[0].reason.startsWith("quota:"), all[0].reason);
});
