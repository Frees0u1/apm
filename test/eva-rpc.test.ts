// The apm.eva RPC (docs/design.md 13.4): bounds, fixed errors, titles and freshness. The command runner, the title source and
// the saved store are fakes, so no test opens a port, a socket or a process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentEva, evaStatsOk } from "../shared/stats.ts";
import { createStats, STATS_TTL, type StatsDeps } from "../server/stats.ts";

const ZONE = "Asia/Singapore";
const SINCE = "2026-12-23T16:00:00.000Z";
const UNTIL = "2026-12-30T16:00:00.000Z";
const PREV = "2026-12-16T16:00:00.000Z";
const b7 = { timeZone: ZONE, previousSince: PREV, since: SINCE, until: UNTIL };
const candidate = (cls: string, issues: number[]) => ({ class: cls, tier: "quality", cause: "attributed", affected: issues.length, exposed: 10, rate: { count: 1, denominator: 10, rate: 0.1 }, recurring: false, issues });

// What `apm-flow eva --json` prints (workflow/lib/eva-public.mjs): empty datasets, with the Failure ranking set.
const nil = null;
const rate0 = { count: nil, denominator: nil, rate: nil };
const stat0 = { count: nil, median: nil, p90: nil };
const part0 = { read: 0, cut: 0 };
const side0 = { runs: part0, events: part0, decisions: part0, recordsCut: 0 };
const cards = (total: number) => ({ total, person: 1, automatic: 1, dismissed: 1, open: 1, unknownActor: 1, unattributed: 0 });
function doc(over: { complete?: boolean; reason?: string; since?: string; until?: string; candidates?: ReturnType<typeof candidate>[] } = {}) {
  const complete = over.complete ?? true;
  return JSON.stringify({
    v: 1, kind: "eva.counts", complete, ...(over.reason ? { reason: over.reason } : {}),
    windows: { current: { since: over.since ?? SINCE, until: over.until ?? UNTIL }, previous: { since: PREV, until: SINCE } },
    coverage: { current: side0, previous: side0 },
    ...(complete ? {
      reviewOutcomes: { runs: 0, samples: 0, excluded: 0, unclassifiable: 0, noRevision: 0, duplicates: 0, outsideWindow: 0, byClass: {} },
      ciRecovery: { affectedIssues: 0, affectedPrs: 0, chains: 0, repairs: 0, repeatedChains: 0, outcomes: {}, events: {}, attempts: {}, elapsedMs: stat0, ambiguous: 0 },
      quality: { cohort: nil, outcomes: {}, regressions: {}, rates: {}, denominators: {}, groups: {}, omittedGroups: 0 },
      intervention: {
        admittedIssues: 0, personRequired: {}, decisionCards: cards(6), permissionAsks: cards(3),
        recovery: { failures: 0, mature: 0, immature: 0, unknown: 0, closedWithoutRecovery: 0, attempts: rate0, manualAttempts: rate0, recovered: rate0, unrecovered: rate0, durationMs: stat0, repeatedFailures: { ...rate0, immature: 0 } },
      },
      failures: { affectedIssues: 3, candidates: over.candidates ?? [] },
      comparison: { quality: { rows: [], groups: {} }, intervention: [], ciRecovery: [], failures: [] },
    } : {}),
  });
}

function fake(over: Partial<StatsDeps> = {}) {
  let clock = 1_000_000;
  const calls = { eva: [] as string[], titles: [] as number[][] };
  const deps: StatsDeps = {
    settings: async () => ({ repos: ["acme/widgets"], statsCheckouts: {} }),
    remoteOf: async (dir) => (dir.startsWith("/work/acme") ? "Acme/Widgets" : null),
    primaryOf: async (dir) => (dir.startsWith("/work/acme") ? "/work/acme" : null),
    registry: async () => ({}),
    run: async () => "{}",
    supervisor: async () => ({}),
    titles: async (_repo, numbers) => { calls.titles.push(numbers); return Object.fromEntries(numbers.map((n) => [n, `Issue ${n}`])); },
    closingIssues: async () => [],
    now: () => clock,
    timeZone: () => ZONE,
    eva: async () => doc(),
    ...over,
  };
  // Every call of the runner is counted, whichever runner the test gives.
  const runner = deps.eva;
  if (runner) deps.eva = async (cwd, bounds) => { calls.eva.push(`${cwd} ${bounds.since}`); return runner(cwd, bounds); };
  const api = { workspaces: { list: async () => ({ entries: [{ workspaceDirectory: "/work/acme-wt", projectRootPath: "/work/acme-wt" }], pageInfo: { hasMore: false } }) } };
  return { stats: createStats(deps), api: api as never, calls, tick: (ms: number) => { clock += ms; } };
}

const ask = (f: ReturnType<typeof fake>, over: object = {}) => f.stats.eva(f.api, { repo: "acme/widgets", window: "7d", bounds: b7, ...over } as never);

function memorySaved(files: Map<string, unknown> = new Map()) {
  const saves: string[] = [];
  return { files, saves, saved: { load: async (k: string) => files.get(k) ?? null, save: async (k: string, v: unknown) => { saves.push(k); files.set(k, JSON.parse(JSON.stringify(v))); } } };
}

test("apm.eva: the RPC takes only yesterday, 7d and 30d with required bounds", () => {
  const ok = (window: string, bounds: object | undefined) => agentEva.input.safeParse({ repo: "a/b", window, bounds }).success;
  assert.equal(ok("7d", b7), true);
  assert.equal(ok("all", b7), false);
  assert.equal(ok("24h", b7), false);
  assert.equal(ok("7d", undefined), false);
});

test("apm.eva: an unconfigured repository, a refused window and invalid bounds get fixed errors and never reach the CLI", async () => {
  const f = fake();
  const message = async (over: object) => {
    const r = await ask(f, over);
    assert.equal(r.status, "error");
    return r.status === "error" ? r.message : "";
  };
  assert.equal(await message({ repo: "evil/secret-repo" }), "This repository is not one of the configured repositories.");
  assert.equal(await message({ window: "all" }), "Eva reads need the window yesterday, 7d or 30d.");
  const bad = [{ ...b7, timeZone: "Not/AZone" }, { ...b7, timeZone: "Asia/Tokyo" }, { ...b7, until: "2026-12-30T15:00:00.000Z" }, { ...b7, since: "2026-12-24" }];
  for (const bounds of bad) {
    const m = await message({ bounds });
    assert.equal(m, "The bounds do not fit the window and the report time zone.");
    assert.doesNotMatch(m, /Tokyo|AZone|2026/, "no input value in the message");
  }
  assert.equal((await ask(f, { window: "yesterday" })).status, "error");
  assert.equal(f.calls.eva.length, 0);
});

test("apm.eva: no checkout is unavailable, and so is a board with no Eva runner", async () => {
  const none = fake({ remoteOf: async () => null, primaryOf: async () => null });
  assert.deepEqual(await ask(none), { status: "unavailable", reason: "checkout" });
  const f = fake({ eva: undefined });
  assert.deepEqual(await ask(f), { status: "unavailable", reason: "cli" });
});

test("apm.eva: a complete read returns the datasets under their board names, the echoed bounds and the titles", async () => {
  const f = fake({ eva: async () => doc({ candidates: [candidate("rework", [4, 5])] }) });
  const r = await ask(f);
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.equal(evaStatsOk.safeParse(r).success, true);
  assert.deepEqual(r.bounds, b7);
  assert.equal(r.complete, true);
  assert.ok(r.reviews && r.ci && r.person && r.quality && r.failures && r.change);
  assert.equal(r.person.decisionCards?.total, 6);
  assert.equal(r.person.permissionAsks?.total, 3);
  assert.deepEqual(r.titles, { 4: "Issue 4", 5: "Issue 5" });
  assert.equal(r.stale, undefined);
});

test("apm.eva: a CLI with no eva command is unavailable with the reason cli, and the message is not shown", async () => {
  const f = fake({ eva: async () => { throw new Error('apm-flow eva: Unknown command "eva"'); } });
  assert.deepEqual(await ask(f), { status: "unavailable", reason: "cli" });
});

test("apm.eva: every failure is a fixed message with no exception text, output or path", async () => {
  const secret = "/Users/someone/private/path token=abc123";
  const failures: [string, () => Promise<string>][] = [
    ["spawn", async () => { throw new Error(`spawn ${secret} ENOENT`); }],
    ["timeout", async () => { throw new Error(`apm-flow eva timed out after 60 s. ${secret}`); }],
    ["exit", async () => { throw new Error(`apm-flow eva: ${secret}`); }],
    ["no json", async () => `not json ${secret}`],
    ["wrong kind", async () => JSON.stringify({ v: 1, kind: "other", complete: true, windows: {}, coverage: {} })],
    ["wrong version", async () => doc().replace('"v":1', '"v":2')],
  ];
  const seen = new Set<string>();
  for (const [name, eva] of failures) {
    const r = await ask(fake({ eva }));
    assert.equal(r.status, "error", name);
    const m = r.status === "error" ? r.message : "";
    assert.doesNotMatch(m, /someone|abc123|private|ENOENT|60 s/, name);
    seen.add(m);
  }
  assert.ok([...seen].every((m) => m.length > 0 && m.length < 120));
  // A workspace lookup that throws is a fixed message too.
  const f = fake({ remoteOf: async () => null, primaryOf: async () => null });
  (f.api as { workspaces: { list: () => Promise<never> } }).workspaces.list = async () => { throw new Error(secret); };
  const r = await ask(f);
  assert.deepEqual(r, { status: "error", message: "Couldn't list the Paseo workspaces." });
});

test("apm.eva: a partial read has null datasets, names its reason, asks for no titles and is not saved", async () => {
  const mem = memorySaved();
  const f = fake({ saved: mem.saved, eva: async () => doc({ complete: false, reason: "max-elapsed" }) });
  const r = await ask(f);
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.equal(r.complete, false);
  assert.equal(r.reason, "max-elapsed");
  assert.deepEqual([r.quality, r.reviews, r.ci, r.person, r.failures, r.change], [null, null, null, null, null, null]);
  assert.deepEqual(r.titles, {});
  assert.equal(f.calls.titles.length, 0);
  assert.equal(mem.saves.length, 0, "a partial read never replaces a saved complete one");
});

test("apm.eva: a reply for other bounds is an error and is not cached", async () => {
  let n = 0;
  const f = fake({ eva: async () => (n++ === 0 ? doc({ until: "2026-12-31T16:00:00.000Z" }) : doc()) });
  const first = await ask(f);
  assert.deepEqual(first, { status: "error", message: "apm-flow eva answered for other bounds. Try again." });
  assert.equal((await ask(f)).status, "ok", "the next request reads again");
  assert.equal(n, 2);
});

test("apm.eva: Failure ranking titles cover the first 5 classes and 3 issues each, at most 15, and come from the shared cache", async () => {
  const classes = ["rework", "verify-fail", "review-findings", "ci-unresolved", "stall-delay", "regression"].map((c, i) => candidate(c, [1, 2, 3, 4].map((k) => i * 10 + k)));
  classes[1] = candidate("verify-fail", [11, 12, 13]);
  const f = fake({ eva: async () => doc({ candidates: classes }) });
  const r = await ask(f);
  assert.equal(r.status === "ok" && Object.keys(r.titles).length, 15);
  assert.deepEqual(f.calls.titles.length, 1);
  assert.equal(f.calls.titles[0].length, 15);
  assert.ok(!f.calls.titles[0].includes(4), "the 4th issue of a class is not asked for");
  assert.ok(!f.calls.titles[0].some((n) => n >= 50), "the 6th class is not asked for");
  // Another read of the same issues (a refresh) asks GitHub for none of them again.
  await ask(f, { refresh: true });
  assert.equal(f.calls.titles.length, 1);
});

test("apm.eva: the memory holds one entry per checkout and window, and bounds are reused for the TTL", async () => {
  const f = fake();
  await ask(f);
  await ask(f);
  assert.equal(f.calls.eva.length, 1, "the same bounds come from memory");
  assert.equal(f.stats.cacheSizes().eva, 1);
  // The same window a day later is a new read, and it evicts the earlier entry.
  const next = { timeZone: ZONE, previousSince: SINCE, since: UNTIL, until: "2027-01-06T16:00:00.000Z" };
  const r = await ask(f, { bounds: next });
  assert.equal(r.status, "error", "the fake CLI answers for the first bounds only");
  assert.equal(f.stats.cacheSizes().eva, 0);
  const g = fake({ eva: async (_cwd, b) => doc({ since: b.since, until: b.until }).replace(new RegExp(`"previous":\\{"since":"[^"]+","until":"[^"]+"\\}`), `"previous":{"since":"${b.previousSince}","until":"${b.since}"}`) });
  await ask(g);
  await ask(g, { bounds: next });
  assert.equal(g.stats.cacheSizes().eva, 1, "one entry per checkout and window");
  await ask(g, { window: "yesterday", bounds: { ...next, previousSince: "2026-12-29T16:00:00.000Z", since: "2026-12-30T16:00:00.000Z", until: "2026-12-31T16:00:00.000Z" } });
  assert.equal(g.stats.cacheSizes().eva, 2, "another window is another entry");
  g.tick(STATS_TTL + 1);
  await ask(g, { bounds: next });
  assert.equal(g.calls.eva.length, 4, "after the TTL the read starts again");
});

// A runner that answers for the bounds it is asked for.
const forBounds = (b: { since: string; until: string; previousSince: string }) =>
  doc({ since: b.since, until: b.until }).replace(/"previous":\{"since":"[^"]+","until":"[^"]+"\}/, `"previous":{"since":"${b.previousSince}","until":"${b.since}"}`);
const NEXT = { timeZone: ZONE, previousSince: SINCE, since: UNTIL, until: "2027-01-06T16:00:00.000Z" };

test("apm.eva: invalid plugin settings give a fixed message, never the raw settings error", async () => {
  const f = fake({ settings: async () => { throw new Error("APM settings are invalid: repos[0] \"secret/value\". Reset them in Settings."); } });
  assert.deepEqual(await ask(f), { status: "error", message: "The board settings could not be read." });
  assert.equal(f.calls.eva.length, 0);
});

test("apm.eva: a read that still runs is not evicted by a request for other bounds, so no extra process starts", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const f = fake({ eva: async (_cwd, b) => { if (b.since === SINCE) await gate; return forBounds(b); } });
  const a = ask(f);
  await new Promise((r) => setTimeout(r, 0));
  const b = await ask(f, { bounds: NEXT });
  assert.equal(b.status, "ok");
  const again = ask(f);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(f.calls.eva.length, 2, "the second request for the first bounds joins the running read");
  release();
  assert.equal((await a).status, "ok");
  assert.equal((await again).status, "ok");
});

test("apm.eva: a background failure for bounds that are no longer the latest is not kept for a later request", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const mem = memorySaved(new Map([[SAVED_KEY, savedFile()]]));
  let first = true;
  const f = fake({ saved: mem.saved, eva: async (_cwd, b) => { if (b.since === SINCE && first) { first = false; await gate; throw new Error("boom"); } return forBounds(b); } });
  assert.equal((await ask(f)).status === "ok", true, "the saved read is shown while the read runs");
  assert.equal((await ask(f, { bounds: NEXT })).status, "ok", "newer bounds become the latest");
  release();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  const r = await ask(f);
  assert.equal(r.status, "ok", "the old failure is not reported to a request it did not cause");
});

const SAVED_KEY = "eva\0/work/acme\x007d";
const savedFile = (over: object = {}) => {
  const read = JSON.parse(JSON.stringify({ ...(JSON.parse(doc()) as object) }));
  const ok = {
    computedAt: "2026-12-20T00:00:00.000Z", bounds: b7, complete: true, coverage: read.coverage, quality: read.quality, reviews: read.reviewOutcomes,
    ci: read.ciRecovery, person: read.intervention, failures: read.failures, change: read.comparison, titles: { 9: "Saved nine" },
  };
  return { checkout: "/work/acme", window: "7d", bounds: b7, read: ok, ...over };
};

test("apm.eva: a cold start serves the saved complete read as stale, then the fresh read replaces it and is saved", async () => {
  const mem = memorySaved(new Map([[SAVED_KEY, savedFile()]]));
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const f = fake({ saved: mem.saved, eva: async () => { await gate; return doc({ candidates: [candidate("rework", [1])] }); } });
  const a = await ask(f);
  assert.equal(a.status === "ok" && a.stale, true);
  assert.equal(a.status === "ok" && a.titles[9], "Saved nine");
  assert.equal(a.status === "ok" && a.computedAt, "2026-12-20T00:00:00.000Z");
  const joined = await ask(f);
  assert.equal(joined.status === "ok" && joined.stale, true, "a poll while the read runs joins it");
  release();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  const b = await ask(f);
  assert.equal(b.status === "ok" && b.stale, undefined);
  assert.equal(b.status === "ok" && b.titles[1], "Issue 1");
  assert.equal(f.calls.eva.length, 1);
  assert.deepEqual(mem.saves, [SAVED_KEY]);
});

test("apm.eva: a saved read for other bounds, a partial one or a damaged one is not served", async () => {
  const other = { ...b7, until: "2026-12-30T17:00:00.000Z" };
  const cases: Record<string, unknown> = {
    "other bounds": savedFile({ bounds: other }),
    "other checkout": savedFile({ checkout: "/work/other" }),
    "other window": savedFile({ window: "30d" }),
    partial: savedFile({ read: { ...savedFile().read, complete: false } }),
    damaged: { checkout: "/work/acme", window: "7d", bounds: b7, read: { complete: true } },
    "read bounds differ": savedFile({ read: { ...savedFile().read, bounds: other } }),
  };
  for (const [name, file] of Object.entries(cases)) {
    const f = fake({ saved: memorySaved(new Map([[SAVED_KEY, file]])).saved });
    const r = await ask(f);
    assert.equal(r.status === "ok" && r.stale, undefined, name);
    assert.equal(f.calls.eva.length, 1, `${name}: the CLI is asked`);
  }
});

test("apm.eva: a failed read is not cached and is retried; a background failure is reported once", async () => {
  let fail = true;
  const f = fake({ eva: async () => { if (fail) throw new Error("boom /private/path"); return doc(); } });
  assert.equal((await ask(f)).status, "error");
  assert.equal((await ask(f)).status, "error");
  assert.equal(f.calls.eva.length, 2, "a failed read is not kept, so each request runs the CLI");
  fail = false;
  assert.equal((await ask(f)).status, "ok", "the next request after the failures reads again");
  // Cold start with a saved read whose fresh read fails: the saved read is shown, then the failure once, then a retry.
  let calls = 0;
  const g = fake({ saved: memorySaved(new Map([[SAVED_KEY, savedFile()]])).saved, eva: async () => { calls++; if (calls === 1) throw new Error("boom /private/path"); return doc(); } });
  assert.equal((await ask(g)).status === "ok", true);
  await new Promise((r) => setTimeout(r, 0));
  const failed = await ask(g);
  assert.deepEqual(failed, { status: "error", message: "apm-flow eva did not finish. Try again." });
  const again = await ask(g);
  assert.equal(again.status === "ok" && again.stale, true, "the retry serves the saved read and reads again");
});

test("apm.eva: the server starts no timer poll", async () => {
  const timers: unknown[] = [];
  const realSet = globalThis.setInterval;
  globalThis.setInterval = ((...a: unknown[]) => { timers.push(a); return 0; }) as never;
  try {
    const f = fake();
    await ask(f);
    f.tick(10 * STATS_TTL);
  } finally {
    globalThis.setInterval = realSet;
  }
  assert.equal(timers.length, 0);
});
