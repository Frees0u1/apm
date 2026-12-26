// The web board server (docs/board.md "Web server"): an HTTP server in the plugin process that gives the board data to a
// browser through the handlers that index.server.ts registers. Every board write runs as this host's gh login, so two
// guards stand in front of it: the bind address must be private (unless web.allowPublic), and each API request must
// name the configured address in Host and, when it has an Origin, the same address there.
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { createServer as httpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import type { ZodType } from "zod";
import type { Settings } from "../shared/contracts.ts";
import { ignore } from "../shared/ignore.mjs";
import {
  CHECK_INTERVAL_MS, HEADERS_TIMEOUT_MS, MAX_BODY, MAX_IN_FLIGHT, REQUEST_TIMEOUT_MS, type Listener, type ServerOptions,
} from "./webhook.ts";

type WebConfig = Settings["web"];
export type WebBoardStatus = { listening: boolean; address: string | null; error: string | null };

// One registered handler: a request-reply RPC, or a subscription (its definition has an `event` schema).
export type WebHandlerDef = { name: string; input: ZodType; event?: ZodType };
type WebHandlerContext = { push(event: unknown): Promise<void>; signal: AbortSignal; paseo: unknown };
export type WebHandler = { def: WebHandlerDef; fn: (input: never, ctx: WebHandlerContext) => unknown };

// A settings store the browser may read, write and watch (the stores of index.server.ts: `apm` and `apm-view`).
type WebSettingsState = { status: "ready"; revision: string; values: unknown } | { status: "invalid"; revision: string; error: string };
export type WebSettingsStore = {
  read(): Promise<WebSettingsState>;
  // A top-level key that a web write must leave as stored (`web` of the apm store): the page cannot switch off its own
  // address guard. Only the plugin's Settings surface changes it.
  locked?: string;
  write(revision: string, values: unknown): Promise<{ status: "saved" | "conflict" | "invalid" } & Record<string, unknown>>;
  subscribe(listener: (state: WebSettingsState) => void): () => void;
};

type WebBoardDeps = {
  settings(): Promise<Pick<Settings, "web">>;
  handlers(): ReadonlyMap<string, WebHandler>;
  stores: Readonly<Record<string, WebSettingsStore>>;
  paseo(): Promise<unknown>;
  // The folder of the browser build; a missing folder or index.html gives 503.
  staticDir: string;
  // Builds the page into staticDir. It starts the first time the settings turn the server on; while it runs, and after it
  // failed, a page request gets 503. A failed build is tried again the next time the settings apply with the server on.
  build?: () => Promise<void>;
  log(message: string): void;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
  // The HTTP server factory; tests pass a fake so no test opens a real port.
  createServer?: (opts: ServerOptions, handler: (req: IncomingMessage, res: ServerResponse) => void) => Listener;
};

const HEARTBEAT_MS = 15_000;
const MAX_STREAMS = 32;
const MAX_MUX_SUBS = 64; // subscriptions on one multiplexed stream

// ---- Address classification ----

// Eight 16-bit groups of an IPv6 address, or null when the text is not one. An IPv4 tail (::ffff:1.2.3.4) is two groups.
function groupsOf(addr: string): number[] | null {
  let text = addr;
  const tail = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    if (isIP(tail[1]) !== 4) return null;
    const [a, b, c, d] = tail[1].split(".").map(Number);
    text = text.slice(0, -tail[1].length) + ((a << 8) | b).toString(16) + ":" + ((c << 8) | d).toString(16);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (s: string) => (s === "" ? [] : s.split(":").map((g) => parseInt(g, 16)));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const all = [...head, ...Array(fill).fill(0), ...rest];
  return all.length === 8 && all.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? all : null;
}

function privateV4(addr: string): boolean {
  const [a, b] = addr.split(".").map(Number);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

// True for an address this host may bind without web.allowPublic: loopback, RFC 1918, the carrier-grade NAT range
// (RFC 6598, used by Tailscale), IPv6 unique local (fc00::/7) and IPv6 link-local (fe80::/10). The loopback host name is
// allowed too. A wildcard address (0.0.0.0, ::), a public address and any other host name are not.
export function isPrivateAddress(host: string): boolean {
  const h = host.trim().replace(/^\[|\]$/g, "").replace(/%.*$/, "").toLowerCase();
  if (h === "localhost") return true;
  if (isIP(h) === 4) return privateV4(h);
  if (isIP(h) !== 6) return false;
  const g = groupsOf(h);
  if (!g) return false;
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return privateV4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80;
}

// ---- Host and Origin checks ----

// The canonical host and port text, the form a browser sends in Host: lower case, and an IPv6 address in its shortest
// form in brackets (0:0:0:0:0:0:0:1 becomes [::1]). The same step runs on the setting and on the Host header.
const canonical = (hostPort: string): string | null => {
  try {
    return new URL(`http://${hostPort}`).host;
  } catch (e) {
    ignore("an address that does not parse matches no request", e);
    return null;
  }
};
const authority = (config: Pick<WebConfig, "host" | "port">) => {
  const bare = config.host.trim().replace(/^\[|\]$/g, "").toLowerCase();
  const text = `${isIP(bare) === 6 ? `[${bare}]` : bare}:${config.port}`;
  return canonical(text) ?? text;
};

// True when the request names this server in Host and, if it sends an Origin, in the http origin too.
export function originAllowed(config: Pick<WebConfig, "host" | "port">, headers: Record<string, string | string[] | undefined>): boolean {
  const want = authority(config);
  const host = headers.host;
  // A Host that carries a path, query, user or space is not a host and port, whatever URL would make of it.
  if (typeof host !== "string" || /[\s/?#@\\]/.test(host) || canonical(host) !== want) return false;
  const origin = headers.origin;
  if (origin === undefined) return true;
  return typeof origin === "string" && origin.toLowerCase() === `http://${want}`;
}

// ---- Static files ----

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".ico": "image/x-icon", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8", ".map": "application/json",
};

const same = (a: WebConfig, b: WebConfig) => a.enabled === b.enabled && a.host === b.host && a.port === b.port && a.allowPublic === b.allowPublic;

export function createWebBoard(deps: WebBoardDeps) {
  const createServer = deps.createServer ?? ((opts, handler) => httpServer(opts, handler));
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
  let server: Listener | null = null;
  let running: WebConfig | null = null;
  let error: string | null = null;
  let address: string | null = null;
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (fn: () => Promise<void>) => (queue = queue.then(fn, fn));
  let inFlight = 0;
  let streams = 0;
  // The page build: one promise at a time, done once per process, its failure kept until the next try.
  let building: Promise<void> | null = null;
  let built = false;
  let buildError: string | null = null;
  const startBuild = () => {
    if (!deps.build || built || building) return;
    buildError = null;
    building = deps.build().then(
      () => { built = true; },
      (e) => {
        buildError = `The board web build failed: ${(e as Error).message}`;
        deps.log(`web: ${buildError}`);
      },
    ).finally(() => { building = null; });
  };

  const reply = (res: ServerResponse, code: number, text = "", headers: Record<string, string | number> = {}) => {
    res.writeHead(code, { "content-type": "text/plain; charset=utf-8", "content-length": Buffer.byteLength(text), "cache-control": "no-store", ...headers });
    res.end(text);
  };
  const json = (res: ServerResponse, code: number, value: unknown) => reply(res, code, JSON.stringify(value ?? null), { "content-type": "application/json" });

  async function readBody(req: IncomingMessage): Promise<Buffer | null> {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY) return null;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) return null;
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
  }

  async function readJson(req: IncomingMessage, res: ServerResponse): Promise<{ value: unknown } | null> {
    if (inFlight >= MAX_IN_FLIGHT) { reply(res, 503, "Busy", { connection: "close" }); return null; }
    inFlight++;
    let body: Buffer | null;
    try {
      body = await readBody(req);
    } finally {
      inFlight--;
    }
    if (!body) { reply(res, 413, "Payload too large", { connection: "close" }); return null; }
    try {
      return { value: body.length ? JSON.parse(body.toString("utf8")) : undefined };
    } catch (e) {
      ignore("the 400 reply is the answer to a body that is not JSON", e);
      reply(res, 400, "Not JSON");
      return null;
    }
  }

  // An SSE response: headers now, then one `data:` frame per event, a comment frame as heartbeat. The signal aborts when
  // the connection closes, whichever side closed it.
  function openStream(res: ServerResponse) {
    const abort = new AbortController();
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
    streams++;
    const beat = setTimer(() => { if (!abort.signal.aborted) res.write(": ping\n\n"); }, HEARTBEAT_MS);
    const done = () => {
      if (abort.signal.aborted) return;
      abort.abort();
      streams--;
      clearTimer(beat);
    };
    // Only the response closes with the connection: a request's own `close` can fire when its body ends.
    res.on("close", done);
    const send = async (event: unknown) => {
      if (abort.signal.aborted) return;
      res.write(`data: ${JSON.stringify(event ?? null)}\n\n`);
    };
    return { signal: abort.signal, send, close: () => { done(); res.end(); } };
  }

  async function rpc(name: string, req: IncomingMessage, res: ServerResponse) {
    const entry = deps.handlers().get(name);
    if (!entry || entry.def.event) return reply(res, 404, "Unknown RPC");
    if (req.method !== "POST") return reply(res, 405, "Use POST", { allow: "POST" });
    const body = await readJson(req, res);
    if (!body) return;
    const parsed = entry.def.input.safeParse(body.value ?? {});
    if (!parsed.success) return reply(res, 400, `Bad input: ${parsed.error.message}`);
    const paseo = await deps.paseo();
    const out = await (entry.fn as (i: unknown, c: WebHandlerContext) => unknown)(parsed.data, { push: async () => {}, signal: new AbortController().signal, paseo });
    json(res, 200, out);
  }

  async function subscription(name: string, url: URL, req: IncomingMessage, res: ServerResponse) {
    const entry = deps.handlers().get(name);
    if (!entry || !entry.def.event) return reply(res, 404, "Unknown subscription");
    if (req.method !== "GET") return reply(res, 405, "Use GET", { allow: "GET" });
    let raw: unknown = {};
    const text = url.searchParams.get("input");
    if (text) {
      try {
        raw = JSON.parse(text);
      } catch (e) {
        ignore("the 400 reply is the answer to an input that is not JSON", e);
        return reply(res, 400, "Bad input: not JSON");
      }
    }
    const parsed = entry.def.input.safeParse(raw);
    if (!parsed.success) return reply(res, 400, `Bad input: ${parsed.error.message}`);
    if (streams >= MAX_STREAMS) return reply(res, 503, "Busy", { connection: "close" });
    const stream = openStream(res);
    try {
      const paseo = await deps.paseo();
      const out = (entry.fn as (i: unknown, c: WebHandlerContext) => unknown)(parsed.data, { push: stream.send, signal: stream.signal, paseo });
      // Same rule as server.handle: a handler that returns a promise closes the subscription when it settles.
      if (out instanceof Promise) {
        await out;
        stream.close();
      }
    } catch (e) {
      deps.log(`web: ${name}: ${(e as Error).message}`);
      if (!stream.signal.aborted) { await stream.send({ error: (e as Error).message }); stream.close(); }
    }
  }

  // The multiplexed stream: one event stream carries every subscription of a page (a browser opens at most 6 connections
  // to one origin, and a page with more streams than that leaves no connection for its RPC calls). `GET /api/stream` opens
  // it and its first frame names the session; `POST /api/stream/<session>` adds or removes one subscription. A frame is
  // `{ id, event }`, `{ id, error }` (the subscription failed) or `{ id, closed: true }` (its handler finished).
  type MuxSession = { send(frame: unknown): Promise<void>; signal: AbortSignal; subs: Map<string, AbortController> };
  const sessions = new Map<string, MuxSession>();

  function muxOpen(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "GET") return reply(res, 405, "Use GET", { allow: "GET" });
    if (streams >= MAX_STREAMS) return reply(res, 503, "Busy", { connection: "close" });
    const stream = openStream(res);
    const id = randomUUID();
    const session: MuxSession = { send: stream.send, signal: stream.signal, subs: new Map() };
    sessions.set(id, session);
    stream.signal.addEventListener("abort", () => {
      for (const c of session.subs.values()) c.abort();
      session.subs.clear();
      sessions.delete(id);
    }, { once: true });
    void stream.send({ session: id });
  }

  async function muxCommand(sessionId: string, req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "POST") return reply(res, 405, "Use POST", { allow: "POST" });
    const session = sessions.get(sessionId);
    if (!session) return reply(res, 404, "Unknown stream");
    const body = await readJson(req, res);
    if (!body) return;
    const v = body.value as { add?: { id?: unknown; name?: unknown; input?: unknown; settings?: unknown }; remove?: unknown } | undefined;
    if (typeof v?.remove === "string") {
      session.subs.get(v.remove)?.abort();
      session.subs.delete(v.remove);
      return json(res, 200, { ok: true });
    }
    const add = v?.add;
    if (!add || typeof add.id !== "string" || add.id === "" || add.id.length > 64) return reply(res, 400, "Send { add: { id, name, input } } or { remove: id }");
    return muxAdd(session, { ...add, id: add.id }, res);
  }

  async function muxAdd(session: MuxSession, add: { id: string; name?: unknown; input?: unknown; settings?: unknown }, res: ServerResponse) {
    const id = add.id;
    if (session.signal.aborted) return reply(res, 404, "Unknown stream");
    if (session.subs.has(id)) return reply(res, 409, "Subscription id in use");
    if (session.subs.size >= MAX_MUX_SUBS) return reply(res, 503, "Busy", { connection: "close" });
    const ctrl = new AbortController();
    const send = async (frame: unknown) => { if (!ctrl.signal.aborted) await session.send(frame); };
    if (typeof add.settings === "string") {
      const store = Object.hasOwn(deps.stores, add.settings) ? deps.stores[add.settings] : undefined;
      if (!store) return reply(res, 404, "Unknown settings");
      session.subs.set(id, ctrl);
      // The watch is registered first, then the current state is read, so no change falls between the two. A change that
      // came while the read ran is newer than the read: it goes alone.
      let changed = false;
      const off = store.subscribe((state) => { changed = true; void send({ id, event: state }); });
      ctrl.signal.addEventListener("abort", off, { once: true });
      json(res, 200, { ok: true });
      try {
        const now = await store.read();
        if (!changed) await send({ id, event: now });
      } catch (e) {
        await send({ id, error: (e as Error).message });
      }
      return;
    }
    const entry = typeof add.name === "string" ? deps.handlers().get(add.name) : undefined;
    if (!entry || !entry.def.event) return reply(res, 404, "Unknown subscription");
    const parsed = entry.def.input.safeParse(add.input ?? {});
    if (!parsed.success) return reply(res, 400, `Bad input: ${parsed.error.message}`);
    session.subs.set(id, ctrl);
    // The reply goes first: the page has registered the subscription before it posted, so a frame may follow at once.
    json(res, 200, { ok: true });
    try {
      const paseo = await deps.paseo();
      const out = (entry.fn as (i: unknown, c: WebHandlerContext) => unknown)(parsed.data, { push: (event) => send({ id, event }), signal: ctrl.signal, paseo });
      // Same rule as server.handle: a handler that returns a promise closes the subscription when it settles.
      if (out instanceof Promise) {
        await out;
        await send({ id, closed: true });
        if (session.subs.get(id) === ctrl) session.subs.delete(id);
      }
    } catch (e) {
      deps.log(`web: ${String(add.name)}: ${(e as Error).message}`);
      await send({ id, error: (e as Error).message });
      if (session.subs.get(id) === ctrl) session.subs.delete(id);
    }
  }

  async function settingsRoute(parts: string[], req: IncomingMessage, res: ServerResponse) {
    const store = Object.hasOwn(deps.stores, parts[0] ?? "") ? deps.stores[parts[0]] : undefined;
    if (!store) return reply(res, 404, "Unknown settings");
    if (parts.length === 2 && parts[1] === "stream") {
      if (req.method !== "GET") return reply(res, 405, "Use GET", { allow: "GET" });
      if (streams >= MAX_STREAMS) return reply(res, 503, "Busy", { connection: "close" });
      const stream = openStream(res);
      const off = store.subscribe((state) => void stream.send(state));
      stream.signal.addEventListener("abort", off, { once: true });
      return;
    }
    if (parts.length !== 1) return reply(res, 404);
    if (req.method === "GET") return json(res, 200, await store.read());
    if (req.method !== "PUT") return reply(res, 405, "Use GET or PUT", { allow: "GET, PUT" });
    const body = await readJson(req, res);
    if (!body) return;
    const v = body.value as { revision?: unknown; values?: unknown } | undefined;
    if (!v || typeof v.revision !== "string" || !("values" in v)) return reply(res, 400, "Send { revision, values }");
    if (store.locked) {
      const now = await store.read();
      const field = (x: unknown) => (x && typeof x === "object" ? (x as Record<string, unknown>)[store.locked!] : undefined);
      if (now.status !== "ready" || !isDeepStrictEqual(field(now.values), field(v.values))) {
        return reply(res, 400, `The ${store.locked} settings can only be changed in the plugin Settings`);
      }
    }
    const out = await store.write(v.revision, v.values);
    const code = { saved: 200, conflict: 409, invalid: 400 }[out.status];
    json(res, code, out);
  }

  async function api(config: WebConfig, url: URL, req: IncomingMessage, res: ServerResponse) {
    // 403 before any route, body read or handler: a wrong Host or a cross-origin page reaches nothing.
    if (!originAllowed(config, req.headers)) return reply(res, 403, "Forbidden");
    let parts: string[];
    try {
      parts = url.pathname.split("/").slice(2).map((p) => decodeURIComponent(p));
    } catch (e) {
      ignore("the 400 reply is the answer to a bad path", e);
      return reply(res, 400, "Bad path");
    }
    const [kind, ...rest] = parts;
    if (kind === "rpc" && rest.length === 1) return rpc(rest[0], req, res);
    if (kind === "sub" && rest.length === 1) return subscription(rest[0], url, req, res);
    if (kind === "stream" && rest.length === 0) return muxOpen(req, res);
    if (kind === "stream" && rest.length === 1) return muxCommand(rest[0], req, res);
    if (kind === "settings" && rest.length >= 1) return settingsRoute(rest, req, res);
    return reply(res, 404);
  }

  async function serveStatic(url: URL, req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "GET" && req.method !== "HEAD") return reply(res, 405, "Use GET", { allow: "GET, HEAD" });
    if (building) return reply(res, 503, "The board web page is building: reload in a moment", { "retry-after": 5 });
    if (buildError) return reply(res, 503, buildError);
    const root = resolve(deps.staticDir);
    let rel: string;
    try {
      rel = decodeURIComponent(url.pathname);
    } catch (e) {
      ignore("the 400 reply is the answer to a bad path", e);
      return reply(res, 400, "Bad path");
    }
    if (rel.includes("\0")) return reply(res, 400, "Bad path");
    const index = join(root, "index.html");
    const indexOk = await stat(index).then((s) => s.isFile(), () => false);
    if (!indexOk) return reply(res, 503, "The board web build is missing: build it, then reload");
    const file = resolve(root, `.${rel}`);
    if (file !== root && !file.startsWith(root + sep)) return reply(res, 403, "Forbidden");
    let target = file;
    const isFile = await stat(target).then((s) => s.isFile(), () => false);
    // A path with no extension is a client route: the page loads and routes it. A missing asset is a 404.
    if (!isFile) {
      if (extname(rel) !== "") return reply(res, 404);
      target = index;
    }
    const data = await readFile(target);
    res.writeHead(200, { "content-type": TYPES[extname(target).toLowerCase()] ?? "application/octet-stream", "content-length": data.length, "cache-control": "no-cache" });
    res.end(req.method === "HEAD" ? undefined : data);
  }

  async function handle(config: WebConfig, req: IncomingMessage, res: ServerResponse) {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://x");
    } catch (e) {
      ignore("the 400 reply is the answer to a bad URL", e);
      return reply(res, 400, "Bad URL");
    }
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return api(config, url, req, res);
    return serveStatic(url, req, res);
  }

  function closeNow(): Promise<void> {
    const old = server;
    server = null;
    running = null;
    address = null;
    if (!old) return Promise.resolve();
    return new Promise<void>((done) => {
      old.close(() => done());
      old.closeAllConnections(); // ends each stream, which aborts its handler signal
    });
  }

  const stop = () => enqueue(closeNow);

  // Starts, restarts or stops the server so it matches the settings; call it again whenever they change.
  function apply(): Promise<void> {
    return enqueue(async () => {
      let config: WebConfig;
      try {
        config = (await deps.settings()).web;
      } catch (e) {
        error = (e as Error).message;
        return;
      }
      if (running && same(running, config)) return;
      await closeNow();
      error = null;
      if (!config.enabled) { buildError = null; return; }
      if (!config.allowPublic && !isPrivateAddress(config.host)) {
        error = `Refused to listen on ${config.host}: it is not a private address. Use a private address or turn on allowPublic`;
        deps.log(`web: ${error}`);
        return;
      }
      startBuild();
      const bare = config.host.trim().replace(/^\[|\]$/g, "");
      const opts = { requestTimeout: REQUEST_TIMEOUT_MS, headersTimeout: HEADERS_TIMEOUT_MS, connectionsCheckingInterval: CHECK_INTERVAL_MS };
      const next = createServer(opts, (req, res) => {
        void handle(config, req, res).catch((e) => {
          deps.log(`web: ${(e as Error).message}`);
          if (!res.headersSent) reply(res, 500);
          else res.end();
        });
      });
      next.on("error", (e) => {
        error = `Cannot listen on ${config.host}:${config.port}: ${(e as Error).message}`;
        deps.log(`web: ${error}`);
        if (server === next) { server = null; running = null; address = null; }
      });
      await new Promise<void>((done) => next.listen(config.port, bare, done).once("error", () => done()));
      if (next.listening) {
        server = next;
        running = config;
        address = authority(config);
        deps.log(`web: listening on ${address}`);
      }
    });
  }

  const status = (): WebBoardStatus => ({ listening: !!server?.listening, address, error: error ?? buildError });
  return { apply, stop, status };
}
