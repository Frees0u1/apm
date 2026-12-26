export const SPEED_SPAN_MS: number;
export const FALLBACK_MS: number;
export const STALE_MS: number;

export type UsageSample = { at: number; usedPercent: number };
export type CurrentSpeed = { perMinute: number };
export type WindowSpeedSample = { perMinute: number; at: number };

export function baseSample(before: UsageSample[], at: number): UsageSample | undefined;
export function windowSpeedSample(w: { history?: UsageSample[] }): WindowSpeedSample | null;
export function currentSpeed(w: { history?: UsageSample[] }, now: number): CurrentSpeed | null;
