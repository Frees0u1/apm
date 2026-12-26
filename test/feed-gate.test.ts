// The board's loading rule (client/feed-gate.ts, docs/board.md Loading): skeleton until the first event, an error with
// Retry once the feed stalls or fails with no data, and data as soon as an event arrives. Driven through the real
// resubscribe driver with a fake subscribe and a fake clock.
import assert from "node:assert/strict";
import test from "node:test";
import { feedGate as gateOf, matchesRepo, savedFeed, savedText, mergeGates, noPanelText as panelText, STALLED_TEXT } from "../client/feed-gate.ts";
import { t } from "../client/i18n/index.ts";
import { createBoardSubscriptionDriver, STALL_MS, type DriverClock, type DriverObserver } from "../client/feed-watch.ts";
import type { FeedGateState } from "../shared/cards.ts";

// The functions under test take the translate function; the tests read the English text.
const feedGate = (s: Parameters<typeof gateOf>[1], hasData: boolean) => gateOf(t, s, hasData);
const noPanelText = (status: Parameters<typeof panelText>[1]) => panelText(t, status);

test("saved data stays visible through a stall or error until a fresh event", () => {
  const stalled = { status: "live", stalled: true, error: null } as const;
  const failed = { status: "error", stalled: false, error: new Error("offline") } as const;
  assert.equal(gateOf(t, stalled, true, true).error, t(STALLED_TEXT));
  assert.equal(gateOf(t, failed, true, true).error, "offline");
  for (const state of [stalled, failed]) {
    assert.deepEqual(gateOf(t, state, true, false), { state: "data", error: null });
  }
  assert.equal(savedText(t, 0, 300_000), "Saved 5 min ago");
});

function fakeClock(start = 1_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: DriverClock = {
    now: () => now,
    setTimer(fn, ms) { const id = nextId++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer(handle) { timers.delete(handle as number); },
  };
  const advance = (ms: number) => {
    const target = now + ms;
    for (;;) {
      let next: { id: number; at: number; fn: () => void } | null = null;
      for (const [id, e] of timers) if (e.at <= target && (!next || e.at < next.at)) next = { id, ...e };
      if (!next) break;
      now = next.at;
      timers.delete(next.id);
      next.fn();
    }
    now = target;
  };
  return { clock, advance };
}

// A view's feed: the driver plus the data it holds, as useFeed in client/Apm.tsx keeps it.
function fakeFeed() {
  const fc = fakeClock();
  const handles: DriverObserver[] = [];
  let data: unknown = null;
  const driver = createBoardSubscriptionDriver({
    subscribe: (_attempt, observer) => { handles.push(observer); return () => {}; },
    onEvent: (e) => { data = e; },
    clock: fc.clock,
  });
  const gate = () => feedGate(driver.getState(), data !== null);
  return { fc, driver, handles, gate, data: () => data };
}

test("skeleton, then the stall error after STALL_MS, then Retry loads again, then the data", () => {
  const f = fakeFeed();
  assert.deepEqual(f.gate(), { state: "loading", error: null });
  f.handles[0]!.opened();
  f.fc.advance(STALL_MS - 1);
  assert.equal(f.gate().state, "loading", "still the skeleton just before STALL_MS");
  f.fc.advance(1);
  assert.deepEqual(f.gate(), { state: "failed", error: t(STALLED_TEXT) });

  f.driver.retry();
  assert.equal(f.handles.length, 2, "Retry opens a new subscription");
  assert.deepEqual(f.gate(), { state: "loading", error: null });

  f.handles[1]!.opened();
  f.handles[1]!.event({ n: 1 });
  assert.deepEqual(f.gate(), { state: "data", error: null });
  assert.deepEqual(f.data(), { n: 1 });
  f.driver.stop();
});

test("an event after the stall replaces the error with the data, without Retry", () => {
  const f = fakeFeed();
  f.handles[0]!.opened();
  f.fc.advance(STALL_MS);
  assert.equal(f.gate().state, "failed");
  f.handles[0]!.event({ late: true });
  assert.equal(f.gate().state, "data");
  f.driver.stop();
});

test("an error or a close with no data is failed; existing data wins over both", () => {
  const f = fakeFeed();
  f.handles[0]!.closed(new Error("boom"));
  assert.deepEqual(f.gate(), { state: "failed", error: "boom" });
  f.driver.stop();

  assert.deepEqual(feedGate({ status: "closed", error: null, stalled: false }, false), { state: "failed", error: "The connection closed" });
  assert.deepEqual(feedGate({ status: "error", error: new Error("x"), stalled: true }, true), { state: "data", error: null });
  assert.deepEqual(feedGate({ status: "connecting", error: null, stalled: true }, true), { state: "data", error: null });
});

test("a transport error shows only its reason, as msg() did before the gate (reviewer finding 1)", () => {
  const wrapped = new Error("Request failed: the board server did not answer requestType=apm.inbox code=500");
  assert.deepEqual(feedGate({ status: "error", error: wrapped, stalled: false }, false), { state: "failed", error: "the board server did not answer" });
  assert.deepEqual(feedGate({ status: "error", error: new Error(""), stalled: false }, false), { state: "failed", error: "The connection closed" });
});

test("a status with no panel says why in place of the Runs skeleton (reviewer finding 2)", () => {
  assert.equal(noPanelText(null), null, "no status yet: the feed gate decides");
  assert.equal(noPanelText({ repo: "o/r", panel: {} as never, error: null }), null, "a panel: the cells render");
  assert.equal(noPanelText({ repo: "o/r", panel: null, error: "Request failed: apm-flow exited 1 requestType=x" }), "apm-flow exited 1");
  assert.equal(noPanelText({ repo: "o/r", panel: null, error: null }), "This host has no checkout of o/r");
});

test("mergeGates: failed wins, then loading; its Retry retries every feed without data", () => {
  const calls: string[] = [];
  const g = (name: string, state: FeedGateState["state"], error: string | null = null): FeedGateState => ({ state, error, retry: () => calls.push(name) });
  assert.equal(mergeGates(), null);
  assert.equal(mergeGates(null, undefined), null);
  assert.equal(mergeGates(g("a", "data"), g("b", "data"))!.state, "data");
  assert.equal(mergeGates(g("a", "data"), g("b", "loading"))!.state, "loading");
  const m = mergeGates(g("a", "data"), g("b", "loading"), g("c", "failed", "down"))!;
  assert.deepEqual([m.state, m.error], ["failed", "down"]);
  m.retry();
  assert.deepEqual(calls, ["b", "c"]);
});

test("a switch accepts only events of the new repository", () => {
  const old = { repo: "a/one" };
  const next = { repo: "B/Two" };
  assert.equal(matchesRepo("b/two", old), false);
  assert.equal(matchesRepo("b/two", next), true);
  assert.equal(savedFeed("b/two", { value: old, savedAt: 1 }).keptAt, null);
  assert.equal(savedFeed("b/two", { value: next, savedAt: 1 }).keptAt, 1);
  assert.equal(savedFeed("b/two", null).keptAt, null);
});
