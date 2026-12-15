// State-format version compatibility check: fail closed when a state directory was written by a newer engine/CLI
// layout than this binary supports. Reads state.json directly without creating directories, taking locks, or writing.
import path from "node:path";
import { readJson } from "../store.mjs";

export const STATE_VERSION = 4;
export const INCOMPATIBLE_STATE_VERSION = "INCOMPATIBLE_STATE_VERSION";

export function readStateVersion(dir) {
  if (typeof dir !== "string" || !dir) return null;
  const doc = readJson(path.join(dir, "state.json"), null);
  const v = doc?.v;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function formatIncompatibleStateError(dir, recorded, supported) {
  return `Incompatible APM state format: state directory ${dir} is at version ${recorded}, but this binary supports up to version ${supported}. Install or update apm-flow to a version that supports state version ${recorded}, then restart the engine.`;
}

export function assertStateVersion(dir, { maxVersion = STATE_VERSION } = {}) {
  const recorded = readStateVersion(dir);
  if (recorded !== null && recorded > maxVersion) {
    const err = new Error(formatIncompatibleStateError(dir, recorded, maxVersion));
    err.code = INCOMPATIBLE_STATE_VERSION;
    err.recorded = recorded;
    err.supported = maxVersion;
    err.dir = dir;
    throw err;
  }
  return recorded;
}
