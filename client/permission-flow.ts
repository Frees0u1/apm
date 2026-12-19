// The pure half of the Stats view's permission flow chart (docs/design.md 8.3): turns `permissions.flow` of
// `apm-flow stats --json` into the nodes and ribbons of a Sankey diagram. No React, so tests load it directly.
import type { PermissionFlow } from "../shared/stats.ts";

export type FlowTone = "allow" | "deny" | "ask" | "neutral";
export type FlowNode = { id: string; label: string; col: number; value: number; tone: FlowTone; x: number; y: number; h: number };
export type FlowLink = { from: string; to: string; value: number; tone: FlowTone; y0: number; t0: number; y1: number; t1: number };
export type FlowLayout = { nodes: FlowNode[]; links: FlowLink[]; height: number };
// cols: where each column sits, as a share of the width left of the last column's node (evenly spaced by default).
export type FlowSize = { width: number; plot: number; nodeW: number; gap: number; minH: number; cols?: [number, number, number, number] };

type Def = { id: string; label: string; col: number; tone: FlowTone };
// Top to bottom within a column, grouped by category so few ribbons cross: the rule stage is Whitelist, Escalated, Blacklist;
// the end nodes are the allow group, then Denied, then the other nodes. A node with no request is dropped, with the ribbons that touch it.
const DEFS: Def[] = [
  { id: "requests", label: "Requests", col: 0, tone: "neutral" },
  { id: "whitelist", label: "Whitelist", col: 1, tone: "allow" },
  { id: "escalated", label: "Escalated", col: 1, tone: "ask" },
  { id: "blacklist", label: "Blacklist", col: 1, tone: "deny" },
  { id: "autopilot", label: "Autopilot", col: 2, tone: "allow" },
  { id: "later", label: "Later rule", col: 2, tone: "neutral" },
  { id: "human", label: "Human", col: 2, tone: "ask" },
  { id: "unrecorded", label: "No decision", col: 2, tone: "neutral" },
  { id: "allowed", label: "Allowed", col: 3, tone: "allow" },
  { id: "once", label: "Allowed once", col: 3, tone: "allow" },
  { id: "always", label: "Always allowed", col: 3, tone: "allow" },
  { id: "advance", label: "Allowed in advance", col: 3, tone: "allow" },
  { id: "denied", label: "Denied", col: 3, tone: "deny" },
  { id: "answered", label: "Answered", col: 3, tone: "neutral" },
  { id: "closed", label: "Closed in Paseo", col: 3, tone: "neutral" },
  { id: "open", label: "Open or ended", col: 3, tone: "neutral" },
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
export function flowSummary(f: PermissionFlow): string {
  const h = f.human;
  const part = (label: string, n: number) => (n ? `${label} ${n}` : null);
  const join = (xs: (string | null)[]) => xs.filter(Boolean).join(", ");
  return [
    `Permission requests ${f.requests}`,
    `Whitelist ${f.whitelist}, blacklist ${f.blacklist}, escalated ${f.escalated}`,
    f.escalated ? `Escalated: ${join([
      part("autopilot allowed", f.autopilot), part("you allowed once", h.once), part("you always allowed", h.always), part("you denied", h.denied), part("you answered", h.answered),
      part("allowed in advance", h.advance), part("later rule allowed", f.later.allowed), part("later rule denied", f.later.denied),
      part("closed in Paseo", f.unrecorded.closed), part("open or ended", f.unrecorded.open),
    ])}` : null,
  ].filter(Boolean).join(". ");
}
