// Quota pace: how fast a provider's usage window fills compared with the time left until it resets (docs/design.md 9.2a).
// Pure steps over the panel's provider blocks; the board's burn-rate chip draws from them.
import { clock, type ProviderBlock } from "./panel.ts";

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

// The Claude Fable window ("weekly_model_fable", "Weekly · Fable"): its own row on the tile, never a ring and never a speed.
export const isFableWindow = (w: { id?: string | null; name: string }): boolean => /fable/i.test(`${w.id ?? ""} ${w.name}`);
// The pool's session window (5 h length, not Fable): the only window a speed comes from.
export const isSessionWindow = (w: { id?: string | null; name: string }): boolean => !isFableWindow(w) && windowLengthMs(w) === 5 * HOUR;

export const bandOf =(projectedPercent: number): BurnTone => (BURN_BANDS.find((b) => projectedPercent < b.below) ?? BURN_BANDS[BURN_BANDS.length - 1]).tone;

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

// The current speed (docs/design.md 9.2a): how fast a window fills now, from the engine's recent readings.
export const SPEED_SPAN_MS = 15 * 60_000; // the base reading: the oldest one in this span before the newest
export const FALLBACK_MS = 35 * 60_000; // with none there (Antigravity reports every 15 minutes), the latest one up to this far before
export const STALE_MS = 20 * 60_000; // a newest reading older than this gives no speed
const TREND_UP = 1.25;
const TREND_DOWN = 0.75;

export type UsageSample = { at: number; usedPercent: number };
export type Trend = "up" | "down" | "flat";
// perHour: percent of the window used per hour; redline: the percent per hour that just uses the window up at its
// reset (null when the reset is unknown or past, and then ratio and band are null too); ratio: perHour / redline.
export type CurrentSpeed = { perHour: number; redline: number | null; ratio: number | null; band: BurnTone | null; trend: Trend };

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
  const rate = (from: UsageSample) => Math.max(0, (newest.usedPercent - from.usedPercent) / ((newest.at - from.at) / HOUR));
  const perHour = rate(base);
  const step = before[before.length - 1];
  const last = rate(step);
  const trend: Trend = step === base ? "flat" : perHour === 0 ? (last > 0 ? "up" : "flat") : last > perHour * TREND_UP ? "up" : last < perHour * TREND_DOWN ? "down" : "flat";
  const reset = w.resetsAt == null ? NaN : Date.parse(w.resetsAt);
  if (w.usedPercent == null || !(reset > now)) return { perHour, redline: null, ratio: null, band: null, trend };
  const redline = Math.max(0, 100 - w.usedPercent) / ((reset - now) / HOUR);
  const ratio = redline === 0 ? (perHour > 0 ? Infinity : 0) : perHour / redline;
  return { perHour, redline, ratio, band: bandOf(ratio * 100), trend };
}

export type ProviderSpeed = { provider: string; window: string; usedPercent: number | null; resetsAt: string | null; projectedPercent: number | null; speed: CurrentSpeed | null };
// The provider as the engine names it, with the pool when it has one ("agy:gemini", "claude"). The Providers tile title and
// the speed rows both use it, so the two never name a pool differently.
export const poolName = (provider: string, pool: string | null | undefined): string => (pool ? `${provider}:${pool}` : provider);
// For each provider of the active profile (allowed) with a quota window: one row per pool (none: one row), named
// `provider:pool`, holding the pool's session window and its speed. A session window with a speed but no projection
// counts (the projection needs a tenth of the window gone, the speed does not); a session window with no speed stays,
// with `speed: null`, so the board can say "no speed" instead of guessing. A pool with no session window has no row:
// the speed never falls back to the weekly window.
export function providerSpeeds(providers: ProviderBlock[], now: number): ProviderSpeed[] {
  const out: ProviderSpeed[] = [];
  for (const p of providers) {
    if (!p.allowed) continue;
    const byPool = new Map<string, QuotaWindow[]>();
    for (const w of p.quota?.windows ?? []) byPool.set(w.pool ?? "", [...(byPool.get(w.pool ?? "") ?? []), w]);
    for (const [pool, windows] of byPool) {
      const best = windowSpeed(poolName(p.name, pool), windows, now);
      if (best) out.push(best);
    }
  }
  return out;
}
export type QuotaWindow = NonNullable<ProviderBlock["quota"]>["windows"][number];
// The same for a given set of windows (one agy pool): its session window and speed, null with no session window.
export function windowSpeed(provider: string, windows: QuotaWindow[], now: number): ProviderSpeed | null {
  const w = windows.find(isSessionWindow);
  if (!w) return null;
  return { provider, window: w.name, usedPercent: w.usedPercent, resetsAt: w.resetsAt, projectedPercent: windowPace(w, now)?.projectedPercent ?? null, speed: currentSpeed(w, now) };
}
// The speed in words: "0.82", "1.6", "12" (percent of the window per hour).
export const speedText = (perHour: number): string => (perHour <= 0 ? "0" : perHour >= 10 ? `${Math.round(perHour)}` : perHour >= 1 ? perHour.toFixed(1) : perHour.toFixed(2));
// "0.7×" of the red line; "over" when the red line is 0; "" with no red line.
export const ratioText = (s: CurrentSpeed): string => (s.ratio == null ? "" : s.ratio === Infinity ? "over" : `${s.ratio.toFixed(1)}×`);
// The accessible name of a provider's speed. It holds every visible word (the speed, the multiple of the red line) and keeps what
// the visible text leaves out: the used and projected percent. A figure that is unknown is left out or said so, never made up.
export function speedLabel(r: ProviderSpeed, now: number): string {
  const used = r.usedPercent == null ? "usage unknown" : `${Math.round(r.usedPercent)}% used`;
  const projected = r.projectedPercent == null || r.resetsAt == null ? "" : `, ${Math.round(r.projectedPercent)}% projected at reset ${clock(r.resetsAt, now)}`;
  const s = r.speed;
  if (!s) return `${r.provider} ${r.window}: no speed yet; ${used}${projected}`;
  const redline = s.redline == null ? "" : `, red line ${speedText(s.redline)}`;
  const multiple = s.ratio == null ? "" : s.ratio === Infinity ? ", over the red line" : `, ${ratioText(s)} the red line`;
  return `${r.provider} ${r.window}: ${speedText(s.perHour)} percent per hour${redline}${multiple}; ${used}${projected}`;
}
// The worst band of the speeds that have a band; null when none has one.
export function worstSpeedBand(rows: ProviderSpeed[]): BurnTone | null {
  const bands = rows.map((r) => r.speed?.band ?? null);
  return bands.includes("danger") ? "danger" : bands.includes("warning") ? "warning" : bands.includes("success") ? "success" : null;
}
