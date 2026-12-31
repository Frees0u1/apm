import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../workflow/lib/config.mjs";
import { checkAll, explain, resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { configGet } from "../workflow/lib/config/commands.mjs";
import { checkoutBehindCheck, runDoctor } from "../workflow/lib/doctor.mjs";
import { configStore } from "../workflow/lib/config.mjs";
import { stateDirOf } from "../workflow/lib/config/paths.mjs";
import { writeRepoBase } from "../workflow/lib/config/repo-base.mjs";
import { REPO_CONFIG_PATH as EXAMPLE_PATH } from "../shared/repo-config.mjs";
import { useLocalProfile } from "./profile-helper.mjs";

const BASE = fs.readFileSync(new URL("../workflow/templates/apm.example.yml", import.meta.url), "utf8").replace("[octocat]", "[alice]");
const withNotify = (v) => BASE.replace("[alice]", `[${v}]`);
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=octocat", "-c", "user.email=octocat@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const commit = (root, text, msg = "c") => {
  write(root, EXAMPLE_PATH, text);
  git(root, "add", "-A");
  git(root, "commit", "-qm", msg);
  return git(root, "rev-parse", "HEAD");
};
// A primary checkout on main with origin/main one commit ahead: only origin/main has the `maintainers` entry.
// The engine's record (repo-base.json) names that commit unless record is false.
const behind = ({ origin = true, record = origin } = {}) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-layer-")));
  git(root, "init", "-q", "-b", "main");
  commit(root, BASE, "old");
  if (origin) {
    git(root, "remote", "add", "origin", `https://github.com/acme/${path.basename(root)}.git`);
    git(root, "checkout", "-q", "-b", "tip");
    const tip = commit(root, withNotify("from-origin"), "new");
    git(root, "update-ref", "refs/remotes/origin/main", tip);
    git(root, "checkout", "-q", "main");
    git(root, "branch", "-q", "-D", "tip");
    if (record) writeRepoBase(stateDirOf(`acme/${path.basename(root)}`), { branch: "main", sha: tip });
  }
  useLocalProfile(root, { text: "report: {language: en}\n" });
  return root;
};

test("repo layer: a primary checkout behind the recorded base reads the config from the recorded commit", () => {
  const root = behind();
  const r = resolveConfig(configStore(root), { includeKit: false, runtime: false });
  assert.deepEqual(r.config.maintainers, ["from-origin"]);
  const chain = explain(r, "maintainers").chain;
  assert.match(chain.at(-1).file, /^origin\/main@[0-9a-f]{12}:\.github\/apm\/config\.yml$/);
  assert.equal(fs.readFileSync(path.join(root, EXAMPLE_PATH), "utf8").includes("from-origin"), false, "the working tree is untouched");
});

test("repo layer: a ref an agent moves is not trusted; only the recorded commit is", () => {
  const root = behind();
  const tree = path.join(root, ".worktrees", "issue-1");
  git(root, "worktree", "add", "-q", "-b", "agent/issue-1", tree);
  const forged = commit(tree, withNotify("forged"), "widen");
  git(tree, "update-ref", "refs/remotes/origin/main", forged);
  const r = resolveConfig(configStore(root), { includeKit: false, runtime: false });
  assert.deepEqual(r.config.maintainers, ["from-origin"]);
});

test("repo layer: without a record (or without an origin remote) the working tree is read, with no warning", () => {
  for (const root of [behind({ record: false }), behind({ origin: false })]) {
    const r = resolveConfig(configStore(root), { includeKit: false, runtime: false });
    assert.deepEqual(r.config.maintainers, ["alice"]);
    assert.deepEqual(r.warnings.filter((w) => /recorded commit/.test(w)), []);
  }
});

test("repo layer: a recorded commit that cannot be read falls back to the working tree with a warning", () => {
  const root = behind();
  writeRepoBase(stateDirOf(configStore(root).slug), { branch: "main", sha: "0".repeat(40) });
  const r = resolveConfig(configStore(root), { includeKit: false, runtime: false });
  assert.deepEqual(r.config.maintainers, ["alice"]);
  assert.ok(r.warnings.some((w) => /recorded commit 000000000000 of main cannot be read/.test(w)), r.warnings.join("\n"));
});

test("repo layer: a linked worktree reads its own file, never origin/main's", () => {
  const root = behind();
  const tree = path.join(root, ".worktrees", "issue-1");
  git(root, "worktree", "add", "-q", "-b", "agent/issue-1", tree);
  write(tree, EXAMPLE_PATH, withNotify("from-branch"));
  const r = resolveConfig(configStore(tree), { includeKit: false, runtime: false });
  assert.deepEqual(r.config.maintainers, ["from-branch"]);
  assert.equal(explain(r, "maintainers").chain.at(-1).file, path.join(tree, EXAMPLE_PATH));
});

test("repo layer: loadConfig names the source it used", () => {
  const root = behind();
  const c = loadConfig(root);
  assert.deepEqual(c.maintainers, ["from-origin"]);
  assert.match(c.files.example, /^origin\/main@[0-9a-f]{12}:\.github\/apm\/config\.yml$/);
});

test("repo layer: config check still validates the working-tree file", () => {
  const root = behind();
  write(root, EXAMPLE_PATH, BASE.replace("maintainers: [alice]", "maintainers: 3"));
  const { errors } = checkAll(configStore(root));
  assert.ok(errors.some((e) => e.startsWith(EXAMPLE_PATH)), errors.join("\n"));
});

const probe = () => ({ run: (cmd, args) => { try { return { ok: true, out: execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() }; } catch { return { ok: false, out: "" }; } } });

test("doctor repo.checkout: warns when the primary checkout is on the default branch and behind", () => {
  const root = behind();
  const c = checkoutBehindCheck(probe(), root);
  assert.equal(c.ok, false);
  assert.equal(c.level, "warn");
  assert.match(c.detail, /1 commit behind origin\/main/);
  assert.match(c.fix, /git merge --ff-only origin\/main/);
});

test("doctor repo.checkout: passes when up to date, on another branch, or without origin", () => {
  const root = behind();
  git(root, "merge", "-q", "--ff-only", "origin/main");
  assert.equal(checkoutBehindCheck(probe(), root).ok, true);
  const other = behind();
  git(other, "checkout", "-q", "-b", "feature");
  assert.equal(checkoutBehindCheck(probe(), other).ok, true);
  const bare = behind({ origin: false });
  assert.equal(checkoutBehindCheck(probe(), bare).ok, true);
});

// A linked worktree whose own config is invalid for the installed code (a PR that changes the shared config), under a
// recorded base that is valid.
const prWorktree = (opts) => {
  const root = behind(opts);
  const tree = path.join(root, ".worktrees", "issue-1");
  git(root, "worktree", "add", "-q", "-b", "agent/issue-1", tree);
  write(tree, EXAMPLE_PATH, BASE.replace("maintainers: [alice]", "maintainers: 3"));
  return tree;
};
const doctorProbe = () => ({ run: (c) => (c === "git" ? { ok: true, out: "git version 2.45.0" } : c === "gh" ? { ok: true, out: "gh version 2.69.0" } : { ok: true, out: "1.0.0" }), which: () => "/usr/local/bin/x", whichAll: () => [], exists: () => false, read: () => null, listWorkflows: () => [] });
const byId = (r, id) => r.find((x) => x.id === id);

test("doctor: a linked worktree whose config is invalid for the installed code passes config from the recorded base, with a config.tree warning", () => {
  const tree = prWorktree();
  const r = runDoctor({ cwd: tree, offline: true, probe: doctorProbe() });
  assert.equal(byId(r, "config").ok, true, byId(r, "config").detail);
  assert.match(byId(r, "config").detail, /valid/);
  const w = byId(r, "config.tree");
  assert.equal(w.ok, false);
  assert.equal(w.level, "warn");
  assert.match(w.detail, /maintainers/);
  assert.match(w.detail, /PR changes the shared config/);
});

test("doctor: labels are compared with the recorded base config in that worktree", () => {
  const tree = prWorktree();
  const names = loadConfig(tree, { fromBase: true }).labels.map((l) => ({ name: l.name, color: l.color, description: l.description }));
  const gh = doctorProbe();
  const probeOnline = { ...gh, run: (c, a) => (c === "gh" && a[0] === "api" ? (/labels/.test(a[1]) ? { ok: true, out: JSON.stringify([names]) } : { ok: true, out: "acme/x\tapp" }) : gh.run(c, a)) };
  const r = runDoctor({ cwd: tree, offline: false, probe: probeOnline });
  assert.equal(byId(r, "config").ok, true);
  assert.equal(byId(r, "labels")?.ok, true, byId(r, "labels")?.detail);
});

test("doctor: without a recorded base, or with an unreadable one, an invalid tree config still fails config", () => {
  const tree = prWorktree({ record: false });
  const r = runDoctor({ cwd: tree, offline: true, probe: doctorProbe() });
  assert.equal(byId(r, "config").ok, false);
  const t2 = prWorktree();
  writeRepoBase(stateDirOf(configStore(t2).slug), { branch: "main", sha: "0".repeat(40) });
  assert.equal(byId(runDoctor({ cwd: t2, offline: true, probe: doctorProbe() }), "config").ok, false);
});

test("doctor: an unreadable recorded commit shows as a config.base warning, and the config line names the working tree", () => {
  const t = prWorktree({ record: false });
  fs.writeFileSync(path.join(t, EXAMPLE_PATH), BASE);
  writeRepoBase(stateDirOf(configStore(t).slug), { branch: "main", sha: "0".repeat(40) });
  const r = runDoctor({ cwd: t, offline: true, probe: doctorProbe() });
  assert.match(byId(r, "config").detail, /working tree/);
  assert.equal(byId(r, "config.base").level, "warn");
});

test("doctor: a recorded commit without the config file never counts the tree's file as the source", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-layer-")));
  git(root, "init", "-q", "-b", "main");
  write(root, "README.md", "x");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  git(root, "remote", "add", "origin", `https://github.com/acme/${path.basename(root)}.git`);
  writeRepoBase(stateDirOf(`acme/${path.basename(root)}`), { branch: "main", sha: git(root, "rev-parse", "HEAD") });
  useLocalProfile(root, { text: "report: {language: en}\n" });
  const tree = path.join(root, ".worktrees", "issue-1");
  git(root, "worktree", "add", "-q", "-b", "agent/issue-1", tree);
  write(tree, EXAMPLE_PATH, BASE);
  // The base has no repo layer, so the config is invalid; the tree's valid file does not rescue it.
  assert.throws(() => loadConfig(tree, { fromBase: true }), /maintainers/);
  assert.equal(byId(runDoctor({ cwd: tree, offline: true, probe: doctorProbe() }), "config").ok, false);
});

test("repo layer: a replace ref cannot swap the recorded commit's file", () => {
  const root = behind();
  const tip = git(root, "rev-parse", "refs/remotes/origin/main");
  const tree = path.join(root, ".worktrees", "issue-1");
  git(root, "worktree", "add", "-q", "-b", "agent/issue-1", tree);
  const forged = commit(tree, withNotify("forged"), "widen");
  git(tree, "replace", tip, forged);
  const r = resolveConfig(configStore(root), { includeKit: false, runtime: false });
  assert.deepEqual(r.config.maintainers, ["from-origin"]);
});

test("loadConfig without fromBase still reads the working tree in a linked worktree", () => {
  const tree = prWorktree();
  assert.throws(() => loadConfig(tree), /maintainers/);
});

test("config get guidance: reads the recorded base in a linked worktree, and an invalid value reads as empty", () => {
  const get = (root) => configGet(configStore(root), "guidance").out;
  // The branch sets its own guidance: the recorded base has none, so the value stays empty.
  const tree = prWorktree();
  write(tree, EXAMPLE_PATH, `${BASE}guidance: "Branch rule."\n`);
  assert.equal(get(tree), "");
  // A primary checkout with no record reads its own file: a valid value is printed, a bad one is not.
  const root = behind({ origin: false });
  write(root, EXAMPLE_PATH, `${BASE}guidance: "Keep it small."\n`);
  assert.equal(get(root), "Keep it small.");
  write(root, EXAMPLE_PATH, `${BASE}guidance: "a\\u001bb"\n`);
  assert.equal(get(root), "");
  write(root, EXAMPLE_PATH, `${BASE}guidance: "${"x".repeat(4001)}"\n`);
  assert.equal(get(root), "");
});
