import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { EXAMPLE_PATH, loadConfig } from "../workflow/lib/config.mjs";
import { checkAll, explain, resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { checkoutBehindCheck } from "../workflow/lib/doctor.mjs";
import { configStore } from "../workflow/lib/config.mjs";
import { stateDirOf } from "../workflow/lib/config/paths.mjs";
import { writeRepoBase } from "../workflow/lib/config/repo-base.mjs";
import { useLocalProfile } from "./profile-helper.mjs";

const BASE = fs.readFileSync(new URL("../workflow/templates/apm.example.yml", import.meta.url), "utf8").replace("[octocat]", "[alice]");
const withNotify = (v) => BASE.replace("notify: []", `notify: [${v}]`);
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
// A primary checkout on main with origin/main one commit ahead: only origin/main has the `notify` entry.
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
  assert.deepEqual(r.config.notify, ["from-origin"]);
  const chain = explain(r, "notify").chain;
  assert.match(chain.at(-1).file, /^origin\/main@[0-9a-f]{12}:\.github\/apm\.example\.yml$/);
  assert.equal(fs.readFileSync(path.join(root, EXAMPLE_PATH), "utf8").includes("from-origin"), false, "the working tree is untouched");
});

test("repo layer: a ref an agent moves is not trusted; only the recorded commit is", () => {
  const root = behind();
  const tree = path.join(root, ".worktrees", "issue-1");
  git(root, "worktree", "add", "-q", "-b", "agent/issue-1", tree);
  const forged = commit(tree, withNotify("forged"), "widen");
  git(tree, "update-ref", "refs/remotes/origin/main", forged);
  const r = resolveConfig(configStore(root), { includeKit: false, runtime: false });
  assert.deepEqual(r.config.notify, ["from-origin"]);
});

test("repo layer: without a record (or without an origin remote) the working tree is read, with no warning", () => {
  for (const root of [behind({ record: false }), behind({ origin: false })]) {
    const r = resolveConfig(configStore(root), { includeKit: false, runtime: false });
    assert.deepEqual(r.config.notify, []);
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
  assert.deepEqual(r.config.notify, ["from-branch"]);
  assert.equal(explain(r, "notify").chain.at(-1).file, path.join(tree, EXAMPLE_PATH));
});

test("repo layer: loadConfig names the source it used", () => {
  const root = behind();
  const c = loadConfig(root);
  assert.deepEqual(c.notify, ["from-origin"]);
  assert.match(c.files.example, /^origin\/main@[0-9a-f]{12}:\.github\/apm\.example\.yml$/);
});

test("repo layer: config check still validates the working-tree file", () => {
  const root = behind();
  write(root, EXAMPLE_PATH, BASE.replace("notify: []", "notify: 3"));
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
