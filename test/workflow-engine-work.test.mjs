// Pausing and resuming one piece of work (engine/work.mjs): the hold, the stopped runs, the binding's pause flag, the
// Blocked state and its comment, admission while paused, and the resume.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import * as v2 from "../workflow/lib/config/commands.mjs";
import { pausedWork } from "../workflow/lib/config/runtime.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { admit, gatherAdmitContext } from "../workflow/lib/engine/admit.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import * as impl from "../workflow/lib/engine/implementers.mjs";
import { panelState } from "../workflow/lib/engine/panel.mjs";
import { createRun, listRuns, newRun, readRun, transition, updateRun } from "../workflow/lib/engine/runs.mjs";
import { readReview } from "../workflow/lib/engine/reviews.mjs";
import { readEvents, writeJson } from "../workflow/lib/engine/store.mjs";
import { readQueue } from "../workflow/lib/engine/tick.mjs";
import { enqueueJobs } from "../workflow/lib/engine/queue.mjs";
import { collect } from "../workflow/lib/engine/delivery.mjs";
import { pausedEntry, readWorks, requestWork, workCommand, workStep } from "../workflow/lib/engine/work.mjs";
import { defaultGit, listWorktrees } from "../workflow/lib/engine/worktrees.mjs";
import { formatSummary, summarize } from "../workflow/lib/status.mjs";
import { planItem } from "./plan-helper.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const config = { ...parseConfig(template.replace("[octocat]", "[alice]")).config };
const T0 = Date.parse("2026-12-12T10:00:00Z");
const H1 = "1".repeat(40);
const issueObj = (number, labels) => ({ number, title: `Issue ${number}`, body: "", labels: labels.map((name) => ({ name })), items: [planItem()], complete: true });
const prObj = (number, issue) => ({ number, title: `PR ${number}`, isDraft: false, author: { login: "bot" }, headRefName: `agent/issue-${issue}`, baseRefName: "main", headRefOid: H1, labels: [], comments: [], reviewItems: [], complete: true });

function setup(t, { labels = ["Working"] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-work-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-work-home-"));
  t.after(() => [dir, home].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  let clock = T0;
  const now = () => clock;
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: home, HOME: "/nonexistent" }, now });
  const mem = memoryBackend();
  const calls = [];
  const mergeGh = { setState: (n, _states, state) => calls.push(["state", n, state]), comment: (n, body) => calls.push(["comment", n, body]), gh: () => {} };
  const snap = { v: 1, repo: "acme/widgets", at: new Date(T0).toISOString(), defaultBranch: "main", issues: [issueObj(12, labels)], prs: [prObj(30, 12)] };
  const engine = { dir, state: filesState(dir), config, store, now, backends: { memory: mem }, mergeGh };
  // A running implementer turn on issue 12 (PR 30) and a running verifier on the PR.
  const live = (role, ref) => {
    const handle = mem.create({ labels: { "apm.run": role }, idempotencyKey: role });
    const r = newRun({ repo: "acme/widgets", ...ref, role, provider: "claude", backend: { kind: "memory" } }, now());
    createRun(dir, r, now());
    transition(dir, r.run, "starting", {}, now());
    transition(dir, r.run, "running", { backend: handle }, now());
    return { run: r.run, handle };
  };
  const impRun = live("implementer", { issue: 12, pr: 30 });
  const verRun = live("verifier", { issue: 12, pr: 30 });
  impl.postEvent(filesState(dir), 12, { key: "revise:x", kind: "revise", head: H1, source: "verifier", text: "fix it", pr: 30 }, now());
  impl.beginTurn(filesState(dir), 12, { run: impRun.run, kind: "revise", head: H1, events: impl.readBinding(filesState(dir), 12).inbox, pr: 30 }, now());
  return { dir, store, mem, engine, snap, calls, impRun, verRun, tick: (ms) => (clock += ms) };
}

const reasons = (s, job) => admit(job, gatherAdmitContext(config, s.dir, { store: s.store, job, now: T0, issue: s.snap.issues[0], openIssues: new Set([12]) })).reasons;

test("pause: runs stopped and archived, queue dropped, hold up, binding paused, issue Blocked with a comment", async (t) => {
  const s = setup(t);
  enqueueJobs(s.dir, [{ role: "verifier", issue: 12, pr: 30 }, { role: "reviewer", issue: null, pr: 30, review: { slot: 0 } }, { role: "planner", issue: 99 }], T0);
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "wrong direction" }, T0);
  const out = await workStep(s.engine, s.snap);
  assert.deepEqual(out, [{ issue: 12, action: "pause", done: true }]);
  assert.deepEqual(readWorks(s.dir), []);
  // Both runs ended, their agents archived; the workspace is not touched.
  for (const r of [s.impRun, s.verRun]) {
    assert.equal(readRun(s.dir, r.run).state, "cancelled");
    assert.equal(s.mem.status(r.handle).archived, true);
  }
  // The queued jobs on the issue and the PR are gone, another issue's job stays.
  assert.deepEqual(readQueue(s.dir).map((q) => q.job.role), ["planner"]);
  const hold = pausedEntry(s.store, 12);
  assert.deepEqual([hold.kind, hold.issue, hold.pr, hold.by, hold.reason, hold.stopped.map((x) => x.role).sort()], ["hold", 12, 30, "alice", "wrong direction", ["implementer", "verifier"]]);
  const b = impl.readBinding(filesState(s.dir), 12);
  assert.equal(b.paused.by, "alice");
  assert.equal(b.turn, null, "the stopped turn is not running");
  assert.equal(b.inbox.length, 1, "its events went back to the inbox");
  assert.equal(b.counts.recoveries, 0, "a pause is not a recovery");
  assert.equal(b.stall, null);
  assert.deepEqual(s.calls, [["state", 12, "Blocked"], ["comment", 12, "<!-- apm:paused -->\npaused by alice: wrong direction"]]);
  assert.ok(readEvents(s.dir, { kind: "work.pause" }).length);
});

test("pause: a stopped reviewer goes back to pending on a new attempt, not to missing with a stall", async (t) => {
  const s = setup(t);
  const handle = s.mem.create({ labels: { "apm.run": "rev" }, idempotencyKey: "rev" });
  const r = newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "reviewer", provider: "claude", backend: { kind: "memory" }, startedBy: { kind: "engine", cause: "review:pr-30:0:0" } }, T0);
  createRun(s.dir, r, T0);
  transition(s.dir, r.run, "starting", {}, T0);
  transition(s.dir, r.run, "running", { backend: handle }, T0);
  fs.mkdirSync(path.join(s.dir, "reviews"));
  writeJson(path.join(s.dir, "reviews", "pr-30.json"), { v: 1, pr: 30, issue: 12, h0: H1, planned: 1, slots: [{ i: 0, focus: "x", paths: [], status: "running", attempts: 0, providers: ["claude"], run: null, findings: [], summary: null, by: null }] });
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "stop" }, T0);
  await workStep(s.engine, s.snap);
  assert.equal(readRun(s.dir, r.run).state, "cancelled");
  const [slot] = readReview(filesState(s.dir), 30).slots;
  assert.deepEqual([slot.status, slot.attempts, slot.budget], ["pending", 1, 2]);
});

test("pause: admission refuses every role on the issue and on the PR alone; the paused binding takes no slot", async (t) => {
  const s = setup(t);
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "stop" }, T0);
  await workStep(s.engine, s.snap);
  for (const job of [{ role: "implementer", issue: 12, pr: 30, phase: "revise" }, { role: "verifier", issue: null, pr: 30 }, { role: "reviewer", issue: null, pr: 30, review: { slot: 0 } }, { role: "planner", issue: 12 }]) {
    assert.ok(reasons(s, job).some((r) => r.startsWith("held: ")), `${job.role} is refused`);
  }
  assert.equal(impl.bindingWaits(impl.readBinding(filesState(s.dir), 12)), true);
  assert.deepEqual(impl.activeBindings(filesState(s.dir), []), []);
});

test("pause: a paused binding's lost turn opens no stall and counts no recovery", async (t) => {
  const s = setup(t);
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "stop" }, T0);
  await workStep(s.engine, s.snap);
  for (let i = 0; i < 4; i += 1) impl.requeueTurn(filesState(s.dir), readRun(s.dir, s.impRun.run), "lost", T0);
  const b = impl.readBinding(filesState(s.dir), 12);
  assert.equal(b.stall, null);
  assert.equal(b.counts.recoveries, 0);
});

test("pause: a request that cannot finish stays pending with its error and is carried out again", async (t) => {
  const s = setup(t);
  s.engine.mergeGh = { setState: () => { throw new Error("GitHub said no"); }, comment: () => {} };
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "stop" }, T0);
  const first = await workStep(s.engine, s.snap);
  assert.deepEqual([first[0].done, first[0].error], [false, "GitHub said no"]);
  assert.equal(readWorks(s.dir)[0].error, "GitHub said no");
  assert.ok(pausedEntry(s.store, 12), "the hold is already up");
  s.engine.mergeGh = { setState: (...a) => s.calls.push(["state", a[0], a[2]]), comment: (n) => s.calls.push(["comment", n]) };
  const again = await workStep(s.engine, s.snap);
  assert.equal(again[0].done, true);
  assert.equal(s.store.runtime({ kind: "hold" }).length, 1, "one hold, not two");
  assert.deepEqual(s.calls.map((c) => c[0]), ["state", "comment"]);
});

test("pause: while GitHub is rate limited the hold is up and the runs stop; Blocked follows later", async (t) => {
  const s = setup(t);
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "stop" }, T0);
  const out = await workStep(s.engine, s.snap, { rateLimited: true });
  assert.equal(out[0].done, false);
  assert.ok(pausedEntry(s.store, 12));
  assert.equal(readRun(s.dir, s.impRun.run).state, "cancelled");
  assert.deepEqual(s.calls, []);
  assert.equal((await workStep(s.engine, s.snap))[0].done, true);
  assert.equal(s.calls[0][2], "Blocked");
});

test("resume: unpauses the binding, approves a replacement for the stopped turn, restores Ready, lifts the hold last", async (t) => {
  const s = setup(t);
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "stop" }, T0);
  await workStep(s.engine, s.snap);
  s.calls.length = 0;
  requestWork(s.dir, { action: "resume", issue: 12, by: "alice" }, T0 + 1000);
  assert.deepEqual(await workStep(s.engine, s.snap), [{ issue: 12, action: "resume", done: true }]);
  const b = impl.readBinding(filesState(s.dir), 12);
  assert.equal(b.paused, undefined);
  assert.equal(b.replaceApproved.by, "alice", "the archived session is replaced on the same model");
  assert.equal(b.inbox.length, 1, "the turn's events wait for the next turn");
  assert.equal(pausedEntry(s.store, 12), null);
  assert.deepEqual(s.store.runtime({ kind: "hold" }), []);
  assert.deepEqual(s.calls.map((c) => [c[0], c[2]?.slice?.(0, 20)]), [["state", "Ready"], ["comment", "<!-- apm:resumed -->"]]);
  assert.equal(impl.bindingWaits(b), false, "a binding with work in its inbox is active again");
});

test("resume: a standby implementer gets a continuation event; work waiting in PendingReview goes back there", async (t) => {
  const s = setup(t, { labels: ["PendingReview"] });
  // Standby: the turn ended before the pause.
  impl.endTurn(filesState(s.dir), 12, s.impRun.run, "awaiting-approval", T0);
  transition(s.dir, s.impRun.run, "ended", {}, T0);
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "stop" }, T0);
  await workStep(s.engine, s.snap);
  assert.equal(pausedEntry(s.store, 12).state, "PendingReview");
  s.calls.length = 0;
  requestWork(s.dir, { action: "resume", issue: 12, by: "alice" }, T0);
  await workStep(s.engine, s.snap);
  assert.equal(s.calls[0][2], "PendingReview");
  assert.equal(impl.readBinding(filesState(s.dir), 12).replaceApproved, undefined, "no turn was stopped: the session is still there");
});

test("resume: an issue with no stopped turn and nothing waiting is told to continue", async (t) => {
  const s = setup(t);
  impl.endTurn(filesState(s.dir), 12, s.impRun.run, "needs-user", T0);
  transition(s.dir, s.impRun.run, "ended", {}, T0);
  impl.editBinding(filesState(s.dir), 12, (b) => { b.inbox = []; return b; }, T0);
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "stop" }, T0);
  await workStep(s.engine, s.snap);
  requestWork(s.dir, { action: "resume", issue: 12, by: "alice" }, T0);
  await workStep(s.engine, s.snap);
  const [e] = impl.readBinding(filesState(s.dir), 12).inbox;
  assert.deepEqual([e.kind, e.source], ["revise", "maintainer"]);
  assert.match(e.text, /resumed #12 after a pause/);
});

test("hold: a pause is not released by hand, and a plain hold beside it survives pause and resume", async (t) => {
  const s = setup(t);
  v2.hold(s.store, "12", { reason: "wait", by: "alice" });
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "stop" }, T0);
  await workStep(s.engine, s.snap);
  assert.equal(s.store.runtime({ kind: "hold" }).length, 2, "the plain hold is kept beside the pause");
  v2.hold(s.store, "12", { reason: "wait more", by: "alice" });
  assert.equal(s.store.runtime({ kind: "hold" }).filter((e) => !e.paused).length, 1, "a new plain hold replaces the old plain one only");
  requestWork(s.dir, { action: "resume", issue: 12, by: "alice" }, T0);
  await workStep(s.engine, s.snap);
  assert.deepEqual(s.store.runtime({ kind: "hold" }).map((e) => [e.paused ?? false, e.reason]), [[false, "wait more"]], "resume lifts the pause only");
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "again" }, T0);
  await workStep(s.engine, s.snap);
  v2.unhold(s.store, "12", { by: "alice" });
  assert.ok(pausedEntry(s.store, 12), "hold release leaves the pause");
  assert.throws(() => v2.unhold(s.store, "30", { by: "alice" }), /work resume 30/);
});

test("pause: a reviewer job queued but not started is rewound to pending, so resume makes it again", async (t) => {
  const s = setup(t);
  fs.mkdirSync(path.join(s.dir, "reviews"));
  writeJson(path.join(s.dir, "reviews", "pr-30.json"), { v: 1, pr: 30, issue: 12, h0: H1, planned: 1, slots: [{ i: 0, focus: "x", paths: [], status: "running", attempts: 0, providers: ["claude"], run: null, findings: [], summary: null, by: null }] });
  enqueueJobs(s.dir, [{ role: "reviewer", issue: 12, pr: 30, cause: "review:pr-30:0:0", review: { slot: 0 } }], T0);
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "stop" }, T0);
  await workStep(s.engine, s.snap);
  assert.deepEqual(readQueue(s.dir), []);
  assert.deepEqual(readReview(filesState(s.dir), 30).slots.map((x) => [x.status, x.attempts]), [["pending", 0]]);
});

test("pause: an implementer run with no binding yet gets a paused binding, so its stopped turn counts no recovery and takes no slot", async (t) => {
  const s = setup(t);
  const handle = s.mem.create({ labels: { "apm.run": "i13" }, idempotencyKey: "i13" });
  const r = newRun({ repo: "acme/widgets", issue: 13, role: "implementer", provider: "claude", backend: { kind: "memory" } }, T0);
  createRun(s.dir, r, T0);
  transition(s.dir, r.run, "starting", {}, T0);
  transition(s.dir, r.run, "running", { backend: handle }, T0);
  requestWork(s.dir, { action: "pause", issue: 13, by: "alice", reason: "stop" }, T0);
  await workStep(s.engine, s.snap);
  const b = impl.readBinding(filesState(s.dir), 13);
  assert.equal(b.paused.by, "alice");
  assert.equal(b.counts.recoveries, 0);
  assert.equal(impl.bindingWaits(b), true);
});

test("resume: works when the hold entry was removed by hand but the binding is still paused", async (t) => {
  const s = setup(t);
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "stop" }, T0);
  await workStep(s.engine, s.snap);
  s.store.removeRuntime((e) => e.paused, { by: "alice" });
  assert.match(workCommand(s.store, s.dir, { sub: "resume", issue: "12", by: "alice" }).out, /resume recorded/);
  await workStep(s.engine, s.snap);
  assert.equal(impl.readBinding(filesState(s.dir), 12).paused, undefined);
});

test("collect: an ended run on paused work is not re-asked", async (t) => {
  const s = setup(t);
  transition(s.dir, s.verRun.run, "ended", {}, T0);
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "stop" }, T0);
  await workStep(s.engine, s.snap);
  assert.equal(readRun(s.dir, s.verRun.run).state, "ended", "pause leaves an ended run alone");
  assert.deepEqual(await collect(s.engine, listRuns(s.dir)), []);
  assert.equal(readRun(s.dir, s.verRun.run).state, "ended");
  assert.equal(s.mem.status(s.verRun.handle).archived, false, "nothing woke or archived it");
});

test("panel: paused work is its own list, apart from the runtime entries", async (t) => {
  const s = setup(t);
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "wrong direction" }, T0);
  await workStep(s.engine, s.snap);
  const p = panelState({ config, dir: s.dir, store: s.store, now: T0 });
  assert.deepEqual(p.paused.map((x) => [x.issue, x.pr, x.by, x.at, x.reason]), [[12, 30, "alice", new Date(T0).toISOString(), "wrong direction"]]);
});

test("status: paused work is listed apart from blocked work, with who, when and why", async (t) => {
  const s = setup(t);
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "wrong direction" }, T0);
  await workStep(s.engine, s.snap);
  const paused = pausedWork(s.store);
  assert.deepEqual(paused.map((p) => [p.issue, p.pr, p.by, p.reason, p.stopped]), [[12, 30, "alice", "wrong direction", 2]]);
  const scan = { prs: [], blocked: [{ number: 12, title: "Issue 12", signal: null, reply: null }, { number: 13, title: "Other", signal: null, reply: null }], ready: [], waiting: [], unanswered: [] };
  const sum = summarize(scan, { paused });
  assert.deepEqual(sum.blocked.map((b) => b.number), [13]);
  const text = formatSummary(sum);
  assert.match(text, /Blocked\s+issue #13/);
  assert.match(text, /Paused work\s+issue #12 \(PR #30\) by alice at 2026-12-12T10:00: wrong direction/);
});

// close: a real git repository with the issue's linked worktree, and a fake GitHub that remembers what was done.
function closeSetup(t, { prState = "OPEN", failClose = false } = {}) {
  const s = setup(t);
  // The primary checkout intentionally contains the issue worktree's name as a substring.
  const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "apm-work-repo-issue-123-")));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  const wt = path.join(repo, ".worktrees", "issue-12");
  git("worktree", "add", "-q", "-b", "agent/issue-12", wt);
  impl.editBinding(filesState(s.dir), 12, (b) => Object.assign(b, { worktree: wt }), T0);
  const gh = { pr: { state: prState }, issue: { state: "open" }, branches: new Set(["agent/issue-12"]), log: [], comments: {}, failClose };
  const fake = {
    setState: (n, _st, state) => gh.log.push(["state", n, state]),
    comment: (n, body) => gh.log.push(["comment", n, body]),
    json: (...a) => {
      if (a[0] === "pr" && a[1] === "view") return { state: gh.pr.state, headRefName: "agent/issue-12", isCrossRepository: false };
      if (a[0] === "api") return gh.issue;
      throw new Error(`unexpected json ${a.join(" ")}`);
    },
    issueItems: (n) => (gh.comments[n] ?? []).map((body) => ({ body })),
    gh: (...a) => {
      gh.log.push(a);
      // `--comment` posts before the close, as GitHub does: a failed close leaves the comment behind.
      if (a[1] === "close" && a.includes("--comment")) (gh.comments[a[2]] ??= []).push(a[a.indexOf("--comment") + 1]);
      if (a[0] === "pr" && a[1] === "close") {
        if (gh.failClose) throw new Error("HTTP 502");
        gh.pr.state = "CLOSED";
      } else if (a[0] === "issue" && a[1] === "close") gh.issue.state = "closed";
      else if (a[0] === "api") gh.branches.delete(a[3].replace(/^.*heads\//, ""));
    },
  };
  const engine = { ...s.engine, config: { ...config, root: repo }, mergeGh: fake };
  return { ...s, engine, gh, repo, wt, git };
}

test("close: PR closed with a comment, branch, worktree, binding and hold gone, issue closed as not planned", async (t) => {
  const s = closeSetup(t);
  assert.ok(listWorktrees(defaultGit, s.repo).some((worktree) => worktree.path === s.wt));
  assert.equal(workCommand(s.store, s.dir, { sub: "close", issue: "12", by: "alice", reason: "wrong approach" }).out.includes("close recorded"), true);
  assert.deepEqual(await workStep(s.engine, s.snap), [{ issue: 12, action: "close", done: true }]);
  assert.deepEqual(readWorks(s.dir), []);
  for (const r of [s.impRun, s.verRun]) {
    assert.equal(readRun(s.dir, r.run).state, "cancelled");
    assert.equal(s.mem.status(r.handle).archived, true);
  }
  assert.deepEqual(s.gh.log.filter((c) => c[0] === "pr" || c[0] === "issue"), [
    ["pr", "close", "30", "--comment", "<!-- apm:closed -->\nclosed by alice: wrong approach"],
    ["issue", "close", "12", "--reason", "not planned", "--comment", "<!-- apm:closed -->\nclosed by alice: wrong approach"],
  ]);
  assert.deepEqual([...s.gh.branches], [], "the remote branch is deleted");
  assert.ok(!fs.existsSync(s.wt), "the worktree directory is gone");
  assert.ok(!listWorktrees(defaultGit, s.repo).some((worktree) => worktree.path === s.wt));
  assert.ok(!s.git("branch", "--list", "agent/issue-12").trim(), "the local branch is deleted");
  assert.equal(impl.readBinding(filesState(s.dir), 12), null);
  assert.equal(pausedEntry(s.store, 12), null);
  assert.ok(s.gh.log.some((c) => c[0] === "state" && c[1] === 12 && c[2] === null));
  assert.ok(readEvents(s.dir, { kind: "work.close" }).length);
});

test("close: a pending close is not replaced by a later pause or resume of the issue (#1107)", async (t) => {
  const s = closeSetup(t);
  requestWork(s.dir, { action: "close", issue: 12, by: "alice", reason: "stop" }, T0);
  requestWork(s.dir, { action: "pause", issue: 12, by: "engine", reason: "later" }, T0);
  requestWork(s.dir, { action: "resume", issue: 12, by: "bob" }, T0);
  assert.deepEqual(readWorks(s.dir).map((w) => [w.action, w.issue]), [["close", 12]]);
  assert.deepEqual(await workStep(s.engine, s.snap), [{ issue: 12, action: "close", done: true }]);
});

test("close: a planner run waiting on a signal loses its wait, so no planner is queued from it (#1107)", async (t) => {
  const s = closeSetup(t);
  const r = newRun({ repo: "acme/widgets", issue: 12, role: "planner", provider: "claude", backend: { kind: "memory" } }, T0);
  createRun(s.dir, r, T0);
  transition(s.dir, r.run, "starting", {}, T0);
  transition(s.dir, r.run, "running", { backend: s.mem.create({ labels: { "apm.run": "planner" }, idempotencyKey: "planner" }) }, T0);
  transition(s.dir, r.run, "ended", { result: { status: "needs-user" } }, T0);
  updateRun(s.dir, r.run, { wait: { signal: "main-green", target: null, since: new Date(T0).toISOString(), by: "maintainer" } }, T0);
  requestWork(s.dir, { action: "close", issue: 12, by: "alice", reason: "stop" }, T0);
  assert.deepEqual(await workStep(s.engine, s.snap), [{ issue: 12, action: "close", done: true }]);
  assert.equal(readRun(s.dir, r.run).wait, null);
});

test("a pending close keeps planning and admission off the issue, and its answer does not re-plan (#1107)", async (t) => {
  const { waitingIssues, answeredAt } = await import("../workflow/lib/engine/planning.mjs");
  const s = closeSetup(t);
  requestWork(s.dir, { action: "close", issue: 12, by: "alice", reason: "stop" }, T0);
  assert.equal(waitingIssues(s.engine).get(12), "close pending");
  assert.ok(reasons(s, { role: "planner", issue: 12 }).some((x) => /pending/.test(x)));
  assert.equal(answeredAt(s.engine, 12), -Infinity);
});

test("close: a live external session is only cancelled; its worktree and local branch stay for the cleanup", async (t) => {
  const s = closeSetup(t);
  const external = { ...s.impRun.handle, external: true };
  transition(s.dir, s.impRun.run, "running", { backend: external }, T0);
  impl.editBinding(filesState(s.dir), 12, (b) => Object.assign(b, { agent: { ...external, run: s.impRun.run } }), T0);
  requestWork(s.dir, { action: "close", issue: 12, by: "alice", reason: "stop" }, T0);
  assert.deepEqual(await workStep(s.engine, s.snap), [{ issue: 12, action: "close", done: true }]);
  assert.equal(s.mem.status(s.impRun.handle).archived, false, "the external session is not archived");
  assert.equal(s.mem.status(s.verRun.handle).archived, true, "an APM session still is");
  assert.deepEqual(s.mem.calls.filter((c) => c[1] === s.impRun.handle.agentId), [["cancel", s.impRun.handle.agentId]]);
  assert.ok(fs.existsSync(s.wt), "the worktree stays while the session is live");
  assert.ok(s.git("branch", "--list", "agent/issue-12").trim(), "the local branch stays");
  assert.equal(impl.readBinding(filesState(s.dir), 12), null);
  assert.equal(readEvents(s.dir, { kind: "work.kept" }).length, 1);
});

test("close: a live external session of an earlier run keeps the worktree after a replacement moved the binding", async (t) => {
  const s = closeSetup(t);
  transition(s.dir, s.impRun.run, "running", { backend: { ...s.impRun.handle, external: true } }, T0);
  requestWork(s.dir, { action: "close", issue: 12, by: "alice", reason: "stop" }, T0);
  assert.deepEqual(await workStep(s.engine, s.snap), [{ issue: 12, action: "close", done: true }]);
  assert.ok(fs.existsSync(s.wt), "the binding names no external session, the run does");
  assert.ok(s.git("branch", "--list", "agent/issue-12").trim());
});

test("close: a PR that will not close keeps the branch and the request; the next tick finishes without a second comment", async (t) => {
  const s = closeSetup(t, { failClose: true });
  requestWork(s.dir, { action: "close", issue: 12, by: "alice", reason: "stop" }, T0);
  const [first] = await workStep(s.engine, s.snap);
  assert.deepEqual([first.done, first.error], [false, "HTTP 502"]);
  assert.deepEqual([...s.gh.branches], ["agent/issue-12"], "the branch survives");
  assert.ok(fs.existsSync(s.wt));
  assert.equal(readWorks(s.dir)[0].error, "HTTP 502");
  assert.ok(pausedEntry(s.store, 12), "the hold stays up");
  assert.equal(pausedEntry(s.store, 12).closing, true, "and says it belongs to a close, so the board offers no Resume");
  s.gh.failClose = false;
  assert.equal((await workStep(s.engine, s.snap))[0].done, true);
  assert.equal(s.gh.log.filter((c) => c[0] === "pr" && c[1] === "close").length, 2, "only the failed attempt and the one that worked");
  assert.equal(s.gh.comments[30].length, 1, "the comment that landed with the failed close is not posted again");
  assert.ok(!s.gh.log.filter((c) => c[0] === "pr" && c[1] === "close").at(-1).includes("--comment"));
  assert.deepEqual([...s.gh.branches], []);
  // A third pass over a closed PR and issue closes nothing more.
  const n = s.gh.log.length;
  requestWork(s.dir, { action: "close", issue: 12, by: "alice", reason: "stop" }, T0);
  await workStep(s.engine, s.snap);
  assert.equal(s.gh.log.slice(n).filter((c) => (c[0] === "pr" || c[0] === "issue") && c[1] === "close").length, 0);
});

test("close: a worktree that cannot be removed keeps the binding, so the next tick still finds it", async (t) => {
  const s = closeSetup(t);
  s.git("worktree", "lock", s.wt); // a locked worktree refuses a single --force
  requestWork(s.dir, { action: "close", issue: 12, by: "alice", reason: "stop" }, T0);
  const [first] = await workStep(s.engine, s.snap);
  assert.equal(first.done, false);
  assert.equal(impl.readBinding(filesState(s.dir), 12).worktree, s.wt, "the binding still names the worktree");
  assert.ok(fs.existsSync(s.wt));
  assert.ok(pausedEntry(s.store, 12), "the hold stays up");
  s.git("worktree", "unlock", s.wt);
  assert.equal((await workStep(s.engine, s.snap))[0].done, true);
  assert.ok(!fs.existsSync(s.wt));
  assert.equal(impl.readBinding(filesState(s.dir), 12), null);
});

test("close: a PR that still reads open after the close keeps the branch", async (t) => {
  const s = closeSetup(t);
  const gh = s.engine.mergeGh.gh;
  s.engine.mergeGh.gh = (...a) => { if (a[0] === "pr" && a[1] === "close") return; gh(...a); };
  requestWork(s.dir, { action: "close", issue: 12, by: "alice", reason: "stop" }, T0);
  const [r] = await workStep(s.engine, s.snap);
  assert.equal(r.done, false);
  assert.match(r.error, /still reads open/);
  assert.deepEqual([...s.gh.branches], ["agent/issue-12"]);
});

test("close: without a reason it is a usage error and records nothing", (t) => {
  const s = setup(t);
  assert.throws(() => workCommand(s.store, s.dir, { sub: "close", issue: "12", by: "alice" }), (e) => e.usage === true);
  assert.deepEqual(readWorks(s.dir), []);
});

test("close: works on a paused issue, and on one with no PR and no binding", async (t) => {
  const s = closeSetup(t);
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "stop" }, T0);
  await workStep(s.engine, s.snap);
  requestWork(s.dir, { action: "close", issue: 12, by: "alice", reason: "done with it" }, T0);
  assert.equal((await workStep(s.engine, s.snap))[0].done, true);
  assert.equal(pausedEntry(s.store, 12), null);
  assert.equal(s.gh.issue.state, "closed");
  // Issue 40: nothing but the issue itself.
  const bare = { ...s.engine, mergeGh: { ...s.engine.mergeGh, json: (...a) => (a[0] === "pr" ? [] : { state: "open" }) } };
  const snap = { ...s.snap, issues: [issueObj(40, ["Triage"])], prs: [] };
  requestWork(s.dir, { action: "close", issue: 40, by: "alice", reason: "not needed" }, T0);
  assert.equal((await workStep(bare, snap))[0].done, true);
  assert.ok(s.gh.log.some((c) => c[0] === "issue" && c[2] === "40"));
});

test("resume: a split parent (task breakdown) stays Blocked and starts nothing (#837)", async (t) => {
  const s = setup(t);
  requestWork(s.dir, { action: "pause", issue: 12, by: "alice", reason: "stop" }, T0);
  await workStep(s.engine, s.snap);
  s.calls.length = 0;
  s.snap.issues[0].body = "Split.\n\n## Children\n\n- [ ] #13 Part <!-- apm:child A -->";
  requestWork(s.dir, { action: "resume", issue: 12, by: "alice" }, T0 + 1000);
  assert.deepEqual(await workStep(s.engine, s.snap), [{ issue: 12, action: "resume", done: true }]);
  assert.deepEqual(s.calls.map((c) => c[0]), ["comment"], "no state move");
  assert.equal(impl.readBinding(filesState(s.dir), 12).replaceApproved, undefined, "no replacement turn");
});
