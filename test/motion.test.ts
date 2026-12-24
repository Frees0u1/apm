import assert from "node:assert/strict";
import { test } from "node:test";
import { ASK_PULSE_MIN, ASK_PULSE_MS, ASK_RING_MS, BLINK_CLOSED_MS, BLINK_MS, BLINK_SCALE, PAUSED_EYE, PAUSED_OPACITY, ROBOT_CLOCK_MS, blinkCurve, createClockRegistry, pulseCurve, spinCurve } from "../client/motion-tokens.ts";
import { TRAVEL_TTL, createTravels,BATCH_MS, DRAG_SCALE, EXIT_EASING, EXIT_RATIO, FEELS, PRESS_SCALE, STAGGER_MS, VIEW_SHIFT, countPops, dropLeaving, enterStart, exitMs, meterFraction, meterShouldAnimate, mergePresence, moveDirection, reduced, settle, slideFrom, spring, staggerDelay, viewDirection, type Feel } from "../client/motion-tokens.ts";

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

test("a batch is staggered 40-80 ms per card and ends inside 800 ms", () => {
  assert.ok(STAGGER_MS >= 40 && STAGGER_MS <= 80);
  assert.equal(staggerDelay(0), 0);
  assert.equal(staggerDelay(1), STAGGER_MS);
  for (const f of ALL) for (let i = 0; i < 40; i++) assert.ok(staggerDelay(i, f) + FEELS[f].ms <= BATCH_MS, `${f} ${i}`);
  assert.equal(staggerDelay(40), BATCH_MS - FEELS.glide.ms);
});

test("the drag image is lifted to 1.02 and a move has a direction", () => {
  assert.equal(DRAG_SCALE, 1.02);
  assert.equal(moveDirection(1, 3), 1);
  assert.equal(moveDirection(3, 1), -1);
  assert.equal(moveDirection(2, 2), 0);
  assert.equal(moveDirection(-1, 2), 0);
});

test("a slide continues from the offset still running", () => {
  assert.equal(slideFrom(0, 100, 148), -48);
  assert.equal(slideFrom(-48, 148, 100), 0); // moved back before the first slide ended: drawn where it already is
  assert.equal(slideFrom(-20, 100, 148), -68);
});

const k = (s: string) => s;
test("presence keeps one entry per key, keeps removed cards while they leave, and a returning card stops leaving", () => {
  const first = mergePresence([], ["a", "b", "c"], k, false);
  assert.deepEqual(first.map((e) => [e.key, e.fresh, e.leaving]), [["a", false, false], ["b", false, false], ["c", false, false]]);
  const next = mergePresence(first, ["a", "c", "d"], k, true);
  assert.deepEqual(next.map((e) => [e.key, e.leaving, e.fresh]), [["a", false, false], ["b", true, false], ["c", false, false], ["d", false, true]]);
  const back = mergePresence(next, ["a", "b", "c"], k, true);
  assert.deepEqual(back.map((e) => [e.key, e.leaving]), [["a", false], ["b", false], ["c", false], ["d", true]]);
  assert.equal(new Set(back.map((e) => e.key)).size, back.length);
});

test("a removed first card stays first, and the exit batch is ordered for the stagger", () => {
  const first = mergePresence([], ["a", "b", "c"], k, false);
  const next = mergePresence(first, ["c"], k, true);
  assert.deepEqual(next.map((e) => [e.key, e.leaving, e.order]), [["a", true, 0], ["b", true, 1], ["c", false, 2]]);
  // A second refresh while they leave keeps them leaving and does not renumber them.
  assert.deepEqual(mergePresence(next, ["c"], k, true).map((e) => e.order), [0, 1, 2]);
});

test("new cards in one refresh are numbered in order; the first load animates nothing", () => {
  const next = mergePresence(mergePresence([], ["a"], k, false), ["a", "b", "c"], k, true);
  assert.deepEqual(next.filter((e) => e.fresh).map((e) => e.order), [0, 1]);
  assert.equal(mergePresence([], ["x", "y"], k, false).some((e) => e.fresh), false);
});

test("dropping a card after its exit never removes one that came back", () => {
  const list = mergePresence(mergePresence([], ["a", "b"], k, false), ["a"], k, true);
  assert.deepEqual(dropLeaving(list, "b").map((e) => e.key), ["a"]);
  const back = mergePresence(list, ["a", "b"], k, true);
  assert.deepEqual(dropLeaving(back, "b").map((e) => e.key), ["a", "b"]);
});

test("a card is no longer fresh once its entry started, so a remount shows it at once", () => {
  const list = mergePresence(mergePresence([], ["a"], k, false), ["a", "b"], k, true);
  assert.equal(list.find((e) => e.key === "b")?.fresh, true);
  const done = settle(list, "b");
  assert.equal(done.find((e) => e.key === "b")?.fresh, false);
  assert.equal(done.find((e) => e.key === "a")?.fresh, false);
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

test("a travel older than TRAVEL_TTL is dropped by the next write, an unexpired one stays", () => {
  let now = 1000;
  const t = createTravels(() => now);
  t.record("a", 1);
  now += TRAVEL_TTL;
  t.record("b", -1);
  assert.equal(t.size(), 2); // "a" is exactly TRAVEL_TTL old: still there
  now += 1;
  t.record("c", 1);
  assert.equal(t.size(), 2); // "a" aged out on this write
  assert.equal(t.peek("a"), undefined);
  assert.equal(t.peek("b")?.dir, -1);
  now += TRAVEL_TTL + 1;
  assert.equal(t.peek("b"), undefined);
  assert.equal(t.size(), 1);
});

/* ---------- The robot's shared clocks and state curves ---------- */

// A clock registry with a fake board visibility; `log` records every start and stop in order.
function clocks(visibleAtStart = true) {
  const log: string[] = [];
  let visible = visibleAtStart;
  let listener: ((v: boolean) => void) | null = null;
  let listens = 0;
  const reg = createClockRegistry<string>({
    start: (n) => log.push(`start ${n}`),
    stop: (n) => log.push(`stop ${n}`),
    visibility: {
      visible: () => visible,
      listen(on) { listens++; listener = on; return () => { listener = null; }; },
    },
  });
  const setVisible = (v: boolean) => { visible = v; listener?.(v); };
  return { reg, log, setVisible, listening: () => listener !== null, listens: () => listens };
}

test("a shared clock starts once for N subscribers and stops when the last one leaves", () => {
  const { reg, log, listening } = clocks();
  const offs = Array.from({ length: 50 }, () => reg.subscribe("bob"));
  assert.deepEqual(log, ["start bob"]);
  assert.equal(reg.running("bob"), true);
  offs.slice(1).forEach((off) => off());
  assert.deepEqual(log, ["start bob"], "the clock runs while one subscriber is left");
  offs[0]();
  offs[0](); // a second unsubscribe does nothing
  assert.deepEqual(log, ["start bob", "stop bob"]);
  assert.equal(reg.running("bob"), false);
  assert.equal(listening(), false, "the visibility listener goes with the last subscriber");
  // Each clock is its own: a blink subscriber does not start the bob.
  const off = reg.subscribe("blink");
  assert.deepEqual(log.slice(2), ["start blink"]);
  off();
});

test("a hidden board stops every clock, and they start again when it shows", () => {
  const { reg, log, setVisible, listens } = clocks();
  const a = reg.subscribe("bob");
  const b = reg.subscribe("pulse");
  reg.subscribe("pulse");
  assert.equal(listens(), 1, "one visibility listener for all clocks");
  setVisible(false);
  assert.deepEqual(log, ["start bob", "start pulse", "stop bob", "stop pulse"]);
  // A subscriber that comes while the board is hidden starts nothing.
  const c = reg.subscribe("spin");
  assert.equal(reg.running("spin"), false);
  a();
  setVisible(true);
  assert.deepEqual(log.slice(4), ["start pulse", "start spin"], "only the clocks with subscribers start again");
  b();
  c();
  assert.equal(reg.running("pulse"), true);
});

test("a board hidden at the first subscribe starts no clock until it shows", () => {
  const { reg, log, setVisible } = clocks(false);
  const off = reg.subscribe("blink");
  assert.deepEqual(log, []);
  setVisible(true);
  assert.deepEqual(log, ["start blink"]);
  off();
  assert.deepEqual(log, ["start blink", "stop blink"]);
});

// The value of an interpolation at loop value t (straight between points).
const valueAt = (c: { inputRange: number[]; outputRange: number[] }, t: number) => {
  for (let i = 1; i < c.inputRange.length; i++) {
    const [x0, x1] = [c.inputRange[i - 1], c.inputRange[i]];
    if (t <= x1) return c.outputRange[i - 1] + ((c.outputRange[i] - c.outputRange[i - 1]) * (t - x0)) / (x1 - x0);
  }
  return c.outputRange[c.outputRange.length - 1];
};

test("the blink and pulse curves are valid interpolations, shifted by the phase", () => {
  for (const phase of [0, 0.1, 0.37, 0.5, 0.9, 0.99]) {
    for (const c of [blinkCurve(phase), pulseCurve(phase)]) {
      assert.equal(c.inputRange[0], 0);
      assert.equal(c.inputRange[c.inputRange.length - 1], 1);
      for (let i = 1; i < c.inputRange.length; i++) assert.ok(c.inputRange[i] > c.inputRange[i - 1], `phase ${phase}: inputRange rises`);
      assert.equal(c.outputRange[0], c.outputRange[c.outputRange.length - 1], `phase ${phase}: the loop has no jump`);
    }
    // Shifted: at loop value t the curve shows the unshifted curve at t + phase.
    for (let t = 0; t < 1; t += 0.0125) {
      for (const curve of [pulseCurve, blinkCurve]) {
        assert.ok(Math.abs(valueAt(curve(phase), t) - valueAt(curve(0), (t + phase) % 1)) < 1e-9, `${curve.name} phase ${phase} at ${t}`);
      }
    }
  }
  // The blink: open most of the cycle, closed to BLINK_SCALE for a short window.
  const blink = blinkCurve(0);
  assert.equal(Math.min(...blink.outputRange), BLINK_SCALE);
  const closed = Array.from({ length: 4000 }, (_, i) => valueAt(blink, i / 4000)).filter((v) => v < 1).length;
  assert.ok(closed <= BLINK_CLOSED_MS + 1, `the eyes close for ${closed} ms of ${BLINK_MS}`);
  // The pulse: full, down to ASK_PULSE_MIN, full again.
  assert.deepEqual(pulseCurve(0), { inputRange: [0, 0.5, 1], outputRange: [1, ASK_PULSE_MIN, 1] });
  assert.deepEqual(spinCurve(0.25), { inputRange: [0, 1], outputRange: ["90deg", "450deg"] });
});

test("the robot's motion values: bob, blink, lamp pulse, ring turn, paused opacity and eye", () => {
  assert.deepEqual(ROBOT_CLOCK_MS, { bob: 1100, blink: BLINK_MS, pulse: ASK_PULSE_MS, spin: ASK_RING_MS });
  assert.deepEqual([BLINK_MS, BLINK_CLOSED_MS, ASK_PULSE_MS, ASK_RING_MS, PAUSED_OPACITY, PAUSED_EYE], [4000, 150, 1200, 12000, 0.55, 0.5]);
});
