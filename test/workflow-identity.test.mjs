import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appChecks, botRecommendation, runDoctor } from "../workflow/lib/doctor.mjs";
import { appFacts, appDir, saveAppKeys, browserPrompt, findDownloadedKey, GH_HELPER_RE, gitUsesGh, blockedWorker, hasAgentMarkers, isEngineRun, humanGhEnv, isAgentSession, resolveGhLogin, isWrapperDir, nextIdentityStep, paseoLaunchPath, QUICK_TOKEN_MS, quickTokenFile, writeQuickToken, permissionLines, defaultAppName, missingPermissions, newAppUrl, requiredPermissions, updatePaseoConfigWrapper, upsertShellWrapper, WRAPPER_DIR, writePathEnv } from "../workflow/lib/identity.mjs";
import { updateLocalSettings } from "../workflow/lib/engine/confine.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { useLocalProfile } from "./profile-helper.mjs";

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
const keysIn = (dir) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "client-id"), "Iv1.abc\n");
  fs.writeFileSync(path.join(dir, "app.pem"), pem, { mode: 0o600 });
  return dir;
};
const fakeFetch = (routes) => async (url) => {
  const r = routes[new URL(url).pathname] ?? { status: 404 };
  return { status: r.status, ok: r.status < 300, json: async () => r.body };
};
const APP = { status: 200, body: { slug: "my-bot", html_url: "https://github.com/apps/my-bot", permissions: { contents: "write" } } };

test("identity: required permissions add workflows only when the repository has workflows", () => {
  assert.equal(requiredPermissions().workflows, undefined);
  assert.equal(requiredPermissions({ hasWorkflows: true }).workflows, "write");
  assert.deepEqual(missingPermissions({ contents: "write", issues: "read", metadata: "read" }, { contents: "read", issues: "write", metadata: "read", checks: "read" }), [
    { name: "issues", want: "write", have: "read" },
    { name: "checks", want: "read", have: "none" },
  ]);
  assert.deepEqual(missingPermissions({ contents: "admin" }, { contents: "write" }), []);
});

test("identity: the new-App link is prefilled for a user or an organization, and the name fits GitHub", () => {
  assert.equal(defaultAppName("Acme/Some.Very_Long-Repository-Name-Here"), "some-very-long-reposit-agents-acme");
  assert.equal(defaultAppName("acme/web"), "web-agents-acme");
  assert.ok(defaultAppName("a-very-long-organization-name-indeed/x").length <= 34);
  const user = new URL(newAppUrl("acme/web"));
  assert.equal(user.pathname, "/settings/apps/new");
  assert.equal(user.searchParams.get("name"), "web-agents-acme");
  assert.equal(user.searchParams.get("webhook_active"), "false");
  assert.equal(user.searchParams.get("public"), "false");
  assert.equal(user.searchParams.get("pull_requests"), "write");
  assert.equal(new URL(newAppUrl("acme/web", { org: "acme" })).pathname, "/organizations/acme/settings/apps/new");
  const prompt = browserPrompt("acme/web", { keysDir: "/k" });
  assert.match(prompt, /Never open it, print it, upload it/);
  assert.match(prompt, /- Pull requests: Read and write\n/);
  assert.match(prompt, /- Metadata: Read-only\n/);
  assert.doesNotMatch(prompt, /Workflows/);
  assert.match(browserPrompt("acme/web", { hasWorkflows: true }), /- Workflows: Read and write/);
  assert.deepEqual(permissionLines(requiredPermissions({ hasWorkflows: true })), [
    "Contents: Read and write",
    "Issues: Read and write",
    "Pull requests: Read and write",
    "Metadata: Read-only",
    "Checks: Read-only",
    "Commit statuses: Read-only",
    "Workflows: Read and write",
  ]);
  assert.match(prompt, /Client ID/);
  assert.match(prompt, /apm-flow identity keys --slug <slug> --client-id <client-id>/);
});

test("identity: saveAppKeys swaps keys only after the check passes and never leaves the scratch copy", async (t) => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), "apm-savekeys-"));
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = cfg;
  t.after(() => {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved;
    fs.rmSync(cfg, { recursive: true, force: true });
  });
  const dir = appDir("acme/web");
  const leftovers = () => fs.readdirSync(path.dirname(dir)).filter((n) => n !== path.basename(dir));
  const opts = (check) => ({ clientId: "Iv1.new", key: "NEW", appSlug: "acme-bot", check });
  const pass = async () => ({ app: { slug: "acme-bot" } });

  assert.equal((await saveAppKeys("acme/web", opts(pass))).rejected, null);
  assert.equal(fs.readFileSync(path.join(dir, "app.pem"), "utf8"), "NEW");

  const other = await saveAppKeys("acme/web", { ...opts(async () => ({ app: { slug: "other" } })), key: "OTHER" });
  assert.match(other.rejected, /belong to App other/);
  assert.equal(fs.readFileSync(path.join(dir, "app.pem"), "utf8"), "NEW", "a rejected key keeps the working one");

  await assert.rejects(saveAppKeys("acme/web", opts(async () => { throw new Error("offline"); })), /offline/);
  assert.deepEqual(leftovers(), [], "no scratch or backup directory stays behind");
  assert.equal(fs.readFileSync(path.join(dir, "client-id"), "utf8"), "Iv1.new\n");
});

test("identity: appFacts reports missing keys, a rejected key, not installed and installed", async () => {
  const none = await appFacts("acme/web", { dir: path.join(os.tmpdir(), "apm-none-" + process.pid) });
  assert.equal(none.error, "keys");
  const dir = keysIn(fs.mkdtempSync(path.join(os.tmpdir(), "apm-keys-")));
  assert.equal((await appFacts("acme/web", { dir, fetchImpl: fakeFetch({ "/app": { status: 401 } }) })).error, "keys");
  const out = await appFacts("acme/web", { dir, fetchImpl: fakeFetch({ "/app": APP }) });
  assert.deepEqual([out.installed, out.installUrl], [false, "https://github.com/apps/my-bot/installations/new"]);
  const org = await appFacts("acme/web", { dir, fetchImpl: fakeFetch({ "/app": APP, "/repos/acme/web/installation": { status: 200, body: { id: 7, account: { type: "Organization", login: "acme" }, permissions: { issues: "write" } } } }) });
  assert.equal(org.installation.settings, "https://github.com/organizations/acme/settings/installations/7");
  const down = await appFacts("acme/web", { dir, fetchImpl: async () => { throw new Error("offline"); } });
  assert.deepEqual([down.error, down.detail], ["network", "offline"]);
});

test("doctor: bot identity is recommended, and each App problem has its own check and fix", () => {
  assert.equal(botRecommendation().level, "warn");
  const want = requiredPermissions();
  const byName = (list) => Object.fromEntries(list.map((c) => [c.id, c]));
  const keys = byName(appChecks({ error: "keys", detail: "missing" }, { appSlug: "my-bot", want, keysMode: 0o644 }));
  assert.ok(keys["identity.keys.mode"] && !keys["identity.app"].ok);
  const wrong = byName(appChecks({ app: { slug: "other" }, installed: false, installUrl: "u" }, { appSlug: "my-bot", want }));
  assert.match(wrong["identity.app"].detail, /belong to App other/);
  assert.match(wrong["identity.install"].fix, /u$/);
  const offline = byName(appChecks({ app: { slug: "my-bot" }, installUrl: "u", error: "network", detail: "GET 502" }, { appSlug: "my-bot", want }));
  assert.equal(offline["identity.install"].level, "warn");
  const perms = byName(appChecks({ app: { slug: "my-bot", permissions: want }, installed: true, installation: { permissions: { contents: "write" }, settings: "s" } }, { appSlug: "my-bot", want }));
  assert.ok(perms["identity.install"].ok);
  assert.ok(!perms["identity.permissions"].ok);
  assert.match(perms["identity.permissions"].detail, /issues/);
  const ok = byName(appChecks({ app: { slug: "my-bot", permissions: want }, installed: true, installation: { permissions: want, settings: "s" } }, { appSlug: "my-bot", want }));
  assert.ok(Object.values(ok).every((c) => c.ok));
});

test("cli: identity session and keys write only local, ignored files", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-ident-"));
  const run = (...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: path.join(repo, ".cfg") } });
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/web.git"], { cwd: repo });
  const s = run("identity", "session", "--provider", "claude");
  assert.equal(s.status, 0, s.stderr);
  const settings = JSON.parse(fs.readFileSync(path.join(repo, ".claude", "settings.local.json"), "utf8"));
  assert.equal(settings.env.PATH.split(path.delimiter)[0], WRAPPER_DIR);
  assert.match(fs.readFileSync(path.join(repo, ".gitignore"), "utf8"), /\.claude\/settings\.local\.json/);
  // Re-running after a stale wrapper path strips the old one instead of duplicating it.
  settings.env.PATH = `/old/copy/workflow/identity/bin${path.delimiter}${settings.env.PATH}`;
  fs.writeFileSync(path.join(repo, ".claude", "settings.local.json"), JSON.stringify(settings));
  assert.equal(run("identity", "session", "--provider", "claude").status, 0);
  const cleaned = JSON.parse(fs.readFileSync(path.join(repo, ".claude", "settings.local.json"), "utf8")).env.PATH.split(path.delimiter);
  assert.equal(cleaned[0], WRAPPER_DIR);
  assert.ok(!cleaned.includes("/old/copy/workflow/identity/bin"));
  // --shell / --profile works idempotently for any provider (agy, codex, Paseo) and inserts before `exec`.
  const profile = path.join(repo, ".zprofile");
  fs.writeFileSync(profile, "export FOO=1\nexec zsh\n");
  const sh = run("identity", "session", "--shell", "--profile", profile);
  assert.equal(sh.status, 0, sh.stderr);
  const p1 = fs.readFileSync(profile, "utf8");
  assert.ok(p1.indexOf(WRAPPER_DIR) > 0 && p1.indexOf(WRAPPER_DIR) < p1.indexOf("exec zsh"));
  assert.equal(upsertShellWrapper(profile, WRAPPER_DIR).changed, false);
  const notKey = path.join(repo, "x.pem");
  fs.writeFileSync(notKey, "hello");
  const bad = run("identity", "keys", "--client-id", "Iv1.abc", "--pem", notKey, "--slug", "my-bot");
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /not a private key/);
  assert.ok(!fs.existsSync(path.join(repo, ".cfg", "apm", "app", "acme-web")));
  const noClient = run("identity", "keys", "--slug", "private-bot", "--pem", notKey);
  assert.notEqual(noClient.status, 0);
  assert.match(noClient.stderr, /private Apps.*--client-id/i);
});

test("identity: writePathEnv shares confine's writer: keeps other keys, refuses invalid JSON, confine keeps env.PATH", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-pathenv-"));
  const file = path.join(dir, "local.json");
  fs.writeFileSync(file, JSON.stringify({ permissions: { allow: ["Read"], deny: [] }, other: 1 }));
  assert.equal(writePathEnv(file, WRAPPER_DIR, (m) => assert.fail(m)), true);
  const merged = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(merged.permissions, { allow: ["Read"], deny: [] });
  assert.equal(merged.other, 1);
  assert.equal(merged.env.PATH.split(path.delimiter)[0], WRAPPER_DIR);
  // The other writer keeps env.PATH.
  updateLocalSettings(file, (cur) => ({ ...cur, permissions: { allow: [], deny: ["Bash"] } }));
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(after.env.PATH, merged.env.PATH);
  assert.deepEqual(after.permissions.deny, ["Bash"]);
  // An invalid file is reported and never overwritten.
  fs.writeFileSync(file, "{ not json");
  let failed = null;
  writePathEnv(file, WRAPPER_DIR, (m) => { failed = m; });
  assert.match(failed, /local\.json/);
  assert.equal(fs.readFileSync(file, "utf8"), "{ not json");
  // Valid JSON that is not an object is refused the same way, by both writers.
  for (const text of ["[1,2]", "null", '"x"']) {
    fs.writeFileSync(file, text);
    failed = null;
    writePathEnv(file, WRAPPER_DIR, (m) => { failed = m; });
    assert.match(failed, /not a JSON object/, text);
    assert.throws(() => updateLocalSettings(file, (cur) => cur, "local.json"), /cannot read local\.json: not a JSON object/, text);
    assert.equal(fs.readFileSync(file, "utf8"), text);
  }
});

test("identity: the newest downloaded key of the App is found, others are not", () => {
  const dl = fs.mkdtempSync(path.join(os.tmpdir(), "apm-dl-"));
  assert.equal(findDownloadedKey("my-bot", dl), null);
  const old = path.join(dl, "my-bot.2026-01-01.private-key.pem");
  const recent = path.join(dl, "my-bot.2026-12-04.private-key.pem");
  fs.writeFileSync(old, "x");
  fs.writeFileSync(recent, "x");
  fs.writeFileSync(path.join(dl, "my-bot-two.2026-12-05.private-key.pem"), "x");
  fs.utimesSync(old, new Date(2026, 0, 1), new Date(2026, 0, 1));
  assert.equal(findDownloadedKey("my-bot", dl), recent);
  assert.equal(findDownloadedKey("other", dl), null);
  assert.equal(findDownloadedKey("my-bot", path.join(dl, "missing")), null);
});

test("identity: git's credential helper is recognized when it is gh's", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-git-"));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(repo, "none"), GIT_CONFIG_NOSYSTEM: "1" };
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    assert.equal(gitUsesGh(repo), false);
    spawnSync("git", ["config", "credential.https://github.com.helper", "!/opt/homebrew/bin/gh auth git-credential"], { cwd: repo });
    assert.equal(gitUsesGh(repo), true);
  } finally {
    for (const k of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]) if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

test("identity: the guide's Next line names the first thing left, in order", () => {
  const app = { slug: "my-bot", url: "https://github.com/apps/my-bot" };
  const done = { slug: "acme/web", keys: true, facts: { app, installed: true, installation: { settings: "s" } }, perms: [], config: { identity: "app", appSlug: "my-bot" }, ghFirst: true, gitViaGh: true };
  const next = (over) => nextIdentityStep({ ...done, ...over });
  assert.match(next({ keys: false, facts: null }), /Create GitHub App.*identity keys --slug.*--client-id/);
  assert.match(next({ facts: { error: "keys", detail: "GitHub rejected" } }), /^GitHub rejected.*identity keys --slug my-bot --client-id/);
  assert.match(next({ facts: { error: "network", detail: "offline" } }), /could not be asked \(offline\)/);
  assert.match(next({ facts: { app, installed: false, installUrl: "https://github.com/apps/my-bot/installations/new" } }), /^install the App on acme\/web.*installations\/new$/);
  assert.match(next({ facts: { app, installed: true, error: "http", detail: "HTTP 502" } }), /could not be asked/);
  assert.match(next({ perms: [{ name: "issues", want: "write", have: "read" }] }), /missing permissions/);
  assert.equal(next({ config: { identity: "human" } }), "apm-flow identity keys --slug my-bot");
  assert.equal(next({ ghFirst: false, provider: "codex" }), "apm-flow identity session --shell");
  assert.equal(next({ gitViaGh: false }), "gh auth setup-git");
  assert.match(next({}), /^nothing/);
  for (const helper of ["!/opt/homebrew/bin/gh auth git-credential", "!'/usr/bin/gh' auth git-credential", '!"C:/gh.exe" auth  git-credential']) assert.ok(GH_HELPER_RE.test(helper), helper);
  assert.ok(!GH_HELPER_RE.test("osxkeychain"));
});

test("cli: setup stops with the exact next step, before writing anything", () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-setup-bin-"));
  const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub("claude", 'echo "1.0.0 (Claude Code)"');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-setup-"));
  const run = (...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "setup", ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  stub("gh", 'case "$1" in --version) echo "gh version 2.20.0";; *) exit 1;; esac');
  let r = run();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /STOP gh 2\.20\.0 is too old/);
  stub("gh", 'case "$1" in --version) echo "gh version 2.60.0";; *) exit 1;; esac');
  r = run();
  assert.match(r.stdout, /ok {3}agent CLI: claude/);
  assert.match(r.stdout, /STOP gh is not signed in[\s\S]*gh auth login/);
  stub("gh", 'case "$1" in --version) echo "gh version 2.60.0";; api) echo tester;; *) exit 1;; esac');
  r = run();
  assert.match(r.stdout, /STOP this folder is not a git repository/);
  spawnSync("git", ["init", "-q"], { cwd: repo });
  r = run();
  assert.match(r.stdout, /STOP this repository has no GitHub remote[\s\S]*git remote -v/);
  assert.deepEqual(fs.readdirSync(repo), [".git"]);
  r = run("--provider", "nope-cli");
  assert.match(r.stdout, /agent CLI: nope-cli/);
  r = run("--prune-labels", "--dry-run");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /STOP this repository has no GitHub remote/);
});

test("cli: setup finds Muse on a machine that has no other agent CLI", () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-setup-muse-bin-"));
  const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub("muse", 'echo "Muse Code 1.4.28"');
  stub("gh", 'case "$1" in --version) echo "gh version 2.60.0";; *) exit 1;; esac');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-setup-muse-"));
  // Only the stub bin and the system dirs: no claude, codex or other agent CLI is reachable, as on a muse-only machine.
  const r = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "setup"], { cwd: repo, encoding: "utf8", env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /ok {3}agent CLI: muse$/m);
  assert.match(r.stdout, /STOP gh is not signed in/);
});

test("identity wrapper: passes through in human shells and non-app repos, activates in agent sessions", () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-wrap-bin-"));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-wrap-repo-"));
  fs.writeFileSync(path.join(bin, "gh"), '#!/bin/sh\necho "REAL_GH token=${GH_TOKEN:-none}"\n', { mode: 0o755 });
  const baseEnv = { PATH: `${WRAPPER_DIR}${path.delimiter}${bin}${path.delimiter}${process.env.PATH}`, HOME: repo };
  // 1. Human shell (no agent env vars): passes straight through.
  const human = spawnSync(path.join(WRAPPER_DIR, "gh"), ["--version"], { cwd: repo, encoding: "utf8", env: baseEnv });
  assert.equal(human.status, 0, human.stderr);
  assert.equal(human.stdout.trim(), "REAL_GH token=none");
  // 2. Agent session outside an identity: app repo: passes through transparently.
  const agyNonApp = spawnSync(path.join(WRAPPER_DIR, "gh"), ["--version"], { cwd: repo, encoding: "utf8", env: { ...baseEnv, ANTIGRAVITY_AGENT: "1" } });
  assert.equal(agyNonApp.status, 0, agyNonApp.stderr);
  assert.equal(agyNonApp.stdout.trim(), "REAL_GH token=none");
  // 3. Explicit APM_IDENTITY=human overrides agent session env vars.
  const overrideHuman = spawnSync(path.join(WRAPPER_DIR, "gh"), ["--version"], { cwd: repo, encoding: "utf8", env: { ...baseEnv, ANTIGRAVITY_AGENT: "1", APM_IDENTITY: "human" } });
  assert.equal(overrideHuman.status, 0, overrideHuman.stderr);
  assert.equal(overrideHuman.stdout.trim(), "REAL_GH token=none");
  // A second wrapper copy on PATH (dev clone + global install) must not be mistaken for the real gh: they would exec each other.
  const other = path.join(repo, "other", "workflow", "identity", "bin");
  fs.mkdirSync(other, { recursive: true });
  fs.copyFileSync(path.join(WRAPPER_DIR, "gh"), path.join(other, "gh"));
  fs.chmodSync(path.join(other, "gh"), 0o755);
  const twoCopies = spawnSync(path.join(WRAPPER_DIR, "gh"), ["--version"], { cwd: repo, encoding: "utf8", timeout: 10_000, env: { ...baseEnv, PATH: `${WRAPPER_DIR}${path.delimiter}${other}${path.delimiter}${bin}${path.delimiter}${process.env.PATH}`, ANTIGRAVITY_AGENT: "1" } });
  assert.equal(twoCopies.status, 0, twoCopies.stderr || String(twoCopies.error));
  assert.equal(twoCopies.stdout.trim(), "REAL_GH token=none");
  assert.equal(isAgentSession({}), false);
  assert.equal(isAgentSession({ ANTIGRAVITY_AGENT: "1" }), true);
  assert.equal(isAgentSession({ ANTIGRAVITY_AGENT: "1", APM_IDENTITY: "human" }), false);
  // Authorization ignores APM_IDENTITY=human: an agent can set it itself.
  assert.equal(hasAgentMarkers({ ANTIGRAVITY_AGENT: "1", APM_IDENTITY: "human" }), true);
  assert.equal(hasAgentMarkers({ APM_IDENTITY: "human" }), false);
  assert.equal(hasAgentMarkers({ APM_IDENTITY: "app" }), true, "`apm-flow identity run` sets only this");

  // Paseo config.json env.PATH sync.
  const paseoCfg = path.join(repo, "config.json");
  fs.writeFileSync(paseoCfg, JSON.stringify({ agents: { providers: { antigravity: { env: { PATH: "/old/workflow/identity/bin:/opt/homebrew/bin" } }, claude: {} } } }));
  const upd = updatePaseoConfigWrapper(paseoCfg, WRAPPER_DIR, { providers: ["claude", "codex", "antigravity"], basePath: "/opt/homebrew/bin:/usr/bin" });
  assert.deepEqual(upd.updated.sort(), ["antigravity", "claude", "codex"]);
  const written = JSON.parse(fs.readFileSync(paseoCfg, "utf8")).agents.providers;
  const nextPath = written.antigravity.env.PATH.split(path.delimiter);
  assert.equal(nextPath[0], WRAPPER_DIR);
  assert.ok(!nextPath.includes("/old/workflow/identity/bin"));
  // Providers without env.PATH get the full base PATH (Paseo does not expand $PATH).
  assert.equal(written.claude.env.PATH, [WRAPPER_DIR, "/opt/homebrew/bin", "/usr/bin"].join(path.delimiter));
  assert.equal(written.codex.env.PATH, written.claude.env.PATH);
  assert.deepEqual(updatePaseoConfigWrapper(paseoCfg, WRAPPER_DIR, { providers: ["claude", "codex", "antigravity"], basePath: "/x" }).updated, []);
  // paseo-launch.sh PATH is read with $HOME expanded.
  const launch = path.join(repo, "paseo-launch.sh");
  fs.writeFileSync(launch, '#!/bin/bash\nexport PATH="$HOME/.local/bin:/usr/bin"\nexec paseo daemon run\n');
  assert.equal(paseoLaunchPath(launch, "/Users/me"), "/Users/me/.local/bin:/usr/bin");
});

test("doctor: identity.wrappers distinguishes human shell from agent session", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-doc-wrap-"));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/web-wrappers.git"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  const tpl = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), tpl);
  useLocalProfile(repo, { text: "identity: app\nappSlug: my-bot\n" });
  const baseProbe = {
    run: (c) => ({ ok: true, out: c === "gh" ? "gh version 2.69.0" : "git version 2.40.0" }),
    which: () => "/opt/homebrew/bin/gh",
    exists: () => true,
    read: () => "# Verifier memory\n\n## Invariants\n\n## Always check\n\n## Recurring pitfalls\n\n## Intentional (not bugs)\n",
  };
  // Human shell with configured wrapper locations -> ok with clear explanation.
  const humanConfigured = runDoctor({ cwd: repo, offline: true, probe: { ...baseProbe, isAgentSession: () => false, wrapperLocations: () => [".claude/settings.local.json"] } }).find((r) => r.id === "identity.wrappers");
  assert.equal(humanConfigured.ok, true);
  assert.match(humanConfigured.detail, /human shell uses .*expected.*configured in \.claude\/settings\.local\.json/);
  // Human shell with no wrapper configured anywhere -> FAIL with clear explanation.
  const humanUnconfigured = runDoctor({ cwd: repo, offline: true, probe: { ...baseProbe, isAgentSession: () => false, wrapperLocations: () => [] } }).find((r) => r.id === "identity.wrappers");
  assert.equal(humanUnconfigured.ok, false);
  assert.match(humanUnconfigured.detail, /human shell uses .*expected here.*no agent-session wrapper config found/);
  // Inside an agent session without wrapper on PATH -> FAIL (would write as human login).
  const agentMissing = runDoctor({ cwd: repo, offline: true, probe: { ...baseProbe, isAgentSession: () => true, wrapperLocations: () => [".claude/settings.local.json"] } }).find((r) => r.id === "identity.wrappers");
  assert.equal(agentMissing.ok, false);
  assert.match(agentMissing.detail, /inside an agent session/);
});

// A repository whose example config a newer apm-flow wrote: label group and key this version does not know.
function skewedRepo(identity) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-skew-"));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/web.git"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  fs.writeFileSync(path.join(repo, "settings.yml"), `identity: ${identity}\nappSlug: my-bot\n`);
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), `futureKey: 1\nlabels:\n  - {name: X, group: from-the-future}\n`);
  return repo;
}
const cfgHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "apm-nokeys-"));
const flow = (repo, args, env = {}) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, APM_CONFIG_HOME: repo, XDG_CONFIG_HOME: cfgHome(), ...env } });

test("identity token: minting does not depend on the config passing validation", () => {
  const app = flow(skewedRepo("app"), ["identity", "token", "--optional"], { APM_IDENTITY: "human", APM_IDENTITY_FORCED: "" });
  // It got as far as minting (the keys are missing); it did not stop at the unknown config key or label group.
  assert.equal(app.status, 1);
  assert.match(app.stderr, /could not mint a GitHub App token/);
  assert.doesNotMatch(app.stderr, /invalid/);
  // identity: human in the same skewed config: nothing to mint, quietly.
  const human = flow(skewedRepo("human"), ["identity", "token", "--optional"], { APM_IDENTITY: "human", APM_IDENTITY_FORCED: "" });
  assert.equal(human.status, 0, human.stderr);
  assert.equal(human.stdout, "");
});

test("identity token: APM_IDENTITY=app never returns an empty token", () => {
  const human = flow(skewedRepo("human"), ["identity", "token", "--optional"], { APM_IDENTITY: "app" });
  assert.equal(human.status, 1);
  assert.match(human.stderr, /Refusing to fall back to your own GitHub login/);
  const broken = skewedRepo("app");
  fs.writeFileSync(path.join(broken, ".github", "apm", "config.yml"), "identity: [unclosed\n");
  const r = flow(broken, ["identity", "token", "--optional"], { APM_IDENTITY: "app" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not valid YAML/);
  // Without the promise, an unreadable config warns and does not block gh/git.
  const soft = flow(broken, ["identity", "token", "--optional"], { APM_IDENTITY: "human", APM_IDENTITY_FORCED: "" });
  assert.equal(soft.status, 0);
  assert.equal(soft.stdout, "");
  assert.match(soft.stderr, /warning/);
  fs.writeFileSync(path.join(broken, ".github", "apm", "config.yml"), "{}\n");
  fs.writeFileSync(path.join(broken, "settings.yml"), "identity: App\n");
  assert.match(flow(broken, ["identity", "token", "--optional"], { APM_IDENTITY: "app" }).stderr, /identity must be human or app/);
  const outside = flow(os.tmpdir(), ["identity", "token", "--optional"], { APM_IDENTITY: "app" });
  assert.equal(outside.status, 1);
});

test("identity wrappers: APM_IDENTITY=app fails closed on remote calls, keeps local git and version output working", () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-fc-bin-"));
  fs.writeFileSync(path.join(bin, "gh"), '#!/bin/sh\necho "REAL_GH token=${GH_TOKEN:-none}"\n', { mode: 0o755 });
  const repo = skewedRepo("app");
  const env = { PATH: `${WRAPPER_DIR}${path.delimiter}${bin}${path.delimiter}${process.env.PATH}`, HOME: repo, APM_CONFIG_HOME: repo, XDG_CONFIG_HOME: cfgHome(), APM_IDENTITY: "app" };
  const run = (cmd, args) => spawnSync(path.join(WRAPPER_DIR, cmd), args, { cwd: repo, encoding: "utf8", env, timeout: 20_000 });
  const gh = run("gh", ["api", "user"]);
  assert.equal(gh.status, 1);
  assert.doesNotMatch(gh.stdout, /REAL_GH/);
  assert.match(gh.stderr, /gh not run/);
  assert.match(gh.stderr, /Refusing to fall back to your own GitHub login/);
  assert.match(run("gh", ["--version"]).stdout, /REAL_GH token=none/);
  for (const sub of ["push", "fetch", "pull", "ls-remote"]) {
    const g = run("git", [sub]);
    assert.equal(g.status, 1, sub);
    assert.match(g.stderr, new RegExp(`git ${sub} not run`));
  }
  // -C and -c before the subcommand do not hide it.
  assert.equal(run("git", ["-C", repo, "-c", "x.y=1", "push"]).status, 1);
  // Local commands never mint a token.
  for (const args of [["status", "--short"], ["log", "--oneline"], ["worktree", "list"], ["diff"], ["rev-parse", "--git-dir"]]) {
    const g = run("git", args);
    assert.notEqual(g.status, 127, args.join(" "));
    assert.doesNotMatch(g.stderr, /apm-flow/, args.join(" "));
  }
  assert.equal(run("git", ["rev-parse", "--git-dir"]).status, 0);
});

test("identity wrappers: work through a renamed (symlinked) kit directory and from a linked worktree", () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-link-")));
  const link = path.join(tmp, "renamed-kit");
  fs.symlinkSync(PACKAGE_ROOT, link);
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "gh"), '#!/bin/sh\necho "REAL_GH token=${GH_TOKEN:-none}"\n', { mode: 0o755 });
  const repo = skewedRepo("app");
  fs.writeFileSync(path.join(repo, "f"), "x");
  spawnSync("git", ["add", "."], { cwd: repo });
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: repo });
  const wt = path.join(tmp, "wt");
  assert.equal(spawnSync("git", ["worktree", "add", "-q", "-b", "agent/issue-1", wt], { cwd: repo }).status, 0);
  const wrapper = path.join(link, "workflow", "identity", "bin");
  assert.ok(isWrapperDir(wrapper));
  assert.ok(isWrapperDir("/other/clone/workflow/identity/bin"));
  const r = spawnSync(path.join(wrapper, "gh"), ["api", "user"], { cwd: wt, encoding: "utf8", timeout: 20_000, env: { PATH: `${wrapper}${path.delimiter}${bin}${path.delimiter}${process.env.PATH}`, HOME: repo, APM_CONFIG_HOME: repo, XDG_CONFIG_HOME: cfgHome(), APM_IDENTITY: "app" } });
  // The wrapper found apm-flow through the symlink and ran minting in the linked worktree (which reads its config).
  assert.equal(r.status, 1);
  assert.match(r.stderr, /could not mint a GitHub App token/);
  assert.doesNotMatch(r.stdout, /REAL_GH/);
});

test("identitySettings: reads only identity and appSlug, from the repository config under the active profile", async () => {
  const { identitySettings } = await import("../workflow/lib/config.mjs");
  const repo = skewedRepo("human");
  const env = { ...process.env, APM_CONFIG_HOME: repo };
  assert.deepEqual(identitySettings(repo, env), { identity: "human" });
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), "labels: not-even-a-list\n");
  fs.writeFileSync(path.join(repo, "settings.yml"), "identity: app\n");
  assert.equal(identitySettings(repo, env).identity, "app");
  assert.equal(identitySettings(fs.mkdtempSync(path.join(os.tmpdir(), "apm-empty-")), env), null);
  // The active local profile is the layer above; a v1 .github/apm.yml is not read.
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "apm-idprof-"));
  spawnSync("git", ["init", "-q"], { cwd: other });
  fs.mkdirSync(path.join(other, ".github", "apm"), { recursive: true });
  fs.writeFileSync(path.join(other, ".github", "apm", "config.yml"), "maintainers: [alice]\n");
  fs.writeFileSync(path.join(other, ".github", "apm.yml"), "identity: app\n");
  assert.equal(identitySettings(other, { ...process.env, APM_CONFIG_HOME: other }).identity, "human");
  useLocalProfile(other, { text: "identity: app\nappSlug: bot\n" });
  assert.equal(identitySettings(other).identity, "app");
});

test("resolveGhLogin asks gh as the person: wrapper bypassed, bot tokens dropped, only a real login accepted (#844)", () => {
  const env = humanGhEnv({ GH_TOKEN: "bot", GITHUB_TOKEN: "bot2", APM_IDENTITY: "app", KEEP: "1" });
  assert.deepEqual(env, { APM_IDENTITY: "human", KEEP: "1" });
  const seen = [];
  const exec = (out, status = 0) => (args, opts) => {
    seen.push({ args, env: opts.env });
    return { status, stdout: out };
  };
  const base = { env: { GH_TOKEN: "bot", APM_IDENTITY: "app" } };
  assert.equal(resolveGhLogin({ ...base, exec: exec("Frees0u1\n") }), "Frees0u1");
  assert.deepEqual(seen[0].args, ["api", "user", "--jq", ".login"]);
  assert.equal(seen[0].env.APM_IDENTITY, "human");
  assert.equal(seen[0].env.GH_TOKEN, undefined);
  for (const bad of ["", "app[bot]", "[]", "not a login", "-x"]) assert.equal(resolveGhLogin({ ...base, exec: exec(bad) }), null, JSON.stringify(bad));
  assert.equal(resolveGhLogin({ ...base, exec: exec("alice", 1) }), null, "gh signed out");
  assert.equal(resolveGhLogin({ ...base, exec: () => { throw new Error("no gh"); } }), null);
});

test("isEngineRun and blockedWorker tell an engine run from a person's agent session (#1571)", () => {
  const runs = [{ backend: { agentId: "a1" } }, { backend: null }, {}];
  assert.equal(isEngineRun({ PASEO_AGENT_ID: "a1" }, runs), true);
  assert.equal(isEngineRun({ PASEO_AGENT_ID: "zz" }, runs), false);
  assert.equal(isEngineRun({ CLAUDECODE: "1" }, runs), false);
  assert.equal(isEngineRun({ PASEO_AGENT_ID: "a1" }, []), false);

  let reads = 0;
  const read = () => (reads++, runs);
  assert.equal(blockedWorker({ CLAUDECODE: "1" }, read), false);
  assert.equal(reads, 0, "no state read without PASEO_AGENT_ID");
  assert.equal(blockedWorker({ PASEO_AGENT_ID: "a1" }, read), true);
  assert.equal(blockedWorker({ PASEO_AGENT_ID: "a1", APM_ROLE: "supervisor" }, read), false);
  assert.equal(blockedWorker({ PASEO_AGENT_ID: "a1" }, () => { throw new Error("unreadable"); }), true, "fails closed");
});

test("identity token: the command each gh and git call of an agent runs does not load the doctor module", () => {
  // Each agent gh or git call starts this command in a new process. The doctor module was about half of its start time.
  const src = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "lib", "cli", "identity.mjs"), "utf8");
  assert.deepEqual([...src.matchAll(/lib\("doctor"\)/g)].length, 1, "one load of the doctor module");
  assert.match(src, /async function check\(cli, \{ k \}\) \{\n {2}const doctor = await lib\("doctor"\);/, "and only `identity check` makes it");
});

test("test setup: a fixture's remote git call in an agent session starts no identity token process (#1777)", (t) => {
  assert.equal(process.env.APM_IDENTITY, "human", "test/setup.mjs sets it for every test process and its children");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-fixture-git-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  // The wrapper would start `node … identity token`: this node fails, so a start shows in stderr and the exit code.
  fs.writeFileSync(path.join(bin, "node"), '#!/bin/sh\necho "NODE STARTED" >&2\nexit 9\n', { mode: 0o755 });
  const remote = path.join(dir, "remote.git");
  const init = spawnSync("git", ["init", "--bare", "-q", remote], { encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  // The environment of a fixture's git child: the setup's, with the wrappers first on PATH and agent markers, as in a session.
  const env = { ...process.env, PATH: `${WRAPPER_DIR}${path.delimiter}${bin}${path.delimiter}${process.env.PATH}`, CLAUDECODE: "1", PASEO_AGENT_ID: "a1" };
  const r = spawnSync(path.join(WRAPPER_DIR, "git"), ["ls-remote", remote], { cwd: dir, encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /NODE STARTED/);
});

test("identity wrapper: a good quick token file gives the token with no Node process; an old or damaged one asks apm-flow", (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-quick-bin-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-quick-home-"));
  t.after(() => [bin, home].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const root = "/work/acme web/checkout_1";
  // The real git of this test: it names the checkout and shows the token it was given. Node must not start.
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ "$1" = rev-parse ]; then echo "${root}"; exit 0; fi\necho "REAL_GIT token=\${GH_TOKEN:-none}"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "node"), '#!/bin/sh\necho "NODE STARTED" >&2\nexit 9\n', { mode: 0o755 });
  const env = { PATH: `${WRAPPER_DIR}${path.delimiter}${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`, HOME: home, XDG_CACHE_HOME: path.join(home, "cache"), PASEO_AGENT_ID: "a1" };
  const run = () => spawnSync(path.join(WRAPPER_DIR, "git"), ["ls-remote", "origin"], { cwd: home, encoding: "utf8", env });
  const now = Date.now();
  const file = quickTokenFile(root, env);
  assert.equal(path.basename(file), "-work-acme-web-checkout-1", "the name the wrapper makes with tr");
  assert.equal(writeQuickToken(root, { token: "ghs_quick", expires_at: new Date(now + 3600_000).toISOString() }, now, env), true);
  assert.equal(fs.readFileSync(file, "utf8"), `${Math.floor((now + QUICK_TOKEN_MS) / 1000)}\nghs_quick\n${root}\n`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const quick = run();
  assert.equal(quick.stdout.trim(), "REAL_GIT token=ghs_quick", quick.stderr);
  assert.doesNotMatch(quick.stderr, /NODE STARTED/);
  // Local git commands need no token and read no file.
  assert.equal(spawnSync(path.join(WRAPPER_DIR, "git"), ["status"], { cwd: home, encoding: "utf8", env }).stdout.trim(), "REAL_GIT token=none");
  for (const [text, why] of [[`${Math.floor(now / 1000) - 1}\nghs_old\n`, "past its time"], ["soon\nghs_bad\n", "no time on line 1"], [`${Math.floor(now / 1000) + 600}\n`, "no token"], [`${Math.floor(now / 1000) + 600}\nghs_other\n/work/acme-web/checkout-1\n`, "the file of another checkout with the same name"]]) {
    fs.writeFileSync(file, text);
    const r = run();
    assert.match(r.stderr, /NODE STARTED/, why);
    assert.equal(r.status, 1, "fail closed: apm-flow gave no token, so git does not run");
    assert.doesNotMatch(r.stdout, /REAL_GIT/, why);
  }
  assert.equal(path.basename(quickTokenFile("/work/刘/a", env)), "-work-----a", "one - for each byte, as tr in the C locale");
  // A token near its end is not written: the file is good at most until 5 minutes before the token ends.
  assert.equal(writeQuickToken(root, { token: "t", expires_at: new Date(now + 4 * 60_000).toISOString() }, now, env), false);
  writeQuickToken(root, { token: "t", expires_at: new Date(now + 8 * 60_000).toISOString() }, now, env);
  assert.equal(fs.readFileSync(file, "utf8").split("\n")[0], String(Math.floor((now + 3 * 60_000) / 1000)));
});

// The wrappers find themselves, the kit and the real command with shell builtins only.
const fakeReal = (dir, cmd, label) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, cmd), `#!/bin/sh\necho "${label}"\n`, { mode: 0o755 });
  return dir;
};

test("identity wrappers: find the real command with a PATH of spaces, an empty entry, a trailing slash, a repeated or second wrapper folder and a linked kit (#2339)", () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-wrap-path-")));
  const link = path.join(tmp, "linked kit");
  fs.symlinkSync(PACKAGE_ROOT, link);
  const second = path.join(tmp, "second", "workflow", "identity", "bin");
  const spaced = path.join(tmp, "a dir with spaces");
  const sep = path.delimiter;
  for (const cmd of ["git", "gh"]) {
    fs.mkdirSync(second, { recursive: true });
    fs.copyFileSync(path.join(WRAPPER_DIR, cmd), path.join(second, cmd));
    fs.chmodSync(path.join(second, cmd), 0o755);
    const real = fakeReal(path.join(tmp, `real-${cmd}`), cmd, `REAL_${cmd}`);
    fakeReal(spaced, cmd, `SPACED_${cmd}`);
    const cwdWithCmd = fakeReal(path.join(tmp, `cwd-${cmd}`), cmd, `CWD_${cmd}`);
    const run = (wrapperPath, entries, cwd = tmp) =>
      spawnSync(wrapperPath, ["--version"], { cwd, encoding: "utf8", timeout: 10_000, env: { PATH: entries.join(sep), HOME: tmp, APM_IDENTITY: "human" } });
    const cases = {
      "repeated wrapper folder": [[WRAPPER_DIR, WRAPPER_DIR, real], `REAL_${cmd}`],
      "trailing slashes": [[`${WRAPPER_DIR}//`, `${second}/`, real], `REAL_${cmd}`],
      "second wrapper copy": [[second, WRAPPER_DIR, real], `REAL_${cmd}`],
      "folder with spaces": [[WRAPPER_DIR, spaced, real], `SPACED_${cmd}`],
      "folder with a glob character": [[WRAPPER_DIR, path.join(tmp, "no*such"), real], `REAL_${cmd}`],
    };
    for (const [name, [entries, want]] of Object.entries(cases)) {
      const r = run(path.join(WRAPPER_DIR, cmd), entries);
      assert.equal(r.status, 0, `${cmd}: ${name}: ${r.stderr}`);
      assert.equal(r.stdout.trim(), want, `${cmd}: ${name}`);
    }
    // An empty entry is the current directory.
    const empty = run(path.join(WRAPPER_DIR, cmd), [WRAPPER_DIR, "", real], cwdWithCmd);
    assert.equal(empty.stdout.trim(), `CWD_${cmd}`);
    // The wrapper reached through a link to the kit, and by a relative path.
    const linked = path.join(link, "workflow", "identity", "bin");
    assert.equal(run(path.join(linked, cmd), [linked, real]).stdout.trim(), `REAL_${cmd}`);
    assert.equal(run(path.join("workflow", "identity", "bin", cmd), [WRAPPER_DIR, real], PACKAGE_ROOT).stdout.trim(), `REAL_${cmd}`);
    // Only wrapper folders on PATH: no real command.
    const none = run(path.join(WRAPPER_DIR, cmd), [WRAPPER_DIR, second]);
    assert.equal(none.status, 127);
    assert.match(none.stderr, new RegExp(`apm-flow: ${cmd} not found on PATH`));
  }
});

test("identity wrappers: reach the real command with no external program on PATH, and run no command substitution before the identity check (#2339)", () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-wrap-bare-")));
  const nodeBin = path.join(tmp, "nodebin");
  fs.mkdirSync(nodeBin);
  fs.symlinkSync(process.execPath, path.join(nodeBin, "node"));
  for (const cmd of ["git", "gh"]) {
    const real = fakeReal(path.join(tmp, `real-${cmd}`), cmd, `REAL_${cmd}`);
    // Only the wrapper folder, the fake command and node (the privacy guard of a gh call in an agent session): dirname, tr, grep
    // and paste are not found.
    const env = { PATH: [WRAPPER_DIR, real, nodeBin].join(path.delimiter), HOME: tmp, XDG_CONFIG_HOME: path.join(tmp, "cfg") };
    for (const session of [{ APM_IDENTITY: "human" }, { CLAUDECODE: "1" }]) {
      const r = spawnSync(path.join(WRAPPER_DIR, cmd), cmd === "git" ? ["status"] : ["--version"], { cwd: tmp, encoding: "utf8", timeout: 10_000, env: { ...env, ...session } });
      assert.equal(r.status, 0, `${cmd} ${JSON.stringify(session)}: ${r.stderr}`);
      assert.equal(r.stdout.trim(), `REAL_${cmd}`);
    }
    // No `$(` and no backtick in the code above the identity check.
    const source = fs.readFileSync(path.join(WRAPPER_DIR, cmd), "utf8");
    const head = source.slice(0, source.indexOf('if [ "$APM_IDENTITY"'));
    assert.ok(head.length > 0);
    const code = head.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");
    assert.doesNotMatch(code, /\$\(|`/, `${cmd}: command substitution before the identity check`);
  }
});

test("identity wrappers: an agent call through a wrapper folder linked under another name finds the kit; a trailing slash does not hide the wrapper from itself (#2339)", () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-wrap-binlink-")));
  const link = path.join(tmp, "wrap");
  fs.symlinkSync(WRAPPER_DIR, link);
  const repo = skewedRepo("app");
  const sep = path.delimiter;
  for (const [cmd, args] of [["gh", ["api", "user"]], ["git", ["ls-remote", "origin"]]]) {
    const real = fakeReal(path.join(tmp, `real-${cmd}`), cmd, `REAL_${cmd}`);
    const env = { PATH: [link, real, process.env.PATH].join(sep), HOME: repo, XDG_CONFIG_HOME: cfgHome(), APM_IDENTITY: "app" };
    const r = spawnSync(path.join(link, cmd), args, { cwd: repo, encoding: "utf8", timeout: 20_000, env });
    // Fails closed in the minting step: node found the privacy guard and apm-flow through the physical kit path.
    assert.equal(r.status, 1, `${cmd}: ${r.stderr}`);
    assert.match(r.stderr, /could not mint a GitHub App token|no GitHub App token was minted/, cmd);
    assert.doesNotMatch(r.stdout, /REAL_/);
    // `dir//cmd` in $0: the wrapper skips its own folder, so the first exec goes to the real command.
    const trace = spawnSync("sh", ["-x", `${link}//${cmd}`, "--version"], { cwd: tmp, encoding: "utf8", timeout: 10_000, env: { PATH: [`${link}/`, real, "/usr/bin", "/bin"].join(sep), HOME: tmp, APM_IDENTITY: "human" } });
    assert.equal(trace.status, 0, trace.stderr);
    assert.ok(trace.stderr.includes(`exec ${real}/${cmd} --version`), `${cmd}: ${trace.stderr}`);
  }
});

test("test setup: PATH holds no identity wrapper folder (#2339)", () => {
  const entries = (process.env.PATH ?? "").split(path.delimiter);
  assert.ok(!entries.includes(WRAPPER_DIR));
  assert.ok(!entries.some((e) => isWrapperDir(e)));
});
