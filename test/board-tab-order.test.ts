// The view tabs show in one order, and VIEW_ORDER (the side from which a view slides in) must list the same order.
// `npm test` has no DOM, so the test reads client/Screen.tsx.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const screen = fs.readFileSync(path.join(root, "client/Screen.tsx"), "utf8");
const ORDER = ["reviews", "agents", "tasks", "stats", "docs", "apm"];

test("the toolbar tabs list the views in the requested order", () => {
  const options = screen.match(/options=\{\[(\{ value: "reviews".*?)\]\}/)?.[1] ?? "";
  assert.deepEqual([...options.matchAll(/value: "(\w+)"/g)].map((m) => m[1]), ORDER);
});

test("VIEW_ORDER lists the same order as the tabs", () => {
  const list = screen.match(/const VIEW_ORDER[^=]*= \[(.*?)\];/)?.[1] ?? "";
  assert.deepEqual([...list.matchAll(/"(\w+)"/g)].map((m) => m[1]), ORDER);
});
