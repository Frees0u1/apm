// workflow/lib/session-tmp.mjs: the host temporary folder, and the list and removal of the folders of ended provider
// sessions. Every base is a folder inside the run's own temporary folder; the probe is injected, so no test runs lsof or ps.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { sessionTmpCheck } from "../workflow/lib/doctor-commands.mjs";
import { describeSessionTmp, findSessionTmp, hostTmp, removeSessionTmp, SESSION_TMP_MAX_AGE_MS } from "../workflow/lib/session-tmp.mjs";

const NOW = 1_700_000_000_000;
const DAY = SESSION_TMP_MAX_AGE_MS;
const real = (p) => fs.realpathSync(p);
const base = () => real(fs.mkdtempSync(path.join(os.tmpdir(), "session-base-")));
const NAME = "muse-0123456789ab";
const OTHER = "muse-fedcba987654";
// A session folder with one file; the folder and the file get the age `ageMs`.
function session(b, name, ageMs = 3 * DAY, file = "data/x.txt") {
  const dir = path.join(b, name);
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), "x".repeat(100));
  const at = new Date(NOW - ageMs);
  for (const p of [path.join(dir, file), path.dirname(path.join(dir, file)), dir]) fs.utimesSync(p, at, at);
  return dir;
}
const idle = () => ({ ok: true, text: "n/usr/lib/x\nn/somewhere/else" });
const opts = (b, extra = {}) => ({ base: b, now: NOW, uid: process.getuid?.(), probe: idle, current: "/nowhere", ...extra });

test("hostTmp: the parent of a session folder, else the folder itself", () => {
  const b = base();
  const dir = session(b, NAME);
  assert.equal(hostTmp(dir), b);
  assert.equal(hostTmp(b), b);
  assert.equal(hostTmp(path.join(b, "muse-short")), path.join(b, "muse-short"));
});

test("AC-1: with TMPDIR set to a muse session folder, the compile cache and the slots resolve outside it", () => {
  const b = base();
  const dir = session(b, NAME);
  const lib = pathToFileURL(path.resolve("workflow/lib/test-slot.mjs")).href;
  const cache = pathToFileURL(path.resolve("scripts/test-tmp.mjs")).href;
  const code = `import { slotDir } from ${JSON.stringify(lib)}; import { compileCacheDir } from ${JSON.stringify(cache)}; console.log(JSON.stringify({ slots: slotDir({}), cache: compileCacheDir() }));`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, TMPDIR: dir }, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const got = JSON.parse(run.stdout);
  assert.equal(path.dirname(got.slots), b);
  assert.equal(path.dirname(got.cache), b);
  assert.ok(!got.slots.startsWith(dir + path.sep) && !got.cache.startsWith(dir + path.sep));
});

test("AC-3: an old, idle session folder is removable and has its size and age", () => {
  const b = base();
  session(b, NAME);
  const found = findSessionTmp(opts(b));
  assert.equal(found.folders.length, 1);
  assert.equal(found.folders[0].removable, true);
  assert.equal(found.folders[0].ageMs, 3 * DAY);
  assert.ok(found.total > 0 && found.removableTotal === found.total);
});

test("AC-3: a link, a name that does not match and a regular file are never listed as removable", () => {
  const b = base();
  const target = path.join(b, "target");
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(b, NAME));
  session(b, "muse-0123456789abc"); // 13 hex digits
  session(b, "Muse-0123456789ab");
  session(b, "muse-0123456789ag");
  fs.writeFileSync(path.join(b, OTHER), "file");
  const found = findSessionTmp(opts(b));
  assert.deepEqual(found.folders.map((r) => r.name).sort(), [OTHER, NAME].sort());
  assert.ok(found.folders.every((r) => !r.removable && r.why === "not a real folder"));
  assert.ok(fs.existsSync(target));
});

test("AC-3: a recent file deep in the tree keeps the folder", () => {
  const b = base();
  const dir = session(b, NAME);
  const deep = path.join(dir, "a", "b", "c");
  fs.mkdirSync(deep, { recursive: true });
  const f = path.join(deep, "new.txt");
  fs.writeFileSync(f, "x");
  const at = new Date(NOW - 1000);
  fs.utimesSync(f, at, at);
  const found = findSessionTmp(opts(b));
  assert.equal(found.folders[0].removable, false);
  assert.match(found.folders[0].why, /24 hours/);
});

test("AC-3: a folder that a live process uses stays, by open file or by TMPDIR", () => {
  const b = base();
  const used = session(b, NAME);
  const env = session(b, OTHER);
  const probe = () => ({ ok: true, text: `n${path.join(used, "data")}\nPATH=/bin TMPDIR=${env} node` });
  const found = findSessionTmp(opts(b, { probe }));
  assert.deepEqual(found.folders.map((r) => [r.name, r.removable, r.why]), [
    [NAME, false, "a live process uses it"],
    [OTHER, false, "a live process uses it"],
  ]);
});

test("AC-3: a TMPDIR in the unresolved form (no /private prefix on macOS) still counts as use; a longer name does not", () => {
  const b = base();
  session(b, NAME);
  session(b, OTHER);
  const probe = () => ({ ok: true, text: `PATH=/bin TMPDIR=/var/folders/zz/T/${NAME} muse\nTMPDIR=/var/folders/zz/T/${OTHER}0 muse` });
  const found = findSessionTmp(opts(b, { probe }));
  assert.deepEqual(found.folders.map((r) => [r.name, r.removable]), [[NAME, false], [OTHER, true]]);
});

test("AC-1: a slot folder in a host folder that cannot be written falls back to the session folder", { skip: process.getuid?.() === 0 }, () => {
  const b = base();
  const dir = session(b, NAME);
  const lib = pathToFileURL(path.resolve("workflow/lib/test-slot.mjs")).href;
  const code = `import { slotDir } from ${JSON.stringify(lib)}; console.log(slotDir({}));`;
  fs.chmodSync(b, 0o555);
  try {
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, TMPDIR: dir }, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(path.dirname(run.stdout.trim()), dir);
  } finally {
    fs.chmodSync(b, 0o755);
  }
});

test("AC-3: a failed probe removes nothing and says why", () => {
  const b = base();
  const dir = session(b, NAME);
  const failed = removeSessionTmp(opts(b, { probe: () => ({ ok: false, why: "lsof failed (127)" }) }));
  assert.deepEqual(failed.removed, []);
  assert.match(failed.probeError, /lsof failed/);
  assert.ok(fs.existsSync(dir));
  const thrown = removeSessionTmp(opts(b, { probe: () => { throw new Error("boom"); } }));
  assert.deepEqual(thrown.removed, []);
  assert.ok(fs.existsSync(dir));
});

test("AC-3: the temporary folder of this process is never removable", () => {
  const b = base();
  const dir = session(b, NAME);
  const found = findSessionTmp(opts(b, { current: path.join(real(dir), "p123") }));
  assert.equal(found.folders[0].removable, false);
  assert.match(found.folders[0].why, /this process/);
});

test("AC-3: the probe is read again before each removal", () => {
  const b = base();
  const first = session(b, NAME);
  const second = session(b, OTHER);
  let calls = 0;
  // The first reading is idle; from the third reading on, the second folder is in use.
  const probe = () => (++calls >= 3 ? { ok: true, text: `n${second}/x` } : idle());
  const done = removeSessionTmp(opts(b, { probe }));
  assert.deepEqual(done.removed, [NAME]);
  assert.ok(!fs.existsSync(first));
  assert.ok(fs.existsSync(second));
});

test("AC-4: the dry run lists and removes nothing; the removal removes only removable folders and names the rest", () => {
  const b = base();
  const old = session(b, NAME);
  const young = session(b, OTHER, 1000);
  const dry = findSessionTmp(opts(b));
  const text = describeSessionTmp(dry, { dryRun: true, json: false });
  assert.match(text, /muse-0123456789ab .*removable/);
  assert.match(text, /muse-fedcba987654 .*kept: changed in the last 24 hours/);
  assert.match(text, /dry run, nothing removed/);
  assert.ok(fs.existsSync(old) && fs.existsSync(young));
  const done = removeSessionTmp(opts(b));
  assert.deepEqual(done.removed, [NAME]);
  assert.ok(!fs.existsSync(old) && fs.existsSync(young));
  const json = JSON.parse(describeSessionTmp(done, { dryRun: false, json: true }));
  assert.deepEqual(json.removed, [NAME]);
  assert.equal(json.folders.length, 2);
});

test("AC-5: the doctor check warns with the count, the size and the command, and passes when nothing is removable", () => {
  const b = base();
  session(b, NAME);
  const warn = sessionTmpCheck({ sessionTmp: () => findSessionTmp(opts(b)) });
  assert.equal(warn.ok, false);
  assert.equal(warn.level, "warn");
  assert.equal(warn.command, "apm-flow cleanup --session-tmp");
  assert.match(warn.detail, /1 ended provider session folder/);
  const clean = base();
  const ok = sessionTmpCheck({ sessionTmp: () => findSessionTmp(opts(clean)) });
  assert.equal(ok.ok, true);
  assert.equal(sessionTmpCheck({}), null);
  assert.equal(sessionTmpCheck({ sessionTmp: () => { throw new Error("x"); } }), null);
});
