// Run folders of the test suite: one folder for each run, with an owner record, and a sweep of the folders of dead runs.
// `test/setup.mjs` (each test file process of `npm test`, or a direct `node --test` run) makes the folder with
// makeRunDir; each run starts with sweepRunDirs, so a run that was killed (SIGKILL, a crash, a power loss) leaves a folder
// only until the next run. The sweep deletes in a folder that every user of the host shares, so it removes an entry only
// when all of these hold: the name is exactly the name makeRunDir gives (`apm-test-` or `test-` and 6 characters), the entry
// is a real folder of this user, and its owner is gone. A name that does not match, a link and another user's folder stay.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ignore } from "../shared/ignore.mjs";
import { hostTmp } from "../workflow/lib/session-tmp.mjs";

export const OWNER = "owner.json";
// The owner pids stay alive from the moment of mkdtemp, so this covers only the gap before the owner record is whole.
export const GRACE_MS = 60_000;
// A folder with no owner record was made by the code before this file; its run can be alive in another checkout.
export const OWNERLESS_GRACE_MS = 24 * 60 * 60 * 1000;
export const SYSTEM_PATTERN = /^apm-test-[A-Za-z0-9]{6}$/;
export const REPO_PATTERN = /^test-[A-Za-z0-9]{6}$/;

// The Node compile cache of the test processes: `<system temporary folder>/apm-test-compile-cache-<uid>`. It stays between
// runs, so the name does not match SYSTEM_PATTERN and the sweep never removes it. Node checks each entry against the source
// and the V8 flags, so a stale entry is only a miss. But Node keys each entry by the absolute path of the source file, so
// each new checkout path adds a full set of entries: pruneCompileCache removes the entries that are older than
// COMPILE_CACHE_MAX_AGE_MS, at most once in each COMPILE_CACHE_PRUNE_INTERVAL_MS.
// Returns null when the folder cannot be used (the run then has no cache). `base` and `uid` are parameters for the tests.
// The default base is the host temporary folder, outside a provider session folder (session-tmp.mjs); a base that
// cannot be used (a sandbox refuses it) falls back to the temporary folder of the process.
export function compileCacheDir({ base, uid = process.getuid?.() } = {}) {
  const who = uid ?? os.userInfo().username;
  const bases = base ? [base] : [...new Set([hostTmp(), realOf(os.tmpdir())])];
  for (const b of bases) {
    try {
      const dir = path.join(b, `apm-test-compile-cache-${who}`);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const st = fs.lstatSync(dir);
      if (!st.isDirectory()) return null; // a link or a file: never follow it
      if (uid !== undefined && st.uid !== uid) return null; // another user's folder
      return dir;
    } catch (e) {
      ignore("this base cannot be used: try the next one", e);
    }
  }
  return null;
}

function realOf(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export const COMPILE_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const COMPILE_CACHE_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
export const PRUNE_STAMP = ".prune-stamp";
export const PRUNE_LOCK = ".prune-lock";

const ours = (st, uid) => uid === undefined || st.uid === uid;

const stampFresh = (stamp, { now, intervalMs, uid }) => {
  try {
    const st = fs.lstatSync(stamp);
    return st.isFile() && ours(st, uid) && now - st.mtimeMs < intervalMs;
  } catch (e) {
    ignore("no stamp yet: nothing pruned so far", e);
    return false;
  }
};

// Takes the right to prune: true for one process in each interval. The stamp tells when the last prune began. The lock (an
// exclusive create) lets only one of several processes that start together go on; the caller removes it when the prune ends.
// A lock that is older than the interval is a dead claim (a crash): this call removes it and returns false, so the next
// process takes the claim with an exclusive create. After the lock is taken, the stamp is read again, because a process that
// finished in between has already written it. The stamp is replaced, never written through, so a link there is not followed.
function claimPrune(dir, opts) {
  const stamp = path.join(dir, PRUNE_STAMP);
  const lock = path.join(dir, PRUNE_LOCK);
  if (stampFresh(stamp, opts)) return false;
  try {
    fs.writeFileSync(lock, "", { flag: "wx" });
  } catch (e) {
    if (e.code === "EEXIST" && opts.now - fs.lstatSync(lock).mtimeMs >= opts.intervalMs) fs.unlinkSync(lock);
    return false;
  }
  try {
    if (stampFresh(stamp, opts)) {
      fs.unlinkSync(lock);
      return false;
    }
    const at = new Date(opts.now);
    fs.rmSync(stamp, { force: true }); // a link or a stale file: remove the name, never write through it
    fs.writeFileSync(stamp, "", { flag: "wx" });
    fs.utimesSync(stamp, at, at);
    return true;
  } catch (e) {
    fs.rmSync(lock, { force: true }); // the claim failed: release the lock now, not after the dead-lock time
    throw e;
  }
}

// Removes the entries of the compile cache `dir` that are older than `maxAgeMs` (by mtime: Node writes an entry once), then
// the version folders that are empty. Runs at most once in each `intervalMs`, for all processes together. It deletes in a
// folder that every user of the host shares, so it uses lstat only and removes a file only when all of these hold: the
// folder and the file are real (never a link) and belong to `uid`. Each error is skipped: the prune never blocks a run.
// Returns { ran, removed }. `now`, `maxAgeMs`, `intervalMs` and `uid` are parameters for the tests.
export function pruneCompileCache({ dir, now = Date.now(), maxAgeMs = COMPILE_CACHE_MAX_AGE_MS, intervalMs = COMPILE_CACHE_PRUNE_INTERVAL_MS, uid = process.getuid?.() }) {
  let removed = 0;
  let claimed = false;
  try {
    const root = fs.lstatSync(dir);
    if (!root.isDirectory() || !ours(root, uid)) return { ran: false, removed };
    claimed = claimPrune(dir, { now, intervalMs, uid });
    if (!claimed) return { ran: false, removed };
    for (const name of fs.readdirSync(dir)) {
      if (name !== PRUNE_STAMP && name !== PRUNE_LOCK) removed += pruneVersionDir(path.join(dir, name), { now, maxAgeMs, uid });
    }
    return { ran: true, removed };
  } catch (e) {
    ignore("the prune never blocks a run", e);
    return { ran: claimed, removed };
  } finally {
    if (claimed) fs.rmSync(path.join(dir, PRUNE_LOCK), { force: true });
  }
}

// One version folder: removes its old entry files, then the folder when it is empty. Returns the number of removed files.
function pruneVersionDir(sub, { now, maxAgeMs, uid }) {
  let removed = 0;
  try {
    const st = fs.lstatSync(sub);
    if (!st.isDirectory() || !ours(st, uid)) return 0;
    for (const entry of fs.readdirSync(sub)) {
      if (pruneEntry(path.join(sub, entry), { now, maxAgeMs, uid })) removed++;
    }
    if (fs.readdirSync(sub).length === 0) fs.rmdirSync(sub);
  } catch (e) {
    ignore("gone already, or not ours to remove; the prune never blocks a run", e);
  }
  return removed;
}

// Removes one entry file when it is a real file of `uid` that is older than `maxAgeMs`. Returns true when it removed it.
function pruneEntry(file, { now, maxAgeMs, uid }) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || !ours(st, uid) || now - st.mtimeMs <= maxAgeMs) return false;
    fs.unlinkSync(file);
    return true;
  } catch (e) {
    ignore("gone already, or not ours to remove; the prune never blocks a run", e);
    return false;
  }
}

// The base in the repository (`<repo>/.apm/tmp`). `APM_TEST_REPO_TMP` redirects it: a test of the sweep or of a run
// sets it to a folder of its own, so the sweep never lists the checkout's real folder.
export const repoBase = (root, env = process.env) => env.APM_TEST_REPO_TMP || path.join(root, ".apm", "tmp");

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// Writes the owner record whole (temporary file, then rename), so a reader never sees half a file.
function writeOwner(dir, data) {
  const tmp = path.join(dir, `${OWNER}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, path.join(dir, OWNER));
}

function readOwner(dir) {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(dir, OWNER), "utf8"));
    return owner && typeof owner === "object" && Number.isFinite(owner.startedAt) ? owner : null;
  } catch {
    return null; // missing or unreadable: no owner record
  }
}

// Makes `<base>/<prefix>XXXXXX` and its owner record. `pid` is the process whose end ends the run.
export function makeRunDir(base, prefix, { pid = process.pid, child = null, now = Date.now } = {}) {
  // eslint-disable-next-line apm/temp-dir-cleanup -- the folder is the result: the caller removes it when the run ends; only a failed owner write removes it here
  const dir = fs.mkdtempSync(path.join(base, prefix));
  let made = false;
  try {
    writeOwner(dir, { pid, child, startedAt: now() });
    made = true;
  } finally {
    if (!made) fs.rmSync(dir, { recursive: true, force: true });
  }
  return dir;
}

function removable(dir, st, { alive, now, graceMs, ownerlessGraceMs }) {
  const owner = readOwner(dir);
  if (!owner) return now - st.mtimeMs > ownerlessGraceMs;
  if (alive(owner.pid) || alive(owner.child)) return false;
  return now - owner.startedAt > graceMs;
}

// `bases` is a list of { dir, pattern }. Returns the removed folders. A base that cannot be read, or an entry that cannot
// be removed, is skipped with no error: the sweep never blocks a run.
export function sweepRunDirs({ bases, alive = isAlive, now = Date.now(), graceMs = GRACE_MS, ownerlessGraceMs = OWNERLESS_GRACE_MS, uid = process.getuid?.() }) {
  const removed = [];
  for (const { dir: base, pattern } of bases) {
    let names;
    try {
      names = fs.readdirSync(base);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!pattern.test(name)) continue;
      const dir = path.join(base, name);
      try {
        const st = fs.lstatSync(dir);
        if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
        if (!removable(dir, st, { alive, now, graceMs, ownerlessGraceMs })) continue;
        fs.rmSync(dir, { recursive: true, force: true });
        removed.push(dir);
      } catch (e) {
        ignore("gone already, or not ours to remove; the sweep never blocks a run", e);
      }
    }
  }
  return removed;
}
