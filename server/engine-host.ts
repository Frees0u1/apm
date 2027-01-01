// The engine host: one engine per repository selected in the board's
// settings, each ticking on its own timer every engine.intervalSeconds (default 30 s). A tick is the bundled
// `apm-flow engine tick --paseo --json`, run in the repository's checkout: the engine is the CLI's library, which the
// plugin bundle cannot import (test/plugin-boundary.test.ts), and a child process keeps a slow or crashing tick out
// of the board's process. It opens its own daemon connection. A repository whose tick fails (no checkout,
// an invalid config, a failed step) records its error and is tried again after its interval; it never delays another
// repository. Hook events only nudge an early tick: the tick itself lists agents by label.
// Dependencies are injected so test/engine-host.test.ts drives it with fakes and a fake clock.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { ignore } from "../shared/ignore.mjs";
import { sameName } from "../shared/helpers.mjs";
import { skillsDriftTexts } from "../shared/skills-drift.mjs";
import { INSTALL_IN_PROGRESS_EXIT, INSTALL_IN_PROGRESS_MARKER } from "../shared/install-marker.mjs";
import { locateCli, locateEngineCli, moduleDir } from "./stats.ts";

export function readOnDiskVersion(): string | null {
  try {
    const dir = moduleDir(import.meta.url);
    if (!dir) return null;
    const pkgPath = path.join(dir, "..", "package.json");
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch (e) {
    ignore("a missing or broken package.json has no version", e);
    return null;
  }
}

export type HostTick = { skipped?: string; errors: { step: string; error: string }[]; health?: { intervalSeconds?: number; minTickGapSeconds?: number; cliVersion?: string | null; configWarnings?: string[]; skillsDrift?: (string | { provider?: string; scope?: string; count?: number; installed?: string; cli?: string; detail?: string })[] } | null };
// webhook: verified deliveries that work; no-webhook: none, or the webhook needs repair; forced: a fresh read is due now.
type SnapshotMode = "webhook" | "no-webhook" | "forced";
export type TickOptions = { snapshotMaxAgeSec?: number; snapshotMode?: SnapshotMode };
// The environment variable that carries the mode to the child tick (workflow/lib/engine/snapshot-policy.mjs SNAPSHOT_MODE_ENV).
const SNAPSHOT_MODE_ENV = "APM_SNAPSHOT_MODE";
const modeOf = (forced: boolean, maxAgeSec: number): SnapshotMode => {
  if (forced) return "forced";
  return maxAgeSec > 0 ? "webhook" : "no-webhook";
};
export type NudgeOptions = { refreshGithub?: boolean; signal?: boolean };

export type EngineHostDeps = {
  // The repositories selected in the board's settings (owner/name).
  repos(): Promise<string[]>;
  // The local checkout of a repository on this host, or null when there is none.
  checkoutOf(repo: string): Promise<string | null>;
  // One tick of the repository whose checkout this is (a fresh config each time, so a profile switch applies).
  tick(checkout: string, opts?: TickOptions): Promise<HostTick>;
  // The fast path for a permission request: `apm-flow engine broker --paseo` in the checkout, no GitHub call. Optional.
  broker?(checkout: string, agentId?: string): Promise<unknown>;
  // How long requests of one repository coalesce before the broker runs (default 50 ms).
  brokerMs?: number;
  // When > 0 (this repository receives live webhook deliveries that work), its ticks reuse cached snapshot.json up to this
  // age, except the nudged tick and the first tick RECHECK_MS or more after the delivery (a read that lagged behind it is repeated once).
  // A CLI with the snapshot policy takes the mode from the host (> 0: webhook, 0: no-webhook) and reuses the snapshot for
  // as long as its policy says; this age is the fixed reuse of an older CLI.
  snapshotMaxAgeSec?: (repo: string) => number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  now(): number;
  log(message: string): void;
  // Called when a tick of the repository ends, whatever its result (the Agents line's push).
  onTick?(repo: string): void;
  // How soon a nudge ticks (default 2 s; never sooner than the minimum gap after the last tick), and how often the repository list is re-read (default 60 s).
  nudgeMs?: number;
  syncMs?: number;
  // The least time between two forced snapshot refreshes (default FORCED_REFRESH_MIN_MS).
  refreshMinMs?: number;
  // The same for a signal delivery's refresh (default SIGNAL_REFRESH_MIN_MS).
  signalRefreshMinMs?: number;
  // Optional version-drift detection: the running plugin's version and the plugin's on-disk version (a reload is due).
  pluginVersion?: string | null;
  expectedVersion?: () => string | null;
};

export type RepoState = { repo: string; checkout: string | null; running: boolean; lastTick: number | null; error: string | null; nextAt: number | null };

export const DEFAULT_INTERVAL_MS = 30_000;
// The least time between the end of one tick of a repository and the start of the next (engine.minTickGapSeconds; this is its default).
const DEFAULT_MIN_TICK_GAP_MS = 10_000;
// While the GitHub webhook listener is up and works, ticks reuse the cached snapshot for up to 10 min (an idle repository's
// CLI policy may extend that: snapshot-policy.mjs) unless a delivery nudges a refresh. The webhook's health decides: a webhook
// that needs repair counts as none (index.server.ts).
// A delivery also promises a second fresh read this long after it, for a read that lagged behind GitHub's own delivery.
export const RECHECK_MS = 10_000;
export const LIVE_SNAPSHOT_MAX_AGE_SEC = 10 * 60;
// A forced refresh (a webhook delivery, a board action) refetches the snapshot at most this often: a busy repository
// sends many deliveries a minute (CI check runs above all), and a fresh snapshot costs ~30 GraphQL points, so one per
// delivery spent the App's 5,000 an hour. Deliveries inside the window share the next refresh; none is lost.
export const FORCED_REFRESH_MIN_MS = 60_000;
// A signal delivery (an issue or PR closed, a CI run completed on main or a PR head) can clear a recorded wait, so its
// refresh has this shorter limit. Only those deliveries are signals, which keeps the GraphQL spend bounded.
export const SIGNAL_REFRESH_MIN_MS = 10_000;
export const URGENT_MAX = 6;
export const URGENT_WINDOW_MS = 5 * 60_000;

export function createEngineHost(deps: EngineHostDeps) {
  const nudgeMs = deps.nudgeMs ?? 2_000;
  const syncMs = deps.syncMs ?? 60_000;
  const brokerMs = deps.brokerMs ?? 50;
  const brokering = new Map<string, { timer: unknown; again: boolean; running: boolean; pass?: () => Promise<void> }>();
  const refreshMinMs = deps.refreshMinMs ?? FORCED_REFRESH_MIN_MS;
  const repos = new Map<string, RepoState & { timer: unknown; lastEnded: number | null; gapMs: number; again: boolean; refresh: boolean; urgent: boolean; urgentAt: number[]; recheckAt: number | null; lastForced: number | null; lastLoggedError: string | null; repeatCount: number; lastLoggedDrift: string | null; lastLoggedConfig: string | null }>();
  const signalRefreshMinMs = deps.signalRefreshMinMs ?? SIGNAL_REFRESH_MIN_MS;
  // The least time since the last forced refresh before the next one: a signal delivery (urgent) has the shorter limit.
  // A busy repository's CI would keep the short limit going all day, so only URGENT_MAX signal refreshes fit in any
  // URGENT_WINDOW_MS; past that a signal waits the normal limit, which bounds the GraphQL spend to today's.
  const urgentOk = (r: { urgentAt: number[] }) => {
    const from = deps.now() - URGENT_WINDOW_MS;
    r.urgentAt = r.urgentAt.filter((t) => t > from);
    return r.urgentAt.length < URGENT_MAX;
  };
  const limitOf = (r: { urgent: boolean; urgentAt: number[] }) => (r.urgent && urgentOk(r) ? Math.min(signalRefreshMinMs, refreshMinMs) : refreshMinMs);
  let syncTimer: unknown = null;
  let stopped = true;
  // Ticks and broker passes in flight: stop() waits for them.
  const active = new Set<Promise<unknown>>();
  const track = (p: Promise<unknown>) => {
    active.add(p);
    void p.finally(() => active.delete(p));
  };

  // The running plugin is older than the one on disk (a plugin update that no reload has applied yet). The board code runs
  // as it was loaded and the ticks go on, so this is a warning, logged once for each on-disk version and again when it clears.
  let loggedPluginDrift: string | null = null;
  const checkPluginDrift = () => {
    const expected = deps.expectedVersion?.() ?? null;
    if (deps.pluginVersion && expected && deps.pluginVersion !== expected) {
      if (loggedPluginDrift !== expected) {
        deps.log(`engine host: version drift (plugin ${deps.pluginVersion}, on disk ${expected}); ticks go on; run \`paseo plugin reload apm\``);
        loggedPluginDrift = expected;
      }
    } else if (loggedPluginDrift) {
      deps.log("engine host: version drift cleared");
      loggedPluginDrift = null;
    }
  };

  // How long a tick of this repository must still wait for the minimum gap after the previous tick ended (0 before the first tick).
  const gapLeft = (r: { lastEnded: number | null; gapMs: number }) => (r.lastEnded === null ? 0 : Math.max(0, r.lastEnded + r.gapMs - deps.now()));

  const schedule = (r: RepoState & { timer: unknown; lastEnded: number | null; gapMs: number }, ms: number) => {
    if (stopped) return;
    if (r.timer) deps.clearTimer(r.timer);
    ms = Math.max(ms, gapLeft(r));
    r.nextAt = deps.now() + ms;
    r.timer = deps.setTimer(() => track(run(r.repo)), ms);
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
    // Fresh when a nudge asked for it, or when the re-read promised after a delivery is due (not just on whichever
    // tick comes next: a turn-end nudge seconds after the delivery must not use it up). A forced refresh inside the
    // rate-limit window stays pending: this tick uses the cache, and the tick at the window's end refreshes.
    const recheckDue = r.recheckAt !== null && deps.now() >= r.recheckAt;
    const forceRefresh = (r.refresh || recheckDue) && (r.lastForced === null || deps.now() - r.lastForced >= limitOf(r));
    const wasUrgent = r.urgent;
    if (forceRefresh) {
      if (wasUrgent) r.urgentAt.push(deps.now());
      r.refresh = false;
      if (recheckDue) r.recheckAt = null;
      // The re-read promised after a signal keeps the signal limit; urgent ends with the last read it covers.
      r.urgent = wasUrgent && r.recheckAt !== null;
      r.lastForced = deps.now();
    }
    let snapshotFailed = false;
    let interval = DEFAULT_INTERVAL_MS;
    let observedHealth = false;
    let tickDrift: string | null = null;
    let tickConfigWarnings: string | null = null;
    try {
      r.checkout = await deps.checkoutOf(repo);
      if (!r.checkout) throw new Error(`no local checkout of ${repo} on this host`);
      const maxAge = forceRefresh ? 0 : Math.max(0, deps.snapshotMaxAgeSec?.(repo) ?? 0);
      // The mode tells a new CLI which snapshot policy applies (workflow/lib/engine/snapshot-policy.mjs); the age stays for an older CLI.
      const snapshotMode = modeOf(forceRefresh, maxAge);
      const res = await deps.tick(r.checkout, maxAge > 0 ? { snapshotMaxAgeSec: maxAge, snapshotMode } : { snapshotMode });
      interval = Math.max(5, res.health?.intervalSeconds || 30) * 1000;
      // A tick without the field (an older CLI, a skipped tick) keeps the last known gap.
      const gap = res.health?.minTickGapSeconds;
      if (typeof gap === "number" && gap >= 0) r.gapMs = gap * 1000;
      snapshotFailed = res.errors.some((e) => e.step === "snapshot" && !/^rate limited/.test(e.error));
      r.error = res.skipped ? null : res.errors.length ? res.errors.map((e) => `${e.step}: ${e.error}`).join("; ") : null;
      r.lastTick = deps.now();
      if (!res.skipped && res.health) {
        observedHealth = true;
        // The tick runs the engine's CLI (the global one when installed), so its version need not be the plugin's:
        // only installed skills that do not work with it are drift.
        const skillsDrift = skillsDriftTexts(res.health.skillsDrift);
        tickDrift = skillsDrift.length ? `skills drift: ${skillsDrift.join("; ")}` : null;
        tickConfigWarnings = res.health.configWarnings?.length ? res.health.configWarnings.join("; ") : null;
      }
    } catch (e) {
      r.error = (e as Error).message ?? String(e);
      snapshotFailed = true;
    } finally {
      r.running = false;
      // A failed tick ends too: the gap counts from here whatever the result.
      r.lastEnded = deps.now();
    }
    // The tick wrote the activity projection (or failed before it); the Agents line checks whether its file changed.
    try {
      deps.onTick?.(repo);
    } catch (e) {
      deps.log(`engine ${repo}: tick hook: ${(e as Error).message}`);
    }
    // A forced read that failed (not a rate limit, which the engine backs off by itself) is asked for again.
    if (forceRefresh && snapshotFailed) {
      r.refresh = true;
      r.urgent = r.urgent || wasUrgent;
    }
    if (r.error) {
      if (r.error === r.lastLoggedError) {
        r.repeatCount += 1;
      } else {
        if (r.lastLoggedError && r.repeatCount > 1) {
          deps.log(`engine ${repo}: previous error repeated ${r.repeatCount} times: ${r.lastLoggedError}`);
        }
        deps.log(`engine ${repo}: ${r.error}`);
        r.lastLoggedError = r.error;
        r.repeatCount = 1;
      }
    } else if (r.lastLoggedError) {
      if (r.repeatCount > 1) {
        deps.log(`engine ${repo}: recovered (previous error repeated ${r.repeatCount} times): ${r.lastLoggedError}`);
      }
      r.lastLoggedError = null;
      r.repeatCount = 0;
    }
    if (observedHealth) {
      // A config warning is logged once for each change and never sets the repository's error.
      if (tickConfigWarnings && tickConfigWarnings !== r.lastLoggedConfig) {
        deps.log(`engine ${repo}: config warning: ${tickConfigWarnings}`);
        r.lastLoggedConfig = tickConfigWarnings;
      } else if (!tickConfigWarnings && r.lastLoggedConfig) {
        deps.log(`engine ${repo}: config warning cleared`);
        r.lastLoggedConfig = null;
      }
      if (tickDrift) {
        if (tickDrift !== r.lastLoggedDrift) {
          deps.log(`engine ${repo}: version drift (${tickDrift})`);
          r.lastLoggedDrift = tickDrift;
        }
      } else if (r.lastLoggedDrift) {
        deps.log(`engine ${repo}: version drift cleared`);
        r.lastLoggedDrift = null;
      }
    }
    checkPluginDrift();
    if (!repos.has(repo)) return;
    // A pending forced refresh (or promised re-read) wakes the engine when it is due and the rate-limit window is over.
    const dueIn = r.refresh ? 0 : r.recheckAt !== null ? Math.max(0, r.recheckAt - deps.now()) : null;
    const pending = dueIn === null ? Infinity : Math.max(dueIn, r.lastForced !== null ? Math.max(0, r.lastForced + limitOf(r) - deps.now()) : 0);
    schedule(r, Math.min(r.again ? nudgeMs : interval, pending));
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
      const r = { repo, checkout: null, running: false, lastTick: null, error: null, nextAt: null, timer: null, lastEnded: null as number | null, gapMs: DEFAULT_MIN_TICK_GAP_MS, again: false, refresh: true, urgent: false, urgentAt: [], recheckAt: null, lastForced: null as number | null, lastLoggedError: null as string | null, repeatCount: 0, lastLoggedDrift: null as string | null, lastLoggedConfig: null as string | null };
      repos.set(repo, r);
      schedule(r, 0);
    }
    if (!stopped) syncTimer = deps.setTimer(() => void sync(), syncMs);
  }

  return {
    async start() {
      if (!stopped) return;
      stopped = false;
      checkPluginDrift();
      await sync();
    },
    // Starts no new tick, runs a broker pass that is waiting, then resolves when the running ones end, or after `waitMs` (default: the tick
    // timeout). A running tick is never killed: it finishes its step, so a hot update leaves no half-done work.
    stop(waitMs: number = TICK_TIMEOUT_MS): Promise<void> {
      stopped = true;
      if (syncTimer) deps.clearTimer(syncTimer);
      for (const r of repos.values()) if (r.timer) deps.clearTimer(r.timer);
      // A broker pass waiting for its 50 ms window runs now: the request it answers must not wait for the next tick.
      for (const b of brokering.values()) if (b.timer) { deps.clearTimer(b.timer); track(b.pass!()); }
      brokering.clear();
      repos.clear();
      if (!active.size) return Promise.resolve();
      let timer: unknown = null;
      const bound = new Promise<void>((resolve) => { timer = deps.setTimer(resolve, waitMs); });
      return Promise.race([Promise.allSettled([...active]).then(() => undefined), bound]).finally(() => deps.clearTimer(timer));
    },
    // A hint that something changed (a turn ended, an agent closed, a permission request, a webhook delivery): tick
    // soon, without waiting for the interval. Pass `repo` to nudge only one repository, and `refreshGithub: true` when
    // GitHub itself changed so the next tick, and the first one RECHECK_MS later, bypass the cached snapshot. A tick already running ticks again right after.
    nudge(repo?: string, opts?: NudgeOptions) {
      const target = repo?.toLowerCase() ?? null;
      for (const r of repos.values()) {
        if (target && r.repo.toLowerCase() !== target) continue;
        if (opts?.refreshGithub) {
          r.refresh = true;
          r.recheckAt = deps.now() + RECHECK_MS;
          if (opts.signal) r.urgent = true;
        }
        if (r.running) r.again = true;
        // Inside the minimum gap the timer already waits for the gap's end: the nudge joins that tick.
        else if (r.nextAt === null || r.nextAt - deps.now() > Math.max(nudgeMs, gapLeft(r))) schedule(r, nudgeMs);
      }
    },
    // A permission request arrived: answer it from local state within ~50 ms instead of waiting for a tick. Requests of
    // one repository inside the window share one broker pass; one arriving during a pass runs another right after.
    // Without a `broker` dependency (or a checkout) it falls back to an early tick.
    brokerNow(repo: string) {
      const r = [...repos.values()].find((x) => sameName(x.repo, repo));
      if (!r || stopped) return;
      if (!deps.broker || !r.checkout) return this.nudge(repo);
      const b = brokering.get(r.repo) ?? { timer: null, again: false, running: false };
      brokering.set(r.repo, b);
      if (b.running) { b.again = true; return; }
      if (b.timer) return;
      b.pass = async () => {
        b.timer = null;
        b.running = true;
        try {
          await deps.broker!(r.checkout!);
        } catch (e) {
          deps.log(`engine ${r.repo}: broker: ${(e as Error).message}`);
        } finally {
          b.running = false;
        }
        // A request that came in during the pass: another pass, also while the host stops (it is tracked too).
        if (b.again) { b.again = false; if (stopped) await b.pass!(); else this.brokerNow(r.repo); }
      };
      b.timer = deps.setTimer(() => track(b.pass!()), brokerMs);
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
  } catch (e) {
    ignore("stdout is not a tick result: report the CLI error below", e);
  }
  const line = stderr.trim().split("\n").filter(Boolean).at(-1) ?? "apm-flow engine tick printed no result";
  throw new Error(line.replace(/^apm-flow:\s*/, ""));
}

// Runs the engine's apm-flow (locateEngineCli: the global one, else the bundled one) in a checkout with this process's
// runtime: the board's one way into the engine and ConfigStore, which the plugin bundle cannot import. Resolves with stdout and stderr; a
// non-zero exit rejects with its last line of stderr, with stdout attached (an engine tick prints its result either way).
//
// While `npm i -g` replaces the global package, that copy can refuse before it acts: bin/apm-flow.mjs exits with
// INSTALL_IN_PROGRESS_EXIT and the marker when its main module fails to load or the kit guard
// (workflow/lib/kit-intact.mjs) finds the package replaced. Only that signal runs again, once, with the bundled copy.
// No free text of stderr counts, and no other failure (a tick that printed its result, a timeout, a failed write) is
// retried, so no write runs twice.
export function isLoadFailure(err: { code?: unknown; killed?: boolean; stdout?: string; stderr?: string }): boolean {
  return !err.killed && err.code === INSTALL_IN_PROGRESS_EXIT && (err.stderr ?? "").includes(INSTALL_IN_PROGRESS_MARKER);
}

type Exec = (bin: string, args: string[], opts: Record<string, unknown>) => Promise<{ stdout: string; stderr: string }>;
export async function runCli(checkout: string, args: string[], { cli: given = null, timeout = 60_000, exec = execFileP as Exec, bundled = () => locateCli(), locate = () => locateEngineCli(), env = process.env, childEnv, log = (line: string) => console.warn(line) }: { cli?: string | null; timeout?: number; exec?: Exec; bundled?: () => Promise<string | null>; locate?: () => Promise<string | null>; env?: Record<string, string | undefined>; childEnv?: Record<string, string>; log?: (line: string) => void } = {}): Promise<{ stdout: string; stderr: string }> {
  const cli = given ?? (await locate());
  if (!cli) throw new Error("Couldn't find apm-flow: no global install (npm root -g) and no bundled bin/apm-flow.mjs.");
  const opts = { cwd: checkout, timeout, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ...childEnv } };
  const run = (file: string) => {
    const attempt = (bin: string) => exec(bin, [file, ...args], opts);
    return attempt(process.execPath).catch((e: { code?: string }) => (e.code === "ENOENT" || e.code === "EACCES" ? attempt("node") : Promise.reject(e)));
  };
  try {
    try {
      return await run(cli);
    } catch (e) {
      const fallback = given || env.APM_ENGINE_CLI || !isLoadFailure(e as Record<string, never>) ? null : await bundled().catch((err) => { ignore("bundled engine CLI unavailable; the first load error is thrown", err); return null; });
      if (!fallback || fallback === cli) throw e;
      log(`engine host: apm-flow global copy is being reinstalled; used the bundled copy for \`${args.slice(0, 2).join(" ")}\``);
      return await run(fallback);
    }
  } catch (e) {
    const err = e as { killed?: boolean; stdout?: string; stderr?: string; message: string };
    if (err.killed) throw Object.assign(new Error(`apm-flow ${args[0]} timed out after ${Math.round(timeout / 1000)} s`), { stdout: err.stdout ?? "" });
    // Exit 2 is a usage error: its message is the first line, and the usage text follows. Other exits keep the last line.
    const lines = (err.stderr || err.message).trim().split("\n").filter(Boolean);
    const line = ((err as { code?: unknown }).code === 2 ? lines[0] : lines.at(-1)) ?? err.message;
    throw Object.assign(new Error(line.replace(/^apm-flow:\s*/, "")), { stdout: err.stdout ?? "", stderr: err.stderr ?? "" });
  }
}

// Runs the bundled CLI's tick in the checkout.
export async function runEngineTick(checkout: string, given?: string | null, opts?: TickOptions): Promise<HostTick> {
  const args = ["engine", "tick", "--paseo", "--json"];
  if (opts?.snapshotMaxAgeSec && opts.snapshotMaxAgeSec > 0) {
    args.push("--snapshot-max-age", String(Math.round(opts.snapshotMaxAgeSec)));
  }
  try {
    const r = await runCli(checkout, args, { cli: given, timeout: TICK_TIMEOUT_MS, childEnv: opts?.snapshotMode ? { [SNAPSHOT_MODE_ENV]: opts.snapshotMode } : undefined });
    return parseTick(r.stdout, r.stderr);
  } catch (e) {
    const err = e as Error & { stdout?: string };
    if (/timed out/.test(err.message)) throw new Error(`apm-flow engine tick timed out after ${TICK_TIMEOUT_MS / 60_000} min`);
    return parseTick(err.stdout ?? "", err.message);
  }
}

// Runs the bundled CLI's fast-path broker in the checkout (no GitHub call, no routing).
export async function runEngineBroker(checkout: string, given?: string | null): Promise<unknown> {
  return runCli(checkout, ["engine", "broker", "--paseo", "--json"], { cli: given, timeout: 60_000 });
}
