// Quota speed: how fast a provider's session window fills now, in percent of the window per minute (docs/design.md 9.2a).
// Pure steps over the panel's provider blocks; the board's speed gauge draws from them.
import type { ProviderBlock } from "./panel.ts";

const MINUTE = 60_000;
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

// The current speed (docs/design.md 9.2a): how fast a window fills now, from the engine's recent readings.
export const SPEED_SPAN_MS = 15 * MINUTE; // the base reading: the oldest one in this span before the newest
export const FALLBACK_MS = 35 * MINUTE; // with none there (Antigravity reports every 15 minutes), the latest one up to this far before
export const STALE_MS = 20 * MINUTE; // a newest reading older than this gives no speed

export type UsageSample = { at: number; usedPercent: number };
// perMinute: percent of the window used per minute.
export type CurrentSpeed = { perMinute: number };

function baseSample(before: UsageSample[], at: number): UsageSample | undefined {
  return before.find((s) => s.at >= at - SPEED_SPAN_MS) ?? before.filter((s) => s.at >= at - FALLBACK_MS).pop();
}

export function currentSpeed(w: { history?: UsageSample[] }, now: number): CurrentSpeed | null {
  // Only the readings after the last drop (a reset) count.
  let samples = [...(w.history ?? [])].sort((a, b) => a.at - b.at);
  for (let i = samples.length - 1; i > 0; i--) {
    if (samples[i].usedPercent < samples[i - 1].usedPercent) { samples = samples.slice(i); break; }
  }
  const newest = samples[samples.length - 1];
  if (!newest || now - newest.at > STALE_MS) return null;
  const base = baseSample(samples.slice(0, -1), newest.at);
  if (!base) return null;
  return { perMinute: Math.max(0, (newest.usedPercent - base.usedPercent) / ((newest.at - base.at) / MINUTE)) };
}

export type SpeedPoint = { at: number; perMinute: number };
export type SpeedSegment = SpeedPoint[];
export const SPEED_SERIES_MS = 12 * HOUR;

// The speed at each reading in the last 12 hours, grouped in segments. Each point uses the base rule of
// `currentSpeed`. A drop in used percent starts a new segment. A reading with no base starts a new segment.
// A reading with no base gives no point. The result never gives a negative speed.
export function speedSeries(w: { history?: UsageSample[] }, now: number): SpeedSegment[] {
  const samples = [...(w.history ?? [])].sort((a, b) => a.at - b.at).filter((s) => s.at <= now);
  const segments: SpeedSegment[] = [];
  let start = 0;
  let breakNext = true;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (i > 0 && s.usedPercent < samples[i - 1].usedPercent) { start = i; breakNext = true; continue; }
    const base = baseSample(samples.slice(start, i), s.at);
    if (!base || s.at <= base.at) { breakNext = true; continue; }
    const point = { at: s.at, perMinute: Math.max(0, (s.usedPercent - base.usedPercent) / ((s.at - base.at) / MINUTE)) };
    if (point.at < now - SPEED_SERIES_MS) continue;
    if (breakNext || !segments.length) segments.push([point]);
    else segments[segments.length - 1].push(point);
    breakNext = false;
  }
  return segments;
}

// The colour position of a speed, from how long a full 100% window would last at it (100 / speed): 0 (green) at 5 h or more,
// 1 (yellow) at 1 h, 2 (red) at 15 min or less. Between the stops it moves on the log of the speed, so equal steps in time
// read as equal steps in colour. It reads the speed only, never the used percent or the reset.
export const HEAT_STOPS_PER_MINUTE = [100 / 300, 100 / 60, 100 / 15] as const;
export function speedHeat(perMinute: number): number {
  const [low, mid, high] = HEAT_STOPS_PER_MINUTE;
  if (!(perMinute > low)) return 0;
  if (perMinute >= high) return 2;
  if (perMinute <= mid) return Math.log(perMinute / low) / Math.log(mid / low);
  return 1 + Math.log(perMinute / mid) / Math.log(high / mid);
}

export type ProviderSpeed = { provider: string; window: string; usedPercent: number | null; speed: CurrentSpeed | null };
// The provider as the engine names it, with the pool when it has one ("agy:gemini", "claude"). The Providers tile title and
// the speed rows both use it, so the two never name a pool differently.
export const poolName = (provider: string, pool: string | null | undefined): string => (pool ? `${provider}:${pool}` : provider);
// For each provider of the active profile (allowed) with a quota window: one row per pool (none: one row), named
// `provider:pool`, holding the pool's session window and its speed. A session window with no speed stays, with
// `speed: null`, so the board can say "no speed" instead of guessing. A pool with no session window has no row:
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
  return { provider, window: w.name, usedPercent: w.usedPercent, speed: currentSpeed(w, now) };
}
// The speed in words: "0.52", "1.6", "12" (percent of the window per minute).
// A positive value under 0.01 reads "<0.01", never "0.00".
export const speedText = (perMinute: number): string => (perMinute <= 0 ? "0" : perMinute < 0.01 ? "<0.01" : perMinute >= 10 ? `${Math.round(perMinute)}` : perMinute >= 1 ? perMinute.toFixed(1) : perMinute.toFixed(2));
// The one place %/min becomes %/h. Data, sampling and the colour stay in %/min; only the board's display calls this.
export const perHour = (perMinute: number): number => perMinute * 60;
// The same words for a speed shown in percent per hour: "31", "3.1", "0.52".
export const speedHourText = (perMinute: number): string => speedText(perHour(perMinute));
// The accessible name of a provider's speed. It holds the visible speed and keeps what the visible text leaves out: the
// used percent. A figure that is unknown is left out or said so, never made up.
export function speedLabel(r: ProviderSpeed): string {
  const used = r.usedPercent == null ? "usage unknown" : `${Math.round(r.usedPercent)}% used`;
  const s = r.speed;
  if (!s) return `${r.provider} ${r.window}: no speed yet; ${used}`;
  return `${r.provider} ${r.window}: ${speedHourText(s.perMinute)} percent per hour; ${used}`;
}
