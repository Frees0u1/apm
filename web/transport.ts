// The browser side of the web board server (server/web-board.ts): RPC over fetch, every subscription over ONE multiplexed
// event stream, and the settings routes. A browser opens at most 6 connections to one origin and the server speaks plain
// HTTP/1.1, so a stream for each subscription would leave no connection for the RPC calls. Each factory takes its browser
// API as an argument, so a test passes fakes and opens no port. Kept free of React so Node tests can drive it.
import { ignore } from "../shared/ignore.mjs";

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export type EventSourceLike = {
  onmessage: ((e: { data: string }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  close(): void;
};
export type EventSourceFactory = new (url: string) => EventSourceLike;

type Observer = { event(event: unknown): void; closed(error?: Error): void };
type SubscribeHandle = (() => void) & { readonly ready: Promise<void>; release(): Promise<void> };

// The text of a failed reply, or the status when the reply has none.
const failure = (status: number, text: string) => new Error(text.trim() || `HTTP ${status}`);

const parse = (text: string): unknown => {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch (e) {
    ignore("a body that is not JSON is plain text: the callers read the text instead", e);
    return undefined;
  }
};

// `POST /api/rpc/<name>` with the input as JSON; a reply that is not 2xx rejects with the reply text.
export function createInvoke(fetchFn: FetchLike, base = "") {
  return async (method: string, input?: unknown): Promise<unknown> => {
    const res = await fetchFn(`${base}/api/rpc/${encodeURIComponent(method)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input ?? {}),
    });
    const text = await res.text();
    if (!res.ok) throw failure(res.status, text);
    return parse(text);
  };
}

// ---- The multiplexed stream ----

type Spec = { name?: string; input?: unknown; settings?: string };
type Sub = { spec: Spec; posted: boolean; opened: boolean; onEvent(event: unknown): void; onClosed(error?: Error): void; ok(): void; fail(error: Error): void };

// `GET /api/stream` opens the stream; its first frame names the session. `POST /api/stream/<session>` adds or removes one
// subscription. A frame is `{ id, event }`, `{ id, error }` or `{ id, closed: true }`. The stream opens with the first
// subscription and closes with the last. For each subscription, `ready` resolves on its first event; an error before it
// rejects `ready`. After it, an error goes to `closed`. When the stream itself is lost, every subscription ends with that
// error (the hooks own retry); the next subscription opens a new stream.
export function createMux(EventSourceCtor: EventSourceFactory, fetchFn: FetchLike, base = "") {
  let source: EventSourceLike | null = null;
  let session: string | null = null;
  const subs = new Map<string, Sub>();
  let counter = 0;

  const end = (id: string, error?: Error) => {
    const sub = subs.get(id);
    if (!sub) return;
    subs.delete(id);
    if (!sub.opened) { if (error) sub.fail(error); else sub.ok(); }
    sub.onClosed(error);
  };

  const closeSource = () => {
    source?.close();
    source = null;
    session = null;
  };

  // A lost stream ends every subscription. The hooks decide about retry.
  const shutdown = (error: Error) => {
    closeSource();
    for (const id of [...subs.keys()]) end(id, error);
  };

  // The commands go one after the other: a remove that overtook its add on another connection would leave the
  // subscription running on the server until the stream closes.
  let queue: Promise<unknown> = Promise.resolve();
  const post = (body: unknown) => {
    const url = `${base}/api/stream/${session}`;
    const sent = queue.then(() => fetchFn(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
    queue = sent.catch((e) => ignore("the caller of post reads the failure", e));
    return sent;
  };

  const send = (id: string, sub: Sub) => {
    if (sub.posted || !session) return;
    sub.posted = true;
    post({ add: { id, ...sub.spec } }).then(
      async (res) => { if (!res.ok) end(id, failure(res.status, await res.text())); },
      (e) => end(id, e instanceof Error ? e : new Error(String(e))),
    );
  };

  const connect = () => {
    const es = new EventSourceCtor(`${base}/api/stream`);
    source = es;
    es.onmessage = (e) => {
      if (source !== es) return;
      let frame: { session?: unknown; id?: unknown; event?: unknown; error?: unknown; closed?: unknown };
      try {
        frame = JSON.parse(e.data);
      } catch (err) {
        return shutdown(new Error(`The board server sent a frame that is not JSON: ${(err as Error).message}`));
      }
      if (typeof frame.session === "string") {
        session = frame.session;
        for (const [id, sub] of subs) send(id, sub);
        return;
      }
      const id = typeof frame.id === "string" ? frame.id : null;
      const sub = id ? subs.get(id) : undefined;
      if (!id || !sub) return;
      if (typeof frame.error === "string") return end(id, new Error(frame.error));
      if (frame.closed === true) return end(id);
      if (!sub.opened) { sub.opened = true; sub.ok(); }
      sub.onEvent(frame.event);
    };
    // EventSource would reconnect by itself, into a new session that knows no subscription: a lost stream ends here.
    es.onerror = () => { if (source === es) shutdown(new Error("The board server stream closed")); };
  };

  const subscribeSpec = (spec: Spec, onEvent: (event: unknown) => void, onClosed: (error?: Error) => void): SubscribeHandle => {
    const id = `s${++counter}`;
    let settle!: { ok(): void; fail(e: Error): void };
    const ready = new Promise<void>((ok, fail) => { settle = { ok, fail }; });
    // A page that never reads `ready` must not log an unhandled rejection; `closed` still reports the error.
    ready.catch(() => undefined);
    const sub: Sub = { spec, posted: false, opened: false, onEvent, onClosed, ok: () => settle.ok(), fail: (e) => settle.fail(e) };
    subs.set(id, sub);
    if (!source) connect();
    else send(id, sub);
    const release = () => {
      if (subs.delete(id) && session && sub.posted) post({ remove: id }).catch((e) => ignore("the stream may be gone; the server drops its subscriptions when the stream closes", e));
      // A subscription that is replaced (its input changed) releases first and subscribes next, in the same turn.
      queueMicrotask(() => { if (subs.size === 0) closeSource(); });
      return Promise.resolve();
    };
    return Object.assign(() => void release(), { ready, release });
  };

  return {
    // The shape of the SDK's `subscribe`.
    subscribe: (method: string, input: unknown, observer: Observer): SubscribeHandle =>
      subscribeSpec({ name: method, input: input ?? {} }, (e) => observer.event(e), (error) => observer.closed(error)),
    // The changes of one settings store, on the same stream. `onClosed` runs once when the stream ends or fails.
    watchSettings: (id: string, onState: (state: SettingsRead) => void, onClosed: (error?: Error) => void): (() => void) =>
      subscribeSpec({ settings: id }, (e) => onState(e as SettingsRead), onClosed),
  };
}

type Mux = ReturnType<typeof createMux>;

// ---- Settings ----

export type SettingsRead = { status: "ready"; revision: string; values: unknown } | { status: "invalid"; revision: string; error: string };
type SettingsWrite = { status: "saved"; revision: string; values: unknown } | { status: "conflict"; error: string } | { status: "invalid"; error: string };

export function createSettingsClient(fetchFn: FetchLike, mux: Pick<Mux, "watchSettings">, base = "") {
  const url = (id: string) => `${base}/api/settings/${encodeURIComponent(id)}`;
  return {
    async read(id: string): Promise<SettingsRead> {
      const res = await fetchFn(url(id));
      const text = await res.text();
      if (!res.ok) throw failure(res.status, text);
      return parse(text) as SettingsRead;
    },
    // 409 is a conflict (the revision is stale) and 400 is invalid values (or a refused key); both come back as a result,
    // not as a throw, so the hook can show the text. Any other status throws.
    async write(id: string, revision: string, values: unknown): Promise<SettingsWrite> {
      const res = await fetchFn(url(id), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ revision, values }) });
      const text = await res.text();
      if (res.ok) return parse(text) as SettingsWrite;
      const body = parse(text) as { error?: unknown } | undefined;
      const error = typeof body?.error === "string" ? body.error : text.trim() || `HTTP ${res.status}`;
      if (res.status === 409) return { status: "conflict", error };
      if (res.status === 400) return { status: "invalid", error };
      throw failure(res.status, text);
    },
    watch: (id: string, onState: (state: SettingsRead) => void, onClosed: (error?: Error) => void) => mux.watchSettings(id, onState, onClosed),
  };
}
