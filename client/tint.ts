// State colors for the boards (docs/design.md 1.1.1): each column, and every card in it, has its own
// soft color family. Every color is mixed from the host theme's own tokens towards the family's hue, so any Paseo
// theme keeps working; a token that is not a plain hex or rgb() color leaves the board neutral, as before.

// A color family: a hue, and how saturated it is relative to the others (1 = a full family, near 0 = a gray).
export type Family = { readonly hue: number; readonly sat: number };
const family = (hue: number, sat = 1): Family => ({ hue, sat });

// One family per kit state, spread around the color wheel so neighboring columns never share one.
const STATES: Record<string, Family> = {
  ready: family(205), // blue: ready for an agent
  working: family(140), // green: an agent works on it
  blocked: family(2), // red: waits on the maintainer's answer
  pendingreview: family(270), // purple: waits on the maintainer's review
  pendingdesign: family(322), // magenta: a design waits on the maintainer
  backlog: family(0, 0), // gray: deferred, nobody holds it
  triage: family(46), // amber: the maintainer decides
};
// The Reviews board's columns (server/logic.ts prColumn): the same family as the state they hold.
// Revise (the verifier failed the head) takes Triage's amber, which never shows on the Reviews board: 44° from the
// red of a Blocked PR's card and 94° from Working's green (docs/design.md 1.1.1).
const COLUMNS: Record<string, Family> = { review: STATES.pendingreview, revise: STATES.triage, working: STATES.working, merge: family(188) /* cyan */ };

// The family of a kit state label, or null (no state, or a label the kit does not define: see boardFamilies).
// `blocked` is the repository's own blocked label, which may be named differently.
export function stateFamily(state: string | null | undefined, blocked?: string | null): Family | null {
  if (!state) return null;
  if (blocked && state === blocked) return STATES.blocked;
  return STATES[state.toLowerCase()] ?? null;
}
export const columnFamily = (column: string): Family | null => COLUMNS[column] ?? null;
// Purple tint for the Manual mode badge (matches `#5319E7`).
export const MANUAL_FAMILY: Family = family(263);

// Families for state labels the kit does not define, in the gaps between the kit's hues: lime, teal, indigo, violet.
const SPARE: Family[] = [family(93), family(172), family(238), family(296)];

// Every Tasks column's family: the kit's own for kit states (and the blocked label), then the spare families in
// column order for the repository's other labels, so no two columns share one until the spares run out.
// `blocked` lists every repository's blocked label, since repositories may name it differently.
export function boardFamilies(columns: string[], blocked: readonly string[] = []): Map<string, Family> {
  const out = new Map<string, Family>();
  let spare = 0;
  for (const col of columns) {
    const f = (blocked.includes(col) ? STATES.blocked : stateFamily(col)) ?? SPARE[spare++ % SPARE.length];
    out.set(col, f);
  }
  return out;
}

type Tokens = {
  surface0: string; surface1: string; surface2: string; border: string; foreground: string; foregroundMuted: string;
  statusSuccess: string; statusWarning: string; statusDanger: string;
};
// What a tinted column draws with. card, border, chip and muted replace surface1, border, surface2 and
// foregroundMuted inside its cards; lane is the column's own background; dot marks its title and pill.
// success, warning and danger are the status colors, moved like muted so check results and errors stay readable.
export type Tone = {
  lane: string; card: string; border: string; chip: string; muted: string; dot: string; strong: string;
  success: string; warning: string; danger: string;
};
type Rgb = [number, number, number];

// How far each surface moves towards the family's color. Dark surfaces need more to show the same tint.
const MIX = { light: { lane: 0.06, card: 0.16, border: 0.38, chip: 0.26, strong: 0.32 }, dark: { lane: 0.07, card: 0.2, border: 0.45, chip: 0.28, strong: 0.36 } };

export function tone(c: Tokens, f: Family | null): Tone | null {
  if (!f) return null;
  const { hue, sat } = f;
  const t = { s0: parse(c.surface0), s1: parse(c.surface1), s2: parse(c.surface2), b: parse(c.border), fg: parse(c.foreground), m: parse(c.foregroundMuted) };
  if (!t.s0 || !t.s1 || !t.s2 || !t.b || !t.fg || !t.m) return null;
  const dark = luminance(t.s0) < 0.4;
  const k = dark ? MIX.dark : MIX.light;
  const base = hsl(hue, (dark ? 0.5 : 0.6) * sat, dark ? 0.6 : 0.5);
  const lane = mix(t.s0, base, k.lane), card = mix(t.s1, base, k.card), chip = mix(t.s2, base, k.chip), strong = mix(t.s1, base, k.strong);
  return {
    lane: hex(lane), card: hex(card), chip: hex(chip), strong: hex(strong),
    border: hex(mix(t.b, base, k.border)),
    muted: hex(readable(t.m, t.fg, [lane, card, chip, strong])),
    dot: hex(hsl(hue, (dark ? 0.45 : 0.55) * sat, dark ? 0.62 : 0.48)),
    success: status(c.statusSuccess, t.fg, [card, chip]),
    warning: status(c.statusWarning, t.fg, [card, chip]),
    danger: status(c.statusDanger, t.fg, [card, chip]),
  };
}

// A status color readable on the given surfaces; one that does not parse is drawn as the theme gives it.
function status(color: string, fg: Rgb, bgs: Rgb[]): string {
  const rgb = parse(color);
  return rgb ? hex(readable(rgb, fg, bgs)) : color;
}

// Tones per theme (by its token values, so a host that rebuilds its colors object still hits) and family: every
// card in a column shares one tone object, and nothing is mixed twice. A session sees a handful of themes.
const cache = new Map<string, Map<Family, Tone | null>>();
const TOKEN_KEYS = ["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "statusSuccess", "statusWarning", "statusDanger"] as const;
export function cachedTone(c: Tokens, f: Family | null): Tone | null {
  if (!f) return null;
  const key = TOKEN_KEYS.map((k) => c[k]).join();
  let byFamily = cache.get(key);
  if (!byFamily) cache.set(key, (byFamily = new Map()));
  if (!byFamily.has(f)) byFamily.set(f, tone(c, f));
  return byFamily.get(f)!;
}

// The color of a state icon (client/state-icon.ts): the family's hue, dark enough on a light card and light enough on a
// dark one to keep 3:1 non-text contrast (WCAG 1.4.11). A neutral family gives a gray.
export function iconColor(f: Family | null, dark: boolean): string {
  const { hue, sat } = f ?? { hue: 0, sat: 0 };
  return hex(hsl(hue, (dark ? 0.55 : 0.65) * sat, dark ? 0.62 : 0.36));
}

// `muted` moved towards `fg` until it reads at 4.5:1 on every given background; any color that does not parse is returned as given.
export function mutedOn(muted: string, fg: string, bgs: string[]): string {
  const m = parse(muted), f = parse(fg), b = bgs.map(parse);
  return m && f && b.every((x): x is Rgb => !!x) ? hex(readable(m, f, b)) : muted;
}

// An edge color (a border) moved from `border` towards `toward` until it reads at `ratio` (3:1, the non-text contrast of WCAG
// 1.4.11, unless given) on every given background; any color that does not parse is returned as `border` as given.
export function edgeOn(border: string, toward: string, bgs: string[], ratio = 3): string {
  const e = parse(border), t = parse(toward), b = bgs.map(parse);
  return e && t && b.every((x): x is Rgb => !!x) ? hex(readable(e, t, b, ratio)) : border;
}

// A link color readable at 4.5:1 on `surface1` in light and dark themes (never raw `accent`, docs/design.md 1.1).
// Falls back to `foreground` when a token does not parse.
export function linkColor(c: { surface1: string; foreground: string }): string {
  const s1 = parse(c.surface1), fg = parse(c.foreground);
  if (!s1 || !fg) return c.foreground;
  const dark = luminance(s1) < 0.4;
  const base = hsl(222, dark ? 0.85 : 0.72, dark ? 0.72 : 0.48);
  return hex(readable(base, fg, [s1]));
}

// The muted color moved towards the foreground until it reads at `ratio` (4.5:1 for text) on every given background.
function readable(muted: Rgb, fg: Rgb, bgs: Rgb[], ratio = 4.5): Rgb {
  for (let i = 0; i <= 20; i++) {
    const m = mix(muted, fg, i / 20);
    if (bgs.every((bg) => contrast(m, bg) >= ratio)) return m;
  }
  return fg;
}

export function parse(color: string): Rgb | null {
  const s = color.trim().toLowerCase();
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(s);
  if (m) {
    const h = m[1].length === 3 ? [...m[1]].map((x) => x + x).join("") : m[1];
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as Rgb;
  }
  m = /^rgb\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})\s*\)$/.exec(s);
  if (m) {
    const v = [m[1], m[2], m[3]].map(Number);
    return v.every((x) => x <= 255) ? (v as Rgb) : null;
  }
  return null;
}

// Rounded to whole channels, so the contrast checked is the contrast of the hex drawn.
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [0, 1, 2].map((i) => Math.round(a[i] + (b[i] - a[i]) * t)) as Rgb;
const hex = (c: Rgb) => `#${c.map((x) => Math.min(255, Math.max(0, Math.round(x))).toString(16).padStart(2, "0")).join("")}`;

function hsl(h: number, s: number, l: number): Rgb {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

function luminance(c: Rgb): number {
  const [r, g, b] = c.map((x) => {
    const v = x / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// True when a surface token parses and sits on the dark half of the luminance scale (same cutoff as tone()).
export function isDarkSurface(surface0: string): boolean {
  const rgb = parse(surface0);
  return rgb ? luminance(rgb) < 0.4 : false;
}

export function contrast(a: Rgb, b: Rgb): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

// One step from a filled control's color towards `target`, for its hover (client/kit.tsx Press). null when `bg` cannot be read
// (hsl(), 8-digit hex, a named color), so the control keeps its fill.
export function hoverStep(bg: string, target: string, t = 0.12): string | null {
  const a = parse(bg), b = parse(target);
  return a && b ? hex(mix(a, b, t)) : null;
}

// `a` moved a share `t` (0 to 1) towards `b`. When either color cannot be read the nearer one is returned as given.
export function mixColor(a: string, b: string, t: number): string {
  const x = parse(a), y = parse(b);
  return x && y ? hex(mix(x, y, Math.min(1, Math.max(0, t)))) : t < 0.5 ? a : b;
}

// The speed colour for a heat position of 0 to 2 (`speedHeat`): success to warning for 0 to 1, warning to danger for 1 to 2.
export const heatColor = (heat: number, c: { statusSuccess: string; statusWarning: string; statusDanger: string }): string =>
  heat <= 1 ? mixColor(c.statusSuccess, c.statusWarning, heat) : mixColor(c.statusWarning, c.statusDanger, heat - 1);
