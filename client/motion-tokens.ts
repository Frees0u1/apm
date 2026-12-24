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
