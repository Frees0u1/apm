// For you › Recently merged as the client shows it (client/recently-merged.ts): pure, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { compactTitle, hasNewer, hasOlder, mergedDiff, mergedLabel, mergedRows, mergedTags, NO_MERGED, oldestAt, pageOf, withPage } from "../client/recently-merged.ts";
import { t } from "../client/i18n/index.ts";
import { mergedPageSchema, mergedRowSchema, type MergedRow } from "../shared/panel.ts";
import { mergedFixture } from "../scripts/screenshots/merged-fixture.ts";

const row = (pr: number, minute: number): MergedRow => ({ pr, title: `Change ${pr}`, sha: "a".repeat(40), at: new Date(Date.UTC(2026, 11, 24, 10, minute)).toISOString() });
const prs = (rows: MergedRow[]) => rows.map((r) => r.pr);

test("the Chinese phone fixture exercises a long title without spaces and all three tags", () => {
  const [first] = mergedFixture(String, "zh-CN");
  const { title, prefix } = compactTitle(first);
  assert.equal(prefix, "[codex]");
  assert.match(title, /^[\p{Script=Han}，]{49,}$/u);
  assert.equal(mergedTags(first).length, 3);
});

test("compact titles move only recognized agent prefixes and keep the full PR label", () => {
  const pr = { ...row(9, 50), title: "[Codex] [agy:gemini-3.1]修复合并队列中的排序问题" };
  assert.deepEqual(compactTitle(pr), { title: "修复合并队列中的排序问题", prefix: "[Codex] [agy:gemini-3.1]" });
  assert.ok(mergedLabel(pr, "5m", t).includes("[Codex] [agy:gemini-3.1]修复合并队列中的排序问题"));
  for (const title of ["[iOS] Fix crash", "[WIP] Save", "Keep [codex]", "[codex]"]) {
    assert.deepEqual(compactTitle({ ...pr, title }), { title, prefix: "" });
  }
  assert.deepEqual(compactTitle({ ...pr, title: null }), { title: "#9", prefix: "" });
});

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
  const s1 = withPage(NO_MERGED, model, [row(7, 30), row(6, 20)], true);
  assert.deepEqual([s1.page, s1.more], [1, true]);
  assert.deepEqual(prs(pageOf(mergedRows(model, s1.loaded), s1.page)), [7, 6]);
  const s2 = withPage(s1, model, [], false);
  assert.deepEqual([s2.page, s2.more], [1, false], "an empty page does not move the view");
  assert.equal(withPage(s1, model, [row(8, 40)], true).more, false, "a page with no new PR ends the list");
});

test("AC-5 (#1882): a row that leaves the model stays in the list (the model rows are kept in `loaded`)", () => {
  const model = [row(9, 50), row(8, 40)];
  const s1 = withPage(NO_MERGED, model, [row(7, 30), row(6, 20)], true);
  // A new merge arrives in the model; PR 8 leaves it.
  const pushed = [row(10, 55), row(9, 50)];
  assert.deepEqual(prs(mergedRows(pushed, s1.loaded)), [10, 9, 8, 7, 6]);
  assert.equal(s1.page, 1, "the page stays");
});

test("AC-4 (#1882): a GitHub page that repeats the oldest model PR (its time is later on the engine's clock) lands on the page of the first new row", () => {
  // The model has 2 rows, then the server drops the repeated PR; the real server gives 2 new rows (see test/apm-panel.test.ts).
  const model = [row(9, 50), row(8, 40)];
  const s1 = withPage(NO_MERGED, model, [row(7, 30), row(6, 20)], true);
  assert.deepEqual(prs(pageOf(mergedRows(model, s1.loaded), s1.page)), [7, 6]);
  const s2 = withPage(s1, model, [row(5, 10), row(4, 5)], true);
  assert.deepEqual(prs(pageOf(mergedRows(model, s2.loaded), s2.page)), [5, 4], "no row is skipped between the pages");
  // A model of 1 row: the first Older page starts at the new row, not one page on.
  const one = [row(9, 50)];
  const t1 = withPage(NO_MERGED, one, [row(8, 40), row(7, 30)], true);
  assert.equal(t1.page, 0, "the first new row (index 1) is on page 0 with PR 9");
  assert.deepEqual(prs(pageOf(mergedRows(one, t1.loaded), t1.page)), [9, 8]);
  // The repeated PR arrives in the rows: it is no new row, the next new row sets the page.
  const t2 = withPage(NO_MERGED, model, [row(8, 40), row(7, 30)], true);
  assert.deepEqual(prs(pageOf(mergedRows(model, t2.loaded), t2.page)), [7], "PR 8 is a repeat; PR 7 is the first new row");
});

const full: MergedRow = { ...row(9, 50), commits: 3, additions: 120, deletions: 45, priority: "P1", epic: true, rework: 2 };

test("AC-2 (#2484): a row with all facts has its diff facts and its tags in order; the label names them and not the SHA", () => {
  assert.deepEqual(mergedDiff(full), { commits: 3, additions: 120, deletions: 45 });
  assert.deepEqual(mergedTags(full), [{ kind: "priority", text: "P1" }, { kind: "epic" }, { kind: "rework", count: 2 }]);
  const label = mergedLabel(full, "5m", t);
  assert.equal(label, "Open merged PR #9 Change 9 on GitHub, merged 5m ago, commits 3, additions 120, deletions 45, priority P1, epic item, rework 2");
  assert.doesNotMatch(label, /aaaaaaa/, "the merge SHA is not in the label");
});

test("AC-2 (#2484): a row with no diff data shows no diff facts and no error", () => {
  const legacy = row(9, 50);
  assert.equal(mergedDiff(legacy), null);
  assert.deepEqual(mergedTags(legacy), []);
  assert.equal(mergedLabel(legacy, "5m", t), "Open merged PR #9 Change 9 on GitHub, merged 5m ago");
  assert.deepEqual(mergedDiff({ ...legacy, additions: 4 }), { commits: 0, additions: 4, deletions: 0 }, "a count that is absent reads as 0");
});

test("AC-3 (#2484): a row with no tags shows none; rework 0 is no rework mark", () => {
  const noTags: MergedRow = { ...row(9, 50), commits: 1, additions: 2, deletions: 3, rework: 0 };
  assert.deepEqual(mergedTags(noTags), []);
  assert.deepEqual(mergedTags({ ...noTags, priority: "P2" }), [{ kind: "priority", text: "P2" }]);
  assert.doesNotMatch(mergedLabel(noTags, "1h", t), /priority|epic|rework/);
});

test("AC-5 (#2484): the new fields are optional, so a feed from an older engine still parses", () => {
  const old = { pr: 4, title: "Old", sha: null, at: "2026-12-24T10:00:00Z" };
  assert.deepEqual(mergedRowSchema.parse(old), old);
  assert.deepEqual(mergedPageSchema.parse({ rows: [old, full], more: false }).rows[1], full);
});
