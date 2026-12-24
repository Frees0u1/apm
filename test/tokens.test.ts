import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { contentWidth, lift, optical, radius, space, tabStep, type } from "../client/tokens.ts";

const src = (f: string) => readFileSync(new URL(`../client/${f}`, import.meta.url), "utf8");

// docs/board.md "Content width": boards are full width, panels and forms one centred column, the Docs reader a prose measure.
test("tokens: one centred panel width and the Docs reader width", () => {
  assert.deepEqual({ ...contentWidth }, { panel: 960, reader: 760 });
});

test("content width: every panel and form view takes its column from contentWidth.panel, with no width literal left", () => {
  const panels = ["Apm.tsx", "AgentsLite.tsx", "Stats.tsx", "Docs.tsx", "SettingsView.tsx", "About.tsx", "LiveUpdates.tsx", "NotificationsView.tsx", "ApmSettings.tsx"];
  for (const f of panels) {
    const s = src(f);
    assert.ok(s.includes("maxWidth: contentWidth.panel"), `${f} uses contentWidth.panel`);
    assert.doesNotMatch(s, /maxWidth: (760|960|1120)\b/, `${f} has no width literal`);
  }
  assert.ok(src("Docs.tsx").includes("maxWidth: contentWidth.reader"), "the Docs split view keeps the reader measure");
});

test("content width: boards stay full width (no centred column)", () => {
  for (const f of ["Board.tsx", "ReviewBoard.tsx"]) assert.ok(!src(f).includes("contentWidth"), `${f} is full width`);
  // The Full flow title row is the shared full-width row, not a centred column.
  assert.ok(!src("AgentsLine.tsx").includes("contentWidth"));
});

// docs/design.md "Design direction" and 1.2.
test("tokens: spacing is a 4-point scale", () => {
  assert.deepEqual(Object.values(space), [4, 8, 12, 16, 20, 24, 32]);
});

test("tokens: the one off-scale gap is the 2 px optical gap, outside the scale", () => {
  assert.equal(optical, 2);
  assert.ok(!Object.values(space).includes(optical as never));
});

test("tokens: four radii and the compact sheet top", () => {
  assert.deepEqual({ ...radius }, { control: 6, card: 8, panel: 12, pill: 999, sheetTop: 16 });
});

test("tokens: seven type roles, size/line height and weight", () => {
  const row = (r: keyof typeof type) => `${type[r].fontSize}/${type[r].lineHeight} ${type[r].fontWeight}`;
  assert.deepEqual(Object.keys(type), ["display", "heading", "section", "title", "body", "meta", "caption"]);
  assert.deepEqual(
    (Object.keys(type) as (keyof typeof type)[]).map(row),
    ["28/32 600", "20/26 600", "15/20 600", "14/20 500", "13/18 400", "12/16 400", "11/14 500"],
  );
});

test("tokens: the lift shadow follows surface0", () => {
  const light = lift("#ffffff");
  const dark = lift("#181B1A");
  assert.notDeepEqual(light, dark);
  assert.equal(light.boxShadow, "0 1px 2px rgba(16,18,20,.06), 0 6px 16px rgba(16,18,20,.08)");
  assert.equal(dark.boxShadow, "0 1px 2px rgba(0,0,0,.4), 0 8px 20px rgba(0,0,0,.35)");
  assert.deepEqual(lift("#fafafa"), light);
});

test("tokens: an unreadable surface0 gets the dark lift", () => {
  assert.deepEqual(lift("hsl(0 0% 10%)"), lift("#181B1A"));
  assert.deepEqual(lift("rgba(255, 255, 255, 0.9)"), lift("#181B1A"));
});

test("tabStep: arrows step and wrap, Home and End jump, other keys do nothing", () => {
  assert.equal(tabStep(4, 0, "ArrowRight"), 1);
  assert.equal(tabStep(4, 3, "ArrowRight"), 0);
  assert.equal(tabStep(4, 0, "ArrowLeft"), 3);
  assert.equal(tabStep(4, 2, "Home"), 0);
  assert.equal(tabStep(4, 1, "End"), 3);
  assert.equal(tabStep(4, 1, "Enter"), null);
  assert.equal(tabStep(0, 0, "ArrowRight"), null);
});
