// apm-flow migrate, the implementer cap: `dispatch.maxImplementers` is `dispatch.capacity.implementer` now, with no
// alias. The step moves the value when the new key is not set and drops the old key when it is. It covers every local
// profile, `.github/apm.example.yml`, the repository's profile templates and the runtime overrides. The legacy
// `.github/apm.yml` stays as it is: nothing reads it, and the v1 import (migrate.mjs) moves the key when it copies the
// file into a profile. Comments stay (YAML.parseDocument), each changed local profile keeps a `.bak-<stamp>` copy (the
// tracked files have git), and a second run changes nothing. A file the step cannot edit safely is listed as an error
// ("edit it by hand") and never stops the other files.
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { ignore } from "../../../shared/ignore.mjs";
import { atomicWrite } from "./store.mjs";

const OLD = "maxImplementers";
const OLD_KEY = "dispatch.maxImplementers";
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Edits a parsed document in place. Returns "move", "drop" or null (nothing to do). The comment above the old key
// moves with it. Throws when dispatch.capacity is not a mapping.
export function moveCapacityKey(doc) {
  const dispatch = doc.get("dispatch", true);
  const pair = YAML.isMap(dispatch) ? dispatch.items.find((p) => (p.key?.value ?? p.key) === OLD) : null;
  if (!pair) return null;
  const comment = pair.key?.commentBefore;
  dispatch.items.splice(dispatch.items.indexOf(pair), 1);
  let capacity = dispatch.get("capacity", true);
  if (capacity === undefined || (YAML.isScalar(capacity) && capacity.value === null)) {
    capacity = doc.createNode({});
    dispatch.set("capacity", capacity);
  } else if (!YAML.isMap(capacity)) throw new Error("dispatch.capacity is not a mapping");
  const set = capacity.has("implementer");
  if (!set) capacity.set("implementer", pair.value);
  const target = set ? dispatch.items.find((p) => (p.key?.value ?? p.key) === "capacity") : capacity.items.find((p) => (p.key?.value ?? p.key) === "implementer");
  if (comment && target) {
    if (!YAML.isScalar(target.key)) target.key = new YAML.Scalar(target.key);
    target.key.commentBefore = comment;
  }
  return set ? "drop" : "move";
}

// The open PRs whose branch still has the old example file: after the deployment each such worktree fails the config check.
function staleBranches(gh) {
  const out = [];
  for (const p of gh?.openPrs?.() ?? []) {
    if (p.isCrossRepository) continue;
    try {
      const file = gh.json("api", `repos/{owner}/{repo}/contents/.github/apm.example.yml?ref=${encodeURIComponent(p.headRefName)}`);
      if (YAML.parse(Buffer.from(file?.content ?? "", "base64").toString("utf8"))?.dispatch?.[OLD] !== undefined) out.push(`#${p.number} (${p.headRefName})`);
    } catch (e) {
      ignore("a branch without a readable example file has nothing to merge", e);
    }
  }
  return out;
}

// The edit of one runtime override on key `dispatch` whose mapping has the old member: the new entry value, with the
// old key moved or dropped.
function overrideValue(value) {
  const { [OLD]: old, ...rest } = value;
  const cap = isObj(rest.capacity) ? rest.capacity : {};
  return { ...rest, capacity: { ...cap, implementer: cap.implementer ?? old } };
}
const staleOverride = (e) => e.kind === "override" && (e.key === OLD_KEY || (e.key === "dispatch" && isObj(e.value) && Object.hasOwn(e.value, OLD)));

// What still names the old key: { repo, files: [{ file, kind, action }], runtime: [{ id, key, value }], errors, branches }.
// `gh` (optional) lists the open PR branches whose example file still has it.
export function planCapacity(store, { gh = null } = {}) {
  const files = [];
  const errors = [];
  const add = (file, kind) => {
    let doc;
    try {
      doc = YAML.parseDocument(fs.readFileSync(file, "utf8"));
    } catch {
      return;
    }
    if (doc.errors.length) return;
    try {
      const action = moveCapacityKey(doc);
      if (action) files.push({ file, kind, action });
    } catch (e) {
      errors.push(`${kind} ${path.basename(file)}: ${e.message}; edit it by hand (move dispatch.maxImplementers to dispatch.capacity.implementer)`);
    }
  };
  for (const n of store.localProfiles()) add(store.profileFile(n), "profile");
  add(path.join(store.root, ".github", "apm.example.yml"), "example");
  for (const t of store.templates().filter((x) => x.source === "repo")) add(t.file, "template");
  let runtime = [];
  try {
    runtime = store.runtime({ includeExpired: true }).filter(staleOverride).map((e) => ({ id: e.id, key: e.key, value: e.value }));
  } catch {
    runtime = [];
  }
  return { repo: store.slug, files, runtime, errors, branches: files.some((f) => f.kind === "example") ? staleBranches(gh) : [] };
}

export const capacityIsEmpty = (p) => !p.files.length && !p.runtime.length && !p.errors.length;

export function formatCapacity(plan, { applied = false } = {}) {
  const v = applied ? "" : "would ";
  const lines = [];
  const rel = (c) => (c.kind === "example" ? ".github/apm.example.yml" : c.kind === "template" ? `.github/apm/profiles/${path.basename(c.file)}` : path.basename(c.file));
  for (const c of plan.files) lines.push(`${plan.repo}: ${v}${c.action === "move" ? "move dispatch.maxImplementers to dispatch.capacity.implementer" : "drop dispatch.maxImplementers (dispatch.capacity.implementer is set)"} in ${c.kind} ${rel(c)}${applied || c.kind !== "profile" ? "" : " (a backup is kept)"}`);
  for (const r of plan.runtime) lines.push(`${plan.repo}: ${v}${r.key === OLD_KEY ? `drop the runtime override ${r.id} on dispatch.maxImplementers (value ${JSON.stringify(r.value)}); set dispatch.capacity.implementer with apm-flow override add if it is still needed` : `change the runtime override ${r.id} on dispatch: move its maxImplementers to capacity.implementer`}`);
  if (capacityIsEmpty(plan)) lines.push(`${plan.repo}: nothing to migrate for the implementer cap`);
  for (const e of plan.errors) lines.push(`${plan.repo}: blocked: ${e}`);
  if (plan.files.some((f) => f.kind !== "profile")) lines.push(`${plan.repo}: note: the example file and the repository templates are rewritten in this checkout only: merge that change into the default branch by PR (the engine reads the repository config there)`);
  if (plan.branches.length) lines.push(`${plan.repo}: note: open PRs whose branch still has the old .github/apm.example.yml (merge the default branch into each after the config change lands): ${plan.branches.join(", ")}`);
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
    // The tracked files (the example, the templates) have git; a local profile does not.
    if (c.kind === "profile") fs.copyFileSync(c.file, `${c.file}.bak-${stamp}`);
    atomicWrite(c.file, next);
    done.files += 1;
  }
  for (const r of planCapacity(store).runtime) {
    if (r.key === OLD_KEY) done.runtime += store.removeRuntime(r.id, { by, reason: "migrated: dispatch.maxImplementers is dispatch.capacity.implementer" }).length;
    else done.runtime += store.updateRuntime(r.id, (e) => ({ ...e, value: overrideValue(e.value) })) ? 1 : 0;
  }
  return done;
}
