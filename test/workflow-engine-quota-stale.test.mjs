// A quota failure while a fresh usage read shows the provider available: the run is suspended as stale credentials, with no
// pool rejection, no resume by itself and a card at once (workflow/lib/engine/recovery.mjs suspendRun, quota-waits.mjs).
import assert from "node:assert/strict";
import test from "node:test";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { restoreProviderQuota } from "../workflow/lib/engine/control.mjs";
import { attachStore } from "./engine-tick-helper.mjs";
import { normalizeUsage, writeUsage } from "../workflow/lib/engine/quota.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { handoffCards, isoIn, LONG, mixedSuspended } from "./engine-quota-helper.mjs";

const rejections = (dir) => filesState(dir).doc("quota-rejections").get({}) ?? {};

// Usage of agy:gemini read `agoMs` ago with the window at `usedPct`; no window when `usedPct` is null (an unknown usage).
// The usage the previous tick stored: collect runs before the tick's own usage refresh, so it judges the earlier read.
const usageOf = (dir, engine, { agoMs = 0, usedPct = 10 } = {}) => {
  engine.config = { ...engine.config, quota: { ...engine.config.quota, enabled: true, pausePercent: 90 } };
  const fetchedAt = new Date(engine.now() - agoMs).toISOString();
  writeUsage(dir, normalizeUsage({ providers: usedPct == null ? [] : [{ providerId: "antigravity", status: "available", fetchedAt, windows: [{ id: "gemini", label: "Gemini", usedPct, resetsAt: isoIn(engine, 5 * 3600_000) }] }] }, engine.now()));
};

const stale = (t, opts) => mixedSuspended(t, { banner: LONG, prepare: ({ dir, engine }) => usageOf(dir, engine, opts) });

test("a quota failure under fresh available usage suspends the run as stale credentials and records no rejection (AC-1)", async (t) => {
  const { dir, engine, advance, run } = await stale(t);
  const r = runs.readRun(dir, run);
  assert.equal(r.state, "suspended");
  assert.ok(r.suspension.staleCredentials?.usageFetchedAt);
  assert.equal(r.queueReason.kind, "stale-credentials");
  assert.equal(r.queueReason.substate, "queued: stale credentials");
  assert.deepEqual(rejections(dir), {});
  // The reset in the error is 5 hours away. Past it, and with the pool free of any rejection, the run still does not resume.
  advance(6 * 3600_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");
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
