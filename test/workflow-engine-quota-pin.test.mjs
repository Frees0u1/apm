// Engine ticks under provider quota: the issue cards for a paused pin and the resume that keeps its intent (workflow/lib/engine/recovery.mjs, docs/architecture-v2/09 section 9.8).
import assert from "node:assert/strict";
import test from "node:test";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { recordQuotaRejection } from "../workflow/lib/engine/recovery.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { handoffCards, isoIn, mixedSuspended, overGemini } from "./engine-quota-helper.mjs";
import { attachStore, issue, setup } from "./engine-tick-helper.mjs";

async function pausedPin(t, { pauseProvider = "agy:gemini", until = null } = {}) {
  const ctx = setup(t, { issues: [issue(12, ["Ready"])] });
  const { dir, engine } = ctx;
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini", "claude"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  runs.transition(dir, run, "cancelled", { note: "turn over" }, engine.now());
  implementers.editBinding(filesState(dir), 12, (b) => Object.assign(b, { turn: null }), engine.now());
  const store = attachStore(t, engine);
  const pauseUntil = typeof until === "number" ? isoIn(engine, until) : until;
  store.addRuntime({ kind: "pause", provider: pauseProvider, reason: "weekly quota", by: "alice", ...(pauseUntil ? { until: pauseUntil } : {}) });
  implementers.postEvent(filesState(dir), 12, { key: "sync:1", kind: "sync-main", source: "engine", text: "merge main" }, engine.now());
  return { ...ctx, store, pauseUntil };
}

test("a pinned turn waiting on a paused provider that is still in the profile opens one card after 2 hours; a Move answer re-pins and the turn starts there (#1518)", async (t) => {
  const { dir, engine, advance } = await pausedPin(t);
  await tick(engine);
  assert.match(implementers.refusalText(implementers.readBinding(filesState(dir), 12)), /paused: agy:gemini/);
  advance(110 * 60_000);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), [], "before 2 hours");
  advance(11 * 60_000);
  await tick(engine);
  await tick(engine);
  const [card] = handoffCards(dir);
  assert.equal(handoffCards(dir).length, 1, "one card, however many ticks");
  assert.match(card.key, /^quota-handoff:issue-12@agy:gemini:\d{4}-/);
  assert.equal(card.target, "issue-12");
  assert.equal(card.run, null);
  assert.equal(card.maintainerOnly, true);
  assert.deepEqual(card.options.map((o) => o.id), ["model-1", "wait"]);
  assert.equal(card.status, "open", "the card is not dismissed by the next tick");
  assert.throws(() => decisions.decide(dir, card.id, "model-1", { by: "bot", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  decisions.decide(dir, card.id, "model-1", { by: "alice", maintainers: ["alice"] });
  const started = [];
  for (let n = 0; n < 3; n++) started.push(...(await tick(engine)).started);
  assert.equal(implementers.readBinding(filesState(dir), 12).provider, "claude");
  assert.equal(decisions.readDecision(dir, card.id).answer.applied.what, "repin:claude");
  const next = started.find((s) => s.job.role === "implementer");
  assert.ok(next, "the waiting turn starts on the new provider");
  assert.equal(runs.readRun(dir, next.run).provider, "claude");
});

test("the issue card is dismissed when the pause lifts, and a wait answer opens no second card (#1518)", async (t) => {
  const first = await pausedPin(t);
  await tick(first.engine);
  first.advance(121 * 60_000);
  await tick(first.engine);
  const [card] = handoffCards(first.dir);
  assert.ok(card);
  first.store.removeRuntime((e) => e.kind === "pause", { by: "alice" });
  const started = [];
  for (let n = 0; n < 3; n++) started.push(...(await tick(first.engine)).started);
  assert.ok(started.some((s) => s.job.role === "implementer"), "the turn started on its own provider");
  assert.equal(decisions.readDecision(first.dir, card.id).status, "dismissed");

  const second = await pausedPin(t);
  await tick(second.engine);
  second.advance(121 * 60_000);
  await tick(second.engine);
  const [open] = handoffCards(second.dir);
  decisions.decide(second.dir, open.id, "wait", { by: "alice", maintainers: ["alice"] });
  await tick(second.engine);
  second.advance(3600_000);
  await tick(second.engine);
  assert.equal(handoffCards(second.dir).length, 1, "a wait answer opens no second card");
});

test("a later pause of the same provider on the same issue opens its own card (#1518)", async (t) => {
  const { dir, engine, advance, store } = await pausedPin(t);
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  const [first] = handoffCards(dir);
  store.removeRuntime((e) => e.kind === "pause", { by: "alice" });
  await tick(engine);
  await tick(engine);
  assert.equal(decisions.readDecision(dir, first.id).status, "dismissed");
  // The turn ran and ended; a new event waits while the provider is paused again.
  const run = runs.listRuns(dir).find((r) => r.role === "implementer" && runs.isActive(r));
  if (run) runs.transition(dir, run.run, "cancelled", { note: "turn over" }, engine.now());
  implementers.editBinding(filesState(dir), 12, (b) => Object.assign(b, { turn: null }), engine.now());
  store.addRuntime({ kind: "pause", provider: "agy:gemini", reason: "weekly quota", by: "alice" });
  implementers.postEvent(filesState(dir), 12, { key: "sync:2", kind: "sync-main", source: "engine", text: "merge main again" }, engine.now());
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  assert.equal(handoffCards(dir).filter((d) => d.status === "open").length, 1, "the second wait gets a card of its own");
});

test("an answer is moot when the turn started on the pinned provider before it was applied (#1518)", async (t) => {
  const { dir, engine, advance, store } = await pausedPin(t);
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  const [card] = handoffCards(dir);
  decisions.decide(dir, card.id, "model-1", { by: "alice", maintainers: ["alice"] });
  // The turn is under way on the pinned provider by the time the step reads the answer.
  implementers.editBinding(filesState(dir), 12, (b) => Object.assign(b, { turn: { run: "r-x", kind: "sync-main" } }), engine.now());
  store.removeRuntime((e) => e.kind === "pause", { by: "alice" });
  await tick(engine);
  assert.equal(implementers.readBinding(filesState(dir), 12).provider, "agy:gemini", "not re-pinned");
  assert.equal(decisions.readDecision(dir, card.id).answer.applied.what, "ignored:moved");
});

test("a detached suspended implementer run of the issue keeps the run card only: no second, issue card for the same wait (#1518)", async (t) => {
  const { dir, mem, engine, advance } = await mixedSuspended(t);
  // The suspended run is no longer the current turn, and a new event waits while the provider is paused.
  implementers.editBinding(filesState(dir), 12, (b) => Object.assign(b, { turn: null }), engine.now());
  attachStore(t, engine).addRuntime({ kind: "pause", provider: "agy:gemini", reason: "weekly quota", by: "alice" });
  implementers.postEvent(filesState(dir), 12, { key: "sync:3", kind: "sync-main", source: "engine", text: "merge main" }, engine.now());
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  await tick(engine);
  void mem;
  assert.equal(handoffCards(dir).length, 1);
  assert.ok(handoffCards(dir)[0].run, "the one card is the run's");
});

test("a paused alternative is not offered; no card opens when every other provider is paused too (#1518)", async (t) => {
  const { dir, engine, advance, store } = await pausedPin(t);
  store.addRuntime({ kind: "pause", provider: "claude", reason: "away", by: "alice" });
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), []);
});

test("the issue card offers only the alternative that is not paused (#1518)", async (t) => {
  const { dir, engine, advance, store } = await pausedPin(t);
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, providers: ["agy:gemini", "claude", "codex"] } };
  store.addRuntime({ kind: "pause", provider: "claude", reason: "away", by: "alice" });
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  const [card] = handoffCards(dir);
  assert.deepEqual(card.options.map((o) => o.label), ["Move to codex", "Wait for agy:gemini"]);
});

test("the run card opens no card while every other provider is paused (#1834)", async (t) => {
  const { dir, engine, advance } = await mixedSuspended(t);
  attachStore(t, engine).addRuntime({ kind: "pause", provider: "claude", reason: "away", by: "alice" });
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), []);
});

test("the run card opens no card while the other provider is paused, also under a dispatch-wide pause (#1834)", async (t) => {
  const { dir, engine, advance } = await mixedSuspended(t);
  const store = attachStore(t, engine);
  store.addRuntime({ kind: "pause", provider: "claude", reason: "away", by: "alice" });
  store.addRuntime({ kind: "pause", reason: "maintenance", by: "alice" });
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), []);
});

test("the run card opens no card when the base provider of the only other pool target is paused (#1834)", async (t) => {
  const { dir, engine, advance } = await mixedSuspended(t);
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, providers: ["agy:gemini", "codex:gpt"] } };
  attachStore(t, engine).addRuntime({ kind: "pause", provider: "codex", reason: "away", by: "alice" });
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), []);
});

test("the run card offers only the alternative that is not paused (#1834)", async (t) => {
  const { dir, engine, advance } = await mixedSuspended(t);
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, providers: ["agy:gemini", "claude", "codex"] } };
  attachStore(t, engine).addRuntime({ kind: "pause", provider: "claude", reason: "away", by: "alice" });
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  await tick(engine);
  const [card] = handoffCards(dir);
  assert.deepEqual(card.options.map((o) => o.label), ["Move to codex", "Wait for agy:gemini"]);
});

test("no issue card opens while no other provider has quota (#1518)", async (t) => {
  const { dir, engine, advance } = await pausedPin(t);
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, providers: ["agy:gemini"] } };
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), []);
});

const rejectPin = (ctx, ms) => recordQuotaRejection(ctx.dir, { pool: "agy:gemini", retryAt: ctx.engine.now() + ms, resetsAt: isoIn(ctx.engine, ms), failures: 1 }, ctx.engine.now());

test("the issue card opens at once when the pinned provider's recorded reset is an hour or more away (#1813)", async (t) => {
  const ctx = await pausedPin(t);
  rejectPin(ctx, 3 * 3600_000);
  await tick(ctx.engine); // the turn is refused: it waits for its pinned provider
  await tick(ctx.engine);
  const [card] = handoffCards(ctx.dir);
  assert.ok(card, "the next tick, no 2-hour wait");
  assert.equal(card.target, "issue-12");
  assert.ok(card.facts.quota.includes(`quota resets ${isoIn(ctx.engine, 3 * 3600_000)}`), card.facts.quota);
});

test("the issue card opens at once when the pinned provider's usage window over the threshold resets an hour or more away (#1813)", async (t) => {
  const { dir, mem, engine } = await pausedPin(t);
  overGemini(mem, engine, 2 * 3600_000);
  await tick(engine);
  await tick(engine);
  assert.equal(handoffCards(dir).length, 1);
});

test("a near reset of the pinned provider keeps the 2-hour rule for the issue card; the maintainer's pause has no reset (#1813)", async (t) => {
  const ctx = await pausedPin(t);
  rejectPin(ctx, 30 * 60_000);
  await tick(ctx.engine);
  ctx.advance(20 * 60_000);
  await tick(ctx.engine);
  assert.deepEqual(handoffCards(ctx.dir), [], "the reset is near");
  ctx.advance(90 * 60_000);
  await tick(ctx.engine);
  assert.deepEqual(handoffCards(ctx.dir), [], "the rejection is over; the pause has no reset: before 2 hours, no card");
  ctx.advance(11 * 60_000);
  await tick(ctx.engine);
  assert.equal(handoffCards(ctx.dir).length, 1, "after 2 hours");
});

test("a near reset of the pinned provider opens no issue card, before or after 2 hours, while every other provider is paused (#1813)", async (t) => {
  const ctx = await pausedPin(t);
  ctx.store.addRuntime({ kind: "pause", provider: "claude", reason: "away", by: "alice" });
  rejectPin(ctx, 30 * 60_000);
  await tick(ctx.engine);
  ctx.advance(20 * 60_000);
  await tick(ctx.engine);
  assert.deepEqual(handoffCards(ctx.dir), [], "the reset is near");
  ctx.advance(101 * 60_000);
  await tick(ctx.engine);
  await tick(ctx.engine);
  assert.deepEqual(handoffCards(ctx.dir), [], "after 2 hours: no other provider can take the turn");
});

test("a far reset of the pinned provider opens no issue card while every other provider is paused (#1813)", async (t) => {
  const ctx = await pausedPin(t);
  ctx.store.addRuntime({ kind: "pause", provider: "claude", reason: "away", by: "alice" });
  rejectPin(ctx, 3 * 3600_000);
  await tick(ctx.engine);
  ctx.advance(60_000);
  await tick(ctx.engine);
  assert.deepEqual(handoffCards(ctx.dir), []);
});

test("the issue card opens at once when the pinned provider's pause ends 60 minutes or more away (#2658)", async (t) => {
  const ctx = await pausedPin(t, { until: 4 * 3600_000 });
  await tick(ctx.engine); // the turn is refused: it waits for its pinned provider
  await tick(ctx.engine);
  const [card] = handoffCards(ctx.dir);
  assert.ok(card, "the next tick, no 2-hour wait");
  assert.match(card.key, /^quota-handoff:issue-12@agy:gemini:\d{4}-/);
  assert.equal(card.target, "issue-12");
  assert.equal(card.run, null);
  assert.ok(card.facts.quota.includes(`, pause ends ${ctx.pauseUntil}`), card.facts.quota);
});

test("a base-provider pause ending 60 minutes or more away opens the issue card at once and uses the latest stacked end (#2658)", async (t) => {
  const ctx = await pausedPin(t, { until: 30 * 60_000 });
  const baseUntil = isoIn(ctx.engine, 4 * 3600_000);
  ctx.store.addRuntime({ kind: "pause", provider: "agy", reason: "weekly quota", by: "alice", until: baseUntil });
  await tick(ctx.engine);
  await tick(ctx.engine);
  const [card] = handoffCards(ctx.dir);
  assert.ok(card, "latest stacked pause end is 4 hours away");
  assert.ok(card.facts.quota.includes(`, pause ends ${baseUntil}`), card.facts.quota);
});

test("a pinned provider pause ending less than 60 minutes away keeps the 2-hour rule (#2658)", async (t) => {
  const ctx = await pausedPin(t, { until: 50 * 60_000 });
  await tick(ctx.engine);
  await tick(ctx.engine);
  assert.deepEqual(handoffCards(ctx.dir), [], "50 minutes away: no early card");
  ctx.advance(40 * 60_000);
  ctx.store.addRuntime({ kind: "pause", provider: "agy:gemini", reason: "short hold", by: "alice", until: isoIn(ctx.engine, 50 * 60_000) }, { replace: (e) => e.kind === "pause" && e.provider === "agy:gemini" });
  await tick(ctx.engine);
  assert.deepEqual(handoffCards(ctx.dir), [], "at 40 minutes: still before 2 hours");
  ctx.advance(40 * 60_000);
  ctx.store.addRuntime({ kind: "pause", provider: "agy:gemini", reason: "short hold", by: "alice", until: isoIn(ctx.engine, 50 * 60_000) }, { replace: (e) => e.kind === "pause" && e.provider === "agy:gemini" });
  await tick(ctx.engine);
  assert.deepEqual(handoffCards(ctx.dir), [], "at 80 minutes: still before 2 hours");
  ctx.advance(30 * 60_000);
  await tick(ctx.engine);
  assert.deepEqual(handoffCards(ctx.dir), [], "at 110 minutes: still before 2 hours");
  ctx.advance(11 * 60_000);
  await tick(ctx.engine);
  assert.equal(handoffCards(ctx.dir).length, 1, "after 2 hours: one card opens");
});

test("a timed pause stacked with an untimed pause of the same provider keeps the 2-hour rule (#2658)", async (t) => {
  const ctx = await pausedPin(t, { until: 4 * 3600_000 });
  ctx.store.addRuntime({ kind: "pause", provider: "agy", reason: "manual hold", by: "alice" });
  await tick(ctx.engine);
  await tick(ctx.engine);
  assert.deepEqual(handoffCards(ctx.dir), [], "untimed pause makes the pause end unknown");
  ctx.advance(110 * 60_000);
  await tick(ctx.engine);
  assert.deepEqual(handoffCards(ctx.dir), [], "before 2 hours: no card");
  ctx.advance(11 * 60_000);
  await tick(ctx.engine);
  const [card] = handoffCards(ctx.dir);
  assert.ok(card, "after 2 hours: one card opens");
  assert.ok(!card.facts.quota.includes("pause ends"), card.facts.quota);
});

test("a far pause end opens no issue card while every other provider is paused (#2658)", async (t) => {
  const ctx = await pausedPin(t, { until: 4 * 3600_000 });
  ctx.store.addRuntime({ kind: "pause", provider: "claude", reason: "away", by: "alice" });
  await tick(ctx.engine);
  ctx.advance(60_000);
  await tick(ctx.engine);
  assert.deepEqual(handoffCards(ctx.dir), []);
});

test("unreadable runtime entries fall back to the 2-hour rule for the issue card (#2658)", async (t) => {
  const { quotaWaitStep } = await import("../workflow/lib/engine/quota-waits.mjs");
  const ctx = await pausedPin(t, { until: 4 * 3600_000 });
  await tick(ctx.engine); // records pinWait while runtime is readable
  ctx.engine.store = { runtime: () => { throw new Error("corrupt runtime.json"); } };
  await quotaWaitStep(ctx.engine, null);
  assert.deepEqual(handoffCards(ctx.dir), [], "unreadable runtime: pause end unknown, no early card");
  ctx.advance(121 * 60_000);
  await quotaWaitStep(ctx.engine, null);
  assert.equal(handoffCards(ctx.dir).length, 1, "after 2 hours: one card opens");
});

test("resumeSuspended keeps suspension.intent when deliverMessage throws and deliveryOf returns unknown, and clears it only on none (#1628)", async (t) => {
  const { resumeSuspended } = await import("../workflow/lib/engine/recovery.mjs");
  for (const mode of ["missing", "throws"]) {
    const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
    engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
    const run = (await tick(engine)).started[0].run;
    mem.fail(run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
    await tick(engine);
    assert.equal(runs.readRun(dir, run).state, "suspended");
    assert.equal(runs.readRun(dir, run).suspension.intent ?? null, null, "starts with null intent (first-attempt path)");
    advance(61_000);
    mem.send = () => { throw new Error("socket reset"); };
    if (mode === "missing") delete mem.hasMessage;
    else mem.hasMessage = async () => { throw new Error("probe unavailable"); };
    await resumeSuspended(engine, null);
    const afterUnknown = runs.readRun(dir, run);
    assert.ok(afterUnknown.suspension?.intent?.id, `intent kept when hasMessage ${mode}`);
    mem.hasMessage = async () => false;
    await resumeSuspended(engine, null);
    assert.equal(runs.readRun(dir, run).suspension?.intent ?? null, null, "intent cleared only when deliveryOf returns none");
  }
});
