import assert from "node:assert/strict";
import { test } from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { DEFAULT_STATES } from "../shared/contracts.ts";
import { columnTitle, stateIcon, stateShape, type StateShape } from "../client/state-icon.ts";
import { boardFamilies, columnFamily, contrast, hoverStep, iconColor, mutedOn, parse, stateFamily } from "../client/tint.ts";
import { t } from "../client/i18n/index.ts";
import { boardSurfaces } from "../client/tokens.ts";

// Paseo's built-in light theme and default dark theme (docs/design.md 1.1).
const LIGHT = { surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "#e4e4e7", foreground: "#1a1a1e", foregroundMuted: "#71717a" };
const DARK = { surface0: "#181B1A", surface1: "#1E2120", surface2: "#272A29", border: "#252B2A", foreground: "#fafafa", foregroundMuted: "#A1A5A4" };
const rgb = (s: string) => parse(s)!;

test("every kit state has its own icon shape, and the plain column names are Ready, In progress, In review", () => {
  const kit = ["Triage", "Ready", "Working", "PendingReview", "Blocked", "Backlog"];
  const shapes = kit.map((s) => stateShape(s));
  assert.equal(new Set(shapes).size, kit.length, shapes.join());
  assert.deepEqual(shapes, ["dashed", "ring", "half", "threeQuarter", "blocked", "dotted"] satisfies StateShape[]);
  assert.equal(stateShape("PendingDesign"), "half");
  assert.equal(stateShape("NeedsUser", ["NeedsUser"]), "blocked"); // a repository's own blocked label
  assert.equal(stateShape("Shipping"), "ring");
  assert.equal(stateShape(null), "ring");
  assert.deepEqual(["Ready", "Working", "PendingReview"].map((s) => columnTitle(s, t)), ["Ready", "In progress", "In review"]);
  assert.deepEqual(["Triage", "Blocked", "Backlog", "PendingDesign", "Shipping"].map((s) => columnTitle(s, t)),["Triage", "Blocked", "Backlog", "PendingDesign", "Shipping"]);
});

test("each shape draws a different, valid, self-contained SVG, in either theme", () => {
  const shapes: StateShape[] = ["dashed", "ring", "half", "threeQuarter", "blocked", "dotted"];
  for (const dark of [false, true]) {
    const svgs = shapes.map((sh) => stateIcon(sh, stateFamily("Working"), dark).svg);
    assert.equal(new Set(svgs).size, shapes.length);
    for (const svg of svgs) assert.equal(findSvgIconProblem(svg), null);
  }
  assert.equal(stateIcon("ring", stateFamily("Working"), false), stateIcon("ring", stateFamily("Working"), false)); // cached
  assert.ok(stateIcon("ring", null, false, "#8a8a8a").svg.includes("#8a8a8a"));
});

test("every icon reaches 3:1 against the card and the canvas, in the default light and dark themes", () => {
  const cols = [...DEFAULT_STATES, "Shipping", "Verify", "QA", "Other"];
  const families = [...boardFamilies(cols, ["Blocked"]).values(), ...["review", "revise", "working", "merge"].map((c) => columnFamily(c)!), null];
  for (const [theme, dark] of [[LIGHT, false], [DARK, true]] as const) {
    const { canvas, card } = boardSurfaces(theme);
    for (const f of families) {
      const color = iconColor(f, dark);
      for (const bg of [card, canvas]) assert.ok(contrast(rgb(color), rgb(bg)) >= 3, `${JSON.stringify(f)} ${color} on ${bg}`);
    }
  }
});

test("the board's canvas and cards: one step apart, muted text readable on both", () => {
  assert.deepEqual(boardSurfaces(LIGHT), { canvas: LIGHT.surface2, card: LIGHT.surface0 });
  assert.deepEqual(boardSurfaces(DARK), { canvas: DARK.surface0, card: DARK.surface1 });
  for (const theme of [LIGHT, DARK]) {
    const { canvas, card } = boardSurfaces(theme);
    const muted = mutedOn(theme.foregroundMuted, theme.foreground, [canvas, card]);
    for (const bg of [canvas, card]) assert.ok(contrast(rgb(muted), rgb(bg)) >= 4.5, `${muted} on ${bg}`);
    // The card's own muted text (the host's) already reads on the card.
    assert.ok(contrast(rgb(theme.foregroundMuted), rgb(card)) >= 4.5);
    assert.ok(contrast(rgb(theme.foreground), rgb(card)) >= 7);
  }
  assert.equal(mutedOn("hsl(0 0% 50%)", "#000000", ["#ffffff"]), "hsl(0 0% 50%)"); // unreadable: as the host gives it
});

test("the Blocked bar is cut out of the disc, so it shows on any fill", () => {
  const svg = stateIcon("blocked", stateFamily("Blocked"), false, "#ffffff").svg;
  assert.match(svg, /fill-rule="evenodd"/);
  assert.ok(!svg.includes("<rect"));
  assert.equal(findSvgIconProblem(svg), null);
});

test("a drop target or hover one step off the canvas differs from the canvas in both themes", () => {
  for (const theme of [LIGHT, DARK]) {
    const { canvas } = boardSurfaces(theme);
    const step = hoverStep(canvas, theme.foreground, 0.07)!;
    assert.notEqual(step, canvas);
    assert.ok(contrast(rgb(step), rgb(canvas)) >= 1.05, `${step} vs ${canvas}`);
  }
});
