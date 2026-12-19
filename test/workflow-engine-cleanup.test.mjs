// The closed-issue sweep (cleanup.mjs): agents and workspaces archived, clean worktrees removed, nothing lost.
// Git runs on temporary local repositories: a bare "remote" and a clone with issue worktrees.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { checkoutDir, ensureCheckout } from "../workflow/lib/engine/checkouts.mjs";
import { cleanClosedIssues, cleanMerged, safeToRemove } from "../workflow/lib/engine/cleanup.mjs";
import { archiveAgents, mergePr } from "../workflow/lib/engine/merge.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { allSignals } from "../workflow/lib/engine/signals.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const PREFIX = "agent/issue-";
const NOW = Date.parse("2026-12-12T10:00:00Z");

function world(t, { gh = {}, store = null } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-cleanup-issue-1-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const remote = path.join(tmp, "remote.git");
  const root = path.join(tmp, "root");
  const dir = path.join(tmp, "state");
  fs.mkdirSync(dir);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["clone", "-q", remote, root], { stdio: "ignore" });
  fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
  git(root, "push", "-q", "origin", "HEAD:main");
  const archived = [];
  const spaces = [];
  const closedIssues = new Set(gh.closed ?? []);
  const merged = gh.merged ?? {};
  const engine = {
    dir, state: filesState(dir), root, repo: "acme/widgets", now: () => NOW, store, cleanup: true,
    config: { ...base, root, branchPrefix: PREFIX },
    backends: { memory: { archive: async (h) => archived.push(h.agentId), archiveWorkspace: async (id) => spaces.push(id) } },
    gh: {
      json: (...args) => {
        if (args[0] === "api") {
          const n = Number(args[1].split("/").at(-1));
          return { number: n, state: closedIssues.has(n) ? "closed" : "open", labels: (gh.labels?.[n] ?? []).map((name) => ({ name })), repository_url: "https://api.github.com/repos/acme/widgets" };
        }
        const branch = args[args.indexOf("--head") + 1];
        return (merged[branch] ?? []).map((headRefOid) => ({ headRefOid }));
      },
    },
  };
  const tree = (n, { push = true } = {}) => {
    const wt = path.join(root, ".worktrees", `issue-${n}`);
    git(root, "worktree", "add", "-q", "-b", `${PREFIX}${n}`, wt, "main");
    fs.mkdirSync(path.join(wt, "node_modules"));
    fs.writeFileSync(path.join(wt, "node_modules", "x.js"), "x");
    if (push) git(wt, "push", "-q", "origin", `${PREFIX}${n}`);
    return wt;
  };
  const run = (n, role, { agentId, workspaceId, state = "cancelled", archivedAt = null }) => {
    const r = runs.newRun({ repo: "acme/widgets", issue: n, pr: null, role, phase: runs.ROLE_PHASE[role], startedBy: { kind: "engine" } }, NOW);
    r.state = state;
    r.backend = { kind: "memory", agentId, workspaceId };
    if (archivedAt) r.archived = archivedAt;
    runs.createRun(dir, r, NOW);
    return r.run;
  };
  const snap = (issues = [], prs = []) => ({ at: new Date(NOW).toISOString(), issues: issues.map((number) => ({ number, labels: [] })), prs });
  return { engine, dir, root, archived, spaces, tree, run, snap, closedIssues };
}

const listed = (root) => git(root, "worktree", "list", "--porcelain");
// Exact path match on the `worktree <path>` lines; `dir` is a realpath (git reports realpaths).
const listsWorktree = (root, dir) => listed(root).split("\n").includes(`worktree ${dir}`);

test("a closed issue with a clean pushed worktree: agents and every workspace archived, folder removed, one event", async (t) => {
  const w = world(t, { gh: { closed: [1] } });
  const wt = w.tree(1);
  const real = fs.realpathSync(wt);
  assert.ok(listsWorktree(w.root, real), "listed before cleanup");
  w.run(1, "implementer", { agentId: "i1", workspaceId: "ws-1" });
  w.run(1, "verifier", { agentId: "v1", workspaceId: "ws-v", archivedAt: "2026-12-12T09:00:00Z" });
  const out = await cleanClosedIssues(w.engine, w.snap());
  assert.equal(out.length, 1);
  assert.deepEqual(w.archived, ["i1"]);
  assert.deepEqual(w.spaces.sort(), ["ws-1", "ws-v"]);
  assert.equal(fs.existsSync(wt), false);
  assert.equal(listsWorktree(w.root, real), false);
  const events = readEvents(w.dir, { kind: "issue.cleaned" });
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].issue, events[0].workspaces.sort(), events[0].worktrees], [1, ["ws-1", "ws-v"], [wt]]);
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), [], "cleaned once");
  assert.equal(readEvents(w.dir, { kind: "issue.cleaned" }).length, 1);
});

test("a worktree with uncommitted changes or unpushed commits is kept, reported once, and agents are still archived", async (t) => {
  const w = world(t, { gh: { closed: [2, 3] } });
  const dirty = w.tree(2);
  fs.writeFileSync(path.join(dirty, "new.txt"), "work");
  const ahead = w.tree(3);
  fs.writeFileSync(path.join(ahead, "a.txt"), "a");
  git(ahead, "add", ".");
  git(ahead, "commit", "-q", "-m", "local only");
  w.run(2, "implementer", { agentId: "i2", workspaceId: "ws-2" });
  w.run(3, "implementer", { agentId: "i3", workspaceId: "ws-3" });
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), []);
  assert.deepEqual(w.archived.sort(), ["i2", "i3"]);
  assert.ok(fs.existsSync(dirty) && fs.existsSync(ahead));
  const sigs = allSignals(w.dir).filter((s) => s.key.startsWith("cleanup:"));
  assert.equal(sigs.length, 2);
  assert.match(sigs.find((s) => s.key.endsWith("-2")).text, /uncommitted changes/);
  assert.match(sigs.find((s) => s.key.endsWith("-3")).text, /no remote branch/);
  assert.ok(sigs.every((s) => s.text.includes(".worktrees")));
  // A second tick neither repeats the signal, nor archives again, nor removes anything.
  await cleanClosedIssues(w.engine, w.snap());
  assert.equal(allSignals(w.dir).filter((s) => s.key.startsWith("cleanup:")).length, 2);
  assert.deepEqual(w.archived.sort(), ["i2", "i3"]);
  assert.ok(fs.existsSync(dirty) && fs.existsSync(ahead));
  // Once the work is committed and pushed, the next tick removes it.
  git(ahead, "push", "-q", "origin", `${PREFIX}3`);
  const out = await cleanClosedIssues(w.engine, w.snap());
  assert.deepEqual(out.map((x) => x.issue), [3]);
  assert.equal(fs.existsSync(ahead), false);
  assert.ok(fs.existsSync(dirty));
});

test("a squash-merged issue whose remote branch is gone is removed when HEAD is the merged PR head", async (t) => {
  const w = world(t, { gh: { closed: [4, 5] } });
  const wt = w.tree(4);
  fs.writeFileSync(path.join(wt, "f.txt"), "f");
  git(wt, "add", ".");
  git(wt, "commit", "-q", "-m", "work");
  git(wt, "push", "-q", "origin", `${PREFIX}4`);
  const head = git(wt, "rev-parse", "HEAD").trim();
  git(wt, "push", "-q", "origin", "--delete", `${PREFIX}4`);
  git(w.root, "fetch", "-q", "--prune");
  const other = w.tree(5, { push: false });
  fs.writeFileSync(path.join(other, "g.txt"), "g");
  git(other, "add", ".");
  git(other, "commit", "-q", "-m", "not merged");
  w.engine.gh.json = ((orig) => (...args) => (args[0] === "pr" ? [{ headRefOid: head }] : orig(...args)))(w.engine.gh.json);
  const out = await cleanClosedIssues(w.engine, w.snap());
  assert.deepEqual(out.map((x) => x.issue), [4]);
  assert.equal(fs.existsSync(wt), false);
  assert.ok(fs.existsSync(other), "a commit outside the merged head is kept");
});

test("open issues, open PRs, live runs, Manual and runtime holds are left alone", async (t) => {
  const store = { runtime: () => [{ kind: "hold", issue: 9, by: "alice" }] };
  const w = world(t, { gh: { closed: [6, 7, 8, 9, 10] }, store });
  const trees = [6, 7, 8, 9, 10, 11].map((n) => w.tree(n));
  w.closedIssues.delete(11); // GitHub says open: a snapshot that lagged
  w.run(8, "implementer", { agentId: "i8", workspaceId: "ws-8", state: "running" });
  w.engine.gh.json = ((orig) => (...args) => {
    const got = orig(...args);
    if (args[0] === "api" && got.number === 10) got.labels = [{ name: "Manual" }];
    return got;
  })(w.engine.gh.json);
  const prs = [{ number: 70, headRefName: `${PREFIX}7` }];
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap([6], prs)), []);
  assert.ok(trees.every((wt) => fs.existsSync(wt)));
  assert.deepEqual(w.archived, []);
});

test("without GitHub's answer the issue must stay gone for the grace; agents are archived, the worktree waits for an answer", async (t) => {
  const w = world(t);
  const wt = w.tree(12);
  w.run(12, "implementer", { agentId: "i12", workspaceId: "ws-12" });
  const answer = w.engine.gh;
  w.engine.gh = null;
  let clock = NOW;
  w.engine.now = () => clock;
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), []);
  assert.deepEqual(w.archived, []);
  clock += 2 * 60_000;
  const later = { ...w.snap(), at: new Date(clock).toISOString() };
  assert.deepEqual(await cleanClosedIssues(w.engine, later), []);
  assert.deepEqual(w.archived, ["i12"]);
  assert.ok(fs.existsSync(wt), "no removal without GitHub saying closed");
  w.closedIssues.add(12);
  w.engine.gh = answer;
  assert.deepEqual((await cleanClosedIssues(w.engine, later)).map((x) => x.issue), [12]);
  assert.equal(fs.existsSync(wt), false);
});

test("a reopened issue starts over: its earlier clean-up record is dropped and the next close sweeps again", async (t) => {
  const w = world(t, { gh: { closed: [13] } });
  const wt = w.tree(13);
  w.run(13, "implementer", { agentId: "i13", workspaceId: "ws-13" });
  assert.equal((await cleanClosedIssues(w.engine, w.snap())).length, 1);
  await cleanClosedIssues(w.engine, w.snap([13])); // reopened
  const wt2 = w.tree(13);
  assert.equal(wt2, wt);
  w.run(13, "implementer", { agentId: "i13b", workspaceId: "ws-13b" });
  const out = await cleanClosedIssues(w.engine, w.snap());
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].agents.length, 1);
  assert.ok(w.archived.includes("i13b"));
  assert.equal(fs.existsSync(wt2), false);
});

test("a kept worktree is removed only after GitHub says closed and not Manual", async (t) => {
  const w = world(t, { gh: { closed: [14] } });
  const wt = w.tree(14);
  fs.writeFileSync(path.join(wt, "x.txt"), "wip");
  await cleanClosedIssues(w.engine, w.snap());
  fs.rmSync(path.join(wt, "x.txt"));
  const orig = w.engine.gh.json;
  w.engine.gh.json = (...args) => { const got = orig(...args); return args[0] === "api" ? { ...got, labels: [{ name: "Manual" }] } : got; };
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), []);
  assert.ok(fs.existsSync(wt), "Manual keeps it");
  w.engine.gh.json = () => { throw new Error("network"); };
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), []);
  assert.ok(fs.existsSync(wt), "a failed read keeps it");
  w.engine.gh.json = orig;
  assert.equal((await cleanClosedIssues(w.engine, w.snap())).length, 1);
  assert.equal(fs.existsSync(wt), false);
});

test("a dispatch-wide pause, unreadable runtime state and a hold on the issue's PR stop the sweep", async (t) => {
  const store = { runtime: () => [{ kind: "pause", by: "alice" }] };
  const w = world(t, { gh: { closed: [15, 16] }, store });
  const a = w.tree(15);
  const b = w.tree(16);
  const r = runs.newRun({ repo: "acme/widgets", issue: 16, pr: 160, role: "verifier", phase: runs.ROLE_PHASE.verifier, startedBy: { kind: "engine" } }, NOW);
  r.state = "cancelled";
  runs.createRun(w.dir, r, NOW);
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), []);
  w.engine.store = { runtime: () => { throw new Error("unreadable"); } };
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), []);
  w.engine.store = { runtime: () => [{ kind: "hold", pr: 160, by: "alice" }] };
  assert.deepEqual((await cleanClosedIssues(w.engine, w.snap())).map((x) => x.issue), [15]);
  assert.equal(fs.existsSync(a), false);
  assert.ok(fs.existsSync(b));
});

test("a worktree folder deleted by hand is pruned, not kept", async (t) => {
  const w = world(t, { gh: { closed: [17] } });
  const wt = w.tree(17);
  const real = fs.realpathSync(wt);
  assert.ok(listsWorktree(w.root, real), "listed before cleanup");
  fs.rmSync(wt, { recursive: true, force: true });
  const out = await cleanClosedIssues(w.engine, w.snap());
  assert.equal(out.length, 1);
  assert.equal(listsWorktree(w.root, real), false);
  assert.equal(allSignals(w.dir).filter((s) => s.key.startsWith("cleanup:")).length, 0);
});

test("archiveAgents archives the workspace of an issue whose runs were all archived earlier", async (t) => {
  const w = world(t);
  w.run(20, "planner", { agentId: "p20", workspaceId: "ws-20", archivedAt: "2026-12-12T09:00:00Z" });
  assert.deepEqual(await archiveAgents(w.engine, { issue: 20 }), []);
  assert.deepEqual(w.spaces, ["ws-20"]);
});

test("safeToRemove: ignored files do not count, and a failing git keeps the worktree", (t) => {
  const w = world(t);
  const wt = w.tree(30);
  assert.equal(safeToRemove(git, wt).ok, true);
  assert.equal(safeToRemove(() => { throw new Error("boom"); }, wt).ok, false);
});

// A gh layer for the engine's merge: it records nothing, GitHub says the PR is merged.
const mergeGh = () => ({
  gh: () => "",
  json: (...args) => (args[0] === "api" ? { state: "open", body: "" } : null),
  comment: () => {},
  setState: () => {},
  issueItems: () => [],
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
  const w = world(t, { gh: { closed: [23] } });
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

// A run whose agent the backend no longer has counts as archived; a real failure stays a leftover.
function goneWorld(t, n, kind, agentId, backend) {
  const w = world(t, { gh: { closed: [n] } });
  const rid = w.run(n, "planner", { agentId, workspaceId: `ws-${n}` });
  runs.updateRun(w.dir, rid, { backend: { ...runs.readRun(w.dir, rid).backend, kind } }, NOW);
  w.engine.backends = { [kind === "v1" ? "paseo" : kind]: backend };
  return { w, rid };
}
const archivedAt = (w, rid) => runs.readRun(w.dir, rid).archived;
const missing = async () => { throw new Error("agent not found"); };

test("a run whose agent the backend does not list counts as archived (archive throws, list has no such id)", async (t) => {
  const { w, rid } = goneWorld(t, 80, "memory", "ghost", { archive: missing, list: async () => [{ handle: { agentId: "other" }, archived: false }] });
  assert.deepEqual(await archiveAgents(w.engine, { issue: 80 }), [rid]);
  assert.ok(archivedAt(w, rid));
  assert.match(runs.readRun(w.dir, rid).archiveNote, /no such agent/);
});

test("a v1-imported run is looked up in Paseo by its short id: nothing listed counts as archived", async (t) => {
  const { w, rid } = goneWorld(t, 81, "v1", "50914660", { archive: async () => { throw new Error("must not archive"); }, list: async () => [{ handle: { agentId: "aaaa1111-x" }, archived: false }] });
  assert.deepEqual(await archiveAgents(w.engine, { issue: 81 }), [rid]);
  assert.ok(archivedAt(w, rid));
});

test("a v1-imported run whose agent Paseo still lists gets that agent archived", async (t) => {
  const calls = [];
  const { w, rid } = goneWorld(t, 82, "v1", "50914660", { archive: async (h) => calls.push(h.agentId), list: async () => [{ handle: { agentId: "50914660-full" }, archived: false }] });
  assert.deepEqual(await archiveAgents(w.engine, { issue: 82 }), [rid]);
  assert.deepEqual(calls, ["50914660-full"]);
});

test("a v1 short id archives only one safe match: too short, several, running or owned matches stay leftovers", async (t) => {
  const view = (agentId, status = "idle") => ({ handle: { agentId }, status, archived: false });
  const calls = [];
  const archive = async (h) => calls.push(h.agentId);
  const cases = [
    [86, "5", [view("5aaaaaaa-1")]],
    [87, "50914660", [view("50914660-a"), view("50914660-b")]],
    [88, "50914660", [view("50914660-a", "running")]],
    [89, "50914660", [view("50914660-a", "initializing")]],
  ];
  for (const [n, id, views] of cases) {
    const c = goneWorld(t, n, "v1", id, { archive, list: async () => views });
    assert.deepEqual(await archiveAgents(c.w.engine, { issue: n }), [], `issue ${n}`);
    assert.equal(archivedAt(c.w, c.rid), undefined);
  }
  // An agent a run that owns work records by its full id is never archived through a short id.
  const owned = goneWorld(t, 90, "v1", "50914660", { archive, list: async () => [view("50914660-a")] });
  const impl = runs.newRun({ repo: "acme/widgets", issue: 90, pr: null, role: "implementer", phase: runs.ROLE_PHASE.implementer, startedBy: { kind: "engine" } }, NOW);
  impl.state = "running";
  impl.backend = { kind: "paseo", agentId: "50914660-a" };
  runs.createRun(owned.w.dir, impl, NOW);
  await archiveAgents(owned.w.engine, { issue: 90 });
  assert.equal(archivedAt(owned.w, owned.rid), undefined);
  assert.deepEqual(calls, []);
});

test("the gone check lists the repository's agents by label, once for all runs of the issue", async (t) => {
  const seen = [];
  const list = async (q) => { seen.push(q); return [{ handle: { agentId: "other" }, archived: false }]; };
  const w = world(t, { gh: { closed: [91] } });
  const a = w.run(91, "planner", { agentId: "g1", workspaceId: "ws-a" });
  const b = w.run(91, "verifier", { agentId: "g2", workspaceId: "ws-b" });
  w.engine.backends = { memory: { archive: missing, list } };
  assert.deepEqual((await archiveAgents(w.engine, { issue: 91 })).sort(), [a, b].sort());
  assert.deepEqual(seen, [{ labels: { "apm.repo": "acme/widgets" } }]);
});

test("a real archive failure stays a leftover: the agent exists, the list fails, or no backend serves the kind", async (t) => {
  const exists = goneWorld(t, 83, "memory", "live", { archive: missing, list: async () => [{ handle: { agentId: "live" }, archived: false }] });
  assert.deepEqual(await archiveAgents(exists.w.engine, { issue: 83 }), []);
  assert.equal(archivedAt(exists.w, exists.rid), undefined);
  const down = goneWorld(t, 84, "memory", "x", { archive: missing, list: async () => { throw new Error("daemon down"); } });
  assert.deepEqual(await archiveAgents(down.w.engine, { issue: 84 }), []);
  assert.equal(archivedAt(down.w, down.rid), undefined);
  const v1down = goneWorld(t, 85, "v1", "5091", { archive: missing, list: async () => { throw new Error("daemon down"); } });
  assert.deepEqual(await archiveAgents(v1down.w.engine, { issue: 85 }), []);
  const none = goneWorld(t, 86, "memory", "y", { archive: missing });
  none.w.engine.backends = {};
  assert.deepEqual(await archiveAgents(none.w.engine, { issue: 86 }), []);
});

test("one sweep archives at most engine.cleanupArchivesPerTick workspaces; an issue with a deferred one stays unclean", async (t) => {
  const issues = Array.from({ length: 10 }, (_, i) => 100 + i);
  const w = world(t, { gh: { closed: issues } });
  const mem = memoryBackend();
  w.engine.backends = { memory: mem };
  w.engine.config = { ...w.engine.config, engine: { ...w.engine.config.engine, cleanupArchivesPerTick: 3 } };
  for (const n of issues) {
    const wt = w.tree(n);
    mem.plantWorkspace({ id: `ws-${n}`, directory: path.join(wt, "sub"), projectId: `p-${n}` });
  }
  const sweep = async () => {
    const before = mem.archivedWorkspaces.length;
    const out = await cleanClosedIssues(w.engine, w.snap());
    return { out, archived: mem.archivedWorkspaces.length - before };
  };
  const first = await sweep();
  assert.equal(first.archived, 3);
  assert.equal(first.out.deferred, 7);
  assert.deepEqual(first.out.map((x) => x.issue), [100, 101, 102], "only the issues whose workspaces were all archived are cleaned");
  assert.equal(readEvents(w.dir, { kind: "issue.cleaned" }).length, 3);
  assert.deepEqual(readEvents(w.dir, { kind: "cleanup.deferred" }).map((e) => [e.archived, e.deferred]), [[3, 7]]);
  assert.equal((await sweep()).archived, 3);
  assert.equal((await sweep()).archived, 3);
  const last = await sweep();
  assert.equal(last.archived, 1);
  assert.equal(last.out.deferred, 0);
  assert.equal(readEvents(w.dir, { kind: "issue.cleaned" }).length, 10);
  assert.equal(readEvents(w.dir, { kind: "cleanup.deferred" }).length, 3, "no event once nothing is deferred");
  assert.equal(new Set(mem.archivedWorkspaces).size, 10);
});

test("the merge pass archives all of its issue's workspaces with no per-tick limit", async (t) => {
  const w = world(t);
  const mem = memoryBackend();
  w.engine.backends = { memory: mem };
  w.engine.config = { ...w.engine.config, engine: { ...w.engine.config.engine, cleanupArchivesPerTick: 1 } };
  const wt = w.tree(120);
  for (const k of [1, 2, 3]) mem.plantWorkspace({ id: `ws-m${k}`, directory: path.join(wt, `s${k}`), projectId: `p-m${k}` });
  const out = await cleanMerged(w.engine, 120, {});
  assert.ok(out.done);
  assert.deepEqual([...new Set(mem.archivedWorkspaces)].sort(), ["ws-m1", "ws-m2", "ws-m3"]);
});

test("a workspace whose archive call fails uses no slot on later ticks, and the issue ends clean with every archived id (#1166)", async (t) => {
  const w = world(t, { gh: { closed: [130, 131] } });
  const mem = memoryBackend();
  const failing = new Set(["bad-1", "bad-2", "bad-3"]);
  const attempts = [];
  const archive = mem.archiveWorkspace;
  mem.archiveWorkspace = (id) => {
    attempts.push(id);
    if (failing.has(id)) throw new Error("daemon refused");
    return archive(id);
  };
  w.engine.backends = { memory: mem };
  w.engine.config = { ...w.engine.config, engine: { ...w.engine.config.engine, cleanupArchivesPerTick: 3 } };
  const wt = w.tree(130);
  const wt2 = w.tree(131);
  for (const id of ["bad-1", "bad-2", "bad-3", "ok-4", "ok-5"]) mem.plantWorkspace({ id, directory: path.join(wt, id), projectId: `p-${id}` });
  mem.plantWorkspace({ id: "ok-131", directory: path.join(wt2, "x"), projectId: "p-131" });
  const first = await cleanClosedIssues(w.engine, w.snap());
  assert.equal(first.deferred, 3, "ok-4, ok-5 and issue 131's workspace wait");
  assert.deepEqual(readEvents(w.dir, { kind: "cleanup.deferred" }).map((e) => [e.archived, e.deferred]), [[0, 3]], "failed calls are not counted as archived");
  const second = await cleanClosedIssues(w.engine, w.snap());
  assert.equal(second.deferred, 0);
  assert.deepEqual(attempts.filter((id) => failing.has(id)).sort(), ["bad-1", "bad-2", "bad-3"], "each failing id is tried once");
  assert.deepEqual(second.map((x) => x.issue), [130, 131]);
  assert.deepEqual([...second[0].workspaces].sort(), ["ok-4", "ok-5"]);
});

test("the ids archived on earlier ticks are part of the issue.cleaned record (#1166)", async (t) => {
  const w = world(t, { gh: { closed: [140] } });
  const mem = memoryBackend();
  w.engine.backends = { memory: mem };
  w.engine.config = { ...w.engine.config, engine: { ...w.engine.config.engine, cleanupArchivesPerTick: 3 } };
  const wt = w.tree(140);
  for (const k of [1, 2, 3, 4, 5]) mem.plantWorkspace({ id: `w${k}`, directory: path.join(wt, `s${k}`), projectId: `p${k}` });
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), []);
  const out = await cleanClosedIssues(w.engine, w.snap());
  assert.deepEqual([...out[0].workspaces].sort(), ["w1", "w2", "w3", "w4", "w5"]);
});
