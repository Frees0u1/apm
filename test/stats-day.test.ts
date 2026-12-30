// The Last day rules of the Stats view (client/stats-day.ts): which kept entries, fresh answers and placeholders count.
import assert from "node:assert/strict";
import { test } from "node:test";
import { keepsFresh, keepsPlaceholder, picksKept, statsQueryKey } from "../client/stats-day.ts";

const BASE = ["apm", "stats"];
const D1 = "2026-12-27T15:00:00.000Z";
const D2 = "2026-12-28T15:00:00.000Z";
const kept = (window: "yesterday" | "7d", since: string | null) => ({ window, data: { since } });

test("stats day: the key of Last day holds the zone and the day start; other windows keep theirs", () => {
  assert.deepEqual(statsQueryKey(BASE, "a/b", "7d", "Asia/Tokyo", null), ["apm", "stats", "a/b", "7d"]);
  assert.deepEqual(statsQueryKey(BASE, "a/b", "yesterday", "Asia/Tokyo", D1), ["apm", "stats", "a/b", "yesterday", "Asia/Tokyo", D1]);
  assert.deepEqual(statsQueryKey(BASE, "a/b", "yesterday", undefined, D1).slice(4), ["", D1]);
});

test("stats day: a kept entry with another since, or another window, is refused", () => {
  const entry = kept("yesterday", D1);
  assert.equal(picksKept(entry, "yesterday", D1), entry.data);
  assert.equal(picksKept(entry, "yesterday", D2), null, "an earlier day");
  assert.equal(picksKept(kept("yesterday", null), "yesterday", D1), null, "no since");
  assert.equal(picksKept(entry, "7d", null), null, "another window");
  const week = kept("7d", "2026-12-20T00:00:00.000Z");
  assert.equal(picksKept(week, "7d", null), week.data, "other windows ignore since");
});

test("stats day: a fresh answer of another day, or a saved read, is not kept", () => {
  assert.equal(keepsFresh({ status: "ok", since: D1 }, D1), true);
  assert.equal(keepsFresh({ status: "ok", since: D1 }, D2), false);
  assert.equal(keepsFresh({ status: "ok", since: null }, D1), false);
  assert.equal(keepsFresh({ status: "ok", stale: true, since: D1 }, D1), false);
  assert.equal(keepsFresh({ status: "error" }, D1), false);
  assert.equal(keepsFresh({ status: "ok", since: "anything" }, null), true, "other windows ignore since");
});

test("stats day: the placeholder is dropped when the day or the zone changes, and kept across windows", () => {
  const day = (zone: string, since: string) => statsQueryKey(BASE, "a/b", "yesterday", zone, since);
  assert.equal(keepsPlaceholder(day("Asia/Tokyo", D1), day("Asia/Tokyo", D2), "a/b"), false, "a new day");
  assert.equal(keepsPlaceholder(day("Asia/Tokyo", D1), day("Europe/Berlin", D1), "a/b"), false, "a new zone");
  assert.equal(keepsPlaceholder(day("Asia/Tokyo", D1), day("Asia/Tokyo", D1), "a/b"), true, "the same day");
  const week = statsQueryKey(BASE, "a/b", "7d", "Asia/Tokyo", null);
  const month = statsQueryKey(BASE, "a/b", "30d", "Asia/Tokyo", null);
  assert.equal(keepsPlaceholder(week, month, "a/b"), true, "7d to 30d");
  assert.equal(keepsPlaceholder(week, day("Asia/Tokyo", D1), "a/b"), true, "7d to Last day");
  assert.equal(keepsPlaceholder(day("Asia/Tokyo", D1), week, "a/b"), true, "Last day to 7d");
  assert.equal(keepsPlaceholder(statsQueryKey(BASE, "c/d", "7d", undefined, null), month, "a/b"), false, "another repository");
  assert.equal(keepsPlaceholder(undefined, month, "a/b"), false, "no previous query");
});
