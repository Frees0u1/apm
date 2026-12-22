// The GitHub webhook listener: signed deliveries for a board repository become one change per repository burst, with
// per-repository health and recent activity recorded per delivery; everything else is refused or ignored; the listener
// follows the settings (docs/board.md "Live updates").
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import test from "node:test";
import { settingsSchema } from "../shared/contracts.ts";
import {
  CHECK_INTERVAL_MS, createWebhook, DELIVERY_MAX, DELIVERY_TTL_MS, HEADERS_TIMEOUT_MS, isSignal, MAX_BODY, MAX_IN_FLIGHT, REQUEST_TIMEOUT_MS,
  signatureOk, type Listener, type ServerOptions,
} from "../server/webhook.ts";

const sign = (secret: string, body: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
type Reply = { status: number; body: string };

// A fake network: servers "listen" in a table, a request calls the listening handler directly. No test opens a real
// port (CONTRIBUTING.md "Tests"): a port in `taken` fails to listen with EADDRINUSE, a request to no listener rejects.
function fakeNet() {
  const open = new Map<string, Handler>();
  const taken = new Set<number>();
  const serverOpts: ServerOptions[] = [];
  const createServer = (opts: ServerOptions, handler: Handler): Listener => {
    serverOpts.push(opts);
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
  // stream: a body that the test feeds or never ends (a request held in flight); reads counts the chunks pulled from it.
  const request = (address: string, { method = "GET", path = "/apm/webhook", headers = {}, body = "", stream }: { method?: string; path?: string; headers?: Record<string, string>; body?: string; stream?: Readable } = {}) =>
    new Promise<Reply>((ok, fail) => {
      const handler = open.get(address);
      if (!handler) return fail(new Error(`connect ECONNREFUSED ${address}`));
      const req = Object.assign(stream ?? Readable.from(body ? [Buffer.from(body)] : []), { method, url: path, headers }) as unknown as IncomingMessage;
      let status = 0;
      const res = {
        headersSent: false,
        writeHead(code: number) { status = code; res.headersSent = true; return res; },
        end(text = "") { ok({ status, body: String(text) }); return res; },
      };
      handler(req, res as unknown as ServerResponse);
    });
  return { createServer, taken, request, serverOpts };
}

function fakeClock() {
  let now = 1000;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => (timers.set(++seq, { at: now + ms, fn }), seq),
    clearTimer: (h: unknown) => void timers.delete(h as number),
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    },
  };
}

async function setup(patch: Record<string, unknown> = {}, repos = ["Acme/Web"]) {
  const net = fakeNet();
  let settings = settingsSchema.parse({ repos, webhook: { enabled: true, port: 8787, secret: "s3cret", ...patch } });
  const changes: string[] = [];
  const signals: (boolean | undefined)[] = [];
  const clock = fakeClock();
  const hook = createWebhook({
    settings: async () => settings,
    onChange: (repo, events, opts) => { changes.push(`${repo}:${events.join("+")}`); signals.push(opts?.signal); },
    now: clock.now, log: () => {},
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, createServer: net.createServer,
  });
  await hook.apply();
  const address = `127.0.0.1:${settings.webhook.port}`;
  // Each post is a distinct delivery: trailing spaces (still valid JSON) change the body and so the signature, because the
  // listener drops a repeated signature. exact: true sends the body as given, to replay it; delivery sets X-GitHub-Delivery.
  let nonce = 0;
  const post = (text: string, event: string, secret: string | null = "s3cret", path = "/apm/webhook", { exact = false, delivery }: { exact?: boolean; delivery?: string } = {}) => {
    const body = exact ? text : text + " ".repeat(++nonce);
    return net.request(address, {
      method: "POST", path, body,
      headers: { "x-github-event": event, ...(delivery ? { "x-github-delivery": delivery } : {}), ...(secret === null ? {} : { "x-hub-signature-256": sign(secret, body) }) },
    });
  };
  return { hook, changes, signals, post, net, address, clock, port: settings.webhook.port, set: (next: typeof settings) => { settings = next; } };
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
    assert.deepEqual(t.changes, []); // the change waits for the rest of the burst
    await t.clock.advance(1000);
    assert.deepEqual(t.changes, ["Acme/Web:issues"]);
    assert.equal(t.hook.status().lastDelivery, 1000);
  } finally { await t.hook.stop(); }
});

test("liveFor is true only for a repository with a verified delivery since the listener started", async () => {
  const t = await setup({}, ["Acme/Web", "Acme/Api"]);
  try {
    assert.equal(t.hook.liveFor("Acme/Web"), false); // listener up, no delivery yet
    await t.post(JSON.stringify({ repository: { full_name: "acme/web" } }), "issues", null); // unsigned: not verified
    assert.equal(t.hook.liveFor("Acme/Web"), false);
    await t.post(JSON.stringify({ repository: { full_name: "acme/web" } }), "issues");
    assert.equal(t.hook.liveFor("Acme/Web"), true);
    assert.equal(t.hook.liveFor("Acme/Api"), false);
    t.set(settingsSchema.parse({ repos: ["Acme/Web", "Acme/Api"], webhook: { enabled: true, port: 8788, secret: "s3cret" } }));
    await t.hook.apply(); // the listener restarts: deliveries count again from zero
    assert.equal(t.hook.liveFor("Acme/Web"), false);
  } finally { await t.hook.stop(); }
  assert.equal(t.hook.liveFor("Acme/Web"), false);
});

test("a burst of deliveries for one repository coalesces into one change with every event", async () => {
  const t = await setup();
  try {
    const repo = { repository: { full_name: "Acme/Web" } };
    assert.equal((await t.post(JSON.stringify({ ...repo, issue: { number: 7 } }), "issues")).status, 202);
    assert.equal((await t.post(JSON.stringify({ ...repo, check_suite: { pull_requests: [{ number: 11 }] } }), "check_suite")).status, 202);
    assert.equal((await t.post(JSON.stringify(repo), "check_run")).status, 202);
    assert.deepEqual(t.changes, []);
    // Each delivery is recorded immediately, newest first, with its issue or PR number.
    assert.deepEqual(t.hook.status().recent, [
      { repo: "Acme/Web", event: "check_run", target: null, at: 1000 },
      { repo: "Acme/Web", event: "check_suite", target: 11, at: 1000 },
      { repo: "Acme/Web", event: "issues", target: 7, at: 1000 },
    ]);
    await t.clock.advance(750);
    assert.deepEqual(t.changes, ["Acme/Web:issues+check_suite+check_run"]);
    assert.deepEqual(t.hook.status().repos, [{ repo: "Acme/Web", lastDelivery: 1000, lastEvent: "check_run" }]);
    // A delivery after the window starts a new change.
    assert.equal((await t.post(JSON.stringify(repo), "issues")).status, 202);
    await t.clock.advance(750);
    assert.deepEqual(t.changes, ["Acme/Web:issues+check_suite+check_run", "Acme/Web:issues"]);
  } finally { await t.hook.stop(); }
});

test("isSignal: closed issues and pull requests, and completed CI on the default branch or a PR head", () => {
  const repository = { default_branch: "main" };
  const suite = (action: string, head_branch: string, pull_requests: unknown[]) => ({ action, repository, check_suite: { head_branch, pull_requests } });
  assert.equal(isSignal("issues", { action: "closed" }), true);
  assert.equal(isSignal("pull_request", { action: "closed" }), true);
  assert.equal(isSignal("check_suite", suite("completed", "main", [])), true);
  assert.equal(isSignal("check_suite", suite("completed", "agent/issue-1", [{ number: 5 }])), true);
  assert.equal(isSignal("workflow_run", { action: "completed", repository, workflow_run: { head_branch: "main", pull_requests: [] } }), true);
  assert.equal(isSignal("issues", { action: "labeled" }), false);
  assert.equal(isSignal("issue_comment", { action: "closed" }), false);
  assert.equal(isSignal("pull_request_review", { action: "submitted" }), false);
  assert.equal(isSignal("check_run", { action: "completed", repository, check_run: { head_branch: "main" } }), false);
  assert.equal(isSignal("status", { state: "success" }), false);
  assert.equal(isSignal("check_suite", suite("completed", "feature", [])), false);
  assert.equal(isSignal("check_suite", suite("requested", "main", [])), false);
  assert.equal(isSignal("check_suite", null), false);
});

test("a burst with a signal delivery reports signal true; one without reports false", async () => {
  const t = await setup();
  try {
    const repo = { repository: { full_name: "Acme/Web" } };
    await t.post(JSON.stringify({ ...repo, action: "labeled" }), "issues");
    await t.post(JSON.stringify({ ...repo, action: "closed", issue: { number: 3 } }), "issues");
    await t.post(JSON.stringify(repo), "check_run");
    await t.clock.advance(750);
    await t.post(JSON.stringify({ ...repo, action: "labeled" }), "issues");
    await t.clock.advance(750);
    assert.deepEqual(t.signals, [true, false]);
  } finally { await t.hook.stop(); }
});

test("deliveries for different repositories coalesce separately; quiet ones read no delivery yet", async () => {
  const t = await setup({}, ["Acme/Web", "Acme/Api", "Acme/Quiet"]);
  try {
    assert.equal((await t.post(JSON.stringify({ repository: { full_name: "acme/web" } }), "issues")).status, 202);
    assert.equal((await t.post(JSON.stringify({ repository: { full_name: "Acme/Api" }, pull_request: { number: 9 } }), "pull_request")).status, 202);
    await t.clock.advance(750);
    assert.deepEqual(t.changes.sort(), ["Acme/Api:pull_request", "Acme/Web:issues"]);
    assert.deepEqual(t.hook.status().repos, [
      { repo: "Acme/Web", lastDelivery: 1000, lastEvent: "issues" },
      { repo: "Acme/Api", lastDelivery: 1000, lastEvent: "pull_request" },
      { repo: "Acme/Quiet", lastDelivery: null, lastEvent: null },
    ]);
    assert.deepEqual(t.hook.status().recent, [
      { repo: "Acme/Api", event: "pull_request", target: 9, at: 1000 },
      { repo: "Acme/Web", event: "issues", target: null, at: 1000 },
    ]);
  } finally { await t.hook.stop(); }
});

test("recent activity keeps the newest 25 deliveries", async () => {
  const t = await setup();
  try {
    const body = JSON.stringify({ repository: { full_name: "Acme/Web" } });
    for (let i = 0; i < 30; i++) assert.equal((await t.post(body, "issues")).status, 202);
    assert.equal(t.hook.status().recent.length, 25);
    await t.clock.advance(750);
    assert.deepEqual(t.changes, ["Acme/Web:issues"]); // repeated events merge into one
  } finally { await t.hook.stop(); }
});

test("stopping the listener drops a pending coalesced change", async () => {
  const t = await setup();
  try {
    assert.equal((await t.post(JSON.stringify({ repository: { full_name: "Acme/Web" } }), "issues")).status, 202);
    await t.hook.stop();
    await t.clock.advance(5000);
    assert.deepEqual(t.changes, []);
  } finally { await t.hook.stop(); }
});

test("a repository taken off the board keeps no pending change behind", async () => {
  const t = await setup({}, ["Acme/Web", "Acme/Api"]);
  try {
    assert.equal((await t.post(JSON.stringify({ repository: { full_name: "Acme/Api" } }), "issues")).status, 202);
    t.set(settingsSchema.parse({ repos: ["Acme/Web"], webhook: { enabled: true, port: t.port, secret: "s3cret" } }));
    await t.hook.apply();
    await t.clock.advance(5000);
    assert.deepEqual(t.changes, []);
    assert.deepEqual(t.hook.status().repos, [{ repo: "Acme/Web", lastDelivery: null, lastEvent: null }]);
  } finally { await t.hook.stop(); }
});

test("an unsigned or wrongly signed delivery is refused and reports nothing", async () => {
  const t = await setup();
  try {
    const body = JSON.stringify({ repository: { full_name: "Acme/Web" } });
    assert.equal((await t.post(body, "issues", null)).status, 401);
    assert.equal((await t.post(body, "issues", "wrong")).status, 401);
    assert.deepEqual(t.changes, []);
    assert.equal(t.hook.status().lastDelivery, null);
    assert.equal(typeof t.hook.status().lastRejected, "number", "the Live updates flow shows the 401 repair from this");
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
    assert.deepEqual(t.hook.status(), {
      listening: false, address: null, error: null, lastDelivery: null, lastRejected: null,
      repos: [{ repo: "Acme/Web", lastDelivery: null, lastEvent: null }], recent: [],
    });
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

test("a delivery still being read when the listener stops queues no change afterwards", async () => {
  const net = fakeNet();
  const clock = fakeClock();
  const changes: string[] = [];
  let release: () => void = () => {};
  let slow = false;
  const settings = settingsSchema.parse({ repos: ["Acme/Web"], webhook: { enabled: true, port: 8787, secret: "s3cret" } });
  const hook = createWebhook({
    settings: async () => {
      if (slow) await new Promise<void>((ok) => { release = ok; });
      return settings;
    },
    onChange: (repo, events) => changes.push(`${repo}:${events.join("+")}`),
    now: clock.now, log: () => {}, setTimer: clock.setTimer, clearTimer: clock.clearTimer, createServer: net.createServer,
  });
  await hook.apply();
  slow = true;
  const body = JSON.stringify({ repository: { full_name: "Acme/Web" } });
  const inFlight = net.request("127.0.0.1:8787", { method: "POST", body, headers: { "x-github-event": "issues", "x-hub-signature-256": sign("s3cret", body) } });
  await new Promise((ok) => setImmediate(ok)); // the request now waits on the settings read
  slow = false;
  await hook.stop();
  release();
  await inFlight;
  await clock.advance(5000);
  assert.deepEqual(changes, []);
  assert.deepEqual(hook.status().recent, []);
});

test("a burst names each distinct event.action, the bare event when the payload has no action; health stays keyed by event", async () => {
  const t = await setup();
  try {
    const hit = (event: string, extra: Record<string, unknown> = {}) => t.post(JSON.stringify({ repository: { full_name: "Acme/Web" }, ...extra }), event);
    await hit("issues", { action: "labeled" });
    await hit("issues", { action: "labeled" });
    await hit("issues", { action: "assigned" });
    await hit("check_run");
    await hit("pull_request", { action: 7 }); // not a string: treated as no action
    await t.clock.advance(750);
    assert.deepEqual(t.changes, ["Acme/Web:issues.labeled+issues.assigned+check_run+pull_request"]);
    assert.equal(t.hook.status().repos[0].lastEvent, "pull_request");
    assert.deepEqual(t.hook.status().recent.map((r) => r.event), ["pull_request", "check_run", "issues", "issues", "issues"]);
  } finally { await t.hook.stop(); }
});

// A body stream that counts how often the listener pulls from it and never ends until the test pushes null.
function heldBody() {
  const state = { reads: 0 };
  const stream = new Readable({ read() { state.reads++; } });
  return { state, stream };
}

test("a declared content-length above the limit is answered 413 before the body is read", async () => {
  const t = await setup();
  try {
    const held = heldBody();
    const res = await t.net.request(t.address, {
      method: "POST", stream: held.stream, headers: { "content-length": String(MAX_BODY + 1), "x-github-event": "issues" },
    });
    assert.equal(res.status, 413);
    assert.equal(held.state.reads, 0);
    assert.deepEqual(t.changes, []);
  } finally { await t.hook.stop(); }
});

test("the server factory gets request and header timeouts", async () => {
  const t = await setup();
  try {
    // The check interval matters: node closes a slow request only on that timer (30 s by default).
    assert.deepEqual(t.net.serverOpts, [{ requestTimeout: REQUEST_TIMEOUT_MS, headersTimeout: HEADERS_TIMEOUT_MS, connectionsCheckingInterval: CHECK_INTERVAL_MS }]);
    assert.ok(CHECK_INTERVAL_MS <= 1000);
  } finally { await t.hook.stop(); }
});

test("requests over the in-flight cap get 503; deliveries are accepted again once the others finish", async () => {
  const t = await setup();
  try {
    const held = Array.from({ length: MAX_IN_FLIGHT }, () => heldBody());
    const pending = held.map((h) => t.net.request(t.address, { method: "POST", stream: h.stream, headers: { "x-github-event": "issues" } }));
    const body = JSON.stringify({ repository: { full_name: "Acme/Web" } });
    assert.equal((await t.post(body, "issues")).status, 503);
    assert.deepEqual(t.changes, []);
    for (const h of held) h.stream.push(null); // the held bodies end: unsigned, so each answers 401
    assert.deepEqual((await Promise.all(pending)).map((r) => r.status), held.map(() => 401));
    assert.equal((await t.post(body, "issues")).status, 202);
    await t.clock.advance(750);
    assert.deepEqual(t.changes, ["Acme/Web:issues"]);
  } finally { await t.hook.stop(); }
});

test("requests that fail while being read (a client abort, a timeout) free their in-flight slots", async () => {
  const t = await setup();
  try {
    const held = Array.from({ length: MAX_IN_FLIGHT }, () => heldBody());
    const pending = held.map((h) => t.net.request(t.address, { method: "POST", stream: h.stream, headers: { "x-github-event": "issues" } }));
    const body = JSON.stringify({ repository: { full_name: "Acme/Web" } });
    assert.equal((await t.post(body, "issues")).status, 503);
    for (const h of held) h.stream.destroy(new Error("aborted")); // readBody throws on every one
    assert.deepEqual((await Promise.all(pending)).map((r) => r.status), held.map(() => 500));
    const res = await t.post(body, "issues");
    assert.equal(res.status, 202);
    assert.equal(res.body, "OK");
  } finally { await t.hook.stop(); }
});

test("a signed delivery replayed inside the window is answered 202 and changes nothing, whatever X-GitHub-Delivery says", async () => {
  const t = await setup();
  try {
    const body = JSON.stringify({ repository: { full_name: "Acme/Web" }, issue: { number: 4 } });
    const exact = (delivery?: string) => t.post(body, "issues", "s3cret", "/apm/webhook", { exact: true, delivery });
    assert.equal((await exact("d-1")).body, "OK");
    await t.clock.advance(750);
    assert.deepEqual(t.changes, ["Acme/Web:issues"]);
    const recent = t.hook.status().recent;
    await t.clock.advance(1000);
    for (const again of [await exact("d-1"), await exact("d-other"), await exact()]) {
      assert.equal(again.status, 202);
      assert.equal(again.body, "Duplicate delivery");
    }
    await t.clock.advance(750);
    assert.deepEqual(t.changes, ["Acme/Web:issues"]);
    assert.deepEqual(t.hook.status().recent, recent);
    assert.equal(t.hook.status().lastDelivery, 1000);
    // A different body is a different delivery; the same body after the window is processed again.
    assert.equal((await t.post(body, "issues")).body, "OK");
    await t.clock.advance(DELIVERY_TTL_MS);
    assert.equal((await exact("d-1")).body, "OK");
  } finally { await t.hook.stop(); }
});

test("the signatures of unsigned or wrongly signed requests are not recorded", async () => {
  const t = await setup();
  try {
    const body = JSON.stringify({ repository: { full_name: "Acme/Web" } });
    const body401 = (secret: string | null) => t.post(body, "issues", secret, "/apm/webhook", { exact: true, delivery: "d-9" });
    assert.equal((await body401(null)).status, 401);
    assert.equal((await body401("wrong")).status, 401);
    assert.equal((await body401("s3cret")).body, "OK");
  } finally { await t.hook.stop(); }
});

test("the replay cache keeps at most DELIVERY_MAX signatures, oldest first out", async () => {
  const t = await setup();
  try {
    const body = (i: number) => JSON.stringify({ repository: { full_name: "Acme/Web" }, n: i });
    const exact = (i: number) => t.post(body(i), "issues", "s3cret", "/apm/webhook", { exact: true });
    for (let i = 0; i <= DELIVERY_MAX; i++) await exact(i);
    assert.equal((await exact(0)).body, "OK"); // evicted
    assert.equal((await exact(DELIVERY_MAX)).body, "Duplicate delivery");
  } finally { await t.hook.stop(); }
});
