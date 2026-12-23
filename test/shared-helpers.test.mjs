// shared/helpers.mjs: firstLine, shortSha, utcDay.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { firstLine, sameName, shortSha, utcDay } from "../shared/helpers.mjs";
import { labelNames } from "../shared/queue-order.mjs";

test("firstLine: an error uses its message, anything else its string form", () => {
  assert.equal(firstLine(new Error("boom\nstack")), "boom");
  assert.equal(firstLine({ message: "a\nb" }), "a");
  assert.equal(firstLine("one\ntwo"), "one");
  assert.equal(firstLine(42), "42");
});

test("firstLine: trims, so a leading newline gives the first real line", () => {
  assert.equal(firstLine("\n\n  hello  \nworld"), "hello");
  assert.equal(firstLine(new Error("\nreal")), "real");
});

test("firstLine: an error with an empty message gives its string form", () => {
  assert.equal(firstLine(new TypeError()), "TypeError");
  assert.equal(firstLine(new Error("  ")), "Error:");
  assert.equal(firstLine(new Error("")), "Error");
});

test("firstLine: null and undefined give an empty string", () => {
  assert.equal(firstLine(null), "");
  assert.equal(firstLine(undefined), "");
  assert.equal(firstLine(""), "");
});

test("shortSha: 7 by default, a given length, empty for a falsy SHA", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  assert.equal(shortSha(sha), "0123456");
  assert.equal(shortSha(sha, 12), "0123456789ab");
  assert.equal(shortSha("abc"), "abc");
  for (const falsy of [undefined, null, ""]) assert.equal(shortSha(falsy), "");
  assert.equal(shortSha(undefined) || "-", "-");
});

test("sameName: equal without case; a different name or a non-string never matches", () => {
  assert.equal(sameName("Frees0u1", "frees0u1"), true);
  assert.equal(sameName("a", "a"), true);
  assert.equal(sameName("a", "b"), false);
  for (const bad of [null, undefined, 1]) {
    assert.equal(sameName(bad, "a"), false);
    assert.equal(sameName("a", bad), false);
    assert.equal(sameName(bad, bad), false);
  }
});

test("labelNames: null-safe, string and { name } entries, nameless entries dropped", () => {
  assert.deepEqual(labelNames(null), []);
  assert.deepEqual(labelNames(undefined), []);
  assert.deepEqual(labelNames({}), []);
  assert.deepEqual(labelNames({ labels: null }), []);
  assert.deepEqual(labelNames({ labels: [] }), []);
  assert.deepEqual(labelNames({ labels: ["Ready", { name: "Size:M" }, null, {}, { name: 3 }, undefined] }), ["Ready", "Size:M"]);
});

test("utcDay:milliseconds, a Date and an ISO string give the UTC day", () => {
  assert.equal(utcDay(Date.UTC(2026, 11, 23, 23, 59)), "2026-12-23");
  assert.equal(utcDay(new Date("2026-12-24T00:00:00Z")), "2026-12-24");
  assert.equal(utcDay("2026-12-23T23:30:00-05:00"), "2026-12-24");
  assert.throws(() => utcDay("nope"), RangeError);
});

test("shared/helpers.mjs imports no Node built-in (client/ loads it)", () => {
  const source = fs.readFileSync(new URL("../shared/helpers.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^\s*import\b/m);
});
