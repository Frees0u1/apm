import assert from "node:assert/strict";
import { test } from "node:test";
import { arrivals, beltTop, capacity, eventAt, lineGeometry, placeCrates, route, slotAt, stationOrder, trackStops, type Crate, type LineData } from "../client/agents-line.ts";
import type { AgentStatus, CardAgent } from "../shared/agents.ts";

const agent = (id: string, status: AgentStatus = "running"): CardAgent =>
  ({ id, name: id, role: "implementer", provider: "claude", model: null, status, since: null, open: "self" });
const crate = (issue: number, station: Crate["station"], since: number, agents: CardAgent[] = [], over: Partial<Crate> = {}): Crate =>
  ({ issue, title: `t${issue}`, prs: [], station, agents, since, ...over });
const line = (crates: Crate[]): LineData => ({ crates, stations: [], engine: { word: "Running", tone: "ok", facts: [], running: true }, shipped: 0, repo: [] });

test("on a phone the line zig-zags: one bay per station, each running the other way, the bin at the end of merge", () => {
  const g = lineGeometry(true, 390);
  assert.deepEqual(g.bays.map((b) => [b.station, b.y, b.dir]), [["plan", 0, 1], ["implement", 122, -1], ["verify", 244, 1], ["review", 366, -1], ["merge", 488, 1]]);
  assert.equal(g.height, 596);
  assert.deepEqual(g.bin, { x: 314, y: 512, w: 64, h: 84 });
  assert.deepEqual([capacity(g, g.bays[0]), capacity(g, g.bays[4])], [5, 4]);
});

test("wide is one straight line left to right, three crates a bay", () => {
  const g = lineGeometry(false, 1248);
  assert.deepEqual(g.bays.map((b) => [b.y, b.dir]), Array.from({ length: 5 }, () => [0, 1]));
  assert.equal(g.bays[4].x + g.bays[4].w, g.bin.x);
  assert.equal(capacity(g, g.bays[0]), 3);
});

test("slot 0 is at a bay's exit end, on the belt", () => {
  const g = lineGeometry(true, 390);
  assert.equal(beltTop(g, g.bays[0]), 96);
  assert.deepEqual([slotAt(g, g.bays[0], 0), slotAt(g, g.bays[0], 1)], [{ x: 314, y: 64 }, { x: 252, y: 64 }]);
  assert.deepEqual(slotAt(g, g.bays[1], 0), { x: 20, y: 186 }); // implement runs right to left
});

test("needs you first, then crates with a robot, then the queue; the longest waiting first within each", () => {
  const order = stationOrder([
    crate(1, "plan", 10), crate(2, "plan", 50, [agent("a")]), crate(3, "plan", 90, [agent("b", "attention")]),
    crate(4, "plan", 70, [], { waitsOnYou: true }), crate(5, "plan", 5),
  ]).map((c) => c.issue);
  assert.deepEqual(order, [4, 3, 2, 5, 1]);
});

test("a full bay piles the rest at its entry end, hidden there with their count; a pile never hides a robot", () => {
  const g = lineGeometry(true, 390);
  const quiet = Array.from({ length: 6 }, (_, n) => crate(10 + n, "plan", n));
  const { places, piles } = placeCrates(g, [...quiet, crate(99, "plan", 100, [agent("a")])]);
  assert.deepEqual(places.get(99), { ...slotAt(g, g.bays[0], 0), shown: true });
  assert.deepEqual([10, 11, 12].map((n) => places.get(n)?.shown), [true, true, true]);
  assert.deepEqual([13, 14, 15].map((n) => places.get(n)), [13, 14, 15].map(() => ({ ...slotAt(g, g.bays[0], 4), shown: false })));
  assert.deepEqual(piles, [{ station: "plan", ...slotAt(g, g.bays[0], 4), count: 3 }]);
});

test("a shipped crate goes into the bin, on the merge belt's row, and is hidden there", () => {
  const g = lineGeometry(true, 390);
  const { places } = placeCrates(g, [crate(1, "shipped", 0)]);
  assert.deepEqual(places.get(1), { x: 318, y: slotAt(g, g.bays[4], 0).y, shown: false });
});

test("a crate rides to the exit end, drops through the chute and slides to its slot; sent back it rises at the bay it returns to", () => {
  const g = lineGeometry(true, 390);
  // Plan slot 1 to implement slot 2: the turn is plan's exit end (right).
  assert.deepEqual(route(g, { station: "plan", x: 252, y: 64 }, { station: "implement", x: 144, y: 186 }), [{ x: 314, y: 64 }, { x: 314, y: 186 }, { x: 144, y: 186 }]);
  // Verify back to implement: the turn is implement's exit end (left), above verify's entry end.
  assert.deepEqual(route(g, { station: "verify", x: 314, y: 308 }, { station: "implement", x: 20, y: 186 }), [{ x: 20, y: 308 }, { x: 20, y: 186 }]);
  // Same row, or a new crate dropping onto its own bay: straight there.
  assert.deepEqual(route(g, { station: "merge", x: 314, y: 552 }, { station: "shipped", x: 318, y: 552 }), [{ x: 318, y: 552 }]);
  assert.deepEqual(route(g, { station: "plan", x: 314, y: 40 }, { station: "plan", x: 314, y: 64 }), [{ x: 314, y: 64 }]);
});

test("crates and robots are new only against an earlier frame, never on the first", () => {
  const before = line([crate(1, "plan", 0, [agent("a")])]);
  assert.deepEqual(arrivals(null, before), { crates: new Set(), robots: new Set() });
  const after = line([crate(1, "implement", 0, [agent("a"), agent("b")]), crate(2, "plan", 5)]);
  assert.deepEqual(arrivals(before, after), { crates: new Set([2]), robots: new Set(["1/b"]) });
});

test("the event at a time is the last one at or before it", () => {
  const events = [10, 20, 30].map((at) => ({ at, clock: "", what: "" }));
  assert.deepEqual([eventAt(events, 5), eventAt(events, 10), eventAt(events, 25), eventAt(events, 99)], [-1, 0, 1, 2]);
});

test("the scrubber caps a long quiet gap and marks it broken; now sits at the right end", () => {
  const events = [0, 10, 1000].map((at) => ({ at, clock: "", what: "" }));
  const { x, broken } = trackStops(events, 1010, 20);
  // Spans: 10, 20 (capped from 990), 10: total 40.
  assert.deepEqual(x, [0, 0.25, 0.75]);
  assert.deepEqual(broken, [false, true, false]);
  assert.deepEqual(trackStops([], 5, 20), { x: [], broken: [] });
});
