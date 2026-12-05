// Preflight: every requirement the workflow needs, each with a specific fix. Operational skills and the
// dispatcher run it first and stop when it fails. Nothing is cached, so a broken setup always shows.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { AGY_SETTINGS_PATH, commandValueWarnings, isAgy, renderProblems, settingsSource, validateSettings, wildcardRules } from "./agysettings.mjs";
import { CONFIG_PATH, EXAMPLE_PATH, isTracked, KIT_ROOT, loadConfig, memoryFile, repoRoot } from "./config.mjs";
import { configuredWrapperLocations, GH_HELPER_RE, isAgentSession, isWrapperDir, LEVEL, appDir, missingPermissions, requiredPermissions } from "./identity.mjs";
import { labelDrift } from "./labels.mjs";
import { checkMemory } from "./memory.mjs";
import { applyLocalPermissions, readPermissions, supportsLocalPermissions } from "./permissions.mjs";
import { agyEffortProblem, commandPassesEffort, defaultDepthProblem, isMaintainer } from "./protocol.mjs";
import { allParticipatingProviders, allParticipatingTargets, applyPermissionMode, HEADLESS_ACCESS, isUnsandboxed, parseTarget, PROVIDERS, resolveProvider, roleProviders } from "./providers.mjs";
import { reviewProviders } from "./review.mjs";
import { isInstalled, platformKind, unitName } from "./schedule.mjs";
import { installed, VERSION } from "./skills.mjs";
import { repoSlug } from "./state.mjs";

const SETUP = "run the apm-setup skill";

// "gh version 2.69.0 (…)" -> [2, 69, 0]
export const parseVersion = (text) => (/(\d+)\.(\d+)(?:\.(\d+))?/.exec(text || "") || []).slice(1, 4).map((n) => Number(n || 0));
export const atLeast = (have, want) => {
  for (let i = 0; i < 3; i++) if ((have[i] ?? 0) !== want[i]) return (have[i] ?? 0) > want[i];
  return true;
};

export const check = (id, ok, detail, fix, level = "error") => ({ id, ok, level, detail, fix: ok ? null : fix });

// The verifier memory: present, every section, within the size limit. text is null when the file is missing.
export function memoryCheck(rel, text) {
  if (text === null) return check("memory", false, `${rel} is missing`, `${SETUP} (it writes the file from the repository's rules)`);
  const problems = checkMemory(text);
  // Over the size limit is a warning: memory collect can push it over, and that must not stop every agent run.
  const oversize = problems.length && problems.every((p) => p.includes("prune to"));
  return check("memory", !problems.length, problems.length ? `${rel}: ${problems.join("; ")}` : `${rel} within limits`, `prune or fix ${rel} (rules: the kit's workflow/spec/memory.md)`, oversize ? "warn" : "error");
}

// The repository's post-merge steps (workflow/spec/landing.md). text is null when the file is missing; onDefault says
// whether origin's default branch has it (null: unknown, e.g. origin/HEAD is not set). A missing or empty file stops
// only landing (the lander blocks on it), so it warns instead of stopping every other run.
// preMerge (the steps right before the merge) is checked the same way.
export function mergeHookCheck(key, rel, text, onDefault = null) {
  const ok = Boolean(text?.trim()) && onDefault !== false;
  const detail = !text?.trim() ? `${rel} is ${text === null ? "missing" : "empty"}` : onDefault === false ? `${rel} is not on the default branch yet` : `${rel} present`;
  const what = key === "preMerge" ? "pre-merge" : "post-merge";
  return check(key, ok, detail, `write the repository's ${what} steps there and commit them to the default branch (the lander reads them from there), or set ${key}: "" in ${CONFIG_PATH}`, "warn");
}
export const postMergeCheck = (rel, text, onDefault = null) => mergeHookCheck("postMerge", rel, text, onDefault);

// agy's permission rules for headless runs (issue #58). text: the file's content; source: "repository" or "kit".
// A file that does not parse stops every agy run, so it fails; a bare wildcard or the kit's defaults only warn.
// rendered: problems rendering every role with this machine's values (renderProblems), [] when none.
// commands: config.commands, whose values fill {test}, {setup} and {deploy}.
export function agySettingsCheck(text, source, rendered = [], commands = {}) {
  const where = source === "kit" ? "the kit's default agy rules" : AGY_SETTINGS_PATH;
  let spec;
  try {
    spec = JSON.parse(text);
  } catch (e) {
    return check("agy.settings", false, `${where} does not parse: ${e.message}`, `fix the JSON in ${AGY_SETTINGS_PATH}`);
  }
  const problems = validateSettings(spec);
  if (problems.length) return check("agy.settings", false, `${where}: ${problems.join("; ")}`, `fix ${AGY_SETTINGS_PATH} (docs/headless-permissions.md)`);
  if (rendered.length) return check("agy.settings", false, rendered.join("; "), `fix ${AGY_SETTINGS_PATH}, or set the command its placeholder names in your config`);
  const wild = wildcardRules(spec);
  const values = commandValueWarnings(spec, commands);
  if (wild.length) return check("agy.settings", false, `${where} allows everything with ${wild.join(", ")}`, `replace each with narrow rules (a path, or a command and subcommand) in ${AGY_SETTINGS_PATH}`, "warn");
  if (values.length) return check("agy.settings", false, values.join("; "), `split the command into plain commands, each its own rule in ${AGY_SETTINGS_PATH}`, "warn");
  // A file from before the git-worktree group: its writers cannot run git add or commit in a linked worktree.
  const noGit = Object.keys(spec.roles).filter((role) => {
    const rules = spec.roles[role].flatMap((g) => spec.groups[g]?.allow || []);
    return rules.includes("write_file({worktree})") && !rules.some((r) => r.startsWith("write_file(") && /\{git(dir|common)\}/.test(r));
  });
  if (noGit.length) return check("agy.settings", false, `${where}: ${noGit.join(", ")} can write the worktree but have no write_file({gitdir}) rule, so git add and git commit fail in a linked worktree`, `add the "git-worktree" group from the kit's workflow/templates/agy-settings.json to ${noGit.map((r) => `roles.${r}`).join(" and ")} in ${AGY_SETTINGS_PATH}`, "warn");
  if (source === "kit") return check("agy.settings", false, `no ${AGY_SETTINGS_PATH}; headless agy runs use the kit's default rules`, `optional: copy the kit's workflow/templates/agy-settings.json to ${AGY_SETTINGS_PATH}, add your test commands, and commit it`, "warn");
  return check("agy.settings", true, `${AGY_SETTINGS_PATH} valid, roles: ${Object.keys(spec.roles).join(", ")}`);
}

// Recommended design skills (designSkills): never required, so a missing one is a warning the overseer turns into a
// question for the maintainer. names: the configured skills; find(name) -> true, false, or null when it cannot tell
// (a plugin skill such as plugin:skill).
export function designSkillsCheck(provider, names, find) {
  if (!names.length) return null;
  const missing = names.filter((n) => find(n) === false);
  const unknown = names.filter((n) => find(n) === null);
  const note = unknown.length ? `; not checked: ${unknown.join(", ")}` : "";
  return check(
    "design.skills",
    !missing.length,
    missing.length ? `recommended design skills not installed for ${provider}: ${missing.join(", ")}${note}` : `design skills installed for ${provider}: ${names.filter((n) => !unknown.includes(n)).join(", ") || "none checked"}${note}`,
    `optional: install them for ${provider} (user or repository skills), or change designSkills in your ${CONFIG_PATH}; design work runs without them`,
    "warn",
  );
}

// Skills of one provider: every unit present in some scope, and every present unit stamped with this CLI's version.
export function evaluateSkills(provider, scopes, version, required) {
  const present = scopes.flatMap(({ scope, units }) => units.filter((u) => u.version).map((u) => ({ ...u, scope })));
  const complete = scopes.find(({ units }) => units.every((u) => u.version));
  const drift = present.filter((u) => u.version !== version);
  if (drift.length) {
    const scope = drift[0].scope;
    return check(`skills.${provider}`, false, `${drift.length} installed unit(s) built for ${drift[0].version}, CLI is ${version}`, `apm-flow skills update --provider ${provider} --scope ${scope}`);
  }
  if (!complete) {
    if (!required && !present.length) return null;
    return check(`skills.${provider}`, false, present.length ? "partly installed" : "not installed", `apm-flow skills install --provider ${provider} --scope user`);
  }
  return check(`skills.${provider}`, true, `${complete.scope} scope, version ${version}`);
}

const probeRun = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 30_000 });
  return { ok: r.status === 0, out: `${r.stdout || ""}${r.stderr || ""}`.trim() };
};

// Every apm-flow on PATH, by real path. Agents may run with another PATH than the maintainer's shell (a tool's own
// Node first, say) and then get an older copy that misreads the config, so more than one copy is a warning.
export function cliCopiesCheck(paths, realpath = (f) => fs.realpathSync(f)) {
  const real = [...new Set(paths.filter(Boolean).map((f) => {
    try {
      return realpath(f);
    } catch {
      return f;
    }
  }))];
  return check("cli.copies", real.length <= 1, real.length <= 1 ? `one apm-flow on PATH` : `${real.length} apm-flow installs on PATH: ${real.join(", ")}`, "keep one: remove the others with the npm that installed them (`npm uninstall -g apm`), so agents with another PATH run the same version", "warn");
}

// GitHub's answers about the App, from the async identity library, in a child process so doctor stays synchronous.
function defaultAppFacts(slug) {
  const r = spawnSync(process.execPath, [path.join(KIT_ROOT, "..", "bin", "apm-flow.mjs"), "identity", "facts", "--slug", slug], { encoding: "utf8", timeout: 40_000 });
  try {
    const facts = JSON.parse(r.stdout || "");
    if (facts && typeof facts === "object") return facts;
  } catch {}
  return { error: "network", detail: (r.error?.message || r.stderr || "no answer from GitHub").trim().split("\n")[0] };
}

// probe is injectable for tests: { run(cmd, args) -> {ok,out}, which(cmd) -> path|"", exists(path) -> bool, read?(path) -> text|null }.
export function runDoctor({ cwd = process.cwd(), offline = false, probe } = {}) {
  const p = probe || { run: (c, a) => probeRun(c, a, cwd), which: (c) => probeRun("sh", ["-c", 'command -v "$1"', "_", c]).out.split("\n")[0], exists: fs.existsSync, whichAll: (c) => (spawnSync("sh", ["-c", 'which -a "$1"', "_", c], { encoding: "utf8" }).stdout || "").split("\n") };
  const results = [];
  const add = (r) => r && results.push(r);

  add(check("node", atLeast(parseVersion(process.versions.node), [22, 0, 0]), `node ${process.versions.node}`, "install Node.js 22 or newer"));
  // Stdout only: a which that also reports misses on stderr must not add a bogus path. A test probe without whichAll skips it.
  add(cliCopiesCheck(p.whichAll ? p.whichAll("apm-flow") : []));
  const git = p.run("git", ["--version"]);
  add(check("git", git.ok, git.ok ? git.out : "git not found", "install git"));
  const ghv = p.run("gh", ["--version"]);
  add(check("gh", ghv.ok && atLeast(parseVersion(ghv.out), [2, 48, 0]), ghv.ok ? ghv.out.split("\n")[0] : "gh not found", "install the GitHub CLI 2.48 or newer (https://cli.github.com)"));

  let config;
  try {
    config = loadConfig(repoRoot(cwd));
    const { example, personal } = config.files;
    const names = [example && EXAMPLE_PATH, personal && CONFIG_PATH].filter(Boolean).join(" + ");
    add(check("config", true, `${names} valid${personal ? "" : ` (no ${CONFIG_PATH} of your own; apm-flow init writes one)`}`));
    // The personal file holds one developer's choices; committed, it would impose them on everyone.
    if (example && personal && personal.startsWith(config.root + path.sep) && (p.tracked || isTracked)(config.root, CONFIG_PATH)) {
      add(check("config.personal", false, `${CONFIG_PATH} is committed, but it is your own file`, `move shared settings to ${EXAMPLE_PATH}, then \`git rm --cached ${CONFIG_PATH}\` and add it to .gitignore`, "warn"));
    }
  } catch (e) {
    add(check("config", false, e.message, `${SETUP}, or \`apm-flow init\``));
    return results;
  }
  const root = config.root;
  const slug = repoSlug(root);
  const read = p.read || ((f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null));
  add(memoryCheck(config.verifierMemory, read(memoryFile(root, config.verifierMemory))));
  for (const key of ["preMerge", "postMerge"]) {
    if (!config[key]) continue;
    const known = p.run("git", ["rev-parse", "--verify", "--quiet", "origin/HEAD"]).ok;
    const onDefault = known ? p.run("git", ["cat-file", "-e", `origin/HEAD:${config[key]}`]).ok : null;
    add(mergeHookCheck(key, config[key], read(path.join(root, config[key])), onDefault));
  }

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
    add(check("identity.git", viaGh, viaGh ? "git uses gh's credentials" : "git does not use gh's credentials, so pushes may not be the App's", "gh auth setup-git", "warn"));
    if (keys && !offline) {
      const mode = p.mode ? p.mode(path.join(appDir(slug), "app.pem")) : (() => { try { return fs.statSync(path.join(appDir(slug), "app.pem")).mode; } catch { return null; } })();
      const facts = (p.appFacts || defaultAppFacts)(slug);
      const hasWorkflows = (p.exists || fs.existsSync)(path.join(root, ".github", "workflows"));
      for (const r of appChecks(facts, { appSlug: config.appSlug, want: requiredPermissions({ hasWorkflows }), keysMode: mode })) add(r);
    }
  }

  if (!offline) {
    if (config.identity === "human") {
      const who = p.run("gh", ["api", "user", "--jq", ".login"]);
      add(check("gh.auth", who.ok, who.ok ? `signed in as ${who.out}` : "gh is not signed in", "gh auth login"));
      if (who.ok && !isMaintainer(who.out, config.maintainers)) add(check("gh.maintainer", false, `${who.out} is not in maintainers`, `add it to maintainers in ${CONFIG_PATH}, or sign in as a maintainer`, "warn"));
    }
    const repo = p.run("gh", ["api", "repos/{owner}/{repo}", "--jq", "[.full_name, (.permissions.push // \"app\")] | @tsv"]);
    const [name, push] = repo.out.split("\t");
    add(check("repo.access", repo.ok && push !== "false", repo.ok ? `${name}, ${push === "app" ? "App installation" : "write access"}` : repo.out.split("\n")[0] || "cannot read the repository", "check gh auth and that the acting identity can push to the repository"));
    if (repo.ok) {
      const live = p.run("gh", ["api", "repos/{owner}/{repo}/labels?per_page=100", "--paginate", "--slurp"]);
      const drift = live.ok ? labelDrift(JSON.parse(live.out).flat(), config.labels) : ["cannot list labels"];
      add(check("labels", !drift.length, drift.length ? drift.slice(0, 3).join("; ") : `${config.labels.length} labels in sync`, "apm-flow labels sync"));
    }
  }

  // Providers in use: every participating provider (required) and any other provider with this kit installed.
  const participating = allParticipatingProviders(config);
  for (const name of [...new Set([...participating, ...Object.keys(PROVIDERS), ...Object.keys(config.providers)])]) {
    const required = participating.includes(name);
    let scopes;
    try {
      scopes = ["user", "project"].map((scope) => ({ scope, units: installed(config, name, scope, root) }));
    } catch (e) {
      if (required) add(check(`skills.${name}`, false, e.message, `set providers.${name}.skillsDir in ${CONFIG_PATH}`));
      continue;
    }
    const r = evaluateSkills(name, scopes, VERSION, required);
    if (!r) continue;
    add(r);
    const cmd = resolveProvider(config, name).command[0];
    const cli = p.run(cmd, ["--version"]);
    add(check(`provider.${name}`, cli.ok, cli.ok ? `${cmd} ${cli.out.split("\n")[0]}` : `${cmd} is not callable`, `install the ${name} CLI or set providers.${name}.command`));
    const legacy = PROVIDERS[name]?.legacySkillsDir?.();
    if (legacy && ["apm-work-issue", "apm-overseer"].some((s) => p.exists(path.join(legacy, s)))) {
      add(check(`skills.${name}.legacy`, false, `old copies in ${legacy} can show up twice`, `delete ${legacy}/apm-* (the current location is ~/.agents/skills)`, "warn"));
    }
  }

  const dispatcher = parseTarget(config.dispatch.provider).provider;
  // Design skills are looked up for the dispatch provider, the one that runs design agents.
  const ds = config.designSkills;
  const dirs = (() => {
    try {
      const prov = resolveProvider(config, dispatcher);
      const sd = prov.skillsDir;
      const extra = typeof prov.extraSkillsDirs === "function" ? prov.extraSkillsDirs() : Array.isArray(prov.extraSkillsDirs) ? prov.extraSkillsDirs : [];
      return [
        ...(sd ? [typeof sd.user === "function" ? sd.user() : sd.user, sd.project && path.join(root, sd.project)] : []),
        ...extra,
      ].filter(Boolean);
    } catch {
      return [];
    }
  })();
  add(designSkillsCheck(dispatcher, [ds.primary, ...ds.secondary].filter(Boolean), (n) => (n.includes(":") || !dirs.length ? null : dirs.some((d) => p.exists(path.join(d, n, "SKILL.md"))))));

  // Check the actual dispatch and landing targets, including their fallbacks. Review commands stay read-only.
  const workerTargets = new Set([...roleProviders(config, "implementer"), ...roleProviders(config, "lander")]);
  // Unsized work runs on models.default: warn when that is deeper than the M entry (it once ran everything on the
  // deepest tier).
  for (const target of workerTargets) {
    const problem = defaultDepthProblem(resolveProvider(config, target));
    if (problem) add(check(`models.${target}`, false, problem, `set providers.${target.replace(":", ".pools.")}.models.default: M in ${CONFIG_PATH} (size picks the model list, efforts the depth), or label every issue with a size`, "warn"));
  }
  for (const target of workerTargets) {
    const { provider } = parseTarget(target);
    if (!Object.hasOwn(HEADLESS_ACCESS, provider)) continue;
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
    } catch {
      return false;
    }
  });
  if (runsAgy) {
    const { file, source } = settingsSource(root);
    add(agySettingsCheck(read(file) ?? "", source, p.read ? [] : renderProblems(config, root), config.commands));
  }
  for (const target of allParticipatingTargets(config)) {
    let adapter;
    try {
      adapter = resolveProvider(config, target);
    } catch {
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
      add(check(`agy.effort.${target}`, false, problem.detail, `remove --effort from ${problem.commands.map(keyFor).join(" and ")} in ${CONFIG_PATH}; agy chooses effort from the model name`, "warn"));
    }
  }

  // Every provider that takes part in reviews needs its review tool.
  for (const name of reviewProviders(config)) {
    const tool = resolveProvider(config, name).review || {};
    if (!tool.skill && !tool.command) {
      add(check(`review.${name}`, false, "no review tool configured", `set providers.${name}.review.command (or .skill) in ${CONFIG_PATH}`));
      continue;
    }
    const cmd = (tool.command || resolveProvider(config, name).command)[0];
    const cli = p.run(cmd, ["--version"]);
    add(check(`review.${name}`, cli.ok, cli.ok ? `${tool.skill ? `skill ${tool.skill}` : ""}${tool.skill && tool.command ? ", " : ""}${tool.command ? `${cmd} command` : ""}` : `${cmd} is not callable`, `install the ${name} CLI or change review.providers`));
  }

  const kind = platformKind();
  for (const job of config.schedule.jobs) {
    const name = unitName(slug, job);
    if (kind === "cron") add(check(`schedule.${job}`, false, "cron entries cannot be verified", `apm-flow schedule print ${job} and keep it in your crontab`, "warn"));
    else add(check(`schedule.${job}`, isInstalled(kind, name), `${kind} ${name}`, `apm-flow schedule install ${job}`));
  }
  const quotaActive = config.quota.enabled || Object.values(config.quota.providers || {}).some((pq) => pq?.enabled);
  if (quotaActive) {
    const targets = allParticipatingTargets(config);
    const withReader = targets.filter((t) => {
      try {
        return Boolean(resolveProvider(config, t).quota);
      } catch {
        return false;
      }
    });
    const missing = targets.filter((t) => !withReader.includes(t));
    const summary = targets
      .map((t) => {
        const base = parseTarget(t).provider;
        const pq = config.quota.providers?.[t] ?? config.quota.providers?.[base];
        const enabled = pq?.enabled ?? config.quota.enabled;
        const pct = pq?.pausePercent ?? config.quota.pausePercent;
        return enabled ? `${t}@${pct}%` : `${t}:off`;
      })
      .join(", ");
    add(
      check(
        "quota",
        withReader.length > 0,
        withReader.length
          ? `${targets.length > 1 ? `guard (${summary})` : `guard at ${config.quota.pausePercent}%`}${missing.length ? `; no reader for ${missing.join(", ")}` : ""}`
          : `${targets.join(", ")} has no quota reader`,
        `set quota.enabled: false in ${CONFIG_PATH}`,
      ),
    );
  }
  return results;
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
