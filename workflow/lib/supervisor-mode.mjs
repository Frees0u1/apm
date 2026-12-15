// The supervisor's mode (workflow/spec/supervisor.md): idle, copilot or autopilot.
//
// The mode is runtime state, not config, so the maintainer switches it from the board or `apm-flow supervisor mode`
// and the engine honors it at its very next read (every tick, every `apm-flow decide`), with no profile save and no
// restart. It lives in supervisor-mode.json in the state directory: { mode, by, at }.
//
// Without that file the mode comes from config: `supervisor.mode`, else the retired `overseer.mode`
// (on -> autopilot, recommend -> copilot, off -> idle), else copilot.
//
// The engine's decision code speaks the older words (`on`, `recommend`, `off`); `legacyOf` maps to them.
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

// The mode the configuration alone gives (no runtime file).
export function configuredMode(config) {
  const own = config?.supervisor?.mode;
  if (isSupervisorMode(own)) return own;
  return FROM_LEGACY[config?.overseer?.mode] ?? DEFAULT_SUPERVISOR_MODE;
}

// The runtime record as written, or null (a missing or damaged file, or an unknown mode, reads as unset).
export function readMode(dir) {
  const r = dir ? readJson(path.join(dir, MODE_FILE), null) : null;
  return r && isSupervisorMode(r.mode) ? r : null;
}

// The mode in force: the maintainer's runtime switch, else the configuration.
export const supervisorModeOf = (config, dir = null) => readMode(dir)?.mode ?? configuredMode(config);

// Switches the mode. Atomic (writeJson replaces the file), so a reader sees the old or the new mode, never a torn one.
export function setMode(dir, mode, { by = null, now = Date.now() } = {}) {
  if (!isSupervisorMode(mode)) throw new Error(`the supervisor mode is one of ${SUPERVISOR_MODES.join(", ")}, not ${JSON.stringify(mode)}`);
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
