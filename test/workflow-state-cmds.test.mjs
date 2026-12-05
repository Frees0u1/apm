import assert from "node:assert/strict";
import test from "node:test";
import { issueState, prLabel } from "../workflow/lib/ops.mjs";

// A fake gh holding one item's labels; setState behaves like the real one (add first, then drop the other states).
const fake = (labels) => {
  const have = new Set(labels);
  return {
    setState: (_n, states, to) => {
      if (to) have.add(to);
      for (const l of [...have]) if (states.includes(l) && l !== to) have.delete(l);
    },
    json: () => ({ labels: [...have].map((name) => ({ name })) }),
  };
};

test("issueState leaves exactly one state label and keeps the others", () => {
  assert.equal(issueState(fake(["Working", "bug", "Size:M"]), 70, "Blocked"), "bug, Size:M, Blocked");
  assert.throws(() => issueState(fake([]), 70, "Nope"), /Use one of/);
});

test("a PR can be labeled Blocked", () => {
  assert.equal(prLabel(fake(["PendingReview"]), 87, "Blocked", { labels: [] }), "Blocked");
});
