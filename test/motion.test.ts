import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT_EASING, EXIT_RATIO, FEELS, PRESS_SCALE, VIEW_SHIFT, countPops, enterStart, exitMs, meterFraction, meterShouldAnimate, reduced, spring, viewDirection, type Feel } from "../client/motion-tokens.ts";

const ALL: Feel[] = ["snap", "glide", "flow", "pop"];

test("the four feels carry the docs/design.md spring values", () => {
  assert.deepEqual(spring("snap"), { stiffness: 503.6, damping: 39.5, mass: 1 });
  assert.deepEqual(spring("glide"), { stiffness: 223.8, damping: 29.9, mass: 1 });
  assert.deepEqual(spring("flow"), { stiffness: 157.9, damping: 25.1, mass: 1 });
  assert.deepEqual(spring("pop"), { stiffness: 385.5, damping: 26.7, mass: 1 });
});

test("an exit takes 60-70% of the entry time", () => {
  for (const f of ALL) {
    const r = exitMs(f) / FEELS[f].ms;
    assert.ok(r >= 0.6 && r <= 0.7, `${f}: ${r}`);
  }
  assert.equal(EXIT_RATIO, 0.65);
  assert.equal(exitMs("snap"), 149);
});

test("exits accelerate on the documented curve and a press scales to 0.97", () => {
  assert.equal(EXIT_EASING, "cubic-bezier(0.55, 0, 1, 0.45)");
  assert.equal(PRESS_SCALE, 0.97);
});

test("reduce motion snaps translate and scale and keeps only the opacity fade", () => {
  assert.equal(reduced("translate", true), true);
  assert.equal(reduced("scale", true), true);
  assert.equal(reduced("opacity", true), false);
  for (const c of ["translate", "scale", "opacity"] as const) assert.equal(reduced(c, false), false);
});

test("an enter that appears starts hidden on mount; without it a visible element starts shown", () => {
  assert.equal(enterStart(true, true), 0);
  assert.equal(enterStart(true, false), 1);
  assert.equal(enterStart(false, true), 0);
  assert.equal(enterStart(false, false), 0);
});

test("a view enters from the side of the chosen tab; the settings page and a repeat have no side", () => {
  const order = ["reviews", "tasks", "stats", "apm"];
  assert.equal(viewDirection(order, "reviews", "stats"), 1);
  assert.equal(viewDirection(order, "apm", "tasks"), -1);
  assert.equal(viewDirection(order, "tasks", "tasks"), 0);
  assert.equal(viewDirection(order, "settings", "tasks"), 0);
  assert.equal(viewDirection(order, "tasks", null), 0);
  assert.ok(VIEW_SHIFT > 0);
});

test("a count badge pops only when its shown number changes, never under reduce motion", () => {
  assert.equal(countPops(null, 3, false), false);
  assert.equal(countPops(3, 3, false), false);
  assert.equal(countPops(3, 4, false), true);
  assert.equal(countPops(0, 2, false), false);
  assert.equal(countPops(2, 0, false), false);
  assert.equal(countPops(3, 4, true), false);
});

test("a meter fraction is clamped to [0, 1] and empty without a value or a max", () => {
  assert.equal(meterFraction(2, 4), 0.5);
  assert.equal(meterFraction(9, 4), 1);
  assert.equal(meterFraction(-1, 4), 0);
  assert.equal(meterFraction(3, 0), 0);
  assert.equal(meterFraction(null, 4), 0);
  assert.equal(meterFraction(undefined), 0);
  assert.equal(meterFraction(Number.NaN, 4), 0);
  assert.equal(meterFraction(50, 100), 0.5);
});

test("a meter animates only when its fraction really changed", () => {
  assert.equal(meterShouldAnimate(0.5, 0.5), false);
  assert.equal(meterShouldAnimate(0.5, 0.75), true);
  assert.equal(meterShouldAnimate(0, 0), false);
});
