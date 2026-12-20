import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// flock is tied to the open file description. The helper inherits that description as fd 3.
// After it exits, the engine's descriptor keeps the lock alive, including on a slow rebuild.
const flock = `
import errno
import fcntl
import sys

try:
    fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)
except OSError as error:
    if error.errno in (errno.EACCES, errno.EAGAIN):
        sys.exit(75)
    if error.errno in (errno.ENOSYS, errno.ENOTSUP):
        sys.exit(78)
    raise
`;

// The projection requires local file identities, atomic rename and working directory sync.
const linuxLocal = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x794c7630, 0x2fc12fc1, 0xf2f52010]);

function localState(dir) {
  if (process.platform === "linux") return linuxLocal.has(fs.statfsSync(dir).type >>> 0);
  if (process.platform === "darwin") {
    const result = spawnSync("/bin/df", ["-lP", dir], { encoding: "utf8" });
    return result.status === 0 && result.stdout.trim().split("\n").length > 1;
  }
  return false;
}

export function withActivityLock(dir, work) {
  fs.mkdirSync(dir, { recursive: true });
  if (!localState(dir)) return "unsupported";
  const line = path.join(dir, "line");
  fs.mkdirSync(line, { recursive: true });
  if (!localState(line)) return "unsupported";
  const fd = fs.openSync(path.join(line, "writer.lock"), "a");
  try {
    const result = spawnSync("python3", ["-IS", "-c", flock], { stdio: ["ignore", "ignore", "pipe", fd], timeout: 3000 });
    if (result.error?.code === "ENOENT" || result.status === 78) return "unsupported";
    if (result.status === 75) return "busy";
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error("Could not acquire line/writer.lock");
    return work(line);
  } finally {
    fs.closeSync(fd);
  }
}
