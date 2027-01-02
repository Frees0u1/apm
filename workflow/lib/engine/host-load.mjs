// Host load guard: nothing new starts while the host is overloaded.
// Each tick the engine host reads the CPU times, the 5 minute load average and, on macOS, the kernel memory pressure
// level (`engine.hostReading`, readHostLoad below). The CPU limit is the main one: the busy share of the CPU time in
// the last minutes (the state doc `host-load` keeps the samples, so the share is a real mean and not one instant).
// The load average counts processes that wait to run, and a test run that starts many short processes raises it far
// above the number of cores on a CPU that is one third busy: its limit is only a coarse second guard. Over a limit of
// `engine.hostLoad`, the engine writes one dispatch-wide `pause` runtime entry of its own (`by: engine`,
// `noNew: true`, reason `host: …`) that ends `holdMinutes` later: in-flight runs, merges and cleanup go on. While the
// host stays over the limit the engine extends the entry, and it removes the entry when the host is back under the
// limits (the CPU and the load at 80% of their limits or less; a pause for memory pressure runs to its end, and so does
// a pause for the CPU while there is no CPU share to judge). A pause that has held for LONG_HOLD_MS on a host that is
// still over a limit tells the maintainer, at most one time in NOTIFY_AGAIN_MS. Another dispatch-wide pause (a maintainer's, the engine's
// quota pause) is never replaced or removed, and none is written beside it. The engine's quota pause replaces a host
// pause (quota.mjs). Below the limit but over 80% of it the host has little headroom: the engine writes no pause, but
// it takes one new start in WINDOW_MS (startBudget; fill() reads it and records each new start). An engine without
// `hostReading` (a bare `engine tick`, a test) has no guard and no start budget.
import { execFileSync } from "node:child_process";
import os from "node:os";
import { ignore } from "../../../shared/ignore.mjs";
import { emitNotify } from "../notify.mjs";
import { HOST_REASON, isHostLoadPause } from "../config/store.mjs";
import { engineState, stateOf } from "./state/index.mjs";

export { isHostLoadPause };
const MEMORY = "memory pressure";
const CPU = "CPU ";
const PRESSURE = { warn: 2, critical: 4 };
const PRESSURE_NAME = { 1: "normal", 2: "warn", 4: "critical" };
// The CPU and the load must fall to this share of their limits before the pause lifts, so a host at the limit does not flap.
const RECOVER_SHARE = 0.8;
const HOST_DOC = "host-load";
// The CPU share is the mean over this window. A window shorter than MIN_WINDOW_MS (an engine that just started) gives no share.
const WINDOW_MS = 5 * 60_000;
const MIN_WINDOW_MS = 2 * 60_000;
// A sample older than this is not used: the share must tell the last minutes, not the hours an engine was stopped.
const MAX_WINDOW_MS = 15 * 60_000;
// A pause that has held this long tells the maintainer. The notification has the pause as its key, so quiet hours and
// the rate limit only delay it, and a pause that holds on tells again after NOTIFY_AGAIN_MS.
const LONG_HOLD_MS = 30 * 60_000;
const NOTIFY_AGAIN_MS = 24 * 3600_000;

export function hostLoadConfig(config) {
  const c = config?.engine?.hostLoad ?? {};
  return {
    enabled: c.enabled !== false,
    maxCpuPercent: typeof c.maxCpuPercent === "number" && c.maxCpuPercent > 0 && c.maxCpuPercent <= 100 ? c.maxCpuPercent : 85,
    maxLoadPerCore: typeof c.maxLoadPerCore === "number" && c.maxLoadPerCore > 0 ? c.maxLoadPerCore : 4,
    memoryPressure: ["warn", "critical", "off"].includes(c.memoryPressure) ? c.memoryPressure : "warn",
    holdMinutes: Number.isInteger(c.holdMinutes) && c.holdMinutes >= 1 ? c.holdMinutes : 10,
    fseventsdMaxMB: Number.isInteger(c.fseventsdMaxMB) && c.fseventsdMaxMB >= 0 ? c.fseventsdMaxMB : 1024,
  };
}

// The resident memory of the macOS file event daemon `fseventsd`, in MB, from the output of `ps -axo rss=,comm=`
// (rss in KB). null when no line names fseventsd. The command may be a full path.
export function parseFseventsdRss(out) {
  for (const line of String(out ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (m && m[2].split("/").pop() === "fseventsd") return { rssMB: Math.round(Number(m[1]) / 1024) };
  }
  return null;
}

// The fseventsd memory now: { rssMB }, or null on another system, after a failed read or when no daemon runs. It grows to
// many GB after a burst of file events and does not recover until a restart, so doctor and the board tell the maintainer.
export function readFseventsdRss() {
  if (process.platform !== "darwin") return null;
  try {
    return parseFseventsdRss(execFileSync("/bin/ps", ["-axo", "rss=,comm="], { encoding: "utf8", timeout: 2000 }));
  } catch (e) {
    ignore("fseventsd memory unknown: no warning", e);
    return null;
  }
}

// The host now: { cpu, load5, cores, memoryPressure }. `cpu` is { busy, total }: the CPU time of every core since boot,
// in milliseconds (the guard takes the difference of two readings), null where the system gives no CPU times: the load
// average and the memory pressure guard alone then. memoryPressure is the macOS kernel level (1 normal,
// 2 warn, 4 critical), null where it cannot be read (another system, a failed read).
export function readHostLoad() {
  let memoryPressure = null;
  if (process.platform === "darwin") {
    try {
      const n = Number(execFileSync("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], { encoding: "utf8", timeout: 2000 }).trim());
      if (Number.isInteger(n)) memoryPressure = n;
    } catch (e) { ignore("memory pressure unknown: the CPU and the load average still guard", e); }
  }
  const cpu = { busy: 0, total: 0 };
  for (const { times } of os.cpus()) {
    const all = times.user + times.nice + times.sys + times.irq + times.idle;
    cpu.total += all;
    cpu.busy += all - times.idle;
  }
  return { cpu: cpu.total > 0 ? cpu : null, load5: os.loadavg()[1], cores: os.availableParallelism(), memoryPressure };
}

// The samples to keep with the new one, and the busy share of the CPU over them in percent. The samples are those of
// the last WINDOW_MS and the newest one before them, so the share covers the full window, and ticks further apart than
// the window still give a share. null while the samples cover less than MIN_WINDOW_MS, or when the counters went back
// (a restart of the computer).
export function cpuWindow(samples, cpu, now) {
  const valid = (Array.isArray(samples) ? samples : []).filter((s) => s.at < now && now - s.at <= MAX_WINDOW_MS && s.total <= cpu.total && s.busy <= cpu.busy);
  const next = [...valid.slice(Math.max(0, valid.findLastIndex((s) => now - s.at >= WINDOW_MS))), { at: now, busy: cpu.busy, total: cpu.total }];
  const first = next[0];
  const span = cpu.total - first.total;
  const percent = now - first.at >= MIN_WINDOW_MS && span > 0 ? (100 * (cpu.busy - first.busy)) / span : null;
  return { samples: next, percent };
}

// What is over its limit in a reading: [] when nothing is. `share` scales the CPU and load limits (the recovery threshold).
export function hostOverload(reading, cfg, share = 1) {
  const out = [];
  const { cpuPercent, load5, cores, memoryPressure } = reading ?? {};
  if (Number.isFinite(cpuPercent) && cpuPercent > cfg.maxCpuPercent * share) out.push(`${CPU}${Math.round(cpuPercent)}% busy (limit ${cfg.maxCpuPercent}%)`);
  if (Number.isFinite(load5) && cores > 0 && load5 / cores > cfg.maxLoadPerCore * share) {
    out.push(`load ${load5.toFixed(1)} on ${cores} cores (limit ${(cfg.maxLoadPerCore * cores).toFixed(1)})`);
  }
  const level = PRESSURE[cfg.memoryPressure];
  if (level && Number.isInteger(memoryPressure) && memoryPressure >= level) out.push(`${MEMORY} ${PRESSURE_NAME[memoryPressure] ?? memoryPressure}`);
  return out;
}

// The numbers behind hostOverload, as data: { kind: "host", cpuPercent?, cpuLimit?, load5?, loadLimit?, cores?, memory? }.
// It holds only the measures that are over their limit, with the same test and the same rounding as the reason text.
export function hostCause(reading, cfg, share = 1) {
  const cause = { kind: "host" };
  const { cpuPercent, load5, cores, memoryPressure } = reading ?? {};
  if (Number.isFinite(cpuPercent) && cpuPercent > cfg.maxCpuPercent * share) Object.assign(cause, { cpuPercent: Math.round(cpuPercent), cpuLimit: cfg.maxCpuPercent });
  if (Number.isFinite(load5) && cores > 0 && load5 / cores > cfg.maxLoadPerCore * share) {
    Object.assign(cause, { load5: Number(load5.toFixed(1)), loadLimit: Number((cfg.maxLoadPerCore * cores).toFixed(1)), cores });
  }
  const level = PRESSURE[cfg.memoryPressure];
  if (level && Number.isInteger(memoryPressure) && memoryPressure >= level) cause.memory = PRESSURE_NAME[memoryPressure] ?? String(memoryPressure);
  return cause;
}

// The reading the limits judge: the CPU times become the CPU share over the samples in the state doc (a new engine
// process goes on with them).
function trackHost(engine, now) {
  const { cpu, ...reading } = engine.hostReading() ?? {};
  if (!cpu) return reading;
  const doc = engineState(engine).doc(HOST_DOC);
  const window = cpuWindow(doc.get({}).samples, cpu, now);
  doc.update((cur) => ({ ...cur, samples: window.samples }));
  return { ...reading, cpuPercent: window.percent };
}

// The start budget (between the recovery share and the limit): a host with little CPU headroom takes one new start in
// WINDOW_MS. A new run shows in the CPU share only minutes after it starts, so every new start the engine recorded in
// the window counts against the budget at once. Returns null for no limit (an unknown share, a share at the recovery
// share or less), else { left, reason }.
export function startBudget(cpuPercent, cfg, recentStarts = 0) {
  if (!Number.isFinite(cpuPercent) || cpuPercent <= cfg.maxCpuPercent * RECOVER_SHARE) return null;
  return {
    left: Math.max(0, 1 - recentStarts),
    reason: `${HOST_REASON} ${CPU}${Math.round(cpuPercent)}% busy (limit ${cfg.maxCpuPercent}%), one new start per ${WINDOW_MS / 60_000} minutes`,
  };
}

const recentStarts = (starts, now) => (Array.isArray(starts) ? starts : []).filter((t) => t <= now && now - t < WINDOW_MS);

// The start throttle in the state doc now: { at, cpuPercent, limit, left, reason }, or null. The host-load step writes
// the band of each tick; a band older than WINDOW_MS (an engine that stopped) is no limit. `where`: the engine's state
// object or the state directory (stateOf).
export function hostThrottle(where, now) {
  const doc = stateOf(where).doc(HOST_DOC).get({}) ?? {};
  const t = doc.throttle;
  if (!t || !(now - Date.parse(t.at) < WINDOW_MS)) return null;
  const budget = startBudget(t.cpuPercent, { maxCpuPercent: t.limit }, recentStarts(doc.starts, now).length);
  return budget ? { at: t.at, cpuPercent: Math.round(t.cpuPercent), limit: t.limit, ...budget } : null;
}

// The start budget for a tick's fill: null (no limit) for an engine without a host reading, else hostThrottle.
export const hostStartsLeft = (engine, now) => (typeof engine.hostReading === "function" ? hostThrottle(engineState(engine), now) : null);

// Records a new start (a new implementer, a planner) of an engine with a host reading, in every band: a burst while the
// host had much headroom also counts when the share then rises.
export function recordHostStart(engine, now) {
  if (typeof engine.hostReading !== "function") return;
  engineState(engine).doc(HOST_DOC).update((cur) => ({ ...cur, starts: [...recentStarts(cur?.starts, now), now] }));
}

// Stores the band of this tick: the throttle while the share is over the recovery share, else null.
function recordThrottle(engine, reading, cfg, now) {
  const throttle = cfg.enabled && startBudget(reading?.cpuPercent, cfg)
    ? { at: new Date(now).toISOString(), cpuPercent: reading.cpuPercent, limit: cfg.maxCpuPercent }
    : null;
  const doc = engineState(engine).doc(HOST_DOC);
  if (throttle || doc.get({})?.throttle) doc.update((cur) => ({ ...cur, throttle }));
}

// A pause that has held for a long time on a host that is still over a limit: the guard cannot lower the load, only
// the maintainer can. Called when the pause is extended, so at most one time in half a hold.
function tellLongPause(engine, mine, detail, now) {
  const held = now - Date.parse(mine.at);
  if (!(held >= LONG_HOLD_MS)) return;
  emitNotify(engine.config, "engine.host-overloaded", { repo: engine.repo, minutes: Math.round(held / 60000), reason: detail }, { dir: engine.dir, now, repo: engine.repo, key: `engine.host-overloaded ${mine.id}`, windowMs: NOTIFY_AGAIN_MS });
}

// True when the host pause may lift. Between the recovery threshold and the limit a pause stays until its end. So does
// a pause for memory pressure: the level has no band of its own, and a level that moves between warn and normal must
// not flap. So does a pause for the CPU while there is no CPU share (an engine that just started): nothing shows a
// recovery.
function settled(mine, reading, cfg) {
  const reason = String(mine.reason);
  if (reason.includes(MEMORY) || (reason.includes(CPU) && !Number.isFinite(reading.cpuPercent))) return false;
  return !hostOverload(reading, cfg, RECOVER_SHARE).length;
}

// Stores the fseventsd reading of this tick: { at, rssMB, limitMB }, or null (no reading, no limit, a throwing probe). A
// signal only: no pause and no event, and it does not depend on `engine.hostLoad.enabled`.
// An engine without `fseventsdReading` (a bare `engine tick`, a test) records nothing. A failure never breaks the tick.
function recordFseventsd(engine, now) {
  if (typeof engine.fseventsdReading !== "function") return;
  const limitMB = hostLoadConfig(engine.config).fseventsdMaxMB;
  let reading = null;
  try {
    reading = limitMB > 0 ? engine.fseventsdReading() : null;
  } catch (e) {
    ignore("fseventsd memory unknown: no warning, the tick goes on", e);
  }
  const next = Number.isFinite(reading?.rssMB) ? { at: new Date(now).toISOString(), rssMB: reading.rssMB, limitMB } : null;
  const doc = engineState(engine).doc(HOST_DOC);
  if (next || doc.get({})?.fseventsd) doc.update((cur) => ({ ...cur, fseventsd: next }));
}

// The fseventsd reading while it is over its limit and newer than MAX_WINDOW_MS, else null. `where`: as hostThrottle.
export function hostFseventsd(where, now) {
  const f = stateOf(where).doc(HOST_DOC).get({})?.fseventsd;
  if (!f || !(now - Date.parse(f.at) < MAX_WINDOW_MS) || !(f.rssMB > f.limitMB)) return null;
  return { at: f.at, rssMB: f.rssMB, limitMB: f.limitMB };
}

// Writes, extends and removes the engine's host load pause. Returns { action: "pause"|"extend"|"clear", detail } or null.
export function syncHostLoadPause(engine, now = engine.now?.() ?? Date.now()) {
  const store = engine.store;
  if (!store) return null;
  if (!engine.dryRun) store.pruneRuntime({ hostOnly: true, events: engineState(engine).events });
  recordFseventsd(engine, now);
  if (typeof engine.hostReading !== "function") return null;
  const cfg = hostLoadConfig(engine.config);
  const entries = store.runtime({ kind: "pause" });
  const mine = entries.find(isHostLoadPause);
  const events = engineState(engine).events;
  const clear = (why) => {
    store.removeRuntime((e) => e.id === mine.id, { by: "engine", reason: why });
    events.append({ kind: "engine.host_resume", pauseId: mine.id }, now);
    return { action: "clear", detail: why };
  };
  if (!cfg.enabled) {
    recordThrottle(engine, null, cfg, now);
    return mine ? clear("host load guard off") : null;
  }
  const reading = trackHost(engine, now);
  recordThrottle(engine, reading, cfg, now);
  const over = hostOverload(reading, cfg);
  if (!over.length) {
    return mine && settled(mine, reading, cfg) ? clear("host recovered") : null;
  }
  // Another dispatch-wide pause stands: it already holds new work, and it is not the engine's to touch.
  if (!mine && entries.some((e) => !e.provider)) return null;
  // Extended only in the second half of the hold, so a long overload does not write an entry each tick.
  const holdMs = cfg.holdMinutes * 60000;
  if (mine && typeof mine.until === "string" && Date.parse(mine.until) - now > holdMs / 2) return null;
  const detail = over.join(", ");
  const until = new Date(now + holdMs).toISOString();
  // An extend keeps the entry and its id (and the reason of the first reading), so the pause stays one signal.
  const entry = mine
    ? store.extendRuntime(mine.id, until, { by: "engine" })
    : store.addRuntime({ kind: "pause", noNew: true, until, reason: `${HOST_REASON} ${detail}`, cause: hostCause(reading, cfg), by: "engine" }, { by: "engine" });
  events.append({ kind: "engine.host_pause", pauseId: entry.id, until, ...reading }, now);
  if (mine) tellLongPause(engine, mine, detail, now);
  return { action: mine ? "extend" : "pause", detail };
}
