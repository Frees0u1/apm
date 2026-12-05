import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquire, activeLock, busyAgents, fleetHold, releaseLock, STALE_MS, takeLock } from "../workflow/lib/mergelock.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "apm-mergelock-"));

test("merge lock: one landing at a time; the same PR refreshes and may add the fleet hold, never drop it", () => {
  const dir = tmp();
  assert.equal(takeLock(dir, { pr: 5, now: 1000 }).ok, true);
  const other = takeLock(dir, { pr: 6, now: 2000 });
  assert.equal(other.ok, false);
  assert.equal(other.other.pr, 5);
  assert.equal(fleetHold(dir, 2000), null);
  assert.equal(takeLock(dir, { pr: 5, fleet: true, now: 3000 }).lock.fleet, true);
  assert.equal(takeLock(dir, { pr: 5, now: 4000 }).lock.fleet, true);
  assert.equal(fleetHold(dir, 4000).pr, 5);
  assert.match(releaseLock(dir, 6), /belongs to PR #5/);
  assert.equal(releaseLock(dir, 5), null);
  assert.equal(activeLock(dir), null);
});

test("merge lock: a stale lock is ignored and can be taken", () => {
  const dir = tmp();
  takeLock(dir, { pr: 5, fleet: true, now: 0 });
  assert.equal(activeLock(dir, STALE_MS + 1), null);
  assert.equal(fleetHold(dir, STALE_MS + 1), null);
  assert.equal(takeLock(dir, { pr: 6, now: STALE_MS + 1 }).ok, true);
});

test("merge lock: busy agents are running lines except the lander's own and ended spawned workers", () => {
  const text = [
    "#7 implementer running -> report · since T · id:a · provider:claude",
    "#8 implementer running -> report · since T · id:b · provider:claude · pid:11",
    "#9 implementer running -> report · since T · id:c · provider:claude · pid:12",
    "#4 lander running -> report · since T · id:d",
    "PR #30 lander running -> report · since T · id:e",
    "#10 verifier pass -> land · since T · id:f",
  ].join("\n");
  assert.deepEqual(busyAgents(text, { pr: 30, issue: 4 }, (pid) => pid === 12), ["#7 implementer running -> report", "#9 implementer running -> report"]);
});

test("merge lock: acquire waits for another lander's turn, then with --fleet for the agents", async () => {
  const dir = tmp();
  takeLock(dir, { pr: 1 });
  const waits = [];
  const first = await acquire(dir, { pr: 2, timeoutMs: 30, intervalMs: 5, log: (l) => waits.push(l) });
  assert.equal(first.ok, false);
  assert.equal(first.other.pr, 1);
  assert.match(waits[0], /waiting for the merge lock: PR #1 is landing/);
  releaseLock(dir, 1);
  fs.writeFileSync(path.join(dir, "agents.md"), "#7 implementer running -> report · since T · id:a\n");
  const busy = await acquire(dir, { pr: 2, fleet: true, timeoutMs: 30, intervalMs: 5 });
  assert.deepEqual(busy.busy, ["#7 implementer running -> report"]);
  // The lock stays for the lander to release; the fleet hold is dropped so the fleet resumes.
  assert.equal(activeLock(dir).pr, 2);
  assert.equal(fleetHold(dir), null);
  fs.writeFileSync(path.join(dir, "agents.md"), "#7 implementer awaiting-approval -> verify · since T · id:a\n");
  const quiet = await acquire(dir, { pr: 2, fleet: true, timeoutMs: 30, intervalMs: 5 });
  assert.equal(quiet.ok, true);
  assert.equal(fleetHold(dir).pr, 2);
});

test("spawn starts nothing while the fleet is held", async () => {
  const { spawnWorker } = await import("../workflow/lib/spawn.mjs");
  const err = await spawnWorker({ root: process.cwd() }, {}, { id: "ov", issue: 5, phase: "implement" }, {
    currentClaim: () => ({ id: "ov" }),
    fleetHold: () => ({ pr: 77, host: "h", since: "T", fleet: true }),
  }).catch((e) => e);
  assert.equal(err.code, "HELD");
  assert.match(err.message, /PR #77 is landing an upgrade \(the fleet is held\)/);
});
