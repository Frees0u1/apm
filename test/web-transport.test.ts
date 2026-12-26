// The browser transport (web/transport.ts) against the routes of server/web-board.ts: RPC writes, subscriptions and the
// settings client. Fake fetch and fake EventSource: no test opens a real port (CONTRIBUTING.md "Tests").
import assert from "node:assert/strict";
import test from "node:test";
import { createInvoke, createSettingsClient, createSubscribe, type EventSourceFactory, type EventSourceLike, type FetchLike } from "../web/transport.ts";

type Call = { url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } };
const fakeFetch = (reply: (c: Call) => { status: number; body: string }) => {
  const calls: Call[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    const c = { url, init };
    calls.push(c);
    const r = reply(c);
    return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => r.body };
  };
  return { fetchFn, calls };
};

class FakeSource implements EventSourceLike {
  static all: FakeSource[] = [];
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  closed = false;
  url: string;
  constructor(url: string) { this.url = url; FakeSource.all.push(this); }
  close() { this.closed = true; }
  push(data: unknown) { this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) }); }
  fail() { this.onerror?.({}); }
}
const factory = FakeSource as unknown as EventSourceFactory;
const fresh = () => { FakeSource.all = []; return FakeSource.all; };

test("invoke POSTs the JSON input to /api/rpc/<name> and returns the reply, for a move and for an answer", async () => {
  const { fetchFn, calls } = fakeFetch((c) => ({ status: 200, body: JSON.stringify({ ok: true, url: c.url }) }));
  const invoke = createInvoke(fetchFn);
  const moved = await invoke("apm.board.move", { repo: "o/r", number: 7, to: "Working" });
  assert.deepEqual(moved, { ok: true, url: "/api/rpc/apm.board.move" });
  const answered = await invoke("apm.apm.answer", { id: "d-7", choice: "A" });
  assert.deepEqual(answered, { ok: true, url: "/api/rpc/apm.apm.answer" });
  assert.deepEqual(calls.map((c) => [c.init?.method, c.init?.headers?.["content-type"], c.init?.body]), [
    ["POST", "application/json", '{"repo":"o/r","number":7,"to":"Working"}'],
    ["POST", "application/json", '{"id":"d-7","choice":"A"}'],
  ]);
});

test("invoke sends {} with no input and returns undefined for an empty reply", async () => {
  const { fetchFn, calls } = fakeFetch(() => ({ status: 200, body: "" }));
  assert.equal(await createInvoke(fetchFn)("apm.x"), undefined);
  assert.equal(calls[0].init?.body, "{}");
});

test("invoke encodes the name and rejects with the text of a reply that is not 2xx", async () => {
  const { fetchFn, calls } = fakeFetch((c) => (c.url.includes("bad") ? { status: 400, body: "Bad input: repo is required" } : { status: 500, body: "" }));
  const invoke = createInvoke(fetchFn, "http://x");
  await assert.rejects(invoke("a/b bad", {}), { message: "Bad input: repo is required" });
  assert.equal(calls[0].url, "http://x/api/rpc/a%2Fb%20bad");
  await assert.rejects(invoke("down", {}), { message: "HTTP 500" });
});

test("subscribe opens /api/sub/<name>?input=<json> and sends each event to the handler without a reload", async () => {
  const sources = fresh();
  const events: unknown[] = [];
  const closes: unknown[] = [];
  const subscribe = createSubscribe(factory);
  // The three feeds of the board: inbox, engine status and webhook status.
  const names = ["apm.inbox.feed", "apm.engine.status", "apm.webhook.status"];
  const handles = names.map((n, i) => subscribe(n, { repo: "o/r", i }, { event: (e) => events.push([n, e]), closed: (e) => closes.push(e) }));
  assert.deepEqual(sources.map((s) => s.url), names.map((n, i) => `/api/sub/${n}?input=${encodeURIComponent(JSON.stringify({ repo: "o/r", i }))}`));
  sources.forEach((s, i) => { s.push({ n: i }); s.push({ n: i + 10 }); });
  await Promise.all(handles.map((h) => h.ready));
  assert.deepEqual(events, [
    [names[0], { n: 0 }], [names[0], { n: 10 }],
    [names[1], { n: 1 }], [names[1], { n: 11 }],
    [names[2], { n: 2 }], [names[2], { n: 12 }],
  ]);
  assert.deepEqual(closes, []);
});

test("ready resolves on the first event, not before", async () => {
  const sources = fresh();
  const h = createSubscribe(factory)("apm.x", {}, { event() {}, closed() {} });
  let resolved = false;
  void h.ready.then(() => { resolved = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(resolved, false);
  sources[0].push({ hello: 1 });
  await h.ready;
  assert.equal(resolved, true);
});

test("an error before the first event rejects ready and closes the observer; the stream is closed", async () => {
  const sources = fresh();
  const closes: (Error | undefined)[] = [];
  const h = createSubscribe(factory)("apm.x", {}, { event() { assert.fail("no event"); }, closed: (e) => closes.push(e) });
  sources[0].fail();
  await assert.rejects(h.ready, /stream closed/);
  assert.equal(closes.length, 1);
  assert.equal(sources[0].closed, true);
});

test("an { error } frame is an error: it rejects ready before the first event and closes after it", async () => {
  let sources = fresh();
  const before: (Error | undefined)[] = [];
  const a = createSubscribe(factory)("apm.x", {}, { event() { assert.fail("an error frame is no event"); }, closed: (e) => before.push(e) });
  sources[0].push({ error: "the handler failed" });
  await assert.rejects(a.ready, { message: "the handler failed" });
  assert.equal(before[0]?.message, "the handler failed");

  sources = fresh();
  const got: unknown[] = [];
  const after: (Error | undefined)[] = [];
  const b = createSubscribe(factory)("apm.x", {}, { event: (e) => got.push(e), closed: (e) => after.push(e) });
  sources[0].push({ n: 1 });
  await b.ready;
  sources[0].push({ error: "gone" });
  assert.deepEqual(got, [{ n: 1 }]);
  assert.equal(after[0]?.message, "gone");
  assert.equal(sources[0].closed, true);
});

test("an event that merely has an error key among others is an event", async () => {
  const sources = fresh();
  const got: unknown[] = [];
  createSubscribe(factory)("apm.x", {}, { event: (e) => got.push(e), closed() {} });
  sources[0].push({ error: "a field", n: 1 });
  assert.deepEqual(got, [{ error: "a field", n: 1 }]);
});

test("a frame that is not JSON ends the stream with an error", async () => {
  const sources = fresh();
  const closes: (Error | undefined)[] = [];
  const h = createSubscribe(factory)("apm.x", {}, { event() {}, closed: (e) => closes.push(e) });
  sources[0].push("not json");
  await assert.rejects(h.ready, /not JSON/);
  assert.equal(closes.length, 1);
});

test("the unsubscribe function closes the stream and later frames and errors reach nobody", async () => {
  const sources = fresh();
  const got: unknown[] = [];
  const closes: unknown[] = [];
  const h = createSubscribe(factory)("apm.x", {}, { event: (e) => got.push(e), closed: (e) => closes.push(e) });
  sources[0].push({ n: 1 });
  h();
  assert.equal(sources[0].closed, true);
  sources[0].push({ n: 2 });
  sources[0].fail();
  assert.deepEqual(got, [{ n: 1 }]);
  assert.deepEqual(closes, []);
  await h.release();
});

test("the settings client reads, and writes { revision, values }", async () => {
  const { fetchFn, calls } = fakeFetch((c) => (c.init?.method === "PUT"
    ? { status: 200, body: JSON.stringify({ status: "saved", revision: "r2", values: { a: 2 } }) }
    : { status: 200, body: JSON.stringify({ status: "ready", revision: "r1", values: { a: 1 } }) }));
  const settings = createSettingsClient(fetchFn, factory);
  assert.deepEqual(await settings.read("apm"), { status: "ready", revision: "r1", values: { a: 1 } });
  assert.deepEqual(await settings.write("apm", "r1", { a: 2 }), { status: "saved", revision: "r2", values: { a: 2 } });
  assert.equal(calls[0].url, "/api/settings/apm");
  assert.equal(calls[1].url, "/api/settings/apm");
  assert.equal(calls[1].init?.method, "PUT");
  assert.equal(calls[1].init?.body, '{"revision":"r1","values":{"a":2}}');
});

test("the settings client reports 409 as a conflict, 400 as invalid (JSON or text), and throws on other failures", async () => {
  let reply = { status: 409, body: JSON.stringify({ status: "conflict", error: "stale" }) };
  const { fetchFn } = fakeFetch(() => reply);
  const settings = createSettingsClient(fetchFn, factory);
  assert.deepEqual(await settings.write("apm", "r0", {}), { status: "conflict", error: "stale" });
  reply = { status: 400, body: JSON.stringify({ status: "invalid", error: "bad port" }) };
  assert.deepEqual(await settings.write("apm", "r1", {}), { status: "invalid", error: "bad port" });
  reply = { status: 400, body: "The web settings can only be changed in the plugin Settings" };
  assert.deepEqual(await settings.write("apm", "r1", {}), { status: "invalid", error: "The web settings can only be changed in the plugin Settings" });
  reply = { status: 500, body: "boom" };
  await assert.rejects(settings.write("apm", "r1", {}), { message: "boom" });
  reply = { status: 404, body: "Unknown settings" };
  await assert.rejects(settings.read("nope"), { message: "Unknown settings" });
});

test("the settings client follows /api/settings/<id>/stream and applies each state", async () => {
  const sources = fresh();
  const states: unknown[] = [];
  const closes: unknown[] = [];
  const { fetchFn } = fakeFetch(() => ({ status: 200, body: "{}" }));
  const off = createSettingsClient(fetchFn, factory).watch("apm-view", (s) => states.push(s), (e) => closes.push(e));
  assert.equal(sources[0].url, "/api/settings/apm-view/stream");
  sources[0].push({ status: "ready", revision: "r2", values: { repo: "o/r" } });
  sources[0].push({ status: "invalid", revision: "r3", error: "bad" });
  assert.deepEqual(states, [{ status: "ready", revision: "r2", values: { repo: "o/r" } }, { status: "invalid", revision: "r3", error: "bad" }]);
  sources[0].fail();
  assert.equal(closes.length, 1, "a lost stream is reported once");
  off();
});
