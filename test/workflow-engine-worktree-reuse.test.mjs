// An implementer starts in the worktree that already holds the issue branch: the lookup, the launcher's
// worktree spec, the stall for the primary checkout, the leftover report, the retried create and the Paseo calls.
// Temporary git repositories and fake backends only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { paseoBackend } from "../workflow/lib/engine/backends/test-support.mjs";
import { cliEngine } from "../workflow/lib/engine/cli.mjs";
import { readBinding } from "../workflow/lib/engine/implementers.mjs";
import { queueStart, startJob, worktreeFor } from "../workflow/lib/engine/launcher.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { readStalls } from "../workflow/lib/engine/stalls.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { defaultGit, findIssueWorktree, reuseText, worktreeLeftovers } from "../workflow/lib/engine/worktrees.mjs";
import { confineWorktree } from "../workflow/lib/engine/confine.mjs";
import { WORKTREE_SETTINGS } from "../workflow/lib/providers/index.mjs";
import { planItem } from "./plan-helper.mjs";

const OPTS = { canonical: "b", run: "r" };

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const tmp = (t, prefix = "apm-wt-reuse-") => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// A repository with a commit, an origin-less remote ref and linked worktrees for the given branches.
function repo(t, branches = []) {
  const root = path.join(tmp(t), "main");
  fs.mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, "a.txt"), "a\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "first");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  const trees = {};
  for (const branch of branches) {
    trees[branch] = path.join(path.dirname(root), branch.replaceAll("/", "_"));
    git(root, "worktree", "add", "-q", "-b", branch, trees[branch]);
  }
  return { root, trees };
}

test("lookup: the exact or dashed branch name in a linked worktree; the exact name wins; the primary checkout is named", (t) => {
  const { root, trees } = repo(t, ["agent-issue-7", "agent/issue-8", "agent-issue-8"]);
  assert.deepEqual(findIssueWorktree(defaultGit, root, "agent/issue-", 7), { kind: "linked", path: trees["agent-issue-7"], branch: "agent-issue-7" });
  assert.equal(findIssueWorktree(defaultGit, root, "agent/issue-", 8).path, trees["agent/issue-8"]);
  assert.equal(findIssueWorktree(defaultGit, root, "agent/issue-", 9), null);
  assert.equal(findIssueWorktree(defaultGit, root, "agent/issue-", null), null);
  git(root, "checkout", "-q", "-b", "agent/issue-9");
  assert.deepEqual(findIssueWorktree(defaultGit, root, "agent/issue-", 9), { kind: "primary", branch: "agent/issue-9" });
});

test("lookup: a worktree whose folder is gone is skipped, and git failing means none", (t) => {
  const { root, trees } = repo(t, ["agent/issue-5"]);
  fs.rmSync(trees["agent/issue-5"], { recursive: true });
  assert.equal(findIssueWorktree(defaultGit, root, "agent/issue-", 5), null);
  const failing = () => {
    throw new Error("not a git repository");
  };
  assert.equal(findIssueWorktree(failing, root, "agent/issue-", 5), null);
});

test("leftovers: uncommitted files and unpushed commits are counted and named; nothing is reset, stashed or removed", (t) => {
  const { root, trees } = repo(t, ["agent/issue-6"]);
  const wt = trees["agent/issue-6"];
  fs.writeFileSync(path.join(wt, "b.txt"), "b\n");
  git(wt, "add", "b.txt");
  git(wt, "commit", "-q", "-m", "unpushed work");
  fs.writeFileSync(path.join(wt, "a.txt"), "changed\n");
  fs.writeFileSync(path.join(wt, "new.txt"), "untracked\n");
  git(root, "stash", "list");
  const before = [git(wt, "status", "--porcelain"), git(wt, "rev-parse", "HEAD"), git(root, "stash", "list")];
  const left = worktreeLeftovers(defaultGit, wt);
  assert.deepEqual(left.files.sort(), ["a.txt", "new.txt"]);
  assert.equal(left.commits.length, 1);
  assert.match(left.commits[0], /unpushed work$/);
  assert.deepEqual([git(wt, "status", "--porcelain"), git(wt, "rev-parse", "HEAD"), git(root, "stash", "list")], before, "git state is unchanged");
  assert.equal(fs.readFileSync(path.join(wt, "new.txt"), "utf8"), "untracked\n");
  const text = reuseText({ branch: "agent/issue-6", ...left }, OPTS).join("\n");
  assert.match(text, /Uncommitted files \(2\): .*a\.txt/);
  assert.match(text, /Commits on no remote branch \(1\): .*unpushed work/);
  assert.match(text, /never reset, stash or delete/);
  assert.deepEqual(worktreeLeftovers(defaultGit, path.join(root, "nope")).files, undefined);
  assert.match(reuseText({ branch: "b", error: "boom" }, OPTS).join("\n"), /could not read its state \(boom\)/);
  const many = reuseText({ branch: "b", files: Array.from({ length: 12 }, (_, i) => `f${i}`), commits: [] }, OPTS).join("\n");
  assert.match(many, /\(12\): f0, .*f9, and 2 more/);
});

test("launcher: a linked worktree wins over every checkout mode, with or without a PR; the primary checkout blocks; none is as before", () => {
  const config = { ...base, root: "/repo" };
  const linked = { kind: "linked", path: "/wt/hand", branch: "agent/issue-12" };
  const existing = { key: "issue-12", spec: { mode: "existing", path: "/wt/hand", branch: "agent/issue-12" } };
  assert.deepEqual(worktreeFor({ role: "implementer", issue: 12 }, config, { findWorktree: () => linked }), existing);
  assert.deepEqual(worktreeFor({ role: "implementer", issue: 12, pr: 30 }, config, { findWorktree: () => linked }), existing);
  const blocked = worktreeFor({ role: "implementer", issue: 12, pr: 30 }, config, { findWorktree: () => ({ kind: "primary", branch: "agent/issue-12" }) });
  assert.equal(blocked.spec, null);
  assert.match(blocked.blocked, /agent\/issue-12 is checked out in the primary checkout/);
  assert.match(blocked.blocked, /Switch the primary checkout to another branch/);
  assert.doesNotMatch(blocked.blocked, /\/repo/, "no local path in the reason");
  assert.deepEqual(worktreeFor({ role: "implementer", issue: 12, pr: 30 }, config, { findWorktree: () => null }), { key: "issue-12", spec: { mode: "checkout-pr", prNumber: 30 } });
  assert.deepEqual(worktreeFor({ role: "implementer", issue: 12 }, config, { findWorktree: () => null }), { key: "issue-12", spec: { mode: "branch-off", newBranch: "agent/issue-12" } });
  // Only the implementer uses the issue worktree.
  assert.equal(worktreeFor({ role: "verifier", issue: 12, pr: 30 }, config, { findWorktree: () => linked }).spec.mode, "checkout-pr");
});

const snap = () => ({
  v: 1, repo: "acme/widgets", at: "2026-12-06T10:00:00Z", defaultBranch: "main",
  issues: [{ number: 12, title: "Export button", body: "", labels: [{ name: "Working" }, { name: "Size:S" }], items: [planItem()], complete: true }],
  prs: [],
});

function engineFor(t, launcherDeps) {
  const dir = tmp(t, "apm-wt-state-");
  writeSnapshot(dir, snap());
  const backend = memoryBackend();
  const config = { ...base, root: "/repo", dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 2 } } };
  let clock = Date.parse("2026-12-06T10:00:00Z");
  const engine = { ...cliEngine(config, null, dir, { refresh: false, backend, launcherDeps: { branchExists: () => false, ...launcherDeps } }), repo: "acme/widgets", now: () => clock };
  return { dir, engine, backend, advance: (ms) => (clock += ms) };
}

test("engine: the session starts in the reused worktree, its leftovers are in the turn text and one event, and the folder is confined first", async (t) => {
  const wt = tmp(t);
  const { dir, engine, backend } = engineFor(t, {
    findWorktree: () => ({ kind: "linked", path: wt, branch: "agent/issue-12" }),
    readLeftovers: () => ({ files: ["x.txt", "y.txt"], commits: ["abc1234 half done"] }),
  });
  const create = backend.create.bind(backend);
  const confined = [];
  backend.create = (spec) => create(spec.labels["apm.role"] !== "implementer" ? spec : { ...spec, preConfine: (d) => (confined.push(d), spec.preConfine(d)) });
  queueStart(dir, startJob({ role: "implementer", target: "12" }));
  const started = await tick(engine);
  assert.deepEqual(started.errors, []);
  const run = runs.readRun(dir, started.started[0].run);
  const agent = backend.byRun(run.run);
  assert.deepEqual(agent.spec.worktree, { mode: "existing", path: wt, branch: "agent/issue-12" });
  assert.equal(run.cwd, wt, "the session's folder is that worktree");
  assert.deepEqual(confined, [wt], "the role's settings are written in the reused worktree, before the agent exists");
  assert.match(agent.spec.prompt, /Uncommitted files \(2\): x\.txt, y\.txt/);
  assert.match(agent.spec.prompt, /Commits on no remote branch \(1\): abc1234 half done/);
  const events = readEvents(dir).filter((e) => e.kind === "worktree.reused");
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].issue, events[0].run, events[0].branch, events[0].fileCount, events[0].commitCount], [12, run.run, "agent/issue-12", 2, 1]);
  assert.deepEqual(events[0].files, ["x.txt", "y.txt"]);
  assert.equal(readBinding(filesState(dir), 12).worktree, wt);
  assert.deepEqual(run.startIntent ?? null, null);
});

test("engine: with the issue branch in the primary checkout no agent is created; the issue stalls with the fix and no recovery counts", async (t) => {
  const { dir, engine, backend } = engineFor(t, { findWorktree: () => ({ kind: "primary", branch: "agent/issue-12" }) });
  queueStart(dir, startJob({ role: "implementer", target: "12" }));
  const result = await tick(engine);
  assert.deepEqual(result.errors, []);
  assert.deepEqual([...backend.agents.values()].filter((a) => a.labels["apm.role"] === "implementer"), [], "no implementer was created");
  // The fixture's Working issue has no agent, so the engine tries it twice in this tick; no try leaves a live run.
  const attempts = runs.listRuns(dir).filter((r) => r.role === "implementer");
  assert.ok(attempts.length >= 1);
  assert.ok(attempts.every((r) => ["cancelled", "lost"].includes(r.state)), "no implementer run is left live");
  assert.ok(attempts.some((r) => r.state === "cancelled"));
  const b = readBinding(filesState(dir), 12);
  assert.match(b.stall.reason, /agent\/issue-12 is checked out in the primary checkout/);
  assert.equal(b.counts.recoveries, 0, "no recovery is counted");
  assert.equal(b.inbox.length, 1, "the waiting events are kept");
  const stall = readStalls(filesState(dir)).find((s) => s.kind === "implementer");
  assert.equal(stall.notStarted, true);
  assert.equal(stall.issue, 12);
});

test("engine: with no such worktree the spec and the backend call are as before", async (t) => {
  const { dir, engine, backend } = engineFor(t, { findWorktree: () => null });
  queueStart(dir, startJob({ role: "implementer", target: "12" }));
  await tick(engine);
  const agent = [...backend.agents.values()].find((a) => a.labels["apm.role"] === "implementer");
  assert.deepEqual(agent.spec.worktree, { mode: "branch-off", newBranch: "agent/issue-12" });
  assert.equal(readEvents(dir).some((e) => e.kind === "worktree.reused"), false);
  assert.doesNotMatch(agent.spec.prompt, /already holds branch/);
});

test("launcher: a retried create uses the worktree spec of the first attempt, whatever git lists now", (t) => {
  const { engine } = engineFor(t, { findWorktree: () => ({ kind: "linked", path: "/wt/other", branch: "agent/issue-12" }), readLeftovers: () => ({ files: [], commits: [] }) });
  const job = { role: "implementer", issue: 12 };
  const stored = { key: "issue-12", spec: { mode: "branch-off", newBranch: "agent/issue-12" } };
  const retried = engine.launcher.build(job, { job: { phase: "implement" } }, { run: "r1", startIntent: { worktree: stored } });
  assert.deepEqual(retried.worktree, stored.spec);
  assert.equal(retried.reused, undefined);
  const first = engine.launcher.build(job, { job: { phase: "implement" } }, { run: "r1" });
  assert.equal(first.worktree.mode, "existing");
  const again = engine.launcher.build(job, { job: { phase: "implement" } }, { run: "r1", startIntent: { worktree: { key: "issue-12", spec: first.worktree } } });
  assert.deepEqual(again.worktree, first.worktree);
});

// A fake Paseo API with the calls an existing worktree makes.
function fakePaseo({ workspaces = {}, agents = [] } = {}) {
  const calls = [];
  const api = {
    calls,
    projects: { list: async () => ({ projects: [{ projectId: "p-repo", projectRootPath: "/repo" }, { projectId: "p-other", projectRootPath: "/elsewhere" }] }) },
    agents: {
      list: async (o) => ({ entries: agents.filter((a) => Object.entries(o.filter?.labels ?? {}).every(([k, v]) => a.labels?.[k] === v)).map((agent) => ({ agent })), pageInfo: { hasMore: false } }),
      create: async (o) => (calls.push(["agents.create", o]), { id: "x" }),
      ref: () => ({ timeline: {} }),
    },
    workspaces: {
      create: async (o) => {
        calls.push(["create-workspace", o]);
        workspaces.new = { id: "wks-new", workspaceDirectory: o.source.path, archivingAt: null };
        return { id: "wks-new", directory: o.source.path };
      },
      ref: (id) => ({
        refresh: async () => workspaces[id === "wks-new" ? "new" : id] ?? null,
        setTitle: async () => ({}),
        agents: { create: async (o) => (calls.push(["create-in", id, o]), { id: "agent-1", workspaceId: id, cwd: workspaces[id === "wks-new" ? "new" : id]?.workspaceDirectory ?? null }) },
      }),
    },
    providers: { listModels: async () => ({ models: [{ id: "m", isDefault: true }] }), listModes: async () => ({ modes: [{ id: "acceptEdits" }] }) },
  };
  return api;
}
const specFor = (extra = {}) => ({
  run: "r1", title: "t", cwd: "/repo", worktree: { mode: "existing", path: "/wt/hand", branch: "agent/issue-12" }, worktreeKey: "issue-12",
  provider: "claude", model: "", mode: "accept-edits", prompt: "go",
  labels: { "apm.repo": "acme/widgets", "apm.run": "r1" }, metadata: {}, idempotencyKey: "r1", ...extra,
});

test("paseo: an existing worktree is opened as a directory workspace of the repository's project, confined first, with no checkout", async () => {
  const api = fakePaseo();
  const order = [];
  const handle = await paseoBackend(api).create(specFor({ preConfine: (dir) => order.push(`confine:${dir}`) }));
  const ws = api.calls.find((c) => c[0] === "create-workspace")[1];
  assert.deepEqual(ws.source, { kind: "directory", path: "/wt/hand", projectId: "p-repo" });
  assert.equal(ws.idempotencyKey, "r1:workspace");
  assert.deepEqual(order, ["confine:/wt/hand"]);
  assert.equal(api.calls.some((c) => c[0] === "agents.create"), false);
  assert.equal(api.calls.some((c) => JSON.stringify(c).includes("checkout") || JSON.stringify(c).includes("branch-off")), false, "no worktree checkout is requested");
  assert.equal(handle.cwd, "/wt/hand");
});

test("paseo: a labelled live workspace is reused only when it is the same folder", async () => {
  const labels = { "apm.repo": "acme/widgets", "apm.worktree": "issue-12" };
  const same = fakePaseo({ workspaces: { "wks-1": { id: "wks-1", workspaceDirectory: "/wt/hand", archivingAt: null } }, agents: [{ id: "old", workspaceId: "wks-1", labels, updatedAt: "2026-12-06T10:00:00Z" }] });
  await paseoBackend(same).create(specFor());
  assert.equal(same.calls.some((c) => c[0] === "create-workspace"), false);
  assert.equal(same.calls.find((c) => c[0] === "create-in")[1], "wks-1");
  const other = fakePaseo({ workspaces: { "wks-1": { id: "wks-1", workspaceDirectory: "/wt/issue-12", archivingAt: null } }, agents: [{ id: "old", workspaceId: "wks-1", labels, updatedAt: "2026-12-06T10:00:00Z" }] });
  await paseoBackend(other).create(specFor());
  assert.equal(other.calls.find((c) => c[0] === "create-workspace")[1].source.path, "/wt/hand");
  assert.equal(other.calls.find((c) => c[0] === "create-in")[1], "wks-new");
});

test("paseo: no project for the primary checkout is an error, not a new project", async () => {
  const api = fakePaseo();
  api.projects.list = async () => ({ projects: [] });
  await assert.rejects(paseoBackend(api).create(specFor()), /no project for the repository's primary checkout/);
  assert.equal(api.calls.some((c) => c[0] === "create-workspace"), false);
});

test("a turn the bound session takes carries no reuse text and reads nothing from the folder", (t) => {
  const reads = [];
  const { engine } = engineFor(t, { findWorktree: () => ({ kind: "linked", path: "/wt/hand", branch: "agent/issue-12" }), readLeftovers: (d) => (reads.push(d), { files: ["x"], commits: [] }) });
  const built = engine.launcher.build({ role: "implementer", issue: 12 }, { job: { phase: "revise" } }, { run: "r2" });
  assert.deepEqual(reads, [], "build reads no leftovers");
  assert.doesNotMatch(built.prompt, /Reused worktree/);
  assert.match(built.prompt, /on branch agent\/issue-12\./);
  const fresh = engine.launcher.reuse(built, { issue: 12 }, { run: "r2" });
  assert.deepEqual(reads, ["/wt/hand"]);
  assert.match(fresh.prompt, /## Reused worktree/);
  assert.match(fresh.prompt, /Uncommitted files \(1\): x\./);
  // A stored read (an earlier attempt) is used as it is.
  const again = engine.launcher.reuse(built, { issue: 12 }, { run: "r2" }, { path: "/wt/hand", branch: "agent/issue-12", files: ["old"], commits: [] });
  assert.match(again.prompt, /Uncommitted files \(1\): old\./);
  assert.equal(reads.length, 1);
});

test("a dashed branch: the prompt names the branch the session is on and says where to push", (t) => {
  const { engine } = engineFor(t, { findWorktree: () => ({ kind: "linked", path: "/wt/dash", branch: "agent-issue-12" }), readLeftovers: () => ({ files: [], commits: [] }) });
  const built = engine.launcher.build({ role: "implementer", issue: 12 }, { job: { phase: "implement" } }, { run: "r3" });
  assert.match(built.prompt, /on branch agent-issue-12\./);
  assert.match(engine.launcher.reuse(built, { issue: 12 }, { run: "r3" }).prompt, /git push origin HEAD:agent\/issue-12/);
  assert.doesNotMatch(reuseText({ branch: "agent/issue-12", files: [], commits: [] }, { canonical: "agent/issue-12", run: "r" }).join("\n"), /git push origin/);
});

test("a create that waits keeps the worktree and what the folder held; a retry uses them, whatever git lists then", async (t) => {
  const first = tmp(t);
  const second = tmp(t);
  let held = first;
  const reads = [];
  const { dir, engine, backend, advance } = engineFor(t, { findWorktree: () => ({ kind: "linked", path: held, branch: "agent/issue-12" }), readLeftovers: (d) => (reads.push(d), { files: ["mine.txt"], commits: [] }) });
  const create = backend.create.bind(backend);
  let lost = true;
  backend.create = (spec) => {
    if (spec.labels["apm.role"] === "implementer" && lost) {
      lost = false;
      throw new Error("websocket disconnect");
    }
    return create(spec);
  };
  queueStart(dir, startJob({ role: "implementer", target: "12" }));
  await tick(engine);
  const waiting = runs.listRuns(dir).find((r) => r.role === "implementer" && r.state === "starting");
  assert.deepEqual(waiting.startIntent.worktree, { key: "issue-12", spec: { mode: "existing", path: first, branch: "agent/issue-12" } });
  assert.deepEqual(waiting.startIntent.reused.files, ["mine.txt"]);
  held = second; // the maintainer moved the branch meanwhile
  advance(31_000); // the first start retry waits 30 s
  await tick(engine);
  const agent = [...backend.agents.values()].find((a) => a.labels["apm.role"] === "implementer");
  assert.equal(agent.spec.worktree.path, first, "the retry sends the first attempt's source");
  assert.deepEqual(reads, [first], "the folder is read once, before the first attempt");
  assert.equal(readEvents(dir).filter((e) => e.kind === "worktree.reused").length, 1);
});

test("an agent created whose reply was lost is adopted with its worktree.reused event", async (t) => {
  const { dir, engine, backend } = engineFor(t, {});
  const rec = runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", backend: { kind: "memory" } }, engine.now());
  runs.createRun(dir, rec, engine.now());
  runs.transition(dir, rec.run, "starting", {}, engine.now());
  runs.updateRun(dir, rec.run, { startIntent: { job: { role: "implementer", issue: 12 }, decision: {}, worktree: { key: "issue-12", spec: { mode: "existing", path: "/wt/x", branch: "agent/issue-12" } }, reused: { path: "/wt/x", branch: "agent/issue-12", files: ["a"], commits: [] } } }, engine.now());
  backend.create({ labels: { "apm.repo": "acme/widgets", "apm.run": rec.run }, idempotencyKey: rec.run });
  await tick(engine);
  const events = readEvents(dir).filter((e) => e.kind === "worktree.reused");
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].run, events[0].fileCount, events[0].files], [rec.run, 1, ["a"]]);
});

test("confinement of a reused worktree copies aside the owner's files it would replace or delete", (t) => {
  const { root, trees } = repo(t, ["agent/issue-12"]);
  const wt = trees["agent/issue-12"];
  const config = { ...base, root, dispatch: { ...base.dispatch, provider: "codex", providers: [], roles: {} } };
  const rules = path.join(wt, ".codex", "rules");
  fs.mkdirSync(rules, { recursive: true });
  fs.writeFileSync(path.join(rules, "mine.rules"), "prefix_rule(\"mine\")\n");
  const backupDir = path.join(wt, ".apm", "tmp", "backup", "r1");
  const confined = confineWorktree(config, { role: "implementer", provider: "codex" }, wt, { backupDir });
  assert.deepEqual(confined.problems, []);
  assert.deepEqual(confined.backedUp, [path.join(".codex", "rules", "mine.rules")]);
  assert.equal(fs.readFileSync(path.join(backupDir, ".codex", "rules", "mine.rules"), "utf8"), "prefix_rule(\"mine\")\n");
  assert.equal(fs.existsSync(path.join(rules, "mine.rules")), false);
  const settings = path.join(wt, WORKTREE_SETTINGS.find((f) => f.includes("claude")));
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ permissions: { allow: ["Bash(mine:*)"] } }));
  const c2 = confineWorktree(config, { role: "implementer", provider: "claude" }, wt, { backupDir });
  assert.deepEqual(c2.problems, []);
  assert.equal(c2.backedUp.length, 1);
  assert.match(fs.readFileSync(path.join(backupDir, c2.backedUp[0]), "utf8"), /Bash\(mine:\*\)/);
  assert.equal(confineWorktree(config, { role: "implementer", provider: "claude" }, wt).backedUp, undefined, "no backup folder: nothing is copied");
});

test("a retried create confines the same run again and the backup keeps the owner's original", (t) => {
  const { root, trees } = repo(t, ["agent/issue-12"]);
  const wt = trees["agent/issue-12"];
  const config = { ...base, root, dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {} } };
  const settings = path.join(wt, WORKTREE_SETTINGS.find((f) => f.includes("claude")));
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ permissions: { allow: ["Bash(mine:*)"] } }));
  const backupDir = path.join(wt, ".apm", "tmp", "backup", "r1");
  const first = confineWorktree(config, { role: "implementer", provider: "claude" }, wt, { backupDir });
  const again = confineWorktree(config, { role: "implementer", provider: "claude" }, wt, { backupDir });
  assert.deepEqual(again.backedUp, first.backedUp);
  assert.match(fs.readFileSync(path.join(backupDir, first.backedUp[0]), "utf8"), /Bash\(mine:\*\)/, "the second pass did not copy the engine's own file over it");
});
