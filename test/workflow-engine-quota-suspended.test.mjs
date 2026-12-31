// Engine ticks under provider quota: suspended runs that give way, lost or recreated runs, Hand off, and re-suspension (workflow/lib/engine/recovery.mjs, docs/architecture-v2/09 section 9.8).
import assert from "node:assert/strict";
import test from "node:test";
import { handOffRun, handoffTargets } from "../workflow/lib/engine/control.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { setMode } from "../workflow/lib/supervisor-mode.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { doctorRetryJob } from "../workflow/lib/engine/recovery.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import { readStalls } from "../workflow/lib/engine/stalls.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { enqueueJobs } from "../workflow/lib/engine/queue.mjs";
import { reportSchema } from "../workflow/lib/report.mjs";
import { createLauncher, rolePrompt } from "../workflow/lib/engine/launcher.mjs";
import { droppedImplementer, LONG, suspendedVerifier, toClaude } from "./engine-quota-helper.mjs";
import { attachStore, bare, issue, report, setup, stalledDecisions } from "./engine-tick-helper.mjs";


test("a suspended implementer on a provider the profile dropped gives way while its quota is exhausted: its turn goes back to the inbox and the handoff card opens", async (t) => {
  const { dir, mem, engine, advance, run } = await droppedImplementer(t);
  advance(61_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.resumed.map((r) => [r.run, r.to]), [[run, "cancelled"]]);
  assert.equal(runs.readRun(dir, run).state, "cancelled");
  const b = implementers.readBinding(filesState(dir), 12);
  assert.equal(b.turn, null);
  assert.equal(b.counts.recoveries, 0, "no session was lost: the recoveries budget is untouched");
  assert.equal(b.provider, "agy:gemini", "still pinned to its provider");
  assert.deepEqual(stalledDecisions(dir).map(([k]) => k), ["implementer-handoff"]);
  assert.match(decisions.openDecisions(dir)[0].question, /pinned provider agy:gemini is not in the active profile/);
  const implementerAgents = () => [...mem.agents.values()].filter((x) => /^#\d+\/impl/.test(x.spec?.title ?? "")).length;
  assert.equal(implementerAgents(), 1);

  // Switching back lifts the stall: the same agent session takes the turn once its quota returns.
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini", "claude"], roles: {} } };
  advance(5 * 3600_000);
  const started = [];
  for (let n = 0; n < 3; n++) started.push(...(await tick(engine)).started);
  const after = implementers.readBinding(filesState(dir), 12);
  assert.equal(after.stall, null, "the pin stall lifted itself");
  assert.equal(after.counts.recoveries, 0);
  assert.ok(started.some((x) => x.job.role === "implementer"), "the turn started again");
  assert.equal(implementerAgents(), 1, "the same agent session, no replacement");
  assert.deepEqual(decisions.openDecisions(dir), []);
});

test("a drain entry present before the tick keeps a suspended implementer waiting for its quota instead of giving way", async (t) => {
  const { dir, engine, advance, run, useStore } = await droppedImplementer(t);
  useStore().addRuntime({ kind: "drain", provider: "agy", reason: "finish", by: "alice" });
  advance(61_000);
  assert.deepEqual((await tick(engine)).resumed, []);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  // No give-way or stall card. The reset is 5 hours away, so the quota-handoff card offers the maintainer a move.
  assert.deepEqual(decisions.openDecisions(dir).map((d) => d.kind), ["quota-handoff"]);
  advance(5 * 3600_000);
  assert.deepEqual((await tick(engine)).resumed, [{ run, to: "running" }]);
});

test("no suspended run gives way while a dispatch-wide pause is in force or the runtime entries are unreadable", async (t) => {
  const { dir, engine, advance, run, useStore } = await droppedImplementer(t);
  const store = useStore();
  store.addRuntime({ kind: "pause", reason: "maintenance", by: "alice", until: new Date(engine.now() + 24 * 3600_000).toISOString() });
  advance(61_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended", "a dispatch-wide pause");
  engine.store = Object.assign(Object.create(store), { runtime: () => { throw new Error("corrupt"); } });
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended", "unreadable entries hide drain entries");
});

test("a suspended run whose resume message may have been delivered gives way only when the backend confirms it was not", async (t) => {
  const { dir, engine, advance, run } = await droppedImplementer(t);
  runs.updateRun(dir, run, (r) => ({ suspension: { ...r.suspension, intent: { id: "msg-1", at: new Date(engine.now()).toISOString() } } }), engine.now());
  advance(61_000);
  const backend = engine.backends.memory;
  backend.hasMessage = async () => undefined;
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended", "an unknown answer waits");
  backend.hasMessage = async () => false;
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "cancelled", "confirmed not delivered");
});

test("a quota-suspended implementer whose agent is gone hands its turn back and stalls; the maintainer's retry forks the conversation into a replacement", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  mem.finish(run, "Halfway through editing parser.mjs", new Date(engine.now()).toISOString());
  mem.fail(run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  mem.byRun(run).archived = true;

  advance(61_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "cancelled");
  const [d] = decisions.openDecisions(dir);
  assert.ok(d, "no replacement by itself: the maintainer decides");
  assert.match(d.question, /cannot take the next turn/);
  decisions.decide(dir, d.id, "retry", { by: "alice" });
  advance(30_000);
  const t2 = await tick(engine);
  const next = runs.readRun(dir, t2.started.find((x) => x.job.role === "implementer").run);
  assert.equal(next.provider, "agy:gemini");
  const agent = mem.byRun(next.run);
  assert.equal(agent.spec.attachments.length, 1, "the fork-context attachment rides along");
  assert.match(agent.spec.attachments[0].text, /Halfway through editing parser\.mjs/);
  assert.equal(implementers.readBinding(filesState(dir), 12).agent.agentId, agent.handle.agentId);
});

test("a fork replacement after a kit version change is told to read the skill again; with the same kit it is not (#2479)", async (t) => {
  for (const [kitAfter, expectLine] of [["kit-2", true], ["kit-1", false]]) {
    const { dir, mem, engine, advance, snapshot } = setup(t, { issues: [issue(12, ["Ready"])] });
    engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
    let kit = "kit-1";
    engine.launcher.build = (job, decision, run) => {
      const real = createLauncher(engine.config, dir, { backend: "memory", branchExists: () => false, snapshot: () => snapshot, checkout: () => "/tmp/c", kitVersion: kit }).build(job, decision, run);
      return { prompt: real.prompt, kitVersion: real.kitVersion, cwd: "/tmp/wt", title: "Fix it", worktreeKey: "issue-12" };
    };
    const run = (await tick(engine)).started[0].run;
    mem.finish(run, "Halfway through editing parser.mjs", new Date(engine.now()).toISOString());
    mem.fail(run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
    await tick(engine);
    mem.byRun(run).archived = true;
    advance(61_000);
    await tick(engine);
    const [d] = decisions.openDecisions(dir);
    decisions.decide(dir, d.id, "retry", { by: "alice" });
    kit = kitAfter;
    advance(30_000);
    const t2 = await tick(engine);
    const agent = mem.byRun(t2.started.find((x) => x.job.role === "implementer").run);
    assert.equal(agent.spec.attachments.length, 1, "the old conversation is forked in");
    const line = /The kit version changed from kit-1 to kit-2 since your last turn/;
    assert.equal(line.test(agent.spec.prompt), expectLine);
    assert.equal(implementers.readBinding(filesState(dir), 12).agent.kitVersion, kitAfter);
  }
});

test("a failed snapshot skips a suspended verifier for one tick instead of opening a maintainer decision", async (t) => {
  const { dir, mem, engine, advance, snapshot } = setup(t, { issues: [issue(12, ["Ready"])] });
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


test("a suspended verifier on a provider the profile dropped is lost, its agent archived, and a stalled card names the provider", async (t) => {
  const { dir, mem, engine, advance, verifier } = await suspendedVerifier(t, LONG);
  toClaude(engine);
  advance(61_000);
  await tick(engine);
  const lost = runs.readRun(dir, verifier);
  assert.equal(lost.state, "lost", "it gives way even though its quota is still exhausted");
  assert.equal(mem.byRun(verifier).archived, true);
  const open = decisions.openDecisions(dir).filter((d) => d.kind === "stalled");
  assert.equal(open.length, 1);
  assert.match(open[0].question, /provider agy is not in the active profile/);
  assert.equal(open[0].run, verifier, "the card is about this run");
});

test("a suspended verifier on a provider the profile dropped resumes on its own session when a drain entry names it, with no decision", async (t) => {
  const { dir, mem, engine, advance, verifier } = await suspendedVerifier(t);
  const agents = mem.agents.size;
  toClaude(engine);
  attachStore(t, engine);
  engine.store.addRuntime({ kind: "drain", provider: "agy", reason: "finish", by: "alice" });
  advance(61_000);
  const resumed = await tick(engine);
  assert.deepEqual(resumed.resumed, [{ run: verifier, to: "running" }]);
  assert.equal(mem.agents.size, agents, "no new agent");
  assert.deepEqual(decisions.openDecisions(dir), []);
});

const quotaRetryEvents = (dir) => filesState(dir).events.read().filter((e) => e.kind === "run.quota-retry");

test("a suspended verifier whose session is gone is lost and gets one fresh run, with no stalled card", async (t) => {
  const { dir, mem, engine, advance, verifier } = await suspendedVerifier(t);
  mem.byRun(verifier).archived = true;
  advance(61_000);
  const t2 = await tick(engine);
  const lost = runs.readRun(dir, verifier);
  assert.equal(lost.state, "lost");
  assert.equal(lost.lostCause, "quota-resume-gone");
  assert.equal(lost.routed.next, "retry");
  assert.deepEqual(stalledDecisions(dir), [], "no stalled card");
  const fresh = t2.started.filter((s) => s.job.role === "verifier");
  assert.equal(fresh.length, 1, "exactly one fresh verifier");
  assert.equal(runs.readRun(dir, fresh[0].run).startedBy.cause, `quota-retry:${verifier}`);
  const [ev] = quotaRetryEvents(dir);
  assert.equal(ev.run, verifier);
  assert.match(ev.reason, /The original agent is no longer available\./);
});

test("a fresh verifier that is lost at quota resume again stalls", async (t) => {
  const { dir, mem, engine, advance, verifier } = await suspendedVerifier(t);
  mem.byRun(verifier).archived = true;
  advance(61_000);
  const fresh = (await tick(engine)).started.find((s) => s.job.role === "verifier").run;
  mem.fail(fresh, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
  await tick(engine);
  assert.equal(runs.readRun(dir, fresh).state, "suspended");
  mem.byRun(fresh).archived = true;
  advance(61_000);
  const t3 = await tick(engine);
  assert.equal(runs.readRun(dir, fresh).state, "lost");
  assert.equal(runs.readRun(dir, fresh).routed.next, "stall");
  assert.deepEqual(stalledDecisions(dir), [["stalled", "pr-55", "retry,hold,drop"]]);
  assert.ok(!t3.started.some((s) => s.job.role === "verifier"), "no second fresh run");
  assert.equal(quotaRetryEvents(dir).length, 1);
});

test("a quota wait is never a stall, however long; the maintainer's Hand off replaces a verifier with a fresh run elsewhere", async (t) => {
  const { dir, engine, advance, verifier } = await suspendedVerifier(t, LONG);
  // The quota resets in 5 hours: 4 hours on (twice the old two-hour limit) it is still only a wait.
  advance(4 * 3600_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, verifier).state, "suspended");
  assert.deepEqual(readStalls(filesState(dir)), [], "hours of waiting are only a wait");
  assert.deepEqual(decisions.openDecisions(dir), []);
  await assert.rejects(handOffRun(engine, verifier, { by: "alice" }), (e) => e.code === "NO_TARGET", "no other provider in the profile");
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, providers: ["agy:gemini", "claude"] } };
  assert.deepEqual(handoffTargets(engine, runs.readRun(dir, verifier)).map((x) => [x.target, x.available]), [["claude", true]]);
  const res = await handOffRun(engine, verifier, { by: "alice" });
  assert.deepEqual([res.to, res.available], ["claude", true]);
  assert.equal(runs.readRun(dir, verifier).state, "cancelled");
  const t2 = await tick(engine);
  const next = t2.started.find((x) => x.job.role === "verifier");
  assert.ok(next, "a fresh verifier run");
  assert.equal(runs.readRun(dir, next.run).provider, "claude");
  await assert.rejects(handOffRun(engine, next.run, { by: "alice" }), (e) => e.code === "NOT_WAITING");
});

test("Hand off moves an implementer waiting for quota to the chosen provider; the next turn runs there", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini", "claude"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  mem.fail(run, LONG);
  await tick(engine);
  advance(4 * 3600_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  assert.deepEqual(decisions.openDecisions(dir).map((d) => [d.kind, d.run]), [["quota-handoff", run]], "after 2 hours with claude available: one card, the turn still waits in place");
  await assert.rejects(handOffRun(engine, run, { to: "codex", by: "alice" }), (e) => e.code === "NO_TARGET");
  await handOffRun(engine, run, { to: "claude", by: "alice" });
  assert.equal(runs.readRun(dir, run).state, "cancelled", "the waiting turn gives way");
  assert.equal(implementers.readBinding(filesState(dir), 12).provider, "claude");
  const t2 = await tick(engine);
  const next = t2.started.find((s) => s.job.role === "implementer");
  assert.ok(next, "the next turn goes to a session on the new provider");
  assert.equal(runs.readRun(dir, next.run).provider, "claude");
});

test("Hand off works through the CLI's stateless engine: a waiting implementer turn moves providers", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini", "claude"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  mem.fail(run, LONG);
  await tick(engine);
  advance(4 * 3600_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  // The handoff CLI builds { dir, config, store, now } with no state: the move must not read engine.state.
  const cli = { dir, config: engine.config, store: null, now: engine.now };
  await handOffRun(cli, run, { to: "claude", by: "alice" });
  assert.equal(runs.readRun(dir, run).state, "cancelled", "the waiting turn gives way");
  assert.equal(implementers.readBinding(filesState(dir), 12).provider, "claude");
  const t2 = await tick(engine);
  const next = t2.started.find((s) => s.job.role === "implementer");
  assert.ok(next, "the next turn goes to a session on the new provider");
  assert.equal(runs.readRun(dir, next.run).provider, "claude");
});

test("a lost verifier stalls at once with what it left behind; the supervisor may hold, a fresh run is the maintainer's", async (t) => {
  const { dir, mem, engine, snapshot, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  attachStore(t, engine);
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "awaiting-approval", next: "verify" }), new Date(engine.now()).toISOString());
  snapshot.prs.push(bare(55, 12));
  advance(30_000);
  await tick(engine);
  const v1 = runs.listRuns(dir, { role: "verifier" })[0].run;
  mem.remove(v1);
  advance(30_000);
  await tick(engine); // lost
  advance(30_000);
  const t2 = await tick(engine);
  assert.ok(!t2.started.some((s) => s.job.role === "verifier"), "no fresh run by itself");
  assert.equal(runs.readRun(dir, v1).routed.next, "stall");
  assert.deepEqual(stalledDecisions(dir), [["stalled", "pr-55", "retry,hold,drop"]]);
  const [d] = decisions.openDecisions(dir);
  assert.match(d.question, /^The verifier stopped: the verifier run \(attempt 1\) was lost .*; it ran \d+ s/);
  assert.throws(() => decisions.decide(dir, d.id, "retry", { by: "supervisor:1", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  setMode(dir, "autopilot");
  decisions.decide(dir, d.id, "hold", { by: "supervisor:1", fromAgent: true });
  advance(30_000);
  await tick(engine);
  assert.equal(decisions.readDecision(dir, d.id).answer.applied.what, "hold");
  assert.deepEqual(engine.store.runtime({ kind: "hold" }).map((h) => h.pr), [55]);
  assert.equal(readStalls(filesState(dir)).length, 1, "a hold keeps the stall recorded");
});

test("a suspended planner whose create was interrupted is recreated from its start intent, with no approval", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(13, ["Backlog"])] });
  const decision = { provider: "claude", model: "", thinking: null, permission: { mode: "plan" }, paseo: { provider: "claude", model: "", thinking: null } };
  const job = { role: "planner", issue: 13, phase: "plan" };
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 13, role: "planner", phase: "plan", provider: "claude", run: "susp-1" }, engine.now()), engine.now());
  runs.transition(dir, r.run, "starting", { startIntent: { job, decision } }, engine.now());
  runs.transition(dir, r.run, "suspended", { backend: { kind: "memory" }, suspension: { pool: "claude", failures: 1 } }, engine.now());
  advance(30_000);
  const resumed = await tick(engine);
  assert.equal(runs.readRun(dir, r.run).state, "running");
  assert.equal(mem.agents.size, 1);
  assert.deepEqual(resumed.resumed.filter((x) => x.run === r.run), [{ run: r.run, to: "running" }]);
  assert.deepEqual(decisions.openDecisions(dir), []);
});

test("a doctor-retry verifier lost at quota resume stalls: automatic retries never chain", async (t) => {
  const { dir, mem, engine, advance, verifier } = await suspendedVerifier(t);
  runs.updateRun(dir, verifier, { startedBy: { kind: "engine", cause: "doctor-retry:earlier" } }, engine.now());
  mem.byRun(verifier).archived = true;
  advance(61_000);
  const t2 = await tick(engine);
  assert.equal(runs.readRun(dir, verifier).state, "lost");
  assert.equal(runs.readRun(dir, verifier).routed.next, "stall");
  assert.ok(!t2.started.some((s) => s.job.role === "verifier"));
  assert.equal(stalledDecisions(dir).length, 1);
  assert.equal(quotaRetryEvents(dir).length, 0);
});

test("a quota-retry verifier that reports a doctor failure gets no doctor retry", () => {
  const engine = { offlineDoctorOk: () => true, skillsDrift: () => [] };
  const res = { summary: "apm-flow doctor failed" };
  const run = (cause) => ({ role: "verifier", ref: { issue: 12, pr: 55 }, attempt: 2, startedBy: { cause } });
  assert.equal(doctorRetryJob(engine, run("quota-retry:x"), res, [], []), null);
  assert.equal(doctorRetryJob(engine, run("doctor-retry:x"), res, [], []), null);
  assert.ok(doctorRetryJob(engine, run("r-1"), res, [], []), "a first doctor failure still retries");
});

test("a suspended planner whose session is gone is lost and gets one fresh planner, with no stalled card; lost again it stalls", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(13, ["Backlog"])] });
  const decision = { provider: "claude", model: "", thinking: null, permission: { mode: "plan" }, paseo: { provider: "claude", model: "", thinking: null } };
  const job = { role: "planner", issue: 13, phase: "plan" };
  const lose = (run) => {
    runs.transition(dir, run, "starting", { startIntent: { job, decision } }, engine.now());
    runs.transition(dir, run, "suspended", { backend: { kind: "memory", agentId: "gone" }, suspension: { pool: "claude", failures: 1 } }, engine.now());
  };
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 13, role: "planner", phase: "plan", provider: "claude", run: "susp-2" }, engine.now()), engine.now());
  lose(r.run);
  advance(30_000);
  const t2 = await tick(engine);
  assert.equal(runs.readRun(dir, r.run).state, "lost");
  assert.equal(runs.readRun(dir, r.run).lostCause, "quota-resume-gone");
  assert.deepEqual(stalledDecisions(dir), [], "no stalled card");
  const fresh = t2.started.filter((s) => s.job.role === "planner");
  assert.equal(fresh.length, 1, "exactly one fresh planner");
  assert.equal(runs.readRun(dir, fresh[0].run).startedBy.cause, `quota-retry:${r.run}`);
  assert.equal(quotaRetryEvents(dir).length, 1);
  // The fresh run is lost the same way: the stalled card opens, and no third run starts.
  mem.fail(fresh[0].run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
  await tick(engine);
  assert.equal(runs.readRun(dir, fresh[0].run).state, "suspended");
  mem.byRun(fresh[0].run).archived = true;
  advance(3 * 3600_000);
  const t3 = await tick(engine);
  assert.equal(runs.readRun(dir, fresh[0].run).state, "lost");
  assert.equal(runs.readRun(dir, fresh[0].run).routed?.next, "stall");
  assert.ok(!t3.started.some((s) => s.job.role === "planner"));
  assert.equal(stalledDecisions(dir).length, 1);
  assert.equal(quotaRetryEvents(dir).length, 1);
});

test("a suspended verifier that gives way to a dropped provider stalls at once, with no quota retry", async (t) => {
  const { dir, engine, advance, verifier } = await suspendedVerifier(t, LONG);
  toClaude(engine);
  advance(61_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, verifier).lostCause ?? null, null);
  assert.equal(quotaRetryEvents(dir).length, 0);
});

test("a quota-suspended implementer whose agent is gone still goes back to its inbox, with no quota retry", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const run = (await tick(engine)).started[0].run;
  mem.finish(run, "Halfway", new Date(engine.now()).toISOString());
  mem.fail(run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
  await tick(engine);
  mem.byRun(run).archived = true;
  advance(61_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "cancelled");
  assert.equal(runs.readRun(dir, run).lostCause ?? null, null);
  assert.equal(quotaRetryEvents(dir).length, 0);
});

test("a quota rejection while sending a reused continuation suspends and auto-resumes the same run", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])], prs: [bare(55, 12)] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const build = engine.launcher.build;
  // The real prompt of the job the engine builds, so the test sees which builds carry the report schema.
  engine.launcher.build = (...args) => ({ ...build(...args), prompt: rolePrompt(args[0], args[2].run, engine.config), worktreeKey: "issue-12" });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  const originalAgent = runs.readRun(dir, first).backend.agentId;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "design-review", next: "maintainer" }), new Date(engine.now()).toISOString());
  await tick(engine);
  // The agent still shows an old error from before the next turn.
  Object.assign(mem.byRun(first), { lastError: "old banner", lastFailure: { error: "old banner" } });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  const send = mem.send;
  const refused = [];
  mem.send = (...args) => {
    if (args[1].includes("Continue in this issue's existing workspace")) {
      refused.push(args[1]);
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
  // The error from before the first dispatch stays stale after the resume.
  assert.equal(runs.readRun(dir, resumed.run).delivery.staleError, "old banner");
  // The session's first prompt carries the full schema; the continued turn (dispatchContinuation) and its quota resume
  // (sendResume) carry only the envelope line, the outbox rule and a pointer to the spec.
  const schema = JSON.stringify(reportSchema());
  assert.ok(mem.agents.get(originalAgent).spec.prompt.includes(schema));
  const resumeText = mem.sent.filter((s) => s.text?.includes("Continue in this issue's existing workspace")).map((s) => s.text);
  assert.equal(refused.length, 1);
  assert.equal(resumeText.length, 1);
  for (const text of [...refused, ...resumeText]) {
    assert.ok(!text.includes(schema), "no full schema on a continued turn");
    assert.match(text, new RegExp(`Set "run": "${resumed.run}", "role": "implementer", "issue": 12, "pr": 55; status is one of awaiting-approval`));
    assert.ok(text.includes(`.apm/outbox/${resumed.run}/report.md`));
    assert.match(text, /apm-flow report template --role implementer --status <status>/);
  }
});

test("a quota rejection while re-asking for a report suspends the existing run", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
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
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  const agentId = runs.readRun(dir, run).backend.agentId;
  mem.fail(run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");

  advance(61_000);
  const send = mem.send;
  mem.send = () => { throw new Error("⚠ Individual quota reached. Please upgrade your subscription to increase your limits."); };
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
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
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

test("Slice 4: single-run pool probing and multi-provider isolation", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"]), issue(13, ["Ready"]), issue(14, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini", "claude"], roles: { implementer: ["agy:gemini", "claude"] }, capacity: { ...engine.config.dispatch.capacity, implementer: 3 } } };
  const t1 = await tick(engine);
  assert.equal(t1.started.length, 3);
  const [r1, r2] = t1.started.map((s) => s.run);
  mem.fail(r1, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1m0s.");
  mem.fail(r2, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1m0s.");
  await tick(engine);
  assert.equal(runs.readRun(dir, r1).state, "suspended");
  assert.equal(runs.readRun(dir, r2).state, "suspended");

  // New unstarted work (issue 15) admits on healthy claude without replacing r1/r2.
  engine.github.refresh = () => ({ v: 1, repo: "acme/widgets", at: new Date(engine.now()).toISOString(), defaultBranch: "main", issues: [issue(12, ["Working"]), issue(13, ["Working"]), issue(14, ["Working"]), issue(15, ["Ready"])], prs: [] });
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


test("a reused session is told to read the skill again after a kit version change, also when the send is quota-suspended first (#2479)", async (t) => {
  const { dir, mem, engine, advance, snapshot } = setup(t, { issues: [issue(12, ["Ready"])], prs: [bare(55, 12)] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  // The real launcher builds the prompt and the kit stamp; the kit version is the test's to change.
  let kit = "kit-1";
  engine.launcher.build = (job, decision, run) => {
    const real = createLauncher(engine.config, dir, { backend: "memory", branchExists: () => false, snapshot: () => snapshot, checkout: () => "/tmp/c", kitVersion: kit }).build(job, decision, run);
    return { prompt: real.prompt, kitVersion: real.kitVersion, cwd: "/tmp/wt", title: "Fix it", worktreeKey: "issue-12" };
  };
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  assert.equal(implementers.readBinding(filesState(dir), 12).agent.kitVersion, "kit-1", "the first session records the kit version of its prompt");
  assert.doesNotMatch(mem.byRun(first).spec.prompt, /The kit version changed/);
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "design-review", next: "maintainer" }), new Date(engine.now()).toISOString());
  await tick(engine);
  kit = "kit-2";
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  const send = mem.send;
  const refused = [];
  mem.send = (...args) => {
    if (args[1].includes("Continue in this issue's existing workspace")) {
      refused.push(args[1]);
      throw new Error("⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
    }
    return send(...args);
  };
  const resumed = (await tick(engine)).started[0];
  assert.equal(resumed.state, "suspended");
  const line = /The kit version changed from kit-1 to kit-2 since your last turn\. Read the apm-work-issue skill again before any work/;
  assert.match(refused[0], line);
  assert.equal(implementers.readBinding(filesState(dir), 12).agent.kitVersion, "kit-1", "a refused send keeps the older version");
  mem.send = send;
  advance(61_000);
  assert.deepEqual((await tick(engine)).resumed, [{ run: resumed.run, to: "running" }]);
  const resumeText = mem.sent.filter((s) => s.text?.includes("Continue in this issue's existing workspace")).map((s) => s.text);
  assert.equal(resumeText.length, 1);
  assert.match(resumeText[0], line, "the quota resume repeats the line");
  assert.equal(implementers.readBinding(filesState(dir), 12).agent.kitVersion, "kit-2", "a delivered turn records the new version");
});

test("a reused session gets repository guidance again only after it changed, and the hash is recorded after a delivered send", async (t) => {
  const { dir, mem, engine, advance, snapshot } = setup(t, { issues: [issue(12, ["Ready"])], prs: [bare(55, 12)] });
  engine.config = { ...engine.config, guidance: "Prefer small PRs.", dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  engine.launcher.build = (job, decision, run) => {
    const real = createLauncher(engine.config, dir, { backend: "memory", branchExists: () => false, snapshot: () => snapshot, checkout: () => "/tmp/c", kitVersion: "kit-1" }).build(job, decision, run);
    return { prompt: real.prompt, kitVersion: real.kitVersion, guidanceHash: real.guidanceHash, cwd: "/tmp/wt", title: "Fix it", worktreeKey: "issue-12" };
  };
  const recorded = () => implementers.readBinding(filesState(dir), 12).agent.guidance;
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  const h1 = recorded();
  assert.ok(h1, "a new session records the hash it received");
  assert.match(mem.byRun(first).spec.prompt, /Prefer small PRs\./);
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "design-review", next: "maintainer" }), new Date(engine.now()).toISOString());
  await tick(engine);
  // Changed guidance: the send is refused first, then delivered by the quota resume. The record moves only with the delivery.
  engine.config = { ...engine.config, guidance: "Prefer tabs." };
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  const send = mem.send;
  const refused = [];
  mem.send = (...args) => {
    if (args[1].includes("Continue in this issue's existing workspace")) {
      refused.push(args[1]);
      throw new Error("⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
    }
    return send(...args);
  };
  const resumed = (await tick(engine)).started[0];
  assert.equal(resumed.state, "suspended");
  assert.match(refused[0], /The repository guidance changed since your last turn\.\n[^\n]*\nPrefer tabs\./);
  assert.equal(recorded(), h1, "a refused send keeps the older hash");
  mem.send = send;
  advance(61_000);
  await tick(engine);
  const delivered = mem.sent.filter((s) => s.text?.includes("Continue in this issue's existing workspace")).map((s) => s.text);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /Prefer tabs\./, "the quota resume repeats the changed text");
  assert.notEqual(recorded(), h1);
  assert.ok(recorded(), "a delivered turn records the new hash");
});
