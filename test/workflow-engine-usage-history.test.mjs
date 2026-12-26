// The usage history the engine keeps for the panel's burn speed (workflow/lib/engine/quota.mjs, docs/design.md 9.2a).
import assert from "node:assert/strict";
import test from "node:test";
import { memoryState } from "../workflow/lib/engine/state/index.mjs";
import { KEEP_MS, normalizeUsage, readUsageHistory, recordUsageHistory, refreshQuota, SAMPLE_EVERY_MS } from "../workflow/lib/engine/quota.mjs";

const T0 = Date.parse("2026-12-06T10:00:00Z");
const MIN = 60_000;
const report = (at, windows, providerId = "claude", plan) => normalizeUsage({ providers: [{ providerId, status: "ok", fetchedAt: new Date(at).toISOString(), windows, ...(plan !== undefined ? { plan } : {}) }] }, at);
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

test("windows without a number get no sample; samples older than 12 hours are removed", () => {
  const state = memoryState();
  recordUsageHistory(state, report(T0, [w(10), { id: "x", label: "x", usedPct: null, resetsAt: null }]), T0);
  assert.deepEqual(samples(state, "claude", "x"), []);
  const later = T0 + KEEP_MS + MIN;
  recordUsageHistory(state, report(later, [w(20)]), later);
  assert.deepEqual(samples(state), [{ at: later, usedPercent: 20 }]);
});

test("a sample 11 h old is kept and a sample 13 h old is dropped", () => {
  const state = memoryState();
  recordUsageHistory(state, report(T0, [w(10)]), T0);
  const eleven = T0 + 11 * 60 * MIN;
  recordUsageHistory(state, report(eleven, [w(20)]), eleven);
  assert.deepEqual(samples(state).map((s) => s.at), [T0, eleven]);
  const late = eleven + 13 * 60 * MIN + MIN;
  recordUsageHistory(state, report(late, [w(30)]), late);
  assert.deepEqual(samples(state), [{ at: late, usedPercent: 30 }]);
});

test("a drop in usage (a reset) discards the earlier samples of that window", () => {
  const state = memoryState();
  recordUsageHistory(state, report(T0, [w(80)]), T0);
  recordUsageHistory(state, report(T0 + 6 * MIN, [w(90)]), T0 + 6 * MIN);
  recordUsageHistory(state, report(T0 + 7 * MIN, [w(2)]), T0 + 7 * MIN);
  assert.deepEqual(samples(state), [{ at: T0 + 7 * MIN, usedPercent: 2 }]);
});

test("the reported plan is stored and read back; usage-history.json stays v: 1", () => {
  const state = memoryState();
  const next = recordUsageHistory(state, report(T0, [w(10)], "claude", "Team 5x"), T0);
  assert.equal(next.v, 1);
  assert.equal(next.providers.claude.plan, "Team 5x");
  assert.equal(readUsageHistory(state).providers.claude.plan, "Team 5x");
});

test("a plan switch drops all of the provider's earlier samples", () => {
  const state = memoryState();
  recordUsageHistory(state, report(T0, [w(10), w(5, "7d")], "claude", "Plan A"), T0);
  const t1 = T0 + 6 * MIN;
  recordUsageHistory(state, report(t1, [w(20), w(6, "7d")], "claude", "Plan A"), t1);
  assert.equal(samples(state).length, 2);
  const t2 = T0 + 12 * MIN;
  const next = recordUsageHistory(state, report(t2, [w(30)], "claude", "Plan B"), t2);
  assert.equal(next.providers.claude.plan, "Plan B");
  assert.deepEqual(samples(state), [{ at: t2, usedPercent: 30 }]);
  assert.deepEqual(samples(state, "claude", "7d"), []);
});

test("a missing plan on either side is not a switch", () => {
  const withStored = memoryState();
  recordUsageHistory(withStored, report(T0, [w(10)], "claude", "Plan A"), T0);
  const t1 = T0 + 6 * MIN;
  recordUsageHistory(withStored, report(t1, [w(20)], "claude"), t1);
  assert.deepEqual(samples(withStored).map((s) => s.at), [T0, t1]);
  assert.equal(readUsageHistory(withStored).providers.claude.plan, "Plan A");

  const withReport = memoryState();
  recordUsageHistory(withReport, report(T0, [w(10)], "claude"), T0);
  const t2 = T0 + 6 * MIN;
  recordUsageHistory(withReport, report(t2, [w(20)], "claude", "Plan B"), t2);
  assert.deepEqual(samples(withReport).map((s) => s.at), [T0, t2]);
  assert.equal(readUsageHistory(withReport).providers.claude.plan, "Plan B");
});

test("a plan change on a report that is not new keeps the stored samples", () => {
  const state = memoryState();
  recordUsageHistory(state, report(T0, [w(10)], "claude", "Plan A"), T0);
  // An error report with a new fetchedAt and a different plan is not new: samples stay under plan A.
  const err = normalizeUsage({ providers: [{ providerId: "claude", status: "error", fetchedAt: new Date(T0 + 6 * MIN).toISOString(), plan: "Plan B", windows: [{ id: "5h", label: "5h", usedPct: 50, resetsAt: null }] }] }, T0 + 6 * MIN);
  recordUsageHistory(state, err, T0 + 6 * MIN);
  assert.deepEqual(samples(state), [{ at: T0, usedPercent: 10 }]);
  assert.equal(readUsageHistory(state).providers.claude.plan, "Plan A");
  // An unchanged fetchedAt with a different plan is not new either.
  recordUsageHistory(state, report(T0, [w(60)], "claude", "Plan B"), T0 + 12 * MIN);
  assert.deepEqual(samples(state), [{ at: T0, usedPercent: 10 }]);
  assert.equal(readUsageHistory(state).providers.claude.plan, "Plan A");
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
  const { usageFromReports } = await import("../workflow/lib/engine/backends/test-support.mjs");
  const { usageFor } = await import("../workflow/lib/engine/quota.mjs");
  const win = { id: "five_hour", label: "Session", usedPct: 20, resetsAt: new Date(T0 + 60 * MIN).toISOString() };
  const usage = normalizeUsage(usageFromReports({ reports: [
    { sourceId: "claude", fetchedAt: new Date(T0).toISOString(), report: { status: "available", planLabel: "Team 5x", windows: [win] } },
    { sourceId: "codex", fetchedAt: new Date(T0).toISOString(), report: { status: "available", windows: [win] } },
  ] }), T0);
  assert.equal(usageFor({}, usage, "claude", T0)?.plan, "Team 5x");
  assert.equal(usageFor({}, usage, "codex", T0)?.plan, null);
});
