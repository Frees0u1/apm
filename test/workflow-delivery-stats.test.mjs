import { test } from "node:test";
import assert from "node:assert/strict";
import { deliveryStats, formatDelivery } from "../workflow/lib/delivery-stats.mjs";

const DAY = 864e5;
const T0 = Date.parse("2026-12-01T00:00:00Z");
const win = { since: T0, until: T0 + 10 * DAY };
const iso = (t) => new Date(t).toISOString();
const impl = (pr, start, extra = {}) => ({ role: "implementer", profile: "claude", phase: "implement", ref: { pr, issue: pr }, times: { started: iso(start) }, ...extra });
const merged = (pr, t) => ({ kind: "merged", pr, issue: pr, at: iso(t) });

test("an empty window gives zero merged and null rates", () => {
  const d = deliveryStats([], [], win);
  assert.equal(d.merged, 0);
  assert.equal(d.cycleMedianMs, null);
  assert.equal(d.firstPassRate, null);
  assert.equal(d.findingsPerPr, null);
  assert.equal(d.series.length, 10);
  assert.equal(d.change.merged, 0);
  assert.equal(d.change.cycleMedianMs, null);
  assert.ok(formatDelivery(d).includes("Delivery"));
});

test("a single PR: cycle time, first pass, findings, by-agent row", () => {
  const runs = [
    impl(1, T0 + DAY),
    impl(1, T0 + 2 * DAY, { phase: "revise" }),
    { role: "verifier", ref: { pr: 1 }, result: { status: "pass" } },
    { role: "reviewer", ref: { pr: 1 }, result: { findings: [{}, {}] } },
  ];
  const d = deliveryStats(runs, [merged(1, T0 + 3 * DAY)], win);
  assert.equal(d.merged, 1);
  assert.equal(d.cycleMedianMs, 2 * DAY);
  assert.equal(d.firstPassRate, 1);
  assert.equal(d.findingsPerPr, 2);
  assert.deepEqual(d.byAgent, [{ agent: "claude", merged: 1, reviseRounds: 1, prs: 1, medianMs: 2 * DAY, costUsd: null, tokens: null, unpriced: null }]);
  assert.equal(d.series.find((s) => s.day === "2026-12-04").merged, 1);
  assert.equal(d.series[0].merged, 0);
  assert.equal(d.change.merged, 1);
});

test("a verifier fail makes the PR not first-pass", () => {
  const runs = [impl(1, T0), impl(2, T0), { role: "verifier", ref: { pr: 1 }, result: { status: "fail" } }];
  const d = deliveryStats(runs, [merged(1, T0 + DAY), merged(2, T0 + DAY)], win);
  assert.equal(d.firstPassRate, 0.5);
});

test("a merge at the previous-window start is in the previous window; at the window start in the current one only", () => {
  const prevStart = win.since - (win.until - win.since);
  const d = deliveryStats([impl(1, prevStart), impl(2, T0)], [merged(1, prevStart), merged(2, T0), merged(3, win.until)], win);
  assert.equal(d.previous.merged, 1);
  assert.equal(d.merged, 1);
  assert.equal(d.change.merged, 0);
});

test("a PR with no implementer start has no cycle time and is not counted in its n", () => {
  const d = deliveryStats([], [merged(9, T0 + DAY)], win);
  assert.equal(d.merged, 1);
  assert.equal(d.cycleMedianMs, null);
  assert.equal(d.cycleN, 0);
});

test("by agent: a PR whose implement run has no PR yet and whose revise run has one counts once, for its first profile", () => {
  const runs = [
    { role: "implementer", profile: "A", phase: "implement", ref: { issue: 5 }, times: { started: iso(T0 + DAY) } },
    { role: "implementer", profile: "B", phase: "revise", ref: { issue: 5, pr: 50 }, times: { started: iso(T0 + 2 * DAY) } },
  ];
  const d = deliveryStats(runs, [{ kind: "merged", pr: 50, issue: 5, at: iso(T0 + 3 * DAY) }], win);
  assert.deepEqual(d.byAgent.map((r) => [r.agent, r.prs, r.merged, r.reviseRounds]), [["A", 1, 1, 1]]);
});

test("a since after until is an empty window: null", () => {
  assert.equal(deliveryStats([], [], { since: T0 + DAY, until: T0 }), null);
});

test("an even count's median is the mean of the two middle values: window, day and agent", () => {
  const H = 36e5;
  const runs = [impl(1, T0 + DAY), impl(2, T0 + DAY)];
  const d = deliveryStats(runs, [merged(1, T0 + DAY + H), merged(2, T0 + DAY + 9 * H)], win);
  assert.equal(d.cycleMedianMs, 5 * H);
  assert.equal(d.series.find((s) => s.day === "2026-12-02").cycleMedianMs, 5 * H);
  assert.equal(d.byAgent[0].medianMs, 5 * H);
});

const tx = (issue, pr, costUsd, out, unpriced = []) => ({ role: "implementer", issue, pr, costUsd, unpriced, tokens: { input: 1, output: out, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 } });

test("transcript runs are credited to the profile that owns their issue or PR; a run with no owner is left out", () => {
  const runs = [impl(1, T0 + DAY, { profile: "A" }), impl(2, T0 + DAY, { profile: "B", ref: { pr: 22 } })];
  const events = [merged(1, T0 + 2 * DAY), { kind: "merged", pr: 22, at: iso(T0 + 2 * DAY) }];
  const d = deliveryStats(runs, events, win, [tx(1, null, 1.5, 9), tx(1, null, 0.5, 9, ["m"]), tx(null, 22, 2, 4), tx(77, null, 99, 99)]);
  const by = Object.fromEntries(d.byAgent.map((r) => [r.agent, r]));
  assert.deepEqual([by.A.costUsd, by.A.tokens, by.A.unpriced], [2, 20, true]);
  assert.deepEqual([by.B.costUsd, by.B.tokens, by.B.unpriced], [2, 5, false]);
});

test("an owner that started before the window gets a row for its cost, which the text output leaves out", () => {
  const runs = [impl(1, T0 - 5 * DAY, { profile: "A" }), impl(2, T0 + DAY, { profile: "B" })];
  const d = deliveryStats(runs, [merged(2, T0 + 2 * DAY)], win, [tx(1, null, 4, 1)]);
  const a = d.byAgent.find((r) => r.agent === "A");
  assert.deepEqual([a.prs, a.merged, a.costUsd], [0, 0, 4]);
  const text = formatDelivery(d);
  assert.ok(text.includes("B "));
  assert.ok(!text.includes("A  "), "no zero-PR line");
});

test("an agent with transcript runs but no merged PR still gets a row; one with none keeps null cost", () => {
  const runs = [impl(1, T0 + DAY, { profile: "A" }), impl(2, T0 + DAY, { profile: "B" })];
  const d = deliveryStats(runs, [merged(1, T0 + 2 * DAY)], win, [tx(2, null, 3, 1)]);
  assert.equal(d.byAgent.find((r) => r.agent === "A").costUsd, null);
  assert.equal(d.byAgent.find((r) => r.agent === "B").costUsd, 3);
});

test("yesterday compares the calendar day with the calendar day before it, also across a clock change", () => {
  // America/New_York, 2026-03-08 is 23 hours: yesterday is 23h, the day before is 24h.
  const since = Date.parse("2026-03-08T05:00:00.000Z");
  const until = Date.parse("2026-03-09T04:00:00.000Z");
  const prevSince = Date.parse("2026-03-07T05:00:00.000Z");
  const runs = [impl(1, prevSince + 3600_000), impl(2, since + 3600_000)];
  const events = [merged(1, prevSince + 2 * 3600_000), merged(2, since + 2 * 3600_000), merged(3, until)];
  const d = deliveryStats(runs, events, { since, until, previous: { since: prevSince, until: since } });
  assert.equal(d.window.since, new Date(since).toISOString());
  assert.equal(d.window.until, new Date(until).toISOString());
  assert.equal(d.previous.since, new Date(prevSince).toISOString());
  assert.equal(d.merged, 1);
  assert.equal(d.previous.merged, 1);
  assert.equal(d.change.merged, 0);
  // A merge exactly at until belongs to neither window.
  assert.equal(d.merged + d.previous.merged, 2);
  // Without an explicit previous window the equal-length fallback still holds.
  const fallback = deliveryStats(runs, events, { since, until });
  assert.equal(fallback.previous.since, new Date(since - (until - since)).toISOString());
});

test("days: one row per calendar day of the zone, across the 23-hour and the 25-hour day of New_York in 2026", () => {
  const NY = "America/New_York";
  // 2026-03-08 has 23 hours: midnight 05:00Z to 2026-03-09 04:00Z. A window over three days gives three rows.
  const since = Date.parse("2026-03-07T05:00:00.000Z");
  const until = Date.parse("2026-03-10T04:00:00.000Z");
  const events = [merged(1, Date.parse("2026-03-08T05:00:00.000Z")), merged(2, Date.parse("2026-03-09T03:59:00.000Z")), merged(3, Date.parse("2026-03-09T04:00:00.000Z"))];
  const d = deliveryStats([], events, { since, until, timeZone: NY });
  assert.equal(d.days.timeZone, NY);
  assert.deepEqual(d.days.rows.map((r) => [r.day, r.merged]), [["2026-03-07", 0], ["2026-03-08", 2], ["2026-03-09", 1]], "a merge at local midnight starts the new day");
  // 2026-11-01 has 25 hours: midnight 04:00Z to 2026-11-02 05:00Z.
  const fall = deliveryStats([], [merged(4, Date.parse("2026-11-02T04:59:00.000Z")), merged(5, Date.parse("2026-11-02T05:00:00.000Z"))], { since: Date.parse("2026-11-01T04:00:00.000Z"), until: Date.parse("2026-11-03T05:00:00.000Z"), timeZone: NY });
  assert.deepEqual(fall.days.rows.map((r) => [r.day, r.merged]), [["2026-11-01", 1], ["2026-11-02", 1]]);
});

test("days: the first row is the day that holds since and counts only merges at or after since; until is excluded", () => {
  const Z = "Asia/Singapore";
  const since = Date.parse("2026-12-10T10:00:00.000Z"); // 18:00 on the 10th in Singapore
  const until = Date.parse("2026-12-12T16:00:00.000Z"); // exactly 00:00 on the 13th
  const events = [merged(1, since - 1), merged(2, since), merged(3, until - 1), merged(4, until)];
  const d = deliveryStats([], events, { since, until, timeZone: Z });
  assert.deepEqual(d.days.rows.map((r) => [r.day, r.merged]), [["2026-12-10", 1], ["2026-12-11", 0], ["2026-12-12", 1]]);
  assert.equal(d.merged, 2);
});

test("days: absent without a timeZone, and series keeps its UTC days", () => {
  const d = deliveryStats([], [merged(1, T0 + 3600_000)], win);
  assert.equal(d.days, undefined);
  assert.equal(d.series.length, 10);
  const z = deliveryStats([], [merged(1, T0 + 3600_000)], { ...win, timeZone: "Asia/Singapore" });
  assert.deepEqual(z.series, d.series);
});

test("days: cycle time, first-pass rate and findings fill the day row", () => {
  const runs = [impl(1, T0 + 1000), { role: "verifier", ref: { pr: 1, issue: 1 }, result: { status: "fail" } }];
  const d = deliveryStats(runs, [merged(1, T0 + 3600_000)], { ...win, timeZone: "UTC" });
  assert.deepEqual(d.days.rows[0], { day: "2026-12-01", merged: 1, cycleMedianMs: 3599_000, firstPassRate: 0, findingsPerPr: 0 });
});

// byRoleModel fixture: one issue planned by codex, implemented by claude, revised by codex, reviewed and verified twice.
const rec = (run, role, provider, model, start, extra = {}) => ({ run, role, provider, model, phase: role === "implementer" ? "implement" : null, profile: provider, ref: { issue: 1, pr: role === "planner" ? null : 1 }, times: { started: iso(start) }, ...extra });
const fixtureRuns = () => [
  rec("p1", "planner", "codex", "gpt-a", T0 + 1e6, { result: { status: "planned" } }),
  rec("i1", "implementer", "claude", "opus", T0 + 2e6),
  rec("i2", "implementer", "codex", "gpt-a", T0 + 3e6, { phase: "revise" }),
  rec("r1", "reviewer", "claude", "opus", T0 + 4e6, { result: { status: "reviewed", findings: [{}, {}, {}] } }),
  rec("v1", "verifier", "claude", "opus", T0 + 5e6, { result: { status: "fail" }, blocking: 2 }),
  rec("v2", "verifier", "claude", "opus", T0 + 6e6, { result: { status: "pass" } }),
  rec("r2", "reviewer", "codex", undefined, T0 + 7e6, { result: { status: "reviewed", findings: [] } }),
];
const mt = (extra) => ({ provider: "claude", tokens: {}, unpriced: [], ...extra });
const fixtureTranscripts = () => [
  mt({ run: "i1", role: "implementer", costUsd: 1.5, models: { opus: { tokens: { output: 100 }, costUsd: 1 }, haiku: { tokens: { output: 10 }, costUsd: 0.5 } } }),
  mt({ run: "r1", role: "reviewer", costUsd: 0.25, models: { opus: { tokens: { output: 5 }, costUsd: 0.25 } } }),
  mt({ role: "verifier", costUsd: 0.125, models: { opus: { tokens: { output: 5 }, costUsd: 0.125 } } }), // no record
  mt({ role: "other", costUsd: 2, models: { opus: { tokens: { output: 5 }, costUsd: 2 } } }),
];
const rows = (runs, ts = [], ev = [merged(1, T0 + 5 * DAY)]) => deliveryStats(runs, ev, win, ts).byRoleModel;
const pick = (rs, role, provider, model) => rs.find((r) => r.role === role && r.provider === provider && r.model === model);

test("byRoleModel: planner, implementer, reviewer and verifier figures on one fixture", () => {
  const rs = rows(fixtureRuns(), fixtureTranscripts());
  const planner = pick(rs, "planner", "codex", "gpt-a");
  assert.deepEqual([planner.plans, planner.firstPass, planner.rework, planner.costUsd, planner.costPerPlan], [1, { rate: 0, n: 1 }, { rate: 1, n: 1 }, null, null]);
  const claude = pick(rs, "implementer", "claude", "opus");
  assert.deepEqual([claude.prs, claude.merged, claude.sharedPrs, claude.firstPass, claude.rework, claude.reviseRounds, claude.costUsd, claude.costPerMerged], [1, 1, 1, { rate: 0, n: 1 }, { rate: 0, n: 1 }, 0, 1, 1]);
  const codex = pick(rs, "implementer", "codex", "gpt-a");
  assert.deepEqual([codex.merged, codex.sharedPrs, codex.rework, codex.reviseRounds], [1, 1, { rate: 1, n: 1 }, 1]);
  const rev = pick(rs, "reviewer", "claude", "opus");
  assert.deepEqual([rev.reviews, rev.findings, rev.findingsPerReview, rev.costUsd, rev.costPerFinding], [1, 3, { rate: 3, n: 1 }, 0.25, 0.0833]);
  const ver = pick(rs, "verifier", "claude", "opus");
  assert.deepEqual([ver.verifications, ver.blocking, ver.blockingN, ver.firstVerdictFail, ver.costPerBlocking], [2, 2, 1, { rate: 1, n: 1 }, 0.0625]);
});

test("byRoleModel: accepted rate counts fixed and rejected only; open and unknown stay out; a row with no sample gives null", () => {
  const o = (...s) => s.map((status) => ({ status }));
  const runs = [
    rec("r1", "reviewer", "claude", "opus", T0 + 1e6, { result: { status: "reviewed", findings: [{}, {}, {}, {}] }, findingOutcomes: o("fixed", "fixed", "rejected", "open") }),
    rec("r2", "reviewer", "claude", "opus", T0 + 2e6, { result: { status: "reviewed", findings: [{}, {}] } }),
    rec("r3", "reviewer", "codex", "gpt-a", T0 + 3e6, { result: { status: "reviewed", findings: [{}] }, outcomes: { fixed: 0, rejected: 0, open: 1 } }),
    rec("v1", "verifier", "claude", "opus", T0 + 4e6, { result: { status: "fail" }, blocking: 3 }),
    rec("v2", "verifier", "claude", "opus", T0 + 5e6, { result: { status: "pass" } }),
  ];
  const rs = rows(runs, [], []);
  const rev = pick(rs, "reviewer", "claude", "opus");
  assert.deepEqual(rev.outcomes, { fixed: 2, rejected: 1, open: 1, unknown: 2 });
  assert.deepEqual(rev.acceptedRate, { rate: 0.667, n: 3 });
  const zero = pick(rs, "reviewer", "codex", "gpt-a");
  assert.deepEqual(zero.outcomes, { fixed: 0, rejected: 0, open: 1, unknown: 0 });
  assert.deepEqual(zero.acceptedRate, { rate: null, n: 0 });
  const ver = pick(rs, "verifier", "claude", "opus");
  assert.deepEqual(ver.outcomes, { fixed: 0, rejected: 0, open: 0, unknown: 3 });
  assert.deepEqual(ver.acceptedRate, { rate: null, n: 0 });
});

test("byRoleModel: a run counts for its main model, the cost of the other models goes to their rows, and the row costs add up", () => {
  const ts = fixtureTranscripts();
  const rs = rows(fixtureRuns(), ts);
  const haiku = pick(rs, "implementer", "claude", "haiku");
  assert.deepEqual([haiku.runs, haiku.costUsd, haiku.merged], [0, 0.5, 0]);
  assert.equal(pick(rs, "implementer", "claude", "opus").runs, 1);
  assert.equal(rs.reduce((n, r) => n + (r.costUsd ?? 0), 0), ts.reduce((n, t) => n + t.costUsd, 0));
});

test("byRoleModel: a transcript with no record uses its role or unknown; a record with no model and no transcript has model unknown", () => {
  const rs = rows(fixtureRuns(), fixtureTranscripts());
  assert.equal(pick(rs, "verifier", "claude", "opus").costUsd, 0.125);
  assert.deepEqual([pick(rs, "unknown", "claude", "opus").runs, pick(rs, "unknown", "claude", "opus").costUsd], [1, 2]);
  assert.equal(pick(rs, "reviewer", "codex", "unknown").reviews, 1);
});

test("byRoleModel: rows sort by role, provider and model; an empty denominator gives rate null; a verifier run without blocking is no sample", () => {
  const rs = rows(fixtureRuns(), [], []);
  assert.deepEqual(rs.map((r) => [r.role, r.provider, r.model]), [["planner", "codex", "gpt-a"], ["implementer", "claude", "opus"], ["implementer", "codex", "gpt-a"], ["reviewer", "claude", "opus"], ["reviewer", "codex", "unknown"], ["verifier", "claude", "opus"]]);
  const ver = pick(rs, "verifier", "claude", "opus");
  assert.deepEqual([ver.firstVerdictFail, ver.blockingN, ver.blocking], [{ rate: null, n: 0 }, 1, 2]);
  assert.equal(pick(rs, "implementer", "claude", "opus").firstPass.rate, null);
  assert.equal(pick(rs, "reviewer", "claude", "opus").costUsd, null);
});

test("byRoleModel: the main model of the joined transcript wins over the record's model name, and byAgent does not change", () => {
  const alias = fixtureRuns().map((r) => (r.run === "i1" ? { ...r, model: "alias" } : r));
  const rs = rows(alias, fixtureTranscripts());
  assert.ok(pick(rs, "implementer", "claude", "opus"));
  assert.equal(pick(rs, "implementer", "claude", "alias"), undefined);
});

test("byAgent keeps its figures, cost path included, next to byRoleModel", () => {
  const ts = [mt({ issue: 1, pr: 1, costUsd: 1.5, tokens: { output: 7 }, models: { opus: { tokens: { output: 7 }, costUsd: 1.5 } } })];
  const d = deliveryStats(fixtureRuns(), [merged(1, T0 + 5 * DAY)], win, ts);
  assert.ok(d.byRoleModel.length);
  assert.deepEqual(d.byAgent, [{ agent: "claude", prs: 1, merged: 1, reviseRounds: 1, medianMs: 5 * DAY - 2e6, costUsd: 1.5, tokens: 7, unpriced: false }]);
});

test("byRoleModel: a record with provider null takes the provider of its transcript, so its runs and its cost share one row", () => {
  const runs = [rec("i1", "implementer", null, "opus", T0 + 2e6)];
  const ts = [mt({ run: "i1", provider: "claude", costUsd: 1, models: { opus: { tokens: { output: 5 }, costUsd: 1 } } })];
  const rs = rows(runs, ts, [merged(1, T0 + 5 * DAY)]);
  assert.deepEqual(rs.map((r) => [r.provider, r.runs, r.merged, r.costUsd, r.costPerMerged]), [["claude", 1, 1, 1, 1]]);
});

test("byRoleModel: the main model of a run ID sums the output tokens of all its transcripts, and every transcript uses it", () => {
  const runs = [rec("i1", "implementer", "claude", "x", T0 + 2e6)];
  // The first transcript is mostly sonnet (60 > 10), but over both transcripts opus leads (110 > 60): the run is opus.
  const one = mt({ run: "i1", costUsd: 1.25, models: { sonnet: { tokens: { output: 60 }, costUsd: 1 }, opus: { tokens: { output: 10 }, costUsd: 0.25 } } });
  const two = mt({ run: "i1", costUsd: 2, models: { opus: { tokens: { output: 100 }, costUsd: 2 } } });
  const rs = rows(runs, [one, two], []);
  assert.deepEqual(rs.map((r) => [r.model, r.runs, r.costUsd]), [["opus", 1, 2.25], ["sonnet", 0, 1]]);
});

test("byRoleModel: the first verdict is the earliest report, not the earliest start; a cost-per figure with zero cost is null", () => {
  const runs = [
    rec("v1", "verifier", "claude", "opus", T0 + 1e6, { result: { status: "fail" }, times: { started: iso(T0 + 1e6), reported: iso(T0 + 9e6) } }),
    rec("v2", "verifier", "claude", "opus", T0 + 2e6, { result: { status: "pass" }, times: { started: iso(T0 + 2e6), reported: iso(T0 + 3e6) } }),
  ];
  const ts = [mt({ run: "v1", costUsd: 0, models: { opus: { tokens: { output: 1 }, costUsd: 0 } } })];
  const ver = pick(rows(runs, ts), "verifier", "claude", "opus");
  assert.deepEqual([ver.firstVerdictFail, ver.costUsd, ver.costPerBlocking], [{ rate: 0, n: 1 }, 0, null]);
});
