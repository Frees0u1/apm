import assert from "node:assert/strict";
import { test } from "node:test";
import { linkKeyActivates } from "../client/link-key.ts";

test("Enter on a link without an href activates", () => {
  assert.equal(linkKeyActivates("link", "Enter", false, false, false), true);
});

test("a key repeat does not activate", () => {
  assert.equal(linkKeyActivates("link", "Enter", true, false, false), false);
});

test("a disabled link does not activate", () => {
  assert.equal(linkKeyActivates("link", "Enter", false, true, false), false);
});

test("a link with an href is left to the browser", () => {
  assert.equal(linkKeyActivates("link", "Enter", false, false, true), false);
});

test("Space and other keys do not activate", () => {
  assert.equal(linkKeyActivates("link", " ", false, false, false), false);
  assert.equal(linkKeyActivates("link", "Tab", false, false, false), false);
});

test("other roles keep the react-native-web handling", () => {
  for (const role of ["button", "tab", "switch", undefined]) assert.equal(linkKeyActivates(role, "Enter", false, false, false), false);
});
