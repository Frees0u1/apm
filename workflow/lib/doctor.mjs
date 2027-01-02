// Preflight: every requirement the workflow needs, each with a specific fix. Operational skills and the
// dispatcher run it first and stop when it fails. Nothing is cached, so a broken setup always shows.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGY_SETTINGS_PATH, commandValueWarnings, effectiveSpec, isAgy, renderProblems, settingsSource, wildcardRules } from "./agysettings.mjs";
import { configStore, KIT_ROOT, loadConfig, memoryFile, repoRoot } from "./config.mjs";
import { REPO_CONFIG_PATH } from "../../shared/repo-config.mjs";
import { isPrimaryCheckout } from "./config/resolve.mjs";
import { buildCommit, stampStatus } from "./devversion.mjs";
import { configuredWrapperLocations, GH_HELPER_RE, isAgentSession, isWrapperDir, LEVEL, appDir, missingPermissions, requiredPermissions } from "./identity.mjs";
import { labelDrift } from "./labels.mjs";
import { checkMemory } from "./memory.mjs";
import { applyLocalPermissions, readPermissions, supportsLocalPermissions } from "./permissions.mjs";
import { agyEffortProblem, commandPassesEffort, defaultDepthProblem, exploreLightProblem, isMaintainer } from "./protocol.mjs";
import { allParticipatingProviders, allParticipatingTargets, applyPermissionMode, HEADLESS_ACCESS, isUnsandboxed, parseTarget, PROVIDERS, resolveProvider, roleProviders } from "./providers.mjs";
import { reviewProviders } from "./review.mjs";
import { isInstalled, platformKind, unitName } from "./schedule.mjs";
import { COMMIT, CONTRACT, installed, readableProblem, VERSION } from "./skills.mjs";
import { selfReviewSkill, skillAllowOverridden } from "./skill-names.mjs";
import { quotaSettingsFor, readUsage, usageFor } from "./engine/quota.mjs";
import { ConfigStore } from "./config/store.mjs";
import { identityScopeCheck } from "./doctor-identity-scope.mjs";
import { findSessionTmp } from "./session-tmp.mjs";
import { ACTIVE_STATES, listRuns } from "./engine/runs.mjs";
import { unexplainedBlocked } from "./engine/blocked.mjs";
import { trackerProblems } from "./engine/trackers.mjs";
import { COMMENTS as SNAPSHOT_COMMENTS } from "./engine/snapshot.mjs";
import { patternFor } from "./broker.mjs";
import { explain } from "./explain.mjs";
import { FORBIDDEN, MANDATED, promptCommandDrift } from "./named-commands.mjs";
import { rolePrompt } from "./engine/launcher.mjs";
import { BYPASS_MODES, providerFor } from "./providers/index.mjs";
import { COMPILED_PROVIDERS, checkCommands, compile, POLICY_ROLES, rolePolicy } from "./policy.mjs";
import { hostLoadConfig, readFseventsdRss } from "./engine/host-load.mjs";
import { quiesced } from "./engine/quiesce.mjs";
import { confineStale, sharedFolders } from "./engine/confine.mjs";
import { readSession } from "./supervisor-session.mjs";
import { hotUpdateNote, mcpSessionServersCheck, preflight, providerCapabilitiesCheck } from "./preflight.mjs";
import { ignore } from "../../shared/ignore.mjs";
import { checkEntries } from "../../shared/config-schema.mjs";
import { firstLine, shortSha } from "../../shared/helpers.mjs";
import { labelNames } from "../../shared/queue-order.mjs";
import { repoSlug, stateDir } from "./state.mjs";
import { checksCheck, commandsTestCheck, listWorkflows, reviewPathsCheck, sessionTmpCheck, toolsOxipngCheck, trackedFiles, verificationCaptureCheck, verificationUiCheck } from "./doctor-commands.mjs";
import { providerUserRulesCheck, providerUserRulesChecks } from "./doctor-user-rules.mjs";

export { checksCheck, commandsTestCheck, providerUserRulesCheck, reviewPathsCheck, toolsOxipngCheck, verificationCaptureCheck, verificationUiCheck };

const SETUP = "run the apm-setup skill";

export const MIN_NODE = [22, 6, 0];
export const MIN_NODE_LABEL = MIN_NODE[2] ? MIN_NODE.join(".") : `${MIN_NODE[0]}.${MIN_NODE[1]}`;
// "gh version 2.69.0 (…)" -> [2, 69, 0]
export const parseVersion = (text) => (/(\d+)\.(\d+)(?:\.(\d+))?/.exec(text || "") || []).slice(1, 4).map((n) => Number(n || 0));
export const atLeast = (have, want) => {
  for (let i = 0; i < 3; i++) if ((have[i] ?? 0) !== want[i]) return (have[i] ?? 0) > want[i];
  return true;
};

export const check = (id, ok, detail, fix, level = "error", command = null) => ({ id, ok, level, detail, fix: ok ? null : fix, ...(!ok && command ? { command } : {}) });
export const nodeCheck = (version = process.versions.node) => check("node", atLeast(parseVersion(version), MIN_NODE), `node ${version}`, `install Node.js ${MIN_NODE_LABEL} or newer`);

// The verifier memory: present, every section, within the size limit. text is null when the file is missing.
export function memoryCheck(rel, text) {
  if (text === null) return check("memory", false, `${rel} is missing`, `${SETUP} (it writes the file from the repository's rules)`);
  const problems = checkMemory(text);
  // Over the size limit is a warning: memory collect can push it over, and that must not stop every agent run.
  const oversize = problems.length && problems.every((p) => p.includes("prune to"));
  return check("memory", !problems.length, problems.length ? `${rel}: ${problems.join("; ")}` : `${rel} within limits`, oversize ? `run apm-flow memory prune` : `prune or fix ${rel} (rules: the kit's workflow/spec/memory.md)`, oversize ? "warn" : "error");
}

// agy's permission rules for headless runs. text: the file's content; source: "repository" (additions to
// the kit's rules) or "kit". A file that does not parse or is not usable stops every agy run, so it fails; a bare
// wildcard or a command value agy cannot match only warns.
// rendered: problems rendering every role with this machine's values (renderProblems), [] when none.
// commands: config.commands, whose values fill {test}, {setup} and {deploy}; config: for the kit's rules.
export function agySettingsCheck(text, source, rendered = [], commands = {}, config = {}) {
  const where = source === "kit" ? "the kit's agy rules" : AGY_SETTINGS_PATH;
  let spec, problems;
  try {
    ({ spec, problems } = effectiveSpec(text, source, config));
  } catch (e) {
    return check("agy.settings", false, `${where} does not parse: ${e.message}`, `fix the JSON in ${AGY_SETTINGS_PATH}`);
  }
  if (problems.length) return check("agy.settings", false, `${where}: ${problems.join("; ")}`, `fix ${AGY_SETTINGS_PATH} (docs/headless-permissions.md)`);
  if (rendered.length) return check("agy.settings", false, rendered.join("; "), `fix ${AGY_SETTINGS_PATH}, or set the command its placeholder names in your config`);
  const wild = wildcardRules(spec);
  const values = commandValueWarnings(spec, commands);
  if (wild.length) return check("agy.settings", false, `${where} allows everything with ${wild.join(", ")}`, `replace each with narrow rules (a path, or a command and subcommand) in ${AGY_SETTINGS_PATH}`, "warn");
  if (values.length) return check("agy.settings", false, values.join("; "), `split the command into plain commands, each its own rule in ${AGY_SETTINGS_PATH}`, "warn");
  if (source === "kit") return check("agy.settings", true, `the kit's agy rules, generated from the role policies (roles: ${Object.keys(spec.roles).join(", ")})`);
  return check("agy.settings", true, `the kit's agy rules with ${AGY_SETTINGS_PATH}'s additions, roles: ${Object.keys(spec.roles).join(", ")}`);
}

// Configured design skills (designSkills): every configured skill must be installed for every participating provider.
// names: the configured skills; find(name) -> true, false, or null when it cannot tell (a plugin skill such as plugin:skill).
export function designSkillsCheck(provider, names, find) {
  if (!names.length) return null;
  const missing = names.filter((n) => find(n) === false);
  const unknown = names.filter((n) => find(n) === null);
  const note = unknown.length ? `; not checked: ${unknown.join(", ")}` : "";
  return check(
    `design.skills.${provider}`,
    !missing.length,
    missing.length ? `configured design skills not installed for ${provider}: ${missing.join(", ")}${note}` : `design skills installed for ${provider}: ${names.filter((n) => !unknown.includes(n)).join(", ") || "none checked"}${note}`,
    `install the missing design skill(s) for ${provider} (user or repository skills), or clear designSkills in your local profile (apm-flow profile set)`,
  );
}

// Configured writing skills (docSkills, a language-to-skill map): every configured skill must be installed for every participating provider.
// entries: [{language, skill}]; find(name) -> true, false, or null when it cannot tell (a plugin skill).
export function docSkillsCheck(provider, entries, find) {
  const list = (entries || []).filter((e) => e && e.skill);
  if (!list.length) return null;
  const label = (e) => `${e.language}: ${e.skill}`;
  const missing = list.filter((e) => find(e.skill) === false);
  const unknown = list.filter((e) => find(e.skill) === null);
  const note = unknown.length ? `; not checked: ${unknown.map(label).join(", ")}` : "";
  return check(
    `doc.skills.${provider}`,
    !missing.length,
    missing.length ? `configured writing skills not installed for ${provider}: ${missing.map(label).join(", ")}${note}` : `writing skills installed for ${provider}: ${list.filter((e) => !unknown.includes(e)).map(label).join(", ") || "none checked"}${note}`,
    `install the missing writing skill(s) for ${provider} (user or repository skills), or clear docSkills in your local profile (apm-flow profile set)`,
  );
}

// Configured self-review skill (selfReview.enabled): when enabled, the selected skill must be installed for every participating provider.
export function selfReviewSkillCheck(provider, enabled, find, skill = selfReviewSkill()) {
  if (!enabled) return null;
  if (!skill) return check(`self-review.skill.${provider}`, false, "invalid selfReview.skill");
  const found = find(skill);
  if (found === null) {
    return check(`self-review.skill.${provider}`, true, `self-review skill not checked for ${provider}: ${skill}`);
  }
  return check(
    `self-review.skill.${provider}`,
    found === true,
    found === true ? `self-review skill installed for ${provider}: ${skill}` : `configured self-review skill not installed for ${provider}: ${skill}`,
    `install ${skill} for ${provider} (user or repository skills), or set selfReview.enabled: false in the repository config`,
  );
}

// A configured skill that is installed but has no allow rule makes every load wait for the maintainer: a warning.
// names: the configured skills; find(name) -> true when installed; allow: the allow rules in force (compiled policy and
// settings files). A rule covers a skill when it is `Skill`, `Skill(*)` or `Skill(<name>)`.
export function skillPermissionCheck(provider, names, find, allow) {
  const covers = (n) => (allow || []).some((r) => r === "Skill" || r === "Skill(*)" || r === `Skill(${n})`);
  const missing = names.filter((n) => find(n) === true && !covers(n));
  if (!names.length) return null;
  return check(
    `skills.permission.${provider}`,
    !missing.length,
    missing.length ? `installed skills with no allow rule for ${provider}, so loading them waits for the maintainer: ${missing.join(", ")}` : `configured skills load with no wait for ${provider}`,
    `add "Skill(<name>)" to permissions.allow in the ${provider} settings, or run apm-flow permissions init`,
    "warn",
  );
}

// Skills of one provider: every unit present in some scope, stamped with this CLI's kit contract (compat in devversion.mjs), and bound to this provider.
export function evaluateSkills(provider, scopes, version, required, commit = null, contract = null, quiet = null) {
  const isConflict = (u) => Boolean(u.conflict || (Array.isArray(u.providers) && u.providers.length > 0 && !u.providers.includes(provider)));
  const present = scopes.flatMap(({ scope, units }) => units.filter((u) => u.version).map((u) => ({ ...u, scope })));
  const owned = present.filter((u) => !isConflict(u));
  if (!required && !owned.length) return null;
  const complete = scopes.find(({ units }) => units.every((u) => u.version && !isConflict(u)));
  // Skills of an older build of the same major version still work with this CLI: a warning, not a stop. A newer build,
  // another major version or a version that does not parse fails closed, also with a matching kit contract.
  const status = (u) => stampStatus(u, { version, commit, contract });
  const drift = present.filter((u) => status(u) === "blocked");
  const olderDrift = present.filter((u) => status(u) === "older");
  if (drift.length) {
    const scope = drift[0].scope;
    const base = `${drift.length} installed unit(s) built for ${drift[0].version}, CLI is ${version}`;
    const detail = quiet ? `${hotUpdateNote(quiet)}; ${base}` : base;
    const fix = quiet
      ? "wait for the hot update to finish (about a minute), then run apm-flow doctor --offline again"
      : `apm-flow skills update --provider ${provider} --scope ${scope}`;
    return check(`skills.${provider}`, false, detail, fix);
  }
  const conflicts = present.filter((u) => isConflict(u));
  if (conflicts.length) {
    const scope = conflicts[0].scope;
    const bound = [...new Set(conflicts.flatMap((u) => u.providers || []))].join(", ");
    return check(
      `skills.${provider}`,
      false,
      `${conflicts.length} installed unit(s) bound to ${bound || "another provider"}, not ${provider}`,
      `apm-flow skills update --provider ${provider} --scope ${scope}`,
    );
  }
  if (!complete) {
    // A scope the session cannot read is unknown, not missing: an agent sandbox may deny its own skills directory
    // (Muse denies ~/.config/muse/skills) while the install is fine. Warn instead of failing, so the run is judged
    // on what it can do; the install is verified outside the sandbox.
    if (scopes.some(({ units }) => units.some((u) => u.unreadable))) return check(`skills.${provider}`, false, "installed units are not readable in this session; the install itself may be fine", `re-run this check outside the sandbox; if it still fails there, apm-flow skills install --provider ${provider} --scope user`, "warn");
    if (!required && !present.length) return null;
    return check(`skills.${provider}`, false, present.length ? "partly installed" : "not installed", `apm-flow skills install --provider ${provider} --scope user`);
  }
  if (olderDrift.length) {
    return check(`skills.${provider}`, false, `${olderDrift.length} installed unit(s) built for the older ${olderDrift[0].version}, CLI is ${version}; they still work, so runs go on`, `apm-flow skills update --provider ${provider} --scope ${olderDrift[0].scope}`, "warn");
  }
  return check(`skills.${provider}`, true, `${complete.scope} scope, version ${version}`);
}

// Synchronous, subprocess-free check for installed skill/agent units that do not work with the running build: another
// kit contract (compat in devversion.mjs). Another build of the same contract is not drift. Ignores missing,
// unreadable, or unconfigured optional units. Returns [] when no drift is present.
export function skillsDrift(config, root = config?.root, { version = VERSION, commit = version === VERSION ? COMMIT : buildCommit(version), contract = version === VERSION ? CONTRACT : null, installedFn = null } = {}) {
  if (!config || (!installedFn && process.env.APM_SKIP_SKILLS_DRIFT === "1")) return [];
  const readInstalled = installedFn || installed;
  const participating = allParticipatingProviders(config);
  const providers = [...new Set([...participating, ...Object.keys(PROVIDERS), ...Object.keys(config.providers || {})])];
  const out = [];
  for (const name of providers) {
    let scopes;
    try {
      scopes = ["user", "project"].map((scope) => ({ scope, units: readInstalled(config, name, scope, root) }));
    } catch (e) {
      ignore(`skills of ${name} not readable: no drift judged for it`, e);
      continue;
    }
    const present = scopes.flatMap(({ scope, units }) => units.filter((u) => u.version).map((u) => ({ ...u, scope })));
    // One entry for each scope and each kind, so every entry names the version and the scope that its fix updates.
    // blocking: false for skills of an older build of the same major version (they still work: a warning that names the
    // fix); true for a newer build, another major version or one that does not parse (admission refuses).
    for (const { scope } of scopes) {
      for (const blocking of [true, false]) {
        const drift = present.filter((u) => u.scope === scope && stampStatus(u, { version, commit, contract }) === (blocking ? "blocked" : "older"));
        if (!drift.length) continue;
        // Usually the skills lag behind the CLI. When the engine host found another copy than the shell's apm-flow (another
        // npm prefix, or the plugin's bundled copy), engine.version names it: install the skills from that copy.
        const fix = `apm-flow skills update --provider ${name} --scope ${scope}, run with the apm-flow the engine uses (engine.version names it)`;
        out.push({ provider: name, scope, count: drift.length, installed: drift[0].version, cli: version, blocking, detail: `${name} (${drift.length} unit(s) built for ${drift[0].version}, CLI is ${version}; fix: ${fix})` });
      }
    }
  }
  return out;
}

export const probeRun = (cmd, args, cwd) => {
  // Some CLIs write a log or cache under the XDG data/cache dirs even for --version; agent sandboxes deny
  // writes there, so give every probe a scratch home. The real binary still runs and must exit 0.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "apm-probe-"));
  try {
    const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 30_000, env: { ...process.env, XDG_DATA_HOME: scratch, XDG_CACHE_HOME: scratch } });
    return { ok: r.status === 0, out: `${r.stdout || ""}${r.stderr || ""}`.trim() };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

// Every apm-flow on PATH, by real path. Agents may run with another PATH than the maintainer's shell (a tool's own
// Node first, say) and then get an older copy that misreads the config, so more than one copy is a warning.
export function cliCopiesCheck(paths, realpath = (f) => fs.realpathSync(f)) {
  const real = [...new Set(paths.filter(Boolean).map((f) => {
    try {
      return realpath(f);
    } catch (e) {
      ignore("apm-flow path does not resolve: keep the path as found", e);
      return f;
    }
  }))];
  return check("cli.copies", real.length <= 1, real.length <= 1 ? `one apm-flow on PATH` : `${real.length} apm-flow installs on PATH: ${real.join(", ")}`, "keep one: remove the others with the npm that installed them (`npm uninstall -g apm`), so agents with another PATH run the same version", "warn");
}

// The Paseo plugin carries the board; the engine ticks with the global CLI when it is installed (locateEngineCli in
// server/stats.ts). A plugin at another commit is only a warning: the board may show an older or newer view. Skipped when
// the CLI's commit is unknown (a release build), paseo is absent, or the plugin is not installed from Git.
export function pluginPinCheck(listJson, commit) {
  if (!commit) return null;
  let plugin;
  try {
    plugin = JSON.parse(listJson).find((p) => p.id === "apm");
  } catch (e) {
    ignore("paseo plugin ls gave no JSON: nothing to compare", e);
  }
  const revision = plugin?.commit || plugin?.installation?.currentRevision;
  if (!revision) return null;
  const ok = revision.startsWith(commit);
  return check("plugin.pin", ok, ok ? `the APM plugin is at the CLI's commit ${commit}` : `the APM plugin (the board) is at ${shortSha(revision)}, the CLI at ${commit}`, `paseo plugin update apm --ref ${commit}, then paseo plugin reload apm`, "warn");
}

// GitHub's answers about the App, from the async identity library, in a child process so doctor stays synchronous.
function defaultAppFacts(slug) {
  const r = spawnSync(process.execPath, [path.join(KIT_ROOT, "..", "bin", "apm-flow.mjs"), "identity", "facts", "--slug", slug], { encoding: "utf8", timeout: 40_000 });
  try {
    const facts = JSON.parse(r.stdout || "");
    if (facts && typeof facts === "object") return facts;
  } catch (e) {
    ignore("identity facts output is not JSON: report a network error below", e);
  }
  return { error: "network", detail: firstLine(r.error?.message || r.stderr || "no answer from GitHub") };
}

// The modification time of a file in ms, or null when it cannot be read.
function statMtime(f) {
  try {
    return fs.statSync(f).mtimeMs;
  } catch (e) {
    ignore(`cannot stat ${f}: no modification time`, e);
    return null;
  }
}

// The mode bits of a file, or null when it cannot be read.
function statMode(f) {
  try {
    return fs.statSync(f).mode;
  } catch (e) {
    ignore(`cannot stat ${f}: no file mode`, e);
    return null;
  }
}

// probe is injectable for tests: { run(cmd, args) -> {ok,out}, which(cmd) -> path|"", exists(path) -> bool, read?(path) -> text|null }.
// Whether this process can resolve a host name. A child process asks, because doctor does not wait on a promise; the
// child has the same login session as this process, so it gives the same answer.
const resolvesName = (host) => spawnSync(process.execPath, ["-e", "require('node:dns').lookup(process.argv[1], (e) => process.exit(e ? 1 : 0))", host], { timeout: 10_000 }).status === 0;

// host.dns: a process with no name resolution cannot reach GitHub, and every GitHub check after it would only say
// "fetch failed". The usual cause on macOS is a Paseo daemon (and the engine and agents under it) that survived a
// restart of the login session: it runs on, with no DNS configuration.
const GITHUB_HOST = "api.github.com";
function dnsCheck(resolves) {
  return check("host.dns", resolves, resolves ? `${GITHUB_HOST} resolves` : `this process cannot resolve ${GITHUB_HOST}: no GitHub call can work`, "check the network. If other programs resolve names, this process is in an old login session: quit Paseo, start it again from the current login session, and run apm-flow doctor in a new terminal");
}

// host.fseventsd: the macOS file event daemon can grow to many GB after a burst of file events and does not recover
// until a restart. A warning only. No result for a reading that is missing (another system, a failed read), a limit of 0
// and a probe without `fseventsdRss`.
export function fseventsdCheck(config, p) {
  const limit = hostLoadConfig(config).fseventsdMaxMB;
  const reading = limit > 0 && p.fseventsdRss ? p.fseventsdRss() : null;
  if (!Number.isFinite(reading?.rssMB)) return null;
  const over = reading.rssMB > limit;
  return check("host.fseventsd", !over, `fseventsd uses ${reading.rssMB} MB of memory (limit ${limit} MB)`, "run `sudo killall fseventsd` (needs root, so you run it; macOS restarts the daemon at once)", "warn");
}

// The probe doctor and the preflight use on this machine.
export const defaultProbe = (cwd = process.cwd()) => ({ sessionTmp: () => findSessionTmp(), fseventsdRss: readFseventsdRss, run: (c, a) => probeRun(c, a, cwd), which: (c) => firstLine(probeRun("sh", ["-c", 'command -v "$1"', "_", c]).out), exists: fs.existsSync, mtime: statMtime, resolves: resolvesName, whichAll: (c) => (spawnSync("sh", ["-c", 'which -a "$1"', "_", c], { encoding: "utf8" }).stdout || "").split("\n") });

// runDoctor runs the groups below in this order. Each group returns its check results; a null result is dropped.
// A failed config load stops doctor after the tool checks and the config check.
export function runDoctor({ cwd = process.cwd(), offline = false, probe, dir = null, now = Date.now() } = {}) {
  const p = probe || defaultProbe(cwd);
  const tools = toolChecks(p, { offline });
  const { config, results: configResults } = configChecks(cwd);
  if (!config) return [...tools, ...configResults].filter(Boolean);
  const root = config.root;
  const ctx = { offline, root, slug: repoSlug(root), exists: p.exists, readdir: p.readdir, read: p.read || ((f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null)), dir: dir || stateDir(root), now };
  return [...tools, ...configResults, ...repoChecks(config, p, ctx), ...providerChecks(config, p, ctx), ...scheduleChecks(config, ctx), ...quotaChecks(config, ctx), ...rulesChecks(config, ctx), ...toolingChecks(config, p, ctx)].filter(Boolean);
}

function toolChecks(p, { offline }) {
  const results = [];
  const add = (r) => r && results.push(r);
  add(nodeCheck(p.nodeVersion ?? process.versions.node));
  // Stdout only: a which that also reports misses on stderr must not add a bogus path. A test probe without whichAll skips it.
  add(cliCopiesCheck(p.whichAll ? p.whichAll("apm-flow") : []));
  if (!offline) {
    const plugins = p.which?.("paseo") ? p.run("paseo", ["plugin", "ls", "--json"]) : { ok: false, out: "" };
    if (plugins.ok) add(pluginPinCheck(plugins.out, COMMIT));
    // A test probe without `resolves` skips it.
    if (p.resolves) add(dnsCheck(p.resolves(GITHUB_HOST)));
  }
  const git = p.run("git", ["--version"]);
  add(check("git", git.ok, git.ok ? git.out : "git not found", "install git"));
  const ghv = p.run("gh", ["--version"]);
  add(check("gh", ghv.ok && atLeast(parseVersion(ghv.out), [2, 48, 0]), ghv.ok ? firstLine(ghv.out) : "gh not found", "install the GitHub CLI 2.48 or newer (https://cli.github.com)"));
  return results;
}

const OLD_LOCATION = /^\.github\/apm\.example\.yml: ignored, because/;

// { config, results }: config is null when it cannot be loaded, and results then holds the failing config check.
export function configChecks(cwd) {
  const results = [];
  const add = (r) => r && results.push(r);
  let config;
  try {
    // The recorded default-branch config, also in a linked worktree: a PR that changes the shared config (a state
    // rename, say) must not make the installed engine's doctor fail on the PR's own copy. Without a record, the tree.
    config = loadConfig(repoRoot(cwd), { fromBase: true });
    const src = config.files.example;
    const fromTree = src && path.isAbsolute(src);
    // The file that was read: the working-tree path, or the path inside the label `origin/<branch>@<sha>:<path>`.
    const srcPath = src && (fromTree ? path.relative(config.root, src) : src.slice(src.indexOf(":") + 1));
    const selection = configStore(config.root).selection();
    const by = selection.layout === "legacy" ? "the active file" : `settings.yml ${selection.selectedBy}`;
    add(check("config", true, `${[src && `${srcPath} (${fromTree ? "working tree" : src})`, config.files.settings && `settings.yml (${config.files.settings})`, `profile ${config.v2.profile.name} (${config.files.profile}, selected by ${by})`].filter(Boolean).join(" + ")} valid`));
    // The base was recorded but could not be read: doctor judged the tree, say so.
    for (const w of config.v2.warnings.filter((x) => /recorded commit/.test(x))) add(check("config.base", false, w, "apm-flow fetches the default branch again on the next planner, reviewer or verifier start", "warn"));
    // W2 names the extra file when both paths exist.
    const layout = config.v2.warnings.filter((x) => OLD_LOCATION.test(x));
    if (layout.length) add(check("config.layout", false, layout.join("; "), "run apm-flow migrate (a dry run first, then --apply)", "warn"));
    // Any other config warning (a renamed key is the usual one) shows here and never fails doctor.
    const other = config.v2.warnings.filter((x) => !/recorded commit/.test(x) && !OLD_LOCATION.test(x));
    if (other.length) add(check("config.warn", false, other.join("; "), other.some((x) => /apm-flow migrate/.test(x)) ? "run apm-flow migrate" : "edit the config to remove the warning", "warn"));
    add(identityScopeCheck(config));
    if (isPrimaryCheckout(config.root) === false && !fromTree) {
      try {
        loadConfig(config.root);
      } catch (e) {
        const treeFile = path.join(config.root, REPO_CONFIG_PATH);
        add(check("config.tree", false, `this checkout's ${treeFile ? path.relative(config.root, treeFile) : REPO_CONFIG_PATH} is invalid for the installed apm-flow; the PR changes the shared config, doctor checked the recorded default-branch copy instead: ${e.message.replace(/\s+/g, " ")}`, "CI tests the PR's config with the PR's code; no action here", "warn"));
      }
    }
  } catch (e) {
    let fix = `${SETUP}, or \`apm-flow init\``;
    if (e.code === "NO_PROFILE") fix = "apm-flow migrate --apply (after a dry run), or apm-flow init";
    if (e.code === "REPO_BASE_INVALID") fix = `the config at the recorded commit ${shortSha(e.base.sha, 12)} of ${e.base.branch} is invalid. If a fix merged, run apm-flow resume to record the newest default-branch commit (the engine does it on its next tick). Otherwise fix the config on ${e.base.branch}`;
    add(check("config", false, e.message, fix));
    return { config: null, results };
  }
  return { config, results };
}

function repoChecks(config, p, { offline, root, slug, read, dir, now }) {
  const results = [];
  const add = (r) => r && results.push(r);
  add(memoryCheck(config.verifierMemory, read(memoryFile(root, config.verifierMemory))));
  add(checkoutBehindCheck(p, root));

  for (const r of identityChecks(config, p, { offline, root, slug })) add(r);

  if (!offline) {
    const repo = p.run("gh", ["api", "repos/{owner}/{repo}", "--jq", "[.full_name, (.permissions.push // \"app\")] | @tsv"]);
    const [name, push] = repo.out.split("\t");
    add(check("repo.access", repo.ok && push !== "false", repo.ok ? `${name}, ${push === "app" ? "App installation" : "write access"}` : firstLine(repo.out) || "cannot read the repository", "check gh auth and that the acting identity can push to the repository"));
    if (repo.ok) {
      const live = p.run("gh", ["api", "repos/{owner}/{repo}/labels?per_page=100", "--paginate", "--slurp"]);
      const drift = live.ok ? labelDrift(JSON.parse(live.out).flat(), config.labels) : ["cannot list labels"];
      add(check("labels", !drift.length, drift.length ? drift.slice(0, 3).join("; ") : `${config.labels.length} labels in sync`, "apm-flow labels sync"));
      add(blockedCheck(config, p, { dir, root, slug, now }));
      add(trackerDepthCheck(p));
    }
  }
  return results;
}

// Skills, provider CLIs, models, headless access, agy settings and review tools.
function providerChecks(config, p, { root, read, dir, now }) {
  const results = [];
  const add = (r) => r && results.push(r);
  // Providers in use: every participating provider (required) and any other provider with this kit installed.
  const quiet = quiesced(dir, now);
  const participating = allParticipatingProviders(config);
  for (const name of [...new Set([...participating, ...Object.keys(PROVIDERS), ...Object.keys(config.providers)])]) {
    const required = participating.includes(name);
    let scopes;
    try {
      scopes = ["user", "project"].map((scope) => ({ scope, units: installed(config, name, scope, root) }));
    } catch (e) {
      if (required) add(check(`skills.${name}`, false, e.message, `set providers.${name}.skillsDir in your local profile (apm-flow profile set)`));
      continue;
    }
    const r = evaluateSkills(name, scopes, VERSION, required, COMMIT, CONTRACT, quiet);
    if (!r) continue;
    add(r);
    const cmd = resolveProvider(config, name).command[0];
    const cli = p.run(cmd, ["--version"]);
    add(check(`provider.${name}`, cli.ok, cli.ok ? `${cmd} ${firstLine(cli.out)}` : `${cmd} is not callable`, `install the ${name} CLI or set providers.${name}.command`));
    const legacy = PROVIDERS[name]?.legacySkillsDir?.();
    if (legacy && ["apm-work-issue", "apm-supervisor", "apm-overseer"].some((s) => p.exists(path.join(legacy, s)))) {
      add(check(`skills.${name}.legacy`, false, `old copies in ${legacy} can show up twice`, `delete ${legacy}/apm-* (the current location is ~/.agents/skills)`, "warn"));
    }
  }

  const providerSkillDirs = (providerName) => {
    try {
      const prov = resolveProvider(config, providerName);
      const sd = prov.skillsDir;
      const extra = typeof prov.extraSkillsDirs === "function" ? prov.extraSkillsDirs() : Array.isArray(prov.extraSkillsDirs) ? prov.extraSkillsDirs : [];
      return [
        ...(sd ? [typeof sd.user === "function" ? sd.user() : sd.user, sd.project && path.join(root, sd.project)] : []),
        ...extra,
      ].filter(Boolean);
    } catch (e) {
      ignore(`skills directories of ${providerName} not resolved: treated as none`, e);
      return [];
    }
  };
  const finderFor = (providerName) => {
    const pDirs = providerSkillDirs(providerName);
    return (n) => (n.includes(":") || !pDirs.length ? null : pDirs.some((d) => p.exists(path.join(d, n, "SKILL.md"))));
  };
  const ds = config.designSkills;
  const designNames = [ds.primary, ...ds.secondary].filter(Boolean);
  const docEntries = Object.entries(config.docSkills || {}).map(([language, skill]) => ({ language, skill })).filter((e) => e.skill);
  const selfReviewEnabled = config.selfReview?.enabled === true;
  for (const name of participating) {
    const find = finderFor(name);
    add(designSkillsCheck(name, designNames, find));
    add(docSkillsCheck(name, docEntries, find));
    add(selfReviewSkillCheck(name, selfReviewEnabled, find, selfReviewSkill(config)));
  }
  // The kit's own skills are installed by the skills.<provider> checks; only the configured design, writing and self-review skills are looked up here.
  const configuredNames = [...new Set([...designNames, ...docEntries.map((e) => e.skill), ...(selfReviewEnabled ? [selfReviewSkill(config)] : [])].filter(Boolean))];
  for (const name of participating.filter((x) => COMPILED_PROVIDERS.includes(x) && providerFor(x)?.settingsFiles && !skillAllowOverridden(config, "implementer"))) {
    const compiledAllow = compile(config, "implementer", name, {}).settings?.permissions?.allow || [];
    const fileAllow = providerFor(name).settingsFiles(root, os.homedir()).flatMap((f) => {
      try {
        const allow = JSON.parse(read(f) || "{}").permissions?.allow;
        return Array.isArray(allow) ? allow : [];
      } catch (e) {
        ignore(`settings file ${f} is not JSON: its allow rules are skipped`, e);
        return [];
      }
    });
    add(skillPermissionCheck(name, configuredNames, finderFor(name), [...compiledAllow, ...fileAllow]));
  }

  // Check the actual dispatch targets, including their fallbacks. Review commands stay read-only.
  const implementerTargets = new Set(roleProviders(config, "implementer"));
  const workerTargets = implementerTargets;
  // Unsized work runs on models.default: warn when that is deeper than the M entry (it once ran everything on the
  // deepest tier).
  for (const target of implementerTargets) {
    const provider = resolveProvider(config, target);
    const explore = exploreLightProblem(provider);
    if (explore) {
      const key = `providers.${target.replace(":", ".pools.")}.models.Explore`;
      const name = config.v2?.profile?.name || "<name>";
      add(check(`models.explore.${target}`, false, explore, `apm-flow profile set ${name} ${key} standard`, "warn"));
    }
    const problem = defaultDepthProblem(provider);
    if (problem) add(check(`models.${target}`, false, problem, `set providers.${target.replace(":", ".pools.")}.models.default: M in your local profile (apm-flow profile set) (size picks the model list, efforts the depth), or label every issue with a size`, "warn"));
  }
  for (const target of workerTargets) {
    const { provider } = parseTarget(target);
    if (!Object.hasOwn(HEADLESS_ACCESS, provider)) {
      add(check(`headless.${target}`, true, `${provider}: no settings-file check (no headless-access rules for it)`));
      continue;
    }
    const adapter = resolveProvider(config, target);
    if (isUnsandboxed(adapter.command) || config.dispatch.permissionMode === "plan") continue;
    const id = `headless.${target}`;
    const fix = `run apm-flow permissions init ${provider} and review the profile (docs/headless-permissions.md)`;
    let profile;
    try {
      profile = readPermissions(root, provider, read);
    } catch (e) {
      add(check(id, false, e.message, `correct the JSON file printed by apm-flow permissions path ${provider}`, "warn"));
      continue;
    }
    const command = applyPermissionMode(adapter.command, adapter, config.dispatch.permissionMode);
    const attached = applyLocalPermissions(command, provider, profile) !== command;
    const gaps = HEADLESS_ACCESS[provider](read, root, attached ? profile.settings : undefined);
    if (profile && !supportsLocalPermissions(command, provider)) gaps.unshift("the configured command does not load the local profile");
    add(check(id, !gaps.length, gaps.length ? gaps.join("; ") : "settings contain the usual headless prerequisites", fix, "warn"));
  }

  const runsAgy = participating.some((name) => {
    try {
      return isAgy(resolveProvider(config, name));
    } catch (e) {
      ignore(`provider ${name} not resolved: not counted as agy`, e);
      return false;
    }
  });
  if (runsAgy) {
    const { file, source, text } = settingsSource(root, config);
    add(agySettingsCheck(text ?? read(file) ?? "", source, p.read ? [] : renderProblems(config, root), config.commands, config));
  }
  for (const target of allParticipatingTargets(config)) {
    let adapter;
    try {
      adapter = resolveProvider(config, target);
    } catch (e) {
      ignore(`target ${target} not resolved: no agy effort check`, e);
      continue;
    }
    if (!isAgy(adapter)) continue;
    const problem = agyEffortProblem(adapter);
    if (problem) {
      const { provider: baseName, pool } = parseTarget(target);
      const poolCfg = pool ? config.providers?.[baseName]?.pools?.[pool] : null;
      const keyFor = (cmdKey) => {
        const poolCmd = cmdKey === "review.command" ? poolCfg?.review?.command : poolCfg?.command;
        return pool && commandPassesEffort(poolCmd) ? `providers.${baseName}.pools.${pool}.${cmdKey}` : `providers.${baseName}.${cmdKey}`;
      };
      add(check(`agy.effort.${target}`, false, problem.detail, `remove --effort from ${problem.commands.map(keyFor).join(" and ")} in your local profile (apm-flow profile set); agy chooses effort from the model name`, "warn"));
    }
  }

  // Every provider that takes part in reviews needs its review tool.
  for (const name of reviewProviders(config)) {
    const tool = resolveProvider(config, name).review || {};
    if (!tool.skill && !tool.command) {
      add(check(`review.${name}`, false, "no review tool configured", `set providers.${name}.review.command (or .skill) in your local profile (apm-flow profile set)`));
      continue;
    }
    const cmd = (tool.command || resolveProvider(config, name).command)[0];
    const cli = p.run(cmd, ["--version"]);
    add(check(`review.${name}`, cli.ok, cli.ok ? `${tool.skill ? `skill ${tool.skill}` : ""}${tool.skill && tool.command ? ", " : ""}${tool.command ? `${cmd} command` : ""}` : `${cmd} is not callable`, `install the ${name} CLI or change review.providers`));
  }
  return results;
}

function scheduleChecks(config, { slug }) {
  const results = [];
  const add = (r) => r && results.push(r);
  const kind = platformKind();
  for (const job of config.schedule.jobs) {
    const name = unitName(slug, job);
    if (kind === "cron") add(check(`schedule.${job}`, false, "cron entries cannot be verified", `apm-flow schedule print ${job} and keep it in your crontab`, "warn"));
    else add(check(`schedule.${job}`, isInstalled(kind, name), `${kind} ${name}`, `apm-flow schedule install ${job}`));
  }
  return results;
}

function quotaChecks(config, { dir, now }) {
  const results = [];
  const add = (r) => r && results.push(r);
  // The quota guard reads the usage Paseo reports (engine/quota.mjs); a provider without a fresh report counts as
  // available, so the guard is a warning, never a failure.
  const quotaActive = config.quota.enabled || Object.values(config.quota.providers || {}).some((pq) => pq?.enabled);
  if (quotaActive) {
    const usage = readUsage(dir);
    const targets = allParticipatingTargets(config).filter((t) => quotaSettingsFor(config, t).enabled);
    const unknown = targets.filter((t) => !usageFor(config, usage, t, now));
    const summary = targets.map((t) => `${t}@${quotaSettingsFor(config, t).pausePercent}%`).join(", ");
    add(
      check(
        "quota",
        !unknown.length,
        `guard (${summary || "no provider"})${unknown.length ? `; no fresh Paseo usage for ${unknown.join(", ")}, so admission counts it available` : ""}`,
        "keep Paseo running with the APM plugin: the engine reads provider usage every tick (paseo usage ls shows it); Muse needs a signed-in muse CLI (1.4.13 or later) on this host; CodeBuddy and OpenCode have no usage source",
        "warn",
      ),
    );
  }
  return results;
}

// The rules and the provider confinement (design 7.5).
function rulesChecks(config, { root, slug, dir, exists, readdir, read }) {
  const results = [];
  const add = (r) => r && results.push(r);
  try {
    const store = new ConfigStore({ root, slug });
    const grants = store.localPermissions();
    add(rulesGapsCheck(config, { grants, cwd: root, state: dir }));
    add(grantsCheck(store.grants()));
    add(readableCheck(config));
    add(notifyCheck(config));
    const live = listRuns(dir).filter((r) => ACTIVE_STATES.includes(r.state));
    add(providerConfineCheck(config, { runs: live, entries: store.runtime() }));
    add(confineStaleCheck(config, { runs: live, supervisor: readSession(dir)?.agent ?? null, root }));
    for (const r of providerUserRulesChecks(config, { grants, cwd: root, state: dir, exists, ...(readdir ? { readdir } : {}), read })) add(r);
  } catch (e) {
    add(check("rules.gaps", false, `could not evaluate the rules: ${firstLine(e)}`, "apm-flow config check", "warn"));
  }
  return results;
}

// The configured checks, the dependencies, the engine's preflight and the provider capabilities.
function toolingChecks(config, p, { root, read, dir, now }) {
  const results = [];
  const add = (r) => r && results.push(r);
  add(fseventsdCheck(config, p));
  add(sessionTmpCheck(p));
  add(commandsTestCheck(config));
  for (const r of [verificationUiCheck(config, root), verificationCaptureCheck(config)]) add(r);
  add(toolsOxipngCheck(config, root, { which: p.which, platform: process.platform }));
  for (const r of checksCheck(config.checks, { root, which: p.which, exists: p.exists, workflows: (p.listWorkflows || listWorkflows)(root, read) })) add(r);
  for (const r of depsCheck(config, { root, exists: p.exists, mtime: p.mtime ?? (() => null) })) add(r);
  add(reviewPathsCheck(config.review, (p.trackedFiles || trackedFiles)(root)));
  // The engine's preflight, run fresh and cached for the engine (preflight.mjs). Its identity line repeats the
  // identity checks above, so doctor leaves it out.
  const pre = preflight({ config, root, dir, probe: p, now, force: true });
  for (const r of pre.results) if (r.id !== "preflight.identity") add(r);
  add(providerCapabilitiesCheck(config));
  add(mcpSessionServersCheck(config));
  return results;
}

// A Blocked issue (not Manual) from the REST list, with what explains it besides the engine's records: its comments (as
// the snapshot's `items`) and its native "blocked by" numbers. A failed read leaves that part unknown: no comments, and
// dependencies from the body only.
function withBlockedEvidence(p, issue) {
  const names = labelNames(issue);
  if (!names.includes("Blocked") || names.includes("Manual")) return issue;
  const out = { ...issue };
  const read = (path) => {
    try {
      const r = p.run("gh", ["api", path, "--paginate", "--slurp"]);
      return r.ok ? JSON.parse(r.out).flat() : null;
    } catch (e) {
      ignore(`gh api ${path} gave no JSON: that part of the blocked evidence is unknown`, e);
      return null;
    }
  };
  const comments = read(`repos/{owner}/{repo}/issues/${issue.number}/comments`);
  if (comments) {
    // Like the engine snapshot: only the newest comments, and cut off when there are more.
    out.items = comments.slice(-SNAPSHOT_COMMENTS).map((c) => ({ body: c.body || "", at: c.created_at || "", login: c.user?.login ?? "", bot: c.user?.type === "Bot" }));
    out.complete = comments.length <= SNAPSHOT_COMMENTS;
  }
  const deps = read(`repos/{owner}/{repo}/issues/${issue.number}/dependencies/blocked_by`);
  if (deps) out.blockedBy = deps.map((d) => d.number);
  return out;
}

// Trackers must stay two levels deep (epic, split item, PR-sized child): a nested epic or a third level is a warning.
export function trackerDepthCheck(p) {
  const id = "trackers.depth";
  try {
    const issues = p.run("gh", ["api", "repos/{owner}/{repo}/issues?state=open&per_page=100", "--paginate", "--slurp"]);
    if (!issues.ok) return check(id, true, "not checked: cannot list the open issues");
    const found = trackerProblems(JSON.parse(issues.out).flat().filter((i) => !i.pull_request));
    return check(id, !found.length, found.length ? found.slice(0, 3).join("; ") : "trackers are at most two levels deep", "file the items under one epic and one split level; no epic inside an epic", "warn");
  } catch (e) {
    return check(id, true, `not checked: ${firstLine(e)}`);
  }
}

// Open Blocked issues the engine has no record for (engine/blocked.mjs): the engine opens a card for each; until it is
// answered they wait for nobody. A warning, never a failure.
export function blockedCheck(config, p, { dir, root, slug, now = Date.now(), store = new ConfigStore({ root, slug }) }) {
  const id = "blocked.unexplained";
  const fix = "answer its card (apm-flow decide list) or comment on the issue";
  try {
    const issues = p.run("gh", ["api", "repos/{owner}/{repo}/issues?state=open&per_page=100", "--paginate", "--slurp"]);
    if (!issues.ok) return check(id, true, "not checked: cannot list the open issues");
    const open = JSON.parse(issues.out).flat().filter((i) => !i.pull_request).map((i) => withBlockedEvidence(p, i));
    const prs = p.run("gh", ["pr", "list", "--state", "open", "--limit", "200", "--json", "number,headRefName"]);
    const found = unexplainedBlocked({ config, issues: open, prs: prs.ok ? JSON.parse(prs.out || "[]") : [], dir, store, now });
    return check(id, !found.length, found.length ? `${found.map((i) => `#${i.number}`).join(", ")} Blocked with no record in the engine` : "every Blocked issue has a reason on record", fix, "warn");
  } catch (e) {
    return check(id, true, `not checked: ${firstLine(e)}`);
  }
}

// Who agents write to GitHub as: the identity setting, the gh wrappers, the App's keys and installation, and
// the gh sign-in. One list, used by doctor, `apm-flow identity check` and the preflight.
export function identityChecks(config, p, { offline = false, root = config.root, slug = repoSlug(root) } = {}) {
  const results = [];
  const add = (r) => r && results.push(r);
  if (config.identity === "human") add(botRecommendation());
  if (config.identity === "app") {
    const ghPath = p.which("gh");
    const wrapped = isWrapperDir(path.dirname(ghPath || ""));
    const inAgent = p.isAgentSession ? p.isAgentSession() : isAgentSession();
    if (wrapped) {
      add(check("identity.wrappers", true, `gh resolves to ${ghPath} (${inAgent ? "bot active in this agent session" : "transparent in human shell; bot active in agent sessions"})`));
    } else if (!inAgent) {
      const configured = p.wrapperLocations ? p.wrapperLocations(root) : configuredWrapperLocations(root);
      if (configured.length) {
        add(check("identity.wrappers", true, `human shell uses ${ghPath || "nothing"} (expected); agent wrapper configured in ${configured.join(", ")} (verify inside an agent session)`));
      } else {
        add(check("identity.wrappers", false, `human shell uses ${ghPath || "nothing"} (expected here), but no agent-session wrapper config found`, `configure all providers (shell + Paseo): apm-flow identity session --shell (or --provider claude for Claude Code only), then restart agent sessions (${SETUP}, step 9)`));
      }
    } else {
      add(check("identity.wrappers", false, `gh resolves to ${ghPath || "nothing"} inside an agent session (would write as human login)`, `run apm-flow identity session --shell (or --provider claude for Claude Code only), then restart this agent session / Paseo daemon (${SETUP}, step 9)`));
    }
    const keys = ["client-id", "app.pem"].every((f) => p.exists(path.join(appDir(slug), f)));
    add(check("identity.keys", keys, keys ? `App keys in ${appDir(slug)}` : `missing ${appDir(slug)}/{client-id,app.pem}`, `apm-flow identity keys --slug <app slug> (${SETUP}, step 9)`));
    // git pushes take the token from gh only through gh's credential helper.
    const helper = p.run("git", ["config", "--get-all", "credential.https://github.com.helper"]);
    const viaGh = GH_HELPER_RE.test(helper.out) || GH_HELPER_RE.test(p.run("git", ["config", "--get-all", "credential.helper"]).out);
    add(check("identity.git", viaGh, viaGh ? "git uses gh's credentials" : "git does not use gh's credentials, so pushes may not be the App's", "gh auth setup-git", "warn", "gh auth setup-git"));
    if (keys && !offline) {
      const mode = p.mode ? p.mode(path.join(appDir(slug), "app.pem")) : statMode(path.join(appDir(slug), "app.pem"));
      const facts = (p.appFacts || defaultAppFacts)(slug);
      const hasWorkflows = (p.exists || fs.existsSync)(path.join(root, ".github", "workflows"));
      for (const r of appChecks(facts, { appSlug: config.appSlug, want: requiredPermissions({ hasWorkflows }), keysMode: mode })) add(r);
    }
  }

  if (!offline && config.identity === "human") {
    const who = p.run("gh", ["api", "user", "--jq", ".login"]);
    add(check("gh.auth", who.ok, who.ok ? `signed in as ${who.out}` : "gh is not signed in", "gh auth login", "error", "gh auth login"));
    if (who.ok && !isMaintainer(who.out, config.maintainers)) add(check("gh.maintainer", false, `${who.out} is not in maintainers`, `add it to maintainers in ${REPO_CONFIG_PATH} by PR, or sign in as a maintainer`, "warn"));
  }
  return results;
}

// rules.gaps: a command the workflow tells a role to run that would wait for the maintainer, the configured test and
// setup commands included, or one no role may run that would not be denied. Both are holes in the rules (design 7.5).
export function rulesGapsCheck(config, { grants = [], cwd = config.root, state = null, sources = null } = {}) {
  const gaps = [];
  const mandated = Object.fromEntries(Object.entries(MANDATED).map(([role, cmds]) => [role, [...cmds, ...(rolePolicy(config, role).caps.includes("test") ? [...["test", "setup"].map((k) => config.commands?.[k]), ...checkCommands(config)].filter(Boolean) : [])]]));
  for (const [role, commands] of Object.entries(mandated))
    for (const command of new Set(commands)) {
      const e = explain({ config, grants, role, command, cwd, state });
      if (e.decision !== "allow") gaps.push(`${role} would ${e.decision === "ask" ? "wait for you to run" : "be denied"} \`${command}\` (${e.rule})`);
    }
  for (const [role, commands] of Object.entries(FORBIDDEN))
    for (const command of commands) if (explain({ config, grants, role, command, cwd, state }).decision !== "deny") gaps.push(`${role} is not denied \`${command}\``);
  gaps.push(...promptCommandDrift({ root: KIT_ROOT, config, rolePrompt, explain, grants, cwd, state, sources }));
  return check("rules.gaps", !gaps.length, gaps.length ? `${gaps.length} gap(s): ${gaps.slice(0, 3).join("; ")}${gaps.length > 3 ? "; ..." : ""}` : "every command the workflow mandates is allowed, every forbidden one denied", "apm-flow permissions explain <role> '<command>' shows the rule; add one under permissions.rules.<role> in your local profile, or fix the rule that allows too much", "warn");
}

// The dependency install of an npm repository, judged without running anything: stale when `node_modules` is
// missing, was not installed from the lockfile (no `node_modules/.package-lock.json`), or the lockfile changed
// after the last install. Only a repository whose test, setup or check commands actually run npm is judged; any
// other stack's install is the repository's own `commands.setup`, which doctor cannot date. Returns null when
// not applicable, else { stale, reason }.
export function depsState(config, { root, exists, mtime }) {
  if (!exists(path.join(root, "package.json"))) return null;
  const commands = [config?.commands?.test, config?.commands?.setup, ...checkEntries(config?.checks).map((c) => c.command)];
  if (!commands.some((c) => typeof c === "string" && /\bnpm\b/.test(c))) return null;
  const nm = path.join(root, "node_modules");
  if (!exists(nm)) return { stale: true, reason: "node_modules is missing" };
  const lock = path.join(root, "package-lock.json");
  if (exists(lock)) {
    const marker = path.join(nm, ".package-lock.json");
    if (!exists(marker)) return { stale: true, reason: "node_modules was not installed from package-lock.json (no .package-lock.json inside it)" };
    if ((mtime(marker) ?? 0) < (mtime(lock) ?? 0)) return { stale: true, reason: "package-lock.json changed after the last install" };
  }
  return { stale: false, reason: "node_modules matches package-lock.json" };
}

// deps: the install the repository's own checks run against. A warning: CI installs from the lockfile itself,
// so this only bites local runs (typecheck, lint, tests) on this machine.
export function depsCheck(config, opts) {
  const state = depsState(config, opts);
  if (!state) return [];
  const setup = typeof config?.commands?.setup === "string" && config.commands.setup.trim() ? config.commands.setup.trim() : null;
  return [check("deps", !state.stale, state.stale ? `the repository's dependencies are stale: ${state.reason}` : state.reason, setup ? `run the repository's setup command: ${setup}` : "set commands.setup in .github/apm/config.yml (for example `npm ci --cache .apm/npm-cache`) and run it", "warn")];
}

// The setup command's dependency step (`apm-flow setup`): when the install is stale and the repository names
// a setup command, run it (run(setup) -> { status, stdout, stderr }); with none, name the step for the
// maintainer instead of guessing one. Returns { print } to report, { left } for "What is left", or
// { failed: { title, todo } }; {} when the install is fresh or not an npm one. Loads the config itself, so a
// repository whose config cannot be read yet simply skips the step.
export function setupDependencies(root, { dryRun = false, run } = {}) {
  let config;
  try {
    config = loadConfig(root);
  } catch (e) {
    ignore("config not readable yet: the dependency step is skipped", e);
    return {};
  }
  const state = depsState(config, { root, exists: fs.existsSync, mtime: statMtime });
  if (!state?.stale) return {};
  const setup = typeof config.commands?.setup === "string" && config.commands.setup.trim() ? config.commands.setup.trim() : null;
  if (!setup) return { left: `This machine's dependencies are stale (${state.reason}) and the repository names no setup command: set commands.setup in ${REPO_CONFIG_PATH} (for example \`npm ci --cache .apm/npm-cache\`), run it, then run apm-flow setup again.` };
  if (dryRun) return { print: `would run the repository's setup command: ${setup} (${state.reason})` };
  const r = run(setup);
  if (r.status !== 0) return { failed: { title: `the repository's setup command failed: ${setup}`, todo: `${(r.stderr || r.stdout || "").trim().split("\n").slice(-5).join("\n")}\nFix what it names, run it by hand, then run apm-flow setup again.` } };
  return { print: `ran the repository's setup command (${state.reason}): ${setup}` };
}

// permissions.grants: grants that can no longer do anything: a literal command line "Always allow" would not record
// today (it never comes back verbatim), a Paseo control tool Tier 0 denies whatever the grant says, and a path under
// /tmp or /var/folders (scratch files live in the worktree's .apm/tmp since v3).
export function grantsCheck(grants = []) {
  const stale = [];
  for (const g of grants) {
    const p = String(g.pattern ?? "");
    const why =
      /^(?:mcp_paseo_|mcp__paseo__|mcp paseo\/)(?:respond_to_permission|cancel_agent|archive_agent|create_agent|fork_agent|reload_agent|update_agent|delete_agent|create_workspace|archive_workspace)\b/.test(p) ? "Tier 0 denies it"
      : /(?:^|[\s=])\/(?:tmp|var\/folders|private\/tmp)\//.test(p) ? "scratch path outside the worktree"
      : !/^(?:Read|Edit|Write|MultiEdit|NotebookEdit) /.test(p) && !/^\S+: /.test(p) && !p.includes("*") && patternFor({ name: "Bash", kind: "tool", input: { command: p } }) === null ? "one-off command line"
      : null;
    if (why) stale.push(`${g.id} (${why})`);
  }
  return check("permissions.grants", !stale.length, stale.length ? `${stale.length} grant(s) that never match or no longer apply: ${stale.slice(0, 4).join(", ")}${stale.length > 4 ? ", ..." : ""}` : `${grants.length} grant(s), none stale`, "apm-flow permissions ls; the maintainer removes each with apm-flow permissions revoke <id>", "warn");
}

// permissions.readable: entries the broker ignores, each with the reason: relative, missing, `/`, the home directory or
// an ancestor, or one that holds or lies inside a credential path (readableProblem, by real path too).
export function readableCheck(config, home = process.env.HOME || os.homedir()) {
  const entries = config?.permissions?.readable || [];
  const problems = [];
  for (const entry of entries) {
    const abs = entry === "~" ? home : entry.startsWith("~/") ? path.join(home, entry.slice(2)) : entry;
    const why = !path.isAbsolute(abs) ? "relative" : !fs.existsSync(abs) ? "missing" : readableProblem(abs, home);
    if (why) problems.push(`${entry} (${why})`);
  }
  return check("permissions.readable", !problems.length, problems.length ? `permissions.readable entries the broker ignores: ${problems.join(", ")}` : `${entries.length} entr${entries.length === 1 ? "y" : "ies"}, none risky`, "narrow or remove the entry under permissions.readable in .github/apm/config.yml or your profile", "warn");
}

// notify.args: a `notify` command that puts {title} or {message} inside a script string (osascript -e, sh -c, bash -c)
// lets the text of an issue run as code. The argument right after the script flag is the script, so any placeholder in it
// is unsafe, even when it is the whole argument. A placeholder in a later argument reaches the program as data.
// `env` in front (with its options and NAME=VALUE words) is skipped. For sh and bash the flag can sit in a cluster (-lc, -ec).
const NOTIFY_SCRIPT_FLAG = { osascript: (a) => a === "-e", sh: (a) => /^-[a-z]*c[a-z]*$/.test(a), bash: (a) => /^-[a-z]*c[a-z]*$/.test(a) };
export function notifyCheck(config) {
  const command = Array.isArray(config?.notify) ? config.notify.map(String) : [];
  let start = 0;
  if (path.basename(command[0] || "") === "env") {
    start = 1;
    while (start < command.length && (command[start].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(command[start]))) start++;
  }
  const isScriptFlag = NOTIFY_SCRIPT_FLAG[path.basename(command[start] || "")];
  const unsafe = isScriptFlag ? command.filter((arg, i) => i > start && isScriptFlag(command[i - 1]) && /\{(title|message)\}/.test(arg)) : [];
  return check(
    "notify.args",
    !unsafe.length,
    unsafe.length ? `notify puts {title} or {message} inside a script string (${unsafe.map((a) => JSON.stringify(a)).join(", ")}); the text of an issue could run as code` : command.length ? "notify passes the placeholders as separate arguments" : "no notify command",
    "pass {title} and {message} as separate arguments, as .github/apm/config.yml shows (osascript: on run argv, item 1 of argv)",
    "warn",
  );
}

// repo.checkout: the primary checkout sits on the default branch but behind it (no fetch: reads the local ref, so it
// works offline). The repository config is read from the ref (workflow/spec/config.md), but files the engine reads from
// the tree (verifier memory, profile templates) and a hot update still need the checkout current. Passes on any other
// branch, without an origin remote, or when the branch cannot be read.
export function checkoutBehindCheck(p, root) {
  const ok = check("repo.checkout", true, "not behind the default branch");
  const run = (...args) => p.run("git", ["-C", root, ...args]);
  const base = run("symbolic-ref", "--short", "refs/remotes/origin/HEAD");
  const ref = base.ok && base.out.trim() ? base.out.trim() : "origin/main";
  const head = run("symbolic-ref", "--short", "HEAD");
  if (!head.ok || `origin/${head.out.trim()}` !== ref) return ok;
  const behind = run("rev-list", "--count", `HEAD..${ref}`);
  const n = behind.ok ? Number(behind.out.trim()) : 0;
  if (!(n > 0)) return ok;
  return check("repo.checkout", false, `${n} commit${n === 1 ? "" : "s"} behind ${ref}`, `git merge --ff-only ${ref} in ${root} (after git fetch origin)`, "warn");
}

// provider.confine: a provider whose compiled policy has a problem, a run switched to native full-access in Paseo (the
// provider then never asks, so no APM rule is consulted), and unattended-allow entries in force.
export function providerConfineCheck(config, { runs = [], entries = [] } = {}) {
  const problems = [];
  const providers = [...new Set(allParticipatingTargets(config).map((t) => parseTarget(t).provider))];
  // A provider with no compiler (OpenCode) is broker-only: provider.capabilities names it. Muse compiles to sandbox
  // flags (policy.mjs), so its roles are checked here like the other compiled providers.
  for (const provider of providers.filter((x) => COMPILED_PROVIDERS.includes(x))) for (const role of POLICY_ROLES) for (const p of compile(config, role, provider, {}).problems.filter((x) => !/empty placeholder/.test(x))) problems.push(`${role} on ${provider}: ${p}`);
  for (const r of runs.filter((x) => x.bypass)) problems.push(`run ${r.run} (${r.role}${r.ref?.issue ? ` #${r.ref.issue}` : ""}) is in native ${r.bypass}: its provider bypasses APM's deny rules; switch it back in Paseo`);
  for (const r of runs.filter((x) => x.permission?.mode && BYPASS_MODES.has(x.permission.mode))) problems.push(`run ${r.run} (${r.role}) has bypass mode ${r.permission.mode}`);
  for (const e of entries.filter((x) => x.kind === "unattended-allow")) problems.push(`unattended-allow ${e.id} for ${e.run ? `run ${e.run}` : `every ${e.role}`} until ${e.until}: the broker approves what would wait for you`);
  return check("provider.confine", !problems.length, problems.length ? problems.join("; ") : `${providers.join(", ") || "no provider"}: policies compile, no bypass`, "restore the run's mode in Paseo, or `apm-flow runtime rm <id>` to end an unattended-allow; fix the policy named", "warn");
}

// A live session whose settings file differs from the current compile (a rule change since it was written). The engine
// rewrites such a file on its next tick; a file it cannot read (invalid JSON) stays as it is and is named here.
export function confineStaleCheck(config, { runs = [], supervisor = null, root } = {}) {
  const sessions = [
    ...(supervisor?.provider && root ? [{ name: "supervisor", r: { role: "supervisor", provider: parseTarget(supervisor.provider).provider }, cwd: root, rulesRefreshedAt: supervisor.rulesRefreshedAt }] : []),
    ...runs.filter((r) => r.cwd).map((r) => ({ name: `run ${r.run} (${r.role}${r.ref?.issue ? ` #${r.ref.issue}` : ""})`, r, cwd: r.cwd, rulesRefreshedAt: r.rulesRefreshedAt })),
  ];
  const shared = sharedFolders(runs);
  const stale = [];
  const broken = [];
  const unrefreshed = [];
  const restart = [];
  for (const s of sessions) {
    if (s.rulesRefreshedAt) restart.push(`${s.name}: its file was rewritten at ${s.rulesRefreshedAt}, but the session read its rules at start`);
    const c = confineStale(config, s.r, s.cwd);
    if (c?.problem) broken.push(`${s.name}: ${c.problem}`);
    else if (c?.stale && shared.has(s.cwd)) unrefreshed.push(`${s.name}: shares its folder with another live run, so the engine does not rewrite it (${c.detail})`);
    else if (c?.stale) stale.push(`${s.name}: ${c.detail}`);
  }
  const problems = [...stale, ...unrefreshed, ...broken, ...restart];
  const fixes = [];
  if (stale.length) fixes.push("the next engine tick rewrites the file; if it stays, check that the engine runs (apm-flow doctor: engine)");
  if (unrefreshed.length) fixes.push("the file is rewritten when one of the runs in that folder ends and the next turn confines it");
  if (broken.length) fixes.push("repair the JSON of the file named (the engine never overwrites a file it cannot read), or delete it; the next engine tick writes it");
  if (restart.length) fixes.push("restart the session named in Paseo (or end the run), so it starts with the new rules");
  return check(
    "confine.stale",
    !problems.length,
    problems.length ? problems.join("; ") : "every live session's settings file matches the current compile",
    fixes.join("; "),
    "warn",
  );
}

export const failures = (results) => results.filter((r) => !r.ok && r.level === "error");

export function formatDoctor(results) {
  const lines = results.map((r) => `${r.ok ? "ok  " : r.level === "warn" ? "warn" : "FAIL"} ${r.id.padEnd(22)} ${r.detail}${r.fix ? `\n     fix: ${r.fix}` : ""}`);
  const bad = failures(results).length;
  lines.push(bad ? `\n${bad} check(s) failed. Fix them, or run the apm-setup skill, then run \`apm-flow doctor\` again.` : "\nAll required checks passed.");
  return lines.join("\n");
}

// identity: human: agents act as the maintainer. Works, but a bot identity is strongly recommended.
export const botRecommendation = () =>
  check("identity.bot", false, "agents write to GitHub as your own login", "recommended: give agents a bot identity (a GitHub App): run the apm-setup skill, step 9 (apm-flow identity guide)", "warn");

// identity: app, from GitHub's answers (appFacts). One check per thing that can be wrong, each with its own fix.
export function appChecks(facts, { appSlug, want, keysMode = null }) {
  const out = [];
  if (keysMode !== null && keysMode & 0o077) out.push(check("identity.keys.mode", false, "app.pem can be read by other users", "chmod 600 app.pem in the App key directory", "warn"));
  if (facts.error === "keys") return [...out, check("identity.app", false, facts.detail, "apm-flow identity keys --slug <app slug> (apm-setup step 9)")];
  if (!facts.app) return [...out, check("identity.app", false, `could not ask GitHub about the App: ${facts.detail}`, "check the network, then run apm-flow doctor again", "warn")];
  out.push(check("identity.app", facts.app.slug === appSlug, facts.app.slug === appSlug ? `App ${appSlug}` : `the keys belong to App ${facts.app.slug}, but appSlug is ${appSlug}`, `set appSlug: ${facts.app.slug} in your .github/apm.yml, or save the keys of ${appSlug}`));
  if (facts.error) return [...out, check("identity.install", false, facts.detail, "check the network, then run apm-flow doctor again", "warn")];
  if (!facts.installed) return [...out, check("identity.install", false, `App ${facts.app.slug} cannot see this repository (not installed, or installed without this repository selected)`, `install it, or add this repository to the installation: ${facts.installUrl}`)];
  out.push(check("identity.install", true, `installed (${facts.installation.settings})`));
  const missing = missingPermissions(facts.installation.permissions, want);
  if (!missing.length) out.push(check("identity.permissions", true, Object.keys(want).join(", ")));
  else {
    // Granted to the App but not yet accepted on the installation, or not granted to the App at all.
    const onApp = missing.filter((m) => (LEVEL[facts.app.permissions?.[m.name]] || 0) >= LEVEL[m.want]);
    const list = missing.map((m) => `${m.name} ${m.want} (has ${m.have})`).join(", ");
    const fix = onApp.length === missing.length ? `accept the App's new permissions: ${facts.installation.settings}` : `in the App's settings (${facts.app.url} → Permissions & events) grant ${missing.map((m) => `${m.name}: ${m.want}`).join(", ")}, save, then accept them on ${facts.installation.settings}`;
    out.push(check("identity.permissions", false, `missing ${list}`, fix));
  }
  return out;
}
