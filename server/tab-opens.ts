// The tab open log writer (docs/board.md "Tab opens"). The client sends each finished tab open; this keeps the accepted ones as
// JSON lines in tab-opens/<UTC day>.jsonl of the repository's state directory. It never creates the state directory (a repository
// with no engine state on this host keeps no log), drops a record that fails the allowlist, and bounds the log: at most
// MAX_PER_DAY lines a day and KEEP_DAYS day files. The file system and the clock are injected, so tests run in memory.
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../shared/ignore.mjs";
import { MAX_PER_DAY, TAB_OPENS_DIR, dayFile, expiredDays, sanitizeTabOpen, tabOpenLags } from "../shared/tab-opens.mjs";
import { stateDirOf } from "./agents.ts";
import { rpcTimings, type RpcTimings } from "./rpc-timings.ts";

export type TabOpenFs = {
  isDir(dir: string): boolean;
  mkdir(dir: string): void;
  list(dir: string): string[];
  lines(file: string): number;
  append(file: string, line: string): void;
  remove(file: string): void;
};
type TabOpenDeps = { stateDir(repo: string): string | null; fs: TabOpenFs; now(): number; timings?: RpcTimings };

const nodeTabOpenFs: TabOpenFs = {
  isDir: (dir) => { try { return fs.statSync(dir).isDirectory(); } catch (e) { ignore("a missing state directory is no log", e); return false; } },
  mkdir: (dir) => void fs.mkdirSync(dir, { recursive: true }),
  list: (dir) => { try { return fs.readdirSync(dir); } catch (e) { ignore("a missing log folder lists nothing", e); return []; } },
  lines: (file) => {
    try { return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length; } catch (e) { ignore("a missing day file has no lines", e); return 0; }
  },
  append: (file, line) => fs.appendFileSync(file, line),
  remove: (file) => fs.rmSync(file, { force: true }),
};

export function createTabOpenLog(deps: TabOpenDeps) {
  // The line count of each day file this process wrote or read, so a write does not read the file again.
  const counts = new Map<string, number>();
  // The day each log folder was last pruned on: the first write of a UTC day deletes the day files past the keep window.
  const pruned = new Map<string, string>();

  // Returns true when the record was stored.
  return function recordTabOpen(repo: string, raw: unknown): boolean {
    const record = sanitizeTabOpen(raw, repo);
    if (!record) return false;
    const state = deps.stateDir(repo);
    if (!state || !deps.fs.isDir(state)) return false;
    const now = deps.now();
    // The server time of each RPC part: the matched handler time, or null (docs/board.md "Tab opens"). Only the server sets it.
    const served = deps.timings ? deps.timings.match(record.rpcs, tabOpenLags(raw), now) : record.rpcs.map(() => null);
    const stored = { ...record, rpcs: record.rpcs.map((p, i) => ({ ...p, serverMs: served[i] })) };
    const dir = path.join(state, TAB_OPENS_DIR);
    const name = dayFile(now);
    const file = path.join(dir, name);
    // A write that fails (no permission, a read-only or full disk) is no log: the RPC still answers ok, and the next record tries again.
    try {
      deps.fs.mkdir(dir);
      if (pruned.get(dir) !== name) {
        for (const old of expiredDays(deps.fs.list(dir), now)) {
          deps.fs.remove(path.join(dir, old));
          counts.delete(path.join(dir, old));
        }
        pruned.set(dir, name);
      }
      const n = counts.get(file) ?? deps.fs.lines(file);
      if (n >= MAX_PER_DAY) { counts.set(file, n); return false; }
      deps.fs.append(file, `${JSON.stringify({ at: new Date(now).toISOString(), ...stored })}\n`);
      counts.set(file, n + 1);
      return true;
    } catch (e) {
      ignore("a failed tab open write is no log", e);
      return false;
    }
  };
}

// The writer of the board server: the real state directory and file system.
export const recordTabOpen = createTabOpenLog({ stateDir: (repo) => stateDirOf(repo), fs: nodeTabOpenFs, now: () => Date.now(), timings: rpcTimings });
