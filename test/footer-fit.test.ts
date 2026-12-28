import assert from "node:assert/strict";
import { test } from "node:test";
import { footerMode } from "../client/footer-fit.ts";

const widths = { labels: 300, icons: 80, decision: 220, gap: 8 };

test("the footer keeps the labels while both groups fit on one row", () => {
  assert.equal(footerMode({ ...widths, avail: 528 }), "labels");
  assert.equal(footerMode({ ...widths, avail: 900 }), "labels");
});

test("only the left group loses its labels, then the left group moves above the decision row", () => {
  assert.equal(footerMode({ ...widths, avail: 527 }), "icons");
  assert.equal(footerMode({ ...widths, avail: 308 }), "icons");
  assert.equal(footerMode({ ...widths, avail: 307 }), "stacked");
});

test("the layout follows the width in both directions, with no memory of the mode drawn", () => {
  const seq = [900, 400, 200, 400, 900].map((avail) => footerMode({ ...widths, avail }));
  assert.deepEqual(seq, ["labels", "icons", "stacked", "icons", "labels"]);
});

test("the first layout, before any measure, draws the labels", () => {
  assert.equal(footerMode({ ...widths, avail: 0 }), "labels");
});

test("a left group with no decision never stacks", () => {
  assert.equal(footerMode({ ...widths, decision: 0, avail: 300 }), "labels");
  assert.equal(footerMode({ ...widths, decision: 0, avail: 100 }), "icons");
  assert.equal(footerMode({ ...widths, decision: 0, avail: 50 }), "icons");
});
