// The quick filter of Needs you (client/needs-you.ts): pure, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { CATEGORY_TAG, filterNeeds, needsFilter, NO_COUNTS, sumCounts } from "../client/needs-you.ts";

const counts = (over: Partial<typeof NO_COUNTS>) => ({ ...NO_COUNTS, ...over });

test("needsFilter: All leads with the total, then one chip per category above 0, in the order PRs, Questions, Approvals, Runs", () => {
  const f = needsFilter(counts({ run: 1, question: 2, pr: 3 }), "all");
  assert.deepEqual(f.chips.map((c) => [c.key, c.label, c.count]), [["all", "All", 6], ["pr", "PRs", 3], ["question", "Questions", 2], ["run", "Runs", 1]]);
  assert.equal(f.active, "all");
});

test("needsFilter: no row when one category or none has items, and All is active then", () => {
  assert.deepEqual(needsFilter(counts({ question: 4 }), "question"), { chips: [], active: "all" });
  assert.deepEqual(needsFilter(NO_COUNTS, "pr"), { chips: [], active: "all" });
});

test("needsFilter: a selected category keeps its place while it has items, and goes back to All at 0", () => {
  assert.equal(needsFilter(counts({ question: 1, approval: 2 }), "approval").active, "approval");
  assert.equal(needsFilter(counts({ question: 1, pr: 2 }), "approval").active, "all");
});

test("filterNeeds keeps the server order and filters by the server category only", () => {
  const items = [{ k: 1, c: "pr" }, { k: 2, c: "question" }, { k: 3, c: "pr" }] as const;
  assert.deepEqual(filterNeeds(items, "pr", (i) => i.c).map((i) => i.k), [1, 3]);
  assert.deepEqual(filterNeeds(items, "all", (i) => i.c).map((i) => i.k), [1, 2, 3]);
});

test("sumCounts adds the models of several repositories; every category has a tag", () => {
  assert.deepEqual(sumCounts([counts({ pr: 1, run: 2 }), counts({ pr: 3, approval: 1 })]), { pr: 4, question: 0, approval: 1, run: 2 });
  assert.deepEqual(sumCounts([]), NO_COUNTS);
  assert.deepEqual(Object.values(CATEGORY_TAG), ["PR", "Question", "Approval", "Run"]);
});
