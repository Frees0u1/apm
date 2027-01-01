import assert from "node:assert/strict";
import test from "node:test";
import { handoverAssignment, handoverReport, layoutAssignment, MATURE_TARGET_PER_CELL } from "../workflow/lib/handover-experiment.mjs";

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
