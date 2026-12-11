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

// A list whose rows enter and exit (docs/design.md section 3). `presenceDiff` compares two lists of keys: `entering` are the keys
// new in `next`, `leaving` the keys gone from it with the index each had in `prev`, `kept` the rest in `next` order.
export function presenceDiff(prev: readonly string[], next: readonly string[]) {
  const was = new Set(prev);
  const is = new Set(next);
  return {
    kept: next.filter((k) => was.has(k)),
    entering: next.filter((k) => !was.has(k)),
    leaving: prev.flatMap((key, index) => (is.has(key) ? [] : [{ key, index }])),
  };
}

export type PresenceEntry<T> = { key: string; item: T; leaving: boolean; entering: boolean };

// The rows to render after a feed update: every row of `next` in order (a row that was leaving and is back is revived under its one
// key), plus each row that just left (or is still leaving), kept at its old position until its exit ends. `prev` null is the first
// mount: nothing enters.
export function presenceMerge<T>(prev: readonly PresenceEntry<T>[] | null, next: readonly T[], keyOf: (t: T) => string): PresenceEntry<T>[] {
  const rows: PresenceEntry<T>[] = next.map((item) => ({ key: keyOf(item), item, leaving: false, entering: prev !== null }));
  if (!prev) return rows;
  const { entering, leaving } = presenceDiff(prev.map((e) => e.key), rows.map((e) => e.key));
  const fresh = new Set(entering);
  for (const r of rows) r.entering = fresh.has(r.key);
  // Leaving rows go back at their old index, lowest first, so each insert lands after the ones before it.
  for (const { key, index } of leaving) {
    const old = prev.find((e) => e.key === key)!;
    rows.splice(Math.min(index, rows.length), 0, { key, item: old.item, leaving: true, entering: false });
  }
  return rows;
}
