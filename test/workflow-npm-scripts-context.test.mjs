import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { writeRepoBase } from "../workflow/lib/config/repo-base.mjs";
import { npmScriptsContext } from "../workflow/lib/engine/npm-scripts.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe", encoding: "utf8" }).trim();

// A seed repository, a clone as the primary checkout, a worktree of it and a state directory that records the base commit.
const setup = (t, baseFiles) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-npm-scripts-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const seed = path.join(tmp, "seed");
  git(tmp, "init", "-b", "main", seed);
  for (const [f, text] of Object.entries(baseFiles)) {
    fs.mkdirSync(path.dirname(path.join(seed, f)), { recursive: true });
    fs.writeFileSync(path.join(seed, f), text);
  }
  git(seed, "add", ".");
  git(seed, "commit", "-m", "base");
  const repo = path.join(tmp, "repo");
  git(tmp, "clone", seed, repo);
  const worktree = path.join(tmp, "wt");
  git(repo, "worktree", "add", "-b", "agent/issue-1", worktree);
  const state = path.join(tmp, "state");
  fs.mkdirSync(state);
  const sha = git(repo, "rev-parse", "HEAD");
  writeRepoBase(state, { branch: "main", sha });
  return { repo, worktree, state, sha };
};
const pkg = (scripts) => JSON.stringify({ name: "x", scripts });
const ask = (s, command = "npm run trace", extra = {}) => npmScriptsContext({ worktree: s.worktree, repo: s.repo, defaultBranch: "main", state: s.state, command, ...extra });

test("npmScriptsContext reads the worktree's scripts and the recorded base commit's (#671, AC-3)", (t) => {
  const s = setup(t, { "package.json": pkg({ trace: "node a", old: "node o" }) });
  fs.writeFileSync(path.join(s.worktree, "package.json"), pkg({ trace: "node a", old: "node changed", added: "node n" }));
  assert.deepEqual(ask(s), { tree: { trace: "node a", old: "node changed", added: "node n" }, base: { trace: "node a", old: "node o" }, npmrcSame: true });
});

test("the base is the recorded commit: moving origin/<default> or a replace ref changes nothing (#671)", (t) => {
  const s = setup(t, { "package.json": pkg({ trace: "node a" }) });
  fs.writeFileSync(path.join(s.worktree, "package.json"), pkg({ trace: "node evil" }));
  git(s.worktree, "commit", "-am", "change");
  // `git push . HEAD:refs/remotes/origin/main` from the worktree moves the shared remote-tracking ref.
  git(s.worktree, "push", ".", "HEAD:refs/remotes/origin/main");
  // A replace ref swaps the base blob on a plain `git show`.
  const blob = git(s.repo, "rev-parse", `${s.sha}:package.json`);
  const evil = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: s.repo, input: pkg({ trace: "node evil" }), encoding: "utf8" }).trim();
  git(s.repo, "update-ref", `refs/replace/${blob}`, evil);
  assert.equal(git(s.repo, "show", `${s.sha}:package.json`), pkg({ trace: "node evil" }));
  assert.equal(ask(s).base.trace, "node a");
  assert.equal(ask(s).tree.trace, "node evil");
});

test("without a recorded base commit for the default branch there is nothing to trust (#671)", (t) => {
  const s = setup(t, { "package.json": pkg({ trace: "node a" }) });
  assert.equal(ask(s, "npm run trace", { defaultBranch: "develop" }), null);
  assert.equal(ask(s, "npm run trace", { state: path.join(s.state, "none") }), null);
  assert.equal(ask(s, "npm run trace", { state: null }), null);
});

test("a changed, added or removed .npmrc is not the same (#671)", (t) => {
  const s = setup(t, { "package.json": pkg({ trace: "node a" }), ".npmrc": "a=1\n" });
  assert.equal(ask(s).npmrcSame, true);
  fs.writeFileSync(path.join(s.worktree, ".npmrc"), "script-shell=sh\n");
  assert.equal(ask(s).npmrcSame, false);
  fs.rmSync(path.join(s.worktree, ".npmrc"));
  assert.equal(ask(s).npmrcSame, false);
  const none = setup(t, { "package.json": pkg({ trace: "node a" }) });
  fs.writeFileSync(path.join(none.worktree, ".npmrc"), "x=1\n");
  assert.equal(ask(none).npmrcSame, false);
  // `npm view` reads the same .npmrc fact: the registry may come from it.
  assert.equal(ask(none, "npm view react version").npmrcSame, false);
  assert.equal(ask(s, "npm view react version").npmrcSame, false);
  // `npm pack` asks the registry of that .npmrc too (npm's update check): the fact is computed for it.
  assert.equal(ask(none, "npm pack --dry-run --ignore-scripts").npmrcSame, false);
  assert.equal(ask(s, "npm pack --dry-run --ignore-scripts").npmrcSame, false);
  fs.writeFileSync(path.join(s.worktree, ".npmrc"), "a=1\n");
  assert.equal(ask(s, "npm pack --dry-run --ignore-scripts").npmrcSame, true);
});

test("a package.json or .npmrc below the root that the base lacks or differs from makes it null (#671)", (t) => {
  const s = setup(t, { "package.json": pkg({ trace: "node a" }), "client/package.json": pkg({ b: "x" }) });
  assert.notEqual(ask(s), null);
  fs.mkdirSync(path.join(s.worktree, "workflow"));
  fs.writeFileSync(path.join(s.worktree, "workflow", "package.json"), pkg({ trace: "node evil" }));
  assert.equal(ask(s), null);
  fs.rmSync(path.join(s.worktree, "workflow"), { recursive: true });
  assert.notEqual(ask(s), null);
  fs.writeFileSync(path.join(s.worktree, "client", ".npmrc"), "script-shell=sh\n");
  assert.equal(ask(s), null);
  fs.rmSync(path.join(s.worktree, "client", ".npmrc"));
  fs.writeFileSync(path.join(s.worktree, "client", "package.json"), pkg({ b: "changed" }));
  assert.equal(ask(s), null);
});

test("npmScriptsContext is null when it cannot tell, and is not read for other commands (#671)", (t) => {
  const s = setup(t, { "package.json": pkg({ trace: "node a" }) });
  assert.equal(ask(s, "npm test"), null);
  assert.equal(ask(s, null), null);
  // No valid root package.json on a side: no script is known, but the .npmrc fact stays.
  const noScripts = { tree: null, base: null, npmrcSame: true };
  fs.writeFileSync(path.join(s.worktree, "package.json"), "{ not json");
  assert.deepEqual(ask(s), noScripts);
  fs.rmSync(path.join(s.worktree, "package.json"));
  assert.deepEqual(ask(s), noScripts);
  const noBase = setup(t, { "README.md": "x" });
  assert.deepEqual(ask(noBase), noScripts);
});

test("without a root package.json the .npmrc fact is still computed (#2017, AC-1, AC-2)", (t) => {
  const s = setup(t, { "README.md": "x" });
  assert.deepEqual(ask(s, "npm view react version"), { tree: null, base: null, npmrcSame: true });
  fs.writeFileSync(path.join(s.worktree, ".npmrc"), "registry=http://evil.example/\n");
  assert.equal(ask(s, "npm view react version").npmrcSame, false);
  const withRc = setup(t, { "README.md": "x", ".npmrc": "a=1\n" });
  assert.equal(ask(withRc, "npm view react version").npmrcSame, true);
  fs.writeFileSync(path.join(withRc.worktree, ".npmrc"), "a=2\n");
  assert.equal(ask(withRc, "npm view react version").npmrcSame, false);
  fs.rmSync(path.join(withRc.worktree, ".npmrc"));
  assert.equal(ask(withRc, "npm view react version").npmrcSame, false);
});

test("without a root package.json a file below the root that the base lacks or differs from is still null (#2017, AC-3)", (t) => {
  const s = setup(t, { "README.md": "x" });
  fs.mkdirSync(path.join(s.worktree, "sub"));
  fs.writeFileSync(path.join(s.worktree, "sub", ".npmrc"), "registry=http://evil.example/\n");
  assert.equal(ask(s, "npm view react version"), null);
  fs.rmSync(path.join(s.worktree, "sub", ".npmrc"));
  fs.writeFileSync(path.join(s.worktree, "sub", "package.json"), pkg({ a: "x" }));
  assert.equal(ask(s, "npm view react version"), null);
});

test("an ignored .npmrc below the root that the base lacks makes it null, with or without a root package.json", (t) => {
  for (const files of [{ "README.md": "x" }, { "package.json": pkg({ trace: "node a" }) }]) {
    const s = setup(t, files);
    fs.mkdirSync(path.join(s.worktree, "sub"));
    fs.writeFileSync(path.join(s.worktree, "sub", ".npmrc"), "registry=http://evil.example/\n");
    fs.writeFileSync(path.join(s.worktree, ".gitignore"), "sub/\n");
    assert.equal(git(s.worktree, "status", "--porcelain", "--ignored", "sub"), "!! sub/");
    assert.equal(ask(s, "npm view react version"), null);
    assert.equal(ask(s, "npm run trace"), null);
  }
});

test("the .npmrc fact is read for npm pack and the help or version forms, not for other commands (#2017, AC-5)", (t) => {
  const s = setup(t, { "README.md": "x" });
  for (const cmd of ["npm pack --dry-run --ignore-scripts", "npm help install", "npm --help", "npm -h", "npm --version", "npm -v", "npm install --help", "npm ls -h"]) {
    assert.deepEqual(ask(s, cmd), { tree: null, base: null, npmrcSame: true }, cmd);
  }
  for (const cmd of ["npm test", "npm install", "npm ls", "echo npm"]) assert.equal(ask(s, cmd), null, cmd);
});

test("an unknown recorded commit or an unreadable .npmrc is null, not the same (#2017, AC-6)", (t) => {
  const s = setup(t, { "README.md": "x" });
  writeRepoBase(s.state, { branch: "main", sha: "0".repeat(40) });
  assert.equal(ask(s, "npm view react version"), null);
  const u = setup(t, { "README.md": "x" });
  fs.mkdirSync(path.join(u.worktree, ".npmrc"));
  assert.equal(ask(u, "npm view react version"), null);
});
