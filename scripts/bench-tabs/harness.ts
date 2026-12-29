// The board server's read path without Paseo (docs/development.md "Tab open benchmark"). `openSession` builds the read
// objects the way index.server.ts does (its `createStats`, `createApmWorker`, `createApm`, `createDocs` blocks and the
// `server.handle(...)` read handlers), from the modules under `root`: the tree or a worktree of a base ref. Each entry of
// `readsOf` runs one read of scripts/bench-tabs/reads.mjs to its first value. A module, an export or a method of a server
// object that the ref lacks gives a `Missing` error, which the runner reports as n/a.
//
// This file runs in the child process that run.mjs starts, once per cold run. It imports nothing from @getpaseo/plugin;
// the server modules it loads under `root` may.
import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

/** A read that the root under test does not have: n/a in the table, not a failure. */
export class Missing extends Error {}

// The server modules are loaded by path from a root that can be an older commit, so their exports are typed loosely here.
type Fn = (...args: unknown[]) => unknown;
type Mod = Record<string, Fn>;
type Obj = Record<string, Fn>;

// `workers` is how many warm workers are alive now: 0 after a worker read means the reads went through the one-run fallback.
// A read resolves with the value that goes on the wire (an RPC answer or the first pushed event); child.ts counts its bytes.
type Session = { readsOf: Record<string, () => Promise<unknown>>; workers(): number; log: string[]; stop(): void };
export type Target = { root: string; cli: string; repo: string; checkout: string };

/** The UTF-8 bytes of the JSON text of a value; a value with no JSON text (undefined) is 0 bytes. */
export const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");

// A watch settles at its first pushed event; a read error that the panel reports in the event counts as a failure.
async function firstEvent(start: (push: (e: unknown) => void, signal: AbortSignal) => Promise<void>): Promise<unknown> {
  const ctl = new AbortController();
  try {
    return await new Promise<unknown>((resolve, reject) => {
      const done = (e: unknown) => {
        const error = (e as { error?: unknown } | null)?.error;
        if (typeof error === "string" && error) reject(new Error(error));
        else resolve(e);
      };
      start(done, ctl.signal).catch(reject);
    });
  } finally {
    ctl.abort();
  }
}

export async function openSession(t: Target): Promise<Session> {
  const load = async (file: string): Promise<Mod> => {
    const full = path.join(t.root, file);
    try {
      return await import(pathToFileURL(full).href);
    } catch (e) {
      if ((e as { code?: string }).code === "ERR_MODULE_NOT_FOUND" && String((e as Error).message).includes(full)) throw new Missing(`${file} does not exist`);
      throw e;
    }
  };
  // A function of a loaded module or of an object that a module built. Bound to its owner, so a method keeps `this`.
  const need = <T>(owner: Mod | Obj | null | undefined, name: string, file: string): T => {
    const fn = owner?.[name];
    if (typeof fn !== "function") throw new Missing(`${file} has no ${name}`);
    return fn.bind(owner) as unknown as T;
  };
  const [config, contracts, gh, board, statsMod, docsMod, apmMod, workerMod, lineMod, hostMod, logic, workflowMod] = await Promise.all([
    load("server/config.ts"), load("shared/contracts.ts"), load("server/gh.ts"), load("server/board.ts"), load("server/stats.ts"), load("server/docs.ts"),
    load("server/apm.ts"), load("server/apm-worker.ts"), load("server/line.ts"), load("server/engine-host.ts"), load("server/logic.ts"), load("server/workflow.ts"),
  ]);

  // The settings store of the plugin, fixed to one repository. The statsCheckouts entry makes the stats read find the checkout
  // without a Paseo workspace list.
  const { settingsSchema } = contracts as unknown as { settingsSchema: { parse(x: unknown): unknown } };
  const values = settingsSchema.parse({ repos: [t.repo], statsCheckouts: { [t.repo]: t.checkout } });
  need<(store: unknown) => void>(config, "useStore", "server/config.ts")({ read: async () => ({ status: "ok", values }) });
  // index.server.ts starts these reads when the plugin loads, before any tab opens (a ref without it starts none).
  if (typeof board.warmListReads === "function") board.warmListReads();

  const workerLog: string[] = [];
  const remoteOf = async (cwd: string) => {
    try {
      return logic.remoteRepo((await run("git", ["-C", cwd, "remote", "get-url", "origin"])).stdout);
    } catch {
      return null;
    }
  };
  const runCli = (checkout: string, args: string[]) => hostMod.runCli(checkout, args, { cli: t.cli, log: () => {} }) as Promise<{ stdout: string }>;

  // index.server.ts `createApmWorker` and `createApm` (the poll reads through the warm worker, the line from this process).
  const worker = need<(deps: unknown) => Obj>(workerMod, "createApmWorker", "server/apm-worker.ts")({
    spawn: (bin: string, args: string[], opts: object) => spawn(bin, args, { ...opts, stdio: ["pipe", "pipe", "pipe"] }),
    locate: async () => t.cli,
    versionAt: workerMod.installedVersionOf,
    fallback: async (checkout: string, args: string[]) => (await runCli(checkout, args)).stdout,
    setTimer: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimer: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
    log: (m: string) => workerLog.push(m),
  });
  // Older refs without the `supervisor-summary` worker op keep the one-shot CLI path so `--ref` measures their real cost.
  const workerHasSupervisor = typeof workerMod.fallbackArgs === "function" && (workerMod.fallbackArgs("supervisor-summary", { since: "1d" }) as string[])[0] === "supervisor";
  // index.server.ts `createStats`: titles and closing issues are not asked (the Stats view asks for no issue rows).
  const stats = need<(deps: unknown) => Obj>(statsMod, "createStats", "server/stats.ts")({
    settings: config.readSettings,
    remoteOf,
    primaryOf: statsMod.primaryOf,
    registry: () => need<() => unknown>(statsMod, "readRepoRegistry", "server/stats.ts")(),
    run: (cwd: string, window: string) => need<(cwd: string, window: string, cli: string) => unknown>(statsMod, "runBundled", "server/stats.ts")(cwd, window, t.cli),
    supervisor: workerHasSupervisor
      ? (cwd: string, sinceIso: string) => need<(c: string, op: string, a?: unknown) => unknown>(worker, "read", "server/apm-worker.ts worker")(cwd, "supervisor-summary", { since: sinceIso })
      : (cwd: string, sinceIso: string) => need<(cwd: string, sinceIso: string, cli?: string | null) => Promise<string>>(statsMod, "runSupervisorSummary", "server/stats.ts")(cwd, sinceIso, t.cli),
    titles: async () => ({}),
    closingIssues: async () => [],
    now: Date.now,
    // The saved read the board keeps (a ref before it has none, and its Stats open waits for the CLI).
    ...(typeof statsMod.fileSavedReads === "function" ? { saved: statsMod.fileSavedReads() } : {}),
  });
  // No Paseo workspaces: the settings entry above answers first.
  const paseo = { workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } };
  // The board finds the checkout on every read (settings read, then git rev-parse); so do these reads.
  const checkoutOf = async (): Promise<string | null> => (await need<(p: unknown, repo: string) => Promise<unknown>>(stats, "checkout", "server/stats.ts stats")(paseo, t.repo)) as string | null;
  const apm = need<(deps: unknown) => Obj>(apmMod, "createApm", "server/apm.ts")({
    checkoutOf,
    host: () => null,
    cli: async (checkout: string, args: string[]) => (await runCli(checkout, args)).stdout,
    read: (checkout: string, op: string, args?: unknown) => need<(c: string, op: string, a?: unknown) => unknown>(worker, "read", "server/apm-worker.ts worker")(checkout, op, args),
    checkRepo: gh.checkRepo,
    login: gh.whoami,
    nudge: () => {},
    now: Date.now,
    setTimer: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimer: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
    // The For you read: the PR list as index.server.ts reads it. The engine records come from the Paseo agents, which
    // the script does not connect to, so they are empty (the same reads run; only the placement facts are fewer).
    prs: async (repo: string) => ((await need<(fresh: boolean, repo: string) => Promise<unknown>>(board, "listPrs", "server/board.ts")(false, repo)) as { items: unknown[] }).items,
    records: () => ({ bindings: new Map(), reviews: new Map() }),
    line:need<(deps: unknown) => Obj>(lineMod, "createLineReader", "server/line.ts")(need<(run: unknown, log: unknown) => unknown>(lineMod, "fsLineDeps", "server/line.ts")(
      async (_repo: string, args: string[]) => {
        const checkout = await checkoutOf();
        if (!checkout) throw new Error(`No checkout of ${t.repo} on this host.`);
        return JSON.parse((await runCli(checkout, args)).stdout);
      },
      () => {},
    )),
  });

  // index.server.ts `createDocs`, as written there.
  const docs = need<(deps: unknown) => Obj>(docsMod, "createDocs", "server/docs.ts")({
    tracked: async (cwd: string) => (await run("git", ["-C", cwd, "ls-files", "-z", "--", "*.md"], { maxBuffer: 64 * 1024 * 1024, encoding: "buffer" })).stdout,
    realpath,
    open: async (p: string) => {
      const h = await open(p, constants.O_RDONLY | constants.O_NONBLOCK);
      const s = await h.stat({ bigint: true });
      return {
        isFile: s.isFile(), id: `${s.dev}:${s.ino}`, close: () => h.close(),
        read: async (max: number) => { const buf = Buffer.alloc(max); let n = 0; for (;;) { const { bytesRead } = await h.read(buf, n, max - n, null); if (!bytesRead) break; n += bytesRead; if (n >= max) break; } return buf.subarray(0, n); },
      };
    },
    idOf: async (p: string) => { const s = await stat(p, { bigint: true }); return `${s.dev}:${s.ino}`; },
    toplevel: async (cwd: string) => (await run("git", ["-C", cwd, "rev-parse", "--show-toplevel"])).stdout.trim() || null,
    remote: remoteOf,
    join: path.join,
  });

  // A method of an object that a module built, looked up in the read, so one missing method only fails its own read.
  const aw = (name: string) => need<(...a: unknown[]) => Promise<unknown>>(apm, name, "server/apm.ts apm");
  const part = (p: "status" | "inbox" | "runs" | "runtime", opts?: { compact?: boolean }) =>
    () => firstEvent((push, signal) => aw("watch")(t.repo, p, push, signal, opts) as Promise<void>);
  // The same arguments as the client: Stats asks for no issue rows, the history pages start at the first page.
  // Each read returns what its handler in index.server.ts sends, so the bytes match the wire: whoami, boardPrs, boardIssues
  // and docsList reshape the server answer there, and the same shape is built here.
  const readsOf: Record<string, () => Promise<unknown>> = {
    engineStatus: part("status", { compact: true }),
    inbox: part("inbox", { compact: true }),
    runsFeed: part("runs", { compact: true }),
    runtimeFeed: part("runtime", { compact: true }),
    // The For you model: the PR list joined with the inbox and runs parts (server/apm.ts watchForYou).
    forYouFeed: () => firstEvent((push, signal) => aw("watchForYou")(t.repo, push, signal, { compact: true }) as Promise<void>),
    // The client sends dayStart (midnight); the handler (apm.ts sidebarHandler) lists the configured repositories.
    sidebarSummary: () => firstEvent((push, signal) => aw("watchSidebar")([t.repo], new Date().setHours(0, 0, 0, 0), push, signal) as Promise<void>),
    whoami: async () => ({ user: await need<() => Promise<unknown>>(gh, "cachedLogin", "server/gh.ts")(), error: null }),
    boardPrs: async () => {
      const { items, errors, supervisors, repos } = await need<(fresh?: boolean, repo?: string) => Promise<Record<string, unknown>>>(board, "listPrs", "server/board.ts")(false, t.repo);
      return { prs: items, repos, errors, supervisors };
    },
    boardPrPreview: async () => need<(repo: string) => Promise<unknown>>(board, "prPreview", "server/board.ts")(t.repo),
    boardIssuePreview: async () => need<(repo: string) => Promise<unknown>>(board, "issuePreview", "server/board.ts")(t.repo),
    boardIssues: async () => {
      const { items, errors, states, repoStates, blocked, blockedLabels, supervisors, repos } = await need<(repo?: string) => Promise<Record<string, unknown>>>(board, "listIssues", "server/board.ts")(t.repo);
      return { issues: items, repos, errors, states, repoStates, blocked, blockedLabels, supervisors };
    },
    attentionPage: async () => aw("attentionPage")(t.repo),
    runsPage: async () => aw("runsPage")(t.repo),
    lineAt: async () => aw("lineAt")(t.repo),
    agentStats: async () => {
      const r = await need<(p: unknown, a: unknown) => Promise<unknown>>(stats, "agentStats", "server/stats.ts stats")(paseo, { repo: t.repo, window: "7d", issues: { offset: 0, limit: 0 } }) as { status: string; message: string };
      if (r.status === "error") throw new Error(r.message);
      if (r.status === "no-checkout") throw new Error("no checkout for the stats read");
      return r;
    },
    statsCheckouts: async () => need<(p: unknown) => Promise<unknown>>(stats, "checkouts", "server/stats.ts stats")(paseo),
    supervisorSummary: async () => {
      const r = await need<(p: unknown, a: unknown) => Promise<unknown>>(stats, "supervisorSummary", "server/stats.ts stats")(paseo, { repo: t.repo }) as { status: string; message: string };
      if (r.status === "error") throw new Error(r.message);
      if (r.status === "no-checkout") throw new Error("no checkout for the supervisor summary read");
      return r;
    },
    // index.server.ts docsCheckout: the checkout is found, then checked against the repository.
    docsList: async () => {
      const docsCheckout = need<(c: string | null, repo: string) => Promise<unknown>>(docs, "checkout", "server/docs.ts docs");
      const docsList = need<(c: string) => Promise<unknown>>(docs, "list", "server/docs.ts docs");
      const checkout = (await docsCheckout(await checkoutOf(), t.repo)) as string | null;
      if (!checkout) throw new Error(`No checkout of ${t.repo} on this host.`);
      return { status: "ok", files: await docsList(checkout) };
    },
    configGet: async () => aw("config")(t.repo),
    permissionsGet: async () => aw("permissions")(t.repo),
    // The handler reads the workflow cache: the first open reads GitHub, a warm open does not. A ref from before
    // `readWorkflows` cleared the cache on every open, so it keeps that path and a `--ref` run times its real cost.
    repoWorkflows: async () => {
      if (typeof workflowMod.readWorkflows === "function") {
        return (workflowMod.readWorkflows as (repos: string[], fresh?: boolean) => Promise<unknown>)([t.repo]);
      }
      if (typeof workflowMod.clearWorkflowCache === "function") workflowMod.clearWorkflowCache();
      return need<(repos: string[]) => Promise<unknown>>(workflowMod, "allWorkflows", "server/workflow.ts")([t.repo]);
    },
  };
  return { readsOf, workers: () => (typeof worker.workerCount === "function" ? (worker.workerCount() as number) : -1), log: workerLog, stop: () => { if (typeof worker.stop === "function") worker.stop(); } };
}
