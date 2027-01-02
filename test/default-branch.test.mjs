// A repository whose default branch is `develop`: the code uses the branch it knows, and each guess of
// `main` writes one warning. Local git only: no network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { refreshRepoBase, readRepoBase } from "../workflow/lib/config/repo-base.mjs";
import { branchOrGuess, originHead } from "../workflow/lib/default-branch.mjs";
import { compileToolRules, tier0ToolDeny } from "../workflow/lib/providers/tool-rules.mjs";
import { defaultBase } from "../workflow/lib/review.mjs";
import { ciTemplate } from "../workflow/lib/stack.mjs";
import { scan } from "../workflow/lib/status.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=octocat", "-c", "user.email=octocat@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const tmp = (t) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-default-branch-")));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

// A clone of a local bare origin whose default branch is `develop`.
function developClone(t) {
  const origin = tmp(t);
  git(origin, "init", "-q", "--bare", "-b", "develop");
  const root = tmp(t);
  git(root, "init", "-q", "-b", "develop");
  fs.writeFileSync(path.join(root, "a.txt"), "a");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "one");
  git(root, "remote", "add", "origin", origin);
  git(root, "push", "-q", "origin", "develop");
  git(root, "fetch", "-q", "origin");
  git(root, "remote", "set-head", "origin", "develop");
  return root;
}

test("branchOrGuess: a known branch passes, a guess is main and warns once for each place", (t) => {
  const lines = [];
  t.mock.method(process.stderr, "write", (s) => { lines.push(s); return true; });
  assert.equal(branchOrGuess("develop", "test place"), "develop");
  assert.equal(branchOrGuess(null, "test place A"), "main");
  assert.equal(branchOrGuess(null, "test place A"), "main");
  assert.equal(branchOrGuess("", "test place B"), "main");
  assert.deepEqual(lines, ['warning: default branch unknown (test place A); guessed "main"\n', 'warning: default branch unknown (test place B); guessed "main"\n']);
});

test("originHead and defaultBase read develop from a repository whose default branch is develop", (t) => {
  const root = developClone(t);
  assert.equal(originHead(root), "develop");
  assert.equal(defaultBase(root), "origin/develop");
  assert.equal(originHead(tmp(t)), null);
});

test("AC-5: refreshRepoBase uses origin/HEAD when no gh client names the branch", (t) => {
  const root = developClone(t);
  const state = tmp(t);
  const r = refreshRepoBase(root, state, { gh: null });
  assert.equal(r.branch, "develop");
  assert.equal(readRepoBase(state).branch, "develop");
});

test("AC-2: ciTemplate writes the known branch, and main with a guess comment when it is unknown", () => {
  const stacks = [];
  assert.match(ciTemplate(stacks, {}, undefined, "develop"), /branches: \[develop\]/);
  assert.doesNotMatch(ciTemplate(stacks, {}, undefined, "develop"), /main/);
  const guess = ciTemplate(stacks, {});
  assert.match(guess, /branches: \[main\]/);
  assert.match(guess, /# The default branch is unknown here: main is a guess/);
});

test("AC-3: the compiled deny rules for a develop repository deny pushes to develop, main and master", (t) => {
  const root = developClone(t);
  const apm = { allow: [], deny: [], ask: [] };
  const { deny } = compileToolRules({ role: "implementer", caps: [], config: { root }, apm, tier0: tier0ToolDeny([]) });
  for (const b of ["develop", "main", "master"])
    for (const c of [`git push origin ${b}`, `git push origin HEAD:${b}`, `git push origin +${b}`, `git push origin --delete ${b}`])
      assert.ok(deny.includes(`Bash(${c}:*)`), c);
  const plain = compileToolRules({ role: "implementer", caps: [], config: { root: tmp(t) }, apm, tier0: tier0ToolDeny([]) });
  assert.ok(!plain.deny.includes("Bash(git push origin develop:*)"));
});

test("AC-4: scan keeps an outside PR based on develop and drops a PR whose head is develop", () => {
  const config = { maintainers: ["m"], branchPrefix: "agent/issue-", dependsPattern: "Depends on #(\\d+)", labels: [] };
  const pr = (number, head, base) => ({ number, title: "t", author: { login: "someone" }, headRefOid: "a".repeat(40), headRefName: head, baseRefName: base, isCrossRepository: false, isDraft: false, labels: [{ name: "PendingReview" }] });
  const gh = { openIssues: () => [], openPrs: () => [pr(1, "feature", "develop"), pr(2, "develop", "main"), pr(3, "feature", "main")], issueItems: () => [], prItems: () => [], headAt: () => null, defaultBranch: () => "develop" };
  const s = scan(config, gh);
  assert.deepEqual(s.prs.map((p) => p.number), [1]);
});
