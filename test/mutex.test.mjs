import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withMutex } from "../workflow/lib/mutex.mjs";

const NAME = "lock";
const STALE = 30_000;
const NOW = 1_000_000_000;
const dir = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-mutex-")));
const lockFile = (d) => path.join(d, NAME);

test("mutex: runs fn, returns its value and removes its lock", () => {
  const d = dir();
  assert.equal(withMutex(d, NOW, () => (fs.existsSync(lockFile(d)) ? "held" : "free"), NAME), "held");
  assert.equal(fs.existsSync(lockFile(d)), false);
});

test("mutex: a fresh lock of another holder is busy and fn does not run", () => {
  const d = dir();
  fs.writeFileSync(lockFile(d), `${NOW - 1000} 1 aaaa`);
  let ran = false;
  assert.deepEqual(withMutex(d, NOW, () => (ran = true), NAME), { ok: false, busy: true });
  assert.equal(ran, false);
  assert.equal(fs.readFileSync(lockFile(d), "utf8"), `${NOW - 1000} 1 aaaa`, "the other holder's lock is untouched");
});

test("mutex: a lock older than the stale time is taken over and removed afterwards", () => {
  const d = dir();
  fs.writeFileSync(lockFile(d), `${NOW - STALE} 1 aaaa`);
  assert.equal(withMutex(d, NOW, () => "ran", NAME), "ran");
  assert.equal(fs.existsSync(lockFile(d)), false);
});

test("mutex: a lock created but not written is busy by its mtime, and taken over once the mtime is old", () => {
  const d = dir();
  fs.writeFileSync(lockFile(d), "");
  const at = (ms) => fs.utimesSync(lockFile(d), ms / 1000, ms / 1000);
  at(NOW - 1000);
  assert.deepEqual(withMutex(d, NOW, () => "ran", NAME), { ok: false, busy: true });
  at(NOW - STALE);
  assert.equal(withMutex(d, NOW, () => "ran", NAME), "ran");
  assert.equal(fs.existsSync(lockFile(d)), false);
});

test("mutex: a holder removes only its own lock", () => {
  const d = dir();
  const other = `${NOW} 2 bbbb`;
  assert.equal(
    withMutex(d, NOW, () => {
      fs.writeFileSync(lockFile(d), other);
      return "ran";
    }, NAME),
    "ran",
  );
  assert.equal(fs.readFileSync(lockFile(d), "utf8"), other);
});

test("mutex: a lock that can be neither created nor read is busy, not a crash", () => {
  const d = dir();
  // A directory in place of the file makes the exclusive create and the read both fail.
  fs.mkdirSync(lockFile(d));
  assert.deepEqual(withMutex(d, NOW, () => "ran", NAME), { ok: false, busy: true });
});

test("mutex: the lock is removed when fn throws", () => {
  const d = dir();
  assert.throws(() => withMutex(d, NOW, () => { throw new Error("boom"); }, NAME), /boom/);
  assert.equal(fs.existsSync(lockFile(d)), false);
});
