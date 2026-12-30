// The notifications page: the channel each catalog event shows.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { NOTIFY_EVENT_IDS } from "../shared/notify-events.mjs";
import { changeErrors } from "../shared/panel.ts";
import { splitKey } from "../shared/config-schema.mjs";
import en from "../client/i18n/catalogs/en.ts";
import zhCN from "../client/i18n/catalogs/zh-CN.ts";
import type { MessageKey } from "../client/i18n/index.ts";
import { channelChange, channelKey, channelOf, eventLabel, formatModeRules, hasModeRule, historyPane, isMachineEvent, modeRulesOf, NOTIFY_ROWS, rowStep, shownChannel, writeRequest } from "../client/notifications.ts";

test("NOTIFY_ROWS: one row for every catalog event with localized human-readable titles in en and zh-CN", () => {
  assert.deepEqual(NOTIFY_ROWS.map((r) => r.id), NOTIFY_EVENT_IDS);
  const tEn = (k: MessageKey) => String(en.messages[k]);
  const tZh = (k: MessageKey) => String(zhCN.messages[k]);
  for (const row of NOTIFY_ROWS) {
    assert.ok(row.labelKey, `missing labelKey for ${row.id}`);
    const enLabel = eventLabel(row.id, tEn);
    const zhLabel = eventLabel(row.id, tZh);
    assert.notEqual(enLabel, row.id, `en label must not be raw id ${row.id}`);
    assert.notEqual(zhLabel, row.id, `zh-CN label must not be raw id ${row.id}`);
    assert.equal(enLabel.includes("."), false, `en label for ${row.id} must not be dotted: ${enLabel}`);
    assert.equal(zhLabel.includes("."), false, `zh-CN label for ${row.id} must not be dotted: ${zhLabel}`);
    assert.notEqual(zhLabel, enLabel, `zh-CN label for ${row.id} must be localized`);
  }
});

test("NotificationsView renders localized event titles without raw id or mono", () => {
  const src = readFileSync(new URL("../client/NotificationsView.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(src, /label=\{row\.id\}/);
  assert.doesNotMatch(src, /<SettingRow[^>]*\bmono\b/);
  assert.match(src, /eventLabel\(row\.id,\s*t\)/);
});

test("History shows the stored title once, for a new entry and an old entry with no reference", () => {
  const src = readFileSync(new URL("../client/NotificationsView.tsx", import.meta.url), "utf8");
  // The row prints `e.title` as stored: it adds no prefix and shows no second copy, so an old title stays old and a new one keeps its one prefix.
  assert.equal(src.match(/\be\.title\b/g)?.length, 1);
  assert.match(src, /\{e\.title\}<\/Text>/);
  // An entry with no `ref` and no machine event is the same row without the link wrapper.
  assert.match(src, /if \(!isMachineEvent\(e\.event\)\) return body;/);
});

test("A machine event row opens the Machine page; a row with a ref keeps opening its card", () => {
  const src = readFileSync(new URL("../client/NotificationsView.tsx", import.meta.url), "utf8");
  assert.match(src, /onPress=\{onShowMachine\}/);
  assert.match(src, /onShowIssue\(e\.repo \?\? repo, ref\.number\)/);
  assert.equal(isMachineEvent("engine.host-overloaded"), true);
  assert.equal(isMachineEvent("pr.merged"), false);
  assert.ok(NOTIFY_EVENT_IDS.includes("engine.host-overloaded"));
});

test("channelOf, modeRulesOf, and hasModeRule: handle both string shorthand and { channel } objects", () => {
  const config = {
    notifications: {
      events: {
        "pr.merged": { channel: "inbox" },
        "report.status": { channel: "off" },
        "engine.stalled": { channel: "push", modes: { autopilot: "inbox" } },
        "report.needs-you": { channel: "push", modes: { autopilot: { channel: "off" }, copilot: { channel: "inbox" } } },
      },
    },
  };
  assert.equal(channelOf({}, "pr.ready"), "push");
  assert.equal(channelOf(config, "pr.merged"), "inbox");
  assert.equal(channelOf(config, "report.status"), "off");
  assert.equal(hasModeRule(config, "engine.stalled"), true);
  assert.equal(hasModeRule(config, "report.needs-you"), true);
  assert.equal(hasModeRule(config, "pr.merged"), false);
  assert.equal(hasModeRule({}, "pr.merged"), false);

  assert.deepEqual(modeRulesOf(config, "engine.stalled"), [{ mode: "autopilot", channel: "inbox" }]);
  assert.deepEqual(modeRulesOf(config, "report.needs-you"), [
    { mode: "autopilot", channel: "off" },
    { mode: "copilot", channel: "inbox" },
  ]);
  assert.deepEqual(modeRulesOf(config, "pr.merged"), []);

  const tEn = (k: MessageKey) => String(en.messages[k]);
  const tZh = (k: MessageKey) => String(zhCN.messages[k]);
  assert.equal(formatModeRules(modeRulesOf(config, "engine.stalled"), tEn), "Autopilot: inbox");
  assert.equal(formatModeRules(modeRulesOf(config, "engine.stalled"), tZh), "Autopilot: 收件箱");
  assert.match(String(en.messages["settings.notifications.modeRule"]), /\{rules\}/);
  assert.match(String(en.messages["settings.notifications.modeRule"]), /APM configuration › Engine and notify/);
  assert.match(String(zhCN.messages["settings.notifications.modeRule"]), /\{rules\}/);
  assert.match(String(zhCN.messages["settings.notifications.modeRule"]), /APM 配置 › 引擎与通知/);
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
