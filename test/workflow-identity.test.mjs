import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appChecks, botRecommendation } from "../workflow/lib/doctor.mjs";
import { runAgent } from "../workflow/lib/dispatch.mjs";
import { appFacts, browserPrompt, permissionLines, defaultAppName, missingPermissions, newAppUrl, requiredPermissions, WRAPPER_DIR } from "../workflow/lib/identity.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";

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
  assert.match(prompt, /apm-flow identity keys --client-id/);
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
  const codex = run("identity", "session", "--provider", "codex");
  assert.match(codex.stdout, /PATH=/);
  const notKey = path.join(repo, "x.pem");
  fs.writeFileSync(notKey, "hello");
  const bad = run("identity", "keys", "--client-id", "Iv1.abc", "--pem", notKey, "--slug", "my-bot");
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /not a private key/);
  assert.ok(!fs.existsSync(path.join(repo, ".cfg", "apm", "app", "acme-web")));
});

test("dispatch: with identity: app, agents it starts find the gh wrapper first on PATH", async () => {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "apm-run-")), "log");
  const args = [process.execPath, "-e", "console.log(process.env.PATH.split(require('path').delimiter)[0])"];
  const bot = await runAgent({ name: "node" }, args, os.tmpdir(), log, 10_000, { bot: true });
  assert.equal(bot.output.trim(), WRAPPER_DIR);
  fs.rmSync(log);
  const human = await runAgent({ name: "node" }, args, os.tmpdir(), log, 10_000);
  assert.notEqual(human.output.trim(), WRAPPER_DIR);
});
