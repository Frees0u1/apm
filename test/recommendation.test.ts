import assert from "node:assert/strict";
import { test } from "node:test";
import { displayOptionLabel, groupDecisionOptions, recAttribution } from "../client/recommendation.ts";

test("attribution names the supervisor, another role, or nobody", () => {
  assert.equal(recAttribution("supervisor"), "Supervisor recommends");
  assert.equal(recAttribution("overseer-1"), "Supervisor recommends");
  assert.equal(recAttribution("implementer"), "Implementer recommends");
  assert.equal(recAttribution(null), "Recommended");
});

test("the choice label carries the identifier only for an A to F id or a number id", () => {
  assert.equal(displayOptionLabel("C", "Move the design to #1206"), "C. Move the design to #1206");
  assert.equal(displayOptionLabel("A", "Patch in place"), "A. Patch in place");
  assert.equal(displayOptionLabel("2", "Add a migration"), "2. Add a migration");
  assert.equal(displayOptionLabel("alias", "Keep an alias"), "Keep an alias");
  assert.equal(displayOptionLabel("reply", "None of these — Reply"), "None of these — Reply");
  assert.equal(displayOptionLabel("close", "Close issue as not planned"), "Close issue as not planned");
  assert.equal(displayOptionLabel("g", "Lowercase is not an identifier"), "Lowercase is not an identifier");
});

test("grouping keeps comparable choices open and parks workflow controls and the close option apart", () => {
  const options = [
    { id: "A", label: "Patch in place", effect: "updates the handler" },
    { id: "B", label: "Add a migration", effect: "backfills old records" },
    { id: "reply", label: "None of these — Reply", effect: "posts the note" },
    { id: "block", label: "Block (park)", effect: "parks the issue" },
    { id: "close", label: "Close issue as not planned", effect: "closes everything" },
  ];
  const grouped = groupDecisionOptions(options, "B");
  assert.deepEqual(grouped.choices.map((o) => o.id), ["A", "B"]);
  assert.deepEqual(grouped.workflow.map((o) => o.id), ["reply", "block"]);
  assert.equal(grouped.closeOption?.id, "close");
  assert.equal(grouped.primary?.id, "B");
});

test("the primary choice is the recommendation when it names one, else the first choice, never close", () => {
  const options = [
    { id: "alias", label: "Keep an alias", effect: "the old name stays" },
    { id: "reply", label: "Reply", effect: "posts the note" },
    { id: "drop", label: "Give up", effect: "gives up" },
    { id: "close", label: "Close issue as not planned", effect: "closes everything" },
  ];
  assert.equal(groupDecisionOptions(options, null).primary?.id, "alias");
  assert.equal(groupDecisionOptions(options, "reply").primary?.id, "alias");
  assert.equal(groupDecisionOptions(options, "close").primary?.id, "alias");
  assert.equal(groupDecisionOptions(options, "gone").primary?.id, "alias");
});

test("a stalled card keeps Retry as its choice and parks Park it apart", () => {
  const options = [
    { id: "retry", label: "Retry", effect: "tries again" },
    { id: "hold", label: "Park it", effect: "pauses #71 so nothing runs on it until you release it (or until a chosen signal fires)" },
  ];
  const grouped = groupDecisionOptions(options, null);
  assert.deepEqual(grouped.choices.map((o) => o.id), ["retry"]);
  assert.deepEqual(grouped.workflow.map((o) => o.id), ["hold"]);
  assert.equal(grouped.closeOption, null);
  assert.equal(grouped.primary?.id, "retry");
});

test("a card with workflow options only has no primary choice", () => {
  const options = [
    { id: "reply", label: "Reply", effect: "posts the note" },
    { id: "block", label: "Block (park)", effect: "parks the issue" },
    { id: "close", label: "Close issue as not planned", effect: "closes everything" },
  ];
  const grouped = groupDecisionOptions(options, null);
  assert.deepEqual(grouped.choices, []);
  assert.equal(grouped.primary, null);
  assert.equal(grouped.closeOption?.id, "close");
});

test("an old record without pros, cons, or a reason still groups and renders its effect only", () => {
  const options = [
    { id: "alias", label: "Keep an alias", effect: "the old name stays" },
    { id: "drop", label: "Give up", effect: "gives up" },
  ];
  const grouped = groupDecisionOptions(options, null);
  assert.deepEqual(grouped.choices.map((o) => o.id), ["alias"]);
  assert.deepEqual(grouped.workflow.map((o) => o.id), ["drop"]);
  assert.equal(grouped.closeOption, null);
  assert.equal(grouped.primary?.id, "alias");
});
