// State-format version compatibility check: fail closed when a state directory was written by a newer engine/CLI
// layout than this binary supports. Reads state.json directly without creating directories, taking locks, or writing.
import fs from "node:fs";
import path from "node:path";
import { readJson } from "../store.mjs";
import { NEW_STATE, OLD_STATE } from "../../../../shared/state-rename.mjs";
import { STATE_VERSION } from "../../../../shared/state-version.mjs";

// Version 5: a state was renamed. A directory at version 4 holds the old name in live records, so
// the engine refuses it until `apm-flow migrate --apply` rewrote them and stamped version 5.
export { STATE_VERSION };
export const STATE_NEEDS_MIGRATION = "STATE_NEEDS_MIGRATION";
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

// Records of an engine that ran before the state file existed, and that still name the old state: a scan of the text of
// the live record folders. A directory with no state.json and no such record is new.
export function hasStateRecords(dir) {
  const scan = (d, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return false;
    }
    return entries.some((e) => {
      const f = path.join(d, e.name);
      if (e.isDirectory()) return depth < 2 && scan(f, depth + 1);
      try {
        return e.name.endsWith(".json") && fs.readFileSync(f, "utf8").includes(OLD_STATE);
      } catch {
        return false;
      }
    });
  };
  return ["runs", "implementers", "decisions", "signals"].some((n) => scan(path.join(dir, n), 0));
}

// Refuses a directory that did not go through apm-flow migrate: any recorded version below the current one, or old-state records
// with no state.json at all. A directory with neither starts at the current version.
export function assertStateMigrated(dir) {
  const recorded = readStateVersion(dir);
  if (recorded === null ? hasStateRecords(dir) : recorded < STATE_VERSION) {
    const err = new Error(`APM state ${dir} is at version ${recorded ?? "none"}: the state ${OLD_STATE} was renamed to ${NEW_STATE}. Pause dispatch, then run apm-flow migrate (dry run) and apm-flow migrate --apply; the engine starts no work until then.`);
    err.code = STATE_NEEDS_MIGRATION;
    err.recorded = recorded;
    err.dir = dir;
    throw err;
  }
  return recorded;
}

export const stateDirExists = (dir) => typeof dir === "string" && fs.existsSync(dir);
