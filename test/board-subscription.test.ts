import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  BACKOFF_BASE_MS,
  BACKOFF_CAP_MS,
  createBoardSubscriptionDriver,
  feedWatch,
  initialFeedWatch,
  LIVENESS_MS,
  STALL_MS,
  type DriverClock,
  type DriverObserver,
} from "../client/feed-watch.ts";
import { HEARTBEAT_MS, heartbeatEvent, isHeartbeat, withHeartbeat } from "../shared/heartbeat.ts";

function createFakeClock(start = 1_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let maxPending = 0;

  const clock: DriverClock = {
    now: () => now,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      if (timers.size > maxPending) maxPending = timers.size;
      return id;
    },
    clearTimer(handle) {
      timers.delete(handle as number);
    },
  };

  const advance = (ms: number) => {
    const target = now + ms;
    for (;;) {
      let next: { id: number; at: number; fn: () => void } | null = null;
      for (const [id, entry] of timers) {
        if (entry.at <= target && (!next || entry.at < next.at || (entry.at === next.at && id < next.id))) {
          next = { id, at: entry.at, fn: entry.fn };
        }
      }
      if (!next) break;
      now = next.at;
      timers.delete(next.id);
      next.fn();
    }
    now = target;
  };

  return {
    clock,
    advance,
    pendingCount: () => timers.size,
    maxPending: () => maxPending,
  };
}

function createFakeTransport() {
  const handles: { attempt: number; observer: DriverObserver; closed: boolean }[] = [];
  let openCount = 0;
  let maxOpen = 0;

  const subscribe = (attempt: number, observer: DriverObserver) => {
    const entry = { attempt, observer, closed: false };
    handles.push(entry);
    openCount++;
    if (openCount > maxOpen) maxOpen = openCount;
    return () => {
      if (entry.closed) return;
      entry.closed = true;
      openCount--;
    };
  };

  return {
    subscribe,
    handles,
    current: () => handles[handles.length - 1],
    openCount: () => openCount,
    maxOpen: () => maxOpen,
  };
}

test("heartbeat helpers identify heartbeats and withHeartbeat accepts both payload and heartbeat", () => {
  const hb = heartbeatEvent();
  assert.equal(isHeartbeat(hb), true);
  assert.equal(isHeartbeat({ repo: "a/b" }), false);
  assert.equal(isHeartbeat(null), false);
  assert.equal(isHeartbeat(undefined), false);

  const schema = withHeartbeat(z.object({ count: z.number() }));
  assert.deepEqual(schema.parse({ count: 3 }), { count: 3 });
  assert.deepEqual(schema.parse(hb), hb);
  assert.throws(() => schema.parse({ wrong: true }));
});

test("an onEvent that returns resubscribe opens the next attempt after the backoff, and that attempt's first event is delivered (#2145, #2256)", () => {
  const fc = createFakeClock();
  const transport = createFakeTransport();
  const received: unknown[] = [];
  const driver = createBoardSubscriptionDriver({
    subscribe: transport.subscribe,
    onEvent: (e) => { received.push(e); return (e as { bad?: boolean }).bad ? "resubscribe" : undefined; },
    clock: fc.clock,
  });
  transport.current().observer.opened();
  transport.current().observer.event({ n: 1 });
  assert.equal(transport.handles.length, 1);
  transport.current().observer.event({ bad: true });
  assert.equal(transport.handles.length, 1, "the new subscription waits for the backoff");
  fc.advance(BACKOFF_BASE_MS - 1);
  assert.equal(transport.handles.length, 1);
  fc.advance(1);
  assert.equal(transport.handles.length, 2);
  assert.equal(transport.handles[0].closed, true);
  transport.current().observer.opened();
  transport.current().observer.event({ n: 2 });
  assert.deepEqual(received, [{ n: 1 }, { bad: true }, { n: 2 }]);
  assert.equal(driver.getState().status, "live");
});

test("a delta that does not fit backs off like a dropped feed: full events do not reset it, an applied delta does, retry stays immediate (#2256)", () => {
  const fc = createFakeClock();
  const transport = createFakeTransport();
  const driver = createBoardSubscriptionDriver({
    subscribe: transport.subscribe,
    onEvent: (e) => ((e as { kind?: string }).kind === "bad" ? "resubscribe" : (e as { kind?: string }).kind === "delta" ? "delta" : undefined),
    clock: fc.clock,
  });
  const live = () => { transport.current().observer.opened(); transport.current().observer.event({ kind: "full" }); };
  live();
  const waits = [1_000, 2_000, 4_000, 8_000, 16_000, BACKOFF_CAP_MS, BACKOFF_CAP_MS];
  for (const [i, wait] of waits.entries()) {
    const before = transport.handles.length;
    transport.current().observer.event({ kind: "bad" });
    // A resync while the wait runs, a heartbeat and a full event of the open subscription change nothing.
    transport.current().observer.event({ kind: "bad" });
    transport.current().observer.event(heartbeatEvent());
    transport.current().observer.event({ kind: "full" });
    fc.advance(wait - 1);
    assert.equal(transport.handles.length, before, `step ${i} still waits at ${wait - 1} ms`);
    fc.advance(1);
    assert.equal(transport.handles.length, before + 1, `step ${i} subscribes after ${wait} ms`);
    live();
  }
  transport.current().observer.event({ kind: "delta" });
  const before = transport.handles.length;
  transport.current().observer.event({ kind: "bad" });
  fc.advance(BACKOFF_BASE_MS - 1);
  assert.equal(transport.handles.length, before);
  fc.advance(1);
  assert.equal(transport.handles.length, before + 1, "an applied delta starts the backoff from its base");
  live();
  transport.current().observer.event({ kind: "bad" });
  driver.retry();
  assert.equal(transport.handles.length, before + 2, "a manual retry opens at once");
  fc.advance(LIVENESS_MS - 1);
  assert.equal(transport.handles.length, before + 2, "and the wait of the resync is gone");
  driver.stop();
});

test("close without error resubscribes with backoff and delivers again without reload", () => {
  const fc = createFakeClock();
  const transport = createFakeTransport();
  const received: unknown[] = [];

  const driver = createBoardSubscriptionDriver({
    subscribe: transport.subscribe,
    onEvent: (e) => received.push(e),
    clock: fc.clock,
  });

  assert.equal(transport.handles.length, 1);
  transport.current().observer.opened();
  transport.current().observer.event({ n: 1 });
  assert.deepEqual(received, [{ n: 1 }]);
  assert.equal(driver.getState().status, "live");

  // Clean close triggers 1 s backoff.
  transport.current().observer.closed();
  assert.equal(driver.getState().status, "closed");
  assert.equal(driver.getState().error, null);

  fc.advance(BACKOFF_BASE_MS - 1);
  assert.equal(transport.handles.length, 1);

  fc.advance(1);
  assert.equal(transport.handles.length, 2);
  assert.equal(transport.handles[0].closed, true);
  assert.equal(transport.openCount(), 1);
  assert.equal(driver.getState().status, "closed");

  transport.current().observer.opened();
  transport.current().observer.event({ n: 2 });
  assert.deepEqual(received, [{ n: 1 }, { n: 2 }]);
  assert.equal(driver.getState().status, "live");
  assert.equal(transport.maxOpen(), 1);
  assert.equal(fc.maxPending(), 1);

  driver.stop();
  assert.equal(transport.openCount(), 0);
  assert.equal(fc.pendingCount(), 0);
});

test("error resubscribes with exponential backoff up to 30 s cap and resets on a real event", () => {
  const fc = createFakeClock();
  const transport = createFakeTransport();
  const received: unknown[] = [];

  const driver = createBoardSubscriptionDriver({
    subscribe: transport.subscribe,
    onEvent: (e) => received.push(e),
    clock: fc.clock,
  });

  const expectedDelays = [1_000, 2_000, 4_000, 8_000, 16_000, BACKOFF_CAP_MS, BACKOFF_CAP_MS];
  for (let i = 0; i < expectedDelays.length; i++) {
    const err = new Error(`boom-${i}`);
    transport.current().observer.closed(err);
    assert.equal(driver.getState().status, "error");
    assert.equal(driver.getState().error, err);

    const before = transport.handles.length;
    fc.advance(expectedDelays[i] - 1);
    assert.equal(transport.handles.length, before, `step ${i} waits full ${expectedDelays[i]} ms`);
    fc.advance(1);
    assert.equal(transport.handles.length, before + 1, `step ${i} resubscribes at ${expectedDelays[i]} ms`);
    assert.equal(transport.openCount(), 1);
  }

  // Heartbeat alone does not reset backoff.
  transport.current().observer.event(heartbeatEvent());
  assert.deepEqual(received, []);
  transport.current().observer.closed(new Error("after-hb"));
  const beforeHb = transport.handles.length;
  fc.advance(BACKOFF_CAP_MS - 1);
  assert.equal(transport.handles.length, beforeHb);
  fc.advance(1);
  assert.equal(transport.handles.length, beforeHb + 1);

  // A real event resets backoff back to 1 s.
  transport.current().observer.opened();
  transport.current().observer.event({ ok: true });
  assert.deepEqual(received, [{ ok: true }]);
  transport.current().observer.closed(new Error("after-real"));
  const beforeReset = transport.handles.length;
  fc.advance(BACKOFF_BASE_MS);
  assert.equal(transport.handles.length, beforeReset + 1);

  assert.equal(transport.maxOpen(), 1);
  assert.equal(fc.maxPending(), 1);
  driver.stop();
});

test("lost heartbeat resubscribes after 2 x HEARTBEAT_MS with no error; quiet feed without heartbeat is never dead", () => {
  const fc = createFakeClock();
  const transport = createFakeTransport();
  const received: unknown[] = [];

  const driver = createBoardSubscriptionDriver({
    subscribe: transport.subscribe,
    onEvent: (e) => received.push(e),
    clock: fc.clock,
  });

  transport.current().observer.opened();
  // Quiet feed before any heartbeat: stays live and never resubscribes even after 10 x HEARTBEAT_MS.
  fc.advance(STALL_MS);
  assert.equal(driver.getState().stalled, true);
  fc.advance(10 * HEARTBEAT_MS);
  assert.equal(transport.handles.length, 1);
  assert.equal(driver.getState().status, "live");
  assert.equal(driver.getState().error, null);

  // First real event clears stalled, still no heartbeat seen so liveness is not armed.
  transport.current().observer.event({ v: 1 });
  assert.equal(driver.getState().stalled, false);
  fc.advance(5 * HEARTBEAT_MS);
  assert.equal(transport.handles.length, 1);

  // First heartbeat arms the 2 x HEARTBEAT_MS liveness timeout and is dropped before onEvent.
  transport.current().observer.event(heartbeatEvent());
  assert.deepEqual(received, [{ v: 1 }]);

  // Another event before timeout refreshes liveness.
  fc.advance(LIVENESS_MS - 1_000);
  assert.equal(transport.handles.length, 1);
  transport.current().observer.event({ v: 2 });
  assert.deepEqual(received, [{ v: 1 }, { v: 2 }]);

  // Silence for full 2 x HEARTBEAT_MS resubscribes without setting an error.
  fc.advance(LIVENESS_MS - 1);
  assert.equal(transport.handles.length, 1);
  fc.advance(1);
  assert.equal(transport.handles.length, 2);
  assert.equal(transport.handles[0].closed, true);
  assert.equal(transport.openCount(), 1);
  assert.equal(driver.getState().status, "connecting");
  assert.equal(driver.getState().error, null);

  transport.current().observer.opened();
  transport.current().observer.event({ v: 3 });
  assert.deepEqual(received, [{ v: 1 }, { v: 2 }, { v: 3 }]);
  assert.equal(transport.maxOpen(), 1);
  assert.equal(fc.maxPending(), 1);
  driver.stop();
});

test("host online and retry subscribe again at once and keep only one open handle", () => {
  const fc = createFakeClock();
  const transport = createFakeTransport();
  const received: unknown[] = [];

  const driver = createBoardSubscriptionDriver({
    subscribe: transport.subscribe,
    onEvent: (e) => received.push(e),
    clock: fc.clock,
  });

  // Fail a few times so backoff is long, then host comes back online -> subscribes at once.
  transport.current().observer.closed(new Error("offline-1"));
  fc.advance(1_000);
  transport.current().observer.closed(new Error("offline-2"));
  assert.equal(transport.handles.length, 2);

  driver.hostOnline();
  assert.equal(transport.handles.length, 3);
  assert.equal(transport.openCount(), 1);
  assert.equal(driver.getState().status, "connecting");
  assert.equal(driver.getState().error, null);

  // Stall after STALL_MS with no real event, then retry() clears stalled and opens a fresh handle at once.
  fc.advance(STALL_MS);
  assert.equal(driver.getState().stalled, true);

  driver.retry();
  assert.equal(transport.handles.length, 4);
  assert.equal(transport.openCount(), 1);
  assert.equal(driver.getState().stalled, false);
  assert.equal(driver.getState().status, "connecting");

  transport.current().observer.opened();
  transport.current().observer.event({ recovered: true });
  assert.deepEqual(received, [{ recovered: true }]);
  assert.equal(transport.maxOpen(), 1);
  assert.equal(fc.maxPending(), 1);

  driver.stop();
  assert.equal(transport.openCount(), 0);
  assert.equal(fc.pendingCount(), 0);
});

test("stall still fires when heartbeats arrive before any real event, with at most one timer", () => {
  const init = initialFeedWatch(0);
  assert.equal(init.state.stalled, false);
  assert.equal(init.state.timerAt, STALL_MS);

  // Heartbeat arrives at 5 s: liveness is at 35 s, stall is at 15 s -> single timer stays at 15 s.
  const afterHb = feedWatch(init.state, { type: "heartbeat" }, 5_000);
  assert.equal(afterHb.state.seenHeartbeat, true);
  assert.equal(afterHb.state.stalled, false);
  assert.equal(afterHb.state.timerAt, STALL_MS);
  assert.deepEqual(afterHb.actions, []);

  // At 15 s, timer fires -> stalled becomes true and single timer moves to liveness (35 s).
  const atStall = feedWatch(afterHb.state, { type: "timer" }, STALL_MS);
  assert.equal(atStall.state.stalled, true);
  assert.equal(atStall.state.attempt, 0);
  assert.equal(atStall.state.timerAt, 5_000 + LIVENESS_MS);
  assert.deepEqual(atStall.actions, [{ type: "set-timer", ms: 5_000 + LIVENESS_MS - STALL_MS }]);
});

test("timer firing 1 ms early during backoff re-arms the remaining deadline instead of wedging", () => {
  const init = initialFeedWatch(1_000);
  const opened = feedWatch(init.state, { type: "opened" }, 1_000);
  const delivered = feedWatch(opened.state, { type: "event" }, 1_000);
  const closed = feedWatch(delivered.state, { type: "closed" }, 1_000);
  assert.equal(closed.state.backoffAt, 2_000);
  assert.equal(closed.state.timerAt, 2_000);

  // Timer fires 1 ms early (clock stepped back or early setTimeout).
  const early = feedWatch(closed.state, { type: "timer" }, 1_999);
  assert.equal(early.state.attempt, 0);
  assert.equal(early.state.timerAt, 2_000);
  assert.deepEqual(early.actions, [{ type: "set-timer", ms: 1 }]);

  // When the re-armed timer fires at the deadline, resubscribe proceeds.
  const due = feedWatch(early.state, { type: "timer" }, 2_000);
  assert.equal(due.state.attempt, 1);
  assert.deepEqual(due.actions, [{ type: "subscribe", attempt: 1 }]);
});

test("error status and error object stay set across backoff retries until the feed opens again", () => {
  const fc = createFakeClock();
  const transport = createFakeTransport();
  const seenStatuses: string[] = [];
  const err = new Error("schema mismatch");

  const driver = createBoardSubscriptionDriver({
    subscribe: transport.subscribe,
    onEvent: () => {},
    onState: (s) => seenStatuses.push(s.status),
    clock: fc.clock,
  });

  transport.current().observer.closed(err);
  assert.equal(driver.getState().status, "error");
  assert.equal(driver.getState().error, err);

  // Backoff retry opens attempt 1 without blinking status back to connecting or clearing error.
  seenStatuses.length = 0;
  fc.advance(BACKOFF_BASE_MS);
  assert.equal(transport.handles.length, 2);
  assert.equal(driver.getState().status, "error");
  assert.equal(driver.getState().error, err);
  assert.deepEqual(seenStatuses, ["error"]);

  // Once the retried subscription opens, status becomes live and error clears.
  transport.current().observer.opened();
  assert.equal(driver.getState().status, "live");
  assert.equal(driver.getState().error, null);
  driver.stop();
});

test("notification-only feed clears stalled on open and never stalls while live and quiet", () => {
  const fc = createFakeClock();
  const transport = createFakeTransport();

  const driver = createBoardSubscriptionDriver({
    subscribe: transport.subscribe,
    onEvent: () => {},
    clock: fc.clock,
    notifyOnly: true,
  });

  transport.current().observer.opened();
  fc.advance(10 * STALL_MS);
  assert.equal(driver.getState().status, "live");
  assert.equal(driver.getState().stalled, false);
  assert.equal(transport.handles.length, 1);

  // If retry() hangs before opening, stall still fires after STALL_MS and clears once it opens.
  driver.retry();
  assert.equal(transport.handles.length, 2);
  fc.advance(STALL_MS);
  assert.equal(driver.getState().stalled, true);

  transport.current().observer.opened();
  assert.equal(driver.getState().stalled, false);
  assert.equal(driver.getState().status, "live");
  driver.stop();
});
