// The supervisor's mode (workflow/spec/supervisor.md): idle, copilot or autopilot.
//
// The mode is runtime state only (not in profile config), so the maintainer switches it from the board or
// `apm-flow supervisor mode` and the engine honors it immediately (every tick, every `apm-flow decide`), with no
// profile save and no restart. It lives in supervisor-mode.json in the state directory: { mode, by, at }.
//
// When supervisor-mode.json does not exist yet, the default is `copilot`. Legacy `overseer.mode` in old profiles is
// migrated once into supervisor-mode.json by `workflow/lib/config/upgrade.mjs`.
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../../shared/ignore.mjs";
import { stateOf } from "./engine/state/index.mjs";
import { readJson, writeJson } from "./state.mjs";

export const SUPERVISOR_MODES = ["idle", "copilot", "autopilot"];
export const DEFAULT_SUPERVISOR_MODE = "copilot";
export const MODE_FILE = "supervisor-mode.json";

const FROM_LEGACY = { on: "autopilot", recommend: "copilot", off: "idle" };
const TO_LEGACY = { autopilot: "on", copilot: "recommend", idle: "off" };

export const isSupervisorMode = (m) => SUPERVISOR_MODES.includes(m);
export const legacyOf = (mode) => TO_LEGACY[mode] ?? "recommend";
export const normalizeLegacyMode = (m) => (isSupervisorMode(m) ? m : FROM_LEGACY[m] ?? null);

// The runtime record as written, or null (a missing or damaged file, or an unknown mode, reads as unset).
export function readMode(dir) {
  const r = dir ? readJson(path.join(dir, MODE_FILE), null) : null;
  return r && isSupervisorMode(r.mode) ? r : null;
}

// The mode in force: the maintainer's runtime switch in supervisor-mode.json, else `copilot`.
export const supervisorModeOf = (_config, dir = null) => readMode(dir)?.mode ?? DEFAULT_SUPERVISOR_MODE;

// Switches the mode. Atomic (writeJson replaces the file), so a reader sees the old or the new mode, never a torn one.
export function setMode(dir, mode, { by = null, now = Date.now() } = {}) {
  if (!isSupervisorMode(mode)) throw new Error(`the supervisor mode is one of ${SUPERVISOR_MODES.join(", ")}, not ${JSON.stringify(mode)}`);
  fs.mkdirSync(dir, { recursive: true });
  const previous = readMode(dir)?.mode ?? null;
  const record = { mode, by, at: new Date(now).toISOString() };
  writeJson(path.join(dir, MODE_FILE), record);
  try {
    stateOf(dir).events.append({ kind: "supervisor.mode", mode, from: previous, by }, now);
  } catch (e) {
    ignore("mode switch outside an initialized engine state directory: no event appended", e);
  }
  return record;
}

// One-time migration from legacy `overseer.mode` or `supervisor.mode` in a profile into supervisor-mode.json.
// Never overwrites an existing runtime switch.
export function migrateLegacyMode(dir, rawMode, { by = "upgrade", now = Date.now() } = {}) {
  if (!dir || readMode(dir)) return null;
  const mapped = normalizeLegacyMode(rawMode);
  if (!mapped) return null;
  return setMode(dir, mapped, { by, now });
}
