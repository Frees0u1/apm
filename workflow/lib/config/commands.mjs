// The config commands: profile, config get/explain/check/schema, override, pause/resume, defer/undefer,
// rules, runtime, permissions ls/grant/revoke, migrate. Each takes the store and parsed options and returns
// { out, json?, exit? }; bin/apm-flow.mjs parses the arguments and prints.
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { repoAssetBranch } from "../config.mjs";
import { stateDirOf } from "./paths.mjs";
import { guidanceErrors, keysOfHome, joinKey, nodeAt, splitKey, toJsonSchema, validateHomeFile } from "../../../shared/config-schema.mjs";
import { resolveTimeZone } from "../../../shared/time-zone.mjs";
import { firstLine } from "../../../shared/helpers.mjs";
import { oldLocation } from "../../../shared/repo-config.mjs";
import { applyMigration, formatMigration, planMigration } from "./migrate.mjs";
import { makeGh } from "../github.mjs";
import { readRegistry } from "../repos.mjs";
import { repoSlug } from "../state.mjs";
import { applyReady, formatReady, planReady } from "./migrate-ready.mjs";
import { applyCapacity, capacityIsEmpty, formatCapacity, planCapacity } from "./migrate-capacity.mjs";
import { applyDesignReview, designReviewIsEmpty, formatDesignReview, planDesignReview } from "./migrate-design-review.mjs";
import { applyLanguage, formatLanguage, languageIsEmpty, planLanguage } from "./migrate-language.mjs";
import { formatLayout, planLayout } from "./migrate-layout.mjs";
import { applyLayout, formatApplied, formatRefused, hasLayoutWork, layoutWork } from "./migrate-layout-apply.mjs";
import { describeRefresh, refreshRepoBase } from "./repo-base.mjs";
import { badge, checkAll, explainHome, getIn, legacyPersonalFile, resolveConfig, resolveMaintainers, selectedByText, setIn, withResolvedMaintainers } from "./resolve.mjs";
import { allParticipatingProviders } from "../providers.mjs";
import { configKeys, formatKeys } from "./key-levels.mjs";
import { describeEntry } from "./runtime.mjs";
import { parseSettings, selectMachineProfile, selectProfile } from "./settings.mjs";
import { machineProfilesDir } from "./paths.mjs";
import { ConfigStore, parseUntil } from "./store.mjs";
import { isActive, legacyEntries, localCommandBare, prefixErrors } from "./permission-entries.mjs";
import { effectiveRules, ruleLayers } from "../rule-list.mjs";
import { POLICY_ROLES } from "../policy.mjs";

export { selectedByText };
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
  const selection = store.selection();
  const config = withResolvedMaintainers(r.config, store.slug);
  if (json) return { json: { profile: r.profile, selection, revision: r.revision, config, sources: Object.fromEntries(rows.map(([k, c]) => [k, { ...c.at(-1), value: undefined }])), warnings: r.warnings, errors: r.errors } };
  const width = Math.min(48, Math.max(...rows.map(([k]) => k.length)));
  const none = "none (set profiles.default or profiles.repos.<owner/repo> in settings.yml)";
  const lines = [`# profile: ${r.profile ? `${r.profile.name}, selected by ${selectedByText(selection)}` : none}; layout ${selection.layout}; revision ${r.revision}`];
  for (const [k, c] of rows) lines.push(`${k.padEnd(width)}  ${show(getIn(config, k)).slice(0, 80).padEnd(40)}  ${badge(c.at(-1))}`);
  // Grants sit above the kit's and the repository's rules in the broker (Tier 1): listed so they are reviewed like config.
  for (const g of store.grants()) lines.push(`${`grant:${g.id}`.padEnd(width)}  ${`${g.role}: ${g.pattern}`.slice(0, 40).padEnd(40)}  grant (${g.by}${g.until ? `, until ${g.until}` : ""})`);
  for (const w of r.warnings) lines.push(`warning: ${w}`);
  for (const e of r.errors) lines.push(`error: ${e}`);
  return { out: lines.join("\n"), exit: r.errors.length ? 1 : 0 };
}

// `config --keys`: one row for each key, with its level, layer, file and change path (key-levels.mjs). Errors of the
// config are in the result, not an exit code, so a reader still gets the rows.
export function configKeyList(store, { json = false, primary } = {}) {
  const r = configKeys(store, { primary });
  return json ? { json: r } : { out: formatKeys(r) };
}

export function configGet(store, key, { json = false, primary } = {}) {
  if (!key) throw usage("config get <key>");
  // `guidance` reaches agent prompts, so it is read from the recorded default-branch commit even in a linked worktree
  // (a PR branch cannot set its own guidance), and a value that fails its check reads as empty, as on the board.
  if (key === "assetBranch") {
    const branch = repoAssetBranch(store.root, stateDirOf(store.slug, store.env));
    return json ? { json: branch } : { out: branch };
  }
  const guidance = key === "guidance";
  const r = resolveConfig(store, { primary, fromBase: guidance });
  const read = getIn(withResolvedMaintainers(r.config, store.slug), key);
  const value = guidance && guidanceErrors(read ?? "").length ? "" : read;
  if (value === undefined && !nodeAt(key)) throw new Error(`${key}: not a config key`);
  if (json) return { json: value ?? null };
  return { out: isObj(value) || Array.isArray(value) ? YAML.stringify(value).trimEnd() : String(value ?? "") };
}

export function configExplain(store, key, { json = false, primary } = {}) {
  if (!key) throw usage("config explain <key>");
  if (!nodeAt(key)) throw new Error(`${key}: not a config key`);
  const r = resolveConfig(store, { primary });
  const e = explainHome(store, r, key);
  // The head value is what a reader gets; the layer chain below keeps what each layer sets.
  if (key === "maintainers" && Array.isArray(e.value)) e.value = resolveMaintainers(e.value, store.slug);
  if (json) return { json: e };
  const line = (s, win) => `  ${win ? "*" : " "} ${(s.layer === "runtime" ? s.layer : badge(s)).padEnd(22)} ${s.replaced ? `(replaced by ${s.replaced})` : show(s.value)}${s.file ? `  ${s.file}` : ""}${s.layer === "runtime" ? `  ${s.id} by ${s.by}${s.until ? ` until ${s.until}` : ""}${s.reason ? `: ${s.reason}` : ""}` : ""}`;
  const selection = store.selection();
  const lines = [`${e.key} = ${show(e.value)}`, ...(e.warnings ?? []).map(w => `warning: ${w}`)];
  if (e.home) lines.push(...homeLines(e, selection));
  else for (const [k, h] of Object.entries(e.homes ?? {})) lines.push(` ${k}`, ...homeLines(h, selection, "   "));
  if (e.chain) e.chain.forEach((s, i) => lines.push(line(s, i === e.chain.length - 1)));
  else if (e.leaves && Object.keys(e.leaves).length)
    for (const [k, chain] of Object.entries(e.leaves)) {
      lines.push(` ${k}`);
      chain.forEach((s, i) => lines.push(line(s, i === chain.length - 1)));
    }
  else lines.push("  (no layer sets it; schema default none)");
  lines.push("(* wins; layers: kit -> repo -> settings -> settings:<owner/repo> -> profile:<name> -> override)");
  return { out: lines.join("\n") };
}

// The `home:`, `source:` and `override:` lines of one key (P5).
function homeLines({ home, source, override }, selection, pad = "  ") {
  const where = [];
  if (home.layer === "repo") where.push(`${home.file}`);
  else if (home.layer === "settings") where.push(`settings.yml (${home.file})${home.section ? `, section ${home.section}` : ""}${home.read === false ? ", not read in the old layout" : ""}`);
  else where.push(home.file ? `profile ${home.profile} (${home.file}), selected by ${selectedByText(selection)}` : "a machine profile, and none is selected");
  const hostZone = source?.layer === "host-zone";
  const unset = hostZone ? "not set" : "not set: kit default";
  where.push(home.set ? `set to ${show(home.value)}` : unset);
  const lines = [`${pad}home:     ${where.join(", ")}`];
  if (hostZone) lines.push(`${pad}source:   host time zone (host-zone)`);
  else if (source) lines.push(`${pad}source:   ${source.layer}${source.file ? ` (${source.file})` : ""}, not the home of this key`);
  lines.push(`${pad}override: ${override ? `${override.id} = ${show(override.value)}${override.until ? ` until ${override.until}` : ""}, by ${override.by}${override.reason ? `: "${override.reason}"` : ""}` : "none"}`);
  return lines;
}

// load: the caller's full config load; a failure of it is one more error.
export function configCheck(store, { json = false, primary, load } = {}) {
  const loadErrors = [];
  try {
    load?.();
  } catch (e) {
    loadErrors.push(e.message);
  }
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
  if (store.layout() === "legacy") throw new Error(oldLocation(store.activeFile));
  const { name: active } = store.selection();
  const dir = machineProfilesDir(store.env);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const names = files.filter((f) => f.endsWith(".yml")).map((f) => f.slice(0, -4)).sort();
  const settings = parseSettings(store.env).raw;
  const users = [...store.repositories().values()].filter((t) => t.layout() === "machine");
  const local = names.map((name) => ({
    name, kind: "local", active: name === active, file: store.machineProfileFile(name),
    default: settings.profiles?.default === name, repos: users.filter((t) => selectProfile(settings, t.slug)?.name === name).map((t) => t.slug).sort(),
  }));
  const templates = store.templates().map((p) => ({ name: `repo:${p.name}`, kind: "template", active: false, file: p.file }));
  if (json) return { json: { active, profiles: [...local, ...templates] } };
  const lines = [];
  if (!local.length) lines.push(`no machine profiles (apm-flow migrate imports .github/apm.yml; or apm-flow profile new <name> [--from repo:<template>])`);
  for (const p of local) lines.push(`${p.active ? "*" : " "} ${p.name}${p.default ? " (default)" : ""}${p.repos?.length ? `: ${p.repos.join(", ")}` : ""}`);
  if (active && !local.some((p) => p.active)) lines.push(`! active profile "${active}" does not exist`);
  if (templates.length) lines.push("templates (built into the kit; profile new <name> --from <template> copies one):", ...templates.map((p) => `  ${p.name}`));
  return { out: lines.join("\n") };
}

export function profileShow(store, name, { json = false, primary } = {}) {
  const ref = name || store.selection().name;
  if (!ref) throw new Error("no active profile; name one (apm-flow profile ls)");
  const p = store.readRef(ref);
  if (json) {
    const r = resolveConfig(store, { profile: ref, runtime: false, primary });
    return { json: { name: ref, file: p.file, raw: p.raw, effective: r.config, errors: r.errors, warnings: r.warnings } };
  }
  return { out: `# ${p.file}\n${fs.readFileSync(p.file, "utf8").trimEnd()}` };
}

// `apm-flow profile <sub> [args]`: routes a subcommand to its function.
export function profileCommand(store, sub, [a, b, c] = [], { json, force, from, changes, drain, yes, by, primary, pinned, repo, clear } = {}) {
  if (store.layout() === "legacy" && !repo) throw new Error(oldLocation(store.activeFile));
  switch (sub) {
    case "ls":
    case "list":
      return profileList(store, { json });
    case "show":
      return profileShow(store, a, { json, primary });
    case "use":
      if (b !== undefined) throw usage("profile use <name> [--repo <owner/repo>] [--drain]");
      return profileUse(store, a, { by, drain, pinned, repo, clear });
    case "drain":
      return profileDrain(store, a, { by, yes });
    case "drop-provider":
      return profileDropProvider(store, a, b, { by });
    case "new":
      return profileNew(store, a, { from, force, by });
    case "set":
      return profileSet(store, a, b, c, { by });
    case "unset":
      return profileUnset(store, a, b, { by });
    case "edit":
      return profileEdit(store, a, changes, { by });
    case "diff":
      return profileDiff(store, a, b, { json, primary });
    case "save":
      return profileSave(store, a, { force, by, primary });
    case "export":
      return profileExport(store, a, { primary });
    default:
      throw usage("ls|show|use|drain|drop-provider|new|set|unset|edit|diff|save|export");
  }
}

// Switches the active profile (a local one; a template is copied first with profile new --from). Only the new
// profile's providers are enabled: pinned work (a bound implementer, a suspended run) on a provider it drops waits.
// With drain, each dropped provider gets a drain entry instead, so it finishes its remaining work and takes no new work.
// pinned(providers) (read-only, injected by the CLI) returns [{ issue, provider }]: the issues whose implementer is
// pinned to one of the dropped providers. They are named with the commands that move them or let them finish.
export function profileUse(store, name, { by, drain = false, pinned = null, repo, clear = false } = {}) {
  if (clear ? !repo || name !== undefined : !name) throw usage("profile use <name> [--repo <owner/repo>] [--drain] or profile use --repo <owner/repo> --clear");
  const targets = store.repositories();
  const target = repo === undefined ? store : targets.get(repo);
  if (!target || (repo !== undefined && !/^[^/\s]+\/[^/\s]+$/.test(repo))) throw new Error(`--repo: expected a registered owner/repo, got ${repo}`);
  if (target.layout() === "legacy") throw new Error(oldLocation(target.activeFile));
  if (name && (name.startsWith("repo:") || !fs.existsSync(target.machineProfileFile(name)))) {
    const bare = name.replace(/^repo:/, "");
    const hint = target.templateFile(bare) ? `; copy the template first: apm-flow profile new ${bare} --from repo:${bare}` : " (apm-flow profile ls)";
    throw new Error(`no machine profile "${bare}"${hint}`);
  }
  const switches = [];
  function prepare(t, from, to) {
    const r = resolveConfig(t, { profile: to, runtime: false });
    if (to && r.errors.length) throw new Error(`${t.slug}: profile ${to} is invalid, not switched:\n- ${r.errors.join("\n- ")}`);
    if (from !== to) switches.push({ store: t, from, to, before: from ? providersOf(t, from) : [], after: to ? allParticipatingProviders(r.config) : [] });
  }
  let ownSelection = null;
  selectMachineProfile(store.env, repo, clear ? null : name, (raw, old) => {
    const own = selectProfile(raw, store.slug);
    if (!repo && store.layout() === "machine" && own?.selectedBy === `profiles.repos.${store.slug}`) ownSelection = own.name;
    if (name && !repo) {
      const errors = validateHomeFile(store.readRef(name).raw, { home: "profile", label: store.machineProfileFile(name) }).errors;
      if (errors.length) throw new Error(errors.join("\n"));
    }
    for (const t of repo ? [target] : targets.values()) {
      if (t.layout() !== "machine") continue;
      const from = selectProfile(old, t.slug)?.name ?? null;
      const to = selectProfile(raw, t.slug)?.name ?? null;
      if (repo || from !== to) prepare(t, from, to);
    }
    return [];
  });
  const lines = [repo ? `${repo}: ${clear ? "removed selection" : name}` : `default profile: ${name}`];
  if (ownSelection) lines.push(`${store.slug} keeps its own selection ${ownSelection} and does not change; to switch it: apm-flow profile use ${name} --repo ${store.slug}`);
  const errors = [];
  for (const change of switches) {
    const { store: t, from, to } = change;
    t.event("profile.use", { profile: to, from, by });
    try {
      lines.push(finishSwitch(change, { by, drain, pinned, current: store }));
    } catch (e) {
      errors.push(`${t.slug}: ${e.message}`);
    }
  }
  if (errors.length) throw new Error([...lines, ...errors].join("\n"));
  return { out: lines.join("\n") };
}

// The commands that finish a switch act on the repository of the current checkout. For another repository, a line
// names its checkout, so the maintainer does not drain or hand off the wrong repository.
function finishSwitch({ store, from, to, before, after }, { by, drain, pinned, current = store }) {
  const dropped = before.filter((p) => !after.includes(p));
  const run = (command) => (store.slug === current.slug ? command : `in the checkout of ${store.slug}: ${command}`);
  const lines = [`active profile: ${to ?? "none"}${from ? ` (was ${from})` : ""}; takes effect at the next command or tick`];
  // A provider the new profile uses again needs no drain entry.
  store.removeRuntime((e) => e.kind === "drain" && after.includes(e.provider), { by, reason: `profile ${to} uses it` });
  if (dropped.length && drain) {
    for (const provider of dropped) store.addRuntime({ kind: "drain", provider, reason: `profile switched from ${from} to ${to}`, by }, { replace: (x) => x.kind === "drain" && x.provider === provider });
    lines.push(`${dropped.join(", ")} finish${dropped.length === 1 ? "es" : ""} the remaining work and take${dropped.length === 1 ? "s" : ""} no new work (${run("apm-flow runtime rm <id>")} stops it)`);
  } else if (dropped.length) lines.push(`${dropped.join(", ")} turned off: its remaining work waits until a profile uses it again (${run("apm-flow profile drain <provider>")} lets it finish)`);
  if (dropped.length && pinned) {
    const rows = pinned(dropped, store) ?? [];
    for (const provider of dropped) {
      const issues = rows.filter((x) => x.provider === provider).map((x) => `#${x.issue}`);
      if (!issues.length) continue;
      const finish = drain ? "" : `; ${run(`apm-flow profile drain ${provider} --yes`)} lets it finish them`;
      lines.push(`${provider}: ${issues.join(", ")} stay pinned to it (${run(`apm-flow engine handoff --from ${provider}`)} moves them${finish})`);
    }
  }
  return lines.map((line) => `${store.slug}: ${line}`).join("\n");
}

// The base providers a profile uses for any role.
const providersOf = (store, name) => {
  try {
    return allParticipatingProviders(resolveConfig(store, { profile: name, runtime: false }).config);
  } catch {
    return [];
  }
};

// Lets a provider outside the active profile finish its remaining work (bound implementers' turns and suspended runs
// pinned to it); it never takes new work. Two steps: without yes it only says what it would do.
export function profileDrain(store, provider, { by, yes = false } = {}) {
  if (!provider) throw usage("profile drain <provider> [--yes]");
  const base = provider.split(":")[0];
  const active = store.selection().name;
  if (active && providersOf(store, active).includes(base)) return { out: `${base} is in the active profile ${active}: it already runs` };
  const effect = `${base} only finishes its remaining work (bound implementers and suspended runs pinned to it); it takes no new work`;
  if (!yes) return { out: `${effect}.\nRun again with --yes to confirm.` };
  const e = store.addRuntime({ kind: "drain", provider: base, reason: "the maintainer lets it finish", by }, { replace: (x) => x.kind === "drain" && x.provider === base });
  return { out: `${e.id}: ${effect} (apm-flow runtime rm ${e.id} stops it)` };
}

// Removes a provider from a profile everywhere it is named (dispatch.provider, dispatch.providers, dispatch.roles.*,
// review.providers) in one validated write. A model suffix matches by base name (agy matches agy:gemini). The
// providers.<name> and quota.providers.<name> blocks stay, so the restore command is one profile edit.
export function profileDropProvider(store, provider, name, { by } = {}) {
  if (!provider) throw usage("profile drop-provider <provider> [<profile>]");
  const target = name || store.selection().name;
  if (!target) throw new Error("no active profile; name one (apm-flow profile ls)");
  if (target.startsWith("repo:") || !(store.layout() === "machine" ? fs.existsSync(store.machineProfileFile(target)) : store.hasProfile(target))) throw new Error(`no local profile "${target.replace(/^repo:/, "")}" (apm-flow profile ls)`);
  const base = (t) => String(t).split(":")[0];
  const drop = base(provider);
  const keep = (t) => typeof t !== "string" || base(t) !== drop;
  const cfg = resolveConfig(store, { profile: target, runtime: false }).config;
  const d = cfg.dispatch || {};
  const next = {};
  if (Array.isArray(d.providers) && d.providers.some((t) => !keep(t))) next["dispatch.providers"] = d.providers.filter(keep);
  if (isObj(d.roles))
    for (const [role, v] of Object.entries(d.roles)) {
      if (Array.isArray(v)) {
        if (!v.some((t) => !keep(t))) continue;
        const rest = v.filter(keep);
        next[`dispatch.roles.${role}`] = rest.length ? rest : null;
      } else if (!keep(v)) next[`dispatch.roles.${role}`] = null;
    }
  if (Array.isArray(cfg.review?.providers) && cfg.review.providers.some((t) => !keep(t))) next["review.providers"] = cfg.review.providers.filter(keep);
  if (typeof d.provider === "string" && !keep(d.provider)) {
    const remaining = (next["dispatch.providers"] ?? d.providers ?? []).filter((t) => typeof t === "string");
    if (!remaining.length && !(Array.isArray(d.providers) && d.providers.length))
      throw new Error(`dispatch.provider is ${drop} and profile ${target} has no dispatch.providers; not dropped (set dispatch.provider to another provider first: apm-flow profile set ${target} dispatch.provider <provider>)`);
    if (!remaining.length) throw new Error(`${drop} is the only provider left in profile ${target}; not dropped (add another with apm-flow profile set ${target} dispatch.providers '[<provider>]' first)`);
    next["dispatch.provider"] = base(remaining[0]);
  } else if ("dispatch.providers" in next && !next["dispatch.providers"].length) throw new Error(`${drop} is the only provider left in profile ${target}; not dropped`);
  if (!Object.keys(next).length) return { out: `profile ${target}: ${drop} is not used; nothing to do` };
  // The values the profile layer itself holds now (null for a key it does not set), to restore them.
  const own = store.readRef(target).raw;
  // A key removed from the profile that the profile does not set comes from the repository config: no profile write changes it.
  const inherited = Object.keys(next).filter((k) => next[k] === null && getIn(own, k) === undefined);
  if (inherited.length) throw new Error(`${inherited.join(", ")}: set by the repository config, not by profile ${target}, so ${drop} cannot be dropped from a profile; change it in the repository config by PR; not dropped`);
  const restore = Object.fromEntries(Object.keys(next).map((k) => [k, getIn(own, k) ?? null]));
  editNamed(store, target, next, by);
  const lines = Object.entries(next).map(([k, v]) => `profile ${target}: ${k} ${v === null ? "removed" : `= ${show(v)}`}`);
  lines.push(`restore: apm-flow profile edit ${target} --changes '${JSON.stringify(restore)}'`);
  return { out: lines.join("\n") };
}

// A new local profile: empty, or a copy of a template (repo:<name>) or of another local profile. A copy is made once;
// later changes to the template do not flow into it (profile diff <name> repo:<template> shows them).
export function profileNew(store, name, { from, force = false, by } = {}) {
  if (!name) throw usage("profile new <name> [--from repo:<template>|<local>]");
  let text = `# Local profile ${name}: run policy for this repository on this machine (workflow/spec/config.md).\n{}\n`;
  // The old keys of the source: a copy adds none, so the write does not refuse them.
  const fromTemplate = from?.startsWith("repo:");
  if (from) {
    const src = store.readRef(from);
    text = fromTemplate ? YAML.stringify(profileValues(src.raw)) : fs.readFileSync(src.file, "utf8");
  }
  // The kit templates carry no quota and no providers.<name>.tiers. A provider with no built-in tiers (codex) then passes
  // the tier names (standard, deep, light) on as literal model ids until the tiers are set, so the output says where.
  const file = store.writeMachineProfile(name, text, { by, replace: force, event: "profile.new" });
  const note = fromTemplate ? "\nnote: the template holds no quota and no providers.<name>.tiers: they are machine settings. Set them with apm-flow settings set <key> <value>, for example providers.codex.tiers. Until then a provider with no built-in tiers (codex) gets the tier names as model ids." : "";
  return { out: `wrote ${file}${note}` };
}

function editNamed(store, name, changes, by) {
  return store.editMachineProfile(name, changes, { by });
}

export function profileSet(store, name, key, value, { by } = {}) {
  if (!name || !key || value === undefined) throw usage("profile set <name> <key> <value>");
  editNamed(store, name, { [key]: parseValue(value) }, by);
  return { out: `profile ${name}: ${key} = ${show(parseValue(value))}` };
}

// Several keys of a local profile in one write: changes is a JSON object, key -> value (null removes the key).
export function profileEdit(store, name, changesText, { by } = {}) {
  if (!name || !changesText) throw usage("profile edit <name> --changes '{\"key\": value, \"other\": null}'");
  let changes;
  try {
    changes = JSON.parse(changesText);
  } catch (e) {
    throw new Error(`--changes: not JSON (${e.message})`);
  }
  if (!isObj(changes)) throw new Error("--changes: a JSON object of key -> value (null removes the key)");
  editNamed(store, name, changes, by);
  return { out: Object.entries(changes).map(([k, v]) => `profile ${name}: ${k} ${v === null ? "removed" : `= ${show(v)}`}`).join("\n") };
}

export function profileUnset(store, name, key, { by } = {}) {
  if (!name || !key) throw usage("profile unset <name> <key>");
  editNamed(store, name, { [key]: null }, by);
  return { out: `profile ${name}: ${key} removed` };
}

// `apm-flow settings <sub> [args]`: the machine settings in settings.yml (P1, P4). get prints what the file holds, not the
// effective value (config get does that). A write is validated, locked and atomic (editSettings of the store).
export function settingsCommand(store, sub, [key, value] = [], { json = false, repo, changes, by } = {}) {
  switch (sub) {
    case "get":
      return settingsGet(store, key, { json, repo });
    case "set":
      if (!key || value === undefined) throw usage("settings set <key> <value> [--repo <owner/repo>]");
      return settingsWrite(store, { [key]: parseValue(value) }, { repo, by });
    case "unset":
      if (!key) throw usage("settings unset <key> [--repo <owner/repo>]");
      return settingsWrite(store, { [key]: null }, { repo, by });
    case "edit": {
      if (!changes) throw usage("settings edit --changes '{\"key\": value, \"other\": null}' [--repo <owner/repo>]");
      let parsed;
      try {
        parsed = JSON.parse(changes);
      } catch (e) {
        throw new Error(`--changes: not JSON (${e.message})`);
      }
      if (!isObj(parsed)) throw new Error("--changes: a JSON object of key -> value (null removes the key)");
      return settingsWrite(store, parsed, { repo, by });
    }
    default:
      throw usage("get|set|unset|edit");
  }
}

function settingsGet(store, key, { json, repo }) {
  const { raw, file, error } = parseSettings(store.env);
  if (error) throw new Error(error);
  let scope = raw ?? {};
  if (repo) scope = isObj(scope.repos?.[repo]) ? scope.repos[repo] : {};
  const value = key ? getIn(scope, key) : scope;
  if (key && value === undefined && !nodeAt(key)) throw new Error(`${key}: not a config key`);
  if (json) return { json: value ?? null };
  if (value === undefined || (!key && !Object.keys(scope).length)) return { out: `(nothing in ${file}${repo ? ` for ${repo}` : ""})` };
  return { out: isObj(value) || Array.isArray(value) ? YAML.stringify(value).trimEnd() : String(value ?? "") };
}

function settingsWrite(store, changes, { repo, by }) {
  const { file, written } = store.editSettings(changes, { repo, by });
  const lines = Object.entries(changes).map(([k, v]) => `${repo ? `repos.${repo}.` : ""}${k} ${v === null ? "removed" : `= ${show(v)}`}`);
  lines.push(`${written ? "wrote" : "unchanged"} ${file}`);
  const zone = changes["report.timeZone"] ?? changes.report?.timeZone;
  const warning = resolveTimeZone(zone).warning;
  if (warning) lines.push(`warning: ${warning}`);
  return { out: lines.join("\n") };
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

// Values the personal layers decide (the profile, runtime overrides), nested.
function personalValues(resolved, layers = ["profile", "runtime"]) {
  const out = {};
  for (const [k, chain] of resolved.sources) {
    const s = chain.at(-1);
    if (!s.replaced && layers.includes(s.layer) && nodeAt(k)?.scope !== "repo") setIn(out, k, getIn(resolved.config, k));
  }
  return out;
}

// Saves what is in effect now (the active profile with its runtime overrides) as a local profile.
function profileValues(raw) {
  const out = {};
  for (const key of keysOfHome(raw, "profile")) setIn(out, key, getIn(raw, key));
  return out;
}

export function profileSave(store, name, { force = false, by, primary } = {}) {
  if (!name) throw usage("profile save <name>");
  const r = resolveConfig(store, { primary });
  const values = personalValues(r);
  const file = store.writeMachineProfile(name, YAML.stringify(profileValues(values)), { by, replace: force, event: "profile.save" });
  return { out: `wrote ${file}` };
}

// A profile's run-policy values as a template file, to propose by PR.
export function profileExport(store, name, { primary } = {}) {
  if (!name) throw usage("profile export <name>");
  const r = resolveConfig(store, { profile: name, runtime: false, primary });
  if (r.errors.length) throw new Error(`profile ${name} is invalid:\n- ${r.errors.join("\n- ")}`);
  const values = personalValues(r, ["profile"]);
  return { out: `# Save in ${machineProfilesDir(store.env)}/<name>.yml\n${YAML.stringify(profileValues(values))}`.trimEnd() };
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

export function runtimeExtend(store, id, opts = {}) {
  if (!id || !(opts.for || opts.until)) throw usage("runtime extend <id> --for <dur>|--until <time>");
  const e = store.extendRuntime(id, parseUntil(opts.for ?? opts.until, store.now()), { by: opts.by });
  return { out: describeEntry(e) };
}

export function pause(store, { provider, by, reason, now = false, noNew = false, autoResumeOnQuota = true, quotaTargets = [], quotaArmed = false, ...opts } = {}) {
  if (now && noNew) throw usage("pause --now and --no-new cannot both be set");
  if (now && provider) throw usage("pause --now stops the repository engine and cannot be combined with --provider");
  if (noNew && provider) throw usage("pause --no-new applies to the repository engine and cannot be combined with --provider");
  if (now && (opts.for || opts.until)) throw usage("pause --now cannot be combined with --for or --until; resume explicitly so stopped runs are reviewed");
  const same = (e) => e.kind === "pause" && (e.provider || null) === (provider || null);
  const prevStopped = !provider
    ? store.runtime({ kind: "pause" }).filter(same).flatMap((e) => (Array.isArray(e.stopped) ? e.stopped : []))
    : [];
  const targets = [...new Set((quotaTargets || []).filter(Boolean))];
  const armed = Boolean(quotaArmed || targets.length > 0);
  const fields = {
    kind: "pause",
    provider: provider || undefined,
    until: until(opts, store.now()),
    reason,
    by,
    autoResumeOnQuota: Boolean(autoResumeOnQuota),
    ...(armed ? { quotaArmed: true, quotaTargets: targets } : {}),
  };
  if (!provider) {
    fields.drain = !now && !noNew;
    if (now) fields.hard = true;
    if (noNew) fields.noNew = true;
    if (now || prevStopped.length) fields.stopped = prevStopped;
  }
  const e = store.addRuntime(fields, { replace: same });
  let label = "dispatch paused";
  if (provider) label = `${provider} paused`;
  else if (now) label = "dispatch stopped (hard off)";
  else if (noNew) label = "dispatch paused (no new work)";
  const mode = noNew ? " (finishing in-flight)" : " (draining)";
  const tail = !provider && !now ? mode : "";
  return { entry: e, out: `${label} (${e.id})${e.until ? ` until ${e.until}` : " until apm-flow resume"}${tail}` };
}

// A dispatch-wide resume (no provider) first moves the recorded base of the repository config to the default branch's
// tip: after a rename, the PR with the new example file has merged by now. `refresh` is the caller's recorder (the CLI
// passes the primary checkout); a failed fetch only adds a warning line.
export function resume(store, { provider, all = false, by, refresh = null } = {}) {
  const base = !provider && refresh ? describeRefresh(refresh()) : null;
  const removed = store.removeRuntime((e) => e.kind === "pause" && (all || (e.provider || null) === (provider || null)), { by, reason: "resumed" });
  const out = removed.length ? `resumed: ${removed.map((e) => (e.provider ? e.provider : "dispatch")).join(", ")}` : `nothing to resume${provider ? ` for ${provider}` : ""}`;
  return { removed, out: base ? `${out}\n${base}` : out };
}

export function defer(store, issue, opts = {}) {
  const n = Number(String(issue ?? "").replace(/^#/, ""));
  if (!Number.isInteger(n) || n < 1) throw usage("defer <issue> --reason <text> [--for <dur>|--until <time>|--until-label <glob>]");
  if (!opts.reason) throw usage("defer: --reason is required, so the pool can say why");
  const e = store.addRuntime({ kind: "defer", issue: n, until: until(opts, store.now()), reason: opts.reason, by: opts.by }, { replace: (x) => x.kind === "defer" && x.issue === n });
  return { out: describeEntry(e) };
}

export function undefer(store, issue, { by } = {}) {
  const n = Number(String(issue ?? "").replace(/^#/, ""));
  const removed = store.removeRuntime((e) => e.kind === "defer" && e.issue === n, { by, reason: "undeferred" });
  return { out: removed.length ? `#${n} no longer deferred` : `#${n} was not deferred` };
}

// A hold keeps the engine from starting work on an issue or PR (issues and PRs share one number sequence on GitHub).
export function hold(store, number, opts = {}) {
  const n = Number(String(number ?? "").replace(/^#/, ""));
  if (!Number.isInteger(n) || n < 1) throw usage("hold <issue|pr> --reason <text> [--for <dur>|--until <time>]");
  if (!opts.reason) throw usage("hold: --reason is required, so status can say why");
  // A pause is its own hold entry (work.mjs) and stays; a plain hold on the same number sits beside it.
  const e = store.addRuntime({ kind: "hold", issue: n, until: until(opts, store.now()), reason: opts.reason, by: opts.by }, { replace: (x) => x.kind === "hold" && !x.paused && (x.issue === n || x.pr === n) });
  return { out: describeEntry(e) };
}

export function unhold(store, number, { by } = {}) {
  const n = Number(String(number ?? "").replace(/^#/, ""));
  if (!Number.isInteger(n) || n < 1) throw usage("hold release <issue|pr>");
  // A pause is lifted by `work resume`, which also restarts the work; releasing it here would leave the binding paused.
  const removed = store.removeRuntime((e) => e.kind === "hold" && !e.paused && (e.issue === n || e.pr === n), { by, reason: "released" });
  if (!removed.length && store.runtime({ kind: "hold" }).some((e) => e.paused && (e.issue === n || e.pr === n))) throw usage(`#${n} is paused: use work resume ${n}`);
  return { out: removed.length ? `#${n} no longer held` : `#${n} was not held` };
}

export function ruleAdd(store, text, opts = {}) {
  if (!text) throw usage("rules add <text> [--for <dur>|--until <time>] [--scope <text>]");
  const e = store.addRuntime({ kind: "rule", text, until: until(opts, store.now()), scope: opts.scope, reason: opts.reason, by: opts.by });
  return { out: describeEntry(e) };
}

// A timed entry that tells the broker to approve what would wait for the maintainer, for one run or every run of a role.
// Tier 0 invariants and explicit deny rules still hold, and the provider stays in its own mode (never native full-access,
// which would stop it asking Paseo, and so the broker, at all).
export function unattendedAllow(store, opts = {}) {
  if (!opts.run === !opts.role) throw usage("runtime allow --run <id> | --role <role> --for <dur>|--until <time> --reason <text>");
  if (!(opts.for || opts.until)) throw usage("runtime allow: --for or --until is required; unattended-allow always expires");
  if (!opts.reason) throw usage("runtime allow: --reason is required");
  const e = store.addRuntime({ kind: "unattended-allow", ...(opts.run ? { run: opts.run } : { role: opts.role }), until: until(opts, store.now()), reason: opts.reason, by: opts.by });
  return { out: describeEntry(e) };
}

// `config --view --json`: what the board's config view needs from one process (the sources, the profiles, the grants).
// With `config` (the resolved config) it also carries the permission panel's data: the effective rule list of every
// role and the user entries, so the CLI read has the whole Permissions group. An older reader ignores both keys. The
// board's `config-view` worker op passes no `config` and reads the permission lists apart (`permission-view`).
export function configView(store, { primary, config } = {}) {
  const json = { sources: configSources(store, { json: true, primary }).json, profiles: profileCommand(store, "ls", [], { json: true, primary }).json, grants: grantsList(store, { json: true }).json };
  if (config) Object.assign(json, permissionPanel(store, config));
  return { json };
}

// { permissionRules: [{ role, policy, entries }], permissionEntries: [entry] }. A repository file that cannot be read
// leaves the panel out (the grants list stays), as legacyWarning does.
export function permissionPanel(store, config) {
  try {
    const shared = { config, layers: ruleLayers(store), grants: store.localPermissions(), unattended: store.runtime({ kind: "unattended-allow" }), files: { grants: store.permissionsFile, runtime: store.runtimeFile } };
    const entries = entryList(store, { json: true }).json;
    // The board links matching entries to Edit and Remove. Machine profile rules only support inspection.
    const permissionEntries = store.layout() === "machine" ? entries.filter((e) => !e.source.startsWith("profile:")) : entries;
    return { permissionRules: POLICY_ROLES.map((role) => effectiveRules({ ...shared, role })), permissionEntries };
  } catch {
    return {};
  }
}

// --- permission grants
export function grantsList(store, { json = false } = {}) {
  const grants = store.grants();
  if (json) return { json: grants };
  return { out: grants.length ? grants.map(describeGrant).join("\n") : "no permission grants" };
}

// One warning for the old formats (a grant, a rule with no id), or undefined. It goes to stderr and no file changes. A
// repository file that cannot be read gives no warning: the old commands worked without reading it.
export function legacyWarning(store) {
  let old;
  try {
    old = legacyEntries(store.permissionEntries({ includeExpired: true }));
  } catch {
    return undefined;
  }
  const grants = old.filter((e) => e.source === "grants").length;
  const rules = old.length - grants;
  if (!old.length) return undefined;
  const parts = [grants ? `${grants} grant(s) in permissions.yml` : "", rules ? `${rules} rule(s) with no id` : ""].filter(Boolean);
  const how = [grants ? "run `apm-flow migrate --apply` to move the grants to allow entries" : "", rules ? "give each rule an `id:` in its file" : ""].filter(Boolean).join(", and ");
  return `warning: old permission formats in use: ${parts.join(" and ")}. They keep working and no file was changed. To migrate: ${how}. Add new ask and deny entries with \`apm-flow permissions entry add\`.`;
}

// --- permission entries (permissions entry add|list|edit|remove)
const entryUsage = {
  add: "permissions entry add --role <role|*> --match <pattern> --decision allow|ask|deny [--scope local|repo] [--for <dur>|--until <time>] [--reason <text>] [--provider <name>] [--json]",
  list: "permissions entry list [--all] [--json]",
  edit: "permissions entry edit <id> [--match <pattern>] [--decision allow|ask|deny] [--for <dur>|--until <time>|--no-until] [--reason <text>|--no-reason] [--json]",
  remove: "permissions entry remove <id> [--json]",
};
export const ENTRY_ACTIONS = Object.keys(entryUsage);

// One line: id, decision, role, match, where it lives, until when, why and who.
export function describeEntryLine(e, now = Date.now()) {
  const where = e.scope === "repo" ? `repo${e.source === "repo" ? "" : ` (${e.source})`}` : `local (${e.source})`;
  const expired = e.until && !isActive(e, now) ? " [expired]" : "";
  return `${e.id}  ${e.decision}  ${e.role}: ${e.match}  [${where}]${e.until ? ` until ${e.until}${expired}` : ""}${e.reason ? `  "${e.reason}"` : ""}${e.by ? `  (${e.by})` : ""}`;
}
const entryJson = ({ locator, ...rest }) => rest;

export function entryList(store, { all = false, json = false } = {}) {
  const list = store.permissionEntries({ includeExpired: all });
  const prefixed = list.filter((e) => e.grammar === "glob" && localCommandBare(e.match)).map((e) => `warning: ${e.id} matches no command: drop the \`command \` prefix of ${JSON.stringify(e.match)} (use ${JSON.stringify(localCommandBare(e.match))}). Fix it with \`apm-flow permissions entry edit ${e.id} --match <glob>\`.`);
  const warn = [legacyWarning(store), ...prefixed].filter(Boolean).join("\n") || undefined;
  if (json) return { json: list.map(entryJson), warn };
  const now = store.now();
  return { out: list.length ? list.map((e) => describeEntryLine(e, now)).join("\n") : "no permission entries", warn };
}

export function entryAdd(store, { role, match, decision, scope = "local", reason, provider, by, for: forDur, until: untilTime, json = false } = {}) {
  if (!role || !match || !decision) throw usage(entryUsage.add);
  const e = store.addPermissionEntry({ role, match, decision, scope, until: parseUntil(forDur ?? untilTime, store.now()) ?? undefined, reason, provider, by });
  return { ...(json ? { json: entryJson(e) } : { out: `added ${describeEntryLine(e, store.now())}` }), warn: legacyWarning(store) };
}

// --role and --scope are read only so the store can refuse them with its own message: an entry keeps its role and scope.
export function entryEdit(store, id, { role, scope, match, decision, for: forDur, until: untilTime, noUntil = false, reason, noReason = false, by, json = false } = {}) {
  if (!id) throw usage(entryUsage.edit);
  if ((forDur ?? untilTime) !== undefined && noUntil) throw usage("permissions entry edit: --no-until cannot go with --for or --until");
  if (reason !== undefined && noReason) throw usage("permissions entry edit: --no-reason cannot go with --reason");
  const given = { role, scope, match, decision, reason, until: (forDur ?? untilTime) === undefined ? undefined : parseUntil(forDur ?? untilTime, store.now()) };
  const changes = Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined));
  if (noUntil) changes.until = null;
  if (noReason) changes.reason = null;
  const e = store.editPermissionEntry(id, changes, { by });
  return { ...(json ? { json: entryJson(e) } : { out: `edited ${describeEntryLine(e, store.now())}` }), warn: legacyWarning(store) };
}

export function entryRemove(store, id, { by, json = false } = {}) {
  if (!id) throw usage(entryUsage.remove);
  const e = store.removePermissionEntry(id, { by });
  return { ...(json ? { json: entryJson(e) } : { out: `removed ${e.id} (${e.decision} ${e.role}: ${e.match})` }), warn: legacyWarning(store) };
}

// One line: id, role, pattern, then who, when, until when and why.
export const describeGrant = (g) => `${g.id}  ${g.role}: ${g.pattern}  (${g.by}, ${g.at}${g.until ? `, until ${g.until}` : ""}${g.reason ? `: ${g.reason}` : ""})`;

export function grantAdd(store, { role, pattern, reason, provider, by, for: forDur, until: untilTime } = {}) {
  if (!role || !pattern) throw usage("permissions grant --role <role|*> --pattern <command glob> [--for <dur>|--until <time>] [--reason <text>]");
  const refused = prefixErrors({ match: pattern, scope: "local" });
  if (refused.length) throw new Error(`not granted:\n- ${refused.join("\n- ")}`);
  const g = store.addGrant({ role, pattern, reason, provider, by, until: parseUntil(forDur ?? untilTime, store.now()) ?? undefined });
  return { out: `${g.id}: ${g.role} may run ${g.pattern}, under every profile of this repository${g.until ? ` until ${g.until}` : ""}` };
}

export function grantRevoke(store, id, { by } = {}) {
  if (!id) throw usage("permissions revoke <id>");
  const g = store.revokeGrant(id, { by });
  if (!g) throw new Error(`no grant ${id} (apm-flow permissions ls)`);
  return { out: `revoked ${id} (${g.role}: ${g.pattern})` };
}

// --- migrate
const NO_LAYOUT_WORK = "layout: nothing to do";
// The v1 import keeps a copy of .github/apm.yml in backup/ of the repository folder (migrate.mjs).
const v1Imported = (store) => fs.existsSync(path.join(store.dir, "backup")) && fs.readdirSync(path.join(store.dir, "backup")).some((f) => f.startsWith("apm.yml."));
// The permission step: grants of permissions.yml to allow entries. Both modes warn about the older versions.
export const GRANT_MIGRATION_WARNING = "warning: apm-flow before 0.7.4 reads only `grants` and ignores `entries`, so it loses the moved allows. Update every machine that reads this permissions.yml first.";
function planPermissions(store) {
  try {
    return { repo: store.slug, ...store.migrateGrants(), errors: [] };
  } catch (e) {
    return { repo: store.slug, items: [], skipped: [], errors: [firstLine(e)] };
  }
}
const permissionsIsEmpty = (p) => !p.items.length && !p.skipped.length && !p.errors.length;
function formatPermissions(p, { applied = false } = {}) {
  if (permissionsIsEmpty(p)) return "";
  const moves = p.items.filter((i) => i.action === "move").length;
  const merges = p.items.length - moves;
  const lines = p.items.map((i) => `  ${i.grant.id ?? "(no id)"}  ${i.action === "move" ? `${applied ? "moved" : "moves"} to entry ${i.id}` : `${applied ? "removed" : "removes"} (same as entry ${i.id})`}  ${i.grant.role}: ${i.grant.pattern}`);
  const head = `${p.repo}: permission grants: ${p.items.length} ${applied ? "migrated" : "to migrate"} (${moves} to allow entries, ${merges} already entries)`;
  return [p.items.length || p.skipped.length ? head : null, ...lines, ...p.skipped.map((s) => `  ${s.id}  skipped: ${s.reason}`), ...p.errors.map((e) => `  ${p.repo}: ${e}`), p.items.length ? GRANT_MIGRATION_WARNING : null].filter(Boolean).join("\n");
}
// The answers of the step `layout` from the flags: --pick <key>=<source|kit>, --per-repo <key>, --rename <owner/repo>:<name>=<new>,
// --default <name>. Only the syntax is checked here; planLayout checks each answer against the plan.
// A flag that gives one value more than once, or the same key twice, is refused: the later value would win without a message.
export function parseLayoutAnswers({ pick = [], perRepo = [], rename = [], default: given } = {}) {
  const defaults = [].concat(given ?? []);
  if (defaults.length > 1) throw usage("--default: use it only once");
  const [def] = defaults;
  const answers = { pick: {}, perRepo: [...perRepo], rename: [] };
  for (const p of pick) {
    const at = String(p).indexOf("=");
    if (at < 1 || at === String(p).length - 1) throw usage(`--pick ${p}: use --pick <key>=<source|kit>`);
    const key = p.slice(0, at);
    if (key in answers.pick) throw usage(`--pick ${key}: give one source for each key`);
    answers.pick[key] = p.slice(at + 1);
  }
  for (const r of rename) {
    const m = /^([^/\s:]+\/[^/\s:]+):([^=\s]+)=(\S+)$/.exec(String(r));
    if (!m) throw usage(`--rename ${r}: use --rename <owner/repo>:<name>=<new name>`);
    answers.rename.push({ repo: m[1], name: m[2], to: m[3] });
  }
  if (def !== undefined && !def) throw usage("--default: a profile name is needed");
  if (def !== undefined) answers.default = def;
  return answers;
}
const githubFor = (dir) => (repoSlug(dir).startsWith("local/") ? null : makeGh(dir));
const storeOf = (r) => new ConfigStore({ root: r.path, slug: r.slug });
// Two independent parts. The v1 import (profile, runtime, runs) runs unless a profile is active and no v1 file exists:
// it would otherwise replace the maintainer's active profile with an empty one. The state rename (see migrate-ready.mjs)
// runs for this repository, or for every registered one with all. It never loads the config, which is an error until
// the rename is done. `ghFor(root)` and `repos` come from the caller (the CLI or a test).
export function migrate(store, { apply = false, force = false, name = "default", json = false, by, primary, stateDir, all = false, explicit = false, ghFor = githubFor, repos = null, storeFor = storeOf, answers = {}, stage, layout: withLayout = true } = {}) {
  // The v1 import runs when no profile is active, or when asked for with --name or --force: with a profile active it
  // would change the active run policy.
  // A repository of the new layout that selects a profile (settings.yml, also by profiles.default) has no active file. It
  // imports a v1 file only when it has one that no earlier import backed up: a second checkout of a machine that was converted
  // already has a selection, and its v1 values still need the import.
  const wantV1 = (!store.active() && (!store.selection().name || (Boolean(legacyPersonalFile(store.root, primary)) && !v1Imported(store)))) || explicit;
  const layoutGh = () => ghFor(primary || store.root);
  const targets = all ? (repos ?? readRegistry().repos.filter((r) => githubFor(r.path))).map((r) => ({ store: storeFor(r), root: r.path })) : [{ store, root: primary || store.root }]; // the primary checkout: a linked worktree's git dir is writable by its agent
  const ready = targets.map((t) => {
    const ctx = { store: t.store, stateDir: t.store.stateDir, gh: ghFor(t.root) };
    try {
      return { ctx, root: t.root, plan: planReady(ctx) };
    } catch (e) {
      return { ctx, root: t.root, plan: { repo: t.store.slug, label: null, items: [], markers: [], state: [], config: [], version: null, notes: [], blockers: [firstLine(e)] } };
    }
  });
  // The implementer cap key (migrate-capacity.mjs): config files and runtime overrides, no pause or lease needed.
  const capacity = ready.map((r, i) => planCapacity(targets[i].store, { gh: r.ctx.gh }));
  // The language key (migrate-language.mjs): the example file only.
  const language = ready.map((r, i) => planLanguage(targets[i].store, { gh: r.ctx.gh }));
  // The PendingDesign -> DesignReview rename (migrate-design-review.mjs): the label on GitHub and the config files.
  const designReview = ready.map((r, i) => {
    try {
      return planDesignReview({ store: targets[i].store, gh: r.ctx.gh });
    } catch (e) {
      return { repo: targets[i].store.slug, rename: false, items: [], config: [], notes: [], blockers: [firstLine(e)] };
    }
  });
  // The grants of permissions.yml (store.migrateGrants): a dry run reads the file and writes nothing.
  const permissions = targets.map((t) => planPermissions(t.store));
  if (!apply) {
    const v1 = wantV1 ? planMigration(store, { name, primary, stateDir }) : null;
    // The config of this checkout still names the old state until the rename ran, so the v1 check cannot pass yet.
    if (v1 && (ready.some((r) => r.plan.config.some((c) => c.kind === "example")) || capacity.some((c) => c.files.some((f) => f.kind === "example")) || language.some((l) => l.files.length))) {
      v1.blockers = [];
      v1.notes.push("the v1 import checks the config after the other migration steps");
    }
    // The layout step: a plan from the files as they are now. It writes nothing.
    let layout = null;
    let layoutError = null;
    let layoutText = "";
    try {
      if (withLayout) {
        layout = planLayout(store, { answers, gh: layoutGh() });
        layoutText = hasLayoutWork(layoutWork(store, layout)) ? formatLayout(layout) : NO_LAYOUT_WORK;
      }
    } catch (e) {
      layoutError = firstLine(e);
      layoutText = `layout: ${layoutError}`;
    }
    const out = [v1 ? formatMigration(v1) : null, ...ready.map((r) => formatReady(r.plan)), ...capacity.map((c) => formatCapacity(c)), ...language.map((l) => formatLanguage(l)), ...designReview.map((d) => formatDesignReview(d)), ...permissions.map((p) => formatPermissions(p)), layoutText].filter(Boolean).join("\n");
    return json ? { json: { applied: false, ...(v1 ?? {}), ready: ready.map((r) => r.plan), capacity, language, designReview, permissions, layout, ...(layoutError ? { layoutError } : {}), ...(permissions.some((p) => p.items.length) ? { warnings: [GRANT_MIGRATION_WARNING] } : {}) } } : { out };
  }
  // The state rename first: the v1 import checks the config, which is invalid until the rename ran, and one failure
  // never stops the other.
  const lines = [];
  const failed = [];
  const results = [];
  // The cap key first, so the config checks of the other steps see the new key.
  const capacityDone = [];
  targets.forEach((t, i) => {
    if (capacityIsEmpty(capacity[i])) return;
    failed.push(...capacity[i].errors.map((e) => `${capacity[i].repo}: ${e}`));
    try {
      capacityDone.push({ repo: capacity[i].repo, ...applyCapacity(t.store, { by }) });
      lines.push(formatCapacity(capacity[i], { applied: true }));
    } catch (e) {
      failed.push(String(e.message));
    }
  });
  const languageDone = [];
  targets.forEach((t, i) => {
    if (languageIsEmpty(language[i])) return;
    failed.push(...language[i].errors.map((e) => `${language[i].repo}: ${e}`));
    try {
      if (language[i].files.length) languageDone.push({ repo: language[i].repo, ...applyLanguage(t.store) });
      lines.push(formatLanguage(language[i], { applied: true }));
    } catch (e) {
      failed.push(String(e.message));
    }
  });
  const designReviewDone = [];
  targets.forEach((t, i) => {
    if (designReviewIsEmpty(designReview[i]) && !designReview[i].blockers.length) return;
    if (designReview[i].blockers.length) {
      failed.push(`${designReview[i].repo}: ${designReview[i].blockers.join("; ")}`);
      return;
    }
    try {
      designReviewDone.push({ repo: designReview[i].repo, ...applyDesignReview(designReview[i], { store: t.store, gh: ready[i].ctx.gh, by }) });
      lines.push(formatDesignReview(designReview[i], { applied: true }));
    } catch (e) {
      failed.push(`${designReview[i].repo}: ${firstLine(e)}`);
    }
  });
  const permissionsDone = [];
  targets.forEach((t, i) => {
    if (permissionsIsEmpty(permissions[i])) return;
    if (permissions[i].errors.length) {
      failed.push(`${permissions[i].repo}: permission grants: ${permissions[i].errors[0]}`);
      return;
    }
    try {
      const done = { repo: permissions[i].repo, ...t.store.migrateGrants({ apply: true, by }), errors: [] };
      permissionsDone.push(done);
      lines.push(formatPermissions(done, { applied: true }));
    } catch (e) {
      failed.push(`${permissions[i].repo}: permission grants: ${firstLine(e)}`);
    }
  });
  for (const r of ready) {
    if (r.plan.blockers.length) {
      failed.push(`${r.plan.repo}: ${r.plan.blockers.join("; ")}`);
      continue;
    }
    try {
      results.push({ repo: r.plan.repo, ...applyReady(r.plan, { ...r.ctx, by }) });
      lines.push(formatReady(r.plan, { applied: true }));
      // The primary checkout reads the repository config from the recorded default-branch commit: move it to the tip.
      lines.push(`${r.plan.repo}: ${describeRefresh(refreshRepoBase(r.root, r.ctx.stateDir, { gh: r.ctx.gh }))}`);
    } catch (e) {
      failed.push(String(e.message));
    }
  }
  let done = null;
  let v1 = null;
  if (wantV1) {
    try {
      v1 = planMigration(store, { name, primary, stateDir });
      done = applyMigration(store, v1, { by, force, stateDir });
      lines.push(`${formatMigration(v1, { applied: true })}${done.backup ? `\nbackup: ${done.backup}` : ""}`);
    } catch (e) {
      failed.push(`v1 import: ${e.message}`);
    }
  }
  // The layout step last, so it sees the result of every step above. An open conflict or an error refuses it, with no write.
  let layoutDone = null;
  try {
    if (withLayout) layoutDone = applyLayout(store, { answers, gh: layoutGh(), by, stage });
    if (layoutDone?.status === "refused") failed.push(formatRefused(layoutDone.plan));
    else if (layoutDone) lines.push(layoutDone.status === "nothing" ? NO_LAYOUT_WORK : formatApplied(layoutDone));
  } catch (e) {
    failed.push(`layout: ${e.message}`);
  }
  if (failed.length && !all) throw new Error(failed.join("\n"));
  for (const x of failed) lines.push(`failed: ${x}`);
  if (!failed.length) lines.push("Next: apm-flow doctor, restart the agent sessions (they hold the old skills), then apm-flow resume (in each repository you paused).");
  else lines.push(`${failed.length} repository step(s) failed: fix the cause and run again; do not resume dispatch yet.`);
  const exit = failed.length ? 1 : 0;
  return json ? { json: { applied: true, ...(v1 ?? {}), done, ready: results, capacity: capacityDone, language: languageDone, designReview: designReviewDone, permissions: permissionsDone, layout: layoutDone && layoutDone.status !== "refused" ? { status: layoutDone.status, ...(layoutDone.status === "applied" ? { backup: layoutDone.backup, written: layoutDone.written, switched: layoutDone.switched, moved: layoutDone.moved, preferences: layoutDone.preferences, renamed: layoutDone.renamed } : {}) } : null, ...(permissionsDone.some((p) => p.items.length) ? { warnings: [GRANT_MIGRATION_WARNING] } : {}), failed }, exit } : { out: lines.join("\n"), exit };
}
