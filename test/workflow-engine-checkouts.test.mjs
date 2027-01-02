// Read-only roles run in their own detached checkout (workflow/lib/engine/checkouts.mjs), never in the issue worktree.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readRepoBase } from "../workflow/lib/config/repo-base.mjs";
import { resetGuessWarnings } from "../workflow/lib/default-branch.mjs";
import { checkoutDir, checkoutState, ensureCheckout, pruneCheckouts } from "../workflow/lib/engine/checkouts.mjs";
import { createLauncher } from "../workflow/lib/engine/launcher.mjs";
import { createRun, newRun } from "../workflow/lib/engine/runs.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

// A primary checkout with a local bare origin: main, and a PR head published as refs/pull/30/head. No network.
function repo(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-checkout-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const origin = path.join(tmp, "origin.git");
  const root = path.join(tmp, "root");
  const dir = path.join(tmp, "state");
  fs.mkdirSync(dir);
  git(tmp, "init", "--quiet", "--bare", "-b", "main", origin);
  git(tmp, "clone", "--quiet", origin, root);
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "t");
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  git(root, "add", "a.txt");
  git(root, "commit", "--quiet", "-m", "one");
  git(root, "push", "--quiet", "origin", "main");
  const main = git(root, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(root, "a.txt"), "two\n");
  git(root, "commit", "--quiet", "-am", "two");
  const prHead = git(root, "rev-parse", "HEAD");
  git(root, "push", "--quiet", "origin", `${prHead}:refs/pull/30/head`);
  git(root, "reset", "--quiet", "--hard", main);
  return { root, dir, main, prHead };
}

test("checkout: a PR run is detached at the PR head, a planner at the default branch; a restart reuses it", (t) => {
  const { root, dir, main, prHead } = repo(t);
  const pr = ensureCheckout(root, dir, "v1", { pr: 30, head: prHead });
  assert.equal(pr, checkoutDir(dir, "v1"));
  assert.equal(git(pr, "rev-parse", "HEAD"), prHead);
  assert.equal(git(pr, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD", "detached");
  fs.writeFileSync(path.join(pr, "marker"), "x");
  assert.equal(ensureCheckout(root, dir, "v1", { pr: 30, head: prHead }), pr);
  assert.ok(fs.existsSync(path.join(pr, "marker")), "reused, not rebuilt");
  const plan = ensureCheckout(root, dir, "p1", { branch: "main" });
  assert.equal(git(plan, "rev-parse", "HEAD"), main);
  assert.equal(git(root, "rev-parse", "HEAD"), main, "the primary checkout did not move");
  assert.throws(() => ensureCheckout(root, dir, "v2", { pr: 99 }), /cannot make the detached checkout for v2/);
});

test("checkout: a reviewer, verifier or planner leaves the implementer's worktree untouched and runs in its own checkout", (t) => {
  const { root, dir, main, prHead } = repo(t);
  // The issue's worktree, with the implementer's provider settings.
  const wt = path.join(path.dirname(dir), "issue-12");
  git(root, "worktree", "add", "--quiet", "-b", "agent/issue-12", wt, main);
  fs.mkdirSync(path.join(wt, ".claude"));
  fs.writeFileSync(path.join(wt, ".claude", "settings.local.json"), '{"implementer":true}');
  const before = [fs.readFileSync(path.join(wt, ".claude", "settings.local.json"), "utf8"), git(wt, "rev-parse", "HEAD")];
  const snap = { defaultBranch: "main", issues: [{ number: 12, title: "T" }], prs: [{ number: 30, title: "T", headRefName: "agent/issue-12", headRefOid: prHead }] };
  const l = createLauncher({ branchPrefix: "agent/issue-", root, dispatch: {} }, dir, { branchExists: () => true, snapshot: () => snap });
  for (const job of [{ role: "verifier", issue: 12, pr: 30 }, { role: "reviewer", issue: 12, pr: 30, review: { head: prHead } }, { role: "planner", issue: 12 }]) {
    const built = l.build(job, { job: {} }, { run: `r-${job.role}` });
    assert.equal(built.cwd, checkoutDir(dir, `r-${job.role}`));
    assert.notEqual(built.cwd, wt);
    assert.deepEqual([built.worktree, built.worktreeKey], [null, null]);
    assert.equal(git(built.cwd, "rev-parse", "HEAD"), job.role === "planner" ? main : prHead);
  }
  assert.deepEqual([fs.readFileSync(path.join(wt, ".claude", "settings.local.json"), "utf8"), git(wt, "rev-parse", "HEAD")], before);
});

// Each run gets a checkout; `fields` set its state, backend handle and timing.
function runsWithCheckouts(root, dir, now, specs) {
  for (const [run, fields] of Object.entries(specs)) {
    createRun(dir, { ...newRun({ run, role: "verifier", issue: 12, pr: 30 }, now), ...fields }, now);
    ensureCheckout(root, dir, run, { branch: "main" });
  }
}

test("checkout: pruned once the run is over or no run names it; kept while it can still report or be revived", async (t) => {
  const { root, dir } = repo(t);
  const now = Date.now();
  const handle = { kind: "memory", agentId: "a1" };
  const ended = { ended: new Date(now - 60_000).toISOString() };
  runsWithCheckouts(root, dir, now, {
    running: { state: "running" }, reported: { state: "reported" }, published: { state: "published" },
    recorded: { state: "recorded" }, cancelled: { state: "cancelled" }, lost: { state: "lost" },
    failed: { state: "failed", times: ended }, // no agent: nothing to revive
    revivable: { state: "no_report", backend: handle, times: ended }, // a quota recovery may suspend and resume it here
    stale: { state: "no_report", backend: handle, times: { ended: new Date(now - 25 * 3_600_000).toISOString() } },
    checked: { state: "failed", backend: handle, quotaChecks: 2, times: ended },
  });
  ensureCheckout(root, dir, "orphan", { branch: "main" });
  const engine = { dir, config: { root }, backends: {}, now: () => now };
  const removed = (await pruneCheckouts(engine)).sort();
  assert.deepEqual(removed, ["cancelled", "checked", "failed", "lost", "orphan", "recorded", "stale"]);
  for (const kept of ["running", "reported", "published", "revivable"]) assert.ok(fs.existsSync(checkoutDir(dir, kept)), `${kept} keeps its checkout`);
  for (const gone of removed) assert.ok(!fs.existsSync(checkoutDir(dir, gone)));
  assert.deepEqual(await pruneCheckouts(engine), []);
});

test("checkout: a finished issue run's dirty or moved checkout is not forced away by the prune; clean ones and orphans still go", async (t) => {
  const { root, dir } = repo(t);
  const now = Date.now();
  runsWithCheckouts(root, dir, now, { dirty: { state: "recorded" }, moved: { state: "recorded" }, clean: { state: "recorded" } });
  fs.writeFileSync(path.join(checkoutDir(dir, "dirty"), "x.txt"), "work");
  fs.writeFileSync(path.join(checkoutDir(dir, "moved"), "y.txt"), "y");
  git(checkoutDir(dir, "moved"), "add", "y.txt");
  git(checkoutDir(dir, "moved"), "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "own");
  ensureCheckout(root, dir, "orphan", { branch: "main" });
  fs.writeFileSync(path.join(checkoutDir(dir, "orphan"), "z.txt"), "z");
  const removed = (await pruneCheckouts({ dir, config: { root }, backends: {}, now: () => now })).sort();
  assert.deepEqual(removed, ["clean", "orphan"]);
  assert.ok(fs.existsSync(checkoutDir(dir, "dirty")) && fs.existsSync(checkoutDir(dir, "moved")));
});

test("checkout: the start commit is recorded, survives a disabled or expired reflog, and a checkout without a record counts as moved", (t) => {
  const { root, dir, main } = repo(t);
  const c = ensureCheckout(root, dir, "p1", { branch: "main" });
  fs.rmSync(path.join(git(c, "rev-parse", "--absolute-git-dir"), "logs"), { recursive: true, force: true });
  assert.deepEqual(checkoutState(c), { dirty: false, moved: false });
  fs.writeFileSync(path.join(c, "own.txt"), "x");
  git(c, "add", "own.txt");
  git(c, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "own");
  assert.notEqual(git(c, "rev-parse", "HEAD"), main);
  assert.equal(checkoutState(c).moved, true, "a commit of its own is never the start");
  fs.rmSync(path.join(git(c, "rev-parse", "--absolute-git-dir"), "apm-start"));
  git(c, "reset", "--quiet", "--hard", main);
  assert.equal(checkoutState(c).moved, true, "no record: moved, not an error");
});

test("checkout: removing a run's checkout archives its Paseo workspace unless a run that owns work shares it", async (t) => {
  const { root, dir } = repo(t);
  const now = Date.now();
  const backend = { kind: "paseo", archived: [], archiveWorkspace(id) { this.archived.push(id); } };
  const on = (workspaceId) => ({ backend: { kind: "paseo", agentId: "a", workspaceId } });
  runsWithCheckouts(root, dir, now, {
    done: { state: "recorded", ...on("ws-1") },
    sharedDone: { state: "recorded", ...on("ws-2") },
    sharer: { state: "running", ...on("ws-2") },
  });
  await pruneCheckouts({ dir, config: { root }, backends: { paseo: backend }, now: () => now });
  assert.deepEqual(backend.archived, ["ws-1"]);
});

test("checkout: a run that failed before it recorded a workspace still gets the workspace of its directory archived", async (t) => {
  const { root, dir } = repo(t);
  const now = Date.now();
  const archived = [];
  runsWithCheckouts(root, dir, now, { done: { state: "recorded" } });
  const target = fs.realpathSync.native(checkoutDir(dir, "done"));
  const alias = path.join(path.dirname(dir), "state-alias");
  fs.symlinkSync(dir, alias, "dir");
  const backend = {
    kind: "paseo",
    listWorkspaces: async () => [{ id: "ws-9", directory: target }, { id: "ws-other", directory: "/elsewhere" }],
    archiveWorkspace: async (id) => archived.push(id),
  };
  await pruneCheckouts({ dir: alias, config: { root }, backends: { paseo: backend }, now: () => now });
  assert.deepEqual(archived, ["ws-9"]);
});

test("checkout: every start records the fetched default-branch commit in the state directory, for the config's repo layer", (t) => {
  const { root, dir, main, prHead } = repo(t);
  ensureCheckout(root, dir, "v1", { pr: 30, head: prHead });
  assert.deepEqual(readRepoBase(dir), { branch: "main", sha: main }, "a PR run records the base, not the PR head");
  fs.writeFileSync(path.join(root, "b.txt"), "x\n");
  git(root, "add", "b.txt");
  git(root, "commit", "--quiet", "-m", "next");
  git(root, "push", "--quiet", "origin", "main");
  const next = git(root, "rev-parse", "HEAD");
  ensureCheckout(root, dir, "p1", { branch: "main" });
  assert.equal(readRepoBase(dir).sha, next, "a planner run records it too");
});

test("checkout: stale detached checkout is refreshed to the requested head and updates apm-start; unreachable head throws safely", (t) => {
  const { root, dir, main, prHead } = repo(t);
  // Start with a checkout at `main` (stale relative to `prHead`).
  const target = ensureCheckout(root, dir, "v-stale", { pr: 30, head: main });
  assert.equal(git(target, "rev-parse", "HEAD"), main);
  fs.writeFileSync(path.join(target, "stale-marker"), "old");
  // Requesting the newer `prHead` refreshes the checkout and updates `apm-start`.
  const refreshed = ensureCheckout(root, dir, "v-stale", { pr: 30, head: prHead });
  assert.equal(refreshed, target);
  assert.equal(git(refreshed, "rev-parse", "HEAD"), prHead);
  assert.equal(fs.existsSync(path.join(refreshed, "stale-marker")), false, "stale checkout was replaced");
  assert.deepEqual(checkoutState(refreshed), { dirty: false, moved: false }, "apm-start updated to refreshed head");
  // Requesting an unreachable commit throws instead of falling back to another commit or worktree.
  assert.throws(
    () => ensureCheckout(root, dir, "v-missing", { pr: 30, head: "f".repeat(40) }),
    /cannot make the detached checkout for v-missing/,
  );
  assert.equal(fs.existsSync(checkoutDir(dir, "v-missing")), false);
});


test("checkout: a call with a base and no branch writes no guess warning; with neither it reads origin/HEAD", (t) => {
  const { root, dir, main } = repo(t);
  const lines = [];
  // Earlier cases may have warned already; the once-per-place memory would hide a false warning here.
  resetGuessWarnings();
  t.mock.method(process.stderr, "write", (s) => { lines.push(String(s)); return true; });
  ensureCheckout(root, dir, "w1", { pr: 30, base: "main" });
  assert.deepEqual(lines, []);
  assert.equal(git(ensureCheckout(root, dir, "w0", { branch: "main" }), "rev-parse", "HEAD"), main);
  assert.deepEqual(lines, []);
  git(root, "remote", "set-head", "origin", "main");
  const plan = ensureCheckout(root, dir, "w2", {});
  assert.equal(git(plan, "rev-parse", "HEAD"), main);
  assert.deepEqual(lines, []);
});
