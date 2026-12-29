// The board's warm read worker: one `apm-flow engine serve --stdio` child per checkout answers the panel's poll reads
// (live panel, merge queue, run pages, config view), so a poll starts no process (docs/design.md section 9). The child
// is the same CLI that `runCli` runs (`locateEngineCli`), started by `warm` at board server start (or on the first
// read) and ended only on `stop()`, a failure, a CLI change or removal from the `warm` list: no idle stop. When it fails, the request gets one restart, then one one-shot `runCli` run of the matching CLI arguments.
// Writes never come here. Every dependency is injected so test/apm-worker.test.ts drives it with fake streams.
import { readFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import { ignore } from "../shared/ignore.mjs";
import { isLoadFailure } from "./engine-host.ts";

type PanelPartOp = "panel-status" | "panel-inbox" | "panel-runs" | "panel-runtime" | "panel-sidebar";
export type WorkerOp = "panel-live" | PanelPartOp | "merge-queue" | "runs" | "config-view" | "config-page" | "permission-view" | "supervisor-summary";
export type RunsArgs = { all?: boolean; attention?: boolean; recentDays?: boolean; since?: string; before?: string; limit?: number };
type SupervisorSummaryArgs = { since?: string };
export type ReadArgs = RunsArgs | SupervisorSummaryArgs | Record<string, never>;

export const REQUEST_TIMEOUT_MS = 60_000;
const STDERR_KEEP = 4096;

// JSON from a CLI call, also when it exits non-zero after printing JSON stdout (e.g. `config --view` / `config --sources` with an invalid layer).
export async function parseCliJson(run: () => Promise<string>): Promise<unknown> {
  try {
    return JSON.parse(await run());
  } catch (e) {
    const out = (e as { stdout?: string })?.stdout;
    if (out) {
      try {
        return JSON.parse(out);
      } catch (parseError) {
        ignore("stdout is not JSON: the original error stands", parseError);
      }
    }
    throw e;
  }
}

// The CLI arguments that print the same JSON as the worker op: the one-shot fallback. `permission-view` falls back to the
// whole config view, which carries the same two keys in every kit that has the panel (the caller takes the keys it needs).
export function fallbackArgs(op: WorkerOp, args: ReadArgs = {}): string[] {
  if (op === "panel-live") return ["engine", "panel", "--live", "--json"];
  if (op.startsWith("panel-")) return ["engine", "panel", "--live", "--part", op.slice("panel-".length), "--json"];
  if (op === "merge-queue") return ["engine", "merge-queue", "--json"];
  if (op === "config-view" || op === "config-page" || op === "permission-view") return ["config", "--view", "--json"];
  if (op === "supervisor-summary") {
    const a = args as SupervisorSummaryArgs;
    return ["supervisor", "summary", "--json", ...(a.since !== undefined ? ["--since", a.since] : [])];
  }
  const a = args as RunsArgs;
  return [
    "engine", "runs", "--rows", "--json",
    ...(a.all ? ["--all"] : []),
    ...(a.attention ? ["--attention"] : []),
    ...(a.since ? ["--since", a.since] : []),
    ...(a.before ? ["--before", a.before] : []),
    ...(a.limit !== undefined ? ["--limit", String(a.limit)] : []),
  ];
}

// The version in the package.json of the package that holds `<package>/bin/apm-flow.mjs`, or null.
export function installedVersionOf(cli: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(path.join(path.dirname(cli), "..", "package.json"), "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch (e) {
    ignore("a CLI with no readable package.json has no version", e);
    return null;
  }
}

// The part of a child process the client uses.
export type WorkerChild = {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable | null;
  kill(): unknown;
  // "close" comes after the stdio streams end, so the stderr tail is complete.
  on(event: "close", fn: (code: number | null, signal: string | null) => void): unknown;
  on(event: "error", fn: (e: Error) => void): unknown;
};

export type ApmWorkerDeps = {
  spawn(bin: string, args: string[], opts: { cwd: string; env: Record<string, string | undefined> }): WorkerChild;
  // The CLI `runCli` would run (locateEngineCli), or null.
  locate(): Promise<string | null>;
  // The version of the installed package that holds this CLI file, or null.
  versionAt(cli: string): string | null;
  // One `runCli` process: stdout. A non-zero exit rejects with stdout attached.
  fallback(checkout: string, args: string[]): Promise<string>;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  log(message: string): void;
  execPath?: string;
  env?: Record<string, string | undefined>;
  requestTimeoutMs?: number;
};

type Pending = { resolve(json: unknown): void; reject(e: Error): void; timer: unknown };
type Worker = {
  child: WorkerChild;
  rl: readline.Interface;
  cli: string;
  version: string | null;
  pending: Map<number, Pending>;
  dead: boolean;
  stderr: string;
  hello: Promise<void> | null;
};

// A worker that failed to run the request (not a reply with ok:false, not a timeout): the request restarts, then falls back.
class WorkerGone extends Error {}
// The worker's own error reply: the request is wrong or the read failed, and a fallback would fail the same way.
class WorkerReply extends Error {}

export function createApmWorker(deps: ApmWorkerDeps) {
  const timeoutMs = deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const workers = new Map<string, Worker>();
  // Unique for this client, so no reply can match a request of an earlier worker.
  let nextId = 0;
  let stopped = false;
  // The checkouts of the newest `warm` call, or null before the first one (reads alone start workers then).
  let wanted: Set<string> | null = null;
  let runtime = deps.execPath ?? process.execPath;

  // Ends the worker: settles every request waiting on it, ends its stdin and kills it.
  function drop(w: Worker, why: Error) {
    if (w.dead) return;
    w.dead = true;
    for (const [checkout, x] of workers) if (x === w) workers.delete(checkout);
    for (const p of w.pending.values()) {
      deps.clearTimer(p.timer);
      p.reject(why);
    }
    w.pending.clear();
    try { w.rl.close(); } catch (e) { ignore("readline of a gone worker", e); }
    try { w.child.stdin.end(); } catch (e) { ignore("stdin of a gone worker", e); }
    try { w.child.kill(); } catch (e) { ignore("a worker that already exited", e); }
  }

  function send(w: Worker, op: string, args: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = deps.setTimer(() => {
        // One worker answers one request at a time: a stuck request blocks those behind it, so all of them end here.
        const e = new Error(`apm-flow engine serve ${op} timed out after ${Math.round(timeoutMs / 1000)} s`);
        const mine = w.pending.get(id);
        if (mine) {
          w.pending.delete(id);
          mine.reject(e);
        }
        // A plain error, not WorkerGone: a timeout starts no restart and no fallback for any of them.
        drop(w, new Error("worker stopped: a request timed out"));
      }, timeoutMs);
      w.pending.set(id, { resolve, reject, timer });
      try {
        w.child.stdin.write(`${JSON.stringify({ id, op, args })}\n`);
      } catch (e) {
        drop(w, new WorkerGone(`worker stdin: ${(e as Error).message}`));
      }
    });
  }

  function start(checkout: string, cli: string): Worker {
    const env = { ...(deps.env ?? process.env), ELECTRON_RUN_AS_NODE: "1" };
    const child = deps.spawn(runtime, [cli, "engine", "serve", "--stdio"], { cwd: checkout, env });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const w: Worker = { child, rl, cli, version: null, pending: new Map(), dead: false, stderr: "", hello: null };
    workers.set(checkout, w);
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let reply: { id?: unknown; ok?: boolean; json?: unknown; error?: unknown };
      try {
        reply = JSON.parse(line);
      } catch (e) {
        deps.log(`apm worker: a line that is not JSON: ${line.slice(0, 120)} (${(e as Error).message})`);
        return;
      }
      const p = typeof reply.id === "number" ? w.pending.get(reply.id) : undefined;
      if (!p) return;
      w.pending.delete(reply.id as number);
      deps.clearTimer(p.timer);
      if (reply.ok) p.resolve(reply.json);
      else p.reject(new WorkerReply(String(reply.error ?? "apm-flow engine serve failed")));
    });
    child.stderr?.on("data", (d: Buffer | string) => { w.stderr = (w.stderr + String(d)).slice(-STDERR_KEEP); });
    child.on("error", (e) => {
      // The runtime cannot start (as in runCli): the restart of this request, and every later worker, use `node` from PATH.
      const code = (e as { code?: string }).code;
      if ((code === "ENOENT" || code === "EACCES") && runtime !== "node") runtime = "node";
      drop(w, new WorkerGone(`worker: ${e.message}`));
    });
    // A child that exited fails a later write or end() with EPIPE as an 'error' event, which no try/catch sees.
    child.stdin.on("error", (e) => drop(w, new WorkerGone(`worker stdin: ${e.message}`)));
    child.on("close", (code, signal) => {
      // The install-in-progress exit is a plain restart, then the fallback (runCli moves to the bundled copy itself).
      const why = isLoadFailure({ code: code ?? undefined, stderr: w.stderr }) ? "the package is being reinstalled" : `exited (${code ?? signal})`;
      drop(w, new WorkerGone(`worker ${why}`));
    });
    return w;
  }

  // The live worker of the checkout for the CLI now located; a changed CLI path or installed version replaces it.
  async function workerFor(checkout: string): Promise<Worker> {
    const cli = await deps.locate();
    if (!cli) throw new WorkerGone("apm-flow not found");
    if (stopped) throw new WorkerGone("the board server stopped");
    const have = workers.get(checkout);
    if (have && !have.dead) {
      if (have.cli === cli && (have.version === null || deps.versionAt(cli) === have.version)) return have;
      drop(have, new WorkerGone("the CLI changed"));
    }
    const w = start(checkout, cli);
    // `hello` first: its version is what a later install is compared with.
    w.hello = send(w, "hello", {}).then((r) => { w.version = String((r as { version?: unknown }).version ?? "") || null; });
    return w;
  }

  async function viaWorker(checkout: string, op: WorkerOp, args: ReadArgs): Promise<unknown> {
    const w = await workerFor(checkout);
    await w.hello;
    return send(w, op, args);
  }

  async function read(checkout: string, op: WorkerOp, args: ReadArgs = {}): Promise<unknown> {
    if (!stopped) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return await viaWorker(checkout, op, args);
        } catch (e) {
          // An older `engine serve` does not know a newer op, and a restart would not help. The page read of such a worker is
          // `config-view`, which also carries the lists (the schema drops them). Any other new op takes the one-shot CLI.
          const unknownOp = e instanceof WorkerReply && e.message === `unknown op ${op}`;
          if (unknownOp && op === "config-page") return read(checkout, "config-view", args);
          if (op === "runs" && (args as RunsArgs).recentDays && e instanceof WorkerReply && e.message === "runs: unknown arg recentDays") {
            const { recentDays: _dropped, ...compat } = args as RunsArgs;
            return read(checkout, "runs", compat);
          }
          if (unknownOp) {
            deps.log(`apm worker: ${(e as Error).message}; one-shot run`);
            break;
          }
          if (!(e instanceof WorkerGone)) throw e;
          deps.log(`apm worker: ${e.message}${attempt ? "; one-shot run" : "; restarting"}`);
        }
      }
    }
    return parseCliJson(() => deps.fallback(checkout, fallbackArgs(op, args)));
  }

  return {
    // Starts a worker for each checkout ahead of the first read and ends the worker of any checkout not listed.
    // A failure is logged and never thrown: the next read starts the worker again or takes the one-shot run.
    async warm(checkouts: string[]): Promise<void> {
      if (stopped) return;
      // The newest list wins: a start that an older, slower call finishes later is ended below.
      const keep = (wanted = new Set(checkouts));
      for (const [checkout, w] of [...workers]) {
        if (!keep.has(checkout)) drop(w, new WorkerGone("repository no longer configured"));
      }
      await Promise.all(checkouts.map(async (checkout) => {
        try {
          const w = await workerFor(checkout);
          if (wanted && !wanted.has(checkout)) drop(w, new WorkerGone("repository no longer configured"));
          await w.hello;
        } catch (e) {
          deps.log(`apm worker: warm start failed for a repository: ${(e as Error).message}`);
        }
      }));
    },
    read,
    // Ends every worker; a later read uses the one-shot fallback and spawns none.
    stop() {
      stopped = true;
      for (const w of [...workers.values()]) drop(w, new WorkerGone("the board server stopped"));
    },
    workerCount: () => workers.size,
  };
}
