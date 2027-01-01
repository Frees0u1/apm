export const DEFAULT_TICK_SECONDS: number;
export function heartbeatStale(health: unknown, now?: number, defaultInterval?: number): boolean;
export function snapshotReadMaxAgeMs(health: unknown, now?: number, floorMs?: number): number;
