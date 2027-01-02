// `config --keys`: one row for each key with its level, layer, file label, key path and change path
// (workflow/spec/config.md, "The key list"). Temporary config homes only: no port, no socket, no network.
import { cli, HOMES, ok, repo } from "./config-v2-cli-helper.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { stateDirOf } from "../workflow/lib/config/paths.mjs";
import { writeRepoBase } from "../workflow/lib/config/repo-base.mjs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { homeOf } from "../shared/config-schema.mjs";
import { configExplain, configGet, configKeyList, configSources } from "../workflow/lib/config/commands.mjs";
import { changePathOf, configKeys, secretNames, secretState } from "../workflow/lib/config/key-levels.mjs";
import { machineProfilesDir, settingsPath } from "../workflow/lib/config/paths.mjs";
import { clearResolvedConfig } from "../workflow/lib/config/resolve.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const REPO_FILE = "maintainers: [alice]\nlabels: []\nsubmit:\n  language: en\n";
const SLUG = "acme/widgets";

function setup({ repoFile = REPO_FILE } = {}) {
  clearResolvedConfig();
  const env = { APM_CONFIG_HOME: tmp("apm-keys-home-"), XDG_STATE_HOME: tmp("apm-keys-state-"), HOME: "/nonexistent" };
  const root = tmp("apm-keys-repo-");
  fs.mkdirSync(path.join(root, ".github", "apm"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm", "config.yml"), repoFile);
  const store = new ConfigStore({ root, slug: SLUG, env });
  const settings = (text) => fs.writeFileSync(settingsPath(env), text);
  const profile = (name, text) => {
    fs.mkdirSync(machineProfilesDir(env), { recursive: true });
    fs.writeFileSync(path.join(machineProfilesDir(env), `${name}.yml`), text);
  };
  return { env, root, store, settings, profile, keys: (opts) => configKeys(store, { env: {}, ...opts }) };
}
const rowOf = (result, key) => result.rows.find((r) => r.key === key);

test("unset repository leaves and trust defaults without a recorded commit", () => {
  const m = setup();
  const result = m.keys();
  assert.equal(result.repoFile, ".github/apm/config.yml");
  for (const key of ["testContainer.image", "testContainer.dockerfile", "testContainer.setup", "testContainer.outputs"]) {
    assert.deepEqual(rowOf(result, key), { key, keyPath: key, value: null, level: "repo", layer: "repo", home: "repo", change: "pr", file: result.repoFile, note: "not set" });
  }
  for (const key of ["verification", "coreContracts.paths", "coreContracts.tests"]) {
    assert.deepEqual(rowOf(result, key).value, []);
    assert.match(rowOf(result, key).note, /not from the default branch/);
  }
  fs.renameSync(path.join(m.root, result.repoFile), path.join(m.root, ".github/apm.example.yml"));
  clearResolvedConfig();
  assert.equal(m.keys().repoFile, ".github/apm.example.yml");
});

test("populated repository maps have child rows and no unset parent", () => {
  const m = setup({ repoFile: REPO_FILE + "docSkills: {en: plain}\nchecks: {lint: npm run lint}\npermissions: {rules: {implementer: []}}\n" });
  const result = m.keys();
  for (const child of ["docSkills.en", "checks.lint", "permissions.rules.implementer"]) {
    assert.ok(rowOf(result, child), child);
    assert.equal(rowOf(result, child.slice(0, child.lastIndexOf("."))), undefined);
  }
});

test("trust keys use the recorded commit even when the checkout differs", () => {
  const m = setup();
  const file = path.join(m.root, ".github/apm/config.yml");
  const git = (...args) => execFileSync("git", ["-c", "user.name=alice", "-c", "user.email=alice@example.org", ...args], { cwd: m.root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  fs.writeFileSync(file, REPO_FILE + "coreContracts: {paths: [base/**], tests: [test/**]}\nverification: [{name: base, paths: [src/**], artifact: proof, command: npm test, browser: true, capture: {command: npm test, sources: [src/**]}}]\n");
  fs.writeFileSync(path.join(m.root, ".github/apm.example.yml"), REPO_FILE);
  git("add", ".");
  git("commit", "-qm", "base");
  const sha = git("rev-parse", "HEAD");
  writeRepoBase(stateDirOf(SLUG, m.env), { branch: "main", sha });
  fs.writeFileSync(file, REPO_FILE + "coreContracts: {paths: [other/**], tests: [other/**]}\nverification: []\n");
  const result = m.keys();
  assert.equal(result.repoFile, `origin/main@${sha.slice(0, 12)}:.github/apm/config.yml`);
  assert.deepEqual(rowOf(result, "coreContracts.paths").value, ["base/**"]);
  assert.deepEqual(rowOf(result, "coreContracts.tests").value, ["test/**"]);
  assert.equal(rowOf(result, "verification").value[0].name, "base");
  assert.deepEqual(rowOf(result, "verification").value[0].capture, { command: "npm test", sources: ["src/**"] });
  assert.match(rowOf(result, "verification").note, /capture gate ignores the base file/);
  assert.equal(rowOf(result, "coreContracts.paths").note, undefined);
  const linked = path.join(m.root, "linked");
  git("worktree", "add", "-q", "--detach", linked, sha);
  const linkedFile = path.join(linked, ".github/apm/config.yml");
  fs.writeFileSync(linkedFile, REPO_FILE);
  const store = new ConfigStore({ root: linked, slug: SLUG, env: m.env });
  const local = configKeys(store);
  assert.equal(local.repoFile, ".github/apm/config.yml");
  for (const key of ["verification", "coreContracts.paths", "coreContracts.tests"]) {
    assert.deepEqual(rowOf(local, key), rowOf(result, key));
    assert.equal(rowOf(local, key).file, result.repoFile);
    assert.equal(rowOf(local, key).level, "repo");
    assert.equal(rowOf(local, key).layer, "repo");
  }
  fs.writeFileSync(file, REPO_FILE);
  git("rm", "-q", ".github/apm.example.yml");
  git("commit", "-qam", "empty base");
  writeRepoBase(stateDirOf(SLUG, m.env), { branch: "main", sha: git("rev-parse", "HEAD") });
  fs.writeFileSync(linkedFile, REPO_FILE + "coreContracts: {paths: [local/**]}\nverification: []\n");
  const defaults = configKeys(store);
  for (const key of ["verification", "coreContracts.paths"]) {
    const row = rowOf(defaults, key);
    assert.deepEqual(row.value, []);
    assert.deepEqual([row.level, row.layer, row.file], ["kit", "kit", "kit"]);
    assert.equal(row.note, undefined);
  }
  for (const secret of [m.root, os.homedir(), os.hostname()]) {
    if (secret.length > 3) assert.equal(JSON.stringify(result).includes(secret), false);
  }
});

test("each level and layer: kit, repo, settings, settings:<repo>, profile and runtime", () => {
  const m = setup();
  m.settings(`report:\n  language: zh-CN\nprofiles:\n  default: top3\nrepos:\n  ${SLUG}:\n    identity: app\n`);
  m.profile("top3", "dispatch:\n  capacity:\n    implementer: 2\n");
  m.store.addRuntime({ kind: "override", key: "dispatch.capacity.planner", value: 3, reason: "demo", by: "alice" });
  const r = m.keys();
  const pick = (key) => {
    const { level, layer, file, change } = rowOf(r, key);
    return { level, layer, file, change };
  };
  // A kit default is changed where its key lives: review.maxReviewers has its home in a profile.
  assert.equal(homeOf("assetBranch"), "repo");
  assert.equal(rowOf(r, "assetBranch").change, "pr");
  assert.equal(homeOf("review.maxReviewers"), "profile");
  assert.deepEqual(pick("review.maxReviewers"), { level: "kit", layer: "kit", file: "kit", change: "board" });
  assert.deepEqual(pick("maintainers"), { level: "repo", layer: "repo", file: ".github/apm/config.yml", change: "pr" });
  assert.deepEqual(pick("report.language"), { level: "machine", layer: "settings", file: "settings.yml", change: "board" });
  assert.deepEqual(pick("identity"), { level: "machine", layer: `settings:${SLUG}`, file: "settings.yml", change: "board" });
  assert.deepEqual(pick("dispatch.capacity.implementer"), { level: "machine", layer: "profile", file: "profiles/top3.yml", change: "board" });
  const over = rowOf(r, "dispatch.capacity.planner");
  assert.equal(over.level, "machine");
  assert.equal(over.layer, "runtime");
  assert.equal(over.file, "runtime.json");
  assert.equal(over.change, "board");
  assert.equal(over.value, 3);
  assert.equal(over.keyPath, m.store.runtime({ kind: "override" })[0].id);
  // The key path is the path inside the file: the section of the repository for a repos entry.
  assert.equal(rowOf(r, "identity").keyPath, `repos.${SLUG}.identity`);
  assert.equal(rowOf(r, "maintainers").keyPath, "maintainers");
  assert.equal(rowOf(r, "identity").value, "app");
  // Every row carries the home of its key, so a page can show where a write goes.
  assert.equal(rowOf(r, "maintainers").home, "repo");
  assert.equal(rowOf(r, "selfReview.skill").home, "repo");
  assert.equal(rowOf(r, "selfReview.skill").value, "ponytail-review");
  assert.equal(rowOf(r, "report.language").home, "settings");
  assert.equal(rowOf(r, "dispatch.capacity.implementer").home, "profile");
  assert.equal(r.profile, "top3");
  assert.equal(changePathOf("not.a.key", "kit"), "none");
  // No report.timeZone in settings.yml: the host zone wins, and the row names no repository file.
  const zone = rowOf(r, "report.timeZone");
  assert.deepEqual([zone.layer, zone.file, zone.level], ["host-zone", "host", "machine"]);
});

test("a missing settings.yml and a repository with no section", () => {
  const m = setup();
  assert.equal(fs.existsSync(settingsPath(m.env)), false);
  const r = m.keys();
  assert.equal(r.errors.length, 0);
  assert.equal(rowOf(r, "maintainers").layer, "repo");
  assert.equal(rowOf(r, "review.maxReviewers").layer, "kit");
  assert.equal(r.profile, null);
  // A settings.yml with a section of another repository only: this repository has no section.
  m.settings("repos:\n  other/repo:\n    identity: app\n");
  clearResolvedConfig();
  const other = m.keys();
  assert.notEqual(rowOf(other, "identity")?.layer, `settings:${SLUG}`);
  assert.equal(rowOf(other, "identity").level, "kit");
});

test("hand-edit keys: a set grant, an absent grant and a node that is not valid", () => {
  const m = setup();
  const base = `repos.${SLUG}.experiments.eva`;
  const absent = m.keys().rows.filter((r) => r.key.startsWith(base));
  assert.deepEqual(absent.map((r) => r.key).sort(), ["enabled", "issueIntake", "replay", "rollout", "strategyTrials"].map((l) => `${base}.${l}`).sort());
  assert.ok(absent.every((r) => r.change === "hand" && r.level === "machine" && r.file === "settings.yml" && r.value === null && r.note === "not set"));

  m.settings(`repos:\n  ${SLUG}:\n    experiments:\n      eva:\n        enabled: true\n        replay: true\n`);
  const before = fs.readFileSync(settingsPath(m.env), "utf8");
  clearResolvedConfig();
  const set = m.keys();
  assert.equal(rowOf(set, `${base}.enabled`).value, true);
  assert.equal(rowOf(set, `${base}.replay`).value, true);
  assert.equal(rowOf(set, `${base}.rollout`).value, null);
  assert.equal(rowOf(set, `${base}.enabled`).change, "hand");
  assert.equal(rowOf(set, `${base}.enabled`).layer, `settings:${SLUG}`);
  // The read writes nothing and creates no experiment storage.
  assert.equal(fs.readFileSync(settingsPath(m.env), "utf8"), before);
  assert.equal(fs.existsSync(path.join(m.env.XDG_STATE_HOME, "apm")), false);

  m.settings(`repos:\n  ${SLUG}:\n    experiments:\n      eva:\n        enabled: maybe\n`);
  clearResolvedConfig();
  const bad = m.keys().rows.filter((r) => r.key.startsWith(base));
  assert.equal(bad.length, 1);
  assert.equal(bad[0].key, base);
  assert.equal(bad[0].change, "hand");
  assert.match(bad[0].note, /^not valid/);
  assert.doesNotMatch(JSON.stringify(bad), new RegExp(m.env.APM_CONFIG_HOME));

  m.settings(`repos:\n  ${SLUG}:\n    experiments:\n      eva: yes\n`);
  clearResolvedConfig();
  assert.equal(m.keys().rows.filter((r) => r.key.startsWith(base))[0].key, base);
});

test("the module does not import the Eva gate or experiment code", () => {
  const source = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "lib", "config", "key-levels.mjs"), "utf8");
  assert.doesNotMatch(source, /^import .*(eva-gate|experiment)/m);
  assert.doesNotMatch(source, /experimentGrant|experimentDir/);
});

test("secrets: a variable name and set or not set, never the value", () => {
  const m = setup();
  const MARKER = "marker-value-4d7f1c9a";
  m.settings("mcp:\n  servers:\n    docs:\n      type: stdio\n      command: docs-server\n      env: [DOCS_TOKEN, DOCS_UNSET]\n    web:\n      type: http\n      url: https://example.test/mcp\n      headers:\n        Authorization: WEB_AUTH\n");
  const r = m.keys({ env: { DOCS_TOKEN: MARKER, WEB_AUTH: "" } });
  const docs = r.rows.filter((x) => x.key.startsWith("mcp.servers.docs.env"));
  assert.deepEqual(docs.map((x) => [x.value, x.secret]), [["DOCS_TOKEN", "set"], ["DOCS_UNSET", "not set"]]);
  const web = r.rows.filter((x) => x.key.startsWith("mcp.servers.web.headers"));
  assert.deepEqual(web.map((x) => [x.value, x.secret]), [["WEB_AUTH", "not set"]]);
  assert.equal(JSON.stringify(r).includes(MARKER), false);
  assert.deepEqual(secretNames("mcp.servers.a.command", "x"), null);
  assert.deepEqual(secretNames("mcp.servers.a.env", ["X"]), ["X"]);
  assert.equal(secretState("NOPE", {}), "not set");
});

test("no row, warning or error holds the config home, the state directory, the checkout or a home path", () => {
  const m = setup();
  // A settings.yml that is not valid YAML puts its own path into an error text of the resolver.
  m.settings("report: [unclosed\n");
  clearResolvedConfig();
  const r = m.keys();
  assert.ok(r.errors.length, "the fixture must produce an error");
  const text = JSON.stringify(r);
  for (const secret of [m.env.APM_CONFIG_HOME, m.env.XDG_STATE_HOME, m.root, os.homedir(), os.hostname()]) {
    if (secret.length > 3) assert.equal(text.includes(secret), false, `leaked ${secret}`);
  }
  // A layer with a valid file gives labels only.
  m.settings("report:\n  language: en\n");
  clearResolvedConfig();
  const files = new Set(m.keys().rows.map((x) => x.file));
  for (const f of files) assert.equal(path.isAbsolute(f), false, f);
});

test("values: an absolute path and the host, user and query of a URL never leave", () => {
  const m = setup();
  m.settings("providers:\n  custom:\n    skillsDir:\n      user: /opt/tester/skills/dir\nmcp:\n  servers:\n    web:\n      type: http\n      url: https://user:pw9@private-host.internal/mcp?token=abc123secret\n");
  const r = m.keys();
  const text = JSON.stringify(r);
  for (const leak of ["/opt/tester", "private-host", "abc123secret", "pw9"]) assert.equal(text.includes(leak), false, `leaked ${leak}`);
  assert.equal(rowOf(r, "providers.custom.skillsDir.user").value, "<path>");
  assert.equal(rowOf(r, "mcp.servers.web.url").value, "https://<host>");
  // A word that starts with a slash is no path.
  assert.equal(rowOf(r, "approveCommand").value, "/approve");
});

test("a literal in a place for a variable name is never shown, looked up or quoted", () => {
  const m = setup();
  const LITERAL = "Bearer literal-value-91ab";
  m.settings(`mcp:\n  servers:\n    web:\n      type: http\n      url: https://example.test/mcp\n      headers:\n        Authorization: ${JSON.stringify(LITERAL)}\n    docs:\n      type: stdio\n      command: docs-server\n      env: [not-a-name-literal-77, DOCS_TOKEN]\n`);
  const looked = [];
  const env = new Proxy({ DOCS_TOKEN: "x" }, { get: (t, k) => (looked.push(k), t[k]) });
  const r = m.keys({ env });
  assert.ok(r.errors.length, "the schema refuses the literals");
  const text = JSON.stringify(r);
  for (const leak of [LITERAL, "literal-value-91ab", "not-a-name-literal-77"]) assert.equal(text.includes(leak), false, `leaked ${leak}`);
  assert.equal(looked.includes(LITERAL) || looked.includes("not-a-name-literal-77"), false);
  const header = rowOf(r, "mcp.servers.web.headers.Authorization");
  assert.deepEqual([header.value, header.secret, header.note], [null, undefined, "not valid: the value is not an environment variable name"]);
  assert.deepEqual(r.rows.filter((x) => x.key.startsWith("mcp.servers.docs.env")).map((x) => [x.value, x.secret]), [[null, undefined], ["DOCS_TOKEN", "set"]]);
});

test("a validation message does not quote an absolute path from a value", () => {
  const m = setup({ repoFile: `${REPO_FILE}worktreeSeeds:\n  - /srv/private-area/seed\n` });
  const r = m.keys();
  assert.ok(r.errors.some((e) => e.includes("worktreeSeeds")), "the fixture must produce an error");
  assert.equal(JSON.stringify(r).includes("/srv/private-area"), false);
});

test("a resolve failure gives a fixed message: the old layout names no file, any other failure no text", () => {
  const m = setup();
  fs.mkdirSync(m.store.profilesDir, { recursive: true });
  fs.writeFileSync(m.store.activeFile, "");
  clearResolvedConfig();
  const legacy = m.keys();
  assert.deepEqual(legacy.rows, []);
  assert.equal(legacy.errors.length, 1);
  assert.match(legacy.errors[0], /old profile layout.*apm-flow migrate/);
  assert.equal(JSON.stringify(legacy).includes(m.env.APM_CONFIG_HOME), false);
  assert.equal(JSON.stringify(legacy).includes(m.root), false);
  // A repository file that is not valid YAML at the recorded place throws inside the resolver.
  const bad = setup({ repoFile: "maintainers: [unclosed\n" });
  clearResolvedConfig();
  const other = bad.keys();
  assert.equal(JSON.stringify(other).includes(bad.root), false);
});

test("config --keys through the command line: --json, plain text and the unchanged --sources", () => {
  const root = repo("widgets");
  const json = JSON.parse(ok(cli(root, "config", "--keys", "--json")));
  assert.ok(Array.isArray(json.rows) && json.rows.length > 20);
  assert.ok(json.rows.every((r) => ["key", "level", "layer", "file", "keyPath", "change"].every((k) => k in r)));
  assert.equal(JSON.stringify(json).includes(HOMES.APM_CONFIG_HOME), false);
  assert.equal(JSON.stringify(json).includes(root), false);
  const text = ok(cli(root, "config", "--keys"));
  assert.match(text, /^maintainers {2}\["alice"\] {2}repo\/repo {2}\.github\/apm\/config\.yml {2}pr$/m);
  const sources = JSON.parse(ok(cli(root, "config", "--sources", "--json")));
  assert.ok(sources.sources.maintainers && !("rows" in sources));
});

test("configKeyList returns the text form and the JSON form", () => {
  const m = setup();
  assert.match(configKeyList(m.store).out, /^maintainers /m);
  assert.equal(configKeyList(m.store, { json: true }).json.rows.length > 0, true);
});

test('maintainers ["@owner"] reads as the owner login in get, --sources, --keys and explain; the file keeps the placeholder', () => {
  const file = "maintainers: [\"@owner\"]\nlabels: []\nsubmit:\n  language: en\n";
  const m = setup({ repoFile: file });
  assert.equal(configGet(m.store, "maintainers").out, "- acme");
  assert.deepEqual(configGet(m.store, "maintainers", { json: true }).json, ["acme"]);
  const row = rowOf(m.keys(), "maintainers");
  assert.deepEqual(row.value, ["acme"]);
  assert.match(row.note, /@owner/);
  assert.deepEqual(configSources(m.store, { json: true }).json.config.maintainers, ["acme"]);
  assert.match(configSources(m.store).out, /^maintainers\s+\["acme"\]/m);
  const e = configExplain(m.store, "maintainers", { json: true }).json;
  assert.deepEqual(e.value, ["acme"]);
  assert.deepEqual(e.chain.at(-1).value, ["@owner"]);
  assert.equal(fs.readFileSync(path.join(m.root, ".github", "apm", "config.yml"), "utf8"), file);
});

test("Settings data includes docPaths with effective value, repo home and PR change method (AC-6)", () => {
  const def = setup();
  const defRow = rowOf(def.keys(), "docPaths");
  assert.deepEqual(defRow.value, ["docs/**", "README*", "CONTRIBUTING*"]);
  assert.equal(defRow.home, "repo");
  assert.equal(defRow.change, "pr");
  assert.equal(defRow.level, "kit");

  const custom = setup({ repoFile: `${REPO_FILE}docPaths:\n  - handbook/**\n` });
  const customRow = rowOf(custom.keys(), "docPaths");
  assert.deepEqual(customRow.value, ["handbook/**"]);
  assert.equal(customRow.home, "repo");
  assert.equal(customRow.change, "pr");
  assert.equal(customRow.level, "repo");
  assert.equal(customRow.file, ".github/apm/config.yml");
});
