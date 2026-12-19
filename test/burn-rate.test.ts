// The quota speed the board's speed gauge draws from (shared/burn-rate.ts).
import assert from "node:assert/strict";
import test from "node:test";
import * as burnRate from "../shared/burn-rate.ts";
import { HEAT_STOPS_PER_MINUTE, currentSpeed, isFableWindow, isSessionWindow, perHour, poolName, providerSpeeds, speedHeat, speedHourText, speedLabel, speedText, windowLengthMs, windowSpeed } from "../shared/burn-rate.ts";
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

// currentSpeed: the %/min rise over the recent readings, and the red line (docs/design.md 9.2a).
const MIN = 60_000;
const near = (x: number | null | undefined) => (x == null ? x : Math.round(x * 1e6) / 1e6);
const hist = (...rows: [number, number][]) => rows.map(([minAgo, usedPercent]) => ({ at: NOW - minAgo * MIN, usedPercent }));
const speedWin = (usedPercent: number | null, history: { at: number; usedPercent: number }[], resetsAt: string | null = at(2 * H)) => ({ usedPercent, resetsAt, history });

test("currentSpeed: the rise since the oldest reading of the last 15 minutes, in %/min, and the red line", () => {
  // 10 -> 40 over 10 minutes: 3 %/min. 60% left over 120 minutes: red line 0.5 %/min.
  const s = currentSpeed(speedWin(40, hist([10, 10], [5, 25], [0, 40])), NOW)!;
  assert.deepEqual(Object.keys(s).sort(), ["perMinute", "redline"]);
  assert.equal(near(s.perMinute), 3);
  assert.equal(near(s.redline), 0.5);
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
  assert.equal(currentSpeed({ usedPercent: 40, resetsAt: at(H) }, NOW), null);
  assert.equal(currentSpeed(speedWin(40, hist([41, 10], [21, 40])), NOW), null, "newest reading over 20 minutes old");
  assert.notEqual(currentSpeed(speedWin(40, hist([40, 10], [20, 40])), NOW), null, "20 minutes is still fresh");
});

test("currentSpeed: with no earlier reading in 15 minutes, the latest one up to 35 minutes before is the base", () => {
  const s = currentSpeed(speedWin(40, hist([30, 10], [10, 30])), NOW)!;
  assert.equal(near(s.perMinute), 1);
  assert.equal(currentSpeed(speedWin(40, hist([46, 10], [10, 30])), NOW), null, "the earlier reading is 36 minutes before");
  assert.notEqual(currentSpeed(speedWin(40, hist([45, 10], [10, 30])), NOW), null, "35 minutes before is still used");
});

test("currentSpeed: only readings after the last drop count; the speed is never negative", () => {
  const s = currentSpeed(speedWin(10, hist([14, 90], [9, 95], [5, 2], [0, 10])), NOW)!;
  assert.equal(near(s.perMinute), 1.6);
  assert.equal(currentSpeed(speedWin(2, hist([10, 90], [0, 2])), NOW), null, "a drop leaves one reading: no speed");
});

test("currentSpeed: the red line needs a reset time in the future; a full window has red line 0", () => {
  for (const resetsAt of [null, "not a time", at(-MIN), at(0)]) {
    const s = currentSpeed(speedWin(40, hist([10, 10], [0, 40]), resetsAt), NOW)!;
    assert.deepEqual([near(s.perMinute), s.redline], [3, null]);
  }
  assert.equal(currentSpeed(speedWin(null, hist([10, 10], [0, 40])), NOW)!.redline, null);
  assert.equal(currentSpeed(speedWin(100, hist([10, 90], [0, 100])), NOW)!.redline, 0);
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
  // a small positive red line never reads "0.00": 99% used with 4 h to reset is 1/240 %/min
  assert.equal(speedText(1 / 240), "<0.01");
  assert.equal(speedText(0.01), "0.01");
  const nearlyFull = currentSpeed(speedWin(99, hist([10, 98], [0, 99]), at(4 * H)), NOW)!;
  assert.equal(speedText(nearlyFull.redline!), "<0.01");
  assert.match(speedLabel({ provider: "claude", window: "Session", usedPercent: 99, speed: nearlyFull }), /red line 0\.25 percent per hour/);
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

test("speedLabel: the speed and the red line in percent per hour, and the used percent; no projection, no multiple, no NaN", () => {
  const w = (usedPercent: number | null, history: { at: number; usedPercent: number }[], resetsAt: string | null = at(2 * H)) => ({ id: "five_hour", name: "Session", usedPercent, resetsAt, history });
  const busy = windowSpeed("claude", [w(40, hist([10, 10], [0, 40]))], NOW)!;
  assert.equal(speedLabel(busy), "claude Session: 180 percent per hour, red line 30 percent per hour; 40% used");
  const none = windowSpeed("agy", [w(40, hist([0, 40]))], NOW)!;
  assert.equal(speedLabel(none), "agy Session: no speed yet; 40% used");
  // Unknown usage with a recent history: no "0% used".
  const unknown = windowSpeed("claude", [w(null, hist([10, 10], [0, 40]))], NOW)!;
  assert.match(speedLabel(unknown), /percent per hour; usage unknown$/);
  assert.doesNotMatch(speedLabel(unknown), /0% used/);
  // No red line (reset unknown): no red line text.
  const noLine = windowSpeed("claude", [w(40, hist([10, 10], [0, 40]), null)], NOW)!;
  assert.doesNotMatch(speedLabel(noLine), /red line/);
  // A spent window has a red line of 0.
  const spent = windowSpeed("claude", [w(100, hist([10, 90], [0, 100]), at(H))], NOW)!;
  assert.match(speedLabel(spent), /red line 0 percent per hour; 100% used$/);
  for (const r of [busy, none, unknown, noLine, spent]) assert.doesNotMatch(speedLabel(r), /NaN|Infinity|projected|×|per minute/);
});
