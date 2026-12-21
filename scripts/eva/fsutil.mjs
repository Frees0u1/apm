// Shared offline filesystem helpers for Eva scripts: write-root guard and atomic write (write + fsync + rename).
// Offline: no network call, no engine import.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../../shared/ignore.mjs";

const inside = (root, p) => p === root || p.startsWith(root + path.sep);

// The nearest existing ancestor of `p`, resolved through symlinks, with the missing tail put back.
function realTarget(p) {
  const tail = [];
  let cur = path.resolve(p);
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...tail.reverse());
    } catch {
      // A name that exists but does not resolve (a dangling symlink, a loop) is not "not created yet": refuse it, since a write
      // would follow the link.
      let exists = true;
      try {
        fs.lstatSync(cur);
      } catch {
        exists = false;
      }
      if (exists) throw new Error("write path does not resolve; refused");
      const up = path.dirname(cur);
      if (up === cur) return path.resolve(p);
      tail.push(path.basename(cur));
      cur = up;
    }
  }
}

// Returns the resolved path, or throws when `p` is outside `root` (a `..` path or a symlink escape included).
export function guardWrite(root, p) {
  const r = realTarget(root);
  const t = realTarget(path.resolve(root, p));
  if (!inside(r, t)) throw new Error("write outside the allowed root refused");
  return t;
}

// Writes all of `data` through `io.write`. A short write (a nearly full disk) is retried; a write that makes no
// progress throws, so the caller's rollback runs instead of a partial line being flushed as if it were complete.
export function writeAll(io, fd, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  let off = 0;
  while (off < buf.length) {
    const n = io.write(fd, buf.subarray(off));
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error("short write");
    off += n;
  }
}

// Flushes a directory entry (a created or renamed file) to disk. A platform that cannot fsync a directory is skipped.
export function syncDir(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch (e) {
    if (!["EISDIR", "EPERM", "EINVAL", "ENOTSUP", "EACCES"].includes(e?.code)) throw e;
    ignore("this platform cannot fsync a directory", e);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const DEFAULT_IO = { rename: fs.renameSync, write: fs.writeSync, fsync: fs.fsyncSync, syncDir };

// Writes `text` to `relPath` under `root` via a same-directory temp file, fsync, rename, and a directory fsync.
// Refuses paths outside `root` and removes the temp file on failure.
export function atomicWrite(root, relPath, text, ioOverride = {}) {
  const io = { ...DEFAULT_IO, ...ioOverride };
  const target = guardWrite(root, path.join(root, relPath));
  const dir = guardWrite(root, path.dirname(target));
  const dirExisted = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = guardWrite(root, path.join(dir, `.${path.basename(target)}.${crypto.randomBytes(4).toString("hex")}.tmp`));
  try {
    // Write through a descriptor and flush it before the rename, so a crash cannot leave a half-written target.
    const fd = fs.openSync(tmp, "wx");
    try {
      writeAll(io, fd, text);
      io.fsync(fd);
    } finally {
      fs.closeSync(fd);
    }
    io.rename(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  // The rename is durable only after the directory entry is flushed. A new directory needs its parent flushed too.
  io.syncDir(dir);
  if (!dirExisted) io.syncDir(path.dirname(dir));
}
