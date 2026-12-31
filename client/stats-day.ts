// The freshness rules of the Stats view: the decisions that keep the figures of one cutoff apart from another's (docs/design.md 13.4
// item 5 and 13.6). Free of React, so Node tests drive it. `bounds` come from client/stats-bounds.ts; they are undefined when the
// report zone is unknown (an older server sends none), and the read then runs as before, with no bounds.
import type { StatsBounds, StatsWindow } from "../shared/stats.ts";
import { boundsKey, takesReply } from "./stats-bounds.ts";

// The query key. A read with bounds holds all four values, so another cutoff, day or zone is another query. Without bounds,
// Last day holds the start of the report day (`day`, epoch ms) and every other window its name only.
export function statsQueryKey(base: readonly unknown[], repo: string, window: StatsWindow, bounds: StatsBounds | undefined, day?: number): readonly unknown[] {
  if (bounds) return [...base, repo, window, boundsKey(bounds)];
  return window === "yesterday" ? [...base, repo, window, String(day ?? "")] : [...base, repo, window];
}

const sameInstant = (a: string | null | undefined, b: string): boolean => typeof a === "string" && Date.parse(a) === Date.parse(b);

// A fresh answer is worth keeping when it is not a saved read, echoes the bounds that were asked for and, for Last day, counts
// from the day asked for (`since`, null for another window).
export const keepsFresh = (r: { status: string; stale?: boolean; since?: string | null; bounds?: StatsBounds }, bounds: StatsBounds | undefined, since: string | null): boolean =>
  r.status === "ok" && !r.stale && takesReply(bounds, r.bounds) && (since === null || sameInstant(r.since, since));

// A kept entry seeds the view only for the same window and zone and, for Last day, the same day start. A rolling window never
// meets its own bounds again (`until` is the instant of the read), so the entry of the same window and zone stands in, marked old
// until the new answer replaces it.
export const picksKept = <S extends { window: StatsWindow; data: { since: string | null; bounds?: StatsBounds } }>(kept: S, window: StatsWindow, bounds: StatsBounds | undefined, since: string | null): S["data"] | null => {
  if (kept.window !== window) return null;
  if (since !== null) return sameInstant(kept.data.since, since) ? kept.data : null;
  const zone = kept.data.bounds?.timeZone;
  return bounds && zone !== undefined && zone !== bounds.timeZone ? null : kept.data;
};

// While a new query loads, the previous figures stay when they are of the same repository, except those of an earlier Last day
// (another day or zone), which must not stand in for the new day. `prevKey` and `key` come from statsQueryKey with `base` of 2 entries.
export const keepsPlaceholder = (prevKey: readonly unknown[] | undefined, key: readonly unknown[], repo: string): boolean => {
  if (!prevKey || prevKey[2] !== repo) return false;
  const bothDay = prevKey[3] === "yesterday" && key[3] === "yesterday";
  return !(bothDay && prevKey.slice(4).join() !== key.slice(4).join());
};

// The first Last day instant that the figures must count from, or null for a rolling window: the start of the bounds, or the
// day start of the report day when there are no bounds.
export function dayStartOf(window: StatsWindow, bounds: StatsBounds | undefined, legacyDay: string | null): string | null {
  if (window !== "yesterday") return null;
  return bounds?.since ?? legacyDay;
}
