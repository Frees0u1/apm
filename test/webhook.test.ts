// The GitHub webhook listener: signed deliveries for a board repository become one change; everything else is refused
// or ignored; the listener follows the settings (docs/board.md "Live updates").
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import test from "node:test";
import { settingsSchema } from "../shared/contracts.ts";
import { createWebhook, signatureOk, type Listener } from "../server/webhook.ts";

const sign = (secret: string, body: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
type Reply = { status: number; body: string };

// A fake network: servers "listen" in a table, a request calls the listening handler directly. No test opens a real
// port (CONTRIBUTING.md "Tests"): a port in `taken` fails to listen with EADDRINUSE, a request to no listener rejects.
function fakeNet() {
  const open = new Map<string, Handler>();
  const taken = new Set<number>();
  const createServer = (handler: Handler): Listener => {
    const events = new EventEmitter();
    let at: string | null = null;
    const server: Listener = {
      get listening() { return at !== null; },
      listen(port, host, done) {
        const key = `${host}:${port}`;
        queueMicrotask(() => {
          if (taken.has(port) || open.has(key)) {
            events.emit("error", Object.assign(new Error(`listen EADDRINUSE: address already in use ${key}`), { code: "EADDRINUSE" }));
            return;
          }
          at = key;
          open.set(key, handler);
          done();
        });
        return server;
      },
      on(event, fn) { events.on(event, fn); return server; },
      once(event, fn) { events.once(event, fn); return server; },
      close(done) { if (at) open.delete(at); at = null; queueMicrotask(done); },
      closeAllConnections() {},
    };
    return server;
  };
  const request = (address: string, { method = "GET", path = "/apm/webhook", headers = {}, body = "" }: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new Promise<Reply>((ok, fail) => {
      const handler = open.get(address);
      if (!handler) return fail(new Error(`connect ECONNREFUSED ${address}`));
      const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), { method, url: path, headers }) as unknown as IncomingMessage;
      let status = 0;
      const res = {
        headersSent: false,
        writeHead(code: number) { status = code; res.headersSent = true; return res; },
        end(text = "") { ok({ status, body: String(text) }); return res; },
      };
      handler(req, res as unknown as ServerResponse);
    });
  return { createServer, taken, request };
}

async function setup(patch: Record<string, unknown> = {}) {
  const net = fakeNet();
  let settings = settingsSchema.parse({ repos: ["Acme/Web"], webhook: { enabled: true, port: 8787, secret: "s3cret", ...patch } });
  const changes: string[] = [];
  const hook = createWebhook({ settings: async () => settings, onChange: (repo, event) => changes.push(`${repo}:${event}`), now: () => 1000, log: () => {}, createServer: net.createServer });
  await hook.apply();
  const address = `127.0.0.1:${settings.webhook.port}`;
  const post = (body: string, event: string, secret: string | null = "s3cret", path = "/apm/webhook") =>
    net.request(address, { method: "POST", path, body, headers: { "x-github-event": event, ...(secret === null ? {} : { "x-hub-signature-256": sign(secret, body) }) } });
  return { hook, changes, post, net, address, set: (next: typeof settings) => { settings = next; } };
}

test("signatureOk accepts only the HMAC of the exact body under the secret", () => {
  const body = Buffer.from('{"a":1}');
  assert.equal(signatureOk("k", body, sign("k", '{"a":1}')), true);
  assert.equal(signatureOk("k", body, sign("other", '{"a":1}')), false);
  assert.equal(signatureOk("k", body, sign("k", '{"a":2}')), false);
  assert.equal(signatureOk("k", body, undefined), false);
  assert.equal(signatureOk("", body, sign("", '{"a":1}')), false);
});

test("settings: enabling the listener needs a secret; defaults are off", () => {
  assert.equal(settingsSchema.parse({}).webhook.enabled, false);
  assert.equal(settingsSchema.safeParse({ webhook: { enabled: true } }).success, false);
  assert.equal(settingsSchema.safeParse({ webhook: { enabled: true, secret: "x", path: "no-slash" } }).success, false);
  assert.equal(settingsSchema.parse({ webhook: { enabled: true, secret: "x" } }).webhook.port, 8787);
});

test("a signed delivery for a board repository reports one change, whatever the repository's case", async () => {
  const t = await setup();
  try {
    const res = await t.post(JSON.stringify({ repository: { full_name: "acme/web" } }), "issues");
    assert.equal(res.status, 202);
    assert.deepEqual(t.changes, ["Acme/Web:issues"]);
    assert.equal(t.hook.status().lastDelivery, 1000);
  } finally { await t.hook.stop(); }
});

test("an unsigned or wrongly signed delivery is refused and reports nothing", async () => {
  const t = await setup();
  try {
    const body = JSON.stringify({ repository: { full_name: "Acme/Web" } });
    assert.equal((await t.post(body, "issues", null)).status, 401);
    assert.equal((await t.post(body, "issues", "wrong")).status, 401);
    assert.deepEqual(t.changes, []);
  } finally { await t.hook.stop(); }
});

test("ping is answered; other repositories, unwatched events, other paths and methods change nothing", async () => {
  const t = await setup();
  try {
    assert.equal((await t.post("{}", "ping")).status, 200);
    assert.equal((await t.post(JSON.stringify({ repository: { full_name: "other/repo" } }), "issues")).status, 202);
    assert.equal((await t.post(JSON.stringify({ repository: { full_name: "Acme/Web" } }), "star")).status, 202);
    assert.equal((await t.post("{}", "issues", "s3cret", "/apm/webhook/x")).status, 404);
    assert.equal((await t.net.request(t.address)).status, 405);
    assert.equal((await t.post("not json", "issues")).status, 400);
    assert.deepEqual(t.changes, []);
  } finally { await t.hook.stop(); }
});

test("the listener follows the settings: off stops it, a new port moves it, a taken port is reported", async () => {
  const t = await setup();
  try {
    assert.equal(t.hook.status().listening, true);
    t.set(settingsSchema.parse({ repos: ["Acme/Web"], webhook: { enabled: true, port: 9001, secret: "s3cret" } }));
    await t.hook.apply();
    assert.equal((await t.net.request("127.0.0.1:9001")).status, 405);
    await assert.rejects(t.net.request(t.address));
    t.net.taken.add(9002);
    t.set(settingsSchema.parse({ repos: ["Acme/Web"], webhook: { enabled: true, port: 9002, secret: "s3cret" } }));
    await t.hook.apply();
    assert.equal(t.hook.status().listening, false);
    assert.match(t.hook.status().error ?? "", /Cannot listen on 127\.0\.0\.1:9002: .*EADDRINUSE/);
    t.set(settingsSchema.parse({ repos: ["Acme/Web"] }));
    await t.hook.apply();
    assert.deepEqual(t.hook.status(), { listening: false, address: null, error: null, lastDelivery: null });
  } finally { await t.hook.stop(); }
});

test("overlapping apply calls serialize without racing or leaking a listener", async () => {
  const net = fakeNet();
  let settings = settingsSchema.parse({ repos: ["Acme/Web"], webhook: { enabled: true, port: 9001, secret: "s3cret" } });
  let reads = 0;
  const hook = createWebhook({
    settings: async () => {
      reads++;
      await new Promise((ok) => setTimeout(ok, reads === 1 ? 25 : 0));
      return settings;
    },
    onChange: () => {},
    now: () => 1000,
    log: () => {},
    createServer: net.createServer,
  });
  try {
    const first = hook.apply();
    settings = settingsSchema.parse({ repos: ["Acme/Web"], webhook: { enabled: true, port: 9002, secret: "s3cret" } });
    const second = hook.apply();
    await Promise.all([first, second]);
    assert.equal(hook.status().listening, true);
    assert.equal(hook.status().address, "127.0.0.1:9002/apm/webhook");
    assert.equal((await net.request("127.0.0.1:9002")).status, 405);
    await assert.rejects(net.request("127.0.0.1:9001"));
  } finally { await hook.stop(); }
});

test("payloads larger than 2 MB are rejected with 413", async () => {
  const t = await setup();
  try {
    const huge = "x".repeat(2 * 1024 * 1024 + 16);
    const res = await t.post(huge, "issues", null);
    assert.equal(res.status, 413);
    assert.deepEqual(t.changes, []);
  } finally { await t.hook.stop(); }
});
