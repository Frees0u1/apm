// Quota speed: how fast a provider's session window fills now, in percent of the window per minute (docs/design.md 9.2a).
// Pure steps over the panel's provider blocks; the board's speed gauge draws from them.
import type { ProviderBlock } from "./panel.ts";
import { baseSample, currentSpeed, FALLBACK_MS, SPEED_SPAN_MS, STALE_MS, windowSpeedSample, type CurrentSpeed, type UsageSample, type WindowSpeedSample } from "./burn-rate-core.mjs";

export { currentSpeed, FALLBACK_MS, SPEED_SPAN_MS, STALE_MS, windowSpeedSample };
export type { CurrentSpeed, UsageSample, WindowSpeedSample };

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
// A weekly window (7 days or longer, not Fable): one exhaustion candidate per pool. Shared with the dial in
// shared/quota-gauge.ts so the estimate reads the same windows the rings draw.
export const isWeeklyWindow = (w: { id?: string | null; name: string }): boolean => !isFableWindow(w) && (windowLengthMs(w) ?? 0) >= 7 * 24 * HOUR;

export type SpeedPoint = { at: number; perMinute: number };
export type SpeedSegment = SpeedPoint[];
export const SPEED_SERIES_MS = HOUR;

// The speed at each reading in the last hour, grouped in segments. Each point uses the base rule of
// `currentSpeed`. A drop in used percent starts a new segment. A reading with no base starts a new segment.
// A reading with no base gives no point. The result never gives a negative speed. A sample before the cutoff
// can serve as the base of the first visible point.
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
// Stamp of the open compact session windows for on-demand quota history refreshes: null when no open chart needs
// `apm.quota.history` (closed, or inline `history` is already present), otherwise changes whenever an open window's
// `speed.at` or `usedPercent` advances so an open chart refreshes as new samples arrive.
export function compactHistoryStamp(provider: ProviderBlock, openKeys: ReadonlySet<string>): string | null {
  if (!openKeys.size) return null;
  const open = (provider.quota?.windows ?? []).filter(
    (w) => isSessionWindow(w) && w.history === undefined && openKeys.has(`${provider.name}:${w.pool ?? ""}`),
  );
  if (!open.length) return null;
  return open.map((w) => `${w.id ?? ""}\0${w.name}\0${w.pool ?? ""}\0${w.speed?.at ?? ""}\0${w.usedPercent ?? ""}`).join("\n");
}

// The speed of one window: `currentSpeed` over inline history, or the fresh scalar only when history is absent.
// A stale scalar or a missing history gives null. Shared by the gauge speed and the exhaustion estimate.
export function windowSpeedValue(w: Pick<QuotaWindow, "history" | "speed">, now: number): CurrentSpeed | null {
  if (w.history !== undefined) return currentSpeed(w, now);
  if (w.speed && now - w.speed.at <= STALE_MS) return { perMinute: w.speed.perMinute };
  return null;
}

// The same for a given set of windows (one agy pool): its session window and speed, null with no session window.
export function windowSpeed(provider: string, windows: QuotaWindow[], now: number): ProviderSpeed | null {
  const w = windows.find(isSessionWindow);
  if (!w) return null;
  return { provider, window: w.name, usedPercent: w.usedPercent, speed: windowSpeedValue(w, now) };
}

// A short duration from milliseconds: "2d 3h", "4h 20m", "35min". Rounded up to whole minutes, at least 1min.
// The single source for the dial reset caption and the exhaustion estimate.
export function formatDurationMs(ms: number): string {
  const minutes = Number.isFinite(ms) ? Math.max(1, Math.ceil(ms / MINUTE)) : 1;
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${minutes}min`;
}

// One exhaustion candidate in milliseconds, or null when the window gives none. The candidate divides the
// remaining percent by the window's unrounded speed in %/h. It drops out with unknown usage, no quota left,
// zero or unknown speed, a Fable window, or a reset before the estimated end. A reset at the end stays.
export function windowExhaustionMs(w: Pick<QuotaWindow, "id" | "name" | "usedPercent" | "resetsAt" | "history" | "speed">, now: number): number | null {
  if (isFableWindow(w)) return null;
  const used = w.usedPercent;
  if (used == null || !(used < 100)) return null;
  const speed = windowSpeedValue(w, now);
  if (!speed || !(speed.perMinute > 0)) return null;
  const perHourValue = perHour(speed.perMinute);
  if (!(perHourValue > 0)) return null;
  const remaining = 100 - used;
  if (!(remaining > 0)) return null;
  const ms = (remaining / perHourValue) * HOUR;
  if (!Number.isFinite(ms) || !(ms > 0)) return null;
  const resetAt = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
  if (!Number.isNaN(resetAt) && resetAt - now < ms) return null;
  return ms;
}

// The earliest exhaustion candidate of one pool in milliseconds, or null when no window qualifies.
// It reads the same first weekly and session windows the dial draws, and returns the shorter duration.
export function exhaustionEstimate(windows: QuotaWindow[], now: number): number | null {
  const candidates = [windows.find(isWeeklyWindow), windows.find(isSessionWindow)]
    .filter((w): w is QuotaWindow => w !== undefined)
    .map((w) => windowExhaustionMs(w, now))
    .filter((ms): ms is number => ms != null);
  if (!candidates.length) return null;
  return Math.min(...candidates);
}
// The speed in words: "0.52", "1.6", "12" (percent of the window per minute).
// A positive value under 0.01 reads "<0.01", never "0.00".
export const speedText = (perMinute: number): string => (perMinute <= 0 ? "0" : perMinute < 0.01 ? "<0.01" : perMinute >= 10 ? `${Math.round(perMinute)}` : perMinute >= 1 ? perMinute.toFixed(1) : perMinute.toFixed(2));
// The one place %/min becomes %/h. Data, sampling and the colour stay in %/min; only the board's display calls this.
export const perHour = (perMinute: number): number => perMinute * 60;
// The same words for a speed shown in percent per hour: "31", "3.1", "0.52".
export const speedHourText = (perMinute: number): string => speedText(perHour(perMinute));
// The accessible name of a provider's speed. It holds the visible speed and keeps what the visible text leaves out: the
// used percent and the exhaustion estimate. A figure that is unknown is left out or said so, never made up.
export function speedLabel(r: ProviderSpeed, estimateMs?: number | null): string {
  const used = r.usedPercent == null ? "usage unknown" : `${Math.round(r.usedPercent)}% used`;
  const estimate = estimateMs == null ? "" : `; about ${formatDurationMs(estimateMs)} left`;
  const s = r.speed;
  if (!s) return `${r.provider} ${r.window}: no speed yet; ${used}${estimate}`;
  return `${r.provider} ${r.window}: ${speedHourText(s.perMinute)} percent per hour; ${used}${estimate}`;
}
