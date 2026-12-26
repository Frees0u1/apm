import assert from "node:assert/strict";
import test from "node:test";
import { restoreProviderQuota } from "../workflow/lib/engine/control.mjs";
import { readBinding } from "../workflow/lib/engine/implementers.mjs";
import { readUsage } from "../workflow/lib/engine/quota.mjs";
import { quotaWaitStep } from "../workflow/lib/engine/quota-waits.mjs";
import { newRun, readRun, updateRun } from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { handoffCards, isoIn, LONG, mixedSuspended, suspendedVerifier } from "./engine-quota-helper.mjs";
import { attachStore } from "./engine-tick-helper.mjs";

function restore(t, { engine, mem }, usedPct = 10) {
  if (!engine.store) attachStore(t, engine);
  mem.setUsage({ providers: [{ providerId: "antigravity", status: "available", fetchedAt: isoIn(engine, 0),
    windows: [{ id: "gemini", label: "Gemini", usedPct }] }] });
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
  const ctx = await mixedSuspended(t);
  updateRun(ctx.dir, ctx.run, (r) => ({ suspension: { ...r.suspension, intent: { id: "resume" } } }), ctx.engine.now());
  ctx.mem.hasMessage = () => null;
  const result = await restore(t, ctx);
  assert.deepEqual(result.skipped, [ctx.run]);
  assert.match(result.restart, /skipped/);
});
