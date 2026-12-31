// The provider card thresholds (docs/design.md 14): the slider steps, the source marks, the values that Done sends,
// the colors of the Auto switch and the saved overlay.
import assert from "node:assert/strict";
import test from "node:test";
import { createAnswered, SETTLED_GRACE_MS } from "../client/answered.ts";
import { APPLIED_TTL_MS } from "../client/applied.ts";
import { autoSwitchColors, changedValues, percentAt, percentStep, sourceMark, sourceText, SLIDER_THUMB, thumbCenter } from "../client/thresholds.ts";
import { contrast, parse } from "../client/tint.ts";

// The host themes of scripts/screenshots/harness.tsx.
const LIGHT = { surface0: "#ffffff", surface1: "#f4f4f5", border: "#d4d4d8", foreground: "#18181b", statusSuccess: "#16a34a" };
const DARK = { surface0: "#18181b", surface1: "#1f1f23", border: "#3f3f46", foreground: "#fafafa", statusSuccess: "#34d399" };
const ratio = (a: string, b: string) => contrast(parse(a)!, parse(b)!);

test("slider keys: arrows ±1, PageUp and PageDown ±10, Home 1, End 100, always inside 1 to 100", () => {
  assert.equal(percentStep(90, "ArrowRight"), 91);
  assert.equal(percentStep(90, "ArrowDown"), 89);
  assert.equal(percentStep(95, "PageUp"), 100);
  assert.equal(percentStep(5, "PageDown"), 1);
  assert.equal(percentStep(50, "Home"), 1);
  assert.equal(percentStep(50, "End"), 100);
  assert.equal(percentStep(50, "Enter"), null);
});

test("a pointer on the track gives the value under it, and the thumb of that value sits under the pointer", () => {
  const width = 200;
  assert.equal(percentAt(0, width), 1);
  assert.equal(percentAt(width, width), 100);
  for (const v of [1, 37, 90, 100]) assert.equal(percentAt(thumbCenter(v, width), width), v);
  assert.equal(thumbCenter(1, width), SLIDER_THUMB / 2);
  assert.equal(percentAt(10, 0), 1, "no layout yet");
});

test("source marks: none for an own value, a dotted ring for an inherited one, a lock for an override", () => {
  const t = (k: string, v?: Record<string, string | number>) => `${k}${v ? JSON.stringify(v) : ""}`;
  assert.equal(sourceMark({ kind: "own" }), "none");
  for (const kind of ["base", "global", "kit"]) assert.equal(sourceMark({ kind }), "inherited");
  assert.equal(sourceMark({ kind: "override", until: "2026-12-31T18:00:00Z" }), "lock");
  assert.equal(sourceText({ kind: "base", key: "agy" }, t as never, "UTC"), 'engine.thresholds.base{"key":"agy"}');
  // The end time of an override is in the board zone, not the browser zone.
  assert.equal(sourceText({ kind: "override", until: "2026-12-31T10:00:00Z" }, t as never, "Asia/Tokyo"), 'engine.thresholds.overrideUntil{"time":"19:00"}');
  assert.equal(sourceText({ kind: "override", until: "2026-12-31T10:00:00Z" }, t as never, "UTC"), 'engine.thresholds.overrideUntil{"time":"10:00"}');
  assert.equal(sourceText({ kind: "own" }, t as never, "UTC"), "engine.thresholds.own");
});

test("Done sends only the changed values", () => {
  assert.deepEqual(changedValues({ pausePercent: 92, weeklyAskPercent: 98 }, { pausePercent: 90, weeklyAskPercent: 98 }), { pausePercent: 92 });
  assert.deepEqual(changedValues({ pausePercent: 90, weeklyAskPercent: 98 }, { pausePercent: 90, weeklyAskPercent: 98 }), {});
});

test("Auto switch: the off track reads at 3:1 on the card and on the thumb, and the word Auto at 4.5:1 on the on track (WCAG 1.4.11)", () => {
  for (const c of [LIGHT, DARK]) {
    const s = autoSwitchColors(c);
    assert.ok(ratio(s.off, c.surface1) >= 3, `off ${s.off} on card ${c.surface1}`);
    assert.ok(ratio(s.off, s.offThumb) >= 3, `off ${s.off} on thumb ${s.offThumb}`);
    assert.ok(ratio(s.on, s.onInk) >= 4.5, `Auto on ${s.on}`);
  }
  assert.equal(autoSwitchColors(DARK).offThumb, DARK.foreground);
  assert.equal(autoSwitchColors(LIGHT).offThumb, LIGHT.surface0);
});

test("saved threshold overlay: it stays over an older feed, settles on a matching feed and goes after the grace (docs/design.md 14.5)", () => {
  let now = 1_000_000;
  const a = createAnswered(() => {}, () => now);
  a.threshold("machine", "claude", "pausePercent", 92, now);
  assert.equal(a.thresholdValue("machine", "claude", "pausePercent", 98, now), 92);
  assert.equal(a.thresholdValue("machine", "claude", "weeklyAskPercent", 98, now), 98, "the other field is not touched");
  // A feed that started before the write still carries the old value: the overlay stays.
  a.settleThresholds("machine", new Map([["claude", { pausePercent: 98, weeklyAskPercent: 98 }]]), now);
  now += SETTLED_GRACE_MS + 1;
  assert.equal(a.thresholdValue("machine", "claude", "pausePercent", 98, now), 92);
  // The feed reports the saved value: the overlay holds for the grace, then goes.
  a.settleThresholds("machine", new Map([["claude", { pausePercent: 92, weeklyAskPercent: 98 }]]), now);
  assert.equal(a.thresholdValue("machine", "claude", "pausePercent", 98, now + SETTLED_GRACE_MS - 1), 92);
  assert.equal(a.thresholdValue("machine", "claude", "pausePercent", 98, now + SETTLED_GRACE_MS), 98);
  // A feed that never catches up: the overlay ends with APPLIED_TTL_MS.
  a.threshold("machine", "codex", "weeklyAskPercent", 40, now);
  assert.equal(a.thresholdValue("machine", "codex", "weeklyAskPercent", 30, now + APPLIED_TTL_MS - 1), 40);
  assert.equal(a.thresholdValue("machine", "codex", "weeklyAskPercent", 30, now + APPLIED_TTL_MS), 30);
});
