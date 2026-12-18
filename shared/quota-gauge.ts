// Quota as fuel-gauge dials (docs/design.md 9.3.4): one dial per provider, one per agy pool, nested rings (session
// outside, weekly inside it, any other window innermost). Pure steps over the panel's provider block; the board draws them.
import { BURN_BANDS, windowLengthMs } from "./burn-rate.ts";
import type { BurnTone } from "./burn-rate.ts";
import type { ProviderBlock } from "./panel.ts";

export type RingKind = "session" | "weekly" | "other";
export type RingTone = BurnTone | "unknown";
export type Ring = { kind: RingKind; name: string; usedPercent: number | null; remainingPercent: number | null; resetsAt: string | null; tone: RingTone };
export type Dial = { key: string; label: string | null; rings: Ring[] };

const KIND_ORDER: RingKind[] = ["session", "weekly", "other"];
const DAY = 24 * 3600_000;

function kindOf(w: { id?: string | null; name: string }): RingKind {
  const length = windowLengthMs(w);
  return length == null ? "other" : length >= 7 * DAY ? "weekly" : "session";
}

// Green below the burn-rate warning limit (70% used), amber from it; a window the engine cannot use is red.
function toneOf(usedPercent: number | null, blocked: boolean): RingTone {
  if (blocked) return "danger";
  if (usedPercent == null) return "unknown";
  return usedPercent < BURN_BANDS[0].below ? "success" : "warning";
}

type Win = NonNullable<ProviderBlock["quota"]>["windows"][number];

function ringOf(w: Win): Ring {
  const used = w.usedPercent == null ? null : Math.min(100, Math.max(0, w.usedPercent));
  return { kind: kindOf(w), name: w.name, usedPercent: used, remainingPercent: used == null ? null : 100 - used, resetsAt: w.resetsAt, tone: toneOf(used, !!w.blocked) };
}

// The dials of one provider: a dial per distinct pool (none: one dial), each with its rings ordered session, weekly, other.
// No quota report, or no window: no dial (the board shows "usage unknown").
export function quotaDials(p: ProviderBlock): Dial[] {
  const byPool = new Map<string, Win[]>();
  for (const w of p.quota?.windows ?? []) byPool.set(w.pool ?? "", [...(byPool.get(w.pool ?? "") ?? []), w]);
  return [...byPool].map(([pool, windows]) => ({
    key: pool,
    label: pool || null,
    // sort is stable: windows of one kind keep the report's order
    rings: windows.map(ringOf).sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)),
  }));
}

// The lowest remaining percent over a dial's rings (its centre figure); null when no ring has a usage.
export function lowestRemaining(d: Dial): number | null {
  const left = d.rings.map((r) => r.remainingPercent).filter((x): x is number => x != null);
  return left.length ? Math.min(...left) : null;
}

const KIND_WORD: Record<RingKind, string> = { session: "Session", weekly: "Weekly", other: "" };
// "Session 59% left", "Gemini · Weekly 12% left"; a blocked ring says so.
export function ringText(r: Ring): string {
  const word = KIND_WORD[r.kind] || r.name;
  const left = r.remainingPercent == null ? "usage unknown" : r.tone === "danger" ? `${Math.round(r.remainingPercent)}% left, unusable` : `${Math.round(r.remainingPercent)}% left`;
  return `${word} ${left}`;
}

export const dialLabel = (provider: string, d: Dial): string => `${d.label ? `${provider} ${d.label}` : provider}: ${d.rings.map(ringText).join(", ")}`;

export type DialColors = { track: string; success: string; warning: string; danger: string; unknown: string };
export const DIAL_SIZE = 64;
const STROKE = 5;
const GAP = 2;

// The dial as an SVG string: a track and a remaining-percent arc per ring, from twelve o'clock clockwise, outermost first.
export function dialSvg(d: Dial, colors: DialColors, size = DIAL_SIZE): string {
  const c = size / 2;
  const rings = d.rings.map((r, i) => {
    const radius = c - STROKE / 2 - i * (STROKE + GAP);
    if (radius <= STROKE) return "";
    // a ring the engine cannot use shows a red track, so it reads red even with nothing left to fill
    const track = `<circle cx="${c}" cy="${c}" r="${radius}" fill="none" stroke="${r.tone === "danger" ? colors.danger : colors.track}"${r.tone === "danger" ? ' stroke-opacity="0.35"' : ""} stroke-width="${STROKE}"/>`;
    if (!r.remainingPercent) return track;
    const arc = `<circle cx="${c}" cy="${c}" r="${radius}" fill="none" stroke="${colors[r.tone]}" stroke-width="${STROKE}" stroke-linecap="butt" pathLength="100" stroke-dasharray="${r.remainingPercent.toFixed(2)} 100" transform="rotate(-90 ${c} ${c})"/>`;
    return track + arc;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}">${rings.join("")}</svg>`;
}

// A grey empty dial for a provider with no usage report.
export const unknownDialSvg = (colors: DialColors, size = DIAL_SIZE): string => dialSvg({ key: "", label: null, rings: [{ kind: "session", name: "", usedPercent: null, remainingPercent: null, resetsAt: null, tone: "unknown" }] }, colors, size);
