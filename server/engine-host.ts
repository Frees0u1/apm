// The engine host (docs/architecture-v2/03 sections 3.1 and 3.5): one engine per repository selected in the board's
// settings, each ticking on its own timer every engine.intervalSeconds (default 30 s). A tick is the bundled
// `apm-flow engine tick --paseo --json`, run in the repository's checkout: the engine is the CLI's library, which the
// plugin bundle cannot import (test/plugin-boundary.test.ts), and a child process keeps a slow or crashing tick out
// of the board's process. It opens its own daemon connection (spike S1). A repository whose tick fails (no checkout,
// an invalid config, a failed step) records its error and is tried again after its interval; it never delays another
// repository. Hook events only nudge an early tick: the tick itself lists agents by label.
// Dependencies are injected so test/engine-host.test.ts drives it with fakes and a fake clock.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { locateCli } from "./stats.ts";

export type HostTick = { skipped?: string; errors: { step: string; error: string }[]; health?: { intervalSeconds?: number } | null };

export type EngineHostDeps = {
  // The repositories selected in the board's settings (owner/name).
  repos(): Promise<string[]>;
  // The local checkout of a repository on this host, or null when there is none.
  checkoutOf(repo: string): Promise<string | null>;
  // One tick of the repository whose checkout this is (a fresh config each time, so a profile switch applies).
  tick(checkout: string): Promise<HostTick>;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  now(): number;
  log(message: string): void;
  // How soon a nudge ticks (default 2 s), and how often the repository list is re-read (default 60 s).
  nudgeMs?: number;
  syncMs?: number;
};

export type RepoState = { repo: string; checkout: string | null; running: boolean; lastTick: number | null; error: string | null; nextAt: number | null };

export const DEFAULT_INTERVAL_MS = 30_000;

export function createEngineHost(deps: EngineHostDeps) {
  const nudgeMs = deps.nudgeMs ?? 2_000;
  const syncMs = deps.syncMs ?? 60_000;
  const repos = new Map<string, RepoState & { timer: unknown; again: boolean }>();
  let syncTimer: unknown = null;
  let stopped = true;

  const schedule = (r: RepoState & { timer: unknown }, ms: number) => {
    if (stopped) return;
    if (r.timer) deps.clearTimer(r.timer);
    r.nextAt = deps.now() + ms;
    r.timer = deps.setTimer(() => void run(r.repo), ms);
  };

  async function run(repo: string) {
    const r = repos.get(repo);
    if (!r || stopped) return;
    r.timer = null;
    if (r.running) {
      r.again = true;
      return;
    }
    r.running = true;
    let interval = DEFAULT_INTERVAL_MS;
    try {
      r.checkout = await deps.checkoutOf(repo);
      if (!r.checkout) throw new Error(`no local checkout of ${repo} on this host`);
      const res = await deps.tick(r.checkout);
      interval = Math.max(5, res.health?.intervalSeconds || 30) * 1000;
      r.error = res.skipped ? null : res.errors.length ? res.errors.map((e) => `${e.step}: ${e.error}`).join("; ") : null;
      r.lastTick = deps.now();
    } catch (e) {
      r.error = (e as Error).message ?? String(e);
    } finally {
      r.running = false;
    }
    if (r.error) deps.log(`engine ${repo}: ${r.error}`);
    if (!repos.has(repo)) return;
    schedule(r, r.again ? nudgeMs : interval);
    r.again = false;
  }

  // Adds an engine for each newly selected repository and stops those no longer selected.
  async function sync() {
    let list: string[];
    try {
      list = await deps.repos();
    } catch (e) {
      deps.log(`engine host: could not read the settings: ${(e as Error).message}`);
      list = [...repos.keys()];
    }
    // stop() may have run while the settings were read.
    if (stopped) return;
    for (const [repo, r] of repos) {
      if (list.includes(repo)) continue;
      if (r.timer) deps.clearTimer(r.timer);
      repos.delete(repo);
    }
    for (const repo of list) {
      if (repos.has(repo)) continue;
      const r = { repo, checkout: null, running: false, lastTick: null, error: null, nextAt: null, timer: null, again: false };
      repos.set(repo, r);
      schedule(r, 0);
    }
    if (!stopped) syncTimer = deps.setTimer(() => void sync(), syncMs);
  }

  return {
    async start() {
      if (!stopped) return;
      stopped = false;
      await sync();
    },
    stop() {
      stopped = true;
      if (syncTimer) deps.clearTimer(syncTimer);
      for (const r of repos.values()) if (r.timer) deps.clearTimer(r.timer);
      repos.clear();
    },
    // A hint that something changed (a turn ended, an agent closed, a permission request): tick soon, without waiting
    // for the interval. A tick already running ticks again right after.
    nudge() {
      for (const r of repos.values()) {
        if (r.running) r.again = true;
        else if (r.nextAt === null || r.nextAt - deps.now() > nudgeMs) schedule(r, nudgeMs);
      }
    },
    status(): RepoState[] {
      return [...repos.values()].map(({ repo, checkout, running, lastTick, error, nextAt }) => ({ repo, checkout, running, lastTick, error, nextAt }));
    },
  };
}

/* ---------- The real tick (index.server.ts) ---------- */

const execFileP = promisify(execFile);
export const TICK_TIMEOUT_MS = 10 * 60_000;

// The JSON `engine tick --json` printed, or an error with its last line of stderr. Exit 1 (a step failed) still
// printed the result, whose errors name the step.
export function parseTick(stdout: string, stderr = ""): HostTick {
  try {
    const r = JSON.parse(stdout) as HostTick;
    if (r && Array.isArray(r.errors)) return r;
  } catch {}
  const line = stderr.trim().split("\n").filter(Boolean).at(-1) ?? "apm-flow engine tick printed no result";
  throw new Error(line.replace(/^apm-flow:\s*/, ""));
}

// Runs the bundled apm-flow in a checkout with this process's runtime (as runBundled does for stats): the board's one
// way into the engine and ConfigStore, which the plugin bundle cannot import. Resolves with stdout and stderr; a
// non-zero exit rejects with its last line of stderr, with stdout attached (an engine tick prints its result either way).
export async function runCli(checkout: string, args: string[], { cli: given = null, timeout = 60_000 }: { cli?: string | null; timeout?: number } = {}): Promise<{ stdout: string; stderr: string }> {
  const cli = given ?? (await locateCli());
  if (!cli) throw new Error("Couldn't find the board's bundled apm-flow (bin/apm-flow.mjs).");
  const opts = { cwd: checkout, timeout, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } };
  const attempt = (bin: string) => execFileP(bin, [cli, ...args], opts);
  try {
    return await attempt(process.execPath).catch((e: { code?: string }) => (e.code === "ENOENT" || e.code === "EACCES" ? attempt("node") : Promise.reject(e)));
  } catch (e) {
    const err = e as { killed?: boolean; stdout?: string; stderr?: string; message: string };
    if (err.killed) throw Object.assign(new Error(`apm-flow ${args[0]} timed out after ${Math.round(timeout / 1000)} s`), { stdout: err.stdout ?? "" });
    const line = (err.stderr || err.message).trim().split("\n").filter(Boolean).at(-1) ?? err.message;
    throw Object.assign(new Error(line.replace(/^apm-flow:\s*/, "")), { stdout: err.stdout ?? "", stderr: err.stderr ?? "" });
  }
}

// Runs the bundled CLI's tick in the checkout.
export async function runEngineTick(checkout: string, given?: string | null): Promise<HostTick> {
  try {
    const r = await runCli(checkout, ["engine", "tick", "--paseo", "--json"], { cli: given, timeout: TICK_TIMEOUT_MS });
    return parseTick(r.stdout, r.stderr);
  } catch (e) {
    const err = e as Error & { stdout?: string };
    if (/timed out/.test(err.message)) throw new Error(`apm-flow engine tick timed out after ${TICK_TIMEOUT_MS / 60_000} min`);
    return parseTick(err.stdout ?? "", err.message);
  }
}
