// The config v2 commands (04 4.5): profile, config get/explain/check/schema, override, pause/resume, defer/undefer,
// rules, runtime, permissions ls/grant/revoke, migrate. Each takes the store and parsed options and returns
// { out, json?, exit? }; bin/apm-flow.mjs parses the arguments and prints.
import fs from "node:fs";
import YAML from "yaml";
import { joinKey, nodeAt, splitKey, toJsonSchema } from "../../../shared/config-schema.mjs";
import { applyMigration, formatMigration, planMigration } from "./migrate.mjs";
import { badge, checkAll, explain, getIn, resolveConfig, setIn } from "./resolve.mjs";
import { describeEntry } from "./runtime.mjs";
import { parseUntil } from "./store.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const usage = (text) => Object.assign(new Error(text), { usage: true });

// A command-line value as YAML: 3 -> 3, true -> true, [a, b] -> list, anything else a string.
export function parseValue(text) {
  try {
    const v = YAML.parse(String(text));
    return v === null && String(text).trim() !== "null" && String(text).trim() !== "~" ? String(text) : v;
  } catch {
    return String(text);
  }
}

// key -> value for every leaf (lists are leaves).
export function flatten(obj, at = [], out = {}) {
  if (!isObj(obj)) {
    if (at.length) out[joinKey(at)] = obj;
    return out;
  }
  for (const [k, v] of Object.entries(obj)) flatten(v, [...at, k], out);
  if (!Object.keys(obj).length && at.length) out[joinKey(at)] = {};
  return out;
}

const show = (v) => (v === undefined ? "(unset)" : JSON.stringify(v));
const until = (opts, now) => (opts.untilLabel ? { labelled: opts.untilLabel } : parseUntil(opts.for ?? opts.until, now));

// --- config
export function configSources(store, { json = false, primary } = {}) {
  const r = resolveConfig(store, { primary });
  const rows = Object.entries(Object.fromEntries(r.sources)).filter(([, c]) => !c.at(-1).replaced);
  if (json) return { json: { profile: r.profile, revision: r.revision, config: r.config, sources: Object.fromEntries(rows.map(([k, c]) => [k, { ...c.at(-1), value: undefined }])), warnings: r.warnings, errors: r.errors } };
  const width = Math.min(48, Math.max(...rows.map(([k]) => k.length)));
  const lines = [`# profile: ${r.profile ? `${r.profile.name} (${r.profile.chain.join(" -> ")})` : r.legacy ? "none (legacy .github/apm.yml)" : "none"}; revision ${r.revision}`];
  for (const [k, c] of rows) lines.push(`${k.padEnd(width)}  ${show(getIn(r.config, k)).slice(0, 80).padEnd(40)}  ${badge(c.at(-1))}`);
  for (const w of r.warnings) lines.push(`warning: ${w}`);
  for (const e of r.errors) lines.push(`error: ${e}`);
  return { out: lines.join("\n"), exit: r.errors.length ? 1 : 0 };
}

export function configGet(store, key, { json = false, primary } = {}) {
  if (!key) throw usage("config get <key>");
  const r = resolveConfig(store, { primary });
  const value = getIn(r.config, key);
  if (value === undefined && !nodeAt(key)) throw new Error(`${key}: not a config key`);
  if (json) return { json: value ?? null };
  return { out: isObj(value) || Array.isArray(value) ? YAML.stringify(value).trimEnd() : String(value ?? "") };
}

export function configExplain(store, key, { json = false, primary } = {}) {
  if (!key) throw usage("config explain <key>");
  if (!nodeAt(key)) throw new Error(`${key}: not a config key`);
  const r = resolveConfig(store, { primary });
  const e = explain(r, key);
  if (json) return { json: e };
  const line = (s, win) => `  ${win ? "*" : " "} ${(s.layer + (s.profile ? `:${s.profile}` : "")).padEnd(22)} ${s.replaced ? `(replaced by ${s.replaced})` : show(s.value)}${s.file ? `  ${s.file}` : ""}${s.layer === "runtime" ? `  ${s.id} by ${s.by}${s.until ? ` until ${s.until}` : ""}${s.reason ? `: ${s.reason}` : ""}` : ""}`;
  const lines = [`${e.key} = ${show(e.value)}`];
  if (e.chain) e.chain.forEach((s, i) => lines.push(line(s, i === e.chain.length - 1)));
  else if (e.leaves && Object.keys(e.leaves).length)
    for (const [k, chain] of Object.entries(e.leaves)) {
      lines.push(` ${k}`);
      chain.forEach((s, i) => lines.push(line(s, i === chain.length - 1)));
    }
  else lines.push("  (no layer sets it; schema default none)");
  lines.push("(* wins; layers: kit -> repo -> template -> profile|legacy -> runtime)");
  return { out: lines.join("\n") };
}

export function configCheck(store, { json = false, primary, loadErrors = [] } = {}) {
  const all = checkAll(store);
  const r = resolveConfig(store, { primary });
  const errors = [...new Set([...all.errors, ...r.errors, ...loadErrors])];
  const warnings = [...new Set([...all.warnings, ...r.warnings])];
  if (json) return { json: { ok: !errors.length, profile: r.profile, revision: r.revision, errors, warnings }, exit: errors.length ? 1 : 0 };
  const lines = [...errors.map((e) => `error: ${e}`), ...warnings.map((w) => `warning: ${w}`)];
  lines.push(errors.length ? `${errors.length} error(s)` : `config ok${r.profile ? ` (profile ${r.profile.name}, revision ${r.revision})` : ` (revision ${r.revision})`}${warnings.length ? `, ${warnings.length} warning(s)` : ""}`);
  return { out: lines.join("\n"), exit: errors.length ? 1 : 0 };
}

export const configSchema = () => ({ json: toJsonSchema() });

// --- profiles
export function profileList(store, { json = false } = {}) {
  const active = store.active();
  const local = store.localProfiles().map((name) => {
    let ext = null;
    try {
      ext = store.readRef(name).raw.extends ?? null;
    } catch {}
    return { name, kind: "local", active: name === active, extends: ext, file: store.profileFile(name) };
  });
  const repo = store.recommended().map((p) => ({ name: `repo:${p.name}`, kind: "recommended", active: false, file: p.file }));
  if (json) return { json: { active, profiles: [...local, ...repo] } };
  const lines = [];
  if (!local.length) lines.push("no local profiles (the legacy .github/apm.yml is in use; apm-flow migrate or apm-flow profile new <name>)");
  for (const p of local) lines.push(`${p.active ? "*" : " "} ${p.name}${p.extends ? `  (extends ${p.extends})` : ""}`);
  if (active && !local.some((p) => p.active)) lines.push(`! active profile "${active}" does not exist`);
  if (repo.length) lines.push("recommended (from the repository):", ...repo.map((p) => `  ${p.name}`));
  return { out: lines.join("\n") };
}

export function profileShow(store, name, { json = false, primary } = {}) {
  const ref = name || store.active();
  if (!ref) throw new Error("no active profile; name one (apm-flow profile ls)");
  const p = store.readRef(ref);
  if (json) {
    const r = resolveConfig(store, { profile: ref, runtime: false, primary });
    return { json: { name: ref, file: p.file, raw: p.raw, effective: r.config, errors: r.errors, warnings: r.warnings } };
  }
  return { out: `# ${p.file}\n${fs.readFileSync(p.file, "utf8").trimEnd()}` };
}

// Switches the active profile. A name with only a recommended profile behind it gets a local profile extending it first.
export function profileUse(store, name, { by } = {}) {
  if (!name) throw usage("profile use <name>");
  const bare = name.replace(/^repo:/, "");
  const notes = [];
  if (!store.hasProfile(bare)) {
    if (!store.recommendedFile(bare)) throw new Error(`no profile "${bare}" (apm-flow profile ls)`);
    store.writeProfileText(bare, `# Local profile, extends the repository's recommended ${bare}; add your own values below.\nextends: repo:${bare}\n`, { by, event: "profile.new" });
    notes.push(`created local profile ${bare} (extends repo:${bare})`);
  }
  const r = resolveConfig(store, { profile: bare, runtime: false });
  if (r.errors.length) throw new Error(`profile ${bare} is invalid, not switched:\n- ${r.errors.join("\n- ")}`);
  const { from, to } = store.use(bare, by);
  notes.push(from === to ? `profile ${to} is already active` : `active profile: ${to}${from ? ` (was ${from})` : ""}; takes effect at the next command or tick`);
  return { out: notes.join("\n") };
}

export function profileNew(store, name, { from, force = false, by } = {}) {
  if (!name) throw usage("profile new <name> [--from repo:<p>|<local>]");
  let text;
  if (!from) text = `# Local profile ${name}: run policy for this repository on this machine (workflow/spec/config.md).\n{}\n`;
  else if (from.startsWith("repo:")) {
    store.readRef(from);
    text = `# Local profile ${name}, extends the repository's recommended ${from.slice(5)}; add your own values below.\nextends: ${from}\n`;
  } else text = fs.readFileSync(store.readRef(from).file, "utf8");
  const file = store.writeProfileText(name, text, { by, replace: force, event: "profile.new" });
  return { out: `wrote ${file}${store.active() ? "" : `\nactivate it with apm-flow profile use ${name}`}` };
}

export function profileSet(store, name, key, value, { by } = {}) {
  if (!name || !key || value === undefined) throw usage("profile set <name> <key> <value>");
  store.editProfile(name, key, parseValue(value), { by });
  return { out: `profile ${name}: ${key} = ${show(parseValue(value))}` };
}

export function profileUnset(store, name, key, { by } = {}) {
  if (!name || !key) throw usage("profile unset <name> <key>");
  store.editProfile(name, key, undefined, { by });
  return { out: `profile ${name}: ${key} removed` };
}

// Leaf differences between two profiles' effective configs, or between one and the effective config now.
export function profileDiff(store, a, b, { json = false, primary } = {}) {
  if (!a) throw usage("profile diff <a> [<b>]");
  const left = resolveConfig(store, { profile: a, runtime: false, primary });
  const right = b ? resolveConfig(store, { profile: b, runtime: false, primary }) : resolveConfig(store, { primary });
  const fa = flatten(left.config);
  const fb = flatten(right.config);
  const keys = [...new Set([...Object.keys(fa), ...Object.keys(fb)])].sort();
  const diff = keys.filter((k) => JSON.stringify(fa[k]) !== JSON.stringify(fb[k])).map((k) => ({ key: k, a: fa[k], b: fb[k] }));
  const nameB = b || "effective";
  if (json) return { json: { a, b: nameB, diff } };
  if (!diff.length) return { out: `${a} and ${nameB}: no difference` };
  return { out: [`--- ${a}`, `+++ ${nameB}`, ...diff.map((d) => `${d.key}: ${show(d.a)} -> ${show(d.b)}`)].join("\n") };
}

// Values the personal layers decide (template, profile, legacy file, runtime overrides), nested.
function personalValues(resolved, layers = ["template", "profile", "legacy", "runtime"]) {
  const out = {};
  for (const [k, chain] of resolved.sources) {
    const s = chain.at(-1);
    if (!s.replaced && layers.includes(s.layer) && nodeAt(k)?.scope !== "repo") setIn(out, k, getIn(resolved.config, k));
  }
  return out;
}

// Saves what is in effect now (the active profile with its runtime overrides) as a local profile.
export function profileSave(store, name, { force = false, by, primary } = {}) {
  if (!name) throw usage("profile save <name>");
  const r = resolveConfig(store, { primary });
  const values = personalValues(r);
  const header = `# Local profile ${name}, saved by apm-flow profile save from ${r.profile ? `profile ${r.profile.name}` : "the legacy .github/apm.yml"}${store.runtime({ kind: "override" }).length ? " with its runtime overrides" : ""}.\n`;
  const file = store.writeProfileText(name, header + YAML.stringify(values), { by, replace: force, event: "profile.save" });
  return { out: `wrote ${file}` };
}

// A profile flattened (its extends chain resolved) as a recommended-profile file, to propose by PR.
export function profileExport(store, name, { primary } = {}) {
  if (!name) throw usage("profile export <name>");
  const r = resolveConfig(store, { profile: name, runtime: false, primary });
  if (r.errors.length) throw new Error(`profile ${name} is invalid:\n- ${r.errors.join("\n- ")}`);
  const values = personalValues(r, ["template", "profile"]);
  return { out: `# Recommended profile ${name.replace(/^repo:/, "")}: save as .github/apm/profiles/${name.replace(/^repo:/, "")}.yml and propose it by PR.\n${YAML.stringify(values)}`.trimEnd() };
}

// --- runtime entries
export function runtimeList(store, { json = false, kind, all = false } = {}) {
  const entries = store.runtime({ kind, includeExpired: all });
  if (json) return { json: entries };
  return { out: entries.length ? entries.map(describeEntry).join("\n") : `no ${kind ? `${kind} ` : "runtime "}entries` };
}

export function overrideAdd(store, key, value, opts = {}) {
  if (!key || value === undefined) throw usage("override add <key> <value> [--for <dur>|--until <time>] --reason <text>");
  const e = store.addRuntime({ kind: "override", key: joinKey(splitKey(key)), value: parseValue(value), until: until(opts, store.now()), reason: opts.reason, by: opts.by });
  return { out: `override ${e.id}: ${e.key} = ${show(e.value)}${e.until ? ` until ${e.until}` : " (until removed)"}` };
}

export function runtimeRemove(store, id, { kind, by } = {}) {
  if (!id) throw usage(`${kind === "rule" ? "rules rm" : "override rm"} <id>`);
  const removed = store.removeRuntime((e) => e.id === id && (!kind || e.kind === kind), { by });
  if (!removed.length) throw new Error(`no ${kind || "runtime"} entry ${id}`);
  return { out: `removed ${id}` };
}

export function pause(store, { provider, by, reason, ...opts } = {}) {
  const existing = store.runtime({ kind: "pause" }).find((e) => (e.provider || null) === (provider || null));
  if (existing) store.removeRuntime(existing.id, { by, reason: "replaced" });
  const e = store.addRuntime({ kind: "pause", provider: provider || undefined, until: until(opts, store.now()), reason, by });
  return { out: `${provider ? `${provider} paused` : "dispatch paused"} (${e.id})${e.until ? ` until ${e.until}` : " until apm-flow resume"}` };
}

export function resume(store, { provider, all = false, by } = {}) {
  const removed = store.removeRuntime((e) => e.kind === "pause" && (all || (e.provider || null) === (provider || null)), { by, reason: "resumed" });
  return { out: removed.length ? `resumed: ${removed.map((e) => (e.provider ? e.provider : "dispatch")).join(", ")}` : `nothing to resume${provider ? ` for ${provider}` : ""}` };
}

export function defer(store, issue, opts = {}) {
  const n = Number(String(issue ?? "").replace(/^#/, ""));
  if (!Number.isInteger(n) || n < 1) throw usage("defer <issue> --reason <text> [--for <dur>|--until <time>|--until-label <glob>]");
  if (!opts.reason) throw usage("defer: --reason is required, so the pool can say why");
  store.removeRuntime((e) => e.kind === "defer" && e.issue === n, { by: opts.by, reason: "replaced" });
  const e = store.addRuntime({ kind: "defer", issue: n, until: until(opts, store.now()), reason: opts.reason, by: opts.by });
  return { out: describeEntry(e) };
}

export function undefer(store, issue, { by } = {}) {
  const n = Number(String(issue ?? "").replace(/^#/, ""));
  const removed = store.removeRuntime((e) => e.kind === "defer" && e.issue === n, { by, reason: "undeferred" });
  return { out: removed.length ? `#${n} no longer deferred` : `#${n} was not deferred in the runtime layer${n ? " (deferred.txt is separate)" : ""}` };
}

export function ruleAdd(store, text, opts = {}) {
  if (!text) throw usage("rules add <text> [--for <dur>|--until <time>] [--scope <text>]");
  const e = store.addRuntime({ kind: "rule", text, until: until(opts, store.now()), scope: opts.scope, reason: opts.reason, by: opts.by });
  return { out: describeEntry(e) };
}

// --- permission grants
export function grantsList(store, { json = false } = {}) {
  const grants = store.grants();
  if (json) return { json: grants };
  return { out: grants.length ? grants.map((g) => `${g.id}  ${g.role}: ${g.pattern}  (${g.by}, ${g.at}${g.reason ? `: ${g.reason}` : ""})`).join("\n") : "no permission grants" };
}

export function grantAdd(store, { role, pattern, reason, provider, by } = {}) {
  if (!role || !pattern) throw usage("permissions grant --role <role|*> --pattern <command glob> [--reason <text>]");
  const g = store.addGrant({ role, pattern, reason, provider, by });
  return { out: `${g.id}: ${g.role} may run ${g.pattern}, under every profile` };
}

export function grantRevoke(store, id, { by } = {}) {
  if (!id) throw usage("permissions revoke <id>");
  const g = store.revokeGrant(id, { by });
  if (!g) throw new Error(`no grant ${id} (apm-flow permissions ls)`);
  return { out: `revoked ${id} (${g.role}: ${g.pattern})` };
}

// --- migrate
export function migrate(store, { apply = false, force = false, name = "default", json = false, by, primary, stateDir, postMergeBrief } = {}) {
  const plan = planMigration(store, { name, primary, stateDir, postMergeBrief });
  if (!apply) return json ? { json: { applied: false, ...plan } } : { out: formatMigration(plan) };
  const done = applyMigration(store, plan, { by, force });
  return json ? { json: { applied: true, ...plan, done } } : { out: `${formatMigration(plan, { applied: true })}${done.backup ? `\nbackup: ${done.backup}` : ""}` };
}
