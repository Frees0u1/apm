// How old the engine's snapshot may be when a reader uses it (workflow/spec/engine.md, "Snapshot refresh policy"). The
// engine reuses an idle repository's snapshot for up to `snapshotPolicy.maxAgeSec` (engine.json). The board and the
// orphans check read the same file: while the engine is alive they accept a snapshot up to that age, plus one tick
// spacing (the engine refreshes on the tick after the age passes). Without the field, or when the engine's heartbeat is
// stale, they keep their own limit (the floor), so an old engine.json gives the old behavior.
export const DEFAULT_TICK_SECONDS = 30;

const spacingSeconds = (health, defaultInterval) => Math.max(health?.intervalSeconds ?? defaultInterval, health?.minTickGapSeconds ?? 0);

// The engine is stale when its last tick is older than three tick spacings (the board's "Engine error", doctor).
export function heartbeatStale(health, now = Date.now(), defaultInterval = DEFAULT_TICK_SECONDS) {
  if (!health?.lastTick) return true;
  return now - Date.parse(health.lastTick) > 3 * spacingSeconds(health, defaultInterval) * 1000;
}

// The age in ms a reader accepts: the floor, or the engine's effective limit plus one tick spacing when that is longer.
export function snapshotReadMaxAgeMs(health, now = Date.now(), floorMs = 0) {
  const sec = health?.snapshotPolicy?.maxAgeSec;
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) return floorMs;
  if (heartbeatStale(health, now)) return floorMs;
  return Math.max(floorMs, (sec + spacingSeconds(health, DEFAULT_TICK_SECONDS)) * 1000);
}
