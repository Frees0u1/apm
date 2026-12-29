// The merge pass of the cleanup (merge.mjs): agents, workspaces, projects, worktrees, branches and checkouts of a merged issue.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { checkoutDir, ensureCheckout } from "../workflow/lib/engine/checkouts.mjs";
import { cleanClosedIssues } from "../workflow/lib/engine/cleanup.mjs";
import { archiveAgents, mergePr } from "../workflow/lib/engine/merge.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { allSignals } from "../workflow/lib/engine/signals.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { NOW, PREFIX, git, listed, world } from "./engine-cleanup-helper.mjs";

// A gh layer for the engine's merge: it records nothing, GitHub says the PR is merged.
const mergeGh = () => ({
  gh: () => "",
  json: (...args) => (args[0] === "api" ? { state: "open", body: "" } : null),
  comment: () => {},
  setState: () => {},
  issueItems: () => [],
});

test("merge cleanup keeps the clean worktree and pushed branch of a Manual issue", async (t) => {
  const w = world(t);
  const branch = `${PREFIX}21`;
  const wt = w.tree(21);
  const head = git(wt, "rev-parse", "HEAD").trim();
  const gh = mergeGh();
  gh.json = () => ({ state: "closed", labels: [{ name: "Manual" }] });
  w.engine.gh = null;
  w.engine.mergedFacts = () => ({ merged: true, sha: "c".repeat(40), base: "main", files: [] });
  await mergePr(w.engine, { number: 210, headRefName: branch, headRefOid: head, baseRefName: "main", isCrossRepository: false }, { gh });
  assert.ok(fs.existsSync(wt));
  assert.equal(git(w.root, "rev-parse", branch).trim(), head);
});

test("the merge pass cleans the issue in the same pass: agents, workspaces, worktree, local branch, one event", async (t) => {
  const w = world(t);
  const wt = w.tree(21);
  fs.writeFileSync(path.join(wt, "f.txt"), "f");
  git(wt, "add", ".");
  git(wt, "commit", "-q", "-m", "work");
  git(wt, "push", "-q", "origin", `${PREFIX}21`);
  const head = git(wt, "rev-parse", "HEAD").trim();
  // The squash merge deletes the remote branch: only the merged head makes the commit safe.
  git(wt, "push", "-q", "origin", "--delete", `${PREFIX}21`);
  git(w.root, "fetch", "-q", "--prune");
  w.run(21, "implementer", { agentId: "i21", workspaceId: "ws-21" });
  w.run(21, "verifier", { agentId: "v21", workspaceId: "ws-v21", archivedAt: "2026-12-12T09:00:00Z" });
  w.engine.gh = null;
  w.engine.mergedFacts = () => ({ merged: true, sha: "c".repeat(40), base: "main", files: [] });
  await mergePr(w.engine, { number: 210, headRefName: `${PREFIX}21`, headRefOid: head, baseRefName: "main", isCrossRepository: false }, { gh: mergeGh() });
  assert.equal(fs.existsSync(wt), false);
  assert.doesNotMatch(git(w.root, "branch", "--list", `${PREFIX}21`), /issue-21/);
  assert.deepEqual(w.archived, ["i21"]);
  assert.deepEqual([...new Set(w.spaces)].sort(), ["ws-21", "ws-v21"]);
  const events = readEvents(w.dir, { kind: "issue.cleaned" });
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].issue, events[0].worktrees, events[0].branches], [21, [wt], [`${PREFIX}21`]]);
  assert.equal(readEvents(w.dir, { kind: "merge.done" })[0].cleaned, true);
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), [], "the sweep has nothing left to do");
});

test("the merge pass keeps what it cannot remove, names it on the board and in the merge leftovers; the sweep finishes it later", async (t) => {
  const w = world(t, { gh: { closed: [22] } });
  const wt = w.tree(22);
  fs.writeFileSync(path.join(wt, "wip.txt"), "wip");
  w.run(22, "implementer", { agentId: "i22", workspaceId: "ws-22" });
  const head = git(wt, "rev-parse", "HEAD").trim();
  const engine = { ...w.engine, gh: null, mergedFacts: () => ({ merged: true, sha: "c".repeat(40), base: "main", files: [] }) };
  await mergePr(engine, { number: 220, headRefName: `${PREFIX}22`, headRefOid: head, baseRefName: "main", isCrossRepository: false }, { gh: mergeGh() });
  assert.ok(fs.existsSync(wt));
  assert.equal(readEvents(w.dir, { kind: "issue.cleaned" }).length, 0, "not done while something is left");
  assert.match(readEvents(w.dir, { kind: "merge.done" })[0].leftovers.join(";"), /uncommitted changes/);
  const sig = allSignals(w.dir).find((s) => s.key === "cleanup:issue-22");
  assert.match(sig.text, /uncommitted changes/);
  fs.rmSync(path.join(wt, "wip.txt"));
  const out = await cleanClosedIssues(w.engine, w.snap());
  assert.deepEqual(out.map((x) => x.issue), [22]);
  assert.equal(fs.existsSync(wt), false);
  assert.doesNotMatch(git(w.root, "branch", "--list", `${PREFIX}22`), /issue-22/);
});

test("a local branch with unpushed commits and no worktree is kept and named", async (t) => {
  const w = world(t, { gh: { closed: [23], reasons: { 23: "duplicate" } } });
  const wt = w.tree(23);
  fs.writeFileSync(path.join(wt, "a.txt"), "a");
  git(wt, "add", ".");
  git(wt, "commit", "-q", "-m", "local only");
  git(w.root, "worktree", "remove", "--force", wt);
  const out = await cleanClosedIssues(w.engine, w.snap());
  assert.deepEqual(out, []);
  assert.match(git(w.root, "branch", "--list", `${PREFIX}23`), /issue-23/);
  assert.match(allSignals(w.dir).find((s) => s.key === "cleanup:issue-23").text, /branch agent\/issue-23/);
});

// Cleanup by Paseo label and path, on the in-memory backend with agents, workspaces and projects planted.
const LABELS = (n, role = "implementer", run = `r${n}${role}`) => ({ "apm.repo": "acme/widgets", "apm.issue": String(n), "apm.role": role, "apm.run": run });

test("the merge pass finds the issue's agents by label and its worktree by path when no binding or run record is left", async (t) => {
  const w = world(t);
  const mem = memoryBackend();
  w.engine.backends = { memory: mem };
  const wt = w.tree(50);
  fs.writeFileSync(path.join(wt, "f.txt"), "f");
  git(wt, "add", ".");
  git(wt, "commit", "-q", "-m", "work");
  git(wt, "push", "-q", "origin", `${PREFIX}50`);
  const head = git(wt, "rev-parse", "HEAD").trim();
  git(wt, "push", "-q", "origin", "--delete", `${PREFIX}50`);
  git(w.root, "fetch", "-q", "--prune");
  const impl = mem.plantAgent({ labels: LABELS(50), status: "idle", cwd: wt, workspaceId: "ws-50" });
  const planner = mem.plantAgent({ labels: LABELS(50, "planner"), status: "running", cwd: path.join(w.dir, "checkouts", "x"), workspaceId: "ws-p50" });
  const other = mem.plantAgent({ labels: LABELS(51), status: "running", cwd: "/elsewhere" });
  w.engine.gh = null;
  w.engine.mergedFacts = () => ({ merged: true, sha: "c".repeat(40), base: "main", files: [] });
  await mergePr(w.engine, { number: 500, headRefName: `${PREFIX}50`, headRefOid: head, baseRefName: "main", isCrossRepository: false }, { gh: mergeGh() });
  assert.equal(mem.agents.get(impl.agentId).archived, true);
  assert.equal(mem.agents.get(planner.agentId).archived, true);
  assert.equal(mem.agents.get(other.agentId).archived, false, "another issue's agent is left alone");
  assert.deepEqual(mem.calls.filter(([, id]) => id === planner.agentId).map(([m]) => m), ["cancel", "archive"], "a running agent is cancelled before it is archived");
  assert.equal(mem.calls.some(([m, id]) => m === "cancel" && id === impl.agentId), false, "an idle agent is not cancelled");
  assert.equal(fs.existsSync(wt), false);
  assert.doesNotMatch(git(w.root, "branch", "--list", `${PREFIX}50`), /issue-50/);
  const events = readEvents(w.dir, { kind: "issue.cleaned" });
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].issue, events[0].worktrees, events[0].branches, events[0].projects], [50, [wt], [`${PREFIX}50`], []]);
  assert.deepEqual([...new Set(mem.archivedWorkspaces)].sort(), ["ws-50", "ws-p50"]);
});

test("workspaces and projects inside the issue's worktree and checkout paths go; the root, other issues and outside paths stay", async (t) => {
  const w = world(t, { gh: { closed: [60] } });
  const mem = memoryBackend();
  w.engine.backends = { memory: mem };
  const wt = w.tree(60);
  const other = w.tree(61);
  const rid = w.run(60, "verifier", { agentId: "rec-v", workspaceId: "ws-rec", archivedAt: "2026-12-12T09:00:00Z" });
  const recOnly = mem.plantAgent({ labels: {}, status: "idle" }); // named only by a record, no labels
  w.run(60, "planner", { agentId: recOnly.agentId, workspaceId: "ws-rec2" });
  const checkout = checkoutDir(w.dir, rid);
  const outside = path.join(os.tmpdir(), "apm-not-mine");
  mem.plantWorkspace({ id: "ws-in", directory: path.join(wt, "sub"), projectId: "p-wt" });
  mem.plantWorkspace({ id: "ws-ck", directory: checkout, projectId: "p-ck" });
  mem.plantWorkspace({ id: "ws-root", directory: w.root, projectId: "p-root" });
  mem.plantWorkspace({ id: "ws-other", directory: other, projectId: "p-other" });
  mem.plantProject({ id: "p-wt", path: wt });
  mem.plantProject({ id: "p-ck", path: checkout });
  mem.plantProject({ id: "p-root", path: w.root });
  mem.plantProject({ id: "p-parent", path: path.dirname(w.root) });
  mem.plantProject({ id: "p-other", path: other });
  mem.plantProject({ id: "p-out", path: outside });
  mem.plantAgent({ labels: LABELS(60, "planner", "gone"), cwd: w.root, workspaceId: "ws-root" }); // an agent working in the repository root
  const out = await cleanClosedIssues(w.engine, w.snap());
  assert.deepEqual(out.map((x) => x.issue), [60]);
  assert.deepEqual([...mem.deletedProjects].sort(), ["p-ck", "p-wt"]);
  assert.deepEqual([...out[0].projects].sort(), ["p-ck", "p-wt"]);
  assert.ok(mem.archivedWorkspaces.includes("ws-in") && mem.archivedWorkspaces.includes("ws-ck"));
  assert.ok(!mem.archivedWorkspaces.includes("ws-other"));
  assert.ok(mem.agents.get(recOnly.agentId).archived, "an agent only the records name is archived");
  assert.equal(fs.existsSync(other), true);
  assert.equal(fs.existsSync(wt), false, "the worktree is removed");
});

test("a project over a worktree kept as dirty is kept and listed as a leftover; it goes once the worktree does", async (t) => {
  const w = world(t, { gh: { closed: [62] } });
  const mem = memoryBackend();
  w.engine.backends = { memory: mem };
  const wt = w.tree(62);
  fs.writeFileSync(path.join(wt, "wip.txt"), "wip");
  mem.plantProject({ id: "p-62", path: wt });
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), []);
  assert.deepEqual(mem.deletedProjects, []);
  const sig = allSignals(w.dir).find((s) => s.key === "cleanup:issue-62");
  assert.match(sig.text, /project .*issue-62/);
  assert.match(sig.text, /uncommitted changes/);
  fs.rmSync(path.join(wt, "wip.txt"));
  const out = await cleanClosedIssues(w.engine, w.snap());
  assert.deepEqual(out.map((x) => x.issue), [62]);
  assert.deepEqual(out[0].projects, ["p-62"]);
});

test("the label search skips a run that owns work and runs only for the cleanup of a finished issue", async (t) => {
  const w = world(t);
  const mem = memoryBackend();
  w.engine.backends = { memory: mem };
  // A live run whose record has no agent handle yet, and a labelled agent no record owns.
  const live = runs.newRun({ repo: "acme/widgets", issue: 70, pr: null, role: "implementer", phase: runs.ROLE_PHASE.implementer, startedBy: { kind: "engine" } }, NOW);
  live.state = "running";
  runs.createRun(w.dir, live, NOW);
  const young = mem.plantAgent({ labels: LABELS(70, "implementer", live.run), status: "running", cwd: "/x/young", workspaceId: "ws-young" });
  const stray = mem.plantAgent({ labels: LABELS(70, "planner", "stray"), status: "running", cwd: "/x/stray" });
  await archiveAgents(w.engine, { issue: 70 });
  assert.deepEqual(mem.calls, [], "a retire of a binding never searches by label");
  const found = {};
  await archiveAgents(w.engine, { issue: 70, found });
  assert.equal(mem.agents.get(young.agentId).archived, false);
  assert.equal(mem.agents.get(stray.agentId).archived, true);
  assert.deepEqual([...found.cwds], ["/x/stray"], "a live run's folder is not the issue's to clean");
});

test("a project is kept over a worktree git still lists: through a symlink, nested, or a worktree that is not the issue's", async (t) => {
  const w = world(t, { gh: { closed: [64] } });
  const mem = memoryBackend();
  w.engine.backends = { memory: mem };
  const wt = w.tree(64);
  fs.writeFileSync(path.join(wt, "wip.txt"), "wip");
  const link = path.join(path.dirname(w.root), "link");
  fs.symlinkSync(path.join(w.root, ".worktrees"), link);
  // A detached worktree of the issue's agent, not on an issue branch, with a project nested inside it.
  const extra = path.join(path.dirname(w.root), "extra");
  git(w.root, "worktree", "add", "-q", "--detach", extra, "main");
  fs.mkdirSync(path.join(extra, "sub"));
  mem.plantAgent({ labels: LABELS(64, "planner", "x"), cwd: extra });
  mem.plantProject({ id: "p-link", path: path.join(link, "issue-64") });
  mem.plantProject({ id: "p-sub", path: path.join(extra, "sub") });
  mem.plantProject({ id: "p-nested", path: path.join(wt, "node_modules") });
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), []);
  assert.deepEqual(mem.deletedProjects, []);
  const text = allSignals(w.dir).find((s) => s.key === "cleanup:issue-64").text;
  assert.match(text, /project .*sub \(its worktree is still registered/);
  assert.match(text, /project .*link\/issue-64/);
});

test("a failing label search is not counted as clean and is tried again by the next tick", async (t) => {
  const w = world(t, { gh: { closed: [63] } });
  w.tree(63);
  let fail = true;
  w.engine.backends = { memory: { ...w.engine.backends.memory, list: () => { if (fail) throw new Error("daemon down"); return []; } } };
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), []);
  fail = false;
  assert.deepEqual((await cleanClosedIssues(w.engine, w.snap())).map((x) => x.issue), [63]);
});

// A planner/reviewer/verifier run of issue n with its detached checkout (at main, or at a PR head with `pr`).
const withCheckout = (w, n, role, state, opts = { branch: "main" }) => {
  const id = w.run(n, role, { agentId: `${role}-${n}-${state}`, workspaceId: `ws-${role}-${n}`, state, archivedAt: "2026-12-12T09:00:00Z" });
  const dir = ensureCheckout(w.root, w.dir, id, opts);
  return { id, dir };
};

test("the merge pass removes the checkouts of the issue's finished runs and lists them in the one issue.cleaned event", async (t) => {
  const w = world(t);
  const wt = w.tree(31);
  const head = git(wt, "rev-parse", "HEAD").trim();
  const cs = [withCheckout(w, 31, "planner", "recorded"), withCheckout(w, 31, "reviewer", "recorded"), withCheckout(w, 31, "verifier", "failed")];
  w.run(31, "implementer", { agentId: "i31", workspaceId: "ws-31" });
  w.engine.gh = null;
  w.engine.mergedFacts = () => ({ merged: true, sha: "c".repeat(40), base: "main", files: [] });
  await mergePr(w.engine, { number: 310, headRefName: `${PREFIX}31`, headRefOid: head, baseRefName: "main", isCrossRepository: false }, { gh: mergeGh() });
  for (const c of cs) {
    assert.equal(fs.existsSync(c.dir), false);
    assert.ok(!listed(w.root).includes(c.dir), "git no longer lists it");
  }
  const events = readEvents(w.dir, { kind: "issue.cleaned" });
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].checkouts.sort(), cs.map((c) => c.id).sort());
});

test("a checkout with changes or its own unpushed commit is kept and named; once resolved a later sweep removes it", async (t) => {
  const w = world(t, { gh: { closed: [32] } });
  const dirty = withCheckout(w, 32, "verifier", "recorded");
  fs.writeFileSync(path.join(dirty.dir, "notes.txt"), "work");
  const moved = withCheckout(w, 32, "reviewer", "recorded");
  fs.writeFileSync(path.join(moved.dir, "m.txt"), "m");
  git(moved.dir, "add", ".");
  git(moved.dir, "commit", "-q", "-m", "own commit");
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), []);
  assert.ok(fs.existsSync(dirty.dir) && fs.existsSync(moved.dir));
  assert.equal(readEvents(w.dir, { kind: "issue.cleaned" }).length, 0);
  const sig = allSignals(w.dir).find((s) => s.key === "cleanup:issue-32").text;
  assert.match(sig, /uncommitted changes/);
  assert.match(sig, /no remote branch/);
  assert.ok(sig.includes(dirty.id) && sig.includes(moved.id));
  fs.rmSync(path.join(dirty.dir, "notes.txt"));
  git(moved.dir, "push", "-q", "origin", "HEAD:refs/heads/keep-32");
  const out = await cleanClosedIssues(w.engine, w.snap());
  assert.deepEqual(out.map((x) => x.issue), [32]);
  assert.equal(fs.existsSync(dirty.dir) || fs.existsSync(moved.dir), false);
  assert.deepEqual(readEvents(w.dir, { kind: "issue.cleaned" })[0].checkouts.sort(), [dirty.id, moved.id].sort());
});

test("an untouched checkout at the head of a PR closed without a merge is removed by the sweep", async (t) => {
  const w = world(t, { gh: { closed: [33] } });
  const sha = git(w.root, "commit-tree", "main^{tree}", "-p", "main", "-m", "pr head").trim();
  git(w.root, "push", "-q", "origin", `${sha}:refs/pull/330/head`);
  const c = withCheckout(w, 33, "verifier", "recorded", { pr: 330, head: sha });
  assert.equal(git(c.dir, "rev-parse", "HEAD").trim(), sha);
  const out = await cleanClosedIssues(w.engine, w.snap());
  assert.deepEqual(out.map((x) => x.issue), [33]);
  assert.equal(fs.existsSync(c.dir), false);
});

test("a checkout whose run has not recorded its report is neither removed nor a leftover; it goes once the run is over", async (t) => {
  const w = world(t, { gh: { closed: [34] } });
  const c = withCheckout(w, 34, "verifier", "reported");
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), []);
  assert.ok(fs.existsSync(c.dir));
  assert.equal(allSignals(w.dir).filter((s) => s.key === "cleanup:issue-34").length, 0);
  runs.updateRun(w.dir, c.id, { state: "recorded" }, NOW);
  const out = await cleanClosedIssues(w.engine, w.snap());
  assert.deepEqual(out.map((x) => x.issue), [34]);
  assert.equal(fs.existsSync(c.dir), false);
});

