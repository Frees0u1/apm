import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ensureIgnored, isTracked, memoryFile } from "../workflow/lib/config.mjs";
import { TEMPLATE as MEMORY_TEMPLATE } from "../workflow/lib/memory.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { useLocalProfile } from "./profile-helper.mjs";
import { cliIn } from "./workflow-cli-helper.mjs";

const REL = path.join(".github", "apm", "verifier-memory.md");
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=octocat", "-c", "user.email=octocat@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const cli = (cwd, ...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd, encoding: "utf8" });

// A primary checkout with a configured, committed repository, and a linked worktree the way agents get one.
function repoWithWorktree() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-mem-")));
  git(root, "init", "-q");
  fs.mkdirSync(path.join(root, ".github", "apm"), { recursive: true });
  const template = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
  fs.writeFileSync(path.join(root, ".github", "apm", "config.yml"), template.replace("[octocat]", "[alice]"));
  // A remote: every clone and worktree of the repository shares one local profile, keyed by owner/repo.
  git(root, "remote", "add", "origin", `https://github.com/acme/${path.basename(root)}.git`);
  useLocalProfile(root);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  const tree = path.join(root, ".worktrees", "issue-1");
  git(root, "worktree", "add", "-q", "-b", "agent/issue-1", tree);
  return { root, tree };
}

test("memory: .gitignore gets the file once, without touching other lines", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-ign-"));
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/");
  assert.equal(ensureIgnored(dir, REL), true);
  assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), "node_modules/\n/.github/apm/verifier-memory.md\n");
  assert.equal(ensureIgnored(dir, REL), false);
  fs.writeFileSync(path.join(dir, ".gitignore"), ".github/apm/verifier-memory.md\n");
  assert.equal(ensureIgnored(dir, REL), false, "an unanchored line counts too");
});

test("memory: a git-ignored file in the primary checkout is what a worktree reads and writes", () => {
  const { root, tree } = repoWithWorktree();
  ensureIgnored(root, REL);
  fs.mkdirSync(path.dirname(path.join(root, REL)), { recursive: true });
  fs.writeFileSync(path.join(root, REL), MEMORY_TEMPLATE);
  assert.equal(isTracked(root, REL), false);
  assert.equal(memoryFile(tree, REL), path.join(root, REL));
  assert.equal(memoryFile(root, REL), path.join(root, REL));

  assert.equal(cli(tree, "memory", "path").stdout.trim(), path.join(root, REL));
  const add = cli(tree, "memory", "add", "--section", "pitfalls", "--", "- 2026-12-04: a lesson (PR #3)");
  assert.equal(add.status, 0, add.stderr);
  const repeat = cli(tree, "memory", "add", "--section", "checks", "Other (PR #4, same rule as #3)");
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.match(repeat.stdout, /repeats line \d+; added PR #4 to it/);
  assert.match(fs.readFileSync(path.join(root, REL), "utf8"), /a lesson \(PR #3, PR #4\)/);
  assert.match(fs.readFileSync(path.join(root, REL), "utf8"), /a lesson/);
  assert.ok(!fs.existsSync(path.join(tree, REL)), "nothing written in the worktree");
  assert.equal(cli(tree, "memory", "check").status, 0);
});

test("memory prune only applies approved actions", () => {
  const { root, tree } = repoWithWorktree();
  ensureIgnored(root, REL);
  const file = path.join(root, REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = MEMORY_TEMPLATE + "- 2020-01-01: first\n- 2020-01-01: second\n";
  fs.writeFileSync(file, text);
  const run = (...args) => cli(tree, "memory", "prune", ...args);
  assert.match(run().stdout, /Projected:/);
  assert.notEqual(run("--out", file).status, 0);
  assert.notEqual(run("--out", "p", "--apply", "p").status, 0);
  assert.equal(fs.readFileSync(file, "utf8"), text);
  const saved = run("--out", "p");
  assert.equal(saved.status, 0, saved.stderr);
  const proposal = path.join(tree, "p");
  const data = JSON.parse(fs.readFileSync(proposal));
  data.actions.pop();
  fs.writeFileSync(proposal, JSON.stringify(data));
  assert.match(run("--apply", "p").stdout, /ok/);
  const next = fs.readFileSync(file, "utf8");
  assert.match(next, /second/);
  assert.doesNotMatch(next, /first/);
  assert.notEqual(run("--apply", "p").status, 0);
  assert.equal(fs.readFileSync(file, "utf8"), next);
});

test("memory: a tracked file is read from the checkout itself", () => {
  const { root, tree } = repoWithWorktree();
  fs.mkdirSync(path.join(tree, ".github", "apm"), { recursive: true });
  fs.writeFileSync(path.join(tree, REL), MEMORY_TEMPLATE);
  git(tree, "add", REL);
  git(tree, "commit", "-qm", "memory");
  assert.equal(isTracked(tree, REL), true);
  assert.equal(memoryFile(tree, REL), path.join(tree, REL));
  assert.equal(cli(tree, "memory", "path").stdout.trim(), REL);
  const collect = cliIn(tree, "memory", "collect", "--pr", "1");
  assert.equal(collect.status, 0, collect.stderr);
  assert.match(collect.stdout, /added 0, merged 0/);
  assert.doesNotMatch(collect.stdout, /land it in a PR/);
  assert.ok(root);
});

test("init: new memory is git-ignored; an already tracked one is left tracked", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-init-"));
  git(root, "init", "-q");
  const r = cli(root, "init", "--maintainer", "alice");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /added \.github\/apm\/verifier-memory\.md to \.gitignore/);
  assert.match(fs.readFileSync(path.join(root, ".gitignore"), "utf8"), /^\/\.github\/apm\/verifier-memory\.md$/m);
  assert.doesNotMatch(cli(root, "init").stdout, /to \.gitignore/, "idempotent");

  const tracked = fs.mkdtempSync(path.join(os.tmpdir(), "apm-init-"));
  git(tracked, "init", "-q");
  fs.mkdirSync(path.join(tracked, ".github", "apm"), { recursive: true });
  fs.writeFileSync(path.join(tracked, REL), MEMORY_TEMPLATE);
  git(tracked, "add", "-A");
  git(tracked, "commit", "-qm", "memory");
  assert.doesNotMatch(cli(tracked, "init", "--maintainer", "alice").stdout, /verifier-memory\.md to \.gitignore/);
  const ignore = path.join(tracked, ".gitignore");
  assert.doesNotMatch(fs.existsSync(ignore) ? fs.readFileSync(ignore, "utf8") : "", /verifier-memory/);
});
