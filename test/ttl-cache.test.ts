import assert from "node:assert/strict";
import { test } from "node:test";
import { ttlCache } from "../server/ttl-cache.ts";

const clock = () => { let t = 1000; return { now: () => t, tick: (ms: number) => { t += ms; } }; };
const gate = <T>() => { let resolve!: (v: T) => void; let reject!: (e: Error) => void; const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };

test("ttl cache: one load per key; a second caller waits for it; a refresh joins a running load", async () => {
  const c = ttlCache<number>({ ttl: 100, max: 10 });
  const g = gate<number>();
  let loads = 0;
  const a = c("k", false, () => { loads++; return g.promise; });
  const b = c("k", true, () => { loads++; return Promise.resolve(2); });
  assert.equal(c.state("k"), "running");
  g.resolve(1);
  assert.deepEqual([await a, await b], [1, 1]);
  assert.equal(loads, 1);
  await c("k", true, () => { loads++; return Promise.resolve(3); });
  assert.equal(loads, 2, "a refresh skips a finished load");
});

test("ttl cache: age counts from the end of the load", async () => {
  const k = clock();
  const c = ttlCache<number>({ ttl: 100, max: 10, now: k.now });
  const g = gate<number>();
  const p = c("k", false, () => g.promise);
  k.tick(500);
  g.resolve(1);
  await p;
  assert.equal(c.state("k"), "fresh", "a slow load is not stale when it lands");
  k.tick(100);
  assert.equal(c.state("k"), "idle");
});

test("ttl cache: a failed load removes only its own entry", async () => {
  const c = ttlCache<number>({ ttl: 100, max: 10 });
  const g = gate<number>();
  const failing = c("k", false, () => g.promise);
  c.clear();
  const newer = c("k", false, () => Promise.resolve(2));
  g.reject(new Error("boom"));
  await assert.rejects(failing, /boom/);
  assert.equal(await newer, 2);
  assert.equal(c.state("k"), "fresh", "the newer entry stays");
  const lone = c("x", false, () => Promise.reject(new Error("no")));
  await assert.rejects(lone, /no/);
  assert.equal(c.state("x"), "idle", "a failure is not cached");
});

test("ttl cache: clear and delete cannot be undone by a load that settles later", async () => {
  const seen: [string, number][] = [];
  const c = ttlCache<number>({ ttl: 100, max: 10, onValue: (key, v) => { seen.push([key, v]); } });
  const g = gate<number>();
  const old = c("k", false, () => g.promise);
  c.clear();
  const fresh = c("k", false, () => Promise.resolve(2));
  g.resolve(1);
  await old;
  await fresh;
  assert.deepEqual(seen, [["k", 2]], "only the current entry reports its value");
  assert.equal(await c("k", false, () => Promise.resolve(9)), 2);
  const h = gate<number>();
  const gone = c("d", false, () => h.promise);
  c.delete("d");
  h.resolve(5);
  await gone;
  assert.equal(c.state("d"), "idle");
  assert.equal(c.size(), 1);
});

test("ttl cache: an expired entry leaves the map on the next insert, and the size cap removes the oldest", async () => {
  const k = clock();
  const c = ttlCache<number>({ ttl: 100, max: 3, now: k.now });
  await c("a", false, () => Promise.resolve(1));
  k.tick(100);
  await c("b", false, () => Promise.resolve(2));
  assert.equal(c.size(), 1, "a expired and went when b was inserted");
  await c("c", false, () => Promise.resolve(3));
  await c("d", false, () => Promise.resolve(4));
  await c("e", false, () => Promise.resolve(5));
  assert.equal(c.size(), 3);
  assert.equal(c.state("b"), "idle", "b, the oldest, was removed");
  assert.equal(c.state("c"), "fresh");
});

test("ttl cache: the size cap removes a finished entry before a load that is still running", async () => {
  const seen: string[] = [];
  const c = ttlCache<number>({ ttl: 1000, max: 2, onValue: (key) => { seen.push(key); } });
  const g = gate<number>();
  const slow = c("slow", false, () => g.promise);
  await c("b", false, () => Promise.resolve(1));
  await c("c", false, () => Promise.resolve(2));
  assert.equal(c.state("slow"), "running", "the running load keeps its place");
  assert.equal(c.state("b"), "idle", "the oldest finished entry went");
  assert.equal(c("slow", false, () => Promise.resolve(99)), slow, "a second caller joins it");
  g.resolve(7);
  await slow;
  assert.ok(seen.includes("slow"), "its value is reported");
});

test("ttl cache: the sweep keeps a load that is still running", async () => {
  const k = clock();
  const c = ttlCache<number>({ ttl: 100, max: 10, now: k.now });
  const g = gate<number>();
  const slow = c("slow", false, () => g.promise);
  k.tick(1000);
  await c("other", false, () => Promise.resolve(1));
  assert.equal(c.state("slow"), "running");
  g.resolve(7);
  assert.equal(await slow, 7);
});

test("ttl cache: peek and set, with a TTL that depends on the value", () => {
  const k = clock();
  const c = ttlCache<string | null>({ ttl: (v) => (v === null ? 10 : 100), max: 10, now: k.now });
  assert.equal(c.peek("a"), undefined);
  c.set("a", "title");
  c.set("b", null);
  assert.equal(c.peek("a"), "title");
  assert.equal(c.peek("b"), null);
  k.tick(10);
  assert.equal(c.peek("b"), undefined, "the unreadable one expired");
  assert.equal(c.peek("a"), "title");
  k.tick(90);
  assert.equal(c.peek("a"), undefined);
});
