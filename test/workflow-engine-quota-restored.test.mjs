import assert from "node:assert/strict";
import test from "node:test";
import { restoreProviderQuota } from "../workflow/lib/engine/control.mjs";
import { readBinding } from "../workflow/lib/engine/implementers.mjs";
import { readUsage, refreshQuota } from "../workflow/lib/engine/quota.mjs";
import { quotaWaitStep } from "../workflow/lib/engine/quota-waits.mjs";
import { newRun, readRun, updateRun } from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { handoffCards, isoIn, LONG, mixedSuspended, suspendedVerifier } from "./engine-quota-helper.mjs";
import { attachStore } from "./engine-tick-helper.mjs";

function reportUsage({ engine, mem }, usedPct) {
  mem.setUsage({ providers: [{ providerId: "antigravity", status: "available", fetchedAt: isoIn(engine, 0),
    windows: [{ id: "gemini", label: "Gemini", usedPct }] }] });
}

function restore(t, { engine, mem }, usedPct = 10) {
  if (!engine.store) attachStore(t, engine);
  reportUsage({ engine, mem }, usedPct);
  return restoreProviderQuota(engine, "agy", { by: "alice", backend: mem });
}

test("restored refuses a full window before writing usage or changing runs", async (t) => {
  const ctx = await mixedSuspended(t);
  const before = readUsage(ctx.dir);
  await assert.rejects(restore(t, ctx, 100), /Gemini/);
  assert.deepEqual(readUsage(ctx.dir), before);
  assert.equal(readRun(ctx.dir, ctx.run).state, "suspended");
});

test("restored keeps maintainer pauses and requeues the bound turn on a fresh session", async (t) => {
  const ctx = await mixedSuspended(t, { banner: LONG });
  const { engine, dir, mem, run } = ctx;
  const store = attachStore(t, engine);
  store.addRuntime({ kind: "pause", provider: "agy", by: "engine", reason: "quota: full" });
  store.addRuntime({ kind: "pause", provider: "agy:gemini", by: "alice", reason: "hold" });
  await quotaWaitStep(engine, ctx.snapshot);
  const calls = [];
  mem.restartProvider = (provider) => calls.push(provider);
  const result = await restore(t, ctx);
  assert.deepEqual(calls, ["agy"]);
  assert.deepEqual(result.restarted, [run]);
  assert.equal(readRun(dir, run).state, "cancelled");
  assert.deepEqual(store.runtime({ kind: "pause" }).map((e) => e.by), ["alice"]);
  assert.deepEqual(filesState(dir).doc("quota-rejections").get({}), {});
  const binding = readBinding(filesState(dir), 12);
  assert.ok(binding.freshSession && binding.inbox.length);
  assert.equal(binding.counts.recoveries, 0);
  assert.equal(handoffCards(dir)[0].status, "dismissed");
});

test("a live sibling pool prevents process restart but the verifier gets one pinned job", async (t) => {
  const ctx = await suspendedVerifier(t);
  const st = filesState(ctx.dir);
  st.runs.create(newRun({ run: "sibling", role: "planner", issue: 99, provider: "agy:claude-gpt" }, ctx.engine.now()));
  ctx.mem.restartProvider = () => assert.fail("live provider");
  const result = await restore(t, ctx);
  assert.match(result.restart, /live run/);
  const jobs = st.queue.get().jobs.map((entry) => entry.job).filter((j) => j.cause === ctx.verifier);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].provider, "agy:gemini");
  assert.equal(jobs[0].pinned, true);
});

test("unknown delivery leaves the suspended run alone", async (t) => {
  const ctx = await mixedSuspended(t, { banner: LONG });
  attachStore(t, ctx.engine);
  await quotaWaitStep(ctx.engine, ctx.snapshot);
  ctx.mem.restartProvider = () => assert.fail("unsafe restart");
  updateRun(ctx.dir, ctx.run, (r) => ({ suspension: { ...r.suspension, intent: { id: "resume" } } }), ctx.engine.now());
  ctx.mem.hasMessage = () => null;
  const result = await restore(t, ctx);
  assert.deepEqual(result.skipped, [ctx.run]);
  assert.match(result.restart, /possible resume delivery/);
  assert.equal(handoffCards(ctx.dir)[0].status, "open");
});

test("a live agent in another repository or a failed list prevents process restart", async (t) => {
  const ctx = await mixedSuspended(t);
  ctx.mem.restartProvider = () => assert.fail("unsafe restart");
  ctx.mem.list = () => [{ provider: "antigravity", status: "running", labels: { "apm.repo": "other/repo" } }];
  assert.match((await restore(t, ctx)).restart, /live backend agent/);
  ctx.mem.list = () => { throw new Error("offline"); };
  assert.match((await restore(t, ctx)).restart, /cannot check/);
});

test("a superseded reviewer does not block the next suspended run", async (t) => {
  const ctx = await mixedSuspended(t);
  const st = filesState(ctx.dir);
  const old = newRun({ run: "old", role: "reviewer", pr: 55, provider: "agy:gemini" }, ctx.engine.now() - 1000);
  st.runs.create({ ...old, state: "suspended", review: { slot: 1 }, suspension: { pool: "agy:gemini" } });
  st.reviews.set(55, { pr: 55, slots: [{ i: 1, status: "running", run: "new", attempts: 1 }] });
  const result = await restore(t, ctx);
  assert.deepEqual(result.skipped, ["old"]);
  assert.deepEqual(result.restarted, [ctx.run]);
  assert.equal(st.reviews.get(55).slots[0].run, "new");
});

test("a newer reading below 80% lifts the engine pause on refresh alone", async (t) => {
  const ctx = await mixedSuspended(t);
  const store = attachStore(t, ctx.engine);
  ctx.engine.config.quota = { enabled: true, pausePercent: 80 };
  reportUsage(ctx, 80);
  await refreshQuota(ctx.engine);
  assert.equal(store.runtime({ kind: "pause" }).length, 1);
  await assert.rejects(restore(t, ctx, 80), /Gemini/);
  ctx.advance(1000);
  reportUsage(ctx, 79);
  await refreshQuota(ctx.engine);
  assert.equal(store.runtime({ kind: "pause" }).length, 0);
  assert.deepEqual((await restore(t, ctx, 79)).restarted, [ctx.run]);
});
