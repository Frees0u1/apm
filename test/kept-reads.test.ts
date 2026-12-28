// Kept reads (client/kept-read.ts, client/runsSections.ts, client/repo-scope.ts): a read starts from the last good answer, marks
// it old, refreshes at once and replaces it; a PR action never sends from kept data. React-free: a query client and observer
// stand for the hooks, and the tracker takes a fake store.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { QueryClient, QueryObserver, type QueryKey } from "@tanstack/react-query";
import { keptGet as storeGet, keptPut as storePut } from "../client/kept-data.ts";
import { isKeptAt, keptKey, keptNow, keptOptions, keptSince, listFailure, noErrors, readKept } from "../client/kept-read.ts";
import { issuesView, prsView } from "../client/repo-scope.ts";
import { createRunsTracker, type KeptPages, type PageResult } from "../client/runsSections.ts";
import { createTabTimings, tabTimings } from "../client/tab-timings.ts";
import { agentStats, boardPrs, keptStatsSchema, supervisorSummary, whoami } from "../shared/contracts.ts";
import { pickDay } from "../client/report-day.ts";

const src = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
// The tests name an entry by the RPC name, as the hooks do.
// The entry is from an earlier session: it is a few milliseconds old when a test reads it, so a fresh answer has a later time.
const keptPut = (repo: string, rpcName: string, value: unknown) => {
  const ok = storePut(repo, keptKey(rpcName), value);
  for (const start = Date.now(); Date.now() - start < 3;) { /* wait */ }
  return ok;
};
const keptGet = <T>(repo: string, rpcName: string, schema: Parameters<typeof storeGet<T>>[2]) => storeGet(repo, keptKey(rpcName), schema);
const tick = () => new Promise((resolve) => setTimeout(resolve, 15));
let n = 0;
// A repository name of its own per test: the kept store of the module is shared.
const repoName = () => `acme/kept-${++n}`;

const me = (user: string) => ({ user, error: null });
function whoamiRead(qc: QueryClient, repo: string, run: () => Promise<{ user: string | null; error: string | null }>, calls?: { n: number }) {
  const key: QueryKey = ["apm", "me", repo];
  const observer = new QueryObserver(qc, {
    queryKey: key,
    queryFn: (ctx) => { if (calls) calls.n++; return readKept(ctx, { repo, contract: whoami, views: ["agents"], good: (r) => r.user !== null && r.error === null }, run); },
    retry: false,
    ...keptOptions({ key, repo, name: whoami.name, schema: whoami.output, staleMs: 60_000 }),
  });
  return { key, observer };
}

test("a kept answer is the first data, is old at once, and a fresh answer replaces it", async () => {
  const repo = repoName();
  keptPut(repo, whoami.name, me("old"));
  const qc = new QueryClient();
  const calls = { n: 0 };
  const { key, observer } = whoamiRead(qc, repo, async () => me("new"), calls);
  const first = observer.getCurrentResult();
  assert.deepEqual(first.data, me("old"), "the kept answer shows before any read");
  assert.notEqual(keptSince(key, first), null, "and it is marked old");
  const stop = observer.subscribe(() => undefined);
  await tick();
  assert.equal(calls.n, 1, "the read starts at once, even though the kept entry is younger than the stale time");
  const done = observer.getCurrentResult();
  assert.deepEqual(done.data, me("new"));
  assert.equal(keptSince(key, done), null, "the mark goes");
  assert.deepEqual(keptGet(repo, whoami.name, whoami.output)?.value, me("new"), "the good answer is stored");
  stop();
});

test("a fresh answer equal to the kept one still clears the old-data state", async () => {
  const repo = repoName();
  keptPut(repo, whoami.name, me("same"));
  const qc = new QueryClient();
  const { key, observer } = whoamiRead(qc, repo, async () => me("same"));
  const before = observer.getCurrentResult().data;
  const stop = observer.subscribe(() => undefined);
  await tick();
  const after = observer.getCurrentResult();
  assert.equal(after.data, before, "structural sharing returns the same object");
  assert.equal(keptSince(key, after), null, "the update time, not the object, tells fresh from kept");
  stop();
});

test("a failed refresh keeps the data, the old-data state and the error, and a successful Retry clears both", async () => {
  const repo = repoName();
  keptPut(repo, whoami.name, me("old"));
  const qc = new QueryClient();
  let fail = true;
  const { key, observer } = whoamiRead(qc, repo, async () => { if (fail) throw new Error("offline"); return me("new"); });
  const stop = observer.subscribe(() => undefined);
  await tick();
  const failed = observer.getCurrentResult();
  assert.equal(failed.error?.message, "offline");
  assert.deepEqual(failed.data, me("old"));
  assert.notEqual(keptSince(key, failed), null);
  fail = false;
  await observer.refetch();
  const ok = observer.getCurrentResult();
  assert.equal(ok.error, null);
  assert.deepEqual(ok.data, me("new"));
  assert.equal(keptSince(key, ok), null);
  stop();
});

test("a miss uses the normal loading path, and another repository has no kept answer", async () => {
  const repo = repoName();
  keptPut(repoName(), whoami.name, me("elsewhere"));
  const qc = new QueryClient();
  const { key, observer } = whoamiRead(qc, repo, async () => me("fresh"));
  const first = observer.getCurrentResult();
  assert.equal(first.data, undefined);
  assert.equal(first.status, "pending");
  assert.equal(keptSince(key, first), null);
  const stop = observer.subscribe(() => undefined);
  await tick();
  assert.deepEqual(observer.getCurrentResult().data, me("fresh"));
  stop();
});

test("an entry that does not match the contract is a miss", () => {
  const repo = repoName();
  keptPut(repo, whoami.name, { user: 5 });
  const qc = new QueryClient();
  const { observer } = whoamiRead(qc, repo, async () => me("x"));
  assert.equal(observer.getCurrentResult().data, undefined);
});

test("a list with a repository error inside a good call is not stored, and the older entry stays the last good one", async () => {
  const repo = repoName();
  const good = { prs: [], repos: [repo], errors: [], supervisors: [] };
  keptPut(repo, boardPrs.name, good);
  const qc = new QueryClient();
  const key: QueryKey = ["apm", "prs", repo];
  const bad = { ...good, errors: [{ repo, message: "rate limited" }] };
  await qc.fetchQuery({ queryKey: key, queryFn: (ctx) => readKept(ctx, { repo, contract: boardPrs, views: ["reviews"], good: noErrors }, async () => bad) });
  assert.deepEqual(keptGet(repo, boardPrs.name, boardPrs.output)?.value, good);
  const next = { ...good, prs: [] as never[], repos: [repo, "other/x"] };
  await qc.fetchQuery({ queryKey: key, staleTime: 0, queryFn: (ctx) => readKept(ctx, { repo, contract: boardPrs, views: ["reviews"], good: noErrors }, async () => next) });
  assert.deepEqual(keptGet(repo, boardPrs.name, boardPrs.output)?.value.repos, [repo, "other/x"]);
});

test("a kept list whose refresh answers with a repository error keeps its rows, the mark and the PR guard, with the error and Retry", async () => {
  const repo = repoName();
  const good = { prs: [], repos: [repo], errors: [], supervisors: [] };
  keptPut(repo, boardPrs.name, good);
  const bad = { ...good, errors: [{ repo, message: "rate limited" }] };
  const qc = new QueryClient();
  const key: QueryKey = ["apm", "prs", repo];
  let answer: { prs: never[]; repos: string[]; errors: { repo: string; message: string }[]; supervisors: never[] } = bad;
  const observer = new QueryObserver(qc, {
    queryKey: key, retry: false,
    queryFn: (ctx) => readKept(ctx, { repo, contract: boardPrs, views: ["reviews"], good: noErrors, failure: listFailure }, async () => answer),
    ...keptOptions({ key, repo, name: boardPrs.name, schema: boardPrs.output, staleMs: 60_000 }),
  });
  const stop = observer.subscribe(() => undefined);
  await tick();
  const failed = observer.getCurrentResult();
  assert.equal(failed.error?.message, "rate limited");
  assert.deepEqual(failed.data, good);
  assert.notEqual(keptSince(key, failed), null);
  assert.equal(keptNow(qc, key), true);
  answer = good;
  await observer.refetch();
  const ok = observer.getCurrentResult();
  assert.equal(ok.error, null);
  assert.equal(keptSince(key, ok), null);
  assert.equal(keptNow(qc, key), false);
  stop();
});

test("Stats keeps one window per repository: another window is a miss, and an unknown window is a miss", () => {
  const repo = repoName();
  const ok = { status: "ok" as const, checkout: "c", computedAt: "2026-12-27T00:00:00Z", since: null, totals: { key: "t", runs: 0, activeMs: 0, messages: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 }, costUsd: 0, unpriced: false }, byRole: [], byIssue: { rows: [], total: 0 }, unpriced: false, permissions: null, delivery: null };
  assert.equal(keptStatsSchema.safeParse({ window: "30d", data: ok }).success, true);
  assert.equal(keptStatsSchema.safeParse({ window: "3y", data: ok }).success, false);
  keptPut(repo, agentStats.name, { window: "30d", data: ok });
  const options = (window: string) => keptOptions({ key: ["apm", "stats", repo, window], repo, name: agentStats.name, schema: keptStatsSchema, staleMs: 1, pick: (s) => (s.window === window ? s.data : null) });
  assert.equal(options("30d").initialData()?.status, "ok");
  assert.equal(options("7d").initialData(), undefined);
  keptPut(repo, agentStats.name, { window: "3y", data: ok });
  assert.equal(options("30d").initialData(), undefined, "an entry with an unknown window is a miss");
});

test("Supervisor today: a kept summary seeds the view only for the same day start; another or a missing since is a miss", () => {
  const repo = repoName();
  const since = "2026-12-27T15:00:00.000Z";
  const swaps = (s: string | null) => ({ status: "ok" as const, computedAt: "2026-12-28T04:00:00.000Z", day: { since: s, swaps: 4, permissions: { approved: 0, escalated: 0 }, code: { approved: 0, escalated: 0 }, defects: [] } });
  const options = (start: string) => keptOptions({ key: ["apm", "supervisor-day", repo, "Asia/Tokyo", start], repo, name: supervisorSummary.name, schema: supervisorSummary.output, staleMs: 0, pick: pickDay(start) });
  keptPut(repo, supervisorSummary.name, swaps(since));
  const hit = options(since).initialData();
  assert.equal(hit?.status === "ok" && hit.day.swaps, 4, "the same start seeds the view");
  assert.equal(options("2026-12-28T15:00:00.000Z").initialData(), undefined, "a new cutoff is a miss");
  keptPut(repo, supervisorSummary.name, swaps(null));
  assert.equal(options(since).initialData(), undefined, "a summary without since is a miss");
  keptPut(repo, supervisorSummary.name, { status: "no-checkout" });
  assert.equal(options(since).initialData(), undefined, "a non-ok answer is a miss");
});

test("a kept read is listed once in Tab opens as cached, and the refresh does not replace that entry", async () => {
  const repo = repoName();
  keptPut(repo, whoami.name, me("old"));
  const qc = new QueryClient();
  tabTimings.ensure(`agents|${repo}`, "Agents", repo, "agents");
  const { observer } = whoamiRead(qc, repo, async () => me("new"));
  const stop = observer.subscribe(() => undefined);
  await tick();
  assert.deepEqual(observer.getCurrentResult().data, me("new"), "the refresh ran");
  const [open] = tabTimings.snapshot();
  assert.deepEqual(open.rpcs.map((p) => [p.name, p.status]), [["apm.whoami", "cached"]]);
  stop();
  tabTimings.ensure(null);
});

test("a cached read part is the first part of its name and is not timed again", () => {
  const tt = createTabTimings({ now: () => 1 });
  tt.ensure("docs|a/b", "Docs", "a/b", "docs");
  tt.startRpc("apm.docs.list", ["docs"], true).end();
  tt.startRpc("apm.docs.list", ["docs"], true).end();
  tt.startRpc("apm.docs.list", ["other"], true).end();
  const [r] = tt.snapshot();
  assert.deepEqual(r.rpcs.map((p) => p.status), ["cached"]);
});

test("a PR action does not send from kept PRs: the view is kept, not full, and the cache says kept until a fresh answer, equal or not", async () => {
  const repo = repoName();
  const list = { prs: [], repos: [repo], errors: [], supervisors: [] };
  keptPut(repo, boardPrs.name, list);
  const qc = new QueryClient();
  const key = ["apm", "prs", repo] as const;
  const options = keptOptions({ key, repo, name: boardPrs.name, schema: boardPrs.output, staleMs: 30_000 });
  const observer = new QueryObserver(qc, { queryKey: key, queryFn: (ctx) => readKept(ctx, { repo, contract: boardPrs, views: ["reviews"], good: noErrors }, async () => ({ ...list })), ...options });
  const shown = observer.getCurrentResult();
  const kept = keptSince(key, shown) !== null;
  assert.equal(kept, true);
  assert.equal(keptNow(qc, key), true, "a write asks the cache and finds kept data");
  const input = { data: shown.data, failed: false, loading: false, repo, preview: undefined };
  assert.equal(prsView({ ...input, kept }).kind, "kept", "the list is not full while it is kept: no action");
  assert.equal(prsView({ ...input, kept, failed: true }).kind, "kept", "a failed read keeps the rows, still with no action");
  assert.equal(issuesView({ ...input, kept }).kind, "kept");
  const stop = observer.subscribe(() => undefined);
  await tick();
  assert.equal(keptNow(qc, key), false, "an identical fresh list of the same repository enables the actions");
  assert.equal(prsView({ ...input, kept: keptSince(key, observer.getCurrentResult()) !== null }).kind, "full");
  stop();
  assert.equal(keptNow(qc, ["apm", "prs", "none/none"]), true, "no list is no permission");
});

test("every send from the review sheet goes through the guard", () => {
  const board = src("client/ReviewBoard.tsx");
  assert.equal(board.match(/mut\.mutate\(/g)?.length, 1, "one call of the mutation, inside send");
  assert.match(board, /const send = \(act: PrAct\) => \{\n {4}if \(!canSend\(\)\) return false;\n {4}mut\.mutate\(act\);/);
  assert.match(board, /canSend=\{\(\) => !q\.keptNow\(\)\}/);
  assert.match(board, /listed=\{!!listed && view\.kind === "full"\}/);
});

test("the settle of local edits waits for a fresh list", () => {
  const context = src("client/board-context.ts");
  assert.match(context, /!isKeptAt\(\["apm", "issues", repo\], q\.dataUpdatedAt\)\) applied\.settleIssues/);
  assert.match(context, /!isKeptAt\(\["apm", "prs", repo\], q\.dataUpdatedAt\)\) applied\.settlePrs/);
  assert.equal(isKeptAt(["x"], 0), false);
});

/* ---------- The Runs sections ---------- */

const row = (run: string) => ({ run, role: "implementer", ref: { issue: 1, pr: null }, state: "running", attempt: 1, provider: null, model: null, startedBy: null, times: {}, note: null, agentId: null, result: null, delivery: null, routed: null }) as unknown as PageResult["runs"][number];
const page = (...runs: string[]): PageResult => ({ runs: runs.map(row), more: 0, cursor: runs.length ? `c-${runs[runs.length - 1]}` : null });

function fakeKept(initial: Partial<Record<"attention" | "history", PageResult>> = {}) {
  const stored = { ...initial };
  const puts: [string, PageResult][] = [];
  const kept: KeptPages = {
    get: (_repo, section) => (stored[section] ? { page: stored[section]!, savedAt: 42 } : null),
    put: (_repo, section, p) => { stored[section] = p; puts.push([section, p]); },
  };
  return { kept, puts, stored };
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function tracker(kept: KeptPages) {
  const snaps: { attention: { runs: string[]; keptAt: number | null; loading: boolean; error: string | null } | null; history: { runs: string[]; keptAt: number | null; loading: boolean; error: string | null } | null }[] = [];
  const reads: { section: string; before?: string; cached: boolean; d: ReturnType<typeof deferred<PageResult>> }[] = [];
  const t = createRunsTracker({
    attentionPage: (_r, cached) => { const d = deferred<PageResult>(); reads.push({ section: "attention", cached, d }); return d.promise; },
    runsPage: (_r, before, cached = false) => { const d = deferred<PageResult>(); reads.push({ section: "history", before, cached, d }); return d.promise; },
    runRecord: () => new Promise(() => undefined),
  }, (s) => {
    const short = (x: typeof s.attention) => (x ? { runs: x.runs.map((r) => r.run), keptAt: x.keptAt, loading: x.loading, error: x.error } : null);
    snaps.push({ attention: short(s.attention), history: short(s.history) });
  }, String, kept);
  return { t, snaps, reads, last: () => snaps[snaps.length - 1] };
}

test("a section shows its kept first page at once, reads it again, and the fresh first page replaces it", async () => {
  const { kept, puts } = fakeKept({ attention: page("r1", "r2") });
  const x = tracker(kept);
  x.t.select("a/b", "attention", "", new Set());
  assert.deepEqual(x.last().attention, { runs: ["r1", "r2"], keptAt: 42, loading: false, error: null });
  assert.equal(x.reads[0].cached, true, "the read refreshes kept rows");
  x.reads[0].d.resolve(page("r3"));
  await tick();
  assert.deepEqual(x.last().attention, { runs: ["r3"], keptAt: null, loading: false, error: null });
  assert.deepEqual(puts.map(([s, p]) => [s, p.runs.map((r) => r.run)]), [["attention", ["r3"]]]);
});

test("a section with no kept page loads as before, and a failed first read keeps the kept rows with the error", async () => {
  const bare = tracker(fakeKept().kept);
  bare.t.select("a/b", "all", "", new Set());
  assert.deepEqual(bare.last().history, { runs: [], keptAt: null, loading: true, error: null });
  assert.equal(bare.reads[0].cached, false);
  const { kept } = fakeKept({ history: page("h1") });
  const x = tracker(kept);
  x.t.select("a/b", "all", "", new Set());
  x.reads[0].d.reject(new Error("offline"));
  await tick();
  assert.deepEqual(x.last().history, { runs: ["h1"], keptAt: 42, loading: false, error: "Error: offline" });
});

test("a late first page for another repository or filter writes nothing and stores nothing", async () => {
  const { kept, puts } = fakeKept({ history: page("h1") });
  const x = tracker(kept);
  x.t.select("a/b", "all", "", new Set());
  x.t.select("c/d", "all", "", new Set());
  x.reads[0].d.resolve(page("late"));
  await tick();
  assert.deepEqual(puts, []);
  assert.ok(!x.snaps.some((s) => s.history?.runs.includes("late")));
});

test("later pages never overwrite the kept first page, and kept rows take no later page", async () => {
  const { kept, puts, stored } = fakeKept({ history: page("h1") });
  const x = tracker(kept);
  x.t.select("a/b", "all", "", new Set());
  x.t.showMore();
  assert.equal(x.reads.length, 1, "a cursor from an earlier read is not used");
  x.reads[0].d.resolve(page("h2"));
  await tick();
  assert.equal(puts.length, 1);
  x.t.showMore();
  assert.equal(x.reads.length, 2);
  assert.equal(x.reads[1].before, "c-h2");
  x.reads[1].d.resolve(page("h3"));
  await tick();
  assert.deepEqual(x.last().history?.runs, ["h2", "h3"]);
  assert.equal(puts.length, 1, "the second page is not stored");
  assert.deepEqual(stored.history?.runs.map((r) => r.run), ["h2"]);
});

test("a live row keeps priority over the same run in the kept history page", () => {
  const { kept } = fakeKept({ history: page("live1", "h1") });
  const x = tracker(kept);
  x.t.select("a/b", "all", "", new Set(["live1"]));
  assert.deepEqual(x.last().history?.runs, ["h1"]);
});

test("the Runs hook stores and reads the pages through the contract names", () => {
  const paging = src("client/useRunsPaging.ts");
  assert.match(paging, /keptGet\(repo, keptKey\(attentionPage\.name\), attentionPage\.output\)/);
  assert.match(paging, /keptGet\(repo, keptKey\(runsPage\.name\), runsPage\.output\)/);
});
