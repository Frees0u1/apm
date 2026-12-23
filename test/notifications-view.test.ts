// The notifications page: the channel each catalog event shows.
import assert from "node:assert/strict";
import test from "node:test";
import { NOTIFY_EVENT_IDS } from "../shared/notify-events.mjs";
import { changeErrors } from "../shared/panel.ts";
import { splitKey } from "../shared/config-schema.mjs";
import { channelChange, channelKey, channelOf, hasModeRule, historyPane, NOTIFY_ROWS, rowStep, shownChannel, writeRequest } from "../client/notifications.ts";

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

test("channelChange: one bracket key for a dotted id, the channel only, no modes key", () => {
  assert.deepEqual(channelChange("pr.ready", "inbox"), { 'notifications.events["pr.ready"].channel': "inbox" });
  assert.equal(channelKey("pr.ready"), 'notifications.events["pr.ready"].channel');
  assert.deepEqual(Object.keys(channelChange("engine.stalled", "off")), ['notifications.events["engine.stalled"].channel']);
  for (const id of NOTIFY_EVENT_IDS) assert.deepEqual(splitKey(channelKey(id)), ["notifications", "events", id, "channel"]);
});

test("channelChange: the board save check accepts the key of every event and each channel, and refuses a bad one", () => {
  for (const id of NOTIFY_EVENT_IDS) for (const ch of ["push", "inbox", "off"] as const) {
    const [[key, value]] = Object.entries(channelChange(id, ch));
    assert.deepEqual(changeErrors(key, value), [], `${id} ${ch}`);
  }
  assert.notDeepEqual(changeErrors(channelKey("pr.ready"), "loud"), []);
});

test("rowStep: a refusal shows the read channel again and keeps the value for Retry; a new write clears the error", () => {
  let s = rowStep({}, { type: "start", channel: "off" });
  assert.equal(shownChannel("push", s), "off");
  s = rowStep(s, { type: "refused", error: "locked" });
  assert.equal(shownChannel("push", s), "push");
  assert.deepEqual(s, { error: "locked", retry: "off" });
  assert.deepEqual(writeRequest("p", "pr.ready", "push", s, s.retry!), channelChange("pr.ready", "off"));
  s = rowStep(s, { type: "start", channel: "off" });
  assert.deepEqual(s, { pending: "off" });
  assert.deepEqual(rowStep(s, { type: "done" }), {});
});

test("rowStep: a saved channel stays on the row when the settings read after it fails", () => {
  const s = rowStep(rowStep({}, { type: "start", channel: "inbox" }), { type: "unread" });
  assert.deepEqual(s, { saved: "inbox" });
  assert.equal(shownChannel("push", s), "inbox");
  assert.equal(shownChannel("push", rowStep(s, { type: "done" })), "push");
});

test("writeRequest: nothing is sent with no profile, while a write runs, or for the channel the row shows", () => {
  assert.equal(writeRequest(null, "pr.ready", "push", undefined, "off"), null);
  assert.equal(writeRequest(undefined, "pr.ready", "push", undefined, "off"), null);
  assert.equal(writeRequest("p", "pr.ready", "push", { pending: "inbox" }, "off"), null);
  assert.equal(writeRequest("p", "pr.ready", "inbox", undefined, "inbox"), null);
  assert.equal(writeRequest("p", "pr.ready", "push", { saved: "inbox" }, "inbox"), null);
  assert.deepEqual(writeRequest("p", "pr.ready", "push", undefined, "inbox"), { 'notifications.events["pr.ready"].channel': "inbox" });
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
