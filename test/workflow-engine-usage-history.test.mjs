// The usage history the engine keeps for the panel's burn speed (workflow/lib/engine/quota.mjs, docs/design.md 9.2a).
import assert from "node:assert/strict";
import test from "node:test";
import { memoryState } from "../workflow/lib/engine/state/index.mjs";
import { KEEP_MS, normalizeUsage, readUsageHistory, recordUsageHistory, refreshQuota, SAMPLE_EVERY_MS } from "../workflow/lib/engine/quota.mjs";

const T0 = Date.parse("2026-12-06T10:00:00Z");
const MIN = 60_000;
const report = (at, windows, providerId = "claude") => normalizeUsage({ providers: [{ providerId, status: "ok", fetchedAt: new Date(at).toISOString(), windows }] }, at);
const w = (usedPct, id = "5h") => ({ id, label: id, usedPct, resetsAt: null });
const samples = (state, id = "claude", win = "5h") => readUsageHistory(state).providers[id]?.windows?.[win] ?? [];

test("a new report adds one sample per window, only when 5 minutes have passed since the last one", () => {
  const state = memoryState();
  recordUsageHistory(state, report(T0, [w(10), w(3, "7d")]), T0);
  assert.deepEqual(samples(state), [{ at: T0, usedPercent: 10 }]);
  assert.deepEqual(samples(state, "claude", "7d"), [{ at: T0, usedPercent: 3 }]);
  // The same report again (same fetchedAt): nothing added.
  recordUsageHistory(state, report(T0, [w(11), w(3, "7d")]), T0 + MIN);
  assert.equal(samples(state).length, 1);
  // A new report under 5 minutes after the last sample: no sample.
  recordUsageHistory(state, report(T0 + 2 * MIN, [w(12)]), T0 + 2 * MIN);
  assert.equal(samples(state).length, 1);
  // At 5 minutes: a sample, stamped with the report's fetchedAt (not the tick time).
  recordUsageHistory(state, report(T0 + SAMPLE_EVERY_MS, [w(14)]), T0 + SAMPLE_EVERY_MS + 30_000);
  assert.deepEqual(samples(state).map((s) => [s.at, s.usedPercent]), [[T0, 10], [T0 + SAMPLE_EVERY_MS, 14]]);
});

test("windows without a number get no sample; samples older than 60 minutes are removed", () => {
  const state = memoryState();
  recordUsageHistory(state, report(T0, [w(10), { id: "x", label: "x", usedPct: null, resetsAt: null }]), T0);
  assert.deepEqual(samples(state, "claude", "x"), []);
  const later = T0 + KEEP_MS + MIN;
  recordUsageHistory(state, report(later, [w(20)]), later);
  assert.deepEqual(samples(state), [{ at: later, usedPercent: 20 }]);
});

test("a drop in usage (a reset) discards the earlier samples of that window", () => {
  const state = memoryState();
  recordUsageHistory(state, report(T0, [w(80)]), T0);
  recordUsageHistory(state, report(T0 + 6 * MIN, [w(90)]), T0 + 6 * MIN);
  recordUsageHistory(state, report(T0 + 7 * MIN, [w(2)]), T0 + 7 * MIN);
  assert.deepEqual(samples(state), [{ at: T0 + 7 * MIN, usedPercent: 2 }]);
});

test("a missing or corrupt history reads as empty; the quota step still runs", async () => {
  const state = memoryState();
  assert.deepEqual(readUsageHistory(state), { v: 1, providers: {} });
  state.doc("usage-history").set({ v: 7, junk: true });
  assert.deepEqual(readUsageHistory(state), { v: 1, providers: {} });
  state.doc("usage-history").set({ v: 1, providers: { claude: { windows: { "5h": "garbage" } } } });
  recordUsageHistory(state, report(T0, [w(10)]), T0);
  assert.deepEqual(samples(state), [{ at: T0, usedPercent: 10 }]);

  // refreshQuota never fails on a history that cannot be written.
  const broken = memoryState();
  const realDoc = broken.doc.bind(broken);
  broken.doc = (name) => {
    if (name === "usage-history") throw new Error("disk full");
    return realDoc(name);
  };
  const engine = {
    now: () => T0, dir: null, state: broken, dryRun: true, config: { quota: {}, dispatch: { roles: {} } }, store: null,
    backends: { b: { usage: async () => ({ fetchedAt: new Date(T0).toISOString(), providers: [] }) } },
  };
  await assert.doesNotReject(refreshQuota(engine));
});

test("the plan a provider reports (Team 5x, plus) travels from the report to the panel's quota; none stays null", async () => {
  const { usageFromReports } = await import("../workflow/lib/engine/backends/paseo.mjs");
  const { usageFor } = await import("../workflow/lib/engine/quota.mjs");
  const win = { id: "five_hour", label: "Session", usedPct: 20, resetsAt: new Date(T0 + 60 * MIN).toISOString() };
  const usage = normalizeUsage(usageFromReports({ reports: [
    { sourceId: "claude", fetchedAt: new Date(T0).toISOString(), report: { status: "available", planLabel: "Team 5x", windows: [win] } },
    { sourceId: "codex", fetchedAt: new Date(T0).toISOString(), report: { status: "available", windows: [win] } },
  ] }), T0);
  assert.equal(usageFor({}, usage, "claude", T0)?.plan, "Team 5x");
  assert.equal(usageFor({}, usage, "codex", T0)?.plan, null);
});
