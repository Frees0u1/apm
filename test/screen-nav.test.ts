// The Board screen's navigation reducer (client/screen-nav.ts): every transition Screen.tsx dispatches.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { discardCountsAfter, findConfiguredRepo, initialNav, machineLink, machineLinkStep, navReducer, paramNavAction, type NavAction, type NavState } from "../client/screen-nav.ts";

const run = (s: NavState, ...actions: NavAction[]) => actions.reduce(navReducer, s);

test("a shortcut opens Settings on its group, and Back returns to the view that opened it", () => {
  const state = run(initialNav, { type: "showView", view: "agents" }, { type: "openSettings", target: "runs", from: "view" });
  assert.equal(state.panel, "settings");
  assert.deepEqual(state.settingsTarget, { target: "runs", nonce: 1 });
  assert.equal(state.settingsFrom, "view");
  // A repository switch keeps Settings open on the same group.
  const switched = run(state, { type: "switchRepo" });
  assert.equal(switched.panel, "settings");
  assert.deepEqual(switched.settingsTarget, state.settingsTarget);
  const back = run(state, { type: "closeSettings" });
  assert.equal(back.panel, null);
  assert.equal(back.view, "agents");
  assert.equal(back.settingsTarget, null);
  assert.equal(back.settingsFrom, null);
});

test("the same shortcut twice fires twice, and the profile link returns to the Machine page", () => {
  const once = run(initialNav, { type: "openMachine" }, { type: "openSettings", target: "profile", from: "machine" });
  assert.deepEqual(once.settingsTarget, { target: "profile", nonce: 1 });
  assert.equal(run(once, { type: "closeSettings" }).panel, "machine");
  const twice = run(once, { type: "openSettings", target: "profile", from: "machine" });
  assert.equal(twice.settingsTarget?.nonce, 2);
});

test("the toolbar button opens Settings with no target and no opener; Settings shortcuts never leak into other pages", () => {
  const shortcut = run(initialNav, { type: "openSettings", target: "permissions", from: "view" });
  const plain = run(shortcut, { type: "openPanel", panel: "settings" });
  assert.equal(plain.settingsTarget, null);
  assert.equal(plain.settingsFrom, null);
  assert.equal(run(shortcut, { type: "openMachine" }).settingsFrom, null);
  assert.equal(run(shortcut, { type: "closePanel" }).panel, null);
  assert.equal(run(shortcut, { type: "showView", view: "stats" }).settingsTarget, null);
});

test("showView shows a view in place of any open page", () => {
  const s = run(initialNav, { type: "openPanel", panel: "settings" }, { type: "showView", view: "stats" });
  assert.equal(s.view, "stats");
  assert.equal(s.panel, null);
});

test("closePanel closes any page and keeps the view", () => {
  const notes = run(initialNav, { type: "openPanel", panel: "notifications" });
  assert.equal(notes.panel, "notifications");
  assert.equal(run(notes, { type: "closePanel" }).panel, null);
  assert.equal(run(notes, { type: "closePanel" }).view, notes.view);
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

test("openRuns shows Agents, bumps the Lite request, and handles optional run and filter requests", () => {
  const withRun = run(initialNav, { type: "openRuns", run: "r1" });
  assert.equal(withRun.view, "agents");
  assert.equal(withRun.panel, null);
  assert.equal(withRun.liteRequest, 1);
  assert.deepEqual(withRun.apmRun, { run: "r1", nonce: 1 });
  assert.equal(withRun.runsFilter, null);
  const again = run(withRun, { type: "openRuns", run: "r1" });
  assert.deepEqual(again.apmRun, { run: "r1", nonce: 2 }, "the same run asked for again fires again");
  assert.equal(again.liteRequest, 2);
  const withFilter = run(again, { type: "openRuns", filter: "attention" });
  assert.equal(withFilter.apmRun, null);
  assert.deepEqual(withFilter.runsFilter, { filter: "attention", nonce: 1 });
  const filterAgain = run(withFilter, { type: "openRuns", filter: "attention" });
  assert.deepEqual(filterAgain.runsFilter, { filter: "attention", nonce: 2 }, "the same filter asked for again fires again");
  const list = run(filterAgain, { type: "openRuns" });
  assert.equal(list.apmRun, null, "without a run the Runs list opens");
  assert.equal(list.runsFilter, null, "without a filter a pending filter request is cleared");
  assert.equal(list.liteRequest, 5);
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

test("switchRepo drops the Review focus, the run to open and the pending Runs filter, and keeps the rest", () => {
  const s = run(initialNav, { type: "openReview", key: "acme/a#5" }, { type: "openRuns", run: "r1", filter: "attention" });
  const switched = navReducer(s, { type: "switchRepo" });
  assert.equal(switched.focusPr, null);
  assert.equal(switched.apmRun, null);
  assert.equal(switched.runsFilter, null);
  assert.equal(switched.view, "agents");
  assert.equal(switched.liteRequest, 1);
  assert.equal(switched.highlight, "acme/a#5");
});

test("the clears return the same state when nothing is left to clear", () => {
  assert.equal(navReducer(initialNav, { type: "switchRepo" }), initialNav);
  assert.equal(navReducer(initialNav, { type: "consumeFocus" }), initialNav);
  assert.equal(navReducer(initialNav, { type: "consumeRun" }), initialNav);
  assert.equal(navReducer(initialNav, { type: "consumeRunsFilter" }), initialNav);
  assert.equal(navReducer(initialNav, { type: "clearHighlight" }), initialNav);
  const s = run(initialNav, { type: "openReview", key: "acme/a#5" }, { type: "openRuns", run: "r1", filter: "attention" });
  assert.equal(run(s, { type: "consumeFocus" }).focusPr, null);
  assert.equal(run(s, { type: "consumeRun" }).apmRun, null);
  assert.equal(run(s, { type: "consumeRunsFilter" }).runsFilter, null);
  assert.equal(run(s, { type: "clearHighlight" }).highlight, null);
});

test("Machine opens over any view, toggles closed, and any view tab leaves it", () => {
  const open = run(initialNav, { type: "showView", view: "tasks" }, { type: "openMachine" });
  assert.equal(open.panel, "machine");
  assert.equal(open.view, "tasks");
  // Machine button exit: closePanel leaves Machine and returns to the prior view.
  const toggled = run(open, { type: "closePanel" });
  assert.equal(toggled.panel, null);
  assert.equal(toggled.view, "tasks");
  // View tab exit to a different tab leaves Machine and opens that view.
  const otherTab = run(open, { type: "showView", view: "stats" });
  assert.equal(otherTab.panel, null);
  assert.equal(otherTab.view, "stats");
  // View tab exit to the prior tab also leaves Machine and opens that view.
  const sameTab = run(open, { type: "showView", view: "tasks" });
  assert.equal(sameTab.panel, null);
  assert.equal(sameTab.view, "tasks");
  assert.equal(run(initialNav, { type: "openPanel", panel: "settings" }, { type: "openMachine" }).panel, "machine");
});

test("MachinePage has no Back button or onBack prop and keeps the Machine heading", () => {
  const pageSrc = readFileSync(new URL("../client/MachinePage.tsx", import.meta.url), "utf8");
  assert.match(pageSrc, /export function MachinePage\(\{ openAgent, repo, onRunSettings \}: \{ openAgent\?: \(agentId: string\) => void; repo\?: string; onRunSettings\?\(\): void \}\)/);
  assert.match(pageSrc, /<ProvidersPanel feed=\{feed\} repo=\{repo\} onRunSettings=\{onRunSettings\} \/>/);
  assert.match(pageSrc, /<MachineDecisions openAgent=\{openAgent\} \/>/);
  assert.doesNotMatch(pageSrc, /\bonBack\b/);
  assert.doesNotMatch(pageSrc, /ChevronLeft|common\.back|backA11y/);
  assert.match(pageSrc, /accessibilityRole="header"[\s\S]*shell\.machine\.title/);
  const screenSrc = readFileSync(new URL("../client/Screen.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(screenSrc, /<MachinePage[^>]*onBack/);
  assert.match(screenSrc, /\{machineOpen \? <MachinePage openAgent=\{openAgent\} \/> : content\}/);
  // With a repository the page also links to Run settings at the selected profile; the reduced row above onboarding has none.
  assert.match(screenSrc, /machine: \(\) => <MachinePage openAgent=\{openAgent\} repo=\{repo\} onRunSettings=\{\(\) => openSettings\("profile", "machine"\)\} \/>/);
});

test("Screen: the reduced toolbar toggles Machine closed with no repository", () => {
  const src = readFileSync(new URL("../client/Screen.tsx", import.meta.url), "utf8");
  assert.match(src, /const toggleMachine = \(\) => guard\(\(\) => dispatch\(machineOpen \? \{ type: "closePanel" \} : \{ type: "openMachine" \}\)\)/);
  assert.match(src, /const noRepoShell = \(content: ReactNode\) => \([\s\S]*<MachineButton open=\{machineOpen\} onPress=\{toggleMachine\} \/>[\s\S]*\{machineOpen \? <MachinePage openAgent=\{openAgent\} \/> : content\}/);
});

test("switchRepo keeps the Machine page open and still drops the repository requests", () => {
  const s = run(initialNav, { type: "openReview", key: "acme/a#5" }, { type: "openRuns", run: "r1", filter: "attention" }, { type: "openMachine" });
  const switched = navReducer(s, { type: "switchRepo" });
  assert.equal(switched.panel, "machine");
  assert.equal(switched.focusPr, null);
  assert.equal(switched.apmRun, null);
  assert.equal(switched.runsFilter, null);
});

test("machineLinkStep: a machine link opens the page once, also when configured or ready changes with the same params", () => {
  const key = JSON.stringify({ view: "machine" });
  // Settings not read yet: wait, record nothing.
  let step = machineLinkStep(null, key, true, false);
  assert.deepEqual(step, { open: false, handled: null });
  // Settings read: open once.
  step = machineLinkStep(step.handled, key, true, true);
  assert.deepEqual(step, { open: true, handled: key });
  // The user connects a first repository (`configured` flips, same params): the effect runs again and must not reopen.
  step = machineLinkStep(step.handled, key, true, true);
  assert.deepEqual(step, { open: false, handled: key });
  // A settings reload bounces `ready`: still no reopen.
  step = machineLinkStep(step.handled, key, true, false);
  step = machineLinkStep(step.handled, key, true, true);
  assert.equal(step.open, false);
  // A non-machine link clears the record, so the same machine link opens the page again later.
  step = machineLinkStep(step.handled, JSON.stringify({ issue: "5" }), false, true);
  assert.deepEqual(step, { open: false, handled: null });
  assert.equal(machineLinkStep(step.handled, key, true, true).open, true);
  // A different machine link opens it too.
  assert.equal(machineLinkStep(key, JSON.stringify({ view: "host" }), true, true).open, true);
});

test("Screen: the login error and Onboarding both sit under the reduced toolbar row with the Machine button", () => {
  const src = readFileSync(new URL("../client/Screen.tsx", import.meta.url), "utf8");
  assert.match(src, /body = ready \? noRepoShell\(loginError\) : loginError/);
  assert.match(src, /gate === "onboarding"\) body = noRepoShell\(/);
});

test("machineLink: view machine, providers or host, or a machine, provider or hostFault param", () => {
  for (const view of ["machine", "providers", "host"]) assert.equal(machineLink({ view }), true);
  for (const params of [{ machine: "1" }, { provider: "codex" }, { hostFault: "fseventsd" }]) assert.equal(machineLink(params), true);
  // A repository link is no machine link, also when it names a repository.
  for (const params of [{ view: "needs" }, { view: "stats", repo: "a/b" }, { issue: "5", repo: "a/b" }, { notifications: "1", repo: "a/b" }, {}, null, undefined]) assert.equal(machineLink(params), false);
});

test("paramNavAction and findConfiguredRepo: guard only when navigation leaves Settings or switches to another configured repo", () => {
  const repos = ["acme/a", "acme/b"];
  // Finding 1: repo-only or unknown view on current repo is a no-op (no leave guard, no false prompt).
  assert.deepEqual(paramNavAction({ repo: "acme/a" }, repos, "acme/a"), { kind: "noop" });
  assert.deepEqual(paramNavAction({ repo: "Acme/A", view: "unknown" }, repos, "acme/a"), { kind: "noop" });
  assert.deepEqual(paramNavAction({ view: "unknown" }, repos, "acme/a"), { kind: "noop" });
  assert.deepEqual(paramNavAction({}, repos, "acme/a"), { kind: "noop" });
  // Switching to another configured repo with no view routes to repoSwitch (not leave).
  assert.deepEqual(paramNavAction({ repo: "Acme/B" }, repos, "acme/a"), { kind: "repo", repo: "acme/b" });
  assert.deepEqual(paramNavAction({ repo: "unknown/repo" }, repos, "acme/a"), { kind: "noop" });
  // Known view routes to leave, carrying the matched configured repo (if any).
  assert.deepEqual(paramNavAction({ repo: "Acme/B", view: "stats" }, repos, "acme/a"), { kind: "view", view: "stats", repo: "acme/b" });
  assert.deepEqual(paramNavAction({ view: "apm" }, repos, "acme/a"), { kind: "view", view: "apm", repo: undefined });
  // Finding 2: issue or notifications link for an unknown repo is a no-op before any leave guard.
  assert.deepEqual(paramNavAction({ issue: "5", repo: "unknown/repo" }, repos, "acme/a"), { kind: "noop" });
  assert.deepEqual(paramNavAction({ notifications: "1", repo: "unknown/repo" }, repos, "acme/a"), { kind: "noop" });
  assert.deepEqual(paramNavAction({ issue: "5", repo: "Acme/A" }, repos, "acme/a"), { kind: "issue", repo: "acme/a", issue: 5 });
  assert.deepEqual(paramNavAction({ notifications: "1", repo: "Acme/B" }, repos, "acme/a"), { kind: "notifications", repo: "acme/b" });
  assert.equal(findConfiguredRepo(repos, "Acme/B"), "acme/b");
  assert.equal(findConfiguredRepo(repos, "unknown/repo"), undefined);
  assert.equal(findConfiguredRepo(repos, undefined), undefined);
});

test("discardCountsAfter keeps Board preferences count on repoSwitch and clears both on leave", () => {
  assert.deepEqual(discardCountsAfter({ leave: 3, repoSwitch: 2 }, "repoSwitch"), { leave: 1, repoSwitch: 0 });
  assert.deepEqual(discardCountsAfter({ leave: 1, repoSwitch: 0 }, "repoSwitch"), { leave: 1, repoSwitch: 0 });
  assert.deepEqual(discardCountsAfter({ leave: 3, repoSwitch: 2 }, "leave"), { leave: 0, repoSwitch: 0 });
});
