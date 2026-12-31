// Temporary folders of provider sessions. Some provider CLIs give each session its own temporary folder and set it
// as the session TMPDIR (`muse-<12 hex>` for muse). The folder stays after the session ends, and each session then has its own
// `os.tmpdir()`: the test sweep, the compile cache and the test slots never see what an earlier session left.
//   - hostTmp(): the temporary folder of the host, which is the parent of a session folder. The test code uses it as the base
//     of the folders that must outlive one session.
//   - findSessionTmp() / removeSessionTmp(): list and remove the folders of ended sessions. This deletes in a folder that every
//     process of the user uses, so a folder goes only when all of these hold: the name matches a pattern of SESSION_TMP_PATTERNS
//     exactly, the entry is a real folder (not a link) of this user, the newest mtime in its tree is older than
//     SESSION_TMP_MAX_AGE_MS, it is not the temporary folder of this process, and no live process of the user uses it (an open
//     file or working folder, or TMPDIR in the environment). When the probe fails, nothing goes. The probe runs again just
//     before each removal.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ignore } from "../../shared/ignore.mjs";

// One entry for each provider that makes a temporary folder for each session. Add a provider here when it is seen.
const SESSION_TMP_PATTERNS = [{ provider: "muse", pattern: /^muse-[0-9a-f]{12}$/ }];
export const SESSION_TMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const realOf = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const patternOf = (name) => SESSION_TMP_PATTERNS.find((e) => e.pattern.test(name)) ?? null;

// The temporary folder of the host: `tmp` itself, or its parent when `tmp` is a provider session folder.
export function hostTmp(tmp = os.tmpdir()) {
  const real = realOf(tmp);
  return patternOf(path.basename(real)) ? path.dirname(real) : real;
}

// Size and newest mtime of a tree. lstat only: a link is counted as itself and never followed.
function measure(dir) {
  let size = 0;
  let newest = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    try {
      const st = fs.lstatSync(cur);
      size += st.blocks !== undefined ? st.blocks * 512 : st.size;
      newest = Math.max(newest, st.mtimeMs);
      if (st.isDirectory()) for (const name of fs.readdirSync(cur)) stack.push(path.join(cur, name));
    } catch (e) {
      ignore("gone while reading: the folder is changing, so it is not old", e);
      newest = Math.max(newest, Date.now());
    }
  }
  return { size, newest };
}

// What the processes of `uid` hold: one text with the open files and working folders (lsof) and the environments (ps -E).
// Returns { ok, text }. ok is false when the reading failed, and then nothing may be removed.
function defaultProbe(uid = process.getuid?.()) {
  const who = String(uid ?? os.userInfo().username);
  const lsof = spawnSync("lsof", ["-u", who, "-Fn"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 30_000 });
  if (lsof.error || (lsof.status !== 0 && lsof.status !== 1) || !lsof.stdout) return { ok: false, text: "", why: `lsof failed (${lsof.error?.code ?? lsof.status})` };
  // `-E` shows the environment on macOS; procps (Linux) takes the BSD word `e` for it.
  const ps = spawnSync("ps", [process.platform === "darwin" ? "-Eww" : "eww", "-o", "command=", "-U", who], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 30_000 });
  if (ps.error || ps.status !== 0) return { ok: false, text: "", why: `ps failed (${ps.error?.code ?? ps.status})` };
  return { ok: true, text: `${lsof.stdout}\n${ps.stdout}` };
}

// The reason a folder stays before the probe, or null when it is old enough to be a candidate. Sets size and age on the row.
function judge(row, st, { now, maxAgeMs, uid, current }) {
  if (!st.isDirectory()) return "not a real folder";
  if (uid !== undefined && st.uid !== uid) return "belongs to another user";
  const m = measure(row.dir);
  row.size = m.size;
  row.ageMs = Math.max(0, now - m.newest);
  const real = realOf(row.dir);
  if (real === current || current.startsWith(real + path.sep)) return "the temporary folder of this process";
  if (row.ageMs <= maxAgeMs) return "changed in the last 24 hours";
  return null;
}

// True when the probe text names the folder. It matches the unique folder name after a slash, not the whole path: on macOS a
// process gets TMPDIR in the form without the `/private` prefix, and the base here is the resolved form. A longer name
// that starts with this one does not match. A false match only keeps a folder.
function mentions(text, row) {
  const name = row.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`/${name}(?![\\w-])`).test(text);
}

// One probe reading for all candidates: a candidate is removable unless the reading names its path. A failed reading keeps all.
function applyProbe(out, candidates, probe) {
  let reading;
  try {
    reading = probe();
  } catch (e) {
    reading = { ok: false, why: `the probe failed (${e.code ?? e.message})` };
  }
  if (!reading?.ok) {
    out.probeError = reading?.why ?? "the probe failed";
    for (const row of candidates) row.why = `not removed: ${out.probeError}`;
    return;
  }
  for (const row of candidates) {
    const used = mentions(reading.text, row);
    row.removable = !used;
    row.why = used ? "a live process uses it" : null;
  }
}

// Lists the session folders in `base`. `now`, `maxAgeMs`, `uid`, `probe`, `current` and `names` are parameters for the tests and
// for the removal. Returns { base, folders, total, removableTotal, probeError }; each folder is
// { name, dir, provider, size, ageMs, removable, why }.
export function findSessionTmp({ base = hostTmp(), now = Date.now(), maxAgeMs = SESSION_TMP_MAX_AGE_MS, uid = process.getuid?.(), probe = () => defaultProbe(uid), current = realOf(os.tmpdir()), names = null } = {}) {
  const out = { base, folders: [], total: 0, removableTotal: 0, probeError: null };
  let entries;
  try {
    entries = fs.readdirSync(base);
  } catch (e) {
    ignore("an unreadable base has no session folders", e);
    return out;
  }
  const candidates = [];
  for (const name of entries.sort()) {
    const hit = patternOf(name);
    if (!hit || (names && !names.includes(name))) continue;
    const dir = path.join(base, name);
    let st;
    try {
      st = fs.lstatSync(dir);
    } catch {
      continue;
    }
    const row = { name, dir, provider: hit.provider, size: 0, ageMs: 0, removable: false, why: null };
    out.folders.push(row);
    row.why = judge(row, st, { now, maxAgeMs, uid, current });
    if (!row.why) candidates.push(row);
  }
  if (candidates.length) applyProbe(out, candidates, probe);
  out.total = out.folders.reduce((n, r) => n + r.size, 0);
  out.removableTotal = out.folders.filter((r) => r.removable).reduce((n, r) => n + r.size, 0);
  return out;
}

// Removes the removable folders. Each folder is checked again, with a new probe reading, just before it goes. Returns the
// list of `findSessionTmp` with `removed` (the folder names) added.
export function removeSessionTmp(opts = {}) {
  const found = findSessionTmp(opts);
  const removed = [];
  for (const row of found.folders) {
    if (!row.removable) continue;
    const again = findSessionTmp({ ...opts, base: found.base, names: [row.name] }).folders[0];
    if (!again?.removable) {
      row.removable = false;
      row.why = again?.why ?? "gone";
      continue;
    }
    try {
      fs.rmSync(row.dir, { recursive: true, force: true });
      removed.push(row.name);
    } catch (e) {
      row.removable = false;
      row.why = `not removed: ${e.code ?? e.message}`;
    }
  }
  return { ...found, removed };
}

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const hours = (ms) => `${Math.floor(ms / 3_600_000)} h`;

// The text of `apm-flow cleanup --session-tmp`. `result` comes from findSessionTmp (dry run) or removeSessionTmp.
export function describeSessionTmp(result, { dryRun, json }) {
  if (json) return JSON.stringify({ dryRun, ...result }, null, 2);
  const lines = [`session folders in ${result.base}: ${result.folders.length}, ${mb(result.total)}`];
  for (const r of result.folders) {
    let state = `kept: ${r.why}`;
    if (result.removed?.includes(r.name)) state = "removed";
    else if (r.removable) state = dryRun ? "removable" : "kept";
    lines.push(`  ${r.name}  ${mb(r.size)}  ${hours(r.ageMs)} old  ${state}`);
  }
  if (result.probeError) lines.push(`nothing removed: ${result.probeError}`);
  lines.push(dryRun ? `removable: ${mb(result.removableTotal)} (dry run, nothing removed)` : `removed: ${result.removed?.length ?? 0} folder(s)`);
  return lines.join("\n");
}
