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
import { engineStale, readHealth, readQueue, REASK, tick } from "../workflow/lib/engine/tick.mjs";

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
  assert.deepEqual(t2.signals, ["ready:implementer:12"]);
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

test("process backend: liveness from the pid, the report from the log, legacy delivery never declares no_report", async (t) => {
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
  // A report in the log: reported and, since the worker posts its own (legacy), recorded.
  assert.equal(runs.readRun(dir, "p1").state, "recorded");
  // No report in the log: it stays ended, for `report parse --record`.
  assert.equal(runs.readRun(dir, "p2").state, "ended");
});
