import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { ignore } from "../../shared/ignore.mjs";
import { atomicWrite } from "./atomic-write.mjs";
import { DISPATCH_ROLES, EFFORT_LEVELS, MODEL_ROLES, PERMISSION_MODES, STATES, VERDICT_LABELS } from "./protocol.mjs";
import { gitCommonDir, repoRoot as factsRepoRoot } from "./git-facts.mjs";
import { repoSlug, statePath } from "./state.mjs";
import { DEFAULT_DOMAINS } from "./review.mjs";
import { DEFAULT_ASSET_BRANCH, assetBranchErrors, applyRenamedKeys, DEFAULT_CRITICAL_PATHS, DEFAULT_DOC_PATHS, guidanceErrors, KNOWN_PROVIDERS, kitDefaults, SCHEMA } from "../../shared/config-schema.mjs";
import { safeRelPath } from "../../shared/safe-rel-path.mjs";
import { DUPLICATE_TITLE_MODES } from "../../shared/intake.mjs";
import { staleStateErrors } from "../../shared/state-rename.mjs";
import { canonicalConfigStates } from "../../shared/state-alias.mjs";
import { firstLine } from "../../shared/helpers.mjs";
import { DEFAULT_TRUSTED_DOMAINS } from "../../shared/trusted-domains.mjs";
import { oldLocation, pickRepoConfig } from "../../shared/repo-config.mjs";
import { resolveTimeZone } from "../../shared/time-zone.mjs";
import { baseInvalid, repoLayer, resolveConfig, resolveMaintainers } from "./config/resolve.mjs";
import { machineProfilesDir, settingsPath } from "./config/paths.mjs";
import { readRepoBase } from "./config/repo-base.mjs";
import { selfReviewSkill } from "./skill-names.mjs";
import { ConfigStore } from "./config/store.mjs";
import { upgradeProfiles } from "./config/upgrade.mjs";

export const KIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The repository config (workflow/spec/config.md): committed, shared by everyone and read by CI and the board. Each
// maintainer's run policy lives in a local profile outside the checkout (config/store.mjs).
export const EXAMPLE_PATH = ".github/apm.example.yml";
// The v1 personal file: only apm-flow migrate reads it.
export const CONFIG_PATH = ".github/apm.yml";
export const SCHEDULE_JOBS = ["report", "audit"];
// Providers the kit dropped, with the message naming their replacement; a custom provider with its own command under the same name still works.
const RETIRED_PROVIDERS = { gemini: "Gemini CLI was removed (replaced by Antigravity); use agy or agy:gemini" };
const BUILTIN_POOLS = { agy: ["gemini", "claude-gpt"] };
// Groups the kit interprets (rules in workflow/spec/labels.md); `area` and `custom` belong to the repository.
export const KIT_GROUPS = ["state", "priority", "size", "mode", "source", "verdict"];
export const GROUPS = [...KIT_GROUPS, "area", "custom"];
const keyOf = (name) => (name.includes(":") ? name.slice(0, name.indexOf(":")).toLowerCase() : null);

// A repository label whose `Key:` is a key the kit's groups use, e.g. custom `Priority:High` next to group priority.
export function keyConflicts(labels) {
  const kitKeys = new Map(labels.filter((l) => KIT_GROUPS.includes(l?.group) && keyOf(l.name || "")).map((l) => [keyOf(l.name), l.group]));
  return labels
    .filter((l) => ["area", "custom"].includes(l?.group) && kitKeys.has(keyOf(l.name || "")))
    .map((l) => `label ${l.name} (group ${l.group}) uses the key of group ${kitKeys.get(keyOf(l.name))}: put it in group ${kitKeys.get(keyOf(l.name))}, or rename its key`);
}

const DEFAULTS = {
  maintainers: [],
  identity: "human",
  appSlug: "",
  agentPrefix: true,
  handoverPreflight: true,
  skillPreflight: true,
  promptLayoutExperiment: false,
  handoverRulesExperiment: false,
  // Repository guidance for agents (workflow/spec/config.md, "Delivery of `guidance`").
  guidance: "",
  assetBranch: DEFAULT_ASSET_BRANCH,
  branchPrefix: "agent/issue-",
  worktreeDir: ".worktrees",
  worktreeSeeds: [],
  dependsPattern: "Depends on #(\\d+)",
  issueTypes: [],
  // New requests filed from the board (docs/design.md section 6): start state, drafting guidance, and duplicate title handling.
  intake: { state: "Triage", guidance: "", duplicateTitle: "warn" },
  // The language of GitHub text and repository documents that agents and the board write (docs/configuration.md).
  submit: { language: "en" },
  nativeStatus: false,
  commands: { test: "", setup: "", deploy: "" },
  checks: {},
  verification: [],
  designSkills: { primary: "", secondary: [] },
  docSkills: {},
  docPaths: DEFAULT_DOC_PATHS,
  selfReview: kitDefaults(SCHEMA.fields.selfReview),
  schedule: { jobs: [], intervalMinutes: 10, reloadStalledPlugin: true },
  review: { providers: [], maxReviewers: 2, domains: DEFAULT_DOMAINS, criticalPaths: DEFAULT_CRITICAL_PATHS },
  coreContracts: { paths: [], tests: [] },
  approveCommand: "/approve",
  report: { language: "en" },
  verifierMemory: ".github/apm/verifier-memory.md",
  board: { unblockTo: "Ready", verdictPattern: "verdict|review", blockedTemplate: "" },
  dispatch: { provider: "claude", providers: [], roles: {}, permissionMode: "accept-edits", maxOpenIssues: null, capacity: { implementer: 5 }, backlog: { enabled: true, quotaPercent: 70, maxPerRun: null, exclude: [] }, nonBlocking: { enabled: false, waitMinutes: 15 } },
  balancer: { enabled: false, loadWeight: 10, unknownHeadroom: 50 },
  quota: { enabled: false, pausePercent: 90, startWorkPercent: null, weeklyAskPercent: 98, providers: {} },
  // apm-flow stats: model id -> USD per million tokens, over the built-in Claude list (workflow/lib/stats.mjs).
  stats: { prices: {} },
  providers: {},
  notify: [],
  notifications: { events: {}, quietHours: null, mergeWindow: "30m", rateLimit: null },
  labels: [],
  // The engine replaces its supervisor agent at these limits; 0 turns one off (shared/config-schema.mjs holds the docs).
  supervisor: { rotateAfterBriefs: 20, rotateAfterHours: 12, delivery: { maxDeliveries: 3, windowMinutes: 60 } },
};

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const insideRepo = (p) => Boolean(p) && !path.isAbsolute(p) && !p.split(/[\\/]/).includes("..");
const strList = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");

// The personal file over the example: mappings merge key by key, anything else (a list, a value) replaces.
export function overlay(base, top) {
  if (!isObj(base) || !isObj(top)) return top === undefined ? base : top;
  const out = { ...base };
  for (const [k, v] of Object.entries(top)) out[k] = overlay(base[k], v);
  return out;
}

// One file's YAML as a mapping; an empty file is {}. Throws with the file's name.
export function readYaml(text, name) {
  let raw;
  try {
    raw = YAML.parse(text) ?? {};
  } catch (e) {
    throw new Error(`${name}: not valid YAML: ${firstLine(e)}`);
  }
  if (!isObj(raw)) throw new Error(`${name}: the file must be a mapping`);
  return raw;
}

// Returns { config, errors, warnings }: defaults filled in, every problem listed (not just the first). A renamed key
// (RENAMED_KEYS) is a warning and its value is used under the new name.
export function parseConfig(text) {
  let raw;
  try {
    raw = readYaml(text, "config");
  } catch (e) {
    return { config: null, errors: [e.message.replace(/^config: /, "")], warnings: [] };
  }
  return validateConfig(raw);
}

// loadConfig resolves the layers without the kit layer, so the kit trust list is added here: kit list first, then the
// configured entries, no duplicates. Running it twice gives the same list. A value of another type is left for the schema check.
function withKitTrustedDomains(permissions) {
  if (permissions !== undefined && !isObj(permissions)) return permissions;
  const own = permissions?.trustedDomains;
  if (own !== undefined && !strList(own)) return permissions;
  return { ...permissions, trustedDomains: [...new Set([...DEFAULT_TRUSTED_DOMAINS, ...(own || [])])] };
}

export function validateConfig(input) {
  const { raw, warnings } = applyRenamedKeys(input);
  const c ={ ...DEFAULTS, ...raw };
  for (const k of ["commands", "dispatch", "quota", "schedule", "review", "coreContracts", "board", "report", "designSkills", "docSkills", "selfReview", "intake", "submit", "stats", "balancer", "supervisor"]) c[k] = { ...DEFAULTS[k], ...(isObj(raw[k]) ? raw[k] : {}) };
  if (raw.engine === undefined || isObj(raw.engine)) {
    c.engine = { ...kitDefaults(SCHEMA.fields.engine), ...raw.engine };
  }
  // A state the kit renamed (shared/state-alias.mjs) is read under its new name, with a warning that names the migration.
  const states = canonicalConfigStates({ labels: c.labels, unblockTo: c.board.unblockTo });
  if (states.warnings.length) {
    warnings.push(...states.warnings);
    c.labels = states.labels;
    c.board = { ...c.board, unblockTo: states.unblockTo };
  }
  const zone = resolveTimeZone(c.report.timeZone);
  c.report.timeZone = zone.timeZone;
  if (zone.warning) warnings.push(zone.warning);
  c.supervisor.delivery = { ...DEFAULTS.supervisor.delivery, ...(isObj(raw.supervisor?.delivery) ? raw.supervisor.delivery : {}) };
  c.dispatch.backlog = { ...DEFAULTS.dispatch.backlog, ...(isObj(raw.dispatch?.backlog) ? raw.dispatch.backlog : {}) };
  c.dispatch.nonBlocking = { ...DEFAULTS.dispatch.nonBlocking, ...(isObj(raw.dispatch?.nonBlocking) ? raw.dispatch.nonBlocking : {}) };
  c.dispatch.roles = isObj(raw.dispatch?.roles) ? { ...raw.dispatch.roles } : {};
  c.dispatch.capacity = { ...DEFAULTS.dispatch.capacity, ...(isObj(raw.dispatch?.capacity) ? raw.dispatch.capacity : {}) };
  c.quota.providers = isObj(raw.quota?.providers) ? { ...raw.quota.providers } : {};
  c.permissions = withKitTrustedDomains(raw.permissions);
  const errors = [];
  const targets = providerTargets(c);
  for (const check of SECTION_CHECKS) check(c, raw, errors, targets);
  return { config: c, errors, warnings };
}

// A provider target is "name" or "name:pool"; it is known when the kit or providers.<name> defines it.
function providerTargets(c) {
  const knownTarget = (t) => {
    if (typeof t !== "string" || !t) return false;
    const i = t.indexOf(":");
    const p = i < 0 ? t : t.slice(0, i);
    const pool = i < 0 ? null : t.slice(i + 1);
    const baseOk = KNOWN_PROVIDERS.includes(p) || Boolean(c.providers?.[p]);
    if (!baseOk) return false;
    if (pool === null) return true;
    return Boolean(pool) && ((BUILTIN_POOLS[p] || []).includes(pool) || Boolean(c.providers?.[p]?.pools?.[pool]));
  };
  // A retired provider name gets one clear error instead of "needs providers.<name>".
  const targetError = (t, generic) => {
    const p = typeof t === "string" ? t.split(":")[0] : "";
    return RETIRED_PROVIDERS[p] && !Array.isArray(c.providers?.[p]?.command) ? `${p}: ${RETIRED_PROVIDERS[p]}` : generic;
  };
  return { knownTarget, targetError };
}

// Each section pushes its problems onto `errors`; the order is the order of the messages.
const SECTION_CHECKS = [
  checkScalars,
  checkProviders,
  checkDispatchLimits,
  checkQuota,
  checkScheduleAndMode,
  checkDispatchTargets,
  checkReview,
  checkCoreContracts,
  checkStats,
  checkReportAndMemory,
  checkSkills,
  checkBoardAndIntake,
  checkLabels,
];

function checkScalars(c, raw, errors) {
  if (!strList(c.maintainers) || !c.maintainers.length) errors.push("maintainers: list at least one GitHub login");
  if (typeof c.handoverPreflight !== "boolean") errors.push("handoverPreflight: use true or false");
  if (typeof c.skillPreflight !== "boolean") errors.push("skillPreflight: use true or false");
  // Only an explicit true is an error: the default true follows handoverPreflight, so handoverPreflight: false alone turns it off.
  else if (raw.skillPreflight === true && c.handoverPreflight !== true) errors.push("skillPreflight: has no effect without handoverPreflight: true");
  else c.skillPreflight = c.skillPreflight && c.handoverPreflight === true;
  if (typeof c.promptLayoutExperiment !== "boolean") errors.push("promptLayoutExperiment: use true or false");
  if (typeof c.handoverRulesExperiment !== "boolean") errors.push("handoverRulesExperiment: use true or false");
  if (!["human", "app"].includes(c.identity)) errors.push("identity: use human or app");
  if (c.identity === "app" && (typeof c.appSlug !== "string" || !/^[a-z0-9][a-z0-9-]*$/i.test(c.appSlug))) errors.push("appSlug: the GitHub App's slug (its bot login is <appSlug>[bot]), required with identity: app");
  errors.push(...assetBranchErrors(c.assetBranch));
  if (typeof c.branchPrefix !== "string" || !c.branchPrefix) errors.push("branchPrefix: required");
  try {
    if (!/\(/.test(c.dependsPattern)) throw new Error();
    new RegExp(c.dependsPattern);
  } catch {
    errors.push("dependsPattern: a regular expression with one group capturing the issue number");
  }
  if (!strList(c.issueTypes)) errors.push("issueTypes: a list of type names");
  if (!strList(c.notify)) errors.push("notify: a command as a list of strings");
}

function checkProviders(c, raw, errors) {
  if (!isObj(c.providers)) errors.push("providers: a mapping of provider name to overrides");
  else {
    const strMap = (v) => v == null || (isObj(v) && Object.values(v).every((x) => typeof x === "string"));
    const strOrListMap = (v) => v == null || (isObj(v) && Object.values(v).every((x) => typeof x === "string" || (Array.isArray(x) && x.length > 0 && x.every((y) => typeof y === "string" && y))));
    const checkProviderBlock = (prefix, pv) => {
      if (!isObj(pv)) return;
      const tiers = isObj(pv.tiers) ? pv.tiers : {};
      if (!strMap(pv.tiers) || Object.values(tiers).some((x) => !x)) errors.push(`${prefix}.tiers: tier names to model ids, e.g. {light: haiku, standard: sonnet, deep: opus}`);
      else for (const [t, x] of Object.entries(tiers).filter(([, x]) => Object.hasOwn(tiers, x))) errors.push(`${prefix}.tiers.${t}: "${x}" is another tier; a tier names a model id`);
      if (!strOrListMap(pv.models)) errors.push(`${prefix}.models: labels to a tier, model id, or non-empty list of them`);
      if (!strOrListMap(pv.roles)) errors.push(`${prefix}.roles: roles to a tier, model id, or non-empty list of them`);
      else for (const r of Object.keys(pv.roles || {}).filter((r) => !MODEL_ROLES.includes(r))) errors.push(`${prefix}.roles: "${r}" is not one of ${MODEL_ROLES.join(", ")}`);
      if (!strMap(pv.efforts)) errors.push(`${prefix}.efforts: keys to an effort level (${EFFORT_LEVELS.join(", ")})`);
      else for (const [ek, ev] of Object.entries(pv.efforts || {})) if (!EFFORT_LEVELS.includes(ev)) errors.push(`${prefix}.efforts.${ek}: "${ev}" is not one of ${EFFORT_LEVELS.join(", ")}`);
    };
    for (const [name, pv] of Object.entries(c.providers)) {
      if (!isObj(pv)) continue;
      if (RETIRED_PROVIDERS[name] && !Array.isArray(pv.command)) errors.push(`providers.${name}: ${RETIRED_PROVIDERS[name]}`);
      checkProviderBlock(`providers.${name}`, pv);
      checkPools(name, pv, checkProviderBlock, errors);
    }
  }
}

function checkPools(name, pv, checkProviderBlock, errors) {
  if (pv.pools === undefined || pv.pools === null) return;
  if (!isObj(pv.pools)) {
    errors.push(`providers.${name}.pools: a mapping of pool name to {quotaGroup, tiers, models, roles, efforts}`);
    return;
  }
  for (const [poolName, poolCfg] of Object.entries(pv.pools)) checkProviderBlock(`providers.${name}.pools.${poolName}`, poolCfg);
}

function checkDispatchLimits(c, raw, errors) {
  const cap = c.dispatch.capacity;
  if (!isObj(cap) || Object.values(cap).some((n) => !Number.isInteger(n) || n < 0)) errors.push("dispatch.capacity: a mapping of role to a whole number of at least 0");
  const open = c.dispatch.maxOpenIssues;
  if (open != null && (!Number.isInteger(open) || open < 1)) errors.push("dispatch.maxOpenIssues: a whole number of at least 1, or null for twice the implementer cap");
  checkBacklog(c, errors);
  checkNonBlocking(c, errors);
}

function checkBacklog(c, errors) {
  const b = c.dispatch.backlog;
  if (typeof b.enabled !== "boolean") errors.push("dispatch.backlog.enabled: true or false");
  if (typeof b.quotaPercent !== "number" || b.quotaPercent <= 0 || b.quotaPercent > 100) errors.push("dispatch.backlog.quotaPercent: 1 to 100");
  if (b.maxPerRun !== null && (!Number.isInteger(b.maxPerRun) || b.maxPerRun < 1)) errors.push("dispatch.backlog.maxPerRun: a whole number of at least 1, or null for the cap");
  if (!strList(b.exclude)) errors.push("dispatch.backlog.exclude: a list of label names");
  else if (Array.isArray(c.labels)) for (const x of b.exclude.filter((x) => !c.labels.some((l) => l?.name === x))) errors.push(`dispatch.backlog.exclude: "${x}" is not in labels; list the repository's own labels there with group custom or area`);
}

function checkNonBlocking(c, errors) {
  const nb = c.dispatch.nonBlocking;
  if (typeof nb.enabled !== "boolean") errors.push("dispatch.nonBlocking.enabled: true or false");
  if (!Number.isInteger(nb.waitMinutes) || nb.waitMinutes < 1 || nb.waitMinutes > 300) errors.push("dispatch.nonBlocking.waitMinutes: a whole number from 1 to 300");
}

function checkQuota(c, raw, errors, { knownTarget, targetError }) {
  if (typeof c.quota.pausePercent !== "number" || c.quota.pausePercent <= 0 || c.quota.pausePercent > 100) errors.push("quota.pausePercent: 1 to 100");
  const startWorkPercent = c.quota.startWorkPercent;
  if (startWorkPercent !== null && (!Number.isFinite(startWorkPercent) || startWorkPercent < 1 || startWorkPercent > 100)) errors.push("quota.startWorkPercent: 1 to 100, or null to use the general threshold");
  if (typeof c.quota.weeklyAskPercent !== "number" || c.quota.weeklyAskPercent <= 0 || c.quota.weeklyAskPercent > 100) errors.push("quota.weeklyAskPercent: 1 to 100");
  checkQuotaProviders(c, raw, errors, { knownTarget, targetError });
}

function checkQuotaProviders(c, raw, errors, { knownTarget, targetError }) {
  if (raw.quota?.providers !== undefined && !isObj(raw.quota.providers)) {
    errors.push("quota.providers: a mapping of provider name to {enabled, pausePercent, startWorkPercent, weeklyAskPercent}");
    return;
  }
  for (const [pname, pq] of Object.entries(c.quota.providers)) {
    if (!knownTarget(pname)) errors.push(targetError(pname, `quota.providers.${pname}: needs providers.${pname}`));
    if (!isObj(pq)) {
      errors.push(`quota.providers.${pname}: a mapping of {enabled, pausePercent, startWorkPercent, weeklyAskPercent}`);
      continue;
    }
    if (pq.enabled !== undefined && typeof pq.enabled !== "boolean") errors.push(`quota.providers.${pname}.enabled: true or false`);
    if (pq.pausePercent !== undefined && (typeof pq.pausePercent !== "number" || pq.pausePercent <= 0 || pq.pausePercent > 100)) errors.push(`quota.providers.${pname}.pausePercent: 1 to 100`);
    checkQuotaProviderPercents(pname, pq, errors);
  }
}

function checkQuotaProviderPercents(pname, pq, errors) {
  const { startWorkPercent: sw, weeklyAskPercent: wa } = pq;
  if (sw !== undefined && sw !== null && (typeof sw !== "number" || sw < 1 || sw > 100)) errors.push(`quota.providers.${pname}.startWorkPercent: 1 to 100, or null to use the general threshold`);
  if (wa !== undefined && (typeof wa !== "number" || wa <= 0 || wa > 100)) errors.push(`quota.providers.${pname}.weeklyAskPercent: 1 to 100`);
}

function checkScheduleAndMode(c, raw, errors) {
  if (!strList(c.schedule.jobs) || c.schedule.jobs.some((j) => !SCHEDULE_JOBS.includes(j))) errors.push(`schedule.jobs: any of ${SCHEDULE_JOBS.join(", ")}`);
  if (!Number.isInteger(c.schedule.intervalMinutes) || c.schedule.intervalMinutes < 1) errors.push("schedule.intervalMinutes: a whole number of minutes");
  if (!PERMISSION_MODES.includes(c.dispatch.permissionMode)) errors.push(`dispatch.permissionMode: one of ${PERMISSION_MODES.join(", ")}`);
}

function checkDispatchTargets(c, raw, errors, { knownTarget, targetError }) {
  if (isObj(c.providers) && !knownTarget(c.dispatch.provider)) errors.push(targetError(c.dispatch.provider, `dispatch.provider: "${c.dispatch.provider}" needs providers.${c.dispatch.provider}.command`));
  const supProvider = c.supervisor?.provider;
  if (supProvider && !knownTarget(supProvider)) errors.push(targetError(supProvider, `supervisor.provider: "${supProvider}" needs providers.${supProvider}`));
  if (!strList(c.dispatch.providers)) errors.push("dispatch.providers: a list of provider names");
  else for (const p of c.dispatch.providers) if (!knownTarget(p)) errors.push(targetError(p, `dispatch.providers: "${p}" needs providers.${p}`));
  checkDispatchRoles(c, raw, errors, { knownTarget, targetError });
}

function checkDispatchRoles(c, raw, errors, { knownTarget, targetError }) {
  if (raw.dispatch?.roles !== undefined && !isObj(raw.dispatch.roles)) {
    errors.push(`dispatch.roles: a mapping of ${DISPATCH_ROLES.join(", ")} to provider name(s)`);
    return;
  }
  for (const [role, val] of Object.entries(c.dispatch.roles)) {
    if (!DISPATCH_ROLES.includes(role)) errors.push(`dispatch.roles: "${role}" is not one of ${DISPATCH_ROLES.join(", ")}`);
    const list = typeof val === "string" ? [val] : strList(val) ? val : null;
    if (!list || !list.length) {
      errors.push(`dispatch.roles.${role}: a provider name or non-empty list of provider names`);
      continue;
    }
    c.dispatch.roles[role] = list;
    for (const p of list) if (!knownTarget(p)) errors.push(targetError(p, `dispatch.roles.${role}: "${p}" needs providers.${p}`));
  }
}

function checkReview(c, raw, errors, { knownTarget, targetError }) {
  const r = c.review;
  if (!strList(r.providers)) errors.push("review.providers: a list of provider names");
  else for (const p of r.providers) if (!knownTarget(p)) errors.push(targetError(p, `review.providers: "${p}" needs providers.${p}`));
  if (!Number.isInteger(r.maxReviewers) || r.maxReviewers < 1) errors.push("review.maxReviewers: a whole number of at least 1");
  if (!strList(r.criticalPaths)) errors.push("review.criticalPaths: a list of globs");
  if (!Array.isArray(r.domains) || r.domains.some((d) => !isObj(d) || typeof d.name !== "string" || !strList(d.paths) || !d.paths.length)) errors.push("review.domains: a list of {name, paths: [globs], focus}");
}

function checkCoreContracts(c, raw, errors) {
  if (raw.coreContracts !== undefined && !isObj(raw.coreContracts)) {
    errors.push("coreContracts: a mapping of {paths, tests}");
    return;
  }
  const nonemptyStrList = (v) => Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim().length > 0);
  if (!nonemptyStrList(c.coreContracts.paths)) errors.push("coreContracts.paths: a list of non-empty globs");
  if (!nonemptyStrList(c.coreContracts.tests)) errors.push("coreContracts.tests: a list of non-empty globs");
}

function checkStats(c, raw, errors) {
  if (raw.stats !== undefined && raw.stats !== null && !isObj(raw.stats)) errors.push("stats: a mapping with prices");
  else if (!isObj(c.stats.prices)) errors.push("stats.prices: a mapping of model id to {input, output, cacheRead, cacheWrite, cacheWrite1h} in USD per million tokens");
  else
    for (const [model, p] of Object.entries(c.stats.prices)) {
      const num = (v) => typeof v === "number" && v >= 0;
      if (!isObj(p) || !num(p.input) || !num(p.output) || ["cacheRead", "cacheWrite", "cacheWrite1h"].some((k) => p[k] !== undefined && !num(p[k])) || Object.keys(p).some((k) => !["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"].includes(k)))
        errors.push(`stats.prices.${model}: {input, output} and optionally cacheRead, cacheWrite, cacheWrite1h, each a number of USD per million tokens`);
    }
}

function checkReportAndMemory(c, raw, errors) {
  if (typeof c.report.language !== "string" || !/^[a-z]{2,3}(-[A-Za-z0-9]+)*$/.test(c.report.language)) errors.push("report.language: a language tag such as en or zh-CN");
  if (typeof c.approveCommand !== "string" || !/^\S+$/.test(c.approveCommand)) errors.push("approveCommand: one word, e.g. /approve");
  // The board applies the same rules to guidance (server/workflow.ts); a test keeps them aligned.
  errors.push(...guidanceErrors(c.guidance));
  if (typeof c.verifierMemory !== "string" || !insideRepo(c.verifierMemory)) errors.push("verifierMemory: a path inside the repository");
}

function checkSkills(c, raw, errors) {
  const ds = c.designSkills;
  const skillName = (s) => typeof s === "string" && /^[\w.-]+(:[\w.-]+)?$/.test(s);
  if (!(ds.primary === "" || skillName(ds.primary))) errors.push("designSkills.primary: a skill name such as oil-ui, or \"\" for none");
  if (!strList(ds.secondary) || ds.secondary.length > 2 || !ds.secondary.every(skillName)) errors.push("designSkills.secondary: at most two skill names");
  else if (ds.secondary.length && !ds.primary) errors.push("designSkills.secondary: set designSkills.primary first");
  const docSkills = c.docSkills;
  if (raw.docSkills !== undefined && !isObj(raw.docSkills)) errors.push("docSkills: a mapping of language tag to skill name, e.g. {en: asd-ste100}");
  else if (!isObj(docSkills)) errors.push("docSkills: a mapping of language tag to skill name, e.g. {en: asd-ste100}");
  else
    for (const [lang, skill] of Object.entries(docSkills)) {
      if (!/^[a-z]{2,3}(-[A-Za-z0-9]+)*$/.test(lang)) errors.push(`docSkills.${lang}: a language tag such as en or zh-CN`);
      else if (!(skill === "" || skillName(skill))) errors.push(`docSkills.${lang}: a skill name such as asd-ste100, or "" for none`);
    }
  if (raw.selfReview !== undefined && !isObj(raw.selfReview)) errors.push("selfReview: a mapping with {enabled: true|false}");
  else if (typeof c.selfReview.enabled !== "boolean") errors.push("selfReview.enabled: use true or false");
  if (!strList(c.docPaths)) errors.push("docPaths: a list of repository-relative globs");
  else
    c.docPaths.forEach((p, i) => {
      if (!p.trim() || !safeRelPath(p)) errors.push(`docPaths[${i}]: "${p}" must be a non-empty relative glob inside the repository (no absolute paths, .., or .git)`);
    });

  if (!selfReviewSkill(c)) {
    errors.push("selfReview.skill: use an exact skill name such as team-review or team:review");
  }
}

// The board checks intake with the same rules and messages (server/workflow.ts); a test keeps them aligned.
function checkIntake(c, raw, errors, states) {
  if (raw.intake !== undefined && raw.intake !== null && !isObj(raw.intake)) {
    errors.push("intake: a mapping of state and guidance");
    return;
  }
  const known = states.length ? states : STATES;
  if (!["Triage", "Backlog"].includes(c.intake.state) || !known.includes(c.intake.state)) errors.push("intake.state: Triage or Backlog, and one of the state labels");
  if (typeof c.intake.guidance !== "string") errors.push("intake.guidance: a string");
  if (!DUPLICATE_TITLE_MODES.includes(c.intake.duplicateTitle)) errors.push(`intake.duplicateTitle: one of ${DUPLICATE_TITLE_MODES.join(", ")}`);
}

// Checked on its own, so a bad `intake` never hides a bad `submit` (the board reports both in one pass).
function checkSubmit(c, raw, errors) {
  if (raw.submit !== undefined && raw.submit !== null && !isObj(raw.submit)) errors.push("submit: a mapping with {language}");
  else if (typeof c.submit.language !== "string" || !/^[a-z]{2,3}(-[A-Za-z0-9]+)*$/.test(c.submit.language)) errors.push("submit.language: a language tag such as en or zh-CN");
}

function checkBoardAndIntake(c, raw, errors) {
  // The board applies the same rules to approveCommand and board.* (server/workflow.ts); a test keeps them aligned.
  const states = Array.isArray(c.labels) ? c.labels.filter((l) => isObj(l) && l.group === "state").map((l) => l.name) : [];
  // A config that still names the renamed state is an error that names the migration, never a silent fallback.
  errors.push(...staleStateErrors({ labels: c.labels, unblockTo: c.board.unblockTo }));
  if (typeof c.board.unblockTo !== "string" || (states.length && !states.includes(c.board.unblockTo)) || c.board.unblockTo === "Blocked") errors.push("board.unblockTo: a state label other than Blocked");
  try {
    new RegExp(c.board.verdictPattern);
  } catch {
    errors.push("board.verdictPattern: a regular expression");
  }
  checkIntake(c, raw, errors, states);
  checkSubmit(c, raw, errors);
  if (c.board.blockedTemplate !== "" && (typeof c.board.blockedTemplate !== "string" || !c.board.blockedTemplate.startsWith("<!-- apm:blocked -->") || !/\{reason\}/.test(c.board.blockedTemplate) || !/\{needed\}/.test(c.board.blockedTemplate))) errors.push("board.blockedTemplate: starts with <!-- apm:blocked --> and contains {reason} and {needed}");
}

function checkLabels(c, raw, errors) {
  if (!Array.isArray(c.labels)) errors.push("labels: a list");
  else {
    const seen = new Set();
    c.labels.forEach((l, i) => {
      const at = `labels[${i}]${l?.name ? ` (${l.name})` : ""}`;
      if (!isObj(l) || typeof l.name !== "string" || !l.name) return errors.push(`${at}: needs a name`);
      if (seen.has(l.name.toLowerCase())) errors.push(`${at}: duplicate name`);
      seen.add(l.name.toLowerCase());
      if (!GROUPS.includes(l.group)) errors.push(`${at}: group must be one of ${GROUPS.join(", ")}`);
      else if (l.group === "verdict" && !Object.values(VERDICT_LABELS).includes(l.name)) errors.push(`${at}: a verdict label is ${Object.values(VERDICT_LABELS).join(" or ")}`);
      // Unquoted colors such as 000000 arrive as numbers from YAML.
      if (typeof l.color !== "string" || !/^[0-9a-f]{6}$/i.test(l.color)) errors.push(`${at}: color must be a quoted six-digit hex string`);
      if (l.aliases !== undefined && !strList(l.aliases)) errors.push(`${at}: aliases must be a list of names`);
    });
    errors.push(...keyConflicts(c.labels).map((e) => `labels: ${e}`));
    const states = c.labels.filter((l) => l?.group === "state").map((l) => l.name);
    const missing = STATES.filter((s) => !states.includes(s));
    if (missing.length) errors.push(`labels: the protocol needs these state labels: ${missing.join(", ")}`);
  }
}

// The writing skill for one language tag: an exact entry wins, else the base language (en-US -> en). An empty
// value, or no entry, means no writing skill for that language.
export function docSkillFor(docSkills, language) {
  if (!isObj(docSkills) || typeof language !== "string" || !language) return "";
  if (typeof docSkills[language] === "string") return docSkills[language];
  const base = language.split("-")[0];
  return typeof docSkills[base] === "string" ? docSkills[base] : "";
}

// The git answers are cached for the process (git-facts.mjs).
export function repoRoot(cwd = process.cwd()) {
  try {
    return factsRepoRoot(cwd);
  } catch {
    throw new Error("Not inside a git repository. Run apm-flow from the repository you want to manage.");
  }
}

export { gitCommonDir };

// The primary checkout (not a linked worktree): deploys and worktrees are anchored there.
export function primaryRoot(cwd = process.cwd()) {
  const common = gitCommonDir(cwd);
  return path.basename(common) === ".git" ? path.dirname(common) : repoRoot(cwd);
}

// A git-ignored file (the personal config, the verifier memory) exists only in the primary checkout; a linked
// worktree, where agents work, uses that copy. A tracked file is the checkout's own. null when neither exists.
export function localFile(root, rel) {
  const here = path.join(root, rel);
  if (fs.existsSync(here)) return here;
  try {
    const there = path.join(primaryRoot(root), rel);
    return fs.existsSync(there) ? there : null;
  } catch {
    return null;
  }
}

// The verifier memory file; where it would be created when there is none yet.
export const memoryFile = (root, rel) => localFile(root, rel) ?? path.join(root, rel);

// The repository config file of this checkout, or null.
export function configFiles(root) {
  const { path: rel } = pickRepoConfig((p) => fs.existsSync(path.join(root, p)));
  return { example: rel ? path.join(root, rel) : null };
}

// The names under `checks` of the shared config. A repository fact (scope repo: a profile cannot set it), so it is read
// from the example file alone and needs no local profile.
export function repoCheckNames(root) {
  const { example } = configFiles(root);
  if (!example) return [];
  try {
    const checks = YAML.parse(fs.readFileSync(example, "utf8"))?.checks;
    return isObj(checks) ? Object.keys(checks) : [];
  } catch {
    return [];
  }
}

// The keys the handover rules experiment needs, both repository facts, read from the example file alone (no local
// profile needed), like repoCheckNames. The file is the one of the primary checkout, not of the branch: an old branch
// then reads the same key as the engine does. A missing or unreadable file gives the defaults: the experiment is off.
export function repoExperimentKeys(root) {
  const keys = { handoverRulesExperiment: false, branchPrefix: DEFAULTS.branchPrefix };
  let home = root;
  try {
    home = primaryRoot(root);
  } catch (e) {
    ignore("no primary checkout is known: read the config of this checkout", e);
  }
  const { example } = configFiles(home);
  if (!example) return keys;
  try {
    const raw = YAML.parse(fs.readFileSync(example, "utf8"));
    if (raw?.handoverRulesExperiment === true) keys.handoverRulesExperiment = true;
    if (typeof raw?.branchPrefix === "string" && raw.branchPrefix) keys.branchPrefix = raw.branchPrefix;
  } catch (e) {
    ignore("an unreadable config file keeps the handover rules experiment off", e);
  }
  return keys;
}

export function isTracked(root, rel) {
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", "--", rel], { cwd: root, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// Adds `/<rel>` to the repository's .gitignore unless a line already names it. Returns whether it changed the file.
export function ensureIgnored(root, rel) {
  const file = path.join(root, ".gitignore");
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const want = rel.split(path.sep).join("/");
  if (text.split(/\r?\n/).some((l) => [want, `/${want}`].includes(l.trim()))) return false;
  atomicWrite(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}/${want}\n`);
  return true;
}

// The config store of a checkout (workflow/lib/config/store.mjs): local profiles, runtime layer, grants.
export const configStore = (root, env = process.env) => new ConfigStore({ root, slug: repoSlug(root), env });

// The name of the profile this repository runs (the `active` file in the old layout, else settings.yml), or null. Never throws.
export function activeProfile(root, env = process.env) {
  try {
    return configStore(root, env).selection().name;
  } catch {
    return null;
  }
}

// What to do on a machine without an active local profile.
export const NO_PROFILE = `no active local profile for this repository: run apm-flow migrate (imports ${CONFIG_PATH} once; dry run first, then --apply), or apm-flow profile new <name> [--from repo:<template>] and apm-flow profile use <name>`;

const noProfileInSettings = (slug, env) => `no profile is selected for ${slug}: use apm-flow profile use <name> --repo ${slug} or set profiles.default or profiles.repos.${slug} in ${settingsPath(env)}, and put that profile in ${machineProfilesDir(env)}`;

// Read the push destination without loading a machine profile or trusting a linked worktree.
export function repoAssetBranch(top, stateDir) {
  const layer = repoLayer(primaryRoot(top), stateDir, { fromBase: true });
  if (layer.transient) throw new Error("assetBranch: cannot read the recorded default branch");
  const branch = layer.raw?.assetBranch === undefined ? DEFAULT_ASSET_BRANCH : layer.raw.assetBranch;
  const errors = assetBranchErrors(branch);
  if (errors.length) throw new Error(errors[0]);
  return branch;
}

// Only the identity setting, read straight from the layers: no schema validation, so a newer or older config (an
// unknown key or label group) never keeps a token from being minted. null when there is neither a repository config
// nor an active profile; throws when a file is not valid YAML.
export function identitySettings(root = repoRoot(), env = process.env) {
  const store = configStore(root, env);
  const layer = repoLayer(root, statePath(root, env));
  if (store.layout() === "legacy") throw new Error(oldLocation(store.activeFile));
  if (!layer.raw && !activeProfile(root, env)) return null;
  const raw = resolveConfig(store, { includeKit: false, runtime: false }).config;
  if (raw.identity !== undefined && !["human", "app"].includes(raw.identity)) throw new Error(`identity must be human or app, not ${JSON.stringify(raw.identity)}`);
  return { identity: raw.identity ?? "human" };
}

// The effective config: the repository config, the active local profile, then runtime overrides
// (workflow/spec/config.md). Without an active profile it refuses and says to run apm-flow migrate. The v2 details
// (profile, revision, warnings) are on the non-enumerable `v2` property.
// fromBase: read the repository layer from the recorded default-branch commit even in a linked worktree (doctor and `apm-flow test`).
export function loadConfig(root = repoRoot(), { fromBase = false, env = process.env } = {}) {
  const store = configStore(root, env);
  const layer = repoLayer(root, statePath(root, env), { fromBase });
  const files = { example: layer.file ?? null };
  if (store.layout() === "legacy") throw new Error(oldLocation(store.activeFile));
  const profile = activeProfile(root, env);
  if (!profile) throw Object.assign(new Error(fs.existsSync(settingsPath(env)) && store.layout() === "machine" ? noProfileInSettings(store.slug, env) : NO_PROFILE), { code: "NO_PROFILE" });
  // Upgrade on restart: migrate supervisor -> supervisor and drop retired keys from local profiles.
  upgradeProfiles(store, Date.now(), { stateDir: statePath(root, env) });
  const r = resolveConfig(store, { includeKit: false, fromBase });
  const repoSrc = r.layers.find((l) => l.layer === "repo")?.file;
  if (repoSrc && !path.isAbsolute(repoSrc)) files.example = repoSrc;
  // Read from the recorded commit, which has no such file: the tree's file was never parsed, so it is not the source.
  else if (fromBase && !repoSrc) files.example = null;
  const names = [repoSrc && (path.isAbsolute(repoSrc) ? path.relative(root, repoSrc) : repoSrc), "settings.yml", `profile ${profile}`].filter(Boolean).join(" + ");
  // An invalid repository layer read from the recorded base commit gets a code and a hint: a fix that merges later
  // takes effect only when the record moves (config/repo-base.mjs, loadWithBaseRefresh). A valid layer with an invalid
  // profile gets neither: a newer commit cannot fix a profile.
  const repoLayerInvalid = () => {
    const only = resolveConfig(store, { includeKit: true, profile: null, runtime: false, fromBase, repoOnly: true });
    return only.errors.length > 0 || validateConfig(only.config).errors.length > 0;
  };
  const invalid = (list) => {
    const message = `${names} is invalid:\n- ${list.join("\n- ")}`;
    const base = repoSrc && !path.isAbsolute(repoSrc) ? readRepoBase(statePath(root, env)) : null;
    return base && repoLayerInvalid() ? baseInvalid(message, base) : new Error(message);
  };
  if (r.errors.length) throw invalid(r.errors);
  files.profile = store.selectedProfileFile();
  files.settings = settingsPath(env);
  const { config, errors, warnings: own } = validateConfig(r.config);
  if (errors.length) throw invalid(errors);
  const out = { ...config, maintainers: resolveMaintainers(config.maintainers, repoSlug(root)), root, files };
  // The winning layer of each quota leaf that a file or an override sets (the board's threshold source, quotaThresholdsFor).
  const quotaSources = Object.fromEntries([...r.sources].filter(([k, chain]) => k.startsWith("quota.") && !chain.at(-1).replaced)
    .map(([k, chain]) => [k, { layer: chain.at(-1).layer, until: chain.at(-1).until ?? null }]));
  Object.defineProperty(out, "v2", { value: { profile: r.profile, revision: r.revision, timeZoneSource: r.sources.get("report.timeZone").at(-1).layer, quotaSources, warnings: [...r.warnings, ...own] }, enumerable: false });
  return out;
}

export { resolveMaintainers };

export const groupOf = (config, group) => config.labels.filter((l) => l.group === group).map((l) => l.name);
