// The engine holds new work while the host is overloaded (host-load.mjs). Every reading is injected.
import assert from "node:assert/strict";
import test from "node:test";
import { pause } from "../workflow/lib/config/commands.mjs";
import { cpuWindow, hostOverload, hostLoadConfig, isHostLoadPause, syncHostLoadPause } from "../workflow/lib/engine/host-load.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { readNotifyLog } from "../workflow/lib/notify.mjs";
import { attachStore, issue, setup } from "./engine-tick-helper.mjs";

const dispatchPauses = (store) => store.runtime({ kind: "pause" }).filter((e) => !e.provider);
function guarded(t, reading, opts) {
  const s = setup(t, opts);
  const store = attachStore(t, s.engine);
  const host = { ...reading };
  s.engine.hostReading = () => ({ ...host });
  return { ...s, store, host };
}
const calm = { cpuPercent: 20, load5: 3, cores: 12, memoryPressure: 1 };

test("a CPU over the limit writes one noNew pause with an end; recovery removes it", async (t) => {
  const { engine, advance, store, host } = guarded(t, { ...calm, cpuPercent: 95 });
  const first = await tick(engine);
  assert.equal(first.hostPause.action, "pause");
  const [entry] = dispatchPauses(store);
  assert.ok(isHostLoadPause(entry));
  assert.equal(entry.noNew, true);
  assert.equal(entry.reason, "host: CPU 95% busy (limit 85%)");
  assert.equal(entry.until, new Date(engine.now() + 600_000).toISOString());
  advance(30_000);
  assert.equal((await tick(engine)).hostPause, null, "no new entry early in the hold");
  assert.deepEqual(dispatchPauses(store).map((e) => e.id), [entry.id]);

  host.cpuPercent = 75; // under the limit, over the recovery threshold (68): the pause stays
  advance(30_000);
  assert.equal((await tick(engine)).hostPause, null);
  assert.equal(dispatchPauses(store).length, 1);

  host.cpuPercent = 20;
  advance(30_000);
  assert.equal((await tick(engine)).hostPause.action, "clear");
  assert.equal(dispatchPauses(store).length, 0);
});

test("a long overload extends the pause in the second half of the hold", (t) => {
  const { engine, advance, store } = guarded(t, { ...calm, cpuPercent: 95 });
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
  const { engine, store } = guarded(t, { ...calm, cpuPercent: 95 });
  syncHostLoadPause(engine);
  engine.config = { ...engine.config, engine: { ...engine.config.engine, hostLoad: { enabled: false } } };
  assert.equal(syncHostLoadPause(engine).action, "clear");
  assert.equal(syncHostLoadPause(engine), null);
  assert.equal(dispatchPauses(store).length, 0);
});

test("a maintainer's dispatch-wide pause is never written over or removed, and none is written beside it", (t) => {
  const { engine, store, host } = guarded(t, { ...calm, cpuPercent: 95 });
  const mine = pause(store, { by: "alice", reason: "maintenance", autoResumeOnQuota: false }).entry;
  assert.equal(syncHostLoadPause(engine), null);
  host.cpuPercent = 20;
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
  const { engine, mem, advance, host } = guarded(t, { ...calm, cpuPercent: 95 }, { issues: [issue(7, ["Ready"])] });
  await tick(engine);
  advance(30_000);
  await tick(engine);
  assert.equal(mem.agents.size, 0, "nothing started while the host is overloaded");
  host.cpuPercent = 20;
  for (let i = 0; i < 3 && mem.agents.size === 0; i++) { advance(30_000); await tick(engine); }
  assert.ok(mem.agents.size > 0, "work starts after recovery");
});

test("hostOverload names each limit that is passed; unreadable values pass", () => {
  const cfg = hostLoadConfig({});
  assert.deepEqual(hostOverload({ cpuPercent: 91.4, load5: 60, cores: 12, memoryPressure: 4 }, cfg), ["CPU 91% busy (limit 85%)", "load 60.0 on 12 cores (limit 48.0)", "memory pressure critical"]);
  // The night of the incident report: a test run holds the load average at 18 on 12 cores, and the CPU is one third busy.
  assert.deepEqual(hostOverload({ cpuPercent: 32, load5: 18.2, cores: 12, memoryPressure: 1 }, cfg), []);
  assert.deepEqual(hostOverload({ cpuPercent: null, load5: NaN, cores: 12, memoryPressure: null }, cfg), []);
  assert.deepEqual(hostOverload(null, cfg), []);
});

test("after a resume the next tick writes the pause again while the host is overloaded", (t) => {
  const { engine, store } = guarded(t, { ...calm, cpuPercent: 95 });
  syncHostLoadPause(engine);
  store.removeRuntime((e) => e.kind === "pause" && !e.provider, { by: "alice", reason: "resumed" });
  assert.equal(syncHostLoadPause(engine).action, "pause");
  assert.equal(dispatchPauses(store).length, 1);
});

test("the engine's quota pause replaces the host pause, and the host guard then writes none beside it", async (t) => {
  const { engine, mem, store, advance } = guarded(t, { ...calm, cpuPercent: 95 });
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

test("cpuWindow: the busy share is a mean over the samples of the last five minutes, unknown for a short window", () => {
  const MIN = 60_000;
  const at = (min, busy) => ({ at: min * MIN, busy, total: min * 1000 });
  assert.equal(cpuWindow([], at(0, 0), 0).percent, null, "one reading is no share");
  assert.equal(cpuWindow([at(0, 0)], at(1, 900), MIN).percent, null, "one minute is too short");
  const two = cpuWindow([at(0, 0), at(1, 900)], at(2, 1000), 2 * MIN);
  assert.equal(two.percent, 50, "from the oldest sample: a burst in the first minute does not count as 90%");
  assert.equal(two.samples.length, 3);
  const late = cpuWindow([at(0, 0), at(4, 400), at(8, 800)], at(9, 1700), 9 * MIN);
  assert.deepEqual(late.samples.map((s) => s.at / MIN), [4, 8, 9], "a sample older than the window is dropped");
  assert.equal(late.percent, 26);
  const reboot = cpuWindow([at(5, 4000)], { busy: 10, total: 50 }, 8 * MIN);
  assert.equal(reboot.percent, null, "the counters went back: the old samples are dropped");
  assert.equal(reboot.samples.length, 1);
  const slow = cpuWindow([at(0, 0)], at(6, 3000), 6 * MIN);
  assert.equal(slow.percent, 50, "ticks six minutes apart: the newest sample before the window is kept");
  assert.deepEqual(cpuWindow(slow.samples, at(12, 6000), 12 * MIN).samples.map((x) => x.at / MIN), [6, 12]);
  assert.equal(cpuWindow([at(0, 0)], at(20, 9000), 20 * MIN).percent, null, "a sample from 20 minutes ago is not used");
});

test("a pause for the CPU stays to its end while there is no CPU share; a notification waits for quiet hours to end", (t) => {
  const { engine, advance, store, host, dir } = guarded(t, { ...calm, cpuPercent: 95 });
  syncHostLoadPause(engine);
  host.cpuPercent = null;
  advance(30_000);
  assert.equal(syncHostLoadPause(engine), null, "an engine that just started has no share: no recovery");
  assert.equal(dispatchPauses(store).length, 1);
  // Quiet hours from now for one hour: the push becomes an inbox entry. The notify command `false` does nothing.
  const hhmm = (ms) => new Date(ms).toTimeString().slice(0, 5);
  host.cpuPercent = 95;
  const quiet = (from, to) => ({ ...engine.config, notify: ["false"], notifications: { quietHours: { from, to } } });
  for (let i = 0; i < 7; i += 1) { advance(5.5 * 60_000); engine.config = quiet(hhmm(engine.now()), hhmm(engine.now() + 3600_000)); syncHostLoadPause(engine); }
  const sent = () => readNotifyLog(dir).filter((e) => e.event === "engine.host-overloaded");
  assert.deepEqual(sent().map((e) => e.channel), ["inbox"], "in quiet hours: one inbox entry, however many extends");
  advance(5.5 * 60_000);
  engine.config = quiet(hhmm(engine.now() + 3600_000), hhmm(engine.now() + 7200_000));
  syncHostLoadPause(engine);
  assert.deepEqual(sent().map((e) => e.channel), ["push", "inbox"], "after quiet hours the push goes out");
});

test("the guard computes the CPU share from the readings it keeps in the state doc", (t) => {
  const { engine, advance, store, host } = guarded(t, { load5: 3, cores: 12, memoryPressure: 1, cpu: { busy: 0, total: 0 } });
  const step = (busyShare) => {
    advance(30_000);
    host.cpu = { busy: host.cpu.busy + 30_000 * 12 * busyShare, total: host.cpu.total + 30_000 * 12 };
    return syncHostLoadPause(engine);
  };
  assert.equal(syncHostLoadPause(engine), null);
  for (let i = 0; i < 3; i += 1) assert.equal(step(0.95), null, "under two minutes of samples: no judgement yet");
  const paused = step(0.95);
  assert.equal(paused.action, "pause");
  assert.equal(paused.detail, "CPU 95% busy (limit 85%)");
  for (let i = 0; i < 12; i += 1) step(0.3);
  assert.equal(dispatchPauses(store).length, 0, "five minutes at 30%: the window holds only those samples, and the pause is gone");
});

test("a pause that holds for 30 minutes tells the maintainer one time", (t) => {
  const { engine, advance, store, dir } = guarded(t, { ...calm, cpuPercent: 95 });
  // The inbox channel records the notification and runs no command.
  engine.config = { ...engine.config, notifications: { events: { "engine.host-overloaded": { channel: "inbox" } } } };
  syncHostLoadPause(engine);
  const sent = () => readNotifyLog(dir).filter((e) => e.event === "engine.host-overloaded");
  for (let i = 0; i < 5; i += 1) { advance(5.5 * 60_000); syncHostLoadPause(engine); }
  assert.equal(sent().length, 0, "27 minutes");
  advance(5.5 * 60_000);
  syncHostLoadPause(engine);
  advance(5.5 * 60_000);
  syncHostLoadPause(engine);
  assert.equal(dispatchPauses(store).length, 1);
  assert.equal(sent().length, 1);
  assert.match(sent()[0].message, /CPU 95% busy \(limit 85%\)/);
});

test("a pause of 30 minutes on a host that is calm again sends nothing", (t) => {
  const { engine, advance, store, host, dir } = guarded(t, { ...calm, cpuPercent: 95 });
  engine.config = { ...engine.config, notifications: { events: { "engine.host-overloaded": { channel: "inbox" } } } };
  syncHostLoadPause(engine);
  for (let i = 0; i < 5; i += 1) { advance(5.5 * 60_000); syncHostLoadPause(engine); }
  host.cpuPercent = 20;
  advance(5.5 * 60_000);
  assert.equal(syncHostLoadPause(engine).action, "clear");
  assert.equal(dispatchPauses(store).length, 0);
  assert.equal(readNotifyLog(dir).length, 0);
});
