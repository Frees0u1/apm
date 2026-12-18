// Focus return: which element gets focus when a sub-page closes.
import assert from "node:assert/strict";
import test from "node:test";
import { noteOpener, resolveOpener, type Focusable, type FocusDoc } from "../client/focus-opener.ts";

const el = (label: string | null, isConnected?: boolean): Focusable => ({ focus() {}, isConnected, getAttribute: (n) => (n === "aria-label" ? label : null) });
const docWith = (active: Focusable | null, found: Record<string, Focusable> = {}): FocusDoc => ({
  activeElement: active,
  querySelector: (s) => found[/^\[aria-label="(.*)"\]$/.exec(s)![1]!] ?? null,
});
const esc = (s: string) => s;

test("noteOpener: remembers the focused element and its accessible name, nothing when none is focused", () => {
  const button = el("Choose checkout");
  assert.deepEqual(noteOpener(docWith(button)), { el: button, label: "Choose checkout" });
  assert.equal(noteOpener(docWith(null)), null);
  assert.equal(noteOpener(undefined), null);
  assert.equal(noteOpener(docWith(el(null)))!.label, null);
});

test("resolveOpener: an opener still on the page is focused as it is", () => {
  const button = el("Open About", true);
  assert.equal(resolveOpener({ el: button, label: "Open About" }, docWith(null, { "Open About": el("Open About") }), esc), button);
  const noFlag = el("Open About"); // a platform without isConnected
  assert.equal(resolveOpener({ el: noFlag, label: "Open About" }, docWith(null), esc), noFlag);
});

test("resolveOpener: an opener that was unmounted is found again by its accessible name", () => {
  const fresh = el("Choose checkout", true);
  assert.equal(resolveOpener({ el: el("Choose checkout", false), label: "Choose checkout" }, docWith(null, { "Choose checkout": fresh }), esc), fresh);
});

test("resolveOpener: nothing to focus when the name is gone, was never set, or nothing was remembered", () => {
  assert.equal(resolveOpener({ el: el("Profile x", false), label: "Profile x" }, docWith(null), esc), null);
  assert.equal(resolveOpener({ el: el(null, false), label: null }, docWith(null), esc), null);
  assert.equal(resolveOpener({ el: el("a", false), label: "a" }, undefined, esc), null);
  assert.equal(resolveOpener(null, docWith(null), esc), null);
});

test("resolveOpener: the name goes through the escape function before the query", () => {
  const queries: string[] = [];
  const d: FocusDoc = { activeElement: null, querySelector: (s) => { queries.push(s); return null; } };
  resolveOpener({ el: el('a"b', false), label: 'a"b' }, d, (s) => s.replace(/"/g, '\\"'));
  assert.deepEqual(queries, ['[aria-label="a\\"b"]']);
});
