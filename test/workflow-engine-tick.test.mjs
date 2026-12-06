// The engine tick against the in-memory backend: acceptance scenarios A2, A4, A5 and A7 (docs/architecture-v2/05).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { assertBackend, runLabels, runTitle, stateFromAgent } from "../workflow/lib/engine/backend.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { processBackend } from "../workflow/lib/engine/backends/process.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import * as signals from "../workflow/lib/engine/signals.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { attentionRuns } from "../workflow/lib/engine/cli.mjs";
import { acquireLease, engineStale, enqueueJobs, LEASE_MS, readHealth, readQueue, REASK, RECORD_GRACE_MS, reportMatches, tick } from "../workflow/lib/engine/tick.mjs";
import { endedAgents, recordLine } from "../workflow/lib/report.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, maxImplementers: 1 } };
const report = (r) => "Done.\n\n```apm-report\n" + JSON.stringify({ v: 1, needs: null, summary: "ok", ...r }) + "\n```\n";
const issue = (number, labels) => ({ number, title: `Issue ${number}`, body: "", labels: labels.map((name) => ({ name })), items: [], complete: true });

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
  assert.throws(() => assertBackend({ kind: "x", create() {} }), /lacks list, lastTurn, send, archive/);
  assertBackend(memoryBackend());
  assertBackend(processBackend());
  const r = { run: "r1", repo: "acme/widgets", role: "verifier", ref: { issue: 12, pr: 144 } };
  assert.deepEqual(runLabels(r), { "apm.repo": "acme/widgets", "apm.role": "verifier", "apm.run": "r1", "apm.issue": "12", "apm.pr": "144" });
  assert.equal(runTitle(r, "Check it"), "[apm:verifier PR #144] Check it");
  assert.equal(runTitle({ ...r, role: "implementer" }), "[apm:implementer #12]");
  assert.equal(stateFromAgent(null), "lost");
  assert.equal(stateFromAgent({ status: "running", pendingPermissions: 1 }), "waiting");
  assert.equal(stateFromAgent({ status: "idle", pendingPermissions: 0 }), "ended");
  assert.equal(stateFromAgent({ status: "initializing", pendingPermissions: 0 }), "running");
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
  assert.equal(agent.spec.title, "[apm:implementer #12] Fix it");
  // agents.md shows it like any running agent.
  assert.match(fs.readFileSync(path.join(dir, "agents.md"), "utf8"), new RegExp(`#12 implementer running -> report .* run:${run.run}`));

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
  assert.equal(done.state, "reported"); // no publisher yet (W3)
  assert.equal(done.result.status, "awaiting-approval");
  assert.equal(done.routed.next, "verify");
  const verifier = runs.listRuns(dir, { role: "verifier" })[0];
  assert.equal(verifier.state, "running");
  assert.deepEqual(verifier.ref, { issue: 12, pr: 30 });
  assert.equal(verifier.startedBy.cause, run.run);
  assert.ok(signals.pendingSignals(dir).some((s) => s.key === `run:${run.run}:awaiting-approval`));
  assert.match(fs.readFileSync(path.join(dir, "agents.md"), "utf8"), /#12 implementer awaiting-approval -> verify/);
  // A routed run is not routed twice.
  advance(30_000);
  await tick(engine);
  assert.equal(runs.listRuns(dir, { role: "verifier" }).length, 1);
});

test("tick: capacity full means no ready signal; a freed slot announces the work once (A7, #138)", async (t) => {
  const { dir, engine, advance } = setup(t, { launcher: false, issues: [issue(12, ["PendingPick"]), issue(14, ["Working"])] });
  // #14 is Working: the one implementer slot is taken.
  const t1 = await tick(engine);
  assert.equal(t1.admitted.length, 0);
  assert.match(t1.refused[0].reasons.join(), /capacity: 1 of 1 implementer/);
  assert.equal(signals.pendingSignals(dir).filter((s) => s.kind === "ready").length, 0);
  // #14 leaves Working: the slot is free, one ready signal; a second tick does not repeat it.
  engine.github = { refresh: () => ({ v: 1, repo: "acme/widgets", at: new Date(engine.now()).toISOString(), defaultBranch: "main", issues: [issue(12, ["PendingPick"]), issue(14, ["PendingReview"])], prs: [] }) };
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.signals, ["ready:implementer:issue-12"]);
  advance(30_000);
  assert.deepEqual((await tick(engine)).signals, []);
  assert.equal(runs.listRuns(dir).length, 0); // no launcher: nothing started
});

test("tick: a dead worker is lost within one tick, retried within budget, then raises a decision (A4)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  const first = (await tick(engine)).started[0].run;
  mem.remove(first);
  advance(30_000);
  const t2 = await tick(engine);
  assert.equal(runs.readRun(dir, first).state, "lost");
  assert.equal(runs.readRun(dir, first).note, "backend gone, no end event");
  const second = t2.started.find((s) => s.job.issue === 12).run;
  assert.equal(runs.readRun(dir, second).attempt, 2);
  assert.ok(signals.pendingSignals(dir).some((s) => s.key === `run:${first}:lost`));
  mem.remove(second);
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, second).state, "lost");
  const open = decisions.openDecisions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].run, second);
  assert.match(open[0].question, /implementer for #12 \(run .*, attempt 2\) was lost/);
  // The overseer answers: retry. The next tick applies it once.
  decisions.decide(dir, open[0].id, "A", { by: "overseer:1" });
  advance(30_000);
  const t4 = await tick(engine);
  assert.equal(t4.started.length, 1);
  assert.equal(runs.readRun(dir, t4.started[0].run).attempt, 3);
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
  assert.deepEqual(mem.sent.map((s) => s.text), [REASK, REASK]);
  mem.finish(run, "Still nothing.");
  advance(30_000);
  await tick(engine);
  const r = runs.readRun(dir, run);
  assert.equal(r.state, "no_report");
  assert.deepEqual(r.delivery.checked, ["last turn"]);
  assert.match(r.note, /no ```apm-report block/);
  assert.match(fs.readFileSync(path.join(dir, "agents.md"), "utf8"), /#12 implementer stuck -> maintainer/);
  assert.equal(decisions.openDecisions(dir).length, 1);
});

test("tick: a job refused for capacity waits in the queue and starts when a slot frees", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [] });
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

test("process backend: liveness from the pid, the log's report only a hint, legacy delivery never declares no_report", async (t) => {
  const { dir, engine, advance } = setup(t, { launcher: false });
  const log = path.join(dir, "w.log");
  fs.writeFileSync(log, "working...\n");
  let alive = true;
  engine.backends = { process: processBackend({ alive: () => alive }) };
  for (const id of ["p1", "p2"]) {
    runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: id === "p1" ? 20 : 21, role: "implementer", run: id }, engine.now()), engine.now());
    runs.transition(dir, id, "starting", {}, engine.now());
    runs.transition(dir, id, "running", { backend: { kind: "process", pid: 4242, logFile: id === "p1" ? log : path.join(dir, "missing.log") } }, engine.now());
  }
  await tick(engine);
  assert.equal(runs.readRun(dir, "p1").state, "running");
  alive = false;
  fs.appendFileSync(log, report({ role: "implementer", issue: 20, pr: 60, status: "awaiting-approval", next: "verify" }));
  advance(30_000);
  await tick(engine);
  // A report in the log is not proof it was posted: the run stays ended until `report parse --record` confirms it.
  const p1 = runs.readRun(dir, "p1");
  assert.equal(p1.state, "ended");
  assert.equal(p1.delivery.legacy, true);
  assert.match(p1.delivery.logReport, /awaiting-approval -> verify/);
  assert.equal(runs.readRun(dir, "p2").state, "ended");
  assert.equal(readQueue(dir).length, 0); // nothing routed from the log
});

test("process backend: a dead worker stays flagged after a tick, and past the grace it is a signal and needs attention", async (t) => {
  const { dir, engine, advance } = setup(t, { launcher: false });
  engine.backends = { process: processBackend({ alive: () => false }) };
  runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 5, role: "implementer", run: "abc123" }, engine.now()), engine.now());
  runs.transition(dir, "abc123", "starting", {}, engine.now());
  runs.transition(dir, "abc123", "running", { backend: { kind: "process", pid: 999999, logFile: path.join(dir, "none.log") } }, engine.now());
  const ledger = path.join(dir, "agents.md");
  fs.writeFileSync(ledger, recordLine("", { ref: "#5", role: "implementer", status: "running", next: "report", id: "x", provider: "claude", run: "abc123", pid: 999999 }, new Date(engine.now()).toISOString()));
  const dead = () => false;
  assert.deepEqual(endedAgents(fs.readFileSync(ledger, "utf8"), dead).map((a) => a.why), ["pid 999999 gone"]);
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, "abc123").state, "ended");
  const text = fs.readFileSync(ledger, "utf8");
  assert.match(text, /#5 implementer running -> report .* run:abc123 · pid:999999/);
  assert.deepEqual(endedAgents(text, dead).map((a) => a.why), ["pid 999999 gone"]);
  assert.deepEqual(attentionRuns(runs.listRuns(dir), engine.now()), []);
  advance(RECORD_GRACE_MS + 1000);
  await tick(engine);
  assert.deepEqual(attentionRuns(runs.listRuns(dir), engine.now()).map((r) => r.run), ["abc123"]);
  assert.ok(signals.pendingSignals(dir).some((s) => s.key === "run:abc123:unrecorded"));
  assert.match(fs.readFileSync(ledger, "utf8"), /pid:999999/);
});

test("tick: a launch whose create() throws is failed, retried within budget, then a decision (never silent)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  mem.create = () => {
    throw new Error("quota");
  };
  const t1 = await tick(engine);
  const first = t1.started[0].run;
  assert.equal(runs.readRun(dir, first).state, "failed");
  assert.deepEqual(attentionRuns(runs.listRuns(dir)).map((r) => r.run), [first]);
  advance(30_000);
  const t2 = await tick(engine);
  assert.equal(runs.readRun(dir, first).routed.next, "retry");
  assert.ok(signals.pendingSignals(dir).some((s) => s.key === `run:${first}:failed`));
  const second = t2.started.find((s) => s.job.issue === 12).run;
  assert.equal(runs.readRun(dir, second).attempt, 2);
  assert.equal(runs.readRun(dir, second).state, "failed");
  advance(30_000);
  await tick(engine);
  const open = decisions.openDecisions(dir);
  assert.equal(open.length, 1);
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
  const { dir, engine, advance } = setup(t, { launcher: false });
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
