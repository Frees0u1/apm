#!/usr/bin/env node
// apm-flow: the APM workflow kit's CLI. `apm-flow help` lists the commands.
import { assertKitIntact, loadChecked } from "../workflow/lib/kit-intact.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { COMMANDS } from "../workflow/lib/manifest.mjs";

// Every other module loads on demand, so a command pays only for what it runs. `need` is the one door: a failed load
// exits 75 with the install marker, and the kit is checked after each load, before the command acts.
const need = (spec) => loadChecked(() => import(spec));
const lib = (name) => need(`../workflow/lib/${name}.mjs`);
const usage = async (cmd) => (await lib("help")).usage(cmd);
// The config, repository, GitHub and state helpers most commands share, loaded once. ctx, v2ctx and byLogin stay
// synchronous: the callbacks other modules call take them.
let kitLoad;
const kit = () => (kitLoad ??= lib("cli-kit").then((m) => m.loadKit({ option, fail })));

const argv = process.argv.slice(2);
// Flags and options are looked up only before `--`; everything after it is positional.
const flagIndex = (name) => {
  const i = argv.indexOf(name);
  const end = argv.indexOf("--");
  return end >= 0 && i > end ? -1 : i;
};
// Positional arguments from index `from`, without the `--` separator.
const positional = (from) => {
  const a = argv.slice(from);
  const i = a.indexOf("--");
  if (i >= 0) a.splice(i, 1);
  return a;
};
const flag = (name) => {
  const i = flagIndex(name);
  if (i < 0) return false;
  argv.splice(i, 1);
  return true;
};
const option = (name, fallback) => {
  const i = flagIndex(name);
  if (i < 0) return fallback;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
// Every value of a repeatable option (`--scan a --scan b`), removed from argv.
const options = (name) => {
  const out = [];
  for (let i = flagIndex(name); i >= 0; i = flagIndex(name)) {
    out.push(argv[i + 1]);
    argv.splice(i, 2);
  }
  return out;
};
const fail = (msg) => {
  console.error(msg);
  process.exit(2);
};

// The flags each command accepts (true: takes a value), keyed by "command sub" or "command". Anything else is a usage
// error before the command runs, so an unsupported flag never reaches a command that writes (`labels sync --help`
// once ran the sync).
const FLAGS = {
  init: { "--maintainer": true, "--force": false, "--propose": false, "--json": false, "--checks": false, "--ci": false },
  doctor: { "--json": false, "--offline": false },
  cleanup: { "--orphans": false, "--force": false, "--json": false },
  "permissions init": { "--example": false },
  config: { "--json": false, "--sources": false },
  "config get": { "--json": false },
  "config explain": { "--json": false },
  "config check": { "--json": false },
  "config schema": {},
  profile: { "--json": false, "--by": true },
  "profile new": { "--from": true, "--force": false, "--by": true },
  "profile save": { "--force": false, "--by": true },
  "profile edit": { "--changes": true, "--by": true },
  "profile use": { "--drain": false, "--by": true },
  "profile drain": { "--yes": false, "--by": true },
  override: { "--for": true, "--until": true, "--reason": true, "--by": true, "--json": false },
  pause: { "--now": false, "--no-new": false, "--auto-resume": false, "--no-auto-resume": false, "--provider": true, "--for": true, "--until": true, "--reason": true, "--by": true },
  resume: { "--provider": true, "--all": false, "--restart-stopped": false, "--drop-stopped": false, "--drop": true, "--by": true },
  defer: { "--reason": true, "--for": true, "--until": true, "--until-label": true, "--by": true },
  undefer: { "--by": true },
  rules: { "--for": true, "--until": true, "--scope": true, "--reason": true, "--by": true, "--json": false },
  runtime: { "--json": false, "--all": false, "--by": true },
  "runtime allow": { "--run": true, "--role": true, "--for": true, "--until": true, "--reason": true },
  "runtime extend": { "--for": true, "--until": true, "--by": true },
  "permissions ls": { "--json": false },
  "permissions explain": { "--tool": true, "--input": true, "--provider": true, "--cwd": true, "--json": false },
  "permissions replay": { "--since": true, "--cwd": true, "--json": false },
  "permissions grant": { "--role": true, "--pattern": true, "--reason": true, "--for": true, "--until": true, "--provider": true, "--by": true },
  "permissions revoke": { "--by": true },
  migrate: { "--apply": false, "--force": false, "--all": false, "--name": true, "--json": false, "--by": true },
  repos: { "--json": false, "--scan": true },
  "repos list": { "--json": false, "--scan": true },
  mcp: { "--json": false, "--provider": true, "--repo": true, "--scan": true, "--no-probe": false, "--expired-only": false, "--dry-run": false },
  "mcp list": { "--json": false, "--provider": true, "--repo": true, "--scan": true, "--no-probe": false },
  model: { "--provider": true, "--effort": true, "--json": false, "--light": false },
  skills: { "--provider": true, "--scope": true, "--force": false, "--json": false },
  "labels sync": { "--prune": false, "--dry-run": false },
  "labels check": { "--json": false },
  status: { "--json": false, "--fast": false },
  promote: { "--provider": true },
  hold: { "--reason": true, "--for": true, "--until": true, "--by": true },
  "hold release": { "--by": true },
  ...Object.fromEntries([["pause", { "--reason": true, "--wait-for": true, "--by": true }], ["close", { "--reason": true, "--by": true }]].map(([sub, f]) => [`work ${sub}`, f])),
  "work resume": { "--by": true }, "work handback": { "--agent": true, "--no-agent": false, "--anyway": false, "--check": false, "--json": false, "--by": true },
  "hold ls": { "--json": false },
  "hold list": { "--json": false },
  supervisor: { "--force": false, "--id": true },
  "supervisor say": { "--now": true, "--stuck": true, "--needs": true },
  "supervisor watch": { "--json": false }, "supervisor dead-letters": { "--json": false }, "supervisor ack": { "--reason": true },
  "supervisor mode": { "--by": true, "--json": false, "--authorize": false },
  "supervisor approve": { "--head": true, "--reason": true },
  "supervisor allow": { "--role": true, "--for": true, "--reason": true }, "supervisor answer": { "--reason": true },
  merge: { "--paseo": false, "--json": false },
  admit: { "--role": true, "--issue": true, "--pr": true, "--phase": true, "--provider": true, "--model": true, "--effort": true, "--force": false, "--continue": false, "--json": false, "--dry-run": false },
  decide: { "--note": true, "--by": true, "--on": true },
  "decide list": { "--all": false, "--json": false, "--range": false },
  "decide show": { "--json": false },
  "decide recommend": { "--why": true, "--by": true },
  engine: { "--json": false },
  "pr-assets push": { "--agent": true },
  "webhook setup": { "--url": true, "--repo": true, "--secret-stdin": false },
  "webhook status": { "--url": true, "--repo": true, "--json": false },
  "engine broker": { "--paseo": false, "--agent": true, "--json": false },
  "engine tick": { "--no-refresh": false, "--snapshot-max-age": true, "--paseo": false, "--json": false }, "engine quiesce": { "--for": true, "--reason": true, "--wait": false, "--timeout": true, "--off": false }, "engine non-blocking": { "--on": false, "--off": false, "--wait": true, "--by": true, "--json": false },
  "engine status": { "--json": false },
  "engine rebuild-line": {},
  "engine runs": { "--all": false, "--range": false, "--state": true, "--json": false, "--rows": false, "--attention": false, "--since": true, "--before": true, "--limit": true },
  "engine asks": { "--json": false }, "engine merge-queue": { "--json": false },
  "engine signals": { "--all": false, "--json": false },
  "engine line": { "--at": true, "--events": false, "--brief": false, "--since": true, "--issue": true, "--since-merge": true, "--json": false },
  "engine ack": { "--by": true },
  "engine panel": { "--json": false, "--live": false }, "engine run": { "--json": false },
  "engine retry": { "--by": true },
  "engine cancel": { "--by": true },
  "engine handoff": { "--by": true, "--to": true, "--json": false },
  "engine permission": { "--by": true, "--answers": true },
  start: { "--issue": true, "--pr": true, "--phase": true, "--provider": true, "--model": true, "--effort": true, "--force": false, "--json": false },
  "identity facts": { "--slug": true },
  "identity check": { "--json": false, "--offline": false },
  "permissions policy": { "--provider": true, "--cwd": true, "--json": false },
  "identity guide": { "--name": true, "--org": true },
  "identity prompt": { "--name": true, "--org": true },
  "identity keys": { "--client-id": true, "--pem": true, "--slug": true },
  setup: { "--provider": true, "--prune-labels": false, "--dry-run": false },
  "identity session": { "--provider": true, "--shell": false, "--profile": true },
  "identity token": { "--optional": false },
  "identity run": {},
  audit: { "--dry-run": false, "--fix": false },
  ci: { "--timeout": true, "--head": true, "--json": false },
  report: { "--force": false, "--dry-run": false },
  "report parse": { "--pr": true, "--issue": true, "--json": false, "--role": true, "--since": true, "--run": true },
  "report template": { "--role": true, "--status": true, "--issue": true, "--pr": true, "--head": true },
  quota: { "--json": false },
  "quota set": { "--enabled": true, "--pause": true, "--backlog": true, "--provider": true, "--json": false },
  corrections: { "--body-file": true, "--base": true },
  artifacts: { "--body-file": true, "--base": true, "--design": false },
  "request check": { "--file": true, "--title": true, "--body": true, "--type": true, "--state": true, "--label": true, "--json": false }, "request file": { "--file": true, "--title": true, "--body": true, "--type": true, "--state": true, "--label": true, "--request-id": true, "--since": true, "--json": false },
  "request verify": { "--file": true, "--type": true, "--state": true, "--priority": true, "--parent": true, "--milestone": true, "--project": true, "--depends-on": true, "--json": false },
  review: { "--base": true, "--json": false },
  "agy-settings": { "--role": true, "--cwd": true },
  stats: { "--since": true, "--by": true, "--json": false, "--quality": false, "--flow": false, "--limit": true },
  schedule: { "--format": true },
  hooks: { "--provider": true, "--scope": true },
  memory: { "--section": true, "--pr": true, "--issue": true },
  feedback: { "--title": true, "--body-file": true, "--no-env": false, "--dry-run": false },
};

// --help/-h prints the command's usage and exits 0; an unknown flag exits 2. Both before anything runs.
async function checkArgs(cmd, args) {
  const allowed = FLAGS[`${cmd} ${args[0]}`] || FLAGS[cmd] || {};
  const bad = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    if (a === "--help" || a === "-h") {
      console.log(await usage(cmd));
      process.exit(0);
    }
    if (!/^--[a-z]|^-[a-zA-Z]$/.test(a)) continue; // "- rule" or "-5" is a value, not a flag
    if (!(a in allowed)) bad.push(a);
    else if (allowed[a]) {
      // An option's value never looks like a flag: `--title --dry-run` must not eat --dry-run (it once filed for real).
      const v = args[i + 1];
      if (v === undefined || v === "--" || /^--[a-z]|^-[a-zA-Z]$/.test(v)) fail(`apm-flow ${cmd}: ${a} needs a value${v === undefined || v === "--" ? "" : `, not the flag ${v}`}\n${await usage(cmd)}`);
      i++;
    }
  }
  if (bad.length) fail(`apm-flow ${cmd}: unknown flag ${bad.join(", ")} (put \`--\` before a value that starts with -)\n${await usage(cmd)}`);
}

// The engine's own Paseo connection, or the command ends with why there is none.
const paseoOrFail = async () => (await lib("engine/backends/paseo")).connectEngine().then((p) => (assertKitIntact(), p), (e) => fail(e?.code === "NO_SDK" ? e.message : `could not connect to the Paseo daemon: ${String(e?.message || e).split("\n")[0]}`));
async function emit(cmd, run) {
  let r;
  try {
    r = run();
  } catch (e) {
    if (e.usage) fail(`apm-flow ${cmd}: ${e.message}\n${await usage(cmd)}`);
    console.error(e.message);
    process.exit(1);
  }
  if (r.json !== undefined) console.log(JSON.stringify(r.json, null, 2));
  else if (r.out) console.log(r.out);
  if (r.exit) process.exit(r.exit);
}
const timing = () => ({ for: option("--for"), until: option("--until"), untilLabel: option("--until-label") });

// One command for a new machine and repository: everything a script can do, in order, idempotent. It stops at the
// first thing that needs a person, with the exact command, and ends with what is left (judgment for the apm-setup
// skill, the bot identity). Each step runs the same apm-flow command a person would.
async function setupCommand() {
  const [{ repoRoot, repoSlug, EXAMPLE_PATH, CONFIG_PATH, loadConfig, setPersonal, repos }, { atLeast, parseVersion, setupDependencies, runDoctor, failures }, { discoverableProviders, parseTarget }, { TEMPLATE: MEMORY_TEMPLATE }] = await Promise.all([kit(), lib("doctor"), lib("providers"), lib("memory")]);
  const dryRun = flag("--dry-run");
  const pruneLabels = flag("--prune-labels");
  const wanted = option("--provider", null);
  const self = (args) => spawnSync(process.execPath, [process.argv[1], ...args], { encoding: "utf8" });
  const indent = (t) => (t || "").trim().split("\n").filter(Boolean).map((l) => `       ${l}`).join("\n");
  const ok = (title, detail) => console.log(`ok   ${title}${detail ? `\n${indent(detail)}` : ""}`);
  const stop = (title, todo) => {
    console.log(`STOP ${title}\n${indent(todo)}\n\nDo that, then run apm-flow setup again: what it already did is kept.`);
    process.exit(1);
  };
  // A version only from a command that ran and succeeded: a stub that fails (macOS's git without developer tools)
  // counts as missing.
  const version = (cmd, args) => {
    const r = spawnSync(cmd, args, { encoding: "utf8" });
    if (r.error || r.status !== 0) return null;
    return ((r.stdout || "") + (r.stderr || "")).match(/(\d+\.\d+(\.\d+)?)/)?.[1] || null;
  };
  // 1. Tools, all checked before anything is written.
  if (!atLeast(parseVersion(process.versions.node), [22, 0, 0])) stop(`Node.js ${process.versions.node} is too old`, "install Node.js 22 or newer: https://nodejs.org (or your package manager), then install apm-flow again");
  ok(`Node.js ${process.versions.node}`);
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

  // 2. GitHub sign-in.
  const login = spawnSync("gh", ["api", "user", "--jq", ".login"], { encoding: "utf8" });
  if (login.status !== 0) stop("gh is not signed in to GitHub", "run: gh auth login   (choose GitHub.com, HTTPS, and sign in with a browser)");
  const me = login.stdout.trim();
  ok(`signed in to GitHub as ${me}`);

  // 3. The repository: a clone of a GitHub repository this login can push to.
  let root;
  try {
    root = repoRoot();
  } catch {
    stop("this folder is not a git repository", "cd into your repository's folder (a clone of your GitHub repository), then run apm-flow setup there");
  }
  const slug = repoSlug(root);
  if (slug.startsWith("local/")) stop("this repository has no GitHub remote", "its origin must be a GitHub repository. Check with: git remote -v. To add one: git remote add origin https://github.com/<owner>/<repo>.git");
  const repo = spawnSync("gh", ["api", `repos/${slug}`, "--jq", ".permissions.push"], { encoding: "utf8" });
  if (repo.status !== 0) stop(`GitHub does not show ${slug} to ${me}`, `${(repo.stderr || "").trim().split("\n")[0]}\nCheck the remote (git remote -v), or sign in with the account that has access: gh auth login`);
  if (repo.stdout.trim() !== "true") stop(`${me} cannot push to ${slug}`, "ask an owner of the repository for write access, or sign in with another account: gh auth login");
  ok(`repository ${slug}`);

  // 4. Config and repository files.
  const freshExample = !fs.existsSync(path.join(root, EXAMPLE_PATH));
  if (dryRun) ok("config", freshExample ? `would run apm-flow init: writes ${EXAMPLE_PATH}, ${CONFIG_PATH}, issue forms and a PR template` : `${EXAMPLE_PATH} exists; would run apm-flow init for anything missing`);
  else {
    const r = self(["init"]);
    if (r.status !== 0) stop("apm-flow init failed", r.stderr || r.stdout);
    ok("config (apm-flow init)", r.stdout.replace(/^Next:.*$/m, ""));
  }
  // The headless agent CLI must be one this machine has: otherwise doctor fails on every run.
  if (!freshExample || !dryRun) {
    const config = loadConfig(root);
    if (!providers.includes(parseTarget(config.dispatch.provider).provider)) {
      if (dryRun) ok("agent CLI for unattended work", `would set dispatch.provider: ${providers[0]} in your local profile (now ${config.dispatch.provider}, not installed)`);
      else {
        setPersonal(root, { "dispatch.provider": providers[0] });
        ok("agent CLI for unattended work", `set dispatch.provider: ${providers[0]} in your local profile (${config.dispatch.provider} is not installed)`);
      }
    }
  }

  const deps = setupDependencies(root, { dryRun, run: (c) => spawnSync(c, { shell: true, cwd: root, encoding: "utf8" }) });
  if (deps.failed) stop(deps.failed.title, deps.failed.todo); else if (deps.print) ok("dependencies", deps.print);
  // 5. Labels (a dry run cannot preview them before init wrote the label list).
  let keptLabels = [];
  if (!dryRun || !freshExample) {
    const syncArgs = ["labels", "sync", ...(pruneLabels ? ["--prune"] : []), ...(dryRun ? ["--dry-run"] : [])];
    const r = self(syncArgs);
    if (r.status !== 0) stop("apm-flow labels sync failed", r.stderr || r.stdout);
    // Labels the kit does not list are kept unless --prune-labels is given; one line for them instead of one each.
    const lines = r.stdout.split("\n");
    keptLabels = lines.filter((l) => /is not in the list/.test(l)).map((l) => l.match(/label "([^"]+)"/)?.[1]).filter(Boolean);
    const rest = lines.filter((l) => !/is not in the list/.test(l)).join("\n");
    ok(`labels (apm-flow ${syncArgs.join(" ")})`, `${rest}${keptLabels.length ? `\nkept ${keptLabels.length} unlisted label(s): ${keptLabels.join(", ")} (prune unused ones with: apm-flow labels sync --prune)` : ""}`);
  }

  // 6. Skills for each agent CLI.
  for (const name of providers) {
    if (dryRun) {
      ok(`skills for ${name}`, `would run apm-flow skills install --provider ${name}`);
      continue;
    }
    const r = self(["skills", "install", "--provider", name]);
    if (r.status !== 0) stop(`installing the skills for ${name} failed`, `${(r.stderr || r.stdout).trim()}\nIf it names folders that are not apm's, look at them; replace them only if they are old copies: apm-flow skills install --provider ${name} --force`);
    ok(`skills for ${name} (apm-flow skills install --provider ${name})`);
  }
  if (dryRun) return console.log("\nDry run: nothing was written. The checks and \"What is left\" come with the real run: apm-flow setup.");
  repos.tryRegisterRepo(root);

  // 6b. The Paseo project of the engine's role checkouts; without a daemon the engine makes it on its first run.
  const projects = self(["engine", "project"]);
  ok("Paseo project for the agents' checkouts", projects.status === 0 ? projects.stdout.trim() : `not made now (${(projects.stderr || projects.stdout).trim().split("\n")[0]}); the engine makes it on its first run`);

  // 7. Doctor.
  const results = runDoctor({ cwd: root });
  const bad = failures(results);
  const warns = results.filter((r) => !r.ok && r.level === "warn");
  if (bad.length) stop(`apm-flow doctor: ${bad.length} check(s) failed`, bad.map((r) => `${r.id}: ${r.detail}\nfix: ${r.fix}`).join("\n"));
  ok("apm-flow doctor: every required check passes", warns.map((r) => `warn ${r.id}: ${r.detail}`).join("\n"));

  // 8. What is left, in the order to do it.
  const config = loadConfig(root);
  const memory = path.join(root, config.verifierMemory);
  const changed = spawnSync("git", ["status", "--porcelain", "--", ".github", ".gitignore"], { cwd: root, encoding: "utf8" }).stdout.trim();
  const left = [`Restart your agent sessions (${providers.join(", ")}), so they load the skills just installed.`];
  if (deps.left) left.push(deps.left);
  if (freshExample || (fs.existsSync(memory) && fs.readFileSync(memory, "utf8") === MEMORY_TEMPLATE))
    left.push(`In a new agent session, in this folder, say: "Run the apm-setup skill." It confirms this repository's settings with you (maintainers, test and setup commands) and fills the verifier memory from your AGENTS.md.`);
  if (changed) left.push(`Commit the new and changed files (${changed.split("\n").map((l) => l.slice(3)).join(", ")}) on a branch and open a pull request; the apm-setup skill does this for you. Never commit ${CONFIG_PATH}: it is yours and git-ignored.`);
  if (keptLabels.length)
    left.push(`Optional: ${keptLabels.length} unlisted GitHub label(s) were kept (${keptLabels.join(", ")}). Remove unused ones with: apm-flow labels sync --prune (or rerun apm-flow setup --prune-labels).`);
  if (config.identity !== "app") left.push("Strongly recommended: give your agents their own GitHub identity (a GitHub App), so their work is told apart from yours. Run apm-flow identity guide and do its Next line, again after each step (about five minutes).");
  else if (warns.some((r) => r.id.startsWith("identity."))) left.push("Finish the bot identity: apm-flow identity guide, then do its Next line.");
  console.log(`\nWhat is left:\n${left.map((l, i) => `${i + 1}. ${l}`).join("\n")}`);
}

// Guided bot-identity setup (apm-setup step 9). Writes only this repository's key directory, the maintainer's
// active local profile and the provider's local session settings; everything on GitHub stays with the maintainer.
async function identityCommand(sub) {
  const [{ repoRoot, repoSlug, loadRepoConfig, setPersonal, ensureIgnored, isTracked, ignore }, ident] = await Promise.all([kit(), lib("identity")]);
  const { WRAPPER_DIR } = ident;
  const root = repoRoot();
  const slug = repoSlug(root);
  const hasWorkflows = fs.existsSync(path.join(root, ".github", "workflows"));
  const opts = () => ({ name: option("--name", undefined) || ident.defaultAppName(slug), org: option("--org", null), hasWorkflows });
  if (sub === "prompt") return console.log(ident.browserPrompt(slug, opts()));
  if (sub === "guide") {
    const o = opts();
    const config = loadRepoConfig(root);
    const dir = ident.appDir(slug);
    const keys = ["client-id", "app.pem"].every((f) => fs.existsSync(path.join(dir, f)));
    const facts = keys ? await ident.appFacts(slug) : null;
    const first = (p) => (p || "").split(path.delimiter)[0] === WRAPPER_DIR;
    const ghFirst = first(process.env.PATH) || ident.localWrapperFiles(root).length > 0 || ident.shellHasWrapper();
    const done = (b) => (b ? "[x]" : "[ ]");
    const keyNote = !keys ? "" : facts.error === "keys" ? ` (keys saved, but ${facts.detail})` : !facts.app ? ` (keys saved, not checked: ${facts.detail})` : "";
    const perms = facts?.installation ? ident.missingPermissions(facts.installation.permissions, ident.requiredPermissions({ hasWorkflows })) : null;
    const gitViaGh = ident.gitUsesGh(root);
    const provider = config.dispatch?.provider || "claude";
    const next = ident.nextIdentityStep({ slug, keys, facts, perms, config, ghFirst, gitViaGh, provider });
    return console.log(
      [
        `Bot identity for ${slug}: agents write to GitHub as a GitHub App, so their issues, PRs and comments are told apart from yours and you approve their PRs with the Approve button. Recommended. It gives attribution, not isolation: agents can still reach your own gh login.`,
        "",
        `${done(keys && facts?.app)} 1. Create a GitHub App (or reuse one you have). This link fills in every field; check the name and click Create:`,
        `      ${ident.newAppUrl(slug, o)}`,
        `      Under "Repository permissions" it must show (set these by hand if you reuse an App or the link did not fill them):`,
        ...ident.permissionLines(ident.requiredPermissions({ hasWorkflows })).map((l) => `        - ${l}`),
        `      and ${ident.PERMISSIONS_REST}.`,
        `${done(keys && facts?.app)} 2. On the App's settings page, copy its "Client ID" (private Apps cannot be looked up by slug alone), click "Generate a private key" under "Private keys" (a .pem download), then run the line below. The slug is the last part of the App's public link, github.com/apps/<slug>.${keyNote}`,
        `      apm-flow identity keys --slug <the App's slug> --client-id <Client ID>`,
        `${done(facts?.installed)} 3. Install the App on ${slug} only (before or after step 2)${facts?.installUrl ? `: ${facts.installUrl}` : " (\"Install App\" on the App's page)"}.`,
        `${done(perms && !perms.length)} 4. The installation has accepted those permissions${perms?.length ? ` (missing: ${ident.permissionLines(Object.fromEntries(perms.map((m) => [m.name, m.want]))).join(", ")}; when you change an App's permissions later, its owner accepts them on the installation's page)` : ""}.`,
        `${done(config.identity === "app")} 5. identity: app and appSlug in your active local profile (automatic: step 2 sets them).`,
        `${done(ghFirst)} 6. Agent sessions run the gh wrapper first: apm-flow identity session --shell (all providers) or --provider claude.`,
        `${done(gitViaGh)} 7. git pushes with gh's credentials: gh auth setup-git.`,
        "",
        `Next: ${next}`,
        "",
        "Run apm-flow identity guide again after each step. An agent that can use your browser can do steps 1 to 4 for you: apm-flow identity prompt.",
      ].join("\n"),
    );
  }
  if (sub === "keys") {
    const appSlug = option("--slug", null);
    if (!appSlug || !/^[a-z0-9][a-z0-9-]*$/i.test(appSlug)) fail("identity keys --slug <app slug> [--client-id <id>] [--pem <file>]");
    // Both are found from the slug when not given: the Client ID is public (GET /apps/<slug>), and GitHub names the
    // downloaded key <slug>.<date>.private-key.pem.
    let clientId = option("--client-id", null);
    let pem = option("--pem", null);
    const saved = ident.appDir(slug);
    if (!pem) pem = ident.findDownloadedKey(appSlug);
    // Reuse already-saved keys for the same App (including private Apps, where GET /apps/<slug> returns 404).
    if (!pem && fs.existsSync(path.join(saved, "app.pem")) && fs.existsSync(path.join(saved, "client-id"))) {
      const facts = await ident.appFacts(slug);
      if (facts.error === "keys") fail(`${facts.detail}. Generate a new private key on github.com/settings/apps/${appSlug}, then run this again.`);
      if (facts.app && facts.app.slug !== appSlug) fail(`the saved key belongs to App ${facts.app.slug}, not ${appSlug}; generate a key for ${appSlug}, then run this again`);
      setPersonal(root, { identity: "app", appSlug });
      return console.log(`using the key already saved in ${saved}; your active local profile now has identity: app, appSlug: ${appSlug}`);
    }
    if (!clientId) {
      try {
        clientId = execFileSync("gh", ["api", `apps/${appSlug}`, "--jq", ".client_id"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      } catch (e) {
        ignore("a private App returns 404 for its Client ID: the failure below tells the user to pass --client-id", e);
      }
      if (!clientId) fail(`could not look up Client ID for App ${appSlug} via GET /apps/${appSlug} (GitHub returns 404 for private Apps, which is the default from \`apm-flow identity guide\`). Copy the "Client ID" from the App's settings page (github.com/settings/apps/${appSlug}, or under your organization's Developer settings) and run again with --client-id <Client ID>.`);
    }
    if (pem) console.log(`using ${pem}`);
    else fail(`no ${appSlug}.*.private-key.pem in ${ident.downloadsDir()}. Generate a private key on the App's settings page (github.com/settings/apps/${appSlug}, "Private keys"), or pass --pem <file>.`);
    let key;
    try {
      key = fs.readFileSync(pem, "utf8");
    } catch (e) {
      fail(`cannot read ${pem}: ${e.code || e.message}`);
    }
    if (!/-----BEGIN (RSA )?PRIVATE KEY-----/.test(key)) fail(`${pem} is not a private key (.pem)`);
    // Check the new key in a scratch directory first, so a wrong key or slug never replaces keys that work.
    const dir = ident.appDir(slug);
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    const scratch = fs.mkdtempSync(`${dir}.new-`);
    fs.writeFileSync(path.join(scratch, "client-id"), `${clientId.trim()}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(scratch, "app.pem"), key, { mode: 0o600 });
    const facts = await ident.appFacts(slug, { dir: scratch });
    const reject = (msg) => {
      fs.rmSync(scratch, { recursive: true, force: true });
      fail(`${msg}; nothing was saved`);
    };
    if (facts.error === "keys") reject(facts.detail);
    if (facts.app && facts.app.slug !== appSlug) reject(`these keys belong to App ${facts.app.slug}, not ${appSlug}`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(scratch, dir);
    fs.chmodSync(dir, 0o700);
    setPersonal(root, { identity: "app", appSlug });
    console.log(`saved the App's key in ${dir} (mode 600); your active local profile now has identity: app, appSlug: ${appSlug}`);
    console.log(`delete the downloaded key: rm ${JSON.stringify(pem)}`);
    if (facts.error) console.log(`could not check the key with GitHub (${facts.detail}); run apm-flow doctor later`);
    else if (facts.installed === false) console.log(`next: install the App on ${slug}: ${facts.installUrl}`);
    return;
  }
  if (sub === "session") {
    const provider = option("--provider", null);
    const useShell = flag("--shell");
    const profile = option("--profile", null);
    if (!provider && !useShell && !profile) fail("identity session --shell [--profile <file>] | --provider <claude|agy|codex|…>");
    const envFile = ident.pathEnvFile(provider);
    if (useShell || profile || (provider && !envFile)) {
      const targets = profile ? [profile] : ident.defaultShellProfiles();
      for (const f of targets) {
        const { changed } = ident.upsertShellWrapper(f, WRAPPER_DIR);
        console.log(`${changed ? "updated" : "already set"} ${f} (${WRAPPER_DIR})`);
      }
      if (!profile) {
        const paseoCfg = ident.updatePaseoConfigWrapper(undefined, WRAPPER_DIR);
        if (paseoCfg.updated.length) console.log(`updated ${paseoCfg.file} (agents.providers.${paseoCfg.updated.join(", ")}.env.PATH)`);
      }
      console.log("The wrapper activates only inside agent sessions (claude, agy, codex, Paseo, APM_ROLE) on `identity: app` repos; your own human shell is unaffected. Restart agent sessions (and Paseo daemon if used) to pick it up.");
      if (!envFile) return;
    }
    if (envFile) {
      const file = path.join(root, envFile);
      if (isTracked(root, envFile)) fail(`${envFile} is committed in this repository; a local PATH does not belong there. Run apm-flow identity session --shell instead.`);
      const snapshot = ident.writePathEnv(file, WRAPPER_DIR, fail);
      ensureIgnored(root, envFile);
      console.log(`Claude Code sessions in this repository now find the gh wrapper first (${file}, env.PATH). Start new sessions to use it.`);
      if (snapshot) console.log("env.PATH is a copy of your current PATH (Claude Code does not expand $PATH there): run this again after you change PATH.");
      return;
    }
  }
  if (sub === "run") {
    const cmd = positional(2);
    if (!cmd.length) fail("identity run -- <command...>");
    const rest = (process.env.PATH || "").split(path.delimiter).filter((d) => d && d !== WRAPPER_DIR && !ident.isWrapperDir(d));
    const r = spawnSync(cmd[0], cmd.slice(1), {
      stdio: "inherit",
      env: { ...process.env, PATH: [WRAPPER_DIR, ...rest].join(path.delimiter), APM_IDENTITY: "app" },
    });
    if (r.error) fail(`${cmd[0]}: ${r.error.message}`);
    process.exit(r.status ?? 1);
  }
  fail("identity guide|prompt|keys|session|run|path|token");
}

const readStdin = () => fs.readFileSync(0, "utf8");

// report parse and report template. Parsing only reads: the engine collects every worker's report, records it on the
// run and publishes it (workflow/spec/engine.md, "Delivery"). Exit 0 valid, 1 invalid.
async function reportCommand(sub) {
  const [{ ctx }, envelope] = await Promise.all([kit(), lib("report")]);
  const pr = option("--pr");
  const issue = option("--issue");
  const target = pr || issue;
  if (target && !/^\d+$/.test(target)) fail("--pr and --issue take a number");
  if (sub === "template") {
    try {
      return console.log(envelope.reportTemplate(option("--role"), option("--status"), { issue: issue ? Number(issue) : null, pr: pr ? Number(pr) : null, head: option("--head") ?? null }));
    } catch (e) {
      fail(`report template --role <role> --status <status> [--issue <n>] [--pr <n>] [--head <sha>]: ${e.message}`);
    }
  }
  const json = flag("--json");
  const role = option("--role") ?? null;
  const since = option("--since") ?? null;
  if (since != null && Number.isNaN(Date.parse(since))) fail("--since takes an ISO time such as 2026-01-31T12:00:00Z");
  const run = option("--run") ?? null;
  if (run != null && !envelope.RUN_ID.test(run)) fail("--run takes a run id: 1-64 letters, digits, . : _ -");
  let text;
  if (target) {
    const { config, gh } = ctx();
    let items = gh.issueItems(Number(target));
    // An issue's report may be on its agent PR.
    if (issue) {
      const prs = gh.json("pr", "list", "--head", `${config.branchPrefix}${issue}`, "--state", "all", "--json", "number") || [];
      for (const p of prs) items = items.concat(gh.issueItems(p.number));
    }
    text = envelope.selectReport(items, config, { role, since, run });
  } else text = readStdin();
  const { report: r, errors } = envelope.extractReport(text, { lenient: true });
  if (!r) {
    console.log(`invalid report · ${errors.join("; ")}`);
    return process.exit(1);
  }
  console.log(json ? JSON.stringify({ ...r, action: envelope.routeOf(r).action }) : envelope.formatLine(r));
}

async function main() {
  if (COMMANDS.includes(argv[0]) && !["help", "version"].includes(argv[0])) await checkArgs(argv[0], argv.slice(1));
  const [cmd, sub, ...rest] = argv;
  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      return console.log((await lib("help")).HELP);
    case "version":
    case "--version":
      return console.log((await lib("skills")).VERSION);

    case "setup":
      return setupCommand();

    case "init": {
      const [{ repoRoot, EXAMPLE_PATH, CONFIG_PATH, KIT_ROOT, activeProfile, configStore, actor, isTracked, ensureIgnored, loadConfig, repos }, { TEMPLATE: MEMORY_TEMPLATE }, { formatProposal, proposeBaseline }, { default: YAML }] = await Promise.all([kit(), lib("memory"), lib("stack"), need("yaml")]);
      const root = repoRoot();
      const force = flag("--force");
      const example = path.join(root, EXAMPLE_PATH);
      const personal = path.join(root, CONFIG_PATH);
      // Stack proposals are opt-in: each of these modes does only its own job and returns.
      const propose = flag("--propose");
      const json = flag("--json");
      const wantChecks = flag("--checks");
      const wantCi = flag("--ci");
      if (propose || wantChecks || wantCi) {
        const p = proposeBaseline(root);
        if (propose) return console.log(json ? JSON.stringify(p, null, 2) : formatProposal(p));
        if (!p.stacks.length) return console.log(formatProposal(p));
        if (wantChecks) {
          if (!fs.existsSync(example)) fail(`${EXAMPLE_PATH} is missing. Run apm-flow init first.`);
          const doc = YAML.parseDocument(fs.readFileSync(example, "utf8"));
          const have = doc.toJS()?.checks;
          if (have && typeof have === "object" && Object.keys(have).length) console.log(`${EXAMPLE_PATH} already has checks, kept: ${Object.keys(have).join(", ")}`);
          else if (!Object.keys(p.checks).length) console.log("No checks to propose.");
          else {
            doc.set("checks", doc.createNode(p.checks));
            fs.writeFileSync(example, doc.toString());
            console.log(`wrote checks to ${EXAMPLE_PATH}: ${Object.keys(p.checks).join(", ")} (commit it by PR)`);
          }
        }
        if (wantCi) {
          const ciFile = path.join(root, p.ci.path);
          if (fs.existsSync(ciFile) && !force) console.log(`${p.ci.path} exists, kept (use --force to replace)`);
          else {
            fs.mkdirSync(path.dirname(ciFile), { recursive: true });
            fs.writeFileSync(ciFile, p.ci.text);
            console.log(`wrote ${p.ci.path} (commit it by PR)`);
          }
        }
        return;
      }
      let maintainer = option("--maintainer");
      // Before the split a repository committed .github/apm.yml itself; it keeps working until it is moved.
      const legacy = !fs.existsSync(example) && isTracked(root, CONFIG_PATH);
      if (legacy) console.log(`${CONFIG_PATH} is committed. Share it as the example with \`git mv ${CONFIG_PATH} ${EXAMPLE_PATH}\` in a PR, then run init again for your own file.`);
      else if (fs.existsSync(example) && !force) console.log(`${EXAMPLE_PATH} exists, kept (use --force to replace)`);
      else {
        if (!maintainer) {
          try {
            maintainer = execFileSync("gh", ["api", "user", "--jq", ".login"], { encoding: "utf8" }).trim();
          } catch {
            fail("Could not read your GitHub login. Pass --maintainer <login>.");
          }
        }
        fs.mkdirSync(path.dirname(example), { recursive: true });
        const tpl = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
        fs.writeFileSync(example, tpl.replace("maintainers: [octocat]", `maintainers: [${maintainer}]`));
        console.log(`wrote ${EXAMPLE_PATH} (shared: commit it)`);
      }
      if (!legacy && !activeProfile(root)) {
        // Your own run policy: a local profile outside the checkout, never replaced, not even with --force. A v1
        // .github/apm.yml is imported by apm-flow migrate instead.
        if (fs.existsSync(personal)) console.log(`${CONFIG_PATH} found: import it into your local profile with apm-flow migrate (dry run first, then --apply)`);
        else {
          const store = configStore(root);
          if (!store.hasProfile("default")) store.writeProfileText("default", fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.personal.yml"), "utf8"), { by: actor({ env: process.env }), event: "profile.new" });
          store.use("default", actor({ env: process.env }));
          console.log(`wrote local profile default (${store.profileFile("default")}) and made it active (yours: outside the checkout)`);
        }
      }
      const gh = path.join(KIT_ROOT, "templates", "github");
      for (const rel of walk(gh)) {
        const to = path.join(root, ".github", rel);
        if (fs.existsSync(to) && !force) continue;
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(path.join(gh, rel), to);
        console.log(`wrote .github/${rel}`);
      }
      const detected = proposeBaseline(root).stacks;
      if (detected.length) console.log(`detected ${detected.map((s) => s.stack).join(", ")}: \`apm-flow init --propose\` shows proposed checks, a CI workflow and lint presets (nothing is written unless you choose)`);
      let memoryRel;
      try {
        memoryRel = loadConfig(root).verifierMemory;
      } catch (e) {
        if (e.code !== "NO_PROFILE") throw e;
        return console.log("Next: apm-flow migrate, then apm-flow init again for anything still missing.");
      }
      const memory = path.join(root, memoryRel);
      if (!fs.existsSync(memory)) {
        fs.mkdirSync(path.dirname(memory), { recursive: true });
        fs.writeFileSync(memory, MEMORY_TEMPLATE);
        console.log(`wrote ${memoryRel} (empty; the apm-setup skill fills it in)`);
      }
      // Local to this checkout: lessons are collected without a PR. A repository that already tracks it keeps that.
      if (!isTracked(root, memoryRel) && ensureIgnored(root, memoryRel)) console.log(`added ${memoryRel} to .gitignore (local verifier memory)`);
      // The engine reads worker reports from <worktree>/.apm/outbox/<run>/; never committed.
      if (ensureIgnored(root, ".apm/")) console.log("added /.apm/ to .gitignore (worker outbox)");
      repos.tryRegisterRepo(root);
      return console.log("Next: review the files, then `apm-flow labels sync` and `apm-flow skills install --provider <name>`.");
    }

    case "config": {
      const [{ v2ctx, loadRepoConfig, loadConfig }, v2, { default: YAML }] = await Promise.all([kit(), lib("config/commands"), need("yaml")]);
      if (["get", "explain", "check", "schema"].includes(sub)) {
        const { store, primary, root } = v2ctx();
        const json = flag("--json");
        if (sub === "schema") return emit(cmd, () => v2.configSchema());
        if (sub === "check") {
          const loadErrors = [];
          try {
            loadConfig(root);
          } catch (e) {
            loadErrors.push(e.message);
          }
          return emit(cmd, () => v2.configCheck(store, { json, primary, loadErrors }));
        }
        return emit(cmd, () => (sub === "get" ? v2.configGet : v2.configExplain)(store, argv[2], { json, primary }));
      }
      if (sub && !sub.startsWith("-")) fail(await usage(cmd));
      if (flag("--sources")) {
        const { store, primary } = v2ctx();
        return emit(cmd, () => v2.configSources(store, { json: flag("--json"), primary }));
      }
      const config = loadRepoConfig();
      const { root, files, ...effective } = config;
      const rel = (f) => (f ? path.relative(root, f) || f : "none");
      if (flag("--json")) return console.log(JSON.stringify({ files, profile: config.v2.profile, revision: config.v2.revision, config: effective }, null, 2));
      for (const w of config.v2.warnings) console.error(`warning: ${w}`);
      return console.log(`# example:  ${rel(files.example)}\n# profile:  ${config.v2.profile.name} (${files.profile}), revision ${config.v2.revision}\n${YAML.stringify(effective)}`);
    }

    case "repos": {
      const repos = await lib("repos");
      const json = flag("--json");
      const scanDirs = options("--scan");
      const argsLeft = positional(1);
      const action = argsLeft[0] || "list";
      if (action !== "list" || argsLeft.length > 1) fail("repos [list] [--json] [--scan <dir>]...");
      const result = repos.discoverRepos({ scanDirs });
      return console.log(json ? JSON.stringify(result, null, 2) : repos.formatRepos(result));
    }

    case "mcp": {
      const [mcp, mcpAuth] = await Promise.all([lib("mcp"), lib("mcp-auth")]);
      const json = flag("--json");
      const providers = options("--provider");
      const repo = option("--repo", null);
      const scanDirs = options("--scan");
      const noProbe = flag("--no-probe");
      const dryRun = flag("--dry-run");
      const expiredOnly = flag("--expired-only");
      const argsLeft = positional(1);
      const action = argsLeft[0] || "list";
      const inventory = { providers: providers.length ? providers : undefined, repo, scanDirs, probe: !noProbe };
      if (action === "auth" && argsLeft.length === 1) return mcpAuth.authCommand(inventory, { expiredOnly, dryRun }, console.log);
      if (action !== "list" || argsLeft.length > 1) {
        fail("mcp list [--json] [--provider <name>] [--repo <slug|path>] [--scan <dir>]... [--no-probe]\n       mcp auth [--expired-only] [--provider <name>] [--repo <slug|path>] [--scan <dir>]... [--dry-run]");
      }
      const result = mcp.inventoryMcpServers(inventory);
      return console.log(json ? JSON.stringify(result, null, 2) : mcp.formatMcpInventory(result));
    }

    case "permissions": {
      const [{ repoRoot, loadConfig, configStore, primaryRoot, v2ctx, byLogin, stateDir }, v2, policy, agy, permExplain, { parseTarget }, { supervisorChoice }, { applyLocalPermissions, initPermissions, PERMISSION_PROVIDERS, permissionLocation, permissionRunCwd, permissionRunHint, readPermissions, supportsLocalPermissions }] = await Promise.all([kit(), lib("config/commands"), lib("policy"), lib("agysettings"), lib("explain"), lib("providers"), lib("engine/supervisor-agent"), lib("permissions")]);
      if (sub === "policy") {
        // The compiled policy of one role, or every role, for a provider (default: the dispatch provider).
        const root = repoRoot();
        const config = loadConfig(root);
        const provider = parseTarget(option("--provider", config.dispatch.provider)).provider;
        const json = flag("--json");
        const cwd = path.resolve(option("--cwd", root));
        const vars = { ...agy.placeholderValues(config, cwd) };
        const role = positional(2)[0];
        if (role && !policy.POLICY_ROLES.includes(role)) fail(`role is one of ${policy.POLICY_ROLES.join(", ")}`);
        const out = (role ? [role] : policy.POLICY_ROLES).map((r) => policy.compile(config, r, provider, vars));
        if (json) return console.log(JSON.stringify(role ? out[0] : out, null, 2));
        for (const c of out) {
          console.log(`${c.role}: policy ${c.policy} (${c.caps.join(", ")}) on ${provider}, mode ${c.mode}${c.problems.length ? `\n  problems: ${c.problems.join("; ")}` : ""}`);
          if (role) console.log(c.args ? `  args: ${c.args.join(" ")}${c.rules ? `\n  rules (execpolicy, written to the worktree's .codex/rules/apm.rules):\n${c.rules.replace(/^(?=.)/gm, "    ")}` : ""}` : JSON.stringify(c.settings, null, 2));
        }
        return process.exit(out.some((c) => c.problems.length) ? 1 : 0);
      }
      if (sub === "explain" || sub === "replay") {
        // What the broker does with a request, and with the requests it saw before (design 7.5).
        const root = repoRoot();
        const config = loadConfig(root);
        const store = configStore(root);
        const dir = stateDir(primaryRoot(root));
        if (sub === "replay") {
          const since = option("--since", null);
          const r = permExplain.replay({ config, grants: store.grants(), dir, since, cwd: path.resolve(option("--cwd", root)) });
          if (flag("--json")) return console.log(JSON.stringify({ ...r, allowed: [...r.allowed], denied: [...r.denied], granted: [...r.granted] }, null, 2));
          return console.log(permExplain.formatReplay(r, { profile: store.active() ?? "default", since }));
        }
        const [tool, rawInput, providerOpt, cwdOpt, asJson] = [option("--tool", null), option("--input", "{}"), option("--provider", null), option("--cwd", root), flag("--json")]; // options first: positional would take `--tool <name>` for the command
        const [role, command] = positional(2);
        if (!role || !policy.POLICY_ROLES.includes(role) || (command == null) === (tool == null)) fail(`permissions explain <role> '<command>' | <role> --tool <name> [--input <json>] [--provider <name>] [--cwd <dir>] [--json]  (roles: ${policy.POLICY_ROLES.join(", ")})`);
        let input = {};
        try {
          input = JSON.parse(rawInput);
        } catch {
          fail("--input must be JSON");
        }
        const e = permExplain.explain({ config, grants: store.grants(), role, provider: parseTarget(providerOpt ?? (role === "supervisor" ? config.supervisor?.provider || supervisorChoice(config).provider : config.dispatch.provider)).provider, command, tool, input, cwd: path.resolve(cwdOpt), state: dir });
        return console.log(asJson ? JSON.stringify(e, null, 2) : permExplain.formatExplain(e));
      }
      if (["ls", "list", "grant", "revoke"].includes(sub)) {
        const { store, root } = v2ctx();
        if (sub === "ls" || sub === "list") return emit(cmd, () => v2.grantsList(store, { json: flag("--json") }));
        const by = byLogin(root);
        if (sub === "revoke") return emit(cmd, () => v2.grantRevoke(store, argv[2], { by }));
        return emit(cmd, () => v2.grantAdd(store, { role: option("--role"), pattern: option("--pattern"), reason: option("--reason"), provider: option("--provider"), by, for: option("--for"), until: option("--until") }));
      }
      const example = sub === "init" && flag("--example");
      const args = sub === "init" ? argv.slice(2) : rest;
      const [provider, separator, ...nativeArgs] = args;
      if (sub === "run" && permissionRunHint(provider)) fail(permissionRunHint(provider));
      if (!PERMISSION_PROVIDERS.includes(provider) || !["init", "path", "run"].includes(sub) ||
          (sub === "run" ? separator !== "--" || !nativeArgs.length : args.length !== 1)) fail(await usage(cmd));
      const root = repoRoot(sub === "run" ? permissionRunCwd(provider, nativeArgs) : undefined);
      if (sub === "init") return console.log(initPermissions(root, provider, { example }));
      if (sub === "path") return console.log(permissionLocation(root, provider).file);
      const command = [provider, ...nativeArgs];
      const profile = supportsLocalPermissions(command, provider) ? readPermissions(root, provider) : null;
      const [exe, ...launchArgs] = applyLocalPermissions(command, provider, profile);
      const result = spawnSync(exe, launchArgs, { stdio: "inherit" });
      if (result.error) throw result.error;
      process.exitCode = result.status ?? (128 + (os.constants.signals[result.signal] ?? 0));
      return;
    }

    case "profile": {
      const [{ v2ctx, byLogin }, v2] = await Promise.all([kit(), lib("config/commands")]);
      const { store, primary, root } = v2ctx();
      const opts = { json: flag("--json"), force: flag("--force"), from: option("--from"), changes: option("--changes"), drain: flag("--drain"), yes: flag("--yes"), by: byLogin(root), primary };
      return emit(cmd, () => v2.profileCommand(store, sub, argv.slice(2), opts));
    }

    case "override": {
      const [{ v2ctx, byLogin }, v2] = await Promise.all([kit(), lib("config/commands")]);
      const { store, root } = v2ctx();
      const json = flag("--json");
      const opts = { ...timing(), reason: option("--reason"), by: byLogin(root) };
      if (sub === "ls" || sub === "list") return emit(cmd, () => v2.runtimeList(store, { json, kind: "override" }));
      if (sub === "rm") return emit(cmd, () => v2.runtimeRemove(store, argv[2], { kind: "override", by: opts.by }));
      const [key, value] = sub === "add" ? argv.slice(2) : argv.slice(1);
      return emit(cmd, () => v2.overrideAdd(store, key, value, opts));
    }

    case "pause":
    case "resume": {
      const [{ v2ctx, byLogin, ctx, stateDir, ignore }, v2, { refreshRepoBase }, { requeueStoppedRuns, stopRunsForHardOff }, { ACTIVE_STATES, listRuns: listEngineRuns }, { overQuotaTargets, heldQuotaTargets, readUsage }, { connectEngine, paseoBackend }] = await Promise.all([kit(), lib("config/commands"), lib("config/repo-base"), lib("engine/control"), lib("engine/runs"), lib("engine/quota"), lib("engine/backends/paseo")]);
      const { store, root, primary } = v2ctx();
      if (sub && !sub.startsWith("-")) fail(await usage(cmd));
      const provider = option("--provider");
      const by = byLogin(root);
      if (cmd === "resume") {
        const all = flag("--all");
        const restartStopped = flag("--restart-stopped");
        const dropStopped = flag("--drop-stopped");
        const dropRaw = option("--drop", "");
        if (restartStopped && dropStopped) fail("--restart-stopped and --drop-stopped cannot both be set");
        if (provider && (restartStopped || dropStopped || dropRaw)) fail("--restart-stopped, --drop-stopped and --drop cannot be combined with --provider");
        const drop = dropRaw ? dropRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
        const matches = (e) => e.kind === "pause" && (all || (e.provider || null) === (provider || null));
        const stopped = store.runtime({ kind: "pause" }).filter((e) => !e.provider && matches(e)).flatMap((e) => (Array.isArray(e.stopped) ? e.stopped : []));
        let requeued = null;
        if (stopped.length) {
          const dir = stateDir(root);
          requeued = requeueStoppedRuns(dir, stopped, { by, drop: dropStopped ? stopped.map((s) => s.run) : drop });
        }
        let res;
        try {
          res = v2.resume(store, { provider, all, by, refresh: () => refreshRepoBase(primary || root) });
        } catch (e) {
          if (e.usage) fail(`apm-flow ${cmd}: ${e.message}\n${await usage(cmd)}`);
          console.error(e.message);
          process.exit(1);
        }
        if (requeued) {
          const { queued, dropped } = requeued;
          const parts = [res.out];
          if (queued.length) parts.push(`requeued ${queued.length} stopped ${queued.length === 1 ? "run" : "runs"} as continuation: ${queued.map((j) => `${j.role} ${j.pr ? `PR #${j.pr}` : `#${j.issue}`} (from ${j.cause})`).join(", ")}`);
          if (dropped.length) parts.push(`dropped ${dropped.length} stopped ${dropped.length === 1 ? "run" : "runs"}`);
          console.log(parts.join("\n"));
          return;
        }
        console.log(res.out);
        return;
      }
      const now = flag("--now");
      const noNew = flag("--no-new");
      const autoResumeOnQuota = flag("--no-auto-resume") ? false : true;
      const dir = stateDir(root);
      const quotaTargets = [];
      if (autoResumeOnQuota) {
        // A pause must work when the repository config cannot load (a rename not rolled out yet): only the quota check
        // needs the config, so without it the pause is recorded unarmed, with a warning.
        try {
          quotaTargets.push(...overQuotaTargets(ctx().config, readUsage(dir)), ...heldQuotaTargets(dir, store));
        } catch (e) {
          console.error(`warning: quota auto-resume not armed: ${String(e.message).split("\n")[0]}`);
        }
      }
      const scopedTargets = provider ? quotaTargets.filter((t) => t === provider || t.startsWith(`${provider}:`)) : quotaTargets;
      let res;
      try {
        res = v2.pause(store, { provider, ...timing(), reason: option("--reason"), by, now, noNew, autoResumeOnQuota, quotaTargets: scopedTargets, quotaArmed: scopedTargets.length > 0 });
      } catch (e) {
        if (e.usage) fail(`apm-flow ${cmd}: ${e.message}\n${await usage(cmd)}`);
        console.error(e.message);
        process.exit(1);
      }
      if (!now) {
        console.log(res.out);
        return;
      }
      const live = listEngineRuns(dir).filter((r) => ACTIVE_STATES.includes(r.state));
      let paseo = null;
      if (live.some((r) => r.backend?.kind === "paseo" && r.backend.agentId)) {
        try {
          paseo = await connectEngine();
          assertKitIntact(); // live agents must not be stopped through a partly installed client
        } catch (e) {
          ignore("no Paseo daemon reachable: the pause is recorded without touching live agents", e);
        }
      }
      const backend = paseo ? paseoBackend(paseo.api, { client: paseo.client, log: (m) => console.error(m) }) : null;
      try {
        const { stopped, deferred } = await stopRunsForHardOff(
          { dir, now: () => Date.now() },
          res.entry,
          { backendFor: (r) => (r.backend?.kind === "paseo" ? backend : null), store, deferUnreachablePaseo: true },
        );
        const lines = [res.out];
        if (stopped.length) lines.push(`stopped ${stopped.length} live ${stopped.length === 1 ? "run" : "runs"}: ${stopped.map((s) => `${s.run} (${s.role} ${s.pr ? `PR #${s.pr}` : `#${s.issue}`})`).join(", ")}`);
        if (deferred.length) lines.push(`${deferred.length} live Paseo ${deferred.length === 1 ? "run" : "runs"} will be stopped on the next engine tick (Paseo daemon unreachable from CLI)`);
        console.log(lines.join("\n"));
      } finally {
        await paseo?.close();
      }
      return;
    }

    case "defer":
    case "undefer": {
      const [{ v2ctx, byLogin }, v2] = await Promise.all([kit(), lib("config/commands")]);
      const { store, root } = v2ctx();
      const opts = { ...timing(), reason: option("--reason"), by: byLogin(root) };
      return emit(cmd, () => (cmd === "defer" ? v2.defer(store, argv[1], opts) : v2.undefer(store, argv[1], opts)));
    }

    case "rules": {
      const [{ v2ctx, byLogin }, v2] = await Promise.all([kit(), lib("config/commands")]);
      const { store, root } = v2ctx();
      const json = flag("--json");
      const opts = { ...timing(), scope: option("--scope"), reason: option("--reason"), by: byLogin(root) };
      if (sub === "ls" || sub === "list") return emit(cmd, () => v2.runtimeList(store, { json, kind: "rule" }));
      if (sub === "rm" || sub === "done") return emit(cmd, () => v2.runtimeRemove(store, argv[2], { kind: "rule", by: opts.by }));
      if (sub === "add") return emit(cmd, () => v2.ruleAdd(store, positional(2).join(" "), opts));
      return fail(await usage(cmd));
    }

    case "runtime": {
      const [{ v2ctx, byLogin }, v2] = await Promise.all([kit(), lib("config/commands")]);
      const { store, root } = v2ctx();
      if (sub === "prune") return emit(cmd, () => ({ out: `${store.pruneRuntime().length} expired entr(ies) and ${store.pruneGrants().length} expired grant(s) dropped` }));
      if (sub === "rm") return emit(cmd, () => v2.runtimeRemove(store, argv[2], { by: byLogin(root) }));
      if (sub === "allow") return emit(cmd, () => v2.unattendedAllow(store, { ...timing(), run: option("--run"), role: option("--role"), reason: option("--reason"), by: byLogin(root) }));
      if (sub === "extend") return emit(cmd, () => v2.runtimeExtend(store, argv[2], { ...timing(), by: byLogin(root) }));
      if (sub && sub !== "ls" && sub !== "list" && !sub.startsWith("-")) fail(await usage(cmd));
      const json = flag("--json");
      const all = flag("--all");
      return emit(cmd, () => v2.runtimeList(store, { json, all }));
    }

    case "migrate": {
      const [{ v2ctx, byLogin, stateDir }, v2] = await Promise.all([kit(), lib("config/commands")]);
      const { store, root, primary } = v2ctx();
      const apply = flag("--apply");
      const force = flag("--force");
      const json = flag("--json");
      const name = option("--name", "default");
      const by = byLogin(root);
      return emit(cmd, () => v2.migrate(store, { apply, force, json, name, by, explicit: force || name !== "default", primary, stateDir: stateDir(primary || root), all: flag("--all") }));
    }

    case "model": {
      const [{ loadRepoConfig, ctx }, { lightModels, formatModelSummary }, { roleProviders, resolveProvider }, { describeSize, DISPATCH_ROLES, EFFORT_LEVELS, effortForRole, MODEL_ROLES, modelChoice, modelListForRole }] = await Promise.all([kit(), lib("engine/models"), lib("providers"), lib("protocol")]);
      if (flag("--light")) return console.log(JSON.stringify({ lights: lightModels() }, null, 2));
      // The model to start an agent with: by an issue's labels (an implementer, including revise runs), or by role
      // (verifier, reviewer, planner, setup). Printed as a model id; "" means the provider's or agent's own default.
      const config = loadRepoConfig();
      const json = flag("--json");
      const effortOver = option("--effort", "");
      if (effortOver && !EFFORT_LEVELS.includes(effortOver)) fail(`--effort must be one of: ${EFFORT_LEVELS.join(", ")}`);
      const provOpt = option("--provider", null);
      const argsLeft = positional(1);
      const what = argsLeft[0] || "";
      const usage = `model [<issue> | ${MODEL_ROLES.join(" | ")}] [--provider <name>] [--effort <level>] [--json]`;
      if (argsLeft.length > 1 || (what && !/^\d+$/.test(what) && !MODEL_ROLES.includes(what))) fail(usage);
      const roleHint = /^\d+$/.test(what) ? "implementer" : MODEL_ROLES.includes(what) ? what : "implementer";
      const name = provOpt || roleProviders(config, roleHint)[0];
      let p;
      try {
        p = resolveProvider(config, name);
      } catch (e) {
        fail(e.message);
      }
      if (!what) {
        const rows = formatModelSummary(p, name, config);
        return console.log(
          json
            ? JSON.stringify(
                {
                  provider: p.target || name,
                  pool: p.pool || null,
                  permissionMode: config.dispatch.permissionMode,
                  tiers: p.tiers,
                  models: p.models,
                  roles: Object.fromEntries(MODEL_ROLES.map((r) => [r, modelListForRole(p, r)])),
                  efforts: p.efforts || {},
                  roleProviders: Object.fromEntries(DISPATCH_ROLES.map((r) => [r, roleProviders(config, r)])),
                },
                null,
                2,
              )
            : rows.join("\n"),
        );
      }
      let model;
      let models;
      let effort;
      let size = null;
      if (/^\d+$/.test(what)) {
        const { gh } = ctx();
        let issue;
        try {
          issue = gh.json("api", `repos/{owner}/{repo}/issues/${what}`);
        } catch {
          console.error(`issue #${what} not found, or GitHub could not be read (gh auth status)`);
          process.exit(1);
        }
        if (issue?.pull_request) fail(`#${what} is a pull request; give its issue's number`);
        const choice = modelChoice(issue || {}, p, config.labels, effortOver);
        ({ models, model, effort } = choice);
        size = { sizeFrom: choice.sizeFrom, label: choice.label, entry: choice.entry, note: describeSize(choice) };
      } else if (MODEL_ROLES.includes(what)) {
        models = modelListForRole(p, what);
        model = models[0] || "";
        effort = effortForRole(p, what, effortOver);
      } else fail(usage);
      if (json) return console.log(JSON.stringify({ provider: p.target || name, pool: p.pool || null, for: what, model, models, effort, permissionMode: config.dispatch.permissionMode, ...(size || {}) }));
      return console.log(model || "(default)");
    }
    case "doctor": {
      const [{ repoRoot, repos, ignore }, { failures, formatDoctor, runDoctor }, skills] = await Promise.all([kit(), lib("doctor"), lib("skills")]);
      try {
        repos.tryRegisterRepo(repoRoot());
      } catch (e) {
        ignore("not inside a repository: doctor runs without registering one", e);
      }
      const results = runDoctor({ offline: flag("--offline") });
      console.log(argv.includes("--json") ? JSON.stringify({ ok: !failures(results).length, version: skills.VERSION, checks: results }, null, 2) : formatDoctor(results));
      return process.exit(failures(results).length ? 1 : 0);
    }

    case "cleanup": {
      const [{ loadRepoConfig, primaryRoot, stateDir }, { defaultProbe }, { cleanupOrphans }] = await Promise.all([kit(), lib("doctor"), lib("orphans")]);
      if (!flag("--orphans")) fail(`apm-flow cleanup: say what to clean\n${await usage("cleanup")}`);
      const config = loadRepoConfig();
      const out = cleanupOrphans({ config, dir: stateDir(primaryRoot(config.root)), run: defaultProbe().run, force: flag("--force"), json: flag("--json") });
      console.log(out.text);
      return process.exit(out.code);
    }
    case "skills": {
      const [{ repoRoot, loadRepoConfig, ctx, primaryRoot, stateDir, CONFIG_PATH }, { skillsReport }, { listRuns: listEngineRuns }, { providerNames }, skills] = await Promise.all([kit(), lib("skill-check"), lib("engine/runs"), lib("providers"), lib("skills")]);
      if (sub === "check") return console.log(skillsReport({ ...ctx(), pr: rest[0], json: flag("--json"), runsOf: (config) => listEngineRuns(stateDir(primaryRoot(config.root))) }));
      const provider = option("--provider");
      const scope = option("--scope", "user");
      const force = flag("--force");
      if (!["user", "project"].includes(scope)) fail("--scope is user or project");
      let config, root;
      try {
        root = repoRoot();
        config = loadRepoConfig(root);
      } catch {
        // Installing at user scope works outside a configured repository.
        if (scope === "project") throw new Error(`Project scope needs ${CONFIG_PATH}; run apm-flow init first.`);
        config = { providers: {} };
        root = process.cwd();
      }
      if (!provider) fail(`--provider is required: ${providerNames(config).join(", ")}`);
      if (sub === "install" || sub === "update") return skills.install(config, provider, scope, root, { force }).forEach((e) => console.log(`installed ${e}`));
      if (sub === "uninstall") return skills.formatUninstall(skills.uninstallDetailed(config, provider, scope, root)).forEach((l) => console.log(l));
      if (sub === "list") return skills.installed(config, provider, scope, root).forEach((u) => console.log(skills.formatInstalled(u)));
      return fail("skills install|update|uninstall|list --provider <name> [--scope user|project] | skills check <pr> [--json]");
    }
    case "labels": {
      const [{ ctx }, { labelsCheck, labelsSync }] = await Promise.all([kit(), lib("ops")]);
      const { config, gh } = ctx();
      if (sub === "sync") {
        const r = labelsSync(config, gh, { prune: flag("--prune"), dryRun: flag("--dry-run") });
        r.steps.forEach((s) => console.log(s));
        r.warnings.forEach((w) => console.log(`warning: ${w}`));
        return console.log(r.steps.length ? "" : "labels already in sync");
      }
      if (sub === "check") {
        const r = labelsCheck(config, gh);
        if (flag("--json")) console.log(JSON.stringify(r, null, 2));
        else [...r.problems, ...r.warnings.map((w) => `warning: ${w}`)].forEach((l) => console.log(l));
        return process.exit(r.problems.length ? 1 : 0);
      }
      return fail("labels sync|check");
    }

    case "supervisor": {
      const [{ repoRoot, primaryRoot, stateDir, configStore, ctx }, { runSupervisorCli }, { preflight: runPreflight }, { defaultProbe }, { paseoBackend }] = await Promise.all([kit(), lib("supervisor-cli"), lib("preflight"), lib("doctor"), lib("engine/backends/paseo")]);
      const root = repoRoot();
      const dir = stateDir(primaryRoot(root));
      return runSupervisorCli({ sub, rest, root, dir, paseoAgentId: process.env.PASEO_AGENT_ID || null, flag, option, fail, ctx, configStore, runPreflight, defaultProbe, print: console.log, errPrint: console.error, connectPaseo: paseoOrFail, paseoBackendOf: (paseo) => paseoBackend(paseo.api, { client: paseo.client, log: (m) => console.error(m) }) });
    }
    case "merge": {
      // The engine's merge for one PR, by hand (workflow/spec/merge.md): the same gate (the maintainer approved the
      // head, no Fail verdict on it, green checks) and the same merge and cleanup, with the bot identity.
      if (!/^\d+$/.test(sub || "")) fail("merge <pr> [--paseo] [--json]");
      const [{ ctx, primaryRoot, stateDir, configStore }, { cliEngine }, { botGh }, { describeMerge, mergeNow }, { paseoBackend }] = await Promise.all([kit(), lib("engine/cli"), lib("engine/publisher"), lib("engine/merge"), lib("engine/backends/paseo")]);
      const { config, gh } = ctx();
      const dir = stateDir(primaryRoot(config.root));
      const paseo = flag("--paseo") ? await paseoOrFail() : null;
      let r;
      try {
        const engine = cliEngine(config, gh, dir, { store: configStore(config.root), refresh: false, backend: paseo ? paseoBackend(paseo.api, { client: paseo.client, log: (m) => console.error(m) }) : null });
        r = await mergeNow(engine, Number(sub), { gh: await botGh(config), read: gh });
      } finally {
        await paseo?.close();
      }
      if (flag("--json")) console.log(JSON.stringify(r, null, 2));
      else console.log(describeMerge(r));
      return process.exit(r.state === "merged" ? 0 : r.state === "not-ready" ? 3 : 1);
    }
    case "start": {
      const [{ ctx, primaryRoot, stateDir }, { EFFORT_LEVELS }, { roleProviders }, { describeJob, queueStart, START_ROLES, startJob }, { readSnapshot }] = await Promise.all([kit(), lib("protocol"), lib("providers"), lib("engine/launcher"), lib("engine/snapshot")]);
      const { config } = ctx();
      const dir = stateDir(primaryRoot(config.root));
      const num = (name) => {
        const v = option(name, null);
        if (v != null && !/^#?\d+$/.test(v)) fail(`${name} takes a number`);
        return v == null ? null : Number(v.replace("#", ""));
      };
      const effort = option("--effort", null);
      if (effort != null && !EFFORT_LEVELS.includes(effort)) fail(`--effort is one of ${EFFORT_LEVELS.join(", ")}`);
      const usageLine = `start <${START_ROLES.join("|")}> <n> [--issue <n>] [--pr <n>] [--phase <p>] [--provider <p>] [--model <m>] [--effort <level>] [--force] [--json]`;
      try {
        const fromAgent = Boolean(process.env.PASEO_AGENT_ID);
        if (fromAgent) {
          if (flag("--force")) fail("--force is maintainer-only and cannot be used from an agent session");
          const reqProvider = option("--provider", null);
          if (reqProvider && !roleProviders(config, sub).includes(reqProvider)) {
            fail(`provider "${reqProvider}" is not allowed for role ${sub} in the active profile`);
          }
          if (option("--model", null)) fail("--model override is maintainer-only from an agent session");
        }
        const job = startJob({
          role: sub, target: rest[0] ?? null, issue: num("--issue"), pr: num("--pr"), phase: option("--phase", null),
          provider: option("--provider", null), model: option("--model", null), effort, force: flag("--force"),
          // An agent's start is the agent's own: its cause names the session, so it never lifts a stall.
          by: fromAgent ? `agent:${process.env.PASEO_AGENT_ID.slice(0, 8)}` : option("--by", os.userInfo().username),
          snapshot: readSnapshot(dir),
        });
        const queued = queueStart(dir, job);
        if (flag("--json")) return console.log(JSON.stringify(queued, null, 2));
        return console.log(queued.added
          ? `queued ${describeJob(job)}; the engine admits and starts it on its next tick (apm-flow engine status)`
          : `already queued: ${describeJob(job)}`);
      } catch (e) {
        if (e.code === "USAGE") fail(`${e.message}\n${usageLine}`);
        throw e;
      }
    }
    case "say": {
      // The maintainer's instruction to the implementer bound to an issue (workflow/lib/engine/relay.mjs).
      const [{ ctx, primaryRoot, stateDir, repoRoot }, { sayCommand }, { filesState }, { botGh }, { readSnapshot }, sessionLock, ident] = await Promise.all([kit(), lib("engine/relay"), lib("engine/cli"), lib("engine/publisher"), lib("engine/snapshot"), lib("supervisor-session"), lib("identity")]);
      const { config } = ctx();
      const dir = stateDir(primaryRoot(config.root));
      const label = option("--by", null);
      const words = positional(2);
      if (!/^#?\d+$/.test(sub || "") || !words.length) fail("say <issue|pr> <text> [--by <label>]");
      const loginOf = () => ident.resolveGhLogin({ cwd: repoRoot() });
      const r = await sayCommand(filesState(dir), { config, target: Number(sub.replace("#", "")), text: words.join(" "), label, claim: sessionLock.readSession(dir), snapshot: readSnapshot(dir), loginOf, botGh });
      if (!r.ok) fail(r.message);
      return console.log(r.message);
    }
    case "status": {
      const [{ ctx, stateDir, repoSlug, configStore }, { freshSnapshot, snapshotAge, snapshotGh }, { listRuns: listEngineRuns, ACTIVE_STATES }, { readQueue, readHealth, engineAlerts }, { queuedList, filesState, listWaits, attentionRuns, dispatchStatus, formatStatusSections, recentPromotions }, { formatSummary, needsUser, scan, summarize }, { readMergeQueue, queueView, formatMergeQueue }, { listBindings }, { readReview }, { pausedWork }, engineDecisions, { runtimeGates }] = await Promise.all([kit(), lib("engine/snapshot"), lib("engine/runs"), lib("engine/tick"), lib("engine/cli"), lib("status"), lib("engine/merge-queue"), lib("engine/implementers"), lib("engine/reviews"), lib("config/runtime"), lib("engine/decisions"), lib("engine/admit")]);
      const { config, gh: liveGh } = ctx();
      const fast = flag("--fast");
      const dir = stateDir(config.root);
      // The engine's snapshot while it is fresh (engine/snapshot.mjs): one GraphQL read instead of a scan per item.
      const snap = freshSnapshot(dir, { repo: repoSlug(config.root) });
      const gh = snap ? snapshotGh(liveGh, snap) : liveGh;
      const runs = listEngineRuns(dir);
      const rawQueued = readQueue(dir);
      const queued = queuedList(dir);
      const sum = summarize(scan(config, gh, { withUnanswered: !fast }), { queue: readMergeQueue(filesState(dir)), runs, queued: rawQueued, bindings: listBindings(filesState(dir)), reviews: (pr) => readReview(filesState(dir), pr) ?? null, paused: pausedWork(configStore(config.root)), decisions: engineDecisions.showDecisions(engineDecisions.openDecisions(dir), engineDecisions.configuredSupervisorMode(() => config, dir)), waits: listWaits(dir), supervisorMode: engineDecisions.configuredSupervisorMode(() => config, dir), engineAlerts: engineAlerts(readHealth(dir)) });
      // Runs come from the run registry only (engine/runs.mjs): live runs, and runs lost, failed or ended without a
      // report. Pauses and holds come from the runtime layer; decisions from the engine.
      const live = runs.filter((r) => ACTIVE_STATES.includes(r.state) || r.state === "suspended");
      const attention = attentionRuns(runs);
      const store = configStore(config.root);
      const gates = runtimeGates(store);
      const { off, dispatchLine } = dispatchStatus(store, gates, live);
      const pauses = [...(dispatchLine ? [dispatchLine] : []), ...Object.entries(gates.paused.providers).map(([p, why]) => `${p}: ${why}`)];
      const openDecisions = engineDecisions.showDecisions(engineDecisions.openDecisions(dir), sum.supervisorMode);
      const promotions = recentPromotions(dir);
      const { driftText, liveText, runsText, queuedText, pausedText, stoppedText, heldText, promotedText } = formatStatusSections({ dir, live, attention, queued, pauses, stoppedRuns: off.stopped || [], held: gates.held, promotions });
      const mergeQueue = queueView(filesState(dir));
      const snapText = snap ? `\nSnapshot     ${Math.round(snapshotAge(snap) / 1000)}s old (apm-flow engine tick refreshes it)` : "";
      // `decisions` in --json is the full open records on purpose, over the summary's short cards.
      console.log(flag("--json") ? JSON.stringify({ ...sum, runs: live, attention, queued, off, paused: gates.paused, held: gates.held, decisions: openDecisions, promotions, snapshot: snap ? { at: snap.at } : null, mergeQueue, needsUser: needsUser(sum) }, null, 2) : `${formatSummary(sum)}${snapText}${driftText}${liveText}${runsText}${queuedText}${pausedText}${stoppedText}${heldText}${mergeQueue ? `\n\n${formatMergeQueue(mergeQueue)}` : ""}${promotedText}`);
      return process.exit(needsUser(sum) ? 1 : 0);
    }
    case "pool": {
      const [{ ctx, configStore, stateDir, primaryRoot }, { pool }, { runtimeGates }, { backlogBudget, readUsage }] = await Promise.all([kit(), lib("ops"), lib("engine/admit"), lib("engine/quota")]);
      const { config, gh } = ctx();
      const gates = runtimeGates(configStore(config.root));
      const { items, notes } = pool(config, gh, backlogBudget(config, readUsage(stateDir(primaryRoot(config.root))), Date.now(), { pausedProviders: gates.paused.providers }));
      return [...items, ...notes].forEach((l) => console.log(l));
    }
    case "promote": {
      const [{ ctx }, { promote }, { resolveProvider }] = await Promise.all([kit(), lib("ops"), lib("providers")]);
      const { config, gh } = ctx();
      if (!/^\d+$/.test(sub || "")) fail("promote <issue> [--provider <name>]");
      const prefix = config.agentPrefix ? `${resolveProvider(config, option("--provider", config.dispatch.provider)).prefix} ` : "";
      const c = promote(config, gh, Number(sub), prefix);
      return console.log(`#${sub} Backlog -> Ready (${c.why})`);
    }
    case "hold": {
      // A runtime hold entry (workflow/spec/config.md): the engine's admission refuses work on that issue or PR.
      const [{ v2ctx, byLogin }, v2] = await Promise.all([kit(), lib("config/commands")]);
      const { store, root } = v2ctx();
      if (sub === "ls" || sub === "list") return emit(cmd, () => v2.runtimeList(store, { json: flag("--json"), kind: "hold" }));
      const by = byLogin(root);
      if (sub === "release") return emit(cmd, () => v2.unhold(store, argv[2], { by }));
      return emit(cmd, () => v2.hold(store, sub, { ...timing(), reason: option("--reason"), by }));
    }
    case "work": {
      const [{ v2ctx, byLogin, ctx, stateDir, primaryRoot, repoRoot, configStore }, { handbackCli }, { workCommand }, { cliEngine }, { paseoBackend }, ident] = await Promise.all([kit(), lib("engine/handback-check"), lib("engine/work"), lib("engine/cli"), lib("engine/backends/paseo"), lib("identity")]);
      const { store, root } = v2ctx();
      return sub === "handback" ? process.exit(await handbackCli({ target: argv[2], flag, option, fail, ctx, dirOf: (config) => stateDir(primaryRoot(config.root)), env: process.env, login: () => ident.resolveGhLogin({ cwd: repoRoot() }), connectPaseo: paseoOrFail, print: console.log, errPrint: console.error, makeEngine: (paseo, config, gh, dir) => cliEngine(config, gh, dir, { store: configStore(config.root), refresh: false, backend: paseoBackend(paseo.api, { client: paseo.client, log: (m) => console.error(m) }) }) })) : emit(cmd, () => workCommand(store, stateDir(primaryRoot(root)), { sub, issue: argv[2], by: byLogin(root), reason: option("--reason"), waitFor: option("--wait-for") }));
    }
    case "verdict": {
      const [{ ctx }, { describeVerdict, sweepVerdicts, syncVerdict }] = await Promise.all([kit(), lib("verdict")]);
      const { gh, config } = ctx();
      if (sub === undefined) {
        // Every open PR that carries a verdict label (what the dispatcher does at the start of each run).
        const all = sweepVerdicts(gh, config);
        for (const r of all) console.log(r.error ? `PR #${r.pr}: not synced: ${r.error}` : describeVerdict(r.pr, r.result ?? { verdict: null, label: null }));
        if (all.some((r) => r.error)) process.exitCode = 1;
        return all.length ? undefined : console.log("no open PR carries a verdict label");
      }
      if (!/^\d+$/.test(sub)) fail("verdict [<pr>]");
      const r = syncVerdict(gh, config, Number(sub));
      return console.log(r ? describeVerdict(Number(sub), r) : `PR #${sub}: skipped (not open, or no verdict labels listed in labels)`);
    }
    case "admit": {
      const [{ ctx, stateDir, primaryRoot, configStore }, { admit, formatAdmit, gatherAdmitContext }, { RUN_ROLES }, { EFFORT_LEVELS }, { recoveryProviderStatus }, { skillsDrift }] = await Promise.all([kit(), lib("engine/admit"), lib("engine/runs"), lib("protocol"), lib("engine/recovery"), lib("doctor")]);
      const { config, gh } = ctx();
      const num = (name) => {
        const v = option(name, null);
        if (v != null && !/^\d+$/.test(v)) fail(`${name} takes a number`);
        return v == null ? null : Number(v);
      };
      const role = option("--role", null);
      if (!RUN_ROLES.includes(role)) fail(`admit --role <${RUN_ROLES.join("|")}> [--issue <n>] [--pr <n>] ...`);
      const effort = option("--effort", null);
      if (effort != null && !EFFORT_LEVELS.includes(effort)) fail(`--effort is one of ${EFFORT_LEVELS.join(", ")}`);
      flag("--dry-run"); // admit never starts anything; accepted so a dry run can be asked for explicitly
      const job = {
        role, issue: num("--issue"), pr: num("--pr"), phase: option("--phase", undefined), provider: option("--provider", null), model: option("--model", null),
        effort, force: flag("--force"), continuation: flag("--continue"),
      };
      const dir = stateDir(primaryRoot(config.root));
      // Quota from the engine's cached Paseo usage report, as the engine's own admission reads it.
      const d = admit(job, gatherAdmitContext(config, dir, { store: configStore(config.root), gh, job, providerStatus: recoveryProviderStatus({ config, dir }), skillsDrift: skillsDrift(config, config.root) }));
      console.log(flag("--json") ? JSON.stringify(d, null, 2) : formatAdmit(d));
      return process.exit(d.ok ? 0 : 3);
    }
    case "decide": {
      const [{ ctx, stateDir, primaryRoot, repoRoot, ignore }, { stateOf, formatDecisions }, { showDecision }, engineDecisions, ident] = await Promise.all([kit(), lib("engine/cli"), lib("engine/reads"), lib("engine/decisions"), lib("identity")]);
      const dir = stateDir(primaryRoot(repoRoot()));
      if (sub === "list") {
        const all = flag("--all");
        if (flag("--json")) return console.log(JSON.stringify(all && flag("--range") ? { range: stateOf(dir).range(), decisions: engineDecisions.allDecisions(dir) } : all ? engineDecisions.allDecisions(dir) : engineDecisions.openDecisions(dir), null, 2));
        return console.log(formatDecisions(dir, { all }));
      }
      if (sub === "show") return emit("decide show", () => showDecision(dir, positional(2)[0], flag("--json")));
      const fromAgent = ident.hasAgentMarkers(process.env);
      // Who answered: an agent session (the supervisor), else the login gh is signed in as. --by is accepted for
      // old callers (the board) but never says who answered: only gh does.
      const role = process.env.APM_ROLE;
      if (fromAgent && role && role !== "supervisor") fail(`decisions are answered by the supervisor or a maintainer, not by a session with role ${role}`);
      const by = fromAgent ? `${role || process.env.PASEO_AGENT_ID ? "supervisor" : "agent"}:${(process.env.PASEO_AGENT_ID || "session").slice(0, 8)}` : ident.resolveGhLogin({ cwd: repoRoot() });
      if (sub === "recommend") {
        const [id, choice] = positional(2);
        const why = option("--why", null);
        if (!id || !choice || !why) fail("decide recommend <id> <option> --why <text>");
        try {
          const d = engineDecisions.recommend(dir, id, choice, { why, by, supervisorMode: fromAgent ? engineDecisions.configuredSupervisorMode(() => ctx().config, dir) : "autopilot" });
          return console.log(`${d.id}: recommended ${d.recommendation.option}; ${d.maintainerOnly ? "the maintainer confirms it" : "answer it with apm-flow decide"}`);
        } catch (e) {
          if (["NO_DECISION", "ANSWERED", "BAD_OPTION", "NO_WHY", "SUPERVISOR_MODE"].includes(e.code)) fail(e.message);
          throw e;
        }
      }
      const note = option("--note", null);
      const [id, choice] = positional(1);
      if (!id || !choice) fail("decide <id> <option> [--note <text>] [--on <signal>[:<number>]] | decide recommend <id> <option> --why <text> | decide list [--all] [--json]");
      let maintainers = [];
      try {
        maintainers = ctx().config?.maintainers ?? [];
      } catch (e) {
        ignore("no readable config: no one is a maintainer, so maintainer-only answers are refused", e);
      }
      try {
        const d = engineDecisions.decide(dir, id, choice, { note, by, fromAgent, on: option("--on", null), supervisorMode: engineDecisions.configuredSupervisorMode(() => ctx().config, dir), maintainers });
        return console.log(`${d.id}: ${d.answer.option}${d.answer.on ? ` until ${d.answer.on.signal}${d.answer.on.target ? ` #${d.answer.on.target}` : ""}` : ""}${d.answer.note ? ` (${d.answer.note})` : ""}; the engine applies it on its next tick`);
      } catch (e) {
        if (["NO_DECISION", "ANSWERED", "BAD_OPTION", "MAINTAINER_ONLY", "NOTE_REQUIRED", "BAD_ON", "SUPERVISOR_MODE"].includes(e.code)) fail(e.message);
        throw e;
      }
    }
    case "engine": {
      const usageLine = "engine broker --paseo [--agent <id>] [--json] | tick [--no-refresh] [--snapshot-max-age <sec>] [--paseo] [--json] | quiesce [--for <dur>] [--reason <text>] [--wait [--timeout <dur>]] | quiesce --off | non-blocking [--on|--off] [--wait <duration|minutes>] [--by <who>] [--json] | status [--json] | panel [--live] [--json] | runs [--all] [--state <s,...>] [--json] [--rows [--attention] [--since <ISO|24h>] [--before <run>] [--limit <n>]] | asks [--json] | run <id> [--json] | signals [--all] [--json] | line --at <ISO> [--json] | line --events [--since <ISO>] [--issue <n>] [--since-merge <pr>] [--json] | line --brief --issue <n> [--json] | project | ack <key>... [--by <who>] | cancel <run> [--by <who>] | retry <run> [--by <who>] | handoff <run> [--to <provider>] [--json] [--by <who>] | permission <run|supervisor> <request> deny|once|always [--by <who>]";
      // Reads load only the config and state helpers; a sub-command that does more loads the rest in its own branch.
      const [{ repoRoot, primaryRoot, loadConfig, configStore }, { stateDir, statePath }] = await Promise.all([lib("config"), lib("state")]);
      if (sub === "non-blocking") {
        const [{ ctx, byLogin }, { runNonBlockingCli }] = await Promise.all([kit(), lib("engine/cli")]);
        return console.log(runNonBlockingCli({ on: flag("--on"), off: flag("--off"), wait: option("--wait", null), by: option("--by", null), json: flag("--json"), loadCtx: ctx, stateDirOf: stateDir, primaryRootOf: primaryRoot, byLoginOf: byLogin, fail }));
      }
      if (sub === "broker") {
        // The fast path: answer pending permission requests from local state, no GitHub call (design 7.3).
        if (!flag("--paseo")) fail("engine broker --paseo [--agent <id>] [--json]");
        const [{ ctx }, { cliEngine }, { paseoBackend }, { brokerPass }] = await Promise.all([kit(), lib("engine/cli"), lib("engine/backends/paseo"), lib("engine/tick")]);
        const { config } = ctx();
        const dir = stateDir(primaryRoot(config.root));
        const paseo = await paseoOrFail();
        try {
          const engine = cliEngine(config, null, dir, { store: configStore(config.root), refresh: false, backend: paseoBackend(paseo.api, { client: paseo.client, log: (m) => console.error(m) }) });
          const r = await brokerPass(engine, { agent: option("--agent", null) });
          if (flag("--json")) console.log(JSON.stringify(r));
          else console.log(`broker: ${r.runs} ${r.runs === 1 ? "run" : "runs"} checked, ${r.pending} waiting for you`);
        } finally {
          await paseo.close();
        }
        return process.exit(0);
      }
      if (sub === "tick") {
        const [{ ctx }, { cliEngine }, { paseoBackend, cliUsageRunner }, { tick: engineTick }, { botGh }] = await Promise.all([kit(), lib("engine/cli"), lib("engine/backends/paseo"), lib("engine/tick"), lib("engine/publisher")]);
        const rawMaxAge = option("--snapshot-max-age");
        let snapshotMaxAgeMs = 0;
        if (rawMaxAge !== null && rawMaxAge !== undefined) {
          const sec = Number(rawMaxAge);
          if (!Number.isFinite(sec) || sec < 0) fail(`--snapshot-max-age must be a non-negative number of seconds (got ${rawMaxAge})`);
          snapshotMaxAgeMs = sec * 1000;
        }
        const { config, gh } = ctx();
        // Engine reads use the GitHub App's installation token when identity: app, keeping the maintainer's personal
        // GraphQL quota for personal actions (approve, Move).
        let readGh = gh;
        let readIdentity = "user";
        if (config.identity === "app") {
          try {
            readGh = await botGh(config);
            readIdentity = "app";
          } catch (e) {
            console.error(`warning: could not mint GitHub App token for engine reads (${String(e?.message || e).split("\n")[0]}); falling back to user gh`);
          }
        }
        const dir = stateDir(primaryRoot(config.root));
        // --paseo: start admitted work as Paseo agents over the engine's own daemon connection (the board's engine
        // host runs every tick this way); without it the tick starts nothing.
        const paseo = flag("--paseo") ? await paseoOrFail() : null;
        let r;
        try {
          r = await engineTick(cliEngine(config, readGh, dir, { store: configStore(config.root), refresh: !flag("--no-refresh"), snapshotMaxAgeMs, readIdentity, backend: paseo ? paseoBackend(paseo.api, { client: paseo.client, reconnect: paseo.reconnect, log: (m) => console.error(m), cliUsage: cliUsageRunner() }) : null }));
        } finally {
          await paseo?.close();
        }
        if (flag("--json")) console.log(JSON.stringify(r, null, 2));
        else if (r.skipped) console.log(r.skipped === "quiesced" ? `tick skipped: the engine is quiesced until ${r.until}${r.reason ? ` (${r.reason})` : ""}` : `tick skipped: another engine holds the lease (${r.holder.host} pid ${r.holder.pid} since ${r.holder.at})`);
        else {
          const prom = r.promoted?.length ? ` · promoted ${r.promoted.length}` : "";
          console.log(`tick ${r.durationMs} ms · snapshot ${r.snapshot ? `${r.snapshot.issues} issues, ${r.snapshot.prs} PRs` : "none"} · reconciled ${r.reconciled.length} · collected ${r.collected.length} · routed ${r.routed.length} · admitted ${r.admitted.length}${prom} · new signals ${r.signals.length}`);
          for (const e of r.errors) console.error(`error in ${e.step}: ${e.error}`);
        }
        return process.exit(r.errors.length ? 1 : 0);
      }
      const dir = (["line", "rebuild-line", "merge-queue"].includes(sub) ? statePath : stateDir)(primaryRoot(repoRoot()));
      const { ENGINE_READS, engineRead } = await lib("engine/reads");
      if (!sub || ENGINE_READS.includes(sub)) return emit("engine", () => engineRead(sub, dir, { flag, option, positional }, usageLine));
      if (sub === "panel") {
        const { livePanelState, panelState } = await lib("engine/panel");
        const root = repoRoot();
        const input = { config: loadConfig(root), dir: stateDir(primaryRoot(root)), store: configStore(root) };
        return console.log(JSON.stringify(flag("--live") ? livePanelState(input) : panelState(input)));
      }
      if (sub === "retry") {
        const [{ byLogin }, { retryRun }] = await Promise.all([kit(), lib("engine/control")]);
        const by = byLogin(repoRoot());
        const id = positional(2)[0];
        if (!id) fail(usageLine);
        try {
          const job = retryRun(dir, id, { by });
          return console.log(`queued attempt ${job.attempt} of run ${id}; the engine starts it when admit() allows`);
        } catch (e) {
          if (["NO_RUN", "NOT_RETRYABLE"].includes(e.code)) fail(e.message);
          throw e;
        }
      }
      if (sub === "cancel" || sub === "permission" || sub === "handoff") {
        // Both act on the run's agent, over the engine's own Paseo connection.
        const [{ byLogin }, { cancelRun, handOffRun }, { paseoBackend, connectEngine }, { answerSupervisorPermission }, { answerPermission, formatPermissionAnswer, parseAnswersOption, resolvePermissionTarget }, { readRun }] = await Promise.all([kit(), lib("engine/control"), lib("engine/backends/paseo"), lib("engine/supervisor-agent"), lib("engine/permissions"), lib("engine/runs")]);
        const root = repoRoot();
        const by = byLogin(root);
        const [id, request, answer] = positional(2);
        if (!id || (sub === "permission" && (!request || !answer))) fail(usageLine);
        if (sub === "permission" && (id === "supervisor" || id === "overseer")) {
          const paseo = await paseoOrFail();
          try {
            const engine = { dir, config: loadConfig(root), store: configStore(root), now: () => Date.now() };
            const res = await answerSupervisorPermission(engine, request, answer, { by, backend: paseoBackend(paseo.api, { client: paseo.client, log: (m) => console.error(m) }), answers: parseAnswersOption(answer, option("--answers", "")) });
            return console.log(formatPermissionAnswer(res, "the supervisor"));
          } catch (e) {
            if (["NOT_PENDING", "INVALID_ANSWER"].includes(e.code)) fail(e.message);
            throw e;
          } finally {
            await paseo?.close();
          }
        }
        const r = sub === "permission" ? resolvePermissionTarget(dir, id, request) : readRun(dir, id);
        if (!r) fail(`no run ${id}`);
        let paseo = null;
        if (r.backend?.kind === "paseo" && r.backend.agentId) {
          try {
            paseo = await connectEngine();
            assertKitIntact(); // the permission answer must not come from a partly installed client
          } catch (e) {
            if (sub === "permission") fail(e?.code === "NO_SDK" ? e.message : `could not connect to the Paseo daemon: ${String(e?.message || e).split("\n")[0]}`);
          }
        }
        const backend = paseo ? paseoBackend(paseo.api, { client: paseo.client, log: (m) => console.error(m) }) : null;
        const config = loadConfig(root);
        const engine = { dir, config, store: configStore(root), now: () => Date.now() };
        try {
          if (sub === "handoff") {
            const res = await handOffRun(engine, id, { to: option("--to") || null, by, backend });
            if (flag("--json")) return console.log(JSON.stringify(res));
            return console.log(`run ${id} handed off to ${res.to}${res.available ? "" : " (it has no quota yet either; the work waits there)"}`);
          }
          if (sub === "cancel") {
            const next = await cancelRun(engine, id, { by, backend });
            return console.log(`run ${id} cancelled${next.note && next.note.includes("failed") ? ` (${next.note})` : ""}`);
          }
          if (!backend) fail(`run ${id} has no Paseo agent to answer`);
          const res = await answerPermission(engine, id, request, answer, { by, backend, answers: parseAnswersOption(answer, option("--answers", "")) });
          return console.log(formatPermissionAnswer(res, `run ${id}`));
        } catch (e) {
          if (["NO_RUN", "ENDED", "NOT_PENDING", "NOT_WAITING", "NO_TARGET", "INVALID_ANSWER"].includes(e.code)) fail(e.message);
          throw e;
        } finally {
          await paseo?.close();
        }
      }
      if (sub === "project") {
        // The repository's Paseo project for the engine's role checkouts (`<repo>/agents`), made if missing; setup runs this.
        const [{ agentProject }, { paseoBackend }, { repoSlug }] = await Promise.all([lib("engine/agent-projects"), lib("engine/backends/paseo"), lib("state")]);
        const paseo = await paseoOrFail();
        try {
          const project = agentProject(dir, repoSlug(repoRoot()));
          await paseoBackend(paseo.api, { client: paseo.client, log: (m) => console.error(m) }).ensureProject(project);
          return console.log(`Paseo project ready: ${project.name}`);
        } finally {
          await paseo.close();
        }
      }
      if (sub === "ack") {
        const engineSignals = await lib("engine/signals");
        const by = option("--by", process.env.PASEO_AGENT_ID ? `supervisor:${process.env.PASEO_AGENT_ID.slice(0, 8)}` : os.userInfo().username);
        const keys = positional(2);
        if (!keys.length) fail(usageLine);
        const r = engineSignals.ackSignals(dir, keys, { by });
        if (r.missing.length) console.error(`not queued: ${r.missing.join(", ")}`);
        if (r.acked.length) console.log(`acked ${r.acked.join(", ")}`);
        return process.exit(r.missing.length ? 1 : 0);
      }
      return fail(usageLine);
    }
    case "pr-assets": {
      // Screenshots to the pr-assets branch (design 7.3): apm-flow pr-assets push <pr> <file...> [--agent <name>]
      if (sub !== "push") fail("pr-assets push <pr> <file...> [--agent <name>]");
      const { pushPrAssets } = await lib("prassets");
      const [pr, ...files] = positional(2);
      try {
        const urls = pushPrAssets({ cwd: process.cwd(), pr: Number(pr), files, agent: option("--agent", process.env.APM_AGENT || "apm"), log: (m) => console.error(m) });
        return console.log(urls.join("\n"));
      } catch (e) {
        return fail(e.message);
      }
    }
    case "webhook": {
      // The maintainer's own gh identity: hooks need admin rights (see workflow/lib/webhook.mjs).
      const [{ repoRoot }, webhook] = await Promise.all([lib("config"), lib("webhook")]);
      if (sub === "secret") return console.log(webhook.generateSecret());
      if (sub !== "setup" && sub !== "status") fail(await usage(cmd));
      const given = options("--repo");
      const wgh = webhook.makeWebhookGh(given.length ? process.cwd() : repoRoot());
      const repoList = given.length ? given : [wgh(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"])];
      const url = option("--url", undefined);
      try {
        if (sub === "setup") {
          const secret = flag("--secret-stdin") ? fs.readFileSync(0, "utf8").trim() : process.env.APM_WEBHOOK_SECRET;
          for (const r of repoList) {
            for (const a of webhook.setupHook(wgh, r, { url, secret }).actions) console.log(`${r}: ${a.action} hook ${a.id} (secret written)`);
          }
          return;
        }
        const reports = repoList.map((r) => webhook.hookStatus(wgh, r, { url }));
        console.log(flag("--json") ? JSON.stringify(reports, null, 2) : webhook.formatStatus(reports));
        if (!webhook.statusOk(reports)) process.exit(1);
        return;
      } catch (e) {
        return fail(e.message);
      }
    }
    case "pr-label": {
      const [{ ctx }, { prLabel }, ident] = await Promise.all([kit(), lib("ops"), lib("identity")]);
      const { gh, config } = ctx();
      if (!/^\d+$/.test(sub || "") || !rest[0]) fail("pr-label <pr> <state|none>");
      return console.log(`PR #${sub}: ${prLabel(gh, Number(sub), rest[0], config, { worker: ident.hasAgentMarkers(process.env) && process.env.APM_ROLE !== "supervisor" })}`);
    }
    case "issue-state": {
      const [{ ctx, repoRoot, configStore }, { issueState }, { heldReason }, ident] = await Promise.all([kit(), lib("ops"), lib("engine/work"), lib("identity")]);
      const { config, gh } = ctx();
      if (!/^\d+$/.test(sub || "") || !rest[0]) fail("issue-state <issue> <state>");
      return console.log(`#${sub}: ${issueState(gh, Number(sub), rest[0], { held: rest[0] === "Working" ? heldReason(configStore(repoRoot()), gh, config, Number(sub)) : null, worker: ident.hasAgentMarkers(process.env) && process.env.APM_ROLE !== "supervisor" })}`); // a hold or pause refuses the claim
    }
    case "ci": {
      const [{ ctx }, ci] = await Promise.all([kit(), lib("ci")]);
      const timeout = Number(option("--timeout", "30"));
      const json = flag("--json");
      const head = option("--head", "");
      if (!/^\d+$/.test(sub || "") || !(timeout > 0) || (head && !/^[0-9a-f]{7,40}$/i.test(head))) fail("ci <pr> [--timeout <minutes>] [--head <sha>] [--json]");
      const { gh } = ctx();
      // In the PR branch's own checkout, the commit to gate is this HEAD, which may not be on GitHub yet.
      const git = (...a) => {
        try {
          return execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        } catch {
          return "";
        }
      };
      const expect = head ? { sha: head.toLowerCase() } : { sha: git("rev-parse", "HEAD"), branch: git("symbolic-ref", "--short", "-q", "HEAD") };
      const v = await ci.waitCi(() => ci.fetchCi(gh, Number(sub), expect.branch === "" ? null : expect), { timeoutMs: timeout * 60_000 });
      console.log(json ? JSON.stringify(v, null, 2) : ci.formatCi(v));
      return process.exit(ci.ciExit(v.state));
    }
    case "audit": {
      const [{ ctx, stateDir, primaryRoot }, { audit }] = await Promise.all([kit(), lib("ops")]);
      const { config, gh } = ctx();
      return audit(config, gh, { dryRun: flag("--dry-run"), fix: flag("--fix"), dir: stateDir(primaryRoot(config.root)) }).forEach((l) => console.log(l));
    }
    case "report": {
      if (["parse", "template"].includes(sub)) return reportCommand(sub);
      if (sub && !sub.startsWith("-")) fail(await usage(cmd));
      const [{ ctx }, { report }] = await Promise.all([kit(), lib("notify")]);
      const { config, gh } = ctx();
      const msg = report(config, gh, { force: flag("--force"), dryRun: flag("--dry-run") });
      return msg && console.log(msg);
    }
    case "quota": {
      const [{ ctx, stateDir, primaryRoot, configStore, loadConfig, setPersonal }, { resolveProvider, roleProviders }, { formatQuota, readUsage }, { recoveryProviderStatus }] = await Promise.all([kit(), lib("providers"), lib("engine/quota"), lib("engine/recovery")]);
      const { config } = ctx();
      const json = flag("--json");
      if (sub === "set") {
        const prov = option("--provider", null);
        const enabledRaw = option("--enabled", null);
        const pauseRaw = option("--pause", null);
        const backlogRaw = option("--backlog", null);
        if (enabledRaw === null && pauseRaw === null && backlogRaw === null) {
          fail("quota set [--enabled true|false] [--pause <1-100>] [--backlog <1-100>] [--provider <name>]");
        }
        if (prov) {
          try {
            resolveProvider(config, prov);
          } catch (e) {
            fail(e.message);
          }
        }
        const updates = {};
        if (enabledRaw !== null) {
          if (!["true", "false"].includes(enabledRaw)) fail("--enabled must be true or false");
          updates[prov ? `quota.providers.${prov}.enabled` : "quota.enabled"] = enabledRaw === "true";
        }
        if (pauseRaw !== null) {
          const pct = Number(pauseRaw);
          if (!Number.isFinite(pct) || pct <= 0 || pct > 100) fail("--pause must be a number from 1 to 100");
          updates[prov ? `quota.providers.${prov}.pausePercent` : "quota.pausePercent"] = pct;
        }
        if (backlogRaw !== null) {
          if (prov) fail("--backlog applies to dispatch.backlog.quotaPercent globally; omit --provider");
          const bp = Number(backlogRaw);
          if (!Number.isFinite(bp) || bp <= 0 || bp > 100) fail("--backlog must be a number from 1 to 100");
          updates["dispatch.backlog.quotaPercent"] = bp;
        }
        setPersonal(config.root, updates);
        const next = loadConfig(config.root);
        const out = { quota: next.quota, backlogQuotaPercent: next.dispatch.backlog.quotaPercent };
        return console.log(json ? JSON.stringify(out, null, 2) : `updated your local profile ${next.v2.profile.name}: quota.enabled=${next.quota.enabled}, pausePercent=${next.quota.pausePercent}%, backlog=${next.dispatch.backlog.quotaPercent}%${prov ? `, provider ${prov}=${JSON.stringify(next.quota.providers?.[prov] ?? {})}` : ""}`);
      }
      if (sub && !sub.startsWith("-")) fail(await usage(cmd));
      // Read only: the engine caches Paseo's usage report and writes or clears quota pauses every tick.
      const dir = stateDir(primaryRoot(config.root));
      const usageReport = readUsage(dir);
      const status = recoveryProviderStatus({ config, dir });
      const pauses = {};
      for (const e of configStore(config.root).runtime({ kind: "pause" })) if (e.provider) pauses[e.provider] ??= `${e.reason || "no reason"}${typeof e.until === "string" ? ` until ${e.until}` : ""}, by ${e.by}`;
      if (json) return console.log(JSON.stringify({ usage: usageReport, pauses, providers: Object.fromEntries(Object.keys(config.quota.providers || {}).concat(roleProviders(config, "implementer")).map((t) => [t, status(t)])) }, null, 2));
      console.log(usageReport ? `Paseo usage read ${usageReport.at}` : "no Paseo usage report yet: the engine writes it on every tick (open the APM board in Paseo)");
      return console.log(formatQuota(config, usageReport, pauses, Date.now(), status).join("\n"));
    }
    case "corrections":
    case "artifacts": {
      const [{ repoRoot, makeGh, repoCheckNames }, { readPrInputs }, artifacts, corrections] = await Promise.all([kit(), lib("prbody"), lib("artifacts"), lib("corrections")]);
      const root = repoRoot(), design = flag("--design");
      let problems;
      try {
        const { body, files, verification } = readPrInputs({ root, gh: makeGh(root), sub, bodyFile: option("--body-file", ""), base: option("--base", ""), usage: `${cmd} <pr> | ${cmd} --body-file <f> [--base <ref>]${cmd === "artifacts" ? " [--design]" : ""}`, withEntries: cmd === "artifacts" });
        problems = cmd === "artifacts" ? artifacts.missingArtifacts(verification, files, body, { design }) : corrections.checkCorrections(corrections.parseCorrections(body), files, repoCheckNames(root));
      } catch (e) {
        fail(e.message);
      }
      console.log(problems.length ? problems.join("\n") : "ok");
      process.exitCode = problems.length ? 1 : 0;
      return;
    }
    case "request": {
      const [{ repoRoot, repoSlug, makeGh }, requestCli] = await Promise.all([kit(), lib("request")]);
      return requestCli.runRequestCli({ sub, root: repoRoot(), flag, option, options, positional, fail, makeGh, repoSlug, log: console.log });
    }
    case "review": {
      if (sub !== "plan") fail("review plan [--base <ref>] [--json]");
      const [{ loadRepoConfig, loadConfig, primaryRoot }, review, agy] = await Promise.all([kit(), lib("review"), lib("agysettings")]);
      const config = loadRepoConfig();
      const base = option("--base", review.defaultBase(config.root));
      // A headless agy reviewer gets the repository's read-only rules for this checkout, filled in from
      // the primary checkout's config, not the branch's.
      let slices;
      try {
        const primary = loadConfig(primaryRoot(config.root));
        slices = review.plan(config, review.changedFiles(config.root, base), { base, settingsFor: (p) => agy.settingsFor(primary, p, "reviewer", config.root) });
      } catch (e) {
        fail(e.message);
      }
      return console.log(flag("--json") ? JSON.stringify({ base, slices }, null, 2) : review.formatPlan(slices));
    }
    case "agy-settings": {
      // For agy runs the supervisor starts itself (a verifier, a planner): pass the printed file with --settings.
      const role = option("--role", "");
      if (!role) fail("agy-settings --role <role> [--cwd <dir>]");
      const [{ loadConfig, primaryRoot }, agy] = await Promise.all([lib("config"), lib("agysettings")]);
      const cwd = path.resolve(option("--cwd", process.cwd()));
      // The rules, the paths and the commands all come from the primary checkout of <dir>'s repository, never from a
      // PR branch's own config, which could widen what its verifier may read.
      try {
        return console.log(agy.writeRoleSettings(loadConfig(primaryRoot(cwd)), role, cwd));
      } catch (e) {
        return fail(e.message);
      }
    }
    case "state": {
      const [{ repoRoot, primaryRoot, configStore }, { stateDir }, { exportState }] = await Promise.all([lib("config"), lib("state"), lib("engine/cli")]);
      return console.log(sub === "export" ? exportState(stateDir(primaryRoot(repoRoot())), configStore(repoRoot())) : stateDir(repoRoot()));
    }
    case "stats": {
      const [{ loadRepoConfig, primaryRoot, stateDir, statePath, makeGh }, stats, { flowReport }, { listRuns: listEngineRuns }, { deliveryFrom, formatDelivery }, { formatQuality, qualityStats, readQualityInputs }, { formatAskStats }] = await Promise.all([kit(), lib("stats"), lib("flow-stats"), lib("engine/runs"), lib("delivery-stats"), lib("quality"), lib("engine/asktimeout")]);
      const config = loadRepoConfig();
      const by = option("--by", "role");
      if (!stats.GROUP_BY.includes(by)) fail(`apm-flow stats: --by is one of ${stats.GROUP_BY.join(", ")}`);
      let since;
      try { since = stats.parseSince(option("--since", "30d")); } catch (e) { fail(`apm-flow stats: ${e.message}`); }
      // --flow reads only the engine's run registry: turns per PR, handover to verifier, handovers no verifier ran on.
      if (flag("--flow")) return console.log(flowReport(listEngineRuns(stateDir(primaryRoot(config.root))), { since: since || 0, json: flag("--json") }));
      const runs = stats.collect(config, { root: primaryRoot(config.root), since });
      const rows = stats.group(runs, by);
      const { runRecords, merged, permissions, asks } = stats.readStatsState(statePath(primaryRoot(config.root)), since || null);
      // GitHub is read only with --quality: the board's Stats view runs plain `stats --json` and stays offline.
      let quality = null;
      if (flag("--quality")) {
        const limit = Number(option("--limit", "200"));
        if (!Number.isInteger(limit) || limit < 1) fail("apm-flow stats: --limit is a positive integer");
        try { quality = qualityStats({ ...readQualityInputs(makeGh(config.root), { since: since || null, limit, appSlug: config.appSlug }), since: since || null, config }); } catch (e) { fail(`apm-flow stats --quality: ${e.message}`); }
      }
      // Delivery: registry and event log only, no GitHub; null without a bounded window (--since all).
      const delivery = deliveryFrom(runRecords, merged, since, Date.now(), runs);
      if (flag("--json")) return console.log(JSON.stringify({ since: since ? new Date(since).toISOString() : null, by, groups: rows, runs, asks, permissions, delivery, ...(quality ? { quality } : {}) }, null, 2));
      return console.log(stats.format(rows, by, { runs, since }) + formatAskStats(asks) + stats.formatPermissionStats(permissions) + (delivery ? formatDelivery(delivery) : "") + (quality ? formatQuality(quality) : ""));
    }

    case "schedule": {
      const [{ ctx, repoSlug, stateDir, SCHEDULE_JOBS }, schedule, { providerNames }] = await Promise.all([kit(), lib("schedule"), lib("providers")]);
      const { config } = ctx();
      const slug = repoSlug(config.root);
      const kind = option("--format", schedule.platformKind());
      const named = argv.slice(2);
      const jobs = sub === "print" ? named.slice(0, 1) : named.length ? named : config.schedule.jobs;
      if (!jobs.length || jobs.some((j) => !SCHEDULE_JOBS.includes(j))) fail(`jobs: ${SCHEDULE_JOBS.join(", ")}`);
      const bin = fs.realpathSync(process.argv[1]);
      const tools = ["git", "gh", "node", ...providerNames(config).map((p) => (config.providers[p]?.command || [p])[0])];
      const spec = (job) => ({
        name: schedule.unitName(slug, job),
        program: [process.execPath, bin, ...schedule.JOBS[job]],
        cwd: config.root,
        pathEnv: schedule.jobPath(tools),
        intervalMinutes: config.schedule.intervalMinutes,
        logFile: path.join(stateDir(config.root), "logs", `${job}.log`),
      });
      if (sub === "print") {
        const s = spec(jobs[0]);
        if (kind === "launchd") return console.log(schedule.renderLaunchd(s));
        if (kind === "systemd") {
          const u = schedule.renderSystemd(s);
          return console.log(`# ${s.name}.service\n${u.service}\n# ${s.name}.timer\n${u.timer}`);
        }
        return console.log(schedule.renderCron(s));
      }
      if (kind === "cron") fail(`No launchd or systemd here. Add this to your crontab:\n${jobs.map((j) => schedule.renderCron(spec(j))).join("\n")}`);
      if (sub === "install") return jobs.forEach((j) => console.log(`installed ${schedule.install(kind, spec(j)).join(", ")}`));
      if (sub === "uninstall") return jobs.forEach((j) => console.log(`removed ${schedule.uninstall(kind, schedule.unitName(slug, j)).join(", ")}`));
      return fail("schedule install|uninstall|print <job...>");
    }

    case "identity": {
      const [{ repoRoot, repoSlug, loadConfig, identitySettings }, ident, { defaultProbe, failures, formatDoctor, identityChecks }] = await Promise.all([kit(), lib("identity"), lib("doctor")]);
      const { token, WRAPPER_DIR } = ident;
      if (sub === "path") return console.log(WRAPPER_DIR);
      if (sub === "token") {
        // Reads only the identity setting, never the whole config: a newer config schema must not stop a token.
        // APM_IDENTITY=app is a promise to write as the App: every problem is an error, never an empty token.
        // The wrappers run this with APM_IDENTITY=human (so apm-flow's own gh/git skip them) and pass the caller's value on.
        const forced = process.env.APM_IDENTITY === "app" || process.env.APM_IDENTITY_FORCED === "app";
        const stop = (why) => {
          console.error(`apm-flow identity: ${why}\nRefusing to fall back to your own GitHub login. Fix the App setup (apm-flow doctor, apm-flow identity guide), or run with APM_IDENTITY=human to write as yourself.`);
          process.exit(1);
        };
        let root;
        try {
          root = repoRoot();
        } catch (e) {
          if (!flag("--optional")) throw e;
          if (forced) stop("not inside a git repository, so there is no App to mint a token for");
          return;
        }
        if (flag("--optional")) {
          let settings;
          try {
            settings = identitySettings(root);
          } catch (e) {
            // Unknown whether this repository uses the App: only a promise (APM_IDENTITY=app) makes that an error.
            if (forced) stop(e.message);
            console.error(`apm-flow identity: warning: cannot read the identity setting (${e.message}); not using a GitHub App token`);
            return;
          }
          if (!forced && settings?.identity !== "app") return;
        }
        try {
          return process.stdout.write(await token(repoSlug(root)));
        } catch (e) {
          return stop(`could not mint a GitHub App token: ${e.message}`);
        }
      }
      if (sub === "facts") return console.log(JSON.stringify(await ident.appFacts(option("--slug", null) || repoSlug(repoRoot()))));
      if (sub === "check") {
        // One answer to "who do agents write as": doctor's identity checks only. Exit 1 on a failed check.
        const root = repoRoot();
        const results = identityChecks(loadConfig(root), defaultProbe(root), { offline: flag("--offline"), root });
        const bad = failures(results).length;
        console.log(flag("--json") ? JSON.stringify({ ok: !bad, checks: results }, null, 2) : formatDoctor(results));
        return process.exit(bad ? 1 : 0);
      }
      return identityCommand(sub);
    }

    case "hooks": {
      if (!["install", "uninstall", "status"].includes(sub)) fail("hooks install|uninstall|status --provider <name>");
      const [{ repoRoot, loadRepoConfig }, { hooks }] = await Promise.all([kit(), lib("hooks")]);
      const provider = option("--provider");
      const scope = option("--scope", "user");
      if (!provider || !["user", "project"].includes(scope)) fail("--provider <name> [--scope user|project]");
      const root = repoRoot();
      return console.log(hooks(sub, loadRepoConfig(root), provider, scope, root));
    }

    case "memory": {
      const [{ repoRoot, loadRepoConfig, memoryFile, isTracked, ctx }, { addEntry, checkMemory, collectProposals }, envelope] = await Promise.all([kit(), lib("memory"), lib("report")]);
      const root = repoRoot();
      const rel = loadRepoConfig(root).verifierMemory;
      // In a linked worktree a git-ignored memory is the primary checkout's file.
      const file = memoryFile(root, rel);
      if (sub === "path") return console.log(file === path.join(root, rel) ? rel : file);
      if (!fs.existsSync(file)) fail(`${rel} is missing. Run \`apm-flow init\` or the apm-setup skill.`);
      const text = fs.readFileSync(file, "utf8");
      if (sub === "check") {
        const problems = checkMemory(text);
        console.log(problems.length ? problems.map((p) => `- ${p}`).join("\n") : `${rel}: ok`);
        return process.exit(problems.length ? 1 : 0);
      }
      if (sub === "collect") {
        const n = option("--pr") || option("--issue");
        if (!/^\d+$/.test(n || "")) fail("memory collect --pr <n>|--issue <n>");
        const { config, gh } = ctx();
        const { text: next, added } = collectProposals(text, envelope.latestReport(gh.issueItems(Number(n)), config));
        if (added.length) fs.writeFileSync(file, next);
        console.log(added.length ? `added ${added.length} to ${rel}${isTracked(root, rel) ? "; land it in a PR" : ""}` : "nothing new to add");
        return process.exit(checkMemory(next).length ? 1 : 0);
      }
      if (sub !== "add") fail("memory path|check|add|collect");
      const section = option("--section");
      const entry = positional(2).join(" ");
      const out = addEntry(text, section, entry);
      if (!out.added) return console.log("An equivalent entry exists; nothing added.");
      fs.writeFileSync(file, out.text);
      const problems = checkMemory(out.text);
      console.log(`added to ${rel}${problems.length ? `\nnow over the limit, prune it: ${problems.join("; ")}` : ""}`);
      return process.exit(problems.length ? 1 : 0);
    }

    case "feedback": {
      // Options first: they may come before the kind, and what is left after the kind is the text.
      const [feedback, skills] = await Promise.all([lib("feedback"), lib("skills")]);
      const title = option("--title");
      const bodyFile = option("--body-file");
      const noEnv = flag("--no-env");
      const dryRun = flag("--dry-run");
      const kind = argv[1];
      const usageLine = "feedback <bug|feature|feedback> --title <title> [--body-file <path|->] [--no-env] [--dry-run] [--] [<text>...]";
      if (!Object.hasOwn(feedback.KINDS, kind ?? "")) fail(`${usageLine}\nkind is one of ${Object.keys(feedback.KINDS).join(", ")}`);
      let text = positional(2).join(" ");
      if (bodyFile) {
        let fromFile;
        try {
          fromFile = bodyFile === "-" ? readStdin() : fs.readFileSync(bodyFile, "utf8");
        } catch (e) {
          fail(`${usageLine}\ncannot read --body-file ${bodyFile}: ${e.code || e.message}`);
        }
        text = [text, fromFile].filter((t) => t.trim()).join("\n\n");
      }
      let issue, repo;
      try {
        issue = feedback.feedbackIssue({ kind, title, text, env: noEnv ? null : feedback.environment(skills.VERSION) });
        repo = feedback.kitRepo(feedback.readPackage(skills.PACKAGE_ROOT));
      } catch (e) {
        fail(`${usageLine}\n${e.message}`);
      }
      if (dryRun) return console.log(`${feedback.formatPreview(repo, issue)}\n\n(dry run: nothing was filed)`);
      try {
        return console.log(`filed ${feedback.fileFeedback(repo, issue)}`);
      } catch (e) {
        // Never e.message: it holds the whole command line, body included.
        const why = (e.stderr || "").toString().trim() || (e.signal ? `gh was stopped by ${e.signal}` : `gh exited with status ${e.status ?? "unknown"}`);
        console.error(`could not file the issue on ${repo}: ${why}\nCheck \`gh auth status\`, or retry with --dry-run and file it by hand.`);
        return process.exit(1);
      }
    }

    case "lint": {
      const [{ lintAll }, skills] = await Promise.all([lib("lint"), lib("skills")]);
      const problems = lintAll(skills.SKILLS_SRC, skills.AGENTS_SRC, COMMANDS);
      problems.forEach((p) => console.log(p));
      console.log(problems.length ? `${problems.length} problem(s)` : "skills and agents pass");
      return process.exit(problems.length ? 1 : 0);
    }
    default:
      fail(`Unknown command "${cmd}". Run apm-flow help.`);
  }
}

function walk(dir, rel = "") {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(dir, path.join(rel, e.name)) : [path.join(rel, e.name)]));
}

export { main };
