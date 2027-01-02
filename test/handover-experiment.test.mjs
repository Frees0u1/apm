import assert from "node:assert/strict";
import test from "node:test";
import { FAIL_CAUSE_NAMES, failCause, handoverAssignment, handoverReport, layoutAssignment, MATURE_TARGET_PER_CELL, RULES_EARLY_MIN_DAYS, RULES_EARLY_MIN_MATURE, RULES_EARLY_Z, RULES_TARGET_PER_ARM, rulesReport as rulesReportOf } from "../workflow/lib/handover-experiment.mjs";

const HOUR = 36e5;
const base = Date.UTC(2026, 11, 1);
// One tick is 12 hours, so the 48-hour follow-up window is four ticks.
const day = (n) => new Date(base + n * 12 * HOUR).toISOString();
const makeRun = (run, issue, n, phase, handoverExperiment, extra = {}) => ({
  run, role: "implementer", phase, ref: { issue, pr: n === 1 ? null : issue + 100 },
  times: { started: day(n), ended: day(n) },
  profile: "claude-only", provider: "claude", model: "sonnet", thinking: "medium", handoverExperiment,
  ...extra,
});

test("an issue keeps its arm while verifier trigger metadata follows each turn", () => {
  const a = handoverAssignment("acme/project", 42);
  const b = handoverAssignment("acme/project", 42, [
    { key: "revise:abcdef123456", source: "verifier" },
    { key: "revise:manual", source: "maintainer" },
    { key: "not a run key", source: "verifier" },
  ]);
  assert.deepEqual(b, { ...a, verifierRuns: ["abcdef123456"] });
  assert.deepEqual(new Set(Array.from({ length: 30 }, (_, i) => handoverAssignment("acme/project", i).arm)),
    new Set(["control", "preflight"]));
});

test("the independently salted factors are stable and populate all four cells", () => {
  const distribution = {};
  for (let issue = 1; issue <= 10000; issue++) {
    const a = handoverAssignment("acme/project", issue);
    const b = layoutAssignment("acme/project", issue);
    const cell = `${a.arm} / ${b.arm}`;
    distribution[cell] = (distribution[cell] ?? 0) + 1;
  }
  assert.deepEqual(layoutAssignment("acme/project", 42), layoutAssignment("acme/project", 42));
  assert.equal(Object.keys(distribution).length, 4);
  for (const n of Object.values(distribution)) assert.ok(n > 2300 && n < 2700);
});

test("the report separates pending and mixed issues, and prices only fully observed merged work", () => {
  const control = { ...handoverAssignment("acme/project", 1), arm: "control" };
  const treatment = { ...control, arm: "preflight" };
  const runs = [
    makeRun("c-first", 1, 1, "implement", control),
    makeRun("c-revise", 1, 3, "sync-main", { ...control, verifierRuns: ["c-verifier"] }),
    makeRun("c-stale", 1, 2, "verify", null, {
      role: "verifier", result: { status: "pass" }, reconciliation: { status: "mismatch" },
    }),
    makeRun("c-verifier", null, 2, "verify", null, {
      role: "verifier", ref: { issue: null, pr: 101 }, result: { status: "fail", summary: "Self-review range is stale" },
    }),
    makeRun("t-first", 2, 1, "implement", treatment, { result: { pr: 102 } }),
    makeRun("t-sync", 2, 2, "sync-main", treatment),
    makeRun("t-verifier", 2, 3, "verify", null, { role: "verifier", result: { status: "pass" } }),
    makeRun("t-after", 2, 6, "revise", treatment),
    makeRun("mixed-first", 3, 1, "implement", treatment),
    makeRun("mixed-next", 3, 2, "revise", null),
    makeRun("old-first", 4, 1, "implement", null),
    makeRun("old-next", 4, 2, "implement", control),
    makeRun("pending", 5, 7, "implement", control),
    makeRun("unmerged", 6, 1, "implement", control),
  ];
  const events = [
    { issue: 1, pr: 101, at: day(4) }, { issue: 2, pr: 102, at: day(5) },
    { issue: 6, pr: 106, at: day(9) },
  ];
  const usage = [{ run: "c-first", usd: 1 }, { run: "c-revise", usd: 0.5 }, { run: "t-first", usd: 1 }];
  const report = handoverReport(runs, events, usage, { now: Date.parse(day(10)) });
  const { control: a, preflight: b } = report.arms;
  assert.equal(a.enrolled, 3);
  assert.equal(a.pending, 1);
  assert.equal(a.mature, 2);
  assert.equal(a.mergeRate, 0.5);
  assert.equal(a.handoverRevisesPerIssue, 0.5);
  assert.equal(a.handoverRevisesSd, Math.sqrt(0.5));
  assert.equal(b.handoverRevisesSd, null);
  assert.equal(report.target.perCell, MATURE_TARGET_PER_CELL);
  assert.equal(MATURE_TARGET_PER_CELL, 22);
  assert.equal(report.target.reached, false);
  assert.deepEqual(Object.keys(report.target.cells), Object.keys(report.cells));
  assert.deepEqual(Object.values(report.target.cells), Object.values(report.cells).map((c) => c.mature));
  assert.equal(a.revise, 0);
  assert.equal(a.firstPassRate, 0);
  assert.equal(a.implementerUsdPerMergedPr, 1.5);
  assert.equal(b.mixed, 1);
  assert.equal(b.revise, 0);
  assert.equal(b.firstPassRate, 1);
  assert.equal(b.hoursToMerge, 48);
  assert.equal(b.implementerUsdPerMergedPr, null);
  assert.equal(report.strata.length, 1);
  assert.doesNotMatch(JSON.stringify(report), /Self-review range/);
});

test("the report uses equal cell weights and withholds a contrast if any cell lacks measurements", () => {
  const combos = [
    ["control", "control", 10],
    ["control", "stable-prefix", 6],
    ["preflight", "control", 12],
    ["preflight", "stable-prefix", 5],
  ];
  const runs = combos.map(([handover, layout], i) => makeRun(`r${i}`, i + 1, 1, "implement",
    { ...handoverAssignment("acme/project", i), arm: handover },
    { promptLayoutExperiment: { ...layoutAssignment("acme/project", i), arm: layout } }));
  const usage = combos.map(([, , write], i) => ({ run: `r${i}`, usd: 1, firstWrite: write, firstRead: 100 - write }));
  const now = Date.parse(day(10));
  const followup = makeRun("warm", 1, 2, "revise", runs[0].handoverExperiment, {
    promptLayoutExperiment: runs[0].promptLayoutExperiment,
  });
  const report = handoverReport([...runs, followup], [], [...usage, { run: "warm", usd: 1, firstWrite: 0, firstRead: 100 }], { now });
  assert.equal(report.cells["preflight / stable-prefix"].meanFirstWriteTokens, 5);
  assert.equal(report.cells["control / control"].meanFirstWriteTokens, 10);
  assert.equal(report.cells["control / control"].meanFollowupWriteTokens, 0);
  assert.equal(report.cells["control / control"].measuredFollowupCacheTurns, 1);
  assert.equal(report.layoutArms["stable-prefix"].measuredCacheTurns, 2);
  assert.deepEqual(report.effects.meanFirstWriteTokens, { preflight: 0.5, stablePrefix: -5.5, interaction: -3 });
  const incomplete = handoverReport(runs, [], usage.slice(0, -1), { now });
  assert.equal(incomplete.effects.meanFirstWriteTokens.stablePrefix, null);
});

test("cache figures split by gap band with medians, and a cold-start outlier stays in its band", () => {
  const control = { ...handoverAssignment("acme/project", 1), arm: "control" };
  const treatment = { ...control, arm: "preflight" };
  const runs = [
    makeRun("c0", 1, 1, "implement", control), makeRun("c1", 1, 2, "revise", control), makeRun("c2", 1, 3, "revise", control),
    makeRun("t0", 2, 1, "implement", treatment), makeRun("t1", 2, 2, "revise", treatment),
    makeRun("t2", 2, 3, "revise", treatment), makeRun("t3", 2, 4, "revise", treatment),
  ];
  const row = (run, firstWrite, gapSeconds) => ({ run, usd: 1, firstWrite, firstRead: 1000 - firstWrite, gapSeconds });
  const usage = [
    row("c0", 5), row("c1", 10, 100), row("c2", 30, 200),
    row("t0", 5, null), row("t1", 10, 100), row("t2", 30, 200), row("t3", 206000, 7200),
  ];
  const { control: a, preflight: b } = handoverReport(runs, [], usage, { now: Date.parse(day(10)) }).arms;
  assert.deepEqual(a.followupCacheBands["<1h"], b.followupCacheBands["<1h"]);
  assert.deepEqual(a.followupCacheBands["<1h"],
    { turns: 2, meanWrite: 20, medianWrite: 20, meanRead: 980, medianRead: 980 });
  assert.equal(a.followupCacheBands[">=1h"].turns, 0);
  assert.equal(a.followupCacheBands[">=1h"].medianWrite, null);
  assert.deepEqual(b.followupCacheBands[">=1h"],
    { turns: 1, meanWrite: 206000, medianWrite: 206000, meanRead: -205000, medianRead: -205000 });
  assert.equal(b.followupCacheBands.unknown.turns, 0);
  assert.equal(a.initialCacheBands.unknown.turns, 1);
  assert.equal(a.initialCacheBands.unknown.medianWrite, 5);
  assert.equal(b.initialCacheBands["<1h"].turns, 0);
  assert.equal(a.medianFollowupWriteTokens, 20);
  assert.equal(b.medianFollowupWriteTokens, 30);
  assert.equal(b.meanFollowupWriteTokens, 206040 / 3);
  assert.equal(b.measuredFollowupCacheTurns, 3);
  assert.equal(b.measuredCacheTurns, 1);
  assert.equal(b.medianFirstWriteTokens, 5);
  assert.equal(a.samples, undefined);
});

test("cache turns split by concurrent session band and leave the existing figures unchanged", () => {
  const control = { ...handoverAssignment("acme/project", 1), arm: "control" };
  const runs = [
    makeRun("a", 1, 1, "implement", control), makeRun("b", 1, 2, "revise", control), makeRun("c", 1, 3, "revise", control),
    makeRun("d", 1, 4, "revise", control),
  ];
  const row = (run, firstWrite, otherSessionSeconds) => ({ run, usd: 1, firstWrite, firstRead: 1, gapSeconds: 10, otherSessionSeconds });
  const usage = [row("a", 1, 299), row("b", 4, 300), row("c", 8, 3600), row("d", 10, null)];
  const withBands = handoverReport(runs, [], usage, { now: Date.parse(day(10)) }).arms.control;
  const without = handoverReport(runs, [], usage.map((r) => ({ ...r, otherSessionSeconds: undefined })), { now: Date.parse(day(10)) }).arms.control;
  assert.equal(withBands.initialSessionBands["<5m"].turns, 1);
  assert.deepEqual(Object.values(withBands.followupSessionBands).map((b) => b.turns), [0, 1, 1, 1]);
  assert.equal(withBands.followupSessionBands["5m-1h"].meanWrite, 4);
  assert.equal(withBands.followupSessionBands[">=1h"].meanWrite, 8);
  assert.equal(withBands.followupSessionBands.none.meanWrite, 10);
  assert.equal(without.initialSessionBands.none.turns, 1);
  const strip = (arm) => Object.fromEntries(Object.entries(arm).filter(([key]) => !key.endsWith("SessionBands")));
  assert.deepEqual(strip(withBands), strip(without));
});

test("a turn with a negative or missing gap counts as unknown, an even count gives the middle mean", () => {
  const control = { ...handoverAssignment("acme/project", 1), arm: "control" };
  const runs = [
    makeRun("a", 1, 1, "implement", control), makeRun("b", 1, 2, "revise", control), makeRun("c", 1, 3, "revise", control),
  ];
  const row = (run, firstWrite, gapSeconds) => ({ run, usd: 1, firstWrite, firstRead: 1, gapSeconds });
  const usage = [row("a", 1, 0), row("b", 4), row("c", 8, -5)];
  const { control: a } = handoverReport(runs, [], usage, { now: Date.parse(day(10)) }).arms;
  assert.equal(a.initialCacheBands["<1h"].turns, 1);
  assert.equal(a.followupCacheBands.unknown.turns, 2);
  assert.equal(a.followupCacheBands.unknown.medianWrite, 6);
});

test("the report lists versions per arm, warns when the preflight text changes, and old records stay valid (AC-3, AC-4)", () => {
  const treatment = { ...handoverAssignment("acme/project", 1), arm: "preflight" };
  const layout = { ...layoutAssignment("acme/project", 1), arm: "control" };
  const version = (preflight, commit = "abc1234") => ({ commit, version: "1.0.0", template: "t1", layout: "l1", preflight });
  const same = [
    makeRun("a", 1, 1, "implement", treatment, { promptLayoutExperiment: layout, experimentVersion: version("p1") }),
    makeRun("b", 1, 2, "revise", treatment, { promptLayoutExperiment: layout }),
  ];
  const calm = handoverReport(same, [], [], { now: Date.parse(day(10)) });
  assert.deepEqual(calm.warnings, []);
  assert.deepEqual(calm.arms.preflight.versions, { commits: ["abc1234", "unknown"], templates: ["t1", "unknown"], layouts: ["l1", "unknown"], preflights: ["p1", "unknown"] });
  const drifted = [...same, makeRun("c", 1, 3, "revise", treatment, { promptLayoutExperiment: layout, experimentVersion: version("p2", "def5678") })];
  const report = handoverReport(drifted, [], [], { now: Date.parse(day(10)) });
  assert.equal(report.warnings.length, 1);
  assert.match(report.warnings[0], /preflight text.*2 preflight hashes \(p1, p2\)/);
  assert.deepEqual(report.arms.preflight.versions.commits, ["abc1234", "def5678", "unknown"]);
  assert.deepEqual(report.arms.control.versions.commits, []);
});

test("versions come from the issue's own window and arms: a turn after the window raises no warning", () => {
  const treatment = { ...handoverAssignment("acme/project", 1), arm: "preflight" };
  const layout = { ...layoutAssignment("acme/project", 1), arm: "control" };
  const version = (preflight) => ({ commit: "abc1234", version: "1.0.0", template: "t1", layout: "l1", preflight });
  const extra = { promptLayoutExperiment: layout };
  const runs = [
    makeRun("a", 1, 1, "implement", treatment, { ...extra, experimentVersion: version("p1") }),
    makeRun("late", 1, 9, "revise", treatment, { ...extra, experimentVersion: version("p2") }),
    makeRun("other-arm", 1, 2, "revise", { ...treatment, arm: "control" }, { ...extra, experimentVersion: version("p3") }),
  ];
  const report = handoverReport(runs, [], [], { now: Date.parse(day(20)) });
  assert.deepEqual(report.warnings, []);
  assert.deepEqual(report.arms.preflight.versions.preflights, ["p1"]);
});

test("the follow-up window is 48 hours: pending before, mature at the deadline, merged only inside it", () => {
  const control = { ...handoverAssignment("acme/project", 1), arm: "control" };
  const start = base;
  const runs = [{ ...makeRun("a", 1, 0, "implement", control), times: { started: new Date(start).toISOString(), ended: new Date(start).toISOString() } }];
  const merged = [{ issue: 1, pr: 101, at: new Date(start + HOUR).toISOString() }];
  const arm = (events, now) => {
    const report = handoverReport(runs, events, [], { now });
    return { report, a: report.arms.control };
  };
  assert.equal(arm(merged, start + 48 * HOUR - 1).a.pending, 1);
  assert.equal(arm(merged, start + 48 * HOUR - 1).a.mature, 0);
  const atDeadline = arm(merged, start + 48 * HOUR).a;
  assert.equal(atDeadline.pending, 0);
  assert.equal(atDeadline.mature, 1);
  assert.equal(atDeadline.mergeRate, 1);
  assert.equal(atDeadline.hoursToMerge, 1);
  assert.equal(arm(merged, start + 48 * HOUR).report.followUpHours, 48);
  const none = arm([], start + 48 * HOUR).a;
  assert.equal(none.mature, 1);
  assert.equal(none.mergeRate, 0);
  const late = arm([{ issue: 1, pr: 101, at: new Date(start + 49 * HOUR).toISOString() }], start + 72 * HOUR).a;
  assert.equal(late.mature, 1);
  assert.equal(late.mergeRate, 0);
});

test("rules experiment: the arm is stable for one issue, covers both arms and ignores slug form", async () => {
  const { rulesAssignment, normalizeRepo, evidenceRequired, rulesIncluded, experimentVersion } = await import("../workflow/lib/handover-experiment.mjs");
  const a = rulesAssignment("acme/project", 42);
  assert.equal(a.version, "handover-rules-v1");
  assert.deepEqual(rulesAssignment("acme/project", 42), a);
  assert.deepEqual(rulesAssignment("https://github.com/Acme/Project.git", 42), a);
  assert.deepEqual(rulesAssignment("git@github.com:acme/project.git", 42), a);
  assert.equal(normalizeRepo("Acme/Project"), "acme/project");
  assert.deepEqual(new Set(Array.from({ length: 40 }, (_, i) => rulesAssignment("acme/project", i).arm)), new Set(["control", "treatment"]));
  // Two arms in roughly equal shares.
  const n = Array.from({ length: 4000 }, (_, i) => rulesAssignment("acme/project", i + 1).arm).filter((x) => x === "control").length;
  assert.ok(n > 1800 && n < 2200);
  // The engine gate and the corrections gate read the same arm for the same issue.
  const on = { handoverRulesExperiment: true, branchPrefix: "agent/issue-" };
  for (let issue = 1; issue <= 30; issue++) {
    const control = rulesAssignment("acme/project", issue).arm === "control";
    assert.equal(rulesIncluded(on, "https://github.com/acme/project", issue), !control);
    assert.equal(evidenceRequired(on, "acme/project", `agent/issue-${issue}`), !control);
  }
  assert.equal(experimentVersion({ template: "t", layout: "l" }).rules, undefined);
  assert.equal(experimentVersion({ template: "t", layout: "l", rules: "abc" }).rules, "abc");
});

test("rules experiment: switch off or an unknown issue keeps the rules and the evidence check", async () => {
  const { rulesAssignment, evidenceRequired, rulesIncluded } = await import("../workflow/lib/handover-experiment.mjs");
  const control = Array.from({ length: 50 }, (_, i) => i + 1).find((i) => rulesAssignment("acme/project", i).arm === "control");
  const off = { handoverRulesExperiment: false, branchPrefix: "agent/issue-" };
  const on = { ...off, handoverRulesExperiment: true };
  assert.equal(rulesIncluded(off, "acme/project", control), true);
  assert.equal(evidenceRequired(off, "acme/project", `agent/issue-${control}`), true);
  assert.equal(evidenceRequired(on, "acme/project", `agent/issue-${control}`), false);
  for (const branch of ["main", "", null, undefined, "agent/issue-x", "other/issue-1", `agent/issue-${control}-b`]) assert.equal(evidenceRequired(on, "acme/project", branch), true);
  assert.equal(rulesIncluded(on, "acme/project", null), true);
});

test("rules experiment: the issue comes from the branch, its dashed form or the Closes line of the body", async () => {
  const { issueOfPr, rulesAssignment, evidenceRequired } = await import("../workflow/lib/handover-experiment.mjs");
  assert.equal(issueOfPr("agent/issue-", "agent/issue-12"), 12);
  assert.equal(issueOfPr("agent/issue-", "agent-issue-12"), 12);
  assert.equal(issueOfPr("agent/issue-", "feature/x", "text\n\nCloses #34\n"), 34);
  assert.equal(issueOfPr("agent/issue-", "agent/issue-12", "Closes #34"), 12);
  for (const [branch, body] of [["feature/x", ""], ["agent/issue-x", "Closes #x"], ["agent/issue-12-b", "see Closes #3 here"], [null, null]]) assert.equal(issueOfPr("agent/issue-", branch, body), null);
  const on = { handoverRulesExperiment: true, branchPrefix: "agent/issue-" };
  const control = Array.from({ length: 60 }, (_, i) => i + 1).find((i) => rulesAssignment("acme/project", i).arm === "control");
  assert.equal(evidenceRequired(on, "acme/project", `agent-issue-${control}`), false);
  assert.equal(evidenceRequired(on, "acme/project", "feature/x", `Closes #${control}`), false);
  assert.equal(evidenceRequired(on, "acme/project", "feature/x", ""), true);
});

// rulesReport with the positional inputs of the fixtures below.
const rulesReport = (runs, events, usage, decisions, commits, options) => rulesReportOf(runs, { events, usage, decisions, commits, ...options });
const rulesArm = (arm) => ({ version: "handover-rules-v1", arm });
const rr = (run, issue, n, phase, arm, extra = {}) => ({
  run, role: "implementer", phase, ref: { issue, pr: n === 1 ? null : issue + 100 },
  times: { started: day(n), ended: day(n) }, profile: "p", provider: "claude", model: "m", thinking: "medium",
  ...(arm ? { handoverRulesExperiment: rulesArm(arm) } : {}), ...extra,
});
const verifier = (run, issue, n, status, summary = "", extra = {}) => ({
  run, role: "verifier", phase: "verify", ref: { issue: null, pr: issue + 100 }, times: { started: day(n), ended: day(n) },
  result: { status, summary }, ...extra,
});

test("failCause gives the first matching class and other for the rest", () => {
  assert.equal(failCause("The failed-before statement is missing"), "failed-before");
  assert.equal(failCause("Ponytail-review ran on a stale head; the Self-review range is wrong"), "self-review");
  assert.equal(failCause("The final head is not the tested commit in artifacts"), "final-head");
  assert.equal(failCause("AC-2 is not met: no command runs it"), "unmet-ac");
  assert.equal(failCause("Unmet AC with no command"), "unmet-ac");
  assert.equal(failCause("The docs drift from the code"), "docs-drift");
  assert.equal(failCause("Something else"), "other");
  assert.equal(failCause(undefined), "other");
  assert.deepEqual(FAIL_CAUSE_NAMES, ["failed-before", "self-review", "final-head", "unmet-ac", "docs-drift", "deviations", "corrections", "other"]);
  assert.equal(RULES_TARGET_PER_ARM, 83);
});

test("the early adoption constants", () => {
  assert.deepEqual([RULES_EARLY_MIN_DAYS, RULES_EARLY_MIN_MATURE, RULES_EARLY_Z], [3, 30, -3]);
});

// `perArm` mature issues in each arm. Control issue i has 1 + (i % 2) verifier fails. The treatment issue has `treatFails(i)`.
function earlyStudy(perArm, treatFails = (i) => i % 2) {
  const runs = [];
  const add = (arm, issue, fails) => {
    runs.push(rr(`${arm}${issue}`, issue, 1, "implement", arm), rr(`${arm}${issue}b`, issue, 2, "revise", arm));
    for (let k = 0; k < fails; k++) runs.push(verifier(`v${issue}-${k}`, issue, 2, "fail", "x"));
  };
  for (let i = 0; i < perArm; i++) add("control", i + 1, 1 + (i % 2));
  for (let i = 0; i < perArm; i++) add("treatment", i + 1001, treatFails(i));
  return runs;
}

test("rulesReport early: all three computed conditions met", () => {
  const { early } = rulesReport(earlyStudy(30), [], [], [], [], { now: Date.parse(day(10)) });
  assert.deepEqual(early.met, { days: true, mature: true, z: true });
  assert.equal(early.ready, true);
  assert.deepEqual([early.minDays, early.minMature, early.zLimit], [3, 30, -3]);
  assert.equal(early.days, 4.5);
});

test("rulesReport early: each single condition alone makes it not ready", () => {
  const few = rulesReport(earlyStudy(29), [], [], [], [], { now: Date.parse(day(10)) }).early;
  assert.deepEqual(few.met, { days: true, mature: false, z: true });
  assert.equal(few.ready, false);
  const young = rulesReport(earlyStudy(30), [], [], [], [], { now: Date.parse(day(5)) }).early;
  assert.deepEqual(young.met, { days: false, mature: true, z: true });
  assert.equal(young.days, 2);
  assert.equal(young.ready, false);
  // Treatment fails as often as control: the z is near 0.
  const weak = rulesReport(earlyStudy(30, (i) => 1 + (i % 2)), [], [], [], [], { now: Date.parse(day(10)) }).early;
  assert.deepEqual(weak.met, { days: true, mature: true, z: false });
  assert.equal(weak.ready, false);
});

test("rulesReport early: the limit is strict and a null z never passes", () => {
  // No verifier fails in either arm: the SD is 0 and z is null.
  const noFails = earlyStudy(30).filter((r) => r.role !== "verifier");
  const nullZ = rulesReport(noFails, [], [], [], [], { now: Date.parse(day(10)) });
  assert.equal(nullZ.h1.z, null);
  assert.equal(nullZ.early.met.z, false);
  assert.equal(nullZ.early.ready, false);
});

test("rulesReport early: no enrolled issue gives null days, and since replaces the first start", () => {
  const none = rulesReport([], [], [], [], [], { now: Date.parse(day(10)) }).early;
  assert.equal(none.days, null);
  assert.deepEqual(none.met, { days: false, mature: false, z: false });
  const runs = earlyStudy(30);
  const now = Date.parse(day(5));
  assert.equal(rulesReport(runs, [], [], [], [], { now }).early.days, 2);
  const given = rulesReport(runs, [], [], [], [], { now, since: Date.parse(day(-4)) }).early;
  assert.equal(given.days, 4.5);
  assert.equal(given.met.days, true);
});

test("failCause classifies the six missed verifier summaries and hyphen/space variants", () => {
  assert.equal(failCause("multi-case tests lack a per-case old-gate or argued-from-diff statement"), "failed-before");
  assert.equal(failCause("Reviewer test claims lack old-head evidence"), "failed-before");
  assert.equal(failCause("AC-7 lacks phone pairs and final-head captures"), "final-head");
  assert.equal(failCause("images missing without confirmed cause"), "failed-before");
  assert.equal(failCause("outside the plan and has no Deviations entry"), "deviations");
  assert.equal(failCause("Blank line splits the Corrections table"), "corrections");
  assert.equal(failCause("argued from the diff is missing"), "failed-before");
  assert.equal(failCause("argued-from-diff is missing"), "failed-before");
  assert.equal(failCause("The final head is stale"), "final-head");
  assert.equal(failCause("The final-head is stale"), "final-head");
  assert.equal(failCause("The handover head is stale"), "final-head");
  assert.equal(failCause("The handover-head is stale"), "final-head");
  assert.equal(failCause("Self review ran on a stale head"), "self-review");
  assert.equal(failCause("The old head is stale"), "failed-before");
  assert.equal(failCause("The old-head is stale"), "failed-before");
  assert.equal(failCause("The old gate is missing"), "failed-before");
  assert.equal(failCause("The old-gate is missing"), "failed-before");
  assert.equal(failCause("images missing without confirmed-cause"), "failed-before");
});

test("rulesReport enrolls, matures and counts pending and mixed issues, with a known z", () => {
  const runs = [
    rr("c1", 1, 1, "implement", "control"), rr("c1b", 1, 2, "revise", "control"),
    verifier("v1a", 1, 2, "fail", "Self-review range is stale"),
    verifier("v1b", 1, 2, "fail", "Failed-before statement missing"),
    verifier("v1c", 1, 3, "pass"),
    verifier("v1x", 1, 2, "fail", "stale", { reconciliation: { status: "mismatch" } }),
    rr("c2", 2, 1, "implement", "control"), verifier("v2", 2, 2, "pass"),
    rr("c7", 7, 8, "implement", "control"),
    rr("t3", 3, 1, "implement", "treatment"), verifier("v3", 3, 2, "pass"),
    rr("t4", 4, 1, "implement", "treatment"), verifier("v4", 4, 2, "pass"),
    rr("m5", 5, 1, "implement", "treatment"), rr("m5b", 5, 2, "revise", "control"),
    rr("o6", 6, 1, "implement", null), rr("o6b", 6, 2, "revise", "treatment"),
  ];
  const events = [1, 2, 3, 4].map((issue) => ({ kind: "merged", issue, pr: issue + 100, sha: `sha${issue}`, at: day(3) }));
  const report = rulesReport(runs, events, [], [], [], { now: Date.parse(day(10)) });
  const { control: c, treatment: t } = report.arms;
  assert.deepEqual([c.enrolled, c.mature, c.pending, c.mixed, c.merged], [3, 2, 1, 0, 2]);
  assert.deepEqual([t.enrolled, t.mature, t.pending, t.mixed, t.merged], [3, 2, 0, 1, 2]);
  assert.equal(c.fails, 2);
  assert.equal(c.failsPerIssue, 1);
  assert.equal(c.failsSd, Math.sqrt(2));
  assert.equal(t.failsPerIssue, 0);
  assert.deepEqual([c.causes["self-review"], c.causes["failed-before"], c.causes.other], [1, 1, 0]);
  assert.equal(c.firstPassRate, 0.5);
  assert.equal(t.firstPassRate, 1);
  assert.equal(report.h1.difference, -1);
  assert.equal(report.h1.z, -1);
  assert.deepEqual(report.target, { perArm: 83, arms: { control: 2, treatment: 2 }, reached: false });
});

test("rulesReport gives null z below two mature issues, and an empty study with no arm records", () => {
  const one = rulesReport([rr("c", 1, 1, "implement", "control"), rr("t", 2, 1, "implement", "treatment")], [], [], [], [], { now: Date.parse(day(10)) });
  assert.equal(one.arms.control.mature, 1);
  assert.equal(one.h1.z, null);
  assert.equal(one.arms.control.failsSd, null);
  const off = rulesReport([rr("c", 1, 1, "implement", null), verifier("v", 1, 2, "fail", "x")], [], [], [], [], { now: Date.parse(day(10)) });
  for (const arm of Object.values(off.arms)) {
    assert.deepEqual([arm.enrolled, arm.mature, arm.pending, arm.mixed, arm.merged, arm.fails], [0, 0, 0, 0, 0, 0]);
    assert.equal(arm.firstPassRate, null);
    assert.equal(arm.failsPerIssue, null);
  }
  assert.equal(off.h1.z, null);
  assert.deepEqual(off.breaches, []);
});

test("rulesReport guardrails: rise above 20%, revert window, open findings, stalls and the manual false block", () => {
  const runs = [
    rr("c1", 1, 1, "implement", "control"), rr("c1b", 1, 2, "revise", "control"), rr("c2", 2, 1, "implement", "control"),
    rr("t3", 3, 1, "implement", "treatment"), rr("t3b", 3, 2, "revise", "treatment"), rr("t3c", 3, 3, "revise", "treatment"),
    rr("t4", 4, 1, "implement", "treatment"), rr("t4b", 4, 2, "revise", "treatment"), rr("t4c", 4, 3, "revise", "treatment"),
    { run: "rv1", role: "reviewer", ref: { issue: null, pr: 101 }, times: { started: day(1), ended: day(1) }, result: { findings: [{ file: "a" }] } },
    { run: "rv3", role: "reviewer", ref: { issue: null, pr: 103 }, times: { started: day(3), ended: day(3) }, result: { findings: [{ file: "a" }] } },
  ];
  const events = [1, 2, 3, 4].map((issue) => ({ kind: "merged", issue, pr: issue + 100, sha: `sha${issue}`, at: day(3) }))
    .concat([{ kind: "stall", issue: 4, at: day(2) }]);
  const usage = runs.filter((r) => r.role === "implementer").map((r) => ({ run: r.run, usd: 1 }));
  const commits = [
    { sha: "r1", at: day(6), subject: "Revert x", body: "This reverts commit sha1." },
    { sha: "r2", at: day(20), subject: "Revert x", body: "This reverts commit sha2." },
    { sha: "r4", at: day(20), subject: 'Revert "Feature (#104)"', body: "" },
  ];
  const report = rulesReport(runs, events, usage, [], commits, { now: Date.parse(day(40)) });
  const g = report.guardrails;
  assert.deepEqual([g.turns.control.num, g.turns.control.den, g.turns.treatment.num, g.turns.treatment.den], [3, 2, 6, 2]);
  assert.equal(g.turns.changePercent, 100);
  assert.equal(g.cost.changePercent, 100);
  assert.equal(g.hours.changePercent, 0);
  assert.deepEqual([g.reverts.control.num, g.reverts.control.den, g.reverts.treatment.num, g.reverts.treatment.den], [1, 2, 0, 2]);
  assert.deepEqual([g.findings.control.num, g.findings.control.den, g.findings.treatment.num, g.findings.treatment.den], [0, 1, 1, 1]);
  assert.deepEqual([g.stalls.treatment.num, g.stalls.treatment.den], [1, 2]);
  assert.deepEqual(g.falseBlock, { manual: true, treatment: { num: null, den: 2 } });
  assert.deepEqual(report.breaches, ["findings", "turns", "cost", "stalls"]);
  // A merge younger than 7 days has no revert verdict yet.
  const young = rulesReport(runs, events, usage, [], commits, { now: Date.parse(day(10)) });
  assert.equal(young.guardrails.reverts.control.den, 0);
  assert.equal(young.arms.control.pendingReverts, 2);
  // Fewer treatment turns than control is no breach.
  const fewer = rulesReport(runs.filter((r) => !/^t\dc?b?$/.test(r.run) || /^t\d$/.test(r.run)), events, usage, [], commits, { now: Date.parse(day(40)) });
  assert.ok(fewer.guardrails.turns.changePercent < 0);
  assert.ok(!fewer.breaches.includes("turns"));
  // Git history is unavailable.
  const noGit = rulesReport(runs, events, usage, [], null, { now: Date.parse(day(40)) });
  assert.equal(noGit.guardrails.reverts.control.den, 0);
  assert.match(noGit.warnings.join("\n"), /Git history was not available/);
});

test("rulesReport counts maintainer decisions and blocked issues, and warns when the treatment rules hash drifts", () => {
  const runs = [
    rr("c1", 1, 1, "implement", "control", { experimentVersion: { rules: "aaa" } }),
    rr("t2", 2, 1, "implement", "treatment", { experimentVersion: { rules: "h1" }, result: { status: "needs-user" } }),
    rr("t2b", 2, 2, "revise", "treatment", { experimentVersion: { rules: "h2" } }),
  ];
  const decisions = [{ ref: { issue: 2 }, at: day(2), key: "blocked:2" }, { ref: { pr: 102 }, at: day(2), key: "ask" }, { ref: { issue: 2 }, at: day(-1), key: "old" }];
  const report = rulesReport(runs, [], [], decisions, [], { now: Date.parse(day(10)), since: Date.parse(day(0)) });
  assert.deepEqual([report.guardrails.decisions.treatment.num, report.guardrails.decisions.treatment.den], [2, 1]);
  assert.deepEqual([report.guardrails.blocked.treatment.num, report.guardrails.blocked.treatment.den], [1, 1]);
  assert.ok(report.breaches.includes("decisions"));
  assert.ok(report.breaches.includes("blocked"));
  assert.match(report.warnings.join("\n"), /2 rules hashes in the treatment arm \(h1, h2\)/);
  assert.equal(report.arms.control.rulesHashes.length, 1);
});

test("rulesReport: no change figure without treatment data, a rate breach against an empty control, findings breach at one case", () => {
  const merged = (issue) => ({ kind: "merged", issue, pr: issue + 100, sha: `sha${issue}`, at: day(3) });
  const reviewer = (issue, findings) => ({ run: `rv${issue}`, role: "reviewer", ref: { issue: null, pr: issue + 100 },
    times: { started: day(1), ended: day(1) }, result: { findings } });
  const now = Date.parse(day(40));
  // Control has cost data, the treatment arm has none: no change figure, no -100%.
  const runs = [rr("c1", 1, 1, "implement", "control"), rr("t2", 2, 1, "implement", "treatment")];
  const none = rulesReport(runs, [merged(1), merged(2)], [{ run: "c1", usd: 1 }], [], [], { now });
  assert.equal(none.guardrails.cost.treatment.rate, null);
  assert.equal(none.guardrails.cost.changePercent, null);
  assert.equal(none.guardrails.cost.breach, false);
  // A revert in the treatment arm counts when no control merge is old enough to compare.
  const revert = { sha: "r", at: day(6), subject: "Revert x", body: "This reverts commit sha2." };
  const early = rulesReport([rr("t2", 2, 1, "implement", "treatment")], [merged(2)], [], [], [revert], { now });
  assert.deepEqual([early.guardrails.reverts.control.den, early.guardrails.reverts.treatment.num], [0, 1]);
  assert.ok(early.breaches.includes("reverts"));
  // One open finding in the treatment arm breaches, also when the control rate is higher.
  const arms = [rr("c1", 1, 1, "implement", "control"), rr("c2", 2, 1, "implement", "control"),
    rr("t3", 3, 1, "implement", "treatment"), rr("t4", 4, 1, "implement", "treatment")];
  const reviews = [reviewer(1, [{ file: "a" }]), reviewer(2, [{ file: "a" }]), reviewer(3, [{ file: "a" }]), reviewer(4, [])];
  const findings = rulesReport([...arms, ...reviews], [1, 2, 3, 4].map(merged), [], [], [], { now });
  assert.deepEqual([findings.guardrails.findings.control.rate, findings.guardrails.findings.treatment.rate], [1, 0.5]);
  assert.ok(findings.breaches.includes("findings"));
  const clean = rulesReport([...arms, ...reviews.slice(0, 2), reviewer(3, []), reviewer(4, [])], [1, 2, 3, 4].map(merged), [], [], [], { now });
  assert.ok(!clean.breaches.includes("findings"));
});
