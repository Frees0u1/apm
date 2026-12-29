// The closed-issue sweep (cleanup.mjs): agents and workspaces archived, clean worktrees removed, nothing lost.
// Git runs on temporary local repositories: a bare "remote" and a clone with issue worktrees.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { FETCH_RETRY_MS, FETCH_TIMEOUT_MS, cleanClosedIssues, fetchMergedHead, safeToRemove } from "../workflow/lib/engine/cleanup.mjs";
import { archiveAgents } from "../workflow/lib/engine/merge.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { allSignals } from "../workflow/lib/engine/signals.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { NOW, PREFIX, git, listsWorktree, world } from "./engine-cleanup-helper.mjs";

test("a new close gets a read before ten kept issues and retries after the last branch goes", async (t) => {
  const w = world(t, { gh: { closed: [11], reasons: { 11: "not_planned" } } });
  const kept = {};
  for (let n = 1; n <= 10; n++) {
    git(w.root, "branch", `${PREFIX}${n}`);
    kept[n] = [{ what: "branch", why: "pending" }];
  }
  w.engine.state.doc("cleanup").set({ kept });
  const wt = w.tree(11);
  git(wt, "commit", "--allow-empty", "-m", "local");
  const sha = git(wt, "rev-parse", "HEAD").trim();
  w.engine.backends.memory.deleteProject = () => assert.fail("no project to delete");
  w.engine.backends.memory.listProjects = () => { throw new Error("offline"); };
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), []);
  assert.equal(fs.existsSync(wt), false);
  assert.equal(allSignals(w.dir).some((s) => s.key === "cleanup:issue-11"), false);
  w.engine.backends.memory.listProjects = () => [];
  const [done] = await cleanClosedIssues(w.engine, w.snap());
  assert.deepEqual(done.branchTips, { "agent/issue-11": sha });
});

test("cleanup retries when a branch advances after the tip check", async (t) => {
  const w = world(t, { gh: { closed: [1], reasons: { 1: "not_planned" } } });
  const branch = `${PREFIX}1`;
  git(w.root, "branch", branch);
  git(w.root, "commit", "--allow-empty", "-m", "new tip");
  const tip = git(w.root, "rev-parse", "HEAD").trim();
  w.engine.git = (cwd, ...args) => {
    if (args[0] === "update-ref") git(w.root, "branch", "-f", branch, tip);
    return git(cwd, ...args);
  };
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), []);
  assert.equal(git(w.root, "rev-parse", branch).trim(), tip);
  w.engine.git = git;
  const [done] = await cleanClosedIssues(w.engine, w.snap());
  assert.deepEqual(done.branchTips, { [branch]: tip });
});

test("not planned removes both branches and preserves tips across a failed deletion", async (t) => {
  const w = world(t, { gh: { closed: [1], reasons: { 1: "not_planned" } } });
  const wt = w.tree(1);
  git(wt, "commit", "--allow-empty", "-m", "local");
  const sha = git(wt, "rev-parse", "HEAD").trim();
  git(wt, "branch", "agent-issue-1");
  const cleanup = w.engine.state.doc("cleanup");
  w.engine.git = (cwd, ...args) => {
    if (args[0] === "update-ref") {
      const branch = args[3].slice("refs/heads/".length);
      assert.equal(cleanup.get({}).branchTips[1][branch], sha);
      if (branch === "agent-issue-1") throw new Error("locked");
    }
    return git(cwd, ...args);
  };
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), []);
  assert.equal(fs.existsSync(wt), false);
  assert.deepEqual(cleanup.get({}).branchTips[1], { "agent/issue-1": sha });
  w.engine.git = git;
  const [done] = await cleanClosedIssues(w.engine, w.snap());
  assert.deepEqual(done.branchTips, { "agent/issue-1": sha, "agent-issue-1": sha });
  assert.deepEqual(done.branches, Object.keys(done.branchTips));
  assert.deepEqual(cleanup.get({}).branchTips, {});
});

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
  const w = world(t, { gh: { closed: [2, 3], reasons: { 2: "not_planned", 3: "completed" } } });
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
  const w = world(t, { gh: { closed: [6, 7, 8, 9, 10], reasons: { 7: "not_planned", 9: "not_planned", 10: "not_planned" } }, store });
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
  const w = world(t, { gh: { reasons: { 12: "not_planned" } } });
  const wt = w.tree(12);
  git(wt, "commit", "--allow-empty", "-m", "local");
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
  assert.equal(allSignals(w.dir).some((s) => s.key === "cleanup:issue-12"), false);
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
  const w = world(t, { gh: { closed: [14], reasons: { 14: "not_planned" } } });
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

test("safeToRemove fetches a merged head that is not local; a failed fetch is named in the reason (#1921 AC-1, AC-2)", () => {
  const head = "abcdef1234567890abcdef1234567890abcdef12";
  const fake = (fetchOk) => {
    const calls = [];
    const run = (_cwd, ...args) => {
      calls.push(args[0]);
      if (args[0] === "rev-list") return "deadbeef\n";
      if (args[0] === "cat-file") throw new Error("missing object");
      if (args[0] === "merge-base" && !calls.includes("fetch")) throw new Error("bad object");
      return "";
    };
    const fetch = (_cwd, sha) => {
      calls.push("fetch");
      assert.equal(sha, head);
      if (!fetchOk) throw new Error("fatal: remote error: not our ref");
    };
    return { calls, run, fetch };
  };
  const ok = fake(true);
  assert.deepEqual(safeToRemove(ok.run, "/x", () => [head], { worktree: false, fetch: ok.fetch }), { ok: true, reason: null });
  assert.deepEqual(ok.calls, ["rev-list", "cat-file", "fetch", "merge-base"]);
  const bad = fake(false);
  const out = safeToRemove(bad.run, "/x", () => [head], { worktree: false, fetch: bad.fetch });
  assert.equal(out.ok, false);
  assert.match(out.reason, /the head abcdef1 of its merged PR could not be read \(fatal: remote error/);
  assert.ok(!bad.calls.includes("merge-base"));
});

test("fetchMergedHead has a hard timeout, no prompt and the low-speed guard; a failed head is not asked again for ten minutes (#1921 review)", () => {
  const seen = [];
  const exec = (cmd, args, opts) => {
    seen.push({ cmd, args, opts });
    throw new Error("ssh: connect timed out\nmore");
  };
  const head = "fedcba0987654321fedcba0987654321fedcba09";
  assert.throws(() => fetchMergedHead("/x", head, exec, 1000), /connect timed out/);
  const [call] = seen;
  assert.equal(call.cmd, "git");
  assert.equal(call.opts.timeout, FETCH_TIMEOUT_MS);
  assert.equal(call.opts.env.GIT_TERMINAL_PROMPT, "0");
  assert.ok(call.args.includes("http.lowSpeedLimit=1000") && call.args.includes("http.lowSpeedTime=30"));
  assert.deepEqual(call.args.slice(-3), ["--no-tags", "origin", head].slice(-3));
  assert.throws(() => fetchMergedHead("/x", head, exec, 1000 + FETCH_RETRY_MS - 1), /connect timed out/);
  assert.equal(seen.length, 1);
  assert.throws(() => fetchMergedHead("/x", head, exec, 1000 + FETCH_RETRY_MS), /connect timed out/);
  assert.equal(seen.length, 2);
});

test("safeToRemove: ignored files do not count, and a failing git keeps the worktree", (t) => {
  const w = world(t);
  const wt = w.tree(30);
  assert.equal(safeToRemove(git, wt).ok, true);
  assert.equal(safeToRemove(() => { throw new Error("boom"); }, wt).ok, false);
});

