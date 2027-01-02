// The engine tick against the in-memory backend: acceptance scenarios A2, A4, A5 and A7 (docs/architecture-v2/05).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertBackend, runLabels, runTitle, stateFromAgent, workspaceTitle } from "../workflow/lib/engine/backend.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { pause as pauseCmd } from "../workflow/lib/config/commands.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import * as signals from "../workflow/lib/engine/signals.mjs";
import { stateOf, filesState } from "../workflow/lib/engine/state/index.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import { workPending } from "../workflow/lib/engine/publisher.mjs";
import { readStalls } from "../workflow/lib/engine/stalls.mjs";
import { syncHandoverPrs } from "../workflow/lib/engine/handover-sync.mjs";
import { readReview } from "../workflow/lib/engine/reviews.mjs";
import { endQuiesce, quiesced, quiescedTick, startQuiesce } from "../workflow/lib/engine/quiesce.mjs";
import { releaseLease } from "../workflow/lib/engine/lease.mjs";
import { engineStateDirs, leaseFree, quiesceCommand, waitLeaseFree } from "../workflow/lib/quiesce-cli.mjs";
import { acquireLease, conflictEvents, engineStale, LEASE_MS, readHealth, readQueue, reask, reportMatches, tick, brokerPass } from "../workflow/lib/engine/tick.mjs";
import { PLAN, planItem } from "./plan-helper.mjs";
import { attachStore, bare, config, issue, report, setup, stalledDecisions } from "./engine-tick-helper.mjs";

test("backend: the interface is checked; labels, title and agent status mapping", () => {
  assert.throws(() => assertBackend({ kind: "x", create() {} }), /lacks list, status, lastTurn, send, respondToPermission, archive/);
  assertBackend(memoryBackend());
  const r = { run: "r1", repo: "acme/widgets", role: "verifier", ref: { issue: 12, pr: 144 } };
  assert.deepEqual(runLabels(r), { "apm.repo": "acme/widgets", "apm.role": "verifier", "apm.run": "r1", "apm.issue": "12", "apm.pr": "144" });
  // `#<issue>/PR<pr>/<role> <task>`: the PR part only when the run has a PR; no `[<agent>]` tag in the task.
  assert.equal(runTitle({ role: "implementer", ref: { issue: 2 } }, "Fix X"), "#2/impl Fix X");
  assert.equal(runTitle({ role: "implementer", ref: { issue: 2, pr: 5 } }, "Fix X"), "#2/PR5/impl Fix X");
  assert.equal(runTitle({ role: "reviewer", ref: { issue: 2, pr: 5 }, review: { slot: 0 } }, "Fix X"), "#2/PR5/reviewer Fix X");
  assert.equal(runTitle({ role: "reviewer", ref: { issue: 2, pr: 5 }, review: { slot: 1 } }, "Fix X"), "#2/PR5/reviewer2 Fix X");
  assert.equal(runTitle({ role: "planner", ref: { issue: 88 } }, "Fix X"), "#88/plan Fix X");
  assert.equal(runTitle(r, "Fix X"), "#12/PR144/verify Fix X");
  assert.equal(runTitle({ ...r, role: "implementer", phase: "revise", attempt: 2 }, "Fix X"), "#12/PR144/impl Fix X · attempt 2");
  assert.equal(runTitle({ role: "implementer", ref: { issue: 88 }, attempt: 2 }, "Fix X"), "#88/impl Fix X · attempt 2");
  assert.equal(runTitle({ role: "verifier", ref: { pr: 198 } }, "Release"), "PR198/verify Release");
  assert.equal(runTitle({ role: "setup", ref: {} }, "ignored"), "setup");
  assert.equal(runTitle({ role: "setup" }), "setup");
  assert.equal(runTitle({ role: "planner", ref: { issue: 88 } }), "#88/plan");
  assert.equal(runTitle({ role: "planner", ref: { issue: 88 } }, "[claude] Tests: x"), "#88/plan Tests: x");
  assert.equal(runTitle({ role: "planner", ref: { issue: 88 } }, "[claude] [agy]  Tests: x"), "#88/plan Tests: x");
  const long = runTitle({ role: "planner", ref: { issue: 88 } }, "x".repeat(200));
  assert.equal(long, `#88/plan ${"x".repeat(79)}…`);
  assert.equal(workspaceTitle({ role: "verifier", ref: { issue: 12, pr: 30 }, attempt: 3 }, "Add export"), "#12/PR30/verify Add export");
  assert.equal(workspaceTitle({ role: "implementer", ref: { issue: 12 } }, "[claude] Add export"), "#12/impl Add export");
  assert.equal(workspaceTitle({ role: "verifier", ref: { pr: 198 } }, "Release 0.7.0"), "PR198/verify Release 0.7.0");
  assert.equal(stateFromAgent(null), "lost");
  assert.equal(stateFromAgent({ status: "running", pendingPermissions: 1 }), "waiting");
  assert.equal(stateFromAgent({ status: "idle", pendingPermissions: 0 }), "ended");
  assert.equal(stateFromAgent({ status: "initializing", pendingPermissions: 0 }), "running");
});

// An implementer's first turn has no PR on its record: routing its hand-over records the PR.
async function handover(t, { reportPr = null, binding = null, prs = [] } = {}) {
  const { dir, mem, engine, advance, snapshot } = setup(t, { issues: [issue(12, ["Ready"])] });
  const run = (await tick(engine)).started[0].run;
  snapshot.prs.push(...prs); // the PR opens during the run
  if (binding) implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, pr: binding }));
  mem.finish(run, report({ role: "implementer", issue: 12, pr: reportPr, status: "awaiting-approval", next: "verify" }));
  advance(30_000);
  assert.deepEqual((await tick(engine)).errors, []);
  return { done: runs.readRun(dir, run), verifiers: runs.listRuns(dir, { role: "verifier" }) };
}
const branchPr = (number, issueNo) => ({ number, title: `PR ${number}`, isDraft: false, author: { login: "bot" }, headRefName: `agent/issue-${issueNo}`, baseRefName: "main", isCrossRepository: false, headRefOid: "b".repeat(40), labels: [], comments: [], reviewItems: [], headAt: "2026-12-06T08:00:00Z", complete: true });

test("tick: routing an implementer hand-over records the open PR on its branch as the run's ref.pr (#1884)", async (t) => {
  // A newer PR from a fork on the same branch name is not the issue's PR.
  const fork = { ...branchPr(32, 12), isCrossRepository: true };
  const { done } = await handover(t, { prs: [fork, branchPr(31, 13), branchPr(30, 12)] });
  assert.equal(done.routed.next, "verify");
  assert.deepEqual(done.ref, { issue: 12, pr: 30 });
});

test("tick: the report's PR, then the binding's PR, win over the branch match; with no source ref.pr stays null (#1884)", async (t) => {
  const prs = [branchPr(30, 12)];
  assert.equal((await handover(t, { reportPr: 40, prs })).done.ref.pr, 40);
  assert.equal((await handover(t, { binding: 50, prs })).done.ref.pr, 50);
  const none = await handover(t);
  assert.equal(none.done.ref.pr, null);
  assert.equal(none.done.routed.next, "verify");
  assert.equal(none.verifiers.length, 0);
});

test("tick: an implementer's findingResults land on the source reviewer and verifier records; the rest stay open or are skipped (#2916)", async (t) => {
  const { dir, mem, engine, advance, snapshot } = setup(t, { issues: [issue(12, ["Ready"])] });
  const run = (await tick(engine)).started[0].run;
  snapshot.prs.push(branchPr(30, 12));
  const open = (id) => ({ id, status: "open", reason: null, resolvedByRun: null, resolvedAt: null });
  const source = (id, role, pr, ids, extra = {}) => runs.createRun(dir, { ...runs.newRun({ run: id, role, issue: 12, pr }, engine.now()), state: "reported", findingOutcomes: ids.map(open), ...extra }, engine.now());
  source("rv1", "reviewer", 30, ["rv1:f1", "rv1:f2", "rv1:f3"]);
  source("vf:1", "verifier", 30, ["vf:1:b1"], { archived: true });
  source("rv-other", "reviewer", 31, ["rv-other:f1"]);
  source("vf2", "verifier", 30, ["vf2:b1"]);
  const answers = [
    { id: "rv1:f1", status: "fixed" },
    { id: "rv1:f2", status: "rejected", reason: "the scenario cannot happen" },
    { id: "vf:1:b1", status: "fixed" },
    { id: "rv-other:f1", status: "fixed" }, // another PR
    { id: "vf2:f1", status: "fixed" }, // the wrong role for its kind
    { id: "vf2:b9", status: "fixed" }, // not an ID of that record
    { id: "nope:f1", status: "fixed" }, // no such run
  ];
  mem.finish(run, report({ role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify", findingResults: answers }));
  advance(30_000);
  assert.deepEqual((await tick(engine)).errors, []);
  const done = runs.readRun(dir, run);
  assert.equal(done.state, "reported");
  assert.equal(done.routed.next, "verify");
  const by = (id) => Object.fromEntries(runs.readRun(dir, id).findingOutcomes.map((o) => [o.id, o]));
  assert.deepEqual(by("rv1")["rv1:f1"], { id: "rv1:f1", status: "fixed", reason: null, resolvedByRun: run, resolvedAt: by("rv1")["rv1:f1"].resolvedAt });
  assert.ok(Number.isFinite(Date.parse(by("rv1")["rv1:f1"].resolvedAt)));
  assert.equal(by("rv1")["rv1:f2"].status, "rejected");
  assert.equal(by("rv1")["rv1:f2"].reason, "the scenario cannot happen");
  assert.deepEqual(by("rv1")["rv1:f3"], open("rv1:f3"), "an unanswered finding stays open");
  assert.equal(by("vf:1")["vf:1:b1"].status, "fixed", "a run ID with a colon, on an archived record");
  assert.equal(by("vf:1")["vf:1:b1"].resolvedByRun, run);
  assert.deepEqual(by("rv-other")["rv-other:f1"], open("rv-other:f1"));
  assert.deepEqual(by("vf2")["vf2:b1"], open("vf2:b1"));
  const skipped = filesState(dir).events.read().filter((e) => e.kind === "finding.results-skipped");
  assert.equal(skipped.length, 1);
  assert.deepEqual(skipped[0].ids, ["rv-other:f1", "vf2:f1", "vf2:b9", "nope:f1"]);
});

test("recordFindingResults: a record that loses the entry before the lock is skipped and logged, not counted as recorded", async (t) => {
  const { recordFindingResults } = await import("../workflow/lib/engine/delivery.mjs");
  const { dir, engine } = setup(t, { issues: [] });
  const real = filesState(dir);
  const open = (id) => ({ id, status: "open", reason: null, resolvedByRun: null, resolvedAt: null });
  runs.createRun(dir, { ...runs.newRun({ run: "rv9", role: "reviewer", issue: 12, pr: 30 }, engine.now()), state: "reported", findingOutcomes: [open("rv9:f1"), open("rv9:f2")] }, engine.now());
  // Another writer drops f1 after the answer read the record and before it takes the lock.
  const racy = Object.create(real);
  racy.runLock = (run, fn) => {
    real.runs.update(run, (cur) => ({ ...cur, findingOutcomes: cur.findingOutcomes.filter((o) => o.id !== "rv9:f1") }));
    return real.runLock(run, fn);
  };
  const impl = { run: "i9", ref: { issue: 12, pr: 30 } };
  const res = { findingResults: [{ id: "rv9:f1", status: "fixed" }, { id: "rv9:f2", status: "fixed" }] };
  const out = recordFindingResults({ state: racy }, impl, res, engine.now());
  assert.deepEqual(out, { recorded: ["rv9:f2"], skipped: ["rv9:f1"] });
  assert.equal(runs.readRun(dir, "rv9").findingOutcomes.find((o) => o.id === "rv9:f2").status, "fixed");
  assert.deepEqual(real.events.read().filter((e) => e.kind === "finding.results-skipped").map((e) => e.ids), [["rv9:f1"]]);
});

test("tick: the broker answers an agent's permission requests; a pending one waits for the maintainer (A6)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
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
  mem.ask(run, bash("p3", "npm pack left-pad version"));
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

test("tick: the prune step removes the outbox of a run that is over (#1668)", async (t) => {
  const { dir, engine } = setup(t, { issues: [] });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "apm-tick-leftovers-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  engine.config.root = cwd;
  runs.createRun(dir, { ...runs.newRun({ run: "gone1", role: "implementer", issue: 12 }, engine.now()), cwd, state: "cancelled" }, engine.now());
  fs.mkdirSync(path.join(cwd, ".apm", "outbox", "gone1"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".apm", "outbox", "gone1", "report.md"), "x");
  await tick(engine);
  assert.ok(!fs.existsSync(path.join(cwd, ".apm", "outbox", "gone1")));
});

test("tick: ready work starts on a free slot, ends with a report, and routing starts the verifier (A2)", async (t) => {
  const { dir, mem, engine, built, advance, snapshot } = setup(t, { issues: [issue(12, ["Ready"]), issue(13, ["Backlog"])] });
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
  assert.equal(agent.spec.title, "#12/impl Fix it");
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
  // The snapshot of that tick does not show PR 30 yet: no review record exists, so the verifier waits.
  assert.equal(runs.listRuns(dir, { role: "verifier" }).length, 0);
  assert.equal(readReview(filesState(dir), 30), null);
  snapshot.prs.push(branchPr(30, 12));
  advance(30_000);
  await tick(engine);
  assert.equal(readReview(filesState(dir), 30)?.planned, 0);
  advance(30_000);
  await tick(engine);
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

test("tick: a verifier routed before its PR shows in the snapshot waits, and the planned reviewer starts before any verifier", async (t) => {
  const plan = { ...PLAN, review: { reviewers: [{ focus: "gate", paths: ["src/x.mjs"] }], why: "one reader" } };
  const { dir, mem, engine, advance, snapshot } = setup(t, { issues: [{ ...issue(12, ["Ready"]), items: [planItem({ plan })] }] });
  const run = (await tick(engine)).started[0].run;
  mem.finish(run, report({ role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify" }));
  advance(30_000);
  await tick(engine);
  // The routing tick's snapshot has no PR 30: no record, so no verifier.
  assert.equal(runs.listRuns(dir, { role: "verifier" }).length, 0);
  assert.equal(readReview(filesState(dir), 30), null);
  snapshot.prs.push(branchPr(30, 12));
  advance(30_000);
  await tick(engine);
  assert.equal(readReview(filesState(dir), 30)?.planned, 1);
  assert.equal(runs.listRuns(dir, { role: "reviewer" }).length, 1);
  assert.equal(runs.listRuns(dir, { role: "verifier" }).length, 0);
  // Later ticks: the verifier still waits while the reviewer is open.
  advance(30_000);
  await tick(engine);
  assert.equal(runs.listRuns(dir, { role: "verifier" }).length, 0);
});

test("tick: capacity full means no ready signal; a freed slot announces the work once (A7, #138)", async (t) => {
  const { dir, engine, advance } = setup(t, { launcher: false, issues: [issue(12, ["Ready"]), issue(14, ["Working"])] });
  // A live implementer run on issue 14 takes the one implementer slot.
  const busy = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 14, role: "implementer", run: "i14" }, engine.now()), engine.now());
  runs.transition(dir, busy.run, "starting", {}, engine.now());
  const t1 = await tick(engine);
  assert.equal(t1.admitted.length, 0);
  assert.match(t1.refused[0].reasons.join(), /capacity: 1 of 1 implementer/);
  assert.equal(signals.pendingSignals(dir).filter((s) => s.kind === "ready").length, 0);
  // The run ends (cancelled): the slot is free, one ready signal; a second tick does not repeat it.
  runs.transition(dir, busy.run, "cancelled", { routed: { at: new Date(engine.now()).toISOString(), next: "none" } }, engine.now());
  engine.github = { refresh: () => ({ v: 1, repo: "acme/widgets", at: new Date(engine.now()).toISOString(), defaultBranch: "main", issues: [issue(12, ["Ready"]), issue(14, ["PendingReview"])], prs: [] }) };
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.signals, ["ready:implementer:issue-12"]);
  advance(30_000);
  assert.deepEqual((await tick(engine)).signals, []);
  assert.equal(runs.listRuns(dir).length, 1); // no launcher: nothing started (only issue 14's run)
});

test("tick: a dead implementer session stalls the issue; the maintainer's retry replaces it on the same model (A4, v3 section 5)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  assert.equal(implementers.readBinding(filesState(dir), 12).agent.agentId, mem.byRun(first).handle.agentId);
  mem.remove(first);
  advance(30_000);
  const t2 = await tick(engine);
  assert.equal(runs.readRun(dir, first).state, "lost");
  assert.ok(signals.pendingSignals(dir).some((s) => s.key === `run:${first}:lost`));
  // The turn is sent again, but the bound session is gone: no replacement by itself, the issue stalls.
  const waiting = t2.started.find((x) => x.job.role === "implementer");
  assert.equal(runs.readRun(dir, waiting.run).state, "cancelled");
  assert.equal(mem.agents.size, 1, "no new agent");
  assert.match(implementers.readBinding(filesState(dir), 12).stall.reason, /cannot take the next turn/);
  assert.equal(readStalls(filesState(dir))[0].sessionGone, true);
  assert.deepEqual(stalledDecisions(dir), [["stalled", "issue-12", "retry,fresh,hold,drop,close"]]);
  const [d] = decisions.openDecisions(dir);
  assert.equal(d.options.find((o) => o.id === "retry").maintainerOnly, true);
  decisions.decide(dir, d.id, "retry", { by: "alice" });
  advance(30_000);
  const t3 = await tick(engine);
  // The maintainer's retry: the same turn goes to a replacement on the same model; with no conversation to fork it reads GitHub.
  const second = runs.readRun(dir, t3.started.find((x) => x.job.role === "implementer").run);
  assert.equal(second.provider, "claude");
  assert.equal(second.state, "running");
  assert.ok(readEvents(dir, { run: second.run }).some((e) => e.kind === "run.handoff" && e.context === "github"));
  const b = implementers.readBinding(filesState(dir), 12);
  assert.equal(b.agent.agentId, mem.byRun(second.run).handle.agentId);
  assert.equal(b.turn.run, second.run);
  assert.ok(b.turn.events.some((e) => e.key === `start:${first}`), "the lost turn's events are sent again");
  assert.equal(b.stall, null);
});

test("tick: a worker that ends without a report is re-asked twice, then no_report (A5)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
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
  // The stall now names the run, so the run's note only points at the stall's decision (the reason sits on the stall).
  assert.match(r.note, /^stalled: decision d-\d+$/);
  // An implementer without a report never gets a new agent or a decision: its issue stalls, its session stays bound.
  assert.equal(r.routed.next, "stall");
  const b = implementers.readBinding(filesState(dir), 12);
  assert.match(b.stall.reason, /no report from the implementer session after 2 re-asks/);
  // What the turns left behind, to tell a provider failure from a task failure: how long each ran, the last message.
  assert.deepEqual(r.delivery.evidence.map((e) => e.text), ["I am done, no block here.", "I am done, no block here.", "Still nothing."]);
  assert.ok(r.delivery.evidence.every((e) => Number.isInteger(e.seconds)));
  assert.match(b.stall.reason, /; its turns ended \d+ s, \d+ s, \d+ s after their message; last message: “Still nothing\.”/);
  assert.equal(b.turn, null);
  assert.equal(b.agent.agentId, mem.byRun(run).handle.agentId);
  assert.equal(mem.list({ labels: { "apm.role": "implementer" } }).length, 1, "no second implementer agent");
  advance(30_000);
  assert.equal((await tick(engine)).started.length, 0);
  assert.deepEqual(stalledDecisions(dir), [["stalled", "issue-12", "retry,fresh,hold,drop,close"]], "the stall's decision, never a new-agent approval");
});

test("tick: health goes to engine.json; a failing step is recorded and the others still run", async (t) => {
  const { dir, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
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

test("tick: config warnings go to health, set no error, and a clean config leaves the field out", async (t) => {
  const { dir, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  await tick(engine);
  assert.equal("configWarnings" in readHealth(dir), false);
  const warning = "intake.language: renamed to submit.language; its value is used as submit.language; run `apm-flow migrate` to rewrite the file";
  Object.defineProperty(engine.config, "v2", { value: { warnings: [warning] }, enumerable: false, configurable: true });
  const r = await tick(engine);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(readHealth(dir).configWarnings, [warning]);
  assert.equal(readHealth(dir).error, null);
});

test("collect: a report naming another run, issue or PR does not mark this run reported", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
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

test("tick: an approval starts no agent (the engine merges), feedback revises the PR, a reply resumes a Blocked issue; one job per signal", async (t) => {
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
  engine.config = { ...config, dispatch: { ...config.dispatch, capacity: { ...config.dispatch.capacity, implementer: 5 } } };
  const t1 = await tick(engine);
  assert.deepEqual(t1.signalJobs, [
    { role: "implementer", phase: "revise", issue: 13, pr: 31 },
    { role: "planner", phase: "plan", issue: 14, pr: null }, // no implementer was ever bound: the reply re-plans it
  ]);
  const started = t1.started.map((s) => [s.job.role, s.job.phase ?? null, s.job.pr ?? s.job.issue]);
  assert.ok(!started.some(([role, , n]) => role !== "verifier" && n === 30), JSON.stringify(started));
  // PR 31 has no implementer APM started: its feedback waits behind a hand-back card instead of starting an agent.
  assert.ok(!started.some(([role]) => role === "implementer"), JSON.stringify(started));
  assert.deepEqual(decisions.openDecisions(dir).filter((d) => d.context?.role === "handback").map((d) => d.target), ["issue-13"]);
  // The signals still show on the next tick, but their runs took them: nothing new starts for them.
  for (const s of t1.started) mem.finish(s.run, "still working");
  advance(30_000);
  const t2 = await tick(engine);
  // The feedback of PR 31 still waits behind its card (one card, the same event key): no second event, no agent.
  assert.deepEqual(t2.signalJobs.map((j) => j.pr), [31]);
  assert.equal(decisions.openDecisions(dir).filter((d) => d.context?.role === "handback").length, 1);
  assert.ok(runs.listRuns(dir).every((r) => r.ref?.pr !== 30 || r.role === "verifier"));
});

test("tick: run, permission and merged signals nobody acks expire; a waiting permission stays", async (t) => {
  const { dir, engine, advance } = setup(t, { issues: [], prs: [] });
  const DAY = 24 * 60 * 60 * 1000;
  const t0 = engine.now();
  const active = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 14, role: "implementer", run: "act1" }, t0), t0);
  runs.updateRun(dir, active.run, { permissions: { reqA: "pending", reqB: "allowed" } }, t0);
  const done = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 15, role: "implementer", run: "done1" }, t0), t0);
  runs.transition(dir, done.run, "cancelled", {}, t0);
  const q = (key, kind, at = t0) => signals.enqueue(dir, { key, kind, text: key }, at);
  q("run:done1:recorded", "run");
  q("run:act1:waiting", "run");
  q("run:gone1:lost", "run");
  q("permission:act1:reqA", "permission");
  q("permission:act1:reqB", "permission");
  q("merged:77", "merged", t0 - 2 * DAY);
  q("merged:78", "merged");
  advance(1000);
  const t1 = await tick(engine);
  assert.deepEqual(t1.errors, []);
  assert.deepEqual(signals.allSignals(dir).map((s) => s.key).sort(), ["merged:78", "permission:act1:reqA", "run:act1:waiting"]);
});

test("tick: the pause signal outlives the age limit while the pause lasts", async (t) => {
  const { dir, engine, advance } = setup(t, { issues: [], prs: [] });
  attachStore(t, engine);
  const p = pauseCmd(engine.store, { by: "alice", reason: "x" });
  await tick(engine);
  advance(3 * 24 * 60 * 60 * 1000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  assert.ok(signals.allSignals(dir).some((s) => s.key === `engine:pause:${p.entry.id}`));
});

test("tick: a verifier fail on a PR outside the branch scheme is never turned into an implementer job or a binding", async (t) => {
  const approved = { login: "alice", approved: true, changes: false, commit: "a".repeat(40), at: "2026-12-06T09:50:00Z", body: "", bot: false };
  const outside = { number: 523, title: "PR 523", isDraft: false, author: { login: "alice" }, headRefName: "fix/relay-say", baseRefName: "main", isCrossRepository: false, headRefOid: "a".repeat(40), labels: [], closes: [518], comments: [], reviewItems: [approved], complete: true };
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(518, ["Backlog"])], prs: [outside] });
  const t1 = await tick(engine);
  const started = t1.started.find((s) => s.job.role === "verifier");
  assert.equal(started?.job.pr, 523, "the closing reference gives the approved outside PR a verifier");
  assert.equal(started.job.issue, null, "the verifier job carries no issue: nothing is bound");
  mem.finish(started.run, report({ role: "verifier", issue: null, pr: 523, status: "fail", next: "implementer", head: "a".repeat(40), run: started.run }));
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  assert.deepEqual(readQueue(dir).filter((q) => q.job.role === "implementer"), []);
  assert.deepEqual(implementers.listBindings(filesState(dir)), []);
});

test("broker pass: requests are answered from local state with no GitHub call, and a tick brokers before its snapshot (design 7.3)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const run = (await tick(engine)).started[0].run;
  const bash = (id, command) => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command } });
  mem.ask(run, bash("p1", "gh pr merge 12 --squash"));
  mem.ask(run, bash("p2", "npm pack left-pad version"));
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
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: dir, XDG_STATE_HOME: dir, HOME: "/nonexistent" }, now: engine.now });
  const run = (await tick(engine)).started[0].run;
  const eng = { ...engine, store };
  const bash = (id, command) => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command } });
  mem.ask(run, bash("p1", "npm pack react version"));
  await brokerPass(eng);
  assert.equal(mem.sent.filter((s) => s.permission).length, 0, "pending without the entry");
  store.addRuntime({ kind: "unattended-allow", run, until: new Date(Date.parse("2026-12-06T11:00:00Z")).toISOString(), reason: "overnight", by: "alice" });
  mem.ask(run, bash("p2", "git push origin main"));
  mem.ask(run, bash("p3", "npm pack left-pad version"));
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
  // fullAccess is a bypass mode too (the tick's own list once missed it), and so is muse's allowAll.
  for (const mode of ["fullAccess", "allowAll"]) {
    mem.byRun(run).modeId = mode;
    await brokerPass(eng);
    assert.equal(runs.readRun(dir, run).bypass, mode);
  }
});

test("measured asking: waitMs on every resolution, a notification at askTimeout, a second reminder at askTimeoutFatal that keeps the run alive, asks per merged PR (design 7.6)", async (t) => {
  const { askTimeouts, askStats } = await import("../workflow/lib/engine/asktimeout.mjs");
  const notified = [];
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const eng = { ...engine, config: { ...config, notify: ["notify-send", "{title}", "{message}"], permissions: { askTimeout: "5m", askTimeoutFatal: "60m" } } };
  const run = (await tick(eng)).started[0].run;
  const bash = (id, command) => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command } });
  mem.ask(run, bash("p1", "npm pack left-pad version"));
  await brokerPass(eng);
  assert.deepEqual(await askTimeouts(eng), { notified: [], escalated: [] });
  advance(6 * 60_000);
  const soft = await askTimeouts(eng);
  assert.deepEqual(soft.notified.map((n) => [n.request, n.waitMs]), [["p1", 6 * 60_000]]);
  assert.deepEqual((await askTimeouts(eng)).notified, [], "notified once");
  assert.ok(readEvents(dir, { kind: "permission.notify" }).length === 1);
  // The maintainer answers in Paseo: the resolution carries how long the request waited.
  mem.answer(run, "p1");
  await brokerPass(eng);
  assert.deepEqual(readEvents(dir, { kind: "permission.resolved" }).map((e) => [e.resolution, e.waitMs]), [["paseo", 6 * 60_000]]);
  // A request nobody answers for an hour reminds the maintainer once more; the run keeps waiting, its agent untouched.
  mem.ask(run, bash("p2", "npm pack react version"));
  await brokerPass(eng);
  advance(61 * 60_000);
  const hard = await askTimeouts(eng);
  assert.equal(hard.escalated.length, 1);
  assert.notEqual(runs.readRun(dir, run).state, "lost");
  assert.equal((await askTimeouts(eng)).escalated.length, 0, "escalated once");
  const rows = askStats(dir);
  assert.equal(rows[0].asks, 2);
  assert.equal(rows[0].waitTotalMs, 6 * 60_000 + 61 * 60_000);
  void notified;
});

// One ask in autopilot; `prepare(dir)` sets up the supervisor state. Returns the events and the push keys after askTimeout.
async function autopilotAsk(t, prepare) {
  const { askTimeouts } = await import("../workflow/lib/engine/asktimeout.mjs");
  const { setMode, bindAuthorizedAgent } = await import("../workflow/lib/supervisor-mode.mjs");
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  // A command that cannot start: the push is best effort, and the notify state records which pushes were tried.
  const eng = { ...engine, config: { ...config, notify: ["apm-test-no-such-notify", "{title}", "{message}"], permissions: { askTimeout: "5m", askTimeoutFatal: "60m" } } };
  setMode(dir, "autopilot", { authorize: true });
  const run = (await tick(eng)).started[0].run;
  // Bound after the tick: the tick finds no supervisor agent in the memory backend and would clear the binding.
  bindAuthorizedAgent(dir, "supervisor-1");
  prepare(dir);
  mem.ask(run, { id: "p1", provider: "claude", name: "Bash", kind: "tool", input: { command: "npm pack left-pad version" } });
  await brokerPass(eng);
  advance(6 * 60_000);
  const soft = await askTimeouts(eng);
  const pushes = () => Object.keys(stateOf(dir).doc("notify").get(null)?.sent ?? {});
  return { dir, soft, pushes, fatal: async () => { advance(55 * 60_000); return askTimeouts(eng); } };
}

test("measured asking in autopilot: no soft push at askTimeout, the askTimeoutFatal reminder still pushes", async (t) => {
  const { dir, soft, pushes, fatal } = await autopilotAsk(t, () => {});
  assert.equal(soft.notified.length, 1, "the ask is still marked notified");
  assert.deepEqual(readEvents(dir, { kind: "permission.notify" }).map((e) => [e.pushed, e.reason]), [[false, "autopilot"]]);
  assert.deepEqual(pushes().filter((k) => k.includes("is waiting")), [], "no push was tried");
  assert.equal((await fatal()).escalated.length, 1);
  assert.equal(pushes().filter((k) => k.includes("is still waiting")).length, 1, "the fatal reminder pushed");
});

test("measured asking in autopilot: the soft push stays while the supervisor is quiet", async (t) => {
  const { dir, soft, pushes } = await autopilotAsk(t, (d) => stateOf(d).doc("supervisor").set({ quiet: { since: Date.now(), until: null, reason: "quota" } }));
  assert.equal(soft.notified.length, 1);
  assert.deepEqual(readEvents(dir, { kind: "permission.notify" }).map((e) => e.pushed), [undefined]);
  assert.equal(pushes().filter((k) => k.includes("is waiting")).length, 1, "the soft push went out");
});

test("idle report grace allows a late report without asking again", async (t) => {
  const { mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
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

test("tick: the merge queue record is written on every path (normal, rate limited, paused) and never on a dry run (#409)", async (t) => {
  const H = "a".repeat(40);
  const pr = { ...bare(30, 12), headRefOid: H, labels: [{ name: "PendingReview" }], reviewItems: [{ login: "alice", approved: true, changes: false, commit: H, at: "2026-12-06T09:00:00Z", bot: false }] };
  const file = (dir) => path.join(dir, "merge-queue.json");
  const read = (dir) => JSON.parse(fs.readFileSync(file(dir), "utf8"));
  // Normal pass: the PR waits for its verdict/checks; its entry is there with the snapshot's date.
  const a = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [pr] });
  await tick(a.engine);
  assert.deepEqual([...read(a.dir).prs, ...read(a.dir).holds].map((e) => [e.pr, e.approvedBy]), [[30, "alice"]]);
  assert.equal(read(a.dir).snapshotAt, a.snapshot.at);
  // Rate limited: the merge step is skipped, the record is still written from the snapshot on disk, and says why.
  const b = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [pr] });
  b.engine.github = { refresh: () => { throw new Error("API rate limit exceeded"); } };
  await tick(b.engine);
  assert.match(read(b.dir).paused, /^GitHub rate limited until /);
  assert.equal(read(b.dir).prs.length + read(b.dir).holds.length, 1);
  // A dry run writes nothing.
  const c = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [pr] });
  c.engine.dryRun = true;
  await tick(c.engine);
  assert.equal(fs.existsSync(file(c.dir)), false);
  // No snapshot at all: an empty record with no snapshot date.
  const d = setup(t);
  fs.rmSync(path.join(d.dir, "snapshot.json"));
  d.engine.github = null;
  await tick(d.engine);
  assert.deepEqual([read(d.dir).prs, read(d.dir).snapshotAt], [[], null]);
});

test("tick: under a dispatch-wide pause the merge queue still records, and says why nothing merges (#409)", async (t) => {
  const H = "a".repeat(40);
  const pr = { ...bare(30, 12), headRefOid: H, labels: [{ name: "PendingReview" }], reviewItems: [{ login: "alice", approved: true, changes: false, commit: H, at: "2026-12-06T09:00:00Z", bot: false }], statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }] };
  const { dir, engine } = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [pr] });
  attachStore(t, engine);
  pauseCmd(engine.store, { by: "alice", reason: "freeze", now: true });
  await tick(engine);
  const q = JSON.parse(fs.readFileSync(path.join(dir, "merge-queue.json"), "utf8"));
  assert.ok(q.paused);
  assert.deepEqual(q.prs.map((e) => [e.pr, e.stage, e.needsYou]), [[30, "held", false]]);
});

test("tick: a CONFLICTING PR gets one sync-main per (PR head, default-branch head); a turn, a stall, a draft or a state other than CONFLICTING gets none (#478)", (t) => {
  const prOf = (extra = {}) => ({ ...bare(30, 12), mergeable: "CONFLICTING", ...extra });
  const { dir, engine } = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [prOf()] });
  implementers.bindAgent(filesState(dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  const snapOf = (prs, oid = "b".repeat(40)) => ({ v: 1, repo: "acme/widgets", at: new Date(engine.now()).toISOString(), defaultBranch: "main", defaultBranchOid: oid, issues: [], prs });
  const inbox = () => implementers.readBinding(filesState(dir), 12).inbox.filter((e) => e.kind === "sync-main");
  assert.deepEqual(conflictEvents(engine, snapOf([prOf()])).map((e) => e.pr), [30]);
  assert.equal(inbox().length, 1);
  assert.equal(inbox()[0].head, "f".repeat(40));
  // The shared sync-main text, the same builder as the refused merge's.
  assert.equal(inbox()[0].text, implementers.syncMainText(`PR #30 conflicts with main at head ${"f".repeat(12)}, so GitHub runs no CI on it.`, "main"));
  for (const words of [/Never rebase or force-push/, /git show --remerge-diff/, /local test record name that head/, /Verification artifacts/]) assert.match(inbox()[0].text, words);
  assert.deepEqual(conflictEvents(engine, snapOf([prOf()])), [], "the same heads send nothing more");
  assert.equal(inbox().length, 1);
  assert.equal(conflictEvents(engine, snapOf([prOf()], "c".repeat(40))).length, 1, "a new default-branch head is a new event");
  assert.equal(inbox().length, 2);
  // Nothing for MERGEABLE, UNKNOWN or a draft.
  for (const extra of [{ mergeable: "MERGEABLE" }, { mergeable: "UNKNOWN" }, { isDraft: true }]) assert.deepEqual(conflictEvents(engine, snapOf([prOf(extra)], "d".repeat(40))), []);
  // A snapshot older than the end of the last turn (the implementer may have synced since) sends nothing; neither does a head whose refused merge already sent its sync-main.
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, history: [...b.history, { at: new Date(engine.now() + 60_000).toISOString(), what: "turn.end", outcome: "awaiting-approval" }] }));
  assert.deepEqual(conflictEvents(engine, snapOf([prOf()], "9".repeat(40))), [], "stale snapshot");
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, history: [], seen: [...b.seen, `sync-main:${"f".repeat(40)}`] }));
  assert.deepEqual(conflictEvents(engine, snapOf([prOf()], "9".repeat(40))), [], "refused merge's key seen");
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, seen: [] }));
  // Nothing while the implementer is in a turn or stalled.
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, turn: { kind: "ci-fix", events: [] } }));
  assert.deepEqual(conflictEvents(engine, snapOf([prOf()], "e".repeat(40))), []);
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, turn: null, stall: { reason: "x", at: new Date(engine.now()).toISOString() } }));
  assert.deepEqual(conflictEvents(engine, snapOf([prOf()], "e".repeat(40))), []);
});

test("tick: a conflict's sync-main is held while the reviewers are out and joins the review-fix turn (#586)", async (t) => {
  const prOf = () => ({ ...bare(30, 12), mergeable: "CONFLICTING" });
  const { dir, engine } = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [prOf()] });
  implementers.bindAgent(filesState(dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  const snap = { v: 1, repo: "acme/widgets", at: new Date(engine.now()).toISOString(), defaultBranch: "main", defaultBranchOid: "b".repeat(40), issues: [issue(12, ["PendingReview"])], prs: [prOf()] };
  // A reviewer slot's run: `runState` for a `running` slot (default running, a started run).
  const writeReview = (statuses, sent = false, runState = "running") => {
    fs.mkdirSync(path.join(dir, "reviews"), { recursive: true });
    fs.rmSync(path.join(dir, "runs"), { recursive: true, force: true });
    statuses.forEach((status, i) => { if (status === "running") runs.createRun(dir, { ...runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "reviewer", run: `rv${i}` }, engine.now()), state: runState }, engine.now()); });
    fs.writeFileSync(path.join(dir, "reviews", "pr-30.json"), JSON.stringify({ v: 1, pr: 30, issue: 12, h0: "f".repeat(40), at: new Date(engine.now()).toISOString(), planned: statuses.length, why: "x", sent, released: null, slots: statuses.map((status, i) => ({ i, focus: "f", paths: [], status, attempts: 0, providers: [], run: status === "running" ? `rv${i}` : null, findings: status === "returned" ? [{ file: "a.mjs", scenario: "s", suggestion: "x" }] : [], summary: null, by: null })) }));
  };
  const kinds = () => implementers.readBinding(filesState(dir), 12).inbox.map((e) => e.kind);
  // AC-1: every open slot running, or none open and the findings not sent: held.
  writeReview(["running"]);
  assert.deepEqual(conflictEvents(engine, snap), []);
  writeReview(["returned", "running"]);
  assert.deepEqual(conflictEvents(engine, snap), []);
  assert.deepEqual(kinds(), []);
  // AC-2: a slot pending, queued, missing or waiting, or no review record, does not hold it.
  for (const status of ["pending", "queued", "missing", "waiting"]) {
    writeReview(["running", status]);
    const out = conflictEvents(engine, { ...snap, defaultBranchOid: status.padEnd(40, "0") });
    assert.equal(out.length, 1, `${status} slot: the sync goes`);
  }
  // A `running` slot whose run is still queued, starting or suspended (held by startHold on this conflict) is not out: the sync goes.
  for (const runState of ["queued", "starting", "suspended"]) {
    writeReview(["running"], false, runState);
    assert.equal(conflictEvents(engine, { ...snap, defaultBranchOid: runState.padEnd(40, "1") }).length, 1, `${runState} reviewer run: the sync goes`);
  }
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, inbox: [], seen: [] }));
  fs.rmSync(path.join(dir, "reviews"), { recursive: true, force: true });
  assert.equal(conflictEvents(engine, snap).length, 1, "no review record");
  // AC-3: the tick sends the findings first, then the conflict step: one inbox with both events.
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, inbox: [], seen: [] }));
  writeReview(["returned"]);
  const { reviewStep } = await import("../workflow/lib/engine/reviews.mjs");
  const sent = await reviewStep(engine, snap, []);
  assert.deepEqual(sent.sent, [30]);
  assert.equal(conflictEvents(engine, snap).length, 1);
  assert.deepEqual(kinds().sort(), ["review-fix", "sync-main"]);
});

test("tick: the daily prune runs once per UTC day; a failing prune is recorded, retried next tick, and the tick goes on", async (t) => {
  const { dir, engine } = setup(t, { issues: [issue(13, ["Ready"])] });
  const real = stateOf(dir);
  let fail = true;
  let calls = 0;
  engine.state = { ...real, prune: (o) => { calls += 1; if (fail) throw new Error("disk full"); return real.prune(o); } };
  const t1 = await tick(engine);
  assert.deepEqual(t1.errors.map((e) => e.step), ["retention"]);
  assert.equal(real.doc("retention").get(null), null, "a failed prune leaves the day unrecorded");
  fail = false;
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  assert.equal(real.doc("retention").get(null).day, new Date(engine.now()).toISOString().slice(0, 10));
  await tick(engine);
  assert.equal(calls, 2, "no third prune the same UTC day");
});

test("acquireLease refuses a second concurrent tick in the same process (same host and pid) (#734)", (t) => {
  const { dir, engine } = setup(t, { launcher: false });
  const now = engine.now();
  const first = acquireLease(dir, { now, host: "h1", pid: 111, alive: () => true });
  assert.equal(first.ok, true);
  const second = acquireLease(dir, { now: now + 1000, host: "h1", pid: 111, alive: () => true });
  assert.equal(second.ok, false, "same host and pid must not overlap while the lease is live");
});

test("tick: an active quiesce marker takes the lease, runs no step and frees the lease; an expired marker is ignored", async (t) => {
  const { dir, engine } = setup(t, { launcher: false });
  const now = engine.now();
  startQuiesce(dir, { reason: "hot-update", forMs: 60_000, now });
  const r = await tick(engine);
  assert.deepEqual([r.skipped, r.reason, r.errors], ["quiesced", "hot-update", []]);
  assert.equal(readHealth(dir), null, "no step ran: engine.json is not written");
  assert.equal(leaseFree(dir, now), true, "the lease is released");
  // Past `until` the marker is ignored and the tick runs.
  startQuiesce(dir, { reason: "hot-update", forMs: 60_000, now: now - 120_000 });
  const again = await tick(engine);
  assert.equal(again.skipped, undefined);
  assert.ok(readHealth(dir));
  endQuiesce(dir);
  assert.equal(quiesced(dir, now), null);
});

test("tick: the permission broker answers while the engine is quiesced, also in the tick itself", async (t) => {
  const { dir, engine } = setup(t, { launcher: false });
  startQuiesce(dir, { forMs: 60_000, now: engine.now() });
  const r = await brokerPass(engine);
  assert.equal(typeof r.runs, "number");
  const skipped = await tick(engine);
  assert.equal(skipped.skipped, "quiesced");
  assert.equal(typeof skipped.brokered.runs, "number", "a quiesced tick still brokers");
  const failing = await quiescedTick(dir, engine.now(), () => { throw new Error("no daemon"); });
  assert.deepEqual([failing.skipped, failing.brokered], ["quiesced", null]);
});

test("quiesce: the command marks every repository of the machine and starts the window after the wait", (t) => {
  const { dir } = setup(t, { launcher: false });
  const other = path.join(path.dirname(dir), `other-${path.basename(dir)}`);
  fs.mkdirSync(other, { recursive: true });
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.writeFileSync(path.join(other, "state.json"), `${JSON.stringify({ v: 5 })}\n`);
  assert.ok(engineStateDirs(dir).includes(other));
  const lease = acquireLease(other, { now: Date.now(), host: "h1", pid: 111, alive: () => true });
  assert.equal(lease.ok, true);
  const args = (list) => ({ flag: (n) => list.includes(n), option: (n, fb) => (list.includes(n) ? list[list.indexOf(n) + 1] : fb) });
  let first = null;
  const sleep = () => {
    first ??= quiesced(dir)?.at;
    assert.ok(quiesced(other), "the other repository is marked while we wait");
    releaseLease(other, lease.lease);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  };
  const r = quiesceCommand(dir, args(["--for", "15m", "--wait", "--reason", "hot-update"]), { sleep });
  assert.match(r.out, /quiesced until .*, 2 repositories\nno tick is running/);
  assert.ok(Date.parse(quiesced(dir).at) > Date.parse(first), "the marker was written again after the wait");
  assert.ok(quiesced(other));
  assert.match(quiesceCommand(dir, args(["--off"])).out, /removed/);
  assert.equal(quiesced(other), null);
});

test("quiesce: waitLeaseFree returns once the lease is free and false at the timeout", async (t) => {
  const { dir, engine } = setup(t, { launcher: false });
  let now = engine.now();
  const held = acquireLease(dir, { now, host: "h1", pid: 111, alive: () => true });
  assert.equal(held.ok, true);
  assert.equal(leaseFree(dir, now, { host: "h1", alive: () => false }), true, "a dead holder on this host frees the lease");
  assert.equal(leaseFree(dir, now, { host: "h2", alive: () => false }), false, "another host's holder is trusted until the lease expires");
  const clock = { now: () => now, sleep: (ms) => { now += ms; if (now >= engine.now() + 3_000) releaseLease(dir, held.lease); } };
  assert.equal(waitLeaseFree(dir, { timeoutMs: 10_000, pollMs: 1_000, ...clock }), true);
  now = engine.now();
  const held2 = acquireLease(dir, { now, host: "h1", pid: 111, alive: () => true });
  assert.equal(held2.ok, true);
  assert.equal(waitLeaseFree(dir, { timeoutMs: 3_000, pollMs: 1_000, now: () => now, sleep: (ms) => { now += ms; } }), false);
});

test("tick: an implementer whose design-review report was refused stalls with the refusal named", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.gh = { json: (...args) => (args[0] === "pr" && args[1] === "view" ? { isDraft: false } : null) };
  const run = (await tick(engine)).started[0].run;
  const refused = "```apm-report\n" + JSON.stringify({ v: 1, run, role: "implementer", issue: 12, pr: 30, status: "design-review", next: "maintainer", needs: null, summary: "d" }) + "\n```";
  for (let i = 0; i < 3; i++) {
    mem.finish(run, refused);
    advance(30_000);
    await tick(engine);
  }
  assert.equal(runs.readRun(dir, run).state, "no_report");
  const b = implementers.readBinding(filesState(dir), 12);
  assert.match(b.stall.reason, /no report from the implementer session after 2 re-asks/);
  assert.match(b.stall.reason, /its report was refused: PR #30 is Ready for review, so its design is accepted/);
});

test("tick: an implementer whose own apm-flow test still runs is not re-asked, and goes on running (#1984)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const run = (await tick(engine)).started[0].run;
  engine.hasActiveTest = () => true;
  mem.finish(run, "The full test runs in the background.");
  advance(60_000);
  await tick(engine);
  await tick(engine);
  const r = runs.readRun(dir, run);
  assert.equal(r.state, "running");
  assert.equal(r.delivery?.asks ?? 0, 0);
  assert.deepEqual(mem.sent, []);
  // The test ends: the agent's idle turn is collected as before, with a re-ask.
  engine.hasActiveTest = () => false;
  advance(60_000);
  await tick(engine);
  advance(60_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).delivery.asks, 1);
});

test("tick: a run that ends with commits on no remote resumes once, before a stall card opens (#1984)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.readLeftovers = () => ({ files: ["a.mjs"], commits: ["abc1234 work"] });
  const run = (await tick(engine)).started[0].run;
  for (let i = 1; i <= 2; i++) {
    mem.finish(run, "No block here.");
    advance(30_000);
    await tick(engine);
  }
  mem.finish(run, "Still nothing.");
  advance(30_000);
  await tick(engine);
  const r = runs.readRun(dir, run);
  assert.equal(r.state, "no_report");
  assert.equal(r.routed.next, "retry");
  const b = implementers.readBinding(filesState(dir), 12);
  assert.equal(b.stall, null, "no stall");
  assert.equal(b.counts.unpushedResumes, 1);
  assert.ok(b.history.some((h) => h.what === "turn.auto-resume" && h.run === run));
  // The event waits in the inbox or, once the same tick sends it, is the events of the new turn.
  assert.match([...b.inbox, ...(b.turn?.events ?? [])].find((e) => e.key === `auto-resume:${run}`).text, /abc1234 work/);
  assert.deepEqual(stalledDecisions(dir), []);
  assert.ok(readEvents(dir).some((e) => e.kind === "implementer.auto-resume" && e.run === run));
});

test("autoResumeUnpushed: once only, and never without commits on no remote (#1984)", async (t) => {
  const { dir } = setup(t, { issues: [issue(12, ["Ready"])] });
  const state = filesState(dir);
  const run = { run: "r1", ref: { issue: 12, pr: null } };
  implementers.editBinding(state, 12, (b) => b, 1);
  assert.equal(implementers.autoResumeUnpushed(state, 12, run, { files: [], commits: [] }, 2), false);
  assert.equal(implementers.autoResumeUnpushed(state, 12, run, { error: "git failed" }, 2), false);
  assert.equal(implementers.autoResumeUnpushed(state, 12, run, { files: [], commits: ["a b"] }, 3), true);
  assert.equal(implementers.autoResumeUnpushed(state, 12, { ...run, run: "r2" }, { files: [], commits: ["a b"] }, 4), false);
  assert.equal(implementers.readBinding(state, 12).inbox.length, 1);
  // A turn that settles without a failure gives the budget back.
  implementers.beginTurn(state, 12, { run: "r3", kind: "implement" }, 5);
  implementers.endTurn(state, 12, "r3", "awaiting-approval", 6);
  assert.equal(implementers.readBinding(state, 12).counts.unpushedResumes, 0);
});

// A handover that missed its PR leaves the PR Working while the issue is DesignReview or PendingReview.
const handoverPr = (number, issueNo, { draft, marker, labels = ["Working"] }) => ({
  ...bare(number, issueNo), isDraft: draft, labels: labels.map((name) => ({ name })),
  comments: marker ? [{ body: `<!-- apm:report -->\n<!-- apm:${marker} -->\nHandover.`, at: "2026-12-06T09:00:00Z", login: "apm-bot[bot]", bot: true }] : [],
});
const syncGh = (live = []) => {
  const moves = [];
  const opts = [];
  return { moves, opts, gh: { json: () => ({ labels: live.map((name) => ({ name })) }), setState: (n, _states, to, o) => { moves.push([n, to]); opts.push(o); } } };
};

test("tick: a Working PR takes the DesignReview or PendingReview label of its issue when its draft state and phase marker match (#2131)", async (t) => {
  const { engine } = setup(t, {
    issues: [issue(12, ["DesignReview"]), issue(13, ["PendingReview"])],
    prs: [handoverPr(30, 12, { draft: true, marker: "design-review" }), handoverPr(31, 13, { draft: false, marker: "awaiting-approval" })],
  });
  const { moves, gh } = syncGh();
  engine.gh = gh;
  const res = await tick(engine);
  assert.deepEqual(moves.sort((a, b) => a[0] - b[0]), [[30, "DesignReview"], [31, "PendingReview"]]);
  assert.deepEqual(res.handoverSync.map((m) => m.pr).sort(), [30, 31]);
  assert.deepEqual(readStalls(engine.state), []);
});

test("tick: a PR with no state label takes the label of its issue, or records a drift stall that says so (#2859)", async (t) => {
  const { engine } = setup(t, {
    issues: [issue(12, ["DesignReview"]), issue(13, ["PendingReview"]), issue(14, ["PendingReview"]), issue(15, ["PendingReview"]), issue(16, ["PendingReview"])],
    prs: [
      handoverPr(30, 12, { draft: true, marker: "design-review", labels: [] }),
      handoverPr(31, 13, { draft: false, marker: "awaiting-approval", labels: [] }),
      handoverPr(32, 14, { draft: false, marker: null, labels: [] }), // no phase marker
      handoverPr(33, 15, { draft: false, marker: "awaiting-approval", labels: ["Manual"] }),
      handoverPr(34, 16, { draft: false, marker: "awaiting-approval", labels: ["Blocked"] }),
    ],
  });
  const { moves, gh } = syncGh();
  engine.gh = gh;
  await tick(engine);
  assert.deepEqual(moves.sort((a, b) => a[0] - b[0]), [[30, "DesignReview"], [31, "PendingReview"]]);
  const stalls = readStalls(engine.state).filter((s) => s.kind === "handover-pr-drift");
  assert.deepEqual(stalls.map((s) => [s.issue, s.pr]), [[14, 32]]);
  assert.match(stalls[0].reason, /PR #32 has no state label/);
});

test("tick: an unlabeled PR is no accepted design, and one that got Manual or a state label since the snapshot stays as it is (#2859)", async (t) => {
  // Ready for review, marker design-review, no label: a drift, not an accepted design.
  const drift = setup(t, { issues: [issue(12, ["DesignReview"])], prs: [handoverPr(30, 12, { draft: false, marker: "design-review", labels: [] })] });
  const first = syncGh();
  drift.engine.gh = first.gh;
  await tick(drift.engine);
  assert.deepEqual(first.moves, []);
  assert.match(readStalls(drift.engine.state).find((s) => s.kind === "handover-pr-drift").reason, /has no state label/);
  // The snapshot shows no label, but GitHub has Manual or Blocked now: no write.
  for (const live of [["Manual"], ["Blocked"]]) {
    const { engine } = setup(t, { issues: [issue(13, ["PendingReview"])], prs: [handoverPr(31, 13, { draft: false, marker: "awaiting-approval", labels: [] })] });
    const { moves, gh } = syncGh(live);
    engine.gh = gh;
    await tick(engine);
    assert.deepEqual(moves, [], live.join());
  }
  // With no change, setState gets the labels that were read.
  const { engine } = setup(t, { issues: [issue(13, ["PendingReview"])], prs: [handoverPr(31, 13, { draft: false, marker: "awaiting-approval", labels: [] })] });
  const { moves, opts, gh } = syncGh(["bug"]);
  engine.gh = gh;
  await tick(engine);
  assert.deepEqual(moves, [[31, "PendingReview"]]);
  assert.deepEqual(opts[0], { have: ["bug"] });
});

test("publisher: workPending is true for feedback in the binding inbox, and false for an open turn alone (#2859)", (t) => {
  const { engine } = setup(t, { issues: [issue(12, ["Working"])], prs: [] });
  assert.equal(workPending(engine, 12, 30), false);
  implementers.editBinding(engine.state, 12, (b) => ({ ...b, turn: { run: "r1", kind: "implement" } }), 1);
  assert.equal(workPending(engine, 12, 30), false, "the handover's own turn does not count");
  implementers.editBinding(engine.state, 12, (b) => ({ ...b, inbox: [{ kind: "comment", id: "c1" }] }), 2);
  assert.equal(workPending(engine, 12, 30), true);
  assert.equal(workPending(engine, 13, 31), false, "another issue is not affected");
});

test("publisher: workPending is true for a queued job of the issue or of its PR, and false for another issue (#2859)", (t) => {
  const { engine } = setup(t, { issues: [issue(12, ["Working"])], prs: [] });
  stateOf(engine.dir).queue.set({ v: 1, jobs: [{ key: "k", job: { role: "implementer", issue: 12, pr: null }, at: new Date(0).toISOString(), reasons: [] }, { key: "p", job: { role: "reviewer", issue: null, pr: 40 }, at: new Date(0).toISOString(), reasons: [] }] });
  assert.equal(workPending(engine, 12, 30), true, "a job of the issue");
  assert.equal(workPending(engine, 99, 40), true, "a job of the PR");
  assert.equal(workPending(engine, 13, 31), false, "a job of another issue and PR");
});

test("tick: an issue that still carries the old PendingDesign label syncs its Working PR like DesignReview (#2860)", async (t) => {
  const { engine } = setup(t, {
    issues: [issue(12, ["PendingDesign"])],
    prs: [handoverPr(30, 12, { draft: true, marker: "design-review" })],
  });
  const { moves, gh } = syncGh();
  engine.gh = gh;
  await tick(engine);
  assert.deepEqual(moves, [[30, "DesignReview"]]);
});

test("tick: an old state label on a live item shows one migration warning in health, with a current config (#2860)", async (t) => {
  const { engine } = setup(t, { issues: [issue(12, ["PendingDesign"])], prs: [] });
  const res = await tick(engine);
  assert.equal(res.health.configWarnings.filter((w) => /PendingDesign -> DesignReview.*apm-flow migrate/.test(w)).length, 1);
});

test("tick: a Working PR that cannot take its issue's label records a handover-pr-drift stall, which clears when the drift ends (#2131)", async (t) => {
  const { engine, snapshot } = setup(t, {
    issues: [issue(12, ["DesignReview"]), issue(14, ["PendingReview"]), issue(15, ["PendingReview"])],
    prs: [
      handoverPr(30, 12, { draft: true, marker: "awaiting-approval" }), // a draft, but the wrong phase marker
      handoverPr(32, 14, { draft: false, marker: null }), // no phase marker
      handoverPr(33, 15, { draft: false, marker: "awaiting-approval", labels: ["PendingReview"] }), // already labeled
    ],
  });
  const { moves, gh } = syncGh();
  engine.gh = gh;
  await tick(engine);
  assert.deepEqual(moves, []);
  const stalls = readStalls(engine.state).filter((s) => s.kind === "handover-pr-drift");
  assert.deepEqual(stalls.map((s) => [s.issue, s.pr]).sort(), [[12, 30], [14, 32]]);
  assert.match(stalls.find((s) => s.issue === 14).reason, /newest phase marker is missing/);
  // The maintainer labels PR 32 by hand: its stall is cleared on the next tick.
  snapshot.prs[1] = handoverPr(32, 14, { draft: false, marker: null, labels: ["PendingReview"] });
  engine.github = { refresh: () => ({ ...snapshot, at: new Date(engine.now()).toISOString() }) };
  await tick(engine);
  assert.deepEqual(readStalls(engine.state).filter((s) => s.kind === "handover-pr-drift").map((s) => s.issue), [12]);
});

test("tick: an accepted design is no drift, and a drift stall recorded before it clears (#2793)", async (t) => {
  const { engine, snapshot } = setup(t, {
    issues: [issue(12, ["DesignReview"])],
    prs: [handoverPr(30, 12, { draft: true, marker: "awaiting-approval" })],
  });
  const { moves, gh } = syncGh();
  engine.gh = gh;
  await tick(engine);
  assert.deepEqual(readStalls(engine.state).filter((s) => s.kind === "handover-pr-drift").map((s) => s.issue), [12]);
  // The maintainer accepts the design: the PR is Ready for review, still Working, newest marker apm:design-review.
  snapshot.prs[0] = handoverPr(30, 12, { draft: false, marker: "design-review" });
  engine.github = { refresh: () => ({ ...snapshot, at: new Date(engine.now()).toISOString() }) };
  await tick(engine);
  assert.deepEqual(moves, []);
  assert.deepEqual(readStalls(engine.state).filter((s) => s.kind === "handover-pr-drift"), []);
});

test("tick: a drift that stays records its stall once, with one stall event (#2131)", async (t) => {
  const { engine } = setup(t, {
    issues: [issue(14, ["PendingReview"])],
    prs: [handoverPr(32, 14, { draft: false, marker: null })],
  });
  const { gh } = syncGh();
  engine.gh = gh;
  await tick(engine);
  const first = readStalls(engine.state).find((s) => s.kind === "handover-pr-drift");
  const events = () => readEvents(engine.dir).filter((e) => e.kind === "stall" && e.key === "handover-pr-drift:14").length;
  assert.equal(events(), 1);
  await tick(engine);
  await tick(engine);
  assert.equal(events(), 1, "later ticks add no stall event");
  assert.equal(readStalls(engine.state).find((s) => s.kind === "handover-pr-drift").at, first.at, "the stall keeps its first time");
});

test("handover PR check: a Manual issue, and one with live work, are left alone (#2131)", async (t) => {
  const { engine, snapshot } = setup(t, {
    issues: [issue(12, ["DesignReview", "Manual"]), issue(13, ["PendingReview"])],
    prs: [handoverPr(30, 12, { draft: true, marker: "design-review" }), handoverPr(31, 13, { draft: false, marker: "awaiting-approval" })],
  });
  const { moves, gh } = syncGh();
  engine.gh = gh;
  runs.createRun(engine.state, { ...runs.newRun({ run: "live", role: "implementer", issue: 13, pr: 31 }), state: "reported" });
  assert.deepEqual(syncHandoverPrs(engine, snapshot), []);
  assert.deepEqual(moves, []);
});

test("tick: a design-review handover with no open PR stalls the implementer with the reason (#2131)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.publisher = async () => ({ published: true, target: 12, comment: "posted", missingPr: true, stateError: "no open PR found for #12" });
  const run = (await tick(engine)).started[0].run;
  mem.finish(run, report({ run, role: "implementer", issue: 12, pr: null, status: "design-review", next: "maintainer" }));
  advance(30_000);
  await tick(engine);
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).routed.next, "stall");
  assert.match(implementers.readBinding(filesState(dir), 12).stall.reason, /design-review handover of run .* has no open PR: no open PR found for #12/);
  assert.ok(readStalls(engine.state).some((s) => s.issue === 12 && s.kind === "implementer"));
});
