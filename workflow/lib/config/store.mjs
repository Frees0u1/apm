// ConfigStore: every read and write of the personal config layers goes through here. Each write validates
// the result first, writes atomically (temp file and rename, under a per-directory lock), keeps YAML comments, and
// appends an event to the state directory's events/<day>.jsonl.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { applyRenamedKeys, GRANT, misplacedKeys, nodeAt, notAKey, RUNTIME_KINDS, STALE_KEYS, splitKey, validateRuntimeEntry, validateValue } from "../../../shared/config-schema.mjs";
import { KIT_TEMPLATES_DIR, PROFILE_NAME, TEMPLATES_DIR, repoConfigDir, stateDirOf } from "./paths.mjs";
// A cycle with resolve.mjs, used only at call time: a profile write is checked against the effective config.
import { resolveConfig } from "./resolve.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { firstLine, sameName } from "../../../shared/helpers.mjs";
import { atomicWrite } from "../atomic-write.mjs";
import { appendEventLine } from "../engine/store.mjs";
import { withFileLock } from "../mutex.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// A lock file next to the config files; stale locks (including legacy .lock directories) are reclaimed atomically.
export function withLock(dir, fn, { retries = 100, waitMs = 20, staleMs = 10_000 } = {}) {
  return withFileLock(dir, ".lock", fn, {
    tries: retries + 1,
    waitMs,
    staleMs,
    onTimeout: () => new Error(`${dir} is locked by another apm-flow; try again`),
  });
}

export function parseYamlFile(file, label = file) {
  const text = fs.readFileSync(file, "utf8");
  let raw;
  try {
    raw = YAML.parse(text) ?? {};
  } catch (e) {
    throw new Error(`${label}: not valid YAML: ${firstLine(e)}`);
  }
  if (!isObj(raw)) throw new Error(`${label}: the file must be a mapping`);
  return raw;
}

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

// Checks one profile's raw mapping: types, unknown keys, and keys a profile may not hold (repository facts).
// A renamed key (RENAMED_KEYS) is a warning here, and its value is checked and placed under the new name.
export function validateProfile(raw, label) {
  const { extends: ext, ...own } = isObj(raw) ? raw : {};
  const { raw: values } = applyRenamedKeys(own);
  const { errors, warnings } = validateValue(isObj(raw) ? own : raw);
  const out = { errors: errors.map((e) => `${label}: ${e}`), warnings: warnings.map((w) => `${label}: ${w}`) };
  // A profile is complete on its own: a base it once named would silently stop applying, so say so.
  if (ext !== undefined) out.errors.push(`${label}: extends is not supported; a profile is complete on its own (copy a template with apm-flow profile new <name> --from repo:<template>)`);
  for (const k of misplacedKeys(values, ["policy"])) out.errors.push(`${label}: ${k} is a repository fact, not run policy; set it in .github/apm.example.yml by PR`);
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

  // --- profile templates (kit built-ins, optionally extended/overridden by .github/apm/profiles/; never a layer)
  templatesDir() {
    return path.join(this.root, TEMPLATES_DIR);
  }
  templates() {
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
    scan(this.templatesDir(), "repo");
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
  readRef(ref) {
    const repo = ref.startsWith("repo:");
    const name = repo ? ref.slice(5) : ref;
    if (!repo && this.pending?.name === name) return { kind: "profile", name, file: this.profileFile(name), raw: this.pending.raw };
    const file = repo ? this.templateFile(name) : this.hasProfile(name) ? this.profileFile(name) : null;
    if (!file) throw new Error(repo ? `no template "${name}" in ${TEMPLATES_DIR}` : `no local profile "${name}" (apm-flow profile ls)`);
    return { kind: repo ? "template" : "profile", name, file, raw: parseYamlFile(file, repo ? `${TEMPLATES_DIR}/${path.basename(file)}` : `profile ${name}`) };
  }
  active() {
    try {
      const name = fs.readFileSync(this.activeFile, "utf8").trim();
      return name || null;
    } catch {
      return null;
    }
  }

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
  #newEffectiveErrors(name, raw) {
    const before = this.hasProfile(name) ? safeErrors(() => resolveConfig(this, { profile: name, runtime: false })) : [];
    this.pending = { name, raw };
    try {
      const after = safeErrors(() => resolveConfig(this, { profile: name, runtime: false }));
      return after.filter((e) => !before.includes(e));
    } finally {
      this.pending = null;
    }
  }

  // Sets (value !== undefined) or removes one key in a local profile, keeping its comments. The schema checks the key.
  // The read, the edit and the write happen under one lock, so two concurrent edits never lose one.
  editProfile(name, key, value, { by } = {}) {
    const file = this.profileFile(name);
    if (!nodeAt(key)) throw new Error(notAKey(key, " (apm-flow config schema lists them)"));
    return withLock(this.dir, () => {
      if (!fs.existsSync(file)) throw new Error(`no local profile "${name}"`);
      const doc = YAML.parseDocument(fs.readFileSync(file, "utf8"));
      if (value === undefined) doc.deleteIn(splitKey(key));
      else doc.setIn(splitKey(key), value);
      return this.#writeProfileLocked(name, String(doc), { by, replace: true, event: value === undefined ? "profile.unset" : "profile.set" });
    });
  }

  // Sets or removes several keys of a local profile in one validated, atomic write (the board's "Review and save"):
  // changes maps a key to its new value, or to null to remove it. Nothing is written when any key or the result is
  // invalid.
  editProfileMany(name, changes, { by } = {}) {
    const file = this.profileFile(name);
    const keys = Object.keys(changes || {});
    if (!keys.length) throw new Error("no changes");
    for (const k of keys) if (!nodeAt(k)) throw new Error(notAKey(k, " (apm-flow config schema lists them)"));
    return withLock(this.dir, () => {
      if (!fs.existsSync(file)) throw new Error(`no local profile "${name}"`);
      const doc = YAML.parseDocument(fs.readFileSync(file, "utf8"));
      for (const k of keys) {
        if (changes[k] === null) doc.deleteIn(splitKey(k));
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
    const errors = validateRuntimeEntry(entry);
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
  removeRuntime(match, { by, reason = "removed" } = {}) {
    const pred = typeof match === "function" ? match : (e) => e.id === match;
    return this.#updateRuntime((entries) => {
      const removed = entries.filter(pred);
      if (removed.length) {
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
  pruneRuntime() {
    const now = this.now();
    if (!this.readRuntime().some((e) => isExpired(e, now))) return [];
    return this.removeRuntime((e) => isExpired(e, now), { by: "engine", reason: "expired" });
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
