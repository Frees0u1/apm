export const hostTimeZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone;

export function resolveTimeZone(value) {
  if (typeof value === "string" && value && !/^[+-]/.test(value)) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value });
      return { timeZone: value, source: "settings" };
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  const timeZone = hostTimeZone();
  return {
    timeZone, source: "host-zone",
    ...(value === undefined ? {} : { warning: `Invalid report.timeZone. Use an IANA name or UTC in settings.yml. Using host zone ${timeZone}.` }),
  };
}

export function localParts(instant, timeZone) {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone, calendar: "iso8601", hourCycle: "h23", year: "numeric", month: "numeric",
    day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", fractionalSecondDigits: 3,
  });
  const parts = Object.fromEntries(format.formatToParts(instant).filter(p => p.type !== "literal").map(p => [p.type, Number(p.value)]));
  const { year, month, day, hour, minute, second, fractionalSecond } = parts;
  return { year, month, day, hour, minute, second, millisecond: fractionalSecond, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
}

function wallTime({ year, month, day, hour = 0, minute = 0, second = 0, millisecond = 0 }) {
  return Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
}

export function addCalendarDays(parts, days) {
  return localParts(wallTime({ ...parts, day: parts.day + days }), "UTC");
}

export function localToInstant(parts, timeZone) {
  const wall = wallTime(parts);
  // Sample both sides of a clock change. In a gap the old offset advances the clock by the gap.
  const candidates = [-86400000, 0, 86400000].map(delta => {
    const sample = wall + delta;
    return wall + sample - wallTime(localParts(sample, timeZone));
  });
  const matches = candidates.filter(t => wallTime(localParts(t, timeZone)) === wall);
  return matches.length ? Math.min(...matches) : Math.max(...candidates);
}

// The first instant (epoch ms) of the calendar day that holds `instant` in `timeZone`. The date comes from the zone and the
// time of day is midnight, so a 23-hour or 25-hour day and a midnight that a clock change skips still give the right start.
export function dayStart(instant, timeZone) {
  const { year, month, day } = localParts(instant, timeZone);
  return localToInstant({ year, month, day }, timeZone);
}
