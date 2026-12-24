// Run folders of the test suite: one folder for each run, with an owner record, and a sweep of the folders of dead runs.
// `scripts/test-slot.mjs` (a full `npm test`) and `test/setup.mjs` (a direct `node --test` run) make the folder with
// makeRunDir; each run starts with sweepRunDirs, so a run that was killed (SIGKILL, a crash, a power loss) leaves a folder
// only until the next run. The sweep deletes in a folder that every user of the host shares, so it removes an entry only
// when all of these hold: the name is exactly the name makeRunDir gives (`apm-test-` or `test-` and 6 characters), the entry
// is a real folder of this user, and its owner is gone. A name that does not match, a link and another user's folder stay.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ignore } from "../shared/ignore.mjs";

export const OWNER = "owner.json";
// The owner pids stay alive from the moment of mkdtemp, so this covers only the gap before the owner record is whole.
export const GRACE_MS = 60_000;
// A folder with no owner record was made by the code before this file; its run can be alive in another checkout.
export const OWNERLESS_GRACE_MS = 24 * 60 * 60 * 1000;
export const SYSTEM_PATTERN = /^apm-test-[A-Za-z0-9]{6}$/;
export const REPO_PATTERN = /^test-[A-Za-z0-9]{6}$/;

// The Node compile cache of the test processes: `<system temporary folder>/apm-test-compile-cache-<uid>`. It stays between
// runs, so the name does not match SYSTEM_PATTERN and the sweep never removes it. Node checks each entry against the source
// and the V8 flags, so a stale entry is only a miss. Returns null when the folder cannot be used (the run then has no cache).
// `base` and `uid` are parameters for the tests.
export function compileCacheDir({ base, uid = process.getuid?.() } = {}) {
  try {
    const who = uid ?? os.userInfo().username;
    const dir = path.join(base ?? fs.realpathSync(os.tmpdir()), `apm-test-compile-cache-${who}`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    if (!st.isDirectory()) return null; // a link or a file: never follow it
    if (uid !== undefined && st.uid !== uid) return null; // another user's folder
    return dir;
  } catch {
    return null;
  }
}

// The base in the repository (`<repo>/.apm/tmp`). `APM_TEST_REPO_TMP` redirects it: a test of the sweep or of a run
// sets it to a folder of its own, so the sweep never lists the checkout's real folder.
export const repoBase = (root, env = process.env) => env.APM_TEST_REPO_TMP || path.join(root, ".apm", "tmp");

export function isAlive(pid) {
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

// Records the pid of the command, so the folder of a wrapper killed with SIGKILL stays while its tests run.
export function recordRunChild(dir, child) {
  const owner = readOwner(dir);
  if (owner) writeOwner(dir, { ...owner, child });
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
