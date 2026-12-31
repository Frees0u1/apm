// The shared cutoff of one Stats read (docs/design.md 13.6): the window the view offers, and the bounds that one captured
// instant resolves to. Free of React, so Node tests drive it. The rules are those that `boundsProblem` in server/stats.ts checks.
import type { StatsBounds, StatsWindow } from "../shared/stats.ts";
import { dayStart } from "../shared/time-zone.mjs";

export type ViewWindow = "yesterday" | "7d" | "30d";

// The three windows the view offers. `all` (a window state or kept read of an earlier board build) and `24h` open on 7 days.
export const viewWindow = (w: StatsWindow): ViewWindow => (w === "yesterday" || w === "30d" ? w : "7d");

const DAY_MS = 864e5;

// The bounds of `window` for the instant `now` (epoch ms) in `zone`. Last day: three consecutive midnights of the zone, so a day of
// 23 or 25 hours keeps its true length. 7 and 30 days: `until` is the instant, `since` and `previousSince` step back by whole days.
export function resolveStatsBounds(window: ViewWindow, now: number, zone: string): StatsBounds {
  const iso = (ms: number) => new Date(ms).toISOString();
  if (window === "yesterday") {
    const until = dayStart(now, zone);
    const since = dayStart(until - 1, zone);
    return { timeZone: zone, previousSince: iso(dayStart(since - 1, zone)), since: iso(since), until: iso(until) };
  }
  const length = (window === "7d" ? 7 : 30) * DAY_MS;
  return { timeZone: zone, previousSince: iso(now - 2 * length), since: iso(now - length), until: iso(now) };
}

// The instants as epoch milliseconds, so two spellings of one instant are equal.
export const sameBounds = (a: StatsBounds | undefined, b: StatsBounds | undefined): boolean =>
  a === undefined || b === undefined
    ? a === b
    : a.timeZone === b.timeZone && Date.parse(a.since) === Date.parse(b.since) && Date.parse(a.until) === Date.parse(b.until) && Date.parse(a.previousSince) === Date.parse(b.previousSince);

// A reply is taken when it echoes the bounds that were asked for. A reply that echoes none (an older host) is taken, as is any
// reply to a read that sent none.
export const takesReply = (asked: StatsBounds | undefined, echoed: StatsBounds | undefined): boolean => asked === undefined || echoed === undefined || sameBounds(asked, echoed);

// A cutoff is reused this long; the server caches a read for as long (server/stats.ts STATS_TTL).
export const STATS_REUSE_MS = 2 * 60_000;

export type Cut = { sel: string; epoch: number; at: number; forced: boolean };

// The instant of the selection `sel` at refresh count `epoch`. `seen` holds the last instant of each selection. The remembered
// instant is taken again while it is at most STATS_REUSE_MS old and no refresh came since (the same epoch); a forced instant, an
// older one or another epoch captures `now`. Entries past the reuse period are dropped on a capture.
export function takeCutoff(seen: Map<string, { at: number; epoch: number }>, sel: string, epoch: number, forced: boolean, now: number): Cut {
  const m = seen.get(sel);
  if (!forced && m && m.epoch === epoch && now - m.at <= STATS_REUSE_MS) return { sel, epoch, at: m.at, forced: false };
  for (const [k, v] of seen) if (now - v.at > STATS_REUSE_MS) seen.delete(k);
  seen.set(sel, { at: now, epoch });
  return { sel, epoch, at: now, forced };
}

// A pull reads the same query again (with a fresh server read) when the bounds of a new instant equal the current ones, as they do
// for Last day within the day, or when there are no bounds. Otherwise it takes a new instant, which is another query.
export const pullRereads = (bounds: StatsBounds | undefined, window: ViewWindow, now: number, zone: string | undefined): boolean =>
  !bounds || !zone || sameBounds(bounds, resolveStatsBounds(window, now, zone));

// One bounds object as a key part: the zone and the three instants.
export const boundsKey = (b: StatsBounds): string => [b.timeZone, b.previousSince, b.since, b.until].join("|");
