// The read-only plan of the step `layout` of `apm-flow migrate` (section P7 of workflow/spec/config.md, steps 1 to 10).
// planLayout reads the old files and the new files of every registered repository and of the current checkout, and
// returns what the step would write: the target files, each source, each conflict, each value that is dropped and each
// note. It writes nothing: it imports no write helper. A later change wires it into `migrate` and does the writes.
import fs from "node:fs";
import path from "node:path";
import { applyRenamedKeys, EXPERIMENTS_KEY, HOME_FILES, homeOf, joinKey, keysOfHome, kitDefaults, misplacedByHome, nodeAt, REPO_SETTINGS_KEYS, splitKey, validateHomeFile } from "../../../shared/config-schema.mjs";
import { LEGACY_REPO_CONFIG_PATH, REPO_CONFIG_PATH } from "../../../shared/repo-config.mjs";
import { firstLine } from "../../../shared/helpers.mjs";
import { readPreferencesFile } from "../../../server/preferences.mjs";
import { legacyPersonalFile, repoLayer, resolveConfig, revisionOf, setIn } from "./resolve.mjs";
import { machineProfilesDir, PROFILE_NAME, stateDirOf } from "./paths.mjs";
import { readSettings, repoSettings, settingsValues } from "./settings.mjs";
import { staleBranches } from "./stale-branches.mjs";
import { parseYamlFile } from "./store.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const KIT = "kit default";
// The rollout rule of section P6, as `migrate` prints it.
const ROLLOUT = [
  "Every machine and every CI job of the repository runs a kit that reads both paths of the repository config.",
  "Every machine that runs the engine for the repository ran apm-flow migrate --apply. The rename PR removes the keys whose home is not repo, and a machine that did not migrate loses the values of these keys.",
];

// Two values are equal when their stable forms are equal; undefined only equals undefined.
const same = (a, b) => (a === undefined || b === undefined ? a === b : revisionOf(a) === revisionOf(b));

// A mapping as a Map of leaf key -> value. A list and a scalar are one leaf, a mapping is walked.
function leaves(value, at = [], out = new Map()) {
  if (!isObj(value)) return out;
  for (const [k, v] of Object.entries(value)) {
    if (isObj(v)) leaves(v, [...at, k], out);
    else out.set(joinKey([...at, k]), v);
  }
  return out;
}
function nest(map) {
  const out = {};
  for (const [k, v] of map) setIn(out, k, structuredClone(v));
  return out;
}
function unset(obj, key) {
  const parts = splitKey(key);
  const trail = [obj];
  for (const p of parts.slice(0, -1)) {
    if (!isObj(trail.at(-1)[p])) return;
    trail.push(trail.at(-1)[p]);
  }
  delete trail.at(-1)[parts.at(-1)];
  for (let i = trail.length - 1; i > 0 && !Object.keys(trail[i]).length; i--) delete trail[i - 1][parts[i - 1]];
}
const inRepoSettings = (key) => REPO_SETTINGS_KEYS.some((a) => key === a || key.startsWith(`${a}.`));
// A --per-repo entry names a key or a subtree (`schedule` covers `schedule.jobs`) of REPO_SETTINGS_KEYS.
const perRepoFor = (entries, key) => (entries ?? []).some((e) => inRepoSettings(e) && (key === e || key.startsWith(`${e}.`)));
// The keys that always go to repos.<owner/repo>: the App is installed on one repository.
const PER_REPO_ALWAYS = ["identity", "appSlug"];
const rulesKey = (key) => key === "permissions.rules" || key.startsWith("permissions.rules.");
const repoName = (slug) => slug.split("/").at(-1);

function readRaw(file, label) {
  try {
    return applyRenamedKeys(parseYamlFile(file, label)).raw;
  } catch {
    return null;
  }
}

// The label of the layer that wins a leaf, as a conflict names its source.
function labelOf(win, slug, name, repoRel) {
  if (win?.layer === "repo") return `${slug}:${repoRel ?? REPO_CONFIG_PATH}`;
  if (win?.layer === "host") return path.basename(win.file ?? "") === "settings.yml" ? "settings.yml" : "preferences.json";
  if (win?.layer === "profile") return `${slug}:${name}`;
  return KIT;
}

// Step 2 for one profile: the old config of the repository with this profile, from the resolver of the old loader (so the
// merge rules are never copied). For each leaf it also tells which layer wins, and whether the repository file or the
// profile sets it.
function oldValues(store, name, repoRel) {
  const r = resolveConfig(store, { local: true, profile: name, runtime: false });
  const info = new Map();
  for (const key of leaves(r.config).keys()) {
    const chain = (r.sources.get(key) ?? []).filter((s) => !s.replaced && s.value !== undefined);
    info.set(key, { label: labelOf(chain.at(-1), store.slug, name, repoRel), byRepoFile: chain.some((s) => s.layer === "repo"), byProfile: chain.some((s) => s.layer === "profile") });
  }
  return { config: r.config, leaves: leaves(r.config), info, errors: r.errors };
}

// Step 1: the legacy repositories with their profiles and old values, and the sources of the whole plan.
function collectLegacy(ctx) {
  const prefs = readPreferencesFile(ctx.store.env);
  for (const s of ctx.legacyStores) {
    const layer = repoLayer(s.root, stateDirOf(s.slug, s.env), { migration: true });
    const active = s.active();
    const rec = { store: s, slug: s.slug, repoRel: layer.rel ?? null, repoRaw: layer.raw ? applyRenamedKeys(layer.raw).raw : null, active, profiles: new Map(), raws: new Map() };
    ctx.repos.set(s.slug, rec);
    const src = (kind, name) => ctx.sources.push({ repo: s.slug, kind, name });
    if (layer.rel) src("repository file", layer.rel);
    if (prefs.language) src("preferences.json", "preferences.json");
    for (const n of s.localProfiles()) src("profile", n);
    if (active) src("active", active);
    else if (legacyPersonalFile(s.root, null)) src("v1 file", ".github/apm.yml");
    if (active && !s.localProfiles().includes(active)) ctx.errors.push(`${s.slug}: the active profile "${active}" has no file`);
    for (const n of s.localProfiles()) collectProfile(ctx, rec, n);
  }
}

function collectProfile(ctx, rec, name) {
  try {
    const old = oldValues(rec.store, name, rec.repoRel);
    rec.profiles.set(name, old);
    rec.raws.set(name, applyRenamedKeys(rec.store.readRef(name, { machine: false }).raw).raw);
    // An inactive profile that does not load is a note: nothing is in force from it.
    const bucket = name === rec.active ? ctx.errors : ctx.notes;
    for (const e of old.errors) bucket.push(`${rec.slug}: profile ${name}: ${e}`);
  } catch (e) {
    ctx.errors.push(`${rec.slug}: profile ${name}: ${e.message}`);
  }
}

// The new files that exist: settings.yml and the machine profiles. They stand for the repositories that are migrated.
function collectNew(ctx) {
  const file = readSettings(ctx.store.env);
  ctx.errors.push(...file.errors);
  ctx.settingsRaw = file.raw ?? {};
  ctx.settingsExists = Boolean(file.raw);
  ctx.existing = file.raw ? applyRenamedKeys(settingsValues(file.raw)).raw : {};
  if (file.raw) ctx.sources.push({ repo: null, kind: "settings.yml", name: "settings.yml" });
  const dir = machineProfilesDir(ctx.store.env);
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".yml")).sort()) {
    const name = f.slice(0, -4);
    if (!PROFILE_NAME.test(name)) continue;
    // A file that exists and does not parse is an error: the apply would skip it as "exists" and select it anyway.
    const raw = readRaw(path.join(dir, f), `profile ${name}`);
    if (!raw) {
      ctx.errors.push(`${path.join("profiles", f)}: not a valid YAML mapping. Fix the file or move it aside, then run again`);
      continue;
    }
    ctx.machineProfiles.set(name, raw);
    ctx.sources.push({ repo: null, kind: "machine profile", name: `profile:${name}` });
  }
}

// The groups of equal values of one leaf over the parts, each with the labels of its sources.
function groupValues(all, key, kitValue) {
  const groups = [];
  for (const p of all) {
    const has = p.leaves.has(key);
    const value = has ? p.leaves.get(key) : kitValue;
    const label = has ? p.info.get(key).label : KIT;
    let g = groups.find((x) => same(x.value, value));
    if (!g) groups.push((g = { value, sources: [] }));
    if (!g.sources.includes(label)) g.sources.push(label);
  }
  return groups;
}

// The parts that take part in the merge of step 4: the settings part of each active profile and, when a repository
// of the new layout or a settings.yml exists, the settings part of settings.yml.
function settingsParts(ctx) {
  const parts = [];
  for (const r of ctx.repos.values()) {
    const a = r.active ? r.profiles.get(r.active) : null;
    if (a) parts.push({ repo: r.slug, leaves: new Map([...a.leaves].filter(([k]) => k !== "report.timeZone" && homeOf(k) === "settings")), info: a.info });
  }
  if (ctx.machineStores.length || ctx.settingsExists) {
    const own = new Map([...leaves(ctx.existing)].filter(([k]) => k !== "report.timeZone" && homeOf(k) === "settings"));
    parts.push({ repo: null, leaves: own, info: new Map([...own.keys()].map((k) => [k, { label: "settings.yml", byRepoFile: false }])) });
  }
  return parts;
}

// The answer of --pick or --per-repo for one conflict, or an open conflict.
function answerConflict(ctx, m, key, groups, conflict) {
  const pick = ctx.answers.pick?.[key];
  const kitValue = ctx.kitLeaves.get(key);
  const valueOf = (p) => (p.leaves.has(key) ? p.leaves.get(key) : kitValue);
  if (pick !== undefined) {
    const chosen = pick === "kit" ? { value: kitValue } : groups.find((g) => g.sources.includes(pick));
    if (!chosen) {
      ctx.errors.push(`--pick ${key}=${pick}: no such source. Sources: ${["kit", ...groups.flatMap((g) => g.sources).filter((s) => s !== KIT)].join(", ")}.`);
      ctx.conflicts.push(conflict);
      return;
    }
    m.settle(key, chosen.value);
    for (const p of m.all) if (!same(valueOf(p), chosen.value)) for (const repo of m.affected(p, key)) ctx.changes.push({ repo, key, from: valueOf(p), to: chosen.value });
  } else if (perRepoFor(ctx.answers.perRepo, key)) {
    m.settle(key, kitValue);
    for (const p of m.all) if (!same(valueOf(p), kitValue)) for (const repo of m.affected(p, key)) ctx.perRepoEntries.set(repo, (ctx.perRepoEntries.get(repo) ?? new Map()).set(key, valueOf(p)));
  } else ctx.conflicts.push(conflict);
}

// identity and appSlug: the App belongs to one repository. A value goes to that repository, never to the top level, where
// every repository (also a scratch folder) would read it. It is never a conflict. A top-level value that settings.yml
// already holds stays as it is; the doctor check config.identityScope warns about it. A repository whose value (the kit
// default when it sets none) differs from the value that stays gets its own entry.
function routePerRepo(ctx, all, key, settle) {
  const top = all.find((p) => !p.repo && p.leaves.has(key));
  const staying = top ? top.leaves.get(key) : ctx.kitLeaves.get(key);
  for (const p of all.filter((x) => x.repo)) {
    const value = p.leaves.has(key) ? p.leaves.get(key) : ctx.kitLeaves.get(key);
    if (value !== undefined && !same(value, staying)) ctx.perRepoEntries.set(p.repo, (ctx.perRepoEntries.get(p.repo) ?? new Map()).set(key, value));
  }
  if (!top) settle(key, ctx.kitLeaves.get(key));
}

// Steps 3 and 4: the settings parts of the active profiles and of settings.yml, merged key by key.
function mergeSettings(ctx) {
  const pick = ctx.answers.pick ?? {};
  const perRepo = ctx.answers.perRepo ?? [];
  for (const key of perRepo) if (!inRepoSettings(key)) ctx.errors.push(`--per-repo ${key}: refused. Only these keys can have a value for one repository: ${REPO_SETTINGS_KEYS.join(", ")}.`);
  const all = settingsParts(ctx);
  const parts = all.filter((p) => p.repo);
  const repoOwns = (slug, key) => leaves(repoSettings(ctx.settingsRaw, slug)).has(key);
  // The repositories whose value a part gives: the repository itself, or each repository of the new layout that has no own entry.
  const affected = (p, key) => (p.repo ? [p.repo] : ctx.machineStores.map((s) => s.slug).filter((slug) => !repoOwns(slug, key)));
  // A key that an old repository file sets stays in the planned file, also at the kit default (P7).
  const explicit = (key) => parts.some((p) => p.info.get(key)?.byRepoFile);
  const settle = (key, value) => ctx.decided.set(key, { set: value !== undefined && (!same(value, ctx.kitLeaves.get(key)) || explicit(key)), value });
  const m = { all, affected, settle };
  const conflictKeys = new Set();
  for (const key of [...new Set(all.flatMap((p) => [...p.leaves.keys()]))].sort()) {
    if (PER_REPO_ALWAYS.includes(key)) {
      routePerRepo(ctx, all, key, settle);
      continue;
    }
    const groups = groupValues(all, key, ctx.kitLeaves.get(key));
    if (groups.length === 1) settle(key, groups[0].value);
    else {
      conflictKeys.add(key);
      answerConflict(ctx, m, key, groups, { kind: "setting", key, values: groups.map((g) => ({ value: g.value, sources: g.sources })) });
    }
  }
  for (const key of Object.keys(pick)) {
    if (PER_REPO_ALWAYS.includes(key)) ctx.errors.push(`--pick ${key}: refused. ${key} is per repository since #2393: each repository that sets it gets it in repos.<owner/repo>. Remove --pick identity (or --pick appSlug) from the command and run again.`);
    else if (!conflictKeys.has(key)) ctx.errors.push(`--pick ${key}: no conflict for this key`);
  }
  // --per-repo identity and --per-repo appSlug stay accepted: they ask for what the plan does anyway.
  for (const key of perRepo) if (inRepoSettings(key) && !PER_REPO_ALWAYS.includes(key) && ![...conflictKeys].some((c) => perRepoFor([key], c))) ctx.errors.push(`--per-repo ${key}: no conflict for this key`);
}

// The settings value that a repository gets from the plan, for a key.
function plannedValue(ctx, slug, key) {
  const own = ctx.perRepoEntries.get(slug)?.get(key);
  if (own !== undefined) return own;
  const d = ctx.decided.get(key);
  return d?.set ? d.value : ctx.kitLeaves.get(key);
}

// A key outside the merge (no active part holds it) gets the kit default. A key with an open conflict has no planned value.
const openConflict = (ctx, key) => !ctx.decided.has(key) && ctx.conflicts.some((c) => c.key === key);

// Step 4, the rest: the settings part of a profile that is not active was not in force. A value that it sets itself and
// that differs from the planned value is listed as dropped. The same holds for a `repos.<owner/repo>` entry of settings.yml
// for a repository that is still in the old layout: the old loader did not read it.
function dropInactive(ctx) {
  for (const r of ctx.repos.values()) {
    for (const [name, old] of r.profiles) {
      if (name === r.active) continue;
      for (const [key, value] of old.leaves) {
        if (homeOf(key) !== "settings" || !old.info.get(key)?.byProfile || openConflict(ctx, key)) continue;
        if (!same(value, plannedValue(ctx, r.slug, key))) ctx.dropped.push({ repo: r.slug, profile: name, key, value, why: "settings value of a profile that is not active" });
      }
    }
    for (const [key, value] of leaves(repoSettings(ctx.settingsRaw, r.slug))) {
      // A grant is kept by settingsTarget, so it is not dropped.
      if (key === EXPERIMENTS_KEY || key.startsWith(`${EXPERIMENTS_KEY}.`) || openConflict(ctx, key)) continue;
      if (!same(value, plannedValue(ctx, r.slug, key))) ctx.dropped.push({ repo: r.slug, profile: null, key, value, why: "repos entry of settings.yml for a repository in the old layout; the old loader did not read it" });
    }
  }
}

// The profile part of one old profile: the leaves with the home `profile` that differ from the kit defaults, and the
// leaves that the old repository file sets.
function profilePart(ctx, rec, name, old) {
  const part = new Map();
  for (const [key, value] of old.leaves) {
    const h = homeOf(key);
    if (h === undefined) ctx.notes.push(`${rec.slug}: profile ${name}: ${key} is not a config key; not planned`);
    else if (h === "profile" && (!same(value, ctx.kitLeaves.get(key)) || old.info.get(key)?.byRepoFile)) part.set(key, value);
  }
  return nest(part);
}

// Step 5: one target for each profile name, with the answers of --rename.
function planProfiles(ctx) {
  const pieces = [];
  for (const r of ctx.repos.values()) for (const [name, old] of r.profiles) pieces.push({ repo: r.slug, name, final: name, part: profilePart(ctx, r, name, old) });
  for (const a of ctx.answers.rename ?? []) {
    const piece = pieces.find((p) => p.repo === a.repo && p.name === a.name);
    const text = `--rename ${a.repo}:${a.name}=${a.to}`;
    if (!piece) ctx.errors.push(`${text}: no such profile in that repository`);
    else if (!PROFILE_NAME.test(a.to ?? "")) ctx.errors.push(`${text}: a profile name has letters, digits, ".", "_" and "-"`);
    else piece.final = a.to;
  }
  ctx.pieces = pieces;
  for (const name of [...new Set([...pieces.map((p) => p.final), ...ctx.machineProfiles.keys()])].sort()) {
    const groups = [];
    const add = (part, label, repo) => {
      let g = groups.find((x) => same(x.part, part));
      if (!g) groups.push((g = { part, sources: [], repos: [] }));
      g.sources.push(label);
      if (repo) g.repos.push(repo);
    };
    if (ctx.machineProfiles.has(name)) add(ctx.machineProfiles.get(name), `profile:${name}`, null);
    const mine = pieces.filter((x) => x.final === name);
    for (const p of mine) add(p.part, `${p.repo}:${p.name}`, p.repo);
    if (groups.length > 1) ctx.conflicts.push({ kind: "profile", name, values: groups.map((g) => ({ value: g.part, sources: g.sources })), proposals: mine.map((x) => `${x.repo}:${x.name}=${x.name}-${repoName(x.repo)}`) });
    else ctx.targets.push({ name, part: groups[0].part, repos: groups[0].repos, exists: ctx.machineProfiles.has(name) });
  }
}

// Step 6: profiles.default and profiles.repos.
function planSelection(ctx) {
  const sel = ctx.selection;
  const finalOf = (repo, name) => ctx.pieces.find((p) => p.repo === repo && p.name === name)?.final ?? name;
  const activeOf = new Map([...ctx.repos.values()].filter((r) => r.active && r.profiles.has(r.active)).map((r) => [r.slug, finalOf(r.slug, r.active)]));
  for (const r of ctx.repos.values()) if (!r.active) ctx.notes.push(`${r.slug}: no active profile; it gets no entry in profiles.repos and follows profiles.default`);
  const want = ctx.answers.default;
  if (want !== undefined) {
    if (ctx.targets.some((t) => t.name === want) || ctx.machineProfiles.has(want)) sel.default = want;
    else ctx.errors.push(`--default ${want}: no such profile`);
  } else if (!sel.default && activeOf.size) {
    const counts = new Map();
    for (const n of activeOf.values()) counts.set(n, (counts.get(n) ?? 0) + 1);
    const top = Math.max(...counts.values());
    const tied = [...counts].filter(([, c]) => c === top).map(([n]) => n).sort();
    if (tied.length === 1) sel.default = tied[0];
    else ctx.conflicts.push({ kind: "default", name: "profiles.default", values: tied.map((n) => ({ value: n, sources: [`${top} repositories`] })) });
  }
  if (sel.default) for (const [slug, name] of activeOf) if (name !== sel.default) sel.repos[slug] = name;
}

// Step 7: the local rules of the active profile; the rules of the other profiles were not in force.
function planRules(ctx) {
  for (const r of ctx.repos.values()) {
    for (const [name, raw] of r.raws) {
      const own = isObj(raw.permissions?.rules) ? raw.permissions.rules : null;
      if (!own || !Object.keys(own).length) continue;
      if (name === r.active) ctx.rules[r.slug] = structuredClone(own);
      else ctx.rulesNotCopied.push({ repo: r.slug, profile: name, roles: Object.keys(own) });
    }
  }
}

// Step 8: the repo part of a profile. It never goes into the repository file.
function planRepoPart(ctx) {
  for (const r of ctx.repos.values()) {
    const repoLeaves = leaves(r.repoRaw);
    for (const [name, raw] of r.raws) {
      for (const [key, value] of leaves(raw)) {
        if (homeOf(key) !== "repo" || rulesKey(key)) continue;
        const kitValue = ctx.kitLeaves.get(key);
        let repoValue = repoLeaves.has(key) ? repoLeaves.get(key) : kitValue;
        let missing = null;
        // An additive list joined onto the list of the repository side, so only the items that are not there yet differ.
        if (nodeAt(key)?.additive && Array.isArray(value)) {
          const side = [...(Array.isArray(kitValue) ? kitValue : []), ...(repoLeaves.has(key) && Array.isArray(repoLeaves.get(key)) ? repoLeaves.get(key) : [])];
          repoValue = side;
          missing = value.filter((x) => !side.some((s) => same(s, x)));
        }
        const equal = missing ? missing.length === 0 : same(value, repoValue);
        const items = missing?.length ? ` (missing: ${JSON.stringify(missing)})` : "";
        const note = equal ? `profile ${name}: ${key} equals the value of ${REPO_CONFIG_PATH}; dropped` : `profile ${name}: ${key} differs from ${REPO_CONFIG_PATH}${items}. Change ${REPO_CONFIG_PATH} by PR, or drop the value.`;
        ctx.repoPart.push({ repo: r.slug, profile: name, key, value, repoValue, action: equal ? "drop" : "change", note });
      }
    }
  }
}

// The open PRs whose branch still has the old repository path, as { list, note }. A GitHub failure is a note, never an error:
// the list is advice. `apm-flow migrate --apply` reads it before it takes any lock, because GitHub is slow.
export function listStale(gh) {
  if (typeof gh?.openPrs !== "function") return { list: [], note: "GitHub is not available: the open PRs with the old path are not listed" };
  try {
    return { list: staleBranches(gh, (_text, found) => found.legacy), note: null };
  } catch (e) {
    return { list: [], note: `GitHub did not answer (${firstLine(e)}): the open PRs with the old path are not listed` };
  }
}

// Step 9: the rename of the repository file in the current checkout.
function planCheckout(ctx, stale) {
  const { store } = ctx;
  const out = { repo: store.slug, rename: null, removed: [], rollout: ROLLOUT, staleBranches: [], notes: [] };
  // The working tree decides, not repoLayer: in a primary checkout repoLayer reads the recorded commit, which keeps the old
  // path until the rename PR merges. renameCheckout changes the working tree, so the plan must look at the same files.
  const has = (rel) => fs.existsSync(path.join(store.root, rel));
  if (has(LEGACY_REPO_CONFIG_PATH) && !has(REPO_CONFIG_PATH)) {
    out.rename = { from: LEGACY_REPO_CONFIG_PATH, to: REPO_CONFIG_PATH };
    const raw = parseYamlFile(path.join(store.root, LEGACY_REPO_CONFIG_PATH), LEGACY_REPO_CONFIG_PATH);
    for (const key of misplacedByHome(applyRenamedKeys(raw).raw, "repo")) out.removed.push({ key, home: homeOf(key), file: HOME_FILES[homeOf(key)].file });
  } else if (has(LEGACY_REPO_CONFIG_PATH)) out.notes.push(`${LEGACY_REPO_CONFIG_PATH} is ignored, because ${REPO_CONFIG_PATH} exists; remove the old file by PR`);
  out.staleBranches = stale.list;
  if (stale.note) out.notes.push(stale.note);
  ctx.checkout = out;
}

// Step 10: the runtime overrides of a key whose home is the repository file. None is removed.
function planRuntime(ctx) {
  for (const s of ctx.stores) {
    try {
      for (const e of s.runtime({ kind: "override" })) {
        const hit = keysOfHome(e.value, "repo", joinKey(splitKey(e.key)));
        if (hit.length) ctx.runtime.push({ repo: s.slug, id: e.id, key: e.key, keys: hit });
      }
    } catch (e) {
      ctx.notes.push(`${s.slug}: runtime overrides not read: ${e.message}`);
    }
  }
}

// The planned settings.yml: the existing values with the merged ones on top, the entries of `repos` and `profiles` kept.
function settingsTarget(ctx) {
  const target = structuredClone(ctx.existing);
  const had = leaves(ctx.existing);
  for (const [key, d] of ctx.decided) {
    if (d.set) setIn(target, key, structuredClone(d.value));
    else if (had.has(key) && !same(had.get(key), ctx.kitLeaves.get(key))) unset(target, key);
  }
  const repos = structuredClone(isObj(ctx.settingsRaw.repos) ? ctx.settingsRaw.repos : {});
  // An entry of a repository in the old layout was never read. The values it holds that differ from the plan are in `dropped`.
  // The gate reads the raw file (workflow/lib/eva-gate.mjs), so a grant that a maintainer wrote by hand is kept (workflow/spec/config.md).
  for (const slug of ctx.repos.keys()) {
    const grant = isObj(repos[slug]) ? repos[slug][EXPERIMENTS_KEY] : undefined;
    delete repos[slug];
    if (grant !== undefined) repos[slug] = { [EXPERIMENTS_KEY]: grant };
  }
  for (const [slug, entries] of ctx.perRepoEntries) {
    repos[slug] = isObj(repos[slug]) ? repos[slug] : {};
    for (const [key, value] of entries) setIn(repos[slug], key, structuredClone(value));
  }
  const profiles = structuredClone(isObj(ctx.settingsRaw.profiles) ? ctx.settingsRaw.profiles : {});
  // The loader ignored `profiles` for a repository of the old layout. An entry left there would select a profile after the switch.
  for (const slug of ctx.repos.keys()) if (isObj(profiles.repos)) delete profiles.repos[slug];
  if (ctx.selection.default) profiles.default = ctx.selection.default;
  if (Object.keys(ctx.selection.repos).length) profiles.repos = { ...profiles.repos, ...ctx.selection.repos };
  return { ...target, ...(Object.keys(profiles).length ? { profiles } : {}), ...(Object.keys(repos).length ? { repos } : {}) };
}

// Plans the step `layout`. store: the ConfigStore of the current checkout. answers: { pick: {key: source|"kit"},
// perRepo: [key], rename: [{repo, name, to}], default: name }. gh: the GitHub reader of stale-branches.mjs, or absent.
// stale: a list that listStale(gh) gave earlier. A caller that holds a lock passes it, so the plan makes no GitHub call.
export function planLayout(store, { answers = {}, gh, stale = listStale(gh) } = {}) {
  const stores = [...store.repositories().values()].sort((a, b) => a.slug.localeCompare(b.slug));
  const kit = leaves(kitDefaults());
  const ctx = {
    store, answers, stores, kitLeaves: kit,
    legacyStores: stores.filter((s) => s.layout() === "legacy"),
    machineStores: stores.filter((s) => s.layout() === "machine"),
    repos: new Map(), machineProfiles: new Map(), sources: [], errors: [], notes: [], conflicts: [], changes: [],
    decided: new Map(), perRepoEntries: new Map(), dropped: [], targets: [], rules: {}, rulesNotCopied: [], repoPart: [], runtime: [],
    selection: { default: null, repos: {} },
  };
  collectLegacy(ctx);
  collectNew(ctx);
  ctx.selection.default = ctx.settingsRaw.profiles?.default ?? null;
  mergeSettings(ctx);
  dropInactive(ctx);
  planProfiles(ctx);
  planSelection(ctx);
  planRules(ctx);
  planRepoPart(ctx);
  planCheckout(ctx, stale);
  planRuntime(ctx);
  const target = settingsTarget(ctx);
  // The check by home. The preflight of `--apply` is not part of the plan.
  ctx.errors.push(...validateHomeFile(target, { home: "settings", label: "settings.yml" }).errors);
  for (const t of ctx.targets) ctx.errors.push(...validateHomeFile(t.part, { home: "profile", label: `profile ${t.name}` }).errors);
  const errors = [...new Set(ctx.errors)];
  return {
    sources: ctx.sources,
    old: Object.fromEntries([...ctx.repos.values()].map((r) => [r.slug, Object.fromEntries([...r.profiles].map(([n, o]) => [n, o.config]))])),
    settings: { target, changes: ctx.changes },
    profiles: ctx.targets,
    selection: ctx.selection,
    rules: ctx.rules,
    rulesNotCopied: ctx.rulesNotCopied,
    dropped: ctx.dropped,
    repoPart: ctx.repoPart,
    checkout: ctx.checkout,
    runtime: ctx.runtime,
    conflicts: ctx.conflicts,
    notes: ctx.notes,
    errors,
    ready: ctx.conflicts.length === 0 && errors.length === 0,
  };
}

const show = (v) => (v === undefined ? "(unset)" : JSON.stringify(v));

// The dry-run text of a plan.
export function formatLayout(plan) {
  const out = [];
  const section = (title, lines) => {
    if (lines.length) out.push(title, ...lines.map((l) => `  ${l}`));
  };
  const c = plan.checkout;
  section("sources:", plan.sources.map((s) => `${s.repo ?? "machine"}: ${s.kind} ${s.name}`));
  section("conflicts:", plan.conflicts.flatMap((x) => [`${x.kind} ${x.key ?? x.name}`, ...x.values.map((v) => `  ${show(v.value)}  <- ${v.sources.join(", ")}`), ...(x.proposals ? [`  rename: ${x.proposals.join(", ")}`] : [])]));
  section("changes by your answers:", plan.settings.changes.map((x) => `${x.repo}: ${x.key} ${show(x.from)} -> ${show(x.to)}`));
  section("settings.yml:", Object.keys(plan.settings.target).length ? JSON.stringify(plan.settings.target, null, 2).split("\n") : []);
  section("profiles:", plan.profiles.map((p) => `${p.name}${p.exists ? " (exists)" : ""}: ${JSON.stringify(p.part)} (${p.repos.join(", ") || "machine"})`));
  section("rules:", Object.entries(plan.rules).map(([repo, r]) => `${repo}: ${Object.keys(r).join(", ")}`));
  section("not copied (profile is not active):", [...plan.dropped.map((d) => `${d.repo}:${d.profile} ${d.key} = ${show(d.value)}`), ...plan.rulesNotCopied.map((r) => `${r.repo}:${r.profile} rules for ${r.roles.join(", ")}`)]);
  section("repo part of a profile:", plan.repoPart.map((r) => `${r.repo}: ${r.note}`));
  section(`checkout ${c.repo}:`, [
    ...(c.rename ? [`rename ${c.rename.from} -> ${c.rename.to}`] : []),
    ...c.removed.map((r) => `remove ${r.key} (now in ${r.file})`),
    ...(c.staleBranches.length ? [`open PRs with the old path: ${c.staleBranches.join(", ")}`] : []),
    ...c.notes,
    "rollout order:",
    ...c.rollout.map((r, i) => `  ${i + 1}. ${r}`),
  ]);
  section("runtime overrides of a repository key (kept):", plan.runtime.map((r) => `${r.repo}: ${r.id} ${r.keys.join(", ")}`));
  section("notes:", plan.notes);
  section("errors:", plan.errors);
  out.push(plan.ready ? "ready" : "not ready: answer each conflict and fix each error");
  return out.join("\n");
}
