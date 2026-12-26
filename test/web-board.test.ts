// The web board server: the address guard, the Host and Origin guard, input parsing, SSE cleanup, settings routes and
// static files. Servers are fakes: no test opens a real port (CONTRIBUTING.md "Tests").
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { z } from "zod";
import { settingsSchema } from "../shared/contracts.ts";
import { createWebBoard, isPrivateAddress, originAllowed, type WebHandler, type WebSettingsStore } from "../server/web-board.ts";
import type { Listener, ServerOptions } from "../server/webhook.ts";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
type Reply = { status: number; body: string; headers: Record<string, unknown> };

function fakeNet() {
  const open = new Map<string, Handler>();
  const listens: string[] = [];
  const createServer = (_opts: ServerOptions, handler: Handler): Listener => {
    const events = new EventEmitter();
    let at: string | null = null;
    const server: Listener = {
      get listening() { return at !== null; },
      listen(port, host, done) {
        listens.push(`${host}:${port}`);
        queueMicrotask(() => { at = `${host}:${port}`; open.set(at, handler); done(); });
        return server;
      },
      on(event, fn) { events.on(event, fn); return server; },
      once(event, fn) { events.once(event, fn); return server; },
      close(done) { if (at) open.delete(at); at = null; queueMicrotask(done); },
      closeAllConnections() {},
    };
    return server;
  };
  // A request to the handler at `key`. For a stream, `held` resolves with the live pieces once headers are written.
  const request = (key: string, { method = "GET", path = "/", headers = {}, body = "" }: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new Promise<Reply>((ok, fail) => {
      const handler = open.get(key);
      if (!handler) return fail(new Error(`connect ECONNREFUSED ${key}`));
      const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), { method, url: path, headers }) as unknown as IncomingMessage;
      let status = 0;
      let heads: Record<string, unknown> = {};
      const res = Object.assign(new EventEmitter(), {
        headersSent: false,
        writeHead(code: number, h: Record<string, unknown> = {}) { status = code; heads = h; res.headersSent = true; return res; },
        end(text: unknown = "") { ok({ status, body: Buffer.isBuffer(text) ? text.toString() : String(text ?? ""), headers: heads }); return res; },
      });
      handler(req, res as unknown as ServerResponse);
    });
  // A streaming request: returns the frames written so far and a way to close it from the client side.
  const stream = (key: string, path: string, headers: Record<string, string>) => {
    const handler = open.get(key)!;
    const req = Object.assign(new EventEmitter(), { method: "GET", url: path, headers }) as unknown as IncomingMessage;
    const frames: string[] = [];
    let status = 0;
    const res = Object.assign(new EventEmitter(), {
      headersSent: false,
      writeHead(code: number) { status = code; res.headersSent = true; return res; },
      write(chunk: string) { frames.push(chunk); return true; },
      end(text?: string) { if (text) frames.push(text); return res; },
    });
    handler(req, res as unknown as ServerResponse);
    return { frames, status: () => status, hangUp: () => res.emit("close") };
  };
  return { createServer, request, stream, open, listens };
}

const tick = () => new Promise((r) => setImmediate(r));

async function setup(web: Record<string, unknown> = {}, build?: () => Promise<void>) {
  const net = fakeNet();
  let settings = settingsSchema.parse({ web: { enabled: true, ...web } });
  const calls: string[] = [];
  const aborted: boolean[] = [];
  const handlers = new Map<string, WebHandler>();
  const rpcDef = { name: "apm.test.echo", input: z.object({ repo: z.string() }), output: z.unknown() };
  handlers.set(rpcDef.name, { def: rpcDef, fn: ((input: { repo: string }) => { calls.push(input.repo); return { got: input.repo }; }) as WebHandler["fn"] });
  const subDef = { name: "apm.test.feed", input: z.object({ repo: z.string() }), event: z.unknown() };
  const pushes: Promise<void>[] = [];
  handlers.set(subDef.name, { def: subDef, fn: ((input: { repo: string }, ctx) => {
    calls.push(`sub:${input.repo}`);
    ctx.signal.addEventListener("abort", () => aborted.push(true));
    pushes.push(ctx.push({ hello: input.repo }));
  }) as WebHandler["fn"] });
  const listeners = new Set<(s: never) => void>();
  const hold: { gate: Promise<void> | null } = { gate: null }; // a test sets it to hold the read of the `apm` store
  const writes: unknown[] = [];
  const store: WebSettingsStore = {
    read: async () => { if (hold.gate) await hold.gate; return { status: "ready", revision: "r1", values: { a: 1 } }; },
    write: async (revision, values) => { writes.push([revision, values]); return revision === "r1" ? { status: "saved", revision: "r2", values } : { status: "conflict", error: "stale" }; },
    subscribe: (fn) => { listeners.add(fn as never); return () => listeners.delete(fn as never); },
  };
  const lockedStore: WebSettingsStore = {
    ...store,
    locked: "web",
    read: async () => ({ status: "ready", revision: "r1", values: { a: 1, web: { enabled: true, host: "10.0.0.1", port: 8790, allowPublic: false } } }),
  };
  const dir = await mkdtemp(join(tmpdir(), "web-board-"));
  const logs: string[] = [];
  const board = createWebBoard({
    settings: async () => settings,
    handlers: () => handlers,
    stores: { apm: store, locked: lockedStore },
    paseo: async () => ({ fake: true }),
    staticDir: join(dir, "build"),
    build,
    log: (m) => logs.push(m),
    setTimer: () => 1,
    clearTimer: () => {},
    createServer: net.createServer,
  });
  await board.apply();
  const host = settings.web.host;
  const key = `${host}:${settings.web.port}`;
  const ok = { host: key };
  return { board, net, key, ok, calls, aborted, writes, listeners, dir, logs, handlers, hold, set: (w: Record<string, unknown>) => { settings = settingsSchema.parse({ web: { enabled: true, ...w } }); }, pushes };
}

test("isPrivateAddress allows loopback, RFC 1918, carrier-grade NAT, IPv6 unique local and link-local", () => {
  for (const a of ["127.0.0.1", "127.8.8.8", "localhost", "::1", "[::1]", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.9",
    "100.64.0.1", "100.127.255.255", "fd12:3456::1", "fc00::1", "fe80::1", "fe80::1%en0", "::ffff:192.168.0.1", "::ffff:7f00:1"]) {
    assert.equal(isPrivateAddress(a), true, a);
  }
});

test("isPrivateAddress refuses public addresses, wildcards and other host names", () => {
  for (const a of ["8.8.8.8", "172.32.0.1", "172.15.0.1", "100.63.0.1", "100.128.0.1", "192.169.0.1", "0.0.0.0", "::", "[::]", "0:0:0:0:0:0:0:0",
    "2001:4860:4860::8888", "::ffff:8.8.8.8", "::ffff:0.0.0.0", "example.com", "board.local", "", "not an address"]) {
    assert.equal(isPrivateAddress(a), false, a);
  }
});

test("originAllowed needs the exact Host and, when present, the same http origin", () => {
  const cfg = { host: "127.0.0.1", port: 8790 };
  assert.equal(originAllowed(cfg, { host: "127.0.0.1:8790" }), true);
  assert.equal(originAllowed(cfg, { host: "127.0.0.1:8790", origin: "http://127.0.0.1:8790" }), true);
  assert.equal(originAllowed(cfg, { host: "evil.example:8790" }), false);
  assert.equal(originAllowed(cfg, { host: "127.0.0.1" }), false);
  assert.equal(originAllowed(cfg, {}), false);
  assert.equal(originAllowed(cfg, { host: "127.0.0.1:8790", origin: "http://evil.example" }), false);
  assert.equal(originAllowed(cfg, { host: "127.0.0.1:8790", origin: "https://127.0.0.1:8790" }), false);
  assert.equal(originAllowed(cfg, { host: "127.0.0.1:8790", origin: "null" }), false);
  assert.equal(originAllowed({ host: "::1", port: 8790 }, { host: "[::1]:8790" }), true);
});

test("with web.enabled off no listener starts; on, it listens on host and port; a change restarts or stops it", async () => {
  const off = await setup({ enabled: false });
  assert.deepEqual(off.net.listens, []);
  assert.deepEqual(off.board.status(), { listening: false, address: null, error: null });

  const on = await setup({ host: "127.0.0.1", port: 9001 });
  assert.deepEqual(on.net.listens, ["127.0.0.1:9001"]);
  assert.deepEqual(on.board.status(), { listening: true, address: "127.0.0.1:9001", error: null });
  await on.board.apply();
  assert.equal(on.net.listens.length, 1, "an unchanged setting does not restart");
  on.set({ port: 9002 });
  await on.board.apply();
  assert.deepEqual(on.net.listens, ["127.0.0.1:9001", "127.0.0.1:9002"]);
  assert.equal(on.net.open.has("127.0.0.1:9001"), false);
  on.set({ enabled: false });
  await on.board.apply();
  assert.equal(on.board.status().listening, false);
  assert.equal(on.net.open.size, 0);
});

test("a non-private bind address is refused and shown in the status, unless allowPublic is true", async () => {
  for (const host of ["8.8.8.8", "0.0.0.0", "::", "example.com"]) {
    const t = await setup({ host });
    assert.deepEqual(t.net.listens, [], host);
    assert.equal(t.board.status().listening, false);
    assert.match(t.board.status().error ?? "", /not a private address/);
  }
  const t = await setup({ host: "0.0.0.0", allowPublic: true });
  assert.deepEqual(t.net.listens, ["0.0.0.0:8790"]);
  assert.equal(t.board.status().error, null);
  const v6 = await setup({ host: "::1" });
  assert.deepEqual(v6.net.listens, ["::1:8790"]);
  assert.equal(v6.board.status().address, "[::1]:8790");
});

test("a wrong Host or a cross-origin Origin gets 403 on RPC, subscription and settings routes, and reaches no handler or store", async () => {
  const t = await setup();
  const routes: [string, string, string][] = [
    ["POST", "/api/rpc/apm.test.echo", '{"repo":"a/b"}'],
    ["GET", '/api/sub/apm.test.feed?input={"repo":"a/b"}', ""],
    ["GET", "/api/settings/apm", ""],
    ["PUT", "/api/settings/apm", '{"revision":"r1","values":{}}'],
    ["GET", "/api/settings/apm/stream", ""],
    ["GET", "/api/stream", ""],
    ["POST", "/api/stream/some-session", '{"add":{"id":"s1","name":"apm.test.feed","input":{"repo":"a/b"}}}'],
  ];
  for (const [method, path, body] of routes) {
    for (const headers of [{ host: "evil.example:8790" }, { host: t.key, origin: "http://evil.example" }, {}] as Record<string, string>[]) {
      const r = await t.net.request(t.key, { method, path, body, headers });
      assert.equal(r.status, 403, `${method} ${path} ${JSON.stringify(headers)}`);
    }
  }
  assert.deepEqual(t.calls, []);
  assert.deepEqual(t.writes, []);
  assert.equal(t.listeners.size, 0);
});

test("RPC input is parsed with the schema: good input runs the handler, bad input gets 400 and does not", async () => {
  const t = await setup();
  const good = await t.net.request(t.key, { method: "POST", path: "/api/rpc/apm.test.echo", headers: t.ok, body: '{"repo":"a/b"}' });
  assert.equal(good.status, 200);
  assert.deepEqual(JSON.parse(good.body), { got: "a/b" });
  for (const body of ['{"repo":5}', "{}", "[1]"]) {
    const bad = await t.net.request(t.key, { method: "POST", path: "/api/rpc/apm.test.echo", headers: t.ok, body });
    assert.equal(bad.status, 400, body);
  }
  const notJson = await t.net.request(t.key, { method: "POST", path: "/api/rpc/apm.test.echo", headers: t.ok, body: "{" });
  assert.equal(notJson.status, 400);
  assert.deepEqual(t.calls, ["a/b"]);
});

test("an unknown RPC or subscription gets 404, and the wrong method 405; a subscription name is not an RPC", async () => {
  const t = await setup();
  const post = (path: string) => t.net.request(t.key, { method: "POST", path, headers: t.ok, body: "{}" });
  assert.equal((await post("/api/rpc/nope")).status, 404);
  assert.equal((await post("/api/rpc/apm.test.feed")).status, 404);
  assert.equal((await t.net.request(t.key, { path: "/api/sub/nope", headers: t.ok })).status, 404);
  assert.equal((await t.net.request(t.key, { path: "/api/sub/apm.test.echo", headers: t.ok })).status, 404);
  assert.equal((await t.net.request(t.key, { path: "/api/rpc/apm.test.echo", headers: t.ok })).status, 405);
  assert.equal((await t.net.request(t.key, { path: "/api/nothing", headers: t.ok })).status, 404);
  assert.equal((await t.net.request(t.key, { path: "/api/rpc/%E0%A4%A", headers: t.ok })).status, 400);
});

test("a subscription parses ?input= with the schema, sends pushed events as SSE, and a closed connection aborts the signal", async () => {
  const t = await setup();
  const bad = await t.net.request(t.key, { path: `/api/sub/apm.test.feed?input=${encodeURIComponent('{"repo":1}')}`, headers: t.ok });
  assert.equal(bad.status, 400);
  const notJson = await t.net.request(t.key, { path: "/api/sub/apm.test.feed?input=%7B", headers: t.ok });
  assert.equal(notJson.status, 400);
  assert.deepEqual(t.calls, []);

  const s = t.net.stream(t.key, `/api/sub/apm.test.feed?input=${encodeURIComponent('{"repo":"a/b"}')}`, t.ok);
  await tick();
  assert.equal(s.status(), 200);
  assert.deepEqual(s.frames, ['data: {"hello":"a/b"}\n\n']);
  assert.deepEqual(t.aborted, []);
  s.hangUp();
  assert.deepEqual(t.aborted, [true]);
});

const frameOf = (s: string) => JSON.parse(s.replace(/^data: /, "")) as Record<string, unknown>;

test("the multiplexed stream names its session, then carries the events of each added subscription and settings store", async () => {
  const t = await setup();
  const s = t.net.stream(t.key, "/api/stream", t.ok);
  await tick();
  assert.equal(s.status(), 200);
  const session = String(frameOf(s.frames[0]).session);
  assert.ok(session.length > 10);
  const cmd = (body: unknown, sid = session) => t.net.request(t.key, { method: "POST", path: `/api/stream/${sid}`, headers: t.ok, body: JSON.stringify(body) });

  assert.equal((await cmd({ add: { id: "a", name: "apm.test.feed", input: { repo: "x/y" } } })).status, 200);
  await tick();
  assert.deepEqual(s.frames.slice(1).map(frameOf), [{ id: "a", event: { hello: "x/y" } }]);
  assert.deepEqual(t.calls, ["sub:x/y"]);

  assert.equal((await cmd({ add: { id: "b", settings: "apm" } })).status, 200);
  await tick();
  assert.deepEqual(frameOf(s.frames.at(-1)!), { id: "b", event: { status: "ready", revision: "r1", values: { a: 1 } } }, "the first frame is the current state");
  t.listeners.forEach((fn) => fn({ status: "ready", revision: "r2", values: {} } as never));
  await tick();
  assert.deepEqual(frameOf(s.frames.at(-1)!), { id: "b", event: { status: "ready", revision: "r2", values: {} } });

  assert.equal((await cmd({ remove: "a" })).status, 200);
  assert.deepEqual(t.aborted, [true], "a removed subscription's handler is aborted");
  assert.equal((await cmd({ remove: "b" })).status, 200);
  assert.equal(t.listeners.size, 0, "a removed settings watch leaves the store");
  s.hangUp();
});

test("a settings watch sends the current state first, but a change that came while it was read goes alone", async () => {
  const t = await setup();
  const s = t.net.stream(t.key, "/api/stream", t.ok);
  await tick();
  const session = String(frameOf(s.frames[0]).session);
  let release!: () => void;
  t.hold.gate = new Promise<void>((r) => { release = r; });
  await t.net.request(t.key, { method: "POST", path: `/api/stream/${session}`, headers: t.ok, body: JSON.stringify({ add: { id: "w", settings: "apm" } }) });
  t.listeners.forEach((fn) => fn({ status: "ready", revision: "r3", values: { a: 3 } } as never)); // a save by another window
  release();
  await tick();
  assert.deepEqual(s.frames.slice(1).map(frameOf), [{ id: "w", event: { status: "ready", revision: "r3", values: { a: 3 } } }], "the older read is not sent after it");
  s.hangUp();
});

test("closing the multiplexed stream aborts every subscription on it and forgets the session", async () => {
  const t = await setup();
  const s = t.net.stream(t.key, "/api/stream", t.ok);
  await tick();
  const session = String(frameOf(s.frames[0]).session);
  const cmd = (body: unknown) => t.net.request(t.key, { method: "POST", path: `/api/stream/${session}`, headers: t.ok, body: JSON.stringify(body) });
  await cmd({ add: { id: "a", name: "apm.test.feed", input: { repo: "x/y" } } });
  await cmd({ add: { id: "b", name: "apm.test.feed", input: { repo: "x/z" } } });
  await cmd({ add: { id: "c", settings: "apm" } });
  await tick();
  assert.equal(t.listeners.size, 1);
  s.hangUp();
  assert.deepEqual(t.aborted, [true, true]);
  assert.equal(t.listeners.size, 0);
  assert.equal((await cmd({ add: { id: "d", name: "apm.test.feed", input: { repo: "x/y" } } })).status, 404);
});

test("the multiplexed stream refuses what the single routes refuse, and a duplicate id", async () => {
  const t = await setup();
  const s = t.net.stream(t.key, "/api/stream", t.ok);
  await tick();
  const session = String(frameOf(s.frames[0]).session);
  const cmd = (body: unknown, method = "POST", sid = session) => t.net.request(t.key, { method, path: `/api/stream/${sid}`, headers: t.ok, body: typeof body === "string" ? body : JSON.stringify(body) });
  assert.equal((await cmd({ add: { id: "a", name: "apm.test.echo" } })).status, 404, "an RPC is no subscription");
  assert.equal((await cmd({ add: { id: "a", name: "apm.nope" } })).status, 404);
  assert.equal((await cmd({ add: { id: "a", settings: "nope" } })).status, 404);
  assert.equal((await cmd({ add: { id: "a", name: "apm.test.feed", input: { repo: 1 } } })).status, 400, "a bad input does not run the handler");
  assert.equal((await cmd({ add: { name: "apm.test.feed" } })).status, 400);
  assert.equal((await cmd("{")).status, 400);
  assert.deepEqual(t.calls, []);
  assert.equal((await cmd({ add: { id: "a", name: "apm.test.feed", input: { repo: "x/y" } } })).status, 200);
  assert.equal((await cmd({ add: { id: "a", name: "apm.test.feed", input: { repo: "x/y" } } })).status, 409);
  assert.equal((await cmd({}, "GET")).status, 405);
  assert.equal((await cmd({}, "POST", "unknown")).status, 404);
  assert.equal((await t.net.request(t.key, { method: "POST", path: "/api/stream", headers: t.ok })).status, 405);
  s.hangUp();
});

test("on the multiplexed stream a failing handler sends an error frame and a settled one a closed frame", async () => {
  const t = await setup();
  t.handlers.set("apm.test.boom", { def: { name: "apm.test.boom", input: z.object({}), event: z.unknown() }, fn: (async () => { throw new Error("it broke"); }) as WebHandler["fn"] });
  t.handlers.set("apm.test.once", { def: { name: "apm.test.once", input: z.object({}), event: z.unknown() }, fn: (async (_i: unknown, ctx: { push(e: unknown): Promise<void> }) => { await ctx.push({ n: 1 }); }) as WebHandler["fn"] });
  const s = t.net.stream(t.key, "/api/stream", t.ok);
  await tick();
  const session = String(frameOf(s.frames[0]).session);
  const cmd = (body: unknown) => t.net.request(t.key, { method: "POST", path: `/api/stream/${session}`, headers: t.ok, body: JSON.stringify(body) });
  await cmd({ add: { id: "x", name: "apm.test.boom" } });
  await cmd({ add: { id: "y", name: "apm.test.once" } });
  await tick();
  await tick();
  const frames = s.frames.slice(1).map(frameOf);
  assert.deepEqual(frames.filter((f) => f.id === "x"), [{ id: "x", error: "it broke" }]);
  assert.deepEqual(frames.filter((f) => f.id === "y"), [{ id: "y", event: { n: 1 } }, { id: "y", closed: true }]);
  assert.ok(t.logs.some((l) => /it broke/.test(l)));
  s.hangUp();
});

test("a multiplexed stream counts as one open stream, and a page is capped in subscriptions", async () => {
  const t = await setup();
  const open = Array.from({ length: 32 }, () => t.net.stream(t.key, "/api/stream", t.ok));
  await tick();
  assert.ok(open.every((s) => s.status() === 200));
  assert.equal((await t.net.request(t.key, { path: "/api/stream", headers: t.ok })).status, 503);
  open.slice(1).forEach((s) => s.hangUp());
  const session = String(frameOf(open[0].frames[0]).session);
  let last = 0;
  for (let i = 0; i < 65; i++) {
    last = (await t.net.request(t.key, { method: "POST", path: `/api/stream/${session}`, headers: t.ok, body: JSON.stringify({ add: { id: `s${i}`, settings: "apm" } }) })).status;
  }
  assert.equal(last, 503, "the 65th subscription is refused");
});

test("open streams are capped, and a closed one frees its place", async () => {
  const t = await setup();
  const path = `/api/sub/apm.test.feed?input=${encodeURIComponent('{"repo":"a/b"}')}`;
  const open = Array.from({ length: 32 }, () => t.net.stream(t.key, path, t.ok));
  await tick();
  assert.ok(open.every((s) => s.status() === 200));
  const over = await t.net.request(t.key, { path, headers: t.ok });
  assert.equal(over.status, 503);
  open[0].hangUp();
  const again = t.net.stream(t.key, path, t.ok);
  await tick();
  assert.equal(again.status(), 200);
});

test("settings routes read, write and stream the registered stores only", async () => {
  const t = await setup();
  const read = await t.net.request(t.key, { path: "/api/settings/apm", headers: t.ok });
  assert.deepEqual(JSON.parse(read.body), { status: "ready", revision: "r1", values: { a: 1 } });
  assert.equal((await t.net.request(t.key, { path: "/api/settings/other", headers: t.ok })).status, 404);
  assert.equal((await t.net.request(t.key, { path: "/api/settings/constructor", headers: t.ok })).status, 404);
  const saved = await t.net.request(t.key, { method: "PUT", path: "/api/settings/apm", headers: t.ok, body: '{"revision":"r1","values":{"b":2}}' });
  assert.equal(saved.status, 200);
  const stale = await t.net.request(t.key, { method: "PUT", path: "/api/settings/apm", headers: t.ok, body: '{"revision":"old","values":{}}' });
  assert.equal(stale.status, 409);
  const bad = await t.net.request(t.key, { method: "PUT", path: "/api/settings/apm", headers: t.ok, body: '{"values":{}}' });
  assert.equal(bad.status, 400);
  assert.deepEqual(t.writes, [["r1", { b: 2 }], ["old", {}]]);

  const s = t.net.stream(t.key, "/api/settings/apm/stream", t.ok);
  assert.equal(t.listeners.size, 1);
  for (const fn of t.listeners) fn({ status: "ready", revision: "r2", values: {} } as never);
  assert.deepEqual(s.frames, ['data: {"status":"ready","revision":"r2","values":{}}\n\n']);
  s.hangUp();
  assert.equal(t.listeners.size, 0);
});

test("static files come from the build folder; traversal is refused; a missing folder gives 503 with the reason", async () => {
  const t = await setup();
  const missing = await t.net.request(t.key, { path: "/" });
  assert.equal(missing.status, 503);
  assert.match(missing.body, /web build is missing/);

  const build = join(t.dir, "build");
  await mkdir(join(build, "assets"), { recursive: true });
  await writeFile(join(build, "index.html"), "<html>board</html>");
  await writeFile(join(build, "assets", "app.js"), "console.log(1)");
  await writeFile(join(t.dir, "secret.txt"), "secret");
  const index = await t.net.request(t.key, { path: "/" });
  assert.equal(index.status, 200);
  assert.equal(index.body, "<html>board</html>");
  assert.match(String(index.headers["content-type"]), /text\/html/);
  const js = await t.net.request(t.key, { path: "/assets/app.js" });
  assert.match(String(js.headers["content-type"]), /javascript/);
  assert.equal((await t.net.request(t.key, { path: "/tasks/42" })).body, "<html>board</html>");
  assert.equal((await t.net.request(t.key, { path: "/assets/missing.js" })).status, 404);
  for (const path of ["/../secret.txt", "/%2e%2e/secret.txt", "/assets/../../secret.txt", "/..%2fsecret.txt", "/%00"]) {
    const r = await t.net.request(t.key, { path });
    assert.ok([400, 403, 404].includes(r.status) || r.body === "<html>board</html>", `${path} → ${r.status}`);
    assert.notEqual(r.body, "secret", path);
  }
  assert.equal((await t.net.request(t.key, { method: "POST", path: "/" })).status, 405);
});

test("the settings schema refuses the webhook's port on the same host when both are enabled", () => {
  const web = (w: object, hook: object) => settingsSchema.safeParse({ web: { enabled: true, ...w }, webhook: { enabled: true, secret: "s", ...hook } });
  assert.equal(web({ port: 8787 }, { port: 8787 }).success, false);
  assert.equal(web({ port: 8790 }, { port: 8787 }).success, true);
  assert.equal(web({ port: 8787, host: "10.0.0.1" }, { port: 8787 }).success, true);
  assert.equal(settingsSchema.safeParse({ web: { enabled: false, port: 8787 }, webhook: { enabled: true, secret: "s", port: 8787 } }).success, true);
  assert.deepEqual(settingsSchema.parse({}).web, { enabled: false, host: "127.0.0.1", port: 8790, allowPublic: false });
  const issue = web({ port: 8787 }, { port: 8787 });
  assert.deepEqual(!issue.success && issue.error.issues[0].path, ["web", "port"]);
});

test("index.server.ts registers each handler through the local handle, which calls server.handle once", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../index.server.ts", import.meta.url), "utf8");
  assert.equal(src.match(/server\.handle\b/g)?.length, 1, "only the wrapper touches server.handle");
  assert.ok(src.match(/^ {2}handle\(/gm)!.length > 50);
});

test("a web write cannot change the locked web settings: the address guard stays off the page's reach", async () => {
  const t = await setup();
  const put = (values: unknown) => t.net.request(t.key, { method: "PUT", path: "/api/settings/locked", headers: t.ok, body: JSON.stringify({ revision: "r1", values }) });
  const web = { enabled: true, host: "10.0.0.1", port: 8790, allowPublic: false };
  for (const bad of [{ a: 1, web: { ...web, allowPublic: true, host: "0.0.0.0" } }, { a: 1, web: { ...web, port: 9 } }, { a: 1 }, { a: 1, web: null }]) {
    assert.equal((await put(bad)).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual(t.writes, []);
  assert.equal((await put({ a: 2, web })).status, 200);
  assert.deepEqual(t.writes, [["r1", { a: 2, web }]]);
});

test("a host in long IPv6 form matches the shortest form that a browser sends", async () => {
  assert.equal(originAllowed({ host: "0:0:0:0:0:0:0:1", port: 8790 }, { host: "[::1]:8790", origin: "http://[::1]:8790" }), true);
  assert.equal(originAllowed({ host: "FD00:0:0::1", port: 8790 }, { host: "[fd00::1]:8790" }), true);
  assert.equal(originAllowed({ host: "[::1]", port: 8790 }, { host: "[0:0:0:0:0:0:0:1]:8790" }), true);
  assert.equal(originAllowed({ host: "0:0:0:0:0:0:0:1", port: 8790 }, { host: "[::2]:8790" }), false);
  for (const host of ["127.0.0.1:8790/x", "u@127.0.0.1:8790", "127.0.0.1:8790?a", "127.0.0.1:8790 x", "127.0.0.1:8790\\x"]) {
    assert.equal(originAllowed({ host: "127.0.0.1", port: 8790 }, { host }), false, host);
  }
  assert.equal(originAllowed({ host: "0:0:0:0:0:0:0:1", port: 8790 }, { host: "[::1]:8791" }), false);
  const t = await setup({ host: "0:0:0:0:0:0:0:1" });
  assert.equal(t.board.status().address, "[::1]:8790");
  const r = await t.net.request(t.key, { method: "POST", path: "/api/rpc/apm.test.echo", headers: { host: "[::1]:8790" }, body: '{"repo":"a/b"}' });
  assert.equal(r.status, 200);
});

// A build the test finishes by hand.
function deferredBuild() {
  const calls = { n: 0 };
  let ok!: () => void;
  let fail!: (e: Error) => void;
  const next = () => new Promise<void>((a, b) => { ok = a; fail = b; });
  return { calls, build: () => { calls.n++; return next(); }, ok: () => ok(), fail: (m: string) => fail(new Error(m)) };
}

test("turning web.enabled on starts the page build; a page request gets 503 while it runs and the page after it", async () => {
  const b = deferredBuild();
  const t = await setup({}, b.build);
  assert.equal(b.calls.n, 1);
  const during = await t.net.request(t.key, { path: "/" });
  assert.equal(during.status, 503);
  assert.match(during.body, /building/);
  assert.equal(t.board.status().listening, true, "the server listens while the page builds");
  assert.equal(t.board.status().error, null);
  assert.equal((await t.net.request(t.key, { method: "POST", path: "/api/rpc/apm.test.echo", headers: t.ok, body: '{"repo":"a/b"}' })).status, 200, "the API does not wait for the page");
  await mkdir(join(t.dir, "build"), { recursive: true });
  await writeFile(join(t.dir, "build", "index.html"), "<html>board</html>");
  b.ok();
  await tick();
  const after = await t.net.request(t.key, { path: "/" });
  assert.equal(after.status, 200);
  assert.equal(after.body, "<html>board</html>");
  assert.equal(t.board.status().error, null);
});

test("a failed build gives 503 with the error, shows it in the status, and is tried again when the server is turned on again", async () => {
  const b = deferredBuild();
  const t = await setup({}, b.build);
  b.fail("esbuild is missing");
  await tick();
  const failed = await t.net.request(t.key, { path: "/" });
  assert.equal(failed.status, 503);
  assert.match(failed.body, /build failed: esbuild is missing/);
  assert.match(t.board.status().error ?? "", /build failed: esbuild is missing/);
  assert.equal(b.calls.n, 1);
  assert.ok(t.logs.some((l) => /build failed/.test(l)));

  t.set({ enabled: false });
  await t.board.apply();
  assert.equal(t.board.status().error, null);
  t.set({ enabled: true });
  await t.board.apply();
  assert.equal(b.calls.n, 2, "the next enable builds again");
  assert.match((await t.net.request(t.key, { path: "/" })).body, /building/);
  await mkdir(join(t.dir, "build"), { recursive: true });
  await writeFile(join(t.dir, "build", "index.html"), "<html>board</html>");
  b.ok();
  await tick();
  assert.equal((await t.net.request(t.key, { path: "/" })).status, 200);
  assert.equal(t.board.status().error, null);
});

test("the build runs once per process: a restart on a new port does not build again, and a running build is not doubled", async () => {
  const b = deferredBuild();
  const t = await setup({ port: 9001 }, b.build);
  t.set({ port: 9002 });
  await t.board.apply();
  assert.equal(b.calls.n, 1, "a build in progress is not started twice");
  b.ok();
  await tick();
  t.set({ port: 9003 });
  await t.board.apply();
  t.set({ enabled: false });
  await t.board.apply();
  t.set({ enabled: true, port: 9004 });
  await t.board.apply();
  assert.equal(b.calls.n, 1, "a finished build stays");
});

test("a disabled server or a refused address starts no build", async () => {
  const off = deferredBuild();
  await setup({ enabled: false }, off.build);
  assert.equal(off.calls.n, 0);
  const refused = deferredBuild();
  await setup({ host: "8.8.8.8" }, refused.build);
  assert.equal(refused.calls.n, 0);
});
