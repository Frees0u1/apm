import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { addCalendarDays, hhmm, hostTimeZone, localDate, localDateTime, localParts, localToInstant, nextDayAt, resolveTimeZone, sameLocalDay } from "../shared/time-zone.mjs";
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

test("zone formatters read the clock, day and date in the zone (#2384)", () => {
  const instant = Date.parse("2026-12-06T16:30:00Z");
  assert.equal(hhmm(instant, "Asia/Tokyo"), "01:30");
  assert.equal(hhmm(instant, "UTC"), "16:30");
  assert.equal(sameLocalDay(instant, Date.parse("2026-12-06T10:00:00Z"), "UTC"), true);
  assert.equal(sameLocalDay(instant, Date.parse("2026-12-06T10:00:00Z"), "Asia/Tokyo"), false);
  assert.equal(localDate("2026-12-06T16:30:00Z", "Asia/Tokyo"), "2026-12-07");
  assert.equal(localDateTime("2026-12-06T16:30:00Z", "America/New_York"), "2026-12-06 11:30");
  assert.equal(localDate("not a time", "UTC"), "not a time");
  assert.equal(localDateTime("not a time", "UTC"), "not a time");
  // Spring forward in New York: the next day at 09:00 is 23 hours after 10:00 on the day before.
  assert.equal(nextDayAt(Date.parse("2027-03-13T15:00:00Z"), "America/New_York", 9), Date.parse("2027-03-14T13:00:00Z"));
  // Undefined zone: the zone of the runtime.
  assert.equal(hhmm(instant), hhmm(instant, hostTimeZone()));
});

test("the board formats no clock or date in the browser zone (#2384)", () => {
  const files = [
    ...readdirSync("client").map(f => `client/${f}`),
    ...readdirSync("shared").filter(f => f.startsWith("panel") || f === "engine-chips.ts").map(f => `shared/${f}`),
  ].filter(f => /\.(ts|tsx)$/.test(f));
  // client/sidebarView.ts (the Today counts) keeps the browser day for now.
  const unzoned = [];
  for (const f of files) {
    readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      if (/toLocale\w*String\(|\.getHours\(|\.getDay\(|\.setHours\(/.test(line) && !/timeZone/.test(line)) unzoned.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(unzoned, []);
});

test("every client call of a zone-aware panel helper passes the board zone", () => {
  const call = /\b(engineHeader|engineChips|capacityOverride|holdRelease|sourceBadge|untilText|overrideUntil)\(/;
  const missing = [];
  for (const f of readdirSync("client").filter(n => /\.(ts|tsx)$/.test(n))) {
    readFileSync(`client/${f}`, "utf8").split("\n").forEach((line, i) => {
      if (call.test(line) && !/[tT]imeZone|^\s*(import|export)\b/.test(line)) missing.push(`client/${f}:${i + 1}`);
    });
  }
  assert.deepEqual(missing, []);
});
