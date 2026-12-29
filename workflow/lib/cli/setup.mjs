// `apm-flow setup` and `apm-flow init`: a new machine and repository. bin/cli.mjs dispatches to these handlers from its
// COMMAND_TABLE and passes the handler context (the parsed command line, fail, kit, print and the other shared helpers).
import { loadChecked } from "../kit-intact.mjs";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

// Every module loads through `need`: a failed load exits 75 with the install marker, and the kit is checked after each
// load, before the command acts (workflow/spec/engine.md, Kit guard).
const need = (spec) => loadChecked(() => import(spec));
const lib = (name) => need(`../${name}.mjs`);

// Each step runs the same apm-flow command a person would: a child process of the real CLI, with this call's env and cwd.
const selfOf = (cli) => (args) => spawnSync(process.execPath, [cli.bin, ...args], { encoding: "utf8", env: cli.env, cwd: cli.cwd });
const indent = (t) => (t || "").trim().split("\n").filter(Boolean).map((l) => `       ${l}`).join("\n");
// A version only from a command that ran and succeeded: a stub that fails (macOS's git without developer tools)
// counts as missing.
const version = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.error || r.status !== 0) return null;
  return ((r.stdout || "") + (r.stderr || "")).match(/(\d+\.\d+(\.\d+)?)/)?.[1] || null;
};

// ok prints a step that is done; stop ends the run at the first step that needs a person.
function reporter(print, exit) {
  const ok = (title, detail) => print(`ok   ${title}${detail ? `\n${indent(detail)}` : ""}`);
  const stop = (title, todo) => {
    print(`STOP ${title}\n${indent(todo)}\n\nDo that, then run apm-flow setup again: what it already did is kept.`);
    exit(1);
  };
  return { ok, stop };
}

// 1. Tools, all checked before anything is written. Returns the agent CLIs to set up.
export function checkTools({ ok, stop }, { atLeast, parseVersion, MIN_NODE, MIN_NODE_LABEL }, { discoverableProviders, wanted, nodeVersion = process.versions.node }) {
  if (!atLeast(parseVersion(nodeVersion), MIN_NODE)) stop(`Node.js ${nodeVersion} is too old`, `install Node.js ${MIN_NODE_LABEL} or newer: https://nodejs.org (or your package manager), then install apm-flow again`);
  ok(`Node.js ${nodeVersion}`);
  const git = version("git", ["--version"]);
  if (!git) stop("git is missing or does not run", "install git: https://git-scm.com/downloads (macOS: xcode-select --install)");
  ok(`git ${git}`);
  const gh = version("gh", ["--version"]);
  if (!gh) stop("the GitHub CLI (gh) is missing or does not run", "install it: https://cli.github.com (macOS: brew install gh)");
  if (!atLeast(parseVersion(gh), [2, 48, 0])) stop(`gh ${gh} is too old`, "update it to 2.48 or newer: https://cli.github.com (macOS: brew upgrade gh)");
  ok(`gh ${gh}`);
  const providers = wanted ? wanted.split(",").map((x) => x.trim()).filter(Boolean) : discoverableProviders().filter((c) => version(c, ["--version"]));
  if (!providers.length) stop("no agent CLI found", "install Claude Code (https://claude.com/claude-code), CodeBuddy Code (https://codebuddy.ai), Antigravity CLI (agy), Codex (https://github.com/openai/codex), OpenCode (https://opencode.ai) or Muse (https://dev.meta.ai); or name yours with --provider <name>");
  ok(`agent CLI: ${providers.join(", ")}`);
  return providers;
}

// 2. GitHub sign-in, and 3. the repository: a clone of a GitHub repository this login can push to. Returns its root.
function checkGitHub({ ok, stop }, { repoRoot, repoSlug }, firstLine) {
  const login = spawnSync("gh", ["api", "user", "--jq", ".login"], { encoding: "utf8" });
  if (login.status !== 0) stop("gh is not signed in to GitHub", "run: gh auth login   (choose GitHub.com, HTTPS, and sign in with a browser)");
  const me = login.stdout.trim();
  ok(`signed in to GitHub as ${me}`);
  let root;
  try {
    root = repoRoot();
  } catch {
    stop("this folder is not a git repository", "cd into your repository's folder (a clone of your GitHub repository), then run apm-flow setup there");
  }
  const slug = repoSlug(root);
  if (slug.startsWith("local/")) stop("this repository has no GitHub remote", "its origin must be a GitHub repository. Check with: git remote -v. To add one: git remote add origin https://github.com/<owner>/<repo>.git");
  const repo = spawnSync("gh", ["api", `repos/${slug}`, "--jq", ".permissions.push"], { encoding: "utf8" });
  if (repo.status !== 0) stop(`GitHub does not show ${slug} to ${me}`, `${firstLine(repo.stderr)}\nCheck the remote (git remote -v), or sign in with the account that has access: gh auth login`);
  if (repo.stdout.trim() !== "true") stop(`${me} cannot push to ${slug}`, "ask an owner of the repository for write access, or sign in with another account: gh auth login");
  ok(`repository ${slug}`);
  return root;
}

// 4. Config and repository files. Returns whether the shared example was missing before this run.
function writeConfig({ ok, stop }, { loadConfig, setSelectedProfile }, { root, providers, dryRun, parseTarget, self, repoConfig }) {
  const have = repoConfig.pickRepoConfig((rel) => fs.existsSync(path.join(root, rel))).path;
  const freshExample = !have;
  if (dryRun) ok("config", freshExample ? `would run apm-flow init: writes ${repoConfig.REPO_CONFIG_PATH} (shared), settings.yml and the machine profile default in your config home (each only when missing), issue forms and a PR template` : `${have} exists; would run apm-flow init for anything missing (in the new layout: settings.yml and the machine profile default, each only when missing)`);
  else {
    const r = self(["init"]);
    if (r.status !== 0) stop("apm-flow init failed", r.stderr || r.stdout);
    ok("config (apm-flow init)", r.stdout.replace(/^Next:.*$/m, ""));
  }
  // The headless agent CLI must be one this machine has: otherwise doctor fails on every run.
  if (freshExample && dryRun) return freshExample;
  const config = loadConfig(root);
  if (providers.includes(parseTarget(config.dispatch.provider).provider)) return freshExample;
  // The profile this repository runs: the selected machine profile in the new layout, the active local profile in the old.
  if (dryRun) ok("agent CLI for unattended work", `would set dispatch.provider: ${providers[0]} in your selected profile (now ${config.dispatch.provider}, not installed)`);
  else {
    const { file } = setSelectedProfile(root, { "dispatch.provider": providers[0] });
    ok("agent CLI for unattended work", `set dispatch.provider: ${providers[0]} in ${path.basename(file)} of your selected profile (${config.dispatch.provider} is not installed)`);
  }
  return freshExample;
}

// 5. Labels (a dry run cannot preview them before init wrote the label list). Returns the unlisted labels it kept.
function syncLabels({ ok, stop }, { dryRun, pruneLabels, self }) {
  const syncArgs = ["labels", "sync", ...(pruneLabels ? ["--prune"] : []), ...(dryRun ? ["--dry-run"] : [])];
  const r = self(syncArgs);
  if (r.status !== 0) stop("apm-flow labels sync failed", r.stderr || r.stdout);
  // Labels the kit does not list are kept unless --prune-labels is given; one line for them instead of one each.
  const lines = r.stdout.split("\n");
  const keptLabels = lines.filter((l) => /is not in the list/.test(l)).map((l) => l.match(/label "([^"]+)"/)?.[1]).filter(Boolean);
  const rest = lines.filter((l) => !/is not in the list/.test(l)).join("\n");
  ok(`labels (apm-flow ${syncArgs.join(" ")})`, `${rest}${keptLabels.length ? `\nkept ${keptLabels.length} unlisted label(s): ${keptLabels.join(", ")} (prune unused ones with: apm-flow labels sync --prune)` : ""}`);
  return keptLabels;
}

// 6. Skills for each agent CLI.
function installSkills({ ok, stop }, providers, dryRun, self) {
  for (const name of providers) {
    if (dryRun) {
      ok(`skills for ${name}`, `would run apm-flow skills install --provider ${name}`);
      continue;
    }
    const r = self(["skills", "install", "--provider", name]);
    if (r.status !== 0) stop(`installing the skills for ${name} failed`, `${(r.stderr || r.stdout).trim()}\nIf it names folders that are not apm's, look at them; replace them only if they are old copies: apm-flow skills install --provider ${name} --force`);
    ok(`skills for ${name} (apm-flow skills install --provider ${name})`);
  }
}

// 8. What is left, in the order to do it.
function whatIsLeft(config, { root, providers, deps, freshExample, keptLabels, warns, memoryTemplate, CONFIG_PATH }) {
  const memory = path.join(root, config.verifierMemory);
  const changed = spawnSync("git", ["status", "--porcelain", "--", ".github", ".gitignore"], { cwd: root, encoding: "utf8" }).stdout.trim();
  const left = [`Restart your agent sessions (${providers.join(", ")}), so they load the skills just installed.`];
  if (deps.left) left.push(deps.left);
  if (freshExample || (fs.existsSync(memory) && fs.readFileSync(memory, "utf8") === memoryTemplate))
    left.push(`In a new agent session, in this folder, say: "Run the apm-setup skill." It confirms this repository's settings with you (maintainers, test and setup commands) and fills the verifier memory from your AGENTS.md.`);
  if (changed) left.push(`Commit the new and changed files (${changed.split("\n").map((l) => l.slice(3)).join(", ")}) on a branch and open a pull request; the apm-setup skill does this for you. Your settings.yml and machine profile are outside the checkout: do not commit them. Never commit ${CONFIG_PATH}: it is git-ignored.`);
  if (keptLabels.length)
    left.push(`Optional: ${keptLabels.length} unlisted GitHub label(s) were kept (${keptLabels.join(", ")}). Remove unused ones with: apm-flow labels sync --prune (or rerun apm-flow setup --prune-labels).`);
  if (config.identity !== "app") left.push("Strongly recommended: give your agents their own GitHub identity (a GitHub App), so their work is told apart from yours. Run apm-flow identity guide and do its Next line, again after each step (about five minutes).");
  else if (warns.some((r) => r.id.startsWith("identity."))) left.push("Finish the bot identity: apm-flow identity guide, then do its Next line.");
  return left;
}

// One command for a new machine and repository: everything a script can do, in order, idempotent. It stops at the
// first thing that needs a person, with the exact command, and ends with what is left (judgment for the apm-setup
// skill, the bot identity). Each step runs the same apm-flow command a person would.
export async function setup(cli) {
  const [k, doctor, { discoverableProviders, parseTarget }, { TEMPLATE: memoryTemplate }, { firstLine }, repoConfig] = await Promise.all([cli.kit(), lib("doctor"), lib("providers"), lib("memory"), need("../../../shared/helpers.mjs"), need("../../../shared/repo-config.mjs")]);
  const r = reporter(cli.print, cli.exit);
  const self = selfOf(cli);
  const dryRun = cli.flag("--dry-run");
  const pruneLabels = cli.flag("--prune-labels");
  const providers = checkTools(r, doctor, { discoverableProviders, wanted: cli.option("--provider", null) });
  const root = checkGitHub(r, k, firstLine);
  const freshExample = writeConfig(r, k, { root, providers, dryRun, parseTarget, self, repoConfig });
  const deps = doctor.setupDependencies(root, { dryRun, run: (c) => spawnSync(c, { shell: true, cwd: root, encoding: "utf8" }) });
  if (deps.failed) r.stop(deps.failed.title, deps.failed.todo); else if (deps.print) r.ok("dependencies", deps.print);
  const keptLabels = !dryRun || !freshExample ? syncLabels(r, { dryRun, pruneLabels, self }) : [];
  installSkills(r, providers, dryRun, self);
  if (dryRun) return cli.print("\nDry run: nothing was written. The checks and \"What is left\" come with the real run: apm-flow setup.");
  k.repos.tryRegisterRepo(root, { env: cli.env });

  // 6b. The Paseo project of the engine's role checkouts; without a daemon the engine makes it on its first run.
  const projects = self(["engine", "project"]);
  r.ok("Paseo project for the agents' checkouts", projects.status === 0 ? projects.stdout.trim() : `not made now (${firstLine(projects.stderr || projects.stdout)}); the engine makes it on its first run`);

  // 7. Doctor.
  const results = doctor.runDoctor({ cwd: root });
  const bad = doctor.failures(results);
  const warns = results.filter((x) => !x.ok && x.level === "warn");
  if (bad.length) r.stop(`apm-flow doctor: ${bad.length} check(s) failed`, bad.map((x) => `${x.id}: ${x.detail}\nfix: ${x.fix}`).join("\n"));
  r.ok("apm-flow doctor: every required check passes", warns.map((x) => `warn ${x.id}: ${x.detail}`).join("\n"));

  const left = whatIsLeft(k.loadConfig(root), { root, providers, deps, freshExample, keptLabels, warns, memoryTemplate, CONFIG_PATH: k.CONFIG_PATH });
  cli.print(`\nWhat is left:\n${left.map((l, i) => `${i + 1}. ${l}`).join("\n")}`);
}

function walk(dir, rel = "") {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(dir, path.join(rel, e.name)) : [path.join(rel, e.name)]));
}

// Stack proposals are opt-in: each of --propose, --checks and --ci does only its own job. --checks writes into the
// repository file that the checkout has (p.repoConfig: the new path first, then the old path).
function initProposals(cli, { root, force }, { formatProposal, proposeBaseline, atomicWrite, YAML }) {
  const p = proposeBaseline(root);
  if (cli.flag("--propose")) return cli.print(cli.flag("--json") ? JSON.stringify(p, null, 2) : formatProposal(p));
  // --checks and --ci write only stack proposals: a repository with a UI and no stack has nothing for them.
  if (!p.stacks.length) return cli.print(formatProposal({ ...p, verification: [] }));
  if (cli.flag("--checks")) {
    const example = path.join(root, p.repoConfig);
    if (!fs.existsSync(example)) cli.fail(`${p.repoConfig} is missing. Run apm-flow init first.`);
    const doc = YAML.parseDocument(fs.readFileSync(example, "utf8"));
    const have = doc.toJS()?.checks;
    if (have && typeof have === "object" && Object.keys(have).length) cli.print(`${p.repoConfig} already has checks, kept: ${Object.keys(have).join(", ")}`);
    else if (!Object.keys(p.checks).length) cli.print("No checks to propose.");
    else {
      doc.set("checks", doc.createNode(p.checks));
      atomicWrite(example, doc.toString());
      cli.print(`wrote checks to ${p.repoConfig}: ${Object.keys(p.checks).join(", ")} (commit it by PR)`);
    }
  }
  if (cli.flag("--ci")) {
    const ciFile = path.join(root, p.ci.path);
    if (fs.existsSync(ciFile) && !force) cli.print(`${p.ci.path} exists, kept (use --force to replace)`);
    else {
      atomicWrite(ciFile, p.ci.text);
      cli.print(`wrote ${p.ci.path} (commit it by PR)`);
    }
  }
}

// The kit has no default test command and init writes none: a stack guess can be worse than what the repository
// wants. When the example leaves commands.test empty and a stack is found, name that stack's test command as a hint.
function testCommandHint(baseline, example, YAML) {
  // Only a root stack's test is a hint for the full test: a path-scoped one ({command, paths}) covers one folder.
  const tests = Object.entries(baseline.checks).filter(([name, cmd]) => typeof cmd === "string" && (name === "test" || name.endsWith("-test"))).map(([, cmd]) => cmd);
  if (!tests.length || !fs.existsSync(example)) return null;
  let current;
  try {
    current = YAML.parse(fs.readFileSync(example, "utf8"))?.commands?.test;
  } catch {
    // The example is not YAML: apm-flow config check reports that. The hint is only left out.
    return null;
  }
  if (typeof current === "string" && current.trim()) return null;
  return `commands.test is empty in the example: set it to the repository's full test command (the found stack runs ${tests.map((t) => `\`${t}\``).join(" or ")}). apm-flow init writes no test command.`;
}

// The repository config from the kit's template, in the file the checkout has (new path first, then the old path), or
// at the new path when it has none: never a second file (that is warning W2). Returns whether the repository still
// commits a pre-split .github/apm.yml, and the repository-relative path of the config.
function writeRepoConfig(cli, k, { root, force, atomicWrite, repoConfig }) {
  const { EXAMPLE_PATH, CONFIG_PATH, KIT_ROOT, isTracked } = k;
  const have = repoConfig.pickRepoConfig((rel) => fs.existsSync(path.join(root, rel))).path;
  const rel = have ?? repoConfig.REPO_CONFIG_PATH;
  const example = path.join(root, rel);
  // Before the split a repository committed .github/apm.yml itself; it keeps working until it is moved.
  const legacy = !have && isTracked(root, CONFIG_PATH);
  if (legacy) cli.print(`${CONFIG_PATH} is committed. Share it as the example with \`git mv ${CONFIG_PATH} ${EXAMPLE_PATH}\` in a PR, then run init again for your own file.`);
  else if (have && !force) cli.print(`${rel} exists, kept (use --force to replace)`);
  else {
    let maintainer = cli.option("--maintainer");
    if (!maintainer) {
      try {
        maintainer = execFileSync("gh", ["api", "user", "--jq", ".login"], { encoding: "utf8" }).trim();
      } catch {
        cli.fail("Could not read your GitHub login. Pass --maintainer <login>.");
      }
    }
    const tpl = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
    atomicWrite(example, tpl.replace("maintainers: [octocat]", `maintainers: [${maintainer}]`));
    cli.print(`wrote ${rel} (shared: commit it)`);
  }
  return { legacy, rel };
}

// The machine side in the new layout (workflow/spec/config.md, P7 and P8): settings.yml, the machine profile default and
// the selection of it. Each file is written only when it is missing, and the selection only when the repository has none.
// Nothing is replaced, not even with --force. Returns false in the old layout (an `active` file, or local profiles of
// the repository): a writer never moves a repository to the other layout.
function writeMachineFiles(cli, k, { root, atomicWrite, settings, paths, prefs }) {
  const { KIT_ROOT, actor } = k;
  const store = k.configStore(root);
  // A v1 .github/apm.yml is imported by apm-flow migrate first: the old path names it.
  if (store.layout() === "legacy" || store.localProfiles().length || fs.existsSync(path.join(root, k.CONFIG_PATH))) return false;
  const env = k.env;
  const file = paths.settingsPath(env);
  // The board language stays: a first new-layout repository must not lose the language that preferences.json holds.
  const created = settings.withSettingsLock(env, () => {
    if (fs.existsSync(file)) return false;
    atomicWrite(file, fs.readFileSync(path.join(KIT_ROOT, "templates", "settings.yml"), "utf8"));
    const { language } = prefs.readPreferencesFile(env);
    if (language) settings.editSettings({ "report.language": language }, { env, locked: true });
    return true;
  });
  cli.print(created ? `wrote ${file} (machine settings: every key is commented; yours, outside the checkout)` : `${file} exists, kept`);
  const profile = store.machineProfileFile("default");
  if (fs.existsSync(profile)) cli.print(`${profile} exists, kept`);
  else {
    store.writeMachineProfile("default", fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.personal.yml"), "utf8"), { by: actor(), event: "profile.new" });
    cli.print(`wrote machine profile default (${profile}; yours, outside the checkout)`);
  }
  // The check runs under the settings lock, on the file as it is then: a selection that someone made since the first
  // read (the board, profile use) is never replaced. A refusal from the check means the selection stays.
  const KEPT = "a profile is already selected";
  try {
    settings.selectMachineProfile(env, undefined, "default", (raw, old) => (settings.selectProfile(old, store.slug) ? [KEPT] : []));
    store.event("profile.use", { profile: "default", by: actor() });
    cli.print(`selected profile default (profiles.default in ${file})`);
  } catch (e) {
    if (!e.message.includes(KEPT)) throw e;
    cli.print(`profile ${store.selection().name} is selected for ${store.slug}, kept`);
  }
  return true;
}

// Your own run policy in the old layout: a local profile outside the checkout, never replaced, not even with --force. A v1
// .github/apm.yml is imported by apm-flow migrate instead.
function writeProfile(cli, { CONFIG_PATH, KIT_ROOT, configStore, actor }, root) {
  if (fs.existsSync(path.join(root, CONFIG_PATH))) return cli.print(`${CONFIG_PATH} found: import it into your local profile with apm-flow migrate (dry run first, then --apply)`);
  const store = configStore(root);
  if (!store.hasProfile("default")) store.writeProfileText("default", fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.personal.yml"), "utf8"), { by: actor(), event: "profile.new" });
  store.use("default", actor());
  cli.print(`wrote local profile default (${store.profileFile("default")}) and made it active (yours: outside the checkout)`);
}

// The issue forms and the PR template; a file that exists is kept unless --force.
function writeTemplates(cli, KIT_ROOT, { root, force }) {
  const gh = path.join(KIT_ROOT, "templates", "github");
  for (const rel of walk(gh)) {
    const to = path.join(root, ".github", rel);
    if (fs.existsSync(to) && !force) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(gh, rel), to);
    cli.print(`wrote .github/${rel}`);
  }
}

// The verifier memory and the git-ignore entries. Returns false when there is no profile yet to read its path from.
function writeMemory(cli, { loadConfig, isTracked, ensureIgnored }, { root, memoryTemplate, atomicWrite }) {
  let memoryRel;
  try {
    memoryRel = loadConfig(root).verifierMemory;
  } catch (e) {
    if (e.code !== "NO_PROFILE") throw e;
    return false;
  }
  const memory = path.join(root, memoryRel);
  if (!fs.existsSync(memory)) {
    atomicWrite(memory, memoryTemplate);
    cli.print(`wrote ${memoryRel} (empty; the apm-setup skill fills it in)`);
  }
  // Local to this checkout: lessons are collected without a PR. A repository that already tracks it keeps that.
  if (!isTracked(root, memoryRel) && ensureIgnored(root, memoryRel)) cli.print(`added ${memoryRel} to .gitignore (local verifier memory)`);
  // The engine reads worker reports from <worktree>/.apm/outbox/<run>/; never committed.
  if (ensureIgnored(root, ".apm/")) cli.print("added /.apm/ to .gitignore (worker outbox)");
  return true;
}

export async function init(cli) {
  const [k, { TEMPLATE: memoryTemplate }, { formatProposal, proposeBaseline }, { atomicWrite }, { default: YAML }, repoConfig, settings, paths, prefs] = await Promise.all([
    cli.kit(), lib("memory"), lib("stack"), lib("atomic-write"), need("yaml"),
    need("../../../shared/repo-config.mjs"), lib("config/settings"), lib("config/paths"), need("../../../server/preferences.mjs"),
  ]);
  const root = k.repoRoot();
  const force = cli.flag("--force");
  if (cli.flag("--propose") || cli.flag("--checks") || cli.flag("--ci")) return initProposals(cli, { root, force }, { formatProposal, proposeBaseline, atomicWrite, YAML });
  const { legacy, rel } = writeRepoConfig(cli, k, { root, force, atomicWrite, repoConfig });
  const example = path.join(root, rel);
  if (!legacy && !writeMachineFiles(cli, k, { root, atomicWrite, settings, paths, prefs }) && !k.activeProfile(root)) writeProfile(cli, k, root);
  writeTemplates(cli, k.KIT_ROOT, { root, force });
  const baseline = proposeBaseline(root);
  const detected = baseline.stacks;
  if (detected.length) cli.print(`detected ${detected.map((s) => s.stack).join(", ")}: \`apm-flow init --propose\` shows proposed checks, a CI workflow, lint presets and permission entries (print only)`);
  const hint = testCommandHint(baseline, example, YAML);
  if (hint) cli.print(hint);
  if (!writeMemory(cli, k, { root, memoryTemplate, atomicWrite })) return cli.print("Next: apm-flow migrate, then apm-flow init again for anything still missing.");
  k.repos.tryRegisterRepo(root, { env: cli.env });
  return cli.print("Next: review the files, then `apm-flow labels sync` and `apm-flow skills install --provider <name>`.");
}
