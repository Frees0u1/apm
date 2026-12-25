import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { t } from "../client/i18n/index.ts";
import { decisionOptionParts, displayOptionLabel, groupDecisionOptions, recAttribution } from "../client/recommendation.ts";

const THREE = [{ id: "A" }, { id: "B" }, { id: "C" }];

test("compact: each option has a heading, its own mark before its control, and a divider before B and C only", () => {
  const parts = decisionOptionParts(THREE, "A", true);
  assert.deepEqual(parts.map((p) => p.id), ["A", "B", "C"]);
  assert.deepEqual(parts[0].parts, ["heading", "mark", "body", "control"]);
  assert.deepEqual(parts[1].parts, ["divider", "heading", "body", "control"]);
  assert.deepEqual(parts[2].parts, ["divider", "heading", "body", "control"]);
});

test("wide: today's order, no heading, no divider, the mark after the marked option", () => {
  const parts = decisionOptionParts(THREE, "B", false);
  assert.deepEqual(parts[0].parts, ["body", "control"]);
  assert.deepEqual(parts[1].parts, ["body", "control", "mark"]);
  assert.deepEqual(parts[2].parts, ["body", "control"]);
});

test("no recommendation: no option carries a mark", () => {
  for (const compact of [true, false]) assert.ok(decisionOptionParts(THREE, null, compact).every((p) => !p.parts.includes("mark")));
});

test("DecisionCard renders agent choices through decisionOptionParts and engine options in a compact button row with Info controls", () => {
  const src = readFileSync(new URL("../client/NeedsYou.tsx", import.meta.url), "utf8");
  const kit = readFileSync(new URL("../client/kit.tsx", import.meta.url), "utf8");
  assert.match(src, /renderOptions\(choices,/);
  assert.doesNotMatch(src, /renderOptions\(workflow,/);
  assert.doesNotMatch(src, /optionBody\(closeOption\)/);
  assert.doesNotMatch(src, /<Meta text="Workflow" \/>/);
  assert.match(src, /decisionOptionParts\(/);
  // optionBody is the only place that skips the label on compact; the label moved to the heading part of renderOptions.
  assert.equal(src.match(/compact \? null : <Text[^>]*>\{optionLabel\(o\)\}/g)?.length, 1);
  assert.match(src, /case "heading": return <Text[^>]*>\{optionLabel\(o\)\}<\/Text>/);
  // Engine options sit in a wrapping button row; each has an Info IconButton with accessible label and expanded state,
  // while the action button's accessible label keeps its effect. The live region stays mounted while the row is shown
  // so the first Info press is announced, and a recommended workflow option is named in the mark and highlighted.
  assert.match(src, /<IconButton icon="Info" label=\{t\("needsYou\.decision\.whatDoes", \{ label: optionLabel\(o\) \}\)\} expanded=\{infoOpen\}/);
  assert.doesNotMatch(src, /\{openedEngineOption \?\s*\(\s*<Text accessibilityLiveRegion="polite"/);
  assert.match(src, /<Text accessibilityLiveRegion="polite"[^>]*>\s*\{openedEngineOption \? `\$\{optionLabel\(openedEngineOption\)\}: \$\{openedEngineOption\.effect\}` : ""\}/);
  assert.match(src, /<RecommendedMark rec=\{marked\} marked option=\{optionLabel\(recommendedWorkflow\)\} \/>/);
  assert.match(src, /const a11y = t\(isRec \? "needsYou\.decision\.answerRecA11y" : "needsYou\.decision\.answerA11y", \{ id: d\.id, label: optionLabel\(o\), effect: o\.effect \}\)/);
  assert.match(src, /kind=\{isRec \? "accent" : "secondary"\}/);
  assert.match(src, /a11y=\{t\("needsYou\.decision\.answerA11y", \{ id: d\.id, label: optionLabel\(o\), effect: o\.effect \}\)\}/);
  assert.match(kit, /aria-expanded=\{p\.expanded\} accessibilityState=\{p\.expanded === undefined \? undefined : \{ expanded: p\.expanded \}\}/);
});

test("attribution names the supervisor, another role, or nobody", () => {
  assert.equal(recAttribution("supervisor", t), "Supervisor recommends");
  assert.equal(recAttribution("overseer-1", t), "Supervisor recommends");
  assert.equal(recAttribution("implementer", t), "Implementer recommends");
  assert.equal(recAttribution(null, t), "Recommended");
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
