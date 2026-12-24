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
  assert.equal(driver.getState().status, "connecting");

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
