// For you › Recently merged as the client shows it (client/recently-merged.ts): pure, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { hasNewer, hasOlder, mergedRows, NO_MERGED, oldestAt, pageOf, withPage } from "../client/recently-merged.ts";
import type { MergedRow } from "../shared/panel.ts";

const row = (pr: number, minute: number): MergedRow => ({ pr, title: `Change ${pr}`, sha: "a".repeat(40), at: new Date(Date.UTC(2026, 11, 24, 10, minute)).toISOString() });
const prs = (rows: MergedRow[]) => rows.map((r) => r.pr);

test("AC-5 (#1882): the model and the loaded pages join with no PR twice, newest first", () => {
  const model = [row(9, 50), row(8, 40)];
  const loaded = [row(8, 40), row(7, 30), row(6, 20)];
  assert.deepEqual(prs(mergedRows(model, loaded)), [9, 8, 7, 6]);
  assert.deepEqual(prs(mergedRows([row(9, 50)], [row(5, 10), row(9, 50)])), [9, 5]);
});

test("AC-4 (#1882): pages hold 2 rows; Older is enabled while rows or GitHub pages remain; Newer only past page 1", () => {
  const rows = [row(9, 50), row(8, 40), row(7, 30)];
  assert.deepEqual(prs(pageOf(rows, 0)), [9, 8]);
  assert.deepEqual(prs(pageOf(rows, 1)), [7]);
  assert.equal(hasNewer(NO_MERGED), false);
  assert.equal(hasOlder(rows.slice(0, 2), { ...NO_MERGED, more: false }), false, "no row and no GitHub page left");
  assert.equal(hasOlder(rows.slice(0, 2), NO_MERGED), true, "GitHub may hold more");
  assert.equal(hasOlder(rows, { ...NO_MERGED, more: false }), true, "a loaded row is on the next page");
  assert.equal(hasNewer({ ...NO_MERGED, page: 1 }), true);
  assert.equal(oldestAt(rows), rows[2].at);
  assert.equal(oldestAt([]), null);
});

test("AC-5 (#1882): a GitHub page moves to the next page; an empty or repeated page ends the list; a model push keeps the paging", () => {
  const model = [row(9, 50), row(8, 40)];
  const s1 = withPage(NO_MERGED, [row(7, 30), row(6, 20)], true, model);
  assert.deepEqual([s1.page, s1.more], [1, true]);
  assert.deepEqual(prs(pageOf(mergedRows(model, s1.loaded), s1.page)), [7, 6]);
  const s2 = withPage(s1, [], false, model);
  assert.deepEqual([s2.page, s2.more], [1, false], "an empty page does not move the view");
  assert.equal(withPage(s1, [row(8, 40)], true, model).more, false, "a page with no new PR ends the list");
  // A new merge arrives in the model: the loaded rows and the page stay, and rows only move later.
  const pushed = [row(10, 55), row(9, 50)];
  assert.deepEqual(prs(mergedRows(pushed, s1.loaded)), [10, 9, 7, 6]);
  assert.equal(s1.page, 1);
});
