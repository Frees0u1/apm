import assert from "node:assert/strict";
import test from "node:test";
import { quoteEnd } from "../workflow/lib/parse-cmd.mjs";
import { originSlug } from "../workflow/lib/state.mjs";

test("originSlug reads owner/name from https and ssh remotes", () => {
  assert.equal(originSlug("https://github.com/acme/widget.git"), "acme/widget");
  assert.equal(originSlug("https://github.com/acme/widget"), "acme/widget");
  assert.equal(originSlug("git@github.com:acme/widget.git"), "acme/widget");
  assert.equal(originSlug("https://github.com/acme/widget/"), "acme/widget");
  assert.equal(originSlug("not a url"), null);
  assert.equal(originSlug(""), null);
  assert.equal(originSlug(null), null);
});

test("quoteEnd: single quotes end at the next single quote", () => {
  assert.equal(quoteEnd("a 'b \"c' d", 2), 7);
  assert.equal(quoteEnd("'abc", 0), -1);
});

test("quoteEnd: double quotes respect escapes and refuse backticks", () => {
  assert.equal(quoteEnd('"a\\"b" c', 0), 5);
  assert.equal(quoteEnd('"abc\\"', 0), -1);
  assert.equal(quoteEnd('"abc', 0), -1);
  assert.equal(quoteEnd('"a`b`"', 0), -1);
});

test("quoteEnd: `$(..)` inside double quotes is read to its end, or refused, by mode", () => {
  const text = '"x $(echo ")") y" z';
  assert.equal(quoteEnd(text, 0), 16);
  assert.equal(quoteEnd(text, 0, "sub-all"), 16);
  assert.equal(quoteEnd(text, 0, "paren"), -1);
  assert.equal(quoteEnd(text, 0, "any"), -1);
  assert.equal(quoteEnd('"x $(echo `a`) y"', 0), -1);
});

test("quoteEnd: `$((..))` is plain text in mode sub and unreadable in mode sub-all", () => {
  const text = '"$((1+2))"';
  assert.equal(quoteEnd(text, 0, "sub"), 9);
  assert.equal(quoteEnd(text, 0, "sub-all"), -1);
});

test("quoteEnd: a `$` before anything but `(` is plain text except in mode any", () => {
  assert.equal(quoteEnd('"$x"', 0, "sub"), 3);
  assert.equal(quoteEnd('"$x"', 0, "paren"), 3);
  assert.equal(quoteEnd('"$x"', 0, "any"), -1);
});
