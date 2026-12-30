// Quota as fuel-gauge dials (docs/design.md 9.3.4): one dial per provider, one per agy pool, at most two 270 degree rings
// (weekly outside, session inside), the Fable window as a row beside them. Pure steps over the panel's provider block;
// the board draws them.
import { isFableWindow, isSessionWindow, perHour, poolName, SPEED_SERIES_MS, windowLengthMs, type SpeedSegment } from "./burn-rate.ts";
import type { ProviderBlock } from "./panel.ts";

export type RingKind = "session" | "weekly" | "fable";
export type RingTone = "success" | "warning" | "danger" | "unknown";
export type Ring = { kind: RingKind; name: string; usedPercent: number | null; remainingPercent: number | null; resetsAt: string | null; tone: RingTone };
// weekly and session are the two rings, fable the row; any other window is dropped. spent: the weekly window is used up.
export type Dial = { key: string; label: string | null; weekly: Ring | null; session: Ring | null; fable: Ring | null; spent: boolean };

const isWeeklyWindow = (w: { id?: string | null; name: string }): boolean => !isFableWindow(w) && (windowLengthMs(w) ?? 0) >= 7 * 24 * 3600_000;

// A ring turns amber from this used percent.
const WARNING_USED = 70;
// Green below the warning limit (70% used), amber from it; a window the engine cannot use is red.
function toneOf(usedPercent: number | null, blocked: boolean): RingTone {
  if (blocked) return "danger";
  if (usedPercent == null) return "unknown";
  return usedPercent < WARNING_USED ? "success" : "warning";
}

type Win = NonNullable<ProviderBlock["quota"]>["windows"][number];

function ringOf(w: Win, kind: RingKind): Ring {
  const used = w.usedPercent == null ? null : Math.min(100, Math.max(0, w.usedPercent));
  return { kind, name: w.name, usedPercent: used, remainingPercent: used == null ? null : 100 - used, resetsAt: w.resetsAt, tone: toneOf(used, !!w.blocked) };
}

// The dials of one provider: a dial per distinct pool (none: one dial). Weekly is the first weekly window that is not Fable,
// session the first session window, fable the window named Fable. No quota report, or no window: no dial (the board shows
// "usage unknown"). A pool with only other windows (credits) keeps a dial with no ring.
export function quotaDials(p: ProviderBlock): Dial[] {
  const byPool = new Map<string, Win[]>();
  for (const w of p.quota?.windows ?? []) byPool.set(w.pool ?? "", [...(byPool.get(w.pool ?? "") ?? []), w]);
  return [...byPool].map(([pool, windows]) => {
    const ring = (w: Win | undefined, kind: RingKind) => (w ? ringOf(w, kind) : null);
    const weeklyWin = windows.find(isWeeklyWindow);
    return {
      key: pool,
      label: pool || null,
      weekly: ring(weeklyWin, "weekly"),
      session: ring(windows.find(isSessionWindow), "session"),
      fable: ring(windows.find(isFableWindow), "fable"),
      // the same rule as the engine's long-window gate: a weekly window at 100% used
      spent: weeklyWin?.usedPercent != null && weeklyWin.usedPercent >= 100,
    };
  });
}

// The rings a dial draws, outermost first.
export const dialRings = (d: Dial): Ring[] => [d.weekly, d.session].filter((r): r is Ring => r != null);

// The ring the centre, the reset caption and the label lead with: the window that runs out first. A used-up weekly window
// wins. Otherwise the weekly ring wins only when it has less left than the session; a tie keeps the session. A ring with
// unknown usage never beats a ring with known usage. With one ring, that ring.
export function dialCentreRing(d: Dial): Ring | null {
  if (d.spent) return d.weekly;
  const s = d.session?.remainingPercent;
  const w = d.weekly?.remainingPercent;
  if (s != null && w != null) return w < s ? d.weekly : d.session;
  if (w != null) return d.weekly;
  if (s != null) return d.session;
  return d.session ?? d.weekly;
}

// The centre figure: the remaining percent of the window that runs out first; null when unknown.
export function dialCentre(d: Dial): number | null {
  return dialCentreRing(d)?.remainingPercent ?? null;
}

// "Session 59% left", "Weekly 0% left, used up", "Fable 62% left"; a blocked ring says so.
export function ringText(r: Ring, spent = false): string {
  const word = r.kind === "session" ? "Session" : r.kind === "weekly" ? "Weekly" : "Fable";
  const left = r.remainingPercent == null ? "usage unknown" : `${Math.round(r.remainingPercent)}% left`;
  // a used-up weekly window is blocked too while the quota guard is on: "used up" is the word that explains the grey dial
  return `${word} ${left}${r.kind === "weekly" && spent ? ", used up" : r.remainingPercent != null && r.tone === "danger" ? ", unusable" : ""}`;
}

// The row under the dial: "fable: 62% left", "fable: –" when its usage is unknown; null without a Fable window.
export function fableRow(d: Dial): string | null {
  if (!d.fable) return null;
  return `fable: ${d.fable.remainingPercent == null ? "–" : `${Math.round(d.fable.remainingPercent)}% left`}`;
}

// Time left to a reset in the shortest form: "2d 3h", "4h 20m", "35min". Rounded up to whole minutes, at least 1min.
// null when there is no time or it cannot be read.
export function resetIn(iso: string | null, now: number): string | null {
  const at = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(at)) return null;
  const minutes = Math.max(1, Math.ceil((at - now) / 60_000));
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${minutes}min`;
}

// True when both times parse to the same instant, whatever their ISO form ("…:00Z" and "…:00.000Z"). A missing or unreadable time never matches.
export function sameInstant(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = a ? Date.parse(a) : NaN;
  const y = b ? Date.parse(b) : NaN;
  return Number.isFinite(x) && Number.isFinite(y) && x === y;
}

// The tile title: the provider as the engine names it, with the pool when it has one ("agy:gemini", "claude").
export const dialTitle = (provider: string, d: Dial): string => poolName(provider, d.label);

// The reset the tile shows: the reset of the centre ring (`dialCentreRing`).
export function dialReset(d: Dial): string | null {
  return dialCentreRing(d)?.resetsAt ?? null;
}

// "agy gemini: Session 59% left, resets in 1h 30m; Weekly 65% left, resets in 4d 0h; Fable 62% left" (the centre ring first). A used-up weekly quota
// says "used up"; a blocked ring keeps "unusable".
export const dialLabel = (provider: string, d: Dial, now: number): string => {
  const weeklyFirst = dialCentreRing(d)?.kind === "weekly";
  const parts = [...(weeklyFirst ? [d.weekly, d.session] : [d.session, d.weekly]), d.fable].filter((r): r is Ring => r != null).map((r) => {
    const t = r.kind === "fable" ? null : resetIn(r.resetsAt, now);
    return t ? `${ringText(r, d.spent)}, resets in ${t}` : ringText(r, d.spent);
  });
  return `${d.label ? `${provider} ${d.label}` : provider}: ${parts.join("; ")}`;
};

export type DialColors = { track: string; success: string; warning: string; danger: string; unknown: string };
export const DIAL_SIZE = 64;
const STROKE = 5;
const GAP = 2;

// Both the dial and the speed gauge are open rings of 270 degrees, the gap at the bottom.
const RING_START = 135;
const RING_SWEEP = 270;
const polar = (c: number, radius: number, deg: number) => `${(c + radius * Math.cos((deg * Math.PI) / 180)).toFixed(2)} ${(c + radius * Math.sin((deg * Math.PI) / 180)).toFixed(2)}`;
const arcPath = (c: number, radius: number, from: number, to: number, stroke: string, extra = "") =>
  `<path d="M${polar(c, radius, from)} A${radius} ${radius} 0 ${to - from > 180 ? 1 : 0} 1 ${polar(c, radius, to)}" fill="none" stroke="${stroke}"${extra} stroke-width="${STROKE}" stroke-linecap="butt"/>`;

// The dial as an SVG string: weekly outside, session inside; each ring a full 270 degree track with the remaining percent
// drawn on it from the left end. A used-up weekly quota draws everything in the grey `unknown` colour.
// With an outer label and both rings, one text names the weekly window in the bottom gap of the outer ring.
export function dialSvg(d: Dial, colors: DialColors, size = DIAL_SIZE, outerLabel: string | null = null): string {
  // no weekly or session window (only Fable or other windows): the grey unknown dial, not a blank one
  if (!d.weekly && !d.session) return unknownDialSvg(colors, size);
  const c = size / 2;
  const rings = [d.weekly, d.session].map((r, i) => {
    if (!r) return "";
    const radius = c - STROKE / 2 - i * (STROKE + GAP);
    // a ring the engine cannot use shows a red track, so it reads red even with nothing left to fill (grey wins when spent)
    const red = r.tone === "danger" && !d.spent;
    const track = arcPath(c, radius, RING_START, RING_START + RING_SWEEP, red ? colors.danger : colors.track, red ? ' stroke-opacity="0.35"' : "");
    if (!r.remainingPercent) return track;
    // a full ring is 270 degrees minus a hair, since an arc cannot start and end on the same point
    const fill = d.spent ? colors.unknown : colors[r.tone];
    const end = RING_START + (RING_SWEEP * Math.min(r.remainingPercent, 99.999)) / 100;
    const arc = track + arcPath(c, radius, RING_START, end, fill);
    if (r.remainingPercent >= 100) return arc;
    // a partial fill ends in a round dot, so a 1% to 5% fill still reads as a marker
    const [dx, dy] = polar(c, radius, end).split(" ");
    return `${arc}<circle cx="${dx}" cy="${dy}" r="${STROKE / 2}" fill="${fill}"/>`;
  });
  // The outer label names the weekly window. It shows only on a two-ring dial, in the bottom gap
  // below the ring ends, at the outer radius. The style matches the speed gauge mark labels.
  const label = outerLabel != null && d.weekly && d.session
    ? (() => {
      const radius = c - STROKE / 2;
      // The gap runs from RING_START + RING_SWEEP to RING_START + 360; its centre is at the bottom.
      const [lx, ly] = polar(c, radius, RING_START + RING_SWEEP + (360 - RING_SWEEP) / 2).split(" ");
      return `<text x="${lx}" y="${ly}" font-size="7" text-anchor="middle" dominant-baseline="middle" fill="${colors.unknown}">${outerLabel}</text>`;
    })()
    : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}">${rings.join("")}${label}</svg>`;
}

// The ring position of a speed (0 to 1 along the 270 degree ring), on a log scale of 5x per third of the ring: 4 %/h or less
// is 0, 20 %/h (a full window lasts 5 h) 1/3, 100 %/h (1 h) 2/3, 500 %/h or more 1. Separate from the colour scale
// (`speedHeat`), which is not a dial position.
export const GAUGE_FLOOR_PER_HOUR = 4;
export function gaugePosition(perMinute: number): number {
  const perHour = perMinute * 60;
  if (!(perHour > GAUGE_FLOOR_PER_HOUR)) return 0;
  return Math.min(1, Math.log(perHour / GAUGE_FLOOR_PER_HOUR) / Math.log(5) / 3);
}

// The speed gauge: the dial's size and stroke, an open ring of 270 degrees (gap at the bottom) on a dim track. The speed's
// ring position (`gaugePosition`, 0 to 1) fills the ring from the left end, all in the one `color`. No speed: a bare track.
// Two marks sit across the ring at the speeds that use a full window up in 5 h (20 %/h) and in 1 h (100 %/h), each with its
// label outside the ring. They are drawn in `mark` (a muted colour), never in the fill colour.
export const GAUGE_MARKS = [
  { label: "5 h", position: gaugePosition(20 / 60) },
  { label: "1 h", position: gaugePosition(100 / 60) },
] as const;
export function speedGaugeSvg(position: number | null, color: string, track: string, mark: string = track, size = DIAL_SIZE): string {
  const c = size / 2;
  const r = c - STROKE / 2;
  const at = (v: number) => RING_START + RING_SWEEP * Math.min(Math.max(v, 0), 1);
  const arc = (from: number, to: number, stroke: string) => arcPath(c, r, at(from), at(to), stroke);
  const fill = position == null || !(position > 0) ? "" : arc(0, position, color);
  const marks = GAUGE_MARKS.map((m) => {
    const deg = at(m.position);
    const tick = `<path d="M${polar(c, r - STROKE / 2 - 1, deg)} L${polar(c, r + STROKE / 2 + 1, deg)}" stroke="${mark}" stroke-width="1.5" fill="none" data-mark="${m.label}"/>`;
    const [tx, ty] = polar(c, r + STROKE / 2 + 5.5, deg).split(" ");
    const text = `<text x="${tx}" y="${ty}" font-size="7" text-anchor="middle" dominant-baseline="middle" fill="${mark}">${m.label}</text>`;
    return tick + text;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}">${arc(0, 1, track)}${fill}${marks}</svg>`;
}

// The one-hour speed curve at the gauge size. The x-axis runs from one hour before `now` to `now`.
// The y-axis uses percent per hour. The left, centre and right of the plot are the start, midpoint and end
// of that hour. Each segment draws as its own line. A one-point segment draws as a dot. Empty input draws
// the axis only. `perHour` is the only conversion from percent per minute to percent per hour. The top
// label and the y coordinates share one positive upper bound, also when every value is zero or missing.
// The labels show the numbers only, so long values fit the label column. The face caption names the unit.
export function speedChartSvg(segments: SpeedSegment[], now: number, color: string, track: string, sizeOrOptions: number | { size?: number; labelColor?: string } = DIAL_SIZE): string {
  const size = typeof sizeOrOptions === "number" ? sizeOrOptions : (sizeOrOptions.size ?? DIAL_SIZE);
  const labelColor = typeof sizeOrOptions === "number" ? track : (sizeOrOptions.labelColor ?? track);
  const pad = 3;
  const labelW = 20;
  const plotLeft = pad + labelW;
  const plotRight = size - pad;
  const plotTop = pad;
  const plotBottom = size - pad;
  const plotW = Math.max(1, plotRight - plotLeft);
  const plotH = Math.max(1, plotBottom - plotTop);
  const values = segments.flat().map((p) => perHour(p.perMinute)).filter((v) => Number.isFinite(v) && v > 0);
  const rawMax = values.length ? Math.max(...values) : 1;
  const safeRaw = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 1;
  const ceilScale = (v: number): number => {
    if (v >= 100) return Math.ceil(v - 1e-9);
    if (v >= 10) return Math.ceil(v * 10 - 1e-9) / 10;
    return Math.ceil(v * 100 - 1e-9) / 100;
  };
  const top = ceilScale(safeRaw);
  const x = (at: number) => plotLeft + Math.min(1, Math.max(0, (at - (now - SPEED_SERIES_MS)) / SPEED_SERIES_MS)) * plotW;
  const y = (perMinute: number) => {
    const v = perHour(perMinute);
    const ratio = Number.isFinite(v) ? Math.min(1, Math.max(0, v / top)) : 0;
    return plotBottom - ratio * plotH;
  };
  const fmt = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : `${pad}`);
  const topText = String(top);
  const axis = `<path d="M${fmt(plotLeft)} ${fmt(plotBottom)} L${fmt(plotRight)} ${fmt(plotBottom)}" fill="none" stroke="${track}" stroke-width="1"/>`;
  const labels = `<text x="${fmt(plotLeft - 2)}" y="${fmt(plotTop + 3)}" font-size="6" text-anchor="end" dominant-baseline="middle" fill="${labelColor}">${topText}</text>` +
    `<text x="${fmt(plotLeft - 2)}" y="${fmt(plotBottom)}" font-size="6" text-anchor="end" dominant-baseline="middle" fill="${labelColor}">0</text>`;
  const lines = segments.map((seg, i) => {
    const pts = seg.filter((p) => Number.isFinite(p.at) && Number.isFinite(p.perMinute));
    if (pts.length === 1) return `<circle cx="${fmt(x(pts[0].at))}" cy="${fmt(y(pts[0].perMinute))}" r="1.5" fill="${color}" data-segment="${i}"/>`;
    if (!pts.length) return "";
    return `<path d="M${pts.map((p) => `${fmt(x(p.at))} ${fmt(y(p.perMinute))}`).join(" L")}" fill="none" stroke="${color}" stroke-width="1.5" data-segment="${i}"/>`;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}">${axis}${labels}${lines}</svg>`;
}

// A grey empty dial for a provider with no usage report.
export const unknownDialSvg = (colors: DialColors, size = DIAL_SIZE): string =>
  dialSvg({ key: "", label: null, weekly: { kind: "weekly", name: "", usedPercent: null, remainingPercent: null, resetsAt: null, tone: "unknown" }, session: null, fable: null, spent: false }, colors, size);
