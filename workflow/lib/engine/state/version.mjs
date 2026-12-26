// State-format version compatibility check: fail closed when a state directory was written by a newer engine/CLI
// layout than this binary supports. Reads state.json directly without creating directories, taking locks, or writing.
import fs from "node:fs";
import path from "node:path";
import { readJson } from "../store.mjs";
import { indexed } from "./common.mjs";
import { NEW_STATE, OLD_STATE, renameInValue } from "../../../../shared/state-rename.mjs";
import { STATE_VERSION } from "../../../../shared/state-version.mjs";

// Version 5: a state was renamed. A directory at version 4 may hold the old name in live records: the engine refuses it
// then, until `apm-flow migrate --apply` rewrote them and stamped version 5. Without such a record the directory
// reads as it is, with a warning that names apm-flow migrate.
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

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SINGLE_DOCS = ["queue.json", "works.json", "stalls.json", "snapshot.json", "drops.json", "merge-queue.json"];
const list = (d) => {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
};
const jsonFiles = (d) => list(d).filter((n) => n.endsWith(".json"));

// The live state documents: [{ file, doc }]. Live means a document the engine reads again: the single documents, the
// implementer bindings, open decisions, open signals, and runs that are live or not yet routed. Finished runs,
// answered decisions, acknowledged signals and the event log are history. `fast`: read only the days that the run
// index (runs/active.json) names, not every day folder (the gate runs on each tick of an older state).
export function liveStateDocs(dir, { fast = false } = {}) {
  const out = [];
  const add = (file, keep) => {
    const doc = readJson(file, null);
    if (doc !== null && (!keep || keep(doc))) out.push({ file, doc });
  };
  for (const f of SINGLE_DOCS) add(path.join(dir, f));
  for (const f of jsonFiles(path.join(dir, "implementers"))) add(path.join(dir, "implementers", f));
  for (const f of jsonFiles(path.join(dir, "decisions"))) add(path.join(dir, "decisions", f), (d) => d.status === "open");
  for (const f of jsonFiles(path.join(dir, "signals"))) add(path.join(dir, "signals", f), (s) => !s.ack);
  const runs = path.join(dir, "runs");
  const live = (r) => r && typeof r === "object" && r.run && indexed(r);
  for (const f of jsonFiles(runs).filter((n) => n !== "active.json")) add(path.join(runs, f), live);
  const index = fast ? readJson(path.join(runs, "active.json"), null) : null;
  const days = index && typeof index === "object" ? [...new Set(Object.values(index).filter((d) => typeof d === "string" && DAY.test(d)))] : list(runs).filter((n) => DAY.test(n));
  for (const d of days) for (const f of jsonFiles(path.join(runs, d))) add(path.join(runs, d, f), live);
  return out;
}

// Whether a live record still names the old state: the one data change that no older reader can handle.
export const hasLiveOldState = (dir) => liveStateDocs(dir, { fast: true }).some(({ doc }) => renameInValue(doc).count > 0);

// The reason and the fix for an older state directory that can still be read: a message that names apm-flow migrate,
// or null when the directory is current, new or newer.
export function stateVersionWarning(dir) {
  const recorded = readStateVersion(dir);
  if (recorded === null || recorded >= STATE_VERSION) return null;
  return `APM state ${dir} is at version ${recorded}, this build writes version ${STATE_VERSION}. No live record needs a rewrite, so the engine goes on; run apm-flow migrate (dry run), then apm-flow migrate --apply to stamp version ${STATE_VERSION}`;
}

// Refuses a directory whose live records still need apm-flow migrate: a live record that names the old state, in a
// directory below the current version or with no state.json. An older directory with no such record is read as it is
// (stateVersionWarning). A directory with neither starts at the current version.
export function assertStateMigrated(dir) {
  const recorded = readStateVersion(dir);
  if ((recorded === null || recorded < STATE_VERSION) && hasLiveOldState(dir)) {
    const err = new Error(`APM state ${dir} is at version ${recorded ?? "none"} and a live record still names the state ${OLD_STATE}, which was renamed to ${NEW_STATE}. Pause dispatch, then run apm-flow migrate (dry run) and apm-flow migrate --apply; the engine starts no work until then.`);
    err.code = STATE_NEEDS_MIGRATION;
    err.recorded = recorded;
    err.dir = dir;
    throw err;
  }
  return recorded;
}

export const stateDirExists = (dir) => typeof dir === "string" && fs.existsSync(dir);
