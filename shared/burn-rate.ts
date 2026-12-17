// Quota pace: how fast a provider's usage window fills compared with the time left until it resets (docs/design.md 9.2a).
// Pure steps over the panel's provider blocks; the board's burn-rate chip draws from them.
import type { ProviderBlock } from "./panel.ts";

export type BurnTone = "success" | "warning" | "danger";
// The only place the band limits live: projected percent of the window used at reset, below `below` is the tone.
export const BURN_BANDS: readonly { below: number; tone: BurnTone }[] = [
  { below: 70, tone: "success" },
  { below: 100, tone: "warning" },
  { below: Infinity, tone: "danger" },
];
// Under this share of the window gone by, a projection is noise: no pace.
export const MIN_ELAPSED = 0.1;

const HOUR = 3600_000;
// The window's length from its id or name (the same words as isLongWindow in workflow/lib/engine/quota.mjs); null when unknown.
export function windowLengthMs(w: { id?: string | null; name: string }): number | null {
  const text = `${w.id ?? ""} ${w.name}`;
  if (/week|\b7d\b|seven.?day/i.test(text)) return 7 * 24 * HOUR;
  if (/\b5h\b|five.?hour|session/i.test(text)) return 5 * HOUR;
  return null;
}

export const bandOf = (projectedPercent: number): BurnTone => BURN_BANDS.find((b) => projectedPercent < b.below)!.tone;

export type WindowPace = { projectedPercent: number; band: BurnTone };
// The projected percent of the window used at reset, or null when it cannot be told.
export function windowPace(w: { id?: string | null; name: string; usedPercent: number | null; resetsAt: string | null }, now: number): WindowPace | null {
  const length = windowLengthMs(w);
  if (length == null || w.usedPercent == null || w.resetsAt == null) return null;
  const reset = Date.parse(w.resetsAt);
  if (!Number.isFinite(reset)) return null;
  // A window past its reset has reset already (usageFor drops it too): no pace until the next report.
  if (reset <= now) return null;
  const elapsed = 1 - (reset - now) / length;
  if (elapsed < MIN_ELAPSED) return null;
  const projectedPercent = w.usedPercent / elapsed;
  return { projectedPercent, band: bandOf(projectedPercent) };
}

export type ProviderBurn = { provider: string; window: string; usedPercent: number; resetsAt: string; projectedPercent: number; band: BurnTone };
// For each provider of the active profile (allowed), its window with the highest projection; providers with no pace are left out.
export function burnRate(providers: ProviderBlock[], now: number): ProviderBurn[] {
  const out: ProviderBurn[] = [];
  for (const p of providers) {
    if (!p.allowed) continue;
    let best: ProviderBurn | null = null;
    for (const w of p.quota?.windows ?? []) {
      const pace = windowPace(w, now);
      if (!pace || (best && best.projectedPercent >= pace.projectedPercent)) continue;
      best = { provider: p.name, window: w.name, usedPercent: w.usedPercent!, resetsAt: w.resetsAt!, ...pace };
    }
    if (best) out.push(best);
  }
  return out;
}
export const worstBand = (rows: ProviderBurn[]): BurnTone => (rows.some((r) => r.band === "danger") ? "danger" : rows.some((r) => r.band === "warning") ? "warning" : "success");
