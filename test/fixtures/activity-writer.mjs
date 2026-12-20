import fs from "node:fs";
import path from "node:path";
import { updateActivity } from "../../workflow/lib/engine/state/activity.mjs";
import { withActivityLock } from "../../workflow/lib/engine/state/activity-lock.mjs";
import { filesState, retention } from "../../workflow/lib/engine/state/index.mjs";

const [dir, step, target] = process.argv.slice(2);
const line = path.join(dir, "line");
const crash = () => process.kill(process.pid, "SIGKILL");

if (step === "lock") {
  withActivityLock(dir, () => {
    fs.writeSync(1, "locked\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
  });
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
  const files = new Map();
  fs.openSync = (file, flags, ...args) => {
    const fd = open(file, flags, ...args);
    files.set(fd, file);
    if (flags === "wx" && step === "empty") crash();
    return fd;
  };
  fs.writeFileSync = (fd, data, ...args) => {
    if (typeof fd === "number" && files.get(fd)?.endsWith(".tmp") && step === "partial") {
      write(fd, data.slice(0, 12), ...args);
      crash();
    }
    write(fd, data, ...args);
  };
  fs.fsyncSync = (fd) => {
    const file = files.get(fd);
    const stage = file === dir ? "parent" : file === line ? "line" : "temp";
    if (step === `before-${stage}`) crash();
    sync(fd);
    if (step === `after-${stage}`) crash();
  };
  fs.renameSync = (from, to) => {
    if (step === "before-rename") crash();
    rename(from, to);
    if (step === "after-rename") crash();
  };
  updateActivity(dir, { rebuild: true });
}
