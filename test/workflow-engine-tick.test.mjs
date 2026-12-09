// The engine tick against the in-memory backend: acceptance scenarios A2, A4, A5 and A7 (docs/architecture-v2/05).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { placeholderValues } from "../workflow/lib/agysettings.mjs";
import { compile } from "../workflow/lib/policy.mjs";
import { assertBackend, runLabels, runTitle, stateFromAgent, workspaceTitle } from "../workflow/lib/engine/backend.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { pause as pauseCmd, resume as resumeCmd } from "../workflow/lib/config/commands.mjs";
import { requeueStoppedRuns } from "../workflow/lib/engine/control.mjs";
import { archiveAgents } from "../workflow/lib/engine/landing.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import * as signals from "../workflow/lib/engine/signals.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { attentionRuns } from "../workflow/lib/engine/cli.mjs";
import { lostRunsFromLedger } from "../workflow/lib/config/migrate.mjs";
import { quotaRejection } from "../workflow/lib/engine/recovery.mjs";
import { acquireLease, engineStale, enqueueJobs, GONE_GRACE_MS, LEASE_MS, readHealth, readQueue, reask, reportMatches, tick, brokerPass } from "../workflow/lib/engine/tick.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, maxImplementers: 1 } };
const report = (r) => "Done.\n\n```apm-report\n" + JSON.stringify({ v: 1, needs: null, summary: "ok", ...r }) + "\n```\n";
const issue = (number, labels) => ({ number, title: `Issue ${number}`, body: "", labels: labels.map((name) => ({ name })), items: [], complete: true });

// An open PR with no labels (no PendingReview rule applies): the target a queued job names.
const bare = (number, issueNo) => ({ number, title: `PR ${number}`, isDraft: false, author: { login: "bot" }, headRefName: `agent/issue-${issueNo}`, baseRefName: "main", isCrossRepository: false, headRefOid: "f".repeat(40), labels: [], comments: [], reviewItems: [], complete: true });
const answerQuota = (dir, run, option = "resume") => {
  const decision = decisions.openDecisions(dir).find((d) => d.run === run);
  assert.ok(decision, `quota decision exists for ${run}`);
  return decisions.decide(dir, decision.id, option, { by: "maintainer" });
};
function setup(t, { launcher = true, issues = [], prs = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-tick-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = Date.parse("2026-12-06T10:00:00Z");
  const now = () => clock;
  const mem = memoryBackend();
  const built = [];
  const snapshot = { v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues, prs };
  writeSnapshot(dir, snapshot);
  const engine = {
    dir, config, repo: "acme/widgets", now, backends: { memory: mem },
    launcher: launcher ? { backend: "memory", build: (job, d, run) => (built.push({ job, d, run: run.run }), { prompt: `work on ${job.issue}`, cwd: "/tmp/wt", title: "Fix it" }) } : null,
    github: { refresh: () => ({ ...snapshot, at: new Date(clock).toISOString() }) },
  };
  return { dir, mem, engine, built, advance: (ms) => (clock += ms), snapshot };
}

test("backend: the interface is checked; labels, title and agent status mapping", () => {
  assert.throws(() => assertBackend({ kind: "x", create() {} }), /lacks list, status, lastTurn, send, respondToPermission, archive/);
  assertBackend(memoryBackend());
  const r = { run: "r1", repo: "acme/widgets", role: "verifier", ref: { issue: 12, pr: 144 } };
  assert.deepEqual(runLabels(r), { "apm.repo": "acme/widgets", "apm.role": "verifier", "apm.run": "r1", "apm.issue": "12", "apm.pr": "144" });
  // The role first: the workspace names the issue.
  assert.equal(runTitle(r), "Verifier");
  assert.equal(runTitle({ ...r, role: "implementer" }), "Implementer");
  assert.equal(runTitle({ ...r, role: "implementer", phase: "revise", attempt: 2 }), "Implementer · revise · attempt 2");
  assert.equal(runTitle({ role: "lander", ref: { pr: 198 } }), "Lander · PR #198");
  assert.equal(runTitle({ role: "planner", ref: { issue: 88 } }), "Planner");
  assert.equal(workspaceTitle({ issue: 12, pr: 30, title: "Add export" }), "#12 Add export");
  assert.equal(workspaceTitle({ pr: 198, title: "Release 0.7.0" }), "PR #198 Release 0.7.0");
  assert.equal(workspaceTitle(), "No issue");
  assert.equal(stateFromAgent(null), "lost");
  assert.equal(stateFromAgent({ status: "running", pendingPermissions: 1 }), "waiting");
  assert.equal(stateFromAgent({ status: "idle", pendingPermissions: 0 }), "ended");
  assert.equal(stateFromAgent({ status: "initializing", pendingPermissions: 0 }), "running");
});

test("quota rejection recognizes structured and explicit provider limits, but not transient throttles", () => {
  const now = Date.parse("2026-12-06T10:00:00Z");
  assert.equal(quotaRejection("agy:gemini", "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.", now, now).pool, "agy:gemini");
  assert.equal(quotaRejection("claude", "You've hit your weekly limit · resets Dec 9 at 12pm (Asia/Singapore)", now, now).pool, "claude");
  assert.equal(quotaRejection("codex", "ERROR: You've hit your usage limit. Try again at 7:58 PM.", now, now).pool, "codex");
  assert.equal(quotaRejection("codebuddy", { code: "-32003", error: "Provider request failed", diagnostic: '{"statusCode":429,"category":"quota"}' }, now, now).pool, "codebuddy");
  assert.equal(quotaRejection("claude", "API Error: Server is temporarily limiting requests", now, now), null);
  assert.equal(quotaRejection("codex", "ECONNRESET", now, now), null);
});

test("quota: a fresh usage report clears a quota rejection early, before its retry time", async (t) => {
  const { normalizeUsage, writeUsage } = await import("../workflow/lib/engine/quota.mjs");
  const { recordQuotaRejection, recoveryProviderStatus } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, engine, advance } = setup(t, { issues: [] });
  engine.config = { ...engine.config, quota: { ...engine.config.quota, enabled: true, pausePercent: 90 } };
  // A rejection observed now, with a 30-minute backoff.
  recordQuotaRejection(dir, { pool: "claude", retryAt: engine.now() + 30 * 60_000, failures: 1 }, engine.now());
  assert.equal(recoveryProviderStatus(engine, engine.now())("claude").available, false, "rejected until retryAt");
  // One minute later Paseo reports the pool at 20%: the rejection clears early, without waiting out the backoff.
  advance(60_000);
  writeUsage(dir, normalizeUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: 20, resetsAt: null }] }] }, engine.now()));
  assert.equal(recoveryProviderStatus(engine, engine.now())("claude").available, true, "fresh usage under the threshold clears the rejection early");
});

test("tick: the broker answers an agent's permission requests; a pending one waits for the maintainer (A6)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  const run = (await tick(engine)).started[0].run;
  const bash = (id, command) => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command } });
  // Inside the policy: approved on the backend; clearly forbidden: denied. Neither holds the run.
  mem.ask(run, bash("p1", "git status"));
  mem.ask(run, bash("p2", "gh pr merge 5 --squash"));
  advance(30_000);
  await tick(engine);
  assert.deepEqual(mem.sent.filter((s) => s.permission).map((s) => [s.permission, s.response.behavior]), [["p1", "allow"], ["p2", "deny"]]);
  assert.equal(runs.readRun(dir, run).state, "running");
  // Anything else stays for the maintainer: the run waits, a permission signal is queued, nothing is answered.
  mem.ask(run, bash("p3", "npm view left-pad version"));
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "waiting");
  assert.ok(signals.pendingSignals(dir).some((x) => x.key === `permission:${run}:p3`));
  advance(30_000);
  await tick(engine);
  assert.equal(mem.sent.filter((s) => s.permission).length, 2, "a request is decided once");
  assert.equal(runs.readRun(dir, run).state, "waiting");
  // The maintainer answers in Paseo: the agent lists no request and the run is running again.
  mem.answer(run, "p3");
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "running");
});

test("tick: ready work starts on a free slot, ends with a report, and routing starts the verifier (A2)", async (t) => {
  const { dir, mem, engine, built, advance } = setup(t, { issues: [issue(12, ["PendingPick"]), issue(13, ["Backlog"])] });
  const t1 = await tick(engine);
  assert.deepEqual(t1.errors, []);
  assert.equal(t1.started.length, 1);
  const run = runs.readRun(dir, t1.started[0].run);
  assert.equal(run.state, "running");
  assert.equal(run.provider, "claude");
  assert.equal(run.backend.kind, "memory");
  assert.equal(built[0].job.issue, 12);
  const agent = mem.byRun(run.run);
  assert.equal(agent.labels["apm.issue"], "12");
  assert.equal(agent.spec.idempotencyKey, run.run);
  assert.equal(agent.spec.title, "Implementer");
  // The registry is the only record: the engine writes no agents.md.
  assert.equal(fs.existsSync(path.join(dir, "agents.md")), false);

  // A permission request: waiting, then running again.
  mem.ask(run.run);
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run.run).state, "waiting");
  mem.answer(run.run);
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run.run).state, "running");

  mem.finish(run.run, report({ role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify" }));
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  const done = runs.readRun(dir, run.run);
  assert.equal(done.state, "reported"); // no publisher in this engine: routed as reported
  assert.equal(done.result.status, "awaiting-approval");
  assert.equal(done.routed.next, "verify");
  const verifier = runs.listRuns(dir, { role: "verifier" })[0];
  assert.equal(verifier.state, "running");
  assert.deepEqual(verifier.ref, { issue: 12, pr: 30 });
  assert.equal(verifier.startedBy.cause, run.run);
  assert.ok(signals.pendingSignals(dir).some((s) => s.key === `run:${run.run}:awaiting-approval`));
  // A routed run is not routed twice.
  advance(30_000);
  await tick(engine);
  assert.equal(runs.listRuns(dir, { role: "verifier" }).length, 1);
});

test("tick: capacity full means no ready signal; a freed slot announces the work once (A7, #138)", async (t) => {
  const { dir, engine, advance } = setup(t, { launcher: false, issues: [issue(12, ["PendingPick"]), issue(14, ["Working"])] });
  // A live implementer run on #14 takes the one implementer slot.
  const busy = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 14, role: "implementer", run: "i14" }, engine.now()), engine.now());
  runs.transition(dir, busy.run, "starting", {}, engine.now());
  const t1 = await tick(engine);
  assert.equal(t1.admitted.length, 0);
  assert.match(t1.refused[0].reasons.join(), /capacity: 1 of 1 implementer/);
  assert.equal(signals.pendingSignals(dir).filter((s) => s.kind === "ready").length, 0);
  // The run ends (cancelled): the slot is free, one ready signal; a second tick does not repeat it.
  runs.transition(dir, busy.run, "cancelled", { routed: { at: new Date(engine.now()).toISOString(), next: "none" } }, engine.now());
  engine.github = { refresh: () => ({ v: 1, repo: "acme/widgets", at: new Date(engine.now()).toISOString(), defaultBranch: "main", issues: [issue(12, ["PendingPick"]), issue(14, ["PendingReview"])], prs: [] }) };
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.signals, ["ready:implementer:issue-12"]);
  advance(30_000);
  assert.deepEqual((await tick(engine)).signals, []);
  assert.equal(runs.listRuns(dir).length, 1); // no launcher: nothing started (only #14's run)
});

test("tick: a dead worker is lost within one tick and raises a maintainer-only agent-create decision (A4)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  const first = (await tick(engine)).started[0].run;
  mem.remove(first);
  advance(30_000);
  const t2 = await tick(engine);
  assert.equal(runs.readRun(dir, first).state, "lost");
  assert.equal(runs.readRun(dir, first).note, "backend gone, no end event");
  assert.equal(t2.started.length, 0, "no replacement agent created without maintainer approval");
  assert.ok(signals.pendingSignals(dir).some((s) => s.key === `run:${first}:lost`));
  const open = decisions.openDecisions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].run, first);
  assert.equal(open[0].maintainerOnly, true);
  assert.equal(open[0].notifyOverseer, false);
  assert.match(open[0].question, /implementer for #12 \(run .*, attempt 1\) was lost/);
  assert.deepEqual(open[0].options, [{ id: "approve-create-agent", label: "Approve new agent" }, { id: "cancel", label: "Cancel" }]);
  assert.throws(() => decisions.decide(dir, open[0].id, "approve-create-agent", { by: "overseer:1", fromAgent: true }), /maintainer-only/);
  decisions.decide(dir, open[0].id, "approve-create-agent", { by: "alice" });
  advance(30_000);
  const t3 = await tick(engine);
  assert.equal(t3.started.length, 1);
  assert.equal(runs.readRun(dir, t3.started[0].run).attempt, 2);
  assert.equal(decisions.readDecision(dir, open[0].id).status, "applied");
});

test("tick: a worker that ends without a report is re-asked twice, then no_report (A5)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.retryBudget = 0;
  const run = (await tick(engine)).started[0].run;
  for (let i = 1; i <= 2; i++) {
    mem.finish(run, "I am done, no block here.");
    advance(30_000);
    await tick(engine);
    assert.equal(runs.readRun(dir, run).state, "running");
    assert.equal(runs.readRun(dir, run).delivery.asks, i);
  }
  assert.deepEqual(mem.sent.map((s) => s.text), [reask(run), reask(run)]);
  mem.finish(run, "Still nothing.");
  advance(30_000);
  await tick(engine);
  const r = runs.readRun(dir, run);
  assert.equal(r.state, "no_report");
  assert.deepEqual(r.delivery.checked, ["last message", path.join("/tmp/wt", ".apm", "outbox", run, "report.md")]);
  assert.match(r.note, /outbox: no file/);
  assert.match(r.note, /no ```apm-report block/);
  assert.equal(decisions.openDecisions(dir).length, 1);
});

test("tick: a job refused for capacity waits in the queue and starts when a slot frees", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [], prs: [bare(109, 9)] });
  engine.config = { ...config, dispatch: { ...config.dispatch, maxImplementers: 3 } };
  // Three verifiers' worth of PRs fill the verifier slots (default 3), then a fourth implementer report asks for one.
  const mk = (n) => {
    const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: n, pr: 100 + n, role: "verifier", run: `v${n}` }, engine.now()), engine.now());
    runs.transition(dir, r.run, "starting", {}, engine.now());
    runs.transition(dir, r.run, "running", { backend: mem.create({ labels: runLabels(r), idempotencyKey: r.run }) }, engine.now());
  };
  [1, 2, 3].forEach(mk);
  const impl = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 9, role: "implementer", run: "i9" }, engine.now()), engine.now());
  runs.transition(dir, "i9", "starting", {}, engine.now());
  runs.transition(dir, "i9", "running", { backend: mem.create({ labels: runLabels(impl), idempotencyKey: "i9" }) }, engine.now());
  mem.finish("i9", report({ role: "implementer", issue: 9, pr: 109, status: "awaiting-approval", next: "verify" }));
  advance(30_000);
  const t1 = await tick(engine);
  assert.match(t1.refused.find((r) => r.job.role === "verifier").reasons.join(), /capacity: 3 of 3 verifier/);
  assert.equal(readQueue(dir).length, 1);
  mem.finish("v1", report({ role: "verifier", issue: null, pr: 101, status: "pass", next: "maintainer", head: "a".repeat(40) }));
  advance(30_000);
  const t2 = await tick(engine);
  assert.ok(t2.started.some((s) => s.job.pr === 109 && s.job.role === "verifier"));
  assert.equal(readQueue(dir).length, 0);
});

test("tick: health goes to engine.json; a failing step is recorded and the others still run", async (t) => {
  const { dir, engine } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.github = { refresh: () => { throw new Error("GitHub is down"); } };
  const r = await tick(engine);
  assert.deepEqual(r.errors.map((e) => e.step), ["snapshot"]);
  assert.equal(r.snapshot, null);
  const h = readHealth(dir);
  assert.match(h.error, /snapshot: GitHub is down/);
  assert.equal(h.lastTick, new Date(engine.now()).toISOString());
  assert.equal(engineStale(h, engine.now() + 60_000), false);
  assert.equal(engineStale(h, engine.now() + 91_000), true);
  assert.equal(engineStale(null), true);
});

test("tick: a runtime pause, hold or deferral keeps ready work from starting; lifting it starts the work", async (t) => {
  const { dir, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-tick-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  engine.store = store;
  const pause = store.addRuntime({ kind: "pause", reason: "release day", by: "alice" });
  const t1 = await tick(engine);
  assert.equal(t1.started.length, 0);
  assert.match(t1.refused[0].reasons.join(), /paused: release day/);
  store.removeRuntime(pause.id, { by: "alice" });
  const defer = store.addRuntime({ kind: "defer", issue: 12, reason: "no size", by: "alice" });
  advance(30_000);
  assert.match((await tick(engine)).refused[0].reasons.join(), /deferred: #12/);
  store.removeRuntime(defer.id, { by: "alice" });
  // v1 files are never read.
  fs.writeFileSync(path.join(dir, "PAUSED_DISPATCH"), "x");
  fs.writeFileSync(path.join(dir, "deferred.txt"), "12\n");
  advance(30_000);
  assert.equal((await tick(engine)).started.length, 1);
});

test("tick: a launch whose create() throws is failed and raises a maintainer-only decision (never silent)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  mem.create = () => {
    throw new Error("quota");
  };
  const t1 = await tick(engine);
  const first = t1.started[0].run;
  assert.equal(runs.readRun(dir, first).state, "failed");
  assert.deepEqual(attentionRuns(runs.listRuns(dir)).map((r) => r.run), [first]);
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, first).routed.next, "decision");
  assert.ok(signals.pendingSignals(dir).some((s) => s.key === `run:${first}:failed`));
  const open = decisions.openDecisions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].maintainerOnly, true);
  assert.match(open[0].question, /failed to start \(start failed: quota\)/);
  assert.deepEqual(attentionRuns(runs.listRuns(dir)), []);
});

test("collect: a report naming another run, issue or PR does not mark this run reported", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.retryBudget = 0;
  const run = (await tick(engine)).started[0].run;
  mem.finish(run, report({ role: "implementer", issue: 12, pr: 30, run: "someone-else", status: "awaiting-approval", next: "verify" }));
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "running"); // re-asked
  assert.match(runs.readRun(dir, run).delivery.lastError, /names another run \(someone-else\)/);
  assert.equal(reportMatches({ role: "implementer", issue: 13 }, { role: "implementer", run: "r", ref: { issue: 12 } }), false);
  assert.equal(reportMatches({ role: "verifier", pr: 31 }, { role: "verifier", run: "r", ref: { issue: 12, pr: 30 } }), false);
  assert.equal(reportMatches({ role: "verifier", pr: 30, run: "r" }, { role: "verifier", run: "r", ref: { issue: 12, pr: 30 } }), true);
});

test("fill: without a launcher an admitted queued job stays queued until a run for it exists", async (t) => {
  const { dir, engine, advance } = setup(t, { launcher: false, prs: [bare(30, 12)] });
  enqueueJobs(dir, [{ role: "verifier", issue: 12, pr: 30, cause: "x" }], engine.now());
  const t1 = await tick(engine);
  assert.deepEqual(t1.signals, ["ready:verifier:pr-30"]);
  assert.equal(readQueue(dir).length, 1);
  advance(30_000);
  await tick(engine);
  assert.equal(readQueue(dir).length, 1);
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "verifier", run: "v1" }, engine.now()), engine.now());
  runs.transition(dir, r.run, "starting", {}, engine.now());
  advance(30_000);
  await tick(engine);
  assert.equal(readQueue(dir).length, 0);
});

test("tick: one engine at a time (the lease); a dead holder's lease is taken over", async (t) => {
  const { dir, engine } = setup(t, { launcher: false });
  const now = engine.now();
  const held = acquireLease(dir, { now, host: "h1", pid: 111, alive: () => true });
  assert.equal(held.ok, true);
  assert.equal(acquireLease(dir, { now, host: "h1", pid: 222, alive: () => true }).ok, false);
  const r = await tick({ ...engine, host: "h2" });
  assert.equal(r.skipped, "lease");
  assert.equal(acquireLease(dir, { now, host: "h1", pid: 222, alive: () => false }).ok, true);
  assert.equal(acquireLease(dir, { now: now + LEASE_MS + 1, host: "h3", pid: 1, alive: () => true }).ok, true);
});

test("tick: an approval lands the PR, feedback revises it, a reply resumes a Blocked issue; one job per signal", async (t) => {
  const HEAD = "a".repeat(40);
  const marker = (at, m) => ({ at, body: `<!-- apm:${m} -->\n[claude] ready`, login: "alice", bot: false });
  const pr = (number, issueNo, items) => ({ number, title: `PR ${number}`, isDraft: false, author: { login: "bot" }, headRefName: `agent/issue-${issueNo}`, baseRefName: "main", isCrossRepository: false, headRefOid: HEAD, labels: [{ name: "PendingReview" }], comments: items, reviewItems: [], headAt: "2026-12-06T08:00:00Z", complete: true });
  const blocked = { ...issue(14, ["Blocked"]), items: [marker("2026-12-06T08:00:00Z", "needs-user"), { at: "2026-12-06T09:00:00Z", body: "Use option A.", login: "alice", bot: false }] };
  const prs = [
    { ...pr(30, 12, [marker("2026-12-06T08:00:00Z", "awaiting-approval")]), reviewItems: [{ at: "2026-12-06T09:00:00Z", body: "", login: "alice", bot: false, approved: true, commit: HEAD }] },
    pr(31, 13, [marker("2026-12-06T08:00:00Z", "awaiting-approval"), { at: "2026-12-06T09:00:00Z", body: "Rename the button.", login: "alice", bot: false }]),
    pr(32, 15, [marker("2026-12-06T08:00:00Z", "awaiting-approval"), { at: "2026-12-06T09:00:00Z", body: "/reject", login: "alice", bot: false }]),
  ];
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingReview"]), issue(13, ["PendingReview"]), blocked, issue(15, ["PendingReview"])], prs });
  engine.gh = { defaultBranch: () => "main", labeler: () => null };
  engine.config = { ...config, dispatch: { ...config.dispatch, maxImplementers: 5 } };
  const t1 = await tick(engine);
  assert.deepEqual(t1.signalJobs, [
    { role: "lander", phase: null, issue: 12, pr: 30 },
    { role: "implementer", phase: "revise", issue: 13, pr: 31 },
    { role: "implementer", phase: "implement", issue: 14, pr: null },
  ]);
  const started = t1.started.map((s) => [s.job.role, s.job.phase ?? null, s.job.pr ?? s.job.issue]);
  assert.ok(started.some(([role, , n]) => role === "lander" && n === 30), JSON.stringify(started));
  assert.ok(started.some(([role, phase, n]) => role === "implementer" && phase === "revise" && n === 31));
  // The signals still show on the next tick, but their runs took them: nothing new starts for them.
  for (const s of t1.started) mem.finish(s.run, "still working");
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.signalJobs, []);
  assert.ok(runs.listRuns(dir).filter((r) => r.role === "lander").length === 1);
});

test("tick: queued jobs of closed work start nothing and are dropped; a v1 lander finds its issue's open PR (A12)", async (t) => {
  const openPr = { number: 70, title: "PR 70", isDraft: false, author: { login: "bot" }, headRefName: "agent/issue-7", baseRefName: "main", isCrossRepository: false, headRefOid: "a".repeat(40), labels: [{ name: "PendingReview" }], comments: [], reviewItems: [], complete: true };
  const { dir, engine, built, advance } = setup(t, { issues: [issue(7, ["Working"])], prs: [openPr] });
  engine.config = { ...config, dispatch: { ...config.dispatch, maxImplementers: 3 } };
  enqueueJobs(dir, [
    { role: "implementer", issue: 64, phase: "implement", continuation: true },
    { role: "lander", issue: 43, phase: "land", continuation: true },
    { role: "lander", issue: 7, phase: "land", continuation: true },
  ], engine.now());
  const t1 = await tick(engine);
  assert.deepEqual(t1.errors, []);
  // Only the open work starts: #7's lander on its PR (and PR 70's verifier, from the PendingReview rule).
  assert.deepEqual(t1.started.map((s) => [s.job.role, s.job.pr]).sort(), [["lander", 70], ["verifier", 70]]);
  assert.ok(built.every((b) => b.job.issue === 7));
  assert.deepEqual(readQueue(dir).map((q) => q.reasons[0].split(" (")[0]).sort(), ["#43 has no open PR", "#64 is not open"]);
  advance(GONE_GRACE_MS);
  const t2 = await tick(engine);
  assert.deepEqual(t2.started, []);
  assert.deepEqual(t2.dropped.map((d) => d.reason).sort(), ["#43 has no open PR", "#64 is not open"]);
  assert.deepEqual(readQueue(dir), []);
});

test("tick: a v1 ledger line for closed work rebuilds a lost run through lostRunsFromLedger and starts nothing (A12)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [] });
  fs.writeFileSync(path.join(dir, "agents.md"), `#64 implementer running -> report · since 2026-12-06T09:00:00Z · id:abcdef12 · provider:claude · run:r64\n`);
  const lost = lostRunsFromLedger(dir, { repo: "acme/widgets", now: engine.now() });
  assert.equal(lost.length, 1);
  assert.equal(lost[0].run, "r64");
  assert.equal(lost[0].state, "lost");
  assert.equal(lost[0].role, "implementer");
  assert.equal(lost[0].ref.issue, 64);
  // Create the run records the way applyMigration does.
  for (const r of lost) if (!runs.readRun(dir, r.run)) runs.createRun(dir, r, engine.now());
  const t1 = await tick(engine);
  assert.deepEqual(t1.started, [], "closed work from the ledger starts nothing");
  assert.equal(mem.agents.size, 0);
  assert.equal(runs.readRun(dir, "r64").state, "lost");
  advance(GONE_GRACE_MS);
  const t2 = await tick(engine);
  assert.deepEqual(t2.started, [], "still nothing after the gone grace");
  assert.equal(mem.agents.size, 0);
  assert.equal(runs.readRun(dir, "r64").state, "lost");
});

test("tick: work the overseer queues with apm-flow start goes before other ready work (A11, a rule such as Size:S first)", async (t) => {
  // #20 (Size:M) comes first in pick order; the overseer applies "Size:S first" by queueing #21 (Size:S).
  const { dir, engine } = setup(t, { issues: [issue(20, ["PendingPick", "Size:M"]), issue(21, ["PendingPick", "Size:S"])] });
  enqueueJobs(dir, [{ role: "implementer", issue: 21, phase: "implement", cause: "rule" }], engine.now());
  const t1 = await tick(engine);
  assert.deepEqual(t1.started.map((s) => s.job.issue), [21]);
  assert.match(t1.refused.find((r) => r.job.issue === 20).reasons.join(), /capacity/);
});

test("tick: a Working issue without a run takes no slot; it is adopted as a lost run and put to a decision, never retried (A12)", async (t) => {
  const { dir, engine, advance } = setup(t, { launcher: false, issues: [issue(12, ["PendingPick"]), issue(88, ["Working"])], prs: [] });
  const t1 = await tick(engine);
  assert.deepEqual(t1.orphans.map((o) => o.issue), [88]);
  assert.deepEqual(t1.signals.filter((s) => s.startsWith("ready:")), ["ready:implementer:issue-12"]);
  const orphan = runs.listRuns(dir, { issue: 88 })[0];
  assert.equal(orphan.state, "lost");
  assert.equal(orphan.startedBy.kind, "orphan");
  assert.equal(orphan.routed.next, "decision");
  const open = decisions.openDecisions(dir);
  assert.equal(open.length, 1);
  assert.match(open[0].question, /#88 .* is Working on GitHub, but no agent works on it/);
  // Adopted once: later ticks add no run and no decision.
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.orphans, []);
  assert.equal(runs.listRuns(dir, { issue: 88 }).length, 1);
  assert.equal(decisions.openDecisions(dir).length, 1);
});

test("closed work: a live verifier and lander on a merged PR are stopped after the grace, releasing lock and workspace (live acceptance)", async () => {
  const { stopClosedWork } = await import("../workflow/lib/engine/tick.mjs");
  const { activeLocks, takeLock } = await import("../workflow/lib/mergelock.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-gone-"));
  let clock = Date.parse("2026-12-06T14:44:00Z");
  const archived = [];
  const archivedWorkspaces = [];
  const engine = {
    dir,
    repo: "acme/widgets",
    config,
    now: () => clock,
    backends: {
      memory: {
        archive: async (h) => archived.push(h.agentId),
        archiveWorkspace: async (id) => archivedWorkspaces.push(id),
      },
    },
  };
  const mk = (role, ref, agentId, workspaceId = null) => {
    const r = runs.newRun({ repo: "acme/widgets", ...ref, role, phase: runs.ROLE_PHASE[role], startedBy: { kind: "engine" } }, clock);
    r.state = "running";
    r.backend = { kind: "memory", agentId, ...(workspaceId ? { workspaceId } : {}) };
    runs.createRun(dir, r, clock);
    return r.run;
  };
  const verifier = mk("verifier", { issue: 183, pr: 186 }, "v1", "ws-183");
  const lander = mk("lander", { issue: 183, pr: 186 }, "l1", "ws-186");
  const live = mk("implementer", { issue: 7, pr: null }, "i1", "ws-7");
  takeLock(dir, { pr: 186, now: clock });
  assert.equal(activeLocks(dir, clock).length, 1);
  const snap = (at) => ({ at: new Date(at).toISOString(), issues: [issue(7, ["Working"])], prs: [] });
  assert.deepEqual(await stopClosedWork(engine, snap(clock), runs.listRuns(dir)), []);
  assert.ok(runs.readRun(dir, verifier).goneAt);
  assert.ok(runs.readRun(dir, lander).goneAt);
  clock += GONE_GRACE_MS;
  const out = await stopClosedWork(engine, snap(clock), runs.listRuns(dir));
  assert.deepEqual(out.map((x) => x.run).sort(), [verifier, lander].sort());
  assert.equal(runs.readRun(dir, verifier).state, "cancelled");
  assert.match(runs.readRun(dir, verifier).note, /PR #186 is not open/);
  assert.equal(runs.readRun(dir, lander).state, "cancelled");
  assert.match(runs.readRun(dir, lander).note, /PR #186 is not open/);
  assert.deepEqual([...archived].sort(), ["l1", "v1"]);
  assert.deepEqual([...archivedWorkspaces].sort(), ["ws-183", "ws-186"]);
  assert.deepEqual(activeLocks(dir, clock), []);
  assert.equal(runs.readRun(dir, live).state, "running");
});

test("fill: a job queued before the snapshot whose PR has merged waits, then is dropped, and never starts (live acceptance)", async (t) => {
  const { dir, engine, built, advance } = setup(t, { prs: [] });
  // The maintainer approved release PR 198 and the engine queued a lander; the PR merged before the lander started.
  enqueueJobs(dir, [{ role: "lander", issue: null, pr: 198, cause: "signal:pr-198" }], engine.now());
  advance(30_000);
  const t1 = await tick(engine);
  assert.equal(built.length, 0);
  assert.equal(readQueue(dir).length, 1);
  advance(GONE_GRACE_MS);
  const t2 = await tick(engine);
  assert.equal(built.length, 0);
  assert.deepEqual(t2.dropped.map((d) => d.job.pr), [198]);
  assert.equal(readQueue(dir).length, 0);
});

test("tick: a retried worker hands off its prior conversation via forkContext when switching provider on quota", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-handoff-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  engine.store = store;
  engine.config.dispatch = { ...engine.config.dispatch, provider: "claude", providers: ["claude", "codex"], roles: { implementer: ["claude", "codex"] } };
  engine.config.quota = { ...engine.config.quota, enabled: true, pausePercent: 90 };

  // First attempt starts on claude, produces work, then ends without a report when claude hits quota.
  const t1 = await tick(engine);
  const r1 = t1.started[0].run;
  const a1 = mem.byRun(r1);
  assert.equal(a1.spec.provider, "claude");
  mem.finish(r1, "Halfway through editing parser.mjs");
  mem.setUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: 95, resetsAt: new Date(engine.now() + 3600_000).toISOString() }] }] });

  // Two re-asks still get no report -> no_report -> maintainer approves new agent on codex with forkContext attached.
  for (let i = 0; i < 4; i++) {
    advance(30_000);
    await tick(engine);
    if (mem.byRun(r1).status === "running") mem.finish(r1, "rate limit exceeded");
  }
  const open = decisions.openDecisions(dir).find((d) => d.run === r1);
  assert.ok(open);
  decisions.decide(dir, open.id, "approve-create-agent", { by: "alice" });
  advance(30_000);
  await tick(engine);
  const all = runs.listRuns(dir).sort((a, b) => a.attempt - b.attempt);
  assert.equal(all.length, 2);
  const r2 = all[1];
  assert.equal(r2.provider, "codex");
  const a2 = mem.byRun(r2.run);
  assert.equal(a2.spec.provider, "codex");
  assert.equal(a2.spec.attachments.length, 1);
  assert.match(a2.spec.attachments[0].text, /Halfway through editing parser\.mjs/);
  const events = readEvents(dir, { run: r2.run });
  assert.ok(events.some((e) => e.kind === "run.handoff" && e.from === r1 && e.toProvider === "codex"));
});

test("tick: drain (graceful off) lets live implementer and verifier finish and report, but starts nothing routed (#199)", async (t) => {
  const openPr = { number: 50, title: "PR 50", isDraft: false, author: { login: "bot" }, headRefName: "agent/issue-11", baseRefName: "main", isCrossRepository: false, headRefOid: "a".repeat(40), labels: [{ name: "PendingReview" }], comments: [], reviewItems: [], complete: true };
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(10, ["PendingPick"]), issue(11, ["PendingReview"]), issue(12, ["PendingPick"])], prs: [openPr] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-drain-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  engine.store = store;

  // Start implementer (#10) and verifier (PR #50).
  const t1 = await tick(engine);
  assert.deepEqual(t1.started.map((s) => s.job.role).sort(), ["implementer", "verifier"]);
  const imp = t1.started.find((s) => s.job.role === "implementer").run;
  const ver = t1.started.find((s) => s.job.role === "verifier").run;

  // Graceful off (drain).
  const p = pauseCmd(store, { by: "alice", reason: "before release" });
  assert.equal(p.entry.drain, true);

  // Both finish with reports that normally route to verifier and revise.
  mem.finish(imp, report({ role: "implementer", issue: 10, pr: 51, status: "awaiting-approval", next: "verify", run: imp }));
  mem.finish(ver, report({ role: "verifier", issue: 11, pr: 50, status: "fail", next: "implementer", head: "a".repeat(40), run: ver }));
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  assert.equal(runs.readRun(dir, imp).state, "reported");
  assert.equal(runs.readRun(dir, ver).state, "reported");
  assert.equal(t2.routed.length, 2);
  // Nothing starts while draining/off — neither #12 nor the routed verifier/revise jobs.
  assert.deepEqual(t2.started, []);
  // Routed jobs are preserved in the queue for when the engine resumes.
  const qRoles = readQueue(dir).map((q) => `${q.job.role}:${q.job.pr}`).sort();
  assert.deepEqual(qRoles, ["implementer:50", "verifier:51"]);
  // Engine signal notifies the overseer.
  assert.ok(signals.pendingSignals(dir).some((s) => s.key === `engine:pause:${p.entry.id}` && /never resume without the maintainer/.test(s.text)));
});

test("tick: hard off stops and archives live implementer and verifier within one tick, and resume continues both (#199)", async (t) => {
  const openPr = { number: 50, title: "PR 50", isDraft: false, author: { login: "bot" }, headRefName: "agent/issue-11", baseRefName: "main", isCrossRepository: false, headRefOid: "a".repeat(40), labels: [{ name: "PendingReview" }], comments: [], reviewItems: [], complete: true };
  const { dir, mem, engine, built, advance } = setup(t, { issues: [issue(10, ["PendingPick"]), issue(11, ["PendingReview"])], prs: [openPr] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-hardoff-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  engine.store = store;

  // Start implementer (#10) and verifier (PR #50).
  const t1 = await tick(engine);
  assert.deepEqual(t1.started.map((s) => s.job.role).sort(), ["implementer", "verifier"]);
  const [r1, r2] = t1.started.map((s) => s.run);

  // Hard off (`pause --now`).
  const p = pauseCmd(store, { by: "alice", reason: "release freeze", now: true });
  assert.equal(p.entry.hard, true);
  assert.equal(p.entry.drain, false);

  // Within one tick: both are cancelled with "stopped by alice: hard off", archived on the backend, and recorded on the pause entry.
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  assert.equal(t2.hardStopped.length, 2);
  assert.deepEqual(t2.started, []);
  for (const id of [r1, r2]) {
    const r = runs.readRun(dir, id);
    assert.equal(r.state, "cancelled");
    assert.equal(r.note, "stopped by alice: hard off");
    assert.equal(mem.byRun(id).archived, true);
  }
  const activeAgents = (await mem.list({ labels: { "apm.repo": "acme/widgets" } })).filter((a) => !a.archived);
  assert.equal(activeAgents.length, 0);

  const savedPause = store.runtime({ kind: "pause" }).find((e) => e.id === p.entry.id);
  assert.equal(savedPause.stopped.length, 2);

  // Resume: requeues both as continuations (`continuation: true`), and the next tick starts both.
  const resumed = resumeCmd(store, { by: "alice" });
  const stopped = resumed.removed.flatMap((e) => e.stopped || []);
  const { queued } = requeueStoppedRuns(dir, stopped, { by: "alice", now: engine.now() });
  assert.equal(queued.length, 2);
  assert.ok(queued.every((j) => j.continuation === true && j.attempt === 2 && j.handoffFrom?.agentId));

  advance(30_000);
  const t3 = await tick(engine);
  assert.deepEqual(t3.errors, []);
  assert.deepEqual(t3.started.map((s) => s.job.role).sort(), ["implementer", "verifier"]);
  // Continued jobs keep their targets (issue #10 and PR #50) and continuation flag.
  const continued = built.slice(2);
  assert.ok(continued.every((b) => b.job.continuation === true));
  assert.deepEqual(continued.map((b) => b.job.pr ?? b.job.issue).sort((a, b) => a - b), [10, 50]);
});

test("tick: hard-off stopped snapshots survive plain pause, expiry, and preserve hand-queued provider jobs (#199)", async (t) => {
  const { dir, engine, advance } = setup(t, { issues: [issue(10, ["PendingPick"])] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-hardoff-edge-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  engine.store = store;

  // pause --now rejects --for / --until.
  assert.throws(() => pauseCmd(store, { by: "alice", now: true, for: "1h" }), /cannot be combined with --for or --until/);

  // Start implementer (#10), hard off, stop within one tick.
  const t1 = await tick(engine);
  assert.equal(t1.started.length, 1);
  const p1 = pauseCmd(store, { by: "alice", now: true });
  advance(30_000);
  await tick(engine);
  assert.equal(store.runtime({ kind: "pause" }).find((e) => e.id === p1.entry.id).stopped.length, 1);

  // Plain pause after hard off preserves the stopped snapshots.
  const p2 = pauseCmd(store, { by: "alice", reason: "switch to drain" });
  assert.equal(p2.entry.drain, true);
  assert.equal(p2.entry.stopped.length, 1);

  // Hand-queued job with explicit provider is preserved by requeueStoppedRuns.
  const customJob = { role: "implementer", issue: 10, pr: null, phase: "implement", attempt: 1, provider: "codex" };
  enqueueJobs(dir, [customJob], engine.now());
  requeueStoppedRuns(dir, p2.entry.stopped, { by: "alice", now: engine.now() });
  const q = readQueue(dir);
  assert.equal(q.length, 1);
  assert.equal(q[0].job.provider, "codex");

  // If a pause with stopped runs expires (e.g. via extendRuntime), the next tick requeues them before dropping it.
  store.extendRuntime(p2.entry.id, new Date(engine.now() + 60_000).toISOString(), { by: "alice" });
  advance(120_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  assert.equal(store.runtime({ kind: "pause" }).length, 0);
});

test("tick: Backlog promotion promotes best eligible issue when PendingPick is empty, records event, and starts it next tick", async (t) => {
  const bIssue = (number, labels, { type = "Bug", body = "", login = "alice" } = {}) => ({
    number, title: `Issue ${number}`, body, labels: labels.map((name) => ({ name })),
    type: type ? { name: type } : null, user: { login, type: "User" }, items: [], complete: true,
  });
  // Live-check scenario (#152 and #154): #154 depends on #152; #155 is Size:L (planner, skipped); #156 is lower priority.
  const issues = [
    bIssue(154, ["Backlog", "Priority:P0", "Size:S"], { body: "Depends on #152" }),
    bIssue(152, ["Backlog", "Priority:P1", "Size:S"]),
    bIssue(155, ["Backlog", "Priority:P0", "Size:L"]),
    bIssue(156, ["Backlog", "Priority:P2", "Size:S"]),
  ];
  const { dir, mem, engine, advance, snapshot } = setup(t, { issues });
  engine.config = { ...config, dispatch: { ...config.dispatch, maxImplementers: 2, backlog: { ...config.dispatch.backlog, maxPerRun: 1 } } };
  const calls = [];
  engine.gh = {
    setState: (n, _states, to) => {
      calls.push(["state", n, to]);
      const target = snapshot.issues.find((x) => x.number === n);
      if (target) target.labels = [...target.labels.filter((l) => l.name !== "Backlog"), { name: to }];
    },
    comment: (n, body) => calls.push(["comment", n, body]),
    labeler: () => null,
  };

  // Tick 1: PendingPick empty, maxPerRun: 1 -> promotes #152 only (#154 depends on #152, #155 is Size:L).
  const t1 = await tick(engine);
  assert.deepEqual(t1.promoted.map((p) => p.issue), [152]);
  assert.deepEqual(calls, [
    ["state", 152, "PendingPick"],
    ["comment", 152, "<!-- apm:promoted -->\n[apm] Picked from Backlog with capacity free; rank inputs: Priority:P1, Bug, Size:S."],
  ]);
  const ev = readEvents(dir, { kind: "backlog.promote" });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].issue, 152);
  assert.equal(ev[0].why, "Priority:P1, Bug, Size:S");
  assert.match(ev[0].quota, /below 70%/);

  // Tick 2: #152 is now PendingPick -> fill starts #152; 1 slot still free, so #156 is promoted (#154 still waits on #152).
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.started.map((s) => s.job.issue), [152]);
  assert.deepEqual(t2.promoted.map((p) => p.issue), [156]);

  // Tick 3: #152 finishes and closes, #156 starts -> 1 slot free, #154's dependency is closed -> #154 is promoted!
  const r152 = t2.started[0].run;
  mem.finish(r152, report({ role: "implementer", issue: 152, pr: 200, status: "awaiting-approval", next: "verify" }));
  snapshot.issues = snapshot.issues.filter((i) => i.number !== 152);
  advance(30_000);
  const t3 = await tick(engine);
  assert.deepEqual(t3.started.filter((s) => s.job.role === "implementer").map((s) => s.job.issue), [156]);
  assert.deepEqual(t3.promoted.map((p) => p.issue), [154]);
});

test("tick: Backlog promotion respects PendingPick capacity, quota, pause/drain, hold, defer, disabled, and stale snapshot", async (t) => {
  const bIssue = (number, labels, { type = "Bug", body = "", login = "alice" } = {}) => ({
    number, title: `Issue ${number}`, body, labels: labels.map((name) => ({ name })),
    type: type ? { name: type } : null, user: { login, type: "User" }, items: [], complete: true,
  });
  const makeCase = (t, { issues, prs = [], cfg = {}, usagePct = null, storeSetup = null, refresh = true } = {}) => {
    const { dir, mem, engine, advance, snapshot } = setup(t, { issues, prs });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-bl-home-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
    engine.store = store;
    engine.config = {
      ...config,
      dispatch: { ...config.dispatch, provider: "claude", providers: [], roles: {}, maxImplementers: 1, ...cfg.dispatch },
      quota: { ...config.quota, ...cfg.quota },
    };
    if (!refresh) engine.github = null;
    if (usagePct != null) {
      mem.setUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: usagePct, resetsAt: new Date(engine.now() + 3600_000).toISOString() }] }] });
    }
    if (storeSetup) storeSetup(store);
    const calls = [];
    engine.gh = { setState: (n, _s, to) => calls.push(["state", n, to]), comment: (n, b) => calls.push(["comment", n, b]), labeler: () => null };
    return { dir, mem, engine, advance, snapshot, calls };
  };

  // 1. Ready PendingPick takes the capacity -> Backlog not promoted.
  {
    const { engine, calls } = makeCase(t, { issues: [bIssue(1, ["PendingPick"]), bIssue(2, ["Backlog", "Size:S"])] });
    const res = await tick(engine);
    assert.deepEqual(res.started.map((s) => s.job.issue), [1]);
    assert.deepEqual(res.promoted, []);
    assert.deepEqual(calls, []);
  }

  // 2. Dependent PendingPick does NOT block Backlog promotion.
  {
    const { engine } = makeCase(t, { issues: [bIssue(1, ["PendingPick"], { body: "Depends on #9" }), bIssue(9, ["Working"]), bIssue(2, ["Backlog", "Size:S"])] });
    const res = await tick(engine);
    assert.deepEqual(res.promoted.map((p) => p.issue), [2]);
  }

  // 3. Over dispatch.backlog.quotaPercent -> not promoted.
  {
    const { engine } = makeCase(t, { issues: [bIssue(2, ["Backlog", "Size:S"])], cfg: { quota: { enabled: true, pausePercent: 90 } }, usagePct: 75 });
    const res = await tick(engine);
    assert.deepEqual(res.promoted, []);
  }

  // 4. Over quota.startWorkPercent (when lower than backlog.quotaPercent) -> not promoted.
  {
    const { engine } = makeCase(t, { issues: [bIssue(2, ["Backlog", "Size:S"])], cfg: { quota: { enabled: true, pausePercent: 90, startWorkPercent: 50 } }, usagePct: 55 });
    const res = await tick(engine);
    assert.deepEqual(res.promoted, []);
  }

  // 5. Dispatch-wide pause (including drain) -> not promoted.
  {
    const { engine } = makeCase(t, {
      issues: [bIssue(2, ["Backlog", "Size:S"])],
      storeSetup: (s) => s.addRuntime({ kind: "pause", reason: "draining", by: "alice" }),
    });
    const res = await tick(engine);
    assert.deepEqual(res.promoted, []);
  }

  // 6. Held or deferred issue -> skipped, next eligible issue promoted instead.
  {
    const { engine } = makeCase(t, {
      issues: [bIssue(2, ["Backlog", "Priority:P0", "Size:S"]), bIssue(3, ["Backlog", "Priority:P1", "Size:S"]), bIssue(4, ["Backlog", "Priority:P2", "Size:S"])],
      storeSetup: (s) => {
        s.addRuntime({ kind: "hold", issue: 2, reason: "wait", by: "alice" });
        s.addRuntime({ kind: "defer", issue: 3, reason: "later", by: "alice" });
      },
    });
    const res = await tick(engine);
    assert.deepEqual(res.promoted.map((p) => p.issue), [4]);
  }

  // 7. Issue with an open PR -> skipped.
  {
    const { engine } = makeCase(t, { issues: [bIssue(2, ["Backlog", "Size:S"])], prs: [bare(20, 2)] });
    const res = await tick(engine);
    assert.deepEqual(res.promoted, []);
  }

  // 8. Disabled via dispatch.backlog.enabled: false -> not promoted.
  {
    const { engine } = makeCase(t, {
      issues: [bIssue(2, ["Backlog", "Size:S"])],
      cfg: { dispatch: { backlog: { ...config.dispatch.backlog, enabled: false } } },
    });
    const res = await tick(engine);
    assert.deepEqual(res.promoted, []);
  }

  // 9. Stale snapshot (no refresh) does not promote the same issue twice.
  {
    const { engine, advance } = makeCase(t, { issues: [bIssue(2, ["Backlog", "Size:S"])], refresh: false });
    const t1 = await tick(engine);
    assert.deepEqual(t1.promoted.map((p) => p.issue), [2]);
    advance(30_000);
    const t2 = await tick(engine);
    assert.deepEqual(t2.promoted, []);
  }
});

test("broker pass: requests are answered from local state with no GitHub call, and a tick brokers before its snapshot (design 7.3)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  const run = (await tick(engine)).started[0].run;
  const bash = (id, command) => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command } });
  mem.ask(run, bash("p1", "gh pr merge 12 --squash"));
  mem.ask(run, bash("p2", "npm view left-pad version"));
  let refreshed = 0;
  const local = { ...engine, github: { refresh: () => (refreshed++, null) } };
  const r = await brokerPass(local);
  assert.deepEqual(r, { runs: 1, pending: 1 });
  assert.equal(refreshed, 0);
  assert.deepEqual(mem.sent.filter((s) => s.permission).map((s) => [s.permission, s.response.behavior]), [["p1", "deny"]]);
  // A tick runs the broker first: a request that arrived is answered even when GitHub then fails.
  mem.ask(run, bash("p3", "git status"));
  advance(30_000);
  const order = [];
  const failing = { ...engine, github: { refresh: () => (order.push(mem.sent.filter((s) => s.permission).length), Promise.reject(new Error("GitHub is down"))) } };
  const res = await tick(failing);
  assert.equal(order[0], 2, "p3 was answered before the snapshot");
  assert.ok(res.errors.some((e) => e.step === "snapshot"));
  assert.equal(runs.readRun(dir, run).state, "waiting");
});

test("unattended-allow settles what would wait, never a deny; a hand-switched full-access mode is flagged (design 7.4)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: dir, XDG_STATE_HOME: dir, HOME: "/nonexistent" }, now: engine.now });
  const run = (await tick(engine)).started[0].run;
  const eng = { ...engine, store };
  const bash = (id, command) => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command } });
  mem.ask(run, bash("p1", "npm view react version"));
  await brokerPass(eng);
  assert.equal(mem.sent.filter((s) => s.permission).length, 0, "pending without the entry");
  store.addRuntime({ kind: "unattended-allow", run, until: new Date(Date.parse("2026-12-06T11:00:00Z")).toISOString(), reason: "overnight", by: "alice" });
  mem.ask(run, bash("p2", "git push origin main"));
  mem.ask(run, bash("p3", "npm view left-pad version"));
  advance(1000);
  await brokerPass(eng);
  const answers = Object.fromEntries(mem.sent.filter((s) => s.permission).map((s) => [s.permission, s.response.behavior]));
  assert.deepEqual(answers, { p1: "allow", p2: "deny", p3: "allow" }, "the pending request is re-decided; Tier 0 still denies");
  // A hand-switched native bypass mode is recorded on the run, and cleared when it is switched back.
  mem.byRun(run).modeId = "full-access";
  await brokerPass(eng);
  assert.equal(runs.readRun(dir, run).bypass, "full-access");
  assert.ok(readEvents(dir, { kind: "permission.bypass_detected" }).length === 1);
  mem.byRun(run).modeId = "accept-edits";
  await brokerPass(eng);
  assert.equal(runs.readRun(dir, run).bypass, null);
});

test("measured asking: waitMs on every resolution, a notification at askTimeout, a lost run at askTimeoutFatal, asks per merged PR (design 7.6)", async (t) => {
  const { askTimeouts, askStats } = await import("../workflow/lib/engine/asktimeout.mjs");
  const notified = [];
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  const eng = { ...engine, config: { ...config, notify: ["notify-send", "{title}", "{message}"], permissions: { askTimeout: "5m", askTimeoutFatal: "60m" } } };
  const run = (await tick(eng)).started[0].run;
  const bash = (id, command) => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command } });
  mem.ask(run, bash("p1", "npm view left-pad version"));
  await brokerPass(eng);
  assert.deepEqual(await askTimeouts(eng, { backend: mem }), { notified: [], failed: [] });
  advance(6 * 60_000);
  const soft = await askTimeouts(eng, { backend: mem });
  assert.deepEqual(soft.notified.map((n) => [n.request, n.waitMs]), [["p1", 6 * 60_000]]);
  assert.deepEqual((await askTimeouts(eng, { backend: mem })).notified, [], "notified once");
  assert.ok(readEvents(dir, { kind: "permission.notify" }).length === 1);
  // The maintainer answers in Paseo: the resolution carries how long the request waited.
  mem.answer(run, "p1");
  await brokerPass(eng);
  assert.deepEqual(readEvents(dir, { kind: "permission.resolved" }).map((e) => [e.resolution, e.waitMs]), [["paseo", 6 * 60_000]]);
  // A request nobody answers for an hour ends the run as lost, with the subject in its note.
  mem.ask(run, bash("p2", "npm view react version"));
  await brokerPass(eng);
  advance(61 * 60_000);
  const hard = await askTimeouts(eng, { backend: mem });
  assert.equal(hard.failed.length, 1);
  assert.equal(runs.readRun(dir, run).state, "lost");
  assert.match(runs.readRun(dir, run).note, /permission ask timed out after 60m: npm view react version/);
  const rows = askStats(dir);
  assert.equal(rows[0].asks, 2);
  assert.equal(rows[0].waitTotalMs, 6 * 60_000 + 61 * 60_000);
  void notified;
});

test("quota rejection on AGY suspends without publishing, releases capacity, and auto-resumes on the original conversation", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini", "claude"], roles: {} } };
  let published = 0;
  engine.publisher = async () => { published++; return { published: true }; };
  const run = (await tick(engine)).started[0].run;
  const original = runs.readRun(dir, run);
  assert.equal(original.provider, "agy:gemini");
  mem.fail(run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1m0s.");
  advance(30_000);
  const held = await tick(engine);
  assert.deepEqual(held.collected, [{ run, to: "suspended", pool: "agy:gemini" }]);
  assert.deepEqual(runs.activeByRole(runs.listRuns(dir)), {});
  assert.equal(mem.sent.length, 0);
  assert.equal(published, 0);
  assert.equal(decisions.openDecisions(dir).length, 0, "routine quota suspension opens 0 decisions");
  assert.equal((await tick(engine)).resumed.length, 0, "does not resume before retryAt");

  advance(61_000);
  const send = mem.send;
  mem.send = (...args) => { send(...args); throw new Error("reply disconnected"); };
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  mem.send = send;
  const resumed = await tick(engine);
  const active = runs.readRun(dir, run);
  assert.deepEqual(resumed.resumed, [{ run, to: "running" }]);
  assert.equal(active.backend.agentId, original.backend.agentId);
  assert.equal(active.attempt, original.attempt);
  assert.equal(active.quotaProbe, "agy:gemini");
  assert.equal(mem.agents.size, 1);
  assert.equal(mem.sent.length, 1);
  assert.equal(published, 0);
  mem.finish(run, report({ role: "implementer", run, issue: 12, pr: 55, status: "awaiting-approval", next: "verify" }), new Date(engine.now()).toISOString());
  await tick(engine);
  assert.equal(published, 1);
});

test("profile mismatch while suspended holds in paused: profile-mismatch and requires maintainer choice", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const originalRun = (await tick(engine)).started[0].run;
  mem.fail(originalRun, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
  await tick(engine);

  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "claude", providers: ["claude"], roles: {} } };
  advance(61_000);
  await tick(engine);
  const held = runs.readRun(dir, originalRun);
  assert.equal(held.state, "suspended");
  assert.equal(held.suspension.substate, "paused: profile-mismatch");
  const decision = decisions.openDecisions(dir).find((d) => d.run === originalRun);
  assert.equal(decision.maintainerOnly, true);
  assert.deepEqual(decision.options.map((o) => o.id), ["resume-original", "update-resume", "handoff", "overseer-diagnose"]);
  decisions.decide(dir, decision.id, "resume-original", { by: "alice", now: engine.now() });
  await tick(engine); // route() applies resume-original
  const resumed = await tick(engine); // resumeSuspended() resumes original conversation
  assert.deepEqual(resumed.resumed, [{ run: originalRun, to: "running" }]);
  assert.equal(mem.agents.size, 1);
});

test("a resume-original answer with a broken role policy opens a new decision instead of stalling silently", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const originalRun = (await tick(engine)).started[0].run;
  mem.fail(originalRun, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
  await tick(engine);

  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "claude", providers: ["claude"], roles: {} } };
  advance(61_000);
  await tick(engine);
  const decision = decisions.openDecisions(dir).find((d) => d.run === originalRun);
  decisions.decide(dir, decision.id, "resume-original", { by: "alice", now: engine.now() });
  await tick(engine); // route() applies resume-original
  // The role policy no longer compiles (an unknown capability): the resume must not stall with no note.
  const { POLICIES } = await import("../workflow/lib/policy.mjs");
  engine.config = { ...engine.config, permissions: { ...engine.config.permissions, policies: { ...(engine.config.permissions?.policies ?? {}), implement: [...POLICIES.implement, "teleport"] } } };
  const stalled = await tick(engine);
  assert.deepEqual(stalled.resumed, [{ run: originalRun, to: "suspended" }]);
  assert.equal(runs.readRun(dir, originalRun).state, "suspended");
  const again = decisions.openDecisions(dir).find((d) => d.run === originalRun);
  assert.ok(again, "a new maintainer decision opens with the compile problem as the reason");
  assert.match(again.question, /no longer compiles: policy implement names unknown capabilities: teleport/);
  assert.deepEqual(again.options.map((o) => o.id), ["handoff", "start-fresh", "cancel-requeue", "cancel-stop", "overseer-diagnose"]);
});

test("Resume asks maintainer-only agent-create decision when the quota-suspended agent is gone", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  mem.fail(run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
  await tick(engine);
  mem.byRun(run).archived = true;

  advance(61_000);
  await tick(engine);
  const held = runs.readRun(dir, run);
  assert.equal(held.state, "suspended");
  const decision = decisions.openDecisions(dir).find((d) => d.run === run);
  assert.equal(decision.maintainerOnly, true);
  assert.match(decision.question, /original agent is no longer available/i);
  assert.deepEqual(decision.options.map((o) => o.id), ["handoff", "start-fresh", "cancel-requeue", "cancel-stop", "overseer-diagnose"]);
  assert.equal(mem.agents.size, 1);
});

test("Resume approves a quota-suspension agent-create decision: a replacement agent starts and the old run is cancelled", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  mem.fail(run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
  await tick(engine);
  mem.byRun(run).archived = true;

  advance(61_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  const decision = decisions.openDecisions(dir).find((d) => d.run === run);
  assert.ok(decision, "the agent-create decision opens once the suspended agent is gone");
  assert.deepEqual(decision.options.map((o) => o.id), ["handoff", "start-fresh", "cancel-requeue", "cancel-stop", "overseer-diagnose"]);
  decisions.decide(dir, decision.id, "start-fresh", { by: "alice" });
  advance(30_000);
  const t3 = await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "cancelled");
  assert.match(runs.readRun(dir, run).note, /quota run restarted by alice/);
  assert.equal(t3.started.length, 1, "one replacement agent starts");
  const replacement = runs.readRun(dir, t3.started[0].run);
  assert.equal(replacement.state, "running");
  assert.equal(replacement.attempt, 2);
  assert.equal(replacement.role, "implementer");
  assert.equal(replacement.ref.issue, 12);
  assert.equal(mem.agents.size, 2, "the replacement agent, plus the archived original");
  assert.equal(decisions.readDecision(dir, decision.id).status, "applied");
});

test("a handoff answer on a quota decision starts the replacement with the original conversation attached", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  mem.finish(run, "Halfway through editing parser.mjs", new Date(engine.now()).toISOString());
  mem.fail(run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
  await tick(engine);
  mem.byRun(run).archived = true;
  advance(61_000);
  await tick(engine);
  const decision = decisions.openDecisions(dir).find((d) => d.run === run);
  decisions.decide(dir, decision.id, "handoff", { by: "alice" });
  advance(30_000);
  const t3 = await tick(engine);
  assert.equal(t3.started.length, 1, "one replacement agent starts");
  const agents = [...mem.agents.values()];
  const replacement = agents.find((a) => a.handle.agentId !== mem.byRun(run)?.handle.agentId) ?? agents.at(-1);
  assert.equal(replacement.spec.attachments.length, 1, "the fork-context attachment rides along");
  assert.match(replacement.spec.attachments[0].text, /Halfway through editing parser\.mjs/);
});

test("an update-resume answer marks the suspension for mode alignment before resuming", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const originalRun = (await tick(engine)).started[0].run;
  mem.fail(originalRun, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
  await tick(engine);
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "claude", providers: ["claude"], roles: {} } };
  advance(61_000);
  await tick(engine);
  const decision = decisions.openDecisions(dir).find((d) => d.run === originalRun);
  decisions.decide(dir, decision.id, "update-resume", { by: "alice", now: engine.now() });
  await tick(engine); // route() applies update-resume
  const held = runs.readRun(dir, originalRun);
  assert.equal(held.suspension.updateResume, true);
  assert.equal(held.suspension.resumeOriginal, true);
});

test("a failed snapshot skips a suspended verifier for one tick instead of opening a maintainer decision", async (t) => {
  const { dir, mem, engine, advance, snapshot } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "awaiting-approval", next: "verify" }), new Date(engine.now()).toISOString());
  snapshot.prs.push(bare(55, 12)); // the PR exists by the time the verifier launches, so it records its head
  await tick(engine); // the verifier starts in the same tick
  const verifier = runs.listRuns(dir, { role: "verifier" })[0].run;
  assert.equal(runs.readRun(dir, verifier).state, "running");
  mem.fail(verifier, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
  await tick(engine);
  assert.equal(runs.readRun(dir, verifier).state, "suspended");
  advance(61_000);
  // The snapshot step fails this tick: a transient GitHub hiccup, not a moved PR.
  const refresh = engine.github.refresh;
  engine.github.refresh = () => { throw new Error("GitHub hiccup"); };
  const skipped = await tick(engine);
  assert.deepEqual(skipped.resumed, [], "a failed snapshot retries next tick, it does not decide");
  assert.equal(runs.readRun(dir, verifier).state, "suspended");
  assert.equal(decisions.openDecisions(dir).filter((d) => d.run === verifier).length, 0, "no maintainer decision opens for a failed snapshot");
  assert.ok(skipped.errors.some((e) => e.step === "snapshot"));
  // The next tick, with GitHub back, resumes the verifier on the same head.
  engine.github.refresh = refresh;
  const resumed = await tick(engine);
  assert.deepEqual(resumed.resumed, [{ run: verifier, to: "running" }]);
});

test("idle report grace allows a late report without asking again", async (t) => {
  const { mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.reportGraceMs = 30_000;
  const run = (await tick(engine)).started[0].run;
  mem.byRun(run).status = "idle";
  assert.deepEqual((await tick(engine)).collected, []);
  assert.equal(mem.sent.length, 0);
  advance(10_000);
  mem.finish(run, report({ role: "implementer", run, issue: 12, pr: 55, status: "awaiting-approval", next: "verify" }), new Date(engine.now()).toISOString());
  const result = await tick(engine);
  assert.equal(result.collected[0].to, "reported");
  assert.equal(mem.sent.length, 0);
});

test("a revision reuses its implementer, rejects the previous turn, and reconciles a lost send receipt", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])], prs: [bare(55, 12)] });
  const build = engine.launcher.build;
  engine.launcher.build = (...args) => ({ ...build(...args), worktreeKey: "issue-12" });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "needs-user", next: "maintainer", needs: "review" }), new Date(engine.now()).toISOString());
  await tick(engine);
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  const send = mem.send;
  mem.send = (...args) => { send(...args); throw new Error("reply disconnected"); };
  const revision = (await tick(engine)).started[0].run;
  assert.equal(runs.readRun(dir, revision).state, "starting");
  assert.equal(mem.agents.size, 1);
  mem.send = send;
  await tick(engine);
  assert.equal(runs.readRun(dir, revision).state, "running");
  assert.deepEqual(await archiveAgents(engine, { issue: 12 }), [], "the prior run cannot archive the shared agent");
  assert.equal(mem.byRun(first).archived, false);
  assert.equal(mem.sent.length, 1);
  advance(1000);
  mem.byRun(first).status = "idle";
  assert.deepEqual((await tick(engine)).collected, []);
  mem.finish(first, report({ role: "implementer", run: revision, issue: 12, pr: 55, status: "awaiting-approval", next: "verify" }), new Date(engine.now()).toISOString());
  await tick(engine);
  assert.equal(runs.readRun(dir, revision).result.run, revision);
});

test("a revise falls back to an earlier reusable implementer when the latest attempt failed (#243)", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["PendingPick"])], prs: [bare(55, 12)] });
  const build = engine.launcher.build;
  engine.launcher.build = (...args) => ({ ...build(...args), worktreeKey: "issue-12" });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "needs-user", next: "maintainer", needs: "review" }), new Date(engine.now()).toISOString());
  await tick(engine);
  // A later attempt that failed to start (no handle) must not block reuse of the earlier session.
  const bad = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 55, role: "implementer", phase: "revise", run: "bad1" }, engine.now()), engine.now());
  runs.transition(dir, bad.run, "failed", { note: "start failed" }, engine.now());
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  const revision = (await tick(engine)).started[0].run;
  assert.equal(runs.readRun(dir, revision).backend.agentId, runs.readRun(dir, first).backend.agentId);
  assert.equal(mem.agents.size, 1);
});

test("a revise without a reusable session still forks the prior conversation via handoff (#243)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])], prs: [bare(55, 12)] });
  engine.config.dispatch = { ...engine.config.dispatch, provider: "claude", providers: ["claude", "codex"], roles: { implementer: ["claude", "codex"] } };
  const build = engine.launcher.build;
  engine.launcher.build = (...args) => ({ ...build(...args), worktreeKey: "issue-12" });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  assert.equal(runs.readRun(dir, first).provider, "claude");
  mem.finish(first, "Edited parser.mjs for #12", new Date(engine.now()).toISOString());
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "needs-user", next: "maintainer", needs: "review" }), new Date(engine.now()).toISOString());
  await tick(engine);
  // A different provider cannot reuse the session (sessionPolicy differs) but must fork its context.
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise", provider: "codex" }], engine.now());
  await tick(engine);
  // A replacement agent needs maintainer approval (#253 agent-creation gate).
  const createDecision = decisions.openDecisions(dir).find((d) => d.kind === "agent-create");
  assert.ok(createDecision, "an agent-create decision opens for the replacement agent");
  decisions.decide(dir, createDecision.id, "approve-create-agent", { by: "alice" });
  advance(30_000);
  const revision = (await tick(engine)).started[0].run;
  assert.notEqual(runs.readRun(dir, revision).backend.agentId, runs.readRun(dir, first).backend.agentId);
  assert.equal(mem.agents.size, 2);
  const agent = mem.byRun(revision);
  assert.equal(agent.spec.attachments.length, 1);
  assert.match(agent.spec.attachments[0].text, /Edited parser\.mjs/);
});

test("a revise whose previous agent is gone starts fresh immediately instead of going lost (#243)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])], prs: [bare(55, 12)] });
  const build = engine.launcher.build;
  engine.launcher.build = (...args) => ({ ...build(...args), worktreeKey: "issue-12" });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "needs-user", next: "maintainer", needs: "review" }), new Date(engine.now()).toISOString());
  await tick(engine);
  mem.remove(first);
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  await tick(engine);
  // A replacement agent needs maintainer approval (#253 agent-creation gate).
  const createDecision = decisions.openDecisions(dir).find((d) => d.kind === "agent-create");
  assert.ok(createDecision, "an agent-create decision opens for the replacement agent");
  decisions.decide(dir, createDecision.id, "approve-create-agent", { by: "alice" });
  advance(30_000);
  const started = (await tick(engine)).started[0];
  assert.equal(started.state, "running");
  assert.equal(runs.readRun(dir, started.run).state, "running");
  assert.equal(mem.agents.size, 1);
});

test("a quota rejection while sending a reused continuation suspends and auto-resumes the same run", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])], prs: [bare(55, 12)] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const build = engine.launcher.build;
  engine.launcher.build = (...args) => ({ ...build(...args), worktreeKey: "issue-12" });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  const originalAgent = runs.readRun(dir, first).backend.agentId;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "needs-user", next: "maintainer", needs: "review" }), new Date(engine.now()).toISOString());
  await tick(engine);
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  const send = mem.send;
  mem.send = (...args) => {
    if (args[1].includes("Continue in this issue's existing workspace")) {
      throw new Error("⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
    }
    return send(...args);
  };
  const resumed = (await tick(engine)).started[0];
  assert.equal(resumed.state, "suspended");
  assert.equal(runs.readRun(dir, resumed.run).backend.agentId, originalAgent);
  mem.send = send;
  advance(61_000);
  assert.deepEqual((await tick(engine)).resumed, [{ run: resumed.run, to: "running" }]);
  assert.equal(runs.readRun(dir, resumed.run).backend.agentId, originalAgent);
  assert.equal(mem.agents.size, 1);
});

test("a quota rejection while re-asking for a report suspends the existing run", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  mem.finish(run, "No report yet", new Date(engine.now()).toISOString());
  const send = mem.send;
  mem.send = (...args) => {
    if (args[1].includes("ended without a valid apm-report")) {
      throw new Error("⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
    }
    return send(...args);
  };
  const result = await tick(engine);
  assert.deepEqual(result.collected, [{ run, to: "suspended", pool: "agy:gemini" }]);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  assert.equal(mem.agents.size, 1);
});

test("a second quota rejection after an auto-resume re-suspends silently with backoff", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  const agentId = runs.readRun(dir, run).backend.agentId;
  mem.fail(run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");

  advance(61_000);
  const send = mem.send;
  mem.send = (...args) => { throw new Error("⚠ Individual quota reached. Please upgrade your subscription to increase your limits."); };
  const retry = await tick(engine);
  assert.deepEqual(retry.resumed, [{ run, to: "suspended" }]);
  const held = runs.readRun(dir, run);
  assert.equal(held.state, "suspended");
  assert.equal(held.suspension.failures, 2);
  assert.equal(decisions.openDecisions(dir).length, 0);
  assert.equal(held.backend.agentId, agentId);
  assert.equal(mem.agents.size, 1);

  mem.send = send;
  advance(121_000);
  assert.deepEqual((await tick(engine)).resumed, [{ run, to: "running" }]);
  assert.equal(runs.readRun(dir, run).backend.agentId, agentId);
  assert.equal(mem.agents.size, 1);
});

test("a quota rejection during Create suspends and auto-resumes the same run idempotently", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const start = mem.create;
  const keys = [];
  mem.create = (spec) => {
    keys.push(spec.idempotencyKey);
    if (keys.length === 1) throw new Error("⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
    return start(spec);
  };
  const first = (await tick(engine)).started[0];
  assert.equal(first.state, "suspended");
  assert.equal((await tick(engine)).resumed.length, 0);
  advance(61_000);
  assert.deepEqual((await tick(engine)).resumed, [{ run: first.run, to: "running" }]);
  assert.deepEqual(keys, [first.run, first.run]);
  assert.equal(runs.listRuns(dir).length, 1);
});

test("tick: light-tier lander escalate opens a maintainer-only agent-create decision and starts on approval (#227)", async (t) => {
  const { dir, mem, engine, built, advance } = setup(t, { issues: [issue(12, ["PendingReview", "Size:L"])], prs: [bare(30, 12)] });
  engine.config = { ...config, dispatch: { ...config.dispatch, provider: "claude", providers: ["claude", "codex"], roles: { implementer: ["claude"], lander: ["codex"] }, maxImplementers: 2 } };
  const t0 = Date.parse("2026-12-06T09:00:00Z");
  const impl1 = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: null, role: "implementer", phase: "implement", provider: "claude", model: "sonnet", thinking: "medium", run: "i1" }, t0), t0);
  runs.transition(dir, impl1.run, "cancelled", { routed: { at: new Date(t0).toISOString(), next: "none" } }, t0);
  const impl2 = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "implementer", phase: "revise", provider: "claude", model: "opus", thinking: "high", run: "i2" }, t0 + 60_000), t0 + 60_000);
  runs.transition(dir, impl2.run, "cancelled", { routed: { at: new Date(t0 + 60_000).toISOString(), next: "none" } }, t0 + 60_000);
  const orphan = runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "implementer", phase: "revise", startedBy: { kind: "orphan" }, run: "iorph" }, t0 + 120_000);
  orphan.state = "lost";
  orphan.routed = { at: new Date(t0 + 120_000).toISOString(), next: "decision" };
  runs.createRun(dir, orphan, t0 + 120_000);

  enqueueJobs(dir, [{ role: "lander", issue: 12, pr: 30, cause: "approved" }], engine.now());
  const t1 = await tick(engine);
  assert.deepEqual(t1.errors, []);
  const firstRunId = t1.started[0].run;

  // Light-tier lander hits a rebase conflict it cannot resolve mechanically and reports `escalate`.
  mem.finish(firstRunId, report({ role: "lander", issue: 12, pr: 30, status: "escalate", next: "escalate", summary: "7 files conflicted on rebase" }));
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  assert.equal(runs.readRun(dir, firstRunId).routed.next, "decision");
  assert.equal(t2.started.length, 0);
  const open = decisions.openDecisions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].maintainerOnly, true);
  assert.equal(open[0].reasonCode, "escalated-lander");

  decisions.decide(dir, open[0].id, "approve-escalated-lander", { by: "alice" });
  advance(30_000);
  const t3 = await tick(engine);
  assert.equal(t3.started.length, 1);
  const escRun = runs.readRun(dir, t3.started[0].run);
  assert.equal(escRun.role, "lander");
  assert.equal(escRun.escalated, true);
  assert.equal(escRun.attempt, 2);
  assert.equal(escRun.provider, "claude");
  assert.equal(escRun.model, "opus");
  assert.equal(escRun.thinking, "high");
  assert.equal(built.at(-1).job.escalated, true);
});

test("tick: lander escalate falls back to implementer modelChoice for stand-alone PRs, issue labels without a run, and disallowed prior provider (#227)", async (t) => {
  {
    const standalone = { number: 99, title: "Stand-alone PR", isDraft: false, author: { login: "alice" }, headRefName: "feat/x", baseRefName: "main", isCrossRepository: false, headRefOid: "e".repeat(40), labels: [], comments: [], reviewItems: [], complete: true };
    const { dir, mem, engine, advance } = setup(t, { issues: [], prs: [standalone] });
    enqueueJobs(dir, [{ role: "lander", issue: null, pr: 99, cause: "approved" }], engine.now());
    const t1 = await tick(engine);
    const first = t1.started[0].run;
    mem.finish(first, report({ role: "lander", issue: null, pr: 99, status: "escalate", next: "escalate", summary: "6 conflicted files" }));
    advance(30_000);
    await tick(engine);
    decisions.decide(dir, decisions.openDecisions(dir)[0].id, "approve-escalated-lander", { by: "alice" });
    advance(30_000);
    const t2 = await tick(engine);
    assert.equal(t2.started.length, 1);
    const esc = runs.readRun(dir, t2.started[0].run);
    assert.equal(esc.escalated, true);
    assert.equal(esc.provider, "claude");
    assert.equal(esc.model, "sonnet");
    assert.equal(esc.thinking, "medium");
    assert.equal(esc.attempt, 2);
  }
  {
    const { dir, mem, engine, advance } = setup(t, { issues: [issue(25, ["PendingReview", "Size:L"])], prs: [bare(50, 25)] });
    enqueueJobs(dir, [{ role: "lander", issue: 25, pr: 50, cause: "approved" }], engine.now());
    const first = (await tick(engine)).started[0].run;
    mem.finish(first, report({ role: "lander", issue: 25, pr: 50, status: "escalate", next: "escalate", summary: "8 conflicted files" }));
    advance(30_000);
    await tick(engine);
    decisions.decide(dir, decisions.openDecisions(dir)[0].id, "approve-escalated-lander", { by: "alice" });
    advance(30_000);
    const t2 = await tick(engine);
    const esc = runs.readRun(dir, t2.started[0].run);
    assert.equal(esc.escalated, true);
    assert.equal(esc.provider, "claude");
    assert.equal(esc.model, "opus");
    assert.equal(esc.thinking, "high");
  }
  {
    const { dir, mem, engine, advance } = setup(t, { issues: [issue(26, ["PendingReview", "Size:L"])], prs: [bare(51, 26)] });
    const t0 = Date.parse("2026-12-06T09:00:00Z");
    const oldImpl = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 26, pr: 51, role: "implementer", provider: "agy", model: "gemini-4-neon-high", thinking: "high", run: "iold" }, t0), t0);
    runs.transition(dir, oldImpl.run, "cancelled", { routed: { at: new Date(t0).toISOString(), next: "none" } }, t0);
    enqueueJobs(dir, [{ role: "lander", issue: 26, pr: 51, cause: "approved" }], engine.now());
    const first = (await tick(engine)).started[0].run;
    mem.finish(first, report({ role: "lander", issue: 26, pr: 51, status: "escalate", next: "escalate", summary: "6 conflicted files" }));
    advance(30_000);
    await tick(engine);
    decisions.decide(dir, decisions.openDecisions(dir)[0].id, "approve-escalated-lander", { by: "alice" });
    advance(30_000);
    const t2 = await tick(engine);
    assert.equal(t2.started.length, 1);
    const esc = runs.readRun(dir, t2.started[0].run);
    assert.equal(esc.escalated, true);
    assert.equal(esc.provider, "claude");
    assert.equal(esc.model, "opus");
    assert.equal(esc.thinking, "high");
  }
  // 4. Fallback without a prior implementer run respects multi-provider quota/pause fallback in admit().
  {
    const standalone = { number: 100, title: "Stand-alone PR", isDraft: false, author: { login: "alice" }, headRefName: "feat/y", baseRefName: "main", isCrossRepository: false, headRefOid: "f".repeat(40), labels: [], comments: [], reviewItems: [], complete: true };
    const { dir, mem, engine, advance } = setup(t, { issues: [], prs: [standalone] });
    engine.config = { ...config, dispatch: { ...config.dispatch, provider: "claude", providers: ["claude", "codex"], roles: { implementer: ["claude", "codex"], lander: ["codex"] } } };
    engine.providerStatus = (target) => (target === "claude" ? { available: false, detail: "over quota" } : { available: true });
    enqueueJobs(dir, [{ role: "lander", issue: null, pr: 100, cause: "approved" }], engine.now());
    const first = (await tick(engine)).started[0].run;
    mem.finish(first, report({ role: "lander", issue: null, pr: 100, status: "escalate", next: "escalate", summary: "6 conflicted files" }));
    advance(30_000);
    await tick(engine);
    decisions.decide(dir, decisions.openDecisions(dir)[0].id, "approve-escalated-lander", { by: "alice" });
    advance(30_000);
    const t2 = await tick(engine);
    assert.equal(t2.started.length, 1);
    const esc = runs.readRun(dir, t2.started[0].run);
    assert.equal(esc.escalated, true);
    assert.equal(esc.provider, "codex", "falls back to next available implementer provider when first is unavailable");
  }
});

test("control: retryRun and requeueStoppedRuns preserve escalated lander target, and escalate without PR opens a decision (#227)", async (t) => {
  const { retryRun } = await import("../workflow/lib/engine/control.mjs");
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(30, ["PendingReview", "Size:L"])], prs: [bare(60, 30)] });
  const t0 = engine.now();
  const esc = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 30, pr: 60, role: "lander", attempt: 2, escalated: true, provider: "claude", model: "opus", thinking: "high", run: "lesc" }, t0), t0);
  runs.transition(dir, esc.run, "failed", { note: "start failed" }, t0);
  const retriedJob = retryRun(dir, esc.run, { by: "alice", now: t0 });
  assert.equal(retriedJob.escalated, true);
  assert.equal(retriedJob.provider, "claude");
  assert.equal(retriedJob.model, "opus");
  assert.equal(retriedJob.effort, "high");

  // Hard-off stop + requeueStoppedRuns preserves escalated target from the run record without modifying STOPPED_RUN.
  const esc2 = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 30, pr: 61, role: "lander", attempt: 2, escalated: true, provider: "claude", model: "opus", thinking: "high", run: "lesc2" }, t0), t0);
  runs.transition(dir, esc2.run, "cancelled", { note: "hard off" }, t0);
  const { queued } = requeueStoppedRuns(dir, [{ run: "lesc2", role: "lander", phase: "land", issue: 30, pr: 61, attempt: 2, provider: "claude", agentId: null, backendKind: null }], { by: "alice", now: t0 });
  assert.equal(queued.length, 1);
  assert.equal(queued[0].escalated, true);
  assert.equal(queued[0].provider, "claude");
  assert.equal(queued[0].model, "opus");
  assert.equal(queued[0].effort, "high");

  // Escalate report with no PR raises a decision instead of dropping silently.
  const noPr = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 30, pr: null, role: "lander", run: "lnopr" }, t0), t0);
  runs.transition(dir, noPr.run, "starting", {}, t0);
  runs.transition(dir, noPr.run, "ended", {}, t0);
  runs.transition(dir, noPr.run, "reported", { result: { v: 1, role: "lander", issue: 30, pr: null, status: "escalate", next: "escalate", needs: null, summary: "no pr" } }, t0);
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, "lnopr").routed.next, "decision");
  assert.ok(decisions.openDecisions(dir).some((d) => d.run === "lnopr"));
  void mem;

});

test("tick: failing gh keeps exit code and redacted stderr without repeating query text", async (t) => {
  const { makeGh } = await import("../workflow/lib/github.mjs");
  const { formatEngineStatus } = await import("../workflow/lib/engine/cli.mjs");
  const { dir, engine } = setup(t);
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-fake-gh-"));
  t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));
  const ghBin = path.join(binDir, "gh");
  fs.writeFileSync(ghBin, "#!/bin/sh\necho 'HTTP 502: Bad Gateway token ghp_secret123' >&2\nexit 1\n", { mode: 0o755 });
  const ghClient = makeGh(dir, { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } });
  engine.github = { refresh: () => ghClient.gh("api", "graphql", "-f", "query=query($o:String!){repository{name}}") };
  await tick(engine);
  const health = readHealth(dir);
  assert.match(health.error, /^snapshot: gh api graphql failed \(exit 1\): HTTP 502: Bad Gateway token \[REDACTED\]$/);
  assert.ok(!health.error.includes("query("));
  const statusOut = formatEngineStatus(dir, [], engine.now());
  assert.match(statusOut, /HTTP 502/);
  assert.match(statusOut, /exit 1/);
});

test("pause --no-new blocks new issues and Backlog promotion while allowing revise, verifier, lander and continuations (#219)", async (t) => {
  const { admit, runtimeGates } = await import("../workflow/lib/engine/admit.mjs");
  const { pause } = await import("../workflow/lib/config/commands.mjs");
  const { dir, mem, engine, advance } = setup(t, {
    issues: [
      issue(10, ["PendingPick", "Size:S"]),
      issue(11, ["Backlog", "Size:S"]),
      issue(12, ["Working", "Size:S"]),
    ],
    prs: [
      { number: 50, headRefName: "agent/issue-12", state: "OPEN", isDraft: false, labels: [{ name: "PendingReview" }] },
    ],
  });
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: dir, XDG_STATE_HOME: dir, HOME: "/nonexistent" }, now: engine.now });
  // Mutually exclusive flag guards.
  assert.throws(() => pause(store, { by: "alice", now: true, noNew: true }), /cannot both be set/);
  assert.throws(() => pause(store, { by: "alice", provider: "claude", noNew: true }), /cannot be combined with --provider/);

  const res = pause(store, { by: "alice", noNew: true, reason: "wind down" });
  assert.equal(res.entry.noNew, true);
  assert.equal(res.entry.drain, false);
  assert.match(res.out, /no new work.*finishing in-flight/);

  const gates = runtimeGates(store);
  assert.equal(gates.paused.all, null);
  assert.match(gates.paused.noNew, /wind down, by alice/);

  // Direct admission checks: new implementer/planner blocked; revise, verifier, lander, continuation allowed.
  const baseCtx = { config: engine.config, now: engine.now(), activeRuns: [], active: {}, ...gates, issue: null, openIssues: new Set([10, 11, 12]), providerStatus: null };
  assert.equal(admit({ role: "implementer", issue: 10, phase: "implement" }, baseCtx).ok, false);
  assert.match(admit({ role: "implementer", issue: 10, phase: "implement" }, baseCtx).reasons[0], /^paused \(no new work\):/);
  assert.equal(admit({ role: "planner", issue: 10, phase: "plan" }, baseCtx).ok, false);
  assert.equal(admit({ role: "implementer", issue: 12, pr: 50, phase: "revise" }, baseCtx).ok, true);
  assert.equal(admit({ role: "implementer", issue: 12, phase: "implement", continuation: true }, baseCtx).ok, true);
  assert.equal(admit({ role: "verifier", issue: 12, pr: 50 }, baseCtx).ok, true);
  assert.equal(admit({ role: "lander", issue: 12, pr: 50 }, baseCtx).ok, true);

  // Tick with store + queued verifier and lander: new PendingPick #10 and Backlog #11 do not start/promote,
  // while queued in-flight verifier and lander start normally.
  const promoted = [];
  const eng = {
    ...engine,
    store,
    promoteGh: { promote: (n) => promoted.push(n) },
  };
  enqueueJobs(dir, [
    { role: "verifier", issue: 12, pr: 50 },
    { role: "lander", issue: 12, pr: 50 },
  ], engine.now());
  advance(1000);
  const t1 = await tick(eng);
  assert.deepEqual(t1.started.map((s) => `${s.job.role}:${s.job.pr ?? s.job.issue}`).sort(), ["lander:50", "verifier:50"]);
  assert.equal(t1.started.some((s) => s.job.issue === 10), false, "new PendingPick issue #10 must not start");
  assert.deepEqual(t1.promoted, [], "Backlog promotion must be blocked under --no-new");
  assert.deepEqual(promoted, []);
  void mem;
});

test("Slice 2: non-reusable revise phase enters awaiting_approval and creates 0 agents until maintainer approves", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])], prs: [bare(55, 12)] });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "needs-user", next: "maintainer", needs: "review" }), new Date(engine.now()).toISOString());
  await tick(engine);
  mem.byRun(first).archived = true; // prior agent is no longer reusable
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  const t2 = await tick(engine);
  const rev = runs.readRun(dir, t2.started[0].run);
  assert.equal(rev.state, "awaiting_approval");
  assert.equal(mem.agents.size, 1, "no replacement agent created without maintainer approval");
  const d = decisions.openDecisions(dir).find((x) => x.run === rev.run);
  assert.equal(d.maintainerOnly, true);
  assert.equal(d.kind, "agent-create");
  decisions.decide(dir, d.id, "approve-create-agent", { by: "alice", now: engine.now() });
  advance(30_000);
  const t3 = await tick(engine);
  assert.equal(runs.readRun(dir, rev.run).state, "running");
  assert.equal(mem.agents.size, 2);
  assert.equal(t3.started.some((s) => s.run === rev.run), true);
});

test("Slice 2: requireApprovalFor all gates even the first task: awaiting_approval, zero agents created", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.config = { ...engine.config, permissions: { ...(engine.config.permissions ?? {}), agentCreation: { requireApprovalFor: "all" } } };
  const t1 = await tick(engine);
  assert.equal(t1.started.length, 1);
  const run = runs.readRun(dir, t1.started[0].run);
  assert.equal(run.state, "awaiting_approval");
  assert.equal(run.creationApproval.reasonCode, "policy-all");
  assert.equal(mem.agents.size, 0, "no agent created for a first task under requireApprovalFor all");
  const d = decisions.openDecisions(dir).find((x) => x.run === run.run);
  assert.ok(d, "an agent-create decision opens for the first task");
  assert.equal(d.maintainerOnly, true);
  assert.equal(d.reasonCode, "policy-all");
});

test("Slice 4: single-run pool probing and multi-provider isolation", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"]), issue(13, ["PendingPick"]), issue(14, ["PendingPick"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini", "claude"], roles: { implementer: ["agy:gemini", "claude"] }, maxImplementers: 3 } };
  const t1 = await tick(engine);
  assert.equal(t1.started.length, 3);
  const [r1, r2] = t1.started.map((s) => s.run);
  mem.fail(r1, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1m0s.");
  mem.fail(r2, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1m0s.");
  await tick(engine);
  assert.equal(runs.readRun(dir, r1).state, "suspended");
  assert.equal(runs.readRun(dir, r2).state, "suspended");

  // New unstarted work (#15) admits on healthy claude without replacing r1/r2.
  engine.github.refresh = () => ({ v: 1, repo: "acme/widgets", at: new Date(engine.now()).toISOString(), defaultBranch: "main", issues: [issue(12, ["Working"]), issue(13, ["Working"]), issue(14, ["Working"]), issue(15, ["PendingPick"])], prs: [] });
  const t2 = await tick(engine);
  const r15 = t2.started.find((s) => s.job.issue === 15);
  assert.ok(r15);
  assert.equal(runs.readRun(dir, r15.run).provider, "claude");
  assert.equal(runs.readRun(dir, r1).state, "suspended");

  // When retryAt expires, only ONE probe run resumes first while its sibling waits.
  advance(61_000);
  const t3 = await tick(engine);
  assert.equal(t3.resumed.length, 1);
  const probe = t3.resumed[0].run;
  const sibling = probe === r1 ? r2 : r1;
  assert.equal(runs.readRun(dir, sibling).state, "suspended");

  // Once the probe finishes its turn without quota rejection, the sibling auto-resumes on the next tick.
  mem.finish(probe, report({ role: "implementer", run: probe, issue: probe === r1 ? 12 : 13, pr: 55, status: "awaiting-approval", next: "verify" }), new Date(engine.now()).toISOString());
  advance(30_000);
  const t4 = await tick(engine);
  assert.deepEqual(t4.resumed, [{ run: sibling, to: "running" }]);
});

test("Slice 4: a quota probe that never ends expires after 20 minutes and clears the claim", async (t) => {
  const { expireQuotaProbes } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, advance } = setup(t, { issues: [] });
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", run: "probe" }, engine.now()), engine.now());
  const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
  runs.transition(dir, r.run, "starting", {}, engine.now());
  runs.transition(dir, r.run, "running", { backend: h }, engine.now());
  runs.updateRun(dir, r.run, { quotaProbe: "claude" }, engine.now());
  advance(19 * 60_000);
  assert.deepEqual(expireQuotaProbes(engine), [], "the probe may legitimately take a while");
  advance(2 * 60_000);
  assert.deepEqual(expireQuotaProbes(engine), [{ run: r.run, pool: "claude" }]);
  assert.equal(runs.readRun(dir, r.run).quotaProbe, null);
});

test("quota recovery: a status without a session id is unknown, not a replaced conversation", async () => {
  const { readyToSend } = await import("../workflow/lib/engine/recovery.mjs");
  const view = { status: "idle", sessionKey: "s1", archived: false, pendingPermissions: 0 };
  assert.equal(await readyToSend({}, { agentId: "a" }, view, "s1"), true);
  assert.equal(await readyToSend({}, { agentId: "a" }, { ...view, sessionKey: null }, "s1"), true);
  assert.equal(await readyToSend({}, { agentId: "a" }, { ...view, sessionKey: "s2" }, "s1"), false);
  assert.equal(await readyToSend({}, { agentId: "a" }, { ...view, status: "running" }, "s1"), false);
});

test("Slice 5: a historical run gets at most two quota probes, and is not probed a day after it ended", async (t) => {
  const { reconcileHistoricalQuotaRuns } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  const snap = { v: 1, repo: "acme/widgets", defaultBranch: "main", issues: [issue(12, ["Working"])], prs: [] };
  const mk = (id, at) => {
    const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", run: id }, at), at);
    const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": id }, prompt: "work" });
    runs.transition(dir, r.run, "starting", {}, at);
    runs.transition(dir, r.run, "running", { backend: h }, at);
    runs.transition(dir, r.run, "ended", {}, at);
    runs.transition(dir, r.run, "no_report", {}, at);
    return r;
  };
  const r = mk("hist", engine.now());
  await reconcileHistoricalQuotaRuns(engine, snap, engine.now());
  assert.equal(runs.readRun(dir, r.run).quotaChecks, 1);
  await reconcileHistoricalQuotaRuns(engine, snap, engine.now());
  assert.equal(runs.readRun(dir, r.run).quotaChecks, 2);
  await reconcileHistoricalQuotaRuns(engine, snap, engine.now());
  assert.equal(runs.readRun(dir, r.run).quotaChecks, 2, "a run is not probed for ever");
  const old = mk("old", engine.now());
  advance(25 * 60 * 60_000);
  await reconcileHistoricalQuotaRuns(engine, snap, engine.now());
  assert.equal(runs.readRun(dir, old.run).quotaChecks, undefined, "a run older than a day is past every quota window");
});

test("Slice 5: manual pause auto-resumes on quota recovery and respects --no-auto-resume / non-quota pauses", async (t) => {
  const { pause } = await import("../workflow/lib/config/commands.mjs");
  const { normalizeUsage, syncManualQuotaPauses } = await import("../workflow/lib/engine/quota.mjs");
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-s5-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  engine.store = store;
  engine.config = { ...engine.config, quota: { ...engine.config.quota, enabled: true, pausePercent: 90 } };

  // Non-quota pause (quotaArmed: false) stays manual even when usage is healthy.
  const healthyUsage = normalizeUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: 10, resetsAt: null }] }] }, engine.now());
  pause(store, { by: "alice", reason: "maintenance", autoResumeOnQuota: true });
  assert.deepEqual(syncManualQuotaPauses(engine, healthyUsage, engine.now()), []);
  assert.equal(store.runtime({ kind: "pause" }).length, 1);

  // When quota exhaustion is observed while paused, it arms and lifts once quota recovers.
  const overUsage = normalizeUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: 95, resetsAt: null }] }] }, engine.now());
  assert.deepEqual(syncManualQuotaPauses(engine, overUsage, engine.now()), []);
  assert.equal(store.runtime({ kind: "pause" })[0].quotaArmed, true);

  advance(60_000);
  const recoveredUsage = normalizeUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: 20, resetsAt: null }] }] }, engine.now());
  const lifted = syncManualQuotaPauses(engine, recoveredUsage, engine.now());
  assert.equal(lifted.length, 1);
  assert.equal(store.runtime({ kind: "pause" }).length, 0);

  // --no-auto-resume never lifts automatically.
  pause(store, { by: "alice", reason: "stay off", autoResumeOnQuota: false, quotaTargets: ["claude"], quotaArmed: true });
  assert.deepEqual(syncManualQuotaPauses(engine, recoveredUsage, engine.now()), []);
  assert.equal(store.runtime({ kind: "pause" }).length, 1);
  // A pause written before autoResumeOnQuota existed (the field empty) never lifts itself either, even armed
  // by an observed quota exhaustion: empty counts as off.
  store.addRuntime({ kind: "pause", reason: "release freeze", by: "alice", drain: true, quotaArmed: true, quotaTargets: ["claude"] });
  assert.deepEqual(syncManualQuotaPauses(engine, recoveredUsage, engine.now()), []);
  assert.equal(store.runtime({ kind: "pause" }).length, 2);

  // Through a tick: refreshQuota() calls syncManualQuotaPauses(), so an armed auto-resume pause lifts on a tick
  // once the backend reports recovered usage — the wiring the direct calls above do not cover. Provider-scoped,
  // so it does not replace the dispatch-wide pauses above (pause() replaces pauses of the same scope).
  const tickPause = pause(store, { provider: "claude", by: "alice", reason: "quota pause", autoResumeOnQuota: true, quotaTargets: ["claude"], quotaArmed: true });
  assert.equal(store.runtime({ kind: "pause" }).length, 3);
  mem.setUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: 20, resetsAt: null }] }] });
  advance(30_000);
  const ticked = await tick(engine);
  assert.deepEqual(ticked.quota?.autoResumed, [{ pauseId: tickPause.entry.id, quotaTargets: ["claude"] }]);
  assert.equal(store.runtime({ kind: "pause" }).length, 2, "only the auto-resume pause lifts; the two manual pauses stay");
  assert.equal(store.runtime({ kind: "pause" }).some((e) => e.id === tickPause.entry.id), false);
});

test("Slice 6: a quota probe that resumes restores the Blocked label the engine set, once", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {}, maxImplementers: 1 } };
  const run = (await tick(engine)).started[0].run;
  mem.fail(run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1m0s.");
  advance(10_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");

  // The report that wrote Blocked was quota-caused.
  const blocked = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", provider: "agy:gemini", run: "blocked" }, engine.now()), engine.now());
  runs.transition(dir, blocked.run, "starting", {}, engine.now());
  runs.transition(dir, blocked.run, "running", { backend: { kind: "memory", agentId: "blocked" } }, engine.now());
  runs.transition(dir, blocked.run, "ended", { result: { status: "failed", summary: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits." } }, engine.now());
  runs.transition(dir, blocked.run, "reported", {}, engine.now());
  runs.transition(dir, blocked.run, "published", { delivery: { published: { published: true, state: "Blocked" } } }, engine.now());

  engine.github.refresh = () => ({ v: 1, repo: "acme/widgets", at: new Date(engine.now()).toISOString(), defaultBranch: "main", issues: [issue(12, ["Blocked"])], prs: [] });
  const moved = [];
  engine.quotaGh = () => ({ issueItems: () => [], setState: (n, _states, to) => moved.push([n, to]) });
  advance(61_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.resumed, [{ run, to: "running" }]);
  assert.deepEqual(t2.quotaUnblocked, [{ issue: 12, to: "Working", applied: true }]);
  assert.deepEqual(moved, [[12, "Working"]]);
  // The label is gone from the snapshot, so a later resume does not write it again.
  engine.github.refresh = () => ({ v: 1, repo: "acme/widgets", at: new Date(engine.now()).toISOString(), defaultBranch: "main", issues: [issue(12, ["Working"])], prs: [] });
  advance(30_000);
  const t3 = await tick(engine);
  assert.deepEqual(t3.quotaUnblocked ?? [], []);
  assert.deepEqual(moved, [[12, "Working"]]);
});

test("reconcile: a starting run whose agent is missing goes through the creation gate, not straight to create", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "needs-user", next: "maintainer", needs: "Which approach?" }), new Date(engine.now()).toISOString());
  advance(30_000);
  await tick(engine); // run A reported; its agent is still recorded for #12
  assert.equal(runs.readRun(dir, first).state, "reported");
  // A second implementer for the same issue is refused by the gate at launch: a prior agent exists.
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  await tick(engine);
  const second = runs.listRuns(dir).find((r) => r.run !== first && r.role === "implementer");
  assert.equal(second.state, "awaiting_approval");
  assert.equal(second.creationApproval.required, true, "entering awaiting_approval arms the recreate guard");
  assert.equal(mem.agents.size, 1, "no replacement agent yet");
  // The run reaches `starting` without an approval (a daemon restart left it there): reconcile must not
  // recreate the agent silently.
  runs.transition(dir, second.run, "starting", {}, engine.now());
  advance(30_000);
  const reconciled = await tick(engine);
  assert.equal(runs.readRun(dir, second.run).state, "awaiting_approval", "back to awaiting_approval, not recreated");
  assert.equal(mem.agents.size, 1, "still no replacement agent");
  const open = decisions.openDecisions(dir).find((d) => d.run === second.run);
  assert.ok(open, "an agent-create decision opens");
  assert.equal(open.maintainerOnly, true);
  assert.equal(open.reasonCode, "replacement-agent");
  assert.deepEqual(reconciled.reconciled.filter((r) => r.run === second.run), [{ run: second.run, from: "starting", to: "awaiting_approval" }]);
});

test("reconcile: a run the maintainer already approved is recreated without asking again", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "needs-user", next: "maintainer", needs: "Which approach?" }), new Date(engine.now()).toISOString());
  advance(30_000);
  await tick(engine);
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  await tick(engine);
  const second = runs.listRuns(dir).find((r) => r.run !== first && r.role === "implementer");
  assert.equal(second.state, "awaiting_approval");
  const open = decisions.openDecisions(dir).find((d) => d.run === second.run);
  decisions.decide(dir, open.id, "approve-create-agent", { by: "alice", now: engine.now() });
  // The approved creation fails on a transport error: the run stays `starting` with its start intent.
  const realCreate = mem.create;
  let once = true;
  mem.create = (spec) => { if (once) { once = false; throw new Error("websocket disconnected"); } return realCreate(spec); };
  advance(30_000);
  await tick(engine); // route() approves, the approved-create step hits the transport error
  assert.equal(runs.readRun(dir, second.run).state, "starting");
  assert.equal(runs.readRun(dir, second.run).creationApproval.required, false, "approval clears the recreate guard");
  mem.create = realCreate;
  advance(30_000);
  await tick(engine); // reconcile recreates through the gate: already approved, no new decision
  assert.equal(runs.readRun(dir, second.run).state, "running");
  assert.equal(mem.agents.size, 2, "the replacement agent was created");
  assert.equal(decisions.openDecisions(dir).filter((d) => d.run === second.run).length, 0, "no second decision");
});

test("resumeSuspended: a suspended run that still needs a creation approval is not recreated silently", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"]), issue(13, ["Backlog"])] });
  const decision = { provider: "claude", model: "", thinking: null, permission: { mode: "accept-edits" }, paseo: { provider: "claude", model: "", thinking: null } };
  const mkSuspended = (id, issueNo, creationApproval) => {
    const job = { role: "implementer", issue: issueNo, phase: "implement" };
    const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: issueNo, role: "implementer", provider: "claude", run: id }, engine.now()), engine.now());
    runs.transition(dir, r.run, "starting", { startIntent: { job, decision } }, engine.now());
    runs.transition(dir, r.run, "suspended", {
      backend: { kind: "memory" }, // the backend exists but the agent handle is gone
      suspension: { pool: "claude", failures: 1, autoResume: true },
      creationApproval,
    }, engine.now());
    return r.run;
  };
  // Still awaiting approval: the run stays suspended and a maintainer decision opens instead of a recreate.
  // (The two runs use different issues so admission does not treat them as the same work.)
  const gated = mkSuspended("susp-gated", 12, { required: true, reasonCode: "replacement-agent" });
  advance(30_000);
  const resumed = await tick(engine);
  assert.equal(runs.readRun(dir, gated).state, "suspended");
  assert.equal(mem.agents.size, 0, "no agent recreated while approval is pending");
  const open = decisions.openDecisions(dir).find((d) => d.run === gated);
  assert.ok(open, "a decision opens for the unrecoverable session");
  assert.match(open.question, /no recoverable agent session/);
  assert.deepEqual(resumed.resumed.filter((r) => r.run === gated), []);
  // Approval clears the guard: the same shape of run is recreated on the next tick.
  const cleared = mkSuspended("susp-cleared", 13, { required: false, approvedBy: "alice" });
  advance(30_000);
  const resumed2 = await tick(engine);
  assert.equal(runs.readRun(dir, cleared).state, "running");
  assert.equal(mem.agents.size, 1, "the approved run is recreated");
  assert.deepEqual(resumed2.resumed.filter((r) => r.run === cleared), [{ run: cleared, to: "running" }]);
  assert.equal(runs.readRun(dir, gated).state, "suspended", "the gated run is still parked");
});

test("memory backend: create() invokes preConfine with the worktree dir before the agent exists", async (t) => {
  const mem = memoryBackend();
  const seen = [];
  const handle = mem.create({
    labels: { "apm.repo": "acme/widgets", "apm.run": "r1" }, prompt: "work", cwd: "/tmp/wt-1",
    preConfine: (dir) => { seen.push([dir, mem.agents.size]); },
  });
  assert.deepEqual(seen, [["/tmp/wt-1", 0]], "confined before any agent was created");
  assert.ok(mem.agents.has(handle.agentId));
});

test("createAgent: a fresh-worktree build is confined before the agent starts", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "apm-wt-"));
  t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: wt });
  // A fresh worktree: the engine does not confine before create (the backend makes the worktree), so the
  // backend's preConfine call is the only confinement before the first turn.
  engine.launcher.build = (job) => ({ prompt: "work", cwd: wt, worktree: { branch: "agent/issue-12" }, worktreeKey: "issue-12", title: "Fix it" });
  const started = (await tick(engine)).started;
  assert.equal(started.length, 1);
  const run = runs.readRun(dir, started[0].run);
  assert.equal(run.state, "running");
  const file = path.join(wt, ".claude", "settings.local.json");
  assert.ok(fs.existsSync(file), "the confinement settings were written into the worktree");
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  const expected = compile(engine.config, "implementer", "claude", placeholderValues(engine.config, wt));
  assert.deepEqual(written.permissions.deny, expected.settings.permissions.deny, "the implementer deny list, before the first turn");
  assert.equal(mem.agents.size, 1);
});

test("reconcileQuotaBlockedIssues: a real failure before a quota failure keeps Blocked; an engine marker does not", async (t) => {
  const { reconcileQuotaBlockedIssues } = await import("../workflow/lib/ops.mjs");
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(21, ["Blocked"]), issue(22, ["Blocked"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const banner = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
  const publishedRun = (id, issueNo, { status = "failed", summary = banner, blocked = true } = {}) => {
    const rr = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: issueNo, role: "implementer", provider: "agy:gemini", run: id }, engine.now()), engine.now());
    runs.transition(dir, rr.run, "starting", {}, engine.now());
    runs.transition(dir, rr.run, "running", { backend: { kind: "memory", agentId: id } }, engine.now());
    runs.transition(dir, rr.run, "ended", { result: { status, summary } }, engine.now());
    runs.transition(dir, rr.run, "reported", {}, engine.now());
    runs.transition(dir, rr.run, "published", { delivery: { published: blocked ? { published: true, state: "Blocked" } : { published: true } } }, engine.now());
    return rr;
  };
  // Issue 21: a real failure opened the Blocked period, a quota failure came later. The quota run did not
  // re-publish Blocked (the issue was already Blocked), so the window starts at the real failure and the
  // old latest-only check restored it; the window check keeps it Blocked.
  publishedRun("block-x-first", 21, { summary: "Tests still fail on main." });
  advance(1_000);
  publishedRun("block-q-later", 21, { blocked: false });
  // Issue 22: quota-only, but the issue carries the comment the engine itself posted when it set Blocked.
  // That marker must not count as a maintainer's block.
  publishedRun("block-q-marker", 22);
  const moved = [];
  const fakeG = {
    openIssues: () => [21, 22].map((number) => ({ number, state: "open", labels: [{ name: "Blocked" }] })),
    openPrs: () => [],
    issueItems: (n) => (n === 22 ? [{ body: "<!-- apm:blocked -->\n<!-- apm:engine-blocked -->\n**Reason**\n\n" + banner + "\n\n**Needed**\n\nA maintainer decision on how to continue.\n" }] : []),
    setState: (n, _states, to) => moved.push([n, to]),
  };
  const restored = reconcileQuotaBlockedIssues(engine.config, fakeG, dir, { fix: true, now: engine.now() });
  assert.deepEqual(restored, [{ issue: 22, to: "Working", applied: true }], "real-first keeps Blocked; the engine marker does not block a quota-only restore");
  assert.deepEqual(moved, [[22, "Working"]]);
});

test("Slice 5: reconcileHistoricalQuotaRuns and reconcileQuotaBlockedIssues restore quota-only runs and Blocked issues", async (t) => {
  const { reconcileQuotaBlockedIssues } = await import("../workflow/lib/ops.mjs");
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Blocked"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", provider: "agy:gemini", model: "gemini-4-neon-high", thinking: "high", run: "old-q" }, engine.now()), engine.now());
  const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
  runs.transition(dir, r.run, "starting", {}, engine.now());
  runs.transition(dir, r.run, "running", { backend: h }, engine.now());
  runs.transition(dir, r.run, "ended", { delivery: { backendError: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits." } }, engine.now());
  runs.transition(dir, r.run, "no_report", { note: "no report" }, engine.now());
  decisions.requestDecision(dir, { key: `run:${r.run}:no_report`, question: "q", options: [{ id: "approve-create-agent", label: "New" }, { id: "cancel", label: "Cancel" }], run: r.run }, engine.now());

  advance(10_000);
  const t1 = await tick(engine);
  assert.deepEqual(t1.quotaReconciled, [{ run: r.run, pool: "agy:gemini" }]);
  assert.equal(runs.readRun(dir, r.run).state, "suspended");
  assert.equal(decisions.openDecisions(dir).length, 0);

  // A published failed report whose one-line summary is the provider banner is what set Blocked. The restore reads
  // the run that caused the label, not the newest run of the issue.
  const banner = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
  const publishedRun = (id, issueNo, { status = "failed", summary = banner } = {}) => {
    const rr = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: issueNo, role: "implementer", provider: "agy:gemini", run: id }, engine.now()), engine.now());
    runs.transition(dir, rr.run, "starting", {}, engine.now());
    runs.transition(dir, rr.run, "running", { backend: { kind: "memory", agentId: id } }, engine.now());
    runs.transition(dir, rr.run, "ended", { result: { status, summary } }, engine.now());
    runs.transition(dir, rr.run, "reported", {}, engine.now());
    runs.transition(dir, rr.run, "published", { delivery: { published: { published: true, state: "Blocked" } } }, engine.now());
    return rr;
  };
  publishedRun("block-q", 12);
  publishedRun("block-x", 13, { summary: "Tests still fail on main." });
  publishedRun("block-marker", 15);
  publishedRun("block-q2", 16);
  advance(1_000);
  publishedRun("block-x2", 16, { summary: "Tests still fail on main." }); // later: not quota-caused any more
  const moved = [];
  const fakeG = {
    openIssues: () => [12, 13, 15, 16, 17].map((number) => ({ number, state: "open", labels: [{ name: "Blocked" }] })),
    openPrs: () => [],
    issueItems: (n) => (n === 15 ? [{ body: "<!-- apm:blocked -->" }] : []),
    setState: (n, _states, to) => moved.push([n, to]),
  };
  const restored = reconcileQuotaBlockedIssues(engine.config, fakeG, dir, { fix: true, now: engine.now() });
  assert.deepEqual(restored, [{ issue: 12, to: "Working", applied: true }], "a manual label, a manual marker and a later non-quota failure keep Blocked");
  assert.deepEqual(moved, [[12, "Working"]]);
});

test("reconcile: a failed snapshot reconciles nothing, so dead runs on closed issues stay dead", async (t) => {
  // Quota-detection accuracy case, tracked in #255: a failed GitHub snapshot must not resurrect dead runs.
  const { reconcileHistoricalQuotaRuns } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, snapshot } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", provider: "agy:gemini", run: "old-q" }, engine.now()), engine.now());
  const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
  runs.transition(dir, r.run, "starting", {}, engine.now());
  runs.transition(dir, r.run, "running", { backend: h }, engine.now());
  runs.transition(dir, r.run, "ended", { delivery: { backendError: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits." } }, engine.now());
  runs.transition(dir, r.run, "no_report", { note: "no report" }, engine.now());
  assert.deepEqual(await reconcileHistoricalQuotaRuns(engine, null, engine.now()), []);
  assert.equal(runs.readRun(dir, r.run).state, "no_report", "no snapshot, no revival");
  // With a snapshot that still shows the issue open, the same run is revived.
  assert.deepEqual(await reconcileHistoricalQuotaRuns(engine, snapshot, engine.now()), [{ run: r.run, pool: "agy:gemini" }]);
  assert.equal(runs.readRun(dir, r.run).state, "suspended");
});

test("reconcile: an already-published quota-failed report is cancelled and requeued as a continuation", async (t) => {
  // Quota-detection accuracy case, tracked in #255: a published quota-failed report resumes the work instead of
  // only getting its label fixed, while a published non-quota failure is left alone.
  const { reconcileHistoricalQuotaRuns } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, snapshot } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const banner = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
  const publishedRun = (id, issueNo, { status = "failed", summary = banner } = {}) => {
    const rr = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: issueNo, role: "implementer", provider: "agy:gemini", run: id }, engine.now()), engine.now());
    const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": rr.run }, prompt: "work" });
    runs.transition(dir, rr.run, "starting", {}, engine.now());
    runs.transition(dir, rr.run, "running", { backend: h }, engine.now());
    runs.transition(dir, rr.run, "ended", { result: { status, summary } }, engine.now());
    runs.transition(dir, rr.run, "reported", {}, engine.now());
    runs.transition(dir, rr.run, "published", { delivery: { published: { published: true, state: "Blocked" } } }, engine.now());
    return rr;
  };
  const q = publishedRun("pub-q", 12);
  const x = publishedRun("pub-x", 13, { summary: "Tests still fail on main." });
  const out = await reconcileHistoricalQuotaRuns(engine, snapshot, engine.now());
  assert.deepEqual(out, [{ run: q.run, pool: "agy:gemini" }], "only the quota-caused report is requeued");
  assert.equal(runs.readRun(dir, q.run).state, "cancelled");
  assert.equal(runs.readRun(dir, x.run).state, "published", "a published non-quota failure is left alone");
  const queued = readQueue(dir);
  assert.equal(queued.length, 1);
  assert.deepEqual([queued[0].job.role, queued[0].job.issue, queued[0].job.continuation], ["implementer", 12, true]);
});

test("resume: one run's backend error does not stall its siblings, and a failed send clears its probe intent", async (t) => {
  // Quota-detection accuracy case, tracked in #255: a flaky backend call must not stall every resumption, and a
  // probe that was never delivered must not starve its siblings on the pool.
  const { resumeSuspended } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, snapshot } = setup(t, { issues: [issue(12, ["PendingPick"]), issue(13, ["PendingPick"]), issue(14, ["PendingPick"]), issue(15, ["PendingPick"]), issue(16, ["PendingPick"])] });
  // Two pools: the probe gate allows only one resumed run per pool per probe window, so the send-failure half
  // runs on codex, where no claude probe blocks it.
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "claude", providers: ["claude", "codex"], roles: {}, maxImplementers: 5 } };
  const suspendedRun = (id, issueNo, provider = "claude") => {
    const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: issueNo, role: "implementer", provider, run: id }, engine.now()), engine.now());
    const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
    runs.transition(dir, r.run, "starting", {}, engine.now());
    runs.transition(dir, r.run, "running", { backend: h }, engine.now());
    runs.transition(dir, r.run, "ended", {}, engine.now());
    runs.transition(dir, r.run, "suspended", { suspension: { pool: provider, failures: 1, detail: `${provider} quota exhausted`, autoResume: true } }, engine.now());
    mem.fail(r.run, "backend failure");
    return { run: r.run, handle: h };
  };
  const a = suspendedRun("s-a", 12);
  const b = suspendedRun("s-b", 13);
  const c = suspendedRun("s-c", 14);
  // The first run's backend throws on status: its sibling still resumes. c stays suspended behind the quota
  // probe b just claimed on claude, not behind a's error.
  const realStatus = mem.status.bind(mem);
  mem.status = (h) => {
    if (h.agentId === a.handle.agentId) throw new Error("daemon hiccup");
    return realStatus(h);
  };
  assert.deepEqual((await resumeSuspended(engine, snapshot, null)).map((x) => x.run), [b.run]);
  assert.equal(runs.readRun(dir, a.run).state, "suspended");
  assert.equal(runs.readRun(dir, b.run).state, "running");
  assert.equal(runs.readRun(dir, c.run).state, "suspended");
  mem.status = realStatus;
  // The next run's send throws a non-quota error: it keeps its suspension but loses its probe intent, and its
  // sibling on the same pool still resumes.
  const d = suspendedRun("s-d", 15, "codex");
  const e = suspendedRun("s-e", 16, "codex");
  const realSend = mem.send.bind(mem);
  mem.send = (h, text, opts) => {
    if (h.agentId === d.handle.agentId) throw new Error("send failed");
    return realSend(h, text, opts);
  };
  assert.deepEqual((await resumeSuspended(engine, snapshot, null)).map((x) => x.run), [e.run]);
  assert.equal(runs.readRun(dir, d.run).state, "suspended");
  assert.equal(runs.readRun(dir, d.run).suspension.intent, null, "a failed send leaves no phantom probe");
  assert.equal(runs.readRun(dir, e.run).state, "running");
  mem.send = realSend;
});

test("a parked profile-mismatch run unparks once the profile matches again", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: dir, XDG_STATE_HOME: dir, HOME: "/nonexistent" }, now: engine.now });
  engine.store = store;
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const originalRun = (await tick(engine)).started[0].run;
  mem.fail(originalRun, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
  await tick(engine);
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "claude", providers: ["claude"], roles: {} } };
  advance(61_000);
  await tick(engine);
  const decision = decisions.openDecisions(dir).find((d) => d.run === originalRun);
  assert.ok(!decision.options.some((o) => o.id === "hold"), "no Hold button: leaving the decision unanswered is the parked state");
  store.addRuntime({ kind: "hold", issue: 12, by: "alice", reason: "profile mismatch hold" });
  runs.updateRun(dir, originalRun, (cur) => ({ suspension: { ...cur.suspension, decisionId: decision.id } }), engine.now());
  assert.equal(store.runtime({ kind: "hold" }).length, 1, "a legacy runtime hold still parks the run");
  // The profile is fixed back to the run's provider: the next tick clears the hold and resumes the run.
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  advance(61_000);
  const resumed = await tick(engine);
  assert.deepEqual(resumed.resumed, [{ run: originalRun, to: "running" }]);
  assert.equal(store.runtime({ kind: "hold" }).length, 0, "the profile-mismatch hold is lifted with the profile fix");
});
