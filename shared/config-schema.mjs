// The one config schema, shared by the CLI
// (workflow/lib/config/), the engine and the board (server/). Plain JavaScript with types in config-schema.d.mts, so
// `node bin/apm-flow.mjs` loads it without a TypeScript loader. Normative text: workflow/spec/config.md.
//
// A node describes one value: its type, its kit default (layer 0), and its scope:
//   repo    a repository fact: the same for everyone, set in .github/apm/config.yml; an error in a profile;
//   policy  run policy: chosen per machine in a local profile; the repository config may recommend a value;
//   any     either (e.g. designSkills, which a repository recommends and a maintainer may change).
// A node also has a `home` (repo, settings or profile): the file of the planned one-home layout that holds the key
// (workflow/spec/config.md, P2). Nothing reads `home` at run time yet; `scope` stays for the current readers.
// Lists replace on merge unless the node is marked `additive` (then the layers' items are concatenated, deduplicated)
// or `prepend` (the later layer's items come first, for ordered rules where the first match wins).

import { resolveTimeZone } from "./time-zone.mjs";
import { NOTIFY_EVENT_IDS } from "./notify-events.mjs";
import { safeRelPath } from "./safe-rel-path.mjs";
import { DEFAULT_TRUSTED_DOMAINS, DOMAIN_PATTERN } from "./trusted-domains.mjs";
import { DUPLICATE_TITLE_MODES } from "./intake.mjs";
import { ENV_NAME_PATTERN, HEADER_NAME_PATTERN, MCP_DEFAULT_ROLES, MCP_OVERRIDE_MESSAGE, MCP_SERVER_NAME_PATTERN, MCP_SERVER_TYPES, mcpServerErrors } from "./mcp-config.mjs";

export const KNOWN_PROVIDERS =["claude", "codex", "agy", "codebuddy", "opencode", "muse"];
export const DISPATCH_ROLES = ["implementer", "planner", "verifier", "reviewer", "setup", "follow-up"];
export const MODEL_ROLES = ["verifier", "reviewer", "planner", "setup", "follow-up"];
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
export const PERMISSION_MODES = ["accept-edits", "auto", "plan"];
export const SCHEDULE_JOBS = ["report", "audit"];
export const LABEL_GROUPS = ["state", "priority", "size", "mode", "source", "verdict", "area", "custom"];
export const MANUAL_LABEL = "Manual";
export const MANUAL_LABEL_DEF = { name: MANUAL_LABEL, group: "mode", color: "5319E7", description: "Maintainer-managed lifecycle; APM engine starts no workers" };
export const EPIC_LABEL = "Epic";
export const EPIC_LABEL_DEF = { name: EPIC_LABEL, group: "mode", color: "3E4B9E", description: "Tracker above split items; the engine starts no workers on it" };
export const RUNTIME_KINDS =["override", "pause", "hold", "defer", "rule", "unattended-allow", "drain"];
// Permission policies and capabilities (the kit's lists and the compiler: workflow/lib/policy.mjs).
export const RULE_DECISIONS = ["allow", "ask", "deny"];
export const RULE_ROLES = ["implementer", "setup", "verifier", "reviewer", "planner", "follow-up", "supervisor"];
// A rules key: a role, or `*` for every role.
export const RULE_KEYS = [...RULE_ROLES, "*"];
export const POLICY_NAMES = ["read", "review", "implement", "setup", "supervisor"];
export const CAPABILITY_NAMES = ["read", "test", "write", "git", "push", "gh-read", "gh-write", "state", "primary", "install", "paseo-plugin", "admin"];
// Loopback ports that the broker never allows (Paseo daemon, APM web board, webhook default), plus PASEO_LISTEN.
export const DEFAULT_RESERVED_LOOPBACK_PORTS = [6767, 8790, 8787];
export function reservedLoopbackPorts(env = process.env) {
  const ports = new Set(DEFAULT_RESERVED_LOOPBACK_PORTS);
  const raw = typeof env?.PASEO_LISTEN === "string" ? env.PASEO_LISTEN.trim() : "";
  if (raw) {
    const m = /(?:^|:)(\d+)(?:\/|$)/.exec(raw);
    if (m) {
      const p = Number(m[1]);
      if (Number.isInteger(p) && p >= 1 && p <= 65535) ports.add(p);
    }
  }
  return [...ports];
}

export { MCP_DEFAULT_ROLES, MCP_OVERRIDE_MESSAGE, MCP_SERVER_TYPES, mcpServerErrors };
const NOTIFY_CHANNELS = ["push", "inbox", "off"];
const SUPERVISOR_MODE_NAMES = ["idle", "copilot", "autopilot"];
const DURATION_PATTERN = "^\\d+(\\.\\d+)?(s|m|h|d)$";
const CLOCK_PATTERN = "^([01]\\d|2[0-3]):[0-5]\\d$";

// Review slices by domain; the first domain whose globs match a file takes it (workflow/lib/review.mjs).
export const DEFAULT_DOMAINS = [
  { name: "frontend", paths: ["client/**", "frontend/**", "web/**", "ui/**", "public/**", "**/*.{tsx,jsx,vue,svelte,css,scss,html}"], focus: "UI states (loading, empty, error), accessibility, rendering cost, client/server contract" },
  { name: "backend", paths: ["server/**", "src/**", "lib/**", "api/**", "bin/**", "scripts/**", "workflow/lib/**", "**/*.{js,mjs,cjs,ts,py,go,rs,java,rb,sh}"], focus: "correctness, error handling, security at trust boundaries, data loss, concurrency, performance" },
  { name: "docs", paths: ["docs/**", "**/*.md", "**/*.{yml,yaml,json,toml}"], focus: "accuracy against the code, commands and links that work, config that parses" },
];

// A plan whose likely paths touch one of these needs at least one reviewer (workflow/lib/plan.mjs). Empty: the kit
// knows no repository's layout, so each repository names its own (APM's are in its .github/apm/config.yml).
export const DEFAULT_CRITICAL_PATHS = [];

// Repository-relative globs that count as repository documents for docSkills (workflow/lib/skill-check.mjs).
export const DEFAULT_DOC_PATHS = ["docs/**", "README*", "CONTRIBUTING*"];

// Keys the schema no longer has, by the object that held them: validation refuses them with a pointer to the
// migration (never a silent alias, never an unknown-key warning that an upgrade could delete).
const staleMessage = (key, to) => `${key}: removed; run \`apm-flow migrate\` to move it to ${to}`;
export const STALE_KEYS = {
  "dispatch.maxImplementers": staleMessage("dispatch.maxImplementers", "dispatch.capacity.implementer"),
  "intake.language": staleMessage("intake.language", "submit.language"),
};
const REMOVED_KEYS = ["maxImplementers"];

// Keys the schema no longer has and that need no migration: reading one is a warning that names what replaced it, so
// a machine file that still holds it keeps working. Writing it is refused (notAKey).
export const RETIRED_KEYS = {
  "engine.hostLoad.testRunner": "engine.hostLoad.testRunner: removed; it has no effect. The repository key testContainer selects the container runner of apm-flow test. Remove the key: apm-flow settings unset engine.hostLoad.testRunner, or apm-flow profile unset <profile> engine.hostLoad.testRunner.",
};

// A key the schema renamed: reading a config that still has it is a warning and its value goes to the new key
// (applyRenamedKeys); writing it stays refused (STALE_KEYS).
export const RENAMED_KEYS = {
  "dispatch.maxImplementers": "dispatch.capacity.implementer",
  "intake.language": "submit.language",
};
// An old value that carries no setting: the repository wrote it as "no language", so the new key keeps its default.
const EMPTY_OLD_VALUE = { "intake.language": (v) => v === "" || v === null };

// The raw mapping of one config layer with every renamed key moved to its new name (a copy; the input stays as it
// was). Returns { raw, warnings, found }: found lists the old keys that were present. A new key set in the same
// layer wins over the old one. Run it on each layer before the layers merge, so a profile's old key still overrides
// the repository's new key.
export function applyRenamedKeys(raw) {
  const warnings = [];
  const found = [];
  if (!isObj(raw)) return { raw, warnings, found };
  // A parent of the new key that holds a bad value (capacity: 7) stops the rename: the old key stays as it is, so the
  // normal check still reports both the bad parent and the old key.
  const badParent = (to) => {
    let at = raw;
    for (const p of splitKey(to).slice(0, -1)) {
      at = at?.[p];
      if (at !== undefined && at !== null && !isObj(at)) return true;
    }
    return false;
  };
  const present = Object.keys(RENAMED_KEYS).filter((from) => {
    const [head, key] = splitKey(from);
    return isObj(raw[head]) && raw[head][key] !== undefined && !badParent(RENAMED_KEYS[from]);
  });
  if (!present.length) return { raw, warnings, found };
  const out = structuredClone(raw);
  for (const from of present) {
    const to = RENAMED_KEYS[from];
    const [head, key] = splitKey(from);
    const toPath = splitKey(to);
    const value = out[head][key];
    delete out[head][key];
    if (!Object.keys(out[head]).length) delete out[head];
    found.push(from);
    let target = out;
    for (const p of toPath.slice(0, -1)) target = isObj(target?.[p]) ? target[p] : undefined;
    const fix = "run `apm-flow migrate` to rewrite the file";
    if (target?.[toPath.at(-1)] !== undefined) warnings.push(`${from}: renamed to ${to}, and ${to} is set too; ${to} wins and ${from} is ignored; ${fix}`);
    else if (EMPTY_OLD_VALUE[from]?.(value)) warnings.push(`${from}: renamed to ${to}; its empty value is dropped and ${to} keeps its default; ${fix}`);
    else {
      let at = out;
      for (const p of toPath.slice(0, -1)) at = isObj(at[p]) ? at[p] : (at[p] = {});
      at[toPath.at(-1)] = value;
      warnings.push(`${from}: renamed to ${to}; its value is used as ${to}; ${fix}`);
    }
  }
  return { raw: out, warnings, found };
}
// The refusal for a key that is not in the schema: a removed key names its migration.
// Whether a write may name the key: a key of the schema, or the removal of a retired key (the warning asks for it).
export const writableKey = (key, removal) => Boolean(nodeAt(key)) || (removal && Object.hasOwn(RETIRED_KEYS, Array.isArray(key) ? key.join(".") : String(key)));
export const notAKey = (key, hint = "") => {
  const k = Array.isArray(key) ? key.join(".") : String(key);
  return STALE_KEYS[k] ?? RETIRED_KEYS[k] ?? `${key}: not a config key${hint}`;
};

export const DEFAULT_ASSET_BRANCH = "pr-assets";
const ASSET_BRANCH_PATTERN = "^(?!HEAD$)(?!.*\\.\\.)(?!.*\\.lock(?:/|$))(?!.*\\.(?:/|$))[A-Za-z0-9][A-Za-z0-9._-]*(?:/[A-Za-z0-9][A-Za-z0-9._-]*)*$";
const assetBranchName = new RegExp(ASSET_BRANCH_PATTERN);

export function assetBranchErrors(value) {
  return typeof value === "string" && assetBranchName.test(value) ? [] : ["assetBranch: use a valid ASCII branch name such as ci/pr-assets"];
}

// The longest `guidance` value, in characters. The CLI and the board check it through guidanceErrors.
export const GUIDANCE_MAX_LENGTH = 4000;
// The length bound counts code points, the unit of JSON Schema `maxLength`: an emoji counts as one character.
const tooLong = (s, max) => s.length > max && [...s].length > max;
// C0 controls except tab and newline, DEL and C1 controls. The same set as the JSON Schema `pattern` of a `noControl` string.
const hasControlChar = (s) => [...s].some((ch) => {
  const c = ch.codePointAt(0);
  return (c < 0x20 && c !== 0x09 && c !== 0x0a) || (c >= 0x7f && c <= 0x9f);
});
const NO_CONTROL_PATTERN = "^[^\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F]*$";
const NO_CONTROL_MESSAGE = "no control characters except newline and tab";
// The error of a `guidance` value, or null. The hand-written CLI and board validators call it, so they agree with the schema check.
export function guidanceErrors(value) {
  if (typeof value !== "string") return [`guidance: a string, not ${JSON.stringify(value)}`];
  if (tooLong(value, GUIDANCE_MAX_LENGTH)) return [`guidance: at most ${GUIDANCE_MAX_LENGTH} characters`];
  if (hasControlChar(value)) return [`guidance: ${NO_CONTROL_MESSAGE}`];
  return [];
}

const node = (t, o = {}) => ({ t, ...o });
const str = (o) => node("string", o);
const bool = (o) => node("boolean", o);
const int = (o) => node("integer", o);
const num = (o) => node("number", o);
const oneOf = (values, o) => node("enum", { values, ...o });
const list = (items, o) => node("list", { items, ...o });
const obj = (fields, o) => node("object", { fields, ...o });
const map = (values, o) => node("map", { values, ...o });
const any = (o) => node("any", o);
const union = (variants, o) => node("union", { variants, ...o });

const strOrList = union([str({ min: 1 }), list(str({ min: 1 }), { min: 1 })]);
const providerBlockFields = {
  command: list(str(), { doc: "the CLI and its arguments; placeholders {prompt} {model} {cwd}" }),
  tiers: map(str({ min: 1 }), { doc: "tier name to model id" }),
  models: map(strOrList, { home: "profile" }),
  roles: map(strOrList, { keys: MODEL_ROLES, home: "profile" }),
  efforts: map(oneOf(EFFORT_LEVELS), { home: "profile" }),
  quotaGroup: str(),
  review: any(),
  skillsDir: obj({ user: str({ min: 1 }), project: str({ min: 1 }) }, { doc: "where the kit's skills are installed: user (~ allowed) and project (relative to the checkout)" }),
  agentsDir: obj({ user: str({ min: 1 }), project: str({ min: 1 }), format: oneOf(["md", "toml"]) }, { doc: "where the verifier agent is installed, and its file format" }),
  parseOnly: bool({ doc: "kept only to parse old reports; never receives work" }),
};
const providerBlock = obj({ ...providerBlockFields, pools: map(obj(providerBlockFields, { open: true })) }, { open: true });

// The home of each key (workflow/spec/config.md, P2): the file that holds it in the planned layout. `repo` is
// .github/apm/config.yml, `settings` is settings.yml, `profile` is a machine profile. A node inherits the home of
// its nearest ancestor; `review` and `permissions` have none of their own. The loader does not enforce `home` yet:
// `scope` still drives the current readers. These rows set `home` on the top-level nodes, and the rows below them on
// the children whose home differs from the parent. The provider pool keys (models, roles, efforts) set it inline.
const HOME_OF_TOP = {
  repo: ["maintainers", "labels", "issueTypes", "commands", "checks", "verification", "docSkills", "docPaths", "designSkills", "selfReview", "submit", "intake", "assetBranch", "branchPrefix", "worktreeDir", "worktreeSeeds", "dependsPattern", "nativeStatus", "approveCommand", "board", "verifierMemory", "agentPrefix", "guidance", "handoverPreflight", "skillPreflight", "promptLayoutExperiment", "handoverRulesExperiment", "testContainer"],
  profile: ["dispatch", "balancer"],
  settings: ["identity", "appSlug", "notify", "notifications", "report", "engine", "state", "supervisor", "stats", "quota", "providers", "schedule", "followUps", "verifier", "mcp"],
};
const HOME_OF_CHILD = {
  review: { domains: "repo", criticalPaths: "repo", providers: "profile", maxReviewers: "profile" },
  permissions: { rules: "repo", trustedDomains: "repo", readable: "settings", loopbackPorts: "settings", policies: "settings", askTimeout: "settings", askTimeoutFatal: "settings", repeatedDenials: "settings", repeatedAllows: "settings" },
  dispatch: { permissionMode: "settings", nonBlocking: "settings" },
};
function setHomes(root) {
  for (const [home, keys] of Object.entries(HOME_OF_TOP)) for (const k of keys) root.fields[k].home = home;
  for (const [parent, kids] of Object.entries(HOME_OF_CHILD)) for (const [k, home] of Object.entries(kids)) root.fields[parent].fields[k].home = home;
  root.fields.dispatch.fields.backlog.fields.exclude.home = "repo";
  return root;
}

export const SCHEMA = setHomes(obj({
  maintainers: list(str({ min: 1 }), { scope: "repo", default: [], doc: "GitHub logins whose signals count; @owner is the origin owner" }),
  identity: oneOf(["human", "app"], { scope: "policy", default: "human" }),
  appSlug: str({ scope: "policy", default: "" }),
  agentPrefix: bool({ scope: "repo", default: true }),
  guidance: str({ scope: "repo", default: "", max: GUIDANCE_MAX_LENGTH, noControl: true, doc: `repository guidance for agents: preferences only, at most ${GUIDANCE_MAX_LENGTH} characters, no control characters except newline and tab. It grants no authority. The engine puts it in the prompts of the implementer, planner, verifier, reviewer, follow-up and supervisor roles. The board intake prompt and the stand-alone skills read it too. Only the repository file .github/apm/config.yml sets it` }),
  handoverPreflight: bool({ scope: "repo", default: true, doc: "Add the advisory handover preflight to implementer implementation and reviewer-findings turns" }),
  skillPreflight: bool({ scope: "repo", default: true, doc: "Add the skill pre-check to the advisory handover preflight; without handoverPreflight: true it has no effect" }),
  promptLayoutExperiment: bool({ scope: "repo", default: false, doc: "Retired no-op from the concluded stable prompt prefix experiment (original layout is always used)" }),
  handoverRulesExperiment: bool({ scope: "repo", default: false, doc: "Run the handover rules A/B experiment: a stable hash gives each issue the control or treatment arm; only the treatment arm gets the evidence rules, and apm-flow corrections skips its test-evidence check only for the control arm. With false every implementer turn gets the rules and the check stays on" }),
  testContainer: obj({
    image: str({ min: 1, doc: "the container image that runs `commands.test`; not together with `dockerfile`; with neither, the kit builds `node:<major>` (the major of `engines.node` in package.json) plus git and python3" }),
    dockerfile: str({ min: 1, doc: "a repository-relative Dockerfile the kit builds for the test container; not together with `image`" }),
    setup: str({ min: 1, doc: "the command that installs the dependencies in the container before `commands.test`; default `commands.setup`, else `npm ci`" }),
    outputs: list(str({ min: 1 }), { doc: "repository-relative paths that the kit copies from the container back to the checkout after the run; nothing else is copied back; default none" }),
  }, { scope: "repo", doc: "the test container of `apm-flow test`: with this key (an empty mapping is valid) `apm-flow test` runs `commands.test` in a Linux container on a copy of the checkout; without it, on the host" }),
  assetBranch: str({ scope: "repo", default: DEFAULT_ASSET_BRANCH, pattern: ASSET_BRANCH_PATTERN }),
  branchPrefix: str({ scope: "repo", default: "agent/issue-", min: 1 }),
  worktreeDir: str({ scope: "repo", default: ".worktrees" }),
  worktreeSeeds: list(
    union([
      str({ min: 1 }),
      obj({ path: str({ min: 1 }), lockfiles: list(str({ min: 1 })) }, { required: ["path"] }),
    ]),
    { scope: "repo", default: [], doc: "repo-relative directories to clone from the primary checkout into new implementer worktrees with copy-on-write; each entry is a path string or { path, lockfiles }" },
  ),
  dependsPattern: str({ scope: "repo", default: "Depends on #(\\d+)" }),
  issueTypes: list(str(), { scope: "repo", default: [] }),
  intake: obj({
    state: str({ default: "Triage" }),
    guidance: str({ default: "" }),
    duplicateTitle: oneOf(DUPLICATE_TITLE_MODES, { default: "warn", doc: "how apm-flow request check and request file handle an open issue with the same normalized title: warn (default), error, or off" }),
  }, { scope: "repo", removed: ["language"] }),
  submit: obj({ language: str({ default: "en", pattern: "^[a-z]{2,3}(-[A-Za-z0-9]+)*$", doc: "the language of GitHub text and repository documents that agents and the board write for this repository (a BCP 47 tag such as en or zh-CN); it also picks the docSkills entry for a document with no language tag in its file name. The key belongs to the repository file .github/apm/config.yml: change it by PR, and apm-flow override add refuses it" }) }, { scope: "any" }),
  nativeStatus: bool({ scope: "repo", default: false }),
  commands: obj({ test: str({ default: "", doc: "the full test command (for example npm test or go test ./...). The kit has no default: the repository sets it. When it is empty, the implementer skips the full-test step before a handover with a warning, and apm-flow doctor warns" }), setup: str({ default: "" }), deploy: str({ default: "" }) }, { scope: "repo" }),
  checks: map(union([str({ min: 1 }), obj({ command: str({ min: 1 }), paths: list(str({ min: 1 }), { min: 1 }) }, { required: ["command", "paths"] })]), { scope: "repo", default: {}, keyPattern: "^[a-z][a-z0-9-]*$", doc: "the repository's own checks, name to one plain command (for example typecheck: go vet ./...), or to {command, paths} for a check that applies only when the diff touches one of the paths globs; the implementer runs them and its policy pre-allows them" }),
  verification: list(obj({ name: str({ min: 1, pattern: "^[a-z0-9][a-z0-9-]*$" }), paths: list(str({ min: 1 }), { min: 1 }), artifact: str({ min: 1 }), command: str({ min: 1 }), browser: bool({ default: false, doc: "true when the command starts a browser: new implementer work whose plan touches these paths is not given to a provider that cannot run one" }), capture: obj({ command: str({ min: 1, doc: "the script head of the capture command: `npm run <script>`, `node <file>` or `./<file>`" }), sources: list(str({ min: 1 }), { min: 1, doc: "repository-relative globs of the files that must equal the default branch byte for byte" }), flags: list(str({ pattern: "^--[a-z][a-z0-9-]*$" }), { default: [], doc: "long options the capture command may carry, each at most once, each with one value" }) }, { required: ["command", "sources"], doc: "how the Autopilot capture gate recognizes the capture of a `browser: true` entry; read from the default branch only" }) }, { required: ["name", "paths", "artifact", "command"] }), { scope: "repo", default: [], doc: "what a change under some paths must show: a unique name (the PR body's `Verification: <name>` section), the artifact the PR body carries and the one plain command that makes it (for example paths client/** and artifact Before/After screenshots from npm run screenshots); the verifier reads it, the implementer runs the command, and the broker treats it as a test" }),
  designSkills: obj({ primary: str({ default: "" }), secondary: list(str(), { default: [], max: 2 }) }, { scope: "any" }),
  docSkills: map(str(), { scope: "any", default: {}, keyPattern: "^[a-z]{2,3}(-[A-Za-z0-9]+)*$", doc: "language tag (en, zh-CN) to the writing skill for text in that language; an empty value turns that language off" }),
  docPaths: list(str({ min: 1, relPath: true }), { scope: "repo", default: DEFAULT_DOC_PATHS, doc: "repository-relative globs for files that count as repository documents for docSkills (for example docs/**, README*, CONTRIBUTING*); replaces the kit default, and an empty list selects no documents" }),
  selfReview: obj({
    enabled: bool({ default: false }),
    skill: str({ default: "ponytail-review", pattern: "^[A-Za-z0-9_][A-Za-z0-9_-]*(:[A-Za-z0-9_][A-Za-z0-9_-]*)*$" }),
  }, { scope: "any", doc: "When enabled, the implementer runs the selected skill before handover. The verifier checks the Self-review entry and skill trace." }),
  followUps: obj({ schedule: bool({ default: true, doc: "false stops all scheduled follow-up reports; `apm-flow follow-up report` still runs one on demand" }) }, { scope: "policy" }),
  schedule: obj({ jobs: list(oneOf(SCHEDULE_JOBS), { default: [] }), intervalMinutes: int({ default: 10, min: 1 }), reloadStalledPlugin: bool({ default: true, doc: "the report job reloads the APM plugin (`paseo plugin reload apm`) once when the engine has not ticked for 10 minutes; false leaves the reload to the maintainer" }) }, { scope: "policy" }),
  review: obj(
    {
      providers: list(str({ min: 1 }), { default: [], scope: "policy" }),
      maxReviewers: int({ default: 2, min: 1, scope: "policy" }),
      domains: list(obj({ name: str({ min: 1 }), paths: list(str(), { min: 1 }), focus: str() }, { required: ["name", "paths"] }), { default: DEFAULT_DOMAINS, scope: "repo" }),
      criticalPaths: list(str({ min: 1 }), { default: DEFAULT_CRITICAL_PATHS, scope: "repo", doc: "globs whose change needs at least one reviewer in the plan" }),
    },
    { scope: "any" },
  ),
  approveCommand: str({ scope: "repo", default: "/approve", pattern: "^\\S+$" }),
  report: obj({ language: str({ default: "en", pattern: "^[a-z]{2,3}(-[A-Za-z0-9]+)*$" }), timeZone: str({ doc: "IANA time zone or UTC. Default: host time zone." }) }, { scope: "policy" }),
  verifierMemory: str({ scope: "repo", default: ".github/apm/verifier-memory.md" }),
  board: obj({ unblockTo: str({ default: "Ready" }), verdictPattern: str({ default: "verdict|review" }), blockedTemplate: str({ default: "" }) }, { scope: "repo" }),
  dispatch: obj(
    {
      provider: str({ default: "claude", min: 1 }),
      providers: list(str({ min: 1 }), { default: [] }),
      roles: map(strOrList, { keys: DISPATCH_ROLES, default: {} }),
      permissionMode: oneOf(PERMISSION_MODES, { default: "accept-edits" }),
      maxOpenIssues: union([int({ min: 1 }), node("null")], { default: null, doc: "issues that may hold a bound implementer (running or standby) at once; null means twice the implementer cap" }),
      capacity: map(int({ min: 0 }), { keys: DISPATCH_ROLES, default: { implementer: 5 }, doc: "running agents allowed per role; implementer also bounds the default dispatch.backlog.maxPerRun" }),
      backlog: obj({
        enabled: bool({ default: true }),
        quotaPercent: num({ default: 70, min: 0, exclusiveMin: true, max: 100 }),
        maxPerRun: union([int({ min: 1 }), node("null")], { default: null }),
        exclude: list(str(), { default: [] }),
      }),
      nonBlocking: obj(
        {
          enabled: bool({ default: false, doc: "suspend runs and standby bindings waiting on user judgment past waitMinutes so the next Ready issue can start" }),
          waitMinutes: int({ default: 15, min: 1, max: 300, doc: "minutes a run or standby binding waits on user judgment before releasing its slot (1 to 300)" }),
        },
        { doc: "Non-blocking mode: release role capacity and maxOpenIssues slots when work waits on the maintainer past waitMinutes" },
      ),
    },
    { scope: "policy", removed: REMOVED_KEYS },
  ),
  balancer: obj(
    {
      enabled: bool({ default: false }),
      loadWeight: num({ default: 10, min: 0 }),
      unknownHeadroom: num({ default: 50, min: 0, max: 100 }),
    },
    { scope: "policy" },
  ),
  quota: obj(
    {
      enabled: bool({ default: false }),
      pausePercent: num({ default: 90, min: 0, exclusiveMin: true, max: 100 }),
      startWorkPercent: union([num({ min: 1, max: 100 }), node("null")], { default: null }),
      weeklyAskPercent: num({ default: 98, min: 0, exclusiveMin: true, max: 100 }),
      providers: map(obj({
        enabled: bool(),
        pausePercent: num({ min: 0, exclusiveMin: true, max: 100 }),
        startWorkPercent: union([num({ min: 1, max: 100 }), node("null")]),
        weeklyAskPercent: num({ min: 0, exclusiveMin: true, max: 100 }),
      }), { default: {} }),
    },
    { scope: "policy" },
  ),
  stats: obj({ prices: map(obj({ input: num({ min: 0 }), output: num({ min: 0 }), cacheRead: num({ min: 0 }), cacheWrite: num({ min: 0 }), cacheWrite1h: num({ min: 0 }) }), { default: {} }) }, { scope: "policy" }),
  providers: map(providerBlock, { scope: "policy", default: {} }),
  notify: list(str(), { scope: "policy", default: [] }),
  notifications: obj(
    {
      events: map(
        obj({
          channel: oneOf(NOTIFY_CHANNELS, { doc: "where this event goes: push runs the notify command, inbox only records it, off drops it (default: the catalog's channel, push)" }),
          modes: map(obj({ channel: oneOf(NOTIFY_CHANNELS) }, { required: ["channel"] }), { keys: SUPERVISOR_MODE_NAMES, doc: "a channel for this event while the supervisor is in that mode; it wins over channel" }),
          mergeWindow: str({ pattern: DURATION_PATTERN, doc: "equal notifications of this event inside this duration collapse into one (default: notifications.mergeWindow)" }),
        }),
        { keys: NOTIFY_EVENT_IDS, default: {}, doc: "rules for each event of the catalog (workflow/spec/notify.md)" },
      ),
      quietHours: union([obj({ from: str({ pattern: CLOCK_PATTERN }), to: str({ pattern: CLOCK_PATTERN }) }, { required: ["from", "to"] }), node("null")], { default: null, doc: "between from and to (HH:MM, local time in report.timeZone (default: host time zone), may cross midnight) a push goes to the inbox (null = no quiet hours)" }),
      mergeWindow: str({ default: "30m", pattern: DURATION_PATTERN, doc: "equal notifications inside this duration collapse into one (30s, 30m, 1h)" }),
      rateLimit: union([obj({ max: int({ min: 1 }), per: str({ pattern: DURATION_PATTERN }) }, { required: ["max", "per"] }), node("null")], { default: null, doc: "at most max pushes in each per duration; more go to the inbox (null = no limit)" }),
    },
    { scope: "policy", doc: "which notifications push, which only go to the inbox and which stay off (workflow/spec/notify.md)" },
  ),
  engine: obj({
    snapshotIdleWebhookMaxSeconds: int({ default: 3600, min: 1, doc: "maximum idle snapshot age in seconds with verified webhook delivery" }),
    snapshotIdleNoWebhookMaxSeconds: int({ default: 600, min: 1, doc: "maximum idle snapshot age in seconds without delivery or when the webhook needs repair" }),
    intervalSeconds: int({ default: 30, min: 5 }),
    minTickGapSeconds: int({ default: 10, min: 0, doc: "the engine host starts a tick of a repository at least this many seconds after the previous tick of that repository ended; nudges inside the gap share one tick at its end; 0 = no gap" }),
    cleanupArchivesPerTick: int({ default: 3, min: 1, doc: "how many leftover Paseo workspaces of closed issues one closed-issue cleanup sweep archives; the rest wait for the next tick" }),
    slowTickSeconds: int({ default: 60, min: 5, doc: "a tick that takes longer than this many seconds raises a slow-tick alert in apm-flow status, doctor and the board" }),
    startRetry: obj({
      count: int({ default: 2, min: 0, doc: "how many times the engine retries a worker start that failed on a connection error before the run fails and a stalled card opens; 0 turns the retry off" }),
      delaysSeconds: list(int({ min: 0 }), { default: [30, 120], doc: "seconds to wait before each retry; when count is larger than this list, the last delay repeats" }),
    }, { doc: "retry of a worker start that failed on a connection error" }),
    transportFault: obj({
      failures: int({ default: 3, min: 1, doc: "how many different runs must fail to start on a Paseo connection error inside the window before the engine records the host fault `paseo-transport` and opens one card for it, in place of one stalled card for each run" }),
      windowMinutes: int({ default: 10, min: 1, doc: "the window, in minutes, in which those failures count" }),
    }, { doc: "when repeated Paseo connection errors at worker start become one host fault" }),
    hostLoad: obj({
      enabled: bool({ default: true, doc: "false turns the host load guard off" }),
      maxCpuPercent: num({ default: 85, min: 0, exclusiveMin: true, max: 100, doc: "the busy share of the CPU, in percent, as a mean over the last minutes, above which the engine starts no new work" }),
      maxLoadPerCore: num({ default: 4, min: 0, exclusiveMin: true, doc: "the 5 minute load average divided by the number of cores above which the engine starts no new work; a coarse second limit, because many short processes raise the load average on a CPU that is not full" }),
      memoryPressure: oneOf(["warn", "critical", "off"], { default: "warn", doc: "the macOS kernel memory pressure level at or above which the engine starts no new work; off ignores memory pressure" }),
      holdMinutes: int({ default: 10, min: 1, doc: "how long the engine's host load pause lasts; the engine extends it while the host stays overloaded and removes it when the host recovers" }),
      fseventsdMaxMB: int({ default: 1024, min: 0, doc: "the resident memory of the macOS fseventsd daemon, in MB, above which apm-flow doctor and the board warn that `sudo killall fseventsd` is needed; a signal only, it pauses nothing; 0 turns the warning off" }),
      testSlots: union([int({ min: 0 }), node("null")], { default: null, doc: "how many `apm-flow test` runs (the full test of an implementer) execute at one time on the host; 0 turns the slot off; null gives one slot for each 6 cores, at least 1" }),
    }, { doc: "the host load guard: no new work while the host is overloaded" }),
  }, { scope: "policy" }),
  state: obj({ keepDays: int({ default: 30, min: 1, doc: "UTC days to keep events, runs, closed decisions, logs, stale signals, closed PR reviews, dead letters and test runs" }) }, { scope: "policy" }),
  verifier: obj({
    timeoutMinutes: num({ default: 20, min: 0, exclusiveMin: true }),
    failsTolerated: int({ default: 2, min: 0, doc: "how many verifier fails in a row on one PR the engine answers with a revise turn; the next fail opens a decision card (Rework, Approve anyway, Hold) in place of a revise turn; 0 opens the card on the first fail" }),
  }, { scope: "policy" }),
  supervisor: obj({
    provider: str(), model: str(), effort: oneOf(EFFORT_LEVELS),
    rotateAfterBriefs: int({ default: 20, min: 0, doc: "briefs after which the engine replaces its supervisor agent with a fresh one; 0 turns this trigger off" }),
    rotateAfterHours: num({ default: 12, min: 0, doc: "hours of age after which the engine replaces its supervisor agent with a fresh one; 0 turns this trigger off" }),
    delivery: obj({
      maxDeliveries: int({ default: 3, min: 1, max: 10, doc: "how many times the engine delivers one unacked supervisor event before the window ends (1 to 10)" }),
      windowMinutes: num({ default: 60, min: 0, exclusiveMin: true, doc: "minutes after the first delivery at which an unacked event becomes a dead letter; the pauses between deliveries double" }),
    }, { scope: "policy", doc: "the redelivery schedule of an unacked supervisor event and when it becomes a dead letter" }),
  }, { scope: "policy", doc: "the supervisor agent's provider, model (default: the provider's middle tier) and reasoning effort, and when the engine replaces its agent with a fresh one; the live mode (idle, copilot, autopilot) lives in runtime state (supervisor-mode.json)" }),
  permissions: obj(
    {
      rules: map(list(obj({ match: str({ min: 1 }), decision: oneOf(RULE_DECISIONS), id: str({ min: 1 }), until: str({ min: 1 }), reason: str(), by: str({ min: 1 }), at: str({ min: 1 }) }, { required: ["match", "decision"] }), { prepend: true }), { keys: RULE_KEYS, default: {}, doc: "ordered rules per role (`*` = every role), first match wins; a later layer's rules come first and the kit's defaults last. An item may carry id, until, reason, by and at. A rule past its until has no effect, and `*` rules come after the role's rules. An older apm-flow ignores until and rejects `*` (workflow/spec/config.md, workflow/spec/permissions.md)" }),
      askTimeout: union([str({ pattern: "^\\d+(\\.\\d+)?(s|m|h|d)$" }), node("null")], { default: "5m", doc: "notify once when a permission request has waited this long for the maintainer (30s, 5m, 1h; null = never)" }),
      askTimeoutFatal: union([str({ pattern: "^\\d+(\\.\\d+)?(s|m|h|d)$" }), node("null")], { default: "60m", doc: "notify a second time about a permission request that waited this long; the run keeps waiting (null = no second notification)" }),
      readable: list(str({ min: 1 }), { additive: true, default: [], doc: "absolute directories (or ~/…) every role may read, as it reads its worktree; never written or run from; credential directories stay denied (workflow/spec/permissions.md)" }),
      trustedDomains: list(str({ pattern: DOMAIN_PATTERN }), { additive: true, default: DEFAULT_TRUSTED_DOMAINS, doc: "host names (lowercase, no scheme, port, path or wildcard) whose https pages every role may fetch, with their subdomains; the kit lists official documentation and package-registry sites (workflow/spec/permissions.md)" }),
      loopbackPorts: list(int({ min: 1, max: 65535 }), { additive: true, default: [], doc: "TCP ports (1 to 65535) on loopback (127.0.0.1, [::1], localhost) that the implementer may reach with curl; never list a board, webhook or Paseo daemon port (6767, 8787, 8790 and PASEO_LISTEN are always refused) (workflow/spec/permissions.md)" }),
      policies: map(list(oneOf(CAPABILITY_NAMES)), { keys: POLICY_NAMES, default: {}, doc: "replace a role policy's capability list (workflow/spec/permissions.md)" }),
      repeatedAllows: obj(
        {
          threshold: int({ default: 3, min: 1, doc: "Number of once answers for the same role and shape before a rule-gap card opens" }),
          window: union([str({ pattern: "^\\d+(\\.\\d+)?(s|m|h|d)$" }), node("null")], { default: "24h", doc: "Time window for once answers. Set null to disable detection." }),
        },
        { doc: "Propose a local allow entry for repeated once answers to rule gaps" },
      ),
      repeatedDenials: obj(
        {
          threshold: int({ default: 2, min: 1, doc: "identical rule-gap broker denials (needs:, or policy: of a capability not forbidden outright) for the same role and shape within the window before opening one rule-gap decision card" }),
          window: union([str({ pattern: "^\\d+(\\.\\d+)?(s|m|h|d)$" }), node("null")], { default: "24h", doc: "rolling window in which repeated denials count (30s, 5m, 24h, 7d; null = disable). An Ignore answer holds past it" }),
        },
        { doc: "detect repeated identical rule-gap broker denials (not deliberate forbidden-capability, kit, configured or manifest denies) and raise one rule-gap decision card per (role, shape)" },
      ),
    },
    { scope: "policy" },
  ),
  mcp: obj({
    servers: map(obj({
      type: oneOf(MCP_SERVER_TYPES, { doc: "stdio starts `command`; http and sse connect to `url`" }),
      command: str({ min: 1, doc: "stdio only: the program to start" }),
      args: list(str(), { doc: "stdio only: its arguments" }),
      url: str({ min: 1, doc: "http and sse only: an http or https URL" }),
      env: list(str({ pattern: ENV_NAME_PATTERN }), { doc: "stdio only: names of environment variables of the engine process. The engine reads each value at agent start and never stores it" }),
      headers: map(str({ pattern: ENV_NAME_PATTERN }), { keyPattern: HEADER_NAME_PATTERN, doc: "http and sse only: header name to the name of an environment variable of the engine process that holds the full header value" }),
      roles: list(oneOf(DISPATCH_ROLES), { min: 1, doc: `the roles that get the server (default: ${MCP_DEFAULT_ROLES.join(", ")})` }),
      enabled: bool({ default: true, doc: "false keeps the entry and passes it to no agent" }),
    }, { required: ["type"] }), { default: {}, keyPattern: MCP_SERVER_NAME_PATTERN, doc: "server name to entry. The engine passes the enabled servers of a role to Paseo as mcpServers when it starts an agent. Values of secrets stay in the engine environment: the config holds variable names only. Only settings.yml (and repos.<owner/repo> there) sets it" }),
  }, { scope: "policy", doc: "MCP servers that the engine gives to agents at start (workflow/spec/config.md)" }),
  labels: list(
    obj({ name: str({ min: 1 }), group: oneOf(LABEL_GROUPS), color: str({ pattern: "^[0-9a-fA-F]{6}$" }), description: str(), aliases: list(str()) }, { required: ["name"] }),
    { scope: "repo", default: [] },
  ),
}));

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// The configured checks as [{ name, command, paths }]: `paths` is null for a check that applies to every change, and
// the globs for a path-scoped one ({command, paths}). Entries without a command are dropped; validation reports them.
export function checkEntries(checks) {
  if (!isObj(checks)) return [];
  return Object.entries(checks).flatMap(([name, v]) => {
    const command = isObj(v) ? v.command : v;
    if (typeof command !== "string" || !command.trim()) return [];
    const paths = isObj(v) && Array.isArray(v.paths) ? v.paths.filter((g) => typeof g === "string" && g.trim()) : null;
    return [{ name, command: command.trim(), paths }];
  });
}
// A key is dotted parts. A part with a dot in it is quoted: a["b.c"].d or a."b.c".d. Keys with no quote split as before.
export function splitKey(key) {
  if (Array.isArray(key)) return key;
  const s = String(key);
  if (!/["[\]]/.test(s)) return s.split(".").filter(Boolean);
  const parts = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === ".") i++;
    else if (s[i] === "[" && s[i + 1] === '"') {
      const end = s.indexOf('"]', i + 2);
      if (end < 0) return s.split(".").filter(Boolean);
      parts.push(s.slice(i + 2, end));
      i = end + 2;
    } else if (s[i] === '"') {
      const end = s.indexOf('"', i + 1);
      if (end < 0) return s.split(".").filter(Boolean);
      parts.push(s.slice(i + 1, end));
      i = end + 1;
    } else {
      let j = i;
      while (j < s.length && s[j] !== "." && !(s[j] === "[" && s[j + 1] === '"')) j++;
      parts.push(s.slice(i, j));
      i = j;
    }
  }
  return parts;
}
// The printed form: a part with a dot or a quote is written ["…"], so splitKey reads it back. A list index such as providers[1] stays plain.
export const joinKey = (parts) => parts.map((p, i) => (/[."]/.test(p) ? `["${p}"]` : i ? `.${p}` : p)).join("");
// True when child is a key below parent (compared by parts, so the printed form does not matter).
export function isBelow(child, parent) {
  const c = splitKey(child);
  const p = splitKey(parent);
  return c.length > p.length && p.every((x, i) => x === c[i]);
}

// The schema node for a dotted key, following object fields, map values and the object variant of a union. null
// when the key is not in the schema. The scope is inherited from the nearest ancestor that sets one.
export function nodeAt(key, root = SCHEMA) {
  let n = root;
  let scope = root.scope;
  let home = root.home;
  for (const part of splitKey(key)) {
    if (n.t === "union") n = n.variants.find((v) => v.t === "object" || v.t === "map") || n;
    if (n.t === "object" && n.fields[part]) n = n.fields[part];
    else if (n.t === "object" && n.open) n = any();
    else if (n.t === "map") n = n.values;
    else if (n.t === "any") return { ...n, scope: n.scope ?? scope, home: n.home ?? home };
    else return null;
    if (n.scope) scope = n.scope;
    if (n.home) home = n.home;
  }
  return { ...n, scope: n.scope ?? scope, home: n.home ?? home };
}

export const scopeOf = (key) => nodeAt(key)?.scope ?? "any";

export const HOMES = ["repo", "settings", "profile"];
// For each home, the file and the command that changes a key there (P2). `<key>` is replaced in the message.
export const HOME_FILES = {
  repo: { file: ".github/apm/config.yml", writer: "Change it there by PR." },
  settings: { file: "settings.yml", writer: "Use apm-flow settings set <key> <value>." },
  profile: { file: "a machine profile", writer: "Use apm-flow profile set <key> <value>." },
};
// The home of a key: its own, or the home of the nearest ancestor that has one. undefined for a key that is not in
// the schema, and for `review` and `permissions` themselves (each of their children has a home).
export const homeOf = (key) => nodeAt(key)?.home;

// The keys of `repos.<owner/repo>` in settings.yml (P4). A leaf entry takes its whole subtree.
export const REPO_SETTINGS_KEYS = [
  "identity", "appSlug", "notifications",
  "engine.intervalSeconds", "engine.minTickGapSeconds", "engine.slowTickSeconds", "engine.cleanupArchivesPerTick", "engine.startRetry", "engine.transportFault",
  "engine.snapshotIdleWebhookMaxSeconds", "engine.snapshotIdleNoWebhookMaxSeconds",
  "verifier", "schedule", "followUps", "state.keepDays", "dispatch.nonBlocking",
  "permissions.readable", "permissions.loopbackPorts", "permissions.policies", "mcp.servers",
];
const REPO_NAME_PATTERN = "^[^/\\s]+/[^/\\s]+$";
// `experiments` is not a config key. The only grant is repos.<owner/repo>.experiments.eva in settings.yml, edited by hand
// and read by workflow/lib/eva-gate.mjs. Every layer drops the key before the merge, so the effective config never holds it.
export const EXPERIMENTS_KEY = "experiments";
export const EXPERIMENTS_WARNING = "experiments: ignored. The only home of experiment grants is repos.<owner/repo>.experiments in settings.yml. Edit that file by hand: no apm-flow command writes it";
export const EXPERIMENTS_REFUSAL = "experiment grants are not written by apm-flow. Edit repos.<owner/repo>.experiments in settings.yml by hand";
// The mapping without its `experiments` key.
export const withoutExperiments = (raw) => (raw && typeof raw === "object" && !Array.isArray(raw) && EXPERIMENTS_KEY in raw ? Object.fromEntries(Object.entries(raw).filter(([k]) => k !== EXPERIMENTS_KEY)) : raw);
// The two keys that only settings.yml has (P3, P4); they are not keys of the effective config.
export const SETTINGS_PROFILES = obj({ default: str({ min: 1 }), repos: map(str({ min: 1 }), { keyPattern: REPO_NAME_PATTERN }) }, { doc: "profile selection: the default profile and one profile for each repository" });
export const SETTINGS_REPOS = map(obj({}, { open: true }), { keyPattern: REPO_NAME_PATTERN, doc: "repos.<owner/repo>: the keys of REPO_SETTINGS_KEYS, with a value for one repository" });

// Layer 0: every default the schema declares, nested.
export function kitDefaults(n = SCHEMA) {
  if (n.t !== "object" || n.default !== undefined) return structuredClone(n.default);
  const out = {};
  for (const [k, f] of Object.entries(n.fields)) if (hasDefaults(f)) out[k] = kitDefaults(f);
  return out;
}
const hasDefaults = (n) => n.default !== undefined || (n.t === "object" && Object.values(n.fields).some(hasDefaults));

// Levenshtein distance, for "did you mean" on unknown keys.
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
export function suggest(word, candidates) {
  let best = null;
  for (const c of candidates) {
    const dist = distance(word.toLowerCase(), c.toLowerCase());
    if (dist <= Math.max(1, Math.floor(c.length / 3)) && (!best || dist < best.dist)) best = { c, dist };
  }
  return best?.c ?? null;
}

const typeName = (n) =>
  n.t === "enum" ? `one of ${n.values.join(", ")}` : n.t === "list" ? "a list" : n.t === "object" || n.t === "map" ? "a mapping" : n.t === "union" ? n.variants.map(typeName).join(" or ") : n.t === "integer" ? "a whole number" : `a ${n.t}`;

// Checks one value against a node. Returns { errors, warnings } of "key: message" strings. Unknown keys are warnings
// (with a suggestion when one is close); a wrong type is an error.
export function validateValue(value, n = SCHEMA, at = []) {
  const errors = [];
  const warnings = [];
  const where = at.length ? joinKey(at) : "(root)";
  const check = (v, nd, path) => {
    const r = validateValue(v, nd, path);
    errors.push(...r.errors);
    warnings.push(...r.warnings);
    return r.errors.length === 0;
  };
  if (value === undefined) return { errors, warnings };
  if (where === "report.timeZone") {
    const { warning } = resolveTimeZone(value);
    if (warning) warnings.push(warning);
    return { errors, warnings };
  }
  // A whole config: a renamed key is a warning, and its value is checked under the new name.
  if (n === SCHEMA && !at.length) {
    const r = applyRenamedKeys(value);
    warnings.push(...r.warnings);
    value = r.raw;
  }
  CHECKS[n.t]?.(value, n, { errors, warnings, where, at, check });
  return { errors, warnings };
}

// The check of each node tag: (value, node, { errors, warnings, where, at, check }). It pushes what it finds; `check`
// checks a child value and says whether it passed. A tag with no handler checks nothing.
const checkString = (value, n, { errors, where }) => {
  if (typeof value !== "string") errors.push(`${where}: ${typeName(n)}, not ${JSON.stringify(value)}`);
  else if (n.min && value.length < n.min) errors.push(`${where}: must not be empty`);
  else if (n.relPath && (!value.trim() || !safeRelPath(value))) errors.push(`${where}: "${value}" must be a non-empty relative glob inside the repository (no absolute paths, .., or .git)`);
  else if (n.max !== undefined && tooLong(value, n.max)) errors.push(`${where}: at most ${n.max} characters`);
  else if (n.noControl && hasControlChar(value)) errors.push(`${where}: ${NO_CONTROL_MESSAGE}`);
  else if (n.pattern && !new RegExp(n.pattern).test(value)) errors.push(`${where}: "${value}" does not match ${n.pattern}`);
};
const checkNumber = (value, n, { errors, where }) => {
  const ok = typeof value === "number" && Number.isFinite(value) && (n.t === "number" || Number.isInteger(value));
  if (!ok) errors.push(`${where}: ${typeName(n)}`);
  else if (n.min !== undefined && (n.exclusiveMin ? value <= n.min : value < n.min)) errors.push(`${where}: at least ${n.exclusiveMin ? `more than ${n.min}` : n.min}`);
  else if (n.max !== undefined && value > n.max) errors.push(`${where}: at most ${n.max}`);
};
const checkList = (value, n, { errors, where, at, check }) => {
  if (!Array.isArray(value)) return errors.push(`${where}: ${typeName(n)}`);
  if (n.min && value.length < n.min) errors.push(`${where}: at least ${n.min} item(s)`);
  if (n.max !== undefined && value.length > n.max) errors.push(`${where}: at most ${n.max} item(s)`);
  value.forEach((v, i) => check(v, n.items, [...at.slice(0, -1), `${at.at(-1) ?? ""}[${i}]`]));
};
const checkObject = (value, n, { errors, warnings, where, at, check }) => {
  if (!isObj(value)) return errors.push(`${where}: ${typeName(n)}`);
  for (const k of n.required || []) if (value[k] === undefined) errors.push(`${joinKey([...at, k])}: required`);
  for (const [k, v] of Object.entries(value)) {
    if (n.fields[k]) check(v, n.fields[k], [...at, k]);
    else if (n.removed?.includes(k) && STALE_KEYS[joinKey([...at, k])]) errors.push(STALE_KEYS[joinKey([...at, k])]);
    else if (RETIRED_KEYS[joinKey([...at, k])]) warnings.push(RETIRED_KEYS[joinKey([...at, k])]);
    else if (!at.length && k === EXPERIMENTS_KEY) warnings.push(EXPERIMENTS_WARNING);
    else if (!n.open) {
      const s = suggest(k, Object.keys(n.fields));
      warnings.push(`${joinKey([...at, k])}: unknown key${s ? ` (did you mean ${joinKey([...at, s])}?)` : ""}`);
    }
  }
};
const checkMap = (value, n, { errors, where, at, check }) => {
  if (!isObj(value)) return errors.push(`${where}: ${typeName(n)}`);
  for (const [k, v] of Object.entries(value)) {
    if (n.keys && !n.keys.includes(k)) {
      const s = suggest(k, n.keys);
      errors.push(`${joinKey([...at, k])}: "${k}" is not one of ${n.keys.join(", ")}${s ? ` (did you mean ${s}?)` : ""}`);
    }
    if (n.keyPattern && !new RegExp(n.keyPattern).test(k)) errors.push(`${joinKey([...at, k])}: the name "${k}" must match ${n.keyPattern}`);
    check(v, n.values, [...at, k]);
  }
};
const checkUnion = (value, n, { errors, warnings, where, at }) => {
  const tries = n.variants.map((vn) => validateValue(value, vn, at));
  const ok = tries.find((r) => !r.errors.length);
  if (ok) return warnings.push(...ok.warnings);
  const shaped = tries.find((r, i) => sameShape(value, n.variants[i]));
  if (!shaped) return errors.push(`${where}: ${typeName(n)}`);
  errors.push(...shaped.errors);
  warnings.push(...shaped.warnings);
};
const CHECKS = {
  null: (value, n, { errors, where }) => {
    if (value !== null) errors.push(`${where}: must be null`);
  },
  string: checkString,
  boolean: (value, n, { errors, where }) => {
    if (typeof value !== "boolean") errors.push(`${where}: true or false`);
  },
  integer: checkNumber,
  number: checkNumber,
  enum: (value, n, { errors, where }) => {
    if (!n.values.includes(value)) errors.push(`${where}: ${typeName(n)}, not ${JSON.stringify(value)}`);
  },
  list: checkList,
  object: checkObject,
  map: checkMap,
  union: checkUnion,
};
const sameShape = (v, n) => (n.t === "object" || n.t === "map" ? isObj(v) : n.t === "list" ? Array.isArray(v) : n.t === "string" ? typeof v === "string" : false);

// Keys present in a layer whose scope does not belong there: repository facts in a profile, for example.
export function misplacedKeys(value, allowed, n = SCHEMA, at = [], inherited = n.scope) {
  const out = [];
  if (!isObj(value)) return out;
  const fields = n.t === "object" ? n.fields : null;
  const variant = n.t === "union" ? n.variants.find((v) => v.t === "object") : null;
  if (variant) return misplacedKeys(value, allowed, variant, at, n.scope ?? inherited);
  if (!fields) return out;
  for (const [k, v] of Object.entries(value)) {
    const f = fields[k];
    if (!f) continue;
    const scope = f.scope ?? inherited ?? "any";
    const hasChildScopes = f.t === "object" && Object.values(f.fields).some((x) => x.scope);
    if (hasChildScopes && isObj(v)) out.push(...misplacedKeys(v, allowed, f, [...at, k], scope));
    else if (scope !== "any" && !allowed.includes(scope)) out.push(joinKey([...at, k]));
  }
  return out;
}

// True when a node below this one sets its own home, so a value of this node needs a walk into its children.
function hasChildHomes(n) {
  if (n.t === "union") return n.variants.some(hasChildHomes);
  const children = { object: () => Object.values(n.fields), map: () => [n.values] }[n.t]?.() ?? [];
  return children.some((f) => f.home || hasChildHomes(f));
}

// Keys present in a file of one home that belong to another home (P2). It goes into a mixed parent (`review`,
// `permissions`, `dispatch`), into a map (`providers`) and into a provider pool, as far as a child has its own home.
// Returns the dotted keys. Keys that are not in the schema are not its concern: validateValue reports them.
export function misplacedByHome(value, home, n = SCHEMA, at = [], inherited = n.home) {
  const out = [];
  if (n.t === "union") n = n.variants.find((v) => v.t === "object" || v.t === "map") ?? n;
  if (!isObj(value) || (n.t !== "object" && n.t !== "map")) return out;
  for (const [k, v] of Object.entries(value)) {
    const f = n.t === "object" ? n.fields[k] : n.values;
    if (!f) continue;
    const h = f.home ?? inherited;
    if (isObj(v) && hasChildHomes(f)) out.push(...misplacedByHome(v, home, f, [...at, k], h));
    else if (h && h !== home) out.push(joinKey([...at, k]));
  }
  return out;
}

// The keys that a value reaches whose home is `home`, as dotted keys. `at` is where the value sits (a runtime override
// of `dispatch.backlog` with {exclude: [x]} reaches `dispatch.backlog.exclude`).
export function keysOfHome(value, home, at = "") {
  const wrapped = splitKey(at).reduceRight((v, k) => ({ [k]: v }), value);
  // The walk stops at the nearest node that has no child homes, which can be an ancestor of `at`: report `at` then.
  return misplacedByHome(wrapped, "").filter((k) => homeOf(k) === home).map((k) => (at === k || at.startsWith(`${k}.`) ? at : k));
}

// The keys of a `repos.<owner/repo>` entry that REPO_SETTINGS_KEYS does not accept, as dotted keys.
function offAllowlist(value, at = []) {
  const out = [];
  if (!isObj(value)) return out;
  for (const [k, v] of Object.entries(value)) {
    const key = joinKey([...at, k]);
    if (REPO_SETTINGS_KEYS.includes(key)) continue;
    if (REPO_SETTINGS_KEYS.some((a) => a.startsWith(`${key}.`)) && isObj(v)) out.push(...offAllowlist(v, [...at, k]));
    else out.push(key);
  }
  return out;
}

const homeMessage = (label, key, home) => {
  const { file, writer } = HOME_FILES[home];
  return `${label}: ${key} has its home in ${file}. ${writer.replace("<key>", key)}`;
};

// Checks the raw mapping of one file of the planned layout (P2, P3, P4). `home` is the home the file holds and
// `label` names the file in each message (for example "profile top3" or "settings.yml"). It runs validateValue, then
// refuses each key whose home is another file, naming that file and the command that writes it. `profiles` and
// `repos` belong to settings.yml only: there they are checked on their own, in any other file they are errors.
// Returns { errors, warnings }. Nothing calls it yet; the loader and the writers join it in later changes.
export function validateHomeFile(raw, { home, label }) {
  const errors = [];
  const warnings = [];
  if (!isObj(raw)) return { errors: [`${label}: a mapping`], warnings };
  const { profiles, repos, ...rest } = raw;
  const r = validateValue(rest);
  errors.push(...r.errors.map((e) => `${label}: ${e}`));
  warnings.push(...r.warnings.map((w) => `${label}: ${w}`));
  for (const key of misplacedByHome(rest, home)) errors.push(homeMessage(label, key, homeOf(key)));
  if (home !== "settings") {
    if (profiles !== undefined) errors.push(`${label}: profiles has its home in settings.yml. Use apm-flow profile use <name>.`);
    if (repos !== undefined) errors.push(`${label}: repos has its home in settings.yml. Use apm-flow settings set repos.<owner/repo>.<key> <value>.`);
    return { errors, warnings };
  }
  if (profiles !== undefined) {
    const p = validateValue(profiles, SETTINGS_PROFILES, ["profiles"]);
    errors.push(...p.errors.map((e) => `${label}: ${e}`));
    warnings.push(...p.warnings.map((w) => `${label}: ${w}`));
  }
  if (repos !== undefined) {
    const p = validateValue(repos, SETTINGS_REPOS, ["repos"]);
    errors.push(...p.errors.map((e) => `${label}: ${e}`));
    warnings.push(...p.warnings.map((w) => `${label}: ${w}`));
    if (isObj(repos))
      for (const [repo, whole] of Object.entries(repos)) {
        // The experiments node is the one key of an entry that the gate checks (workflow/lib/eva-gate.mjs).
        const entry = withoutExperiments(whole);
        const e = validateValue(entry);
        errors.push(...e.errors.map((m) => `${label}: repos.${repo}: ${m}`));
        warnings.push(...e.warnings.map((m) => `${label}: repos.${repo}: ${m}`));
        for (const key of offAllowlist(entry)) errors.push(`${label}: repos.${repo}.${key} is not a key that a repository can change. Set ${key} at the top level of settings.yml, or in the home of ${key}.`);
      }
  }
  return { errors, warnings };
}

// Run-policy coherence (4.3): a role's provider is allowed; review providers are allowed; parseOnly providers never
// receive work. `config` is the merged config (defaults filled or not). Returns error strings.
export function coherence(config, env = process.env) {
  const errors = [];
  const d = config?.dispatch || {};
  const providers = isObj(config?.providers) ? config.providers : {};
  const base = (t) => String(t).split(":")[0];
  const parseOnly = new Set(Object.entries(providers).filter(([, p]) => isObj(p) && p.parseOnly === true).map(([k]) => k));
  const allowed = Array.isArray(d.providers) && d.providers.length ? d.providers : d.provider ? [d.provider] : [];
  const allowedBases = new Set(allowed.map(base));
  const inAllowed = (t) => allowed.includes(t) || (!String(t).includes(":") && allowedBases.has(t)) || allowed.includes(base(t));
  for (const p of allowed) if (parseOnly.has(base(p))) errors.push(`dispatch.providers: "${p}" is parseOnly and never receives work`);
  if (isObj(d.roles))
    for (const [role, v] of Object.entries(d.roles))
      for (const t of Array.isArray(v) ? v : [v]) {
        if (typeof t !== "string") continue;
        if (parseOnly.has(base(t))) errors.push(`dispatch.roles.${role}: "${t}" is parseOnly and never receives work`);
        else if (Array.isArray(d.providers) && d.providers.length && !inAllowed(t)) errors.push(`dispatch.roles.${role}: "${t}" is not in dispatch.providers (${d.providers.join(", ")}; apm-flow profile drop-provider <provider> removes a provider everywhere)`);
      }
  // A check becomes a pre-allowed command prefix: it must be one plain command (the pattern of agysettings.mjs commandValueWarnings).
  if (config?.checks !== undefined && !isObj(config.checks)) errors.push("checks: must be a mapping of name to command");
  else if (isObj(config?.checks))
    for (const [name, raw] of Object.entries(config.checks)) {
      const cmd = isObj(raw) ? raw.command : raw;
      const at = isObj(raw) ? `checks.${name}.command` : `checks.${name}`;
      if (typeof cmd !== "string" || !cmd.trim()) errors.push(`${at}: must be a non-empty command`);
      else if (/[&;|`<>()\n]|\$\(/.test(cmd)) errors.push(`${at}: "${cmd}" must be one plain command (no &, ;, |, backticks, redirects, parentheses or $( )`);
    }
  // A verification command is classified as a test by the broker: one plain command, like a check.
  if (Array.isArray(config?.verification)) {
    const seen = new Set();
    config.verification.forEach((v, i) => {
      if (typeof v?.name === "string") {
        if (seen.has(v.name)) errors.push(`verification[${i}].name: "${v.name}" is already used by another entry`);
        seen.add(v.name);
      }
    });
    config.verification.forEach((v, i) => {
      const cmd = v?.command;
      if (typeof cmd === "string" && /[&;|`<>()\n]|\$\(/.test(cmd)) errors.push(`verification[${i}].command: "${cmd}" must be one plain command (no &, ;, |, backticks, redirects, parentheses or $( )`);
      if (v?.capture !== undefined) {
        if (v.browser !== true) errors.push(`verification[${i}].capture: only an entry with browser: true can declare a capture`);
        const c = v.capture;
        if (typeof c?.command === "string" && /[&;|`<>()\n]|\$\(/.test(c.command)) errors.push(`verification[${i}].capture.command: "${c.command}" must be one plain command (no &, ;, |, backticks, redirects, parentheses or $( )`);
        if (Array.isArray(c?.sources)) c.sources.forEach((g, j) => {
          if (typeof g === "string" && (!safeRelPath(g) || g.includes("\\") || /^\.apm(?:\/|$)/.test(g))) errors.push(`verification[${i}].capture.sources[${j}]: "${g}" must be a relative glob inside the repository (no absolute paths, .., .git, .apm or backslash)`);
        });
      }
    });
  }
  if (Array.isArray(config?.worktreeSeeds)) {
    config.worktreeSeeds.forEach((entry, i) => {
      if (typeof entry === "string") {
        if (!safeRelPath(entry)) errors.push(`worktreeSeeds[${i}]: "${entry}" must be a relative path inside the repository (no absolute paths, .., or .git)`);
      } else if (isObj(entry)) {
        if (typeof entry.path === "string" && !safeRelPath(entry.path)) errors.push(`worktreeSeeds[${i}].path: "${entry.path}" must be a relative path inside the repository (no absolute paths, .., or .git)`);
        if (Array.isArray(entry.lockfiles)) {
          entry.lockfiles.forEach((lf, j) => {
            if (typeof lf === "string" && !safeRelPath(lf)) errors.push(`worktreeSeeds[${i}].lockfiles[${j}]: "${lf}" must be a relative path inside the repository (no absolute paths, .., or .git)`);
          });
        }
      }
    });
  }
  if (isObj(config?.testContainer)) {
    const tc = config.testContainer;
    if (tc.image !== undefined && tc.dockerfile !== undefined) errors.push("testContainer: set image or dockerfile, not both");
    // A value with a leading dash would be read as an option of `docker run`, not as the image.
    if (typeof tc.image === "string" && tc.image && !/^[A-Za-z0-9][^\s]*$/.test(tc.image)) errors.push(`testContainer.image: "${tc.image}" must be an image reference (no leading "-", no whitespace)`);
    if (typeof tc.dockerfile === "string" && !safeRelPath(tc.dockerfile)) errors.push(`testContainer.dockerfile: "${tc.dockerfile}" must be a relative path inside the repository (no absolute paths, .., or .git)`);
    if (Array.isArray(tc.outputs)) {
      tc.outputs.forEach((p, i) => {
        if (typeof p === "string" && !safeRelPath(p)) errors.push(`testContainer.outputs[${i}]: "${p}" must be a relative path inside the repository (no absolute paths, .., or .git)`);
      });
    }
  }
  if (Array.isArray(config?.permissions?.loopbackPorts)) {
    const reserved = new Set(reservedLoopbackPorts(env));
    config.permissions.loopbackPorts.forEach((p, i) => {
      if (typeof p === "number" && Number.isInteger(p)) {
        if (p < 1 || p > 65535) errors.push(`permissions.loopbackPorts[${i}]: port ${p} must be between 1 and 65535`);
        else if (reserved.has(p)) errors.push(`permissions.loopbackPorts[${i}]: port ${p} is reserved (board, webhook or Paseo daemon port)`);
      }
    });
  }
  errors.push(...mcpServerErrors(config?.mcp?.servers));
  const rp = config?.review?.providers;
  if (Array.isArray(rp))
    for (const t of rp) {
      if (parseOnly.has(base(t))) errors.push(`review.providers: "${t}" is parseOnly and never receives work`);
      else if (Array.isArray(d.providers) && d.providers.length && !inAllowed(t)) errors.push(`review.providers: "${t}" is not in dispatch.providers (${d.providers.join(", ")}; apm-flow profile drop-provider <provider> removes a provider everywhere)`);
    }
  return errors;
}

// JSON Schema (draft 2020-12) for editors and docs; workflow/spec/config.schema.json is generated from it.
export function toJsonSchema(n = SCHEMA, top = true) {
  const meta = {};
  if (n.doc) meta.description = n.doc;
  if (n.default !== undefined) meta.default = n.default;
  const out = JSON_SCHEMAS[n.t]?.(n);
  if (n.scope) out["x-apm-scope"] = n.scope;
  if (n.home) out["x-apm-home"] = n.home;
  const res = { ...out, ...meta };
  return top ? { $schema: "https://json-schema.org/draft/2020-12/schema", $id: "https://github.com/Frees0u1/apm/workflow/spec/config.schema.json", title: "APM configuration (one layer)", ...res } : res;
}

// The JSON Schema of each node tag (the children go through `toJsonSchema`).
const lowerBound = (n) => (n.exclusiveMin ? { exclusiveMinimum: n.min } : { minimum: n.min });
const numberSchema = (n) => ({ type: n.t, ...(n.min !== undefined ? lowerBound(n) : {}), ...(n.max !== undefined ? { maximum: n.max } : {}) });
const propertyNames = (n) => {
  if (n.keys) return { propertyNames: { enum: n.keys } };
  return n.keyPattern ? { propertyNames: { pattern: n.keyPattern } } : {};
};
const JSON_SCHEMAS = {
  any: () => ({}),
  null: () => ({ type: "null" }),
  string: (n) => {
    const pattern = n.pattern ?? (n.noControl ? NO_CONTROL_PATTERN : undefined);
    return { type: "string", ...(n.min ? { minLength: n.min } : {}), ...(n.max !== undefined ? { maxLength: n.max } : {}), ...(pattern ? { pattern } : {}) };
  },
  boolean: () => ({ type: "boolean" }),
  integer: numberSchema,
  number: numberSchema,
  enum: (n) => ({ enum: n.values }),
  list: (n) => ({ type: "array", items: toJsonSchema(n.items, false), ...(n.min ? { minItems: n.min } : {}), ...(n.max !== undefined ? { maxItems: n.max } : {}) }),
  object: (n) => ({ type: "object", properties: Object.fromEntries(Object.entries(n.fields).map(([k, f]) => [k, toJsonSchema(f, false)])), ...(n.required ? { required: n.required } : {}) }),
  map: (n) => ({ type: "object", additionalProperties: toJsonSchema(n.values, false), ...propertyNames(n) }),
  union: (n) => ({ anyOf: n.variants.map((v) => toJsonSchema(v, false)) }),
};

// Snapshot of a live run cancelled by a hard off (`pause --now`), kept on the pause entry so `resume` can requeue it.
export const STOPPED_RUN = obj({
  run: str({ min: 1 }),
  role: str({ min: 1 }),
  phase: union([str(), node("null")]),
  issue: union([int({ min: 1 }), node("null")]),
  pr: union([int({ min: 1 }), node("null")]),
  attempt: int({ min: 1 }),
  provider: union([str(), node("null")]),
  agentId: union([str(), node("null")]),
  backendKind: union([str(), node("null")]),
});

// Runtime entries (4.4): typed, expiring. `until` is an ISO time or a condition {labelled: "<glob>"}.
export const RUNTIME_ENTRY = obj({
  id: str({ min: 1 }),
  kind: oneOf(RUNTIME_KINDS),
  at: str({ min: 1 }),
  by: str({ min: 1 }),
  reason: str(),
  until: union([str({ min: 1 }), obj({ labelled: str({ min: 1 }) }), node("null")]),
  scope: any(),
  key: str({ min: 1 }),
  value: any(),
  provider: str(),
  drain: bool(),
  noNew: bool(),
  autoResumeOnQuota: bool(),
  quotaArmed: bool(),
  quotaTargets: list(str()),
  hard: bool(),
  stopped: list(STOPPED_RUN),
  paused: bool(),
  closing: bool(),
  state: str(),
  waitFor: list(int({ min: 1 })),
  issue: int({ min: 1 }),
  pr: int({ min: 1 }),
  text: str(),
  run: str({ min: 1 }),
  role: str({ min: 1 }),
  // A stall hold that lifts itself (decide <id> hold --on <signal>): the signal it waits for, the decision that set it
  // and the stall it retries when it fires.
  release: obj({ signal: str({ min: 1 }), target: union([int({ min: 1 }), node("null")]), since: str({ min: 1 }) }),
  decision: str({ min: 1 }),
  stall: obj({ key: str({ min: 1 }), at: any() }),
});

// Per-kind required fields, beyond id, kind, at and by.
export const RUNTIME_REQUIRED = { override: ["key", "value"], pause: [], hold: [], defer: ["issue"], rule: ["text"], "unattended-allow": ["until", "reason"], drain: ["provider"] };

// repoFile (a new entry): the repository file of the checkout, in the order of P6. With it, an override of a key whose
// home is `repo` is refused too (P7). An entry that is already recorded passes without it, so it can still be extended.
export const isMcpKey = (key) => splitKey(key)[0] === "mcp";
export function overridesZone(key, value) {
  return key === "report.timeZone" || (key === "report" && value?.timeZone !== undefined);
}

export function validateRuntimeEntry(e, { repoFile } = {}) {
  const { errors } = validateValue(e, RUNTIME_ENTRY, ["runtime"]);
  if (!isObj(e)) return errors.length ? errors : ["runtime: an entry must be a mapping"];
  for (const k of ["id", "kind", "at", "by"]) if (e[k] === undefined) errors.push(`runtime.${k}: required`);
  for (const k of RUNTIME_REQUIRED[e.kind] || []) if (e[k] === undefined) errors.push(`runtime ${e.kind}: ${k} is required`);
  if (e.kind === "unattended-allow" && e.run === undefined && e.role === undefined) errors.push("runtime unattended-allow: run or role is required");
  if (e.kind === "hold" && e.issue === undefined && e.pr === undefined) errors.push("runtime hold: issue or pr is required");
  if (e.waitFor !== undefined) {
    if (e.kind !== "hold" || !e.paused) errors.push("runtime.waitFor: only valid on a paused hold");
    if (Array.isArray(e.waitFor) && e.waitFor.length === 0) errors.push("runtime.waitFor: at least one issue is required");
    if (Array.isArray(e.waitFor) && e.issue !== undefined && e.waitFor.includes(e.issue)) errors.push(`runtime.waitFor: cannot wait for #${e.issue} itself`);
  }
  if (typeof e.until === "string" && Number.isNaN(Date.parse(e.until))) errors.push(`runtime.until: "${e.until}" is not a time`);
  if (e.kind === "override" && typeof e.key === "string") {
    const n = nodeAt(e.key);
    if (STALE_KEYS[joinKey(splitKey(e.key))]) errors.push(`runtime override: ${STALE_KEYS[joinKey(splitKey(e.key))]}`);
    else if (overridesZone(e.key, e.value)) errors.push("Set report.timeZone in settings.yml without --repo.");
    else if (isMcpKey(e.key)) errors.push(MCP_OVERRIDE_MESSAGE);
    else if (!n) errors.push(`runtime override: "${e.key}" is not a config key`);
    else if (n.scope === "repo") errors.push(`runtime override: "${e.key}" is a repository fact; change it in ${repoFile ?? ".github/apm/config.yml"} by PR`);
    // A value that reaches a key of the home `repo` counts too, also when the key named is a parent (`dispatch.backlog`).
    else {
      const [hit] = repoFile ? keysOfHome(e.value, "repo", e.key) : [];
      if (hit) errors.push(`runtime override: "${hit}" is a repository fact; change it in ${repoFile} by PR`);
      else errors.push(...validateValue(e.value, n, splitKey(e.key)).errors);
    }
  }
  return errors;
}

// Permission grants: "always allow" answers, applied under every profile.
// A local permission entry of any decision (permissions.yml `entries`). `grants` stays allow-only: an older reader
// approves every item there, so a stored ask or deny never goes into it.
export const PERMISSION_ENTRY = obj({ id: str({ min: 1 }), role: str({ min: 1 }), pattern: str({ min: 1 }), decision: oneOf(RULE_DECISIONS), by: str({ min: 1 }), at: str({ min: 1 }), reason: str(), provider: str(), scope: obj({ repo: str({ min: 1 }) }), until: str({ min: 1 }) });
export const GRANT = obj({ id: str({ min: 1 }), role: str({ min: 1 }), pattern: str({ min: 1 }), by: str({ min: 1 }), at: str({ min: 1 }), reason: str(), provider: str(), scope: obj({ repo: str({ min: 1 }) }), until: str({ min: 1 }) });
