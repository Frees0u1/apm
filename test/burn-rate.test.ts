// The quota pace the board's burn-rate chip draws from (shared/burn-rate.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { BURN_BANDS, bandOf, currentSpeed, poolName, providerSpeeds, ratioText, speedLabel, speedText, windowLengthMs, windowPace, windowSpeed, worstSpeedBand } from "../shared/burn-rate.ts";
import { panelSchema, type ProviderBlock } from "../shared/panel.ts";

const H = 3600_000;
const NOW = Date.parse("2026-12-06T10:00:00Z");
const at = (ms: number) => new Date(NOW + ms).toISOString();
const win = (id: string | null, name: string, usedPercent: number | null, resetsAt: string | null) => ({ id, name, usedPercent, resetsAt });
const block = (name: string, allowed: boolean, windows: ReturnType<typeof win>[]): ProviderBlock =>
  ({ name, allowed, running: [], pause: null, quota: { error: null, windows }, status: null });

test("window length comes from the id or the name; unknown is null", () => {
  assert.equal(windowLengthMs({ id: "five_hour", name: "Session" }), 5 * H);
  assert.equal(windowLengthMs({ id: "5h", name: "5h" }), 5 * H);
  assert.equal(windowLengthMs({ id: "seven_day", name: "Weekly" }), 7 * 24 * H);
  assert.equal(windowLengthMs({ id: "7d", name: "7d" }), 7 * 24 * H);
  assert.equal(windowLengthMs({ id: "monthly", name: "Month" }), null);
  assert.equal(windowLengthMs({ name: "5h" }), 5 * H);
});

test("bands: 70 and 100 are the limits, in one constant", () => {
  assert.deepEqual(BURN_BANDS.map((b) => b.below), [70, 100, Infinity]);
  assert.equal(bandOf(69.9), "success");
  assert.equal(bandOf(70), "warning");
  assert.equal(bandOf(99.9), "warning");
  assert.equal(bandOf(100), "danger");
});

test("pace projects the use at reset for 5-hour and weekly windows", () => {
  // 2 h of 5 gone (3 h left), 20% used: 20 / 0.4 = 50.
  const p5 = windowPace(win("five_hour", "5h", 20, at(3 * H)), NOW)!;
  assert.equal(Math.round(p5.projectedPercent), 50);
  assert.equal(p5.band, "success");
  // 3.5 of 7 days gone, 42% used: 84.
  const p7 = windowPace(win("seven_day", "7d", 42, at(3.5 * 24 * H)), NOW)!;
  assert.equal(Math.round(p7.projectedPercent), 84);
  assert.equal(p7.band, "warning");
  // 2.5 of 5 h gone, 60% used: 120.
  assert.equal(windowPace(win("5h", "5h", 60, at(2.5 * H)), NOW)!.band, "danger");
});

test("pace is null for missing use, missing reset, unknown length and a window barely started", () => {
  assert.equal(windowPace(win("5h", "5h", null, at(2 * H)), NOW), null);
  assert.equal(windowPace(win("5h", "5h", 10, null), NOW), null);
  assert.equal(windowPace(win("5h", "5h", 10, "not a date"), NOW), null);
  assert.equal(windowPace(win("month", "Month", 10, at(2 * H)), NOW), null);
  // Past its reset (a stuck feed): the window has reset, no pace.
  assert.equal(windowPace(win("5h", "5h", 95, at(-5 * 60_000)), NOW), null);
  assert.equal(windowPace(win("5h", "5h", 95, at(0)), NOW), null);
  // 9% of the window gone: too early; 11% gone: a pace.
  assert.equal(windowPace(win("5h", "5h", 10, at(5 * H * 0.91)), NOW), null);
  assert.notEqual(windowPace(win("5h", "5h", 10, at(5 * H * 0.89)), NOW), null);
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

// currentSpeed: the %/min rise over the recent readings against the red line (docs/design.md 9.2a).
const MIN = 60_000;
const hist = (...rows: [number, number][]) => rows.map(([minAgo, usedPercent]) => ({ at: NOW - minAgo * MIN, usedPercent }));
const speedWin = (usedPercent: number | null, history: { at: number; usedPercent: number }[], resetsAt: string | null = at(2 * H)) => ({ usedPercent, resetsAt, history });

test("currentSpeed: the rise since the oldest reading of the last 15 minutes, against the red line", () => {
  // 10 -> 40 over 10 minutes: 3 %/min. 60% left over 120 minutes: red line 0.5 %/min.
  const s = currentSpeed(speedWin(40, hist([10, 10], [5, 25], [0, 40])), NOW)!;
  assert.equal(s.perMin, 3);
  assert.equal(s.redline, 0.5);
  assert.equal(s.ratio, 6);
  assert.equal(s.band, "danger");
  // The 15 minutes count back from the newest reading: a reading 20 minutes before it is outside the span.
  const span = currentSpeed(speedWin(40, hist([20, 0], [10, 20], [0, 40])), NOW)!;
  assert.equal(span.perMin, 2);
});

test("currentSpeed: idle is 0 %/min; too few readings or a stale newest reading is null", () => {
  const idle = currentSpeed(speedWin(40, hist([10, 40], [0, 40])), NOW)!;
  assert.equal(idle.perMin, 0);
  assert.equal(idle.ratio, 0);
  assert.equal(idle.band, "success");
  assert.equal(currentSpeed(speedWin(40, hist([0, 40])), NOW), null);
  assert.equal(currentSpeed(speedWin(40, []), NOW), null);
  assert.equal(currentSpeed({ usedPercent: 40, resetsAt: at(H) }, NOW), null);
  assert.equal(currentSpeed(speedWin(40, hist([41, 10], [21, 40])), NOW), null, "newest reading over 20 minutes old");
  assert.notEqual(currentSpeed(speedWin(40, hist([40, 10], [20, 40])), NOW), null, "20 minutes is still fresh");
});

test("currentSpeed: with no earlier reading in 15 minutes, the latest one up to 35 minutes before is the base", () => {
  const s = currentSpeed(speedWin(40, hist([30, 10], [10, 30])), NOW)!;
  assert.equal(s.perMin, 1);
  assert.equal(currentSpeed(speedWin(40, hist([46, 10], [10, 30])), NOW), null, "the earlier reading is 36 minutes before");
  assert.notEqual(currentSpeed(speedWin(40, hist([45, 10], [10, 30])), NOW), null, "35 minutes before is still used");
});

test("currentSpeed: only readings after the last drop count; the speed is never negative", () => {
  const s = currentSpeed(speedWin(10, hist([14, 90], [9, 95], [5, 2], [0, 10])), NOW)!;
  assert.equal(s.perMin, 8 / 5);
  assert.equal(currentSpeed(speedWin(2, hist([10, 90], [0, 2])), NOW), null, "a drop leaves one reading: no speed");
});

test("currentSpeed: the red line needs a reset time in the future; a full window has red line 0", () => {
  for (const resetsAt of [null, "not a time", at(-MIN), at(0)]) {
    const s = currentSpeed(speedWin(40, hist([10, 10], [0, 40]), resetsAt), NOW)!;
    assert.deepEqual([s.perMin, s.redline, s.ratio, s.band], [3, null, null, null]);
  }
  const full = currentSpeed(speedWin(100, hist([10, 90], [0, 100])), NOW)!;
  assert.deepEqual([full.redline, full.ratio, full.band], [0, Infinity, "danger"]);
  const fullIdle = currentSpeed(speedWin(100, hist([10, 100], [0, 100])), NOW)!;
  assert.deepEqual([fullIdle.redline, fullIdle.ratio], [0, 0]);
});

test("currentSpeed: trend compares the last step with the speed over the span", () => {
  // 0 -> 10 -> 40 over 10 minutes: span 4 %/min, last step 6 %/min: up.
  assert.equal(currentSpeed(speedWin(40, hist([10, 0], [5, 10], [0, 40])), NOW)!.trend, "up");
  // 0 -> 30 -> 40: span 4, last step 2: down.
  assert.equal(currentSpeed(speedWin(40, hist([10, 0], [5, 30], [0, 40])), NOW)!.trend, "down");
  // 0 -> 20 -> 40: steady.
  assert.equal(currentSpeed(speedWin(40, hist([10, 0], [5, 20], [0, 40])), NOW)!.trend, "flat");
  // One step: flat. Idle: flat.
  assert.equal(currentSpeed(speedWin(40, hist([5, 0], [0, 40])), NOW)!.trend, "flat");
  assert.equal(currentSpeed(speedWin(40, hist([10, 5], [5, 5], [0, 5])), NOW)!.trend, "flat");
});

test("providerSpeeds: the window with the highest ratio per allowed provider; a provider with no speed stays, without one", () => {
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
  assert.equal(rows[0].speed!.perMin, 3);
  // 40% used with 2 h of a 5 h window left is past a tenth gone, so a projection exists; a window with one reading has no speed.
  assert.equal(rows[1].speed, null);
  assert.equal(rows[1].projectedPercent !== null, true);
  assert.equal(speedText(0), "0");
  assert.equal(speedText(0.826), "0.83");
  assert.equal(speedText(1.64), "1.6");
  assert.equal(speedText(12.4), "12");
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
  assert.equal(rows[0].speed!.perMin, 3);
  assert.equal(rows[1].speed, null);
  assert.equal(poolName("agy", "gemini"), "agy:gemini");
  assert.equal(poolName("claude", null), "claude");
});

test("windowSpeed: a speed without a projection counts; no window is null; a spent window has an Infinity ratio; the worst band wins", () => {
  const early = { id: "five_hour", name: "Session", usedPercent: 4, resetsAt: at(4.8 * H), history: hist([10, 1], [0, 4]) };
  const row = windowSpeed("claude", [early], NOW)!;
  assert.equal(row.projectedPercent, null);
  assert.equal(row.speed!.perMin, 0.3);
  assert.equal(windowSpeed("claude", [], NOW), null);
  const spent = windowSpeed("claude", [{ id: "five_hour", name: "Session", usedPercent: 100, resetsAt: at(H), history: hist([10, 90], [0, 100]) }], NOW)!;
  assert.equal(spent.speed!.ratio, Infinity);
  assert.equal(spent.speed!.band, "danger");
  assert.equal(worstSpeedBand([row, spent]), "danger");
  assert.equal(worstSpeedBand([{ ...row, speed: null }]), null);
});

test("speedLabel: the speed, the multiple of the red line, and the used and projected percent; unknown figures are left out, never made up", () => {
  const w = (usedPercent: number | null, history: { at: number; usedPercent: number }[], resetsAt: string | null = at(2 * H)) => ({ id: "five_hour", name: "Session", usedPercent, resetsAt, history });
  const busy = windowSpeed("claude", [w(40, hist([10, 10], [0, 40]))], NOW)!;
  const label = speedLabel(busy, NOW);
  assert.match(label, /^claude Session: 3\.0 percent per minute, red line 0\.50, 6\.0× the red line; 40% used, 67% projected at reset /);
  assert.equal(ratioText(busy.speed!), "6.0×");
  // No speed, but a projection: the percent stay in the label.
  const none = windowSpeed("agy", [w(40, hist([0, 40]))], NOW)!;
  assert.match(speedLabel(none, NOW), /^agy Session: no speed yet; 40% used, 67% projected at reset /);
  // Unknown usage with a recent history: no "0% used".
  const unknown = windowSpeed("claude", [w(null, hist([10, 10], [0, 40]))], NOW)!;
  assert.match(speedLabel(unknown, NOW), /percent per minute; usage unknown$/);
  assert.doesNotMatch(speedLabel(unknown, NOW), /0% used/);
  // No red line (reset unknown): no multiple. A spent window: "over", as the toolbar shows.
  const noLine = windowSpeed("claude", [w(40, hist([10, 10], [0, 40]), null)], NOW)!;
  assert.doesNotMatch(speedLabel(noLine, NOW), /red line/);
  assert.equal(ratioText(noLine.speed!), "");
  const spent = windowSpeed("claude", [w(100, hist([10, 90], [0, 100]), at(H))], NOW)!;
  assert.match(speedLabel(spent, NOW), /, over the red line; 100% used/);
  assert.equal(ratioText(spent.speed!), "over");
  for (const r of [busy, none, unknown, noLine, spent]) assert.doesNotMatch(speedLabel(r, NOW), /NaN|Infinity/);
});
