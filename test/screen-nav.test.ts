// The Board screen's navigation reducer (client/screen-nav.ts): every transition Screen.tsx dispatches.
import assert from "node:assert/strict";
import test from "node:test";
import { initialNav, navReducer, type NavAction, type NavState } from "../client/screen-nav.ts";

const run = (s: NavState, ...actions: NavAction[]) => actions.reduce(navReducer, s);

test("Permissions opens the selected repository and returns to Settings", () => {
  const state = run(initialNav, { type: "openPanel", panel: "settings" }, { type: "openPanel", panel: "apm-config", focus: "permissions", repo: "a/b" });
  assert.equal(state.configRepo, "a/b");
  const switched = run(state, { type: "switchRepo" });
  assert.equal(switched.configRepo, undefined);
  assert.equal(switched.panel, "apm-config");
  assert.equal(run(switched, { type: "closePanel" }).panel, "settings");
  assert.equal(state.configFocus, "permissions");
  assert.equal(run(state, { type: "closePanel" }).panel, "settings");
});

test("showView shows a view in place of any open page", () => {
  const s = run(initialNav, { type: "openPanel", panel: "settings" }, { type: "showView", view: "stats" });
  assert.equal(s.view, "stats");
  assert.equal(s.panel, null);
});

test("openPanel sets the focus of the configuration page only; closePanel closes any page", () => {
  const profile = run(initialNav, { type: "openPanel", panel: "apm-config", focus: "profile" });
  assert.equal(profile.panel, "apm-config");
  assert.equal(profile.configFocus, "profile");
  // Settings and notifications keep the last focus; the configuration page without a focus drops it.
  assert.equal(run(profile, { type: "openPanel", panel: "settings" }).configFocus, "profile");
  assert.equal(run(profile, { type: "openPanel", panel: "notifications" }).panel, "notifications");
  assert.equal(run(profile, { type: "openPanel", panel: "apm-config" }).configFocus, undefined);
  assert.equal(run(profile, { type: "closePanel" }).panel, null);
  assert.equal(run(profile, { type: "closePanel" }).view, profile.view);
});

test("openReview without a pull request shows For you and focuses nothing", () => {
  const s = run(initialNav, { type: "showView", view: "tasks" }, { type: "openPanel", panel: "settings" }, { type: "openReview" });
  assert.equal(s.view, "reviews");
  assert.equal(s.panel, null);
  assert.equal(s.focusPr, null);
  assert.equal(s.highlight, null);
});

test("openReview with a pull request outlines it and bumps the focus nonce on each repeat", () => {
  const once = run(initialNav, { type: "openReview", key: "acme/a#5" });
  assert.equal(once.highlight, "acme/a#5");
  assert.deepEqual(once.focusPr, { key: "acme/a#5", nonce: 1 });
  const twice = run(once, { type: "openReview", key: "acme/a#5" });
  assert.deepEqual(twice.focusPr, { key: "acme/a#5", nonce: 2 }, "the same pull request asked for again fires again");
  assert.deepEqual(run(twice, { type: "consumeFocus" }, { type: "openReview", key: "acme/a#6" }).focusPr, { key: "acme/a#6", nonce: 1 });
});

test("openApm shows the APM view with no run to open", () => {
  const s = run(initialNav, { type: "openRuns", run: "r1" }, { type: "openPanel", panel: "settings" }, { type: "openApm" });
  assert.equal(s.view, "apm");
  assert.equal(s.panel, null);
  assert.equal(s.apmRun, null);
});

test("openRuns shows Agents, bumps the Lite request, and bumps the run nonce only with a run", () => {
  const withRun = run(initialNav, { type: "openRuns", run: "r1" });
  assert.equal(withRun.view, "agents");
  assert.equal(withRun.panel, null);
  assert.equal(withRun.liteRequest, 1);
  assert.deepEqual(withRun.apmRun, { run: "r1", nonce: 1 });
  const again = run(withRun, { type: "openRuns", run: "r1" });
  assert.deepEqual(again.apmRun, { run: "r1", nonce: 2 }, "the same run asked for again fires again");
  assert.equal(again.liteRequest, 2);
  const list = run(again, { type: "openRuns" });
  assert.equal(list.apmRun, null, "without a run the Runs list opens");
  assert.equal(list.liteRequest, 3);
});

test("showIssue shows Tasks with the card outlined; openNeeds shows For you and bumps its nonce", () => {
  const issue = run(initialNav, { type: "openPanel", panel: "settings" }, { type: "showIssue", key: "acme/a#9" });
  assert.equal(issue.view, "tasks");
  assert.equal(issue.panel, null);
  assert.equal(issue.highlight, "acme/a#9");
  const needs = run(issue, { type: "openNeeds" }, { type: "openNeeds" });
  assert.equal(needs.view, "reviews");
  assert.equal(needs.needsNonce, 2);
});

test("switchRepo drops the Review focus and the run to open, and keeps the rest", () => {
  const s = run(initialNav, { type: "openReview", key: "acme/a#5" }, { type: "openRuns", run: "r1" });
  const switched = navReducer(s, { type: "switchRepo" });
  assert.equal(switched.focusPr, null);
  assert.equal(switched.apmRun, null);
  assert.equal(switched.view, "agents");
  assert.equal(switched.liteRequest, 1);
  assert.equal(switched.highlight, "acme/a#5");
});

test("openRuns with a filter sets a one-shot runs filter; without one it clears it", () => {
  const withFilter = run(initialNav, { type: "openRuns", filter: "attention" });
  assert.equal(withFilter.view, "agents");
  assert.deepEqual(withFilter.runsFilter, { filter: "attention", nonce: 1 });
  assert.equal(withFilter.apmRun, null);
  const again = run(withFilter, { type: "openRuns", filter: "attention" });
  assert.deepEqual(again.runsFilter, { filter: "attention", nonce: 2 }, "the same filter asked for again fires again");
  const cleared = run(again, { type: "openRuns" });
  assert.equal(cleared.runsFilter, null, "a later open with no request reuses no stale filter");
  assert.equal(run(cleared, { type: "consumeRunsFilter" }), cleared);
  const consumed = run(again, { type: "consumeRunsFilter" });
  assert.equal(consumed.runsFilter, null);
});

test("switchRepo drops the runs filter", () => {
  const s = run(initialNav, { type: "openRuns", filter: "attention" });
  assert.deepEqual(navReducer(s, { type: "switchRepo" }).runsFilter, null);
});

test("the clears return the same state when nothing is left to clear", () => {
  assert.equal(navReducer(initialNav, { type: "switchRepo" }), initialNav);
  assert.equal(navReducer(initialNav, { type: "consumeFocus" }), initialNav);
  assert.equal(navReducer(initialNav, { type: "consumeRun" }), initialNav);
  assert.equal(navReducer(initialNav, { type: "consumeRunsFilter" }), initialNav);
  assert.equal(navReducer(initialNav, { type: "clearHighlight" }), initialNav);
  const s = run(initialNav, { type: "openReview", key: "acme/a#5" }, { type: "openRuns", run: "r1" });
  assert.equal(run(s, { type: "consumeFocus" }).focusPr, null);
  assert.equal(run(s, { type: "consumeRun" }).apmRun, null);
  assert.equal(run(s, { type: "clearHighlight" }).highlight, null);
});
