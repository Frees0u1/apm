// The refresh indicator follows the user's own pull or press, never a background refetch (client/refresh.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { createUserRefresh, refreshApm, refreshDocs } from "../client/refresh.ts";

// A fake query client: records each invalidated key.
const fakeClient = () => {
  const keys: unknown[][] = [];
  return { keys, qc: { invalidateQueries: (f: { queryKey: readonly unknown[] }) => { keys.push([...f.queryKey]); return Promise.resolve(); } } };
};

test("a Docs pull invalidates the docs key, a phone APM pull the toolbar key and the webhook status", async () => {
  const d = fakeClient();
  await refreshDocs(d.qc);
  assert.deepEqual(d.keys, [["apm", "docs"]]);
  const a = fakeClient();
  await refreshApm(a.qc);
  assert.deepEqual(a.keys, [["apm", "config"], ["apm", "webhook-status"]]);
});

const tick = () => new Promise((ok) => setImmediate(ok));

test("a pull shows the indicator until its refresh settles", async () => {
  const seen: boolean[] = [];
  let finish: () => void = () => {};
  const r = createUserRefresh(() => new Promise<void>((ok) => { finish = ok; }), (a) => seen.push(a));
  assert.equal(r.active, false);
  assert.deepEqual(seen, []); // a background refetch never calls start: nothing shows
  r.start();
  assert.deepEqual(seen, [true]);
  finish();
  await tick();
  assert.deepEqual(seen, [true, false]);
  assert.equal(r.active, false);
});

test("a failing refresh still clears the indicator, sync throw included", async () => {
  const seen: boolean[] = [];
  createUserRefresh(() => Promise.reject(new Error("offline")), (a) => seen.push(a)).start();
  await tick();
  assert.deepEqual(seen, [true, false]);
  const sync: boolean[] = [];
  createUserRefresh(() => { throw new Error("boom"); }, (a) => sync.push(a)).start();
  assert.deepEqual(sync, [true, false]);
});

test("overlapping pulls keep the indicator until the last one settles", async () => {
  const seen: boolean[] = [];
  const done: Array<() => void> = [];
  const r = createUserRefresh(() => new Promise<void>((ok) => { done.push(ok); }), (a) => seen.push(a));
  r.start();
  r.start();
  done[0]();
  await tick();
  assert.equal(r.active, true);
  done[1]();
  await tick();
  assert.deepEqual(seen, [true, true, false]);
});

test("nothing is reported after dispose (unmount)", async () => {
  const seen: boolean[] = [];
  let finish: () => void = () => {};
  const r = createUserRefresh(() => new Promise<void>((ok) => { finish = ok; }), (a) => seen.push(a));
  r.start();
  r.dispose();
  finish();
  await tick();
  assert.deepEqual(seen, [true]);
});
