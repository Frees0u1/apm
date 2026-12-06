import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquire, activeLock, activeLocks, defaultBase, releaseLock, STALE_MS, takeLock } from "../workflow/lib/mergelock.mjs";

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

// Separate processes taking the lock at the same moment (05 5.4): the read-modify-write of merge-lock.json runs under
// a mutex, so a lander never drops another base's lock and two landers on one base never both acquire.
const MOD = new URL("../workflow/lib/mergelock.mjs", import.meta.url).href;
const racer = (dir, pr, base, start) =>
  new Promise((resolve, reject) => {
    const code = `const m = await import(${JSON.stringify(MOD)}); while (Date.now() < ${start}); const r = m.takeLock(${JSON.stringify(dir)}, { pr: ${pr}, base: ${JSON.stringify(base)} }); process.stdout.write(JSON.stringify(r.ok));`;
    execFile(process.execPath, ["--input-type=module", "-e", code], (err, out) => (err ? reject(err) : resolve(JSON.parse(out))));
  });

test("merge lock: concurrent acquires on one base give exactly one lock", async () => {
  const dir = tmp();
  const start = Date.now() + 400;
  const oks = await Promise.all([1, 2, 3, 4].map((pr) => racer(dir, pr, "main", start)));
  assert.equal(oks.filter(Boolean).length, 1);
  assert.equal(activeLocks(dir).length, 1);
  assert.equal(activeLock(dir).pr, [1, 2, 3, 4][oks.indexOf(true)]);
});

test("merge lock: concurrent acquires on different bases keep every base's lock", async () => {
  const dir = tmp();
  const start = Date.now() + 400;
  const bases = ["main", "release-1", "release-2", "release-3", "release-4", "release-5"];
  const oks = await Promise.all(bases.map((b, i) => racer(dir, i + 1, b, start)));
  assert.deepEqual(oks, bases.map(() => true));
  assert.deepEqual(activeLocks(dir).map((l) => l.base).sort(), [...bases].sort());
});

test("merge lock: --base defaults to the clone's default branch (origin/HEAD), else main", () => {
  const dir = tmp();
  const git = (...a) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  assert.equal(defaultBase(dir), "main");
  git("init", "-q", "-b", "trunk");
  git("-c", "user.name=a", "-c", "user.email=a@example.invalid", "commit", "-q", "--allow-empty", "-m", "x");
  git("update-ref", "refs/remotes/origin/trunk", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  assert.equal(defaultBase(dir), "trunk");
});
