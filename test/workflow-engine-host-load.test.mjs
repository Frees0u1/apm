// The engine holds new work while the host is overloaded (host-load.mjs). Every reading is injected.
import assert from "node:assert/strict";
import test from "node:test";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { stateOf } from "../workflow/lib/engine/state/index.mjs";
import { pause } from "../workflow/lib/config/commands.mjs";
import { admit, gatherAdmitContext } from "../workflow/lib/engine/admit.mjs";
import { validateRuntimeEntry } from "../shared/config-schema.mjs";
import { cpuWindow, hostCause, hostFseventsd, hostOverload, hostLoadConfig, hostThrottle, isHostLoadPause, parseFseventsdRss, readFseventsdRss, startBudget, syncHostLoadPause } from "../workflow/lib/engine/host-load.mjs";
import { liveStatusPart } from "../workflow/lib/engine/panel.mjs";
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
const resumes = (engine) => engine.state.events.read({ kind: "engine.host_resume" });

test("an extended memory pause ends once across restarts", async (t) => {
  const { engine, advance, store, host } = guarded(t, { ...calm, memoryPressure: 2 });
  const restart = () => {
    engine.state = stateOf(engine.dir);
    engine.store = new ConfigStore({ root: engine.dir, slug: store.slug, env: store.env, now: engine.now });
  };
  await tick(engine);
  const [first] = dispatchPauses(store);
  advance(360_000);
  assert.equal((await tick(engine)).hostPause.action, "extend");
  host.memoryPressure = 1;
  advance(240_000);
  await tick(engine);
  assert.deepEqual(resumes(engine), []);
  advance(360_001);
  restart();
  await tick(engine);
  const detected = new Date(engine.now()).toISOString();
  await tick(engine);
  restart();
  await tick(engine);
  assert.deepEqual(resumes(engine).map(({ pauseId, reason, at, until }) => ({ pauseId, reason, at, until })),
    [{ pauseId: first.id, reason: "expired", at: detected, until: new Date(engine.now() - 1).toISOString() }]);
  assert.deepEqual(store.runtime({ includeExpired: true }), []);
  const reads = t.mock.method(engine.state.events, "read");
  advance(32 * 86400_000);
  assert.ok(engine.state.prune({ keepDays: 30, at: engine.now() }).events > 0);
  await tick(engine);
  assert.ok(!reads.mock.calls.some(call => call.arguments[0]?.kind === "engine.host_resume"));
  assert.deepEqual(resumes(engine), []);
});

test("runtime prune records the deadline before the next tick", (t) => {
  const { engine, advance, store } = guarded(t, { ...calm, cpuPercent: 95 });
  syncHostLoadPause(engine);
  const [entry] = dispatchPauses(store);
  advance(600_000);
  const failed = t.mock.method(engine.state.events, "append", () => { throw new Error("log unavailable"); });
  assert.throws(() => syncHostLoadPause(engine), /log unavailable/);
  failed.mock.restore();
  assert.deepEqual(store.pruneRuntime(), [entry]);
  const log = stateOf(store.stateDir).events;
  assert.deepEqual(log.read({ kind: "engine.host_resume" }).map(e => [e.pauseId, e.until]), [[entry.id, entry.until]]);
  syncHostLoadPause(engine);
  assert.deepEqual(resumes(engine), []);
});

for (const cpuPercent of [null, 75]) {
  test(`CPU share ${cpuPercent} keeps the pause until the deadline`, (t) => {
    const { engine, advance, host, store } = guarded(t, { ...calm, cpuPercent: 95 });
    syncHostLoadPause(engine);
    const [entry] = dispatchPauses(store);
    host.cpuPercent = cpuPercent;
    advance(599_999);
    syncHostLoadPause(engine);
    assert.deepEqual(resumes(engine), []);
    assert.equal(dispatchPauses(store).length, 1);
    advance(1);
    syncHostLoadPause(engine);
    assert.deepEqual(resumes(engine).map(e => [e.pauseId, e.reason]), [[entry.id, "expired"]]);
  });
}

test("a fresh overload starts a new pause after expiry and respects old resumes", (t) => {
  const { engine, advance, store } = guarded(t, { ...calm, cpuPercent: 95 });
  syncHostLoadPause(engine);
  const [first] = dispatchPauses(store);
  advance(600_000);
  assert.equal(syncHostLoadPause(engine).action, "pause");
  const [second] = dispatchPauses(store);
  assert.notEqual(second.id, first.id);
  assert.deepEqual(resumes(engine).map(e => e.pauseId), [first.id]);
  advance(600_000);
  engine.state.events.append({ kind: "engine.host_resume", pauseId: second.id }, engine.now());
  syncHostLoadPause(engine);
  assert.deepEqual(resumes(engine).map(e => e.pauseId), [first.id, second.id]);
});

test("hard off records expiry before pruning, except on a dry run", async (t) => {
  const { engine, store, advance } = guarded(t, { ...calm, memoryPressure: 2 });
  await tick(engine);
  const [entry] = dispatchPauses(store);
  store.addRuntime({ kind: "pause", by: "alice", reason: "maintenance", until: entry.until });
  advance(600_000);
  store.addRuntime({ kind: "pause", by: "alice", reason: "stop", hard: true });
  engine.dryRun = true;
  assert.equal((await tick(engine)).hardOff, true);
  assert.deepEqual(resumes(engine), []);
  engine.dryRun = false;
  await tick(engine);
  assert.deepEqual(resumes(engine).map(e => [e.pauseId, e.reason]), [[entry.id, "expired"]]);
  assert.ok(!store.runtime({ includeExpired: true }).some(e => e.id === entry.id));
});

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
  advance(600_000);
  await tick(engine);
  assert.deepEqual(resumes(engine).map(e => e.pauseId), [entry.id]);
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
  const [entry] = dispatchPauses(store);
  engine.config = { ...engine.config, engine: { ...engine.config.engine, hostLoad: { enabled: false } } };
  assert.equal(syncHostLoadPause(engine).action, "clear");
  assert.equal(syncHostLoadPause(engine), null);
  assert.deepEqual(resumes(engine).map(e => e.pauseId), [entry.id]);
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

test("hostCause holds the numbers that hostOverload states, for each measure", () => {
  const cfg = hostLoadConfig({});
  assert.deepEqual(hostCause({ cpuPercent: 91.4, load5: 18, cores: 12, memoryPressure: 1 }, cfg), { kind: "host", cpuPercent: 91, cpuLimit: 85 });
  assert.deepEqual(hostCause({ cpuPercent: 20, load5: 60, cores: 12, memoryPressure: 1 }, cfg), { kind: "host", load5: 60, loadLimit: 48, cores: 12 });
  assert.deepEqual(hostCause({ cpuPercent: 20, load5: 3, cores: 12, memoryPressure: 4 }, cfg), { kind: "host", memory: "critical" });
  assert.deepEqual(hostCause({ cpuPercent: 91.4, load5: 60, cores: 12, memoryPressure: 4 }, cfg), { kind: "host", cpuPercent: 91, cpuLimit: 85, load5: 60, loadLimit: 48, cores: 12, memory: "critical" });
  assert.deepEqual(hostCause(calm, cfg), { kind: "host" });
  assert.deepEqual(hostCause(null, cfg), { kind: "host" });
});

test("a host pause entry carries the cause, keeps it on an extend, and an old entry with only a reason still matches", (t) => {
  const { engine, advance, store } = guarded(t, { ...calm, cpuPercent: 95 });
  syncHostLoadPause(engine, engine.now());
  const [entry] = dispatchPauses(store);
  assert.equal(entry.reason, "host: CPU 95% busy (limit 85%)");
  assert.deepEqual(entry.cause, { kind: "host", cpuPercent: 95, cpuLimit: 85 });
  assert.deepEqual(validateRuntimeEntry(entry), []);
  advance(400_000);
  engine.hostReading = () => ({ ...calm, cpuPercent: 99 });
  syncHostLoadPause(engine, engine.now());
  const [extended] = dispatchPauses(store);
  assert.equal(extended.id, entry.id);
  assert.deepEqual(extended.cause, { kind: "host", cpuPercent: 95, cpuLimit: 85 });
  const old = { id: "x", kind: "pause", at: entry.at, by: "engine", noNew: true, reason: "host: CPU 95% busy (limit 85%)" };
  assert.ok(isHostLoadPause(old));
  assert.deepEqual(validateRuntimeEntry(old), []);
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

// The start budget: a host with little CPU headroom takes one new start in five minutes.
const MIN = 60_000;
const withCapacity = (engine, n) => { engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, capacity: { ...engine.config.dispatch.capacity, implementer: n } } }; };
const startedIssues = (r) => r.started.map((s) => s.job.issue);
const threeReady = { issues: [issue(7, ["Ready"]), issue(8, ["Ready"]), issue(9, ["Ready"])] };

test("startBudget: no limit for an unknown share or one at 80% of the limit or less; one start in the window above it", () => {
  const cfg = hostLoadConfig({});
  assert.equal(startBudget(null, cfg), null, "an unknown share");
  assert.equal(startBudget(NaN, cfg), null);
  assert.equal(startBudget(30, cfg), null, "much headroom");
  assert.equal(startBudget(68, cfg), null, "at 80% of the limit (68 of 85): much headroom");
  assert.deepEqual(startBudget(68.5, cfg), { left: 1, reason: "host: CPU 69% busy (limit 85%), one new start per 5 minutes" });
  assert.equal(startBudget(78, cfg, 1).left, 0, "a start in the window uses the budget");
  assert.equal(startBudget(78, cfg, 3).left, 0, "never below zero");
  assert.equal(startBudget(85, cfg).left, 1, "at the limit: still the budget (over it, the pause)");
  assert.equal(startBudget(80, hostLoadConfig({ engine: { hostLoad: { maxCpuPercent: 100 } } })), null, "the band follows maxCpuPercent");
});

test("much CPU headroom: one tick starts new runs up to the capacity", async (t) => {
  const { engine } = guarded(t, { ...calm, cpuPercent: 30 }, threeReady);
  withCapacity(engine, 3);
  const r = await tick(engine);
  assert.deepEqual(startedIssues(r).sort(), [7, 8, 9]);
  assert.equal(r.hostPause, null);
  assert.equal(hostThrottle(engine.state, engine.now()), null, "no budget in the much-headroom band");
});

test("little CPU headroom: at most one new start per tick, none again inside five minutes, one after", async (t) => {
  const { engine, advance, store } = guarded(t, { ...calm, cpuPercent: 78 }, threeReady);
  withCapacity(engine, 3);
  const first = await tick(engine);
  assert.equal(first.started.length, 1, "one new run");
  assert.equal(first.hostPause, null, "no pause under the limit");
  const reason = "host: CPU 78% busy (limit 85%), one new start per 5 minutes";
  assert.equal(first.refused.filter((x) => x.reasons.includes(reason)).length, 2, "the other two wait for the budget");
  const throttle = hostThrottle(engine.state, engine.now());
  assert.deepEqual({ left: throttle.left, reason: throttle.reason, cpuPercent: throttle.cpuPercent, limit: throttle.limit }, { left: 0, reason, cpuPercent: 78, limit: 85 });
  assert.deepEqual(liveStatusPart({ config: engine.config, dir: engine.dir, state: engine.state, store, now: engine.now() }).hostThrottle, throttle, "the board's status part carries it");
  advance(2 * MIN);
  assert.equal((await tick(engine)).started.length, 0, "the start of two minutes ago still counts");
  advance(3 * MIN);
  const later = await tick(engine);
  assert.equal(later.started.length, 1, "five minutes after the start: one more");
  assert.notDeepEqual(startedIssues(later), startedIssues(first));
});

test("a burst while the host had much headroom counts against the budget when the share rises", async (t) => {
  const { engine, advance, host } = guarded(t, { ...calm, cpuPercent: 30 }, threeReady);
  withCapacity(engine, 2);
  assert.equal((await tick(engine)).started.length, 2);
  withCapacity(engine, 3);
  host.cpuPercent = 78;
  advance(MIN);
  assert.equal((await tick(engine)).started.length, 0, "the two starts of a minute ago use the budget");
  advance(5 * MIN);
  assert.equal((await tick(engine)).started.length, 1);
});

test("over the CPU limit the engine writes the pause as before and starts nothing", async (t) => {
  const { engine, store } = guarded(t, { ...calm, cpuPercent: 95 }, threeReady);
  withCapacity(engine, 3);
  const r = await tick(engine);
  assert.equal(r.hostPause.action, "pause");
  assert.equal(r.started.length, 0);
  assert.ok(isHostLoadPause(dispatchPauses(store)[0]));
});

test("an engine without a host reading records no start and has no budget: it starts work as before", async (t) => {
  const s = setup(t, threeReady);
  attachStore(t, s.engine);
  withCapacity(s.engine, 3);
  // A host-load doc from an earlier engine with a reading: without hostReading the engine does not read it.
  s.engine.state.doc("host-load").set({ throttle: { at: new Date(s.engine.now()).toISOString(), cpuPercent: 80, limit: 85 }, starts: [s.engine.now()] });
  assert.equal((await tick(s.engine)).started.length, 3);
  assert.deepEqual(s.engine.state.doc("host-load").get(null).starts, [s.engine.now()], "no start recorded");
});

test("the budget limits only new work: turns, verifiers, reviewers and a maintainer's start are not limited", (t) => {
  const { engine } = guarded(t, calm);
  const reason = "host: CPU 78% busy (limit 85%), one new start per 5 minutes";
  const refusedBy = (job) => {
    const ctx = gatherAdmitContext(engine.config, engine.dir, { state: engine.state, job, now: engine.now() });
    ctx.hostStarts = { left: 0, reason };
    const d = admit(job, ctx);
    return { host: d.reasons.includes(reason), d };
  };
  assert.equal(refusedBy({ role: "implementer", issue: 7, pr: 12, phase: "revise", turn: { kind: "revise", head: null, events: [] } }).host, false, "a bound implementer's turn");
  assert.equal(refusedBy({ role: "implementer", issue: 7, phase: "implement", turn: { kind: "implement", head: null, events: [] } }).host, false, "a first turn of a bound implementer");
  assert.equal(refusedBy({ role: "verifier", issue: 7, pr: 12 }).host, false, "a verifier");
  assert.equal(refusedBy({ role: "reviewer", issue: 7, pr: 12 }).host, false, "a reviewer");
  assert.equal(refusedBy({ role: "planner", issue: 8, phase: "plan", cause: "start:alice@2026-12-06T10:00:00.000Z" }).host, false, "a maintainer's apm-flow start");
  const planner = refusedBy({ role: "planner", issue: 8, phase: "plan", cause: "plan:missing@-" });
  assert.equal(planner.host, true, "a planner is new work");
  assert.equal(refusedBy({ role: "planner", issue: 8, phase: "plan", cause: "signal:resume@2026-12-06T10:00:00.000Z" }).host, true, "a re-plan after a maintainer's reply is the engine's work");
  assert.equal(refusedBy({ role: "planner", issue: 8, phase: "plan", cause: "start:agent:abcd1234@2026-12-06T10:00:00.000Z" }).host, true, "an agent's apm-flow start is limited");
  assert.equal(refusedBy({ role: "planner", issue: 8, phase: "plan", force: true }).host, false, "--force is not limited");
  const fresh = refusedBy({ role: "implementer", issue: 9, phase: "implement" });
  assert.equal(fresh.host, true, "a new implementer is new work");
  const left = gatherAdmitContext(engine.config, engine.dir, { state: engine.state, job: { role: "planner", issue: 8, phase: "plan" }, now: engine.now() });
  left.hostStarts = { left: 1, reason };
  assert.equal(admit({ role: "planner", issue: 8, phase: "plan" }, left).reasons.includes(reason), false, "a start left: no refusal");
});

test("the start throttle of a stopped engine is no limit after five minutes", (t) => {
  const { engine, advance, host } = guarded(t, { ...calm, cpuPercent: 68.3 });
  syncHostLoadPause(engine);
  assert.deepEqual([hostThrottle(engine.state, engine.now()).left, hostThrottle(engine.state, engine.now()).cpuPercent], [1, 68], "just above 80% of the limit: the stored share keeps its band");
  host.cpuPercent = 78;
  syncHostLoadPause(engine);
  assert.equal(hostThrottle(engine.state, engine.now()).left, 1);
  advance(5 * MIN);
  assert.equal(hostThrottle(engine.state, engine.now()), null);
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

const PS = "  4096 /sbin/launchd\n 9437184 /System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/FSEvents.framework/Versions/A/Support/fseventsd\n   120 /usr/libexec/fseventsd-helper\n";

test("parseFseventsdRss reads the memory from ps output by the command basename (#2264)", () => {
  assert.deepEqual(parseFseventsdRss(PS), { rssMB: 9216 });
  assert.deepEqual(parseFseventsdRss("1024 fseventsd\n"), { rssMB: 1 });
  assert.equal(parseFseventsdRss("  4096 /sbin/launchd\n   120 /usr/libexec/fseventsd-helper\n"), null, "no fseventsd line");
  assert.equal(parseFseventsdRss(""), null);
  assert.equal(parseFseventsdRss(undefined), null);
});

test("readFseventsdRss gives null on a system that is not macOS (#2264)", (t) => {
  const real = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  t.after(() => Object.defineProperty(process, "platform", real));
  assert.equal(readFseventsdRss(), null);
});

test("each tick records the fseventsd reading; a null or throwing probe records null and the tick goes on (#2264)", async (t) => {
  const { engine, advance, store } = guarded(t, calm);
  engine.config = { ...engine.config, engine: { ...engine.config.engine, hostLoad: { fseventsdMaxMB: 1024 } } };
  let reading = { rssMB: 9216 };
  engine.fseventsdReading = () => { if (reading === "throw") throw new Error("ps failed"); return reading; };
  const now = () => engine.now();
  assert.equal((await tick(engine)).hostPause, null);
  assert.deepEqual(hostFseventsd(engine.state, now()), { at: new Date(now()).toISOString(), rssMB: 9216, limitMB: 1024 });
  advance(60_000);
  reading = { rssMB: 800 };
  await tick(engine);
  assert.equal(hostFseventsd(engine.state, now()), null, "under the limit: not exposed");
  reading = { rssMB: 9216 };
  advance(60_000);
  await tick(engine);
  assert.ok(hostFseventsd(engine.state, now()));
  assert.equal(hostFseventsd(engine.state, now() + 16 * 60_000), null, "a reading older than 15 minutes is dropped");
  reading = "throw";
  advance(60_000);
  const r = await tick(engine);
  assert.equal(r.hostPause, null);
  assert.equal(hostFseventsd(engine.state, now()), null, "a throwing probe records null");
  assert.equal(dispatchPauses(store).length, 0, "a signal only: no pause");
  reading = null;
  advance(60_000);
  await tick(engine);
  assert.equal(hostFseventsd(engine.state, now()), null);
  engine.config = { ...engine.config, engine: { ...engine.config.engine, hostLoad: { fseventsdMaxMB: 0 } } };
  reading = { rssMB: 9216 };
  advance(60_000);
  await tick(engine);
  assert.equal(hostFseventsd(engine.state, now()), null, "limit 0 turns it off");
  assert.equal(hostLoadConfig({}).fseventsdMaxMB, 1024);
});
