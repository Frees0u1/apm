import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { STATES } from "./protocol.mjs";
import { repoSlug } from "./state.mjs";
import { DEFAULT_DOMAINS } from "./review.mjs";

export const KIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_PATH = ".github/apm.yml";
export const SCHEDULE_JOBS = ["dispatch", "report", "audit"];
const KNOWN_PROVIDERS = ["claude", "codex"];
// Groups the kit interprets (rules in workflow/spec/labels.md); `area` and `custom` belong to the repository.
export const KIT_GROUPS = ["state", "priority", "size", "mode", "source"];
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
  branchPrefix: "agent/issue-",
  worktreeDir: ".worktrees",
  dependsPattern: "Depends on #(\\d+)",
  issueTypes: [],
  nativeStatus: false,
  commands: { test: "npm test", setup: "", deploy: "" },
  schedule: { jobs: [], intervalMinutes: 10 },
  review: { providers: [], maxReviewers: 2, domains: DEFAULT_DOMAINS },
  approveCommand: "/approve",
  report: { language: "en" },
  verifierMemory: ".github/apm/verifier-memory.md",
  board: { unblockTo: "PendingPick", verdictPattern: "verdict|review", blockedTemplate: "" },
  dispatch: { provider: "claude", maxImplementers: 5, timeoutMinutes: 240, cooldownMinutes: 30, backlog: { enabled: true, quotaPercent: 70, maxPerRun: null, exclude: [] } },
  quota: { enabled: false, pausePercent: 90 },
  providers: {},
  notify: [],
  labels: [],
};

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const strList = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");

// Returns { config, errors }: defaults filled in, every problem listed (not just the first).
export function parseConfig(text) {
  let raw;
  try {
    raw = YAML.parse(text) ?? {};
  } catch (e) {
    return { config: null, errors: [`not valid YAML: ${e.message.split("\n")[0]}`] };
  }
  if (!isObj(raw)) return { config: null, errors: ["the file must be a mapping"] };
  const c = { ...DEFAULTS, ...raw };
  for (const k of ["commands", "dispatch", "quota", "schedule", "review", "board", "report"]) c[k] = { ...DEFAULTS[k], ...(isObj(raw[k]) ? raw[k] : {}) };
  c.dispatch.backlog = { ...DEFAULTS.dispatch.backlog, ...(isObj(raw.dispatch?.backlog) ? raw.dispatch.backlog : {}) };
  const errors = [];
  if (!strList(c.maintainers) || !c.maintainers.length) errors.push("maintainers: list at least one GitHub login");
  if (!["human", "app"].includes(c.identity)) errors.push("identity: use human or app");
  if (c.identity === "app" && (typeof c.appSlug !== "string" || !/^[a-z0-9][a-z0-9-]*$/i.test(c.appSlug))) errors.push("appSlug: the GitHub App's slug (its bot login is <appSlug>[bot]), required with identity: app");
  if (typeof c.branchPrefix !== "string" || !c.branchPrefix) errors.push("branchPrefix: required");
  try {
    if (!/\(/.test(c.dependsPattern)) throw new Error();
    new RegExp(c.dependsPattern);
  } catch {
    errors.push("dependsPattern: a regular expression with one group capturing the issue number");
  }
  if (!strList(c.issueTypes)) errors.push("issueTypes: a list of type names");
  if (!strList(c.notify)) errors.push("notify: a command as a list of strings");
  if (!isObj(c.providers)) errors.push("providers: a mapping of provider name to overrides");
  const n = c.dispatch.maxImplementers;
  if (!Number.isInteger(n) || n < 1) errors.push("dispatch.maxImplementers: a whole number of at least 1");
  for (const k of ["timeoutMinutes", "cooldownMinutes"]) if (typeof c.dispatch[k] !== "number" || !(c.dispatch[k] > 0)) errors.push(`dispatch.${k}: a positive number of minutes`);
  const b = c.dispatch.backlog;
  if (typeof b.enabled !== "boolean") errors.push("dispatch.backlog.enabled: true or false");
  if (typeof b.quotaPercent !== "number" || b.quotaPercent <= 0 || b.quotaPercent > 100) errors.push("dispatch.backlog.quotaPercent: 1 to 100");
  if (b.maxPerRun !== null && (!Number.isInteger(b.maxPerRun) || b.maxPerRun < 1)) errors.push("dispatch.backlog.maxPerRun: a whole number of at least 1, or null for the cap");
  if (!strList(b.exclude)) errors.push("dispatch.backlog.exclude: a list of label names");
  else if (Array.isArray(c.labels)) for (const x of b.exclude.filter((x) => !c.labels.some((l) => l?.name === x))) errors.push(`dispatch.backlog.exclude: "${x}" is not in labels; list the repository's own labels there with group custom or area`);
  if (typeof c.quota.pausePercent !== "number" || c.quota.pausePercent <= 0 || c.quota.pausePercent > 100) errors.push("quota.pausePercent: 1 to 100");
  if (!strList(c.schedule.jobs) || c.schedule.jobs.some((j) => !SCHEDULE_JOBS.includes(j))) errors.push(`schedule.jobs: any of ${SCHEDULE_JOBS.join(", ")}`);
  if (!Number.isInteger(c.schedule.intervalMinutes) || c.schedule.intervalMinutes < 1) errors.push("schedule.intervalMinutes: a whole number of minutes");
  if (isObj(c.providers) && !c.providers[c.dispatch.provider] && !KNOWN_PROVIDERS.includes(c.dispatch.provider)) errors.push(`dispatch.provider: "${c.dispatch.provider}" needs providers.${c.dispatch.provider}.command`);
  const r = c.review;
  if (!strList(r.providers)) errors.push("review.providers: a list of provider names");
  else for (const p of r.providers) if (!KNOWN_PROVIDERS.includes(p) && !c.providers?.[p]) errors.push(`review.providers: "${p}" needs providers.${p}`);
  if (!Number.isInteger(r.maxReviewers) || r.maxReviewers < 1) errors.push("review.maxReviewers: a whole number of at least 1");
  if (!Array.isArray(r.domains) || r.domains.some((d) => !isObj(d) || typeof d.name !== "string" || !strList(d.paths) || !d.paths.length)) errors.push("review.domains: a list of {name, paths: [globs], focus}");
  if (typeof c.report.language !== "string" || !/^[a-z]{2,3}(-[A-Za-z0-9]+)*$/.test(c.report.language)) errors.push("report.language: a language tag such as en or zh-CN");
  if (typeof c.approveCommand !== "string" || !/^\S+$/.test(c.approveCommand)) errors.push("approveCommand: one word, e.g. /approve");
  if (typeof c.verifierMemory !== "string" || !c.verifierMemory || path.isAbsolute(c.verifierMemory) || c.verifierMemory.split(/[\\/]/).includes("..")) errors.push("verifierMemory: a path inside the repository");
  // The board applies the same rules to approveCommand and board.* (server/workflow.ts); a test keeps them aligned.
  const states = Array.isArray(c.labels) ? c.labels.filter((l) => isObj(l) && l.group === "state").map((l) => l.name) : [];
  if (typeof c.board.unblockTo !== "string" || (states.length && !states.includes(c.board.unblockTo)) || c.board.unblockTo === "Blocked") errors.push("board.unblockTo: a state label other than Blocked");
  try {
    new RegExp(c.board.verdictPattern);
  } catch {
    errors.push("board.verdictPattern: a regular expression");
  }
  if (c.board.blockedTemplate !== "" && (typeof c.board.blockedTemplate !== "string" || !c.board.blockedTemplate.startsWith("<!-- apm:blocked -->") || !/\{reason\}/.test(c.board.blockedTemplate) || !/\{needed\}/.test(c.board.blockedTemplate))) errors.push("board.blockedTemplate: starts with <!-- apm:blocked --> and contains {reason} and {needed}");
  if (!Array.isArray(c.labels)) errors.push("labels: a list");
  else {
    const seen = new Set();
    c.labels.forEach((l, i) => {
      const at = `labels[${i}]${l?.name ? ` (${l.name})` : ""}`;
      if (!isObj(l) || typeof l.name !== "string" || !l.name) return errors.push(`${at}: needs a name`);
      if (seen.has(l.name.toLowerCase())) errors.push(`${at}: duplicate name`);
      seen.add(l.name.toLowerCase());
      if (!GROUPS.includes(l.group)) errors.push(`${at}: group must be one of ${GROUPS.join(", ")}`);
      // Unquoted colors such as 000000 arrive as numbers from YAML.
      if (typeof l.color !== "string" || !/^[0-9a-f]{6}$/i.test(l.color)) errors.push(`${at}: color must be a quoted six-digit hex string`);
      if (l.aliases !== undefined && !strList(l.aliases)) errors.push(`${at}: aliases must be a list of names`);
    });
    errors.push(...keyConflicts(c.labels).map((e) => `labels: ${e}`));
    const states = c.labels.filter((l) => l?.group === "state").map((l) => l.name);
    const missing = STATES.filter((s) => !states.includes(s));
    if (missing.length) errors.push(`labels: the protocol needs these state labels: ${missing.join(", ")}`);
  }
  return { config: c, errors };
}

export function repoRoot(cwd = process.cwd()) {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    throw new Error("Not inside a git repository. Run apm-flow from the repository you want to manage.");
  }
}

// The primary checkout (not a linked worktree): deploys and worktrees are anchored there.
export function primaryRoot(cwd = process.cwd()) {
  const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8" }).trim();
  return path.basename(common) === ".git" ? path.dirname(common) : repoRoot(cwd);
}

// The verifier memory file. It is git-ignored by default, so it exists only in the primary checkout, and a linked
// worktree (where agents work) reads that copy. A repository that tracks the file reads the checkout's own copy.
export function memoryFile(root, rel) {
  const here = path.join(root, rel);
  if (fs.existsSync(here)) return here;
  try {
    return path.join(primaryRoot(root), rel);
  } catch {
    return here;
  }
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
  fs.writeFileSync(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}/${want}\n`);
  return true;
}

export function loadConfig(root = repoRoot()) {
  const file = path.join(root, CONFIG_PATH);
  if (!fs.existsSync(file)) throw new Error(`${CONFIG_PATH} not found in ${root}. Run \`apm-flow init\` first.`);
  const { config, errors } = parseConfig(fs.readFileSync(file, "utf8"));
  if (errors.length) throw new Error(`${CONFIG_PATH} is invalid:\n- ${errors.join("\n- ")}`);
  return { ...config, maintainers: resolveMaintainers(config.maintainers, repoSlug(root)), root };
}

// "@owner" stands for the repository owner (from the origin remote), handy for personal repositories.
export const resolveMaintainers = (list, slug) => [...new Set(list.map((m) => (m === "@owner" ? slug.split("/")[0] : m)))];

export const groupOf = (config, group) => config.labels.filter((l) => l.group === group).map((l) => l.name);
