// The board's Ready and Backlog columns in dispatch order: the engine's record first, then queue order.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { dispatchOrderOf } from "../server/agents.ts";
import { orderQueueColumn, orderQueueColumns } from "../server/logic.ts";

const catalog = [
  { name: "Priority:P0", group: "priority" },
  { name: "Priority:P1", group: "priority" },
  { name: "Priority:P2", group: "priority" },
];
const it = (number: number, ...labels: string[]) => ({ number, labels: labels.map((name) => ({ name })) });
const nums = (xs: { number: number }[]) => xs.map((x) => x.number);
const stateOf = (i: { labels: { name: string }[] }) => ["Ready", "Backlog", "Working"].find((s) => i.labels.some((l) => l.name === s)) ?? null;

test("orderQueueColumn: listed issues first in record order, the others in queue order", () => {
  const col = [it(1, "Priority:P0"), it(2, "Priority:P2"), it(3, "Priority:P1"), it(4, "Priority:P1")];
  assert.deepEqual(nums(orderQueueColumn(col, [3, 2], catalog)), [3, 2, 1, 4]);
});

test("orderQueueColumn: a listed number that is not in the column is ignored; every card stays", () => {
  const col = [it(1, "Priority:P1"), it(2, "Priority:P0")];
  assert.deepEqual(nums(orderQueueColumn(col, [99, 1], catalog)), [1, 2]);
});

test("orderQueueColumn: no record gives queue order (priority, then lowest number, no priority last)", () => {
  const col = [it(5), it(4, "Priority:P2"), it(3, "Priority:P0"), it(2, "Priority:P2"), it(1)];
  assert.deepEqual(nums(orderQueueColumn(col, null, catalog)), [3, 2, 4, 1, 5]);
});

test("orderQueueColumns: Ready and Backlog are ordered in their own slots, other columns keep their positions", () => {
  const items = [
    it(1, "Working"), it(2, "Ready", "Priority:P2"), it(3, "Backlog", "Priority:P2"), it(4, "Working"),
    it(5, "Ready", "Priority:P0"), it(6, "Backlog", "Priority:P0"), it(7, "Ready", "Priority:P1"),
  ];
  const withRecord = orderQueueColumns(items, stateOf, { ready: [7], backlog: [] }, catalog);
  assert.deepEqual(nums(withRecord), [1, 7, 6, 4, 5, 3, 2]);
  const without = orderQueueColumns(items, stateOf, null, catalog);
  assert.deepEqual(nums(without), [1, 5, 6, 4, 7, 3, 2]);
});

const writeRecord = (dir: string, record: unknown) => {
  fs.mkdirSync(path.join(dir, "acme-widgets"));
  fs.writeFileSync(path.join(dir, "acme-widgets", "dispatch-order.json"), typeof record === "string" ? record : JSON.stringify(record));
};
const base = (t: test.TestContext) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-order-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const NOW = Date.parse("2026-12-20T10:00:00Z");

test("dispatchOrderOf: a fresh record is read", (t) => {
  const dir = base(t);
  writeRecord(dir, { v: 1, at: "2026-12-20T09:55:00Z", ready: [3, 1], backlog: [9] });
  assert.deepEqual(dispatchOrderOf("acme/widgets", dir, NOW), { at: "2026-12-20T09:55:00Z", ready: [3, 1], backlog: [9] });
});

test("dispatchOrderOf: a missing, unreadable, wrong-version, malformed or stale record gives null", (t) => {
  const missing = base(t);
  assert.equal(dispatchOrderOf("acme/widgets", missing, NOW), null);
  const cases: unknown[] = [
    "{ not json",
    { v: 2, at: "2026-12-20T09:55:00Z", ready: [], backlog: [] },
    { v: 1, at: "2026-12-20T09:55:00Z", ready: ["x"], backlog: [] },
    { v: 1, at: "2026-12-20T09:55:00Z", ready: [1] },
    { v: 1, at: "2026-12-20T09:40:00Z", ready: [1], backlog: [] },
  ];
  for (const record of cases) {
    const dir = base(t);
    writeRecord(dir, record);
    assert.equal(dispatchOrderOf("acme/widgets", dir, NOW), null, JSON.stringify(record));
  }
});
