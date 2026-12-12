import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { npmScriptsContext } from "../workflow/lib/engine/permissions.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });

// A bare "origin", a clone as the primary checkout (refs/remotes/origin/main) and a worktree of it.
const setup = (t, baseFiles) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-npm-scripts-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const seed = path.join(tmp, "seed");
  git(tmp, "init", "-b", "main", seed);
  for (const [f, text] of Object.entries(baseFiles)) fs.writeFileSync(path.join(seed, f), text);
  git(seed, "add", ".");
  git(seed, "commit", "-m", "base");
  const repo = path.join(tmp, "repo");
  git(tmp, "clone", seed, repo);
  const worktree = path.join(tmp, "wt");
  git(repo, "worktree", "add", "-b", "agent/issue-1", worktree);
  return { repo, worktree };
};
const pkg = (scripts) => JSON.stringify({ name: "x", scripts });
const ask = (s, command = "npm run trace") => npmScriptsContext({ worktree: s.worktree, repo: s.repo, defaultBranch: "main", command });

test("npmScriptsContext reads the worktree's scripts and origin/<default>'s (#671, AC-3)", (t) => {
  const s = setup(t, { "package.json": pkg({ trace: "node a", old: "node o" }) });
  fs.writeFileSync(path.join(s.worktree, "package.json"), pkg({ trace: "node a", old: "node changed", added: "node n" }));
  assert.deepEqual(ask(s), { tree: { trace: "node a", old: "node changed", added: "node n" }, base: { trace: "node a", old: "node o" }, npmrcSame: true });
});

test("the default branch side comes from the ref, not from a file the branch could edit (#671)", (t) => {
  const s = setup(t, { "package.json": pkg({ trace: "node a" }) });
  fs.writeFileSync(path.join(s.worktree, "package.json"), pkg({ trace: "node evil" }));
  git(s.worktree, "commit", "-am", "change");
  assert.equal(ask(s).base.trace, "node a");
  assert.equal(ask(s).tree.trace, "node evil");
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
});

test("npmScriptsContext is null when it cannot tell, and is not read for other commands (#671)", (t) => {
  const s = setup(t, { "package.json": pkg({ trace: "node a" }) });
  assert.equal(ask(s, "npm test"), null);
  assert.equal(ask(s, null), null);
  assert.equal(npmScriptsContext({ worktree: s.worktree, repo: s.repo, defaultBranch: "nope", command: "npm run trace" }), null);
  assert.equal(npmScriptsContext({ worktree: s.worktree, repo: s.repo, defaultBranch: null, command: "npm run trace" }), null);
  fs.writeFileSync(path.join(s.worktree, "package.json"), "{ not json");
  assert.equal(ask(s), null);
  fs.rmSync(path.join(s.worktree, "package.json"));
  assert.equal(ask(s), null);
  const noBase = setup(t, { "README.md": "x" });
  assert.equal(ask(noBase), null);
});
