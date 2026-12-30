// Last day of the Stats view: the decisions that keep one report day's figures apart from another's. Free of React, so Node
// tests drive it. `since` is the ISO start of yesterday in the report zone, and null for every other window.
import type { StatsWindow } from "../shared/stats.ts";

// The query key. Last day holds the zone and the day start, so a new day or a changed zone is another query.
export const statsQueryKey = (base: readonly unknown[], repo: string, window: StatsWindow, zone: string | undefined, since: string | null): readonly unknown[] =>
  since === null ? [...base, repo, window] : [...base, repo, window, zone ?? "", since];

// A fresh answer is worth keeping when it is not a saved read and, for Last day, counts from the day asked for.
export const keepsFresh = (r: { status: string; stale?: boolean; since?: string | null }, since: string | null): boolean =>
  r.status === "ok" && !r.stale && (since === null || r.since === since);

// A kept entry seeds the view only for the same window and, for Last day, the same day start.
export const picksKept = <S extends { window: StatsWindow; data: { since: string | null } }>(kept: S, window: StatsWindow, since: string | null): S["data"] | null =>
  kept.window === window && (since === null || kept.data.since === since) ? kept.data : null;

// While a new query loads, the previous figures stay when they are of the same repository, except those of an earlier Last day
// (another day or zone), which must not stand in for the new day. `prevKey` and `key` come from statsQueryKey with `base` of 2 entries.
export const keepsPlaceholder = (prevKey: readonly unknown[] | undefined, key: readonly unknown[], repo: string): boolean => {
  if (!prevKey || prevKey[2] !== repo) return false;
  const bothDay = prevKey[3] === "yesterday" && key[3] === "yesterday";
  return !(bothDay && prevKey.slice(4).join() !== key.slice(4).join());
};
