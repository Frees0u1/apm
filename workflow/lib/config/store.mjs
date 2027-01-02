// ConfigStore: every read and write of the personal config layers goes through here. Each write validates
// the result first, writes atomically (temp file and rename, under a per-directory lock), keeps YAML comments, and
// appends an event to the state directory's events/<day>.jsonl.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import YAML from "yaml";
import { applyRenamedKeys, GRANT, misplacedKeys, notAKey, PERMISSION_ENTRY, RULE_DECISIONS, RUNTIME_KINDS, STALE_KEYS, splitKey, validateHomeFile, validateRuntimeEntry, validateValue, writableKey } from "../../../shared/config-schema.mjs";
import { activeEntries, normalizeEntries, selectEntry, validateEntry } from "./permission-entries.mjs";
import { KIT_TEMPLATES_DIR, PROFILE_NAME, TEMPLATES_DIR, machineProfilesDir, repoConfigDir, stateDirOf } from "./paths.mjs";
// A cycle with settings.mjs (it uses parseYamlFile), used only at call time.
import { editSettings as editSettingsFile, parseSettings, parseYamlFile, pruneEmpty, selectProfile, withSettingsLock } from "./settings.mjs";
// A cycle with resolve.mjs, used only at call time: a profile write is checked against the effective config.
import { repoLayer, resolveConfig } from "./resolve.mjs";
import { ignore } from "../../../shared/ignore.mjs";

// Removes one key from a YAML document and the mappings that the removal leaves empty.
function remove(doc, key) {
  const at = splitKey(key);
  doc.deleteIn(at);
  pruneEmpty(doc, at);
}
import { oldLocation, pickRepoConfig, REPO_CONFIG_PATH } from "../../../shared/repo-config.mjs";
import { firstLine, sameName } from "../../../shared/helpers.mjs";
import { readRegistry } from "../repos.mjs";
import { atomicWrite } from "../atomic-write.mjs";
import { appendEventLine } from "../engine/store.mjs";
import { stateOf } from "../engine/state/index.mjs";
import { withFileLock } from "../mutex.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const NO_PROFILE_TEXT = "no active local profile for this repository: run apm-flow migrate (dry run first, then --apply), or apm-flow profile new <name> and apm-flow profile use <name>";

// A lock file next to the config files; stale locks (including legacy .lock directories) are reclaimed atomically.
export function withLock(dir, fn, { retries = 100, waitMs = 20, staleMs = 10_000 } = {}) {
  return withFileLock(dir, ".lock", fn, {
    tries: retries + 1,
    waitMs,
    staleMs,
    onTimeout: () => new Error(`${dir} is locked by another apm-flow; try again`),
  });
}

// The board plugin cannot import workflow/, so the YAML reader lives with settings.yml in server/.
export { parseYamlFile };

// Parses "2h", "30m", "1d", "45s" or an ISO time into an ISO time (relative to now). null for "" / undefined.
export function parseUntil(value, now = Date.now()) {
  if (value === undefined || value === null || value === "") return null;
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d|w)$/.exec(String(value).trim());
  if (m) return new Date(now + Number(m[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[m[2]]).toISOString();
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new Error(`not a duration (30m, 2h, 1d) or time: ${value}`);
  return new Date(t).toISOString();
}

// A timed entry is expired once its until has passed; a condition ({labelled}) never expires by time.
export const isExpired = (entry, now = Date.now()) => typeof entry?.until === "string" && Date.parse(entry.until) <= now;
export const HOST_REASON = "host:";
export const isHostLoadPause = (e) => e?.kind === "pause" && !e.provider && e.by === "engine" && String(e.reason || "").startsWith(HOST_REASON);

// Checks one profile's raw mapping: types, unknown keys, and keys a profile may not hold (repository facts).
// A renamed key (RENAMED_KEYS) is a warning here, and its value is checked and placed under the new name.
export function validateProfile(raw, label) {
  const { extends: ext, ...own } = isObj(raw) ? raw : {};
  const { raw: values } = applyRenamedKeys(own);
  const { errors, warnings } = validateValue(isObj(raw) ? own : raw);
  const out = { errors: errors.map((e) => `${label}: ${e}`), warnings: warnings.map((w) => `${label}: ${w}`) };
  // A profile is complete on its own: a base it once named would silently stop applying, so say so.
  if (ext !== undefined) out.errors.push(`${label}: extends is not supported; a profile is complete on its own (copy a template with apm-flow profile new <name> --from repo:<template>)`);
  for (const k of misplacedKeys(values, ["policy"])) out.errors.push(`${label}: ${k} is a repository fact, not run policy; set it in .github/apm/config.yml by PR`);
  return out;
}

// runtime.json exists but cannot be read as runtime entries. Writes refuse; readers that must not stop warn.
export class RuntimeFileError extends Error {
  constructor(file, detail) {
    super(`${file}: ${detail}. Nothing was changed. Fix the file, or move it aside to start with no runtime entries (its pauses, deferrals, overrides and rules are not applied until then).`);
    this.name = "RuntimeFileError";
    this.file = file;
    this.detail = detail;
  }
}

const safeErrors = (fn) => {
  try {
    return fn().errors;
  } catch (e) {
    return [e.message];
  }
};

export class ConfigStore {
  // root: the checkout (for the repository config and the profile templates); slug: owner/repo.
  constructor({ root, slug, env = process.env, now = () => Date.now() }) {
    this.root = root;
    this.slug = slug;
    this.env = env;
    this.now = now;
    this.dir = repoConfigDir(slug, env);
    this.profilesDir = path.join(this.dir, "profiles");
    this.activeFile = path.join(this.dir, "active");
    this.runtimeFile = path.join(this.dir, "runtime.json");
    this.permissionsFile = path.join(this.dir, "permissions.yml");
    this.stateDir = stateDirOf(slug, env);
  }

  // --- events
  event(type, fields = {}) {
    const line = JSON.stringify({ at: new Date(this.now()).toISOString(), type, ...fields });
    try {
      appendEventLine(this.stateDir, line, this.now());
    } catch (e) {
      ignore("an event that cannot be appended is only logged; the caller still gets the line", e);
    }
    return line;
  }

  // Only migration scans old checkout templates.
  templatesDir() {
    return path.join(this.root, TEMPLATES_DIR);
  }
  templates({ migration = false } = {}) {
    const byName = new Map();
    const scan = (dir, source) => {
      if (!dir || !fs.existsSync(dir)) return;
      for (const f of fs.readdirSync(dir)) {
        if (!/\.ya?ml$/.test(f)) continue;
        const name = f.replace(/\.ya?ml$/, "");
        byName.set(name, { name, file: path.join(dir, f), source });
      }
    };
    scan(KIT_TEMPLATES_DIR, "kit");
    if (migration) scan(this.templatesDir(), "repo");
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }
  templateFile(name) {
    return this.templates().find((p) => p.name === name)?.file ?? null;
  }

  // --- local profiles
  profileFile(name) {
    if (!PROFILE_NAME.test(name)) throw new Error(`profile name: letters, digits, ".", "_" and "-", not ${JSON.stringify(name)}`);
    return path.join(this.profilesDir, `${name}.yml`);
  }
  localProfiles() {
    if (!fs.existsSync(this.profilesDir)) return [];
    return fs.readdirSync(this.profilesDir).filter((f) => f.endsWith(".yml")).map((f) => f.slice(0, -4)).sort();
  }
  hasProfile(name) {
    return PROFILE_NAME.test(name) && fs.existsSync(this.profileFile(name));
  }
  // A reference: "repo:<name>" (a template) or "<name>" (local). Returns { kind, name, file, raw }.
  // machine: read the machine profile (default: when the repository is in the new layout); false reads the old local profiles.
  readRef(ref, { machine = this.layout() === "machine" } = {}) {
    const repo = ref.startsWith("repo:");
    const name = repo ? ref.slice(5) : ref;
    const planned = this.#unsavedProfile(repo, machine, name);
    if (planned) return planned;
    if (!repo && machine) {
      const file = PROFILE_NAME.test(name) ? this.machineProfileFile(name) : null;
      if (!file || !fs.existsSync(file)) throw new Error(`profile "${name}" has no file at ${file ?? machineProfilesDir(this.env)}. Use apm-flow profile use <name> --repo ${this.slug} or set profiles.repos.${this.slug} or profiles.default in settings.yml`);
      return { kind: "profile", name, file, raw: parseYamlFile(file, `profile ${name}`) };
    }
    const file = repo ? this.templateFile(name) : this.hasProfile(name) ? this.profileFile(name) : null;
    if (!file) throw new Error(repo ? `no kit template "${name}". Use a kit template (apm-flow profile ls).` : `no local profile "${name}" (apm-flow profile ls)`);
    return { kind: repo ? "template" : "profile", name, file, raw: parseYamlFile(file, repo ? `${TEMPLATES_DIR}/${path.basename(file)}` : `profile ${name}`) };
  }
  // A profile that is not in a file yet, as readRef returns it, or null: the one under validation (pending) or a machine
  // profile that `apm-flow migrate` plans (pendingLayout).
  #unsavedProfile(repo, machine, name) {
    if (repo) return null;
    if (this.pending?.name === name) return { kind: "profile", name, file: machine ? this.machineProfileFile(name) : this.profileFile(name), raw: this.pending.raw };
    const raw = machine ? this.pendingLayout?.profiles?.[name] : undefined;
    return raw ? { kind: "profile", name, file: this.machineProfileFile(name), raw } : null;
  }
  active() {
    try {
      const name = fs.readFileSync(this.activeFile, "utf8").trim();
      return name || null;
    } catch {
      return null;
    }
  }

  // --- layout (P7): a repository with an `active` file is not migrated and requires migration; one without it loads the
  // layers of section P5, with settings.yml and the machine profiles. A writer never moves a repository to the other layout.
  // pendingLayout ({ settings?, profiles?, rules? }) is set by `apm-flow migrate` while it checks the new files of a repository
  // that is still in the old layout, before and after they are written: the repository then loads as the new layout,
  // from the planned values that the object holds and from the files for the rest.
  layout() {
    if (this.pendingLayout) return "machine";
    return fs.existsSync(this.activeFile) ? "legacy" : "machine";
  }
  // The profile this repository runs: { name, layout, selectedBy }. name is null with no selection. selectedBy is "active"
  // in the old layout, else the key of settings.yml (`profiles.repos.<owner/repo>` or `profiles.default`).
  selection() {
    const layout = this.layout();
    if (layout === "legacy") return { name: this.active(), layout, selectedBy: "active" };
    const picked = selectProfile(this.pendingLayout?.settings ?? parseSettings(this.env).raw, this.slug);
    return { name: picked?.name ?? null, layout, selectedBy: picked?.selectedBy ?? null };
  }
  // A machine profile (`<config home>/profiles/<name>.yml`).
  machineProfileFile(name) {
    if (!PROFILE_NAME.test(name)) throw new Error(`profile name: letters, digits, ".", "_" and "-", not ${JSON.stringify(name)}`);
    return path.join(machineProfilesDir(this.env), `${name}.yml`);
  }
  // The file of the selected profile in the current layout, or null with no selection.
  selectedProfileFile() {
    const { name, layout } = this.selection();
    if (!name) return null;
    return layout === "legacy" ? this.profileFile(name) : this.machineProfileFile(name);
  }

  repositories() {
    const targets = new Map();
    for (const { slug, path: root } of readRegistry({ env: this.env }).repos) {
      targets.set(slug, new ConfigStore({ root, slug, env: this.env, now: this.now }));
    }
    targets.set(this.slug, this);
    return targets;
  }

  // Local operations for init, import and repositories with an active file.
  use(name, by) {
    if (!this.hasProfile(name)) throw new Error(`no local profile "${name}"; create it with apm-flow profile new ${name}`);
    return withLock(this.dir, () => {
      const from = this.active();
      atomicWrite(this.activeFile, `${name}\n`);
      this.event("profile.use", { profile: name, from, by });
      return { from, to: name };
    });
  }

  // Writes a profile from YAML text, after validating it. Refuses to replace an existing one unless replace is set.
  writeProfileText(name, text, opts = {}) {
    this.profileFile(name);
    return withLock(this.dir, () => this.#writeProfileLocked(name, text, opts));
  }

  // The body of writeProfileText; the caller holds the lock, so a read-modify-write (editProfile) is one step.
  // keep: old keys the text may hold, because its source (a copied profile or template) already holds them.
  #writeProfileLocked(name, text, { by, replace = false, event = "profile.write", keep = [] } = {}) {
    const file = this.profileFile(name);
    let raw;
    try {
      raw = YAML.parse(text) ?? {};
    } catch (e) {
      throw new Error(`profile ${name}: not valid YAML: ${firstLine(e)}`);
    }
    if (!isObj(raw)) throw new Error(`profile ${name}: must be a mapping`);
    const { errors } = validateProfile(raw, `profile ${name}`);
    // Reading an old key only warns; a write must not add one (a key the file has already stays, until apm-flow migrate).
    const kept = [...keep];
    try {
      kept.push(...applyRenamedKeys(fs.existsSync(file) ? YAML.parse(fs.readFileSync(file, "utf8")) : null).found);
    } catch (e) {
      ignore("an unreadable current file keeps no old key", e);
    }
    for (const k of applyRenamedKeys(raw).found) if (!kept.includes(k)) errors.push(`profile ${name}: ${STALE_KEYS[k]}`);
    if (!errors.length) errors.push(...this.#newEffectiveErrors(name, raw));
    if (errors.length) throw new Error(`not written:\n- ${errors.join("\n- ")}`);
    if (fs.existsSync(file) && !replace) throw new Error(`profile ${name} exists; not replaced`);
    atomicWrite(file, text.endsWith("\n") ? text : `${text}\n`);
    this.event(event, { profile: name, by });
    return file;
  }

  // Errors the effective config with this profile would have that it does not have now (coherence across layers,
  // e.g. a role's provider that the repository's dispatch.providers does not allow), so an unrelated old problem never
  // blocks a write.
  // machine: the profile is the selected machine profile, so the check runs on the selection and not on a local profile.
  #newEffectiveErrors(name, raw, { machine = false } = {}) {
    const opts = { profile: name, runtime: false, local: !machine };
    const before = (machine ? fs.existsSync(this.machineProfileFile(name)) : this.hasProfile(name)) ? safeErrors(() => resolveConfig(this, opts)) : [];
    this.pending = { name, raw };
    try {
      const after = safeErrors(() => resolveConfig(this, opts));
      return after.filter((e) => !before.includes(e));
    } finally {
      this.pending = null;
    }
  }

  // Sets (value !== undefined) or removes one key in a local profile, keeping its comments. The schema checks the key.
  // The read, the edit and the write happen under one lock, so two concurrent edits never lose one.
  editProfile(name, key, value, { by } = {}) {
    const file = this.profileFile(name);
    if (!writableKey(key, value === undefined)) throw new Error(notAKey(key, " (apm-flow config schema lists them)"));
    return withLock(this.dir, () => {
      if (!fs.existsSync(file)) throw new Error(`no local profile "${name}"`);
      const doc = YAML.parseDocument(fs.readFileSync(file, "utf8"));
      if (value === undefined) remove(doc, key);
      else doc.setIn(splitKey(key), value);
      return this.#writeProfileLocked(name, String(doc), { by, replace: true, event: value === undefined ? "profile.unset" : "profile.set" });
    });
  }

  // Sets or removes keys of settings.yml (or of repos.<repo>) under the settings lock, in one validated, atomic write.
  // Where this repository reads the new layout, the effective config must also get no error it did not have. In the old
  // layout the loader reads only report.language and report.timeZone from the file, so the schema check of the file is all there is.
  editSettings(changes, { repo, by } = {}) {
    const check = this.layout() === "machine" ? (raw) => this.#newSettingsErrors(raw) : undefined;
    const result = editSettingsFile(changes, { repo, env: this.env, check });
    const keys = Object.keys(changes);
    let type = "settings.edit";
    if (keys.length === 1) type = changes[keys[0]] === null ? "settings.unset" : "settings.set";
    this.event(type, { file: result.file, repo, changes, by });
    return result;
  }

  #newSettingsErrors(raw) {
    const before = safeErrors(() => resolveConfig(this, { runtime: false }));
    this.pendingSettings = raw;
    try {
      return safeErrors(() => resolveConfig(this, { runtime: false })).filter((e) => !before.includes(e));
    } finally {
      this.pendingSettings = null;
    }
  }

  // Sets or removes keys of the profile that this repository runs (P3): the active local profile in the old layout, the
  // machine profile that settings.yml selects in the new one. It writes only the keys its callers give. Returns the file.
  editSelectedProfile(changes, { by } = {}) {
    const { name, layout } = this.selection();
    if (!name) throw new Error(layout === "legacy" ? NO_PROFILE_TEXT : `no profile is selected for ${this.slug}: set profiles.repos.${this.slug} or profiles.default in settings.yml`);
    if (layout === "legacy") throw new Error(oldLocation(this.activeFile));
    return this.editMachineProfile(name, changes, { by });
  }

  writeMachineProfile(name, text, { by, replace = false, event } = {}) {
    const file = this.machineProfileFile(name);
    return this.#underProfileLocks(() => {
      if (!replace && fs.existsSync(file)) throw new Error(`profile ${name} exists; not replaced`);
      const raw = YAML.parse(text) ?? {};
      this.checkMachineProfile(name, raw);
      atomicWrite(file, text.endsWith("\n") ? text : `${text}\n`);
      this.event(event, { profile: name, by });
      return file;
    });
  }

  // The settings lock, then the profiles-directory lock (always this order): profile use reads the profile file and
  // the selections under the settings lock alone, so a profile write must hold it too.
  #underProfileLocks(fn) {
    return withSettingsLock(this.env, () => withLock(machineProfilesDir(this.env), fn));
  }

  checkMachineProfile(name, raw, old) {
    const label = this.machineProfileFile(name);
    const validate = (value) => validateHomeFile(value, { home: "profile", label }).errors;
    const known = new Set(old ? validate(old) : []);
    const errors = validate(raw).filter((e) => !known.has(e));
    if (!errors.length) {
      for (const target of this.repositories().values()) {
        if (target.layout() !== "machine" || (target !== this && target.selection().name !== name)) continue;
        errors.push(...target.#newEffectiveErrors(name, raw, { machine: true }).map((e) => `${target.slug}: ${e}`));
      }
    }
    if (errors.length) throw new Error(`not written:\n- ${errors.join("\n- ")}`);
  }

  editMachineProfile(name, changes, { by } = {}) {
    const keys = Object.keys(changes || {});
    if (!keys.length) throw new Error("no changes");
    for (const k of keys) if (!writableKey(k, changes[k] === null)) throw new Error(notAKey(k, " (apm-flow config schema lists them)"));
    const file = this.machineProfileFile(name);
    if (!fs.existsSync(file)) throw new Error(`profile "${name}" has no file in ${machineProfilesDir(this.env)}: create ${name}.yml there`);
    const label = `profile ${name}`;
    return this.#underProfileLocks(() => {
      const doc = YAML.parseDocument(fs.readFileSync(file, "utf8"));
      if (doc.errors.length) throw new Error(`not written: ${label}: not valid YAML: ${firstLine(doc.errors[0])}`);
      const old = doc.toJS() ?? {};
      for (const k of keys) {
        if (changes[k] === null) remove(doc, k);
        else doc.setIn(splitKey(k), changes[k]);
      }
      const raw = doc.toJS() ?? {};
      this.checkMachineProfile(name, raw, old);
      const text = String(doc);
      atomicWrite(file, text.endsWith("\n") ? text : `${text}\n`);
      this.event("profile.edit", { profile: name, by });
      return file;
    });
  }

  // Sets or removes several keys of a local profile in one validated, atomic write (the board's "Review and save"):
  // changes maps a key to its new value, or to null to remove it. Nothing is written when any key or the result is
  // invalid.
  editProfileMany(name, changes, { by } = {}) {
    const file = this.profileFile(name);
    const keys = Object.keys(changes || {});
    if (!keys.length) throw new Error("no changes");
    for (const k of keys) if (!writableKey(k, changes[k] === null)) throw new Error(notAKey(k, " (apm-flow config schema lists them)"));
    return withLock(this.dir, () => {
      if (!fs.existsSync(file)) throw new Error(`no local profile "${name}"`);
      const doc = YAML.parseDocument(fs.readFileSync(file, "utf8"));
      for (const k of keys) {
        if (changes[k] === null) remove(doc, k);
        else doc.setIn(splitKey(k), changes[k]);
      }
      return this.#writeProfileLocked(name, String(doc), { by, replace: true, event: "profile.edit" });
    });
  }

  // --- runtime layer
  // The entries in runtime.json; a missing file has none. An unreadable file throws (RuntimeFileError) instead of
  // reading as empty: a write built on "empty" would silently drop every pause, deferral, override and rule.
  readRuntime() {
    let text;
    try {
      text = fs.readFileSync(this.runtimeFile, "utf8");
    } catch (e) {
      if (e.code === "ENOENT") return [];
      throw new RuntimeFileError(this.runtimeFile, e.message);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      throw new RuntimeFileError(this.runtimeFile, `not valid JSON (${firstLine(e)})`);
    }
    if (!Array.isArray(data?.entries)) throw new RuntimeFileError(this.runtimeFile, "no entries list");
    return data.entries;
  }
  runtime({ includeExpired = false, kind } = {}) {
    const now = this.now();
    return this.readRuntime().filter((e) => (includeExpired || !isExpired(e, now)) && (!kind || e.kind === kind));
  }
  #writeRuntime(entries) {
    atomicWrite(this.runtimeFile, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
  }
  // Read-modify-write of runtime.json under the lock. A corrupt file is recorded in the event log and left as it is.
  #updateRuntime(fn) {
    return withLock(this.dir, () => {
      let entries;
      try {
        entries = this.readRuntime();
      } catch (e) {
        if (e instanceof RuntimeFileError) this.event("runtime.corrupt", { file: this.runtimeFile, error: e.detail });
        throw e;
      }
      return fn(entries);
    });
  }
  // Records an entry. replace (a predicate) removes matching entries in the same step, e.g. the earlier pause of the
  // same provider; each removal is recorded with replaceReason.
  addRuntime(fields, { replace = null, by = fields.by, replaceReason = "replaced" } = {}) {
    const entry = { id: fields.id || `${fields.kind}-${crypto.randomBytes(3).toString("hex")}`, at: new Date(this.now()).toISOString(), ...fields };
    for (const k of Object.keys(entry)) if (entry[k] === undefined) delete entry[k];
    if (!RUNTIME_KINDS.includes(entry.kind)) throw new Error(`runtime kind: one of ${RUNTIME_KINDS.join(", ")}`);
    const errors = validateRuntimeEntry(entry, { repoFile: REPO_CONFIG_PATH });
    if (errors.length) throw new Error(`not recorded:\n- ${errors.join("\n- ")}`);
    return this.#updateRuntime((all) => {
      const removed = replace ? all.filter(replace) : [];
      const entries = all.filter((e) => e.id !== entry.id && !removed.includes(e));
      entries.push(entry);
      this.#writeRuntime(entries);
      for (const e of removed) this.event("runtime.remove", { id: e.id, kind: e.kind, by, reason: replaceReason });
      this.event("runtime.add", { entry });
      return entry;
    });
  }
  // Removes entries by id (or by a predicate). Returns the removed ones.
  removeRuntime(match, { by, reason = "removed", beforeRemove } = {}) {
    const pred = typeof match === "function" ? match : (e) => e.id === match;
    return this.#updateRuntime((entries) => {
      const removed = entries.filter(pred);
      if (removed.length) {
        beforeRemove?.(removed);
        this.#writeRuntime(entries.filter((e) => !pred(e)));
        for (const e of removed) this.event("runtime.remove", { id: e.id, kind: e.kind, by, reason });
      }
      return removed;
    });
  }
  // Moves an entry's expiry (the board's Extend). Returns the updated entry.
  extendRuntime(id, until, { by } = {}) {
    if (typeof until !== "string") throw new Error("extend needs a time (--for 1h or --until <time>)");
    return this.#updateRuntime((entries) => {
      const cur = entries.find((e) => e.id === id);
      if (!cur) throw new Error(`no runtime entry ${id}`);
      const entry = { ...cur, until };
      const errors = validateRuntimeEntry(entry);
      if (errors.length) throw new Error(`not extended:\n- ${errors.join("\n- ")}`);
      // An extend never shortens an entry (a stale end time from the board would): `runtime rm` ends one sooner.
      if (typeof cur.until === "string" && Date.parse(until) < Date.parse(cur.until)) {
        throw new Error(`not extended: ${until} is earlier than the stored end ${cur.until}; use \`runtime rm ${id}\` to end the entry sooner`);
      }
      this.#writeRuntime(entries.map((e) => (e.id === id ? entry : e)));
      this.event("runtime.extend", { id, until, by });
      return entry;
    });
  }
  // Updates one runtime entry in place under the lock (e.g. recording runs stopped by a hard off). Returns the updated
  // entry, or null if the entry is no longer present.
  updateRuntime(id, edit) {
    return this.#updateRuntime((entries) => {
      const cur = entries.find((e) => e.id === id);
      if (!cur) return null;
      const entry = edit(cur);
      const errors = validateRuntimeEntry(entry);
      if (errors.length) throw new Error(`not updated:\n- ${errors.join("\n- ")}`);
      this.#writeRuntime(entries.map((e) => (e.id === id ? entry : e)));
      return entry;
    });
  }
  // Drops expired entries and records each expiry. Returns the dropped ones.
  pruneRuntime({ hostOnly = false, events } = {}) {
    const now = this.now();
    const expired = (e) => isExpired(e, now) && (!hostOnly || isHostLoadPause(e));
    if (!this.readRuntime().some(expired)) return [];
    // Under the runtime lock, log before deletion. A retry after a failed write can find the resume.
    return this.removeRuntime(expired, {
      by: "engine", reason: "expired",
      beforeRemove: (removed) => {
        const pauses = removed.filter(isHostLoadPause);
        if (!pauses.length) return;
        const log = events ?? stateOf(this.stateDir).events;
        const since = Math.min(...pauses.map(e => Date.parse(e.until)));
        const ended = new Set(log.read({ kind: "engine.host_resume", since }).map(e => e.pauseId));
        for (const { id, until } of pauses) {
          if (!ended.has(id)) log.append({ kind: "engine.host_resume", pauseId: id, reason: "expired", until }, now);
        }
      },
    });
  }

  // --- permission grants
  // The grants in force: for this repository (a grant with `scope.repo` names another one) and not past `until`.
  // includeExpired: every grant in the file.
  grants({ includeExpired = false } = {}) {
    if (!fs.existsSync(this.permissionsFile)) return [];
    const raw = parseYamlFile(this.permissionsFile, "permissions.yml");
    const all = Array.isArray(raw.grants) ? raw.grants : [];
    if (includeExpired) return all;
    const now = this.now();
    return all.filter((g) => (!g.until || Date.parse(g.until) > now) && (!g.scope?.repo || sameName(g.scope.repo, this.slug)));
  }
  // Drops the grants past `until` from the file, as runtime entries are pruned. Returns them.
  pruneGrants() {
    const now = this.now();
    const gone = this.grants({ includeExpired: true }).filter((g) => g.until && Date.parse(g.until) <= now);
    for (const g of gone) this.revokeGrant(g.id, { by: "expiry" });
    return gone;
  }
  addGrant({ role, pattern, by, reason, provider, until, scope }) {
    const grant = { id: `grant-${crypto.randomBytes(3).toString("hex")}`, role, pattern, by, at: new Date(this.now()).toISOString(), ...(reason ? { reason } : {}), ...(provider ? { provider } : {}), ...(until ? { until } : {}), ...(scope ? { scope } : this.slug ? { scope: { repo: this.slug } } : {}) };
    const { errors } = validateValue(grant, GRANT, ["grant"]);
    for (const k of ["role", "pattern", "by"]) if (!grant[k]) errors.push(`grant.${k}: required`);
    if (errors.length) throw new Error(`not granted:\n- ${errors.join("\n- ")}`);
    return withLock(this.dir, () => {
      const doc = YAML.parseDocument(fs.existsSync(this.permissionsFile) ? fs.readFileSync(this.permissionsFile, "utf8") : "# Permission grants: \"always allow\" answers, applied under every profile (apm-flow permissions ls|revoke).\ngrants: []\n");
      const list = doc.get("grants");
      if (YAML.isSeq(list)) list.add(doc.createNode(grant));
      else doc.set("grants", [grant]);
      atomicWrite(this.permissionsFile, String(doc));
      this.event("grant.add", { grant });
      return grant;
    });
  }
  revokeGrant(id, { by } = {}) {
    return withLock(this.dir, () => {
      if (!fs.existsSync(this.permissionsFile)) return null;
      const doc = YAML.parseDocument(fs.readFileSync(this.permissionsFile, "utf8"));
      const list = doc.get("grants");
      if (!YAML.isSeq(list)) return null;
      const i = list.items.findIndex((it) => (YAML.isMap(it) ? it.get("id") : it?.id) === id);
      if (i < 0) return null;
      const removed = list.items[i].toJSON ? list.items[i].toJSON() : list.items[i];
      list.items.splice(i, 1);
      atomicWrite(this.permissionsFile, String(doc));
      this.event("grant.revoke", { id, by });
      return removed;
    });
  }

  // --- permission entries: the one model over repository rules, profile rules, grants and local entries
  // (permission-entries.mjs). `grants` stays allow-only: an older reader approves every item there, so a new ask or deny
  // entry goes to `entries` in the same file, and a rule keeps living in the file it comes from.
  // Reads: the repository rules come from the recorded default-branch commit, like the config the engine applies.
  // Entries for another repository are left out. includeExpired: also the entries past `until`.
  permissionEntries({ includeExpired = false } = {}) {
    return this.#permissionList({ repoRaw: repoLayer(this.root, this.stateDir).raw, includeExpired });
  }
  // The local layer the broker decides with: the grants in force (allow) and the local entries in force, as glob items
  // `{id, role, pattern, decision, provider?, until?, source}` (an item for another repository is left out). Entries come
  // from permissions.yml alone, so a broken repository file never hides a user's ask or deny.
  localPermissions() {
    const perm = fs.existsSync(this.permissionsFile) ? parseYamlFile(this.permissionsFile, "permissions.yml") : {};
    const list = normalizeEntries({ grants: perm.grants, entries: perm.entries, slug: this.slug });
    return activeEntries(list, { now: this.now() }).map((e) => Object.fromEntries(Object.entries({ id: e.id, role: e.role, pattern: e.match, decision: e.decision, provider: e.provider, until: e.until, source: e.source }).filter(([, v]) => v !== undefined)));
  }
  #permissionList({ repoRaw, includeExpired }) {
    const { name, layout } = this.selection();
    if (layout === "legacy") throw new Error(oldLocation(this.activeFile));
    let profile = null;
    if (name) {
      try {
        profile = this.readRef(name, { machine: layout === "machine" });
      } catch (e) {
        ignore("an unreadable profile adds no entries. apm-flow config check reports it", e);
      }
    }
    const perm = fs.existsSync(this.permissionsFile) ? parseYamlFile(this.permissionsFile, "permissions.yml") : {};
    // permissions.yml `rules` count only in the machine layout (P10): the old layout keeps its rules in the active profile.
    const localRules = perm.rules;
    const list = normalizeEntries({ repoRules: repoRaw?.permissions?.rules, profileRules: profile?.raw.permissions?.rules, profile: profile?.name, localRules, grants: perm.grants, entries: perm.entries, slug: this.slug });
    return activeEntries(list, { now: this.now(), includeExpired });
  }
  // A write selects from the working tree's repository file, the file it edits.
  #treeEntries() {
    const { file, label } = this.#repoRulesTarget();
    return this.#permissionList({ repoRaw: fs.existsSync(file) ? parseYamlFile(file, label) : {}, includeExpired: true });
  }
  // The repository file of the working tree, in the order of section P6 (the new path, else the old path). With neither
  // file, the old path stays the one that a write creates, as before.
  #repoRulesTarget() {
    const { path: rel } = pickRepoConfig((p) => fs.existsSync(path.join(this.root, p)));
    const label = rel ?? REPO_CONFIG_PATH;
    return { file: path.join(this.root, label), label };
  }
  // The file, its label and its validator for the source of an entry.
  #entryTarget(source) {
    if (source === "repo") return { ...this.#repoRulesTarget(), kind: "config" };
    if (source.startsWith("profile:")) {
      const name = source.slice(8);
      if (this.layout() === "machine") {
        throw new Error(`To change this machine profile rule, use apm-flow profile edit or edit ${this.machineProfileFile(name)} directly.`);
      }
      return { file: this.profileFile(name), label: `profile ${name}`, kind: "profile" };
    }
    return { file: this.permissionsFile, label: "permissions.yml", kind: "permissions" };
  }
  // The limits of ruleEntryLimits bind a rule of a shared repository file. A profile rule keeps them as before; a
  // local-rules item is a local record that roleRules applies with its `until` and its `*` role.
  #ruleLimits(entry, until) {
    return entry.source === "local-rules" ? [] : ruleEntryLimits(entry.role, until);
  }
  // Writes the edited document when it has no error that the file did not already have, so an unrelated old problem never
  // blocks a write and a bad entry never reaches the file.
  #writeEntryDoc(target, doc) {
    const text = String(doc);
    const found = (raw) => entryFileErrors(target, raw);
    let before = [];
    try {
      if (fs.existsSync(target.file)) before = found(parseYamlFile(target.file, target.label));
    } catch (e) {
      ignore("a file that cannot be read has no earlier errors to subtract", e);
    }
    // An item that moves in its list changes the index in its error text, so errors compare without list indexes.
    const noIndex = (e) => e.replace(/\.\d+(?=[.:\s]|$)/g, ".#").replace(/\[\d+\]/g, "[#]");
    const old = new Set(before.map(noIndex));
    const errors = found(YAML.parse(text) ?? {}).filter((e) => !old.has(noIndex(e)));
    if (errors.length) throw new Error(`not written:\n- ${errors.join("\n- ")}`);
    atomicWrite(target.file, text.endsWith("\n") ? text : `${text}\n`);
  }
  #entryDoc(target) {
    if (fs.existsSync(target.file)) return YAML.parseDocument(fs.readFileSync(target.file, "utf8"));
    if (target.kind === "permissions") return YAML.parseDocument("# Permission grants and entries (apm-flow permissions ls|revoke). `grants` only allow; `entries` allow, ask or deny.\nentries: []\n");
    throw new Error(`${target.label} does not exist`);
  }
  // The YAML sequence an entry lives in, from its locator.
  #entrySeq(doc, entry) {
    const at = entry.locator.list.split(".");
    const seq = doc.getIn(at, true);
    if (!YAML.isSeq(seq) || !seq.items[entry.locator.index]) throw new Error(`${entry.id}: the entry is no longer in its file; nothing was changed`);
    return seq;
  }

  addPermissionEntry({ role, match, decision, scope = "local", until, reason, by, provider } = {}) {
    const entry = { role, match, decision, scope, until: until || undefined, reason: reason || undefined, by, provider: provider || undefined };
    const errors = validateEntry(entry);
    if (!by) errors.push("by: required");
    if (scope === "repo" && provider) errors.push("provider: a repository rule has no provider");
    if (scope === "repo") errors.push(...ruleEntryLimits(role, until));
    if (errors.length) throw new Error(`not added:\n- ${errors.join("\n- ")}`);
    return withLock(this.dir, () => {
      const used = new Set(this.#treeEntries().map((e) => e.id));
      let id;
      do id = `perm-${crypto.randomBytes(3).toString("hex")}`;
      while (used.has(id));
      const at = new Date(this.now()).toISOString();
      const repoScope = scope === "repo";
      const target = this.#entryTarget(repoScope ? "repo" : "entries");
      const doc = this.#entryDoc(target);
      const item = repoScope
        ? { match, decision, id, ...(until ? { until } : {}), ...(reason ? { reason } : {}), by, at }
        : { id, role, pattern: match, decision, by, at, ...(reason ? { reason } : {}), ...(provider ? { provider } : {}), ...(until ? { until } : {}), ...(this.slug ? { scope: { repo: this.slug } } : {}) };
      const path_ = repoScope ? ["permissions", "rules", role] : ["entries"];
      const seq = doc.getIn(path_, true);
      if (YAML.isSeq(seq)) seq.add(doc.createNode(item));
      else doc.setIn(path_, [item]);
      this.#writeEntryDoc(target, doc);
      const added = this.#treeEntries().find((e) => e.id === id);
      this.event("permission.entry.add", { entry: added ?? { id, ...item } });
      return added;
    });
  }

  // changes: match, decision, until, reason (null or "" removes until and reason). The role and the scope stay: to move
  // an entry, remove it and add another. A grant stays an allow; to change its decision, remove it and add an entry.
  editPermissionEntry(selector, changes = {}, { by } = {}) {
    const keys = Object.keys(changes);
    const bad = keys.filter((k) => !["match", "decision", "until", "reason"].includes(k));
    if (bad.length) throw new Error(`not edited: ${bad.join(", ")} cannot change (match, decision, until and reason can)`);
    if (!keys.length) throw new Error("not edited: no changes");
    return withLock(this.dir, () => {
      const cur = selectEntry(this.#treeEntries(), selector);
      const next = { ...cur };
      for (const k of keys) {
        if (changes[k] === null || changes[k] === "") delete next[k];
        else next[k] = changes[k];
      }
      const errors = validateEntry(next, !("match" in changes));
      if (cur.source === "grants" && next.decision !== "allow") errors.push("decision: a grant is allow-only; remove it and add an entry");
      if (cur.grammar === "rule" && changes.until) errors.push(...this.#ruleLimits(cur, changes.until));
      if (errors.length) throw new Error(`not edited:\n- ${errors.join("\n- ")}`);
      const target = this.#entryTarget(cur.source);
      const doc = this.#entryDoc(target);
      const node = this.#entrySeq(doc, cur).items[cur.locator.index];
      const glob = cur.grammar === "glob";
      for (const k of keys) {
        const field = glob && k === "match" ? "pattern" : k;
        if (next[k] === undefined) node.delete(field);
        else node.set(field, next[k]);
      }
      this.#writeEntryDoc(target, doc);
      const edited = this.#treeEntries().find((e) => e.source === cur.source && e.locator.list === cur.locator.list && e.locator.index === cur.locator.index);
      this.event("permission.entry.edit", { id: cur.id, to: edited?.id, changes, by });
      return edited;
    });
  }

  // Returns the removed entry. An old rule is removed from the file it comes from.
  removePermissionEntry(selector, { by } = {}) {
    return withLock(this.dir, () => {
      const cur = selectEntry(this.#treeEntries(), selector);
      const target = this.#entryTarget(cur.source);
      const doc = this.#entryDoc(target);
      this.#entrySeq(doc, cur).items.splice(cur.locator.index, 1);
      this.#writeEntryDoc(target, doc);
      this.event("permission.entry.remove", { id: cur.id, entry: cur, by });
      return cur;
    });
  }

  // Sets the `rules` map of permissions.yml (P10) under the store lock, in one validated, atomic write that keeps the
  // other keys and the comments (apm-flow migrate). The file is not written when it holds this map already.
  // Returns true when it wrote.
  writeLocalRules(rules, { by } = {}) {
    return withLock(this.dir, () => {
      const target = this.#entryTarget("entries");
      const doc = this.#entryDoc(target);
      if (isDeepStrictEqual(doc.get("rules")?.toJSON?.() ?? doc.get("rules"), rules)) return false;
      doc.set("rules", doc.createNode(rules));
      this.#writeEntryDoc(target, doc);
      this.event("permission.rules.migrate", { roles: Object.keys(rules), by });
      return true;
    });
  }

  // Moves every grant of permissions.yml to an allow entry (apm-flow migrate). It reads the raw file, so an expired grant
  // and a grant for another repository move too. A grant that equals an allow entry (role, pattern, scope, provider and
  // expiry) is removed and adds no entry. Returns { items: [{ grant, id, action: "move"|"merge" }], skipped }.
  // Without `apply` nothing is written. With it, the file is read again under the lock, checked and replaced once, and
  // one event is recorded for each grant.
  migrateGrants({ apply = false, by } = {}) {
    const plan = (doc) => {
      const grants = doc.get("grants");
      const items = [];
      const skipped = [];
      if (!YAML.isSeq(grants)) return { items, skipped, grants: [] };
      const entries = YAML.isSeq(doc.get("entries")) ? doc.get("entries").toJSON() : [];
      const taken = new Set(entries.map((e) => e?.id).filter(Boolean));
      const same = (a, b) => a.role === b.role && a.pattern === b.pattern && (a.scope?.repo ?? "") === (b.scope?.repo ?? "") && (a.provider ?? "") === (b.provider ?? "") && (a.until ?? "") === (b.until ?? "");
      const allows = entries.filter((e) => e?.decision === "allow");
      grants.toJSON().forEach((g, index) => {
        if (!g || typeof g.role !== "string" || typeof g.pattern !== "string") {
          skipped.push({ id: g?.id ?? `grants.${index}`, reason: "no role or pattern" });
          return;
        }
        const twin = allows.find((e) => same(e, g));
        if (twin) return items.push({ grant: g, id: twin.id ?? `perm-${crypto.createHash("sha256").update(JSON.stringify([twin.role, twin.pattern])).digest("hex").slice(0, 6)}`, action: "merge", index });
        // A grant id never collides with an entry id in a valid file; a damaged file gets a fresh id.
        let id = g.id;
        while (!id || taken.has(id)) id = `perm-${crypto.randomBytes(3).toString("hex")}`;
        const entry = {};
        for (const [k, v] of Object.entries({ ...g, id })) {
          entry[k] = v;
          if (k === "pattern") entry.decision = "allow";
        }
        // A grant that the entry rules refuse (an `until` that is no ISO time, no `by`) stays a grant and is named here, so
        // the dry run predicts it and the other grants still move.
        const bad = [...validateValue(entry, PERMISSION_ENTRY, ["entry"]).errors, ...localEntryErrors(entry, "entry")];
        if (bad.length) {
          skipped.push({ id: g.id ?? `grants.${index}`, reason: bad.join("; ") });
          return;
        }
        taken.add(id);
        allows.push(entry);
        items.push({ grant: g, id, action: "move", entry, index });
      });
      return { items, skipped };
    };
    const target = this.#entryTarget("entries");
    const read = () => {
      if (!fs.existsSync(target.file)) return null;
      const doc = YAML.parseDocument(fs.readFileSync(target.file, "utf8"));
      if (doc.errors.length) throw new Error(`${target.label} cannot be read: ${firstLine(doc.errors[0])}`);
      return doc;
    };
    const show = (p) => ({ items: p.items.map(({ grant, id, action }) => ({ grant, id, action })), skipped: p.skipped });
    if (!apply) {
      const doc = read();
      return doc ? show(plan(doc)) : { items: [], skipped: [] };
    }
    return withLock(this.dir, () => {
      const doc = read();
      if (!doc) return { items: [], skipped: [] };
      const p = plan(doc);
      if (!p.items.length) return show(p);
      const grants = doc.get("grants");
      const gone = new Set(p.items.map((i) => i.index));
      grants.items = grants.items.filter((_, i) => !gone.has(i));
      for (const i of p.items) {
        if (i.action !== "move") continue;
        const seq = doc.get("entries", true);
        if (YAML.isSeq(seq)) seq.add(doc.createNode(i.entry));
        else doc.set("entries", [i.entry]);
      }
      this.#writeEntryDoc(target, doc);
      for (const i of p.items) this.event("permission.grant.migrate", { grant: i.grant, to: i.id, action: i.action, by });
      return show(p);
    });
  }
}

// What the store does not write into a rule yet: the broker applies a rule with no expiry, and an older apm-flow
// rejects the role `*` in a shared config file. A local entry (glob grammar) has neither limit.
function ruleEntryLimits(role, until) {
  const errors = [];
  if (until) errors.push("until: a rule has no expiry until the broker applies it; use a local entry (scope local) for a timed one");
  if (role === "*") errors.push("role: `*` in a repository rule needs a newer apm-flow to read; use a local entry (scope local) for every role");
  return errors;
}

// The errors of one raw file of a permission write, as "key: message" strings.
function entryFileErrors({ kind, label }, raw) {
  if (kind === "config") return validateValue(raw).errors.map((e) => `${label}: ${e}`);
  if (kind === "profile") return validateProfile(raw, label).errors;
  const errors = [];
  const ids = [];
  for (const [list, schema] of [["grants", GRANT], ["entries", PERMISSION_ENTRY]]) {
    if (raw[list] !== undefined && !Array.isArray(raw[list])) errors.push(`${label}: ${list} must be a list`);
    for (const [i, item] of (Array.isArray(raw[list]) ? raw[list] : []).entries()) {
      errors.push(...validateValue(item, schema, [list, String(i)]).errors.map((e) => `${label}: ${e}`));
      if (list === "entries") errors.push(...localEntryErrors(item, `${label}: entries.${i}`));
      if (item?.id) ids.push(item.id);
    }
  }
  for (const id of new Set(ids.filter((x, i) => ids.indexOf(x) !== i))) errors.push(`${label}: id ${id} is used twice`);
  // `rules` (P10) has the shape of `permissions.rules` in the config schema: roles, decisions and ISO `until`.
  if (raw.rules !== undefined) errors.push(...validateValue({ permissions: { rules: raw.rules } }).errors.map((e) => `${label}: ${e}`));
  return errors;
}

// The fields a stored `entries` item needs beyond its schema: the required ones, a decision and an ISO until.
function localEntryErrors(item, at) {
  const errors = ["role", "pattern", "by"].filter((k) => !item?.[k]).map((k) => `${at}.${k}: required`);
  if (!RULE_DECISIONS.includes(item?.decision)) errors.push(`${at}.decision: one of ${RULE_DECISIONS.join(", ")}`);
  if (item?.until !== undefined && validateEntry({ role: "*", match: "x", decision: "allow", until: item.until }).length) errors.push(`${at}.until: not an ISO time`);
  return errors;
}

// Whether a grant covers a command line: the pattern is a glob over the whole command (`npm view *`).
export function grantCovers(grant, role, command) {
  if (grant.role !== "*" && grant.role !== role) return false;
  if (grant.pattern.endsWith(" *") && command === grant.pattern.slice(0, -2)) return true;
  return path.matchesGlob(command.replace(/\//g, "∕"), grant.pattern.replace(/\//g, "∕"));
}

// The login to record as `by`: --by, APM_ACTOR, the first maintainer, else the OS user.
export function actor({ by, maintainers = [], env = process.env } = {}) {
  if (by) return by;
  if (env.APM_ACTOR) return env.APM_ACTOR;
  const m = maintainers.find((x) => typeof x === "string" && x && x !== "@owner");
  if (m) return m;
  try {
    return os.userInfo().username;
  } catch {
    return "unknown";
  }
}
