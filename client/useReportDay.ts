import { usePreferences } from "./language.ts";
import { reportDayStart } from "./report-day.ts";
import { useNow } from "./useNow.ts";

// The report day now: its zone, its first instant, and whether the zone is still unknown (the first preference read has not
// answered). The clock ticks every minute, so the next tick after report midnight starts the new day. A failed poll keeps the
// last known zone (the query keeps its data); with no answer ever, or an older server that sends no zone, the browser day.
export function useReportDay() {
  const prefs = usePreferences();
  const now = useNow(60_000);
  const zone = prefs.data?.timeZone;
  return { waiting: prefs.isPending, zone, now, start: reportDayStart(now, zone) };
}
