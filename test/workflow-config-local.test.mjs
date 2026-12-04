import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { CONFIG_PATH, EXAMPLE_PATH, loadConfig, overlay } from "../workflow/lib/config.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";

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
  const base = { report: { language: "en" }, dispatch: { provider: "claude", maxImplementers: 5 }, notify: ["a"], labels: [{ name: "x" }] };
  assert.deepEqual(overlay(base, { dispatch: { maxImplementers: 2 }, notify: [], report: { language: "zh-CN" } }), {
    report: { language: "zh-CN" },
    dispatch: { provider: "claude", maxImplementers: 2 },
    notify: [],
    labels: [{ name: "x" }],
  });
  assert.deepEqual(overlay(base, {}), base);
  assert.deepEqual(overlay({}, { a: 1 }), { a: 1 });
});

test("config: example alone, example with a personal file, personal from the primary checkout in a worktree", () => {
  const root = repo();
  write(root, EXAMPLE_PATH, example);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "example");
  let c = loadConfig(root);
  assert.equal(c.report.language, "en");
  assert.equal(c.files.personal, null);
  assert.deepEqual(c.maintainers, ["alice"]);

  write(root, CONFIG_PATH, "report: {language: zh-CN}\nproviders:\n  claude:\n    models: {S: sonnet, default: opus}\n");
  c = loadConfig(root);
  assert.equal(c.report.language, "zh-CN");
  assert.deepEqual(c.providers.claude.models, { S: "sonnet", default: "opus" });
  assert.equal(c.labels.length, YAML.parse(example).labels.length, "the example's labels stay");

  const tree = path.join(root, ".worktrees", "issue-1");
  git(root, "worktree", "add", "-q", "-b", "agent/issue-1", tree);
  const t = loadConfig(tree);
  assert.equal(t.report.language, "zh-CN", "a worktree uses the primary checkout's personal file");
  assert.equal(t.files.example, path.join(tree, EXAMPLE_PATH));

  write(root, CONFIG_PATH, "dispatch: {maxImplementers: 0}\n");
  assert.throws(() => loadConfig(root), /\.github\/apm\.example\.yml \+ \.github\/apm\.yml is invalid:\n- dispatch\.maxImplementers/);
});

test("config: a repository from before the split (committed .github/apm.yml, no example) works as before", () => {
  const root = repo();
  write(root, CONFIG_PATH, example);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "legacy");
  assert.deepEqual(loadConfig(root).maintainers, ["alice"]);
  const r = cli(root, "init", "--maintainer", "alice");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /is committed\. Share it as the example with `git mv \.github\/apm\.yml \.github\/apm\.example\.yml`/);
  assert.ok(!fs.existsSync(path.join(root, EXAMPLE_PATH)));
});

test("init: writes the shared example and your own git-ignored file; never replaces yours", () => {
  const root = repo();
  const r = cli(root, "init", "--maintainer", "alice");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /wrote \.github\/apm\.example\.yml \(shared: commit it\)/);
  assert.match(r.stdout, /wrote \.github\/apm\.yml \(yours: git-ignored/);
  assert.match(fs.readFileSync(path.join(root, EXAMPLE_PATH), "utf8"), /^maintainers: \[alice\]/m);
  const ignore = fs.readFileSync(path.join(root, ".gitignore"), "utf8");
  assert.match(ignore, /^\/\.github\/apm\.yml$/m);
  assert.match(ignore, /^\/\.github\/apm\/verifier-memory\.md$/m);
  // git sees the example, not the personal file.
  git(root, "add", "-A");
  const staged = git(root, "diff", "--cached", "--name-only");
  assert.match(staged, /\.github\/apm\.example\.yml/);
  assert.doesNotMatch(staged, /\.github\/apm\.yml\n/);

  write(root, CONFIG_PATH, "report: {language: zh-CN}\n");
  assert.equal(cli(root, "init", "--maintainer", "bob", "--force").status, 0);
  assert.equal(fs.readFileSync(path.join(root, CONFIG_PATH), "utf8"), "report: {language: zh-CN}\n", "--force keeps your file");
  assert.match(fs.readFileSync(path.join(root, EXAMPLE_PATH), "utf8"), /^maintainers: \[bob\]/m);

  const shown = cli(root, "config");
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /^# example: {2}\.github\/apm\.example\.yml\n# personal: \.github\/apm\.yml\n/);
  assert.match(shown.stdout, /language: zh-CN/);
  assert.equal(JSON.parse(cli(root, "config", "--json").stdout).config.report.language, "zh-CN");
});
