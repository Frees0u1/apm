import assert from "node:assert/strict";
import { test } from "node:test";
import { linkKeyActivates, linkKeyHandler, type KeyEv } from "../client/link-key.ts";

// A keydown as react-native-web gives it: preventDefault sets defaultPrevented.
const keydown = (over: Partial<KeyEv> = {}) => {
  const target = {};
  const e: KeyEv & { prevented: number } = { key: "Enter", target, currentTarget: target, prevented: 0, ...over,
    preventDefault() { e.prevented++; e.defaultPrevented = true; } };
  return e;
};

test("Enter runs onPress once and calls preventDefault", () => {
  let presses = 0;
  const e = keydown();
  linkKeyHandler("link", false, false, () => presses++)(e);
  assert.equal(presses, 1);
  assert.equal(e.prevented, 1);
});

test("the caller's onKeyDown runs before the activation", () => {
  const order: string[] = [];
  linkKeyHandler("link", false, false, () => order.push("press"), () => order.push("next"))(keydown());
  assert.deepEqual(order, ["next", "press"]);
});

test("a caller that prevented the default keeps the key: no second open", () => {
  let presses = 0;
  linkKeyHandler("link", false, false, () => presses++, (e) => e.preventDefault?.())(keydown());
  assert.equal(presses, 0);
});

test("a key from a focused child does not open the link, and next still runs", () => {
  let presses = 0, nexts = 0;
  linkKeyHandler("link", false, false, () => presses++, () => nexts++)(keydown({ target: {} }));
  assert.equal(presses, 0);
  assert.equal(nexts, 1);
});

test("a key the helper refuses leaves onPress and the default alone", () => {
  let presses = 0;
  const e = keydown({ repeat: true });
  linkKeyHandler("link", false, false, () => presses++)(e);
  assert.equal(presses, 0);
  assert.equal(e.prevented, 0);
});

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
