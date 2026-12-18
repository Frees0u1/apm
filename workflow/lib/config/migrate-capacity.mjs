// apm-flow migrate, the implementer cap: `dispatch.maxImplementers` is `dispatch.capacity.implementer` now, with no
// alias. The step moves the value when the new key is not set and drops the old key when it is. It covers every local
// profile, `.github/apm.example.yml`, a legacy `.github/apm.yml` of this checkout and the runtime overrides. Comments
// stay (YAML.parseDocument), each changed file but the tracked example keeps a `.bak-<stamp>` copy, and a second run
// changes nothing.
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { atomicWrite } from "./store.mjs";

const OLD = ["dispatch", "maxImplementers"];
const NEW = ["dispatch", "capacity", "implementer"];
const OLD_KEY = "dispatch.maxImplementers";

// Edits a parsed document in place. Returns "move", "drop" or null (nothing to do).
export function moveCapacityKey(doc) {
  if (!doc.hasIn(OLD)) return null;
  const value = doc.getIn(OLD, true); // the node, so its trailing comment moves with it
  doc.deleteIn(OLD);
  if (doc.hasIn(NEW)) return "drop";
  doc.setIn(NEW, value);
  return "move";
}

// The config files and runtime overrides that still name the old key: { files: [{ file, kind, action }], runtime: [{ id, value }] }.
export function planCapacity(store) {
  const files = [];
  const add = (file, kind) => {
    let doc;
    try {
      doc = YAML.parseDocument(fs.readFileSync(file, "utf8"));
    } catch {
      return;
    }
    if (doc.errors.length) return;
    const action = moveCapacityKey(doc);
    if (action) files.push({ file, kind, action });
  };
  for (const n of store.localProfiles()) add(store.profileFile(n), "profile");
  add(path.join(store.root, ".github", "apm.example.yml"), "example");
  add(path.join(store.root, ".github", "apm.yml"), "legacy");
  let runtime = [];
  try {
    runtime = store.runtime({ kind: "override", includeExpired: true }).filter((e) => e.key === OLD_KEY).map((e) => ({ id: e.id, value: e.value }));
  } catch {
    runtime = [];
  }
  return { repo: store.slug, files, runtime };
}

export const capacityIsEmpty = (p) => !p.files.length && !p.runtime.length;

export function formatCapacity(plan, { applied = false } = {}) {
  const v = applied ? "" : "would ";
  const lines = [];
  const rel = (c) => (c.kind === "profile" ? path.basename(c.file) : path.basename(c.file) === "apm.yml" ? ".github/apm.yml" : ".github/apm.example.yml");
  for (const c of plan.files) lines.push(`${plan.repo}: ${v}${c.action === "move" ? "move dispatch.maxImplementers to dispatch.capacity.implementer" : "drop dispatch.maxImplementers (dispatch.capacity.implementer is set)"} in ${c.kind} ${rel(c)}${applied || c.kind === "example" ? "" : " (a backup is kept)"}`);
  for (const r of plan.runtime) lines.push(`${plan.repo}: ${v}drop the runtime override ${r.id} on dispatch.maxImplementers (value ${JSON.stringify(r.value)}); set dispatch.capacity.implementer with apm-flow override add if it is still needed`);
  if (capacityIsEmpty(plan)) lines.push(`${plan.repo}: nothing to migrate for the implementer cap`);
  return lines.join("\n");
}

// Writes the plan, listed again from the files. Returns { files, runtime } counts.
export function applyCapacity(store, { now = () => Date.now(), by } = {}) {
  const stamp = new Date(now()).toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  const done = { files: 0, runtime: 0 };
  for (const c of planCapacity(store).files) {
    const text = fs.readFileSync(c.file, "utf8");
    const doc = YAML.parseDocument(text);
    if (!moveCapacityKey(doc)) continue;
    const next = String(doc);
    if (YAML.parseDocument(next).errors.length) throw new Error(`${c.file}: could not change dispatch.maxImplementers without breaking the file; edit it by hand`);
    // The example file is tracked: git keeps its old text.
    if (c.kind !== "example") fs.copyFileSync(c.file, `${c.file}.bak-${stamp}`);
    atomicWrite(c.file, next);
    done.files += 1;
  }
  done.runtime = store.removeRuntime((e) => e.kind === "override" && e.key === OLD_KEY, { by, reason: "migrated: dispatch.maxImplementers is dispatch.capacity.implementer" }).length;
  return done;
}
