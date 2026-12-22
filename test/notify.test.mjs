// Push rules: equal pushes collapse inside a window, and in autopilot the report pushes only what the maintainer must act on.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { requestDecision } from "../workflow/lib/engine/decisions.mjs";
import { NOTIFY_WINDOW_MS, report, sendNotify } from "../workflow/lib/notify.mjs";
import { stateDir } from "../workflow/lib/state.mjs";
import { setMode } from "../workflow/lib/supervisor-mode.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;

const tmp = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("sendNotify: the same push inside the window runs the command once, and again after the window", (t) => {
  const dir = tmp(t, "apm-notify-");
  const config = { ...base, notify: ["notify-test", "{title}", "{message}"] };
  const calls = [];
  const run = (cmd, args) => calls.push([cmd, ...args]);
  const T0 = Date.parse("2026-12-22T10:00:00Z");
  assert.equal(sendNotify(config, "t", "m", { dir, now: T0, run }), true);
  assert.equal(sendNotify(config, "t", "m", { dir, now: T0 + NOTIFY_WINDOW_MS - 1, run }), false, "inside the window");
  assert.equal(sendNotify(config, "t", "other", { dir, now: T0 + 1, run }), true, "another message is another key");
  assert.equal(sendNotify(config, "t", "m", { dir, now: T0 + NOTIFY_WINDOW_MS, run }), true, "after the window");
  assert.deepEqual(calls.map((c) => c[2]), ["m", "other", "m"]);
  // Equal text with another key (two stuck requests on one issue) is not a repeat.
  assert.equal(sendNotify(config, "t", "same", { dir, key: "permission:a", now: T0, run }), true);
  assert.equal(sendNotify(config, "t", "same", { dir, key: "permission:b", now: T0, run }), true);
  assert.equal(sendNotify(config, "t", "same", { dir, key: "permission:a", now: T0 + 1, run }), false);
  calls.length = 3;
  // Without a state directory every call pushes.
  assert.equal(sendNotify(config, "t", "m", { run }), true);
  assert.equal(sendNotify(config, "t", "m", { run }), true);
  assert.equal(calls.length, 5);
});

test("report: in autopilot only a maintainer-only decision pushes; copilot is unchanged", (t) => {
  const root = tmp(t, "apm-notify-report-");
  const config = { ...base, root, notify: ["notify-test", "{title}", "{message}"] };
  const gh = { openIssues: () => [], openPrs: () => [], issueItems: () => [], prItems: () => [], defaultBranch: () => "main", headAt: () => null, labeler: () => null };
  const dir = stateDir(root);
  const card = (key, maintainerOnly) => requestDecision(dir, { key, kind: "stalled", ref: { issue: 7 }, question: `Question ${key}?`, options: [{ id: "a", label: "Retry", effect: "retry" }, { id: "b", label: "Hold", effect: "hold" }], maintainerOnly }, Date.now());
  setMode(dir, "autopilot");
  card("routine", false);
  assert.equal(report(config, gh, { dryRun: true }), null, "a decision the supervisor can answer does not push");
  card("only-you", true);
  assert.match(report(config, gh, { dryRun: true }) ?? "", /APM|decision|Question/i, "a maintainer-only decision pushes");
  setMode(dir, "copilot");
  assert.ok(report(config, gh, { dryRun: true }), "copilot keeps its behavior");
});
