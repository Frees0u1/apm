// Orphans (workflow/lib/orphans.mjs): what APM made on this machine and nothing claims. Git runs on temporary local
// repositories (a bare "remote" and a clone); every `paseo` call goes to a fake runner that records it.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { checkoutDir, checkoutsDir } from "../workflow/lib/engine/checkouts.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { SNAPSHOT_VERSION, writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { cleanupOrphans, describeOrphan, findOrphans, ORPHAN_GRACE_MS, readClaims, removeOrphans } from "../workflow/lib/orphans.mjs";
import { orphansCheck } from "../workflow/lib/preflight.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const PREFIX = "agent/issue-";
const REPO = "acme/widgets";
const NOW = Date.now() + 3_600_000; // everything on disk is older than the grace

function world(t, { agents = [], reqAgents = [], workspaces = [], projects = [] } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-orphans-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const remote = path.join(tmp, "remote.git");
  const root = path.join(tmp, "root");
  const dir = path.join(tmp, "state");
  const requests = path.join(tmp, "requests");
  fs.mkdirSync(dir);
  fs.mkdirSync(requests);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["clone", "-q", remote, root], { stdio: "ignore" });
  fs.writeFileSync(path.join(root, "f.txt"), "f");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
  git(root, "push", "-q", "origin", "HEAD:main");
  const config = { ...base, root, branchPrefix: PREFIX, worktreeDir: ".worktrees" };
  const calls = [];
  const lists = { agents, reqAgents, workspaces, projects, merged: {}, ghFails: false };
  const run = (cmd, args) => {
    if (cmd === "paseo") {
      calls.push(args.join(" "));
      const j = (v) => ({ ok: true, out: JSON.stringify(v) });
      if (args[0] === "ls") return j(args.some((a) => a.startsWith("apm.request=")) ? lists.reqAgents : args.some((a) => a.startsWith("apm.repo=")) ? lists.agents : [...lists.agents, ...lists.reqAgents]);
      if (args[0] === "workspace" && args[1] === "ls") return j(lists.workspaces);
      if (args[0] === "project" && args[1] === "ls") return j(lists.projects);
      return { ok: true, out: "" };
    }
    if (cmd === "gh") {
      if (lists.ghFails) return { ok: false, out: "gh down" };
      const branch = args[args.indexOf("--head") + 1];
      return { ok: true, out: JSON.stringify((lists.merged[branch] ?? []).map((headRefOid) => ({ headRefOid }))) };
    }
    const r = spawnSync(cmd, args, { encoding: "utf8" });
    return { ok: r.status === 0, out: `${r.stdout || ""}${r.stderr || ""}`.trim() };
  };
  const tree = (n, { push = true } = {}) => {
    const wt = path.join(root, ".worktrees", `issue-${n}`);
    git(root, "worktree", "add", "-q", "-b", `${PREFIX}${n}`, wt, "main");
    if (push) git(wt, "push", "-q", "origin", `${PREFIX}${n}`);
    return wt;
  };
  const dirty = (wt) => fs.writeFileSync(path.join(wt, "new.txt"), "work");
  const snapshot = (issues = [], prs = []) => writeSnapshot(dir, { v: SNAPSHOT_VERSION, at: new Date(NOW).toISOString(), defaultBranch: "main", issues: issues.map((number) => ({ number, labels: [] })), prs });
  const find = () => findOrphans({ config, dir, run, now: NOW, repo: REPO, requests });
  const remove = (found, force = false) => removeOrphans(found, { run, config, dir, force, defaultBranch: "main", claims: () => readClaims(dir, { issues: [], prs: [], ...JSON.parse(fs.readFileSync(path.join(dir, "snapshot.json"), "utf8")) }) });
  const liveRun = (n, agentId, workspaceId) => {
    const r = runs.newRun({ repo: REPO, issue: n, pr: null, role: "implementer", phase: runs.ROLE_PHASE.implementer, startedBy: { kind: "engine" } }, NOW);
    r.state = "running";
    r.backend = { kind: "memory", agentId, workspaceId };
    runs.createRun(dir, r, NOW);
    return r.run;
  };
  return { tmp, root, dir, requests, config, calls, lists, run, tree, dirty, snapshot, find, remove, liveRun };
}

const kinds = (found) => found.orphans.map((o) => `${o.kind}:${o.branch ?? o.agentId ?? o.workspaceId ?? o.projectId ?? path.basename(o.path ?? "")}`).sort();

test("without an engine snapshot nothing is known: no orphans, the check passes", (t) => {
  const w = world(t);
  assert.equal(w.find(), null);
  assert.equal(orphansCheck(w.config, w.dir, w.run, { now: NOW, repo: REPO, requests: w.requests }).ok, true);
});

test("an orphan worktree, branch, agent and checkout folder are listed with size and age; claimed items, young items and the primary checkout are not (AC-1, AC-2)", (t) => {
  const w = world(t, {
    agents: [
      { id: "a-orphan", labels: { "apm.run": "r-old", "apm.issue": "7" }, status: "idle", createdAt: new Date(NOW - 86_400_000).toISOString(), cwd: "/x" },
      { id: "a-open", labels: { "apm.run": "r-x", "apm.issue": "11" }, status: "running", createdAt: new Date(NOW - 86_400_000).toISOString() },
    ],
  });
  const wt7 = w.tree(7);
  w.tree(11);
  git(w.root, "branch", `${PREFIX}12`, "main");
  fs.mkdirSync(path.join(checkoutsDir(w.dir), "dead-run"), { recursive: true });
  w.snapshot([11]);
  const found = w.find();
  assert.deepEqual(kinds(found), ["agent:a-orphan", `branch:${PREFIX}12`, "folder:dead-run", "worktree:agent/issue-7"]);
  const tree = found.orphans.find((o) => o.kind === "worktree");
  assert.equal(tree.path, wt7);
  assert.equal(typeof tree.sizeKb, "number");
  assert.ok(tree.ageMs >= 0);
  assert.match(describeOrphan(tree), /issue-7 \(#7, .*\d+ KB/);
  const check = orphansCheck(w.config, w.dir, w.run, { now: NOW, repo: REPO, requests: w.requests });
  assert.deepEqual([check.ok, check.level], [false, "warn"]);
  assert.match(check.detail, /a-orphan/);
  assert.match(check.fix, /cleanup --orphans/);
  // Young items are skipped: the same state seen a minute after it was made.
  assert.deepEqual(findOrphans({ config: w.config, dir: w.dir, run: w.run, now: Date.now(), repo: REPO, requests: w.requests }).orphans.filter((o) => o.kind !== "agent"), []);
  // Nothing unclaimed: the check passes.
  w.snapshot([7, 11, 12]);
  w.lists.agents = [];
  fs.rmSync(path.join(checkoutsDir(w.dir), "dead-run"), { recursive: true });
  assert.equal(orphansCheck(w.config, w.dir, w.run, { now: NOW, repo: REPO, requests: w.requests }).ok, true);
});

test("a non-terminal run, an open PR's branch and a live request claim their items; cleanup.json's kept items stay listed (AC-2)", (t) => {
  const w = world(t, { reqAgents: [{ id: "req1", labels: { "apm.request": REPO }, cwd: "" }] });
  w.tree(20);
  w.tree(21);
  const live = w.liveRun(20, "agent-20", "ws-20");
  w.lists.agents = [{ id: "agent-20", labels: { "apm.run": live, "apm.issue": "20" }, status: "running", createdAt: new Date(NOW - 86_400_000).toISOString() }];
  const req = path.join(w.requests, "live");
  fs.mkdirSync(req);
  fs.mkdirSync(path.join(w.requests, "stale"));
  w.lists.reqAgents[0].cwd = req;
  w.snapshot([], [{ headRefName: `${PREFIX}21` }]);
  fs.writeFileSync(path.join(w.dir, "cleanup.json"), JSON.stringify({ kept: { 30: [{ what: `worktree /somewhere`, why: "it has uncommitted changes" }] } }));
  const found = w.find();
  assert.deepEqual(kinds(found), ["request:stale"]);
  assert.deepEqual(found.kept.map((k) => [k.issue, k.why]), [[30, "it has uncommitted changes"]]);
});

test("a worktree APM did not create is listed as not APM's and never removed, even with --force (AC-3)", (t) => {
  const w = world(t);
  const other = path.join(w.tmp, "somebody-elses");
  git(w.root, "worktree", "add", "-q", "-b", "feature/x", other, "main");
  w.tree(7);
  w.snapshot();
  const found = w.find();
  assert.deepEqual(found.notApm.map((n) => n.path), [other]);
  w.remove(found, true);
  assert.ok(fs.existsSync(other));
  assert.ok(!fs.existsSync(path.join(w.root, ".worktrees", "issue-7")));
});

test("cleanup removes the clean orphans and keeps dirty, unpushed and running ones; --force removes them (AC-4)", (t) => {
  const w = world(t, {
    agents: [
      { id: "a-idle", labels: { "apm.run": "r1", "apm.issue": "7" }, status: "idle", createdAt: new Date(NOW - 86_400_000).toISOString() },
      { id: "a-busy", labels: { "apm.run": "r2", "apm.issue": "8" }, status: "running", createdAt: new Date(NOW - 86_400_000).toISOString() },
    ],
  });
  const clean = w.tree(7);
  const dirty = w.tree(8);
  w.dirty(dirty);
  git(w.root, "branch", `${PREFIX}9`, "main");
  git(w.root, "branch", `${PREFIX}10`, "main");
  const ahead = w.tree(13, { push: false });
  fs.writeFileSync(path.join(ahead, "a.txt"), "a");
  git(ahead, "add", ".");
  git(ahead, "commit", "-q", "-m", "local only");
  git(w.root, "worktree", "remove", "--force", ahead);
  w.snapshot();
  const found = w.find();
  assert.deepEqual(kinds(found), ["agent:a-busy", "agent:a-idle", `branch:${PREFIX}10`, `branch:${PREFIX}13`, `branch:${PREFIX}9`, "worktree:agent/issue-7", "worktree:agent/issue-8"]);
  const out = w.remove(found);
  assert.deepEqual(out.removed.map((o) => o.agentId ?? o.branch ?? path.basename(o.path)).sort(), [`${PREFIX}10`, `${PREFIX}9`, "a-idle", `${PREFIX}7`].sort());
  assert.deepEqual(out.kept.map((k) => k.item.agentId ?? k.item.branch ?? path.basename(k.item.path)).sort(), [`${PREFIX}13`, "a-busy", `${PREFIX}8`].sort());
  assert.match(out.kept.find((k) => k.item.kind === "worktree").why, /uncommitted/);
  assert.match(out.kept.find((k) => k.item.branch === `${PREFIX}13`).why, /on no remote branch and in no merged PR/);
  assert.ok(!fs.existsSync(clean) && fs.existsSync(dirty));
  assert.ok(w.calls.includes("archive a-idle") && !w.calls.includes("archive a-busy"));
  const forced = w.remove(w.find(), true);
  assert.deepEqual(forced.kept, []);
  assert.ok(!fs.existsSync(dirty));
  assert.ok(w.calls.includes("stop a-busy") && w.calls.includes("archive a-busy"));
  assert.equal(git(w.root, "branch", "--list", `${PREFIX}13`).trim(), "");
});

test("orphan workspaces are archived, a project whose folder is gone is deleted, a project over a kept worktree is kept (AC-5)", (t) => {
  const w = world(t);
  const dirty = w.tree(8);
  w.dirty(dirty);
  const clean = w.tree(9);
  const gone = path.join(checkoutsDir(w.dir), "gone-run");
  const stranger = path.join(w.root, ".worktrees", "hand-made");
  fs.mkdirSync(stranger, { recursive: true });
  const old = new Date(NOW - 86_400_000).toISOString();
  // Paseo names the id `workspaceId` / `projectId` in its listings.
  w.lists.workspaces = [
    { workspaceId: "ws-dead", directory: gone, createdAt: old },
    { workspaceId: "ws-dirty", directory: dirty, createdAt: old },
    { workspaceId: "ws-clean", directory: clean, createdAt: old },
    { id: "ws-elsewhere", directory: path.join(w.tmp, "not-apm"), createdAt: old },
    { id: "ws-hand", directory: stranger, createdAt: old },
  ];
  w.lists.projects = [
    { projectId: "p-dead", path: gone, createdAt: old },
    { projectId: "p-dirty", path: dirty, createdAt: old },
    { projectId: "p-root", path: w.root, createdAt: old },
  ];
  w.snapshot();
  const found = w.find();
  assert.ok(["workspace:ws-dead", "workspace:ws-dirty", "workspace:ws-clean", "project:p-dead"].every((k) => kinds(found).includes(k)));
  assert.ok(!kinds(found).some((k) => k.includes("ws-elsewhere") || k.includes("p-root") || k.includes("undefined")));
  assert.deepEqual(found.notApm.map((n) => n.path), [stranger]);
  const out = w.remove(found);
  // A workspace is archived only once its folder is gone: over a kept worktree it stays.
  assert.ok(w.calls.includes("workspace archive ws-dead") && w.calls.includes("workspace archive ws-clean"));
  assert.ok(!w.calls.includes("workspace archive ws-dirty"));
  assert.match(out.kept.find((k) => k.item.workspaceId === "ws-dirty").why, /folder still exists/);
  assert.ok(w.calls.includes("project delete p-dead"));
  assert.ok(!w.calls.includes("project delete p-dirty"));
  assert.match(out.kept.find((k) => k.item.projectId === "p-dirty").why, /folder still exists/);
});

test("a request folder is claimed by an agent whose cwd is printed as ~/..., and a busy agent is never archived without --force", (t) => {
  const w = world(t, { reqAgents: [{ id: "req1", labels: { "apm.request": REPO }, cwd: "" }] });
  const req = path.join(w.requests, "drafting");
  fs.mkdirSync(req);
  w.lists.reqAgents[0].cwd = `~/${path.relative(os.homedir(), req)}`;
  const old = new Date(NOW - 86_400_000).toISOString();
  w.lists.agents = ["initializing", "idle"].map((status) => ({ id: `a-${status}`, status, labels: { "apm.run": `r-${status}`, "apm.issue": "7" }, createdAt: old, ...(status === "idle" ? { activeTurn: { id: 1 } } : {}) }));
  w.snapshot();
  const found = w.find();
  assert.deepEqual(kinds(found), ["agent:a-idle", "agent:a-initializing"]);
  const out = w.remove(found);
  assert.equal(out.removed.length, 0);
  assert.ok(!w.calls.some((c) => c.startsWith("archive")));
  assert.ok(fs.existsSync(req));
});

test("a maintainer's worktree beside the checkout does not make the shared parent APM's; removing a gone worktree prunes nothing else", (t) => {
  const w = world(t);
  const sibling = path.join(w.tmp, "apm-580");
  git(w.root, "worktree", "add", "-q", "-b", `${PREFIX}580`, sibling, "main");
  const otherRepoDir = path.join(w.tmp, "other-repo");
  const old = new Date(NOW - 86_400_000).toISOString();
  w.lists.projects = [{ projectId: "p-other", path: otherRepoDir, createdAt: old }];
  // A not-APM worktree whose folder is gone must keep its admin entry.
  const away = path.join(w.tmp, "away");
  git(w.root, "worktree", "add", "-q", "-b", "feature/away", away, "main");
  fs.rmSync(away, { recursive: true });
  w.snapshot();
  const found = w.find();
  assert.ok(!kinds(found).some((k) => k.includes("p-other")));
  const wtGone = w.tree(14);
  fs.rmSync(wtGone, { recursive: true });
  w.remove(w.find());
  assert.match(git(w.root, "worktree", "list", "--porcelain"), /feature\/away/);
  assert.doesNotMatch(git(w.root, "worktree", "list", "--porcelain"), /issue-14/);
});

test("a snapshot older than the bound is not trusted: nothing is listed or removed", (t) => {
  const w = world(t);
  const wt = w.tree(7);
  w.snapshot();
  const late = NOW + 11 * 60_000;
  assert.equal(findOrphans({ config: w.config, dir: w.dir, run: w.run, now: late, repo: REPO, requests: w.requests }), null);
  const out = cleanupOrphans({ config: w.config, dir: w.dir, run: w.run, now: late, repo: REPO, requests: w.requests });
  assert.equal(out.code, 2);
  assert.match(out.text, /too old/);
  assert.ok(fs.existsSync(wt));
  assert.match(orphansCheck(w.config, w.dir, w.run, { now: late, repo: REPO, requests: w.requests }).detail, /not checked: .*too old/);
});

test("the check runs in the preflight, so its warning reaches the panel's failed list (AC-6)", async (t) => {
  const { preflightChecks } = await import("../workflow/lib/preflight.mjs");
  const w = world(t);
  w.tree(7);
  w.snapshot();
  const probe = { run: w.run, exists: () => true, read: () => null, which: () => "/usr/bin/gh" };
  const results = preflightChecks({ config: w.config, dir: w.dir, probe, now: NOW, home: w.tmp });
  const orphans = results.find((r) => r.id === "orphans");
  assert.ok(orphans && !orphans.ok && orphans.level === "warn");
});

test("an item that became claimed between listing and removal is skipped (AC-7)", (t) => {
  const w = world(t);
  const wt = w.tree(7);
  w.snapshot();
  const found = w.find();
  w.snapshot([7]); // the issue was reopened while the command ran
  const out = w.remove(found, true);
  assert.deepEqual(out.removed, []);
  assert.match(out.kept[0].why, /became claimed/);
  assert.ok(fs.existsSync(wt));
});

test("cleanupOrphans reports what it removed and kept, and exits 1 when it kept something; null without a snapshot", (t) => {
  const w = world(t);
  assert.equal(cleanupOrphans({ config: w.config, dir: w.dir, run: w.run, now: NOW, repo: REPO, requests: w.requests }).code, 2);
  w.dirty(w.tree(8));
  w.snapshot();
  const out = cleanupOrphans({ config: w.config, dir: w.dir, run: w.run, now: NOW, repo: REPO, requests: w.requests });
  assert.equal(out.code, 1);
  assert.match(out.text, /kept .*issue-8.*uncommitted/);
});

// A finished run (on issue `issue`, else on a PR) that ended `agoMs` before NOW, with its checkout folder.
function endedRun(w, { state = "recorded", agoMs, issue = null, backend = { kind: "memory", agentId: "ag-v", workspaceId: "ws-v" } }) {
  const r = runs.newRun({ repo: REPO, issue, pr: issue ? null : 5, role: "verifier", startedBy: { kind: "engine" } }, NOW - agoMs - 1_000_000);
  r.state = state;
  r.backend = backend;
  const at = new Date(NOW - agoMs).toISOString();
  r.times = { ...r.times, ended: at, recorded: state === "recorded" ? at : null, updated: at };
  runs.createRun(w.dir, r, NOW);
  const target = checkoutDir(w.dir, r.run);
  fs.mkdirSync(target, { recursive: true });
  return target;
}
// The scan at a later time, with a snapshot taken then (an older one is not trusted).
const later = (w, now) => {
  writeSnapshot(w.dir, { v: SNAPSHOT_VERSION, at: new Date(now).toISOString(), issues: [], prs: [] });
  return findOrphans({ config: w.config, dir: w.dir, run: w.run, now, repo: REPO, requests: w.requests });
};

test("a run recorded a minute ago keeps its old checkout folder and workspace out of the list; later they show (AC-1, AC-2)", (t) => {
  const w = world(t);
  const target = endedRun(w, { agoMs: 60_000 });
  w.lists.workspaces = [{ workspaceId: "ws-v", directory: target, createdAt: new Date(NOW - 86_400_000).toISOString() }];
  w.snapshot();
  assert.deepEqual(kinds(w.find()), []);
  // The same record seen long after the run ended: the folder and its workspace are orphans.
  const name = path.basename(target);
  assert.deepEqual(kinds(later(w, NOW + 2 * ORPHAN_GRACE_MS)), [`folder:${name}`, "workspace:ws-v"]);
  // A checkout whose run record is gone is listed at once.
  fs.mkdirSync(path.join(checkoutsDir(w.dir), "no-record"));
  assert.ok(kinds(w.find()).includes("folder:no-record"));
});

test("a run that ended, ran on and was cancelled keeps its grace from its last change, not its first end (review finding 1)", (t) => {
  const w = world(t);
  const target = endedRun(w, { state: "cancelled", agoMs: 60_000 });
  const rec = runs.listRuns(w.dir)[0];
  runs.transition(w.dir, rec.run, "cancelled", { times: { ended: new Date(NOW - 3_600_000).toISOString() } }, NOW - 60_000);
  w.snapshot();
  assert.deepEqual(kinds(w.find()), []);
  assert.deepEqual(kinds(later(w, NOW + 2 * ORPHAN_GRACE_MS)), [`folder:${path.basename(target)}`]);
});

test("a failed run the engine keeps as revivable does not leave its checkout an orphan; an expired one does (AC-3)", (t) => {
  const w = world(t);
  const target = endedRun(w, { state: "failed", agoMs: 2 * 3_600_000 });
  w.snapshot();
  assert.deepEqual(kinds(w.find()), []);
  assert.deepEqual(kinds(later(w, NOW + 25 * 3_600_000)), [`folder:${path.basename(target)}`]);
});

test("a run checkout of an open issue is claimed by that issue; once the issue is closed it is an orphan (AC-4)", (t) => {
  const w = world(t);
  const target = endedRun(w, { agoMs: 3 * 3_600_000, issue: 40, backend: null });
  w.snapshot([40]);
  assert.deepEqual(kinds(w.find()), []);
  w.snapshot([]);
  assert.deepEqual(kinds(w.find()), [`folder:${path.basename(target)}`]);
});

// A closed issue's branch with one local commit (a.txt = `text`), the worktree gone, the remote branch never pushed.
function localCommit(w, n, text) {
  const wt = w.tree(n, { push: false });
  fs.writeFileSync(path.join(wt, "a.txt"), text);
  git(wt, "add", ".");
  git(wt, "commit", "-q", "-m", `work ${n}`);
  const head = git(wt, "rev-parse", "HEAD").trim();
  git(w.root, "worktree", "remove", "--force", wt);
  return head;
}

test("a branch whose changes were squash-merged is removed without force; an unmerged one is kept with both reasons (#612 AC-1, AC-2, AC-5)", (t) => {
  const w = world(t);
  localCommit(w, 20, "squashed");
  localCommit(w, 21, "unmerged");
  git(w.root, "merge", "--squash", `${PREFIX}20`);
  git(w.root, "commit", "-q", "-m", "squash 20");
  git(w.root, "push", "-q", "origin", "HEAD:main");
  git(w.root, "fetch", "-q", "origin");
  w.snapshot();
  // A merged PR of each branch exists, but its head is not the tip (a squash merge): the initial commit stands in.
  const init = git(w.root, "rev-list", "--max-parents=0", "main").trim();
  w.lists.merged = { [`${PREFIX}20`]: [init], [`${PREFIX}21`]: [init] };
  const out = w.remove(w.find());
  assert.deepEqual(out.removed.map((o) => o.branch), [`${PREFIX}20`]);
  assert.equal(git(w.root, "branch", "--list", `${PREFIX}20`).trim(), "");
  const why = out.kept.find((k) => k.item.branch === `${PREFIX}21`).why;
  assert.match(why, /commits are on no remote branch and in no merged PR/);
  assert.match(why, /changes are not on origin\/main/);
});

test("a branch inside a merged PR head is removed though main changed the same lines; a failed lookup keeps it (#612 AC-3)", (t) => {
  const w = world(t);
  const head = localCommit(w, 22, "mine");
  localCommit(w, 23, "mine too");
  fs.writeFileSync(path.join(w.root, "a.txt"), "other");
  git(w.root, "add", ".");
  git(w.root, "commit", "-q", "-m", "main edits a.txt");
  git(w.root, "push", "-q", "origin", "HEAD:main");
  git(w.root, "fetch", "-q", "origin");
  w.snapshot();
  w.lists.merged[`${PREFIX}22`] = [head];
  w.lists.merged[`${PREFIX}23`] = [head];
  w.lists.ghFails = true;
  const failed = w.remove(w.find());
  assert.deepEqual(failed.removed, []);
  assert.equal(failed.kept.length, 2);
  w.lists.ghFails = false;
  const out = w.remove(w.find());
  assert.deepEqual(out.removed.map((o) => o.branch), [`${PREFIX}22`]);
  assert.deepEqual(out.kept.map((k) => k.item.branch), [`${PREFIX}23`]);
  assert.match(out.kept[0].why, /changes are not on origin\/main/);
});

test("a change and its revert never published: equal trees do not remove the branch without a merged PR, nor when the lookup fails (#612 review)", (t) => {
  const w = world(t);
  const wt = w.tree(24, { push: false });
  fs.writeFileSync(path.join(wt, "a.txt"), "change");
  git(wt, "add", ".");
  git(wt, "commit", "-q", "-m", "change");
  git(wt, "rm", "-q", "a.txt");
  git(wt, "commit", "-q", "-m", "revert");
  git(w.root, "worktree", "remove", "--force", wt);
  w.snapshot();
  const none = w.remove(w.find());
  assert.deepEqual(none.removed, []);
  assert.match(none.kept[0].why, /no merged PR/);
  w.lists.ghFails = true;
  assert.deepEqual(w.remove(w.find()).removed, []);
  assert.notEqual(git(w.root, "branch", "--list", `${PREFIX}24`).trim(), "");
});
