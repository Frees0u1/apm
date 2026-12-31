// The shared cutoff of the Stats view (client/stats-bounds.ts): the bounds that one captured instant resolves to. The Last day rules
// are those of `boundsProblem` in server/stats.ts, so the host accepts what the client sends.
import assert from "node:assert/strict";
import { test } from "node:test";
import { boundsKey, resolveStatsBounds, sameBounds, takesReply, viewWindow } from "../client/stats-bounds.ts";
import { dayStart } from "../shared/time-zone.mjs";

const NY = "America/New_York";
const ms = (iso: string) => Date.parse(iso);
const hours = (a: string, b: string) => (ms(b) - ms(a)) / 36e5;

test("bounds: Last day is three consecutive midnights of the zone, as the host checks them", () => {
  const b = resolveStatsBounds("yesterday", ms("2026-12-28T05:00:00Z"), "Asia/Tokyo");
  // 14:00 on 28 December in Tokyo: Last day is 27 December.
  assert.deepEqual(b, { timeZone: "Asia/Tokyo", previousSince: "2026-12-25T15:00:00.000Z", since: "2026-12-26T15:00:00.000Z", until: "2026-12-27T15:00:00.000Z" });
  assert.equal(dayStart(ms(b.until), "Asia/Tokyo"), ms(b.until));
  assert.equal(dayStart(ms(b.until) - 1, "Asia/Tokyo"), ms(b.since));
  assert.equal(dayStart(ms(b.since) - 1, "Asia/Tokyo"), ms(b.previousSince));
});

test("bounds: Last day keeps the true length of a day with a clock change (America/New_York, 2026)", () => {
  // 8 March 2026 has 23 hours: read on 9 March, Last day is 8 March and the day before it has 24 hours.
  const spring = resolveStatsBounds("yesterday", ms("2026-03-09T16:00:00Z"), NY);
  assert.equal(hours(spring.since, spring.until), 23);
  assert.equal(hours(spring.previousSince, spring.since), 24);
  // 1 November 2026 has 25 hours: read on 2 November, Last day is 1 November and the day before it has 24 hours.
  const autumn = resolveStatsBounds("yesterday", ms("2026-11-02T16:00:00Z"), NY);
  assert.equal(hours(autumn.since, autumn.until), 25);
  assert.equal(hours(autumn.previousSince, autumn.since), 24);
  // The day after the 23-hour day: the comparison day is the short one.
  const after = resolveStatsBounds("yesterday", ms("2026-03-10T16:00:00Z"), NY);
  assert.equal(hours(after.since, after.until), 24);
  assert.equal(hours(after.previousSince, after.since), 23);
});

test("bounds: a read at local midnight takes the day that just ended", () => {
  const midnight = ms("2026-12-28T05:00:00Z"); // 00:00 on 28 December in New York
  const b = resolveStatsBounds("yesterday", midnight, NY);
  assert.equal(b.until, "2026-12-28T05:00:00.000Z");
  assert.equal(b.since, "2026-12-27T05:00:00.000Z");
  const before = resolveStatsBounds("yesterday", midnight - 1, NY);
  assert.equal(before.until, "2026-12-27T05:00:00.000Z", "one millisecond earlier it is still the day before");
});

test("bounds: 7 and 30 days end at the captured instant and step back by whole days", () => {
  const now = ms("2026-12-28T05:00:12.345Z");
  for (const [window, days] of [["7d", 7], ["30d", 30]] as const) {
    const b = resolveStatsBounds(window, now, "Asia/Tokyo");
    assert.equal(ms(b.until), now);
    assert.equal(ms(b.until) - ms(b.since), days * 864e5);
    assert.equal(ms(b.since) - ms(b.previousSince), days * 864e5);
    assert.equal(b.timeZone, "Asia/Tokyo");
  }
});

test("bounds: the view offers Last day, 7 days and 30 days; all and 24h open on 7 days", () => {
  assert.deepEqual((["yesterday", "7d", "30d", "all", "24h"] as const).map(viewWindow), ["yesterday", "7d", "30d", "7d", "7d"]);
});

test("bounds: a reply for other bounds is not taken; two spellings of one instant are the same", () => {
  const now = ms("2026-12-28T05:00:00Z");
  const asked = resolveStatsBounds("7d", now, "Asia/Tokyo");
  assert.equal(takesReply(asked, asked), true);
  assert.equal(takesReply(asked, resolveStatsBounds("7d", now + 1, "Asia/Tokyo")), false, "a later cutoff");
  assert.equal(takesReply(asked, resolveStatsBounds("30d", now, "Asia/Tokyo")), false, "another window");
  assert.equal(takesReply(asked, { ...asked, timeZone: "Europe/Berlin" }), false, "another zone");
  assert.equal(takesReply(asked, undefined), true, "an older host echoes none");
  assert.equal(takesReply(undefined, asked), true, "a read with no bounds");
  assert.equal(sameBounds(asked, { ...asked, until: asked.until.replace("Z", "+00:00") }), true);
  assert.notEqual(boundsKey(asked), boundsKey(resolveStatsBounds("7d", now + 1, "Asia/Tokyo")));
});
