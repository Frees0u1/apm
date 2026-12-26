import fs from "node:fs";
import path from "node:path";
import { updateActivity } from "../../workflow/lib/engine/state/activity.mjs";
import { withActivityLock } from "../../workflow/lib/engine/state/activity-lock.mjs";
import { filesState, retention } from "../../workflow/lib/engine/state/index.mjs";

const [dir, step, target] = process.argv.slice(2);
const line = path.join(dir, "line");
const shards = path.join(line, "shards");
const crash = () => process.kill(process.pid, "SIGKILL");
const inShards = (file) => typeof file === "string" && file.startsWith(`${shards}${path.sep}`);
const isManifestTmp = (file) => typeof file === "string" && file.startsWith(`${line}${path.sep}activity.`) && file.endsWith(".tmp");
const isShardTmp = (file) => inShards(file) && file.endsWith(".tmp");

if (step === "lock") {
  withActivityLock(dir, () => {
    fs.writeSync(1, "locked\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
  });
} else if (step === "update") {
  // One normal tick in a fresh process, at the time in `target` (ms).
  updateActivity(dir, { now: Number(target) });
} else if (step === "delete") {
  const rm = fs.rmSync;
  fs.rmSync = (file, ...args) => {
    rm(file, ...args);
    if (file === path.join(dir, target)) crash();
  };
  retention({ state: filesState(dir), config: { state: { keepDays: 1 } } }, Date.parse("2026-12-20"));
} else {
  const open = fs.openSync;
  const write = fs.writeFileSync;
  const sync = fs.fsyncSync;
  const rename = fs.renameSync;
  const rm = fs.rmSync;
  const files = new Map();
  let manifestRenamed = false;
  fs.openSync = (file, flags, ...args) => {
    const fd = open(file, flags, ...args);
    files.set(fd, file);
    if (flags === "wx" && isShardTmp(file) && step === "shard-empty") crash();
    if (flags === "wx" && isManifestTmp(file) && step === "manifest-empty") crash();
    return fd;
  };
  fs.writeFileSync = (fd, data, ...args) => {
    const file = typeof fd === "number" ? files.get(fd) : null;
    if (isShardTmp(file) && step === "shard-partial") {
      write(fd, data.slice(0, 12), ...args);
      crash();
    }
    if (isManifestTmp(file) && step === "manifest-partial") {
      write(fd, data.slice(0, 12), ...args);
      crash();
    }
    write(fd, data, ...args);
  };
  fs.fsyncSync = (fd) => {
    const file = files.get(fd);
    const stage = file === dir ? "parent"
      : file === line ? (manifestRenamed ? "line" : "shards-parent")
        : file === shards ? "shards-dir"
          : isShardTmp(file) ? "shard-temp"
            : isManifestTmp(file) ? "manifest-temp"
              : "other";
    if (step === `before-${stage}`) crash();
    sync(fd);
    if (step === `after-${stage}`) crash();
  };
  fs.renameSync = (from, to) => {
    const kind = inShards(to) ? "shard-rename" : to === path.join(line, "activity.json") ? "manifest-rename" : "other";
    if (step === `before-${kind}`) crash();
    rename(from, to);
    if (kind === "manifest-rename") manifestRenamed = true;
    if (step === `after-${kind}`) crash();
  };
  fs.rmSync = (file, ...args) => {
    const isUnreferencedShard = inShards(file) && file.endsWith(".json");
    if (isUnreferencedShard && step === "before-remove") crash();
    rm(file, ...args);
    if (isUnreferencedShard && step === "after-remove") crash();
  };
  updateActivity(dir, { rebuild: target !== "incremental" });
}
