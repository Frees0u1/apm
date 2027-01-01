// The webhook settings helpers: the generated secret, the unsaved-changes check, the public URL and the setup command.
import assert from "node:assert/strict";
import test from "node:test";
import { changedLiveUpdates, checkPayloadUrl, liveUpdatesDraft, liveUpdatesNeedsRepair, liveUpdatesState, settingsSchema, WEBHOOK_EVENTS, webhookDirty, webhookSetupCommand, withLiveUpdates } from "../shared/contracts.ts";
import { newWebhookSecret, WATCHED_EVENTS } from "../server/webhook.ts";

const base = () => settingsSchema.parse({}).webhook;

test("newWebhookSecret: 64 lowercase hex characters, different each call", () => {
  const a = newWebhookSecret();
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, newWebhookSecret());
});

test("webhookDirty: true exactly when a webhook field differs", () => {
  const saved = base();
  assert.equal(webhookDirty(saved, { ...saved }), false);
  for (const patch of [{ enabled: true }, { host: "0.0.0.0" }, { port: 9000 }, { path: "/x" }, { secret: "s" }, { publicUrl: "https://a.example" }]) {
    assert.equal(webhookDirty(saved, { ...saved, ...patch }), true, JSON.stringify(patch));
  }
});

test("settingsSchema: publicUrl is empty or http(s), and older settings parse without it", () => {
  assert.equal(base().publicUrl, "");
  assert.equal(settingsSchema.parse({ webhook: { host: "127.0.0.1", port: 8787, path: "/p", enabled: false, secret: "" } }).webhook.publicUrl, "");
  assert.equal(settingsSchema.parse({ webhook: { publicUrl: " https://a.example/apm/webhook " } }).webhook.publicUrl, "https://a.example/apm/webhook");
  for (const bad of ["ftp://a.example", "a.example", "https://a b"]) {
    const r = settingsSchema.safeParse({ webhook: { publicUrl: bad } });
    assert.equal(r.success, false, bad);
    assert.deepEqual(r.error!.issues[0]!.path, ["webhook", "publicUrl"]);
  }
});

test("webhookSetupCommand: apm-flow webhook setup (creates or updates), secret in the environment, all shell-quoted", () => {
  const cmd = webhookSetupCommand("acme/app", "https://a.example/hook", "it's");
  assert.equal(cmd, `APM_WEBHOOK_SECRET='it'\\''s' apm-flow webhook setup --url 'https://a.example/hook' --repo 'acme/app'`);
  assert.ok(!cmd.includes("gh api"), "the old command only created a hook");
  assert.ok(!cmd.includes("--secret "), "the secret never goes in argv");
});

test("checkPayloadUrl: a bare host is refused with a one-press fix that adds the local path", () => {
  for (const [text, fix] of [["https://a.example", "https://a.example/apm/webhook"], [" http://a.example:8080 ", "http://a.example:8080/apm/webhook"], ["https://a.example?x=1", "https://a.example/apm/webhook?x=1"]]) {
    const r = checkPayloadUrl(text!, "/apm/webhook");
    assert.equal(r.ok, false, text);
    assert.equal(!r.ok && r.fix, fix, text);
  }
});

test("checkPayloadUrl: any path is accepted, the local one, another one a proxy rewrites, or an explicit root", () => {
  for (const text of ["https://a.example/apm/webhook", "https://a.example/other/hook", "https://a.example/", "https://a.example:8443/x?y=1"]) {
    assert.deepEqual(checkPayloadUrl(text, "/apm/webhook"), { ok: true, url: text }, text);
  }
});

test("checkPayloadUrl: text that is not an http(s) URL is refused without a fix", () => {
  for (const text of ["", "a.example", "ftp://a.example/x", "https://", "https://a b/x", "not a url"]) {
    const r = checkPayloadUrl(text, "/apm/webhook");
    assert.equal(r.ok, false, text);
    assert.equal(!r.ok && r.fix, null, text);
  }
});

test("settingsSchema is not tightened: stored custom settings and a host-only publicUrl parse unchanged", () => {
  const stored = { enabled: true, host: "10.0.0.5", port: 9100, path: "/hooks/apm", secret: "s3cret", publicUrl: "https://a.example", notify: true };
  const parsed = settingsSchema.parse({ repos: ["a/b"], webhook: stored });
  assert.deepEqual(parsed.webhook, stored);
  assert.deepEqual(liveUpdatesDraft(parsed.webhook), { enabled: true, host: "10.0.0.5", port: 9100, path: "/hooks/apm", secret: "s3cret", publicUrl: "https://a.example" });
});

test("withLiveUpdates: changes only the Live updates webhook keys of the stored settings", () => {
  const saved = settingsSchema.parse({ repos: ["a/b"], ghUser: "me", sidebar: "rich", webhook: { notify: true, host: "10.0.0.5" } });
  const next = withLiveUpdates(saved, { enabled: true, host: "0.0.0.0", port: 9000, path: "/p", secret: "s", publicUrl: "https://a.example/p" });
  assert.deepEqual(next.webhook, { enabled: true, host: "0.0.0.0", port: 9000, path: "/p", secret: "s", publicUrl: "https://a.example/p", notify: true });
  assert.deepEqual({ ...next, webhook: null }, { ...saved, webhook: null });
});

test("changedLiveUpdates: only the keys the user changed are saved, so another window's change is not written back", () => {
  const opened = settingsSchema.parse({ repos: ["a/b"], webhook: { enabled: true, port: 8787, secret: "old" } }).webhook;
  const base = liveUpdatesDraft(opened);
  assert.deepEqual(changedLiveUpdates(base, { ...base }), {});
  const changes = changedLiveUpdates(base, { ...base, secret: "new" });
  assert.deepEqual(changes, { secret: "new" });
  // Meanwhile another window saved port 9100: applying the changes onto the latest settings keeps it.
  const latest = settingsSchema.parse({ repos: ["a/b"], webhook: { enabled: true, port: 9100, secret: "old", notify: true } });
  assert.deepEqual(withLiveUpdates(latest, changes).webhook, { ...latest.webhook, secret: "new" });
});

test("liveUpdatesState: the words and the one action of the Settings row", () => {
  const on = { enabled: true, secret: "s", publicUrl: "https://a.example/p" };
  const up = { listening: true, error: null, lastDelivery: null, lastRejected: null };
  assert.deepEqual(liveUpdatesState({ ...on, enabled: false }, up), { state: "Off", action: "Set up" });
  assert.deepEqual(liveUpdatesState({ ...on, publicUrl: "" }, up), { state: "Set up", action: "Set up" });
  assert.deepEqual(liveUpdatesState({ ...on, secret: "" }, up), { state: "Set up", action: "Set up" });
  assert.deepEqual(liveUpdatesState(on, undefined), { state: "Checking", action: "Manage" });
  assert.deepEqual(liveUpdatesState(on, up), { state: "Waiting for first delivery", action: "Manage" });
  assert.deepEqual(liveUpdatesState(on, { ...up, lastDelivery: 5 }), { state: "Receiving", action: "Manage" });
  assert.deepEqual(liveUpdatesState(on, { ...up, listening: false }), { state: "Needs repair", action: "Repair" });
  assert.deepEqual(liveUpdatesState(on, { ...up, error: "port in use" }), { state: "Needs repair", action: "Repair" });
  assert.deepEqual(liveUpdatesState(on, { ...up, lastDelivery: 5, lastRejected: 9 }), { state: "Needs repair", action: "Repair" });
  assert.deepEqual(liveUpdatesState(on, { ...up, lastDelivery: 9, lastRejected: 5 }), { state: "Receiving", action: "Manage" });
});

test("liveUpdatesNeedsRepair: the rule the engine host uses for the snapshot mode is the row's own", () => {
  const up = { listening: true, error: null, lastDelivery: 5, lastRejected: null };
  assert.equal(liveUpdatesNeedsRepair(up), false);
  assert.equal(liveUpdatesNeedsRepair({ ...up, listening: false }), true);
  assert.equal(liveUpdatesNeedsRepair({ ...up, error: "port in use" }), true);
  assert.equal(liveUpdatesNeedsRepair({ ...up, lastRejected: 9 }), true);
  assert.equal(liveUpdatesNeedsRepair({ ...up, lastRejected: 5 }), false);
  assert.equal(liveUpdatesNeedsRepair({ ...up, lastDelivery: null, lastRejected: 1 }), true);
});

test("upgrade: stored settings with a custom listener and a proxy path rewrite load unchanged, with the same state", () => {
  // Placeholder values: the proxy maps /apm/webhook on the public host to /hooks/apm on the listener.
  const stored = { repos: ["acme/app"], webhook: { enabled: true, host: "192.0.2.10", port: 9100, path: "/hooks/apm", secret: "placeholder-secret", publicUrl: "https://proxy.example.com/apm/webhook", notify: true } };
  const first = settingsSchema.parse(stored);
  const reloaded = settingsSchema.parse(JSON.parse(JSON.stringify(first)));
  assert.deepEqual(first.webhook, stored.webhook);
  assert.deepEqual(reloaded, first);
  // The payload URL path differs from the local path and is accepted as it is.
  assert.deepEqual(checkPayloadUrl(first.webhook.publicUrl, first.webhook.path), { ok: true, url: first.webhook.publicUrl });
  // The Live updates flow saving nothing changes no listener key.
  assert.deepEqual(withLiveUpdates(first, {}).webhook, first.webhook);
  assert.equal(webhookDirty(first.webhook, reloaded.webhook), false);
  // The delivery state is the same before and after the reload.
  const up = { listening: true, error: null, lastDelivery: 5, lastRejected: null };
  assert.deepEqual(liveUpdatesState(reloaded.webhook, up), liveUpdatesState(first.webhook, up));
  assert.deepEqual(liveUpdatesState(reloaded.webhook, up), { state: "Receiving", action: "Manage" });
});

test("the listener and the setup command share one event list", () => {
  assert.deepEqual([...WATCHED_EVENTS].sort(), [...WEBHOOK_EVENTS].sort());
});
