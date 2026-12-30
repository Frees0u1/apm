// The Stats view's permission flow chart layout (client/permission-flow.ts): ribbon widths, small flows, overlap.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { t } from "../client/i18n/index.ts";
import { permissionFlowSchema, type PermissionFlow } from "../shared/stats.ts";
import { flowCrossings, flowEdges, flowLabelLines, flowSummary, flowSvg, layoutFlow, ribbonPath } from "../client/permission-flow.ts";

const flow = (o: Partial<PermissionFlow> = {}): PermissionFlow => ({
  requests: 100, whitelist: 60, blacklist: 10, escalated: 30, autopilot: 8,
  human: { once: 6, always: 4, denied: 3, answered: 1, advance: 2 },
  later: { allowed: 2, denied: 1 }, unrecorded: { closed: 2, open: 1 }, ...o,
});
const SIZE = { width: 600, plot: 200, nodeW: 10, gap: 6, minH: 3 };

test("layoutFlow: ribbon widths follow the counts, and each node's ribbons fill it", () => {
  const l = layoutFlow(flow(), SIZE);
  const scale = SIZE.plot / 100;
  const link = (a: string, b: string) => l.links.find((x) => x.from === a && x.to === b)!;
  assert.ok(Math.abs(link("requests", "whitelist").t0 - 60 * scale) < 1e-9);
  assert.ok(Math.abs(link("requests", "escalated").t1 - 30 * scale) < 1e-9);
  assert.ok(link("requests", "whitelist").t0 > link("requests", "escalated").t0);
  for (const n of l.nodes) {
    const out = l.links.filter((x) => x.from === n.id).reduce((s, x) => s + x.t0, 0);
    const inn = l.links.filter((x) => x.to === n.id).reduce((s, x) => s + x.t1, 0);
    if (n.col < 3) assert.ok(Math.abs(out - n.h) < 1e-9, `${n.id} out`);
    if (n.col > 0) assert.ok(Math.abs(inn - n.h) < 1e-9, `${n.id} in`);
  }
});

test("layoutFlow: an end node adds the counts of every stage that leads to it", () => {
  const l = layoutFlow(flow(), SIZE);
  const v = (id: string) => l.nodes.find((n) => n.id === id)!.value;
  assert.deepEqual([v("allowed"), v("denied"), v("human"), v("requests")], [60 + 8 + 2, 10 + 3 + 1, 16, 100]);
});

test("layoutFlow: a small flow keeps a visible height and nodes of a column do not overlap", () => {
  const l = layoutFlow(flow({ requests: 1001, whitelist: 1000, blacklist: 0, escalated: 1, autopilot: 0, human: { once: 0, always: 0, denied: 0, answered: 0, advance: 0 }, later: { allowed: 0, denied: 0 }, unrecorded: { closed: 0, open: 1 } }), SIZE);
  const esc = l.nodes.find((n) => n.id === "escalated")!;
  assert.equal(esc.h, SIZE.minH);
  for (let col = 0; col < 4; col++) {
    const c = l.nodes.filter((n) => n.col === col).sort((a, b) => a.y - b.y);
    for (let i = 1; i < c.length; i++) assert.ok(c[i].y >= c[i - 1].y + c[i - 1].h + SIZE.gap - 1e-9, `column ${col}`);
  }
  assert.ok(l.height >= Math.max(...l.nodes.map((n) => n.y + n.h)));
});

test("layoutFlow: nodes with no request are dropped, with their ribbons", () => {
  const l = layoutFlow(flow({ blacklist: 0, requests: 90, autopilot: 0, human: { once: 6, always: 0, denied: 0, answered: 0, advance: 0 }, later: { allowed: 0, denied: 0 }, unrecorded: { closed: 0, open: 0 }, escalated: 6, whitelist: 84 }), SIZE);
  assert.deepEqual(l.nodes.map((n) => n.id).sort(), ["allowed", "escalated", "human", "once", "requests", "whitelist"]);
  assert.ok(l.links.every((x) => x.value > 0));
});

const top = (l: ReturnType<typeof layoutFlow>, col: number) => l.nodes.filter((n) => n.col === col).sort((a, b) => a.y - b.y).map((n) => n.id);

test("layoutFlow: the rule stage reads whitelist, escalated, blacklist from the top", () => {
  assert.deepEqual(top(layoutFlow(flow(), SIZE), 1), ["whitelist", "escalated", "blacklist"]);
});

test("layoutFlow: the end nodes group the allow nodes, then denied, then the others", () => {
  assert.deepEqual(top(layoutFlow(flow(), SIZE), 3), ["allowed", "once", "always", "advance", "denied", "answered", "closed", "open"]);
  const few = layoutFlow(flow({ autopilot: 0, human: { once: 0, always: 4, denied: 0, answered: 1, advance: 0 }, later: { allowed: 0, denied: 0 }, unrecorded: { closed: 0, open: 1 } }), SIZE);
  assert.deepEqual(top(few, 3), ["allowed", "always", "denied", "answered", "open"]);
});

// The grouped order trades crossings for categories (maintainer decision d-302): the old order crossed 2 ribbons on this flow, the grouped one crosses 6.
test("flowCrossings: records the crossings of the grouped order and of the old order", () => {
  const old = ["requests", "whitelist", "blacklist", "escalated", "autopilot", "later", "human", "unrecorded", "allowed", "denied", "once", "always", "advance", "answered", "closed", "open"];
  assert.equal(flowCrossings(layoutFlow(flow(), SIZE, old)), 2);
  assert.equal(flowCrossings(layoutFlow(flow(), SIZE)), 6);
});

test("layoutFlow: no requests is an empty layout", () => {
  const z = flow({ requests: 0, whitelist: 0, blacklist: 0, escalated: 0, autopilot: 0, human: { once: 0, always: 0, denied: 0, answered: 0, advance: 0 }, later: { allowed: 0, denied: 0 }, unrecorded: { closed: 0, open: 0 } });
  assert.deepEqual(layoutFlow(z, SIZE), { nodes: [], links: [], height: 0 });
  assert.deepEqual(flowEdges(z), []);
});

test("ribbonPath draws valid SVG inside the chart", () => {
  const l = layoutFlow(flow(), SIZE);
  const at = new Map(l.nodes.map((n) => [n.id, n]));
  for (const k of l.links) {
    const d = ribbonPath(k, at.get(k.from)!, at.get(k.to)!, SIZE.nodeW);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SIZE.width} ${Math.ceil(l.height)}"><path d="${d}" fill="#000"/></svg>`;
    assert.equal(findSvgIconProblem(svg), null);
  }
});

// The `meet` rule of SVG: scale to fit the square box, then place by the align value. Returns where x = 0 and x = 1 land.
function meetX(viewBox: string, align: string, box: number): { scale: number; offsetX: number; offsetY: number } {
  const [, , vw, vh] = viewBox.split(" ").map(Number);
  const scale = Math.min(box / vw, box / vh);
  const free = (box - vw * scale);
  const freeY = (box - vh * scale);
  return { scale, offsetX: align.startsWith("xMin") ? 0 : free / 2, offsetY: align.includes("YMin") ? 0 : freeY / 2 };
}

test("meetX: the old w x h viewBox in a w box shrinks a tall phone chart (the fault)", () => {
  assert.ok(meetX("0 0 190 260", "xMidYMid", 190).scale < 1);
});

const FILL = { allow: "#0a0", deny: "#a00", ask: "#fa0", neutral: "#888" };

// The chart as the Stats view draws it: the SVG and the Icon size from flowSvg. Each bar is drawn where the label of its node sits (node.x).
test("flowSvg: each bar is drawn at its node x, on a phone chart (tall) and on a wide chart", () => {
  const cases = [
    { width: 190, plot: 150, nodeW: 8, gap: 12, minH: 4, cols: [0, 0.06, 0.5, 1] as [number, number, number, number] },
    { width: 520, plot: 120, nodeW: 8, gap: 12, minH: 4 },
  ];
  for (const size of cases) {
    const l = layoutFlow(flow(), size);
    const { svg, iconSize } = flowSvg(l, size.width, size.nodeW, FILL);
    const box = svg.match(/viewBox="([^"]+)" preserveAspectRatio="(\w+) meet"/)!;
    const m = meetX(box[1], box[2], iconSize);
    assert.ok(Math.ceil(l.height) !== size.width, "the chart is not square");
    const rects = [...svg.matchAll(/<rect x="([\d.]+)" y="([\d.]+)"/g)];
    assert.equal(rects.length, l.nodes.length);
    l.nodes.forEach((n, i) => {
      assert.ok(Math.abs(m.scale * Number(rects[i][1]) + m.offsetX - n.x) < 1e-6, `${n.id} x, width ${size.width}`);
      assert.ok(Math.abs(m.scale * Number(rects[i][2]) + m.offsetY - n.y) < 1e-6, `${n.id} y, width ${size.width}`);
    });
  }
});

// The wiring flowSvg -> Icon is JSX that this test cannot render, so it reads the source: the chart draws the Icon at the size flowSvg returns.
test("PermissionFlowChart draws the Icon at the iconSize that flowSvg returns, never at the chart width", () => {
  const src = readFileSync(new URL("../client/Stats.tsx", import.meta.url), "utf8");
  assert.match(src, /flowSvg\(layout, w, FLOW_NODE_W, tone\)/);
  assert.match(src, /<Icon icon=\{\{ svg: chart!\.svg \}\} size=\{chart!\.iconSize\} \/>/);
  assert.doesNotMatch(src, /<Icon icon=\{\{ svg \}\} size=\{w\} \/>/);
});

test("flowLabelLines: a count moves to a second line when the name and the count do not fit", () => {
  assert.equal(flowLabelLines("Escalated", 18, 76, 11), 1);
  assert.equal(flowLabelLines("Escalated", 180, 76, 11), 2);
  assert.equal(flowLabelLines("已上报", 18, 76, 11), 1);
  assert.equal(flowLabelLines("Allowed in advance", 1, 120, 11), 1);
  assert.equal(flowLabelLines("Allowed in advance", 1, 90, 11), 2);
});

test("flowSummary reads each count, and skips the empty ones", () => {
  const s = flowSummary(flow(), t);
  assert.match(s, /Permission requests 100/);
  assert.match(s, /autopilot allowed 8/);
  assert.match(s, /you always allowed 4/);
  assert.doesNotMatch(flowSummary(flow({ autopilot: 0 }), t), /autopilot/);
});

test("permissionFlowSchema reads a flow; permissions parse with and without one", () => {
  assert.deepEqual(permissionFlowSchema.parse(flow()), flow());
  assert.equal(permissionFlowSchema.safeParse({ requests: 1 }).success, false);
});

test("flowPercent rounds a share and marks one under 1%", async () => {
  const { flowPercent } = await import("../client/permission-flow.ts");
  assert.equal(flowPercent(4839, 5569), "87%");
  assert.equal(flowPercent(5, 5569), "<1%");
  assert.equal(flowPercent(0, 5569), "0%");
});
