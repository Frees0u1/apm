// The board's motion vocabulary as plain values (docs/design.md section 3, "Motion tokens and helpers").
// No react-native import: the hooks live in ./motion.ts, and this file is unit-tested under node --test.

export type Feel = "snap" | "glide" | "flow" | "pop";

// RN `Animated.spring` physics (mass 1) from oil-motion-effect `spring.mjs --tokens`; `ms` is the settle time.
export const FEELS: Record<Feel, { stiffness: number; damping: number; mass: number; ms: number }> = {
  snap: { stiffness: 503.6, damping: 39.5, mass: 1, ms: 229 },
  glide: { stiffness: 223.8, damping: 29.9, mass: 1, ms: 497 },
  flow: { stiffness: 157.9, damping: 25.1, mass: 1, ms: 592 },
  pop: { stiffness: 385.5, damping: 26.7, mass: 1, ms: 351 },
};

export const spring = (feel: Feel) => {
  const { stiffness, damping, mass } = FEELS[feel];
  return { stiffness, damping, mass };
};

// Exits accelerate (cubic-bezier(0.55, 0, 1, 0.45)) and take 65% of the entry time.
export const EXIT_BEZIER = [0.55, 0, 1, 0.45] as const;
export const EXIT_EASING = `cubic-bezier(${EXIT_BEZIER.join(", ")})`;
export const EXIT_RATIO = 0.65;
export const exitMs = (feel: Feel) => Math.round(FEELS[feel].ms * EXIT_RATIO);

// A pressed control shrinks to this and springs back.
export const PRESS_SCALE = 0.97;

// The provider card flip (docs/design.md 14.4): a timing turn, not a spring, so the turn reads as a turn. The turn back
// is about 65% of the turn in. Reduced motion: a crossfade of FLIP_FADE_MS in place. The saved check mark holds, then fades.
export const FLIP_IN = { ms: 480, bezier: [0.3, 0.6, 0.2, 1] } as const;
export const FLIP_OUT = { ms: 320, bezier: [0.4, 0, 0.2, 1] } as const;
export const FLIP_FADE_MS = 150;
export const FLIP_PERSPECTIVE = 900;
export const SAVED_HOLD_MS = 1600;
export const SAVED_FADE_MS = 200;

// Under reduce motion translate and scale land at once; only opacity still fades.
export type Channel = "opacity" | "translate" | "scale";
export const reduced = (channel: Channel, reduceMotion: boolean) => reduceMotion && channel !== "opacity";

// A meter's fill as a fraction in [0, 1]: a missing value, a max of 0 or a non-finite number is empty.
export const meterFraction = (value: number | null | undefined, max = 1) =>
  value == null || !Number.isFinite(value) || !Number.isFinite(max) || max <= 0 ? 0 : Math.min(1, Math.max(0, value / max));

// A meter animates only when its fraction really changed; mount and an unchanged refresh leave it alone.
export const meterShouldAnimate = (from: number, to: number) => from !== to;

// Where an enter animation starts on mount: shown already, unless `appear` asks for the entry to play on mount too.
export const enterStart = (visible: boolean, appear: boolean) => (visible && !appear ? 1 : 0);

// Which way a view enters: +1 when the chosen tab is to the right of the one left (it comes in from the right), -1 from
// the left, 0 when nothing moved or a view is not in the order (the settings page).
export const viewDirection = <T>(order: readonly T[], from: T | null, to: T | null): -1 | 0 | 1 => {
  const a = from === null ? -1 : order.indexOf(from);
  const b = to === null ? -1 : order.indexOf(to);
  return a < 0 || b < 0 || a === b ? 0 : b > a ? 1 : -1;
};

// A count badge pops only when its number changes while it is shown: not on mount (prev is null), not when it appears
// from or drops to 0, and never under reduce motion.
export const countPops = (prev: number | null, next: number, reduceMotion: boolean) =>
  !reduceMotion && prev !== null && prev > 0 && next > 0 && prev !== next;

// How far a view slides in from the side of the chosen tab.
export const VIEW_SHIFT = 16;

// The robots of the Agents tab (docs/design.md 10.7): a robot that arrives drops RIDER_DROP px onto its crate in
// RIDER_DROP_MS; the crate's chips then scale in from 0, from CHIP_IN_DELAY to CHIP_IN_DELAY + CHIP_IN_MS after the
// arrival; a working robot bobs one cycle per BOB_MS.
export const RIDER_DROP = 16;
export const RIDER_DROP_MS = 250;
export const CHIP_IN_DELAY = 250;
export const CHIP_IN_MS = 350;
export const BOB_MS = 1100;
// The bob as an interpolation of a 0..1 loop: a sine of `amp` px each way, shifted by `phase` (0..1) of a cycle, in
// `steps` straight pieces. A negative value moves the robot up.
export function bobCurve(amp: number, phase: number, steps = 12) {
  const inputRange = Array.from({ length: steps + 1 }, (_, i) => i / steps);
  return { inputRange, outputRange: inputRange.map((t) => -amp * Math.sin(2 * Math.PI * (t + phase))) };
}

/* ---------- The robot's state motion (docs/design.md 10.3, 10.7) ---------- */

// An idle robot blinks both eyes once per BLINK_MS: they close to BLINK_SCALE of their height for BLINK_CLOSED_MS.
export const BLINK_MS = 4000;
export const BLINK_CLOSED_MS = 150;
export const BLINK_SCALE = 0.1;
// An asking robot's lamp pulses from ASK_PULSE_MIN to full opacity and back once per ASK_PULSE_MS, and its dashed ring
// turns once per ASK_RING_MS.
export const ASK_PULSE_MS = 1200;
export const ASK_PULSE_MIN = 0.4;
export const ASK_RING_MS = 12000;
// A paused robot (a quota wait) is drawn at PAUSED_OPACITY with its eyes open to PAUSED_EYE of their height (the lid down).
export const PAUSED_OPACITY = 0.55;
export const PAUSED_EYE = 0.5;

export type RobotMode = "running" | "idle" | "asking" | "paused";
export type RobotLoop = "bob" | "blink" | "pulse" | "spin";
export const ROBOT_LOOPS: readonly RobotLoop[] = ["bob", "blink", "pulse", "spin"];
// One cycle of each shared robot clock.
export const ROBOT_CLOCK_MS: Record<RobotLoop, number> = { bob: BOB_MS, blink: BLINK_MS, pulse: ASK_PULSE_MS, spin: ASK_RING_MS };

// The robot's state from the agent's state and the quota pause. An asking robot does not dim: asking wins over paused.
// Paused wins over running and idle.
export function robotMode(state: "running" | "idle" | "attention", paused: boolean): RobotMode {
  if (state === "attention") return "asking";
  return paused ? "paused" : state;
}

// What a still robot shows in each state: the lamp's tone and its glow, the eyes' ink and how far they are open (1 open,
// PAUSED_EYE half), the dashed ring and the opacity. Reduce motion draws only this.
export type RobotLook = { lamp: "success" | "warning" | "off"; glow: boolean; eyeInk: "light" | "warning"; eyeOpen: number; ring: boolean; opacity: number };
export const ROBOT_MOTION: Record<RobotMode, { loops: readonly RobotLoop[]; still: RobotLook }> = {
  running: { loops: ["bob"], still: { lamp: "success", glow: true, eyeInk: "light", eyeOpen: 1, ring: false, opacity: 1 } },
  idle: { loops: ["blink"], still: { lamp: "off", glow: false, eyeInk: "light", eyeOpen: 1, ring: false, opacity: 1 } },
  asking: { loops: ["pulse", "spin"], still: { lamp: "warning", glow: true, eyeInk: "warning", eyeOpen: 1, ring: true, opacity: 1 } },
  paused: { loops: [], still: { lamp: "off", glow: false, eyeInk: "light", eyeOpen: PAUSED_EYE, ring: false, opacity: PAUSED_OPACITY } },
};

// The loops a robot runs: its state's loops, none under reduce motion. The arrays are constants, so a caller can memoize on them.
const NO_LOOPS: readonly RobotLoop[] = [];
export const robotLoops = (mode: RobotMode, reduceMotion: boolean): readonly RobotLoop[] => (reduceMotion ? NO_LOOPS : ROBOT_MOTION[mode].loops);

// A curve given by key points [t, value] over one 0..1 cycle (t from 0 to 1, straight between them), as an interpolation
// of the loop's 0..1 value shifted by `phase` (0..1) of a cycle: at loop value t it gives the curve's value at t + phase.
export function cycleCurve(keys: readonly (readonly [number, number])[], phase: number) {
  const p = ((phase % 1) + 1) % 1;
  const at = (x: number) => {
    for (let i = 1; i < keys.length; i++) {
      const [x0, y0] = keys[i - 1];
      const [x1, y1] = keys[i];
      if (x <= x1) return x1 === x0 ? y1 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
    return keys[keys.length - 1][1];
  };
  const points = new Map<number, number>([[0, at(p)], [1, at(p)]]);
  for (const [x, y] of keys) {
    const t = (((x - p) % 1) + 1) % 1;
    if (t > 0 && t < 1) points.set(t, y);
  }
  const sorted = [...points].sort((a, b) => a[0] - b[0]);
  return { inputRange: sorted.map(([t]) => t), outputRange: sorted.map(([, y]) => y) };
}

// The blink as the eyes' scaleY: open (1) for most of the cycle, closed to BLINK_SCALE in the middle of a BLINK_CLOSED_MS
// window at the end of the cycle.
export const blinkCurve = (phase: number) => {
  const w = BLINK_CLOSED_MS / BLINK_MS;
  return cycleCurve([[0, 1], [1 - w, 1], [1 - w / 2, BLINK_SCALE], [1, 1]], phase);
};
// The lamp's pulse as its opacity: full, down to ASK_PULSE_MIN at half the cycle, full again.
export const pulseCurve = (phase: number) => cycleCurve([[0, 1], [0.5, ASK_PULSE_MIN], [1, 1]], phase);
// The ring's turn: one full turn per cycle, starting at `phase` of a turn.
export const spinCurve = (phase: number) => ({ inputRange: [0, 1], outputRange: [`${phase * 360}deg`, `${phase * 360 + 360}deg`] });

// Shared clocks, one per name: every subscriber of a name reads the same loop, so many robots on the board run one timer
// per motion and not one per robot. A clock runs while it has a subscriber and the board is visible: the first subscriber
// starts it, the last one to leave stops it, and a hidden board stops every clock until it shows again. The board's
// visibility is read and listened to only while any clock has a subscriber. `start`, `stop` and `visibility` are injected.
export type Visibility = { visible(): boolean; listen(on: (visible: boolean) => void): () => void };
export function createClockRegistry<N extends string>(o: { start(name: N): void; stop(name: N): void; visibility: Visibility }) {
  const counts = new Map<N, number>();
  const running = new Set<N>();
  let visible = true;
  let unlisten: (() => void) | null = null;
  const sync = (name: N) => {
    const want = visible && (counts.get(name) ?? 0) > 0;
    if (want && !running.has(name)) { running.add(name); o.start(name); }
    else if (!want && running.has(name)) { running.delete(name); o.stop(name); }
  };
  return {
    // Subscribe to one clock; the returned function unsubscribes (a second call does nothing).
    subscribe(name: N): () => void {
      if (counts.size === 0) {
        visible = o.visibility.visible();
        unlisten = o.visibility.listen((v) => {
          visible = v;
          for (const n of counts.keys()) sync(n);
        });
      }
      counts.set(name, (counts.get(name) ?? 0) + 1);
      sync(name);
      let done = false;
      return () => {
        if (done) return;
        done = true;
        const n = (counts.get(name) ?? 1) - 1;
        if (n > 0) counts.set(name, n); else counts.delete(name);
        sync(name);
        if (counts.size === 0) { unlisten?.(); unlisten = null; }
      };
    },
    running: (name: N) => running.has(name),
  };
}

// A batch of cards that enter or leave together is staggered 60 ms apart (inside the 40-80 ms band), and the whole
// batch, its last entry included, finishes within 800 ms: the delay is capped so delay + entry time stays under it.
export const STAGGER_MS = 60;
export const BATCH_MS = 800;
export const staggerDelay = (index: number, feel: Feel = "glide") => Math.min(Math.max(0, index) * STAGGER_MS, BATCH_MS - FEELS[feel].ms);

// Which way a card moves between columns: 1 towards a later column, -1 towards an earlier one, 0 when unknown.
export const moveDirection = (from: number, to: number) => (from < 0 || to < 0 ? 0 : Math.sign(to - from));

// A card whose layout y jumped from `oldY` to `newY` is drawn where it was and springs to 0. `current` is the offset still
// running when it moves again, so a second change mid-animation continues from the card's drawn place instead of jumping.
export const slideFrom = (current: number, oldY: number, newY: number) => current + (oldY - newY);

// The cards a list shows: the current ones in order, and the ones a refresh removed, kept (leaving) until their exit ends.
// One entry per key, so a card that is moved and refetched is never shown twice, and a card that comes back stops leaving.
// fresh: the card plays its entry when it mounts; order: its place in the batch that added or removed it, for the stagger.
export type Entry<T> = { key: string; item: T; leaving: boolean; fresh: boolean; order: number };

export function mergePresence<T>(prev: Entry<T>[], items: T[], keyOf: (t: T) => string, animate: boolean): Entry<T>[] {
  const old = new Map(prev.map((e) => [e.key, e]));
  let added = 0;
  const out: Entry<T>[] = items.map((item) => {
    const key = keyOf(item);
    const e = old.get(key);
    return e ? { ...e, item, leaving: false } : { key, item, leaving: false, fresh: animate, order: added++ };
  });
  const present = new Set(out.map((e) => e.key));
  let removed = 0;
  prev.forEach((e, i) => {
    if (present.has(e.key)) return;
    const entry = e.leaving ? e : { ...e, leaving: true, order: removed++ };
    // Keep it where it was: after the nearest earlier card that is still shown, else first.
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const k = out.findIndex((x) => x.key === prev[j].key);
      if (k >= 0) { at = k + 1; break; }
    }
    out.splice(at, 0, entry);
  });
  return out;
}

// The entry started: the card is no longer fresh, so a remount (a collapsed lane opened, a row scrolled back) shows it at once.
export const settle = <T>(list: Entry<T>[], key: string) => list.map((e) => (e.key === key && e.fresh ? { ...e, fresh: false } : e));

// The exit finished: drop the card, unless it came back meanwhile.
export const dropLeaving = <T>(list: Entry<T>[], key: string) => list.filter((e) => !(e.key === key && e.leaving));

// The picked-up card's scale in the drag image.
export const DRAG_SCALE = 1.02;

// Where a card was when a move started, by key, until the card shows up in its new place. An entry older than TRAVEL_TTL is
// gone: a write drops the expired ones, so keys of cards that never came back do not pile up.
export type Travel = { dir: number; at: number; x?: number; y?: number };
export const TRAVEL_TTL = 4000;
export function createTravels(clock: () => number = Date.now) {
  const map = new Map<string, Travel>();
  return {
    record(key: string, dir: number): Travel {
      const now = clock();
      for (const [k, t] of map) if (now - t.at > TRAVEL_TTL) map.delete(k);
      const t: Travel = { dir, at: now };
      map.set(key, t);
      return t;
    },
    peek(key: string): Travel | undefined {
      const t = map.get(key);
      if (t && clock() - t.at > TRAVEL_TTL) { map.delete(key); return undefined; }
      return t;
    },
    size: () => map.size,
  };
}
