// Tab open timings (client/tab-timings.ts): the three parts, the ring buffer, cached feeds, late and background reads, the
// diagnostics text, and the wiring in the tabs. `npm test` has no DOM, so the tabs are checked by reading their source.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { privateContent } from "../server/github-privacy.mjs";
import { ALL_VIEWS, createTabTimings, formatTabTimingsText, MAX_TAB_OPENS } from "../client/tab-timings.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

// The store with the view taken from the key ("tasks|a/b" is a Tasks open), and reads that every view waits for unless a test names the views.
function make(deps: { now(): number }) {
  const tt = createTabTimings(deps);
  return {
    ...tt,
    ensure: (key: string | null, tab?: string, repo?: string) => tt.ensure(key, tab, repo, key?.split("|")[0] ?? ""),
    startRpc: (name: string, views: readonly string[] = ALL_VIEWS) => tt.startRpc(name, views),
    startSub: (name: string, views: readonly string[] = ALL_VIEWS) => tt.startSub(name, views),
  };
}

function clock() {
  let t = 1000;
  return { now: () => t, at: (n: number) => { t = n; } };
}

test("a saved feed ends its own pending part as cached", () => {
  const tt = make(clock());
  tt.ensure("tasks|a/b");
  tt.startSub("apm.runs").end("cached");
  assert.match(formatTabTimingsText(tt.snapshot()), /apm.runs cached/);
});

test("one open divides into the RPC round trip, the first push and the render time", () => {
  const k = clock();
  const tt = make(k);
  tt.ensure("tasks|a/b", "Tasks", "a/b");
  const rpc = tt.startRpc("apm.issues");
  const sub = tt.startSub("apm.runs");
  k.at(1120);
  rpc.end();
  k.at(1300);
  sub.end();
  const id = tt.currentId()!;
  tt.markReady(id);
  k.at(1316);
  tt.markDrawn(id);
  const [r] = tt.snapshot();
  assert.deepEqual({ tab: r.tab, repo: r.repo, totalMs: r.totalMs, lastDataMs: r.lastDataMs, renderMs: r.renderMs }, { tab: "Tasks", repo: "a/b", totalMs: 316, lastDataMs: 300, renderMs: 16 });
  assert.deepEqual(r.rpcs, [{ name: "apm.issues", ms: 120, status: "ok" }]);
  assert.deepEqual(r.subs, [{ name: "apm.runs", ms: 300, status: "ok" }]);
});

test("the same key again starts no open; a page that is not a tab records nothing; coming back starts one", () => {
  const tt = make(clock());
  tt.ensure("docs|a/b", "Docs", "a/b");
  tt.ensure("docs|a/b", "Docs", "a/b");
  assert.equal(tt.snapshot().length, 1);
  tt.ensure(null);
  assert.equal(tt.currentId(), null);
  assert.equal(tt.startRpc("apm.docs.list"), tt.startRpc("apm.docs.list"));
  tt.ensure("docs|a/b", "Docs", "a/b");
  assert.equal(tt.snapshot().length, 2);
});

test("an open with all data cached has no data time: the render time is the total", () => {
  const k = clock();
  const tt = make(k);
  tt.ensure("reviews|a/b", "For you", "a/b");
  const id = tt.currentId()!;
  k.at(1010);
  tt.markCached(id, "apm.for-you");
  tt.markReady(id);
  k.at(1030);
  tt.markDrawn(id);
  const [r] = tt.snapshot();
  assert.deepEqual(r.subs, [{ name: "apm.for-you", ms: 0, status: "cached" }]);
  assert.equal(r.lastDataMs, 0);
  assert.equal(r.renderMs, 30);
  assert.equal(r.totalMs, 30);
});

test("a feed already recorded in the open is not marked cached again", () => {
  const tt = make(clock());
  tt.ensure("reviews|a/b", "For you", "a/b");
  tt.startSub("apm.for-you");
  tt.markCached(tt.currentId()!, "apm.for-you");
  assert.equal(tt.snapshot()[0].subs.length, 1);
  assert.equal(tt.snapshot()[0].subs[0].status, "pending");
});

test("a read can be marked cached: it lands in the RPC list, and a feed of the same name is a separate part", () => {
  const k = clock();
  const tt = make(k);
  tt.ensure("tasks|a/b", "Tasks", "a/b");
  const id = tt.currentId()!;
  tt.markCached(id, "apm.issues", "rpc");
  tt.markCached(id, "apm.issues", "rpc");
  tt.markCached(id, "apm.issues");
  tt.markReady(id);
  tt.markDrawn(id);
  const [r] = tt.snapshot();
  assert.deepEqual(r.rpcs, [{ name: "apm.issues", ms: 0, status: "cached" }]);
  assert.deepEqual(r.subs, [{ name: "apm.issues", ms: 0, status: "cached" }]);
  assert.equal(r.lastDataMs, 0);
});

test("a repeated start of a subscription finds its part; two reads of one name are two parts", () => {
  const tt = make(clock());
  tt.ensure("apm|a/b", "APM", "a/b");
  tt.startSub("apm.engine.status");
  tt.startSub("apm.engine.status");
  tt.startRpc("apm.x");
  tt.startRpc("apm.x");
  const [r] = tt.snapshot();
  assert.equal(r.subs.length, 1);
  assert.equal(r.rpcs.length, 2);
});

test("an open that never draws is incomplete, and its unfinished reads are pending", () => {
  const tt = make(clock());
  tt.ensure("stats|a/b", "Stats", "a/b");
  tt.startRpc("apm.stats");
  const [r] = tt.snapshot();
  assert.equal(r.totalMs, null);
  assert.equal(r.renderMs, null);
  assert.deepEqual(r.rpcs, [{ name: "apm.stats", ms: null, status: "pending" }]);
});

test("an error and a stall end a part with that word", () => {
  const k = clock();
  const tt = make(k);
  tt.ensure("apm|a/b", "APM", "a/b");
  const a = tt.startRpc("apm.a");
  const b = tt.startSub("apm.b");
  k.at(1050);
  a.end("error");
  b.end("stalled");
  a.end("ok");
  const [r] = tt.snapshot();
  assert.deepEqual(r.rpcs, [{ name: "apm.a", ms: 50, status: "error" }]);
  assert.deepEqual(r.subs, [{ name: "apm.b", ms: 50, status: "stalled" }]);
});

test("a read that starts after the content drew is not recorded: a background poll", () => {
  const tt = make(clock());
  tt.ensure("tasks|a/b", "Tasks", "a/b");
  const id = tt.currentId()!;
  tt.markDrawn(id);
  tt.startRpc("apm.issues").end();
  tt.startSub("apm.runs").end();
  const [r] = tt.snapshot();
  assert.deepEqual([r.rpcs, r.subs], [[], []]);
});

test("a read that settles late belongs to the open that started it, not to a newer one", () => {
  const k = clock();
  const tt = make(k);
  tt.ensure("tasks|a/b", "Tasks", "a/b");
  const late = tt.startRpc("apm.issues");
  tt.ensure("docs|a/b", "Docs", "a/b");
  k.at(1500);
  late.end();
  const [docs, tasks] = tt.snapshot();
  assert.deepEqual(docs.rpcs, []);
  assert.deepEqual(tasks.rpcs, [{ name: "apm.issues", ms: 500, status: "ok" }]);
});

test("data that comes after the content was ready does not move the last data time", () => {
  const k = clock();
  const tt = make(k);
  tt.ensure("tasks|a/b", "Tasks", "a/b");
  const first = tt.startRpc("apm.issues");
  const second = tt.startRpc("apm.issues.preview");
  const id = tt.currentId()!;
  k.at(1100);
  first.end();
  tt.markReady(id);
  k.at(1110);
  tt.markDrawn(id);
  k.at(1400);
  second.end();
  const [r] = tt.snapshot();
  assert.equal(r.lastDataMs, 100);
  assert.equal(r.renderMs, 10);
  assert.equal(r.rpcs[1].ms, 400);
});

test("the last opens are kept, newest first, up to the ring size", () => {
  const tt = make(clock());
  for (let i = 0; i < MAX_TAB_OPENS + 5; i++) tt.ensure(`k${i}`, `Tab ${i}`, "a/b");
  const list = tt.snapshot();
  assert.equal(list.length, MAX_TAB_OPENS);
  assert.ok(MAX_TAB_OPENS >= 10);
  assert.equal(list[0].tab, `Tab ${MAX_TAB_OPENS + 4}`);
  assert.equal(list.at(-1)!.tab, "Tab 5");
});

test("the snapshot is the same array until something changes, and a listener hears an ended read", () => {
  const tt = make(clock());
  let heard = 0;
  const off = tt.subscribe(() => { heard++; });
  tt.ensure("tasks|a/b", "Tasks", "a/b");
  assert.equal(heard, 0, "starting an open tells no listener (it runs while a screen renders)");
  const h = tt.startRpc("apm.issues");
  assert.equal(tt.snapshot(), tt.snapshot());
  const before = tt.snapshot();
  h.end();
  assert.equal(heard, 1);
  assert.notEqual(tt.snapshot(), before);
  off();
  tt.markDrawn(tt.currentId()!);
  assert.equal(heard, 1);
});

test("the diagnostics text holds the allowlisted fields only and passes the privacy check", () => {
  const k = clock();
  const tt = make(k);
  tt.ensure("reviews|acme/widgets", "For you", "acme/widgets");
  const h = tt.startRpc("apm.prs");
  k.at(1200);
  h.end();
  const id = tt.currentId()!;
  tt.markReady(id);
  tt.markDrawn(id);
  const text = formatTabTimingsText(tt.snapshot());
  assert.match(text, /For you · acme\/widgets: total 200 ms, render 0 ms; RPC apm\.prs 200; first push none/);
  assert.deepEqual(privateContent(text, { home: "/Users/someone", hostname: "some-host" }), []);
  assert.equal(formatTabTimingsText([]), "", "no opens add nothing to the copied diagnostics");
});

test("each tab marks its first content, the screen starts the opens, and the engine feeds record their first push", () => {
  assert.match(src("client/Screen.tsx"), /tabTimings\.ensure\(panel \? null : `\$\{view\}\|\$\{repo\}`/);
  const marks: [string, RegExp][] = [
    ["client/ReviewBoard.tsx", /useTabFirstContent\([^;]*label: TAB\.reviews/],
    ["client/TaskBoard.tsx", /useTabFirstContent\(!q\.isLoading, \{ label: TAB\.tasks \}\)/],
    ["client/AgentsTab.tsx", /useTabFirstContent\(shown !== null \|\| !!line\.error/],
    ["client/AgentsLite.tsx", /useTabFirstContent\(/],
    ["client/Stats.tsx", /useTabFirstContent\(!loading/],
    ["client/Docs.tsx", /useTabFirstContent\(data !== undefined/],
    ["client/Apm.tsx", /useTabFirstContent\(status !== null/],
  ];
  for (const [file, re] of marks) assert.match(src(file), re, file);
  assert.match(src("client/Apm.tsx"), /const current = data.key === key \? data : seed\(\)/);
  assert.match(src("client/Apm.tsx"), /const keptAt = current.keptAt/);
  assert.match(src("client/Apm.tsx"), /\{ trackTiming: views, cachedAtStart: stale \}/);
  assert.match(src("client/AgentsTab.tsx"), /tabTimings\.begin\(/);
  assert.match(src("client/board-subscription.ts"), /tabTimings\.startSub\(/);
});

test("coming back to the same tab after the board screen went away is a new open (reset)", () => {
  const tt = make(clock());
  tt.ensure("docs|a/b", "Docs", "a/b");
  tt.markDrawn(tt.currentId()!);
  const first = tt.currentId();
  tt.reset();
  assert.equal(tt.currentId(), first, "the open that ran stays current until the next entry, so a double mount still marks it");
  tt.ensure("docs|a/b", "Docs", "a/b");
  const list = tt.snapshot();
  assert.equal(list.length, 2);
  assert.equal(list[0].totalMs, null, "the new open waits for its own first content");
  assert.notEqual(tt.currentId(), first);
});

test("a read or a push that another view waits for, or that no view waits for, is not part of the open", () => {
  const tt = createTabTimings(clock());
  tt.ensure("docs|a/b", "Docs", "a/b", "docs");
  tt.startRpc("apm.prs", ["reviews"]).end();
  tt.startRpc("apm.webhook", []).end();
  tt.startSub("apm.for-you", ["reviews"]).end();
  tt.startRpc("apm.docs.list", ["docs"]).end();
  const [r] = tt.snapshot();
  assert.deepEqual(r.rpcs.map((p) => p.name), ["apm.docs.list"]);
  assert.deepEqual(r.subs, []);
});

test("the shell polls name their view or none, and For you marks the feed cached only when it held data at the open", () => {
  for (const file of ["client/board-context.ts", "client/useWebhookStatus.ts", "client/SupervisorDay.tsx", "client/useRunsPaging.ts", "client/Stats.tsx", "client/Docs.tsx", "client/AgentsTab.tsx"]) {
    // A kept read (client/kept-read.ts) times through readKept, which names the views in its `views` field.
    const lines = src(file).split("\n").filter((l) => (l.includes("timeRpc(") || l.includes("readKept(")) && !l.startsWith("import"));
    assert.ok(lines.length > 0, file);
    for (const l of lines) assert.match(l, /VIEWS?\b/, `${file}: every timeRpc names its views: ${l.trim()}`);
  }
  assert.match(src("client/RepoEngines.tsx"), /useForYouFeed\(repo, FOR_YOU_VIEW\)/);
  assert.match(src("client/RepoEngines.tsx"), /ENGINE_STATUS_VIEWS.*=.*\["apm", "agents"\]/);
  assert.match(src("client/RepoEngines.tsx"), /useShellEngine\(repo, ENGINE_STATUS_VIEWS\)/);
  assert.match(src("client/ReviewBoard.tsx"), /fedAtOpen \? "apm\.for-you" : undefined/);
  for (const f of ["client/Apm.tsx", "client/AgentsLite.tsx", "client/AgentsTab.tsx"]) {
    assert.match(src(f), /fedAtOpen \? "apm\.engine\.status" : undefined/, f);
    assert.match(src(f), /useSharedSubTiming\("apm\.engine\.status",/, f);
  }
  assert.match(src("client/Screen.tsx"), /tabTimings\.reset\(\)/);
  assert.match(src("client/Screen.tsx"), /if \(!boardShown\) tabTimings\.ensure\(null\)/);
});

test("switching to APM or Agents before the shell's first status push still records the push on that open", () => {
  const k = clock();
  const tt = createTabTimings(k);
  // Shell subscription starts while Tasks is open: not recorded on Tasks.
  tt.ensure("tasks|a/b", "Tasks", "a/b", "tasks");
  const shellHandle = tt.startSub("apm.engine.status", ["apm", "agents"]);
  // User switches to APM before the first push arrives: APM registers a shared-sub timing part.
  k.at(1050);
  tt.ensure("apm|a/b", "APM", "a/b", "apm");
  const apmHandle = tt.startSub("apm.engine.status", ["apm"]);
  // First push arrives at 1120 ms: both handles end, APM records 70 ms before ready/drawn.
  k.at(1120);
  shellHandle.end("ok");
  apmHandle.end("ok");
  const id = tt.currentId()!;
  tt.markReady(id, "APM");
  k.at(1130);
  tt.markDrawn(id);
  const [apm, tasks] = tt.snapshot();
  assert.deepEqual(tasks.subs, []);
  assert.deepEqual(apm.subs, [{ name: "apm.engine.status", ms: 70, status: "ok" }]);
  assert.equal(apm.lastDataMs, 70);
  assert.equal(apm.renderMs, 10);
});

test("timeRpc records the round trip of a read on the running open, and the word error for a read that throws", async () => {
  const { timeRpc } = await import("../client/useTabTiming.ts");
  const { tabTimings } = await import("../client/tab-timings.ts");
  tabTimings.ensure("tasks|x/y", "Tasks", "x/y", "tasks");
  assert.equal(await timeRpc({ name: "apm.ok" }, async () => 7, ["tasks"]), 7);
  await assert.rejects(timeRpc({ name: "apm.bad" }, () => { throw new Error("boom"); }, ["tasks"]), /boom/);
  const [r] = tabTimings.snapshot();
  assert.deepEqual(r.rpcs.map((p) => [p.name, p.status]), [["apm.ok", "ok"], ["apm.bad", "error"]]);
});

test("the timing makes no server call of its own: no contract, and no state in the hooks", () => {
  const hooks = src("client/useTabTiming.ts");
  assert.doesNotMatch(hooks, /useRpc|useBoardSubscription|useState|useReducer/);
  assert.doesNotMatch(src("client/tab-timings.ts"), /useRpc|defineRpc|defineSubscription|from "react"/);
});

test("About shows the opens and adds them to Copy diagnostics", () => {
  const about = src("client/About.tsx");
  assert.match(about, /t\("about\.tabOpens\.title"\)/);
  assert.match(about, /formatTabTimingsText\(opens\)/);
});
