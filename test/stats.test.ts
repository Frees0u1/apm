// Agent statistics in the board (docs/design.md section 7): the pure view, the formats and the server with fakes.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { agentStats, deliveryStatsSchema, keptStatsSchema, longerWindow, prRuns, statsView, tokenTotal, type StatsRun, type StatsWindow } from "../shared/stats.ts";
import { createStats, STATS_TTL, SUPERVISOR_TTL, yesterdayStart, type StatsDeps } from "../server/stats.ts";
import { human, minutes, money } from "../shared/stats-view.mjs";

const tok = (n: number) => ({ input: n, output: n, cacheRead: n * 10, cacheWrite: n, cacheWrite1h: 0 });
const run = (o: Partial<StatsRun>): StatsRun => ({
  provider: "claude", id: Math.random().toString(36).slice(2), role: "implementer", phase: null, issue: null, pr: null, label: "", start: "2026-12-01T00:00:00Z",
  end: "2026-12-01T01:00:00Z", activeMs: 60_000, messages: 1, tokens: tok(100), models: {}, costUsd: 1, unpriced: [], ...o,
});

test("stats view: totals, roles in the kit's order, issues by cost with No issue last and paged", () => {
  const runs = [
    run({ role: "verifier", issue: 3, costUsd: 5 }),
    run({ role: "implementer", issue: 1, costUsd: 2 }),
    run({ role: "supervisor", costUsd: 0.5 }),
    run({ role: "implementer", issue: 2, costUsd: 9, unpriced: ["mystery"] }),
    run({ role: "reviewer", issue: 3, costUsd: 1 }),
  ];
  const v = statsView(runs, { offset: 0, limit: 2 });
  assert.deepEqual(v.byRole.map((r) => r.key), ["supervisor", "implementer", "verifier", "reviewer"]);
  assert.equal(v.totals.runs, 5);
  assert.equal(v.totals.costUsd, 17.5);
  assert.equal(v.unpriced, true);
  assert.deepEqual(v.byIssue.rows.map((r) => r.issue), [2, 3, null]);
  assert.equal(v.byIssue.total, 3);
  assert.equal(v.byIssue.rows[1].runs, 2);
  assert.deepEqual(statsView(runs, { offset: 2, limit: 25 }).byIssue.rows.map((r) => r.issue), [1, null]);
  assert.equal(tokenTotal(v.totals), 5 * (100 * 3 + 1000));
  const empty = statsView([]);
  assert.equal(empty.totals.runs, 0);
  assert.deepEqual(empty.byIssue, { rows: [], total: 0 });
});

test("stats view: a PR's runs are its own and those of the issues it closes", () => {
  const runs = [run({ pr: 7 }), run({ issue: 4 }), run({ issue: 5 }), run({ issue: 4, pr: 9 })];
  assert.equal(prRuns(runs, 7, [4]).length, 3);
  assert.equal(prRuns(runs, 7, []).length, 1);
});

test("stats formats: the CLI's tokens, time and cost, with <$0.01 and the partly priced star", () => {
  assert.equal(human(678), "678");
  assert.equal(human(135_300), "135.3k");
  assert.equal(human(1_200_000), "1.2M");
  assert.equal(minutes(32 * 60_000), "32m");
  assert.equal(minutes(333 * 60_000), "5h33m");
  assert.equal(money(3.871), "$3.87");
  assert.equal(money(0.001), "<$0.01");
  assert.equal(money(0), "$0.00");
  assert.equal(money(4.96, true), "$4.96*");
  // The hidden 24h and Last day both lead to 7 days; the order is the offered one, not the enum's.
  assert.deepEqual((["yesterday", "24h", "7d", "30d", "all"] as StatsWindow[]).map(longerWindow), ["7d", "7d", "30d", null, null]);
  // Old values still parse, as an apm.stats input and as a kept entry.
  for (const w of ["24h", "7d", "30d", "all", "yesterday"]) {
    assert.equal(agentStats.input.safeParse({ repo: "a/b", window: w }).success, true, w);
    assert.equal(keptStatsSchema.shape.window.safeParse(w).success, true, w);
  }
});

const day = { since: "2026-12-22T00:00:00.000Z", swaps: 2, permissions: { approved: 5, escalated: 1 }, code: { approved: 3, escalated: 0 }, defects: [{ issue: 7, title: "Engine drops a run", at: "2026-12-22T03:00:00.000Z" }] };

// A fake host: settings, git and the runner are plain functions; calls are counted.
function fake(over: Partial<StatsDeps> = {}, workspaces: string[] = ["/work/acme-wt"]) {
  let clock = 1_000_000;
  const calls = { run: [] as string[], supervisor: [] as string[], list: 0, titles: [] as number[][] };
  const out = JSON.stringify({ since: "2026-11-28T00:00:00.000Z", runs: [run({ issue: 1, costUsd: 3 }), run({ issue: 2, pr: 8, role: "verifier" }), run({ role: "supervisor" })] });
  const deps: StatsDeps = {
    settings: async () => ({ repos: ["acme/widgets"], statsCheckouts: {} }),
    remoteOf: async (dir) => (dir.startsWith("/work/acme") ? "Acme/Widgets" : null),
    primaryOf: async (dir) => (dir.startsWith("/work/acme") ? "/work/acme" : null),
    registry: async () => ({}),
    run: async (cwd, window) => { calls.run.push(`${cwd} ${window}`); return out; },
    supervisor: async (cwd, since) => { calls.supervisor.push(`${cwd} ${since}`); return JSON.stringify(day); },
    titles: async (_repo, numbers) => { calls.titles.push(numbers); return Object.fromEntries(numbers.map((n) => [n, `Issue ${n}`])); },
    closingIssues: async () => [1],
    now: () => clock,
    ...over,
  };
  const api = { workspaces: { list: async () => { calls.list++; return { entries: workspaces.map((d) => ({ workspaceDirectory: d, projectRootPath: d })), pageInfo: { hasMore: false } }; } } };
  return { stats: createStats(deps), api: api as never, calls, tick: (ms: number) => { clock += ms; } };
}

test("stats server: finds the primary checkout from the workspaces, runs once per window and caches for 2 minutes", async () => {
  const { stats, api, calls, tick } = fake();
  const a = await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  assert.equal(a.status, "ok");
  if (a.status !== "ok") return;
  assert.equal(a.checkout, "/work/acme");
  assert.equal(a.since, "2026-11-28T00:00:00.000Z");
  assert.deepEqual(a.byIssue.rows.map((r) => [r.issue, r.title]), [[1, "Issue 1"], [2, "Issue 2"], [null, null]]);
  await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  assert.deepEqual(calls.run, ["/work/acme 7d"]);
  assert.equal(calls.titles.length, 1, "titles are cached");
  await stats.agentStats(api, { repo: "acme/widgets", window: "7d", refresh: true });
  assert.equal(calls.run.length, 2, "refresh bypasses the cache");
  tick(STATS_TTL + 1);
  await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  assert.equal(calls.run.length, 3, "the cache expires");
  await stats.agentStats(api, { repo: "acme/widgets", window: "30d" });
  assert.equal(calls.run.at(-1), "/work/acme 30d");
});

test("stats server: concurrent readers share one read; a failed read is not cached", async () => {
  let fail = true;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const { stats, api, calls } = fake({
    run: async (cwd, window) => {
      calls.run.push(`${cwd} ${window}`);
      await gate;
      if (fail) throw new Error("apm-flow stats timed out after 60 s. Try a shorter window.");
      return JSON.stringify({ since: null, runs: [] });
    },
  });
  const both = Promise.all([stats.agentStats(api, { repo: "acme/widgets", window: "24h" }), stats.agentStats(api, { repo: "acme/widgets", window: "24h" })]);
  release();
  const [x, y] = await both;
  assert.equal(calls.run.length, 1);
  assert.deepEqual(x, { status: "error", message: "apm-flow stats timed out after 60 s. Try a shorter window." });
  assert.deepEqual(y, x);
  fail = false;
  const z = await stats.agentStats(api, { repo: "acme/widgets", window: "24h" });
  assert.equal(z.status, "ok");
  assert.equal(calls.run.length, 2);
});

test("stats server: no checkout, a Settings path wins, unknown repositories are refused", async () => {
  const none = fake({}, ["/elsewhere"]);
  assert.deepEqual(await none.stats.agentStats(none.api, { repo: "acme/widgets", window: "7d" }), { status: "no-checkout" });
  await assert.rejects(none.stats.agentStats(none.api, { repo: "evil/repo", window: "7d" }), /not one of the configured/);

  const set = fake({ settings: async () => ({ repos: ["acme/widgets"], statsCheckouts: { "acme/widgets": " /work/acme-other " } }) }, []);
  const r = await set.stats.agentStats(set.api, { repo: "acme/widgets", window: "7d" });
  assert.equal(r.status === "ok" && r.checkout, "/work/acme");
  assert.equal(set.calls.list, 0, "a Settings path skips the workspaces");
  assert.deepEqual(await set.stats.checkouts(set.api), { checkouts: [{ repo: "acme/widgets", path: "/work/acme", source: "settings" }] });
});

test("stats server: the engine host's checkout() and the statistics share the saved override, and clearing it falls back (#936)", async () => {
  const set = fake({ settings: async () => ({ repos: ["acme/widgets"], statsCheckouts: { "Acme/Widgets": "/work/acme-other" } }) }, ["/elsewhere"]);
  assert.equal(await set.stats.checkout(set.api, "acme/widgets"), "/work/acme");
  assert.equal((await set.stats.checkouts(set.api)).checkouts[0].source, "settings");
  const cleared = fake({ settings: async () => ({ repos: ["acme/widgets"], statsCheckouts: {} }) }, ["/elsewhere"]);
  assert.equal(await cleared.stats.checkout(cleared.api, "acme/widgets"), null);
});

test("stats server: a PR covers its runs and its closing issue's over all time; byIssue is empty", async () => {
  const { stats, api, calls } = fake();
  const r = await stats.agentStats(api, { repo: "acme/widgets", window: "7d", pr: 8 });
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.deepEqual(calls.run, ["/work/acme all"]);
  assert.equal(r.totals.runs, 2);
  assert.deepEqual(r.byRole.map((x) => x.key), ["implementer", "verifier"]);
  assert.deepEqual(r.byIssue, { rows: [], total: 0 });
});

test("stats server: a checkout path must be absolute and a checkout of its repository", async () => {
  const { stats } = fake();
  assert.deepEqual(await stats.check({ "acme/widgets": "/work/acme-wt", "acme/other": "/work/acme", "acme/x": "rel/path", "acme/y": "  " }), {
    errors: { "acme/other": "Not a checkout of acme/other", "acme/x": "Use an absolute path" },
  });
});

test("stats server: output without runs is an error", async () => {
  const { stats, api } = fake({ run: async () => "{}" });
  assert.deepEqual(await stats.agentStats(api, { repo: "acme/widgets", window: "7d" }), { status: "error", message: "apm-flow stats printed no runs" });
});

const rate = { requests: 4, rule: 2, denied: 0, pending: 1, unattended: 1, manual: 2, manualRate: 0.5, runs: 2, manualRuns: 1, runRate: 0.5 };
const perms = {
  from: "2026-12-01T00:00:00Z", total: rate, byDay: [{ day: "2026-12-01", ...rate }], byRole: [{ role: "implementer", ...rate }],
  top: [{ command: "git push", count: 2, example: "git push origin x" }],
};

test("stats server: permissions pass through; none, or a shape the schema refuses, is null; a PR view has none", async () => {
  const withP = fake({ run: async () => JSON.stringify({ runs: [run({ issue: 1, pr: 8 })], permissions: perms }) });
  const a = await withP.stats.agentStats(withP.api, { repo: "acme/widgets", window: "7d" });
  assert.deepEqual(a.status === "ok" && a.permissions, perms);
  const pr = await withP.stats.agentStats(withP.api, { repo: "acme/widgets", window: "7d", pr: 8 });
  assert.equal(pr.status === "ok" && pr.permissions, null);
  const old = fake({ run: async () => JSON.stringify({ runs: [run({ issue: 1 })] }) });
  const b = await old.stats.agentStats(old.api, { repo: "acme/widgets", window: "7d" });
  assert.equal(b.status === "ok" && b.permissions, null);
  const bad = fake({ run: async () => JSON.stringify({ runs: [run({ issue: 1 })], permissions: { total: 1 } }) });
  const c = await bad.stats.agentStats(bad.api, { repo: "acme/widgets", window: "7d" });
  assert.equal(c.status === "ok" && c.permissions, null);
});

test("stats server: a PR whose closing issues cannot be read is an error, not a partial figure", async () => {
  const { stats, api } = fake({ closingIssues: async () => { throw new Error("gh: HTTP 502"); } });
  assert.deepEqual(await stats.agentStats(api, { repo: "acme/widgets", window: "all", pr: 8 }), { status: "error", message: "Couldn't read the issues PR #8 closes: gh: HTTP 502" });
});

test("stats server: unreadable titles are remembered briefly; a failed request caches nothing", async () => {
  let down = true;
  const asked: number[][] = [];
  const { stats, api, tick } = fake({
    titles: async (_repo, numbers) => {
      asked.push(numbers);
      if (down) throw new Error("offline");
      return (numbers.includes(1) ? { 1: "Issue 1" } : {}) as Record<number, string>;
    },
  });
  await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  down = false;
  const r = await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  assert.deepEqual(r.status === "ok" && r.byIssue.rows.map((x) => x.title), ["Issue 1", null, null]);
  await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  assert.deepEqual(asked, [[1, 2], [1, 2]], "issue 2 is not asked again at once");
  tick(STATS_TTL + 1);
  await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  assert.deepEqual(asked.at(-1), [2], "after a while only the unreadable one is asked again");
});

test("stats server: the cache age counts from when a slow read finished", async () => {
  let release!: () => void;
  const { stats, api, calls, tick } = fake({
    run: async (cwd, window) => { calls.run.push(`${cwd} ${window}`); await new Promise<void>((r) => { release = r; }); return JSON.stringify({ since: null, runs: [] }); },
  });
  const first = stats.agentStats(api, { repo: "acme/widgets", window: "all" });
  await new Promise((r) => setTimeout(r, 0));
  tick(STATS_TTL + 10_000);
  release();
  await first;
  await stats.agentStats(api, { repo: "acme/widgets", window: "all" });
  assert.equal(calls.run.length, 1);
});

test("stats: the bundled CLI is found without a module URL, as in Paseo's in-memory bundle (issue #50)", async () => {
  const { locateCli, moduleDir } = await import("../server/stats.ts");
  const repo = path.resolve(import.meta.dirname, "..");
  const cli = path.join(repo, "bin", "apm-flow.mjs");
  const here = pathToFileURL(path.join(repo, "server", "stats.ts")).href;
  const fail = async (): Promise<string | null> => { throw new Error("no paseo"); };
  // Paseo evaluates the bundled server from memory: import.meta.url is undefined there, and must not throw.
  assert.equal(moduleDir(undefined), null);
  assert.equal(moduleDir({}), null);
  assert.equal(moduleDir(here), path.join(repo, "server"));
  // Bundled, and Paseo cannot name the plugin: null, which runBundled explains; a failed lookup does not throw.
  assert.equal(await locateCli({ url: undefined, pluginDir: fail }), null);
  // Unbundled: next to the module, without asking Paseo.
  assert.equal(await locateCli({ url: here, pluginDir: fail }), cli);
  // Bundled: the installed plugin's directory from `paseo plugin ls apm`, then kept for later requests.
  assert.equal(await locateCli({ url: undefined, pluginDir: async () => repo }), cli);
  assert.equal(await locateCli({ url: undefined, pluginDir: fail }), cli);
});

test("engine CLI: the global apm-flow when it speaks the board's protocol, else the bundled one; APM_ENGINE_CLI overrides", async () => {
  const { ENGINE_HOST_PROTOCOL, locateEngineCli } = await import("../server/stats.ts");
  // package.json declares the protocol this board speaks: the two must change together.
  const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "..", "package.json"), "utf8"));
  assert.equal(pkg.apm?.engineHost, ENGINE_HOST_PROTOCOL);
  const global = "/g/apm/bin/apm-flow.mjs";
  const exists = (f: string) => f === global || f === "/custom/apm-flow.mjs";
  const speaks = (f: string) => (f === "/g/apm/package.json" ? JSON.stringify({ name: "apm", apm: { engineHost: ENGINE_HOST_PROTOCOL } }) : null);
  const bundled = async () => "/plugin/bin/apm-flow.mjs";
  const logs: string[] = [];
  const base = { npmRoot: async () => "/g", exists, read: speaks, bundled, env: {}, log: (l: string) => logs.push(l) };
  assert.equal(await locateEngineCli(base), global);
  // An older APM (no protocol, or another one), an unrelated package named apm, no npm, or no global install: the bundled copy.
  assert.equal(await locateEngineCli({ ...base, read: () => JSON.stringify({ name: "apm" }) }), "/plugin/bin/apm-flow.mjs");
  assert.equal(await locateEngineCli({ ...base, read: () => JSON.stringify({ name: "apm", apm: { engineHost: ENGINE_HOST_PROTOCOL + 1 } }) }), "/plugin/bin/apm-flow.mjs");
  assert.equal(await locateEngineCli({ ...base, read: () => "not json" }), "/plugin/bin/apm-flow.mjs");
  assert.equal(await locateEngineCli({ ...base, npmRoot: async () => { throw new Error("no npm"); } }), "/plugin/bin/apm-flow.mjs");
  assert.equal(await locateEngineCli({ ...base, npmRoot: async () => "/elsewhere" }), "/plugin/bin/apm-flow.mjs");
  // The override: the bundled copy (npm is not asked), or a given file.
  assert.equal(await locateEngineCli({ ...base, env: { APM_ENGINE_CLI: "bundled" }, npmRoot: async () => { throw new Error("must not ask npm"); } }), "/plugin/bin/apm-flow.mjs");
  assert.equal(await locateEngineCli({ ...base, env: { APM_ENGINE_CLI: "/custom/apm-flow.mjs" } }), "/custom/apm-flow.mjs");
  // Each change of choice is logged once.
  assert.ok(logs.some((l) => l.includes(global)));
  assert.ok(logs.some((l) => l.includes("APM_ENGINE_CLI=/custom/apm-flow.mjs")));
  const n = logs.length;
  await locateEngineCli({ ...base, env: { APM_ENGINE_CLI: "/custom/apm-flow.mjs" } });
  assert.equal(logs.length, n);
});

test("engine CLI: a global apm-flow without the protocol is never run, and the log names the mismatch and the fix, once (#2093)", async () => {
  const { ENGINE_HOST_PROTOCOL, locateEngineCli } = await import("../server/stats.ts");
  const logs: string[] = [];
  const base = {
    npmRoot: async () => "/g2",
    exists: (f: string) => f === "/g2/apm/bin/apm-flow.mjs",
    read: () => JSON.stringify({ name: "apm", apm: { engineHost: ENGINE_HOST_PROTOCOL - 1 } }),
    bundled: async () => "/plugin2/bin/apm-flow.mjs",
    env: {},
    log: (l: string) => logs.push(l),
  };
  assert.equal(await locateEngineCli(base), "/plugin2/bin/apm-flow.mjs");
  const warning = logs.filter((l) => /warning/.test(l));
  assert.equal(warning.length, 1);
  assert.match(warning[0], new RegExp(`protocol ${ENGINE_HOST_PROTOCOL}`));
  assert.match(warning[0], /npm i -g apm/);
  assert.match(warning[0], /paseo plugin reload apm/);
  await locateEngineCli(base);
  assert.equal(logs.filter((l) => /warning/.test(l)).length, 1, "the same choice logs nothing more");
  // The bundled copy was chosen with no global install; an incompatible global one then appears: the path is the same, the mismatch is new.
  const later: string[] = [];
  const bundledOnly = { ...base, exists: () => false, bundled: async () => "/plugin2/bin/apm-flow.mjs", log: (l: string) => later.push(l) };
  await locateEngineCli({ ...base, log: (l: string) => later.push(l) });
  later.length = 0;
  await locateEngineCli(bundledOnly);
  assert.equal(later.filter((l) => /warning/.test(l)).length, 0);
  await locateEngineCli({ ...base, log: (l: string) => later.push(l) });
  assert.equal(later.filter((l) => /warning/.test(l)).length, 1, "a mismatch that appears later is logged");
  // No global install at all is no mismatch.
  const none: string[] = [];
  await locateEngineCli({ ...base, exists: () => false, bundled: async () => "/plugin3/bin/apm-flow.mjs", log: (l) => none.push(l) });
  assert.equal(none.filter((l) => /warning/.test(l)).length, 0);
});

test("stats server: the machine's repository registry finds the checkout without a Paseo workspace (live acceptance)", async () => {
  const reg = fake({ registry: async () => ({ "acme/widgets": "/work/acme" }) }, []);
  const r = await reg.stats.agentStats(reg.api, { repo: "acme/widgets", window: "7d" });
  assert.equal(r.status === "ok" && r.checkout, "/work/acme");
  assert.equal(reg.calls.list, 0, "a registry entry skips the workspaces");
  assert.deepEqual(await reg.stats.checkouts(reg.api), { checkouts: [{ repo: "acme/widgets", path: "/work/acme", source: "registry" }] });
  // A moved or other repository's directory is ignored, and the workspaces answer.
  const moved = fake({ registry: async () => ({ "acme/widgets": "/gone/acme" }) });
  assert.deepEqual(await moved.stats.checkouts(moved.api), { checkouts: [{ repo: "acme/widgets", path: "/work/acme", source: "workspace" }] });
  const other = fake({ registry: async () => ({ "acme/widgets": "/work/acme" }), remoteOf: async () => "Acme/Other" }, []);
  assert.deepEqual(await other.stats.checkouts(other.api), { checkouts: [{ repo: "acme/widgets", path: null, source: null }] });
  // A Settings path still wins over the registry.
  const set = fake({ registry: async () => ({ "acme/widgets": "/work/acme" }), settings: async () => ({ repos: ["acme/widgets"], statsCheckouts: { "acme/widgets": "/work/acme-other" } }) }, []);
  assert.equal((await set.stats.checkouts(set.api)).checkouts[0].source, "settings");
});

test("stats server: readRepoRegistry reads APM's config home and ignores a missing or corrupt file", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { readRepoRegistry } = await import("../server/stats.ts");
  const home = mkdtempSync(join(tmpdir(), "apm-reg-"));
  try {
    assert.deepEqual(await readRepoRegistry({ APM_CONFIG_HOME: home }), {});
    writeFileSync(join(home, "repositories.json"), JSON.stringify({ version: 1, repos: [{ slug: "Acme/Widgets", path: "/work/acme", lastSeen: "x" }, { slug: 5, path: "/x" }] }));
    assert.deepEqual(await readRepoRegistry({ APM_CONFIG_HOME: home }), { "acme/widgets": "/work/acme" });
    mkdirSync(join(home, "x"));
    writeFileSync(join(home, "repositories.json"), "{ not json");
    assert.deepEqual(await readRepoRegistry({ APM_CONFIG_HOME: home }), {});
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const delivery = {
  window: { since: "2026-12-04T00:00:00.000Z", until: "2026-12-11T00:00:00.000Z" },
  previous: { since: "2026-11-27T00:00:00.000Z", until: "2026-12-04T00:00:00.000Z", merged: 1, cycleMedianMs: null, cycleN: 0, firstPassRate: null, findingsPerPr: null },
  merged: 2, cycleMedianMs: 3_600_000, cycleN: 2, firstPassRate: 0.5, findingsPerPr: 1,
  change: { merged: 1, cycleMedianMs: null, firstPassRate: null, findingsPerPr: null },
  series: [{ day: "2026-12-04", merged: 2, cycleMedianMs: 3_600_000, firstPassRate: 0.5, findingsPerPr: 1 }],
  byAgent: [{ agent: "claude-only", prs: 2, merged: 2, reviseRounds: 1, medianMs: 3_600_000 }],
};

test("stats server: delivery passes through from the CLI, is served from the cache, and is null when absent or malformed", async () => {
  let reads = 0;
  const withD = fake({ run: async () => { reads++; return JSON.stringify({ runs: [run({ issue: 1 })], delivery }); } });
  const a = await withD.stats.agentStats(withD.api, { repo: "acme/widgets", window: "7d" });
  assert.deepEqual(a.status === "ok" && a.delivery, delivery);
  const again = await withD.stats.agentStats(withD.api, { repo: "acme/widgets", window: "7d" });
  assert.deepEqual(again.status === "ok" && again.delivery, delivery);
  assert.equal(reads, 1, "the second read is served from the cache");
  const pr = await withD.stats.agentStats(withD.api, { repo: "acme/widgets", window: "7d", pr: 8 });
  assert.equal(pr.status === "ok" && pr.delivery, null, "a PR view has no delivery");
  // An older CLI prints no delivery; a shape the schema refuses is left out. The rest of the view still returns.
  const old = fake({ run: async () => JSON.stringify({ runs: [run({ issue: 1 })] }) });
  const b = await old.stats.agentStats(old.api, { repo: "acme/widgets", window: "7d" });
  assert.equal(b.status === "ok" && b.delivery, null);
  assert.equal(b.status === "ok" && b.totals.runs, 1);
  const bad = fake({ run: async () => JSON.stringify({ runs: [run({ issue: 1 })], delivery: { merged: "two" } }) });
  const c = await bad.stats.agentStats(bad.api, { repo: "acme/widgets", window: "7d" });
  assert.equal(c.status === "ok" && c.delivery, null);
  assert.equal(c.status === "ok" && c.totals.runs, 1);
});

test("stats server: permissions keep a flow when the CLI prints one, and parse without it", async () => {
  const flow = {
    requests: 4, whitelist: 2, blacklist: 0, escalated: 2, autopilot: 1,
    human: { once: 1, always: 0, denied: 0, answered: 0, advance: 0 }, later: { allowed: 0, denied: 0 }, unrecorded: { closed: 0, open: 0 },
  };
  const withF = fake({ run: async () => JSON.stringify({ runs: [run({ issue: 1 })], permissions: { ...perms, flow } }) });
  const a = await withF.stats.agentStats(withF.api, { repo: "acme/widgets", window: "all" });
  assert.deepEqual(a.status === "ok" && a.permissions?.flow, flow);
  const noF = fake({ run: async () => JSON.stringify({ runs: [run({ issue: 1 })], permissions: perms }) });
  const b = await noF.stats.agentStats(noF.api, { repo: "acme/widgets", window: "all" });
  assert.equal(b.status === "ok" && b.permissions?.flow, undefined);
  const bad = fake({ run: async () => JSON.stringify({ runs: [run({ issue: 1 })], permissions: { ...perms, flow: { requests: 1 } } }) });
  const c = await bad.stats.agentStats(bad.api, { repo: "acme/widgets", window: "all" });
  assert.equal(c.status === "ok" && c.permissions, null);
});

// A saved-read store in memory: `files` maps a key to what was saved.
function memorySaved(files: Map<string, unknown> = new Map()) {
  const saves: string[] = [];
  return { files, saves, saved: { load: async (k: string) => files.get(k) ?? null, save: async (k: string, v: unknown) => { saves.push(k); files.set(k, JSON.parse(JSON.stringify(v))); } } };
}
const KEY = "/work/acme\u00007d";
const savedFile = (over: object = {}) => ({
  checkout: "/work/acme", window: "7d",
  read: { checkout: "/work/acme", computedAt: "2026-12-20T00:00:00.000Z", since: "2026-12-13T00:00:00.000Z", runs: [run({ issue: 9, costUsd: 7 })], permissions: null, delivery: null, ...over },
});

test("stats server: a cold open serves the saved read (stale, saved time) before the CLI finishes, then the fresh read runs once and is saved", async () => {
  const mem = memorySaved(new Map([[KEY, savedFile()]]));
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const { stats, api, calls } = fake({ saved: mem.saved, run: async (cwd, window) => { calls.run.push(`${cwd} ${window}`); await gate; return JSON.stringify({ since: null, runs: [run({ issue: 1, costUsd: 3 })] }); } });
  const a = await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  assert.equal(a.status === "ok" && a.stale, true);
  assert.equal(a.status === "ok" && a.computedAt, "2026-12-20T00:00:00.000Z");
  assert.equal(a.status === "ok" && a.totals.costUsd, 7);
  // While the fresh read runs, a request that is not a refresh still gets the saved read, and starts no second read.
  const b = await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  assert.equal(b.status === "ok" && b.stale, true);
  assert.equal(calls.run.length, 1);
  // A refresh joins the running read and gets fresh figures.
  const r = stats.agentStats(api, { repo: "acme/widgets", window: "7d", refresh: true });
  await new Promise((res) => setImmediate(res));
  release();
  const fresh = await r;
  assert.equal(fresh.status === "ok" && fresh.stale, undefined);
  assert.equal(fresh.status === "ok" && fresh.totals.costUsd, 3);
  assert.equal(calls.run.length, 1);
  assert.deepEqual(mem.saves, [KEY]);
  assert.equal((mem.files.get(KEY) as { read: { runs: unknown[] } }).read.runs.length, 1);
  // The next plain request gets the fresh read from memory.
  const c = await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  assert.equal(c.status === "ok" && c.stale, undefined);
  assert.equal(c.status === "ok" && c.totals.costUsd, 3);
});

test("stats server: the saved figures are those of the fresh read for the same output", async () => {
  const mem = memorySaved();
  const first = fake({ saved: mem.saved });
  const a = await first.stats.agentStats(first.api, { repo: "acme/widgets", window: "7d" });
  const second = fake({ saved: mem.saved, run: async () => { throw new Error("not read yet"); } });
  const b = await second.stats.agentStats(second.api, { repo: "acme/widgets", window: "7d" });
  assert.equal(b.status === "ok" && b.stale, true);
  assert.deepEqual(b.status === "ok" && { ...b, stale: undefined }, a.status === "ok" && { ...a, stale: undefined });
});

test("stats server: a saved read for another checkout or window, a damaged one and one with a bad shape are not served", async () => {
  const bads: unknown[] = [
    savedFile({ checkout: "/work/other" }),
    { ...savedFile(), checkout: "/work/other" },
    { ...savedFile(), window: "30d" },
    "garbage", null, 5, { checkout: "/work/acme", window: "7d" },
    savedFile({ runs: "no" }), savedFile({ computedAt: 1 }), savedFile({ since: 3 }),
    savedFile({ permissions: { requests: "x" } }), savedFile({ delivery: { window: 1 } }),
  ];
  for (const bad of bads) {
    const mem = memorySaved(new Map([[KEY, bad]]));
    const { stats, api, calls } = fake({ saved: mem.saved });
    const r = await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
    assert.equal(r.status === "ok" && r.stale, undefined, JSON.stringify(bad));
    assert.equal(calls.run.length, 1, "it waited for the fresh read");
  }
  const broken = fake({ saved: { load: async () => { throw new Error("EIO"); }, save: async () => { throw new Error("EROFS"); } } });
  const r = await broken.stats.agentStats(broken.api, { repo: "acme/widgets", window: "7d" });
  assert.equal(r.status, "ok", "a store that fails is the same as none");
});

test("stats server: a refresh never gets the saved read", async () => {
  const mem = memorySaved(new Map([[KEY, savedFile()]]));
  const { stats, api, calls } = fake({ saved: mem.saved });
  const r = await stats.agentStats(api, { repo: "acme/widgets", window: "7d", refresh: true });
  assert.equal(r.status === "ok" && r.stale, undefined);
  assert.equal(r.status === "ok" && r.totals.runs, 3);
  assert.equal(calls.run.length, 1);
});

test("stats server: a failed fresh read keeps the saved file, and the next request tries again", async () => {
  const mem = memorySaved(new Map([[KEY, savedFile()]]));
  let fail = true;
  const { stats, api, calls } = fake({ saved: mem.saved, run: async (cwd, window) => {
    calls.run.push(`${cwd} ${window}`);
    if (fail) throw new Error("apm-flow stats: boom");
    return JSON.stringify({ since: null, runs: [] });
  } });
  const a = await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  assert.equal(a.status === "ok" && a.stale, true);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(mem.saves, []);
  assert.equal((mem.files.get(KEY) as { read: { computedAt: string } }).read.computedAt, "2026-12-20T00:00:00.000Z");
  // The failure is reported once, so a client that polls while it shows the saved read does not restart the read each time.
  const err = await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  assert.deepEqual(err, { status: "error", message: "apm-flow stats: boom" });
  assert.equal(calls.run.length, 1);
  fail = false;
  const b = await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  assert.equal(b.status === "ok" && b.stale, true);
  assert.equal(calls.run.length, 2);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(mem.saves, [KEY]);
});

test("stats server: an unreported background failure is dropped when a later read succeeds (review finding 1)", async () => {
  const mem = memorySaved(new Map([[KEY, savedFile()]]));
  let fail = true;
  const { stats, api, calls, tick } = fake({ saved: mem.saved, run: async (cwd, window) => {
    calls.run.push(`${cwd} ${window}`);
    if (fail) throw new Error("boom");
    return JSON.stringify({ since: null, runs: [run({ issue: 1 })] });
  } });
  await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  await new Promise((r) => setImmediate(r));
  // The user refreshes before any poll reports the failure; that read works.
  fail = false;
  const r = await stats.agentStats(api, { repo: "acme/widgets", window: "7d", refresh: true });
  assert.equal(r.status === "ok" && r.stale, undefined);
  tick(STATS_TTL + 1);
  const next = await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  assert.equal(next.status === "ok" && next.stale, true, "the saved figures, not the old error");
});

test("stats server: a poll that joins a refresh's read does not keep the refresh's failure (review finding 2)", async () => {
  const mem = memorySaved(new Map([[KEY, savedFile()]]));
  let release!: () => void;
  const gate = new Promise<void>((res) => { release = res; });
  const { stats, api, calls } = fake({ saved: mem.saved, run: async (cwd, window) => {
    calls.run.push(`${cwd} ${window}`);
    await gate;
    throw new Error("boom");
  } });
  const refresh = stats.agentStats(api, { repo: "acme/widgets", window: "7d", refresh: true });
  await new Promise((r) => setImmediate(r));
  const poll = await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  assert.equal(poll.status === "ok" && poll.stale, true);
  release();
  assert.deepEqual(await refresh, { status: "error", message: "boom" });
  await new Promise((r) => setImmediate(r));
  // The Retry is a plain request: it starts a read, and is not answered with the refresh's error.
  const retry = await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  assert.equal(retry.status === "ok" && retry.stale, true);
  assert.equal(calls.run.length, 2);
});

const ALL_KEY = "/work/acme\u0000all";
const savedAll = () => ({ ...savedFile({ since: null, runs: [run({ issue: 1 })] }), window: "all" });

test("stats server: a PR's view gets the saved all read before the CLI finishes, and the closing issues are asked at once", async () => {
  const mem = memorySaved(new Map([[ALL_KEY, savedAll()]]));
  let release!: () => void;
  const gate = new Promise<void>((res) => { release = res; });
  const asked: string[] = [];
  const { stats, api, calls } = fake({
    saved: mem.saved,
    run: async (cwd, window) => { calls.run.push(`${cwd} ${window}`); await gate; return JSON.stringify({ since: null, runs: [run({ issue: 1 }), run({ issue: 2, pr: 8, role: "verifier" }), run({ role: "supervisor" })] }); },
    closingIssues: async () => { asked.push("closing"); return [1]; },
  });
  // The gate is still shut: this answer came without the CLI.
  const first = await stats.agentStats(api, { repo: "acme/widgets", window: "7d", pr: 8 });
  assert.equal(first.status === "ok" && first.stale, true);
  assert.equal(first.status === "ok" && first.computedAt, "2026-12-20T00:00:00.000Z");
  assert.equal(first.status === "ok" && first.totals.runs, 1, "the saved read's run of issue 1");
  assert.deepEqual(asked, ["closing"]);
  release();
  await new Promise((r) => setImmediate(r));
  const fresh = await stats.agentStats(api, { repo: "acme/widgets", window: "7d", pr: 8 });
  const plain = fake({ run: async () => JSON.stringify({ since: null, runs: [run({ issue: 1 }), run({ issue: 2, pr: 8, role: "verifier" }), run({ role: "supervisor" })] }), closingIssues: async () => [1] });
  const same = await plain.stats.agentStats(plain.api, { repo: "acme/widgets", window: "7d", pr: 8 });
  assert.equal(fresh.status === "ok" && fresh.stale, undefined);
  assert.equal(fresh.status === "ok" && fresh.totals.runs, 2, "the runs of PR 8 and of issue 1");
  assert.deepEqual(fresh.status === "ok" && [fresh.totals, fresh.byRole], same.status === "ok" && [same.totals, same.byRole], "the same figures as a read with no saved file");
  assert.equal(calls.run.length, 1);
});

test("stats server: the closing-issues call starts before the stats read finishes", async () => {
  let release!: () => void;
  const gate = new Promise<void>((res) => { release = res; });
  let closingStarted = false;
  const { stats, api } = fake({
    run: async () => { await gate; return JSON.stringify({ since: null, runs: [run({ issue: 1 })] }); },
    closingIssues: async () => { closingStarted = true; return [1]; },
  });
  const pending = stats.agentStats(api, { repo: "acme/widgets", window: "all", pr: 8 });
  await new Promise((r) => setImmediate(r));
  assert.equal(closingStarted, true, "no saved read, and the CLI is still running");
  release();
  assert.equal((await pending).status, "ok");
});

test("stats server: a PR refresh waits for the fresh read; a failed background read gives a PR request the error once", async () => {
  const mem = memorySaved(new Map([[ALL_KEY, savedAll()]]));
  let fail = true;
  const { stats, api, calls } = fake({ saved: mem.saved, run: async (cwd, window) => {
    calls.run.push(`${cwd} ${window}`);
    if (fail) throw new Error("apm-flow stats: boom");
    return JSON.stringify({ since: null, runs: [run({ issue: 1 }), run({ issue: 2, pr: 8 })] });
  } });
  const a = await stats.agentStats(api, { repo: "acme/widgets", window: "all", pr: 8 });
  assert.equal(a.status === "ok" && a.stale, true);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await stats.agentStats(api, { repo: "acme/widgets", window: "all", pr: 8 }), { status: "error", message: "apm-flow stats: boom" });
  assert.equal(calls.run.length, 1);
  fail = false;
  const refreshed = await stats.agentStats(api, { repo: "acme/widgets", window: "all", pr: 8, refresh: true });
  assert.equal(refreshed.status === "ok" && refreshed.stale, undefined);
  assert.equal(refreshed.status === "ok" && refreshed.totals.runs, 2);
  assert.equal(calls.run.length, 2);
});

test("stats server: a PR request and an All-window request share one background read", async () => {
  const mem = memorySaved(new Map([[ALL_KEY, savedAll()]]));
  let release!: () => void;
  const gate = new Promise<void>((res) => { release = res; });
  const { stats, api, calls } = fake({ saved: mem.saved, run: async (cwd, window) => { calls.run.push(`${cwd} ${window}`); await gate; return JSON.stringify({ since: null, runs: [] }); } });
  const [pr, all] = await Promise.all([
    stats.agentStats(api, { repo: "acme/widgets", window: "all", pr: 8 }),
    stats.agentStats(api, { repo: "acme/widgets", window: "all" }),
  ]);
  assert.equal(pr.status === "ok" && pr.stale, true);
  assert.equal(all.status === "ok" && all.stale, true);
  release();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.run.length, 1);
});

test("stats server: one failed background read gives its error once to the first request of either kind; the other kind starts one new read", async () => {
  for (const order of ["pr-first", "all-first"] as const) {
    const mem = memorySaved(new Map([[ALL_KEY, savedAll()]]));
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const { stats, api, calls } = fake({ saved: mem.saved, run: async (cwd, window) => { calls.run.push(`${cwd} ${window}`); await gate; throw new Error("apm-flow stats: boom"); } });
    const ask = (kind: "pr" | "all") => stats.agentStats(api, { repo: "acme/widgets", window: "all", ...(kind === "pr" ? { pr: 8 } : {}) });
    const [first, second] = order === "pr-first" ? (["pr", "all"] as const) : (["all", "pr"] as const);
    // Both show the saved read and share one background read, which fails.
    assert.equal((await ask(first)).status === "ok", true, order);
    assert.equal((await ask(second)).status === "ok", true, order);
    release();
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.run.length, 1, `${order}: one read for both`);
    // The first request after the failure gets the error; the other kind then finds an idle cache and starts one new read.
    assert.deepEqual(await ask(first), { status: "error", message: "apm-flow stats: boom" }, order);
    const other = await ask(second);
    assert.equal(other.status === "ok" && other.stale, true, order);
    assert.equal(calls.run.length, 2, `${order}: one new read`);
  }
});

test("stats server: a failure of either call is the same error as before, and a late closing failure is not unhandled", async () => {
  const closingFails = fake({ closingIssues: async () => { throw new Error("gh: HTTP 502"); } });
  assert.deepEqual(await closingFails.stats.agentStats(closingFails.api, { repo: "acme/widgets", window: "all", pr: 8 }), { status: "error", message: "Couldn't read the issues PR #8 closes: gh: HTTP 502" });
  const bothFail = fake({ run: async () => { throw new Error("apm-flow stats: boom"); }, closingIssues: async () => { throw new Error("gh: HTTP 502"); } });
  assert.deepEqual(await bothFail.stats.agentStats(bothFail.api, { repo: "acme/widgets", window: "all", pr: 8 }), { status: "error", message: "apm-flow stats: boom" });
  await new Promise((r) => setImmediate(r));
});

test("supervisor summary: asks for the local midnight, caches for a minute, and starts over on the next day", async () => {
  const { stats, api, calls, tick } = fake();
  const midnight = (ms: number) => new Date(new Date(ms).setHours(0, 0, 0, 0)).toISOString();
  const first = await stats.supervisorSummary(api, { repo: "acme/widgets" });
  assert.equal(first.status, "ok");
  assert.deepEqual(first.status === "ok" && first.day, day);
  assert.deepEqual(calls.supervisor, [`/work/acme ${midnight(1_000_000)}`]);
  tick(SUPERVISOR_TTL - 1);
  await stats.supervisorSummary(api, { repo: "acme/widgets" });
  assert.equal(calls.supervisor.length, 1, "inside the minute: from the cache");
  await stats.supervisorSummary(api, { repo: "acme/widgets", refresh: true });
  assert.equal(calls.supervisor.length, 2, "a refresh reads again");
  tick(36 * 3_600_000);
  await stats.supervisorSummary(api, { repo: "acme/widgets" });
  assert.equal(calls.supervisor.length, 3);
  assert.equal(calls.supervisor[2], `/work/acme ${midnight(1_000_000 + SUPERVISOR_TTL - 1 + 36 * 3_600_000)}`, "a new day asks for its own midnight");
});

test("supervisor summary: the report zone sets the instant, the cache follows a zone change, and the CLI gets the same ISO text", async () => {
  let zone = "Asia/Tokyo";
  const { stats, api, calls, tick } = fake({
    timeZone: () => zone,
    supervisor: async (cwd, since) => { calls.supervisor.push(`${cwd} ${since}`); return JSON.stringify({ ...day, since }); },
  });
  // The fixture clock is 1970; move it to 2026-12-28 04:00 UTC, which is 13:00 on the 28th in Tokyo.
  tick(Date.parse("2026-12-28T04:00:00Z") - 1_000_000);
  const tokyo = await stats.supervisorSummary(api, { repo: "acme/widgets" });
  assert.deepEqual(calls.supervisor, ["/work/acme 2026-12-27T15:00:00.000Z"], "Tokyo midnight, whatever the host zone");
  assert.equal(tokyo.status === "ok" && tokyo.day.since, "2026-12-27T15:00:00.000Z");
  await stats.supervisorSummary(api, { repo: "acme/widgets" });
  assert.equal(calls.supervisor.length, 1, "the same zone inside the minute: from the cache");
  zone = "America/Los_Angeles";
  await stats.supervisorSummary(api, { repo: "acme/widgets" });
  assert.equal(calls.supervisor.at(-1), "/work/acme 2026-12-27T08:00:00.000Z", "a zone change misses the cache at once and asks for its own midnight");
  zone = "Asia/Tokyo";
  await stats.supervisorSummary(api, { repo: "acme/widgets" });
  assert.equal(calls.supervisor.length, 2, "back to the first zone inside the minute: its entry is still cached");
});

test("supervisor summary: the New York day of 2026-11-01 lasts 25 hours", async () => {
  const { stats, api, calls, tick } = fake({ timeZone: () => "America/New_York" });
  tick(Date.parse("2026-11-01T06:30:00Z") - 1_000_000);
  await stats.supervisorSummary(api, { repo: "acme/widgets" });
  tick(Date.parse("2026-11-02T04:59:00Z") - Date.parse("2026-11-01T06:30:00Z"));
  await stats.supervisorSummary(api, { repo: "acme/widgets" });
  tick(2 * 60_000);
  await stats.supervisorSummary(api, { repo: "acme/widgets" });
  assert.deepEqual(calls.supervisor.map((c) => c.split(" ")[1]), ["2026-11-01T04:00:00.000Z", "2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z"]);
});

// Last day: the CLI runs with `--since yesterday`; the day start of the report zone is part of both keys.
const yRun = (calls: { run: string[] }, since: () => string): StatsDeps["run"] => async (cwd, window) => {
  calls.run.push(`${cwd} ${window} ${since()}`);
  return JSON.stringify({ since: since(), runs: [run({ issue: 1 })] });
};

test("stats server: Last day asks the CLI for yesterday and starts a new read after midnight and after a zone change", async () => {
  let zone = "Asia/Tokyo";
  let at = "2026-12-28T04:00:00Z";
  const startOf = () => yesterdayStart(Date.parse(at), zone);
  const calls = { run: [] as string[] };
  const { stats, api, tick } = fake({ timeZone: () => zone, run: yRun(calls, () => startOf()) });
  tick(Date.parse(at) - 1_000_000);
  const first = await stats.agentStats(api, { repo: "acme/widgets", window: "yesterday" });
  assert.deepEqual(calls.run, ["/work/acme yesterday 2026-12-26T15:00:00.000Z"], "the 27th in Tokyo");
  assert.equal(first.status === "ok" && first.since, "2026-12-26T15:00:00.000Z");
  await stats.agentStats(api, { repo: "acme/widgets", window: "yesterday" });
  assert.equal(calls.run.length, 1, "the same day and zone: from the cache");
  // Tokyo midnight passes (2026-12-28T15:00Z) inside the cache time: the new day is a new read, not the cached day.
  const before = Date.parse(at);
  at = "2026-12-28T15:01:00Z";
  tick(Date.parse(at) - before);
  const next = await stats.agentStats(api, { repo: "acme/widgets", window: "yesterday" });
  assert.equal(calls.run.length, 2);
  assert.equal(next.status === "ok" && next.since, "2026-12-27T15:00:00.000Z", "the 28th in Tokyo is yesterday now");
  zone = "America/Los_Angeles";
  const la = await stats.agentStats(api, { repo: "acme/widgets", window: "yesterday" });
  assert.equal(calls.run.length, 3, "a zone change is a new read");
  assert.equal(la.status === "ok" && la.since, startOf());
});

test("stats server: a saved Last day read is served only for the same day start", async () => {
  const file = (since: string | null) => ({ checkout: "/work/acme", window: "yesterday", read: { checkout: "/work/acme", computedAt: "2026-12-20T00:00:00.000Z", since, runs: [run({ issue: 9 })], permissions: null, delivery: null } });
  const now = Date.parse("2026-12-28T04:00:00Z");
  const start = "2026-12-26T15:00:00.000Z";
  const key = (s: string) => `/work/acme\u0000yesterday\u0000${s}`;
  // Saved under the right key with the right since: served stale.
  const ok = fake({ timeZone: () => "Asia/Tokyo", saved: memorySaved(new Map([[key(start), file(start)]])).saved });
  ok.tick(now - 1_000_000);
  const served = await ok.stats.agentStats(ok.api, { repo: "acme/widgets", window: "yesterday" });
  assert.equal(served.status === "ok" && served.stale, true);
  // The earlier day's file, whatever its key says, is not served; neither is a file whose since is another or missing.
  for (const bad of [file("2026-12-25T15:00:00.000Z"), file(null)]) {
    const f = fake({ timeZone: () => "Asia/Tokyo", saved: memorySaved(new Map([[key(start), bad]])).saved });
    f.tick(now - 1_000_000);
    const r = await f.stats.agentStats(f.api, { repo: "acme/widgets", window: "yesterday" });
    assert.equal(r.status === "ok" && r.stale, undefined, JSON.stringify(bad.read.since));
    assert.equal(f.calls.run.length, 1, "it waited for the fresh read");
  }
  // After midnight the old day's saved file sits under another key: never found.
  const old = fake({ timeZone: () => "Asia/Tokyo", saved: memorySaved(new Map([[key(start), file(start)]])).saved });
  old.tick(Date.parse("2026-12-28T15:30:00Z") - 1_000_000);
  const fresh = await old.stats.agentStats(old.api, { repo: "acme/widgets", window: "yesterday" });
  assert.equal(fresh.status === "ok" && fresh.stale, undefined);
  assert.equal(old.calls.run.length, 1);
});

test("stats server: yesterdayStart is the previous calendar day, also across a 25-hour day, and the host zone without one", () => {
  assert.equal(yesterdayStart(Date.parse("2026-11-02T10:00:00Z"), "America/New_York"), "2026-11-01T04:00:00.000Z");
  assert.equal(yesterdayStart(Date.parse("2026-11-01T10:00:00Z"), "America/New_York"), "2026-10-31T04:00:00.000Z");
  const local = new Date(Date.parse("2026-12-28T12:00:00Z"));
  const expected = new Date(local.getFullYear(), local.getMonth(), local.getDate() - 1).toISOString();
  assert.equal(yesterdayStart(local.getTime(), undefined), expected);
});

test("supervisor summary: no checkout, a failed run and a shape the schema refuses", async () => {
  const none = fake({}, []);
  assert.deepEqual(await none.stats.supervisorSummary(none.api, { repo: "acme/widgets" }), { status: "no-checkout" });
  const failed = fake({ supervisor: async () => { throw new Error("apm-flow supervisor summary: boom"); } });
  assert.deepEqual(await failed.stats.supervisorSummary(failed.api, { repo: "acme/widgets" }), { status: "error", message: "apm-flow supervisor summary: boom" });
  const bad = fake({ supervisor: async () => JSON.stringify({ swaps: "two" }) });
  const r = await bad.stats.supervisorSummary(bad.api, { repo: "acme/widgets" });
  assert.equal(r.status, "error");
  const parsedObj = fake({ supervisor: async () => ({ ...day }) });
  const okObj = await parsedObj.stats.supervisorSummary(parsedObj.api, { repo: "acme/widgets" });
  assert.equal(okObj.status, "ok");
  assert.deepEqual(okObj.status === "ok" && okObj.day, day);
  const badObj = fake({ supervisor: async () => ({ swaps: "two" }) });
  assert.equal((await badObj.stats.supervisorSummary(badObj.api, { repo: "acme/widgets" })).status, "error");
  const text = fake({ supervisor: async () => "not json" });
  const t = await text.stats.supervisorSummary(text.api, { repo: "acme/widgets" });
  assert.deepEqual(t, { status: "error", message: "apm-flow supervisor summary printed no JSON." });
  await assert.rejects(() => bad.stats.supervisorSummary(bad.api, { repo: "other/repo" }), /not one of the configured/);
});

test("supervisor summary: one entry per day does not pile up; expired days leave the cache", async () => {
  const { stats, api, tick } = fake();
  for (let d = 0; d < 10; d++) {
    await stats.supervisorSummary(api, { repo: "acme/widgets" });
    tick(24 * 3_600_000);
  }
  assert.equal(stats.cacheSizes().supervisorReads, 1, "each day's read replaces the expired one of the day before");
});

test("stats server: the title cache is bounded by its size cap", async () => {
  const runs = Array.from({ length: 1100 }, (_, i) => run({ issue: i + 1 }));
  const { stats, api } = fake({ run: async () => JSON.stringify({ since: null, runs }) });
  const r = await stats.agentStats(api, { repo: "acme/widgets", window: "7d", issues: { offset: 0, limit: 1100 } });
  assert.equal(r.status === "ok" && r.byIssue.rows.length, 1100, "every row is answered");
  assert.equal(stats.cacheSizes().titles, 1000);
  assert.ok(r.status === "ok" && r.byIssue.rows.every((x) => x.title === `Issue ${x.issue}`), "titles pushed over the cap are still answered");
});

// Explicit bounds: the host checks them, passes them to the CLI, and keys the memory and saved reads by them.
const ZONE = "Asia/Singapore";
const SINCE = "2026-12-23T16:00:00.000Z"; // 2026-12-24 00:00 in Singapore
const UNTIL = "2026-12-30T16:00:00.000Z";
const PREV = "2026-12-16T16:00:00.000Z";
const b7 = { timeZone: ZONE, previousSince: PREV, since: SINCE, until: UNTIL };
const days = (timeZone: string) => ({ timeZone, rows: [{ day: "2026-12-24", merged: 1, cycleMedianMs: null, firstPassRate: null, findingsPerPr: null }] });

test("stats server: bounds are checked on the host and a refused request never reaches the CLI", async () => {
  const { stats, api, calls } = fake({ timeZone: () => ZONE });
  const ask = (window: StatsWindow, bounds: object) => stats.agentStats(api, { repo: "acme/widgets", window, bounds: bounds as never });
  const refuse = async (window: StatsWindow, bounds: object, re: RegExp) => {
    const r = await ask(window, bounds);
    assert.equal(r.status, "error");
    assert.match(r.status === "error" ? r.message : "", re);
  };
  await refuse("7d", { ...b7, timeZone: "Not/AZone" }, /not an IANA time zone/);
  await refuse("7d", { ...b7, timeZone: "Asia/Tokyo" }, /not the report time zone Asia\/Singapore/);
  await refuse("all", b7, /yesterday, 7d or 30d/);
  await refuse("24h", b7, /yesterday, 7d or 30d/);
  await refuse("7d", { ...b7, until: "2026-12-30T15:00:00.000Z" }, /exactly 7 days/);
  await refuse("30d", b7, /exactly 30 days/);
  await refuse("7d", { ...b7, previousSince: "2026-12-16T15:00:00.000Z" }, /7 days before/);
  await refuse("7d", { ...b7, since: "2026-12-24" }, /ISO instants/);
  await refuse("yesterday", b7, /consecutive midnights of Asia\/Singapore/);
  assert.equal(calls.run.length, 0);
  // Last day: consecutive midnights of the zone are accepted, midnights of another offset are not.
  const day = { timeZone: ZONE, previousSince: "2026-12-28T16:00:00.000Z", since: "2026-12-29T16:00:00.000Z", until: "2026-12-30T16:00:00.000Z" };
  assert.equal((await ask("yesterday", day)).status, "ok");
  await refuse("yesterday", { ...day, until: "2026-12-30T17:00:00.000Z" }, /consecutive midnights/);
});

test("stats server: valid bounds run the CLI with them, are echoed, and key the caches", async () => {
  const seen: unknown[] = [];
  const mk = (over: Partial<StatsDeps> = {}) => fake({ timeZone: () => ZONE, run: async (_cwd, _w, bounds) => { seen.push(bounds ?? null); return JSON.stringify({ since: bounds?.since ?? null, runs: [run({ issue: 1 })] }); }, ...over });
  const { stats, api } = mk();
  const first = await stats.agentStats(api, { repo: "acme/widgets", window: "7d", bounds: b7 });
  assert.equal(first.status === "ok" && first.bounds?.until, UNTIL);
  assert.deepEqual(seen, [b7]);
  await stats.agentStats(api, { repo: "acme/widgets", window: "7d", bounds: b7 });
  assert.equal(seen.length, 1, "the same bounds: from the cache");
  // The same window a day later is another read, and a request without bounds is another again.
  const next = { timeZone: ZONE, previousSince: "2026-12-17T16:00:00.000Z", since: "2026-12-24T16:00:00.000Z", until: "2026-12-31T16:00:00.000Z" };
  const other = await stats.agentStats(api, { repo: "acme/widgets", window: "7d", bounds: next });
  assert.equal(seen.length, 2, "other bounds are not served the cached read");
  assert.equal(other.status === "ok" && other.since, next.since);
  const plain = await stats.agentStats(api, { repo: "acme/widgets", window: "7d" });
  assert.equal(seen.length, 3);
  assert.equal(plain.status === "ok" && plain.bounds, undefined);
  assert.equal(seen[2], null, "without bounds the CLI gets the window only");
});

test("stats server: a saved read is served only for the same bounds, and day rows of another zone are dropped", async () => {
  const keyOf = (b: typeof b7) => `/work/acme\u00007d\u0000${b.timeZone}\u0000${b.previousSince}\u0000${b.since}\u0000${b.until}`;
  const saved = (b: typeof b7 | undefined, zone: string) => ({
    checkout: "/work/acme", window: "7d", ...(b ? { bounds: b } : {}),
    read: { checkout: "/work/acme", computedAt: "2026-12-20T00:00:00.000Z", since: SINCE, runs: [run({ issue: 9 })], permissions: null, delivery: { ...delivery, days: days(zone) } },
  });
  const cold = async (files: Map<string, unknown>, bounds?: typeof b7) => {
    const mem = memorySaved(files);
    const f = fake({ timeZone: () => ZONE, saved: mem.saved, run: async () => JSON.stringify({ since: SINCE, runs: [] }) });
    return { r: await f.stats.agentStats(f.api, { repo: "acme/widgets", window: "7d", ...(bounds ? { bounds } : {}) }), runs: f.calls.run.length };
  };
  const same = await cold(new Map([[keyOf(b7), saved(b7, ZONE)]]), b7);
  assert.equal(same.r.status === "ok" && same.r.stale, true);
  assert.equal(same.r.status === "ok" && same.r.delivery?.days?.rows.length, 1);
  // The file holds day rows of another zone: the figures stay, the day rows go.
  const wrongZone = await cold(new Map([[keyOf(b7), saved(b7, "Asia/Tokyo")]]), b7);
  assert.equal(wrongZone.r.status === "ok" && wrongZone.r.stale, true);
  assert.equal(wrongZone.r.status === "ok" && wrongZone.r.delivery?.merged, 2);
  assert.equal(wrongZone.r.status === "ok" && wrongZone.r.delivery?.days, undefined);
  // Bounds in the file that differ from the request's, or a file without bounds, are not served for bounds.
  const mismatch = await cold(new Map([[keyOf(b7), saved({ ...b7, until: "2026-12-31T16:00:00.000Z" }, ZONE)]]), b7);
  assert.equal(mismatch.r.status === "ok" && mismatch.r.stale, undefined);
  const unbound = await cold(new Map([[keyOf(b7), saved(undefined, ZONE)]]), b7);
  assert.equal(unbound.r.status === "ok" && unbound.r.stale, undefined);
  // A saved read with bounds is never served to a request without them.
  const plain = await cold(new Map([[KEY, saved(b7, ZONE)]]));
  assert.equal(plain.r.status === "ok" && plain.r.stale, undefined);
});

test("stats server: a fresh read with bounds drops day rows that the CLI built for another zone", async () => {
  const mk = (zone: string) => fake({ timeZone: () => ZONE, run: async () => JSON.stringify({ since: SINCE, runs: [run({ issue: 1 })], delivery: { ...delivery, days: days(zone) } }) });
  const same = mk(ZONE);
  const a = await same.stats.agentStats(same.api, { repo: "acme/widgets", window: "7d", bounds: b7 });
  assert.equal(a.status === "ok" && a.delivery?.days?.rows.length, 1);
  const other = mk("Asia/Tokyo");
  const b = await other.stats.agentStats(other.api, { repo: "acme/widgets", window: "7d", bounds: b7 });
  assert.equal(b.status === "ok" && b.delivery?.merged, 2, "the figures stay");
  assert.equal(b.status === "ok" && b.delivery?.days, undefined);
});

test("delivery schema: byRoleModel is optional; a row with it parses, and an older CLI output without it parses", () => {
  const row = { role: "implementer", provider: "claude", model: "opus", runs: 1, costUsd: null, unpriced: false, prs: 1, merged: 1, sharedPrs: 0, reviseRounds: 0, firstPass: { rate: null, n: 0 }, rework: { rate: 0.5, n: 2 }, costPerMerged: null };
  const withRows = deliveryStatsSchema.safeParse({ ...delivery, byRoleModel: [row] });
  assert.equal(withRows.success, true);
  assert.equal(withRows.success && withRows.data.byRoleModel?.[0]?.model, "opus");
  const without = deliveryStatsSchema.safeParse(delivery);
  assert.equal(without.success && without.data.byRoleModel, undefined);
  assert.equal(deliveryStatsSchema.safeParse({ ...delivery, byRoleModel: [{ ...row, role: "boss" }] }).success, false);
});
