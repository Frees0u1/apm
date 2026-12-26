// The browser side of the web board server (server/web-board.ts): RPC over fetch, subscriptions over EventSource and the
// settings routes. Each factory takes its browser API as an argument, so a test passes fakes and opens no port.
// Kept free of React so Node tests can drive it.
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
export type SubscribeHandle = (() => void) & { readonly ready: Promise<void>; release(): Promise<void> };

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

// The server answers a handler failure with one `{ error }` frame and then closes the stream.
const errorFrame = (event: unknown): string | null => {
  if (!event || typeof event !== "object" || Array.isArray(event)) return null;
  const keys = Object.keys(event);
  const message = (event as { error?: unknown }).error;
  return keys.length === 1 && keys[0] === "error" && typeof message === "string" ? message : null;
};

// One stream at `url`. `ready` resolves on the first event; an error before it (or an error frame) rejects it.
// After the first event, an error closes the stream and goes to `closed`.
function openStream(url: string, EventSourceCtor: EventSourceFactory, onEvent: (event: unknown) => void, onClosed: (error?: Error) => void): SubscribeHandle {
  const source = new EventSourceCtor(url);
  let live = true;
  let opened = false;
  let settle!: { ok(): void; fail(e: Error): void };
  const ready = new Promise<void>((ok, fail) => { settle = { ok, fail }; });
  // A page that never reads `ready` must not log an unhandled rejection; `closed` still reports the error.
  ready.catch(() => undefined);
  const stop = () => { if (!live) return false; live = false; source.close(); return true; };
  const fail = (error: Error) => {
    if (!stop()) return;
    if (!opened) settle.fail(error);
    onClosed(error);
  };
  source.onmessage = (e) => {
    if (!live) return;
    let event: unknown;
    try {
      event = JSON.parse(e.data);
    } catch (err) {
      return fail(new Error(`The board server sent a frame that is not JSON: ${(err as Error).message}`));
    }
    const message = errorFrame(event);
    if (message !== null) return fail(new Error(message));
    if (!opened) { opened = true; settle.ok(); }
    onEvent(event);
  };
  // EventSource would reconnect by itself; the hooks own retry (Retry button, host back online), so a lost stream ends here.
  source.onerror = () => fail(new Error("The board server stream closed"));
  const release = () => { stop(); return Promise.resolve(); };
  return Object.assign(() => void release(), { ready, release });
}

// `GET /api/sub/<name>?input=<json>` as Server-Sent Events: the shape of the SDK's `subscribe`.
export function createSubscribe(EventSourceCtor: EventSourceFactory, base = "") {
  return (method: string, input: unknown, observer: Observer): SubscribeHandle =>
    openStream(`${base}/api/sub/${encodeURIComponent(method)}?input=${encodeURIComponent(JSON.stringify(input ?? {}))}`, EventSourceCtor, (e) => observer.event(e), (error) => observer.closed(error));
}

// ---- Settings ----

export type SettingsRead = { status: "ready"; revision: string; values: unknown } | { status: "invalid"; revision: string; error: string };
export type SettingsWrite = { status: "saved"; revision: string; values: unknown } | { status: "conflict"; error: string } | { status: "invalid"; error: string };

export function createSettingsClient(fetchFn: FetchLike, EventSourceCtor: EventSourceFactory, base = "") {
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
    // The changes of one store. `onClosed` runs once when the stream ends or fails.
    watch(id: string, onState: (state: SettingsRead) => void, onClosed: (error?: Error) => void): () => void {
      return openStream(`${url(id)}/stream`, EventSourceCtor, (e) => onState(e as SettingsRead), onClosed);
    },
  };
}
