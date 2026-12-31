// The Stats view's KPI helpers (client/stats-kpis.ts): tile values, change figures, the trend path and the view's state.
import assert from "node:assert/strict";
import { test } from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { deliveryStatsSchema, type AgentStats, type DeliveryStats } from "../shared/stats.ts";
import { t } from "../client/i18n/index.ts";
import { barsText, checkoutSourceText, dayLabel, deliveryDays, heroTiles, issuesShown, kpiScaled, kpis, kpiText, labelWithDefinition, mergeIssueRows, statsState, tipContent, tipText, trendPath, updatedText } from "../client/stats-kpis.ts";
import type { IssueRow } from "../shared/stats.ts";
import { setLanguage } from "../client/i18n/index.ts";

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

const row = (day: string, merged: number, cycleMedianMs: number | null, firstPassRate: number | null, findingsPerPr: number | null) => ({ day, merged, cycleMedianMs, firstPassRate, findingsPerPr });
const days = { timeZone: "Asia/Tokyo", rows: [row("2026-12-01", 1, null, null, null), row("2026-12-02", 0, null, null, null), row("2026-12-03", 5, 3_600_000, 0.8, 1)] };

test("tiles: the trend is the zone days; an older CLI (no days) has none, and UTC days are not shown as zone days", () => {
  assert.deepEqual(kpis(delivery(), t)[0].trend, [], "series (UTC days) is not a trend");
  const withDays = kpis(delivery({ days }), t);
  assert.deepEqual(withDays[0].trend, [1, 0, 5]);
  assert.deepEqual(withDays[1].trend, [null, null, 3_600_000]);
});

test("hero row: four tiles with the denominator line, and the cost tile in place of the totals strip", () => {
  const tot = { ...stats({}).totals, runs: 142, costUsd: 33.5, activeMs: 31 * 36e5 + 12 * 6e4, tokens: { input: 1e6, output: 0, cacheRead: 96_900_000, cacheWrite: 0, cacheWrite1h: 0 } };
  const tiles = heroTiles(stats({ totals: tot }), "7d", t);
  assert.deepEqual(tiles.map((k) => k.key), ["merged", "cycleMedianMs", "firstPassRate", "cost"]);
  assert.deepEqual(tiles.map((k) => k.denom), ["in the last 7 days", "of 6 merged PRs", "of 6 merged PRs", "142 runs"]);
  assert.deepEqual([tiles[3].text, tiles[3].sub, tiles[3].change], ["$33.50", "97.9M tokens · 31h12m active", null]);
  assert.equal(heroTiles(stats({ totals: tot }), "yesterday", t)[0].denom, "yesterday");
  assert.equal(heroTiles(stats({ totals: { ...tot, unpriced: true } }), "7d", t)[3].text, "$33.50*");
});

test("hero row: cycle time names the PRs with a start time when fewer than the merged ones have it", () => {
  const tiles = heroTiles(stats({ delivery: delivery({ merged: 9, cycleN: 8 }) }), "7d", t);
  assert.equal(tiles[1].denom, "of 8 PRs with a start time");
  assert.equal(tiles[2].denom, "of 9 merged PRs");
  assert.equal(heroTiles(stats({ delivery: delivery({ merged: 1, cycleN: 1 }) }), "7d", t)[1].denom, "of 1 merged PR");
});

test("hero row: a missing figure is a dash with its reason, never 0", () => {
  const none = delivery({ merged: 0, cycleMedianMs: null, cycleN: 0, firstPassRate: null, findingsPerPr: null, change: { merged: 0, cycleMedianMs: null, firstPassRate: null, findingsPerPr: null } });
  const noRuns = { ...stats({}).totals, runs: 0 };
  const tiles = heroTiles(stats({ delivery: none, totals: noRuns }), "7d", t);
  assert.deepEqual(tiles.map((k) => k.text), ["0", "–", "–", "–"]);
  assert.deepEqual(tiles.map((k) => k.value), [0, null, null, null]);
  assert.deepEqual(tiles.slice(1).map((k) => k.denom), ["No merged PR", "No merged PR", "No transcript runs"]);
  assert.equal(tiles[3].sub, null);
});

test("hero row: an older CLI with no delivery figures leaves the cost tile alone", () => {
  assert.deepEqual(heroTiles(stats({ delivery: null }), "7d", t).map((k) => k.key), ["cost"]);
});

test("delivery by day: four rows with the zone days, Last day keeps Reviewer findings only, an older CLI has no section", () => {
  const model = deliveryDays(delivery({ days }), "7d", t)!;
  assert.deepEqual(model.rows.map((r) => [r.key, r.chart]), [["merged", "bars"], ["cycleMedianMs", "line"], ["firstPassRate", "line"], ["findingsPerPr", "line"]]);
  assert.deepEqual(model.days, ["2026-12-01", "2026-12-02", "2026-12-03"]);
  assert.deepEqual(model.rows[0].points, [1, 0, 5]);
  assert.equal(model.empty, false);
  const day = deliveryDays(delivery({ days }), "yesterday", t)!;
  assert.deepEqual(day.rows.map((r) => [r.key, r.chart, r.text, r.change]), [["findingsPerPr", null, "1.5 / PR", "−0.5"]]);
  assert.equal(deliveryDays(delivery({ days, merged: 0 }), "7d", t)!.empty, true, "no merged PR: one empty line");
  assert.equal(deliveryDays(delivery(), "7d", t), null, "no days: the section is not shown");
});

test("delivery by day: the bars read every day, and a day label has no year", () => {
  assert.equal(dayLabel("2026-12-23", "en"), "Dec 23");
  assert.equal(barsText(["2026-12-23", "2026-12-24", "2026-12-25"], [1, 0, null], "en"), "Dec 23 1, Dec 24 0, Dec 25 0");
});

test("trend path: with slots each point sits at the middle of its own slot, so a line meets the bar of its day", () => {
  assert.equal(trendPath([1, 3], 100, 20, true), "M25 18 L75 2");
  assert.equal(trendPath([1, null, 3, null], 100, 20, true), "M12.5 18 L62.5 2");
});

const issue = (n: number | null): IssueRow => ({ key: n === null ? "-" : `#${n}`, issue: n, title: null, runs: 1, activeMs: 0, messages: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 }, costUsd: 1, unpriced: false });

test("by issue: Show more adds the numbered rows and keeps one No issue row last", () => {
  const first = [issue(5), issue(4), issue(null)];
  assert.deepEqual(mergeIssueRows(first, []).map((r) => r.issue), [5, 4, null]);
  assert.deepEqual(mergeIssueRows(first, [issue(3), issue(2)]).map((r) => r.issue), [5, 4, 3, 2, null]);
  assert.deepEqual(mergeIssueRows([issue(5)], [issue(4)]).map((r) => r.issue), [5, 4], "no run without an issue: no row");
  assert.equal(issuesShown(mergeIssueRows(first, [issue(3)])), 3, "the offset of the next page and the count of the header");
});

test("info tips: the window line follows the selected window; the text holds every part", () => {
  assert.equal(tipContent("merged", "7d", t).window, "The 7 days up to the read cutoff. Change: against the 7 days before.");
  assert.equal(tipContent("merged", "yesterday", t).window, "The last calendar day. Change: against the day before.");
  assert.equal(tipContent("cost", "30d", t).window, "The 30 days up to the read cutoff. Only activity inside it counts. No change figure.");
  assert.match(tipContent("delivery", "7d", t).window, /first and the last day can be partial/);
  assert.match(tipContent("cost", "7d", t).counts, /partly priced: add the model under stats\.prices/);
  const c = tipContent("firstPass", "7d", t);
  assert.equal(tipText(c, t), `${c.counts} ${c.source} ${c.window} ${c.denominator}`);
  assert.equal(c.title, "First-pass verifier");
  setLanguage("zh-CN");
  try { assert.match(tipContent("merged", "7d", t).window, /前的 7 天|之前的 7 天/); } finally { setLanguage("en"); }
});

test("accessible labels: a By agent row and the permission flow hold the definition of their tip", () => {
  for (const tip of ["byAgent", "permissions"] as const) {
    const label = labelWithDefinition("figure text", tip, "7d", t);
    assert.ok(label.startsWith("figure text"), "the figure first");
    assert.ok(label.includes(tipText(tipContent(tip, "7d", t), t)), `${tip}: the definition follows`);
  }
  assert.notEqual(labelWithDefinition("x", "byAgent", "7d", t), labelWithDefinition("x", "byAgent", "30d", t), "the window line follows the window");
});

test("an older CLI's by-agent rows (no cost, tokens or unpriced) still parse", () => {
  const old = { ...delivery(), byAgent: [{ agent: "a", prs: 1, merged: 1, reviseRounds: 0, medianMs: null }] };
  const parsed = deliveryStatsSchema.safeParse(old);
  assert.equal(parsed.success, true);
  assert.equal(deliveryStatsSchema.safeParse({ ...old, byAgent: [{ ...old.byAgent[0], costUsd: null, tokens: null, unpriced: null }] }).success, true);
});
