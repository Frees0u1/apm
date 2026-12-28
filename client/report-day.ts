// The report day (docs/board.md "Report day"): the calendar day of the effective report time zone, which the rich sidebar and
// Supervisor today both count from. Free of React, so Node tests drive it.
import { dayStart } from "../shared/time-zone.mjs";
import { localDayStart } from "./sidebarView.ts";

// The first instant (epoch ms) of the report day that holds `now`. Without a zone (an older server sends none, or the
// preference read failed before any answer) it is the browser's own midnight, as before.
export const reportDayStart = (now: number, zone: string | undefined): number => (zone ? dayStart(now, zone) : localDayStart(now));

// A fresh summary is old when it names another day than the one asked for. A reply with no `since` (an older CLI) says
// nothing, so it is let through; a kept summary is stricter (client/SupervisorDay.tsx).
export const staleDay = (since: string | null | undefined, expected: string): boolean => typeof since === "string" && since !== expected;

// One read of Supervisor today. The server names the day it counted in `day.since`. When that is not the day asked for (the
// day or the zone changed during the read), the read runs once more, past the server's cache.
export async function readDay<R extends { status: string; day?: { since: string | null } }>(read: (refresh: true | undefined) => Promise<R>, since: string, forced: boolean): Promise<R> {
  const first = await read(forced || undefined);
  return first.status === "ok" && staleDay(first.day?.since, since) ? read(true) : first;
}

// Saved supervisor data seeds the view only when it counted from the same start: another or a missing `since` is a miss.
export const pickDay = (since: string) => <K extends { status: string; day?: { since: string | null } }>(kept: K): K | null =>
  kept.status === "ok" && kept.day?.since === since ? kept : null;

// The sidebar's events carry the dayStart they counted from (an older server leaves it out, and its events are always the
// ones asked for). An event of another start is late, from a feed that a zone or day change replaced.
export const takesEvent = (event: { dayStart?: number }, start: number): boolean => event.dayStart === undefined || event.dayStart === start;

// The summary to show: none before the zone is known, and none that counted from another start than the current one.
export const shownSummary = <S extends { dayStart?: number }>(kept: S | null, start: number, waiting: boolean): S | null => (!waiting && kept && takesEvent(kept, start) ? kept : null);
