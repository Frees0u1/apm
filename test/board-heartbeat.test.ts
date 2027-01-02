// The heartbeat on every board subscription (docs/board.md "Subscription heartbeat"): the server helper
// (server/apm.ts `heartbeat`), each of the 9 subscription handlers with fake timers, and every subscription contract
// in shared/contracts.ts accepting the heartbeat. No real timer, socket or port.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { PluginSubscriptionContract } from "@getpaseo/plugin";
import * as contracts from "../shared/contracts.ts";
import { HEARTBEAT_MS, heartbeatEvent, isHeartbeat } from "../shared/heartbeat.ts";
import { createApm, FALLBACK_MS, heartbeat, PUSH_MS, sidebarHandler, type ApmDeps } from "../server/apm.ts";
import { createMachine, machineHandler } from "../server/machine.ts";
import { boardChangesHandler, requestsFeedHandler, type BoardChange } from "../server/feeds.ts";

const NOW = Date.parse("2026-12-24T10:00:00Z");

// Fake timers: each live timer by id, with its delay. `fire(ms)` runs every live timer of that delay once.
function fakeTimers() {
  const live = new Map<number, { fn: () => void; ms: number }>();
  let id = 0;
  return {
    live,
    setTimer: (fn: () => void, ms: number) => (live.set(++id, { fn, ms }), id),
    clearTimer: (h: unknown) => void live.delete(h as number),
    count: (ms: number) => [...live.values()].filter((t) => t.ms === ms).length,
    fire(ms: number) {
      for (const [key, t] of [...live]) {
        if (t.ms !== ms) continue;
        live.delete(key);
        t.fn();
      }
    },
  };
}

const turn = () => new Promise((res) => setImmediate(res));

function apmWith(timers: ReturnType<typeof fakeTimers>, over: Partial<ApmDeps> = {}) {
  const deps = {
    // No checkout: every part read is an empty read, so each event is valid and the same on every read.
    prs: async () => [],
    records: () => ({ bindings: new Map(), reviews: new Map() }),
    checkoutOf: async () => null,
    host: () => null,
    cli: async () => "",
    read: async () => ({}),
    checkRepo: async (repo: string) => repo,
    login: async () => "alice",
    nudge: () => {},
    now: () => NOW,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    line: { identityOf: () => "a", servedIdentity: () => undefined, forgetRepo: () => {} },
    ...over,
  } as unknown as ApmDeps;
  return createApm(deps);
}

// One subscription's run: the events it pushed, each parsed by its contract's event schema as the client would.
function recorder(contract: PluginSubscriptionContract) {
  const events: unknown[] = [];
  const push = async (e: unknown) => {
    events.push(contract.event.parse(e));
  };
  return { events, push, beats: () => events.filter(isHeartbeat).length, data: () => events.filter((e) => !isHeartbeat(e)).length };
}

// The shared check for one handler: a heartbeat every HEARTBEAT_MS with no data change, and nothing after the abort.
async function checkBeats(name: string, rec: ReturnType<typeof recorder>, timers: ReturnType<typeof fakeTimers>, ctl: AbortController, readMs: number | null) {
  const data = rec.data();
  assert.equal(rec.beats(), 0, `${name}: no heartbeat before HEARTBEAT_MS`);
  assert.equal(timers.count(HEARTBEAT_MS), 1, `${name}: one heartbeat timer once open`);
  for (let i = 1; i <= 3; i++) {
    timers.fire(HEARTBEAT_MS);
    await turn();
    assert.equal(rec.beats(), i, `${name}: one heartbeat per HEARTBEAT_MS`);
    assert.equal(timers.count(HEARTBEAT_MS), 1, `${name}: the heartbeat arms itself again`);
  }
  assert.equal(rec.data(), data, `${name}: a heartbeat is no data event`);
  if (readMs !== null) {
    // The read timer after the heartbeats: the same data is still not pushed twice.
    timers.fire(readMs);
    await turn();
    assert.equal(rec.data(), data, `${name}: an equal data event is not pushed again after heartbeats`);
  }
  ctl.abort();
  await turn();
  assert.equal(timers.live.size, 0, `${name}: no timer left after the abort`);
  const before = rec.events.length;
  timers.fire(HEARTBEAT_MS);
  await turn();
  assert.equal(rec.events.length, before, `${name}: nothing pushed after the abort`);
}

test("heartbeat: one heartbeatEvent() every HEARTBEAT_MS, a rejected push is ignored, and the abort clears the timer", async () => {
  const timers = fakeTimers();
  const ctl = new AbortController();
  const got: unknown[] = [];
  let reject = false;
  heartbeat(async (e) => {
    got.push(e);
    if (reject) throw new Error("subscriber gone");
  }, ctl.signal, timers.setTimer, timers.clearTimer);
  assert.deepEqual([...timers.live.values()].map((t) => t.ms), [HEARTBEAT_MS]);
  assert.deepEqual(got, []);
  timers.fire(HEARTBEAT_MS);
  timers.fire(HEARTBEAT_MS);
  assert.deepEqual(got, [heartbeatEvent(), heartbeatEvent()]);
  reject = true;
  timers.fire(HEARTBEAT_MS);
  await turn();
  assert.equal(got.length, 3);
  assert.equal(timers.live.size, 1, "a rejected push does not stop the heartbeat; only the abort does");
  ctl.abort();
  assert.equal(timers.live.size, 0);
});

test("heartbeat: an aborted signal arms no timer", () => {
  const timers = fakeTimers();
  const ctl = new AbortController();
  ctl.abort();
  heartbeat(() => {}, ctl.signal, timers.setTimer, timers.clearTimer);
  assert.equal(timers.live.size, 0);
});

test("heartbeat: an abort inside the push arms no further timer", () => {
  const timers = fakeTimers();
  const ctl = new AbortController();
  heartbeat(() => ctl.abort(), ctl.signal, timers.setTimer, timers.clearTimer);
  timers.fire(HEARTBEAT_MS);
  assert.equal(timers.live.size, 0);
});

const PARTS = [
  ["status", contracts.engineStatus],
  ["inbox", contracts.inbox],
  ["runs", contracts.runsFeed],
  ["runtime", contracts.runtimeFeed],
] as const;

for (const [part, contract] of PARTS) {
  test(`${contract.name}: watch sends a heartbeat every HEARTBEAT_MS with no data change and stops at the abort`, async () => {
    const timers = fakeTimers();
    const apm = apmWith(timers);
    const rec = recorder(contract);
    const ctl = new AbortController();
    await apm.watch("acme/widgets", part, rec.push, ctl.signal);
    await turn();
    assert.equal(rec.data(), 1, "the first read is pushed");
    await checkBeats(contract.name, rec, timers, ctl, PUSH_MS);
  });
}

for (const [part, contract] of PARTS) {
  test(`${contract.name}: with delta: true the heartbeats are unchanged and move no seq (#2145)`, async () => {
    const timers = fakeTimers();
    const apm = apmWith(timers);
    const rec = recorder(contract);
    const ctl = new AbortController();
    await apm.watch("acme/widgets", part, rec.push, ctl.signal, { delta: true });
    await turn();
    assert.equal((rec.events[0] as { seq?: number }).seq, 1, "the first read is pushed full with seq 1");
    await checkBeats(contract.name, rec, timers, ctl, PUSH_MS);
    assert.deepEqual(rec.events.filter((e) => !isHeartbeat(e)).map((e) => (e as { seq?: number }).seq), [1], "heartbeats carry no seq and no data event followed");
  });
}

test("apm.for-you: with delta: true the heartbeats are unchanged and move no seq (#2145)", async () => {
  const timers = fakeTimers();
  const apm = apmWith(timers);
  const rec = recorder(contracts.forYouFeed);
  const ctl = new AbortController();
  await apm.watchForYou("acme/widgets", rec.push, ctl.signal, { delta: true });
  await turn();
  assert.equal((rec.events[0] as { seq?: number }).seq, 1);
  await checkBeats(contracts.forYouFeed.name, rec, timers, ctl, PUSH_MS);
});

test("apm.for-you: watchForYou sends a heartbeat every HEARTBEAT_MS with no model change and stops at the abort", async () => {
  const timers = fakeTimers();
  const apm = apmWith(timers, { prs: async () => [], records: () => ({ bindings: new Map(), reviews: new Map() }) });
  const rec = recorder(contracts.forYouFeed);
  const ctl = new AbortController();
  await apm.watchForYou("acme/widgets", rec.push, ctl.signal);
  await turn();
  assert.equal(rec.data(), 1, "the first model is pushed");
  await checkBeats(contracts.forYouFeed.name, rec, timers, ctl, PUSH_MS);
});

test("apm.engine.status: a refused repository arms no heartbeat", async () => {
  const timers = fakeTimers();
  const apm = apmWith(timers, { checkRepo: async () => { throw new Error("not one of the configured repositories"); } });
  await assert.rejects(apm.watch("evil/repo", "status", () => {}, new AbortController().signal), /not one of/);
  assert.equal(timers.live.size, 0);
});

test("apm.line.changed: watchLine sends a heartbeat every HEARTBEAT_MS with no line change and stops at the abort", async () => {
  const timers = fakeTimers();
  const apm = apmWith(timers);
  const rec = recorder(contracts.lineChanged);
  const ctl = new AbortController();
  await apm.watchLine("acme/widgets", rec.push, ctl.signal);
  assert.equal(rec.data(), 0, "nothing at open");
  await checkBeats(contracts.lineChanged.name, rec, timers, ctl, PUSH_MS);
});

test("apm.line.changed: a refused repository arms no heartbeat", async () => {
  const timers = fakeTimers();
  const apm = apmWith(timers, { checkRepo: async () => { throw new Error("not one of the configured repositories"); } });
  await assert.rejects(apm.watchLine("evil/repo", () => {}, new AbortController().signal), /not one of/);
  assert.equal(timers.live.size, 0);
});

test("apm.sidebar: sidebarHandler sends a heartbeat every HEARTBEAT_MS with no summary change and stops at the abort", async () => {
  const timers = fakeTimers();
  // A host for the repository: the read timer is FALLBACK_MS, the heartbeat stays HEARTBEAT_MS.
  const apm = apmWith(timers, { host: () => ({ checkout: "/src/widgets", running: false, lastTick: NOW, error: null }) });
  const rec = recorder(contracts.sidebarSummary);
  const ctl = new AbortController();
  const ended = sidebarHandler(async () => ["acme/widgets"], apm.watchSidebar)({ dayStart: NOW - 3600_000 }, { push: rec.push, signal: ctl.signal });
  await turn();
  assert.equal(rec.data(), 1, "the first summary is pushed");
  assert.equal(timers.live.size, 2, "the sidebar shares the read timer for all parts");
  await checkBeats(contracts.sidebarSummary.name, rec, timers, ctl, FALLBACK_MS);
  await ended;
});

test("apm.machine: machineHandler sends a heartbeat every HEARTBEAT_MS with no state change and stops at the abort", async () => {
  const timers = fakeTimers();
  const machine = createMachine({
    repos: async () => [],
    checkoutOf: async () => null,
    host: () => null,
    readStatus: async () => ({ checkout: null, panel: null, error: null }),
    readInbox: async () => ({ checkout: null, panel: null, error: null }),
    decide: async () => ({ ok: true, message: "ok" }),
    pause: async () => ({ ok: true, message: "ok" }),
    cli: async () => "",
    login: async () => "alice",
    changed: () => {},
    nudge: () => {},
    hostname: () => "beat-host.local",
    pluginVersion: "0.7.5",
    onDiskPluginVersion: () => "0.7.5",
    cliVersion: async () => "0.7.5",
    now: () => NOW,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  const rec = recorder(contracts.machineFeed);
  const ctl = new AbortController();
  const ended = machineHandler(machine.watch)({}, { push: rec.push, signal: ctl.signal });
  await turn();
  assert.equal(rec.data(), 1, "the first machine state is pushed");
  await checkBeats(contracts.machineFeed.name, rec, timers, ctl, PUSH_MS);
  await ended;
});

test("apm.requests: requestsFeedHandler sends a heartbeat every HEARTBEAT_MS with no list change and stops at the abort", async () => {
  const timers = fakeTimers();
  const subscribers = new Set<(rows: never[]) => void>();
  const subscribe = (_api: string, push: (rows: never[]) => void, signal: AbortSignal) => {
    subscribers.add(push);
    signal.addEventListener("abort", () => subscribers.delete(push), { once: true });
    push([]);
  };
  const rec = recorder(contracts.requestsFeed);
  const ctl = new AbortController();
  requestsFeedHandler(subscribe, timers)({}, { push: rec.push, signal: ctl.signal, paseo: "api" });
  await turn();
  assert.equal(rec.data(), 1, "the list is pushed at once");
  await checkBeats(contracts.requestsFeed.name, rec, timers, ctl, null);
  assert.equal(subscribers.size, 0, "the abort removes the subscriber");
});

test("apm.requests: an aborted signal subscribes to nothing and arms no heartbeat", () => {
  const timers = fakeTimers();
  const ctl = new AbortController();
  ctl.abort();
  let subscribed = 0;
  requestsFeedHandler(() => void subscribed++, timers)({}, { push: async () => {}, signal: ctl.signal, paseo: null });
  assert.equal(subscribed, 0);
  assert.equal(timers.live.size, 0);
});

test("apm.board.changes: boardChangesHandler sends a heartbeat every HEARTBEAT_MS with no burst and stops at the abort", async () => {
  const timers = fakeTimers();
  const watchers = new Set<(event: BoardChange) => void>();
  const rec = recorder(contracts.boardChanges);
  const ctl = new AbortController();
  boardChangesHandler(watchers, () => ({ version: 0, live: true, repo: null, events: [] }), timers)({}, { push: rec.push, signal: ctl.signal });
  await turn();
  assert.equal(rec.data(), 1, "the current state is pushed at once");
  assert.equal(watchers.size, 1);
  for (const fn of watchers) fn({ version: 1, live: true, repo: "acme/widgets", events: ["issues.opened"] });
  await turn();
  assert.equal(rec.data(), 2, "a burst is pushed");
  await checkBeats(contracts.boardChanges.name, rec, timers, ctl, null);
  assert.equal(watchers.size, 0, "the abort removes the watcher");
});

test("apm.board.changes: an aborted signal adds no watcher and arms no heartbeat", () => {
  const timers = fakeTimers();
  const ctl = new AbortController();
  ctl.abort();
  const watchers = new Set<(event: BoardChange) => void>();
  boardChangesHandler(watchers, () => ({ version: 0, live: false, repo: null, events: [] }), timers)({}, { push: async () => {}, signal: ctl.signal });
  assert.equal(watchers.size, 0);
  assert.equal(timers.live.size, 0);
});

// Every subscription contract, by member access: a generic walk of the namespace would count every export of
// shared/contracts.ts as used (test/scans/unused-exports-ratchet.test.mjs). The source scan below keeps this list whole.
const SUBSCRIPTIONS: Record<string, PluginSubscriptionContract> = {
  engineStatus: contracts.engineStatus,
  inbox: contracts.inbox,
  runsFeed: contracts.runsFeed,
  runtimeFeed: contracts.runtimeFeed,
  forYouFeed: contracts.forYouFeed,
  sidebarSummary: contracts.sidebarSummary,
  machineFeed: contracts.machineFeed,
  lineChanged: contracts.lineChanged,
  hostSample: contracts.hostSample,
  requestsFeed: contracts.requestsFeed,
  boardChanges: contracts.boardChanges,
};

test("contracts: every subscription's event schema accepts heartbeatEvent() and keeps it a heartbeat", () => {
  const source = readFileSync(new URL("../shared/contracts.ts", import.meta.url), "utf8");
  const defined = [...source.matchAll(/export const (\w+)\s*=\s*defineSubscription\(/g)].map((m) => m[1]).sort();
  assert.equal(defined.length, (source.match(/defineSubscription\(/g) ?? []).length, "every defineSubscription call is an `export const <name> = defineSubscription(` line");
  assert.deepEqual(Object.keys(SUBSCRIPTIONS).sort(), defined, "a new subscription in shared/contracts.ts goes in SUBSCRIPTIONS here");
  for (const [key, contract] of Object.entries(SUBSCRIPTIONS)) {
    const parsed = contract.event.safeParse(heartbeatEvent());
    assert.ok(parsed.success, `${key} (${contract.name}): wrap its event schema with withHeartbeat`);
    assert.equal(isHeartbeat(parsed.data), true, `${key} (${contract.name}): the parsed heartbeat must stay a heartbeat, not match the data schema`);
  }
});

// A board that opens a subscription the server does not handle retries it with backoff for as long as the view shows
// (docs/board.md "Subscription recovery"), so the contract and its handler come in the same change.
test("contracts: the plugin server registers a handler for every subscription", () => {
  const server = readFileSync(new URL("../index.server.ts", import.meta.url), "utf8");
  const missing = Object.keys(SUBSCRIPTIONS).filter((key) => !new RegExp(`^ {2}handle\\(${key},`, "m").test(server));
  assert.deepEqual(missing, [], "register each subscription of shared/contracts.ts with handle(<contract>, …) in index.server.ts");
});
