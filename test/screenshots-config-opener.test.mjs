import test from "node:test";
import assert from "node:assert/strict";
import { CONFIG_OPENERS, configCaptureResult } from "../scripts/screenshots/config-opener.mjs";

test("the opener order starts with Agents Lite Change and ends with the Settings pane", () => {
  assert.deepEqual(CONFIG_OPENERS, ["agents-lite-change", "profile-row", "settings-pane"]);
});

test("the Run settings section of Settings gives settings", () => {
  assert.equal(configCaptureResult({ settingsRuns: true, pageHeading: false, legacyPane: false }), "settings");
  assert.equal(configCaptureResult({ settingsRuns: true, pageHeading: true, legacyPane: true }), "settings");
});

test("the page heading gives page", () => {
  assert.equal(configCaptureResult({ pageHeading: true, legacyPane: false }), "page");
  assert.equal(configCaptureResult({ pageHeading: true, legacyPane: true }), "page");
});

test("only the legacy APM pane gives legacy", () => {
  assert.equal(configCaptureResult({ pageHeading: false, legacyPane: true }), "legacy");
});

test("none of them gives missing, which fails the capture", () => {
  assert.equal(configCaptureResult({ pageHeading: false, legacyPane: false }), "missing");
  assert.equal(configCaptureResult({ settingsRuns: false, pageHeading: false, legacyPane: false }), "missing");
});
