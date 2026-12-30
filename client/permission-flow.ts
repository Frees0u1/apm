// The pure half of the Stats view's permission flow chart (docs/design.md 8.3): turns `permissions.flow` of
// `apm-flow stats --json` into the nodes and ribbons of a Sankey diagram. No React, so tests load it directly.
import type { PermissionFlow } from "../shared/stats.ts";
import type { MessageKey, Translate } from "./i18n/index.ts";

export type FlowTone = "allow" | "deny" | "ask" | "neutral";
// `labelKey` is a catalog key: the chart translates it while it renders.
export type FlowNode = { id: string; labelKey: MessageKey; col: number; value: number; tone: FlowTone; x: number; y: number; h: number };
export type FlowLink = { from: string; to: string; value: number; tone: FlowTone; y0: number; t0: number; y1: number; t1: number };
export type FlowLayout = { nodes: FlowNode[]; links: FlowLink[]; height: number };
// cols: where each column sits, as a share of the width left of the last column's node (evenly spaced by default).
export type FlowSize = { width: number; plot: number; nodeW: number; gap: number; minH: number; cols?: [number, number, number, number] };

type Def = { id: string; labelKey: MessageKey; col: number; tone: FlowTone };
// Top to bottom within a column, grouped by category so few ribbons cross: the rule stage is Whitelist, Escalated, Blacklist;
// the end nodes are the allow group, then Denied, then the other nodes. A node with no request is dropped, with the ribbons that touch it.
const DEFS: Def[] = [
  { id: "requests", labelKey: "stats.permissionFlow.node.requests", col: 0, tone: "neutral" },
  { id: "whitelist", labelKey: "stats.permissionFlow.node.whitelist", col: 1, tone: "allow" },
  { id: "escalated", labelKey: "stats.permissionFlow.node.escalated", col: 1, tone: "ask" },
  { id: "blacklist", labelKey: "stats.permissionFlow.node.blacklist", col: 1, tone: "deny" },
  { id: "autopilot", labelKey: "stats.permissionFlow.node.autopilot", col: 2, tone: "allow" },
  { id: "later", labelKey: "stats.permissionFlow.node.later", col: 2, tone: "neutral" },
  { id: "human", labelKey: "stats.permissionFlow.node.human", col: 2, tone: "ask" },
  { id: "unrecorded", labelKey: "stats.permissionFlow.node.unrecorded", col: 2, tone: "neutral" },
  { id: "allowed", labelKey: "stats.permissionFlow.node.allowed", col: 3, tone: "allow" },
  { id: "once", labelKey: "stats.permissionFlow.node.once", col: 3, tone: "allow" },
  { id: "always", labelKey: "stats.permissionFlow.node.always", col: 3, tone: "allow" },
  { id: "advance", labelKey: "stats.permissionFlow.node.advance", col: 3, tone: "allow" },
  { id: "denied", labelKey: "stats.permissionFlow.node.denied", col: 3, tone: "deny" },
  { id: "answered", labelKey: "stats.permissionFlow.node.answered", col: 3, tone: "neutral" },
  { id: "closed", labelKey: "stats.permissionFlow.node.closed", col: 3, tone: "neutral" },
  { id: "open", labelKey: "stats.permissionFlow.node.open", col: 3, tone: "neutral" },
];

// [from, to, count]: where each request goes. Counts of one end node from different stages add up in that node.
export function flowEdges(f: PermissionFlow): [string, string, number][] {
  const h = f.human;
  const e: [string, string, number][] = [
    ["requests", "whitelist", f.whitelist], ["requests", "blacklist", f.blacklist], ["requests", "escalated", f.escalated],
    ["whitelist", "allowed", f.whitelist], ["blacklist", "denied", f.blacklist],
    ["escalated", "autopilot", f.autopilot], ["escalated", "human", h.once + h.always + h.denied + h.answered + h.advance],
    ["escalated", "later", f.later.allowed + f.later.denied], ["escalated", "unrecorded", f.unrecorded.closed + f.unrecorded.open],
    ["autopilot", "allowed", f.autopilot],
    ["human", "once", h.once], ["human", "always", h.always], ["human", "advance", h.advance], ["human", "answered", h.answered], ["human", "denied", h.denied],
    ["later", "allowed", f.later.allowed], ["later", "denied", f.later.denied],
    ["unrecorded", "closed", f.unrecorded.closed], ["unrecorded", "open", f.unrecorded.open],
  ];
  return e.filter(([, , n]) => n > 0);
}

// Node heights follow the counts, with a floor so a small flow stays visible; a ribbon is as thick at each end as its share
// of that node. The third column starts level with the Escalated node. Nothing overlaps: a column is a stack with gaps.
// `order` is the stacking order of the nodes; tests pass another one to compare crossings.
export function layoutFlow(f: PermissionFlow, size: FlowSize, order: string[] = DEFS.map((d) => d.id)): FlowLayout {
  const edges = flowEdges(f);
  const value = new Map<string, number>();
  for (const [from, to, n] of edges) {
    value.set(to, (value.get(to) ?? 0) + n);
    if (from === "requests") value.set(from, (value.get(from) ?? 0) + n);
  }
  const total = value.get("requests") ?? 0;
  if (!total) return { nodes: [], links: [], height: 0 };
  const defs = DEFS.filter((d) => value.has(d.id)).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const scale = size.plot / total;
  const cols = size.cols ?? [0, 1 / 3, 2 / 3, 1];
  const colX = (col: number) => cols[col] * (size.width - size.nodeW);
  const nodes: FlowNode[] = [];
  for (let col = 0; col < 4; col++) {
    let y = col === 2 ? nodes.find((n) => n.id === "escalated")?.y ?? 0 : 0;
    for (const d of defs.filter((x) => x.col === col)) {
      const v = value.get(d.id)!;
      const h = Math.max(size.minH, v * scale);
      nodes.push({ ...d, value: v, x: colX(col), y, h });
      y += h + size.gap;
    }
  }
  const at = new Map(nodes.map((n) => [n.id, n]));
  // Ribbons leave a node, and enter one, in the order of the node at the other end, so they cross as little as they can.
  const used = new Map<string, number>();
  const take = (key: string, n: FlowNode, v: number) => {
    const t = (v / n.value) * n.h;
    const y = n.y + (used.get(key) ?? 0);
    used.set(key, (used.get(key) ?? 0) + t);
    return { y, t };
  };
  const list = edges.map(([from, to, n]) => ({ from, to, n }));
  const start = new Map<string, { y0: number; t0: number }>();
  for (const l of [...list].sort((a, b) => at.get(a.from)!.y - at.get(b.from)!.y || at.get(a.to)!.y - at.get(b.to)!.y)) {
    const s = take(`o:${l.from}`, at.get(l.from)!, l.n);
    start.set(`${l.from}>${l.to}`, { y0: s.y, t0: s.t });
  }
  const links: FlowLink[] = [];
  for (const l of [...list].sort((a, b) => at.get(a.to)!.y - at.get(b.to)!.y || at.get(a.from)!.y - at.get(b.from)!.y)) {
    const s = take(`i:${l.to}`, at.get(l.to)!, l.n);
    const from = at.get(l.from)!;
    const to = at.get(l.to)!;
    links.push({ from: l.from, to: l.to, value: l.n, tone: from.tone === "neutral" ? to.tone : from.tone, ...start.get(`${l.from}>${l.to}`)!, y1: s.y, t1: s.t });
  }
  return { nodes, links, height: Math.max(...nodes.map((n) => n.y + n.h)) };
}

// How many pairs of ribbons cross. A ribbon is its centre line: it runs from the column of its source to the column of its
// target, and eases from one y to the other (the shape of `ribbonPath`). Two ribbons cross where that line changes side.
export function flowCrossings(l: FlowLayout): number {
  const at = new Map(l.nodes.map((n) => [n.id, n]));
  const ribbons = l.links.map((k) => ({ c0: at.get(k.from)!.col, c1: at.get(k.to)!.col, a: k.y0 + k.t0 / 2, b: k.y1 + k.t1 / 2 }));
  const y = (r: (typeof ribbons)[number], c: number) => {
    const t = (c - r.c0) / (r.c1 - r.c0);
    return r.a + (r.b - r.a) * t * t * (3 - 2 * t);
  };
  let n = 0;
  for (let i = 0; i < ribbons.length; i++) {
    for (let j = i + 1; j < ribbons.length; j++) {
      const p = ribbons[i];
      const q = ribbons[j];
      const from = Math.max(p.c0, q.c0);
      const to = Math.min(p.c1, q.c1);
      if (to <= from) continue;
      let side = 0;
      for (let s = 0; s <= 20; s++) {
        const d = y(p, from + ((to - from) * s) / 20) - y(q, from + ((to - from) * s) / 20);
        if (Math.abs(d) < 1e-9) continue;
        if (side && Math.sign(d) !== side) {
          n++;
          break;
        }
        side = Math.sign(d);
      }
    }
  }
  return n;
}

// How the chart SVG is drawn. The host Icon draws an SVG in a square box, and `meet` scales the viewBox to fit it. A viewBox
// of the same size as the chart (w × h) is shrunk when h > w, and the bars then sit away from their labels. A square viewBox
// that holds the chart at its top left corner is drawn at scale 1 with no offset, so a node at `x` is drawn at `x`.
// The caller clips the square to the w × h chart box.
export function flowViewport(w: number, h: number): { side: number; viewBox: string; align: "xMinYMin" } {
  const side = Math.max(w, h);
  return { side, viewBox: `0 0 ${side} ${side}`, align: "xMinYMin" };
}

// The whole chart SVG, and the size the host Icon must draw it at (`iconSize`, a square). `fill` gives the colour of each tone.
export function flowSvg(layout: FlowLayout, w: number, nodeW: number, fill: Record<FlowTone, string>): { svg: string; iconSize: number } {
  const at = new Map(layout.nodes.map((n) => [n.id, n]));
  const view = flowViewport(w, Math.ceil(layout.height));
  const ribbons = layout.links.map((l) => `<path d="${ribbonPath(l, at.get(l.from)!, at.get(l.to)!, nodeW)}" fill="${fill[l.tone]}" fill-opacity="0.28"/>`).join("");
  const bars = layout.nodes.map((n) => `<rect x="${n.x}" y="${n.y}" width="${nodeW}" height="${n.h}" rx="2" fill="${fill[n.tone]}"/>`).join("");
  return { svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${view.viewBox}" preserveAspectRatio="${view.align} meet">${ribbons}${bars}</svg>`, iconSize: view.side };
}

// Phone labels: does "name count" fit one line of `avail` px, or must the count go on a second line? The width is an estimate
// (a wide character, such as Chinese, is one em; any other is 0.55 em; a digit is 0.62 em; the gap is 4 px), kept on the safe side.
export function flowLabelLines(name: string, count: number, avail: number, fontSize: number): 1 | 2 {
  let em = 0;
  for (const ch of name) em += /[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? 1 : 0.55;
  em += 0.62 * String(count).length;
  return em * fontSize + 4 <= avail ? 1 : 2;
}

// The outline of one ribbon, from the right edge of its source node to the left edge of its target node.
export function ribbonPath(l: FlowLink, from: FlowNode, to: FlowNode, nodeW: number): string {
  const x0 = from.x + nodeW;
  const x1 = to.x;
  const m = (x0 + x1) / 2;
  const r = (n: number) => Math.round(n * 100) / 100;
  return `M${r(x0)} ${r(l.y0)}C${r(m)} ${r(l.y0)} ${r(m)} ${r(l.y1)} ${r(x1)} ${r(l.y1)}L${r(x1)} ${r(l.y1 + l.t1)}C${r(m)} ${r(l.y1 + l.t1)} ${r(m)} ${r(l.y0 + l.t0)} ${r(x0)} ${r(l.y0 + l.t0)}Z`;
}

// A node's share of all requests, for its label: "87%", "<1%" for a share that would round to 0.
export function flowPercent(value: number, total: number): string {
  if (!total || value <= 0) return "0%";
  const p = (value / total) * 100;
  return p < 1 ? "<1%" : `${Math.round(p)}%`;
}

// The chart as text, for the accessible label: every node with its count.
export function flowSummary(f: PermissionFlow, t: Translate): string {
  const h = f.human;
  const part = (key: MessageKey, n: number) => (n ? t(key, { n }) : null);
  const join = (xs: (string | null)[]) => xs.filter(Boolean).join(", ");
  return [
    t("stats.permissionFlow.summary.requests", { n: f.requests }),
    t("stats.permissionFlow.summary.rules", { whitelist: f.whitelist, blacklist: f.blacklist, escalated: f.escalated }),
    f.escalated ? t("stats.permissionFlow.summary.escalated", { parts: join([
      part("stats.permissionFlow.part.autopilot", f.autopilot), part("stats.permissionFlow.part.once", h.once), part("stats.permissionFlow.part.always", h.always), part("stats.permissionFlow.part.denied", h.denied), part("stats.permissionFlow.part.answered", h.answered),
      part("stats.permissionFlow.part.advance", h.advance), part("stats.permissionFlow.part.laterAllowed", f.later.allowed), part("stats.permissionFlow.part.laterDenied", f.later.denied),
      part("stats.permissionFlow.part.closed", f.unrecorded.closed), part("stats.permissionFlow.part.open", f.unrecorded.open),
    ]) }) : null,
  ].filter(Boolean).join(". ");
}
