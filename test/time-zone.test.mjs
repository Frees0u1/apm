import assert from "node:assert/strict";
import test from "node:test";
import { addCalendarDays, hostTimeZone, localParts, localToInstant, resolveTimeZone } from "../shared/time-zone.mjs";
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
