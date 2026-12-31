// The shared cutoff of the Stats view (client/stats-bounds.ts): the bounds that one captured instant resolves to. The Last day rules
// are those of `boundsProblem` in server/stats.ts, so the host accepts what the client sends.
import assert from "node:assert/strict";
import { test } from "node:test";
import { boundsKey, pullRereads, resolveStatsBounds, sameBounds, STATS_REUSE_MS, takeCutoff, takesReply, viewWindow } from "../client/stats-bounds.ts";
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

test("cutoff: a selection opened again within 2 minutes keeps its instant; a refresh, a forced capture or age takes a new one", () => {
  const seen = new Map<string, { at: number; epoch: number }>();
  const t0 = ms("2026-12-28T05:00:00Z");
  const first = takeCutoff(seen, "a/b 7d Tokyo", 0, false, t0);
  assert.deepEqual(first, { sel: "a/b 7d Tokyo", epoch: 0, at: t0, forced: false });
  // Stats, Tasks, Stats: the view mounts again within the reuse period.
  assert.equal(takeCutoff(seen, "a/b 7d Tokyo", 0, false, t0 + STATS_REUSE_MS).at, t0, "at the edge of the period");
  assert.equal(takeCutoff(seen, "a/b 7d Tokyo", 0, false, t0 + STATS_REUSE_MS + 1).at, t0 + STATS_REUSE_MS + 1, "past the period");
  // 7 days, 30 days, 7 days: each selection keeps its own instant.
  const t1 = t0 + 10 * STATS_REUSE_MS;
  const week = takeCutoff(seen, "w", 0, false, t1);
  takeCutoff(seen, "m", 0, false, t1 + 1000);
  assert.equal(takeCutoff(seen, "w", 0, false, t1 + 2000).at, week.at, "toggled back to the first selection");
  assert.equal(takeCutoff(seen, "w", 1, false, t1 + 3000).at, t1 + 3000, "a refresh came since: another epoch");
  const forced = takeCutoff(seen, "w", 1, true, t1 + 4000);
  assert.deepEqual([forced.at, forced.forced], [t1 + 4000, true], "a forced capture is new and forced");
  assert.equal(takeCutoff(seen, "w", 1, false, t1 + 5000).at, t1 + 4000, "the forced instant is then remembered, not forced again");
  assert.equal(takeCutoff(seen, "w", 1, false, t1 + 5000).forced, false);
  assert.equal(seen.has(first.sel), false, "an entry past the period is dropped on a capture");
});

test("pull: Last day and a read with no bounds read the same query again; a rolling window takes a new instant", () => {
  const now = ms("2026-12-28T05:00:00Z");
  const day = resolveStatsBounds("yesterday", now, "Asia/Tokyo");
  assert.equal(pullRereads(day, "yesterday", now + 60_000, "Asia/Tokyo"), true, "Last day: the same midnights within the day");
  assert.equal(pullRereads(day, "yesterday", now + 864e5, "Asia/Tokyo"), false, "Last day: after the next midnight the bounds differ");
  const week = resolveStatsBounds("7d", now, "Asia/Tokyo");
  assert.equal(pullRereads(week, "7d", now + 60_000, "Asia/Tokyo"), false, "7 days: until moves with the instant");
  assert.equal(pullRereads(undefined, "7d", now, "Asia/Tokyo"), true, "no bounds");
  assert.equal(pullRereads(week, "7d", now, undefined), true, "no zone");
});
