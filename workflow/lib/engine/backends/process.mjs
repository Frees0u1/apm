// The process backend (an extension, 03 section 3.3): runs `apm-flow spawn` started as detached processes. In this wave
// it only reconciles: liveness from the pid recorded in the run, and the last turn from the run's log. Starting runs
// stays in spawn.mjs (W2 moves it behind create()). Delivery is "legacy": the worker posts its own report and
// `report parse --record` moves the run on, so the engine never declares no_report for it from the log alone.
import fs from "node:fs";
import { pidAlive } from "../../report.mjs";

const TAIL = 256 * 1024;

export function processBackend({ alive = pidAlive } = {}) {
  return {
    kind: "process",
    delivery: "legacy",
    create() {
      throw new Error("the process backend starts runs through apm-flow spawn in this release");
    },
    // One entry per process run passed in `runs` (a process has no labels to list by).
    list({ runs = [] } = {}) {
      return runs
        .filter((r) => r.backend?.kind === "process" && r.backend.pid)
        .map((r) => ({ handle: r.backend, labels: { "apm.run": r.run }, status: alive(r.backend.pid) ? "running" : "closed", pendingPermissions: 0, archived: false }));
    },
    lastTurn(h) {
      if (!h?.logFile) return null;
      try {
        const fd = fs.openSync(h.logFile, "r");
        try {
          const size = fs.fstatSync(fd).size;
          const len = Math.min(size, TAIL);
          const buf = Buffer.alloc(len);
          fs.readSync(fd, buf, 0, len, size - len);
          return { text: buf.toString("utf8"), at: fs.fstatSync(fd).mtime.toISOString() };
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return null;
      }
    },
    send() {
      throw new Error("a detached process cannot be sent a message");
    },
    archive() {},
  };
}
