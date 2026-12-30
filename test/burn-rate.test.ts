// The quota speed the board's speed gauge draws from (shared/burn-rate.ts).
import assert from "node:assert/strict";
import test from "node:test";
import * as burnRate from "../shared/burn-rate.ts";
import { HEAT_STOPS_PER_MINUTE, currentSpeed, exhaustionEstimate, formatDurationMs, isFableWindow, isSessionWindow, isWeeklyWindow, perHour, poolName, providerSpeeds, speedHeat, speedHourText, speedLabel, speedSeries, speedText, windowExhaustionMs, windowLengthMs, windowSpeed, windowSpeedValue } from "../shared/burn-rate.ts";
import { panelSchema, type ProviderBlock } from "../shared/panel.ts";

const H = 3600_000;
const NOW = Date.parse("2026-12-06T10:00:00Z");
const at = (ms: number) => new Date(NOW + ms).toISOString();
type Win = { id: string | null; name: string; usedPercent: number | null; resetsAt: string | null };
const block = (name: string, allowed: boolean, windows: Win[]): ProviderBlock =>
  ({ name, allowed, running: [], pause: null, quota: { error: null, windows }, status: null });

test("window length comes from the id or the name; unknown is null", () => {
  assert.equal(windowLengthMs({ id: "five_hour", name: "Session" }), 5 * H);
  assert.equal(windowLengthMs({ id: "5h", name: "5h" }), 5 * H);
  assert.equal(windowLengthMs({ id: "seven_day", name: "Weekly" }), 7 * 24 * H);
  assert.equal(windowLengthMs({ id: "7d", name: "7d" }), 7 * 24 * H);
  assert.equal(windowLengthMs({ id: "monthly", name: "Month" }), null);
  assert.equal(windowLengthMs({ name: "5h" }), 5 * H);
});

test("the ratio, trend, band and projection of the old speed are gone", () => {
  for (const name of ["BURN_BANDS", "bandOf", "windowPace", "ratioText", "worstSpeedBand", "MIN_ELAPSED"]) assert.equal(name in burnRate, false, name);
});

test("the panel parses a window with and without its id", () => {
  const w = panelSchema.shape.providers.element.shape.quota.unwrap().shape.windows.element;
  assert.equal(w.parse({ id: "5h", name: "5h", usedPercent: 1, resetsAt: null }).id, "5h");
  assert.equal(w.parse({ name: "5h", usedPercent: 1, resetsAt: null }).id, undefined);
});

test("the panel parses a window with and without history", () => {
  const w = panelSchema.shape.providers.element.shape.quota.unwrap().shape.windows.element;
  const base = { name: "5h", usedPercent: 10, resetsAt: null };
  assert.equal(w.parse(base).history, undefined);
  assert.deepEqual(w.parse({ ...base, history: [{ at: NOW, usedPercent: 10 }] }).history, [{ at: NOW, usedPercent: 10 }]);
});

// currentSpeed: the %/min rise over the recent readings (docs/design.md 9.2a).
const MIN = 60_000;
const near = (x: number | null | undefined) => (x == null ? x : Math.round(x * 1e6) / 1e6);
const hist = (...rows: [number, number][]) => rows.map(([minAgo, usedPercent]) => ({ at: NOW - minAgo * MIN, usedPercent }));
const speedWin = (usedPercent: number | null, history: { at: number; usedPercent: number }[], resetsAt: string | null = at(2 * H)) => ({ usedPercent, resetsAt, history });

test("currentSpeed: the rise since the oldest reading of the last 15 minutes, in %/min", () => {
  // 10 -> 40 over 10 minutes: 3 %/min.
  const s = currentSpeed(speedWin(40, hist([10, 10], [5, 25], [0, 40])), NOW)!;
  assert.deepEqual(Object.keys(s), ["perMinute"]);
  assert.equal(near(s.perMinute), 3);
  // The 15 minutes count back from the newest reading: a reading 20 minutes before it is outside the span.
  const span = currentSpeed(speedWin(40, hist([20, 0], [10, 20], [0, 40])), NOW)!;
  assert.equal(near(span.perMinute), 2);
});

test("currentSpeed: the example from the live history, 17% to 23% in 11.6 minutes, is about 0.52 %/min", () => {
  const s = currentSpeed(speedWin(23, hist([11.6, 17], [0, 23])), NOW)!;
  assert.equal(Math.round(s.perMinute * 100) / 100, 0.52);
  // a full window lasts about 3.2 h at this speed
  assert.equal(Math.round((100 / s.perMinute / 60) * 10) / 10, 3.2);
});

test("currentSpeed: idle is 0; too few readings or a stale newest reading is null", () => {
  const idle = currentSpeed(speedWin(40, hist([10, 40], [0, 40])), NOW)!;
  assert.equal(idle.perMinute, 0);
  assert.equal(currentSpeed(speedWin(40, hist([0, 40])), NOW), null);
  assert.equal(currentSpeed(speedWin(40, []), NOW), null);
  assert.equal(currentSpeed({}, NOW), null);
  assert.equal(currentSpeed(speedWin(40, hist([41, 10], [21, 40])), NOW), null, "newest reading over 20 minutes old");
  assert.notEqual(currentSpeed(speedWin(40, hist([40, 10], [20, 40])), NOW), null, "20 minutes is still fresh");
});

test("currentSpeed: with no earlier reading in 15 minutes, the latest one up to 35 minutes before is the base", () => {
  const s = currentSpeed(speedWin(40, hist([30, 10], [10, 30])), NOW)!;
  assert.equal(near(s.perMinute), 1);
  assert.equal(currentSpeed(speedWin(40, hist([46, 10], [10, 30])), NOW), null, "the earlier reading is 36 minutes before");
  assert.notEqual(currentSpeed(speedWin(40, hist([45, 10], [10, 30])), NOW), null, "35 minutes before is still used");
});

test("currentSpeed: a 12 h history gives the same result as the last 60 min only", () => {
  const recent = hist([10, 10], [5, 25], [0, 40]);
  const old = Array.from({ length: 132 }, (_, i) => [720 - i * 5, 5] as [number, number]);
  const long = hist(...old, [10, 10], [5, 25], [0, 40]);
  assert.equal(near(currentSpeed(speedWin(40, recent), NOW)!.perMinute), 3);
  assert.equal(near(currentSpeed(speedWin(40, long), NOW)!.perMinute), 3);
});

test("currentSpeed: only readings after the last drop count; the speed is never negative", () => {
  const s = currentSpeed(speedWin(10, hist([14, 90], [9, 95], [5, 2], [0, 10])), NOW)!;
  assert.equal(near(s.perMinute), 1.6);
  assert.equal(currentSpeed(speedWin(2, hist([10, 90], [0, 2])), NOW), null, "a drop leaves one reading: no speed");
});

test("currentSpeed: the speed does not depend on the reset time or the used percent", () => {
  for (const resetsAt of [null, "not a time", at(-MIN), at(0)]) {
    const s = currentSpeed(speedWin(40, hist([10, 10], [0, 40]), resetsAt), NOW)!;
    assert.equal(near(s.perMinute), 3);
  }
  assert.equal(near(currentSpeed(speedWin(null, hist([10, 10], [0, 40])), NOW)!.perMinute), 3);
});

test("speedSeries: the per-point speed in %/min, with the last point equal to currentSpeed", () => {
  const w = speedWin(40, hist([10, 10], [5, 25], [0, 40]));
  const segments = speedSeries(w, NOW);
  assert.equal(segments.length, 1);
  assert.deepEqual(segments[0].map((p) => [p.at, near(p.perMinute)]), [[NOW - 5 * MIN, 3], [NOW, 3]]);
  assert.equal(near(segments[0].at(-1)!.perMinute), near(currentSpeed(w, NOW)!.perMinute));
});

test("speedSeries: a reset starts a new segment and gives no point at the drop", () => {
  const segments = speedSeries(speedWin(10, hist([20, 90], [15, 95], [10, 2], [5, 6], [0, 10])), NOW);
  assert.deepEqual(segments.map((s) => s.map((p) => near(p.perMinute))), [[1], [0.8, 0.8]]);
});

test("speedSeries: a gap with no base reading starts a new segment", () => {
  const segments = speedSeries(speedWin(40, hist([55, 10], [50, 20], [10, 30], [0, 40])), NOW);
  assert.deepEqual(segments.map((s) => s.map((p) => near(p.perMinute))), [[2], [1]]);
});

test("speedSeries: an empty history gives no segments, and points older than one hour are left out", () => {
  assert.deepEqual(speedSeries(speedWin(40, []), NOW), []);
  assert.deepEqual(speedSeries({}, NOW), []);
  const segments = speedSeries(speedWin(40, hist([80, 10], [70, 20], [10, 30], [0, 40])), NOW);
  assert.ok(segments.flat().every((p) => p.at >= NOW - H));
  assert.deepEqual(segments.map((s) => s.map((p) => near(p.perMinute))), [[1]]);
});

test("speedSeries: a sample before the cutoff can serve as the base of the first visible point", () => {
  const segments = speedSeries(speedWin(40, hist([70, 10], [55, 20], [50, 30], [10, 35], [0, 40])), NOW);
  assert.ok(segments.flat().some((p) => p.at === NOW - 55 * MIN));
  assert.deepEqual(segments.map((s) => s.map((p) => near(p.perMinute))), [[0.666667, 2], [0.5]]);
});

test("speedSeries: a reading exactly at the one-hour cutoff is kept", () => {
  const segments = speedSeries(speedWin(40, hist([75, 10], [60, 20], [55, 30], [0, 40])), NOW);
  assert.ok(segments.flat().some((p) => p.at === NOW - H), "the hour is inclusive");
  assert.deepEqual(segments.map((s) => s.map((p) => near(p.perMinute))), [[0.666667, 2]]);
});

test("speedHeat: 0 at 5 h or more, 1 at 1 h, 2 at 15 min or less, steady between", () => {
  assert.equal(speedHeat(0), 0);
  assert.equal(speedHeat(100 / 300), 0);
  assert.equal(speedHeat(0.1), 0);
  assert.equal(near(speedHeat(100 / 60)), 1);
  assert.equal(speedHeat(100 / 15), 2);
  assert.equal(speedHeat(50), 2);
  let last = 0;
  for (let v = 0.34; v < 6.7; v += 0.05) {
    const h = speedHeat(v);
    assert.ok(h >= last && h >= 0 && h <= 2, `heat at ${v}`);
    last = h;
  }
  // the middle of a stop pair, in time: 5 h to 1 h is 2.24 h, 1 h to 15 min is 30 min
  assert.equal(near(speedHeat(100 / (60 * Math.sqrt(5)))), 0.5);
  assert.equal(near(speedHeat(100 / 30)), 1.5);
  // the issue's example: about 3.2 h is green-yellow
  const example = speedHeat(0.52);
  assert.ok(example > 0 && example < 0.5);
});

test("speedHeat reads the speed only: the used percent and the reset do not change it", () => {
  const heatOf = (used: number, resetsAt: string | null) => speedHeat(currentSpeed(speedWin(used, hist([10, 10], [0, 20]), resetsAt), NOW)!.perMinute);
  const base = heatOf(20, at(2 * H));
  for (const [used, resetsAt] of [[95, at(2 * H)], [20, at(10 * MIN)], [20, null], [100, at(H)]] as const) assert.equal(heatOf(used, resetsAt), base);
});

test("the Fable window is its own kind: it is weekly by length but never a session window", () => {
  assert.equal(isFableWindow({ id: "weekly_model_fable", name: "Weekly · Fable" }), true);
  assert.equal(isFableWindow({ id: "seven_day", name: "Weekly" }), false);
  assert.equal(windowLengthMs({ id: "weekly_model_fable", name: "Weekly · Fable" }), 7 * 24 * H);
  assert.equal(isSessionWindow({ id: "five_hour", name: "Session" }), true);
  assert.equal(isSessionWindow({ id: "gemini-5h", name: "Gemini · Session" }), true);
  assert.equal(isSessionWindow({ id: "seven_day", name: "Weekly" }), false);
  assert.equal(isSessionWindow({ id: "weekly_model_fable", name: "Weekly · Fable" }), false);
});

test("the speed comes from the session window only: a pool with a weekly window alone has no row", () => {
  const w = (id: string, name: string, history: { at: number; usedPercent: number }[], pool?: string) => ({ id, name, pool, usedPercent: 40, resetsAt: at(2 * H), history });
  const fast = hist([10, 10], [0, 40]);
  // the weekly and Fable windows are faster than the session, and are not read
  const claude = block("claude", true, [w("weekly_model_fable", "Weekly · Fable", fast), w("seven_day", "Weekly", fast), w("five_hour", "Session", hist([10, 30], [0, 40]))] as never);
  const weeklyOnly = block("agy", true, [w("gemini_weekly", "Gemini · Weekly", fast, "gemini")] as never);
  const rows = providerSpeeds([claude, weeklyOnly], NOW);
  assert.deepEqual(rows.map((r) => [r.provider, r.window]), [["claude", "Session"]]);
  assert.equal(near(rows[0].speed!.perMinute), 1);
  assert.equal(windowSpeed("agy", [], NOW), null);
});

test("providerSpeeds: the session window per allowed provider; a provider with no speed stays, without one", () => {
  const w = (id: string, name: string, usedPercent: number, history: { at: number; usedPercent: number }[]) => ({ id, name, usedPercent, resetsAt: at(2 * H), history });
  const providers = [
    block("claude", true, [w("five_hour", "Session", 40, hist([10, 10], [0, 40])), w("seven_day", "Weekly", 40, hist([10, 39], [0, 40]))] as never),
    block("codex", true, [w("five_hour", "Session", 20, hist([0, 20]))] as never),
    block("other", false, [w("five_hour", "Session", 20, hist([10, 10], [0, 20]))] as never),
    block("empty", true, []),
  ];
  const rows = providerSpeeds(providers, NOW);
  assert.deepEqual(rows.map((r) => r.provider), ["claude", "codex"]);
  assert.equal(rows[0].window, "Session");
  assert.equal(near(rows[0].speed!.perMinute), 3);
  // a window with one reading has no speed
  assert.equal(rows[1].speed, null);
  assert.equal(speedText(0), "0");
  assert.equal(speedText(0.826), "0.83");
  assert.equal(speedText(1.64), "1.6");
  assert.equal(speedText(12.4), "12");
  // a small positive speed never reads "0.00"
  assert.equal(speedText(1 / 240), "<0.01");
  assert.equal(speedText(0.01), "0.01");
});

test("perHour and speedHourText: the one %/min to %/h conversion; 5 h and 1 h speeds are 20 and 100 %/h", () => {
  assert.equal(Math.round(perHour(HEAT_STOPS_PER_MINUTE[0])), 20);
  assert.equal(Math.round(perHour(HEAT_STOPS_PER_MINUTE[1])), 100);
  assert.equal(perHour(0.5), 30);
  assert.equal(speedHourText(0), "0");
  assert.equal(speedHourText(0.5), "30");
  assert.equal(speedHourText(0.05), "3.0");
  assert.equal(speedHourText(0.01), "0.60");
  assert.equal(speedHourText(0.0001), "<0.01");
  // the colour keeps reading %/min: the heat of the 5 h and 1 h speeds is 0 and 1
  assert.equal(speedHeat(HEAT_STOPS_PER_MINUTE[1]), 1);
});

test("providerSpeeds: one row per pool, named provider:pool; a provider with no pool keeps its name; a pool with no speed stays", () => {
  const w = (pool: string | undefined, usedPercent: number, history: { at: number; usedPercent: number }[]) => ({ id: "five_hour", name: "Session", pool, usedPercent, resetsAt: at(2 * H), history });
  const providers = [
    block("agy", true, [w("gemini", 40, hist([10, 10], [0, 40])), w("claude-gpt", 20, hist([0, 20])), w("gemini", 40, hist([10, 38], [0, 40]))] as never),
    block("claude", true, [w(undefined, 40, hist([10, 10], [0, 40]))] as never),
    block("other", false, [w("gemini", 20, hist([10, 10], [0, 20]))] as never),
  ];
  const rows = providerSpeeds(providers, NOW);
  assert.deepEqual(rows.map((r) => r.provider), ["agy:gemini", "agy:claude-gpt", "claude"]);
  assert.equal(near(rows[0].speed!.perMinute), 3);
  assert.equal(rows[1].speed, null);
  assert.equal(poolName("agy", "gemini"), "agy:gemini");
  assert.equal(poolName("claude", null), "claude");
});

test("windowSpeed: a speed early in the window counts; no window is null", () => {
  const early = { id: "five_hour", name: "Session", usedPercent: 4, resetsAt: at(4.8 * H), history: hist([10, 1], [0, 4]) };
  const row = windowSpeed("claude", [early], NOW)!;
  assert.equal(near(row.speed!.perMinute), 0.3);
  assert.equal(windowSpeed("claude", [], NOW), null);
});

test("speedLabel: the speed in percent per hour and the used percent; no red line, no projection, no multiple, no NaN", () => {
  const w = (usedPercent: number | null, history: { at: number; usedPercent: number }[], resetsAt: string | null = at(2 * H)) => ({ id: "five_hour", name: "Session", usedPercent, resetsAt, history });
  const busy = windowSpeed("claude", [w(40, hist([10, 10], [0, 40]))], NOW)!;
  assert.equal(speedLabel(busy), "claude Session: 180 percent per hour; 40% used");
  const none = windowSpeed("agy", [w(40, hist([0, 40]))], NOW)!;
  assert.equal(speedLabel(none), "agy Session: no speed yet; 40% used");
  // Unknown usage with a recent history: no "0% used".
  const unknown = windowSpeed("claude", [w(null, hist([10, 10], [0, 40]))], NOW)!;
  assert.match(speedLabel(unknown), /percent per hour; usage unknown$/);
  assert.doesNotMatch(speedLabel(unknown), /0% used/);
  for (const r of [busy, none, unknown]) assert.doesNotMatch(speedLabel(r), /NaN|Infinity|projected|×|per minute|red line/);
});

test("windowSpeed: compact speed scalar applies STALE_MS on the client when history is absent", () => {
  const fresh = { id: "five_hour", name: "Session", usedPercent: 40, resetsAt: at(2 * H), speed: { perMinute: 2.5, at: NOW - 10 * MIN } };
  const boundary = { id: "five_hour", name: "Session", usedPercent: 40, resetsAt: at(2 * H), speed: { perMinute: 2.5, at: NOW - 20 * MIN } };
  const stale = { id: "five_hour", name: "Session", usedPercent: 40, resetsAt: at(2 * H), speed: { perMinute: 2.5, at: NOW - 20 * MIN - 1 } };
  const missing = { id: "five_hour", name: "Session", usedPercent: 40, resetsAt: at(2 * H), speed: null };
  assert.deepEqual(windowSpeed("claude", [fresh], NOW)?.speed, { perMinute: 2.5 });
  assert.deepEqual(windowSpeed("claude", [boundary], NOW)?.speed, { perMinute: 2.5 });
  assert.equal(windowSpeed("claude", [stale], NOW)?.speed, null);
  assert.equal(windowSpeed("claude", [missing], NOW)?.speed, null);
  // Inline history takes precedence over a compact scalar when both are present.
  const both = { id: "five_hour", name: "Session", usedPercent: 40, resetsAt: at(2 * H), history: hist([10, 10], [0, 40]), speed: { perMinute: 99, at: NOW } };
  assert.equal(near(windowSpeed("claude", [both], NOW)!.speed!.perMinute), 3);
  // windowSpeedSample returns { perMinute, at } from the newest sample without checking now.
  assert.deepEqual(burnRate.windowSpeedSample({ history: hist([35, 10], [25, 40]) }), { perMinute: 3, at: NOW - 25 * MIN });
  assert.equal(burnRate.windowSpeedSample({ history: hist([0, 40]) }), null);
});

test("compactHistoryStamp: refreshes open compact charts when speed.at or usedPercent changes and ignores closed or inline-history windows", () => {
  const mk = (windows: NonNullable<ProviderBlock["quota"]>["windows"]): ProviderBlock =>
    ({ name: "agy", allowed: true, running: [], pause: null, quota: { error: null, windows }, status: null });
  const openGemini = new Set(["agy:gemini"]);
  // Closed chart or inline history returns null.
  assert.equal(burnRate.compactHistoryStamp(mk([{ id: "5h", name: "Session", pool: "gemini", usedPercent: 40, resetsAt: null, speed: { perMinute: 1, at: NOW } }]), new Set()), null);
  assert.equal(burnRate.compactHistoryStamp(mk([{ id: "5h", name: "Session", pool: "gemini", usedPercent: 40, resetsAt: null, history: hist([10, 20], [0, 40]) }]), openGemini), null);
  // Open compact chart produces a non-null stamp that changes when speed transitions null -> value, speed.at advances, or usedPercent changes.
  const sNull = burnRate.compactHistoryStamp(mk([{ id: "5h", name: "Session", pool: "gemini", usedPercent: 40, resetsAt: null, speed: null }]), openGemini);
  const sVal = burnRate.compactHistoryStamp(mk([{ id: "5h", name: "Session", pool: "gemini", usedPercent: 40, resetsAt: null, speed: { perMinute: 1, at: NOW } }]), openGemini);
  const sLater = burnRate.compactHistoryStamp(mk([{ id: "5h", name: "Session", pool: "gemini", usedPercent: 40, resetsAt: null, speed: { perMinute: 1, at: NOW + 5 * MIN } }]), openGemini);
  const sUsed = burnRate.compactHistoryStamp(mk([{ id: "5h", name: "Session", pool: "gemini", usedPercent: 45, resetsAt: null, speed: { perMinute: 1, at: NOW + 5 * MIN } }]), openGemini);
  assert.ok(sNull && sVal && sLater && sUsed);
  assert.notEqual(sNull, sVal);
  assert.notEqual(sVal, sLater);
  assert.notEqual(sLater, sUsed);
  // Changes to a closed pool do not change the open pool's stamp.
  const sOtherPool = burnRate.compactHistoryStamp(mk([
    { id: "5h", name: "Session", pool: "gemini", usedPercent: 45, resetsAt: null, speed: { perMinute: 1, at: NOW + 5 * MIN } },
    { id: "5h", name: "Session", pool: "claude-gpt", usedPercent: 80, resetsAt: null, speed: { perMinute: 2, at: NOW + 10 * MIN } },
  ]), openGemini);
  assert.equal(sOtherPool, sUsed);
});

test("isWeeklyWindow: a weekly window of 7 days or longer, never Fable", () => {
  assert.equal(isWeeklyWindow({ id: "seven_day", name: "Weekly" }), true);
  assert.equal(isWeeklyWindow({ id: "7d", name: "7d" }), true);
  assert.equal(isWeeklyWindow({ id: "five_hour", name: "Session" }), false);
  assert.equal(isWeeklyWindow({ id: "monthly", name: "Credits" }), false);
  assert.equal(isWeeklyWindow({ id: "weekly_model_fable", name: "Weekly · Fable" }), false);
  assert.equal(isSessionWindow({ id: "weekly_model_fable", name: "Weekly · Fable" }), false);
});

test("formatDurationMs: the short reset form, rounded up to a minute, at least 1min", () => {
  assert.equal(formatDurationMs(35 * MIN), "35min");
  assert.equal(formatDurationMs(34 * MIN + 1), "35min");
  assert.equal(formatDurationMs(60 * MIN), "1h 0m");
  assert.equal(formatDurationMs((4 * 60 + 20) * MIN), "4h 20m");
  assert.equal(formatDurationMs((2 * 1440 + 180) * MIN), "2d 3h");
  assert.equal(formatDurationMs(-5 * MIN), "1min");
  assert.equal(formatDurationMs(1), "1min");
});

test("windowSpeedValue: inline history first, a fresh scalar only without history", () => {
  const fresh = windowSpeedValue({ history: undefined, speed: { perMinute: 2.5, at: NOW - 10 * MIN } }, NOW)!;
  assert.equal(near(fresh.perMinute), 2.5);
  assert.equal(windowSpeedValue({ history: undefined, speed: { perMinute: 2.5, at: NOW - 20 * MIN - 1 } }, NOW), null, "stale scalar");
  assert.equal(windowSpeedValue({ history: undefined, speed: null }, NOW), null, "missing scalar");
  assert.equal(windowSpeedValue({}, NOW), null, "neither source");
  // history wins over a scalar, even a fresh one
  const both = windowSpeedValue({ history: hist([10, 10], [0, 40]), speed: { perMinute: 99, at: NOW } }, NOW)!;
  assert.equal(near(both.perMinute), 3);
});

test("windowExhaustionMs: remaining percent over the unrounded speed in %/h", () => {
  // 60% left at 3 %/min (180 %/h): exactly 20 minutes.
  const w = { id: "five_hour", name: "Session", usedPercent: 40, resetsAt: null, history: hist([10, 10], [0, 40]) };
  assert.equal(windowExhaustionMs(w, NOW), 1_200_000);
  assert.equal(formatDurationMs(windowExhaustionMs(w, NOW)!), "20min");
  // the unrounded speed counts, not the displayed one: 17% to 23% in 11.6 minutes
  const live = { id: "five_hour", name: "Session", usedPercent: 23, resetsAt: null, history: hist([11.6, 17], [0, 23]) };
  const ms = windowExhaustionMs(live, NOW)!;
  assert.ok(Math.abs(ms - ((77 / (0.52 * 60)) * H)) < 60_000, `live estimate ${ms}`);
});

test("windowExhaustionMs: a fresh scalar counts only without history", () => {
  const scalar = { id: "five_hour", name: "Session", usedPercent: 90, resetsAt: null, speed: { perMinute: 1, at: NOW } };
  assert.equal(windowExhaustionMs(scalar, NOW), 600_000, "10% left at 60 %/h is 10 minutes");
  assert.equal(windowExhaustionMs({ ...scalar, speed: { perMinute: 1, at: NOW - 20 * MIN - 1 } }, NOW), null, "stale scalar");
  assert.equal(windowExhaustionMs({ id: "five_hour", name: "Session", usedPercent: 90, resetsAt: null, speed: null }, NOW), null);
  assert.equal(windowExhaustionMs({ id: "five_hour", name: "Session", usedPercent: 90, resetsAt: null }, NOW), null);
});

test("windowExhaustionMs: each drop-out case gives no candidate", () => {
  const base = { id: "five_hour", name: "Session", usedPercent: 40, resetsAt: null, history: hist([10, 10], [0, 40]) };
  assert.equal(windowExhaustionMs({ ...base, usedPercent: null }, NOW), null, "unknown usage");
  assert.equal(windowExhaustionMs({ ...base, usedPercent: 100 }, NOW), null, "no quota left");
  assert.equal(windowExhaustionMs({ ...base, usedPercent: 130 }, NOW), null, "over 100% used");
  assert.equal(windowExhaustionMs({ id: "weekly_model_fable", name: "Weekly · Fable", usedPercent: 40, resetsAt: null, history: hist([10, 10], [0, 40]) }, NOW), null, "Fable");
  // idle: the speed is 0
  assert.equal(windowExhaustionMs({ ...base, history: hist([10, 40], [0, 40]) }, NOW), null, "zero speed");
  // one reading: the speed is unknown
  assert.equal(windowExhaustionMs({ ...base, history: hist([0, 40]) }, NOW), null, "unknown speed");
  // stale history: the newest reading is over 20 minutes old
  assert.equal(windowExhaustionMs({ ...base, history: hist([30, 10], [25, 20]) }, NOW), null, "stale history");
});

test("windowExhaustionMs: a reset before the estimated end drops the candidate; the end itself stays", () => {
  const base = { id: "five_hour", name: "Session", usedPercent: 40, resetsAt: null, history: hist([10, 10], [0, 40]) };
  const exact = 1_200_000;
  assert.equal(windowExhaustionMs(base, NOW), exact);
  assert.equal(windowExhaustionMs({ ...base, resetsAt: new Date(NOW + exact).toISOString() }, NOW), exact, "reset at the end stays");
  assert.equal(windowExhaustionMs({ ...base, resetsAt: new Date(NOW + exact - 1).toISOString() }, NOW), null, "reset 1 ms before drops");
  assert.equal(windowExhaustionMs({ ...base, resetsAt: new Date(NOW + exact + 1).toISOString() }, NOW), exact, "reset after stays");
  // the full duration counts, not the rounded one: 12.5 minutes rounds to 13min but a 12.6-minute reset still drops it
  const codebuddy = { id: "five_hour", name: "Session", usedPercent: 85, resetsAt: null, history: hist([15, 67], [10, 74], [5, 80], [0, 85]) };
  const cb = windowExhaustionMs(codebuddy, NOW)!;
  assert.equal(formatDurationMs(cb), "13min");
  assert.equal(windowExhaustionMs({ ...codebuddy, resetsAt: new Date(NOW + 12.4 * MIN).toISOString() }, NOW), null);
  assert.equal(windowExhaustionMs({ ...codebuddy, resetsAt: new Date(NOW + 60 * MIN).toISOString() }, NOW), cb);
  // no reset or an unreadable one keeps the candidate
  assert.equal(windowExhaustionMs({ ...base, resetsAt: null }, NOW), exact);
  assert.equal(windowExhaustionMs({ ...base, resetsAt: "not a date" }, NOW), exact);
});

test("exhaustionEstimate: the shorter of the weekly and session candidates wins", () => {
  const sessionFast = { id: "five_hour", name: "Session", usedPercent: 90, resetsAt: null, speed: { perMinute: 1, at: NOW } };
  const weeklySlow = { id: "seven_day", name: "Weekly", usedPercent: 50, resetsAt: null, speed: { perMinute: 1, at: NOW } };
  assert.equal(exhaustionEstimate([weeklySlow, sessionFast] as never, NOW), 600_000, "session wins");
  const sessionSlow = { id: "five_hour", name: "Session", usedPercent: 10, resetsAt: null, speed: { perMinute: 0.1, at: NOW } };
  assert.equal(exhaustionEstimate([weeklySlow, sessionSlow] as never, NOW), 3_000_000, "weekly wins with the session speed intact");
  // the session speed still comes from the session window only
  assert.equal(near(windowSpeed("p", [sessionSlow, weeklySlow] as never, NOW)!.speed!.perMinute), 0.1);
});

test("exhaustionEstimate: one valid candidate, unrelated windows and pool isolation", () => {
  const session = { id: "five_hour", name: "Session", usedPercent: 90, resetsAt: null, speed: { perMinute: 1, at: NOW } };
  const credits = { id: "monthly", name: "Credits", usedPercent: 1, resetsAt: null, speed: { perMinute: 10, at: NOW } };
  const fable = { id: "weekly_model_fable", name: "Weekly · Fable", usedPercent: 1, resetsAt: null, speed: { perMinute: 10, at: NOW } };
  assert.equal(exhaustionEstimate([session, credits, fable] as never, NOW), 600_000, "credits and Fable never count");
  assert.equal(exhaustionEstimate([credits, fable] as never, NOW), null, "no weekly or session window");
  assert.equal(exhaustionEstimate([], NOW), null);
  assert.equal(exhaustionEstimate([{ ...session, usedPercent: 100 }] as never, NOW), null, "a single spent window");
  // a new report updates or removes the estimate
  assert.equal(exhaustionEstimate([{ ...session, usedPercent: 95 }] as never, NOW), 300_000);
  assert.equal(exhaustionEstimate([{ ...session, usedPercent: null }] as never, NOW), null);
  // the first weekly and session windows count; a second session window does not move the result
  const second = { id: "five_hour", name: "Session 2", usedPercent: 1, resetsAt: null, speed: { perMinute: 10, at: NOW } };
  assert.equal(exhaustionEstimate([session, second] as never, NOW), 600_000);
});

test("speedLabel: the estimate joins the label; no estimate leaves it unchanged", () => {
  const row = windowSpeed("claude", [{ id: "five_hour", name: "Session", usedPercent: 40, resetsAt: null, history: hist([10, 10], [0, 40]) }], NOW)!;
  assert.equal(speedLabel(row, 1_200_000), "claude Session: 180 percent per hour; 40% used; about 20min left");
  assert.equal(speedLabel(row), "claude Session: 180 percent per hour; 40% used");
  const none = windowSpeed("agy", [{ id: "five_hour", name: "Session", usedPercent: 40, resetsAt: null, history: hist([0, 40]) }], NOW)!;
  assert.equal(speedLabel(none, 600_000), "agy Session: no speed yet; 40% used; about 10min left");
});
