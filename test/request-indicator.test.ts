import assert from "node:assert/strict";
import test from "node:test";
import { indicatorStatus } from "../client/request-indicator.ts";

const rows = (...statuses: string[]) => statuses.map((status) => ({ status }));

test("no rows, or only filed rows, is idle with count 0", () => {
  assert.deepEqual(indicatorStatus([]), { kind: "idle", count: 0 });
  assert.deepEqual(indicatorStatus(rows("filed", "filed")), { kind: "idle", count: 0 });
});

test("each single status reports itself with its count", () => {
  assert.deepEqual(indicatorStatus(rows("drafting", "drafting")), { kind: "drafting", count: 2 });
  assert.deepEqual(indicatorStatus(rows("filing")), { kind: "filing", count: 1 });
  assert.deepEqual(indicatorStatus(rows("preview", "preview", "preview")), { kind: "preview", count: 3 });
  assert.deepEqual(indicatorStatus(rows("failed")), { kind: "failed", count: 1 });
});

test("priority is failed > preview > filing > drafting, and the count is that status only", () => {
  assert.deepEqual(indicatorStatus(rows("preview", "failed", "preview", "drafting")), { kind: "failed", count: 1 });
  assert.deepEqual(indicatorStatus(rows("drafting", "preview", "drafting", "drafting", "preview")), { kind: "preview", count: 2 });
  assert.deepEqual(indicatorStatus(rows("drafting", "filing", "filing", "filed")), { kind: "filing", count: 2 });
  assert.deepEqual(indicatorStatus(rows("drafting", "filed")), { kind: "drafting", count: 1 });
});
