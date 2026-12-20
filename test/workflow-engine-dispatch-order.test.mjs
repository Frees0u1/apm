// dispatchOrder (queue.mjs): the order the engine takes new Ready and Backlog work, recorded for the board each tick.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import { dispatchOrder } from "../workflow/lib/engine/queue.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { planItem } from "./plan-helper.mjs";
import { attachStore, config, setup } from "./engine-tick-helper.mjs";

const item = (number, labels, { body = "", plan = true } = {}) => ({
  number, title: `Issue ${number}`, body, labels: labels.map((name) => ({ name })),
  type: { name: "Bug" }, user: { login: "alice", type: "User" }, items: plan ? [planItem()] : [], complete: true,
});
const scene = (t, issues, { backlog = true } = {}) => {
  const s = setup(t, { issues });
  s.engine.config = { ...config, dispatch: { ...config.dispatch, capacity: { implementer: 1 }, backlog: { ...config.dispatch.backlog, enabled: backlog } } };
  s.store = attachStore(t, s.engine);
  s.engine.gh = { setState: () => {}, comment: () => {}, labeler: () => null };
  return s;
};
const snapOf = (s) => ({ ...s.snapshot, at: new Date(s.engine.now()).toISOString() });

test("dispatchOrder ready: queue order without held, deferred, plan-less, bound and waiting issues", (t) => {
  const s = scene(t, [
    item(1, ["Ready", "Priority:P2"]),
    item(2, ["Ready", "Priority:P0"]),
    item(3, ["Ready", "Priority:P1"]), // held
    item(4, ["Ready", "Priority:P1"]), // deferred
    item(5, ["Ready", "Priority:P1"], { plan: false }), // no plan: waits for its planner
    item(6, ["Ready", "Priority:P1"]), // bound
    item(7, ["Ready", "Priority:P1"], { body: "Depends on #1" }), // open dependency
    item(8, ["Ready", "Priority:P1"]),
  ]);
  s.store.addRuntime({ kind: "hold", issue: 3, by: "alice", reason: "wait" });
  s.store.addRuntime({ kind: "defer", issue: 4, by: "alice", reason: "later" });
  implementers.bindAgent(s.engine.state, 6, { agent: { kind: "paseo", agentId: "a1" }, provider: "claude", model: "sonnet" }, "create", s.engine.now());
  const order = dispatchOrder(s.engine, snapOf(s));
  assert.deepEqual(order.ready, [2, 8, 1]);
  assert.equal(order.v, 1);
  assert.equal(order.at, snapOf(s).at);
});

test("dispatchOrder backlog: promotion order without held, deferred, largest-size and dependent issues; empty when disabled", (t) => {
  const issues = [
    item(10, ["Backlog", "Priority:P1", "Size:S"]),
    item(11, ["Backlog", "Priority:P0", "Size:L"]), // the largest size: a planner splits it
    item(12, ["Backlog", "Priority:P0", "Size:S"]), // held
    item(13, ["Backlog", "Priority:P2", "Size:S"]),
    item(14, ["Backlog", "Priority:P0", "Size:S"], { body: "Depends on #10" }),
    item(15, ["Backlog", "Priority:P0", "Size:S"]), // deferred
  ];
  const on = scene(t, issues);
  on.store.addRuntime({ kind: "hold", issue: 12, by: "alice", reason: "wait" });
  on.store.addRuntime({ kind: "defer", issue: 15, by: "alice", reason: "later" });
  assert.deepEqual(dispatchOrder(on.engine, snapOf(on)).backlog, [10, 13]);
  const off = scene(t, issues, { backlog: false });
  assert.deepEqual(dispatchOrder(off.engine, snapOf(off)).backlog, []);
});

test("dispatchOrder backlog: an issue from someone else is listed only when it came in trusted (no GitHub call)", (t) => {
  const stranger = { ...item(20, ["Backlog", "Priority:P0", "Size:S"]), user: { login: "mallory", type: "User" } };
  const s = scene(t, [stranger, item(21, ["Backlog", "Priority:P2", "Size:S"])]);
  s.engine.gh = { labeler: () => { throw new Error("no GitHub call"); } };
  assert.deepEqual(dispatchOrder(s.engine, snapOf(s)).backlog, [21]);
});

test("tick: the engine starts the first dispatch-order Ready issue, and promotes the first Backlog issue", async (t) => {
  const s = scene(t, [
    item(1, ["Ready", "Priority:P0"]), // held: refused by admission, not first
    item(2, ["Ready", "Priority:P1"]),
    item(3, ["Ready", "Priority:P2"]),
  ]);
  s.store.addRuntime({ kind: "hold", issue: 1, by: "alice", reason: "wait" });
  const expected = dispatchOrder(s.engine, snapOf(s)).ready[0];
  const res = await tick(s.engine);
  assert.deepEqual(res.started.map((x) => x.job.issue), [expected]);

  const p = scene(t, [item(30, ["Backlog", "Priority:P2", "Size:S"]), item(31, ["Backlog", "Priority:P1", "Size:S"])]);
  p.engine.config = { ...p.engine.config, dispatch: { ...p.engine.config.dispatch, backlog: { ...p.engine.config.dispatch.backlog, maxPerRun: 1 } } };
  const first = dispatchOrder(p.engine, snapOf(p)).backlog[0];
  const promoted = await tick(p.engine);
  assert.deepEqual(promoted.promoted.map((x) => x.issue), [first]);
});

test("tick: each tick with a snapshot writes dispatch-order.json after the Backlog step; a dry run writes none", async (t) => {
  const s = scene(t, [item(2, ["Ready", "Priority:P1"]), item(3, ["Backlog", "Priority:P1", "Size:S"])]);
  const file = path.join(s.dir, "dispatch-order.json");
  await tick({ ...s.engine, dryRun: true });
  assert.equal(fs.existsSync(file), false);
  const res = await tick(s.engine);
  assert.ok(!res.errors?.length, JSON.stringify(res.errors));
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(written.v, 1);
  assert.equal(written.at, snapOf(s).at);
  assert.ok(Array.isArray(written.ready) && Array.isArray(written.backlog));
});
