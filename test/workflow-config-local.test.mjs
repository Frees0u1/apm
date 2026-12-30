import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { REPO_CONFIG_PATH } from "../shared/repo-config.mjs";
import { CONFIG_PATH, EXAMPLE_PATH, loadConfig, overlay } from "../workflow/lib/config.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { useLocalProfile } from "./profile-helper.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=octocat", "-c", "user.email=octocat@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const cli = (cwd, ...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd, encoding: "utf8" });
const example = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");
const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const repo = () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-cfg-")));
  git(root, "init", "-q");
  return root;
};

test("config: the personal file merges mappings key by key and replaces lists and values", () => {
  const base = { report: { language: "en" }, dispatch: { provider: "claude", maxOpenIssues: 5 }, notify: ["a"], labels: [{ name: "x" }] };
  assert.deepEqual(overlay(base, { dispatch: { maxOpenIssues: 2 }, notify: [], report: { language: "zh-CN" } }), {
    report: { language: "zh-CN" },
    dispatch: { provider: "claude", maxOpenIssues: 2 },
    notify: [],
    labels: [{ name: "x" }],
  });
  assert.deepEqual(overlay(base, {}), base);
  assert.deepEqual(overlay({}, { a: 1 }), { a: 1 });
});

test("config: the repository config with the active local profile; a worktree shares the profile; .github/apm.yml is never read", () => {
  const root = repo();
  fs.rmSync(path.join(process.env.APM_CONFIG_HOME, "profiles"), { recursive: true, force: true });
  fs.rmSync(path.join(process.env.APM_CONFIG_HOME, "settings.yml"), { force: true });
  git(root, "remote", "add", "origin", `https://github.com/acme/${path.basename(root)}.git`);
  write(root, REPO_CONFIG_PATH, example);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "example");
  assert.throws(() => loadConfig(root), /no active local profile for this repository: run apm-flow migrate/);
  write(root, CONFIG_PATH, "report: {language: zh-CN}\n");
  assert.throws(() => loadConfig(root), /apm-flow migrate/, "the v1 file is no fallback");
  const store = useLocalProfile(root, { text: "report: {language: zh-CN}\nproviders:\n  claude:\n    models: {S: sonnet, default: opus}\n" });
  let c = loadConfig(root);
  assert.equal(c.report.language, "zh-CN");
  assert.deepEqual(c.providers.claude.models, { S: "sonnet", default: "opus" });
  assert.equal(c.labels.length, YAML.parse(example).labels.length, "the example's labels stay");
  assert.deepEqual(c.maintainers, ["alice"]);
  assert.equal(c.files.profile, store.machineProfileFile("default"));

  const tree = path.join(root, ".worktrees", "issue-1");
  git(root, "worktree", "add", "-q", "-b", "agent/issue-1", tree);
  const t = loadConfig(tree);
  assert.equal(t.report.language, "zh-CN", "a worktree uses the same local profile");
  assert.equal(t.files.example, path.join(tree, REPO_CONFIG_PATH));

  fs.writeFileSync(store.machineProfileFile("default"), "dispatch: {capacity: {implementer: -1}}\n");
  assert.throws(() => loadConfig(root), /\.github\/apm\/config\.yml \+ settings\.yml \+ profile default is invalid:\n- profile default: dispatch\.capacity\.implementer: at least 0/);
  fs.writeFileSync(store.machineProfileFile("default"), "dispatch: {capacity: {implementer: 0}}\n");
  assert.equal(loadConfig(root).dispatch.capacity.implementer, 0, "0 is valid for the schema and for the load alike");
  fs.writeFileSync(store.machineProfileFile("default"), "dispatch: {maxImplementers: 2}\n");
  const old = loadConfig(root);
  assert.equal(old.dispatch.capacity.implementer, 2, "the old key's value applies");
  assert.ok(old.v2.warnings.some((w) => /^profile default: dispatch\.maxImplementers: renamed to dispatch\.capacity\.implementer; .*apm-flow migrate/.test(w)));
});

test("init: writes the shared config and the machine files of the new layout; never replaces them", () => {
  fs.rmSync(path.join(process.env.APM_CONFIG_HOME, "profiles"), { recursive: true, force: true });
  fs.rmSync(path.join(process.env.APM_CONFIG_HOME, "settings.yml"), { force: true });
  const root = repo();
  const r = cli(root, "init", "--maintainer", "alice");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /wrote \.github\/apm\/config\.yml \(shared: commit it\)/);
  assert.match(r.stdout, /machine profile default \(.*\)/);
  assert.ok(!fs.existsSync(path.join(root, CONFIG_PATH)), "no .github/apm.yml");
  assert.ok(!fs.existsSync(path.join(root, EXAMPLE_PATH)), "no second repository file");
  assert.match(fs.readFileSync(path.join(root, ".github", "apm", "config.yml"), "utf8"), /^maintainers: \[alice\]/m);
  assert.match(fs.readFileSync(path.join(root, ".gitignore"), "utf8"), /^\/\.github\/apm\/verifier-memory\.md$/m);
  assert.match(fs.readFileSync(path.join(root, ".gitignore"), "utf8"), /^\/\.apm\/$/m, "the worker outbox is never committed");

  assert.equal(cli(root, "settings", "set", "report.language", "zh-CN").status, 0);
  const again = cli(root, "init", "--maintainer", "bob", "--force");
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /wrote machine profile default|wrote .*settings\.yml/, "--force keeps your machine files");
  assert.match(fs.readFileSync(path.join(root, ".github", "apm", "config.yml"), "utf8"), /^maintainers: \[bob\]/m);

  const shown = cli(root, "config");
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /^# example: {2}\.github\/apm\/config\.yml\n/);
  assert.match(shown.stdout, /language: zh-CN/);
  assert.equal(JSON.parse(cli(root, "config", "--json").stdout).config.report.language, "zh-CN");
});

test("init: with a v1 .github/apm.yml it points to apm-flow migrate instead of creating a profile", () => {
  const root = repo();
  write(root, CONFIG_PATH, "report: {language: zh-CN}\n");
  // A config home of its own: a selection that an earlier test made would already give this repository a profile.
  const env = { ...process.env, APM_CONFIG_HOME: fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-cfg-home-"))) };
  const fresh = (...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: root, encoding: "utf8", env });
  const r = fresh("init", "--maintainer", "alice");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Run apm-flow migrate before setup/);
  assert.match(r.stdout, /Next: apm-flow migrate/);
  assert.ok(!fs.existsSync(path.join(env.APM_CONFIG_HOME, "settings.yml")), "no machine file before the import");
  assert.match(fresh("migrate").stdout, /would write local profile default from \.github\/apm\.yml/);
});
