// Upgrade on restart, the profiles (docs/architecture-v3 section 18): loading the config deletes the keys v3 removed
// from the local profiles, so a profile written for v2 keeps loading. Each change is a "profile.upgrade" event in the
// repository's state log, which engine/upgrade.mjs reports. Idempotent: a clean profile is left alone.
import fs from "node:fs";
import YAML from "yaml";
import { splitKey, validateValue } from "../../../shared/config-schema.mjs";
import { migrateLegacyMode } from "../supervisor-mode.mjs";
import { atomicWrite } from "../atomic-write.mjs";

// Map keys and fields v3 removed: the lander role (and its `land` policy), the agent-creation gate, and the quota
// wait limit (a quota wait is never a stall; only the maintainer hands it off).
const REMOVED_NAMES = ["lander", "land"];
const REMOVED_KEYS = ["permissions.agentCreation", "quota.handoffAfter"];

// The removed keys in one profile's values: map keys v3 no longer accepts (errors) and removed fields (warnings).
export function removedPaths(raw) {
  const { errors, warnings } = validateValue(raw && typeof raw === "object" ? raw : {});
  const paths = [];
  for (const e of errors) {
    const m = /^(\S+): "([^"]+)" is not one of /.exec(e);
    if (m && REMOVED_NAMES.includes(m[2])) paths.push(m[1]);
  }
  for (const w of warnings) {
    const m = /^(\S+): unknown key/.exec(w);
    if (m && REMOVED_KEYS.includes(m[1])) paths.push(m[1]);
  }
  return paths;
}

// Deletes the removed keys from every local profile (a backup of each changed file stays next to it), migrates
// `supervisor` config/rules/policies/grants to `supervisor` (moving any `supervisor.mode` / `supervisor.mode` into runtime
// `supervisor-mode.json`), and removes grants of removed roles. Returns [{ file, removed: [paths] }].
export function upgradeProfiles(store, now = Date.now(), { stateDir = null } = {}) {
  const out = [];
  const stamp = new Date(now).toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  const activeName = store.selection().name;
  const rewrite = (file, fn) => {
    const text = fs.readFileSync(file, "utf8");
    const doc = YAML.parseDocument(text);
    if (doc.errors.length) return;
    const removed = fn(doc);
    if (!removed.length) return;
    const next = String(doc);
    // An anchor on a deleted value would leave its aliases dangling: keep the file as it is and say so.
    if (YAML.parseDocument(next).errors.length) {
      out.push({ file, removed: [], error: `could not remove ${removed.join(", ")} without breaking the file; edit it by hand` });
      return;
    }
    fs.copyFileSync(file, `${file}.bak-${stamp}`);
    atomicWrite(file, next);
    out.push({ file, removed });
  };
  for (const name of activeName && fs.existsSync(store.machineProfileFile(activeName)) ? [activeName] : []) {
    rewrite(store.machineProfileFile(name), (doc) => {
      const changes = [];
      const ov = doc.get("overseer", true);
      if (YAML.isMap(ov)) {
        const legacyMode = ov.get("mode");
        if (legacyMode != null && stateDir && (!activeName || name === activeName)) {
          migrateLegacyMode(stateDir, legacyMode, { by: "upgrade", now });
        }
        for (const k of ["provider", "model", "effort"]) {
          const val = ov.get(k);
          if (val !== undefined && doc.getIn(["supervisor", k]) === undefined) doc.setIn(["supervisor", k], val);
        }
        doc.delete("overseer");
        changes.push("overseer -> supervisor");
      }
      if (doc.hasIn(["supervisor", "mode"])) {
        const modeVal = doc.getIn(["supervisor", "mode"]);
        if (modeVal != null && stateDir && (!activeName || name === activeName)) {
          migrateLegacyMode(stateDir, modeVal, { by: "upgrade", now });
        }
        doc.deleteIn(["supervisor", "mode"]);
        changes.push("supervisor.mode -> supervisor-mode.json");
      }
      for (const section of ["rules", "policies"]) {
        if (doc.hasIn(["permissions", section, "overseer"])) {
          const val = doc.getIn(["permissions", section, "overseer"]);
          if (!doc.hasIn(["permissions", section, "supervisor"])) doc.setIn(["permissions", section, "supervisor"], val);
          doc.deleteIn(["permissions", section, "overseer"]);
          changes.push(`permissions.${section}.overseer -> supervisor`);
        }
      }
      const { extends: _ext, ...values } = doc.toJS() ?? {};
      const paths = removedPaths(values);
      for (const p of paths) doc.deleteIn(splitKey(p));
      return [...changes, ...paths];
    });
  }
  if (fs.existsSync(store.permissionsFile)) {
    rewrite(store.permissionsFile, (doc) => {
      const list = doc.get("grants");
      if (!YAML.isSeq(list)) return [];
      const changes = [];
      for (const it of list.items) {
        if (YAML.isMap(it) && it.get("role") === "overseer") {
          it.set("role", "supervisor");
          changes.push(`grant ${it.get("id")} (overseer -> supervisor)`);
        }
      }
      const gone = list.items.filter((it) => YAML.isMap(it) && REMOVED_NAMES.includes(it.get("role")));
      list.items = list.items.filter((it) => !gone.includes(it));
      return [...changes, ...gone.map((it) => `grant ${it.get("id")} (role ${it.get("role")})`)];
    });
  }
  for (const r of out) store.event("profile.upgrade", { file: r.file, removed: r.removed, ...(r.error ? { error: r.error } : {}) });
  return out;
}

