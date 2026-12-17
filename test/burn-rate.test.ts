// The quota pace the board's burn-rate chip draws from (shared/burn-rate.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { BURN_BANDS, bandOf, burnRate, windowLengthMs, windowPace, worstBand } from "../shared/burn-rate.ts";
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

test("burn rate lists only allowed providers, the worst window each, and follows the profile", () => {
  const claude = block("claude", true, [win("5h", "5h", 20, at(3 * H)), win("7d", "7d", 90, at(24 * H))]);
  const codex = block("codex", false, [win("5h", "5h", 99, at(3 * H))]);
  const agy = block("agy", true, [win("unknown", "x", 10, at(3 * H))]);
  const rows = burnRate([claude, codex, agy], NOW);
  assert.deepEqual(rows.map((r) => [r.provider, r.window, r.band]), [["claude", "7d", "danger"]]);
  // The profile changes: codex is allowed and claude is not.
  const rows2 = burnRate([{ ...claude, allowed: false }, { ...codex, allowed: true }], NOW);
  assert.deepEqual(rows2.map((r) => r.provider), ["codex"]);
  assert.equal(worstBand(rows2), "danger");
  assert.deepEqual(burnRate([], NOW), []);
});

test("the panel parses a window with and without its id", () => {
  const w = panelSchema.shape.providers.element.shape.quota.unwrap().shape.windows.element;
  assert.equal(w.parse({ id: "5h", name: "5h", usedPercent: 1, resetsAt: null }).id, "5h");
  assert.equal(w.parse({ name: "5h", usedPercent: 1, resetsAt: null }).id, undefined);
});
