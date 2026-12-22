// The notifications page: the channel each catalog event shows.
import assert from "node:assert/strict";
import test from "node:test";
import { NOTIFY_EVENT_IDS } from "../shared/notify-events.mjs";
import { channelOf, hasModeRule, historyPane, NOTIFY_ROWS } from "../client/notifications.ts";

test("NOTIFY_ROWS: one row for every catalog event", () => {
  assert.deepEqual(NOTIFY_ROWS.map((r) => r.id), NOTIFY_EVENT_IDS);
});

test("channelOf and hasModeRule: no entry is push, inbox and off show as set, a mode rule is noted", () => {
  const config = { notifications: { events: { "pr.merged": { channel: "inbox" }, "report.status": { channel: "off" }, "engine.stalled": { channel: "push", modes: { autopilot: "inbox" } } } } };
  assert.equal(channelOf({}, "pr.ready"), "push");
  assert.equal(channelOf(config, "pr.merged"), "inbox");
  assert.equal(channelOf(config, "report.status"), "off");
  assert.equal(hasModeRule(config, "engine.stalled"), true);
  assert.equal(hasModeRule(config, "pr.merged"), false);
  assert.equal(hasModeRule({}, "pr.merged"), false);
});

test("historyPane: a failed refetch keeps the entries on screen; the error shows only when nothing was read", () => {
  const boom = new Error("state lock");
  assert.equal(historyPane({ isLoading: true, error: null, entries: undefined }), "loading");
  assert.equal(historyPane({ isLoading: false, error: boom, entries: undefined }), "error");
  assert.equal(historyPane({ isLoading: false, error: boom, entries: 3 }), "list");
  assert.equal(historyPane({ isLoading: false, error: boom, entries: 0 }), "empty");
  assert.equal(historyPane({ isLoading: false, error: null, entries: 0 }), "empty");
  assert.equal(historyPane({ isLoading: false, error: null, entries: 2 }), "list");
});
