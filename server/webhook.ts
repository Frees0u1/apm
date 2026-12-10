// The GitHub webhook listener (docs/board.md "Live updates"): an HTTP server on this host that GitHub reaches through a
// reverse proxy or tunnel the maintainer runs. A delivery is only a hint that something changed: it never carries data
// the board trusts, it makes the board refetch and the engines tick early. Polling stays as the fallback.
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer as httpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Settings } from "../shared/contracts.ts";

// Events that can change a card, a column or a PR summary. Everything else is acknowledged and ignored.
export const WATCHED_EVENTS = new Set([
  "issues", "issue_comment", "label", "pull_request", "pull_request_review", "pull_request_review_comment",
  "pull_request_review_thread", "check_run", "check_suite", "status", "workflow_run",
]);
const MAX_BODY = 2 * 1024 * 1024;

// GitHub's X-Hub-Signature-256: "sha256=" + HMAC-SHA256 of the raw body keyed by the secret, compared in constant time.
export function signatureOk(secret: string, body: Buffer, header: string | undefined): boolean {
  if (!secret || !header) return false;
  const want = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const got = Buffer.from(header);
  return got.length === want.length && timingSafeEqual(got, want);
}

export type WebhookConfig = Settings["webhook"];
export type WebhookStatus = { listening: boolean; address: string | null; error: string | null; lastDelivery: number | null };
export type WebhookDeps = {
  settings(): Promise<Pick<Settings, "repos" | "webhook">>;
  // A delivery for one of the board's repositories that may change what the board shows.
  onChange(repo: string, event: string): void;
  now(): number;
  log(message: string): void;
  // The HTTP server factory; tests pass a fake so no test opens a real port.
  createServer?: (handler: (req: IncomingMessage, res: ServerResponse) => void) => Listener;
};

// The part of node:http's Server the listener uses.
export type Listener = {
  readonly listening: boolean;
  listen(port: number, host: string, done: () => void): Listener;
  on(event: "error", fn: (e: Error) => void): Listener;
  once(event: "error", fn: (e: Error) => void): Listener;
  close(done: () => void): void;
  closeAllConnections(): void;
};

const same = (a: WebhookConfig, b: WebhookConfig) => a.enabled === b.enabled && a.host === b.host && a.port === b.port && a.path === b.path && a.secret === b.secret;

export function createWebhook(deps: WebhookDeps) {
  const createServer = deps.createServer ?? ((handler) => httpServer(handler));
  let server: Listener | null = null;
  let running: WebhookConfig | null = null;
  let error: string | null = null;
  let address: string | null = null;
  let lastDelivery: number | null = null;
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

  async function handle(config: WebhookConfig, req: IncomingMessage, res: ServerResponse) {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://x").pathname;
    } catch {
      return reply(res, 400, "Bad URL");
    }
    if (pathname !== config.path) return reply(res, 404);
    if (req.method !== "POST") return reply(res, 405);
    const body = await readBody(req);
    if (!body) return reply(res, 413, "Payload too large", { connection: "close" });
    // The secret is the only credential: nothing is read from an unsigned delivery.
    const sig = req.headers["x-hub-signature-256"];
    if (!signatureOk(config.secret, body, typeof sig === "string" ? sig : undefined)) return reply(res, 401, "Bad signature");
    lastDelivery = deps.now();
    const rawEvent = req.headers["x-github-event"];
    const event = typeof rawEvent === "string" ? rawEvent : "";
    if (event === "ping") return reply(res, 200, "pong");
    if (!WATCHED_EVENTS.has(event)) return reply(res, 202, "Ignored event");
    let repo = "";
    try {
      repo = String((JSON.parse(body.toString("utf8")) as { repository?: { full_name?: unknown } }).repository?.full_name ?? "");
    } catch {
      return reply(res, 400, "Not JSON");
    }
    const boards = (await deps.settings()).repos;
    const known = boards.find((r) => r.toLowerCase() === repo.toLowerCase());
    if (!known) return reply(res, 202, "Not a board repository");
    deps.onChange(known, event);
    reply(res, 202, "OK");
  }

  function closeNow(): Promise<void> {
    const old = server;
    server = null;
    running = null;
    address = null;
    if (!old) return Promise.resolve();
    return new Promise<void>((done) => {
      old.close(() => done());
      old.closeAllConnections();
    });
  }

  function stop(): Promise<void> {
    return enqueue(closeNow);
  }

  // Starts, restarts or stops the listener so it matches the settings; call it again whenever they change.
  function apply(): Promise<void> {
    return enqueue(async () => {
      let config: WebhookConfig;
      try {
        config = (await deps.settings()).webhook;
      } catch (e) {
        error = (e as Error).message;
        return;
      }
      if (running && same(running, config)) return;
      await closeNow();
      error = null;
      if (!config.enabled) return;
      const next = createServer((req, res) => {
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

  const status = (): WebhookStatus => ({ listening: !!server?.listening, address, error, lastDelivery });
  return { apply, stop, status };
}
