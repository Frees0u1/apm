// The effective config with a source per value (04 4.3): kit defaults -> repository config -> recommended profiles
// (through extends) -> the active local profile -> runtime overrides. Mappings merge key by key; lists and values
// replace, unless the schema marks a list additive. Without an active local profile, the legacy personal file
// (.github/apm.yml) takes the profile's place, so a machine that has not migrated works as before.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { coherence, joinKey, kitDefaults, misplacedKeys, nodeAt, splitKey, validateValue } from "../../../shared/config-schema.mjs";
import { parseYamlFile, validateProfile } from "./store.mjs";

export const EXAMPLE_PATH = ".github/apm.example.yml";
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
  if (isObj(prev)) dropBelow(sources, key, src);
  setIn(acc, at, v);
  sources.set(key, [...(sources.get(key) || []), { ...src, value: v }]);
}
// A value replacing a mapping: its leaves' chains end with this layer's replacement.
function dropBelow(sources, key, src) {
  for (const k of [...sources.keys()]) if (k.startsWith(`${key}.`)) sources.set(k, [...sources.get(k), { ...src, value: undefined, replaced: key }]);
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

// The legacy personal file: this checkout's, else the primary checkout's (a linked worktree has no copy).
export function legacyPersonalFile(root, primary) {
  for (const r of [root, primary].filter(Boolean)) {
    const f = path.join(r, CONFIG_PATH);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

// The profile chain for a name, base first: [{kind, name, file, raw}]. Throws on a missing profile or a cycle.
export function profileChain(store, ref) {
  const chain = [];
  const seen = new Set();
  let next = ref;
  while (next) {
    if (seen.has(next)) throw new Error(`profile ${ref}: extends forms a cycle (${[...seen, next].join(" -> ")})`);
    seen.add(next);
    const p = store.readRef(next);
    chain.unshift(p);
    next = typeof p.raw.extends === "string" ? p.raw.extends : null;
  }
  return chain;
}

const withoutExtends = (raw) => {
  const { extends: _e, ...rest } = raw;
  return rest;
};

// Returns { config, sources, layers, profile, legacy, warnings, errors, revision }.
//   includeKit: start from the kit defaults (false gives the old overlay of files only, for loadConfig).
//   profile: resolve this local profile (or repo:<name>) instead of the active one; null for none (repo only).
//   runtime: apply runtime overrides (default true).
export function resolveConfig(store, { includeKit = true, profile, runtime = true, primary = null } = {}) {
  const config = {};
  const sources = new Map();
  const layers = [];
  const warnings = [];
  const errors = [];
  const add = (raw, src) => {
    layers.push(src);
    mergeInto(config, sources, liftPostMerge(config, sources, raw), src);
  };
  if (includeKit) add(kitDefaults(), { layer: "kit" });

  const example = path.join(store.root, EXAMPLE_PATH);
  if (fs.existsSync(example)) add(parseYamlFile(example, EXAMPLE_PATH), { layer: "repo", file: example });

  const active = profile === undefined ? store.active() : profile;
  let profileInfo = null;
  let legacy = null;
  if (active) {
    let chain = [];
    try {
      chain = profileChain(store, active);
    } catch (e) {
      errors.push(e.message);
    }
    for (const p of chain) {
      const label = p.kind === "template" ? `recommended profile ${p.name}` : `profile ${p.name}`;
      const v = validateProfile(p.raw, label);
      errors.push(...v.errors);
      warnings.push(...v.warnings);
      add(withoutExtends(p.raw), { layer: p.kind, profile: p.name, file: p.file });
    }
    profileInfo = { name: active, chain: chain.map((p) => (p.kind === "template" ? `repo:${p.name}` : p.name)) };
    const lf = profile === undefined ? legacyPersonalFile(store.root, primary) : null;
    if (lf) warnings.push(`${CONFIG_PATH} is ignored while profile ${active} is active (apm-flow migrate moved it; delete it when you are sure)`);
  } else if (profile === undefined) {
    const lf = legacyPersonalFile(store.root, primary);
    if (lf) {
      legacy = lf;
      add(parseYamlFile(lf, CONFIG_PATH), { layer: "legacy", file: lf });
    }
  }

  if (runtime) applyOverrides(store, config, { sources, layers, warnings });

  const effective = validateValue(config);
  warnings.push(...effective.warnings.filter((w) => !warnings.some((x) => x.endsWith(w))));
  errors.push(...coherence(config));
  return { config, sources, layers, profile: profileInfo, legacy, warnings: [...new Set(warnings)], errors: [...new Set(errors)], revision: revisionOf(config) };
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
  for (const e of entries) {
    const n = nodeAt(e.key);
    if (!n || n.scope === "repo") {
      warnings.push(`runtime ${e.id}: ${e.key} cannot be overridden; ignored`);
      continue;
    }
    const src = { layer: "runtime", id: e.id, until: e.until ?? null, by: e.by, reason: e.reason ?? "" };
    layers.push(src);
    const wrapped = {};
    setIn(wrapped, e.key, e.value);
    mergeInto(config, sources, liftPostMerge(config, sources, wrapped), src);
  }
  return { config, warnings };
}

// postMerge is a brief's path (a string) or a mapping {brief, pipelines, skip, env, overrides}. When a layer and
// what lies below it use different forms, the string becomes {brief}, so a profile's postMerge.skip keeps the
// repository's brief and a later brief keeps the pipelines. Returns the layer's raw, adjusted (acc is changed in place).
export function liftPostMerge(acc, sources, raw) {
  if (!isObj(raw) || raw.postMerge === undefined) return raw;
  const below = acc.postMerge;
  const top = raw.postMerge;
  if (typeof below === "string" && isObj(top)) {
    acc.postMerge = { brief: below };
    if (sources?.has("postMerge")) {
      sources.set("postMerge.brief", sources.get("postMerge"));
      sources.delete("postMerge");
    }
    return raw;
  }
  if (isObj(below) && typeof top === "string") return { ...raw, postMerge: { brief: top } };
  return raw;
}

// The chain of values for a key, base layer first, the winner last: [{layer, file, profile, value, until, by, ...}].
// A key that is a mapping lists the chains of its leaves.
export function explain(resolved, key) {
  const k = joinKey(splitKey(key));
  const own = resolved.sources.get(k);
  if (own) return { key: k, value: getIn(resolved.config, k), chain: own };
  const leaves = [...resolved.sources.entries()].filter(([x]) => x.startsWith(`${k}.`));
  return { key: k, value: getIn(resolved.config, k), leaves: Object.fromEntries(leaves) };
}

// The winning source of every leaf, as "layer[:profile][ until ...]" badges keyed by dotted path.
export function sourceBadges(resolved) {
  const out = {};
  for (const [k, chain] of resolved.sources) {
    const s = chain.at(-1);
    if (s.replaced) continue;
    out[k] = badge(s);
  }
  return out;
}
export const badge = (s) => (s.layer === "runtime" ? `override${s.until ? ` until ${s.until}` : ""}` : s.layer === "profile" ? `profile:${s.profile}` : s.layer === "template" ? `repo:${s.profile}` : s.layer);

// Checks the layers a maintainer writes, each on its own (for apm-flow config check): every profile, every
// recommended profile, the repository config (run-policy keys there are recommendations, so only types count).
export function checkAll(store) {
  const errors = [];
  const warnings = [];
  const example = path.join(store.root, EXAMPLE_PATH);
  if (fs.existsSync(example)) {
    try {
      const raw = parseYamlFile(example, EXAMPLE_PATH);
      const v = validateValue(raw);
      errors.push(...v.errors.map((e) => `${EXAMPLE_PATH}: ${e}`));
      warnings.push(...v.warnings.map((e) => `${EXAMPLE_PATH}: ${e}`));
    } catch (e) {
      errors.push(e.message);
    }
  }
  for (const p of store.recommended()) {
    try {
      const v = validateProfile(parseYamlFile(p.file), `recommended profile ${p.name}`);
      errors.push(...v.errors);
      warnings.push(...v.warnings);
    } catch (e) {
      errors.push(e.message);
    }
  }
  for (const name of store.localProfiles()) {
    try {
      const r = resolveConfig(store, { profile: name, runtime: false });
      errors.push(...r.errors.map((e) => (e.startsWith("profile") || e.startsWith("recommended") ? e : `profile ${name}: ${e}`)));
    } catch (e) {
      errors.push(e.message);
    }
  }
  const active = store.active();
  if (active && !store.hasProfile(active)) errors.push(`active profile "${active}" does not exist (apm-flow profile use <name>)`);
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

export { misplacedKeys };
