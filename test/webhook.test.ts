// The GitHub webhook listener: signed deliveries for a board repository become one change per repository burst, with
// per-repository health and recent activity recorded per delivery; everything else is refused or ignored; the listener
// follows the settings (docs/board.md "Live updates").
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:net";
import test from "node:test";
import { settingsSchema } from "../shared/contracts.ts";
import { createWebhook, signatureOk } from "../server/webhook.ts";

const sign = (secret: string, body: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
const freePort = () => new Promise<number>((ok) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); }); });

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
  const port = await freePort();
  let settings = settingsSchema.parse({ repos, webhook: { enabled: true, port, secret: "s3cret", ...patch } });
  const changes: string[] = [];
  const clock = fakeClock();
  const hook = createWebhook({
    settings: async () => settings,
    onChange: (repo, events) => changes.push(`${repo}:${events.join("+")}`),
    now: clock.now, log: () => {},
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  await hook.apply();
  const url = `http://127.0.0.1:${port}/apm/webhook`;
  const post = (body: string, event: string, secret: string | null = "s3cret", to = url) =>
    fetch(to, { method: "POST", body, headers: { "x-github-event": event, ...(secret === null ? {} : { "x-hub-signature-256": sign(secret, body) }) } });
  return { hook, changes, post, url, port, clock, set: (next: typeof settings) => { settings = next; } };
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
  } finally { await t.hook.stop(); }
});

test("ping is answered; other repositories, unwatched events, other paths and methods change nothing", async () => {
  const t = await setup();
  try {
    assert.equal((await t.post("{}", "ping")).status, 200);
    assert.equal((await t.post(JSON.stringify({ repository: { full_name: "other/repo" } }), "issues")).status, 202);
    assert.equal((await t.post(JSON.stringify({ repository: { full_name: "Acme/Web" } }), "star")).status, 202);
    assert.equal((await t.post("{}", "issues", "s3cret", `${t.url}/x`)).status, 404);
    assert.equal((await fetch(t.url)).status, 405);
    assert.equal((await t.post("not json", "issues")).status, 400);
    assert.deepEqual(t.changes, []);
  } finally { await t.hook.stop(); }
});

test("the listener follows the settings: off stops it, a new port moves it, a taken port is reported", async () => {
  const t = await setup();
  try {
    assert.equal(t.hook.status().listening, true);
    const port = await freePort();
    t.set(settingsSchema.parse({ repos: ["Acme/Web"], webhook: { enabled: true, port, secret: "s3cret" } }));
    await t.hook.apply();
    assert.equal((await fetch(`http://127.0.0.1:${port}/apm/webhook`)).status, 405);
    await assert.rejects(fetch(t.url));
    const taken = createServer().listen(0, "127.0.0.1");
    await new Promise((ok) => taken.once("listening", ok));
    t.set(settingsSchema.parse({ repos: ["Acme/Web"], webhook: { enabled: true, port: (taken.address() as { port: number }).port, secret: "s3cret" } }));
    await t.hook.apply();
    assert.equal(t.hook.status().listening, false);
    assert.match(t.hook.status().error ?? "", /Cannot listen/);
    taken.close();
    t.set(settingsSchema.parse({ repos: ["Acme/Web"] }));
    await t.hook.apply();
    assert.deepEqual(t.hook.status(), {
      listening: false, address: null, error: null, lastDelivery: null,
      repos: [{ repo: "Acme/Web", lastDelivery: null, lastEvent: null }], recent: [],
    });
  } finally { await t.hook.stop(); }
});

test("overlapping apply calls serialize without racing or leaking a listener", async () => {
  const port1 = await freePort();
  const port2 = await freePort();
  let settings = settingsSchema.parse({ repos: ["Acme/Web"], webhook: { enabled: true, port: port1, secret: "s3cret" } });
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
  });
  try {
    const first = hook.apply();
    settings = settingsSchema.parse({ repos: ["Acme/Web"], webhook: { enabled: true, port: port2, secret: "s3cret" } });
    const second = hook.apply();
    await Promise.all([first, second]);
    assert.equal(hook.status().listening, true);
    assert.equal(hook.status().address, `127.0.0.1:${port2}/apm/webhook`);
    assert.equal((await fetch(`http://127.0.0.1:${port2}/apm/webhook`)).status, 405);
    await assert.rejects(fetch(`http://127.0.0.1:${port1}/apm/webhook`));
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
