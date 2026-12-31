import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { costListsStyle } from "../client/stats-layout.ts";

test("on a phone the cost lists stack and stretch to the full width", () => {
  const s = costListsStyle(true);
  assert.equal(s.flexDirection, "column");
  assert.equal(s.alignItems, "stretch");
});

test("on a wide view the cost lists stay side by side at their content height", () => {
  const s = costListsStyle(false);
  assert.equal(s.flexDirection, "row");
  assert.equal(s.alignItems, "flex-start");
});

test("CostBreakdown takes its container style from costListsStyle", () => {
  const src = readFileSync(new URL("../client/StatsSections.tsx", import.meta.url), "utf8");
  assert.match(src, /style=\{costListsStyle\(compact\)\}/);
});
