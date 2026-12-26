// Engine ticks under provider quota: the 2-hour run card and the cards that name a far reset (workflow/lib/engine/recovery.mjs, docs/architecture-v2/09 section 9.8).
import assert from "node:assert/strict";
import test from "node:test";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { quotaWaitStep, QUOTA_HANDOFF_FAR_RESET_MS } from "../workflow/lib/engine/quota-waits.mjs";
import { normalizeUsage, writeUsage } from "../workflow/lib/engine/quota.mjs";
import { attachStore } from "./engine-tick-helper.mjs";
import { clearQuotaRejection, recordQuotaRejection } from "../workflow/lib/engine/recovery.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { droppedImplementer, handoffCards, isoIn, LONG, mixedSuspended, NO_RESET, overGemini, suspendedVerifier } from "./engine-quota-helper.mjs";
import { stalledDecisions } from "./engine-tick-helper.mjs";


test("moveImplementer cancels a detached suspended implementer run too, and the next turn starts on the new provider (#296)", async (t) => {
  const { dir, engine, run } = await mixedSuspended(t);
  // The run no longer is the binding's current turn (a revived or older run).
  implementers.editBinding(filesState(dir), 12, (b) => Object.assign(b, { turn: null }), engine.now());
  implementers.moveImplementer({ ...engine, state: filesState(dir) }, 12, "claude", { by: "alice", why: "test" }, engine.now());
  assert.equal(runs.readRun(dir, run).state, "cancelled");
  const next = (await tick(engine)).started.find((s) => s.job.role === "implementer");
  assert.ok(next, "the target is free: the next turn starts");
  assert.equal(runs.readRun(dir, next.run).provider, "claude");
});

test("a suspended implementer run on a binding pinned to another provider is cancelled and the waiting turn starts; a revived run on the binding's own provider still resumes", async (t) => {
  const { dir, engine, advance, run } = await mixedSuspended(t);
  implementers.repinBinding(filesState(dir), 12, { provider: "claude" }, "alice", engine.now());
  implementers.approveReplacement(filesState(dir), 12, "alice", engine.now());
  advance(61_000);
  const t2 = await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "cancelled", "pinned elsewhere: it gives way while its quota is out");
  assert.equal(implementers.readBinding(filesState(dir), 12).counts.recoveries, 0);
  assert.equal(runs.readRun(dir, t2.started.find((s) => s.job.role === "implementer").run).provider, "claude");

  const own = await mixedSuspended(t);
  implementers.editBinding(filesState(own.dir), 12, (b) => Object.assign(b, { turn: null }), own.engine.now());
  own.advance(5 * 3600_000);
  assert.deepEqual((await tick(own.engine)).resumed, [{ run: own.run, to: "running" }], "same provider as the binding: it resumes");
});

test("a run suspended for 2 hours while another provider has quota opens one maintainer-only card; wait or a second suspension opens no second one", async (t) => {
  const { dir, engine, advance, run } = await mixedSuspended(t);
  advance(110 * 60_000);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), [], "before 2 hours");
  advance(11 * 60_000);
  await tick(engine);
  await tick(engine);
  const [card] = handoffCards(dir);
  assert.equal(handoffCards(dir).length, 1);
  assert.equal(card.maintainerOnly, true);
  assert.equal(card.run, run);
  assert.deepEqual(card.options.map((o) => o.label), ["Move to claude", "Wait for agy:gemini"]);
  assert.match(card.question, new RegExp(`${run}.*agy:gemini`));
  assert.throws(() => decisions.decide(dir, card.id, "model-1", { by: "bot", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  decisions.decide(dir, card.id, "wait", { by: "alice", maintainers: ["alice"] });
  await tick(engine);
  assert.equal(decisions.readDecision(dir, card.id).status, "applied");
  assert.equal(runs.readRun(dir, run).state, "suspended");
  advance(3600_000);
  await tick(engine);
  assert.equal(handoffCards(dir).length, 1, "a wait answer opens no second card");
});

for (const scenario of ["stale", "at threshold", "paused", "wait", "dismissed", "available"]) {
  test(`fresh option after a quota wait with ${scenario} usage or card state`, async (t) => {
    const { dir, engine, advance, snapshot } = await mixedSuspended(t, { banner: LONG });
    const store = attachStore(t, engine);
    engine.config.quota = { enabled: true, pausePercent: 80 };
    await quotaWaitStep(engine, snapshot);
    const [card] = handoffCards(dir);
    const since = isoIn(engine, 0);
    advance(1000);
    if (scenario === "paused") store.addRuntime({ kind: "pause", provider: "agy", by: "alice", reason: "hold" });
    if (scenario === "wait") decisions.decide(dir, card.id, "wait", { by: "alice", maintainers: ["alice"] });
    if (scenario === "dismissed") decisions.dismissDecisions(dir, (d) => d.id === card.id, "closed", engine.now());
    writeUsage(dir, normalizeUsage({ providers: [{
      providerId: "antigravity", status: "available", fetchedAt: scenario === "stale" ? since : isoIn(engine, 0),
      windows: [{ id: "gemini", label: "Gemini", usedPct: scenario === "at threshold" ? 80 : 79 }],
    }] }, engine.now()));
    await quotaWaitStep(engine, snapshot);
    const cards = handoffCards(dir);
    assert.equal(cards.length, scenario === "available" ? 2 : 1);
    assert.equal(cards.some((d) => d.options.some((o) => o.id === "fresh")), scenario === "available");
  });
}

test("a Move answer on the card hands the run off like the CLI; the card is dismissed when the run leaves suspended", async (t) => {
  const { dir, engine, advance, run } = await mixedSuspended(t);
  advance(121 * 60_000);
  await tick(engine);
  const [card] = handoffCards(dir);
  decisions.decide(dir, card.id, "model-1", { by: "alice", maintainers: ["alice"] });
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "cancelled");
  assert.equal(implementers.readBinding(filesState(dir), 12).provider, "claude");
  assert.equal(decisions.readDecision(dir, card.id).answer.applied.what, "handoff:claude");

  const other = await mixedSuspended(t);
  other.advance(121 * 60_000);
  await tick(other.engine);
  const [open] = handoffCards(other.dir);
  runs.transition(other.dir, other.run, "cancelled", { note: "stopped" }, other.engine.now());
  await tick(other.engine);
  assert.equal(decisions.readDecision(other.dir, open.id).status, "dismissed");
});

test("a dropped provider hands back the turn of a suspended run that is no longer the binding's current turn, and clears a binding stall whose record is gone", async (t) => {
  const { dir, engine, advance, run } = await droppedImplementer(t);
  // An ended turn revived as suspended: the binding has no current turn, an empty inbox and a stall with no record.
  implementers.editBinding(filesState(dir), 12, (b) => Object.assign(b, { turn: null, inbox: [], stall: { reason: "no report", at: new Date(engine.now()).toISOString() } }), engine.now());
  advance(61_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "cancelled");
  const b = implementers.readBinding(filesState(dir), 12);
  assert.equal(b.counts.recoveries, 0);
  assert.deepEqual(stalledDecisions(dir).map(([k]) => k), ["implementer-handoff"], "the work is not dropped silently: the handoff card opens");
});

test("a confirmed delivery of the resume message puts the run back to running even though its provider was dropped", async (t) => {
  const { dir, engine, advance, run } = await droppedImplementer(t);
  runs.updateRun(dir, run, (r) => ({ suspension: { ...r.suspension, intent: { id: "msg-1", at: new Date(engine.now()).toISOString() } } }), engine.now());
  engine.backends.memory.hasMessage = async () => true;
  advance(61_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.resumed, [{ run, to: "running" }]);
  assert.equal(runs.readRun(dir, run).state, "running");
});

test("a card answer waits while the resume message may have arrived; no card opens for a confirmed delivery", async (t) => {
  const { dir, engine, advance, run } = await mixedSuspended(t);
  advance(121 * 60_000);
  await tick(engine);
  const [card] = handoffCards(dir);
  runs.updateRun(dir, run, (r) => ({ suspension: { ...r.suspension, intent: { id: "msg-1", at: new Date(engine.now()).toISOString() } } }), engine.now());
  engine.backends.memory.hasMessage = async () => undefined;
  decisions.decide(dir, card.id, "model-1", { by: "alice", maintainers: ["alice"] });
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended", "unknown delivery: the answer waits");
  assert.equal(decisions.readDecision(dir, card.id).status, "answered");
  engine.backends.memory.hasMessage = async () => false;
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "cancelled", "not delivered: the answer is applied");

  const other = await mixedSuspended(t);
  runs.updateRun(other.dir, other.run, (r) => ({ suspension: { ...r.suspension, intent: { id: "msg-2", at: new Date(other.engine.now()).toISOString() } } }), other.engine.now());
  other.engine.backends.memory.hasMessage = async () => true;
  other.advance(121 * 60_000);
  await tick(other.engine);
  assert.deepEqual(handoffCards(other.dir), [], "delivery confirmed: no card");
});

test("a Move answer for a suspended verifier archives its old agent, like the CLI", async (t) => {
  const { dir, mem, engine, advance, verifier } = await suspendedVerifier(t, LONG);
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, providers: ["agy:gemini", "claude"] } };
  advance(121 * 60_000);
  await tick(engine);
  const [card] = handoffCards(dir);
  assert.ok(card, "the card opens");
  decisions.decide(dir, card.id, "model-1", { by: "alice", maintainers: ["alice"] });
  await tick(engine);
  assert.equal(runs.readRun(dir, verifier).state, "cancelled");
  assert.equal(mem.byRun(verifier).archived, true);
});

test("two suspended runs of one issue each get their own card", async (t) => {
  const { dir, engine, advance, run } = await mixedSuspended(t);
  const r = runs.readRun(dir, run);
  runs.createRun(dir, { ...r, run: "planner-x", role: "planner", phase: "plan" }, engine.now());
  advance(121 * 60_000);
  await tick(engine);
  const cards = handoffCards(dir).filter((d) => d.status === "open");
  assert.deepEqual(cards.map((d) => d.run).sort(), [run, "planner-x"].sort());
  assert.equal(new Set(cards.map((d) => d.target)).size, 2);
});

test("a failed quota probe neither restarts the 2-hour clock nor dismisses the open card", async (t) => {
  const { dir, mem, engine, advance, run } = await mixedSuspended(t);
  const since = runs.readRun(dir, run).suspension.since;
  advance(121 * 60_000);
  await tick(engine);
  const [card] = handoffCards(dir);
  assert.ok(card);
  advance(4 * 3600_000);
  await tick(engine); // the quota is back: the probe resumes the run, in this tick
  assert.equal(runs.readRun(dir, run).state, "running");
  assert.equal(decisions.readDecision(dir, card.id).status, "open", "the card waits for the probe's outcome");
  mem.fail(run, LONG);
  await tick(engine);
  const again = runs.readRun(dir, run);
  assert.equal(again.state, "suspended");
  assert.equal(again.suspension.since, since, "the wait began at the first suspension");
  assert.equal(decisions.readDecision(dir, card.id).status, "open");
  assert.equal(handoffCards(dir).length, 1);
});

test("no card opens when no other provider of the role has quota", async (t) => {
  const { dir, engine, advance } = await mixedSuspended(t);
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, providers: ["agy:gemini"] } };
  advance(121 * 60_000);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), []);
});

const NEAR = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 45m0s.";

test("a run whose stated quota reset is an hour or more away gets the card at once, and the card names the reset (#1813)", async (t) => {
  assert.equal(QUOTA_HANDOFF_FAR_RESET_MS, 3600_000);
  const { dir, run } = await mixedSuspended(t, { banner: LONG });
  const [card] = handoffCards(dir);
  assert.ok(card, "the card opens in the suspending tick, with no 2-hour wait");
  assert.equal(handoffCards(dir).length, 1);
  assert.equal(card.run, run);
  assert.equal(card.maintainerOnly, true);
  assert.deepEqual(card.options.map((o) => o.label), ["Move to claude", "Wait for agy:gemini"]);
  const reset = runs.readRun(dir, run).suspension.resetsAt;
  assert.ok(reset, "the provider stated the reset");
  assert.ok(card.facts.quota.includes(`quota resets ${reset}`), card.facts.quota);
});

test("a far reset opens no card while no other provider has quota; the card opens on the tick another provider has it (#1813)", async (t) => {
  const { dir, engine, advance } = await mixedSuspended(t, {
    banner: LONG,
    prepare: ({ dir: d, engine: e }) => recordQuotaRejection(d, { pool: "claude", retryAt: e.now() + 6 * 3600_000, resetsAt: isoIn(e, 6 * 3600_000), failures: 1 }, e.now()),
  });
  advance(60_000);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), [], "claude is out of quota too");
  clearQuotaRejection(dir, "claude", engine.now());
  advance(60_000);
  await tick(engine);
  assert.equal(handoffCards(dir).length, 1, "claude has quota again: the card opens before 2 hours");
});

test("a run whose stated reset is under an hour away gets no early card and resumes at the reset, with or without another provider (#1813)", async (t) => {
  for (const providers of [["agy:gemini", "claude"], ["agy:gemini"]]) {
    const { dir, engine, advance, run } = await mixedSuspended(t, { banner: NEAR });
    engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, providers } };
    advance(30 * 60_000);
    await tick(engine);
    assert.deepEqual(handoffCards(dir), [], `no card before the reset (${providers})`);
    advance(16 * 60_000);
    assert.deepEqual((await tick(engine)).resumed, [{ run, to: "running" }], "it resumes at the reset");
    assert.deepEqual(handoffCards(dir), []);
  }
});

test("a run on a bare provider reads only the reset of the pool it waits on, not a far reset of a sibling pool (#1813)", async (t) => {
  // The banner names agy:gemini (45 minutes). A recorded agy:claude-gpt rejection resets in 4 hours.
  const { dir, engine, advance, run } = await mixedSuspended(t, {
    banner: NEAR,
    provider: "agy",
    prepare: ({ dir: d, engine: e }) => recordQuotaRejection(d, { pool: "agy:claude-gpt", retryAt: e.now() + 4 * 3600_000, resetsAt: isoIn(e, 4 * 3600_000), failures: 1 }, e.now()),
  });
  assert.equal(runs.readRun(dir, run).provider, "agy");
  assert.equal(runs.readRun(dir, run).suspension.pool, "agy:gemini");
  assert.deepEqual(handoffCards(dir), [], "the run waits on agy:gemini, whose reset is near");
  advance(30 * 60_000);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), []);
  advance(16 * 60_000);
  assert.deepEqual((await tick(engine)).resumed, [{ run, to: "running" }], "it resumes at the agy:gemini reset");
});

test("a known reset of the usage window over the threshold counts as the run's reset (#1813)", async (t) => {
  const { dir, run } = await mixedSuspended(t, {
    banner: NO_RESET,
    prepare: ({ mem, engine: e }) => overGemini(mem, e, 3 * 3600_000),
  });
  assert.equal(runs.readRun(dir, run).suspension.resetsAt, null, "the provider stated no reset");
  const [card] = handoffCards(dir);
  assert.ok(card, "the window resets in 3 hours: the card opens at once");
  assert.match(card.facts.quota, /quota resets \d{4}-/);
});

// A bound implementer whose turn waits in the inbox (its run ended) while its pinned provider is paused but still in the profile.
