// A quota failure while a fresh usage read shows the provider available: the run is suspended as stale credentials, with only a
// short pool backoff, no resume by itself and a card at once (workflow/lib/engine/recovery.mjs suspendRun, quota-waits.mjs).
import assert from "node:assert/strict";
import test from "node:test";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { restoreProviderQuota } from "../workflow/lib/engine/control.mjs";
import { attachStore } from "./engine-tick-helper.mjs";
import { normalizeUsage, writeUsage } from "../workflow/lib/engine/quota.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { suspendRun, quotaRejection } from "../workflow/lib/engine/recovery.mjs";
import { handoffCards, isoIn, LONG, mixedSuspended, NO_RESET } from "./engine-quota-helper.mjs";

const rejections = (dir) => filesState(dir).doc("quota-rejections").get({}) ?? {};

// Usage of agy:gemini read `agoMs` ago with the window at `usedPct`; no window when `usedPct` is null (an unknown usage).
// The usage the previous tick stored: collect runs before the tick's own usage refresh, so it judges the earlier read.
const usageOf = (dir, engine, { agoMs = 0, usedPct = 10 } = {}) => {
  engine.config = { ...engine.config, quota: { ...engine.config.quota, enabled: true, pausePercent: 90 } };
  const fetchedAt = new Date(engine.now() - agoMs).toISOString();
  writeUsage(dir, normalizeUsage({ providers: usedPct == null ? [] : [{ providerId: "antigravity", status: "available", fetchedAt, windows: [{ id: "gemini", label: "Gemini", usedPct, resetsAt: isoIn(engine, 5 * 3600_000) }] }] }, engine.now()));
};

const stale = (t, opts) => mixedSuspended(t, { banner: LONG, prepare: ({ dir, engine }) => usageOf(dir, engine, opts) });

test("a quota failure under fresh available usage suspends the run as stale credentials and records only a short backoff (AC-1)", async (t) => {
  const { dir, engine, advance, run } = await stale(t);
  const r = runs.readRun(dir, run);
  assert.equal(r.state, "suspended");
  assert.ok(r.suspension.staleCredentials?.usageFetchedAt);
  assert.equal(r.queueReason.kind, "stale-credentials");
  assert.equal(r.queueReason.substate, "queued: stale credentials");
  // The pool holds only for a short backoff, with no reset time: the reset in the error may be the old account's.
  const [rejection] = Object.values(rejections(dir));
  assert.equal(rejection.resetsAt, null);
  assert.ok(rejection.retryAt - engine.now() <= 60_000);
  // The reset in the error is 5 hours away. Past it, the run still does not resume by itself.
  advance(6 * 3600_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");
});

test("a pool that filled up during a long turn takes the normal wait; a busy pool read minutes ago is stale (readings of a busy pool, 85% under the 90% threshold)", async (t) => {
  const recent = await stale(t, { agoMs: 5 * 60_000, usedPct: 85 });
  assert.ok(runs.readRun(recent.dir, recent.run).suspension.staleCredentials);
  // The read is from the start of a long turn: 15 minutes before the failure.
  const old = await stale(t, { agoMs: 15 * 60_000, usedPct: 85 });
  const r = runs.readRun(old.dir, old.run);
  assert.equal(r.suspension.staleCredentials, undefined);
  assert.equal(r.queueReason.kind, "quota");
  assert.equal(Object.values(rejections(old.dir))[0].resetsAt, r.suspension.resetsAt);
});

for (const [scenario, opts] of [["a usage read before the window", { agoMs: 3600_000 }], ["usage at the threshold", { usedPct: 90 }], ["unknown usage", { usedPct: null }]]) {
  test(`a quota failure with ${scenario} takes the normal quota wait (AC-2)`, async (t) => {
    const { dir, run } = await stale(t, opts);
    const r = runs.readRun(dir, run);
    assert.equal(r.state, "suspended");
    assert.equal(r.suspension.staleCredentials, undefined);
    assert.equal(r.queueReason.kind, "quota");
    assert.ok(rejections(dir)["agy:gemini"] ?? rejections(dir)["agy"] ?? Object.keys(rejections(dir)).length, "the pool rejection is recorded");
  });
}

test("a stale run opens its card at once, also after an earlier wait answer, and a wait answer turns it into a normal quota wait (AC-3)", async (t) => {
  const { dir, engine, advance, run } = await stale(t);
  await tick(engine);
  const [card] = handoffCards(dir);
  assert.ok(card, "the card opens in the same tick, with no 2-hour wait");
  assert.match(card.question, /apm-flow quota restored agy/);
  assert.match(card.question, /usage shows/);
  const ids = card.options.map((o) => o.id);
  assert.ok(ids.includes("fresh") && ids.includes("model-1") && ids.includes("wait"), ids.join(","));
  decisions.decide(dir, card.id, "wait", { by: "alice", maintainers: ["alice"] });
  await tick(engine);
  const after = runs.readRun(dir, run);
  assert.equal(after.state, "suspended");
  assert.equal(after.suspension.staleCredentials, undefined);
  assert.equal(after.queueReason.kind, "quota");
  assert.ok(Object.keys(rejections(dir)).length, "the pool rejection is recorded now");
  assert.equal(decisions.readDecision(dir, card.id).answer.applied.what, "wait");
  advance(1000);
  await tick(engine);
  assert.equal(handoffCards(dir).filter((d) => d.status === "open").length, 0, "the wait answer opens no second card for the same suspension");
});

test("`quota restored` restarts a stale run on a fresh agent and dismisses its card", async (t) => {
  const ctx = await stale(t);
  const { dir, engine, mem, run } = ctx;
  await tick(engine);
  assert.equal(handoffCards(dir).length, 1);
  attachStore(t, engine);
  mem.restartProvider = () => {};
  mem.setUsage({ providers: [{ providerId: "antigravity", status: "available", fetchedAt: isoIn(engine, 0), windows: [{ id: "gemini", label: "Gemini", usedPct: 10 }] }] });
  const result = await restoreProviderQuota(engine, "agy", { by: "alice", backend: mem });
  assert.deepEqual(result.restarted, [run]);
  assert.equal(runs.readRun(dir, run).state, "cancelled");
  assert.equal(handoffCards(dir)[0].status, "dismissed");
});

test("a stale card opens again for a new stale suspension of the run after an earlier wait answer (AC-3)", async (t) => {
  const { dir, engine, advance, run } = await stale(t);
  await tick(engine);
  const [first] = handoffCards(dir);
  decisions.decide(dir, first.id, "wait", { by: "alice", maintainers: ["alice"] });
  await tick(engine);
  // The run waits normally now; mark it stale again as a new suspension would.
  advance(60_000);
  const hold = runs.readRun(dir, run).suspension;
  runs.updateRun(dir, run, { suspension: { ...hold, observedAt: isoIn(engine, 0), staleCredentials: { usageFetchedAt: isoIn(engine, 0), turnStartedAt: isoIn(engine, 0) } } }, engine.now());
  await tick(engine);
  assert.equal(handoffCards(dir).filter((d) => d.status === "open").length, 1);
});

const waited = async (t) => {
  const ctx = await mixedSuspended(t, { banner: NO_RESET, prepare: ({ dir, engine }) => usageOf(dir, engine) });
  await tick(ctx.engine);
  const [card] = handoffCards(ctx.dir);
  decisions.decide(ctx.dir, card.id, "wait", { by: "alice", maintainers: ["alice"] });
  await tick(ctx.engine);
  return ctx;
};

test("a wait answer counts a backoff with no stated reset from the answer, and a failure of that wait is never stale again", async (t) => {
  const { dir, engine, run } = await waited(t);
  const [rejection] = Object.values(rejections(dir));
  assert.equal(rejection.resetsAt, null);
  assert.ok(rejection.retryAt > engine.now(), "the rejection holds past the answer");
  const waiting = runs.readRun(dir, run);
  assert.ok(waiting.staleWaived);
  // The resumed turn fails again while usage still shows the pool available.
  usageOf(dir, engine);
  suspendRun(engine, waiting, quotaRejection("agy:gemini", NO_RESET, engine.now(), engine.now(), 1), null);
  const again = runs.readRun(dir, run);
  assert.equal(again.suspension.staleCredentials, undefined);
  assert.equal(again.queueReason.kind, "quota");
});

test("a stale wait answer stops the normal card for that wait only: a later wall of the run gets its card", async (t) => {
  const { dir, engine, run } = await waited(t);
  assert.equal(handoffCards(dir).filter((d) => d.status === "open").length, 0);
  const hold = runs.readRun(dir, run).suspension;
  runs.updateRun(dir, run, { suspension: { ...hold, since: isoIn(engine, -3 * 3600_000), observedAt: isoIn(engine, 0) } }, engine.now());
  await tick(engine);
  assert.equal(handoffCards(dir).filter((d) => d.status === "open").length, 1);
});

test("repeated stale failures of a pool back off longer, so admission does not start run after run into the wall", async (t) => {
  const { dir, engine, run } = await stale(t);
  const first = Object.values(rejections(dir))[0].retryAt;
  engine.config = { ...engine.config };
  usageOf(dir, engine);
  const suspended = runs.readRun(dir, run);
  suspendRun(engine, suspended, quotaRejection("agy:gemini", LONG, engine.now() + 1000, engine.now() + 1000, 3), null);
  assert.ok(Object.values(rejections(dir))[0].retryAt > first);
});
