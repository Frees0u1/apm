// The freshness rules of the Stats view (client/stats-day.ts): which keys, kept entries, fresh answers and placeholders count.
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveStatsBounds } from "../client/stats-bounds.ts";
import { dayStartOf, keepsFresh, keepsPlaceholder, moreKey, offersMore, picksKept, statsQueryKey } from "../client/stats-day.ts";

const BASE = ["apm", "stats"];
const TOKYO = "Asia/Tokyo";
const NOW = Date.parse("2026-12-28T05:00:00Z");
const week = resolveStatsBounds("7d", NOW, TOKYO);
const laterWeek = resolveStatsBounds("7d", NOW + 60_000, TOKYO);
const day1 = resolveStatsBounds("yesterday", NOW, TOKYO);
const day2 = resolveStatsBounds("yesterday", NOW + 864e5, TOKYO);
const kept = (window: "yesterday" | "7d", since: string | null, bounds = week) => ({ window, data: { since, bounds } });

test("stats day: a read with bounds keys on the zone and the three instants; without bounds Last day keys on the day start", () => {
  assert.notDeepEqual(statsQueryKey(BASE, "a/b", "7d", week), statsQueryKey(BASE, "a/b", "7d", laterWeek), "another cutoff is another query");
  assert.deepEqual(statsQueryKey(BASE, "a/b", "7d", week).slice(0, 4), ["apm", "stats", "a/b", "7d"]);
  assert.notDeepEqual(statsQueryKey(BASE, "a/b", "yesterday", day1), statsQueryKey(BASE, "a/b", "yesterday", day2), "another day");
  assert.notDeepEqual(statsQueryKey(BASE, "a/b", "7d", week), statsQueryKey(BASE, "a/b", "7d", { ...week, timeZone: "Europe/Berlin" }), "another zone");
  assert.deepEqual(statsQueryKey(BASE, "a/b", "7d", undefined), ["apm", "stats", "a/b", "7d"]);
  assert.deepEqual(statsQueryKey(BASE, "a/b", "yesterday", undefined, 5), ["apm", "stats", "a/b", "yesterday", "5"]);
});

test("stats day: Last day counts from the start of its bounds, or the report day without bounds", () => {
  assert.equal(dayStartOf("yesterday", day1, "legacy"), day1.since);
  assert.equal(dayStartOf("yesterday", undefined, "legacy"), "legacy");
  assert.equal(dayStartOf("7d", week, "legacy"), null);
});

test("stats day: a kept entry seeds the view for the same window and zone, and for Last day the same day start", () => {
  const entry = kept("yesterday", day1.since, day1);
  assert.equal(picksKept(entry, "yesterday", day1, day1.since), entry.data);
  assert.equal(picksKept(entry, "yesterday", day2, day2.since), null, "an earlier day");
  assert.equal(picksKept(kept("yesterday", null, day1), "yesterday", day1, day1.since), null, "no since");
  assert.equal(picksKept(entry, "7d", week, null), null, "another window");
  const old = kept("7d", "2026-12-21T05:00:00.000Z", week);
  assert.equal(picksKept(old, "7d", laterWeek, null), old.data, "a rolling window never meets its own bounds: the same zone stands in");
  assert.equal(picksKept(old, "7d", { ...laterWeek, timeZone: "Europe/Berlin" }, null), null, "another zone");
  assert.equal(picksKept({ window: "7d" as const, data: { since: null } }, "7d", week, null)?.since, null, "an entry with no bounds is used");
});

test("stats day: a fresh answer is kept when it is no saved read, echoes the bounds and counts from the day asked for", () => {
  const ok = { status: "ok", bounds: day1, since: day1.since };
  assert.equal(keepsFresh(ok, day1, day1.since), true);
  assert.equal(keepsFresh({ ...ok, since: day2.since }, day1, day1.since), false, "another day");
  assert.equal(keepsFresh({ ...ok, since: null }, day1, day1.since), false, "no since");
  assert.equal(keepsFresh({ ...ok, stale: true }, day1, day1.since), false, "a saved read");
  assert.equal(keepsFresh({ ...ok, bounds: day2 }, day1, day1.since), false, "other bounds");
  assert.equal(keepsFresh({ status: "ok", since: day1.since }, day1, day1.since), true, "an older host echoes none");
  assert.equal(keepsFresh({ status: "error" }, day1, day1.since), false);
  assert.equal(keepsFresh({ status: "ok", since: "anything", bounds: week }, week, null), true, "other windows ignore since");
  assert.equal(keepsFresh({ status: "ok", since: "2026-12-21T05:00:00+00:00", bounds: day1 }, day1, "2026-12-21T05:00:00.000Z"), true, "two spellings of one instant");
});

test("stats day: a placeholder stays only for the same repository, window and zone, and for Last day the same day", () => {
  const dayKey = (b: typeof day1) => statsQueryKey(BASE, "a/b", "yesterday", b);
  assert.equal(keepsPlaceholder(dayKey(day1), dayKey(day2), "a/b"), false, "a new day");
  assert.equal(keepsPlaceholder(dayKey(day1), dayKey({ ...day1, timeZone: "Europe/Berlin" }), "a/b"), false, "a new zone");
  assert.equal(keepsPlaceholder(dayKey(day1), dayKey(day1), "a/b"), true, "the same day");
  const w = statsQueryKey(BASE, "a/b", "7d", week);
  const w2 = statsQueryKey(BASE, "a/b", "7d", laterWeek);
  const month = statsQueryKey(BASE, "a/b", "30d", resolveStatsBounds("30d", NOW, TOKYO));
  assert.equal(keepsPlaceholder(w, w2, "a/b"), true, "a refresh keeps the figures until the new read answers");
  assert.equal(keepsPlaceholder(w, month, "a/b"), false, "7d to 30d: the 7-day figures must not stand under the 30-day text");
  assert.equal(keepsPlaceholder(w, dayKey(day1), "a/b"), false, "7d to Last day");
  assert.equal(keepsPlaceholder(dayKey(day1), w, "a/b"), false, "Last day to 7d");
  const berlin = statsQueryKey(BASE, "a/b", "7d", { ...laterWeek, timeZone: "Europe/Berlin" });
  assert.equal(keepsPlaceholder(w, berlin, "a/b"), false, "a rolling window of another zone");
  assert.equal(keepsPlaceholder(statsQueryKey(BASE, "a/b", "7d", undefined), statsQueryKey(BASE, "a/b", "7d", undefined), "a/b"), true, "no bounds, same window");
  assert.equal(keepsPlaceholder(statsQueryKey(BASE, "c/d", "7d", undefined), month, "a/b"), false, "another repository");
  assert.equal(keepsPlaceholder(undefined, month, "a/b"), false, "no previous query");
});

test("stats day: Show more rows follow one read, and a saved read has no Show more", () => {
  const key = JSON.stringify(statsQueryKey(BASE, "a/b", "yesterday", day1));
  const a = moreKey(key, { status: "ok", computedAt: "2026-12-28T05:00:00Z" });
  assert.notEqual(a, moreKey(key, { status: "ok", computedAt: "2026-12-28T05:00:05Z" }), "a refresh, retry or poll of the same selection is another read");
  assert.equal(a, moreKey(key, { status: "ok", computedAt: "2026-12-28T05:00:00Z" }));
  assert.notEqual(a, moreKey(JSON.stringify(statsQueryKey(BASE, "a/b", "7d", week)), { status: "ok", computedAt: "2026-12-28T05:00:00Z" }));
  assert.equal(moreKey(key, undefined), `${key} `, "no figures yet");
  const fresh = { placeholder: false, kept: false, current: true, stale: false };
  assert.equal(offersMore(fresh), true);
  assert.equal(offersMore({ ...fresh, stale: true }), false, "a saved read");
  assert.equal(offersMore({ ...fresh, placeholder: true }), false);
  assert.equal(offersMore({ ...fresh, kept: true }), false);
  assert.equal(offersMore({ ...fresh, current: false }), false, "the shown figures are the last good ones, not this read");
});
