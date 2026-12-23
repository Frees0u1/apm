// The GitHub webhook listener (docs/board.md "Live updates"): an HTTP server on this host that GitHub reaches through a
// reverse proxy or tunnel the maintainer runs. A delivery is only a hint that something changed: it never carries data
// the board trusts, it makes the board refetch and the engines tick early. Polling stays as the fallback.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer as httpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WEBHOOK_EVENTS, type Settings } from "../shared/contracts.ts";
import { ignore } from "../shared/ignore.mjs";
import { sameName } from "../shared/helpers.mjs";

// Events that can change a card, a column or a PR summary. Everything else is acknowledged and ignored.
export const WATCHED_EVENTS = new Set<string>(WEBHOOK_EVENTS);
export const MAX_BODY = 2 * 1024 * 1024;
// Limits that keep a slow, large or repeated request cheap: the whole request and its headers must arrive in time, at
// most MAX_IN_FLIGHT requests are read at once, and a signed delivery whose signature was seen inside DELIVERY_TTL_MS
// is answered 202 and dropped (at most DELIVERY_MAX signatures are kept, oldest first out). The signature covers the
// body, so a replayed body is caught whatever X-GitHub-Delivery says; the header itself is not signed.
export const REQUEST_TIMEOUT_MS = 10_000;
export const HEADERS_TIMEOUT_MS = 5_000;
// Node checks the two timeouts only on this timer (30 s by default), so a slow request would hold its slot far longer.
export const CHECK_INTERVAL_MS = 1_000;
export const MAX_IN_FLIGHT = 16;
export const DELIVERY_TTL_MS = 10 * 60_000;
export const DELIVERY_MAX = 1000;
// A push or PR update emits a burst of check and status deliveries within 1-2 s. Deliveries for one repository inside
// this window become one change (one board refresh, one engine nudge); each delivery is still recorded in the status.
export const COALESCE_MS = 750;
// The recent-activity ring keeps the newest verified deliveries for board repositories, for the status panel.
export const RECENT_MAX = 25;

// GitHub's X-Hub-Signature-256: "sha256=" + HMAC-SHA256 of the raw body keyed by the secret, compared in constant time.
export function signatureOk(secret: string, body: Buffer, header: string | undefined): boolean {
  if (!secret || !header) return false;
  const want = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const got = Buffer.from(header);
  return got.length === want.length && timingSafeEqual(got, want);
}

// A fresh signing secret: 256 random bits as 64 hex characters.
export const newWebhookSecret = (): string => randomBytes(32).toString("hex");

export type WebhookConfig = Settings["webhook"];
// One board repository's delivery health: when GitHub last reached it with an update-driving delivery, and what kind.
// Both are null until the first such delivery, so a newly added repository reads "no delivery yet".
export type RepoDelivery = { repo: string; lastDelivery: number | null; lastEvent: string | null };
// One verified delivery for a board repository: target is the issue or pull request number, when the payload names one.
export type ActivityEntry = { repo: string; event: string; target: number | null; at: number };
export type WebhookStatus = {
  listening: boolean; address: string | null; error: string | null; lastDelivery: number | null; lastRejected: number | null;
  repos: RepoDelivery[]; recent: ActivityEntry[];
};
export type WebhookDeps = {
  settings(): Promise<Pick<Settings, "repos" | "webhook">>;
  // Deliveries for one of the board's repositories that may change what the board shows, coalesced per repository
  // over the window below. events holds the distinct event names in arrival order.
  // opts.signal is true when any delivery in the burst can clear an engine wait (isSignal).
  onChange(repo: string, events: string[], opts?: { signal: boolean }): void;
  now(): number;
  log(message: string): void;
  // How long one repository's deliveries coalesce (default COALESCE_MS), with injectable timers for tests.
  coalesceMs?: number;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
  // The HTTP server factory; tests pass a fake so no test opens a real port.
  createServer?: (opts: ServerOptions, handler: (req: IncomingMessage, res: ServerResponse) => void) => Listener;
};

// The timeouts the listener sets on its HTTP server (node:http's own options).
export type ServerOptions = { requestTimeout: number; headersTimeout: number; connectionsCheckingInterval: number };

// The part of node:http's Server the listener uses.
export type Listener = {
  readonly listening: boolean;
  listen(port: number, host: string, done: () => void): Listener;
  on(event: "error", fn: (e: Error) => void): Listener;
  once(event: "error", fn: (e: Error) => void): Listener;
  close(done: () => void): void;
  closeAllConnections(): void;
};

// The issue or pull request number a delivery is about, or null for repository-level events (label, status, ping).
function targetOf(payload: unknown): number | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as {
    issue?: { number?: unknown }; pull_request?: { number?: unknown };
    check_suite?: { pull_requests?: unknown }; workflow_run?: { pull_requests?: unknown };
  };
  for (const n of [p.issue?.number, p.pull_request?.number]) {
    if (typeof n === "number" && Number.isInteger(n)) return n;
  }
  for (const suite of [p.check_suite, p.workflow_run]) {
    const prs = (suite as { pull_requests?: unknown } | undefined)?.pull_requests;
    const first = Array.isArray(prs) ? (prs[0] as { number?: unknown } | undefined)?.number : undefined;
    if (typeof first === "number" && Number.isInteger(first)) return first;
  }
  return null;
}

// A delivery that can clear an engine wait (workflow/spec/engine.md "Waits"): an issue or pull request closed, or a
// check suite or workflow run completed on the default branch or on a pull request's head. The engine refreshes on it
// within seconds instead of the per-minute limit. The payload is only a hint: the tick re-reads GitHub.
export function isSignal(event: string, payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const p = payload as { action?: unknown; repository?: { default_branch?: unknown } } & Record<string, unknown>;
  if (event === "issues" || event === "pull_request") return p.action === "closed";
  if (event !== "check_suite" && event !== "workflow_run") return false;
  if (p.action !== "completed") return false;
  const run = p[event] as { head_branch?: unknown; pull_requests?: unknown } | undefined;
  if (!run) return false;
  const onPr = Array.isArray(run.pull_requests) && run.pull_requests.length > 0;
  const def = p.repository?.default_branch;
  return onPr || (typeof def === "string" && def !== "" && run.head_branch === def);
}

const same = (a: WebhookConfig, b: WebhookConfig) => a.enabled === b.enabled && a.host === b.host && a.port === b.port && a.path === b.path && a.secret === b.secret;

export function createWebhook(deps: WebhookDeps) {
  const createServer = deps.createServer ?? ((opts, handler) => httpServer(opts, handler));
  let server: Listener | null = null;
  let running: WebhookConfig | null = null;
  let error: string | null = null;
  let address: string | null = null;
  let lastDelivery: number | null = null;
  // When a delivery last failed the signature check (the GitHub webhook signs with another secret).
  let lastRejected: number | null = null;
  // Board repositories from the last settings read, and each one's delivery health (keyed lowercase: GitHub names are case-insensitive).
  let lastRepos: string[] = [];
  const health = new Map<string, { lastDelivery: number; lastEvent: string }>();
  // Repositories with a verified delivery since the listener started (lowercase): only those are known to be reached.
  const live = new Set<string>();
  // Newest verified board-repository delivery first, capped at RECENT_MAX.
  const recent: ActivityEntry[] = [];
  // One pending coalesced change per repository that had a delivery inside the window.
  const pending = new Map<string, { timer: unknown; events: string[]; signal: boolean }>();
  const coalesceMs = deps.coalesceMs ?? COALESCE_MS;
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  // Serialize start/restart/stop transitions so overlapping settings updates cannot race and leak a server.
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (fn: () => Promise<void>) => (queue = queue.then(fn, fn));

  const reply = (res: ServerResponse, code: number, text = "", headers: Record<string, string | number> = {}) => {
    res.writeHead(code, { "content-type": "text/plain", "content-length": Buffer.byteLength(text), ...headers });
    res.end(text);
  };

  async function readBody(req: IncomingMessage): Promise<Buffer | null> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) return null;
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
  }

  // Bumped whenever the listener closes: a request that was mid-flight on an older listener must not queue a change.
  let epoch = 0;

  // Requests being read now, and the signatures of recent signed deliveries (insertion order, oldest first) with when each arrived.
  let inFlight = 0;
  const deliveries = new Map<string, number>();

  // True when this signature was already seen inside the window; otherwise records it.
  function repeated(id: string): boolean {
    const at = deps.now();
    for (const [key, seen] of deliveries) {
      if (at - seen < DELIVERY_TTL_MS) break; // insertion order is arrival order: the rest are newer
      deliveries.delete(key);
    }
    if (deliveries.has(id)) return true;
    deliveries.set(id, at);
    while (deliveries.size > DELIVERY_MAX) deliveries.delete(deliveries.keys().next().value as string);
    return false;
  }

  async function handle(config: WebhookConfig, req: IncomingMessage, res: ServerResponse) {
    const born = epoch;
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://x").pathname;
    } catch (e) {
      ignore("the 400 reply is the answer to a bad URL", e);
      return reply(res, 400, "Bad URL");
    }
    if (pathname !== config.path) return reply(res, 404);
    if (req.method !== "POST") return reply(res, 405);
    // A declared size above the limit is refused before the body is read; readBody still caps a wrong header.
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY) return reply(res, 413, "Payload too large", { connection: "close" });
    if (inFlight >= MAX_IN_FLIGHT) return reply(res, 503, "Busy", { connection: "close" });
    inFlight++;
    let body: Buffer | null;
    try {
      body = await readBody(req);
    } finally {
      inFlight--;
    }
    if (!body) return reply(res, 413, "Payload too large", { connection: "close" });
    await accept(config, req, res, body, born);
  }

  async function accept(config: WebhookConfig, req: IncomingMessage, res: ServerResponse, body: Buffer, born: number) {
    // The secret is the only credential: nothing is read from an unsigned delivery.
    const sig = req.headers["x-hub-signature-256"];
    if (!signatureOk(config.secret, body, typeof sig === "string" ? sig : undefined)) {
      lastRejected = deps.now();
      return reply(res, 401, "Bad signature");
    }
    // The key is the verified signature, which covers the body: a replay with another or no X-GitHub-Delivery is caught too.
    // Only a signed delivery records its key, so an unsigned request cannot block a real one.
    if (repeated(sig as string)) return reply(res, 202, "Duplicate delivery");
    lastDelivery = deps.now();
    const rawEvent = req.headers["x-github-event"];
    const event = typeof rawEvent === "string" ? rawEvent : "";
    if (event === "ping") return reply(res, 200, "pong");
    if (!WATCHED_EVENTS.has(event)) return reply(res, 202, "Ignored event");
    let payload: unknown;
    try {
      payload = JSON.parse(body.toString("utf8"));
    } catch (e) {
      ignore("the 400 reply is the answer to a body that is not JSON", e);
      return reply(res, 400, "Not JSON");
    }
    const repo = String((payload as { repository?: { full_name?: unknown } }).repository?.full_name ?? "");
    const boards = (await deps.settings()).repos;
    lastRepos = boards;
    const known = boards.find((r) => sameName(r, repo));
    if (!known) return reply(res, 202, "Not a board repository");
    if (born !== epoch) return reply(res, 202, "Listener closed"); // stop() or a settings change ran while this was read
    // Recorded per delivery; the change itself waits for the rest of the burst (below).
    const at = deps.now();
    health.set(known.toLowerCase(), { lastDelivery: at, lastEvent: event });
    live.add(known.toLowerCase());
    recent.unshift({ repo: known, event, target: targetOf(payload), at });
    if (recent.length > RECENT_MAX) recent.length = RECENT_MAX;
    let entry = pending.get(known);
    if (!entry) {
      const fresh = { timer: null as unknown, events: [] as string[], signal: false };
      pending.set(known, fresh);
      fresh.timer = setTimer(() => {
        pending.delete(known);
        deps.onChange(known, fresh.events, { signal: fresh.signal });
      }, coalesceMs);
      entry = fresh;
    }
    // The burst names each distinct `event.action` (the bare event when the payload has no action): the board maps it to lists.
    if (isSignal(event, payload)) entry.signal = true;
    const action = (payload as { action?: unknown }).action;
    const key = typeof action === "string" && action ? `${event}.${action}` : event;
    if (!entry.events.includes(key)) entry.events.push(key);
    reply(res, 202, "OK");
  }

  function closeNow(): Promise<void> {
    const old = server;
    epoch++;
    server = null;
    running = null;
    address = null;
    live.clear();
    if (!old) return Promise.resolve();
    return new Promise<void>((done) => {
      old.close(() => done());
      old.closeAllConnections();
    });
  }

  function stop(): Promise<void> {
    return enqueue(async () => {
      // A pending burst hint is dropped: with no listener the board is back on polling.
      for (const entry of pending.values()) clearTimer(entry.timer);
      pending.clear();
      await closeNow();
    });
  }

  // Starts, restarts or stops the listener so it matches the settings; call it again whenever they change.
  function apply(): Promise<void> {
    return enqueue(async () => {
      let config: WebhookConfig;
      try {
        const seen = await deps.settings();
        config = seen.webhook;
        lastRepos = seen.repos;
      } catch (e) {
        error = (e as Error).message;
        return;
      }
      // A repository taken off the board keeps no pending hint behind.
      for (const [repo, entry] of pending) {
        if (!lastRepos.some((r) => sameName(r, repo))) {
          clearTimer(entry.timer);
          pending.delete(repo);
        }
      }
      if (running && same(running, config)) return;
      await closeNow();
      error = null;
      if (!config.enabled) return;
      const opts = { requestTimeout: REQUEST_TIMEOUT_MS, headersTimeout: HEADERS_TIMEOUT_MS, connectionsCheckingInterval: CHECK_INTERVAL_MS };
      const next = createServer(opts, (req, res) => {
        void handle(config, req, res).catch((e) => {
          deps.log(`webhook: ${(e as Error).message}`);
          if (!res.headersSent) reply(res, 500);
        });
      });
      next.on("error", (e) => {
        error = `Cannot listen on ${config.host}:${config.port}: ${(e as Error).message}`;
        deps.log(`webhook: ${error}`);
        if (server === next) { server = null; running = null; address = null; }
      });
      await new Promise<void>((done) => next.listen(config.port, config.host, done).once("error", () => done()));
      if (next.listening) {
        server = next;
        running = config;
        address = `${config.host}:${config.port}${config.path}`;
        deps.log(`webhook: listening on ${address}`);
      }
    });
  }

  const status = (): WebhookStatus => ({
    listening: !!server?.listening, address, error, lastDelivery, lastRejected,
    repos: lastRepos.map((repo) => ({ repo, ...(health.get(repo.toLowerCase()) ?? { lastDelivery: null, lastEvent: null }) })),
    recent: [...recent],
  });
  // True while the listener is up and this repository has had a verified delivery since it started.
  const liveFor = (repo: string) => !!server?.listening && live.has(repo.toLowerCase());
  return { apply, stop, status, liveFor };
}
