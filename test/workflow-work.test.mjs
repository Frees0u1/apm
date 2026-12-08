// One piece of work as a whole: pause, resume and close (issue #196).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { collect, pendingReviewJobs } from "../workflow/lib/engine/delivery.mjs";
import { rolePrompt } from "../workflow/lib/engine/launcher.mjs";
import { overseerBrief } from "../workflow/lib/engine/overseer.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { enqueueJobs, maintainerJobs, readQueue, reconcile, stopBlockedWork, tick } from "../workflow/lib/engine/tick.mjs";
import { checkWork, closeWork, pauseComment, pauseWork, pausedHolds, resumeWork } from "../workflow/lib/engine/work.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: ["claude"], roles: {}, maxImplementers: 2 }, root: "/repo", worktreeDir: ".worktrees", branchPrefix: "agent/issue-" };

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
function setup() {
  const dir = tmp("apm-work-");
  const root = tmp("apm-work-repo-");
  const env = { APM_CONFIG_HOME: tmp("apm-work-home-"), XDG_STATE_HOME: tmp("apm-work-state-"), HOME: "/nonexistent" };
  const store = new ConfigStore({ root, slug: "acme/widgets", env, now: () => Date.parse("2026-12-06T10:00:00Z") });
  return { dir, root, env, store };
}

function ghFake({ prs = [], issueLabels = {}, comments = {} } = {}) {
  const calls = [];
  return {
    calls,
    openPrs: () => prs,
    comment: (n, body) => calls.push(["comment", n, body]),
    setState: (n, states, to) => calls.push(["setState", n, to]),
    json: (cmd, p) => {
      if (p.startsWith("repos/{owner}/{repo}/issues/")) {
        const n = Number(p.split("/").pop());
        return { labels: (issueLabels[n] || []).map((name) => ({ name })) };
      }
      return null;
    },
    issueItems: (n) => comments[n] || [],
    gh: (...args) => calls.push(["gh", ...args]),
  };
}

function liveRun(dir, { run = "r1", issue = 7, pr = null, role = "implementer", backend = null } = {}) {
  const rec = runs.newRun({ run, repo: "acme/widgets", issue, pr, role, backend: backend ?? { kind: "memory", agentId: `mem-${run}` } }, Date.parse("2026-12-06T10:00:00Z"));
  runs.createRun(dir, rec, Date.parse("2026-12-06T10:00:00Z"));
  runs.transition(dir, run, "starting", {}, Date.parse("2026-12-06T10:00:00Z"));
  runs.transition(dir, run, "running", {}, Date.parse("2026-12-06T10:00:00Z"));
  return rec;
}

test("work pause: hold, dropped queue, cancelled runs, Blocked with pause marker", async () => {
  const { dir, store } = setup();
  const mem = memoryBackend();
  const gh = ghFake({ prs: [{ number: 70, headRefName: "agent/issue-7" }], issueLabels: { 7: ["Working"] } });
  liveRun(dir, { run: "r1", issue: 7 });
  liveRun(dir, { run: "r2", issue: 7, pr: 70, role: "verifier" });
  liveRun(dir, { run: "r3", issue: 8 });
  enqueueJobs(dir, [{ role: "verifier", issue: 7, pr: 70 }, { role: "implementer", issue: 8 }], Date.parse("2026-12-06T10:00:00Z"));
  const r = await pauseWork({ config, dir, store, gh, issue: 7, reason: "needs decision", by: "alice", backendFor: () => mem });
  assert.equal(r.issue, 7);
  assert.equal(r.pr, 70);
  assert.deepEqual(r.cancelled.sort(), ["r1", "r2"]);
  assert.equal(r.dropped.length, 1);
  assert.equal(readQueue(dir).length, 1);
  assert.equal(readQueue(dir)[0].job.issue, 8);
  assert.equal(runs.readRun(dir, "r1").state, "cancelled");
  assert.match(runs.readRun(dir, "r1").note, /paused by alice: needs decision/);
  assert.equal(runs.readRun(dir, "r3").state, "running");
  const holds = store.runtime({ kind: "hold" });
  assert.equal(holds.length, 1);
  assert.equal(holds[0].paused, true);
  assert.equal(holds[0].by, "alice");
  const comment = gh.calls.find((c) => c[0] === "comment" && c[1] === 7);
  assert.ok(comment);
  assert.match(comment[2], /<!-- apm:blocked -->/);
  assert.match(comment[2], /Paused by alice: needs decision/);
  assert.ok(gh.calls.some((c) => c[0] === "setState" && c[1] === 7 && c[2] === "Blocked"));
  assert.ok(gh.calls.some((c) => c[0] === "setState" && c[1] === 70 && c[2] === "Blocked"));
});

test("work resume: releases hold, queues continuation, moves to PendingPick", () => {
  const { dir, store } = setup();
  const gh = ghFake({ prs: [{ number: 70, headRefName: "agent/issue-7" }], issueLabels: { 7: ["Blocked"] } });
  store.addRuntime({ kind: "hold", issue: 7, reason: "paused", by: "alice", paused: true });
  const r = resumeWork({ config, dir, store, gh, issue: 7, by: "alice" });
  assert.equal(r.pr, 70);
  assert.equal(r.job.phase, "revise");
  assert.equal(r.job.continuation, true);
  assert.equal(store.runtime({ kind: "hold" }).length, 0);
  assert.equal(readQueue(dir).length, 1);
  assert.ok(gh.calls.some((c) => c[0] === "setState" && c[1] === 7 && c[2] === "PendingPick"));
  assert.ok(gh.calls.some((c) => c[0] === "setState" && c[1] === 70 && c[2] === "Working"));
});

test("work check: refuses held/paused and maintainer-Blocked without reply", () => {
  const { store } = setup();
  const gh = ghFake({ prs: [], issueLabels: { 7: ["PendingPick"], 8: ["Blocked"], 9: ["Blocked"] }, comments: { 9: [{ body: "<!-- apm:blocked -->\nneed", at: "2026-12-06T09:00:00Z", login: "bot[bot]", bot: true }, { body: "go", at: "2026-12-06T09:30:00Z", login: "alice", bot: false }] } });
  assert.equal(checkWork({ config, store, gh, issue: 7 }).ok, true);
  store.addRuntime({ kind: "hold", issue: 7, reason: "wait", by: "alice" });
  const held = checkWork({ config, store, gh, issue: 7 });
  assert.equal(held.ok, false);
  assert.match(held.reasons.join(";"), /held: #7/);
  const blocked = checkWork({ config, store, gh, issue: 8 });
  assert.equal(blocked.ok, false);
  assert.match(blocked.reasons.join(";"), /blocked: #8 is Blocked/);
  assert.equal(checkWork({ config, store, gh, issue: 9 }).ok, true);
});

test("stopBlockedWork: manual Blocked with live runs auto-pauses, resume replies do not", async () => {
  const { dir, store } = setup();
  const mem = memoryBackend();
  liveRun(dir, { run: "r1", issue: 7 });
  liveRun(dir, { run: "r2", issue: 9 });
  const snap = {
    issues: [
      { number: 7, labels: [{ name: "Blocked" }], items: [{ body: "<!-- apm:blocked -->\nneed", at: "2026-12-06T09:00:00Z", login: "bot[bot]", bot: true }], complete: true },
      { number: 9, labels: [{ name: "Blocked" }], items: [{ body: "<!-- apm:blocked -->\nneed", at: "2026-12-06T09:00:00Z", login: "bot[bot]", bot: true }, { body: "go", at: "2026-12-06T09:30:00Z", login: "alice", bot: false }], complete: true },
    ],
    prs: [],
  };
  const engine = { dir, config, repo: "acme/widgets", now: () => Date.parse("2026-12-06T10:00:00Z"), backends: { memory: mem }, store };
  const out = await stopBlockedWork(engine, snap, runs.listRuns(dir));
  assert.equal(out.length, 1);
  assert.equal(out[0].issue, 7);
  assert.equal(runs.readRun(dir, "r1").state, "cancelled");
  assert.equal(runs.readRun(dir, "r2").state, "running");
  assert.equal(pausedHolds(store).length, 1);
});

test("pause defers Paseo runs without a backend; the next tick finishes the pause", async () => {
  const { dir, store } = setup();
  const mem = memoryBackend();
  const gh = ghFake({ prs: [], issueLabels: { 7: ["Working"] } });
  liveRun(dir, { run: "r1", issue: 7, backend: { kind: "paseo", agentId: "agent-1" } });
  const r = await pauseWork({ config, dir, store, gh, issue: 7, reason: "wait", by: "alice", backendFor: () => null });
  assert.deepEqual(r.cancelled, []);
  assert.deepEqual(r.deferred, ["r1"]);
  assert.equal(runs.readRun(dir, "r1").state, "running");
  assert.equal(pausedHolds(store).length, 1);
  const snap = { issues: [{ number: 7, labels: [{ name: "Blocked" }], items: [], complete: true }], prs: [] };
  const engine = { dir, config, repo: "acme/widgets", now: () => Date.parse("2026-12-06T10:00:00Z"), backends: { memory: mem }, store };
  const out = await stopBlockedWork(engine, snap, runs.listRuns(dir));
  assert.equal(out.length, 1);
  assert.equal(runs.readRun(dir, "r1").state, "cancelled");
});

test("maintainerJobs and PendingReview skip held/paused; lander only for agent branches", () => {
  const { store } = setup();
  store.addRuntime({ kind: "hold", issue: 7, reason: "paused", by: "alice", paused: true });
  const SHA = "a".repeat(40);
  const snap = {
    defaultBranch: "main",
    issues: [
      { number: 7, title: "Paused", body: "", labels: [{ name: "Blocked" }], items: [{ body: "go", at: "2026-12-06T09:30:00Z", login: "alice", bot: false }], complete: true },
      { number: 8, title: "Open", body: "", labels: [{ name: "PendingReview" }], items: [], complete: true },
    ],
    prs: [
      { number: 70, title: "PR 70", isDraft: false, headRefName: "agent/issue-7", headRefOid: SHA, baseRefName: "main", isCrossRepository: false, reviewDecision: "", author: { login: "bot" }, labels: [], comments: [], reviewItems: [], headAt: "2026-12-06T09:00:00Z", complete: true },
      { number: 80, title: "PR 80", isDraft: false, headRefName: "agent/issue-8", headRefOid: SHA, baseRefName: "main", isCrossRepository: false, reviewDecision: "APPROVED", author: { login: "bot" }, labels: [{ name: "PendingReview" }], comments: [], reviewItems: [{ body: "LGTM", at: "2026-12-06T09:10:00Z", login: "alice", bot: false, approved: true, commit: SHA }], headAt: "2026-12-06T09:00:00Z", complete: true },
      { number: 81, title: "PR 81", isDraft: false, headRefName: "release/0.7.0", headRefOid: SHA, baseRefName: "main", isCrossRepository: false, reviewDecision: "APPROVED", author: { login: "alice" }, labels: [], comments: [], reviewItems: [{ body: "LGTM", at: "2026-12-06T09:10:00Z", login: "alice", bot: false, approved: true, commit: SHA }], headAt: "2026-12-06T09:00:00Z", complete: true },
    ],
  };
  const engine = { config, gh: {}, store };
  const jobs = maintainerJobs(engine, snap, []);
  assert.deepEqual(jobs.map((j) => j.pr).sort(), [80]);
  const review = pendingReviewJobs(engine, { ...snap, prs: snap.prs.map((p) => ({ ...p, labels: p.number === 70 ? [{ name: "PendingReview" }] : p.labels })) }, [], []);
  assert.ok(!review.some((j) => j.pr === 70));
});

test("launcher continuation prompt and overseer paused notice", () => {
  const cont = rolePrompt({ role: "implementer", issue: 7, pr: 70, phase: "revise", continuation: true }, "r1", config, null);
  assert.match(cont, /continuation of previous work/);
  const fresh = rolePrompt({ role: "implementer", issue: 7, phase: "implement" }, "r2", config, null);
  assert.doesNotMatch(fresh, /continuation of previous work/);
  const brief = overseerBrief({ repo: "acme/widgets", rules: [], decisions: [], pausedWork: [{ issue: 7, by: "alice", reason: "wait" }] });
  assert.match(brief, /Paused work: #7/);
  assert.match(brief, /Never resume paused work yourself/);
});

test("pauseComment format carries the Blocked marker and resume line", () => {
  const body = pauseComment("alice", "needs decision", 7);
  assert.match(body, /^<!-- apm:blocked -->\nPaused by alice: needs decision/);
  assert.match(body, /\*\*Reason\*\*/);
  assert.match(body, /apm-flow work resume 7/);
});

test("collect: a run interrupted in Paseo pauses instead of re-asking", async () => {
  const { dir, store } = setup();
  const mem = memoryBackend();
  const handle = mem.create({ run: "r1", title: "Implementer", cwd: "/tmp/wt", prompt: "go", provider: "claude", model: "m", labels: { "apm.repo": "acme/widgets", "apm.run": "r1" } });
  const rec = runs.newRun({ run: "r1", repo: "acme/widgets", issue: 7, role: "implementer", backend: { ...handle, kind: "memory" } }, Date.parse("2026-12-06T10:00:00Z"));
  runs.createRun(dir, rec, Date.parse("2026-12-06T10:00:00Z"));
  runs.transition(dir, "r1", "starting", {}, Date.parse("2026-12-06T10:00:00Z"));
  runs.transition(dir, "r1", "running", {}, Date.parse("2026-12-06T10:00:00Z"));
  runs.transition(dir, "r1", "ended", { delivery: { idleObservedAt: new Date(Date.parse("2026-12-06T09:00:00Z")).toISOString() } }, Date.parse("2026-12-06T10:00:00Z"));
  mem.interrupt("r1");
  const engine = { dir, config, repo: "acme/widgets", now: () => Date.parse("2026-12-06T10:00:00Z"), backends: { memory: mem }, store, reportGraceMs: 0 };
  const out = await collect(engine, runs.listRuns(dir));
  assert.deepEqual(out.map((o) => o.to), ["cancelled"]);
  assert.equal(runs.readRun(dir, "r1").state, "cancelled");
  assert.match(runs.readRun(dir, "r1").note, /paused by maintainer interrupt/);
  assert.equal(pausedHolds(store).length, 1);
  assert.equal(mem.sent.length, 0);
});

test("reconcile: a live agent archived by hand pauses instead of ending", async () => {
  const { dir, store } = setup();
  const mem = memoryBackend();
  const handle = mem.create({ run: "r1", title: "Implementer", cwd: "/tmp/wt", prompt: "go", provider: "claude", model: "m", labels: { "apm.repo": "acme/widgets", "apm.run": "r1" } });
  const rec = runs.newRun({ run: "r1", repo: "acme/widgets", issue: 7, role: "implementer", backend: { ...handle, kind: "memory" } }, Date.parse("2026-12-06T10:00:00Z"));
  runs.createRun(dir, rec, Date.parse("2026-12-06T10:00:00Z"));
  runs.transition(dir, "r1", "starting", {}, Date.parse("2026-12-06T10:00:00Z"));
  runs.transition(dir, "r1", "running", {}, Date.parse("2026-12-06T10:00:00Z"));
  mem.archive(handle);
  const engine = { dir, config, repo: "acme/widgets", now: () => Date.parse("2026-12-06T10:00:00Z"), backends: { memory: mem }, store };
  const out = await reconcile(engine, runs.listRuns(dir));
  assert.deepEqual(out.map((o) => o.to), ["cancelled"]);
  assert.equal(runs.readRun(dir, "r1").state, "cancelled");
  assert.equal(pausedHolds(store).length, 1);
});

test("closeWork: pauses, closes PR and issue, deletes branch and worktree", async () => {
  const { dir, store } = setup();
  const mem = memoryBackend();
  const gh = ghFake({ prs: [{ number: 70, headRefName: "agent/issue-7" }], issueLabels: { 7: ["Working"] } });
  gh.json = (cmd, p) => ({ labels: [{ name: "Working" }] });
  liveRun(dir, { run: "r1", issue: 7 });
  const gitCalls = [];
  const git = (args) => {
    gitCalls.push(args);
    if (args[0] === "ls-remote") return "abc\trefs/heads/agent/issue-7\n";
    return "";
  };
  const archived = [];
  const r = await closeWork({ config, dir, store, gh, issue: 7, reason: "duplicate", by: "alice", backendFor: () => mem, git, archiveWorkspace: async (id) => archived.push(id) });
  assert.equal(r.pr, 70);
  assert.equal(r.cleaned.pr, true);
  assert.equal(r.cleaned.branch, true);
  assert.equal(r.cleaned.issue, true);
  assert.ok(gh.calls.some((c) => c[0] === "gh" && c[1] === "pr" && c[2] === "close"));
  assert.ok(gh.calls.some((c) => c[0] === "gh" && c[1] === "issue" && c[2] === "close"));
  assert.ok(gitCalls.some((a) => a[0] === "push" && a.includes("--delete")));
  assert.equal(store.runtime({ kind: "hold" }).length, 0);
});
