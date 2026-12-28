import assert from "node:assert/strict";
import test from "node:test";
import { addCalendarDays, dayStart, hostTimeZone, localParts, localToInstant, resolveTimeZone } from "../shared/time-zone.mjs";
import { validateRuntimeEntry } from "../shared/config-schema.mjs";
import { validateConfig } from "../workflow/lib/config.mjs";

test("invalid zones warn and use the host zone", () => {
  assert.deepEqual(resolveTimeZone(), { source: "host-zone", timeZone: hostTimeZone() });
  assert.equal(resolveTimeZone("UTC").source, "settings");
  for (const timeZone of ["bad", "+05:30", "", 5, null, {}]) {
    const result = validateConfig({ report: { timeZone } });
    assert.equal(result.config.report.timeZone, hostTimeZone());
    assert.match(result.warnings.join(" "), /report.timeZone/);
    assert.ok(result.errors.every(e => !e.includes("timeZone")));
  }
});

test("runtime cannot override the zone through either key", () => {
  for (const [key, value] of [["report.timeZone", "UTC"], ["report", { timeZone: "UTC" }]]) {
    assert.match(validateRuntimeEntry({ kind: "override", key, value }).join(" "), /report.timeZone/);
  }
});

test("local weekday and daylight saving transitions", () => {
  const zone = "America/New_York";
  const instant = Date.parse("2024-11-03T00:30Z");
  assert.equal(localParts(instant, zone).weekday, 6);
  assert.equal(localParts(instant, "UTC").weekday, 0);
  const start = { year: 2024, month: 11, day: 3 };
  assert.equal(localToInstant(addCalendarDays(start, 1), zone) - localToInstant(start, zone), 25 * 3600000);
  assert.equal(localToInstant({ ...start, hour: 1, minute: 30 }, zone), Date.parse("2024-11-03T05:30Z"));
  assert.equal(localToInstant({ year: 2024, month: 3, day: 10, hour: 2, minute: 30 }, zone), Date.parse("2024-03-10T07:30Z"));
});

test("dayStart: the midnight of the zone's own date, whatever the host or browser zone", () => {
  // Tokyo (UTC+9): 2026-12-28 00:00 JST is 15:00 UTC on the 27th, for any instant of that Tokyo day.
  const tokyo = Date.parse("2026-12-27T15:00:00Z");
  assert.equal(dayStart(Date.parse("2026-12-28T04:00:00Z"), "Asia/Tokyo"), tokyo);
  assert.equal(dayStart(tokyo, "Asia/Tokyo"), tokyo, "the midnight itself starts the day");
  assert.equal(dayStart(tokyo - 1, "Asia/Tokyo"), tokyo - 24 * 3600000, "one millisecond before is the day before");
  assert.equal(dayStart(Date.parse("2026-12-28T04:00:00Z"), "Europe/Berlin"), Date.parse("2026-12-27T23:00:00Z"));
  assert.equal(dayStart(Date.parse("2026-12-28T04:00:00Z"), "UTC"), Date.parse("2026-12-28T00:00:00Z"));
});

test("dayStart: a 25-hour day (New York, 2026-11-01) starts at 04:00 UTC and the next one at 05:00 UTC", () => {
  const zone = "America/New_York";
  const start = Date.parse("2026-11-01T04:00:00Z");
  // 01:30 happens twice (05:30 UTC and 06:30 UTC): both belong to the day that started at 04:00 UTC.
  assert.equal(dayStart(Date.parse("2026-11-01T05:30:00Z"), zone), start);
  assert.equal(dayStart(Date.parse("2026-11-01T06:30:00Z"), zone), start);
  const next = Date.parse("2026-11-02T05:00:00Z");
  assert.equal(dayStart(next - 1, zone), start, "04:59 UTC on November 2 is still the 25-hour day");
  assert.equal(dayStart(next, zone), next);
  assert.equal(next - start, 25 * 3600000);
});
