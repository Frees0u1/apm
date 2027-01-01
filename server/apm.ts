// The APM status panel's server (docs/design.md section 9). The plugin bundle
// cannot import the engine or ConfigStore (test/plugin-boundary.test.ts), so every read and write goes through the
// board's bundled apm-flow in the repository's checkout, the same way the engine host ticks: `engine panel --live --json`
// for the Status tab, `config --view --json` for Settings, and the CLI's own commands for every write. Poll reads go
// through one warm `engine serve --stdio` worker per checkout (server/apm-worker.ts); writes run one CLI process each.
// The server keeps no state paths or constants of its own.
//
// Every write checks the repository is selected in board settings, validates config values with the shared schema,
// and passes the maintainer's gh login as --by, so the CLI records it in events.jsonl. Dependencies are injected so
// test/apm-panel.test.ts drives it with fakes.
import { LIVE_RUN_STATES } from "../shared/cards.ts";
import { ignore } from "../shared/ignore.mjs";
import { isMachineDecision } from "../shared/machine.mjs";
import { permissionMatchSchema, replayPreviewSchema, type PermissionAnswerEntry, type PermissionEntryInput } from "../shared/permission-panel.ts";
import { firstLine as textFirstLine } from "../shared/helpers.mjs";
import { githubReader, mergedPageOf, type MergedPr } from "./merged-page.ts";
import { renderMessage } from "../shared/i18n/render.mjs";
import type { LineChanged, Pr, SidebarSummary } from "../shared/contracts.ts";
import { HEARTBEAT_MS, heartbeatEvent, type HeartbeatEvent } from "../shared/heartbeat.ts";
import { deltaSequencer } from "../shared/feed-delta.ts";
import type { createLineReader } from "./line.ts";
import { parseCliJson, type ReadArgs, type WorkerOp } from "./apm-worker.ts";
import { compactInbox, compactRun, compactRuns, compactRuntime } from "./compact.ts";
import { createPageCache } from "./page-cache.ts";
import { compactForYou, forYouOf, type ForYouRecords } from "./for-you.ts";
import { lineAtSchema, lineBriefSchema } from "../shared/agents-line.ts";
import { attentionPageSchema, changeErrors, configViewSchema, engineStatusSchema, forYouFeedSchema, handbackCheckSchema, inboxSchema, runsFeedSchema, runtimeFeedSchema, inboxItems, liveInboxSchema, liveRunsSchema, liveRuntimeSchema, liveSidebarSchema, liveStatusSchema, MERGED_PAGE, notifyLogSchema, panelSupervisorMode, parseNonBlockingWait, permissionViewSchema, RUNS_PAGE, runsPageSchema, type AttentionPage, type ConfigView, type EngineStatus, type AskDraft, type ForYou, type ForYouFeed, type HostState, type Inbox, type IntakeDraftEdit, type LiveSidebar, type Panel, type PermissionView, type ProviderBlock, type RunsPage } from "../shared/panel.ts";
import { followUpActions } from "./follow-up-actions.ts";
import { windowSpeedSample, type QuotaWindow } from "../shared/burn-rate.ts";
import { quotaWindowsOf } from "./quota-history.ts";
import { refusalOf, runWorkHandoff } from "./work-handoff.ts";
export { refusalOf };

export type ApmDeps = {
  // The repository's checkout on this host, or null.
  checkoutOf(repo: string): Promise<string | null>;
  // What the engine host knows of the repository, or null when it hosts no engine for it.
  host(repo: string): HostState | null;
  // stdout of the bundled apm-flow run in the checkout; rejects with the last line of stderr, stdout attached.
  cli(checkout: string, args: string[]): Promise<string>;
  // A poll read (live panel, merge queue, run pages, config view) as parsed JSON: the warm worker, one `runCli` run as its fallback.
  read(checkout: string, op: WorkerOp, args?: ReadArgs): Promise<unknown>;
  // Throws unless the repository is selected in board settings.
  checkRepo(repo: string): Promise<unknown>;
  // stdout of `gh <args>` (read only): the older pages of Recently merged.
  gh(args: string[]): Promise<string>;
  // The maintainer's gh login.
  login(): Promise<string>;
  // Ticks the engines soon.
  nudge(repo?: string, opts?: { refreshGithub?: boolean }): void;
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  // The Agents line's reader: the projection folded in this process, the CLI only as its fallback (server/line.ts).
  line: ReturnType<typeof createLineReader>;
  // The repository's open PRs as the board lists them (board.listPrs for that repository); rejects when the list fails.
  prs(repo: string): Promise<Pr[]>;
  // The engine's implementer bindings and review records of the repository on this host.
  records(repo: string): ForYouRecords;
  // The priority, Epic and rework facts that the engine wrote into the `merged` events of these UTC days (older pages of
  // Recently merged). Optional: a host without it shows the page with the GitHub facts only.
  mergedLocal?(repo: string, days: string[]): { pr: number; priority?: string; epic?: boolean; rework?: number }[];
  // The repository's priority labels, highest first: with them an older row gets its priority from GitHub. Optional.
  mergedPriorities?(repo: string): Promise<string[]>;
  // The board language (a BCP 47 tag) for the errors this file throws; null gives English.
  language(): string | null;
};

// The For you PR list of one repository: the last good list (null before the first good read), the error of the
// newest stored read, when that read ended (null before the first read ended), the number of that read, and the read
// that runs now.
type PrList = { prs: Pr[] | null; error: string | null; at: number | null; stored: number; running: Promise<void> | null };
// A For you timer reads the PR list again only when the kept list is this old: the board's own PR list cadence
// (REFRESH_MS in client/refresh.ts).
export const PR_LIST_MS = 60_000;

// The GitHub read of one older page: this many merged PRs, cut at `before` and sorted by merge time here.
const MERGED_BATCH = 30;
const EMPTY_FOR_YOU: ForYou = { needsYou: { items: [], handled: [], counts: { question: 0, approval: 0, run: 0, pr: 0 }, total: 0 }, inFlight: [], inFlightIssues: [], recentlyMerged: [] };

// What one part read holds: the fields of the live panel that part carries (`panel`, for status, inbox, runs and runtime;
// the status part adds `liveRuns`), or the sidebar's totals (`side`).
type PartPanel = Partial<Panel> & { liveRuns?: number };
type Read = { checkout: string | null; panel: PartPanel | null; side?: LiveSidebar | null; error: string | null };
export type Part = "status" | "inbox" | "runs" | "runtime";
// The feed schema of each part: the shape the client keeps, which a delta is diffed in (shared/feed-delta.ts).
const FEED_SCHEMAS = { status: engineStatusSchema, inbox: inboxSchema, runs: runsFeedSchema, runtime: runtimeFeedSchema } as const;
type ReadPart = Part | "sidebar";
const READ_PARTS: ReadPart[] = ["status", "inbox", "runs", "runtime", "sidebar"];
// The schema of each part read: the CLI's `engine panel --live --part <name>` output.
const PART_SCHEMAS: Record<ReadPart, z.ZodType<unknown>> = { status: liveStatusSchema, inbox: liveInboxSchema, runs: liveRunsSchema, runtime: liveRuntimeSchema, sidebar: liveSidebarSchema };

// A part read is shared by the subscriptions of that part for this long; they push again every PUSH_MS while open.
export const READ_TTL_MS = 3_000;
// A new subscription gets the last good read first only when it ended at most this long ago.
export const LAST_READ_MAX_MS = 600_000;
export const PUSH_MS = 10_000;
// A repository that the engine host on this machine serves already pushes after every tick and every write, so its
// subscriptions need only a slow fallback read.
export const FALLBACK_MS = 60_000;

import { ZodError, type z } from "zod";

const firstLine = (e: unknown) => {
  if (e instanceof ZodError && e.issues.length > 0) {
    const first = e.issues[0];
    const path = first.path.length > 0 ? `${first.path.join(".")}: ` : "";
    const more = e.issues.length > 1 ? ` (+${e.issues.length - 1} more)` : "";
    return `Invalid data (${path}${first.message}${more})`;
  }
  return textFirstLine(e);
};

// JSON from the CLI, also when it exits 1 after printing it (config --sources with an invalid layer).
function cliJson(deps: ApmDeps, checkout: string, args: string[]): Promise<unknown> {
  return parseCliJson(() => deps.cli(checkout, args));
}

// The chip counts the intervention cards shown in Needs you.
export function inboxCount(p: Pick<Panel, "decisions" | "permissions" | "mergeQueue">) {
  return inboxItems(p).length;
}

function compactWindow(w: QuotaWindow): QuotaWindow {
  const { history: _history, ...rest } = w;
  return { ...rest, speed: windowSpeedSample(w) };
}

function compactProvider(prov: ProviderBlock): ProviderBlock {
  if (!prov.quota) return prov;
  const poolWindows = prov.quota.poolWindows
    ? Object.fromEntries(Object.entries(prov.quota.poolWindows).map(([k, ws]) => [k, ws.map(compactWindow)]))
    : undefined;
  return {
    ...prov,
    quota: {
      ...prov.quota,
      windows: prov.quota.windows.map(compactWindow),
      ...(poolWindows !== undefined ? { poolWindows } : {}),
    },
  };
}

// The part of a read each subscription pushes.
export function partOf(repo: string, part: Part, r: Read, host: HostState | null, at: number | { now: number; compact?: boolean }) {
  const now = typeof at === "number" ? at : at.now;
  const compact = typeof at === "number" ? false : Boolean(at.compact);
  const p = r.panel;
  const decisions = p?.decisions ?? [];
  // A machine decision shows on the Machine page only (docs/board.md): the repository inbox and its wait count leave it out.
  // `openDecisions` below still counts every decision, because the supervisor of the repository answers them.
  const repoDecisions = decisions.filter((d) => !isMachineDecision(d));
  if (part === "inbox") {
    const inbox = { repo, decisions: repoDecisions, permissions: p?.permissions ?? [], noVerdict: p?.noVerdict ?? [], mergeQueue: p?.mergeQueue ?? null, supervisorMode: p?.supervisorMode, supervisorInbox: p?.supervisorInbox ?? null, error: r.error } satisfies Inbox;
    return compact ? compactInbox(inbox) : inbox;
  }
  if (part === "runs") {
    const runs = { repo, runs: p?.runs ?? [], runsTotal: p?.runsTotal ?? 0, runsMore: p?.runsMore ?? 0, runsCursor: p?.runsCursor ?? null, queued: p?.queued ?? [], error: r.error };
    return compact ? compactRuns(runs) : runs;
  }
  if (part === "runtime") {
    const runtime = { repo, entries: p?.runtime ?? [], error: r.error ?? p?.runtimeError ?? null };
    return compact ? compactRuntime(runtime) : runtime;
  }
  let statusPanel: EngineStatus["panel"] = null;
  if (p) {
    if (compact) {
      const outbox = p.outbox ?? [];
      statusPanel = {
        health: p.health, stale: p.stale, alerts: p.alerts, supervisorMode: panelSupervisorMode(p), supervisorDeadLetters: p.supervisorDeadLetters ?? 0, supervisor: p.supervisor ?? p.overseer ?? null, nonBlocking: p.nonBlocking, hostThrottle: p.hostThrottle ?? null, hostFseventsd: p.hostFseventsd ?? null, preflight: p.preflight, profile: p.profile,
        providers: p.providers ? p.providers.map(compactProvider) : p.providers,
        capacity: p.capacity, attention: p.attention, queue: p.queue, narrative: p.narrative ?? null,
        outboxSummary: { count: outbox.length, newestAt: outbox[0]?.at ?? null },
        watch: p.watch,
      } as EngineStatus["panel"];
    } else {
      statusPanel = { health: p.health, stale: p.stale, alerts: p.alerts, supervisorMode: panelSupervisorMode(p), supervisorDeadLetters: p.supervisorDeadLetters ?? 0, supervisor: p.supervisor ?? p.overseer ?? null, nonBlocking: p.nonBlocking, hostThrottle: p.hostThrottle ?? null, hostFseventsd: p.hostFseventsd ?? null, preflight: p.preflight, profile: p.profile, providers: p.providers, capacity: p.capacity, attention: p.attention, queue: p.queue, narrative: p.narrative ?? null, outbox: p.outbox ?? [], watch: p.watch, models: p.models ?? [] } as EngineStatus["panel"];
    }
  }
  const status: EngineStatus = {
    repo, at: new Date(now).toISOString(), host: host ?? (r.checkout ? { checkout: r.checkout, running: false, lastTick: null, error: null } : null), error: r.error,
    panel: statusPanel,
    pauses: (p?.runtime ?? []).filter((e) => e.kind === "pause"),
    overrides: (p?.runtime ?? []).filter((e) => e.kind === "override"),
    openDecisions: decisions.filter((d) => (d.notifySupervisor ?? d.notifyOverseer) !== false).length,
    counts: { runs: p?.liveRuns ?? (p?.runs ?? []).filter((x) => (LIVE_RUN_STATES as readonly string[]).includes(x.state)).length, waits: p ? inboxCount({ decisions: repoDecisions, permissions: p.permissions ?? [], mergeQueue: p.mergeQueue ?? null }) : 0 },
  };
  return status;
}

// The sidebar totals the For you models and panel-sidebar reads. Today counts the panel's
// times at or after dayStart. A failed panel read counts as an engine error.

type SidebarItem = { repo: string; read: Read; host: HostState | null; forYou: ForYou; error?: string | null };

export function sidebarOf(items: SidebarItem[], dayStart: number): SidebarSummary {
  const out: SidebarSummary = { repos: items.length, engine: { running: 0, stopped: 0, error: 0 }, supervisor: { idle: 0, copilot: 0, autopilot: 0, offline: 0 }, needsYou: 0, inFlight: 0, byRepo: [], running: 0, todayOpened: 0, todayMerged: 0, errors: [] };
  for (const { repo, read: r, host, forYou, error } of items) {
    const needsYou = forYou.needsYou.total;
    const inFlight = forYou.inFlight.length + (forYou.inFlightIssues?.length ?? 0);
    out.byRepo.push({ repo, needsYou, inFlight });
    out.needsYou += needsYou;
    out.inFlight += inFlight;
    const s = r.side ?? null;
    // On unless the panel shows an all-provider pause (the board's "off"); host.running is only true during a tick.
    const message = r.error ?? host?.error ?? (s?.stale ? "no tick for three intervals" : error);
    if (message) {
      out.engine.error++;
      out.errors.push({ repo, message });
    } else if (s && !s.paused) out.engine.running++;
    else out.engine.stopped++;
    if (!s) continue;
    const mode = s.supervisorMode;
    // As the engine header says it: copilot needs its agent only when a decision waits for it.
    const needed = mode === "autopilot" || (mode === "copilot" && s.supervisorDecisions > 0);
    out.supervisor[needed && !s.supervisorOnline ? "offline" : mode]++;
    out.running += s.runs;
    out.todayOpened += s.day.opened.filter((t) => t >= dayStart).length;
    out.todayMerged += s.day.merged.filter((t) => t >= dayStart).length;
  }
  return out;
}

// The subscription handler of a feed. Paseo closes a subscription when the promise its handler returned settles, so
// this one stays pending until the subscriber leaves. A failure of `start` rejects it: the client then hears the error.
// `start` returns once the watch runs; the watch itself ends at the abort.
export function feedHandler<I, E>(start: (input: I, push: (event: E) => Promise<void>, signal: AbortSignal) => Promise<void>) {
  return async (input: I, { push, signal }: { push(event: E): Promise<void>; signal: AbortSignal }): Promise<void> => {
    // An aborted signal fires no more event: a watch started now would never be cleaned up.
    if (signal.aborted) return;
    await start(input, push, signal);
    if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  };
}

// The rich sidebar's subscription handler: the settings are read first, so an unreadable file reaches the subscriber.
export function sidebarHandler(repos: () => Promise<string[]>, watch: ReturnType<typeof createApm>["watchSidebar"]) {
  return feedHandler<{ dayStart: number }, SidebarSummary | HeartbeatEvent>(async ({ dayStart }, push, signal) => {
    const list = await repos();
    if (signal.aborted) return;
    await watch(list, dayStart, push, signal);
  });
}

// The liveness signal of an open subscription (docs/board.md "Subscription heartbeat"): one `heartbeatEvent()` every
// HEARTBEAT_MS, also when the data did not change, until the signal aborts. The client then can tell a quiet feed from a
// dead one. A heartbeat is no data event: it never touches a feed's dedupe key. Start it only after the feed opened.
export function heartbeat(push: (event: HeartbeatEvent) => Promise<void> | void, signal: AbortSignal, setTimer: ApmDeps["setTimer"], clearTimer: ApmDeps["clearTimer"]): void {
  if (signal.aborted) return;
  let timer: unknown = null;
  const arm = () => {
    timer = setTimer(() => {
      timer = null;
      if (signal.aborted) return;
      void Promise.resolve(push(heartbeatEvent())).catch((e) => ignore("the subscriber is gone; the abort ends the heartbeat", e));
      if (!signal.aborted) arm();
    }, HEARTBEAT_MS);
  };
  signal.addEventListener("abort", () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }, { once: true });
  arm();
}

type SubscribeLoopOpts = {
  repo: string | string[];
  listeners: Map<string, Set<() => void>>;
  interval: number | (() => number);
  onTick: () => void | Promise<void>;
  onChange?: () => void;
  onStart?: () => void | Promise<void>;
  signal: AbortSignal;
  setTimer: ApmDeps["setTimer"];
  clearTimer: ApmDeps["clearTimer"];
};

export async function subscribeLoop({
  repo,
  listeners,
  interval,
  onTick,
  onChange,
  onStart,
  signal,
  setTimer,
  clearTimer,
}: SubscribeLoopOpts): Promise<void> {
  if (signal.aborted) return;
  const repos = Array.isArray(repo) ? repo : [repo];
  const cb = onChange ?? (() => void onTick());
  const registered: { key: string; set: Set<() => void> }[] = [];
  for (const key of repos) {
    let set = listeners.get(key);
    if (!set) {
      set = new Set();
      listeners.set(key, set);
    }
    set.add(cb);
    registered.push({ key, set });
  }
  let timer: unknown = null;
  let stopped = false;
  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    for (const { key, set } of registered) {
      set.delete(cb);
      if (set.size === 0 && listeners.get(key) === set) listeners.delete(key);
    }
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };
  signal.addEventListener("abort", cleanup, { once: true });
  if (onStart) {
    try {
      await onStart();
    } catch (e) {
      signal.removeEventListener("abort", cleanup);
      cleanup();
      throw e;
    }
  }
  if (signal.aborted || stopped) {
    signal.removeEventListener("abort", cleanup);
    cleanup();
    return;
  }
  const loop = () => {
    if (signal.aborted || stopped) return;
    const ms = typeof interval === "function" ? interval() : interval;
    timer = setTimer(() => {
      if (signal.aborted || stopped) return;
      const res = onTick();
      if (res && typeof (res as Promise<void>).finally === "function") {
        void (res as Promise<void>).finally(() => {
          if (!signal.aborted && !stopped) loop();
        });
      } else if (!signal.aborted && !stopped) {
        loop();
      }
    }, ms);
  };
  loop();
}

export function createApm(deps: ApmDeps) {
  // An error this file throws itself, in the board language (English when the language is unknown).
  const fail = (key: string, vars: Record<string, string | number> | undefined, english: string) =>
    new Error(renderMessage(deps.language() ?? "en", { key, vars }, english));
  // One cache entry for each (repository, part): the key is `<repository>\n<part>`.
  const keyOf = (repo: string, part: ReadPart) => `${repo}\n${part}`;
  const reads = new Map<string, { at: number; value: Promise<Read>; done: boolean }>();
  const pageReads = createPageCache({ ttlMs: READ_TTL_MS, now: deps.now, checkRepo: deps.checkRepo });
  const listeners = new Map<string, Set<() => void>>();

  // The last good read per (repository, part) (no error), with the time it ended. A new subscription gets it at once while
  // the fresh read runs. A write drops every part of the repository and bumps the repository's write count, so a read that
  // started before the write never becomes the last read when it ends after it.
  const lastGood = new Map<string, { at: number; value: Read }>();
  const writes = new Map<string, number>();
  const drop = (repo: string) => {
    writes.set(repo, (writes.get(repo) ?? 0) + 1);
    for (const part of READ_PARTS) lastGood.delete(keyOf(repo, part));
  };
  const usable = (repo: string, part: ReadPart): { at: number; value: Read } | null => {
    const hit = lastGood.get(keyOf(repo, part));
    return hit && deps.now() - hit.at <= LAST_READ_MAX_MS ? hit : null;
  };

  function read(repo: string, part: ReadPart, fresh = false): Promise<Read> {
    const key = keyOf(repo, part);
    const hit = reads.get(key);
    if (hit && (!hit.done || (!fresh && deps.now() - hit.at < READ_TTL_MS))) return hit.value;
    const entry = { at: deps.now(), done: false, value: load(repo, part) };
    const before = writes.get(repo) ?? 0;
    reads.set(key, entry);
    void entry.value.then((r) => {
      entry.done = true;
      entry.at = deps.now();
      // Only the entry that is still current: a repository forgotten while this read ran must not come back.
      if (!r.error && (writes.get(repo) ?? 0) === before && reads.get(key) === entry) lastGood.set(key, { at: entry.at, value: r });
    });
    return entry.value;
  }
  // The last output per (repository, part): byte-equal output is not parsed again.
  const lastOut = new Map<string, { out: string; read: Read }>();
  async function load(repo: string, part: ReadPart): Promise<Read> {
    let checkout: string | null = null;
    try {
      checkout = await deps.checkoutOf(repo);
      if (!checkout) return { checkout: null, panel: null, error: null };
      // Only this part of the live panel: the engine computes no other part. Attention rows and history pages arrive on
      // demand through `apm.attention.page` and `apm.runs.page`.
      const json = await deps.read(checkout, `panel-${part}`);
      // The part's own read time (`at`, its first key) differs on every read: it is no change.
      const out = JSON.stringify(json).replace(/"at":"[^"]*"/, "");
      const key = keyOf(repo, part);
      const prior = lastOut.get(key);
      if (prior?.out === out) return { ...prior.read, checkout };
      const parsed = PART_SCHEMAS[part].parse(json);
      const result: Read = part === "sidebar" ? { checkout, panel: null, side: parsed as LiveSidebar, error: null } : { checkout, panel: parsed as PartPanel, error: null };
      // Only while a read of this key is current: a repository forgotten (or written to) while this read ran must not come back.
      if (reads.has(key)) lastOut.set(key, { out, read: result });
      return result;
    } catch (e) {
      return { checkout, panel: null, side: null, error: firstLine(e) };
    }
  }
  const changed = (repo: string) => {
    const want = repo.toLowerCase();
    const keys = new Set<string>([repo]);
    const repoOf = (key: string) => textFirstLine(key);
    for (const k of reads.keys()) if (repoOf(k).toLowerCase() === want) keys.add(repoOf(k));
    for (const k of lastGood.keys()) if (repoOf(k).toLowerCase() === want) keys.add(repoOf(k));
    pageReads.clearRepo(repo);
    for (const k of writes.keys()) if (k.toLowerCase() === want) keys.add(k);
    for (const k of listeners.keys()) if (k.toLowerCase() === want) keys.add(k);
    for (const k of keys) {
      for (const part of READ_PARTS) reads.delete(keyOf(k, part));
      drop(k);
      for (const fn of listeners.get(k) ?? []) fn();
    }
  };

  // A repository left the settings: drop every map entry it owns, whatever the case of its name.
  const forgetRepo = (repo: string) => {
    const want = repo.toLowerCase();
    const mine = (key: string) => textFirstLine(key).toLowerCase() === want;
    for (const map of [reads, lastGood, lastOut]) for (const k of [...map.keys()]) if (mine(k)) map.delete(k);
    pageReads.clearRepo(repo);
    for (const map of [writes, listeners, lineListeners, prLists, prsListeners]) for (const k of [...map.keys()]) if (k.toLowerCase() === want) map.delete(k);
    deps.line.forgetRepo(repo);
  };

  // A subscription: pushes the part now, every PUSH_MS (FALLBACK_MS when the engine host serves the repository), and right after a write to the repository, until aborted.
  // Every subscription here also sends a heartbeat every HEARTBEAT_MS once it is open (`heartbeat`).
  async function watch(repo: string, part: Part, push: (event: unknown) => Promise<void> | void, signal: AbortSignal, opts?: { compact?: boolean; delta?: boolean }) {
    await deps.checkRepo(repo);
    if (signal.aborted) return;
    let last = "";
    const wire = deltaSequencer(opts?.delta ? FEED_SCHEMAS[part] : null);
    const emit = async (r: Read, now: number) => {
      const event = partOf(repo, part, r, deps.host(repo), opts?.compact ? { now, compact: true } : now);
      const key = JSON.stringify({ ...event, at: undefined });
      if (key === last || signal.aborted) return;
      last = key;
      await Promise.resolve(push(wire(event))).catch((e) => ignore("the subscriber is gone; the abort ends the watch", e));
    };
    const send = async (fresh = false) => {
      if (signal.aborted) return;
      await emit(await read(repo, part, fresh), deps.now());
    };
    await subscribeLoop({
      repo,
      listeners,
      interval: () => (deps.host(repo) ? FALLBACK_MS : PUSH_MS),
      onTick: () => send(),
      onChange: () => void send(true),
      onStart: async () => {
        // The last good read first, with its own time; the fresh read follows.
        const prior = usable(repo, part);
        if (prior) await emit(prior.value, prior.at);
        if (signal.aborted) return;
        await send();
      },
      signal,
      setTimer: deps.setTimer,
      clearTimer: deps.clearTimer,
    });
    heartbeat(push, signal, deps.setTimer, deps.clearTimer);
  }

  // The For you subscription (`apm.for-you`): the repository's For you model (server/for-you.ts), now, every PUSH_MS
  // (FALLBACK_MS when the engine host serves the repository), right after an engine change and right after a board change,
  // until aborted. The inbox and runs parts come through the shared part cache. The PR list is kept per repository and
  // shared by its subscriptions (`prLists`): an engine change (`changed`: a tick, a write, a hook) classifies again from
  // the kept list with no PR list read, so a new decision card shows at once. A timer reads the list again only when the
  // kept list is PR_LIST_MS old. A board change (`prsChanged`) reads it again at once. It pushes only a changed model.
  const prLists = new Map<string, PrList>();
  let prReads = 0;
  // One PR list read for the repository. A read already running is shared. Without `force`, a list younger than
  // PR_LIST_MS is kept. A read stores its result only when no read that started later stored one first, so a slow
  // read never replaces a newer list. A failed read keeps the last good list, records its error and its end time:
  // an engine change does not read a failing list again.
  function readPrList(repo: string, force: boolean): Promise<void> {
    let entry = prLists.get(repo);
    if (!entry) prLists.set(repo, (entry = { prs: null, error: null, at: null, stored: 0, running: null }));
    const e = entry;
    if (!force && e.running) return e.running;
    if (!force && e.at !== null && deps.now() - e.at < PR_LIST_MS) return Promise.resolve();
    const n = ++prReads;
    const run: Promise<void> = deps.prs(repo)
      .then((prs) => ({ prs, error: null }), (err: unknown) => ({ prs: null, error: firstLine(err) }))
      .then((r) => {
        if (n < e.stored || prLists.get(repo) !== e) return;
        e.stored = n;
        e.at = deps.now();
        e.error = r.error;
        if (r.prs) e.prs = r.prs;
      })
      .finally(() => {
        if (e.running === run) e.running = null;
      });
    e.running = run;
    return run;
  }
  const prsListeners = new Map<string, Set<() => void>>();
  function model(repo: string, inboxRead: Read, runsRead: Read): ForYouFeed {
    const kept = prLists.get(repo);
    try {
      const forYou = forYouOf(kept?.prs ?? [], inboxRead.panel, runsRead.panel, deps.records(repo));
      return { repo, forYou, error: kept?.error ?? inboxRead.error ?? runsRead.error };
    } catch (e) {
      return { repo, forYou: EMPTY_FOR_YOU, error: firstLine(e) };
    }
  }

  async function watchForYou(repo: string, push: (event: ForYouFeed | HeartbeatEvent) => Promise<void> | void, signal: AbortSignal, opts?: { compact?: boolean; delta?: boolean }) {
    await deps.checkRepo(repo);
    if (signal.aborted) return;
    let last = "";
    const wire = deltaSequencer(opts?.delta ? forYouFeedSchema : null);
    const send = async ({ fresh = false, list = false } = {}) => {
      if (signal.aborted) return;
      // The PR list first, the parts after it: a slow list read must not push parts older than a push that went out
      // while it ran (an engine change in between). A list that no read has stored yet is read (or its read awaited).
      if (list || (prLists.get(repo)?.at ?? null) === null) await readPrList(repo, false);
      if (signal.aborted) return;
      const [inboxRead, runsRead] = await Promise.all([read(repo, "inbox", fresh), read(repo, "runs", fresh)]);
      if (signal.aborted) return;
      const full = model(repo, inboxRead, runsRead);
      const event = opts?.compact ? { ...full, forYou: compactForYou(full.forYou) } : full;
      const key = JSON.stringify(event);
      if (key === last || signal.aborted) return;
      last = key;
      await Promise.resolve(push(wire(event) as ForYouFeed)).catch((e) => ignore("the subscriber is gone; the abort ends the watch", e));
    };
    await subscribeLoop({
      repo,
      listeners,
      interval: () => (deps.host(repo) ? FALLBACK_MS : PUSH_MS),
      onTick: () => send({ list: true }),
      onChange: () => void send({ fresh: true }),
      onStart: () => send({ list: true }),
      signal,
      setTimer: deps.setTimer,
      clearTimer: deps.clearTimer,
    });
    if (signal.aborted) return;
    // A board change (a webhook burst, a new board state after a tick) reads the PR list again.
    listenPrs(repo, () => void send({ list: true }), signal);
    heartbeat(push, signal, deps.setTimer, deps.clearTimer);
  }

  function listenPrs(repo: string, onPrs: () => void, signal: AbortSignal) {
    let set = prsListeners.get(repo);
    if (!set) prsListeners.set(repo, (set = new Set()));
    set.add(onPrs);
    const mine = set;
    signal.addEventListener("abort", () => {
      mine.delete(onPrs);
      if (mine.size === 0 && prsListeners.get(repo) === mine) prsListeners.delete(repo);
    }, { once: true });
  }
  // A board change: one new PR list read for the repository, then each subscription pushes from it.
  const prsChanged = (repo: string) => {
    const want = repo.toLowerCase();
    for (const [k, set] of [...prsListeners]) {
      if (k.toLowerCase() !== want) continue;
      void readPrList(k, true);
      for (const fn of [...set]) fn();
    }
  };

  // The line's subscription (`apm.line.changed`): one event each time the hot projection file (`line/hot.json`, the file
  // the live line reads; server/line.ts) changes, checked when a tick ends
  // (`lineTicked`) and every PUSH_MS (a projection that `engine rebuild-line` wrote between ticks). It sends nothing at
  // open, unless the last read served an older projection than the file holds: the tab reads once on its own. The event
  // says the line moved; the tab reads it with `apm.line.*`.
  const lineListeners = new Map<string, Set<() => void>>();
  async function watchLine(repo: string, push: (event: LineChanged | HeartbeatEvent) => Promise<void> | void, signal: AbortSignal) {
    await deps.checkRepo(repo);
    if (signal.aborted) return;
    let last = deps.line.identityOf(repo);
    const send = () => void Promise.resolve(push({ repo, at: new Date(deps.now()).toISOString() })).catch((e) => ignore("the subscriber is gone; the abort ends the watch", e));
    const check = () => {
      if (signal.aborted) return;
      const id = deps.line.identityOf(repo);
      if (id === last) return;
      last = id;
      send();
    };
    // The last read served an older projection than the file now holds (a tick wrote it between that read and this open):
    // say so once, so the tab does not keep the old line until the next change.
    const served = deps.line.servedIdentity(repo);
    if (served !== undefined && served !== last) send();
    if (signal.aborted) return;
    await subscribeLoop({
      repo,
      listeners: lineListeners,
      interval: PUSH_MS,
      onTick: check,
      onChange: check,
      signal,
      setTimer: deps.setTimer,
      clearTimer: deps.clearTimer,
    });
    heartbeat(push, signal, deps.setTimer, deps.clearTimer);
  }

  // The rich sidebar's subscription: the summary of the given repositories, now, every PUSH_MS and right after a write to
  // any of them. It reads through the shared panel cache and pushes only a changed summary.
  async function watchSidebar(repos: string[], dayStart: number, push: (event: SidebarSummary | HeartbeatEvent) => Promise<void> | void, signal: AbortSignal) {
    if (signal.aborted) return;
    let last = "";
    const emit = async (items: SidebarItem[]) => {
      // dayStart rides in the event: the client drops an event of an earlier cutoff that arrives after a zone change.
      const event = { ...sidebarOf(items, dayStart), dayStart };
      const key = JSON.stringify(event);
      if (key === last || signal.aborted) return;
      last = key;
      await Promise.resolve(push(event)).catch((e) => ignore("the subscriber is gone; the abort ends the watch", e));
    };
    const item = (repo: string, side: Read, inbox: Read, runs: Read): SidebarItem =>
      ({ read: side, host: deps.host(repo), ...model(repo, inbox, runs) });
    const send = async (list = false) => {
      if (signal.aborted) return;
      await Promise.all(repos.map(async (repo) => {
        if (list || prLists.get(repo)?.at == null) await readPrList(repo, false);
      }));
      if (signal.aborted) return;
      const parts = await Promise.all(repos.map((repo) =>
        Promise.all([read(repo, "sidebar"), read(repo, "inbox"), read(repo, "runs")])));
      if (!signal.aborted) await emit(parts.map((reads, i) => item(repos[i], ...reads)));
    };
    await subscribeLoop({
      repo: repos,
      listeners,
      interval: () => (repos.every((repo) => deps.host(repo)) ? FALLBACK_MS : PUSH_MS),
      onTick: () => send(true),
      onChange: () => void send(),
      onStart: async () => {
        const priors = repos.map((repo) => {
          const side = usable(repo, "sidebar");
          const inbox = usable(repo, "inbox");
          const runs = usable(repo, "runs");
          if (side && inbox && runs && prLists.get(repo)?.prs) return item(repo, side.value, inbox.value, runs.value);
        });
        if (priors.every((p) => p !== undefined)) await emit(priors);
        await send(true);
      },
      signal,
      setTimer: deps.setTimer,
      clearTimer: deps.clearTimer,
    });
    if (signal.aborted) return;
    for (const repo of repos) listenPrs(repo, () => void send(true), signal);
    heartbeat(push, signal, deps.setTimer, deps.clearTimer);
  }

  // A write: the repository is selected, the checkout exists, and the CLI runs with the maintainer's login.
  async function writeRawIn(repo: string, checkout: string, args: string[]): Promise<string> {
    drop(repo);
    const by = await deps.login();
    try {
      return await deps.cli(checkout, [...args, "--by", by]);
    } finally {
      changed(repo);
      deps.nudge(repo);
    }
  }
  async function writeIn(repo: string, checkout: string, args: string[]): Promise<{ ok: true; message: string }> {
    const out = await writeRawIn(repo, checkout, args);
    return { ok: true, message: out.trim().split("\n").at(-1) ?? "" };
  }
  async function checkoutFor(repo: string): Promise<string> {
    await deps.checkRepo(repo);
    const checkout = await deps.checkoutOf(repo);
    if (!checkout) throw fail("kit.server.no-checkout", { repo }, `No checkout of ${repo} on this host.`);
    return checkout;
  }
  async function write(repo: string, args: string[]): Promise<{ ok: true; message: string }> {
    return writeIn(repo, await checkoutFor(repo), args);
  }
  const checkValue = (key: string, value: unknown) => {
    const errors = changeErrors(key, value);
    if (errors.length) throw new Error(errors.join("; "));
  };
  async function readOnly(repo: string, args: string[]) {
    await deps.checkRepo(repo);
    const checkout = await deps.checkoutOf(repo);
    if (!checkout) throw fail("kit.server.no-checkout", { repo }, `No checkout of ${repo} on this host.`);
    return { checkout, json: await cliJson(deps, checkout, args) };
  }
  // A poll read through the worker (`deps.read`).
  async function pollRead(repo: string, op: WorkerOp, args?: ReadArgs) {
    await deps.checkRepo(repo);
    const checkout = await deps.checkoutOf(repo);
    if (!checkout) throw fail("kit.server.no-checkout", { repo }, `No checkout of ${repo} on this host.`);
    return deps.read(checkout, op, args);
  }

  return {
    watch,
    watchSidebar,
    watchForYou,
    changed,
    prsChanged,
    forgetRepo,
    read,
    async config(repo: string): Promise<ConfigView> {
      const view = (await pollRead(repo, "config-page")) as { sources: unknown; profiles: unknown; grants: unknown };
      const { profiles, grants } = view;
      const s = view.sources as { profile: { name: string } | null; selection?: unknown; revision: string; config: Record<string, unknown>; sources: Record<string, unknown>; warnings: string[]; errors: string[] };
      const list = (profiles as { profiles: { name: string; kind: string; active: boolean; file: string }[] }).profiles;
      return configViewSchema.parse({
        repo, profile: s.profile?.name ?? null, selection: s.selection, revision: s.revision, config: s.config, sources: s.sources, warnings: s.warnings, errors: s.errors, profiles: list, grants, file: list.find((p) => p.active)?.file ?? null,
      });
    },
    // The permission panel's lists. The one-shot fallback prints the whole config view, so only the two keys are taken.
    permissions: async (repo: string): Promise<PermissionView> => { const { permissionRules, permissionEntries } = (await pollRead(repo, "permission-view")) as PermissionView; return permissionViewSchema.parse({ permissionRules, permissionEntries }); },
    explain: async (repo: string, key: string) => (await readOnly(repo, ["config", "explain", key, "--json"])).json as { key: string; value?: unknown },
    // The notification log, newest first (`notify log --json`): read when the page opens, so the one-shot CLI is enough.
    notifyLog: async (repo: string) => ({ entries: notifyLogSchema.parse((await readOnly(repo, ["notify", "log", "--json"])).json) }),
    readOnly,
    forYouNow: async (repo: string) => {
      if ((prLists.get(repo)?.at ?? null) === null) await readPrList(repo, false);
      const feed = model(repo, ...(await Promise.all([read(repo, "inbox"), read(repo, "runs")])) as [Read, Read]);
      return { items: feed.forYou.needsYou.items, error: feed.error };
    },
    // On-demand supervisor outbox messages from the cached status part (starts no new engine read within READ_TTL_MS).
    async outboxList(repo: string) {
      await deps.checkRepo(repo);
      const snap = await read(repo, "status");
      if (snap.error) throw new Error(snap.error);
      return { messages: snap.panel?.outbox ?? [] };
    },
    // On-demand stored reports of one follow-up from the cached inbox part (starts no new engine read within READ_TTL_MS).
    // A compact For you event carries only the latest report. An unknown id gives an empty list.
    async followUpReports(repo: string, id: string) {
      await deps.checkRepo(repo);
      const snap = await read(repo, "inbox");
      if (snap.error) throw new Error(snap.error);
      return { reports: snap.panel?.followUps?.find((f) => f.id === id)?.reports ?? [] };
    },
    // On-demand 12-hour quota window history for one provider from the cached status part (starts no new engine read within READ_TTL_MS).
    async quotaHistory(repo: string, provider: string) {
      await deps.checkRepo(repo);
      const snap = await read(repo, "status");
      if (snap.error) throw new Error(snap.error);
      return { windows: quotaWindowsOf(snap.panel?.providers?.find((p) => p.name === provider)) };
    },
    // History page: compacted with `compactRun`, cached for `READ_TTL_MS` (cleared on `changed`/`forgetRepo`), `checkRepo` before hit.
    runsPage: (repo: string, before?: string): Promise<RunsPage> => pageReads.get(repo, `runs\n${before ?? ""}`, async () => {
      const parsed = runsPageSchema.parse(await pollRead(repo, "runs", { all: true, since: "24h", recentDays: true, ...(before ? { before } : {}), limit: RUNS_PAGE }));
      return { ...parsed, runs: parsed.runs.map(compactRun) } as unknown as RunsPage;
    }),
    // One older page of Recently merged (MERGED_PAGE rows): the merges before `before`, newest first. GitHub cannot sort by merge
    // time, so one batch is read, cut at `before` and sorted here. Runs only when the user turns the page.
    // `exclude` holds the PRs the client shows already (its times come from the engine's merge event, a little later than
    // GitHub's `mergedAt`, so the oldest shown PR can come back): they are dropped before the page is cut.
    mergedPage: async (repo: string, before: string, exclude: readonly number[] = []) => {
      await deps.checkRepo(repo);
      const t = Date.parse(before);
      if (!Number.isFinite(t)) throw fail("kit.server.before-not-time", undefined, "before is not a time.");
      const day = new Date(t).toISOString().replace(/\.\d+Z$/, "Z");
      const out = await deps.gh(["pr", "list", "-R", repo, "--state", "merged", "--search", `merged:<${day} sort:updated-desc`, "--json", "number,title,mergeCommit,mergedAt,commits,additions,deletions,closingIssuesReferences", "--limit", String(MERGED_BATCH)]);
      const list = JSON.parse(out) as MergedPr[];
      const priorities = await deps.mergedPriorities?.(repo).catch((e) => { ignore("an unread label catalog leaves the rows with no priority from GitHub", e); return []; });
      return mergedPageOf(list, { t, skip: new Set(exclude), size: MERGED_PAGE, batch: MERGED_BATCH, github: githubReader(deps.gh, repo, priorities ?? []), localOf: deps.mergedLocal ? (days) => deps.mergedLocal!(repo, days) : undefined });
    },
    // Attention rows of the live run set (`engine runs --rows --attention`): no history read, cached for `READ_TTL_MS`.
    attentionPage: (repo: string, before?: string, limit?: number): Promise<AttentionPage> => pageReads.get(repo, `attention\n${before ?? ""}\n${limit ?? RUNS_PAGE}`, async () =>
      attentionPageSchema.parse(await pollRead(repo, "runs", { attention: true, ...(before ? { before } : {}), limit: limit ?? RUNS_PAGE })),
    ),
    watchLine,
    lineTicked: (repo: string) => { for (const fn of lineListeners.get(repo) ?? []) fn(); },
    lineAt: async (repo: string) => { await deps.checkRepo(repo); return lineAtSchema.parse(await deps.line.lineAt(repo)); },
    lineBrief: async (repo: string, issue: number) => { await deps.checkRepo(repo); return lineBriefSchema.parse(await deps.line.lineBrief(repo, issue)); },
    run: async (repo: string, run: string) => (await readOnly(repo, ["engine", "run", run, "--json"])).json as { run: Record<string, unknown>; events: Record<string, unknown>[] },
    diff: async (repo: string, a: string, b?: string) => (await readOnly(repo, ["profile", "diff", a, ...(b ? [b] : []), "--json"])).json as { a: string; b: string; diff: { key: string; a?: unknown; b?: unknown }[] },
    async exportProfile(repo: string, name: string) {
      await deps.checkRepo(repo);
      const checkout = await deps.checkoutOf(repo);
      if (!checkout) throw fail("kit.server.no-checkout", { repo }, `No checkout of ${repo} on this host.`);
      return { text: await deps.cli(checkout, ["profile", "export", name]) };
    },

    decide: (repo: string, id: string, option: string, note?: string, pattern?: string) =>
      write(repo, ["decide", id, option, ...(note ? ["--note", note] : []), ...(pattern ? ["--pattern", pattern] : [])]),
    permission: (repo: string, run: string, request: string, answer: "deny" | "once" | "always" | "answer", answers?: Record<string, string>, note?: string, draft?: IntakeDraftEdit, shown?: AskDraft, entry?: PermissionAnswerEntry) =>
      write(repo, ["engine", "permission", run, request, answer, ...(answer === "answer" ? ["--answers", JSON.stringify(answers ?? {})] : []), ...(note ? ["--note", note] : []), ...(draft ? ["--draft", JSON.stringify(draft)] : []), ...(shown ? ["--shown", JSON.stringify(shown)] : []),
        // The edited entry of Always allow: a flag only for a field that is set, so the default answer sends none.
        ...(["pattern", "decision", "role", "scope"] as const).flatMap((k) => (entry?.[k] ? [`--${k}`, entry[k]] : []))]),
    retry: (repo: string, run: string) => write(repo, ["engine", "retry", run]),
    cancel: (repo: string, run: string) => write(repo, ["engine", "cancel", run]),
    handoff: (repo: string, run: string, to?: string) => write(repo, ["engine", "handoff", run, ...(to ? ["--to", to] : [])]),
    handoffIssue: async (repo: string, issue: number, to?: string) => runWorkHandoff(issue, async () => writeRawIn(repo, await checkoutFor(repo), ["engine", "handoff", "--issue", String(issue), ...(to ? ["--to", to] : []), "--yes"]), () => { for (const fn of lineListeners.get(repo) ?? []) fn(); }),
    pause: (repo: string, { provider, pause, now, noNew, autoResumeOnQuota, reason, restartStopped, dropRuns }: { provider?: string; pause: boolean; now?: boolean; noNew?: boolean; autoResumeOnQuota?: boolean; reason?: string; restartStopped?: boolean; dropRuns?: string[] }) => {
      if (pause) {
        return write(repo, ["pause", ...(provider ? ["--provider", provider] : []), ...(now ? ["--now"] : []), ...(noNew ? ["--no-new"] : []), ...(autoResumeOnQuota === false ? ["--no-auto-resume"] : []), "--reason", reason || (now ? "stopped from the board" : noNew ? "finishing in-flight from the board" : "paused from the board")]);
      }
      return write(repo, [
        "resume",
        ...(provider ? ["--provider", provider] : []),
        ...(restartStopped === false ? ["--drop-stopped"] : restartStopped === true ? ["--restart-stopped"] : []),
        ...(restartStopped !== false && dropRuns?.length ? ["--drop", dropRuns.join(",")] : []),
      ]);
    },
    pauseWork: (repo: string, issue: number, reason?: string) => write(repo, ["work", "pause", String(issue), ...(reason?.trim() ? ["--reason", reason.trim()] : [])]),
    resumeWork: (repo: string, issue: number) => write(repo, ["work", "resume", String(issue)]),
    async closeWork(repo: string, issue: number, reason: string) {
      if (!reason.trim()) throw fail("kit.server.close-reason", undefined, "Closing needs a reason.");
      return write(repo, ["work", "close", String(issue), "--reason", reason.trim()]);
    },
    // Hand back through the engine: the check runs `work handback --check --json` (no agent named, so the suggestions and the
    // missing evidence come back whatever the choice). A repository with no engine on this host has no check: `{ engine: false }`.
    async handbackCheck(repo: string, number: number) {
      if (!deps.host(repo)) return { engine: false as const };
      const { json } = await readOnly(repo, ["work", "handback", String(number), "--check", "--json", "--no-agent"]);
      return { engine: true as const, ...handbackCheckSchema.parse(json) };
    },
    async handback(repo: string, number: number, { agent, anyway }: { agent?: string; anyway?: boolean }) {
      const named = agent?.trim();
      try {
        return await write(repo, ["work", "handback", String(number), ...(named ? ["--agent", named] : ["--no-agent"]), ...(anyway ? ["--anyway"] : [])]);
      } catch (e) {
        throw new Error(refusalOf(e));
      }
    },
    release: (repo: string, id: string) => write(repo, ["runtime", "rm", id]),
    extend: (repo: string, id: string, forWhat: string) => write(repo, ["runtime", "extend", id, "--for", forWhat]),
    // `--repo` always names the repository on this page: the switch changes only that repository (the new layout writes
    // profiles.repos.<owner/repo>, the old one writes `active`), never the default profile of the others.
    // An apm-flow older than `profile use --repo` refuses the flag (exit 2, "unknown flag --repo"). That CLI has only the old layout, where the
    // switch writes `active` for the one repository of the checkout, so the same switch without the flag is the right one.
    async use(repo: string, name: string, drain?: boolean) {
      const tail = drain ? ["--drain"] : [];
      try {
        return await write(repo, ["profile", "use", name, "--repo", repo, ...tail]);
      } catch (e) {
        if (!/unknown flag[^\n]*--repo/.test(`${(e as Error).message}\n${(e as { stderr?: string }).stderr ?? ""}`)) throw e;
        return write(repo, ["profile", "use", name, ...tail]);
      }
    },
    newProfile: (repo: string, name: string, from?: string) => write(repo, ["profile", "new", name, ...(from ? ["--from", from] : [])]),
    async save(repo: string, name: string, changes: Record<string, unknown>) {
      if (!Object.keys(changes).length) throw fail("kit.server.nothing-to-save", undefined, "Nothing to save.");
      for (const [k, v] of Object.entries(changes)) checkValue(k, v);
      return write(repo, ["profile", "edit", name, "--changes", JSON.stringify(changes)]);
    },
    // The keys whose home is settings.yml. `settingsRepo` writes the `repos.<owner/repo>` section, else the top level.
    async saveSettings(repo: string, changes: Record<string, unknown>, settingsRepo?: string) {
      if (!Object.keys(changes).length) throw fail("kit.server.nothing-to-save", undefined, "Nothing to save.");
      for (const [k, v] of Object.entries(changes)) checkValue(k, v);
      return write(repo, ["settings", "edit", "--changes", JSON.stringify(changes), ...(settingsRepo ? ["--repo", settingsRepo] : [])]);
    },
    async override(repo: string, key: string, value: unknown, forWhat: string, reason: string) {
      checkValue(key, value);
      if (value === null) throw fail("kit.server.override-value", undefined, "An override needs a value.");
      return write(repo, ["override", "add", key, JSON.stringify(value), "--for", forWhat, "--reason", reason]);
    },
    revoke: (repo: string, id: string) => write(repo, ["permissions", "revoke", id]),
    // The permission panel: each write is one `permissions entry` command run with the maintainer's login; the store
    // checks the limits (role and scope stay on an edit, a repo entry has no `*` role and no expiry) and its message
    // reaches the form. The match count is a read (`permissions replay --match`) over the last 7 days.
    async permissionAdd(repo: string, e: PermissionEntryInput) {
      if (e.for && e.until) throw new Error("Give an expiry as a duration or a time, not both.");
      return write(repo, ["permissions", "entry", "add", "--role", e.role, "--match", e.match, "--decision", e.decision, "--scope", e.scope, ...(e.for ? ["--for", e.for] : []), ...(e.until ? ["--until", e.until] : []), ...(e.reason ? ["--reason", e.reason] : [])]);
    },
    async permissionEdit(repo: string, id: string, c: { match?: string; decision?: string; reason?: string; for?: string; until?: string | null; noReason?: boolean }) {
      if (c.for && c.until) throw new Error("Give an expiry as a duration or a time, not both.");
      if (c.reason && c.noReason) throw new Error("Give a reason or clear it, not both.");
      return write(repo, ["permissions", "entry", "edit", id, ...(c.match ? ["--match", c.match] : []), ...(c.decision ? ["--decision", c.decision] : []), ...(c.reason ? ["--reason", c.reason] : []), ...(c.noReason ? ["--no-reason"] : []), ...(c.for ? ["--for", c.for] : []), ...(c.until ? ["--until", c.until] : []), ...(c.until === null ? ["--no-until"] : [])]);
    },
    permissionRemove: (repo: string, id: string) => write(repo, ["permissions", "entry", "remove", id]),
    async permissionReplay(repo: string, e: Pick<PermissionEntryInput, "role" | "match" | "decision" | "scope">) {
      const { json } = await readOnly(repo, ["permissions", "replay", "--match", e.match, "--role", e.role, "--decision", e.decision, "--scope", e.scope, "--since", "7d", "--json"]);
      return replayPreviewSchema.parse(json);
    },
    // The match count of the card's editor: a read of `permissions match` over the last 7 days. With `run` and `request` it also
    // says whether the pattern covers the pending request.
    async permissionMatch(repo: string, m: { role: string; pattern: string; decision?: string; run?: string; request?: string }) {
      const { json } = await readOnly(repo, ["permissions", "match", "--role", m.role, "--pattern", m.pattern, ...(m.decision ? ["--decision", m.decision] : []), ...(m.run ? ["--run", m.run] : []), ...(m.request ? ["--request", m.request] : []), "--json"]);
      return permissionMatchSchema.parse(json);
    },
    // The follow-up actions (server/follow-up-actions.ts) run `apm-flow follow-up`; `remove` and `seen` need no JSON answer.
    ...followUpActions({
      missing: async (repo, args) => (await readOnly(repo, args)).json,
      show: async (repo, id) => (await readOnly(repo, ["follow-up", "show", id, "--json"])).json,
      run: async (repo, args) => writeRawIn(repo, await checkoutFor(repo), args),
    }),
    followUpRemove: (repo: string, id: string) => write(repo, ["follow-up", "remove", id]),
    followUpSeen: (repo: string, id: string, at?: string) => write(repo, ["follow-up", "seen", id, ...(at ? ["--at", at] : [])]),
    // "Start now" on a Ready card: check admission first so a refusal returns the exact
    // `apm-flow admit` reasons without queueing, then queue `apm-flow start implementer <n>` and nudge the engine.
    // When `admit` refuses solely because the same implementer run is already active, return the live run's metadata
    // instead of throwing so the board can offer to open its conversation.
    async startWork(repo: string, issue: number) {
      await deps.checkRepo(repo);
      const checkout = await deps.checkoutOf(repo);
      if (!checkout) throw fail("kit.server.no-checkout", { repo }, `No checkout of ${repo} on this host.`);
      const admitted = (await cliJson(deps, checkout, ["admit", "--role", "implementer", "--issue", String(issue), "--start", "--json"])) as { ok?: boolean; reasons?: string[] };
      if (!admitted?.ok) {
        const reasons = Array.isArray(admitted?.reasons) ? admitted.reasons : [];
        if (reasons.length === 1 && /^already running:/i.test(reasons[0])) {
          const parsedRunId = reasons[0].match(/\(run ([^)]+)\)\s*$/)?.[1] ?? null;
          reads.delete(keyOf(repo, "runs"));
          const panelRead = await read(repo, "runs", true);
          const panelRuns = panelRead.panel?.runs ?? [];
          const hit =
            (parsedRunId ? panelRuns.find((r) => r.run === parsedRunId) : undefined) ??
            panelRuns.find((r) => r.role === "implementer" && r.ref?.issue === issue && (LIVE_RUN_STATES as readonly string[]).includes(r.state));
          let runId: string | null = hit?.run ?? parsedRunId;
          let state: string | null = hit?.state ?? null;
          let agentId: string | null = hit?.agentId ?? null;
          if (!hit && parsedRunId) {
            try {
              const detail = (await cliJson(deps, checkout, ["engine", "run", parsedRunId, "--json"])) as {
                run?: { run?: string; state?: string; backend?: { agentId?: string | null } | null };
              };
              if (detail?.run) {
                runId = detail.run.run ?? runId;
                state = detail.run.state ?? state;
                agentId = detail.run.backend?.agentId ?? agentId;
              }
            } catch (detailError) {
              ignore("run detail unavailable: fall back to parsedRunId with null state/agentId", detailError);
            }
          }
          changed(repo);
          deps.nudge(repo);
          return {
            ok: true as const,
            alreadyRunning: true as const,
            message: `Implementer for #${issue} is already ${state ?? "running"}${runId ? ` (run ${runId})` : ""}.`,
            msg: { key: runId ? "kit.server.already-running-run" : "kit.server.already-running", vars: { issue, state: state ?? "running", ...(runId ? { run: runId } : {}) } },
            run: runId,
            state,
            agentId,
          };
        }
        // The `admit` reasons are the CLI's text and stay as it wrote them.
        throw reasons.length ? new Error(reasons.join("; ")) : fail("kit.server.engine-refused", undefined, "The engine refused to start this issue.");
      }
      return writeIn(repo, checkout, ["start", "implementer", String(issue)]);
    },
    async tickNow(repo: string) {
      await deps.checkRepo(repo);
      deps.nudge(repo, { refreshGithub: true });
      changed(repo);
      return { ok: true as const, message: "The engine ticks within a few seconds.", msg: { key: "kit.server.tick" } };
    },
    // "Start supervisor": in autopilot mode re-authorizes and creates a fresh Autopilot agent bound to the maintainer;
    // otherwise nudges the engine to start the supervisor at its next tick.
    async startSupervisor(repo: string) {
      await deps.checkRepo(repo);
      const snap = await read(repo, "status");
      const waitingQuota = snap.panel?.supervisor?.waiting === "quota";
      if (snap.panel?.supervisorMode === "autopilot") {
        const res = await write(repo, ["supervisor", "mode", "autopilot", "--authorize"]);
        return waitingQuota
          ? { ok: true as const, message: "Autopilot authorized; waiting for an available supervisor provider (paused or out of quota).", msg: { key: "kit.server.supervisor.autopilot-waiting" } }
          : res;
      }
      deps.nudge(repo);
      changed(repo);
      return {
        ok: true as const,
        message: waitingQuota
          ? "Engine nudged; waiting for an available supervisor provider (paused or out of quota)."
          : "The engine starts the supervisor at its next tick.",
        msg: { key: waitingQuota ? "kit.server.supervisor.nudged-waiting" : "kit.server.supervisor.next-tick" },
      };
    },
    // The supervisor's mode (idle, copilot, autopilot): `apm-flow supervisor mode` writes the runtime switch the engine
    // reads on every tick and every decision; clicking Autopilot passes `--authorize` so the engine archives any old
    // agent and binds a fresh maintainer-authorized Autopilot agent.
    setSupervisorMode: (repo: string, mode: "idle" | "copilot" | "autopilot") =>
      write(repo, ["supervisor", "mode", mode, ...(mode === "autopilot" ? ["--authorize"] : [])]),
    // Gives autopilot rights to the chat that holds the fresh supervisor claim; the CLI reads that chat's id itself.
    bindSupervisorClaim: (repo: string) => write(repo, ["supervisor", "mode", "autopilot", "--bind-claim"]),
    // Non-blocking mode switch and wait threshold (1m..5h): validated before spawning the CLI so invalid/out-of-range
    // inputs fail fast with the same message as the UI.
    async setNonBlocking(repo: string, { enabled, wait }: { enabled?: boolean; wait?: number | string }) {
      if (enabled === undefined && wait === undefined) throw fail("kit.server.specify-enabled", undefined, "Specify enabled or wait.");
      const args = ["engine", "non-blocking"];
      if (enabled !== undefined) args.push(enabled ? "--on" : "--off");
      if (wait !== undefined) {
        const parsed = parseNonBlockingWait(wait);
        if (!parsed.ok) throw new Error(parsed.error);
        args.push("--wait", `${parsed.minutes}m`);
      }
      return write(repo, args);
    },
  };
}
