// apm-flow webhook: a fake gh stands in for GitHub, so no test touches the network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WATCHED_EVENT_LIST } from "../shared/webhook-events.mjs";
import { WATCHED_EVENTS } from "../server/webhook.ts";
import { formatStatus, generateSecret, hookStatus, setupHook, statusOk } from "../workflow/lib/webhook.mjs";

const URL = "https://proxy.example.com/apm/webhook";
const SECRET = "s3cr3t-value-0123456789abcdef";
const good = { id: 7, active: true, events: [...WATCHED_EVENT_LIST], config: { url: URL, content_type: "json" } };

// A fake gh over one repository's hooks; records every call (args and stdin).
function fakeGh({ hooks = [], deliveries = [], fail } = {}) {
  const calls = [];
  const gh = (args, { input } = {}) => {
    calls.push({ args, input });
    if (fail) throw new Error(fail);
    const a = args.join(" ");
    if (/deliveries/.test(a)) return JSON.stringify(deliveries);
    if (args.includes("-X")) return JSON.stringify({ id: args.includes("POST") ? 99 : 7 });
    return JSON.stringify([hooks]);
  };
  return { gh, calls };
}

test("webhook: the server's watched events are the shared list", () => {
  assert.deepEqual([...WATCHED_EVENTS].sort(), [...WATCHED_EVENT_LIST].sort());
});

test("webhook secret: 64 hex characters, different each call", () => {
  const a = generateSecret();
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, generateSecret());
});

test("webhook setup: creates when no hook has the url", () => {
  const { gh, calls } = fakeGh({ hooks: [{ id: 1, config: { url: "https://other" }, events: [] }] });
  const r = setupHook(gh, "o/r", { url: URL, secret: SECRET });
  assert.deepEqual(r, { repo: "o/r", actions: [{ action: "created", id: 99 }] });
  const post = calls.at(-1);
  assert.deepEqual(post.args, ["api", "-X", "POST", "repos/o/r/hooks", "--input", "-"]);
  assert.deepEqual(JSON.parse(post.input), { name: "web", active: true, events: WATCHED_EVENT_LIST, config: { url: URL, content_type: "json", secret: SECRET } });
});

test("webhook setup: updates a hook that differs, keeping the secret in the body", () => {
  const { gh, calls } = fakeGh({ hooks: [{ ...good, active: false, events: ["issues", "push"], config: { url: URL, content_type: "form" } }] });
  assert.equal(setupHook(gh, "o/r", { url: URL, secret: SECRET }).actions[0].action, "updated");
  const patch = calls.at(-1);
  assert.deepEqual(patch.args, ["api", "-X", "PATCH", "repos/o/r/hooks/7", "--input", "-"]);
  const body = JSON.parse(patch.input);
  assert.equal(body.active, true);
  assert.deepEqual(body.events, WATCHED_EVENT_LIST);
  assert.deepEqual(body.config, { url: URL, content_type: "json", secret: SECRET });
});

test("webhook setup: a hook that already matches is still rewritten, so a new secret takes effect", () => {
  const { gh, calls } = fakeGh({ hooks: [good] });
  assert.deepEqual(setupHook(gh, "o/r", { url: URL, secret: SECRET }).actions, [{ action: "updated", id: 7 }]);
  const patch = calls.at(-1);
  assert.deepEqual(patch.args.slice(0, 4), ["api", "-X", "PATCH", "repos/o/r/hooks/7"]);
  assert.equal(JSON.parse(patch.input).config.secret, SECRET);
});

test("webhook setup: every hook with the url is rewritten, not only the first", () => {
  const { gh, calls } = fakeGh({ hooks: [good, { ...good, id: 8, events: ["issues"] }] });
  assert.deepEqual(setupHook(gh, "o/r", { url: URL, secret: SECRET }).actions.map((a) => a.id), [7, 8]);
  assert.deepEqual(calls.filter((c) => c.args.includes("PATCH")).map((c) => c.args[3]), ["repos/o/r/hooks/7", "repos/o/r/hooks/8"]);
});

test("webhook setup: refuses without a secret or url; the secret stays out of argv and results", () => {
  const { gh, calls } = fakeGh();
  assert.throws(() => setupHook(gh, "o/r", { url: URL, secret: "" }), /APM_WEBHOOK_SECRET/);
  assert.throws(() => setupHook(gh, "o/r", { url: "", secret: SECRET }), /--url/);
  assert.equal(calls.length, 0);
  const r = setupHook(gh, "o/r", { url: URL, secret: SECRET });
  assert.ok(!JSON.stringify(r).includes(SECRET));
  for (const c of calls) assert.ok(!c.args.join(" ").includes(SECRET), "gh argv carries no secret");
});

test("webhook status: reports problems and the newest delivery; exit state", () => {
  const bad = { ...good, events: ["issues", "push"], config: { url: URL, content_type: "form" } };
  const { gh } = fakeGh({ hooks: [bad], deliveries: [{ delivered_at: "2026-12-10T10:00:00Z", event: "issues", status_code: 200 }] });
  const rep = hookStatus(gh, "o/r", { url: URL });
  const h = rep.hooks[0];
  assert.deepEqual(h.extra, ["push"]);
  assert.ok(h.missing.includes("pull_request"));
  assert.deepEqual(h.lastDelivery, { at: "2026-12-10T10:00:00Z", event: "issues", status: 200 });
  assert.equal(h.contentType, "form");
  assert.equal(statusOk([rep]), false);
  assert.match(formatStatus([rep]), /PROBLEM.*content type form.*missing events.*extra events: push/);

  const ok = hookStatus(fakeGh({ hooks: [good] }).gh, "o/r", { url: URL });
  assert.equal(statusOk([ok]), true);
  assert.equal(ok.hooks[0].lastDelivery, null);
  assert.match(formatStatus([ok]), /last delivery: none yet/);
});

test("webhook status: without --url an unrelated hook is shown but not judged", () => {
  const slack = { id: 3, active: true, events: ["push"], config: { url: "https://hooks.slack.example", content_type: "json" } };
  const rep = hookStatus(fakeGh({ hooks: [good, slack] }).gh, "o/r");
  assert.equal(rep.hooks.length, 2);
  assert.equal(statusOk([rep]), true);
  assert.match(formatStatus([rep]), /not the board's hook/);
  // Only an unrelated hook: the board has none.
  assert.equal(statusOk([hookStatus(fakeGh({ hooks: [slack] }).gh, "o/r")]), false);
  // With --url every matching hook is judged.
  assert.equal(statusOk([hookStatus(fakeGh({ hooks: [{ ...slack, config: { url: URL, content_type: "json" } }] }).gh, "o/r", { url: URL })]), false);
});

test("webhook status: no matching hook is not ok", () => {
  const rep = hookStatus(fakeGh({ hooks: [] }).gh, "o/r", { url: URL });
  assert.deepEqual(rep.hooks, []);
  assert.equal(statusOk([rep]), false);
  assert.match(formatStatus([rep]), /no hook found/);
});

test("webhook: a 403 or 404 names the admin:repo_hook scope", () => {
  for (const msg of ["gh api failed (exit 1): gh: Resource not accessible by integration (HTTP 403)", "gh api failed (exit 1): gh: Not Found (HTTP 404)"]) {
    const { gh } = fakeGh({ fail: msg });
    assert.throws(() => hookStatus(gh, "o/r", { url: URL }), /maintainer.*admin:repo_hook/);
    assert.throws(() => setupHook(gh, "o/r", { url: URL, secret: SECRET }), /admin:repo_hook/);
  }
});

test("webhook setup --repo runs outside a git checkout (it stops at the missing --url, before any gh call)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-no-git-"));
  try {
    const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "apm-flow.mjs");
    const r = spawnSync(process.execPath, [bin, "webhook", "setup", "--repo", "o/r"], { cwd: dir, encoding: "utf8" });
    assert.doesNotMatch(r.stderr, /Not inside a git repository/);
    assert.match(r.stderr, /setup needs --url/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
