import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquire, activeLock, activeLocks, releaseLock, STALE_MS, takeLock } from "../workflow/lib/mergelock.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "apm-mergelock-"));

test("merge lock: one landing at a time per base; the same PR refreshes its own lock", () => {
  const dir = tmp();
  assert.equal(takeLock(dir, { pr: 5, now: 1000 }).ok, true);
  const other = takeLock(dir, { pr: 6, now: 2000 });
  assert.equal(other.ok, false);
  assert.equal(other.other.pr, 5);
  assert.equal(takeLock(dir, { pr: 5, now: 3000 }).lock.since, new Date(1000).toISOString());
  assert.match(releaseLock(dir, 6), /belongs to PR #5/);
  assert.equal(releaseLock(dir, 5), null);
  assert.equal(activeLock(dir), null);
});

test("merge lock: landers on different bases do not wait for each other", () => {
  const dir = tmp();
  assert.equal(takeLock(dir, { pr: 5, base: "main" }).ok, true);
  assert.equal(takeLock(dir, { pr: 6, base: "release-1" }).ok, true);
  assert.equal(takeLock(dir, { pr: 7, base: "release-1" }).ok, false);
  assert.deepEqual(activeLocks(dir).map((l) => [l.base, l.pr]).sort(), [["main", 5], ["release-1", 6]]);
  assert.equal(releaseLock(dir, 6, "release-1"), null);
  assert.equal(activeLock(dir, Date.now(), "main").pr, 5);
  assert.equal(activeLock(dir, Date.now(), "release-1"), null);
});

test("merge lock: a stale lock is ignored and can be taken", () => {
  const dir = tmp();
  takeLock(dir, { pr: 5, now: 0 });
  assert.equal(activeLock(dir, STALE_MS + 1), null);
  assert.equal(takeLock(dir, { pr: 6, now: STALE_MS + 1 }).ok, true);
});

test("merge lock: acquire waits only for another lander's turn, never for other runs", async () => {
  const dir = tmp();
  takeLock(dir, { pr: 1 });
  const waits = [];
  const first = await acquire(dir, { pr: 2, timeoutMs: 30, intervalMs: 5, log: (l) => waits.push(l) });
  assert.equal(first.ok, false);
  assert.equal(first.other.pr, 1);
  assert.match(waits[0], /waiting for the merge lock: PR #1 is landing on main/);
  releaseLock(dir, 1);
  // Running agents (an implementer waiting for CI) never hold a landing (05 5.4, acceptance A10).
  fs.writeFileSync(path.join(dir, "agents.md"), "#7 implementer running -> report · since T · id:a\n");
  const r = await acquire(dir, { pr: 2, timeoutMs: 30, intervalMs: 5 });
  assert.equal(r.ok, true);
  assert.equal(r.lock.fleet, undefined);
});
