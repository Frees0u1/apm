// The pure part of the PR image viewer (client/image-viewer.ts): zoom, pan clamp, the move between images, the keys. Pure, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { actualZoom, barPadding, barPaddingCss, Gesture, clampOffset, clampZoom, distance, fitZoom, maxZoom, midpoint, neighbor, shouldLoad, shownImage, stepZoom, viewable, viewerKey, zoomAround, zoomTo } from "../client/image-viewer.ts";
import { describeImage, groupLabel, groupOf, imageGroups, type ImageGroup } from "../client/pr-image-groups.ts";
import { imageSummary } from "../scripts/screenshots/image-fixtures.ts";

const box = { width: 400, height: 300 };
const image = { width: 1600, height: 1200 };

test("Fit shows the whole image; a box or image with no size gives 1", () => {
  assert.equal(fitZoom(box, image), 0.25);
  assert.equal(fitZoom(box, { width: 200, height: 1200 }), 0.25);
  assert.equal(fitZoom({ width: 0, height: 300 }, image), 1);
  assert.equal(fitZoom(box, { width: 0, height: 10 }), 1);
});

test("100% is one image pixel for each screen pixel", () => {
  assert.equal(actualZoom(1), 1);
  assert.equal(actualZoom(2), 0.5);
  assert.equal(actualZoom(0), 1);
});

test("the zoom stays between Fit and eight times the larger of Fit and 100%", () => {
  assert.equal(clampZoom(0.01, 0.25, 2), 0.25);
  assert.equal(maxZoom(0.25, 2), 0.5 * 8);
  assert.equal(clampZoom(100, 0.25, 2), 4);
  assert.equal(maxZoom(2, 2), 16);
});

test("a step in or out is 1.5 times and is clamped", () => {
  assert.equal(stepZoom(0.25, 1, 0.25, 1), 0.375);
  assert.equal(stepZoom(0.25, -1, 0.25, 1), 0.25);
  assert.equal(stepZoom(7, 1, 0.25, 1), 8);
});

test("a picture smaller than the box stays centred; a larger one leaves no blank edge", () => {
  assert.deepEqual(clampOffset({ x: 50, y: -50 }, 0.25, image, box), { x: 0, y: 0 });
  // At 100% the image is 1600 x 1200 in a 400 x 300 box: it may move 600 px and 450 px from the centre.
  assert.deepEqual(clampOffset({ x: 900, y: -900 }, 1, image, box), { x: 600, y: -450 });
  assert.deepEqual(clampOffset({ x: 10, y: -20 }, 1, image, box), { x: 10, y: -20 });
  // Wide only: centred on y, free on x.
  assert.deepEqual(clampOffset({ x: 900, y: 40 }, 0.3, { width: 2000, height: 600 }, { width: 400, height: 300 }), { x: 100, y: 0 });
});

test("a zoom around a point keeps the image point under it in place", () => {
  const focal = { x: 100, y: 50 };
  const o = zoomAround({ x: 0, y: 0 }, 1, 2, focal);
  // The point under the focal at zoom 1 was (100, 50) from the centre of the image; at zoom 2 it is at (200, 100) + offset = focal.
  assert.deepEqual(o, { x: -100, y: -50 });
  assert.deepEqual(zoomAround({ x: 5, y: 5 }, 1, 1, focal), { x: 5, y: 5 });
});

test("zoomTo clamps the zoom and then the offset", () => {
  const g = { fit: 0.25, pixelRatio: 1, image, box };
  const start = { zoom: 0.25, offset: { x: 0, y: 0 } };
  const next = zoomTo(start, 100, { x: 0, y: 0 }, g);
  assert.equal(next.zoom, 8);
  assert.deepEqual(next.offset, { x: 0, y: 0 });
  const back = zoomTo({ zoom: 1, offset: { x: 600, y: 450 } }, 0.25, { x: 0, y: 0 }, g);
  assert.deepEqual(back, { zoom: 0.25, offset: { x: 0, y: 0 } });
});

test("pinch helpers: the distance and the midpoint of two touches", () => {
  assert.equal(distance({ x: 0, y: 0 }, { x: 3, y: 4 }), 5);
  assert.deepEqual(midpoint({ x: 0, y: 0 }, { x: 10, y: 20 }), { x: 5, y: 10 });
});

test("a drag pans the zoomed picture and stops at its edge", () => {
  const g = new Gesture();
  const seen: unknown[] = [];
  g.bind({ fit: 0.25, pixelRatio: 1, image, box }, (v) => seen.push(v));
  g.set({ zoom: 1, offset: { x: 0, y: 0 } });
  // The first move only starts the gesture.
  assert.equal(g.move([{ x: 100, y: 100 }], { x: 0, y: 0 }), null);
  assert.deepEqual(g.move([{ x: 90, y: 100 }], { x: -10, y: 0 }), { zoom: 1, offset: { x: -10, y: 0 } });
  assert.deepEqual(g.move([{ x: -900, y: 100 }], { x: -1000, y: 0 })?.offset, { x: -600, y: 0 });
  assert.equal(seen.length, 2);
});

test("a pinch zooms about the centre, and a finger added or lifted starts the gesture again", () => {
  const g = new Gesture();
  g.bind({ fit: 0.25, pixelRatio: 1, image, box }, () => undefined);
  g.set({ zoom: 0.25, offset: { x: 0, y: 0 } });
  const two = (gap: number) => [{ x: 100, y: 100 }, { x: 100 + gap, y: 100 }];
  assert.equal(g.move(two(100), { x: 0, y: 0 }), null);
  // Fingers twice as far apart: twice the zoom.
  assert.equal(g.move(two(200), { x: 0, y: 0 })?.zoom, 0.5);
  // The zoom never goes below Fit.
  assert.equal(g.move(two(10), { x: 0, y: 0 })?.zoom, 0.25);
  // One finger now: a new start, so no view yet.
  assert.equal(g.move([{ x: 100, y: 100 }], { x: 0, y: 0 }), null);
  g.end();
  assert.equal(g.move([{ x: 5, y: 5 }], { x: 0, y: 0 }), null);
});

test("a pinch zooms about the point where the fingers came down, not the box centre", () => {
  const g = new Gesture();
  g.bind({ fit: 0.25, pixelRatio: 1, image, box }, () => undefined);
  // At 100% with the picture moved to its top-left corner; the fingers sit near the top-left of the 400 x 300 box, at (10, 10).
  g.set({ zoom: 1, offset: { x: 600, y: 450 } });
  assert.equal(g.move([{ x: 0, y: 10 }, { x: 20, y: 10 }], { x: 0, y: 0 }), null);
  const next = g.move([{ x: -10, y: 10 }, { x: 30, y: 10 }], { x: 0, y: 0 });
  assert.equal(next?.zoom, 2);
  // The focal point is (-190, -140) from the centre. The image point under it stays: the offset is -190 - (-190 - 600) * 2 = 1390 and -140 - (-140 - 450) * 2 = 1040.
  // Around the centre it would be 1200 and 900 (and the corner would slide away).
  assert.deepEqual(next?.offset, { x: 1390, y: 1040 });
  // The fingers moving together also move the picture.
  assert.deepEqual(g.move([{ x: -20, y: 10 }, { x: 20, y: 10 }], { x: 0, y: 0 })?.offset, { x: 1380, y: 1040 });
});

test("the viewer shows an image only while it is still an asset image of the list", () => {
  const list = [{ index: 0, kind: "asset" as const }, { index: 1, kind: "link" as const }, { index: 3, kind: "asset" as const }];
  assert.equal(shownImage(3, list), 3);
  assert.equal(shownImage(1, list), null);
  assert.equal(shownImage(2, list), null);
  assert.equal(shownImage(0, []), null);
  assert.equal(shownImage(null, list), null);
});

test("a gesture with no geometry or no touch gives no view", () => {
  const g = new Gesture();
  assert.equal(g.move([{ x: 1, y: 1 }], { x: 0, y: 0 }), null);
  g.bind({ fit: 1, pixelRatio: 1, image, box }, () => undefined);
  assert.equal(g.move([], { x: 0, y: 0 }), null);
});

test("Previous and Next stop at the ends of the list", () => {
  assert.equal(neighbor(0, -1, 3), null);
  assert.equal(neighbor(0, 1, 3), 1);
  assert.equal(neighbor(2, 1, 3), null);
  assert.equal(neighbor(2, -1, 3), 1);
  assert.equal(neighbor(0, 1, 1), null);
});

test("the viewer moves over the asset images only, in body order", () => {
  assert.deepEqual(viewable([{ kind: "asset" }, { kind: "link" }, { kind: "asset" }, { kind: "asset" }]), [0, 2, 3]);
  assert.deepEqual(viewable([{ kind: "link" }]), []);
});

test("the keys: Escape closes only the viewer, the arrows move, other keys pass", () => {
  assert.deepEqual(viewerKey("Escape"), { close: true });
  assert.deepEqual(viewerKey("ArrowLeft"), { move: -1 });
  assert.deepEqual(viewerKey("ArrowRight"), { move: 1 });
  assert.equal(viewerKey("Enter"), null);
  assert.equal(viewerKey("Tab"), null);
});

test("an image loads only when it was seen or is open in the viewer", () => {
  const seen = new Set([1]);
  assert.equal(shouldLoad(0, seen, null), false);
  assert.equal(shouldLoad(1, seen, null), true);
  assert.equal(shouldLoad(4, seen, 4), true);
});

test("the bar padding adds the safe-area inset to its own padding; a bad inset counts as 0", () => {
  assert.equal(barPadding(12, 0), 12);
  assert.equal(barPadding(12, 47), 59);
  assert.equal(barPadding(12, -5), 12);
  assert.equal(barPadding(12, Number.NaN), 12);
  assert.equal(barPaddingCss(12, "top"), "calc(env(safe-area-inset-top, 0px) + 12px)");
  assert.equal(barPaddingCss(12, "bottom"), "calc(env(safe-area-inset-bottom, 0px) + 12px)");
  assert.equal(barPaddingCss(12, "right"), "calc(env(safe-area-inset-right, 0px) + 12px)");
});

test("the gesture holds the responder only after a pan or pinch began", () => {
  const g = new Gesture();
  assert.equal(g.active, false);
  g.bind({ fit: 0.25, pixelRatio: 1, image, box }, () => undefined);
  g.move([{ x: 10, y: 10 }], { x: 0, y: 0 });
  assert.equal(g.active, true);
  g.end();
  assert.equal(g.active, false);
});

// The grouped section (client/pr-image-groups.ts) over the fixture body with loose images, two pipe tables and an HTML table.
const grouped = imageSummary("images-tables").images;
const onScreen = (groups: ImageGroup<(typeof grouped)[number]>[]) =>
  groups.flatMap((g) => (g.kind === "loose" ? g.images : g.rows.flatMap((r) => r.cells.flat())));
const t = ((key: string, v: { n?: number } = {}) => `${key}:${v.n ?? ""}`) as never;

test("Previous and Next follow the order on screen: group after group, row after row, left to right (AC-5)", () => {
  const groups = imageGroups(grouped);
  const screen = onScreen(groups);
  assert.deepEqual(screen.map((i) => i.index), grouped.map((i) => i.index));
  const order = viewable(grouped).map((i) => grouped[i]!);
  assert.deepEqual(order.map((i) => i.index), screen.filter((i) => i.kind === "asset").map((i) => i.index));
  // In a Before and After table, Next goes from Before to After of the same row, then to Before of the next row.
  const pair = order.filter((i) => i.group?.label === "Design comparison · 390 × 844").map((i) => `${i.column} ${i.row}`);
  assert.deepEqual(pair, ["Before English light", "After English light", "Before zh-CN dark", "After zh-CN dark"]);
});

test("the section shows groups, image columns only, empty cells and the Table <n> label", () => {
  const groups = imageGroups(grouped);
  assert.deepEqual(groups.map((g) => [g.kind, groupLabel(g, t)]), [
    ["loose", null], ["table", "Design comparison · 390 × 844"], ["table", "Design comparison · 1280 × 800"], ["table", "Verification: motion"], ["loose", "Notes"],
  ]);
  const img = (index: number, row: number, column: number, label: string | null) =>
    ({ index, caption: "", kind: "asset" as const, url: "", group: { id: 0, label: null, table: true }, column: label, row: `r${row}`, cell: { row, column } });
  const [table] = imageGroups([img(0, 0, 1, "Before"), img(1, 0, 2, "After"), img(2, 1, 2, "After"), img(3, 1, 2, "After")]);
  assert.equal(table!.kind, "table");
  if (table!.kind !== "table") return;
  assert.equal(groupLabel(table!, t), "review.images.table:1");
  assert.deepEqual(table!.columns, [{ label: "Before" }, { label: "After" }]);
  assert.deepEqual(table!.rows.map((r) => [r.label, r.cells.map((c) => c.map((i) => i.index))]), [["r0", [[0], [1]]], ["r1", [[], [2, 3]]]]);
});

test("images without places from an older server show as one flat group in body order (AC-10)", () => {
  const flat = grouped.map(({ index, caption, kind, url }) => ({ index, caption, kind, url }));
  assert.deepEqual(imageGroups(flat), [{ kind: "loose", id: 0, label: null, images: flat }]);
  assert.deepEqual(imageGroups([]), []);
  assert.equal(groupOf(imageGroups(flat), 3)?.id, 0);
});

test("the accessible name gives the column, the row and the group, then a caption that adds text", () => {
  assert.equal(describeImage({ caption: "Before English light", column: "Before", row: "English light" }, "Design comparison"), "Before, English light, Design comparison, Before English light");
  assert.equal(describeImage({ caption: "After", column: "After", row: null }, null), "After");
  assert.equal(describeImage({ caption: " " }, null), "");
});
