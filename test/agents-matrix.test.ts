import assert from "node:assert/strict";
import { test } from "node:test";
import { cellShown, eventAt, freshIds, matrixRows, MATRIX_ROLES, orderGroups, splitQuiet, trackStops, type MatrixCell, type MatrixGroup } from "../client/agents-matrix.ts";
import type { AgentRole, AgentStatus, CardAgent } from "../shared/agents.ts";

const agent = (id: string, status: AgentStatus = "idle", role: AgentRole = "implementer"): CardAgent =>
  ({ id, name: id, role, provider: "claude", model: null, status, since: null, open: "self" });
const group = (issue: number, activity: number, over: Partial<MatrixGroup> = {}): MatrixGroup =>
  ({ issue, title: `t${issue}`, parent: null, columns: [{ key: `i${issue}`, kind: "issue", number: issue }], activity, attention: false, ...over });
const cell = (column: string, agents: CardAgent[], role: AgentRole = "implementer"): MatrixCell => ({ role, column, agents });

test("the four item roles always get a row; setup only while it has a repository agent", () => {
  assert.deepEqual(matrixRows([]), [...MATRIX_ROLES]);
  assert.deepEqual(matrixRows([{ role: "setup", word: "Idle", slots: null, tone: "muted" }]), [...MATRIX_ROLES]);
  assert.deepEqual(matrixRows([{ role: "setup", word: "Running", slots: null, tone: "ok", agents: [agent("s", "running", "setup")] }]), [...MATRIX_ROLES, "setup"]);
});

test("items needing input lead, then the newest; a split issue's children stay together at the busiest child's place", () => {
  const parent = { number: 9, title: "p" };
  const order = orderGroups([
    group(1, 100), group(2, 300), group(3, 50, { attention: true }),
    group(4, 10, { parent }), group(5, 400, { parent }), group(6, 200),
  ]).map((g) => g.issue);
  assert.deepEqual(order, [3, 5, 4, 2, 6, 1]);
});

test("a cell shows up to two agents, needs input first; from three, the first and +N", () => {
  assert.deepEqual(cellShown([agent("a"), agent("b", "attention")]).shown.map((a) => a.id), ["b", "a"]);
  const many = cellShown([agent("a"), agent("b", "running"), agent("c", "attention")]);
  assert.deepEqual([many.shown.map((a) => a.id), many.more], [["c"], 2]);
});

test("items with no agent in any role fold away; the rest keep their order", () => {
  const groups = [group(1, 3), group(2, 2, { columns: [{ key: "i2", kind: "issue", number: 2 }, { key: "p7", kind: "pr", number: 7 }] }), group(3, 1)];
  const { busy, quiet } = splitQuiet(groups, [cell("p7", [agent("a")]), cell("i3", [])]);
  assert.deepEqual([busy.map((g) => g.issue), quiet.map((g) => g.issue)], [[2], [1, 3]]);
});

test("replay: the frame at t is the last event at or before t", () => {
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

test("an avatar enters only when it is new in its column, never on the first frame", () => {
  const before = [cell("i1", [agent("a")])];
  assert.deepEqual([...freshIds(null, before)], []);
  assert.deepEqual([...freshIds(before, [cell("i1", [agent("a"), agent("b")]), cell("p2", [agent("a")])])].sort(), ["a", "b"]);
  assert.deepEqual([...freshIds(before, before)], []);
});
