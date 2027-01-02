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
import { applyRenamedKeys, coherence, HOME_FILES, homeOf, isBelow, isMcpKey, joinKey, MCP_OVERRIDE_MESSAGE, keysOfHome, kitDefaults, misplacedByHome, misplacedKeys, nodeAt, RENAMED_KEYS, splitKey, validateHomeFile, validateValue, withoutExperiments } from "../../../shared/config-schema.mjs";
import { E1, oldLocation, LEGACY_REPO_CONFIG_PATH, pickMigrationConfig, pickRepoConfig, REPO_CONFIG_PATHS } from "../../../shared/repo-config.mjs";
import { pruneEmpty } from "../../../server/settings.mjs";
import { fileStamp, git, immutable, isPrimaryCheckout } from "../git-facts.mjs";
import { resolveTimeZone, hostTimeZone } from "../../../shared/time-zone.mjs";
import { overridesZone } from "../../../shared/config-schema.mjs";
import { machineProfilesDir, PROFILE_NAME, settingsPath, stateDirOf, TEMPLATES_DIR } from "./paths.mjs";
import { isLanguageTag, readPreferencesFile } from "../../../server/preferences.mjs";
import { checkSettings, readSettings, repoSettings, settingsValues } from "./settings.mjs";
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
// "@owner" stands for the repository owner (from the origin remote), handy for personal repositories.
export const resolveMaintainers = (list, slug) => [...new Set(list.map((m) => (m === "@owner" ? slug.split("/")[0] : m)))];
// A copy of the config with `maintainers` resolved: every read that prints the config gives logins, never "@owner".
export const withResolvedMaintainers = (config, slug) => (Array.isArray(config?.maintainers) ? { ...config, maintainers: resolveMaintainers(config.maintainers, slug) } : config);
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
// strict (approval gate) refuses every working-tree fallback: missing repo-base, wrong branch, unreadable commit or missing config file all throw.
// The file is chosen by the shared rule of section P6 (shared/repo-config.mjs): the new path, else the old path, at one
// commit or in one working tree. The result names the path it read (`rel`) and carries W2 when both exist.
function readRepoTextsAtBase(root, base) {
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
  return Object.fromEntries(REPO_CONFIG_PATHS.map((rel) => [rel, readAt(rel)]));
}

function parseRepoBaseText(text, label, base) {
  let raw;
  try {
    raw = YAML.parse(text) ?? {};
  } catch (e) {
    throw baseInvalid(`${label}: not valid YAML: ${firstLine(e)}`, base);
  }
  if (!isObj(raw)) throw baseInvalid(`${label}: the file must be a mapping`, base);
  return raw;
}

function repoLayerFromTree(root, migration) {
  const select = migration ? pickMigrationConfig : pickRepoConfig;
  const pick = select((rel) => fs.existsSync(path.join(root, rel)));
  if (!pick.path) return { raw: null };
  const file = path.join(root, pick.path);
  return { raw: parseYamlFile(file, pick.path), file, rel: pick.path, legacy: pick.legacy, warnings: pick.warnings };
}

function resolveRepoBase(root, stateDir, { fromBase, strict, branch }) {
  const primary = (fromBase || strict) ? true : isPrimaryCheckout(root);
  const base = primary === true ? readRepoBase(stateDir) : null;
  if (!base) {
    if (strict) throw Object.assign(new Error("recorded default-branch commit (repo-base) is missing"), { code: "REPO_BASE_MISSING" });
    return { base: null, transient: primary === null && Boolean(readRepoBase(stateDir)) };
  }
  if (strict && branch && base.branch !== branch) {
    throw Object.assign(new Error(`recorded default-branch commit is for ${base.branch}, not ${branch}`), { code: "REPO_BASE_BRANCH_MISMATCH", base });
  }
  return { base, transient: false };
}

export function repoLayer(root, stateDir, { fromBase = false, migration = false, strict = false, branch = null } = {}) {
  const { base, transient } = resolveRepoBase(root, stateDir, { fromBase, strict, branch });
  if (!base) return transient ? { ...repoLayerFromTree(root, migration), transient: true } : repoLayerFromTree(root, migration);
  let texts;
  try {
    texts = readRepoTextsAtBase(root, base);
  } catch (e) {
    const msg = `recorded commit ${shortSha(base.sha, 12)} of ${base.branch} cannot be read (${firstLine(e.stderr || e.message)})`;
    if (strict) throw Object.assign(new Error(msg), { code: "REPO_BASE_UNREADABLE", base });
    return { ...repoLayerFromTree(root, migration), transient: true, warning: `${msg}; the repository config comes from the working tree` };
  }
  const pick = pickMigrationConfig((rel) => texts[rel] !== null);
  if (pick.legacy && !migration) throw Object.assign(new Error(E1), { code: "REPO_BASE_INVALID", base });
  if (!pick.path) {
    if (strict) throw Object.assign(new Error(`no repository config file at origin/${base.branch}@${shortSha(base.sha, 12)}`), { code: "REPO_BASE_NO_CONFIG", base });
    return { raw: null };
  }
  const label = `origin/${base.branch}@${shortSha(base.sha, 12)}:${pick.path}`;
  const raw = parseRepoBaseText(texts[pick.path], label, base);
  return { raw, file: label, rel: pick.path, legacy: pick.legacy, warnings: pick.warnings, base };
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

// The stamp also holds the files that decide the layout and the selection (P7): the `active` file, settings.yml, the
// selected profile file of the current layout and the folder of the retired repository templates (W6).
function profileFileOf(store, ref, layout) {
  if (ref.startsWith("repo:")) return store.templateFile(ref.slice(5));
  return layout === "legacy" ? store.profileFile(ref) : store.machineProfileFile(ref);
}

function sourcesOf(store, active, layout, { runtime }) {
  let profileFile = "-";
  if (active) {
    try {
      const f = profileFileOf(store, active, layout);
      profileFile = f ? fileStamp(f) : "-";
    } catch (e) {
      ignore("a name that is no profile name has no file: the resolve reports it", e);
    }
  }
  const base = readRepoBase(stateDirOf(store.slug, store.env));
  return [...REPO_CONFIG_PATHS.map((rel) => fileStamp(path.join(store.root, rel))), fileStamp(store.activeFile), fileStamp(store.permissionsFile), fileStamp(settingsPath(store.env)), profileFile, runtime ? fileStamp(store.runtimeFile) : "-", base ? `${base.branch}@${base.sha}` : "-"].join("|");
}

export function resolveConfig(store, opts = {}) {
  const { includeKit = true, profile, runtime = true, fromBase = false, repoOnly = false } = opts;
  // An unsaved profile under validation (store.pending) is in no file, so it is never cached.
  // The same holds for settings.yml content that a writer checks before it writes (store.pendingSettings).
  if (opts.local || store.pending || store.pendingSettings || store.pendingLayout) return resolveFresh(store, opts);
  const selection = store.selection();
  const active = profile === undefined ? selection.name : profile;
  const key = JSON.stringify([store.root, store.dir, store.slug, includeKit, runtime, fromBase, repoOnly, active, selection.layout, selection.selectedBy, opts.local]);
  const stamp = hostTimeZone() + "|" + sourcesOf(store, active, opts.local ? "legacy" : selection.layout, { runtime });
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
// W4 names the old location. When preferences.json does not exist, report.language of settings.yml is the fallback
// (P7); a problem in settings.yml is only a warning in this layout.
function hostLayer(ctx) {
  const { store, warnings } = ctx;
  const { language, file, error } = readPreferencesFile(store.env);
  if (error) warnings.push(`preferences.json: not valid JSON (${error}); ignored`);
  if (language) {
    warnings.push(`${file}: old location of report.language. Run apm-flow migrate to move it to settings.yml. The old location loads until the next formal release.`);
    return { language, file };
  }
  if (fs.existsSync(file)) return null;
  const st = readSettings(store.env);
  ctx.settings = st;
  warnings.push(...st.errors, ...st.warnings);
  const fallback = st.raw?.report?.language;
  return isLanguageTag(fallback) ? { language: fallback, file: st.file } : null;
}

const homeFile = (key) => HOME_FILES[homeOf(key)].file;

function addRepoLayer({ add, warnings, errors }, repo) {
  if (repo.warning) warnings.push(repo.warning);
  if (!repo.raw) return;
  warnings.push(...(repo.warnings ?? []));
  // A renamed key moves to its new name before the layers merge; the warning names the file.
  const renamed = applyRenamedKeys(repo.raw);
  // The working-tree layer's file is an absolute path: name it relative, as loadConfig and checkAll do.
  const name = path.isAbsolute(repo.file) ? repo.rel : repo.file;
  warnings.push(...renamed.warnings.map((w) => `${name}: ${w}`));
  if (renamed.raw.docPaths === undefined) {
    warnings.push(`${name}: docPaths is not set; using kit default (docs/**, README*, CONTRIBUTING*), which drops workflow/spec/**, skills/*/SKILL.md, agents/*.md, and lowercase readme*/contributing*.md, and adds all root CONTRIBUTING* files. Set docPaths in ${name} by PR to declare your repository's document globs (or docPaths: [] for none).`);
  }
  if (repo.legacy) {
    // W7: a key of the old repository file whose home is another file. It still applies, in the position of this layer.
    for (const key of misplacedByHome(renamed.raw, "repo")) warnings.push(`${name}: ${key} has its home in ${homeFile(key)}. The value applies until the next formal release. Run apm-flow migrate to move it, then remove it from the repository file by PR.`);
    // mcp is new: no old file holds it, and a repository file must never start programs on a machine.
    if (renamed.raw.mcp !== undefined) errors.push(`${name}: mcp has its home in settings.yml. Set mcp.servers there.`);
  } else {
    // A file of the new layout holds only keys of the home `repo` (section P2). The old file keeps its current checks.
    const home = validateHomeFile(renamed.raw, { home: "repo", label: name });
    errors.push(...home.errors);
    warnings.push(...home.warnings);
  }
  // Whatever the layout, the value of mcp from a repository file never applies: it would start programs on a machine.
  add(withoutExperiments(Object.fromEntries(Object.entries(renamed.raw).filter(([k]) => k !== "mcp"))), { layer: "repo", file: repo.file });
}

// The old layout (P7): the host layer, with W3, W4 and W6.
function addLegacyLayers(ctx) {
  const { store, add, warnings } = ctx;
  warnings.push(`${store.profilesDir}: old location of the profiles. Run apm-flow migrate (a dry run first, then --apply) to move the machine settings to settings.yml and the profiles to ${machineProfilesDir(store.env)}. The old location loads until the next formal release.`);
  // W6: the retired repository templates folder of the checkout.
  if (fs.existsSync(path.join(store.root, TEMPLATES_DIR))) warnings.push(`${TEMPLATES_DIR}: repository profile templates are retired. Use a kit template (apm-flow profile ls). The folder loads until the next formal release.`);
  // The host layer: the language the board's Settings chose, between the repository and the profile.
  const host = hostLayer(ctx);
  if (host) add({ report: { language: host.language } }, { layer: "host", file: host.file });
}

// The new layout (P5): the settings, then the section of this repository.
function addSettingsLayers(ctx) {
  const { store, add, warnings, errors } = ctx;
  const planned = store.pendingSettings ?? store.pendingLayout?.settings;
  const st = planned ? checkSettings(planned, settingsPath(store.env)) : readSettings(store.env);
  ctx.settings = st;
  errors.push(...st.errors);
  warnings.push(...st.warnings);
  if (!st.raw) return;
  // `experiments` never enters the effective config: the gate reads it from the raw file (workflow/lib/eva-gate.mjs).
  add(withoutExperiments(applyRenamedKeys(settingsValues(st.raw)).raw), { layer: "settings", file: st.file });
  const own = withoutExperiments(repoSettings(st.raw, store.slug));
  if (Object.keys(own).length) add(applyRenamedKeys(own).raw, { layer: "settings", repo: store.slug, file: st.file });
}

// The profile layer. from "machine" reads a machine profile and checks it by its home; "legacy" reads a local profile
// of the old layout, with the old checks and W5 for a key of another home (it keeps its effect). A template keeps the old checks.
function addProfileLayer({ store, add, warnings, errors }, ref, from, selected = false) {
  try {
    const p = store.readRef(ref, { machine: from === "machine" });
    const own = p.kind === "template" || from === "legacy";
    const label = p.kind === "template" ? `template ${p.name}` : `profile ${p.name}`;
    const v = own ? validateProfile(p.raw, label) : validateHomeFile(p.raw, { home: "profile", label });
    errors.push(...v.errors);
    warnings.push(...v.warnings);
    if (own && p.kind !== "template") for (const key of misplacedByHome(p.raw, "profile")) warnings.push(`${label}: ${key} has its home in ${homeFile(key)}. The value applies until the next formal release. Run apm-flow migrate to move it.`);
    // selectedBy: the key that selected a profile of the current layout (`active` in the old one); none for a named profile or a template.
    const selectedBy = selected ? store.selection().selectedBy : undefined;
    let profileRaw = applyRenamedKeys(p.raw).raw;
    // A key that no old file holds: also refused in an old-layout profile.
    if (own && isObj(profileRaw) && profileRaw.mcp !== undefined) {
      errors.push(`${label}: mcp has its home in settings.yml. Set mcp.servers there.`);
      profileRaw = Object.fromEntries(Object.entries(profileRaw).filter(([k]) => k !== "mcp"));
    }
    add(withoutExperiments(profileRaw), { layer: "profile", profile: p.kind === "template" ? `repo:${p.name}` : p.name, file: p.file, ...(selectedBy ? { selectedBy } : {}) });
  } catch (e) {
    errors.push(e.message);
  }
}

// The `rules` list of permissions.yml (P10): the rules that the old profile held, in the position of the profile layer. It is
// a record file, so the home check does not apply. Only a repository in the machine layout has this layer; the old layout
// keeps its rules in the active profile.
function addLocalRulesLayer({ store, add, errors }) {
  const plannedRules = store.pendingLayout?.rules;
  if (!plannedRules && !fs.existsSync(store.permissionsFile)) return;
  try {
    const rules = plannedRules ?? parseYamlFile(store.permissionsFile, "permissions.yml").rules;
    if (rules === undefined || rules === null) return;
    if (!isObj(rules)) {
      errors.push("permissions.yml: rules must be a mapping of role to a list of rules");
      return;
    }
    // The effective check at the end names no file, so each error of the list also gets its own label here.
    errors.push(...validateValue({ permissions: { rules } }).errors.map((e) => `permissions.yml: ${e}`));
    add({ permissions: { rules } }, { layer: "local-rules", file: store.permissionsFile });
  } catch (e) {
    errors.push(e.message);
  }
}

// repoOnly: the kit and the repository layer, with no machine layer (settings.yml, preferences.json), so the caller
// judges the repository file alone.
function resolveFresh(store, { local, includeKit = true, profile, runtime = true, fromBase = false, repoOnly = false } = {}, note = {}) {
  const config = {};
  const sources = new Map();
  const layers = [];
  const warnings = [];
  const errors = [];
  const add = (raw, src) => {
    layers.push(src);
    mergeInto(config, sources, raw, src);
  };
  const ctx = { store, add, warnings, errors, config, sources };
  if (includeKit) add(kitDefaults(), { layer: "kit" });

  const repo = store.pendingLayout?.repo ?? repoLayer(store.root, stateDirOf(store.slug, store.env), { fromBase, migration: local });
  note.transient = repo.transient === true;
  addRepoLayer(ctx, repo);

  const profileInfo = addMachineLayers(ctx, { repoOnly, local, profile });

  if (runtime) applyOverrides(store, config, { sources, layers, warnings });
  followHandoverPreflight(config, sources);
  applyTimeZone(ctx, repoOnly);
  const effective = validateValue(config);
  warnings.push(...effective.warnings.filter((w) => !warnings.some((x) => x.endsWith(w))));
  errors.push(...effective.errors, ...coherence(config));
  return { config, sources, layers, profile: profileInfo, warnings: [...new Set(warnings)], errors: [...new Set(errors)], revision: revisionOf(config) };
}

function addMachineLayers(ctx, { repoOnly, local, profile }) {
  if (repoOnly) return null;
  const { store } = ctx;
  const selection = store.selection();
  if (!local && selection.layout === "legacy") throw new Error(oldLocation(store.activeFile));
  if (local && selection.layout === "legacy") addLegacyLayers(ctx);
  else addSettingsLayers(ctx);
  const active = profile === undefined ? selection.name : profile;
  if (active) addProfileLayer(ctx, active, local && profile !== undefined ? "legacy" : selection.layout, profile === undefined);
  if (!local && profile === undefined) addLocalRulesLayer(ctx);
  return active ? { name: active } : null;
}

function applyTimeZone({ store, config, sources, warnings, settings }, repoOnly) {
  const key = "report.timeZone";
  if (sources.get(key)?.some(s => s.layer !== "settings" || s.repo)) {
    warnings.push("Ignored report.timeZone outside the top level of settings.yml. Set it there.");
  }
  sources.delete(key);
  if (repoOnly) {
    if (config.report) delete config.report.timeZone;
  } else {
    const planned = store.pendingSettings ?? store.pendingLayout?.settings;
    const st = settings ?? (planned ? checkSettings(planned, settingsPath(store.env)) : readSettings(store.env));
    if (!settings) warnings.push(...st.errors);
    const zone = resolveTimeZone(st.raw?.report?.timeZone);
    if (zone.warning) warnings.push(zone.warning);
    config.report ??= {};
    config.report.timeZone = zone.timeZone;
    sources.set(key, [{ layer: zone.source, value: zone.timeZone, ...(zone.source === "settings" ? { file: st.file } : {}) }]);
  }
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
    if (key !== e.key && homeOf(key) !== "repo") warnings.push(`runtime ${e.id}: ${oldKey} is renamed to ${key}; its value is used as ${key}; run \`apm-flow migrate\` to drop the old override`);
    const n = nodeAt(key);
    if (overridesZone(key, e.value)) {
      warnings.push(`runtime ${e.id}: ignored override. Set report.timeZone in settings.yml. Run apm-flow override rm ${e.id} to remove the override.`);
      continue;
    }
    if (isMcpKey(key)) {
      warnings.push(`runtime ${e.id}: ignored override. ${MCP_OVERRIDE_MESSAGE.replace("runtime override: ", "")} Run apm-flow override rm ${e.id} to remove the override.`);
      continue;
    }
    if (!n) {
      warnings.push(`runtime ${e.id}: ${e.key} cannot be overridden; ignored`);
      continue;
    }
    let wrapped = {};
    setIn(wrapped, key, e.value);
    const ignored = keysOfHome(e.value, "repo", key);
    if (ignored.length) {
      const doc = new YAML.Document(wrapped);
      for (const k of ignored) {
        warnings.push(`runtime ${e.id}: ${k} has its home in .github/apm/config.yml and cannot be overridden; ignored. Change the key there by PR, then run apm-flow override rm ${e.id}.`);
        const at = splitKey(k);
        doc.deleteIn(at);
        pruneEmpty(doc, at);
      }
      wrapped = doc.toJS();
      if (!Object.keys(wrapped).length) continue;
    }
    const src = { layer: "runtime", id: e.id, until: e.until ?? null, by: e.by, reason: e.reason ?? "" };
    layers.push(src);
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

// The badge of a layer record: kit, repo, settings, settings:<owner/repo>, host (old layout), profile:<name>, override.
export function badge(s) {
  if (s.layer === "runtime") return `override${s.until ? ` until ${s.until}` : ""}`;
  if (s.layer === "profile") return `profile:${s.profile}`;
  return s.layer === "settings" && s.repo ? `settings:${s.repo}` : s.layer;
}

// The key that selected the profile, as a reader sees it: the `active` file in the old layout, else a key of settings.yml.
export const selectedByText = (selection) => (selection.layout === "legacy" ? "the active file" : `settings.yml ${selection.selectedBy}`);

// The layer of a record that has its home in each file; `host` and `kit` are no home.
const LAYER_HOME = { repo: "repo", settings: "settings", profile: "profile" };

// A file name of a layer record as a reader should see it: a path inside the checkout is relative, a recorded commit
// keeps its label `origin/<branch>@<sha12>:<path>`.
const fileName = (store, file) => (file && path.isAbsolute(file) && file.startsWith(store.root + path.sep) ? path.relative(store.root, file) : file);

// The home of one leaf key, and the runtime override on it: { home, source, override }. `home` names the file that
// holds the key (P2), whether a layer of that home sets it, and the value that layer sets. `source` is the layer that
// wins when it is not the home (an old repository file, an old profile, the host layer), else null.
function explainLeaf(store, resolved, key) {
  const home = homeOf(key);
  const chain = (resolved.sources.get(key) ?? []).filter((s) => !s.replaced);
  const winner = chain.filter((s) => s.layer !== "kit" && s.layer !== "runtime").at(-1) ?? null;
  const runtime = chain.at(-1)?.layer === "runtime" ? chain.at(-1) : null;
  const inHome = (s) => LAYER_HOME[s.layer] === home;
  const own = chain.filter(inHome).at(-1);
  const out = { layer: home, set: Boolean(own), value: own ? own.value : null, ...homeFileOf(store, resolved, home, own) };
  const source = winner && !inHome(winner) ? { layer: badge(winner), file: fileName(store, winner.file) ?? null, ...(winner.profile ? { profile: winner.profile } : {}) } : null;
  const override = runtime ? { id: runtime.id, until: runtime.until ?? null, by: runtime.by ?? null, reason: runtime.reason ?? "", value: runtime.value } : null;
  return { home: out, source, override };
}

// The file of a home for this repository, and what names it: the section of settings.yml, the profile and its selection.
function homeFileOf(store, resolved, home, own) {
  const selection = store.selection();
  if (home === "repo") {
    const layer = resolved.layers.find((l) => l.layer === "repo");
    return { file: layer ? fileName(store, layer.file) : HOME_FILES.repo.file };
  }
  if (home === "settings") {
    return { file: settingsPath(store.env), ...(own?.repo ? { section: `repos.${own.repo}` } : {}) };
  }
  // A selected name that is no profile name has no file (the load reports it as an error); explain still answers.
  let file = null;
  try {
    file = store.selectedProfileFile();
  } catch (e) {
    ignore("a name that is no profile name has no file", e);
  }
  return { file, profile: selection.name, ...(selection.selectedBy ? { selectedBy: selection.selectedBy } : {}) };
}

// The home and the override of a key, for `config explain`: a leaf gives one entry, a mapping gives one entry for each
// leaf it holds (`homes`). Both are additions: `chain` and `leaves` of explain() stay.
export function explainHome(store, resolved, key) {
  const base = explain(resolved, key);
  if (base.key === "report.timeZone") base.warnings = resolved.warnings.filter(w => w.includes(base.key));
  if (base.chain || (!Object.keys(base.leaves).length && homeOf(base.key))) return { ...base, ...explainLeaf(store, resolved, base.key) };
  return { ...base, home: null, override: null, homes: Object.fromEntries(Object.keys(base.leaves).filter((k) => homeOf(k)).map((k) => [k, explainLeaf(store, resolved, k)])) };
}

// Checks the layers a maintainer writes, each on its own (for apm-flow config check): every profile, every
// template, the repository config (run-policy keys there are recommendations, so only types count).
export function checkAll(store) {
  const errors = [];
  const warnings = [];
  const pick = pickMigrationConfig((rel) => fs.existsSync(path.join(store.root, rel)));
  if (pick.legacy) return { errors: [E1], warnings };
  if (store.layout() === "legacy") return { errors: [oldLocation(store.activeFile)], warnings };
  if (pick.path) {
    try {
      const raw = parseYamlFile(path.join(store.root, pick.path), pick.path);
      const v = validateHomeFile(raw, { home: "repo", label: pick.path });
      errors.push(...v.errors);
      warnings.push(...v.warnings);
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
  checkMachine(store, store.selection(), { errors, warnings });
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

// The new layout: settings.yml and every machine profile, each checked by its home. A profile that this repository
// does not select is checked on its own, and its errors name it. The selected one must have a file.
function checkMachine(store, selection, { errors, warnings }) {
  const settings = readSettings(store.env);
  errors.push(...settings.errors);
  warnings.push(...settings.warnings);
  const dir = machineProfilesDir(store.env);
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".yml") && PROFILE_NAME.test(f.slice(0, -4))).map((f) => f.slice(0, -4)).sort() : [];
  for (const name of names) {
    try {
      const v = validateHomeFile(parseYamlFile(store.machineProfileFile(name), `profile ${name}`), { home: "profile", label: `profile ${name}` });
      errors.push(...v.errors);
      warnings.push(...v.warnings);
    } catch (e) {
      errors.push(e.message);
    }
  }
  if (selection.name && !names.includes(selection.name)) {
    try {
      store.readRef(selection.name);
    } catch (e) {
      errors.push(e.message);
    }
  }
}

export { misplacedKeys };
