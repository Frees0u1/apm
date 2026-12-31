// Agent statistics for the board (docs/design.md 8.5). The transcripts exist only on the machine that ran the agents, so
// the server finds a checkout of each board repository on this host (a path set in Settings, else the machine's
// repository registry that `apm-flow repos` keeps, else a Paseo workspace, resolved to its primary checkout), runs the plugin's own bundled `apm-flow stats --json` there, and caches the result.
// Every outside call is a dependency, so tests run it with fakes.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { PaseoApi } from "@getpaseo/client";
import { deliveryStatsSchema, evaDocSchema, evaStatsOk, type EvaStats, type EvaWindow, permissionStatsSchema, prRuns, STATS_FIRST, supervisorDaySchema, type SupervisorDay, type DeliveryStats, type PermissionStats, statsView, type AgentStats, type StatsBounds, type StatsRun, type StatsWindow } from "../shared/stats.ts";
import type { Settings } from "../shared/contracts.ts";
import { sameName } from "../shared/helpers.mjs";
import { ignore } from "../shared/ignore.mjs";
import { dayStart, hostTimeZone } from "../shared/time-zone.mjs";
import { registryPath, stateBase } from "./apm-paths.mjs";
import { readTextOrNull } from "./read-text.ts";
import { ttlCache } from "./ttl-cache.ts";

type Api = Pick<PaseoApi, "workspaces">;
export type StatsDeps = {
  settings(): Promise<Pick<Settings, "repos" | "statsCheckouts">>;
  // owner/name of a directory's origin, or null when it is not a git checkout with one.
  remoteOf(dir: string): Promise<string | null>;
  // The primary checkout of a directory inside a git checkout or one of its linked worktrees; null when not in one.
  primaryOf(dir: string): Promise<string | null>;
  // The machine's repository registry (lower-cased owner/name -> checkout path); empty when there is none.
  registry(): Promise<Record<string, string>>;
  // stdout of `apm-flow stats --json --since <window>` run in cwd; rejects with the message to show. With bounds, the
  // flags are `--since <since> --until <until> --previous-since <previousSince>` instead of the window name.
  run(cwd: string, window: StatsWindow, bounds?: StatsBounds): Promise<string>;
  // stdout of `apm-flow eva --json` for the bounds, run in cwd; rejects on any failure. Absent: Eva reads are unavailable.
  eva?(cwd: string, bounds: StatsBounds): Promise<string>;
  // Parsed JSON (warm worker) or stdout string of `apm-flow supervisor summary --json --since <iso>` run in cwd; rejects with the message to show.
  supervisor(cwd: string, sinceIso: string): Promise<unknown>;
  titles(repo: string, numbers: number[]): Promise<Record<number, string>>;
  closingIssues(repo: string, pr: number): Promise<number[]>;
  now(): number;
  // The effective report time zone, read on each supervisor summary. Absent: the host zone, as before.
  timeZone?(): string;
  // The last finished read of each checkout and window, on disk. Without it, a cold open waits for the CLI.
  saved?: SavedReads;
};
type Found = { path: string; source: "settings" | "registry" | "workspace" } | null;
type Read = { checkout: string; computedAt: string; since: string | null; runs: StatsRun[]; permissions: PermissionStats | null; delivery: DeliveryStats | null };
type Result = { status: "ok" } & AgentStats | { status: "no-checkout" } | { status: "error"; message: string };

type SupervisorResult = { status: "ok"; computedAt: string; day: SupervisorDay } | { status: "no-checkout" } | { status: "error"; message: string };

type EvaResult = EvaStats | { status: "error"; message: string } | { status: "unavailable"; reason: "checkout" | "cli" };
type EvaRead = Omit<EvaStats, "status" | "stale">;
const evaReadSchema = evaStatsOk.omit({ status: true, stale: true });
// Every error of an Eva read is one of these fixed texts. An exception, command output, a path or an input value never
// reaches the board.
const EVA_TEXT = {
  repo: "This repository is not one of the configured repositories.",
  window: "Eva reads need the window yesterday, 7d or 30d.",
  bounds: "The bounds do not fit the window and the report time zone.",
  workspaces: "Couldn't list the Paseo workspaces.",
  settings: "The board settings could not be read.",
  run: "apm-flow eva did not finish. Try again.",
  shape: "apm-flow eva printed a result that the board does not know. Update the board and apm-flow together.",
  other: "apm-flow eva answered for other bounds. Try again.",
} as const;
class EvaFailure extends Error {}
class EvaOldCli extends Error {}

export const STATS_TTL = 2 * 60_000;
export const SUPERVISOR_TTL = 60_000;
const TITLE_TTL = 60 * 60_000;

// Entries kept at most per cache: well above normal use (a few checkouts and windows, a few hundred shown titles).
const READS_MAX = 64;
const TITLES_MAX = 1000;

// The last finished read of each checkout and window, kept on disk so a board server that has just started can show it
// at once. The value is whatever the server wrote; the reader checks it before use.
type SavedReads = {
  load(key: string): Promise<unknown>;
  save(key: string, value: unknown): Promise<void>;
};

// The ISO start of the previous calendar day in `zone` (the host zone without one). Taken from the instant just before today's
// start, so a day of 23 or 25 hours does not shift it.
export function yesterdayStart(now: number, zone: string | undefined): string {
  if (zone) return new Date(dayStart(dayStart(now, zone) - 1, zone)).toISOString();
  const today = new Date(now).setHours(0, 0, 0, 0);
  return new Date(new Date(today - 1).setHours(0, 0, 0, 0)).toISOString();
}

// The reason explicit bounds are refused, or null when the host accepts them. The host checks what the CLI cannot: the zone
// must be a valid IANA name equal to the effective report zone (the host zone without a reader), the window must be
// yesterday, 7d or 30d, and the instants must fit it. Last day: consecutive midnights of the zone. 7d and 30d: a span of
// exactly 7 or 30 days, with a comparison window of the same length before it.
function boundsProblem(window: StatsWindow, bounds: StatsBounds, effectiveZone: string | undefined): string | null {
  try {
    new Intl.DateTimeFormat("en", { timeZone: bounds.timeZone });
  } catch {
    return `bounds.timeZone "${bounds.timeZone}" is not an IANA time zone.`;
  }
  const zone = effectiveZone ?? hostTimeZone();
  if (bounds.timeZone !== zone) return `bounds.timeZone ${bounds.timeZone} is not the report time zone ${zone}.`;
  if (window !== "yesterday" && window !== "7d" && window !== "30d") return `bounds need the window yesterday, 7d or 30d, not ${window}.`;
  const at = (iso: string) => (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(iso) ? Date.parse(iso) : NaN);
  const [previousSince, since, until] = [at(bounds.previousSince), at(bounds.since), at(bounds.until)];
  if (![previousSince, since, until].every(Number.isFinite)) return "bounds.previousSince, since and until are ISO instants with a zone.";
  if (window === "yesterday") {
    const ok = dayStart(until, zone) === until && dayStart(until - 1, zone) === since && dayStart(since - 1, zone) === previousSince;
    return ok ? null : `bounds for yesterday are three consecutive midnights of ${zone}.`;
  }
  const length = (window === "7d" ? 7 : 30) * 864e5;
  if (until - since !== length) return `bounds for ${window} span exactly ${window === "7d" ? 7 : 30} days.`;
  if (previousSince !== since - length) return `bounds.previousSince is ${window === "7d" ? 7 : 30} days before bounds.since.`;
  return null;
}

// The bounds as the CLI prints them back (ISO instants of the same epoch), so the keys and the saved since agree.
const normal = (b: StatsBounds): StatsBounds => ({ timeZone: b.timeZone, previousSince: new Date(b.previousSince).toISOString(), since: new Date(b.since).toISOString(), until: new Date(b.until).toISOString() });

// The memory and saved-read key of one read: bounds put all four values in it, Last day its start, any other read the window only.
function readKey(checkout: string, window: StatsWindow, bounds: StatsBounds | undefined, since: string | null): string {
  if (bounds) return [checkout, window, bounds.timeZone, bounds.previousSince, bounds.since, bounds.until].join("\0");
  return since === null ? `${checkout}\0${window}` : `${checkout}\0${window}\0${since}`;
}

// Day rows for another zone are the wrong days here: they are left out, the other figures stay.
function sameZoneDays(delivery: DeliveryStats | null, zone: string | undefined): DeliveryStats | null {
  if (!delivery?.days || !zone || delivery.days.timeZone === zone) return delivery;
  const rest = { ...delivery };
  delete rest.days;
  return rest;
}

export function createStats(deps: StatsDeps) {
  const reads = ttlCache<Read>({ ttl: STATS_TTL, max: READS_MAX, now: deps.now });
  const backgroundFailed = new Map<string, Error>();
  const supervisorReads = ttlCache<{ computedAt: string; day: SupervisorDay }>({ ttl: SUPERVISOR_TTL, max: READS_MAX, now: deps.now });
  const discovered = ttlCache<Map<string, string>>({ ttl: STATS_TTL, max: 1, now: deps.now });
  const closing = ttlCache<number[]>({ ttl: STATS_TTL, max: TITLES_MAX, now: deps.now });
  // null: GitHub had no such issue or PR; remembered for STATS_TTL so each request does not ask again.
  const titleCache = ttlCache<string | null>({ ttl: (title) => (title === null ? STATS_TTL : TITLE_TTL), max: TITLES_MAX, now: deps.now });

  // Each board repository with a checkout among the Paseo workspaces on this host: lower-cased owner/name -> primary
  // checkout. Directories are probed once each; the first match per repository wins.
  const discover = (api: Api, refresh: boolean) => discovered("", refresh, async () => {
    const dirs = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = await api.workspaces.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
      for (const w of res.entries) dirs.add(w.workspaceDirectory || w.projectRootPath);
      if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) break;
      cursor = res.pageInfo.nextCursor;
    }
    const map = new Map<string, string>();
    await Promise.all([...dirs].map(async (dir) => {
      const remote = await deps.remoteOf(dir).catch((e) => { ignore("remote of a workspace directory unreadable; it is skipped", e); return null; });
      if (!remote || map.has(remote.toLowerCase())) return;
      const primary = await deps.primaryOf(dir).catch((e) => { ignore("primary checkout of a workspace directory unreadable; it is skipped", e); return null; });
      if (primary && !map.has(remote.toLowerCase())) map.set(remote.toLowerCase(), primary);
    }));
    return map;
  });

  async function resolve(api: Api, repo: string, refresh: boolean): Promise<Found> {
    const { statsCheckouts } = await deps.settings();
    const set = Object.entries(statsCheckouts).find(([r, p]) => sameName(r, repo) && p.trim())?.[1].trim();
    if (set) return { path: (await deps.primaryOf(set).catch((e) => { ignore("primary of the set checkout unreadable; the set path is used as given", e); return null; })) ?? set, source: "settings" };
    // The registry names the primary checkout; it counts only while that directory is still a checkout of the repository.
    const listed = (await deps.registry().catch((e): Record<string, string> => { ignore("checkout registry unreadable; it names no checkout", e); return {}; }))[repo.toLowerCase()];
    if (listed) {
      const primary = await deps.primaryOf(listed).catch((e) => { ignore("primary of the registry checkout unreadable; the entry is skipped", e); return null; });
      const remote = primary ? await deps.remoteOf(primary).catch((e) => { ignore("remote of the registry checkout unreadable; the entry is skipped", e); return null; }) : null;
      if (primary && remote && sameName(remote, repo)) return { path: primary, source: "registry" };
    }
    const path = (await discover(api, refresh)).get(repo.toLowerCase());
    return path ? { path, source: "workspace" } : null;
  }

  // The saved read of a checkout and window, or null when there is none, it is damaged, or it is not for this checkout
  // and window. Nothing unchecked is served.
  async function savedRead(key: string, checkout: string, window: StatsWindow, expect: { since: string | null; bounds?: StatsBounds; zone: string }): Promise<Read | null> {
    const { since, bounds } = expect;
    if (!deps.saved) return null;
    const file = await deps.saved.load(key).catch((e) => { ignore("saved read unreadable; the stats are read again", e); return null; }) as { checkout?: unknown; window?: unknown; bounds?: unknown; read?: Partial<Read> | null } | null;
    const r = file?.read;
    if (!file || file.checkout !== checkout || file.window !== window || !r || r.checkout !== checkout) return null;
    // A read for bounds is served only for the same bounds, and a read without bounds never for bounds.
    if (JSON.stringify(file.bounds ?? null) !== JSON.stringify(bounds ?? null)) return null;
    // Last day: a saved read counts only when it starts at the day start of now (a read of an earlier day is never served).
    if (since !== null && r.since !== since) return null;
    if (typeof r.computedAt !== "string" || !Array.isArray(r.runs) || !(r.since === null || typeof r.since === "string")) return null;
    const permissions = r.permissions === null ? null : permissionStatsSchema.safeParse(r.permissions);
    const delivery = r.delivery === null ? null : deliveryStatsSchema.safeParse(r.delivery);
    if ((permissions && !permissions.success) || (delivery && !delivery.success)) return null;
    // Day rows for another zone are the wrong days here: they are left out, the other figures stay.
    return { checkout, computedAt: r.computedAt, since: r.since, runs: r.runs, permissions: permissions?.success ? permissions.data : null, delivery: sameZoneDays(delivery?.success ? delivery.data : null, expect.zone) };
  }

  // A refresh always waits for a fresh read. Any other request that finds no fresh read in memory gets the saved read
  // at once (stale), while the fresh read runs in the background and replaces it, so a server that has just started
  // answers before the CLI finishes. With no usable saved read, the request waits for the fresh read.
  // A PR's Agents section is such a request too: it shows the old-data mark and asks again while `stale` is set.
  async function readStats(checkout: string, window: StatsWindow, refresh: boolean, given?: StatsBounds): Promise<{ read: Read; stale: boolean }> {
    // Explicit bounds fix the read: all four values are part of both keys, so another span or zone is another read.
    const bounds = given ? normal(given) : undefined;
    const zone = bounds?.timeZone ?? deps.timeZone?.() ?? hostTimeZone();
    // Last day is a fixed day, not a span back from now: its start (in the report zone, the host zone when none is read) is part of
    // both keys, so the first read after midnight or after a zone change is another read, also as a saved one.
    const since = bounds?.since ?? (window === "yesterday" ? yesterdayStart(deps.now(), deps.timeZone?.()) : null);
    const key = readKey(checkout, window, bounds, since);
    const load = async (): Promise<Read> => {
      // A new read replaces an earlier failure that nobody has been told about yet.
      backgroundFailed.delete(key);
      const out = JSON.parse(await (bounds ? deps.run(checkout, window, bounds) : deps.run(checkout, window))) as { since?: string | null; runs?: StatsRun[]; permissions?: unknown; delivery?: unknown };
      if (!Array.isArray(out.runs)) throw new Error("apm-flow stats printed no runs");
      // A shape the schema would refuse (or none, from an older CLI) is left out rather than failing the whole view.
      const permissions = permissionStatsSchema.safeParse(out.permissions);
      const delivery = deliveryStatsSchema.safeParse(out.delivery);
      const read: Read = {
        checkout, computedAt: new Date(deps.now()).toISOString(), since: out.since ?? null, runs: out.runs,
        permissions: permissions.success ? permissions.data : null,
        // With bounds the CLI reads the zone from the repository config: day rows for another zone than the bounds name are left out.
        delivery: sameZoneDays(delivery.success ? delivery.data : null, bounds?.timeZone),
      };
      await deps.saved?.save(key, { checkout, window, ...(bounds ? { bounds } : {}), read }).catch((e) => ignore("a read that could not be saved is still shown", e));
      return read;
    };
    if (!refresh && reads.state(key) !== "fresh") {
      // A background read that failed is reported once, to the next request (the client then stops asking and shows the
      // error over its figures). Without this, a read that always fails would restart on every poll of the client.
      const failure = backgroundFailed.get(key);
      if (failure) {
        backgroundFailed.delete(key);
        throw failure;
      }
      const old = await savedRead(key, checkout, window, { since, bounds, zone });
      if (old) {
        // Only the call that starts the read keeps its failure: a poll that joins a read that a refresh started must not
        // report the refresh's error a second time. The cache drops a failed read, so the request after the error tries again.
        const mine = reads.state(key) === "idle";
        const started = reads(key, false, load);
        if (mine) started.catch((e) => backgroundFailed.set(key, e as Error));
        return { read: old, stale: true };
      }
    }
    return { read: await reads(key, refresh, load), stale: false };
  }

  // Titles for the issues shown, cached for an hour; one that cannot be read keeps its number only.
  async function titles(repo: string, numbers: number[]): Promise<Record<number, string>> {
    const key = (n: number) => `${repo.toLowerCase()}#${n}`;
    // Read the cached ones now: a later insert may push one over the size cap.
    const known = new Map<number, string | null>();
    for (const n of numbers) { const t = titleCache.peek(key(n)); if (t !== undefined) known.set(n, t); }
    const missing = numbers.filter((n) => !known.has(n));
    if (missing.length) {
      const got = await deps.titles(repo, missing).catch((e) => { ignore("title request failed; nothing is cached", e); return null; });
      // A failed request caches nothing; numbers a successful one did not return are cached as unreadable.
      if (got) for (const n of missing) { known.set(n, got[n] ?? null); titleCache.set(key(n), got[n] ?? null); }
    }
    return Object.fromEntries(numbers.flatMap((n) => { const t = known.get(n); return t ? [[n, t]] : []; }));
  }

  // Eva reads: one entry per checkout, window and bounds in memory, and only the latest bounds of each checkout and window are
  // kept (a new key evicts the old one). A read that failed in the background is reported once, as for `apm.stats`.
  const evaReads = ttlCache<EvaRead>({ ttl: STATS_TTL, max: READS_MAX, now: deps.now });
  const evaLatest = new Map<string, string>();
  const evaFailed = new Map<string, Error>();

  // The command's JSON for the bounds, checked and with the Failure ranking titles. Throws EvaFailure or EvaOldCli only.
  async function fetchEva(checkout: string, repo: string, bounds: StatsBounds): Promise<EvaRead> {
    let raw: string;
    try {
      raw = await deps.eva!(checkout, bounds);
    } catch (e) {
      ignore("the Eva command failed; the board shows a fixed message", e);
      throw /Unknown command "eva"/.test((e as Error | undefined)?.message ?? "") ? new EvaOldCli() : new EvaFailure(EVA_TEXT.run);
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (e) {
      ignore("the Eva command printed no JSON; the board shows a fixed message", e);
      throw new EvaFailure(EVA_TEXT.shape);
    }
    const parsed = evaDocSchema.safeParse(json);
    if (!parsed.success) throw new EvaFailure(EVA_TEXT.shape);
    const doc = parsed.data;
    const same = (a: string | null, b: string) => a !== null && Date.parse(a) === Date.parse(b);
    const { current, previous } = doc.windows;
    if (!same(current.since, bounds.since) || !same(current.until, bounds.until) || !same(previous.since, bounds.previousSince) || !same(previous.until, bounds.since)) throw new EvaFailure(EVA_TEXT.other);
    const base = { computedAt: new Date(deps.now()).toISOString(), bounds, coverage: doc.coverage, ...(doc.reason ? { reason: doc.reason } : {}) };
    if (!doc.complete) return { ...base, complete: false, quality: null, reviews: null, ci: null, person: null, failures: null, change: null, titles: {} };
    if (!doc.quality || !doc.reviewOutcomes || !doc.ciRecovery || !doc.intervention || !doc.failures || !doc.comparison) throw new EvaFailure(EVA_TEXT.shape);
    // The issues of the first 5 Failure ranking classes, 3 each: at most 15 titles.
    const numbers = [...new Set(doc.failures.candidates.slice(0, 5).flatMap((c) => c.issues.slice(0, 3)))];
    const names = await titles(repo, numbers);
    return { ...base, complete: true, quality: doc.quality, reviews: doc.reviewOutcomes, ci: doc.ciRecovery, person: doc.intervention, failures: doc.failures, change: doc.comparison, titles: names };
  }

  // A saved complete read counts only for the same checkout, window and bounds.
  async function savedEva(key: string, checkout: string, window: EvaWindow, bounds: StatsBounds): Promise<EvaRead | null> {
    if (!deps.saved) return null;
    const file = await deps.saved.load(key).catch((e) => { ignore("saved Eva read unreadable; it is read again", e); return null; }) as { checkout?: unknown; window?: unknown; bounds?: unknown; read?: unknown } | null;
    if (!file || file.checkout !== checkout || file.window !== window || JSON.stringify(file.bounds) !== JSON.stringify(bounds)) return null;
    const read = evaReadSchema.safeParse(file.read);
    return read.success && read.data.complete && JSON.stringify(read.data.bounds) === JSON.stringify(bounds) ? read.data : null;
  }

  async function readEva(checkout: string, repo: string, window: EvaWindow, given: StatsBounds, refresh: boolean): Promise<{ read: EvaRead; stale: boolean }> {
    const bounds = normal(given);
    const pair = `${checkout}\0${window}`;
    const key = [pair, bounds.timeZone, bounds.previousSince, bounds.since, bounds.until].join("\0");
    const old = evaLatest.get(pair);
    // Only a finished entry of other bounds is dropped: a read that still runs stays, so callers on different bounds do not
    // start a new process on each request. A finished read of the old bounds then ages out with its TTL.
    if (old !== undefined && old !== key && evaReads.state(old) !== "running") { evaReads.delete(old); evaFailed.delete(old); }
    evaLatest.set(pair, key);
    const saveKey = `eva\0${pair}`;
    const load = async (): Promise<EvaRead> => {
      evaFailed.delete(key);
      const read = await fetchEva(checkout, repo, bounds);
      // Only a complete read is saved: a partial one must not replace a usable cold-start read.
      if (read.complete) await deps.saved?.save(saveKey, { checkout, window, bounds, read }).catch((e) => ignore("an Eva read that could not be saved is still shown", e));
      return read;
    };
    if (!refresh && evaReads.state(key) !== "fresh") {
      const failure = evaFailed.get(key);
      if (failure) {
        evaFailed.delete(key);
        throw failure;
      }
      const saved = await savedEva(saveKey, checkout, window, bounds);
      if (saved) {
        const mine = evaReads.state(key) === "idle";
        const started = evaReads(key, false, load);
        // A failure counts only while these are still the latest bounds of the checkout and window; nothing else would ever read or clear it.
        if (mine) started.catch((e) => { if (evaLatest.get(pair) === key) evaFailed.set(key, e as Error); });
        return { read: saved, stale: true };
      }
    }
    return { read: await evaReads(key, refresh, load), stale: false };
  }

  return {
    // How many entries each cache holds, for tests.
    cacheSizes: () => ({ reads: reads.size(), supervisorReads: supervisorReads.size(), closing: closing.size(), titles: titleCache.size(), eva: evaReads.size() }),
    // The repository's primary checkout on this host (the statsCheckouts setting, else a Paseo workspace), or null.
    // The engine host runs each repository's engine in it.
    async checkout(api: Api, repo: string): Promise<string | null> {
      return (await resolve(api, repo, false))?.path ?? null;
    },
    async agentStats(api: Api, input: { repo: string; window: StatsWindow; pr?: number; issues?: { offset: number; limit: number }; refresh?: boolean; bounds?: StatsBounds }): Promise<Result> {
      const { repos } = await deps.settings();
      if (!repos.includes(input.repo)) throw new Error(`${input.repo} is not one of the configured repositories.`);
      const refresh = !!input.refresh;
      if (input.bounds) {
        const problem = boundsProblem(input.window, input.bounds, deps.timeZone?.());
        if (problem) return { status: "error", message: problem };
      }
      let found: Found;
      try {
        found = await resolve(api, input.repo, refresh);
      } catch (e) {
        return { status: "error", message: `Couldn't list the Paseo workspaces: ${(e as Error).message}` };
      }
      if (!found) return { status: "no-checkout" };
      // A PR's runs are counted over all time, from the same read as the All window.
      const window = input.pr ? "all" : input.window;
      // A PR's closing issues are asked for beside the stats read, not after it. A failure is held as a settled result, so
      // it is never an unhandled rejection when the stats read fails first.
      const closingRead = input.pr
        ? closing(`${input.repo.toLowerCase()}#${input.pr}`, refresh, () => deps.closingIssues(input.repo, input.pr!)).then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e: e as Error }))
        : null;
      let read: Read;
      let stale: boolean;
      try {
        ({ read, stale } = await readStats(found.path, window, refresh, input.pr ? undefined : input.bounds));
      } catch (e) {
        return { status: "error", message: (e as Error).message };
      }
      if (input.pr) {
        // Without the closing issues the figure would leave out the issue's runs: an error, so the section is left out.
        const got = await closingRead!;
        if (!got.ok) return { status: "error", message: `Couldn't read the issues PR #${input.pr} closes: ${got.e.message}` };
        const issues = got.v;
        const view = statsView(prRuns(read.runs, input.pr, issues), { offset: 0, limit: 0 });
        return { status: "ok", checkout: read.checkout, computedAt: read.computedAt, since: null, ...view, byIssue: { rows: [], total: 0 }, permissions: null, delivery: null, ...(stale ? { stale } : {}) };
      }
      const view = statsView(read.runs, input.issues ?? { offset: 0, limit: STATS_FIRST });
      const names = await titles(input.repo, view.byIssue.rows.flatMap((r) => (r.issue === null ? [] : [r.issue])));
      const rows = view.byIssue.rows.map((r) => ({ ...r, title: r.issue === null ? null : names[r.issue] ?? null }));
      return { status: "ok", checkout: read.checkout, computedAt: read.computedAt, since: read.since, ...view, byIssue: { ...view.byIssue, rows }, permissions: read.permissions, delivery: read.delivery, ...(stale ? { stale } : {}), ...(input.bounds ? { bounds: input.bounds } : {}) };
    },

    // The Eva figures of one window (docs/design.md 13.4). Every failure is a fixed message; see EVA_TEXT.
    async eva(api: Api, input: { repo: string; window: EvaWindow; bounds: StatsBounds; refresh?: boolean }): Promise<EvaResult> {
      // Invalid settings throw a text with the raw validation error, which can hold setting values: it stays on the host.
      let repos: string[];
      try {
        ({ repos } = await deps.settings());
      } catch (e) {
        ignore("the settings could not be read; the board shows a fixed message", e);
        return { status: "error", message: EVA_TEXT.settings };
      }
      if (!repos.includes(input.repo)) return { status: "error", message: EVA_TEXT.repo };
      if (input.window !== "yesterday" && input.window !== "7d" && input.window !== "30d") return { status: "error", message: EVA_TEXT.window };
      if (boundsProblem(input.window, input.bounds, deps.timeZone?.())) return { status: "error", message: EVA_TEXT.bounds };
      const refresh = !!input.refresh;
      let found: Found;
      try {
        found = await resolve(api, input.repo, refresh);
      } catch (e) {
        ignore("the workspaces could not be listed; the board shows a fixed message", e);
        return { status: "error", message: EVA_TEXT.workspaces };
      }
      if (!found) return { status: "unavailable", reason: "checkout" };
      if (!deps.eva) return { status: "unavailable", reason: "cli" };
      try {
        const { read, stale } = await readEva(found.path, input.repo, input.window, input.bounds, refresh);
        return { status: "ok", ...read, bounds: input.bounds, ...(stale ? { stale } : {}) };
      } catch (e) {
        return e instanceof EvaOldCli ? { status: "unavailable", reason: "cli" } : { status: "error", message: e instanceof EvaFailure ? e.message : EVA_TEXT.run };
      }
    },

    // The supervisor's day: from the midnight of the report time zone. The cache key holds that instant, so a new day or a new zone misses it.
    async supervisorSummary(api: Api, input: { repo: string; refresh?: boolean }): Promise<SupervisorResult> {
      const { repos } = await deps.settings();
      if (!repos.includes(input.repo)) throw new Error(`${input.repo} is not one of the configured repositories.`);
      const refresh = !!input.refresh;
      let found: Found;
      try {
        found = await resolve(api, input.repo, refresh);
      } catch (e) {
        return { status: "error", message: `Couldn't list the Paseo workspaces: ${(e as Error).message}` };
      }
      if (!found) return { status: "no-checkout" };
      // The zone is read on every call, so a saved, reset or CLI-changed zone applies at once; without a reader, the host zone.
      const zone = deps.timeZone?.();
      const since = zone ? dayStart(deps.now(), zone) : new Date(deps.now()).setHours(0, 0, 0, 0);
      const sinceIso = new Date(since).toISOString();
      try {
        const day = await supervisorReads(`${found.path}\0${sinceIso}`, refresh, async () => {
          const raw = await deps.supervisor(found.path, sinceIso);
          const parsed = supervisorDaySchema.safeParse(typeof raw === "string" ? JSON.parse(raw) : raw);
          if (!parsed.success) throw new Error("apm-flow supervisor summary printed a shape the board does not know. Update the board and apm-flow together.");
          return { computedAt: new Date(deps.now()).toISOString(), day: parsed.data };
        });
        return { status: "ok", ...day };
      } catch (e) {
        return { status: "error", message: e instanceof SyntaxError ? "apm-flow supervisor summary printed no JSON." : (e as Error).message };
      }
    },

    // For Settings: where each board repository's statistics come from now.
    async checkouts(api: Api) {
      const { repos } = await deps.settings();
      const found = await Promise.all(repos.map((repo) => resolve(api, repo, true).catch((e) => { ignore("checkout of a repository could not be resolved; it shows none", e); return null; })));
      return { checkouts: repos.map((repo, i) => ({ repo, path: found[i]?.path ?? null, source: found[i]?.source ?? null })) };
    },

    // Before Settings are saved: every path typed must be a git checkout whose origin is its repository.
    async check(checkouts: Record<string, string>) {
      const errors: Record<string, string> = {};
      await Promise.all(Object.entries(checkouts).map(async ([repo, raw]) => {
        const path = raw.trim();
        if (!path) return;
        if (!isAbsolute(path)) return void (errors[repo] = "Use an absolute path");
        const remote = await deps.remoteOf(path).catch((e) => { ignore("remote of the given path unreadable; it is reported as not a checkout", e); return null; });
        if (!remote || !sameName(remote, repo)) errors[repo] = `Not a checkout of ${repo}`;
      }));
      return { errors };
    },
  };
}

/* ---------- The real dependencies (index.server.ts) ---------- */

const execFileP = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024; // the JSON lists every run
export const statsTimeout = (window: StatsWindow) => (window === "all" ? 120_000 : 60_000);

// The plugin's own bin/apm-flow.mjs, the same version as the board: found by walking up from a directory.
export function bundledCli(from: string): string | null {
  for (let dir = from, i = 0; i < 6; i++, dir = dirname(dir)) {
    const cli = join(dir, "bin", "apm-flow.mjs");
    if (existsSync(cli)) return cli;
  }
  return null;
}

// This module's directory, or null. Paseo bundles the plugin server and evaluates it from memory, where
// import.meta.url is undefined (fileURLToPath(undefined) threw "The \"path\" argument must be of type string");
// it is set only when the file runs unbundled (tests, development).
export function moduleDir(url: unknown): string | null {
  try {
    return typeof url === "string" || url instanceof URL ? dirname(fileURLToPath(url)) : null;
  } catch (e) {
    ignore("a URL that is not a file path has no module directory", e);
    return null;
  }
}

// The installed plugin's directory, from Paseo itself: every plugin process gets PASEO_CLI (and PASEO_HOME, which
// selects the same daemon home). "apm" is the id in paseo-plugin.json.
export async function installedPluginDir(): Promise<string | null> {
  const out = (await execFileP(process.env.PASEO_CLI || "paseo", ["plugin", "ls", "apm", "--json"], { timeout: 15_000 })).stdout;
  const list = JSON.parse(out) as { path?: unknown }[] | { path?: unknown };
  const dir = (Array.isArray(list) ? list[0] : list)?.path;
  return typeof dir === "string" && dir ? dir : null;
}

// The bundled CLI: next to this module when it runs unbundled, else in the installed plugin's directory. A found path
// is kept for the life of the process; a failed lookup is retried on the next request.
let found: string | null = null;
// opts.url replaces import.meta.url in tests, undefined included (a default parameter would ignore an undefined).
export async function locateCli(opts: { url?: unknown; pluginDir?: () => Promise<string | null> } = {}): Promise<string | null> {
  const pluginDir = opts.pluginDir ?? installedPluginDir;
  const here = moduleDir("url" in opts ? opts.url : import.meta.url);
  const local = here ? bundledCli(here) : null;
  if (local) return local;
  if (found && existsSync(found)) return found;
  const dir = await pluginDir().catch((e) => { ignore("plugin directory unavailable; no bundled engine CLI", e); return null; });
  found = dir ? bundledCli(dir) : null;
  return found;
}

// The protocol between the engine host (this board) and the CLI it runs: the commands, flags and JSON it relies on
// (`engine tick --paseo --json --snapshot-max-age`, `engine broker`, the panel commands, `engine merge-queue --json`, `engine serve --stdio`, `config --view --json`, `model --light`). package.json
// declares the same number as `apm.engineHost` (test/stats.test.ts keeps the two equal). Bump both when that interface
// changes, so a board never runs a global CLI that does not speak it.
export const ENGINE_HOST_PROTOCOL = 5;

// The engine's CLI: the global apm-flow (`npm i -g`) when it speaks this board's protocol, else the bundled one. With the
// global one, the engine, the CLI on PATH and the installed skills come from one install, so updating the CLI updates
// the engine on its next tick and the plugin only carries the board. A global package without the protocol (an older
// APM, or an unrelated package named apm) is never run. APM_ENGINE_CLI overrides the choice: `bundled`, or a path to
// bin/apm-flow.mjs (to try engine changes from a plugin installed from a worktree). `npm root -g` (the npm on the
// daemon's PATH, so not on Windows, where it is npm.cmd) is asked again after ROOT_TTL_MS, a failure after
// ROOT_RETRY_MS, and concurrent callers share one lookup.
const ROOT_TTL_MS = 10 * 60_000;
const ROOT_RETRY_MS = 60_000;
let rootLookup: { at: number; ok: boolean; value: Promise<string | null> } | null = null;
function globalNpmRoot(now = Date.now()): Promise<string | null> {
  if (!rootLookup || now - rootLookup.at > (rootLookup.ok ? ROOT_TTL_MS : ROOT_RETRY_MS)) {
    const entry = { at: now, ok: true, value: Promise.resolve<string | null>(null) };
    entry.value = execFileP("npm", ["root", "-g"], { timeout: 15_000 }).then((r) => r.stdout.trim() || null, () => { entry.ok = false; return null; });
    rootLookup = entry;
  }
  return rootLookup.value;
}
const speaksProtocol = (pkgJson: string | null) => {
  try {
    return (JSON.parse(pkgJson ?? "") as { apm?: { engineHost?: unknown } }).apm?.engineHost === ENGINE_HOST_PROTOCOL;
  } catch (e) {
    ignore("an unreadable package.json does not speak the protocol", e);
    return false;
  }
};
// The global CLI when it speaks this board's protocol. One that does not is never run, because it lacks this board's
// commands: the bundled copy is the safe read, and `mismatch` says so, with the fix.
function globalChoice(root: string | null, exists: (file: string) => boolean, read: (file: string) => string | null): { cli: string | null; mismatch: string | null } {
  const global = root ? join(root, "apm", "bin", "apm-flow.mjs") : null;
  if (!root || !global || !exists(global)) return { cli: null, mismatch: null };
  if (speaksProtocol(read(join(root, "apm", "package.json")))) return { cli: global, mismatch: null };
  return { cli: null, mismatch: `the global apm-flow at ${global} does not speak engine host protocol ${ENGINE_HOST_PROTOCOL}, so the bundled copy runs; update it (npm i -g apm) or update and reload the plugin (paseo plugin update apm --yes, then paseo plugin reload apm)` };
}
let lastChoice: string | null = null;
let lastMismatch: string | null = null;
export async function locateEngineCli(opts: { npmRoot?: () => Promise<string | null>; read?: (file: string) => string | null; exists?: (file: string) => boolean; bundled?: () => Promise<string | null>; env?: Record<string, string | undefined>; log?: (line: string) => void } = {}): Promise<string | null> {
  const exists = opts.exists ?? existsSync;
  const override = (opts.env ?? process.env).APM_ENGINE_CLI;
  const bundled = opts.bundled ?? (() => locateCli());
  let cli: string | null;
  let mismatch: string | null = null;
  if (override && override !== "bundled") cli = exists(override) ? override : null;
  else {
    const root = override === "bundled" ? null : await (opts.npmRoot ?? globalNpmRoot)().catch((e) => { ignore("global npm root unavailable; no global engine CLI", e); return null; });
    const found = globalChoice(root, exists, opts.read ?? readTextOrNull);
    cli = found.cli ?? await bundled();
    mismatch = found.mismatch;
  }
  const log = opts.log ?? ((line: string) => console.warn(line));
  if (cli !== lastChoice) {
    log(`engine host: apm-flow is ${cli ?? "not found"}${override ? ` (APM_ENGINE_CLI=${override})` : ""}`);
    lastChoice = cli;
  }
  // The mismatch is tracked next to the path: the bundled copy stays selected when an incompatible global one appears later.
  if (mismatch !== lastMismatch) {
    if (mismatch) log(`engine host: warning: ${mismatch}`);
    lastMismatch = mismatch;
  }
  return cli;
}

// Runs the bundled CLI with this process's runtime. Paseo's plugin process may be its Electron helper rather than Node;
// ELECTRON_RUN_AS_NODE makes it act as Node (Node ignores it). If that runtime cannot start, `node` from PATH is tried.
export const runBundled = (cwd: string, window: StatsWindow, given?: string | null, bounds?: StatsBounds) =>
  runCli(cwd, ["stats", "--json", ...(bounds ? ["--since", bounds.since, "--until", bounds.until, "--previous-since", bounds.previousSince] : ["--since", window])], "stats", statsTimeout(window), given, "Try a shorter window.");

// `apm-flow eva --json` for the bounds. The budget (50 s) is shorter than the timeout (60 s), so a slow read stops at the
// budget and returns a partial result before this process stops the command.
export const runEva = (cwd: string, bounds: StatsBounds, given?: string | null) =>
  runCli(cwd, ["eva", "--json", "--since", bounds.since, "--until", bounds.until, "--previous-since", bounds.previousSince, "--max-elapsed-ms", "50000"], "eva", 60_000, given, "");

// `apm-flow supervisor summary --json --since <iso>`: the supervisor's day, read from the event log.
export const runSupervisorSummary = (cwd: string, sinceIso: string, given?: string | null) =>
  runCli(cwd, ["supervisor", "summary", "--json", "--since", sinceIso], "supervisor summary", 30_000, given, "");

async function runCli(cwd: string, rest: string[], name: string, timeout: number, given: string | null | undefined, hint: string): Promise<string> {
  const cli = given ?? (await locateCli());
  if (!cli) throw new Error("Couldn't find the board's bundled apm-flow (bin/apm-flow.mjs): this module has no file URL, and `paseo plugin ls apm` did not name the plugin's directory.");
  const args = [cli, ...rest];
  const tail = hint ? ` ${hint}` : "";
  const opts = { cwd, timeout, maxBuffer: MAX_BUFFER, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } };
  const attempt = (bin: string) => execFileP(bin, args, opts).then((r) => r.stdout);
  try {
    return await attempt(process.execPath).catch((e: { code?: string }) => (e.code === "ENOENT" || e.code === "EACCES" ? attempt("node") : Promise.reject(e)));
  } catch (e) {
    const err = e as { killed?: boolean; signal?: string; code?: string | number; stderr?: string; message: string };
    if (err.killed || err.signal === "SIGTERM") throw new Error(`apm-flow ${name} timed out after ${timeout / 1000} s.${tail}`);
    if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new Error(`apm-flow ${name} printed more than 64 MiB.${tail}`);
    if (err.code === "ENOENT") throw new Error(`Couldn't start Node to run apm-flow ${name}.`);
    const text = (err.stderr || err.message).trim().split("\n").filter(Boolean).at(-1) ?? err.message;
    throw new Error(text.replace(/^apm-flow( (stats|supervisor))?:\s*/, `apm-flow ${name}: `));
  }
}

// The primary checkout of a directory: the parent of git's common directory (which is the same for every linked
// worktree), as `primaryRoot` in workflow/lib/config.mjs does.
export async function primaryOf(dir: string): Promise<string | null> {
  try {
    const common = (await execFileP("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"])).stdout.trim();
    return basename(common) === ".git" ? dirname(common) : (await execFileP("git", ["-C", dir, "rev-parse", "--show-toplevel"])).stdout.trim() || null;
  } catch (e) {
    ignore("a directory outside a git checkout has no repository root", e);
    return null;
  }
}

// The real saved reads: one JSON file per checkout and window under the state base (board-stats/<hash of the key>.json).
// A write goes to a temporary file and is then renamed, so a reader never sees half a file. `dir` is for tests and the
// benchmark; the default is the board's state directory.
export function fileSavedReads(dir: string = join(stateBase(), "board-stats")): SavedReads {
  const fileOf = (key: string) => join(dir, `${createHash("sha256").update(key).digest("hex")}.json`);
  return {
    async load(key) {
      return JSON.parse(await readFile(fileOf(key), "utf8"));
    },
    async save(key, value) {
      const file = fileOf(key);
      const tmp = `${file}.${process.pid}.tmp`;
      await mkdir(dir, { recursive: true });
      await writeFile(tmp, JSON.stringify(value));
      await rename(tmp, file);
    },
  };
}

// The registry file `apm-flow repos` keeps (server/apm-paths.mjs registryPath)
// ({ repos: [{ slug, path }] }). Anything unreadable is an empty registry; the file holds no secrets.
export async function readRepoRegistry(env: Record<string, string | undefined> = process.env): Promise<Record<string, string>> {
  const file = registryPath(env);
  try {
    const data = JSON.parse(await readFile(file, "utf8")) as { repos?: { slug?: unknown; path?: unknown }[] };
    return Object.fromEntries((data.repos ?? []).filter((r) => typeof r.slug === "string" && typeof r.path === "string").map((r) => [(r.slug as string).toLowerCase(), r.path as string]));
  } catch (e) {
    ignore("a missing or broken repository list maps no slugs", e);
    return {};
  }
}
