// The effective config with a source per value: kit defaults -> repository config -> the active local profile
// -> runtime overrides. Mappings merge key by key; lists and values replace, unless the schema marks a list additive.
// A profile is complete on its own: templates (.github/apm/profiles/) are only copied by `profile new --from`, never
// merged. The v1 personal file (.github/apm.yml) is never read here; `apm-flow migrate` imports it once.
import crypto from "node:crypto";
import { ignore } from "../../../shared/ignore.mjs";
import { firstLine, shortSha } from "../../../shared/helpers.mjs";
import fs from "node:fs";
import YAML from "yaml";
import path from "node:path";
import { applyRenamedKeys, coherence, isBelow, joinKey, kitDefaults, misplacedKeys, nodeAt, RENAMED_KEYS, splitKey, validateHomeFile, validateValue } from "../../../shared/config-schema.mjs";
import { LEGACY_REPO_CONFIG_PATH, pickRepoConfig, REPO_CONFIG_PATHS } from "../../../shared/repo-config.mjs";
import { fileStamp, git, immutable, isPrimaryCheckout } from "../git-facts.mjs";
import { preferencesPath, stateDirOf } from "./paths.mjs";
import { readPreferences } from "../../../server/preferences.mjs";
import { MemoMap } from "../memo-map.mjs";
import { readRepoBase } from "./repo-base.mjs";
import { parseYamlFile, validateProfile } from "./store.mjs";

export const EXAMPLE_PATH = LEGACY_REPO_CONFIG_PATH;
// The v1 personal file: read only by apm-flow migrate.
export const CONFIG_PATH = ".github/apm.yml";
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Merges `value` into acc at `at`, recording `src` for every leaf it sets. sources: Map key -> [{...src, value}].
function mergeInto(acc, sources, value, src, at = []) {
  const key = joinKey(at);
  if (isObj(value)) {
    let target = at.length ? getIn(acc, at) : acc;
    if (!isObj(target)) {
      if (at.length) {
        dropBelow(sources, key, src);
        setIn(acc, at, {});
      }
      target = getIn(acc, at) ?? acc;
    }
    for (const [k, v] of Object.entries(value)) mergeInto(acc, sources, v, src, [...at, k]);
    return;
  }
  const n = nodeAt(at);
  let v = structuredClone(value);
  const prev = getIn(acc, at);
  if (n?.t === "list" && n.additive && Array.isArray(prev) && Array.isArray(v)) v = [...prev, ...v.filter((x) => !prev.some((p) => JSON.stringify(p) === JSON.stringify(x)))];
  // A `prepend` list puts the later layer's items first (first match wins, so a profile's rule outranks the repository's).
  if (n?.t === "list" && n.prepend && Array.isArray(prev) && Array.isArray(v)) v = [...v, ...prev.filter((x) => !v.some((p) => JSON.stringify(p) === JSON.stringify(x)))];
  if (isObj(prev)) dropBelow(sources, key, src);
  setIn(acc, at, v);
  sources.set(key, [...(sources.get(key) || []), { ...src, value: v }]);
}
// A value replacing a mapping: its leaves' chains end with this layer's replacement.
function dropBelow(sources, key, src) {
  for (const k of [...sources.keys()]) if (isBelow(k, key)) sources.set(k, [...sources.get(k), { ...src, value: undefined, replaced: key }]);
}
export function getIn(obj, at) {
  let o = obj;
  for (const p of splitKey(at)) {
    if (!isObj(o) && !Array.isArray(o)) return undefined;
    o = o[p];
  }
  return o;
}
export function setIn(obj, at, value) {
  const parts = splitKey(at);
  let o = obj;
  for (const p of parts.slice(0, -1)) {
    if (!isObj(o[p])) o[p] = {};
    o = o[p];
  }
  o[parts.at(-1)] = value;
}

const stable = (v) => (Array.isArray(v) ? `[${v.map(stable).join(",")}]` : isObj(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}` : JSON.stringify(v));
export const revisionOf = (config) => crypto.createHash("sha256").update(stable(config)).digest("hex").slice(0, 12);

// The v1 personal file: this checkout's, else the primary checkout's (a linked worktree has no copy). For migrate.
export function legacyPersonalFile(root, primary) {
  for (const r of [root, primary].filter(Boolean)) {
    const f = path.join(r, CONFIG_PATH);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

// Whether root is a primary checkout (not a linked worktree). null when it is not a git checkout at all.
export { isPrimaryCheckout };

// The repository config layer: { raw, file, warning }. In the primary checkout (where the engine, the broker and the
// agy settings run) it is the file at the default-branch commit the engine last fetched and recorded in the state
// directory (repo-base.mjs), so a checkout that fell behind never feeds runs an old config. It is a recorded commit,
// not a ref: agents can move refs/remotes/origin/* (shared by every worktree), never the state directory. The working
// tree is read instead in a linked worktree (an implementer's branch may change the config in its PR), in a primary
// checkout where nothing is recorded yet, and, with a warning, when the recorded commit cannot be read.
// fromBase (doctor and `apm-flow test`) reads the recorded commit in a linked worktree too, so a PR's own config never judges the machine.
// The file is chosen by the shared rule of section P6 (shared/repo-config.mjs): the new path, else the old path, at one
// commit or in one working tree. The result names the path it read (`rel`) and carries W1 or W2 in `warnings`.
export function repoLayer(root, stateDir, { fromBase = false } = {}) {
  const fromTree = () => {
    const pick = pickRepoConfig((rel) => fs.existsSync(path.join(root, rel)));
    if (!pick.path) return { raw: null };
    const file = path.join(root, pick.path);
    return { raw: parseYamlFile(file, pick.path), file, rel: pick.path, legacy: pick.legacy, warnings: pick.warnings };
  };
  const primary = fromBase ? true : isPrimaryCheckout(root);
  const base = primary === true ? readRepoBase(stateDir) : null;
  // transient: the layer fell back because a git question failed, so a later read may differ with no file change.
  if (!base) return primary === null && readRepoBase(stateDir) ? { ...fromTree(), transient: true } : fromTree();
  let texts;
  try {
    // The file at a commit never changes, so it is read once for each (checkout, commit, path); a failed read is not kept.
    const readAt = (rel) =>
      immutable(`${root}\0${base.sha}\0${rel}`, () => {
        // No replace refs: refs/replace/* is shared by every worktree, so an agent could swap the recorded commit's content.
        git(root, ["--no-replace-objects", "cat-file", "-e", `${base.sha}^{commit}`]);
        try {
          return { text: git(root, ["--no-replace-objects", "show", `${base.sha}:${rel}`]) };
        } catch (e) {
          if (/exists on disk, but not in|does not exist in|path '.*' does not exist/.test(String(e.stderr))) return { text: null };
          throw e;
        }
      }).text;
    texts = Object.fromEntries(REPO_CONFIG_PATHS.map((rel) => [rel, readAt(rel)]));
  } catch (e) {
    return { ...fromTree(), transient: true, warning: `recorded commit ${shortSha(base.sha, 12)} of ${base.branch} cannot be read (${firstLine(e.stderr || e.message)}); the repository config comes from the working tree` };
  }
  const pick = pickRepoConfig((rel) => texts[rel] !== null);
  if (!pick.path) return { raw: null };
  const label = `origin/${base.branch}@${shortSha(base.sha, 12)}:${pick.path}`;
  const text = texts[pick.path];
  let raw;
  try {
    raw = YAML.parse(text) ?? {};
  } catch (e) {
    throw baseInvalid(`${label}: not valid YAML: ${firstLine(e)}`, base);
  }
  if (!isObj(raw)) throw baseInvalid(`${label}: the file must be a mapping`, base);
  return { raw, file: label, rel: pick.path, legacy: pick.legacy, warnings: pick.warnings };
}

// The error of a repository config that is invalid at the recorded base commit. The hint is on the first line (a reader
// of the whole message) and on the last line, because the engine host shows only the last line of stderr. A one-line
// message has both in one line. `engine tick` reads the code and records a newer commit (repo-base.mjs).
export const BASE_HINT = "the engine records the newest default-branch commit on its next tick; to record it now: apm-flow resume";
export function baseInvalid(message, base) {
  const [first, ...rest] = message.split("\n");
  const head = first.endsWith(":") ? `${first.slice(0, -1)} (${BASE_HINT}):` : `${first} (${BASE_HINT})`;
  const lines = [head, ...rest];
  if (rest.length) lines.push(`recorded commit origin/${base.branch}@${shortSha(base.sha, 12)}: ${BASE_HINT}`);
  return Object.assign(new Error(lines.join("\n")), { code: "REPO_BASE_INVALID", base: { branch: base.branch, sha: base.sha } });
}

// Returns { config, sources, layers, profile, warnings, errors, revision }.
//   includeKit: start from the kit defaults (false: the files only, for loadConfig, which fills defaults itself).
//   profile: resolve this local profile (or a template, repo:<name>) instead of the active one; null for none.
//   runtime: apply runtime overrides (default true).
//
// The result is kept for the process and used again while every source is unchanged: the mtime, size and inode of the
// repository file in the tree, of the active profile or template file and of runtime.json, the active profile's name, the
// recorded base commit, and the earliest end of an applied runtime override (an override ends with no file change).
// Each caller gets its own copy, so a caller that edits it never changes the next read.
// Bounded: an entry past its `until` leaves on the next insert, and the cap drops the oldest.
const RESOLVED_MAX = 256;
const resolved = new MemoMap(RESOLVED_MAX);

function sourcesOf(store, active, { runtime }) {
  let profileFile = "-";
  if (active) {
    try {
      const f = active.startsWith("repo:") ? store.templateFile(active.slice(5)) : store.profileFile(active);
      profileFile = f ? fileStamp(f) : "-";
    } catch (e) {
      ignore("a name that is no profile name has no file: the resolve reports it", e);
    }
  }
  const base = readRepoBase(stateDirOf(store.slug, store.env));
  return [...REPO_CONFIG_PATHS.map((rel) => fileStamp(path.join(store.root, rel))), fileStamp(preferencesPath(store.env)), profileFile, runtime ? fileStamp(store.runtimeFile) : "-", base ? `${base.branch}@${base.sha}` : "-"].join("|");
}

export function resolveConfig(store, opts = {}) {
  const { includeKit = true, profile, runtime = true, fromBase = false } = opts;
  // An unsaved profile under validation (store.pending) is in no file, so it is never cached.
  if (store.pending) return resolveFresh(store, opts);
  const active = profile === undefined ? store.active() : profile;
  const key = JSON.stringify([store.root, store.dir, store.slug, includeKit, runtime, fromBase, active]);
  const stamp = sourcesOf(store, active, { runtime });
  const now = store.now();
  const hit = resolved.get(key);
  if (hit && hit.stamp === stamp && now >= hit.at && now < hit.until) return structuredClone(hit.value);
  const note = {};
  const value = resolveFresh(store, opts, note);
  // A repository layer that fell back after a failed git question is not kept: the next read asks again.
  if (note.transient) return value;
  const ends = value.layers.filter((l) => l.layer === "runtime" && typeof l.until === "string").map((l) => Date.parse(l.until)).filter((t) => !Number.isNaN(t));
  resolved.sweep((k, e) => k !== key && now >= e.until);
  resolved.set(key, { stamp, at: now, until: ends.length ? Math.min(...ends) : Infinity, value: structuredClone(value) });
  return value;
}

export const clearResolvedConfig = () => resolved.clear();

// The host preferences (preferences.json in the config home): { language, file }, or null when the file is absent or
// holds no valid language tag. A corrupt file is a warning, never an error: the layer is left out.
function hostLayer(env, warnings) {
  const { language, file, error } = readPreferences(env);
  if (error) warnings.push(`preferences.json: not valid JSON (${error}); ignored`);
  return language ? { language, file } : null;
}

function resolveFresh(store, { includeKit = true, profile, runtime = true, fromBase = false } = {}, note = {}) {
  const config = {};
  const sources = new Map();
  const layers = [];
  const warnings = [];
  const errors = [];
  const add = (raw, src) => {
    layers.push(src);
    mergeInto(config, sources, raw, src);
  };
  if (includeKit) add(kitDefaults(), { layer: "kit" });

  const repo = repoLayer(store.root, stateDirOf(store.slug, store.env), { fromBase });
  note.transient = repo.transient === true;
  if (repo.warning) warnings.push(repo.warning);
  if (repo.raw) {
    warnings.push(...(repo.warnings ?? []));
    // A renamed key moves to its new name before the layers merge; the warning names the file.
    const renamed = applyRenamedKeys(repo.raw);
    // The working-tree layer's file is an absolute path: name it relative, as loadConfig and checkAll do.
    const name = path.isAbsolute(repo.file) ? repo.rel : repo.file;
    warnings.push(...renamed.warnings.map((w) => `${name}: ${w}`));
    // A file of the new layout holds only keys of the home `repo` (section P2). The old file keeps its current checks.
    if (!repo.legacy) {
      const home = validateHomeFile(renamed.raw, { home: "repo", label: name });
      errors.push(...home.errors);
      warnings.push(...home.warnings);
    }
    add(renamed.raw, { layer: "repo", file: repo.file });
  }

  // The host layer: the language the board's Settings chose, between the repository and the profile.
  const host = hostLayer(store.env, warnings);
  if (host) add({ report: { language: host.language } }, { layer: "host", file: host.file });

  const active = profile === undefined ? store.active() : profile;
  let profileInfo = null;
  if (active) {
    try {
      const p = store.readRef(active);
      const label = p.kind === "template" ? `template ${p.name}` : `profile ${p.name}`;
      const v = validateProfile(p.raw, label);
      errors.push(...v.errors);
      warnings.push(...v.warnings);
      add(applyRenamedKeys(p.raw).raw, { layer: "profile", profile: p.kind === "template" ? `repo:${p.name}` : p.name, file: p.file });
    } catch (e) {
      errors.push(e.message);
    }
    profileInfo = { name: active };
  }

  if (runtime) applyOverrides(store, config, { sources, layers, warnings });
  followHandoverPreflight(config, sources);

  const effective = validateValue(config);
  warnings.push(...effective.warnings.filter((w) => !warnings.some((x) => x.endsWith(w))));
  errors.push(...effective.errors, ...coherence(config));
  return { config, sources, layers, profile: profileInfo, warnings: [...new Set(warnings)], errors: [...new Set(errors)], revision: revisionOf(config) };
}

// The kit default of skillPreflight follows handoverPreflight, the same rule as validateConfig (workflow/lib/config.mjs),
// so `apm-flow config` shows the value the engine uses. A value that a repository sets stays as it is.
function followHandoverPreflight(config, sources) {
  const chain = sources.get("skillPreflight");
  if (chain?.length !== 1 || chain[0].layer !== "kit" || config.handoverPreflight === true) return;
  config.skillPreflight = false;
  sources.set("skillPreflight", [{ ...chain[0], value: false }]);
}

// Applies the active runtime overrides to config in place (the last layer). An unreadable runtime.json and a key that
// cannot be overridden become warnings, so a broken file never stops a command that only reads the config.
export function applyOverrides(store, config, { sources = new Map(), layers = [], warnings = [] } = {}) {
  let entries = [];
  try {
    entries = store.runtime({ kind: "override" });
  } catch (e) {
    warnings.push(`runtime overrides not applied: ${e.message}`);
  }
  const isOld = (e) => RENAMED_KEYS[joinKey(splitKey(e.key))] !== undefined;
  for (const e of [...entries.filter(isOld), ...entries.filter((x) => !isOld(x))]) {
    // An override that was written before a rename applies to the new key, with a warning; an override on the new
    // key, applied later in the list, wins over it.
    const oldKey = joinKey(splitKey(e.key));
    const key = RENAMED_KEYS[oldKey] ?? e.key;
    if (key !== e.key) warnings.push(`runtime ${e.id}: ${oldKey} is renamed to ${key}; its value is used as ${key}; run \`apm-flow migrate\` to drop the old override`);
    const n = nodeAt(key);
    if (!n || n.scope === "repo") {
      warnings.push(`runtime ${e.id}: ${e.key} cannot be overridden; ignored`);
      continue;
    }
    const src = { layer: "runtime", id: e.id, until: e.until ?? null, by: e.by, reason: e.reason ?? "" };
    layers.push(src);
    const wrapped = {};
    setIn(wrapped, key, e.value);
    mergeInto(config, sources, wrapped, src);
  }
  return { config, warnings };
}

// The chain of values for a key, base layer first, the winner last: [{layer, file, profile, value, until, by, ...}].
// A key that is a mapping lists the chains of its leaves.
export function explain(resolved, key) {
  const k = joinKey(splitKey(key));
  const own = resolved.sources.get(k);
  if (own) return { key: k, value: getIn(resolved.config, k), chain: own };
  const leaves = [...resolved.sources.entries()].filter(([x]) => isBelow(x, k));
  return { key: k, value: getIn(resolved.config, k), leaves: Object.fromEntries(leaves) };
}

export const badge = (s) => (s.layer === "runtime" ? `override${s.until ? ` until ${s.until}` : ""}` : s.layer === "profile" ? `profile:${s.profile}` : s.layer);

// Checks the layers a maintainer writes, each on its own (for apm-flow config check): every profile, every
// template, the repository config (run-policy keys there are recommendations, so only types count).
export function checkAll(store) {
  const errors = [];
  const warnings = [];
  const pick = pickRepoConfig((rel) => fs.existsSync(path.join(store.root, rel)));
  if (pick.path) {
    try {
      const raw = parseYamlFile(path.join(store.root, pick.path), pick.path);
      const v = pick.legacy ? validateValue(raw) : validateHomeFile(raw, { home: "repo", label: pick.path });
      // validateHomeFile names the file itself; validateValue does not.
      const named = (e) => (pick.legacy ? `${pick.path}: ${e}` : e);
      errors.push(...v.errors.map(named));
      warnings.push(...v.warnings.map(named));
    } catch (e) {
      errors.push(e.message);
    }
  }
  for (const p of store.templates()) {
    try {
      const v = validateProfile(parseYamlFile(p.file), `template ${p.name}`);
      errors.push(...v.errors);
      warnings.push(...v.warnings);
    } catch (e) {
      errors.push(e.message);
    }
  }
  for (const name of store.localProfiles()) {
    try {
      const r = resolveConfig(store, { profile: name, runtime: false });
      errors.push(...r.errors.map((e) => (e.startsWith("profile") ? e : `profile ${name}: ${e}`)));
      // The repository's own warnings are listed once above; keep the ones of the profile.
      warnings.push(...r.warnings.filter((w) => w.startsWith("profile")));
    } catch (e) {
      errors.push(e.message);
    }
  }
  const active = store.active();
  if (active && !store.hasProfile(active)) errors.push(`active profile "${active}" does not exist (apm-flow profile use <name>)`);
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

export { misplacedKeys };
