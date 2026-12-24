// scripts/test-tmp.mjs: the owned run folder and the sweep of the folders of dead runs. Every base here is a folder inside the
// run's own temporary folder, never the host's system temporary folder.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { compileCacheDir, GRACE_MS, makeRunDir, OWNER, OWNERLESS_GRACE_MS, recordRunChild, REPO_PATTERN, SYSTEM_PATTERN, sweepRunDirs } from "../scripts/test-tmp.mjs";

const NOW = 1_700_000_000_000;
const base = () => fs.mkdtempSync(path.join(os.tmpdir(), "sweep-base-"));
const bases = (dir) => [{ dir, pattern: SYSTEM_PATTERN }];
// A run folder as makeRunDir leaves it, with an owner record of our own making.
function folder(b, name, owner) {
  const dir = path.join(b, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "file"), "x");
  if (owner) fs.writeFileSync(path.join(dir, OWNER), JSON.stringify(owner));
  return dir;
}
const aged = (dir, ms) => fs.utimesSync(dir, new Date(NOW - ms), new Date(NOW - ms));
const alive = (...pids) => (pid) => pids.includes(pid);
const sweep = (b, live = alive(), extra = {}) => sweepRunDirs({ bases: bases(b), alive: live, now: NOW, ...extra });

test("makeRunDir: makes an apm-test-XXXXXX folder with a whole owner record; recordRunChild adds the command", () => {
  const b = base();
  const dir = makeRunDir(b, "apm-test-", { pid: 11, now: () => NOW });
  assert.match(path.basename(dir), SYSTEM_PATTERN);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, OWNER), "utf8")), { pid: 11, child: null, startedAt: NOW });
  assert.deepEqual(fs.readdirSync(dir), [OWNER], "no temporary file is left");
  recordRunChild(dir, 22);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, OWNER), "utf8")), { pid: 11, child: 22, startedAt: NOW });
  assert.match(path.basename(makeRunDir(b, "test-")), REPO_PATTERN);
});

test("sweepRunDirs: removes a folder whose owner (pid and command) is dead and older than the grace time", () => {
  const b = base();
  const dead = folder(b, "apm-test-aaaaaa", { pid: 1, child: 2, startedAt: NOW - GRACE_MS - 1 });
  const noChild = folder(b, "apm-test-bbbbbb", { pid: 1, child: null, startedAt: NOW - GRACE_MS - 1 });
  assert.deepEqual(sweep(b).sort(), [dead, noChild]);
  assert.deepEqual(fs.readdirSync(b), []);
});

test("sweepRunDirs: keeps the folder of a live owner (pid or command) and a dead owner inside the grace time", () => {
  const b = base();
  const old = NOW - 10 * GRACE_MS;
  folder(b, "apm-test-pidlv1", { pid: 1, child: 2, startedAt: old });
  folder(b, "apm-test-chldl2", { pid: 3, child: 4, startedAt: old });
  folder(b, "apm-test-recent", { pid: 5, child: 6, startedAt: NOW - GRACE_MS + 1000 });
  assert.deepEqual(sweep(b, alive(1, 4)), []);
  assert.equal(fs.readdirSync(b).length, 3);
});

test("sweepRunDirs: touches only exact names, real folders and, with no owner record, folders older than 24 h", () => {
  const b = base();
  const old = { pid: 1, child: 2, startedAt: NOW - 10 * GRACE_MS };
  const kept = [
    folder(b, `apm-test-slots-${process.getuid()}`, old), // the slot folder: same prefix, longer name
    folder(b, "apm-test-abcde", old),
    folder(b, "apm-test-abcdefg", old),
    folder(b, "apm-test-ab_de!", old),
    folder(b, "apm-slot-abcdef", old),
    folder(b, "test-abcdef", old), // the repository pattern, not this base's
  ];
  const outside = folder(b, "outside", { pid: 1, child: 2, startedAt: 0 });
  fs.symlinkSync(outside, path.join(b, "apm-test-linked"));
  fs.writeFileSync(path.join(b, "apm-test-afile1"), "x");
  const young = folder(b, "apm-test-young1", null);
  aged(young, OWNERLESS_GRACE_MS - 1000);
  const ownerless = folder(b, "apm-test-ownerl", null);
  aged(ownerless, OWNERLESS_GRACE_MS + 1000);
  const broken = folder(b, "apm-test-broken", null);
  fs.writeFileSync(path.join(broken, OWNER), "{not json");
  aged(broken, OWNERLESS_GRACE_MS + 1000);
  assert.deepEqual(sweep(b).sort(), [broken, ownerless]);
  for (const dir of [...kept, young, outside]) assert.ok(fs.existsSync(dir), dir);
  assert.ok(fs.existsSync(path.join(b, "apm-test-linked")) && fs.existsSync(path.join(b, "apm-test-afile1")));
  assert.ok(fs.existsSync(path.join(outside, "file")), "a link is never followed");
});

test("sweepRunDirs: the repository base uses the test-XXXXXX pattern; an unreadable base is skipped", () => {
  const b = base();
  const owner = { pid: 1, child: null, startedAt: 0 };
  const dead = folder(b, "test-abcdef", owner);
  const other = folder(b, "apm-test-abcdef", owner);
  const missing = path.join(b, "no-such-folder");
  const removed = sweepRunDirs({ bases: [{ dir: missing, pattern: REPO_PATTERN }, { dir: b, pattern: REPO_PATTERN }], alive: alive(), now: NOW });
  assert.deepEqual(removed, [dead]);
  assert.ok(fs.existsSync(other));
});

test("sweepRunDirs: a folder of another user stays", () => {
  const b = base();
  const dir = folder(b, "apm-test-others", { pid: 1, child: null, startedAt: 0 });
  assert.deepEqual(sweep(b, alive(), { uid: process.getuid() + 1 }), []);
  assert.ok(fs.existsSync(dir));
});

test("compileCacheDir: makes apm-test-compile-cache-<uid> with mode 0700, and the sweep never removes it", () => {
  const b = base();
  const uid = process.getuid?.();
  const dir = compileCacheDir({ base: b, uid });
  assert.equal(dir, path.join(b, `apm-test-compile-cache-${uid ?? os.userInfo().username}`));
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(compileCacheDir({ base: b, uid }), dir, "a second call uses the same folder");
  assert.ok(!SYSTEM_PATTERN.test(path.basename(dir)) && !REPO_PATTERN.test(path.basename(dir)));
  fs.writeFileSync(path.join(dir, "entry"), "x");
  aged(dir, 365 * 24 * 60 * 60 * 1000);
  assert.deepEqual(sweep(b), []);
  assert.ok(fs.existsSync(path.join(dir, "entry")));
});

test("compileCacheDir: null for a link, for a folder of another user and for a base that cannot be used", () => {
  const uid = process.getuid?.();
  const b = base();
  const target = path.join(b, "elsewhere");
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(b, `apm-test-compile-cache-${uid ?? os.userInfo().username}`));
  assert.equal(compileCacheDir({ base: b, uid }), null);
  assert.deepEqual(fs.readdirSync(target), []);
  if (uid !== undefined) {
    const other = base();
    assert.equal(compileCacheDir({ base: other, uid: uid + 1 }), null, "the folder belongs to this user, the caller is another");
  }
  const file = path.join(base(), "file");
  fs.writeFileSync(file, "x");
  assert.equal(compileCacheDir({ base: file, uid }), null);
});
