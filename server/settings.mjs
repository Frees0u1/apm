// settings.yml of the config home (section P1 of workflow/spec/config.md): the machine settings, the profile selection
// of each repository (`profiles`, P3) and the per-repository values (`repos`, P4). A read never throws: a file that
// cannot be read or checked comes back as errors, and the caller decides what an error means for its layout.
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import YAML from "yaml";
import { EXPERIMENTS_KEY, EXPERIMENTS_REFUSAL, HOME_FILES, homeOf, notAKey, REPO_SETTINGS_KEYS, splitKey, validateHomeFile, writableKey } from "../shared/config-schema.mjs";
import { firstLine } from "../shared/helpers.mjs";
import { configHome, settingsPath } from "./apm-paths.mjs";
import { atomicWrite } from "./atomic-write.mjs";
import { withFileLock } from "./mutex.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// The mapping of a YAML file. Throws "<label>: not valid YAML: ..." or "<label>: the file must be a mapping".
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

// The parsed mapping without the schema check, for the callers that run on every read (the selection of a profile).
// Returns { raw, file, error }. raw is null when the file does not exist or is not a valid mapping.
export function parseSettings(env = process.env) {
  const file = settingsPath(env);
  if (!fs.existsSync(file)) return { raw: null, file, error: null };
  try {
    return { raw: parseYamlFile(file, "settings.yml"), file, error: null };
  } catch (e) {
    return { raw: null, file, error: e.message };
  }
}

// Returns { raw, file, errors, warnings }. raw is null when the file does not exist or is not a valid mapping.
export function readSettings(env = process.env) {
  const { raw, file, error } = parseSettings(env);
  if (error) return { raw: null, file, errors: [error], warnings: [] };
  if (!raw) return { raw: null, file, errors: [], warnings: [] };
  return checkSettings(raw, file);
}

// The shared schema reports an invalid report.timeZone as a warning and keeps the raw value for edits.
// The schema check of a settings mapping, as readSettings reports it. A writer checks the mapping it is about to write.
export function checkSettings(raw, file = settingsPath()) {
  const checked = validateHomeFile(raw, { home: "settings", label: "settings.yml" });
  return { raw, file, errors: checked.errors, warnings: checked.warnings };
}

// Every write of settings.yml holds this lock: the board and the CLI never lose each other's change. The lock file is
// settings.yml.lock in the config home, apart from the `.lock` of a repository folder and the one of repositories.json.
// A machine profile write takes this lock first and the profiles-directory lock second, so a selection check and a
// profile write never interleave.
export function withSettingsLock(env, fn) {
  return withFileLock(configHome(env), "settings.yml.lock", fn, {
    tries: 101,
    waitMs: 20,
    staleMs: 10_000,
    onTimeout: () => new Error(`${settingsPath(env)} is locked by another apm-flow; try again`),
  });
}

const repoKeyAllowed = (key) => REPO_SETTINGS_KEYS.some((a) => key === a || key.startsWith(`${a}.`) || a.startsWith(`${key}.`));

// Checks one change before any file is touched; returns the YAML path of the key in settings.yml.
function settingsPathOf(key, value, repo) {
  const parts = splitKey(key);
  if (!parts.length) throw new Error("settings: a key is needed");
  // A grant is a hand edit of settings.yml only (workflow/lib/eva-gate.mjs): every form of the key is refused.
  if (parts[0] === EXPERIMENTS_KEY || (parts[0] === "repos" && parts.includes(EXPERIMENTS_KEY))) throw new Error(`${key}: ${EXPERIMENTS_REFUSAL}.`);
  if (!repo && ["profiles", "repos"].includes(parts[0])) {
    throw new Error(`${key}: ${parts[0] === "profiles" ? "the profile selection is not a settings value. Use apm-flow profile use <name>" : "set a value for one repository with --repo <owner/repo>"}.`);
  }
  if (!writableKey(key, value === null)) throw new Error(notAKey(key, " (apm-flow config schema lists them)"));
  if (repo) {
    if (!repoKeyAllowed(key)) throw new Error(`${key} is not a key that a repository can change in settings.yml. Set it without --repo, or in its own home.`);
  } else if (value !== null) {
    // Removing a key never needs its home to be this file: it cleans up a key that sits in the wrong place.
    const home = homeOf(key);
    if (home && home !== "settings") throw new Error(`${key} has its home in ${HOME_FILES[home].file}. ${HOME_FILES[home].writer.replace("<key>", key)}`);
  }
  return repo ? ["repos", repo, ...parts] : parts;
}

// Drops the mappings that a removal left empty (`quota: {}`, an empty `repos.<owner/repo>`), up to the top level.
export function pruneEmpty(doc, at) {
  for (let n = at.length - 1; n >= 1; n--) {
    const node = doc.getIn(at.slice(0, n), true);
    if (!YAML.isMap(node) || node.items.length) return;
    doc.deleteIn(at.slice(0, n));
  }
}

// Sets (a value) or removes (null) keys of settings.yml, under settings.yml.lock, in one validated, atomic write that keeps
// comments and the keys it does not touch. `repo` (owner/repo) writes below repos.<owner/repo> instead (P4).
// Nothing is written when a key, a value or the result is refused. A problem the file already had never blocks a write:
// only an error that the change adds does. check(raw) is the caller's further check (the effective config of the
// repository); it returns errors, and runs before the write.
// Returns { file, changes, written }.
// `locked: true` means the caller already holds withSettingsLock (the lock does not re-enter).
export function editSettings(changes, { repo, env = process.env, check, locked = false } = {}) {
  const keys = Object.keys(changes ?? {});
  if (!keys.length) throw new Error("no changes");
  if (repo !== undefined && !/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new Error(`--repo: owner/repo, not ${JSON.stringify(repo)}`);
  const targets = keys.map((k) => ({ key: k, value: changes[k], at: settingsPathOf(k, changes[k], repo) }));
  return writeSettings(env, targets, changes, check, locked);
}

// Makes settings.yml hold exactly `target` (a whole mapping), for `apm-flow migrate`. A top-level key whose value is equal
// stays as it is, with its comments; a key that differs is set, a key that `target` lacks is removed. Checked and written
// like editSettings. `locked: true` means the caller holds withSettingsLock. Returns { file, written }.
export function replaceSettings(target, { env = process.env, check, locked = false } = {}) {
  return (locked ? (fn) => fn() : (fn) => withSettingsLock(env, fn))(() => {
    const file = settingsPath(env);
    const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const doc = YAML.parseDocument(before);
    if (doc.errors.length) throw new Error(`not written: settings.yml: not valid YAML: ${firstLine(doc.errors[0])}`);
    if (doc.contents && !YAML.isMap(doc.contents)) throw new Error("not written: settings.yml: the file must be a mapping");
    const old = doc.toJS() ?? {};
    for (const key of Object.keys(old)) if (!(key in target)) doc.delete(key);
    for (const [key, value] of Object.entries(target)) if (!isDeepStrictEqual(old[key], value)) doc.set(key, value);
    const raw = doc.toJS() ?? {};
    const known = new Set(checkSettings(old, file).errors);
    const errors = checkSettings(raw, file).errors.filter((e) => !known.has(e));
    if (!errors.length && check) errors.push(...check(raw, old));
    if (errors.length) throw new Error(`not written:\n- ${errors.join("\n- ")}`);
    const text = String(doc);
    const next = text.trim() ? `${text.trimEnd()}\n` : "";
    const written = next !== before && !isDeepStrictEqual(old, raw);
    if (written) atomicWrite(file, next);
    return { file, written };
  });
}

export function selectMachineProfile(env, repo, name, check) {
  const at = repo ? ["profiles", "repos", repo] : ["profiles", "default"];
  return writeSettings(env, [{ at, value: name }], {}, check);
}

function writeSettings(env, targets, changes, check, locked = false) {
  return (locked ? (fn) => fn() : (fn) => withSettingsLock(env, fn))(() => {
    const file = settingsPath(env);
    const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const doc = YAML.parseDocument(before);
    if (doc.errors.length) throw new Error(`not written: settings.yml: not valid YAML: ${firstLine(doc.errors[0])}`);
    if (doc.contents && !YAML.isMap(doc.contents)) throw new Error("not written: settings.yml: the file must be a mapping");
    const old = doc.toJS() ?? {};
    for (const { value, at } of targets) {
      if (value === null) {
        doc.deleteIn(at);
        pruneEmpty(doc, at);
      } else doc.setIn(at, value);
    }
    const raw = doc.toJS() ?? {};
    const known = new Set(checkSettings(old, file).errors);
    const errors = checkSettings(raw, file).errors.filter((e) => !known.has(e));
    if (!errors.length && check) errors.push(...check(raw, old));
    if (errors.length) throw new Error(`not written:\n- ${errors.join("\n- ")}`);
    const text = String(doc);
    const next = text.trim() ? `${text.trimEnd()}\n` : "";
    const written = next !== before;
    if (written) atomicWrite(file, next);
    return { file, changes, written };
  });
}

// The profile that settings.yml selects for a repository (P3): `profiles.repos.<slug>` first, then `profiles.default`.
// { name, selectedBy }, or null when neither names a profile.
export function selectProfile(raw, slug) {
  const profiles = isObj(raw?.profiles) ? raw.profiles : {};
  const own = isObj(profiles.repos) ? profiles.repos[slug] : undefined;
  if (typeof own === "string" && own) return { name: own, selectedBy: `profiles.repos.${slug}` };
  if (typeof profiles.default === "string" && profiles.default) return { name: profiles.default, selectedBy: "profiles.default" };
  return null;
}

// The part of settings.yml that is config values: everything but `profiles` and `repos`.
export function settingsValues(raw) {
  if (!isObj(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter(([key]) => key !== "profiles" && key !== "repos"));
}

// The `repos.<slug>` values of one repository (P4), or {}.
export function repoSettings(raw, slug) {
  const entry = isObj(raw?.repos) ? raw.repos[slug] : undefined;
  return isObj(entry) ? entry : {};
}
