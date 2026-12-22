// Focus return: which element gets focus when a sub-page closes.
import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { cssEscaper, noteOpener, refocusIfLost, resolveOpener, returnTarget, type Focusable, type FocusDoc } from "../client/focus-opener.ts";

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

test("refocusIfLost: focus on the page body goes to the named control; focus on a control stays (#1409)", () => {
  const change = el("Change checkout", true);
  const body: Focusable = { ...el(null), tagName: "BODY" };
  assert.equal(refocusIfLost("Change checkout", docWith(body, { "Change checkout": change }), esc), change);
  assert.equal(refocusIfLost("Change checkout", docWith(null, { "Change checkout": change }), esc), change);
  assert.equal(refocusIfLost("Change checkout", docWith({ ...el("Other"), tagName: "BUTTON" }, { "Change checkout": change }), esc), null);
  assert.equal(refocusIfLost("Change checkout", docWith(body), esc), null);
  assert.equal(refocusIfLost("Change checkout", undefined, esc), null);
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

test("returnTarget: a skipped close returns nothing; the default close returns the opener (#1419)", () => {
  const button = el("Open About", true);
  const o = { el: button, label: "Open About" };
  assert.equal(returnTarget(o, true, docWith(null), esc), null);
  assert.equal(returnTarget(o, false, docWith(null), esc), button);
  assert.equal(returnTarget(null, false, docWith(null), esc), null);
});

test("cssEscaper: without a CSS global it does not throw and escapes quotes and backslashes", () => {
  const escape = cssEscaper({});
  assert.equal(escape('a"b\\c'), 'a\\"b\\\\c');
  assert.equal(cssEscaper({ CSS: {} })("x"), "x");
});

test("cssEscaper: the host CSS.escape is used when it exists", () => {
  const escape = (s: string) => `host:${s}`;
  assert.equal(cssEscaper({ CSS: { escape } }), escape);
});

test("resolveOpener with the fallback escape finds an unmounted opener whose label has a quote", () => {
  const label = 'Open "About"';
  const fresh = el(label, true);
  const d: FocusDoc = { activeElement: null, querySelector: (s) => (s === '[aria-label="Open \\"About\\""]' ? fresh : null) };
  assert.equal(resolveOpener({ el: el(label, false), label }, d, cssEscaper({})), fresh);
});

test("client code reads no bare CSS global outside the guarded helper", () => {
  for (const f of readdirSync("client").filter((n) => /\.tsx?$/.test(n) && n !== "focus-opener.ts")) {
    assert.ok(!/(?<![\w.])CSS\./.test(readFileSync(`client/${f}`, "utf8")), `${f} reads CSS directly`);
  }
});
