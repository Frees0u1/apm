// The engine pauses itself while every provider of the profile is quota-paused.
import assert from "node:assert/strict";
import test from "node:test";
import { pause, resume } from "../workflow/lib/config/commands.mjs";
import { validateRuntimeEntry } from "../shared/config-schema.mjs";
import { normalizeUsage, readUsage, refreshProviderUsage, syncEngineQuotaPause, syncQuotaPauses, writeUsage } from "../workflow/lib/engine/quota.mjs";
import { supervisorQuiet } from "../workflow/lib/engine/supervisor-agent.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { bindClaimedAgent, setMode } from "../workflow/lib/supervisor-mode.mjs";
import { claimSession, editSession } from "../workflow/lib/supervisor-session.mjs";
import { attachStore, issue, setup } from "./engine-tick-helper.mjs";

const usage = (engine, usedPct, resetsAt = null) => ({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct, resetsAt }] }] });
const dispatchPauses = (store) => store.runtime({ kind: "pause" }).filter((e) => !e.provider);
const inAnHour = (engine, ms = 3_600_000) => new Date(engine.now() + ms).toISOString();
function guarded(t, opts) {
  const s = setup(t, opts);
  const store = attachStore(t, s.engine);
  s.engine.config = { ...s.engine.config, quota: { ...s.engine.config.quota, enabled: true, pausePercent: 90 } };
  return { ...s, store };
}

test("every provider quota-paused writes one dispatch-wide noNew pause until the earliest reset; recovery removes it", async (t) => {
  const { mem, engine, advance, store } = guarded(t);
  const reset = inAnHour(engine);
  mem.setUsage(usage(engine, 95, reset));
  const first = await tick(engine);
  assert.equal(first.enginePause.action, "pause");
  const [entry] = dispatchPauses(store);
  assert.equal(entry.by, "engine");
  assert.equal(entry.noNew, true);
  assert.ok(entry.reason.startsWith("quota:"));
  assert.equal(entry.until, reset);
  advance(30_000);
  await tick(engine);
  assert.deepEqual(dispatchPauses(store).map((e) => e.id), [entry.id], "a second tick writes no second pause");

  mem.setUsage(usage(engine, 10));
  advance(30_000);
  const last = await tick(engine);
  assert.equal(last.enginePause.action, "clear");
  assert.equal(dispatchPauses(store).length, 0);
});

test("the engine-wide and the provider quota pauses carry a structured cause; the reason text stays", async (t) => {
  const { mem, engine, store } = guarded(t);
  mem.setUsage(usage(engine, 95, inAnHour(engine)));
  await tick(engine);
  const [all] = dispatchPauses(store);
  assert.match(all.reason, /^quota: every provider of the profile is quota-paused \(/);
  assert.equal(all.cause.kind, "quota");
  assert.ok(all.cause.providers.includes("claude"));
  assert.deepEqual(validateRuntimeEntry(all), []);
  const one = store.runtime({ kind: "pause" }).find((e) => e.provider === "claude");
  assert.ok(one.reason.startsWith("quota:"));
  assert.deepEqual(one.cause, { kind: "quota", providers: ["claude"], window: "5h", usedPct: 95, limitPct: 90 });
  assert.deepEqual(validateRuntimeEntry(one), []);
  const old = { id: "x", kind: "pause", at: one.at, by: "engine", provider: "claude", reason: one.reason };
  assert.deepEqual(validateRuntimeEntry(old), []);
});

test("the provider pause cause takes window, used and limit from the same window when two windows are over", (t) => {
  const { engine, store } = guarded(t);
  const now = engine.now();
  const at = new Date(now).toISOString();
  const two = normalizeUsage({
    fetchedAt: at,
    providers: [{ providerId: "claude", status: "available", fetchedAt: at, windows: [
      { id: "5h", label: "5h", usedPct: 92, resetsAt: inAnHour(engine) },
      { id: "7d", label: "7d", usedPct: 99, resetsAt: inAnHour(engine, 7_200_000) },
    ] }],
  }, now);
  syncQuotaPauses(engine.config, store, two, now);
  const one = store.runtime({ kind: "pause" }).find((e) => e.provider === "claude");
  assert.match(one.reason, /5h 92% >= 90%, 7d 99% >= /);
  assert.deepEqual(one.cause, { kind: "quota", providers: ["claude"], window: "5h", usedPct: 92, limitPct: 90 });
});

test("a provider without a quota pause leaves the engine unpaused", (t) => {
  const { engine, store } = guarded(t);
  assert.equal(syncEngineQuotaPause(engine, engine.now()), null);
  assert.equal(dispatchPauses(store).length, 0);
});

test("a maintainer's dispatch-wide pause is never written over or removed", async (t) => {
  const { mem, engine, advance, store } = guarded(t);
  const mine = pause(store, { by: "alice", reason: "maintenance", autoResumeOnQuota: false }).entry;
  mem.setUsage(usage(engine, 95));
  await tick(engine);
  assert.deepEqual(dispatchPauses(store).map((e) => e.id), [mine.id], "the engine adds none beside it");
  mem.setUsage(usage(engine, 10));
  advance(30_000);
  await tick(engine);
  assert.deepEqual(dispatchPauses(store).map((e) => e.id), [mine.id], "and removes none when quota recovers");
});

test("a manual resume holds until the pause's end; then the engine can pause again", async (t) => {
  const { mem, engine, advance, store } = guarded(t);
  const reset = inAnHour(engine, 600_000);
  mem.setUsage(usage(engine, 95, reset));
  await tick(engine);
  store.removeRuntime(dispatchPauses(store)[0].id, { by: "alice", reason: "resume" });
  advance(60_000);
  mem.setUsage(usage(engine, 95, reset));
  await tick(engine);
  assert.equal(dispatchPauses(store).length, 0, "no automatic pause again before the reset");
  advance(600_000);
  mem.setUsage(usage(engine, 95, inAnHour(engine, 600_000)));
  await tick(engine);
  assert.equal(dispatchPauses(store).length, 1, "after the reset time it pauses again");
});

test("a manual resume of a pause with no end holds until quota recovers once", async (t) => {
  const { mem, engine, advance, store } = guarded(t);
  mem.setUsage(usage(engine, 95));
  await tick(engine);
  store.removeRuntime(dispatchPauses(store)[0].id, { by: "alice", reason: "resume" });
  advance(60_000);
  mem.setUsage(usage(engine, 95));
  await tick(engine);
  assert.equal(dispatchPauses(store).length, 0);
  mem.setUsage(usage(engine, 10));
  advance(60_000);
  await tick(engine);
  mem.setUsage(usage(engine, 95));
  advance(60_000);
  await tick(engine);
  assert.equal(dispatchPauses(store).length, 1);
});

test("a maintainer's pause that replaced the engine's is no manual resume: the engine pauses again when it expires", async (t) => {
  const { mem, engine, advance, store } = guarded(t);
  mem.setUsage(usage(engine, 95, inAnHour(engine)));
  await tick(engine);
  const theirs = pause(store, { by: "alice", reason: "freeze", noNew: true, autoResumeOnQuota: false, until: inAnHour(engine, 1_800_000) }).entry;
  advance(60_000);
  mem.setUsage(usage(engine, 95, inAnHour(engine, 3_540_000)));
  await tick(engine);
  assert.deepEqual(dispatchPauses(store).map((e) => e.id), [theirs.id]);
  advance(1_800_000);
  mem.setUsage(usage(engine, 95, inAnHour(engine, 1_740_000)));
  await tick(engine);
  const [entry] = dispatchPauses(store);
  assert.equal(entry.by, "engine", "the engine pauses again once the maintainer's pause is gone");
});

test("a maintainer's extension of the engine pause is kept", async (t) => {
  const { mem, engine, advance, store } = guarded(t);
  mem.setUsage(usage(engine, 95, inAnHour(engine)));
  await tick(engine);
  const [entry] = dispatchPauses(store);
  const longer = inAnHour(engine, 8 * 3_600_000);
  store.extendRuntime(entry.id, longer, { by: "alice" });
  advance(60_000);
  mem.setUsage(usage(engine, 95, inAnHour(engine)));
  await tick(engine);
  assert.equal(dispatchPauses(store)[0].until, longer);
  mem.setUsage(usage(engine, 10));
  advance(60_000);
  await tick(engine);
  assert.equal(dispatchPauses(store)[0].until, longer, "recovery leaves the extended pause alone");
});

test("a failed usage fetch does not keep the engine paused after a provider recovered", async (t) => {
  const { mem, engine, advance, store } = guarded(t);
  mem.setUsage(usage(engine, 95));
  await tick(engine);
  assert.equal(dispatchPauses(store).length, 1);
  store.removeRuntime((e) => e.kind === "pause" && e.provider, { by: "engine", reason: "quota reset" });
  mem.usage = () => { throw new Error("usage unavailable"); };
  advance(60_000);
  await tick(engine);
  assert.equal(dispatchPauses(store).length, 0);
});

test("while the pause stands nothing starts and the supervisor is quiet until its end", async (t) => {
  const { mem, engine, advance, built, store } = guarded(t, { issues: [issue(12, ["Ready", "Size:S"])] });
  const reset = inAnHour(engine);
  mem.setUsage(usage(engine, 95, reset));
  const result = await tick(engine);
  assert.deepEqual(result.started, []);
  assert.deepEqual(result.promoted, []);
  assert.equal(built.length, 0);
  assert.deepEqual(supervisorQuiet(engine, null, engine.now()), { until: reset, reason: "paused", provider: null });
  mem.setUsage(usage(engine, 10));
  advance(30_000);
  await tick(engine);
  assert.equal(dispatchPauses(store).length, 0);
});

test("refreshProviderUsage refreshes a stale cache before resume so syncQuotaPauses writes no second pause and keeps manualRefreshAt/cliUsage (#2073)", async (t) => {
  const { engine, store } = guarded(t);
  const now = engine.now();
  const reset = inAnHour(engine);
  // Configure a pooled provider (agy:gemini) so target->Paseo id mapping is exercised too.
  engine.config = {
    ...engine.config,
    dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"] },
    quota: { ...engine.config.quota, enabled: true, pausePercent: 90 },
  };
  const staleUsage = {
    ...normalizeUsage({
      fetchedAt: new Date(now - 2 * 60_000).toISOString(),
      providers: [
        { providerId: "antigravity", status: "available", fetchedAt: new Date(now - 2 * 60_000).toISOString(), windows: [{ id: "gemini-5h", label: "Gemini 5h", usedPct: 98, resetsAt: reset }] },
        { providerId: "muse", status: "available", fetchedAt: new Date(now - 60_000).toISOString(), windows: [{ id: "5h", label: "5h", usedPct: 12, resetsAt: reset }] },
      ],
      manualRefreshAt: { "rep-agy": now - 2 * 60_000, "rep-codex": now - 3 * 60_000 },
      cliUsage: { muse: { at: now - 60_000, entry: { providerId: "muse", status: "available", windows: [{ id: "5h", label: "5h", usedPct: 12, resetsAt: reset }] } } },
    }, now - 2 * 60_000),
  };
  writeUsage(engine.dir, staleUsage);

  // Without refreshing usage first, clearing the pause and running syncQuotaPauses re-pauses immediately from the stale cache.
  syncQuotaPauses(engine.config, store, readUsage(engine.dir), now);
  assert.equal(store.runtime({ kind: "pause" }).filter((e) => e.provider === "agy:gemini").length, 1);
  resume(store, { provider: "agy:gemini", by: "alice" });
  const repaused = syncQuotaPauses(engine.config, store, readUsage(engine.dir), now);
  assert.equal(repaused.length, 1);
  assert.equal(repaused[0].action, "pause");

  // With refreshProviderUsage: backend receives force: ["antigravity"], writes fresh 0% usage while keeping manualRefreshAt/cliUsage/other providers.
  const seenOpts = [];
  const fakeBackend = {
    async usage(opts) {
      seenOpts.push(opts);
      const isForced = Array.isArray(opts?.force) && opts.force.includes("antigravity");
      return {
        fetchedAt: new Date(now).toISOString(),
        providers: [
          { providerId: "antigravity", status: "available", fetchedAt: new Date(now).toISOString(), windows: [{ id: "gemini-5h", label: "Gemini 5h", usedPct: isForced ? 0 : 98, resetsAt: reset }] },
        ],
        manualRefreshAt: { ...(opts?.lastManualRefreshAt || {}), "rep-agy": now },
      };
    },
  };
  const refreshed = await refreshProviderUsage({ config: engine.config, dir: engine.dir, backend: fakeBackend, provider: "agy", now });
  assert.equal(refreshed.refreshed, true);
  assert.deepEqual(refreshed.over, []);
  assert.deepEqual(seenOpts[0].providers, ["antigravity"]);
  assert.deepEqual(seenOpts[0].force, ["antigravity"]);
  assert.equal(seenOpts[0].lastManualRefreshAt["rep-agy"], now - 2 * 60_000);
  assert.ok(seenOpts[0].cliUsage.muse);

  // Fresh usage.json kept prior manualRefreshAt, cliUsage and other providers.
  const saved = readUsage(engine.dir);
  assert.equal(saved.providers.antigravity.windows[0].usedPct, 0);
  assert.equal(saved.providers.muse.windows[0].usedPct, 12);
  assert.equal(saved.manualRefreshAt["rep-agy"], now);
  assert.equal(saved.manualRefreshAt["rep-codex"], now - 3 * 60_000);
  assert.ok(saved.cliUsage.muse);

  // After clearing the pause, a following syncQuotaPauses writes no new pause.
  resume(store, { provider: "agy:gemini", by: "alice" });
  const after = syncQuotaPauses(engine.config, store, readUsage(engine.dir), now);
  assert.deepEqual(after, []);
  assert.equal(store.runtime({ kind: "pause" }).filter((e) => e.provider === "agy:gemini").length, 0);
});

test("refreshProviderUsage reports over-threshold windows with reset time when still at or above pausePercent (#2073)", async (t) => {
  const { engine } = guarded(t);
  const now = engine.now();
  const reset = inAnHour(engine);
  const fakeBackend = {
    async usage() {
      return {
        fetchedAt: new Date(now).toISOString(),
        providers: [{ providerId: "claude", status: "available", fetchedAt: new Date(now).toISOString(), windows: [{ id: "5h", label: "5h", usedPct: 95, resetsAt: reset }] }],
      };
    },
  };
  const result = await refreshProviderUsage({ config: engine.config, dir: engine.dir, backend: fakeBackend, provider: "claude", now });
  assert.equal(result.refreshed, true);
  assert.equal(result.over.length, 1);
  assert.equal(result.over[0].target, "claude");
  assert.match(result.over[0].detail, /5h 95% >= 90%, resets /);
  assert.equal(result.over[0].resetsAt, Date.parse(reset));
});

test("refreshProviderUsage returns refreshed: false without overwriting usage.json when forced refresh fails (#2073)", async (t) => {
  const { engine } = guarded(t);
  const now = engine.now();
  const reset = inAnHour(engine);
  const priorTs = now - 20 * 60_000;
  writeUsage(engine.dir, normalizeUsage({
    fetchedAt: new Date(priorTs).toISOString(),
    providers: [{ providerId: "claude", status: "available", fetchedAt: new Date(priorTs).toISOString(), windows: [{ id: "5h", label: "5h", usedPct: 95, resetsAt: reset }] }],
    manualRefreshAt: { "rep-claude": priorTs },
  }, priorTs));
  const fakeBackend = {
    async usage() {
      return {
        fetchedAt: new Date(priorTs).toISOString(),
        providers: [{ providerId: "claude", status: "available", fetchedAt: new Date(priorTs).toISOString(), windows: [{ id: "5h", label: "5h", usedPct: 95, resetsAt: reset }] }],
        manualRefreshAt: { "rep-claude": priorTs },
        forced: { refreshed: [], error: "credentials expired" },
      };
    },
  };
  const result = await refreshProviderUsage({ config: engine.config, dir: engine.dir, backend: fakeBackend, provider: "claude", now });
  assert.deepEqual(result, { refreshed: false, reason: "credentials expired" });
  assert.equal(readUsage(engine.dir).manualRefreshAt["rep-claude"], priorTs);
});

test("a pause kept by resume --provider lifts by itself on a lower reading or after resetsAt without maintainer action (#2073)", async (t) => {
  const { engine, store } = guarded(t);
  const now = engine.now();
  const reset = inAnHour(engine, 20 * 60_000);
  const overUsage = normalizeUsage({
    fetchedAt: new Date(now).toISOString(),
    providers: [{ providerId: "claude", status: "available", fetchedAt: new Date(now).toISOString(), windows: [{ id: "5h", label: "5h", usedPct: 95, resetsAt: reset }] }],
  }, now);
  writeUsage(engine.dir, overUsage);
  syncQuotaPauses(engine.config, store, overUsage, now);
  assert.equal(store.runtime({ kind: "pause" }).filter((e) => e.provider === "claude").length, 1);

  // resume --provider refreshes usage, sees 95% >= 90%, and keeps the pause.
  const kept = await refreshProviderUsage({
    config: engine.config,
    dir: engine.dir,
    backend: { usage: async () => ({ fetchedAt: new Date(now).toISOString(), providers: [{ providerId: "claude", status: "available", fetchedAt: new Date(now).toISOString(), windows: [{ id: "5h", label: "5h", usedPct: 95, resetsAt: reset }] }] }) },
    provider: "claude",
    now,
  });
  assert.equal(kept.over.length, 1);
  assert.equal(store.runtime({ kind: "pause" }).filter((e) => e.provider === "claude").length, 1);

  // 1. A later tick reading below pausePercent clears the kept pause automatically.
  const lowUsage = normalizeUsage({
    fetchedAt: new Date(now + 60_000).toISOString(),
    providers: [{ providerId: "claude", status: "available", fetchedAt: new Date(now + 60_000).toISOString(), windows: [{ id: "5h", label: "5h", usedPct: 0, resetsAt: reset }] }],
  }, now + 60_000);
  const clearedByDrop = syncQuotaPauses(engine.config, store, lowUsage, now + 60_000);
  assert.equal(clearedByDrop.length, 1);
  assert.equal(clearedByDrop[0].action, "clear");
  assert.equal(store.runtime({ kind: "pause" }).filter((e) => e.provider === "claude").length, 0);

  // 2. Re-pause and keep: once time passes resetsAt (even before a new reading replaces the window), syncQuotaPauses clears it.
  syncQuotaPauses(engine.config, store, overUsage, now);
  assert.equal(store.runtime({ kind: "pause" }).filter((e) => e.provider === "claude").length, 1);
  const afterReset = Date.parse(reset) + 60_000;
  const clearedByReset = syncQuotaPauses(engine.config, store, overUsage, afterReset);
  assert.equal(clearedByReset.length, 1);
  assert.equal(clearedByReset[0].action, "clear");
  assert.equal(store.runtime({ kind: "pause" }).filter((e) => e.provider === "claude").length, 0);
});

test("supervisorQuiet names the provider for one checked target and none for many targets (#2543, #2628)", (t) => {
  const { engine, store } = guarded(t);
  pause(store, { provider: "claude", by: "test", reason: "quota" });
  engine.config = {
    ...engine.config,
    dispatch: { ...engine.config.dispatch, providers: ["claude"] },
    quota: { ...engine.config.quota, enabled: false },
  };
  const single = supervisorQuiet(engine, { agent: { agentId: "a1", provider: "claude" } }, engine.now());
  assert.ok(single, "one checked target stays quiet");
  assert.equal(single.provider, "claude", "the row names the exhausted provider");

  engine.config = {
    ...engine.config,
    dispatch: { ...engine.config.dispatch, providers: ["claude", "codex"] },
  };
  assert.equal(supervisorQuiet(engine, { agent: { agentId: "a1", provider: "claude" } }, engine.now()), null, "not quiet while another candidate is available");

  pause(store, { provider: "codex", by: "test", reason: "quota" });
  const manyWithAgent = supervisorQuiet(engine, { agent: { agentId: "a1", provider: "claude" } }, engine.now());
  assert.ok(manyWithAgent, "all candidates unavailable enters quiet");
  assert.equal(manyWithAgent.provider, null, "multiple candidates name no single provider");
  const many = supervisorQuiet(engine, null, engine.now());
  assert.ok(many, "many checked targets stay quiet");
  assert.equal(many.provider, null, "the row names no provider without one target");
});

test("supervisorQuiet ignores engine-agent and unbound autopilot claims while exempting maintainer chats (#2628 AC-1, AC-3)", (t) => {
  const { engine, store } = guarded(t);
  const now = engine.now();
  const until = inAnHour(engine);
  pause(store, { provider: "claude", by: "test", reason: "quota", until });
  engine.config = {
    ...engine.config,
    dispatch: { ...engine.config.dispatch, providers: ["claude"] },
    quota: { ...engine.config.quota, enabled: false },
  };

  // Engine's own supervisor agent holds a fresh claim after running `apm-flow supervisor start`.
  editSession(engine.dir, (cur) => ({ ...(cur ?? {}), agent: { kind: "memory", agentId: "eng-1", provider: "claude" } }), now);
  assert.equal(claimSession(engine.dir, { now, paseoAgentId: "eng-1" }).ok, true);
  assert.deepEqual(
    supervisorQuiet(engine, { agent: { agentId: "eng-1", provider: "claude" } }, now),
    { until, reason: "paused", provider: "claude" },
    "engine-agent claim must not hide candidate quiet period",
  );

  // Engine-wide quota dispatch pause with engine-agent claim must also return quiet.
  store.addRuntime({ kind: "pause", noNew: true, by: "engine", reason: "quota: all providers exhausted", until });
  assert.deepEqual(
    supervisorQuiet(engine, { agent: { agentId: "eng-1", provider: "claude" } }, now),
    { until, reason: "paused", provider: null },
    "engine-agent claim must not bypass engine-wide quota dispatch pause",
  );

  // Unbound session holding a fresh claim in autopilot must not hide quiet period.
  assert.equal(claimSession(engine.dir, { now, force: true, paseoAgentId: "stranger-chat" }).ok, true);
  setMode(engine.dir, "autopilot", { by: "alice", now });
  assert.deepEqual(
    supervisorQuiet(engine, { agent: { agentId: "eng-1", provider: "claude" } }, now),
    { until, reason: "paused", provider: null },
    "unbound autopilot claim must not hide quiet period",
  );

  // Maintainer's own fresh claiming chat in copilot stays exempt.
  setMode(engine.dir, "copilot", { by: "alice", now });
  assert.equal(supervisorQuiet(engine, { agent: { agentId: "eng-1", provider: "claude" } }, now), null);

  // Maintainer's --bind-claim chat in autopilot stays exempt.
  const bound = bindClaimedAgent(engine.dir, { by: "alice", now });
  assert.equal(bound.ok, true);
  assert.equal(supervisorQuiet(engine, { agent: { agentId: "eng-1", provider: "claude" } }, now), null);
});
