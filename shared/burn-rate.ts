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

export const bandOf = (projectedPercent: number): BurnTone => (BURN_BANDS.find((b) => projectedPercent < b.below) ?? BURN_BANDS[BURN_BANDS.length - 1]).tone;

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

// The current speed (docs/design.md 9.2a): how fast a window fills now, from the engine's recent readings.
export const SPEED_SPAN_MS = 15 * 60_000; // the base reading: the oldest one in this span before the newest
export const FALLBACK_MS = 35 * 60_000; // with none there (Antigravity reports every 15 minutes), the latest one up to this far before
export const STALE_MS = 20 * 60_000; // a newest reading older than this gives no speed
const TREND_UP = 1.25;
const TREND_DOWN = 0.75;
const MINUTE = 60_000;

export type UsageSample = { at: number; usedPercent: number };
export type Trend = "up" | "down" | "flat";
// perMin: percent of the window used per minute; redline: the percent per minute that just uses the window up at its
// reset (null when the reset is unknown or past, and then ratio and band are null too); ratio: perMin / redline.
export type CurrentSpeed = { perMin: number; redline: number | null; ratio: number | null; band: BurnTone | null; trend: Trend };

export function currentSpeed(w: { usedPercent: number | null; resetsAt: string | null; history?: UsageSample[] }, now: number): CurrentSpeed | null {
  // Only the readings after the last drop (a reset) count.
  let samples = [...(w.history ?? [])].sort((a, b) => a.at - b.at);
  for (let i = samples.length - 1; i > 0; i--) {
    if (samples[i].usedPercent < samples[i - 1].usedPercent) { samples = samples.slice(i); break; }
  }
  const newest = samples[samples.length - 1];
  if (!newest || now - newest.at > STALE_MS) return null;
  const before = samples.slice(0, -1);
  const base = before.find((s) => s.at >= newest.at - SPEED_SPAN_MS) ?? before.filter((s) => s.at >= newest.at - FALLBACK_MS).pop();
  if (!base) return null;
  const rate = (from: UsageSample) => Math.max(0, (newest.usedPercent - from.usedPercent) / ((newest.at - from.at) / MINUTE));
  const perMin = rate(base);
  const step = before[before.length - 1];
  const last = rate(step);
  const trend: Trend = step === base ? "flat" : perMin === 0 ? (last > 0 ? "up" : "flat") : last > perMin * TREND_UP ? "up" : last < perMin * TREND_DOWN ? "down" : "flat";
  const reset = w.resetsAt == null ? NaN : Date.parse(w.resetsAt);
  if (w.usedPercent == null || !(reset > now)) return { perMin, redline: null, ratio: null, band: null, trend };
  const redline = Math.max(0, 100 - w.usedPercent) / ((reset - now) / MINUTE);
  const ratio = redline === 0 ? (perMin > 0 ? Infinity : 0) : perMin / redline;
  return { perMin, redline, ratio, band: bandOf(ratio * 100), trend };
}

export type ProviderSpeed = { provider: string; window: string; usedPercent: number | null; resetsAt: string | null; projectedPercent: number | null; speed: CurrentSpeed | null };
// For each provider of the active profile (allowed) with a quota window: the window with the highest speed ratio and its
// speed. A window with a speed but no projection counts (the projection needs a tenth of the window gone, the speed does not);
// a provider whose windows have no speed stays, with `speed: null`, so the board can say "no speed" instead of guessing.
export function providerSpeeds(providers: ProviderBlock[], now: number): ProviderSpeed[] {
  const rank = (s: CurrentSpeed | null) => (s ? (s.ratio ?? 0) : -1);
  const out: ProviderSpeed[] = [];
  for (const p of providers) {
    if (!p.allowed) continue;
    let best: ProviderSpeed | null = null;
    for (const w of p.quota?.windows ?? []) {
      const speed = currentSpeed(w, now);
      if (best && rank(best.speed) >= rank(speed)) continue;
      best = { provider: p.name, window: w.name, usedPercent: w.usedPercent, resetsAt: w.resetsAt, projectedPercent: windowPace(w, now)?.projectedPercent ?? null, speed };
    }
    if (best) out.push(best);
  }
  return out;
}
// The speed in words: "0.82", "1.6", "12" (percent of the window per minute).
export const speedText = (perMin: number): string => (perMin <= 0 ? "0" : perMin >= 10 ? `${Math.round(perMin)}` : perMin >= 1 ? perMin.toFixed(1) : perMin.toFixed(2));
// The worst band of the speeds that have a band; null when none has one.
export function worstSpeedBand(rows: ProviderSpeed[]): BurnTone | null {
  const bands = rows.map((r) => r.speed?.band ?? null);
  return bands.includes("danger") ? "danger" : bands.includes("warning") ? "warning" : bands.includes("success") ? "success" : null;
}

export const worstBand =(rows: ProviderBurn[]): BurnTone => (rows.some((r) => r.band === "danger") ? "danger" : rows.some((r) => r.band === "warning") ? "warning" : "success");
