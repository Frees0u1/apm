// The Stats view's KPI helpers (client/stats-kpis.ts): tile values, change figures, the trend path and the view's state.
import assert from "node:assert/strict";
import { test } from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { deliveryStatsSchema, type AgentStats, type DeliveryStats } from "../shared/stats.ts";
import { t } from "../client/i18n/index.ts";
import { checkoutSourceText, kpiScaled, kpis, kpiText, statsState, trendPath, updatedText } from "../client/stats-kpis.ts";

const delivery = (o: Partial<DeliveryStats> = {}): DeliveryStats => ({
  window: { since: "2026-12-01T00:00:00Z", until: "2026-12-08T00:00:00Z" },
  previous: { since: "2026-11-24T00:00:00Z", until: "2026-12-01T00:00:00Z", merged: 4, cycleMedianMs: 7_200_000, cycleN: 4, firstPassRate: 0.5, findingsPerPr: 2 },
  merged: 6, cycleMedianMs: 3_600_000, cycleN: 6, firstPassRate: 0.75, findingsPerPr: 1.5,
  change: { merged: 2, cycleMedianMs: -3_600_000, firstPassRate: 0.25, findingsPerPr: -0.5 },
  series: [{ day: "2026-12-01", merged: 1, cycleMedianMs: null, firstPassRate: null, findingsPerPr: null }, { day: "2026-12-02", merged: 2, cycleMedianMs: 1, firstPassRate: 1, findingsPerPr: 0 }],
  byAgent: [], ...o,
});
const stats = (o: Partial<AgentStats>): AgentStats => ({
  status: "ok", checkout: "/x", computedAt: "2026-12-08T00:00:00Z", since: "2026-12-01T00:00:00Z",
  totals: { key: "total", runs: 1, activeMs: 0, messages: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 }, costUsd: 0, unpriced: false },
  byRole: [], byIssue: { rows: [], total: 0 }, unpriced: false, permissions: null, delivery: delivery(), ...o,
});

test("tiles: text, signed change and whether it is an improvement (lower is better for time and findings)", () => {
  const [m, c, f, r] = kpis(delivery(), t);
  assert.deepEqual([m.text, m.change, m.good], ["6", "+2", true]);
  assert.deepEqual([c.text, c.change, c.good], ["1h", "−1h", true]);
  assert.deepEqual([f.text, f.change, f.good], ["75%", "+25 pts", true]);
  assert.deepEqual([r.text, r.change, r.good], ["1.5 / PR", "−0.5", true]);
  assert.equal(kpis(delivery({ change: { merged: -1, cycleMedianMs: 60_000, firstPassRate: 0, findingsPerPr: 0.5 } }), t)[0].good, false);
  assert.deepEqual(kpis(delivery({ change: { merged: -1, cycleMedianMs: 60_000, firstPassRate: 0, findingsPerPr: 0.5 } }), t).map((k) => k.change), ["−1", "+1m", "±0", "+0.5"]);
});

test("tiles: change figures are hidden when the previous window has no merged PR, or a side is null", () => {
  const none = kpis(delivery({ previous: { ...delivery().previous, merged: 0 } }), t);
  assert.ok(none.every((k) => k.change === null && k.good === null));
  const nulls = kpis(delivery({ cycleMedianMs: null, change: { ...delivery().change, cycleMedianMs: null } }), t);
  assert.deepEqual([nulls[1].text, nulls[1].value, nulls[1].change], ["–", null, null]);
});

test("tiles: a change smaller than the tile can show is ±0 and neither good nor bad", () => {
  const k = kpis(delivery({ change: { merged: 0, cycleMedianMs: -20_000, firstPassRate: 0.003, findingsPerPr: -0.04 } }), t);
  assert.deepEqual(k.map((x) => x.change), ["±0", "±0", "±0", "±0"]);
  assert.ok(k.every((x) => x.good === null));
  const edge = kpis(delivery({ change: { merged: 1, cycleMedianMs: -30_000, firstPassRate: 0.005, findingsPerPr: -0.05 } }), t);
  assert.deepEqual(edge.map((x) => x.change), ["+1", "−1m", "+1 pts", "−0.1"]);
});

test("tiles: the animated integer round-trips to the tile text", () => {
  assert.equal(kpiText("merged", kpiScaled("merged", 6), t), "6");
  assert.equal(kpiText("cycleMedianMs", kpiScaled("cycleMedianMs", 5_400_000), t), "1.5h");
  assert.equal(kpiText("firstPassRate", kpiScaled("firstPassRate", 0.333), t), "33%");
  assert.equal(kpiText("findingsPerPr", kpiScaled("findingsPerPr", 1.5), t), "1.5 / PR");
});

test("trend path: bridges null gaps continuously, draws flat series at midpoint, and hides fewer than two points", () => {
  assert.equal(trendPath([], 100, 20), "");
  assert.equal(trendPath([null, null], 100, 20), "");
  assert.equal(trendPath([5], 100, 20), "");
  assert.equal(trendPath([null, 4, null], 100, 20), "");
  const bridged = trendPath([1, null, 3], 100, 20);
  assert.equal(bridged, "M2 18 L98 2", "non-null points connect across null gaps at their true day x-positions");
  assert.equal((bridged.match(/M/g) ?? []).length, 1);
  assert.ok(!bridged.includes("NaN"));
  const multiGap = trendPath([null, 2, null, 4, null, 3, null], 100, 20);
  assert.equal((multiGap.match(/M/g) ?? []).length, 1);
  assert.equal((multiGap.match(/L/g) ?? []).length, 2);
  assert.ok(!multiGap.includes("NaN"));
  assert.equal(trendPath([2, 2, 2], 100, 20), "M2 10 L50 10 L98 10", "a flat series is a middle line");
  assert.equal(trendPath([2, null, 2], 100, 20), "M2 10 L98 10", "a flat series with a null gap stays a middle line");
});

test("updated text: just now under a minute, else the age", () => {
  const now = Date.parse("2026-01-01T00:10:00Z");
  const ago = (s: number) => new Date(now - s * 1000).toISOString();
  assert.equal(updatedText(ago(0), t, now), "Updated just now");
  assert.equal(updatedText(ago(59), t, now), "Updated just now");
  assert.equal(updatedText(ago(120), t, now), "Updated 2m ago");
});

test("the checkout source line says how the checkout was found", () => {
  assert.equal(checkoutSourceText({ path: "/x", source: "settings" }, t), "Path you set");
  assert.equal(checkoutSourceText({ path: "/x", source: "registry" }, t), "From this machine's repository list");
  assert.equal(checkoutSourceText({ path: "/x", source: "workspace" }, t), "From the Paseo workspace");
  assert.equal(checkoutSourceText({ path: null, source: null }, t), "No checkout found on this host");
  assert.equal(checkoutSourceText(undefined, t), "No checkout found on this host");
});

test("trend path makes SVG the host accepts", () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 112 28"><path d="${trendPath([1, null, 3, 2], 112, 28)}" fill="none" stroke="#888888" stroke-width="1.5"/></svg>`;
  assert.equal(findSvgIconProblem(svg), null);
  const flatSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 112 28"><path d="${trendPath([4, null, 4], 112, 28)}" fill="none" stroke="#888888" stroke-width="1.5" stroke-linecap="round"/></svg>`;
  assert.equal(findSvgIconProblem(flatSvg), null);
});

test("state: merges without transcript runs are not empty; All time and an older CLI say why there is no delivery", () => {
  const zero = { ...stats({}).totals, runs: 0 };
  assert.equal(statsState(stats({ totals: zero, delivery: delivery({ merged: 0, previous: { ...delivery().previous, merged: 2 } }) })), "ready");
  assert.equal(statsState(stats({ totals: zero, delivery: delivery({ merged: 3 }) })), "ready");
  assert.equal(statsState(stats({ totals: zero, delivery: delivery({ merged: 0, previous: { ...delivery().previous, merged: 0 }, byAgent: [] }) })), "empty");
  assert.equal(statsState(stats({ totals: zero, delivery: null })), "empty");
  assert.equal(statsState(stats({ delivery: null, since: null })), "all-time");
  // All time with no transcript run (agy only) is not "empty": the 7-day view may show merges.
  assert.equal(statsState(stats({ totals: zero, delivery: null, since: null })), "all-time");
  assert.equal(statsState(stats({ delivery: null })), "no-delivery");
  assert.equal(statsState(stats({})), "ready");
});

test("an older CLI's by-agent rows (no cost, tokens or unpriced) still parse", () => {
  const old = { ...delivery(), byAgent: [{ agent: "a", prs: 1, merged: 1, reviseRounds: 0, medianMs: null }] };
  const parsed = deliveryStatsSchema.safeParse(old);
  assert.equal(parsed.success, true);
  assert.equal(deliveryStatsSchema.safeParse({ ...old, byAgent: [{ ...old.byAgent[0], costUsd: null, tokens: null, unpriced: null }] }).success, true);
});
