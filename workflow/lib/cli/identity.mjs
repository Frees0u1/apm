// `apm-flow identity`: the bot identity (a GitHub App) the agents write to GitHub as. bin/cli.mjs dispatches here from
// its COMMAND_TABLE and passes the handler context (the parsed command line, fail, kit, print and the other shared helpers).
import { loadChecked } from "../kit-intact.mjs";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

// Every module loads through `need`: a failed load exits 75 with the install marker, and the kit is checked after each
// load, before the command acts (workflow/spec/engine.md, Kit guard).
const need = (spec) => loadChecked(() => import(spec));
const lib = (name) => need(`../${name}.mjs`);

const USAGE = "identity guide|prompt|keys|session|run|path|token";

// Reads only the identity setting, never the whole config: a newer config schema must not stop a token.
// APM_IDENTITY=app is a promise to write as the App: every problem is an error, never an empty token.
// The wrappers run this with APM_IDENTITY=human (so apm-flow's own gh/git skip them) and pass the caller's value on.
async function token(cli, { k, ident }) {
  const forced = cli.env.APM_IDENTITY === "app" || cli.env.APM_IDENTITY_FORCED === "app";
  const optional = cli.flag("--optional");
  const stop = (why) => {
    cli.errPrint(`apm-flow identity: ${why}\nRefusing to fall back to your own GitHub login. Fix the App setup (apm-flow doctor, apm-flow identity guide), or run with APM_IDENTITY=human to write as yourself.`);
    cli.exit(1);
  };
  let root;
  try {
    root = k.repoRoot();
  } catch (e) {
    if (!optional) throw e;
    if (forced) stop("not inside a git repository, so there is no App to mint a token for");
    return;
  }
  // True when the repository itself says `identity: app`, and not only APM_IDENTITY=app of this one session.
  let byRepo = false;
  if (optional) {
    let settings;
    try {
      settings = k.identitySettings(root);
    } catch (e) {
      // Unknown whether this repository uses the App: only a promise (APM_IDENTITY=app) makes that an error.
      if (forced) stop(e.message);
      cli.errPrint(`apm-flow identity: warning: cannot read the identity setting (${e.message}); not using a GitHub App token`);
      return;
    }
    byRepo = settings?.identity === "app";
    if (!forced && !byRepo) return;
  }
  let info;
  try {
    info = await ident.tokenInfo(k.repoSlug(root));
  } catch (e) {
    return stop(`could not mint a GitHub App token: ${e.message}`);
  }
  // The wrappers ask with --optional: their next calls in this checkout read the quick file and start no Node process.
  // Not for a token that only APM_IDENTITY=app asked for: the file serves every agent session in the checkout.
  if (byRepo) {
    try {
      ident.writeQuickToken(root, info);
    } catch (e) {
      k.ignore("the quick token file is only a shortcut: without it the wrapper asks this command again", e);
    }
  }
  return cli.write(info.token);
}

// One answer to "who do agents write as": doctor's identity checks only. Exit 1 on a failed check.
async function check(cli, { k }) {
  const doctor = await lib("doctor");
  const root = k.repoRoot();
  const results = doctor.identityChecks(k.loadConfig(root), doctor.defaultProbe(root), { offline: cli.flag("--offline"), root });
  const bad = doctor.failures(results).length;
  cli.print(cli.flag("--json") ? JSON.stringify({ ok: !bad, checks: results }, null, 2) : doctor.formatDoctor(results));
  return bad ? 1 : 0;
}

const keyNote = (keys, facts) => {
  if (!keys) return "";
  if (facts.error === "keys") return ` (keys saved, but ${facts.detail})`;
  return facts.app ? "" : ` (keys saved, not checked: ${facts.detail})`;
};

// The state of each setup step, read from this machine and from GitHub.
async function guideFacts({ k, ident, repo }) {
  const env = k.env;
  const { root, slug } = repo;
  const config = k.loadRepoConfig(root);
  const dir = ident.appDir(slug);
  const keys = ["client-id", "app.pem"].every((f) => fs.existsSync(path.join(dir, f)));
  const facts = keys ? await ident.appFacts(slug) : null;
  const first = (p) => (p || "").split(path.delimiter)[0] === ident.WRAPPER_DIR;
  const ghFirst = first(env.PATH) || ident.localWrapperFiles(root).length > 0 || ident.shellHasWrapper();
  const perms = facts?.installation ? ident.missingPermissions(facts.installation.permissions, ident.requiredPermissions({ hasWorkflows: repo.hasWorkflows })) : null;
  const gitViaGh = ident.gitUsesGh(root);
  const provider = config.dispatch?.provider || "claude";
  const next = ident.nextIdentityStep({ slug, keys, facts, perms, config, ghFirst, gitViaGh, provider });
  return { config, keys, facts, ghFirst, perms, gitViaGh, next };
}

// Guided bot-identity setup (apm-setup step 9): a checklist with the next step.
async function guide(cli, { k, ident, repo }) {
  const { slug, hasWorkflows } = repo;
  const o = repo.opts();
  const { config, keys, facts, ghFirst, perms, gitViaGh, next } = await guideFacts({ k, ident, repo });
  const done = (b) => (b ? "[x]" : "[ ]");
  return cli.print(
    [
      `Bot identity for ${slug}: agents write to GitHub as a GitHub App, so their issues, PRs and comments are told apart from yours and you approve their PRs with the Approve button. Recommended. It gives attribution, not isolation: agents can still reach your own gh login.`,
      "",
      `${done(keys && facts?.app)} 1. Create a GitHub App (or reuse one you have). This link fills in every field; check the name and click Create:`,
      `      ${ident.newAppUrl(slug, o)}`,
      `      Under "Repository permissions" it must show (set these by hand if you reuse an App or the link did not fill them):`,
      ...ident.permissionLines(ident.requiredPermissions({ hasWorkflows })).map((l) => `        - ${l}`),
      `      and ${ident.PERMISSIONS_REST}.`,
      `${done(keys && facts?.app)} 2. On the App's settings page, copy its "Client ID" (private Apps cannot be looked up by slug alone), click "Generate a private key" under "Private keys" (a .pem download), then run the line below. The slug is the last part of the App's public link, github.com/apps/<slug>.${keyNote(keys, facts)}`,
      `      apm-flow identity keys --slug <the App's slug> --client-id <Client ID>`,
      `${done(facts?.installed)} 3. Install the App on ${slug} only (before or after step 2)${facts?.installUrl ? `: ${facts.installUrl}` : " (\"Install App\" on the App's page)"}.`,
      `${done(perms && !perms.length)} 4. The installation has accepted those permissions${perms?.length ? ` (missing: ${ident.permissionLines(Object.fromEntries(perms.map((m) => [m.name, m.want]))).join(", ")}; when you change an App's permissions later, its owner accepts them on the installation's page)` : ""}.`,
      `${done(config.identity === "app")} 5. identity: app and appSlug in ${k.configStore(repo.root).layout() === "legacy" ? "your active local profile" : `repos.${slug} in settings.yml`} (automatic: step 2 sets them).`,
      `${done(ghFirst)} 6. Agent sessions run the gh wrapper first: apm-flow identity session --shell (all providers) or --provider claude.`,
      `${done(gitViaGh)} 7. git pushes with gh's credentials: gh auth setup-git.`,
      "",
      `Next: ${next}`,
      "",
      "Run apm-flow identity guide again after each step. An agent that can use your browser can do steps 1 to 4 for you: apm-flow identity prompt.",
    ].join("\n"),
  );
}

// Where identity and appSlug went, for the output: the active profile (old layout), else the section of this repository.
const wroteWhere = ({ file, layout, section }) => (layout === "legacy" ? "your active local profile" : `${section} in ${file}`);

// Reuse already-saved keys for the same App (including private Apps, where GET /apps/<slug> returns 404).
async function reuseSavedKeys(cli, { k, ident, repo }, appSlug) {
  const saved = ident.appDir(repo.slug);
  const facts = await ident.appFacts(repo.slug);
  if (facts.error === "keys") cli.fail(`${facts.detail}. Generate a new private key on github.com/settings/apps/${appSlug}, then run this again.`);
  if (facts.app && facts.app.slug !== appSlug) cli.fail(`the saved key belongs to App ${facts.app.slug}, not ${appSlug}; generate a key for ${appSlug}, then run this again`);
  const wrote = k.setSettings(repo.root, { identity: "app", appSlug }, { perRepo: true });
  return cli.print(`using the key already saved in ${saved}; ${wroteWhere(wrote)} now has identity: app, appSlug: ${appSlug}`);
}

// The Client ID is public (GET /apps/<slug>), except for a private App.
function lookUpClientId(cli, k, appSlug) {
  let clientId;
  try {
    clientId = execFileSync("gh", ["api", `apps/${appSlug}`, "--jq", ".client_id"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (e) {
    k.ignore("a private App returns 404 for its Client ID: the failure below tells the user to pass --client-id", e);
  }
  if (!clientId) cli.fail(`could not look up Client ID for App ${appSlug} via GET /apps/${appSlug} (GitHub returns 404 for private Apps, which is the default from \`apm-flow identity guide\`). Copy the "Client ID" from the App's settings page (github.com/settings/apps/${appSlug}, or under your organization's Developer settings) and run again with --client-id <Client ID>.`);
  return clientId;
}

function readKey(cli, ident, { pem, appSlug }) {
  if (pem) cli.print(`using ${pem}`);
  else cli.fail(`no ${appSlug}.*.private-key.pem in ${ident.downloadsDir()}. Generate a private key on the App's settings page (github.com/settings/apps/${appSlug}, "Private keys"), or pass --pem <file>.`);
  let key;
  try {
    key = fs.readFileSync(pem, "utf8");
  } catch (e) {
    cli.fail(`cannot read ${pem}: ${e.code || e.message}`);
  }
  if (!/-----BEGIN (RSA )?PRIVATE KEY-----/.test(key)) cli.fail(`${pem} is not a private key (.pem)`);
  return key;
}

// Saves the App's key. Both the Client ID and the key file are found from the slug when not given: the Client ID is
// public, and GitHub names the downloaded key <slug>.<date>.private-key.pem.
async function keys(cli, { k, ident, repo }) {
  const { root, slug } = repo;
  const appSlug = cli.option("--slug", null);
  if (!appSlug || !/^[a-z0-9][a-z0-9-]*$/i.test(appSlug)) cli.fail("identity keys --slug <app slug> [--client-id <id>] [--pem <file>]");
  let clientId = cli.option("--client-id", null);
  let pem = cli.option("--pem", null);
  const saved = ident.appDir(slug);
  if (!pem) pem = ident.findDownloadedKey(appSlug);
  if (!pem && fs.existsSync(path.join(saved, "app.pem")) && fs.existsSync(path.join(saved, "client-id"))) return reuseSavedKeys(cli, { k, ident, repo }, appSlug);
  if (!clientId) clientId = lookUpClientId(cli, k, appSlug);
  const key = readKey(cli, ident, { pem, appSlug });
  // Check the new key in a scratch directory first, so a wrong key or slug never replaces keys that work.
  const dir = ident.appDir(slug);
  const { facts, rejected } = await ident.saveAppKeys(slug, { clientId, key, appSlug });
  if (rejected) cli.fail(`${rejected}; nothing was saved`);
  const wrote = k.setSettings(root, { identity: "app", appSlug }, { perRepo: true });
  cli.print(`saved the App's key in ${dir} (mode 600); ${wroteWhere(wrote)} now has identity: app, appSlug: ${appSlug}`);
  cli.print(`delete the downloaded key: rm ${JSON.stringify(pem)}`);
  if (facts.error) cli.print(`could not check the key with GitHub (${facts.detail}); run apm-flow doctor later`);
  else if (facts.installed === false) cli.print(`next: install the App on ${slug}: ${facts.installUrl}`);
}

// The gh wrapper first on PATH in every agent session's shell profile, and in Paseo's provider settings.
function shellWrapper(cli, ident, profile) {
  const { WRAPPER_DIR } = ident;
  const targets = profile ? [profile] : ident.defaultShellProfiles();
  for (const f of targets) {
    const { changed } = ident.upsertShellWrapper(f, WRAPPER_DIR);
    cli.print(`${changed ? "updated" : "already set"} ${f} (${WRAPPER_DIR})`);
  }
  if (!profile) {
    const paseoCfg = ident.updatePaseoConfigWrapper(undefined, WRAPPER_DIR);
    if (paseoCfg.updated.length) cli.print(`updated ${paseoCfg.file} (agents.providers.${paseoCfg.updated.join(", ")}.env.PATH)`);
  }
  cli.print("The wrapper activates only inside agent sessions (claude, agy, codex, Paseo, APM_ROLE) on `identity: app` repos; your own human shell is unaffected. Restart agent sessions (and Paseo daemon if used) to pick it up.");
}

function session(cli, { k, ident, repo }) {
  const provider = cli.option("--provider", null);
  const useShell = cli.flag("--shell");
  const profile = cli.option("--profile", null);
  if (!provider && !useShell && !profile) cli.fail("identity session --shell [--profile <file>] | --provider <claude|agy|codex|…>");
  const envFile = ident.pathEnvFile(provider);
  if (useShell || profile || (provider && !envFile)) shellWrapper(cli, ident, profile);
  if (!envFile) return;
  const file = path.join(repo.root, envFile);
  if (k.isTracked(repo.root, envFile)) cli.fail(`${envFile} is committed in this repository; a local PATH does not belong there. Run apm-flow identity session --shell instead.`);
  const snapshot = ident.writePathEnv(file, ident.WRAPPER_DIR, cli.fail);
  k.ensureIgnored(repo.root, envFile);
  cli.print(`Claude Code sessions in this repository now find the gh wrapper first (${file}, env.PATH). Start new sessions to use it.`);
  if (snapshot) cli.print("env.PATH is a copy of your current PATH (Claude Code does not expand $PATH there): run this again after you change PATH.");
}

function run(cli, { ident }) {
  const { WRAPPER_DIR } = ident;
  const cmd = cli.positional(2);
  if (!cmd.length) cli.fail("identity run -- <command...>");
  const rest = (cli.env.PATH || "").split(path.delimiter).filter((d) => d && d !== WRAPPER_DIR && !ident.isWrapperDir(d));
  const r = spawnSync(cmd[0], cmd.slice(1), {
    stdio: "inherit",
    env: { ...cli.env, PATH: [WRAPPER_DIR, ...rest].join(path.delimiter), APM_IDENTITY: "app" },
    cwd: cli.cwd,
  });
  if (r.error) cli.fail(`${cmd[0]}: ${r.error.message}`);
  return r.status ?? 1;
}

// Sub-commands that need no repository context first.
const STANDALONE = {
  path: (cli, { ident }) => cli.print(ident.WRAPPER_DIR),
  token,
  facts: async (cli, { k, ident }) => cli.print(JSON.stringify(await ident.appFacts(cli.option("--slug", null) || k.repoSlug(k.repoRoot())))),
  check,
};
// The guided setup. These write only this repository's key directory, the maintainer's active local profile and the
// provider's local session settings; everything on GitHub stays with the maintainer.
const GUIDED = {
  prompt: (cli, { ident, repo }) => cli.print(ident.browserPrompt(repo.slug, repo.opts())),
  guide,
  keys,
  session,
  run,
};

export async function identity(cli) {
  const { sub } = cli;
  // The doctor module is large, and `identity token` runs for each gh and git call of an agent: only `check` loads it.
  const [k, ident] = await Promise.all([cli.kit(), lib("identity")]);
  if (Object.hasOwn(STANDALONE, sub)) return STANDALONE[sub](cli, { k, ident });
  const root = k.repoRoot();
  const slug = k.repoSlug(root);
  const hasWorkflows = fs.existsSync(path.join(root, ".github", "workflows"));
  const opts = () => ({ name: cli.option("--name", undefined) || ident.defaultAppName(slug), org: cli.option("--org", null), hasWorkflows });
  if (Object.hasOwn(GUIDED, sub)) return GUIDED[sub](cli, { k, ident, repo: { root, slug, hasWorkflows, opts } });
  return cli.fail(USAGE);
}
