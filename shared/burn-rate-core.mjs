// Pure quota burn-speed calculation shared by shared/burn-rate.ts and workflow/lib/engine/quota.mjs.
const MINUTE = 60_000;

export const SPEED_SPAN_MS = 15 * MINUTE; // the base reading: the oldest one in this span before the newest
export const FALLBACK_MS = 35 * MINUTE; // with none there (Antigravity reports every 15 minutes), the latest one up to this far before
export const STALE_MS = 20 * MINUTE; // a newest reading older than this gives no speed

export function baseSample(before, at) {
  return before.find((s) => s.at >= at - SPEED_SPAN_MS) ?? before.filter((s) => s.at >= at - FALLBACK_MS).pop();
}

export function windowSpeedSample(w) {
  // Only the readings after the last drop (a reset) count.
  let samples = [...(w?.history ?? [])].sort((a, b) => a.at - b.at);
  for (let i = samples.length - 1; i > 0; i--) {
    if (samples[i].usedPercent < samples[i - 1].usedPercent) { samples = samples.slice(i); break; }
  }
  const newest = samples[samples.length - 1];
  if (!newest) return null;
  const base = baseSample(samples.slice(0, -1), newest.at);
  if (!base || newest.at <= base.at) return null;
  return { perMinute: Math.max(0, (newest.usedPercent - base.usedPercent) / ((newest.at - base.at) / MINUTE)), at: newest.at };
}

export function currentSpeed(w, now) {
  const s = windowSpeedSample(w);
  if (!s || now - s.at > STALE_MS) return null;
  return { perMinute: s.perMinute };
}
