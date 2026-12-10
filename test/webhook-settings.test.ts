// The webhook settings helpers: the generated secret, the unsaved-changes check, the public URL and the setup command.
import assert from "node:assert/strict";
import test from "node:test";
import { settingsSchema, WEBHOOK_EVENTS, webhookDirty, webhookSetupCommand } from "../shared/contracts.ts";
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

test("webhookSetupCommand: every event, json content type, the URL and the secret, shell-quoted", () => {
  const cmd = webhookSetupCommand("acme/app", "https://a.example/hook", "it's");
  assert.ok(cmd.startsWith("gh api -X POST repos/acme/app/hooks "));
  for (const e of WEBHOOK_EVENTS) assert.ok(cmd.includes(`-f 'events[]=${e}'`), e);
  assert.ok(!cmd.includes("active"), "gh -f would send active as a string; GitHub defaults it to true");
  assert.ok(cmd.includes("-f 'config[content_type]=json'"));
  assert.ok(cmd.includes("-f 'config[url]=https://a.example/hook'"));
  assert.ok(cmd.includes(`-f 'config[secret]=it'\\''s'`));
});

test("the listener and the setup command share one event list", () => {
  assert.deepEqual([...WATCHED_EVENTS].sort(), [...WEBHOOK_EVENTS].sort());
});
