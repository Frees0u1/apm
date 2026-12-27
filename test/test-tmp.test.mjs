// scripts/test-tmp.mjs: the owned run folder and the sweep of the folders of dead runs. Every base here is a folder inside the
// run's own temporary folder, never the host's system temporary folder.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  COMPILE_CACHE_MAX_AGE_MS,
  COMPILE_CACHE_PRUNE_INTERVAL_MS,
  compileCacheDir,
  GRACE_MS,
  makeRunDir,
  OWNER,
  OWNERLESS_GRACE_MS,
  PRUNE_LOCK,
  PRUNE_STAMP,
  pruneCompileCache,
  REPO_PATTERN,
  SYSTEM_PATTERN,
  sweepRunDirs,
} from "../scripts/test-tmp.mjs";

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

test("makeRunDir: makes an apm-test-XXXXXX folder with a whole owner record", () => {
  const b = base();
  const dir = makeRunDir(b, "apm-test-", { pid: 11, now: () => NOW });
  assert.match(path.basename(dir), SYSTEM_PATTERN);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, OWNER), "utf8")), { pid: 11, child: null, startedAt: NOW });
  assert.deepEqual(fs.readdirSync(dir), [OWNER], "no temporary file is left");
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

const DAY = COMPILE_CACHE_MAX_AGE_MS;
const HOUR = COMPILE_CACHE_PRUNE_INTERVAL_MS;
// A cache folder with a version folder of entries; `ages` is the age of each entry in ms.
function cacheWith(version, ages) {
  const dir = base();
  const sub = path.join(dir, version);
  fs.mkdirSync(sub);
  ages.forEach((age, i) => {
    const file = path.join(sub, `e${i}`);
    fs.writeFileSync(file, "x");
    fs.utimesSync(file, new Date(NOW - age), new Date(NOW - age));
  });
  return { dir, sub };
}

test("pruneCompileCache: removes entries older than the max age, keeps newer ones, removes an empty version folder", () => {
  const { dir, sub } = cacheWith("v1", [DAY + 1000, 2 * DAY, DAY - 1000, 0]);
  const old = cacheWith("v0", [3 * DAY]);
  fs.renameSync(old.sub, path.join(dir, "v0"));
  const r = pruneCompileCache({ dir, now: NOW });
  assert.deepEqual(r, { ran: true, removed: 3 });
  assert.deepEqual(fs.readdirSync(sub).sort(), ["e2", "e3"]);
  assert.ok(!fs.existsSync(path.join(dir, "v0")), "the version folder that became empty is gone");
  assert.ok(fs.existsSync(path.join(dir, PRUNE_STAMP)));
});

test("pruneCompileCache: runs at most once in each interval, then again after it", () => {
  const { dir, sub } = cacheWith("v1", [2 * DAY, 0]);
  assert.deepEqual(pruneCompileCache({ dir, now: NOW }), { ran: true, removed: 1 });
  const late = path.join(sub, "late");
  fs.writeFileSync(late, "x");
  fs.utimesSync(late, new Date(NOW - 2 * DAY), new Date(NOW - 2 * DAY));
  assert.deepEqual(pruneCompileCache({ dir, now: NOW + HOUR - 1000 }), { ran: false, removed: 0 }, "inside the interval");
  assert.ok(fs.existsSync(late));
  assert.deepEqual(pruneCompileCache({ dir, now: NOW + HOUR + 1000 }), { ran: true, removed: 1 }, "after the interval");
  assert.ok(!fs.existsSync(late));
});

test("pruneCompileCache: a fresh lock of another process stops the prune; a dead lock is removed, and the next call prunes", () => {
  const { dir, sub } = cacheWith("v1", [2 * DAY]);
  const lock = path.join(dir, PRUNE_LOCK);
  fs.writeFileSync(lock, "");
  fs.utimesSync(lock, new Date(NOW - 1000), new Date(NOW - 1000));
  assert.deepEqual(pruneCompileCache({ dir, now: NOW }), { ran: false, removed: 0 });
  assert.equal(fs.readdirSync(sub).length, 1);
  assert.ok(fs.existsSync(lock), "a fresh lock stays");
  fs.utimesSync(lock, new Date(NOW - 2 * HOUR), new Date(NOW - 2 * HOUR));
  assert.deepEqual(pruneCompileCache({ dir, now: NOW }), { ran: false, removed: 0 }, "the dead lock is removed with no prune in the same call");
  assert.ok(!fs.existsSync(lock));
  assert.deepEqual(pruneCompileCache({ dir, now: NOW }), { ran: true, removed: 1 });
  assert.ok(!fs.existsSync(lock), "the lock is released when the prune ends");
});

test("pruneCompileCache: a stamp that is a link is replaced, and its target is not written", () => {
  const { dir } = cacheWith("v1", [2 * DAY]);
  const outside = base();
  const target = path.join(outside, "target");
  fs.writeFileSync(target, "keep");
  fs.symlinkSync(target, path.join(dir, PRUNE_STAMP));
  assert.equal(pruneCompileCache({ dir, now: NOW }).ran, true);
  assert.equal(fs.readFileSync(target, "utf8"), "keep", "the target keeps its content");
  assert.ok(fs.lstatSync(path.join(dir, PRUNE_STAMP)).isFile(), "the stamp is a regular file now");
  assert.notEqual(fs.statSync(target).mtimeMs, NOW, "the target times are not set");
});

test("pruneCompileCache: a claim that fails after the lock was taken releases the lock and is no error", () => {
  const { dir, sub } = cacheWith("v1", [2 * DAY]);
  fs.mkdirSync(path.join(dir, PRUNE_STAMP)); // a folder where the stamp belongs: the stamp cannot be replaced
  assert.deepEqual(pruneCompileCache({ dir, now: NOW }), { ran: false, removed: 0 });
  assert.ok(!fs.existsSync(path.join(dir, PRUNE_LOCK)), "no lock is left behind");
  assert.equal(fs.readdirSync(sub).length, 1);
});

test("pruneCompileCache: never follows a link and never removes a link target", () => {
  const { dir, sub } = cacheWith("v1", [2 * DAY]);
  const outside = base();
  const targetDir = path.join(outside, "dir");
  fs.mkdirSync(targetDir);
  const targetFile = path.join(targetDir, "inner");
  fs.writeFileSync(targetFile, "x");
  fs.utimesSync(targetFile, new Date(NOW - 5 * DAY), new Date(NOW - 5 * DAY));
  const targetOnly = path.join(outside, "file");
  fs.writeFileSync(targetOnly, "x");
  fs.utimesSync(targetOnly, new Date(NOW - 5 * DAY), new Date(NOW - 5 * DAY));
  fs.symlinkSync(targetDir, path.join(dir, "linked-version"));
  fs.symlinkSync(targetOnly, path.join(sub, "linked-entry"));
  assert.equal(pruneCompileCache({ dir, now: NOW }).ran, true);
  assert.ok(fs.existsSync(targetFile), "the file behind a linked folder stays");
  assert.ok(fs.existsSync(targetOnly), "the target of a linked entry stays");
  assert.ok(fs.lstatSync(path.join(dir, "linked-version")).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(sub, "linked-entry")).isSymbolicLink());
  assert.ok(!fs.existsSync(path.join(sub, "e0")), "the old real entry is removed");
});

test("pruneCompileCache: skips a cache folder of another user, and a cache folder that is a link", () => {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const { dir, sub } = cacheWith("v1", [2 * DAY]);
  assert.deepEqual(pruneCompileCache({ dir, now: NOW, uid: uid + 1 }), { ran: false, removed: 0 }, "the cache folder is another user's");
  assert.equal(fs.readdirSync(sub).length, 1);
  assert.ok(!fs.existsSync(path.join(dir, PRUNE_STAMP)));
  const real = base();
  const link = path.join(base(), "cache-link");
  fs.symlinkSync(real, link);
  assert.deepEqual(pruneCompileCache({ dir: link, now: NOW, uid }), { ran: false, removed: 0 }, "the cache folder itself is a link");
});

test("pruneCompileCache: a missing folder is no error", () => {
  assert.deepEqual(pruneCompileCache({ dir: path.join(base(), "none"), now: NOW }), { ran: false, removed: 0 });
});
