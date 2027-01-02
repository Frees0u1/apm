// The Settings form draft reducer (client/settings-draft.ts): every transition SettingsView.tsx dispatches.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { boardDraftCount, draftReducer, initialDraft, isValidTimeZone, settingsDirtyCounts, timeZoneDirty, timeZonePatch, type Draft, type DraftAction } from "../client/settings-draft.ts";
import { settingsMessages } from "../client/i18n/settings-messages.ts";
import zhSettings from "../client/i18n/zh-CN/settings.ts";
import { saveTargetOf } from "../shared/panel-settings.ts";
import type { ConfigView } from "../shared/panel.ts";
import type { Settings } from "../shared/contracts.ts";

test("both layouts save the zone in machine settings", () => {
  for (const layout of ["legacy", "machine"]) {
    const view = { selection: { layout }, sources: {} } as ConfigView;
    assert.deepEqual(saveTargetOf(view, "report.timeZone"), { to: "settings" });
  }
});

const run = (s: Draft, ...actions: DraftAction[]) => actions.reduce(draftReducer, s);
const stored = {
  ghUser: "octo", ghPath: "/usr/bin/gh", repos: ["acme/a"], requests: { provider: "", model: "" }, sidebar: "lite",
  webhook: { enabled: true, notify: false },
  web: { enabled: false, host: "127.0.0.1", port: 8790, allowPublic: false },
} as unknown as Settings;

test("the first draft holds the stored values, no errors and key 0", () => {
  assert.deepEqual(initialDraft(stored), {
    ghUser: "octo", ghPath: "/usr/bin/gh", repos: ["acme/a"], requests: stored.requests, notify: false, sidebar: "lite", web: stored.web, timeZone: { kind: "clean" }, gen: 0, tzGen: 0, errors: {},
  });
});

test("edit sets one field; a new account, gh path or web value drops the error beside it", () => {
  const s = run(initialDraft(stored), { type: "invalid", errors: { ghUser: "u", ghPath: "p", repos: "r", webHost: "wh", webPort: "wp", other: "o" } });
  const user = run(s, { type: "edit", field: "ghUser", value: "hub" });
  assert.equal(user.ghUser, "hub");
  assert.deepEqual(user.errors, { ghUser: undefined, ghPath: "p", repos: "r", webHost: "wh", webPort: "wp", other: "o" });
  const path = run(s, { type: "edit", field: "ghPath", value: "/opt/gh" });
  assert.equal(path.ghPath, "/opt/gh");
  assert.equal(path.errors.ghPath, undefined);
  assert.equal(path.errors.ghUser, "u");
  const web = run(s, { type: "edit", field: "web", value: { ...stored.web, port: 8791 } });
  assert.equal(web.web.port, 8791);
  assert.equal(web.errors.webHost, undefined);
  assert.equal(web.errors.webPort, undefined);
  assert.equal(web.errors.ghUser, "u");
  assert.equal(web.errors.repos, "r");
  assert.equal(web.gen, 0);
  // The other fields keep every error.
  const repos = run(s, { type: "edit", field: "repos", value: ["acme/b"] }, { type: "edit", field: "notify", value: true }, { type: "edit", field: "sidebar", value: "rich" },
    { type: "edit", field: "requests", value: { provider: "claude", model: "" } as Settings["requests"] });
  assert.deepEqual(repos.repos, ["acme/b"]);
  assert.equal(repos.notify, true);
  assert.equal(repos.sidebar, "rich");
  assert.equal(repos.requests.provider, "claude");
  assert.deepEqual(repos.errors, s.errors);
  assert.equal(repos.gen, 0, "an edit does not remount the text fields");
});

test("invalid replaces the errors; clearErrors drops them", () => {
  const s = run(initialDraft(stored), { type: "invalid", errors: { other: "o" } }, { type: "invalid", errors: { repos: "Choose at least one repository" } });
  assert.deepEqual(s.errors, { repos: "Choose at least one repository" });
  assert.deepEqual(run(s, { type: "clearErrors" }).errors, {});
});

test("load (Save success and Discard) sets every field, clears the errors and remounts the text fields", () => {
  const edited = run(initialDraft(stored), { type: "edit", field: "ghUser", value: "hub" }, { type: "edit", field: "notify", value: true }, { type: "editTimeZone", value: "UTC" }, { type: "invalid", errors: { other: "o", timeZone: "bad" } });
  const discarded = run(edited, { type: "load", settings: stored });
  assert.deepEqual(discarded, { ...initialDraft(stored), gen: 1, tzGen: 1 });
  const saved = { ...stored, ghUser: "hub", repos: ["acme/a", "acme/b"], webhook: { enabled: true, notify: true } } as Settings;
  assert.deepEqual(run(discarded, { type: "load", settings: saved }), { ...initialDraft(saved), gen: 2, tzGen: 2 });
});

test("Time zone draft transitions: edit, reset, discard, clearTimeZone, and partial-failure keepTimeZone", () => {
  const currentStored = { zone: "Asia/Singapore", host: "Europe/Berlin", stored: true };
  const currentHost = { zone: "Europe/Berlin", host: "Europe/Berlin", stored: false };
  const s0 = initialDraft(stored);
  assert.equal(timeZoneDirty(s0.timeZone, currentStored), false);
  assert.equal(timeZonePatch(s0.timeZone, currentStored), null);
  assert.equal(timeZoneDirty(s0.timeZone, null), false);

  // Typing a new zone marks it dirty without remounting the input and clears prior timeZone errors.
  const s1 = run(s0, { type: "invalid", errors: { timeZone: "bad", repos: "r" } }, { type: "editTimeZone", value: "  UTC  " });
  assert.deepEqual(s1.timeZone, { kind: "edit", value: "  UTC  " });
  assert.equal(s1.tzGen, 0);
  assert.equal(s1.errors.timeZone, undefined);
  assert.equal(s1.errors.repos, "r");
  assert.equal(timeZoneDirty(s1.timeZone, currentStored), true);
  assert.deepEqual(timeZonePatch(s1.timeZone, currentStored), { timeZone: "UTC" });

  // Typing the same effective zone (even with surrounding spaces) normalizes back to clean without remounting, so polls keep updating the field.
  const sSame = run(s1, { type: "editTimeZone", value: "  Asia/Singapore  ", currentZone: "Asia/Singapore" });
  assert.deepEqual(sSame.timeZone, { kind: "clean" });
  assert.equal(sSame.tzGen, 0);
  assert.equal(timeZoneDirty(sSame.timeZone, currentStored), false);
  assert.equal(timeZonePatch(sSame.timeZone, currentStored), null);

  // Reset stages { timeZone: null } when stored, and remounts the input to show the host default.
  const sReset = run(s1, { type: "resetTimeZone", stored: true });
  assert.deepEqual(sReset.timeZone, { kind: "reset" });
  assert.equal(sReset.tzGen, 1);
  assert.equal(timeZoneDirty(sReset.timeZone, currentStored), true);
  assert.deepEqual(timeZonePatch(sReset.timeZone, currentStored), { timeZone: null });
  assert.equal(timeZoneDirty(sReset.timeZone, currentHost), false);

  // Reset when already on host default reverts an unsaved edit back to clean.
  const sResetHost = run(s1, { type: "resetTimeZone", stored: false });
  assert.deepEqual(sResetHost.timeZone, { kind: "clean" });
  assert.equal(sResetHost.tzGen, 1);

  // Saving only Time zone clears the Time zone draft and bumps tzGen without bumping board gen.
  const sClear = run(s1, { type: "clearTimeZone" });
  assert.deepEqual(sClear.timeZone, { kind: "clean" });
  assert.equal(sClear.gen, 0);
  assert.equal(sClear.tzGen, 1);

  // Partial failure: board save succeeded, preferencesSet failed -> board reloads, Time zone draft and error stay.
  const saved = { ...stored, ghUser: "hub" } as Settings;
  const sPartial = run(s1, { type: "load", settings: saved, keepTimeZone: true, errors: { timeZone: "Couldn't save" } });
  assert.equal(sPartial.ghUser, "hub");
  assert.equal(sPartial.gen, 1);
  assert.deepEqual(sPartial.timeZone, { kind: "edit", value: "  UTC  " });
  assert.equal(sPartial.tzGen, 0);
  assert.deepEqual(sPartial.errors, { timeZone: "Couldn't save" });
});

test("isValidTimeZone accepts IANA names and UTC and rejects empty, offset, and unknown values", () => {
  assert.equal(isValidTimeZone("UTC"), true);
  assert.equal(isValidTimeZone("Asia/Singapore"), true);
  assert.equal(isValidTimeZone("  America/New_York  "), true);
  assert.equal(isValidTimeZone(""), false);
  assert.equal(isValidTimeZone("   "), false);
  assert.equal(isValidTimeZone("+08:00"), false);
  assert.equal(isValidTimeZone("Mars/Olympus"), false);
});

test("Time zone heading and row labels do not repeat in en or zh-CN, and SettingsView has one Save flow", () => {
  assert.notEqual(settingsMessages["settings.timeZone.title"], settingsMessages["settings.timeZone.row"]);
  assert.notEqual(zhSettings["settings.timeZone.title"], zhSettings["settings.timeZone.row"]);
  assert.equal("settings.timeZone.saveA11y" in settingsMessages, false);
  assert.equal("settings.timeZone.saveA11y" in zhSettings, false);

  const src = readFileSync(new URL("../client/SettingsView.tsx", import.meta.url), "utf8");
  const tzBlock = src.slice(src.indexOf("function TimeZoneSettings("), src.indexOf("function RequestSettings("));
  assert.doesNotMatch(tzBlock, /common\.save|settings\.timeZone\.saveA11y/);
  assert.match(tzBlock, /trailing=\{<Btn[^>]*settings\.timeZone\.reset/);
  assert.match(tzBlock, /if \(!dirty && base !== zone\) setBase\(zone\)/);
  assert.match(src, /type: "editTimeZone", value, currentZone: tzZone/);
});

test("SettingsView has no repeated block of six setters: Save and Discard both load", () => {
  const src = readFileSync(new URL("../client/SettingsView.tsx", import.meta.url), "utf8");
  assert.equal(src.match(/dispatch\(\{ type: "load", settings: /g)?.length, 2);
  assert.doesNotMatch(src, /setGhUser|setGhPath|setNotify|setSidebar|setGen/);
});

test("boardDraftCount counts every unsaved Board preferences field and Time zone edit, and settingsDirtyCounts splits leave vs repoSwitch", () => {
  const tzStored = { zone: "Asia/Singapore", host: "Europe/Berlin", stored: true };
  const tzHost = { zone: "Europe/Berlin", host: "Europe/Berlin", stored: false };
  const clean = initialDraft(stored);
  assert.equal(boardDraftCount(stored, clean, tzStored), 0);
  assert.equal(boardDraftCount(stored, clean, null), 0);

  // Each Board preferences field counts as one change.
  assert.equal(boardDraftCount(stored, run(clean, { type: "edit", field: "repos", value: ["acme/a", "acme/b"] }), tzStored), 1);
  assert.equal(boardDraftCount(stored, run(clean, { type: "edit", field: "sidebar", value: "rich" }), tzStored), 1);
  assert.equal(boardDraftCount(stored, run(clean, { type: "edit", field: "notify", value: true }), tzStored), 1);
  assert.equal(boardDraftCount(stored, run(clean, { type: "edit", field: "web", value: { ...stored.web, enabled: true } }), tzStored), 1);
  assert.equal(boardDraftCount(stored, run(clean, { type: "edit", field: "web", value: { ...stored.web, host: "0.0.0.0" } }), tzStored), 1);
  assert.equal(boardDraftCount(stored, run(clean, { type: "edit", field: "web", value: { ...stored.web, port: 8791 } }), tzStored), 1);
  assert.equal(boardDraftCount(stored, run(clean, { type: "edit", field: "web", value: { ...stored.web, allowPublic: true } }), tzStored), 1);
  assert.equal(boardDraftCount(stored, run(clean, { type: "edit", field: "requests", value: { provider: "claude", model: "" } as Settings["requests"] }), tzStored), 1);
  assert.equal(boardDraftCount(stored, run(clean, { type: "edit", field: "requests", value: { provider: "", model: "opus" } as Settings["requests"] }), tzStored), 1);
  assert.equal(boardDraftCount(stored, run(clean, { type: "edit", field: "ghUser", value: "hub" }), tzStored), 1);
  assert.equal(boardDraftCount(stored, run(clean, { type: "edit", field: "ghPath", value: "/opt/gh" }), tzStored), 1);

  // Time zone edit and reset (only when stored) count as one change each.
  assert.equal(boardDraftCount(stored, run(clean, { type: "editTimeZone", value: "UTC" }), tzStored), 1);
  assert.equal(boardDraftCount(stored, run(clean, { type: "resetTimeZone", stored: true }), tzStored), 1);
  assert.equal(boardDraftCount(stored, run(clean, { type: "resetTimeZone", stored: false }), tzHost), 0);

  // Multiple edits sum across Board preferences and Time zone.
  const multi = run(
    clean,
    { type: "edit", field: "sidebar", value: "rich" },
    { type: "edit", field: "ghUser", value: "hub" },
    { type: "editTimeZone", value: "UTC" },
  );
  assert.equal(boardDraftCount(stored, multi, tzStored), 3);

  // Leaving Settings sums Board preferences + Time zone + Run settings; a repository switch counts only Run settings.
  assert.deepEqual(settingsDirtyCounts(0, 0), { leave: 0, repoSwitch: 0 });
  assert.deepEqual(settingsDirtyCounts(3, 0), { leave: 3, repoSwitch: 0 });
  assert.deepEqual(settingsDirtyCounts(3, 2), { leave: 5, repoSwitch: 2 });
  assert.deepEqual(settingsDirtyCounts(0, 2), { leave: 2, repoSwitch: 2 });
});
