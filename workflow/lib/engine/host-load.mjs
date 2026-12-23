// Host load guard: nothing new starts while the host is overloaded.
// Each tick the engine host reads the 5 minute load average for each core and, on macOS, the kernel memory pressure
// level (`engine.hostReading`, readHostLoad below). Over a limit of `engine.hostLoad`, the engine writes one
// dispatch-wide `pause` runtime entry of its own (`by: engine`, `noNew: true`, reason `host: …`) that ends
// `holdMinutes` later: in-flight runs, merges and cleanup go on. While the host stays over the limit the engine extends
// the entry, and it removes the entry when the host is back under the limits (the load at 80% of its limit or less; a
// pause for memory pressure runs to its end). Another dispatch-wide pause (a maintainer's, the engine's quota pause) is
// never replaced or removed, and none is written beside it. The engine's quota pause replaces a host pause (quota.mjs). An engine without `hostReading` (a bare `engine tick`, a test) has no guard.
import { execFileSync } from "node:child_process";
import os from "node:os";
import { ignore } from "../../../shared/ignore.mjs";
import { engineState } from "./state/index.mjs";

const HOST_REASON = "host:";
const MEMORY = "memory pressure";
const PRESSURE = { warn: 2, critical: 4 };
const PRESSURE_NAME = { 1: "normal", 2: "warn", 4: "critical" };
// The load must fall to this share of its limit before the pause lifts, so a load at the limit does not flap.
const RECOVER_SHARE = 0.8;

export function hostLoadConfig(config) {
  const c = config?.engine?.hostLoad ?? {};
  return {
    enabled: c.enabled !== false,
    maxLoadPerCore: typeof c.maxLoadPerCore === "number" && c.maxLoadPerCore > 0 ? c.maxLoadPerCore : 1.5,
    memoryPressure: ["warn", "critical", "off"].includes(c.memoryPressure) ? c.memoryPressure : "warn",
    holdMinutes: Number.isInteger(c.holdMinutes) && c.holdMinutes >= 1 ? c.holdMinutes : 10,
  };
}

// The host now: { load5, cores, memoryPressure }. memoryPressure is the macOS kernel level (1 normal, 2 warn,
// 4 critical), null where it cannot be read (another system, a failed read).
export function readHostLoad() {
  let memoryPressure = null;
  if (process.platform === "darwin") {
    try {
      const n = Number(execFileSync("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], { encoding: "utf8", timeout: 2000 }).trim());
      if (Number.isInteger(n)) memoryPressure = n;
    } catch (e) { ignore("memory pressure unknown: the load average still guards", e); }
  }
  return { load5: os.loadavg()[1], cores: os.availableParallelism(), memoryPressure };
}

// What is over its limit in a reading: [] when nothing is. `share` scales the load limit (the recovery threshold).
export function hostOverload(reading, cfg, share = 1) {
  const out = [];
  const { load5, cores, memoryPressure } = reading ?? {};
  if (Number.isFinite(load5) && cores > 0 && load5 / cores > cfg.maxLoadPerCore * share) {
    out.push(`load ${load5.toFixed(1)} on ${cores} cores (limit ${(cfg.maxLoadPerCore * cores).toFixed(1)})`);
  }
  const level = PRESSURE[cfg.memoryPressure];
  if (level && Number.isInteger(memoryPressure) && memoryPressure >= level) out.push(`${MEMORY} ${PRESSURE_NAME[memoryPressure] ?? memoryPressure}`);
  return out;
}

export const isHostLoadPause = (e) => e?.kind === "pause" && !e.provider && e.by === "engine" && String(e.reason || "").startsWith(HOST_REASON);

// Writes, extends and removes the engine's host load pause. Returns { action: "pause"|"extend"|"clear", detail } or null.
export function syncHostLoadPause(engine, now = engine.now?.() ?? Date.now()) {
  const store = engine.store;
  if (!store || typeof engine.hostReading !== "function") return null;
  const cfg = hostLoadConfig(engine.config);
  const entries = store.runtime({ kind: "pause" });
  const mine = entries.find(isHostLoadPause);
  const events = engineState(engine).events;
  const clear = (why) => {
    store.removeRuntime((e) => e.id === mine.id, { by: "engine", reason: why });
    events.append({ kind: "engine.host_resume", pauseId: mine.id }, now);
    return { action: "clear", detail: why };
  };
  if (!cfg.enabled) return mine ? clear("host load guard off") : null;
  const reading = engine.hostReading();
  const over = hostOverload(reading, cfg);
  if (!over.length) {
    // Between the recovery threshold and the limit an existing pause stays until its end. So does a pause for memory
    // pressure: the level has no band of its own, and a level that moves between warn and normal must not flap.
    const settled = mine && !String(mine.reason).includes(MEMORY) && !hostOverload(reading, cfg, RECOVER_SHARE).length;
    return settled ? clear("host recovered") : null;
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
    : store.addRuntime({ kind: "pause", noNew: true, until, reason: `${HOST_REASON} ${detail}`, by: "engine" }, { by: "engine" });
  events.append({ kind: "engine.host_pause", pauseId: entry.id, until, ...reading }, now);
  return { action: mine ? "extend" : "pause", detail };
}
