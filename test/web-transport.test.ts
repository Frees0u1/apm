// The browser transport (web/transport.ts) against the routes of server/web-board.ts: RPC writes, the multiplexed
// subscription stream and the settings client. Fake fetch and fake EventSource: no test opens a real port
// (CONTRIBUTING.md "Tests").
import assert from "node:assert/strict";
import test from "node:test";
import { createInvoke, createMux, createSettingsClient, createSettingsModel, type EventSourceFactory, type EventSourceLike, type FetchLike, type SettingsRead, type SettingsWrite } from "../web/transport.ts";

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
const tick = () => new Promise((r) => setImmediate(r));
const ok = () => ({ status: 200, body: '{"ok":true}' });
const posted = (calls: Call[]) => calls.filter((c) => c.init?.method === "POST").map((c) => [c.url, JSON.parse(c.init?.body ?? "null")]);

// A mux with a fake fetch that accepts every command; the stream opens and names its session.
function setup(reply: (c: Call) => { status: number; body: string } = ok) {
  const sources = fresh();
  const { fetchFn, calls } = fakeFetch(reply);
  const mux = createMux(factory, fetchFn);
  const open = () => { sources[sources.length - 1].push({ session: "sess" }); };
  return { sources, calls, mux, open };
}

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

test("every subscription shares one stream: it opens on the first subscription, and each add is posted once the session is named", async () => {
  const { sources, calls, mux, open } = setup();
  const events: unknown[] = [];
  // The three feeds of the board: inbox, engine status and webhook status, plus a fourth with the same name and input.
  const names = ["apm.inbox", "apm.engine.status", "apm.webhook.status", "apm.engine.status"];
  names.forEach((n, i) => mux.subscribe(n, { repo: "o/r" }, { event: (e) => events.push([i, e]), closed() {} }));
  assert.equal(sources.length, 1, "one connection for all of them");
  assert.equal(sources[0].url, "/api/stream");
  assert.deepEqual(calls, [], "nothing is posted before the session is known");
  open();
  await tick();
  assert.deepEqual(posted(calls), names.map((n, i) => ["/api/stream/sess", { add: { id: `s${i + 1}`, name: n, input: { repo: "o/r" } } }]));
  sources[0].push({ id: "s2", event: { n: 1 } });
  sources[0].push({ id: "s1", event: { n: 2 } });
  sources[0].push({ id: "s2", event: { n: 3 } });
  assert.deepEqual(events, [[1, { n: 1 }], [0, { n: 2 }], [1, { n: 3 }]], "each frame goes to its own subscription, without a reload");
  const later = mux.subscribe("apm.runs", {}, { event() {}, closed() {} });
  await tick();
  assert.equal(sources.length, 1);
  assert.deepEqual(posted(calls).at(-1), ["/api/stream/sess", { add: { id: "s5", name: "apm.runs", input: {} } }]);
  later();
});

test("ready resolves on the first event of its own subscription, not before", async () => {
  const { sources, mux, open } = setup();
  const a = mux.subscribe("apm.a", {}, { event() {}, closed() {} });
  const b = mux.subscribe("apm.b", {}, { event() {}, closed() {} });
  let ra = false, rb = false;
  void a.ready.then(() => { ra = true; });
  void b.ready.then(() => { rb = true; });
  open();
  await tick();
  assert.deepEqual([ra, rb], [false, false]);
  sources[0].push({ id: "s2", event: { hello: 1 } });
  await b.ready;
  await tick();
  assert.deepEqual([ra, rb], [false, true]);
});

test("an { id, error } frame rejects ready before the first event and goes to closed after it, for that subscription only", async () => {
  const { sources, mux, open } = setup();
  const before: (Error | undefined)[] = [];
  const a = mux.subscribe("apm.a", {}, { event() { assert.fail("an error frame is no event"); }, closed: (e) => before.push(e) });
  const got: unknown[] = [];
  const after: (Error | undefined)[] = [];
  const b = mux.subscribe("apm.b", {}, { event: (e) => got.push(e), closed: (e) => after.push(e) });
  const other: unknown[] = [];
  mux.subscribe("apm.c", {}, { event: (e) => other.push(e), closed() { assert.fail("the other subscription stays"); } });
  open();
  sources[0].push({ id: "s1", error: "the handler failed" });
  await assert.rejects(a.ready, { message: "the handler failed" });
  assert.equal(before[0]?.message, "the handler failed");
  sources[0].push({ id: "s2", event: { n: 1 } });
  await b.ready;
  sources[0].push({ id: "s2", error: "gone" });
  assert.deepEqual(got, [{ n: 1 }]);
  assert.equal(after[0]?.message, "gone");
  sources[0].push({ id: "s3", event: { n: 9 } });
  assert.deepEqual(other, [{ n: 9 }]);
  assert.equal(sources[0].closed, false, "the stream stays for the others");
});

test("an event whose data has an error key is an event; only a frame with an error key beside the id fails", async () => {
  const { sources, mux, open } = setup();
  const got: unknown[] = [];
  mux.subscribe("apm.x", {}, { event: (e) => got.push(e), closed() { assert.fail("not closed"); } });
  open();
  sources[0].push({ id: "s1", event: { error: "a field", n: 1 } });
  assert.deepEqual(got, [{ error: "a field", n: 1 }]);
});

test("a { id, closed } frame ends that subscription without an error; ready resolves when it ended with no event", async () => {
  const { sources, mux, open } = setup();
  const closes: unknown[] = [];
  const h = mux.subscribe("apm.x", {}, { event() {}, closed: (e) => closes.push(e) });
  open();
  sources[0].push({ id: "s1", closed: true });
  await h.ready;
  assert.deepEqual(closes, [undefined]);
});

test("a failed add (the server refuses it) ends that subscription with the server text", async () => {
  const { mux, open } = setup((c) => (JSON.parse(c.init?.body ?? "{}").add?.name === "apm.nope" ? { status: 404, body: "Unknown subscription" } : ok()));
  const closes: (Error | undefined)[] = [];
  const bad = mux.subscribe("apm.nope", {}, { event() {}, closed: (e) => closes.push(e) });
  const good = mux.subscribe("apm.good", {}, { event() {}, closed() { assert.fail("the good one stays"); } });
  open();
  await assert.rejects(bad.ready, { message: "Unknown subscription" });
  assert.equal(closes[0]?.message, "Unknown subscription");
  void good;
});

test("an add whose answer cannot be read ends that subscription with the error, and rejects ready", async () => {
  const sources = fresh();
  const fetchFn: FetchLike = async () => ({ ok: false, status: 502, text: async () => { throw new Error("connection reset"); } });
  const mux = createMux(factory, fetchFn);
  const closes: (Error | undefined)[] = [];
  const h = mux.subscribe("apm.a", {}, { event() {}, closed: (e) => closes.push(e) });
  sources[0].push({ session: "sess" });
  await assert.rejects(h.ready, { message: "connection reset" });
  assert.equal(closes[0]?.message, "connection reset");
});

test("a lost stream ends every subscription with an error, rejects ready of those without an event, and the next subscription opens a new stream", async () => {
  const { sources, mux, open } = setup();
  const closes: (Error | undefined)[] = [];
  const a = mux.subscribe("apm.a", {}, { event() {}, closed: (e) => closes.push(e) });
  const b = mux.subscribe("apm.b", {}, { event() {}, closed: (e) => closes.push(e) });
  open();
  sources[0].push({ id: "s2", event: 1 });
  await b.ready;
  sources[0].fail();
  await assert.rejects(a.ready, /stream closed/);
  assert.equal(closes.length, 2);
  assert.equal(sources[0].closed, true);
  mux.subscribe("apm.c", {}, { event() {}, closed() {} });
  assert.equal(sources.length, 2, "a new stream, not the reconnect of EventSource");
});

test("a frame that is not JSON ends the stream and its subscriptions with an error", async () => {
  const { sources, mux, open } = setup();
  const closes: (Error | undefined)[] = [];
  const h = mux.subscribe("apm.x", {}, { event() {}, closed: (e) => closes.push(e) });
  open();
  sources[0].push("not json");
  await assert.rejects(h.ready, /not JSON/);
  assert.equal(closes.length, 1);
  assert.equal(sources[0].closed, true);
});

test("the unsubscribe function posts a remove, later frames reach nobody, and the last one closes the stream", async () => {
  const { sources, calls, mux, open } = setup();
  const got: unknown[] = [];
  const closes: unknown[] = [];
  const a = mux.subscribe("apm.a", {}, { event: (e) => got.push(e), closed: (e) => closes.push(e) });
  const b = mux.subscribe("apm.b", {}, { event() {}, closed() {} });
  open();
  sources[0].push({ id: "s1", event: { n: 1 } });
  await tick();
  a();
  await tick();
  assert.deepEqual(posted(calls).at(-1), ["/api/stream/sess", { remove: "s1" }]);
  sources[0].push({ id: "s1", event: { n: 2 } });
  assert.deepEqual(got, [{ n: 1 }]);
  assert.deepEqual(closes, []);
  await tick();
  assert.equal(sources[0].closed, false, "one subscription is left");
  await b.release();
  await tick();
  assert.equal(sources[0].closed, true);
});

test("a subscription replaced in the same turn (its input changed) keeps the stream", async () => {
  const { sources, mux, open } = setup();
  const first = mux.subscribe("apm.a", { n: 1 }, { event() {}, closed() {} });
  open();
  first();
  mux.subscribe("apm.a", { n: 2 }, { event() {}, closed() {} });
  await tick();
  assert.equal(sources.length, 1);
  assert.equal(sources[0].closed, false);
});

test("a remove is sent only after the add of the same subscription was answered, so it cannot overtake it", async () => {
  const sources = fresh();
  const order: string[] = [];
  let release!: () => void;
  const slow = new Promise<void>((r) => { release = r; });
  const fetchFn: FetchLike = async (_url, init) => {
    const body = JSON.parse(init?.body ?? "{}");
    order.push(`start ${body.add ? "add" : "remove"}`);
    if (body.add) await slow;
    order.push(`end ${body.add ? "add" : "remove"}`);
    return { ok: true, status: 200, text: async () => "{}" };
  };
  const mux = createMux(factory, fetchFn);
  const h = mux.subscribe("apm.a", {}, { event() {}, closed() {} });
  sources[0].push({ session: "sess" });
  await tick();
  h();
  await tick();
  assert.deepEqual(order, ["start add"], "the remove waits");
  release();
  await tick();
  await tick();
  assert.deepEqual(order, ["start add", "end add", "start remove", "end remove"]);
});

test("the settings client reads, and writes { revision, values }", async () => {
  const { fetchFn, calls } = fakeFetch((c) => (c.init?.method === "PUT"
    ? { status: 200, body: JSON.stringify({ status: "saved", revision: "r2", values: { a: 2 } }) }
    : { status: 200, body: JSON.stringify({ status: "ready", revision: "r1", values: { a: 1 } }) }));
  const settings = createSettingsClient(fetchFn, createMux(factory, fetchFn));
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
  const settings = createSettingsClient(fetchFn, createMux(factory, fetchFn));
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

test("the settings client follows a store on the shared stream and applies each state", async () => {
  const { sources, calls, mux, open } = setup();
  const { fetchFn } = fakeFetch(() => ({ status: 200, body: "{}" }));
  const states: unknown[] = [];
  const closes: unknown[] = [];
  const off = createSettingsClient(fetchFn, mux).watch("apm-view", (s) => states.push(s), (e) => closes.push(e));
  mux.subscribe("apm.x", {}, { event() {}, closed() {} });
  assert.equal(sources.length, 1, "the settings watch uses the same stream");
  open();
  await tick();
  assert.deepEqual(posted(calls)[0],["/api/stream/sess", { add: { id: "s1", settings: "apm-view" } }]);
  sources[0].push({ id: "s1", event: { status: "ready", revision: "r2", values: { repo: "o/r" } } });
  sources[0].push({ id: "s1", event: { status: "invalid", revision: "r3", error: "bad" } });
  assert.deepEqual(states, [{ status: "ready", revision: "r2", values: { repo: "o/r" } }, { status: "invalid", revision: "r3", error: "bad" }]);
  sources[0].fail();
  assert.equal(closes.length, 1, "a lost stream is reported once");
  off();
});

// A settings model on a fake client: the test pushes stream states by hand and answers reads and writes when it wants to.
function modelSetup() {
  const watches: { onState(s: SettingsRead): void; onClosed(e?: Error): void; off: boolean }[] = [];
  const reads: ((s: SettingsRead | Error) => void)[] = [];
  const writes: { revision: string; values: unknown; done(r: SettingsWrite | Error): void }[] = [];
  const timers: (() => void)[] = [];
  const client = {
    read: () => new Promise<SettingsRead>((ok, fail) => { reads.push((s) => (s instanceof Error ? fail(s) : ok(s))); }),
    write: (_id: string, revision: string, values: unknown) => new Promise<SettingsWrite>((ok, fail) => { writes.push({ revision, values, done: (r) => (r instanceof Error ? fail(r) : ok(r)) }); }),
    watch: (_id: string, onState: (s: SettingsRead) => void, onClosed: (e?: Error) => void) => {
      const w = { onState, onClosed, off: false };
      watches.push(w);
      return () => { w.off = true; };
    },
  };
  const model = createSettingsModel(client, "apm", { set: (fn) => timers.push(fn), clear() {} });
  return { model, watches, reads, writes, timers };
}
const ready = (revision: string, values: unknown = {}): SettingsRead => ({ status: "ready", revision, values });

test("a settings model shows loading until the first frame of the watch, which is the current state", () => {
  const { model, watches } = modelSetup();
  assert.equal(watches.length, 0, "nothing opens before a listener");
  const off = model.subscribe(() => {});
  assert.equal(watches.length, 1);
  assert.equal(model.getSnapshot().raw.status, "loading");
  watches[0].onState(ready("r1", { a: 1 }));
  assert.deepEqual(model.getSnapshot().raw, ready("r1", { a: 1 }));
  off();
  assert.equal(watches[0].off, true, "the last listener ends the watch");
});

test("a lost stream shows an error only while nothing was loaded, and the watch opens again, with the current state as its first frame", () => {
  const { model, watches, timers } = modelSetup();
  model.subscribe(() => {});
  watches[0].onClosed(new Error("down"));
  assert.deepEqual(model.getSnapshot().raw, { status: "error", error: "down" });
  timers.shift()!();
  assert.equal(watches.length, 2);
  watches[1].onState(ready("r2"));
  assert.deepEqual(model.getSnapshot().raw, ready("r2"));
  watches[1].onClosed(new Error("down again"));
  assert.deepEqual(model.getSnapshot().raw, ready("r2"), "loaded values stay on screen");
  timers.shift()!();
  watches[2].onState(ready("r4"));
  assert.deepEqual(model.getSnapshot().raw, ready("r4"), "a change that came while it was down shows after the reconnect");
});

test("a read that a newer stream state overtook is dropped", async () => {
  const { model, watches, reads } = modelSetup();
  model.subscribe(() => {});
  watches[0].onState(ready("r1"));
  const pending = model.reload();
  watches[0].onState(ready("r3")); // another window saved while the read ran
  reads[0](ready("r2"));
  await pending;
  assert.deepEqual(model.getSnapshot().raw, ready("r3"));
  const again = model.reload();
  reads[1](ready("r3"));
  await again;
  assert.deepEqual(model.getSnapshot().raw, ready("r3"));
});

test("a write answer that a newer stream state overtook is dropped, so the next save uses the newest revision", async () => {
  const { model, watches, writes } = modelSetup();
  model.subscribe(() => {});
  watches[0].onState(ready("r1"));
  const saving = model.write({ a: 2 }, "r1");
  assert.equal(model.getSnapshot().saving, true);
  assert.deepEqual([writes[0].revision, writes[0].values], ["r1", { a: 2 }]);
  watches[0].onState(ready("r3")); // r2 was saved, then another window saved r3
  writes[0].done({ status: "saved", revision: "r2", values: { a: 2 } });
  assert.equal(await saving, true);
  assert.deepEqual(model.getSnapshot().raw, ready("r3"));
  assert.equal(model.getSnapshot().saving, false);
});

test("a write answer with no newer state is applied; a conflict or an invalid answer shows its text and changes no state", async () => {
  const { model, watches, writes } = modelSetup();
  model.subscribe(() => {});
  watches[0].onState(ready("r1"));
  const saved = model.write({ a: 2 }, "r1");
  writes[0].done({ status: "saved", revision: "r2", values: { a: 2 } });
  assert.equal(await saved, true);
  assert.deepEqual(model.getSnapshot().raw, ready("r2", { a: 2 }));
  const conflict = model.write({ a: 3 }, "r1");
  writes[1].done({ status: "conflict", error: "stale" });
  assert.equal(await conflict, false);
  assert.equal(model.getSnapshot().saveError, "stale");
  assert.deepEqual(model.getSnapshot().raw, ready("r2", { a: 2 }));
  const failed = model.write({ a: 3 }, "r2");
  writes[2].done(new Error("boom"));
  assert.equal(await failed, false);
  assert.equal(model.getSnapshot().saveError, "boom");
});
