// The client-side merge of webhook bursts into one board refresh (createScopeMerger in shared/contracts.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { createScopeMerger, type MergerTimers } from "../shared/contracts.ts";

function fakeTimers() {
  let time = 0;
  let next = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers: MergerTimers = {
    set: (fn, ms) => { const id = next++; pending.set(id, { at: time + ms, fn }); return id; },
    clear: (h) => { pending.delete(h as number); },
    now: () => time,
  };
  const advance = (ms: number) => {
    const end = time + ms;
    for (;;) {
      const due = [...pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      pending.delete(due[0]);
      time = due[1].at;
      due[1].fn();
    }
    time = end;
  };
  return { timers, advance, count: () => pending.size };
}

test("a single event flushes once after the quiet window", () => {
  const t = fakeTimers();
  const flushed: unknown[] = [];
  const m = createScopeMerger((s) => flushed.push(s), { timers: t.timers });
  m.push({ issues: false, prs: true });
  t.advance(999);
  assert.equal(flushed.length, 0);
  t.advance(1);
  assert.deepEqual(flushed, [{ issues: false, prs: true }]);
});

test("a burst is one flush and mixed scopes are OR-ed", () => {
  const t = fakeTimers();
  const flushed: unknown[] = [];
  const m = createScopeMerger((s) => flushed.push(s), { timers: t.timers });
  m.push({ issues: false, prs: true });
  t.advance(400);
  m.push({ issues: true, prs: true });
  t.advance(400);
  m.push({ issues: false, prs: true });
  t.advance(1000);
  assert.deepEqual(flushed, [{ issues: true, prs: true }]);
});

test("a steady stream still flushes within maxMs of the first event", () => {
  const t = fakeTimers();
  const flushed: number[] = [];
  const m = createScopeMerger(() => flushed.push(t.timers.now()), { timers: t.timers });
  for (let i = 0; i < 4; i++) { m.push({ issues: true, prs: true }); t.advance(500); }
  assert.deepEqual(flushed, [2000]);
});

test("an event after a flush starts a new window; nothing is lost", () => {
  const t = fakeTimers();
  const flushed: unknown[] = [];
  const m = createScopeMerger((s) => flushed.push(s), { timers: t.timers });
  m.push({ issues: true, prs: false });
  t.advance(1000);
  m.push({ issues: false, prs: true });
  t.advance(1000);
  assert.deepEqual(flushed, [{ issues: true, prs: false }, { issues: false, prs: true }]);
});

test("cancel drops the pending flush and its timer", () => {
  const t = fakeTimers();
  const flushed: unknown[] = [];
  const m = createScopeMerger((s) => flushed.push(s), { timers: t.timers });
  m.push({ issues: true, prs: true });
  m.cancel();
  assert.equal(t.count(), 0);
  t.advance(5000);
  assert.deepEqual(flushed, []);
});
