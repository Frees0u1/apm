// The closed-issue sweep (cleanup.mjs): agents and workspaces archived, clean worktrees removed, nothing lost.
// Git runs on temporary local repositories: a bare "remote" and a clone with issue worktrees.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { leftoversCheck } from "../workflow/lib/doctor.mjs";
import { cleanClosedIssues, leftovers, safeToRemove } from "../workflow/lib/engine/cleanup.mjs";
import { ensureCheckout } from "../workflow/lib/engine/checkouts.mjs";
import { archiveAgents, mergePr } from "../workflow/lib/engine/merge.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { allSignals } from "../workflow/lib/engine/signals.mjs";
import { SNAPSHOT_VERSION, writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const PREFIX = "agent/issue-";
const NOW = Date.parse("2026-12-12T10:00:00Z");

function world(t, { gh = {}, store = null } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-cleanup-"));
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
    dir, root, repo: "acme/widgets", now: () => NOW, store, cleanup: true,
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

test("a closed issue with a clean pushed worktree: agents and every workspace archived, folder removed, one event", async (t) => {
  const w = world(t, { gh: { closed: [1] } });
  const wt = w.tree(1);
  w.run(1, "implementer", { agentId: "i1", workspaceId: "ws-1" });
  w.run(1, "verifier", { agentId: "v1", workspaceId: "ws-v", archivedAt: "2026-12-12T09:00:00Z" });
  const out = await cleanClosedIssues(w.engine, w.snap());
  assert.equal(out.length, 1);
  assert.deepEqual(w.archived, ["i1"]);
  assert.deepEqual(w.spaces.sort(), ["ws-1", "ws-v"]);
  assert.equal(fs.existsSync(wt), false);
  assert.doesNotMatch(listed(w.root), /issue-1/);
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
  fs.rmSync(wt, { recursive: true, force: true });
  const out = await cleanClosedIssues(w.engine, w.snap());
  assert.equal(out.length, 1);
  assert.doesNotMatch(listed(w.root), /issue-17/);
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

test("doctor leftovers: worktrees and unarchived agents of closed issues are listed; none passes", (t) => {
  const w = world(t, { gh: { closed: [40] } });
  const wt = w.tree(40);
  w.run(40, "implementer", { agentId: "i40", workspaceId: "ws-40" });
  const runList = runs.listRuns(w.dir);
  const trees = [{ path: wt, issue: 40 }];
  assert.equal(leftovers({ worktrees: trees, runs: runList, openIssues: new Set([40]) }).trees.length, 0);
  const found = leftovers({ worktrees: trees, runs: runList, openIssues: new Set() });
  assert.equal(found.trees.length, 1);
  assert.equal(found.agents.length, 1);
  const probe = { run: (c, a) => { try { return { ok: true, out: execFileSync(c, a, { encoding: "utf8" }) }; } catch (e) { return { ok: false, out: String(e.message) }; } } };
  assert.equal(leftoversCheck(w.engine.config, w.dir, probe).ok, true, "no snapshot: nothing to compare with");
  writeSnapshot(w.dir, { v: SNAPSHOT_VERSION, at: new Date(NOW).toISOString(), issues: [], prs: [] });
  const bad = leftoversCheck(w.engine.config, w.dir, probe);
  assert.equal(bad.ok, false);
  assert.equal(bad.level, "warn");
  assert.match(bad.detail, /issue-40/);
  assert.match(bad.detail, /i40/);
  writeSnapshot(w.dir, { v: SNAPSHOT_VERSION, at: new Date(NOW).toISOString(), issues: [{ number: 40 }], prs: [] });
  assert.equal(leftoversCheck(w.engine.config, w.dir, probe).ok, true, "an open issue is not a leftover");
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
