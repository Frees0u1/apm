import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { compareToBaseline, measureQuality, parseRegressionEvidence, qualityCollector, readBaseline, writeBaseline } from "../scripts/eva/quality.mjs";
import { runCollectors } from "../scripts/eva/run.mjs";

const SINCE = "2026-12-01T00:00:00.000Z";
const UNTIL = "2026-12-15T00:00:00.000Z";
const DAY = 864e5;
const at = (iso, days = 0) => new Date(Date.parse(iso) + days * DAY).toISOString();

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "eva-quality-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

let n = 0;
const run = (issue, over = {}) => ({
  run: `r${++n}`,
  role: "implementer",
  phase: "implement",
  state: "recorded",
  ref: { issue, pr: null },
  times: { admitted: at(SINCE, 1), started: null, ended: null, reported: null, updated: null },
  result: { status: "awaiting-approval", findings: null },
  ...over,
});
const merge = (issue, pr, when, over = {}) => ({ pr, issue, sha: "a".repeat(40), base: "main", at: when, files: [], origin: "unknown", domain: "unknown", size: "unknown", ...over });
const snap = (runs, merged, win = { since: SINCE, until: UNTIL }) => ({
  v: 1,
  kind: "eva.snapshot",
  revision: "rev1",
  window: win,
  cutoff: win.until,
  coverage: {},
  runs,
  merged,
});
const ev = (kind, pr, when, extra = {}) => JSON.stringify({ v: 1, kind, pr, evidence: `E${pr}`, at: when, ...extra });
const evidence = (...lines) => parseRegressionEvidence(lines.join("\n"));

// Issue 1: merged 10 days before the cutoff, clean. Issue 2: merged, revise round. Issue 3: blocked. Issue 4: abandoned.
// Issue 5: merged 2 days before the cutoff (immature). Issue 6: still running.
const base = () => {
  const runs = [
    run(1),
    run(2),
    run(2, { phase: "revise", ref: { issue: 2, pr: 22 }, times: { admitted: at(SINCE, 3) } }),
    run(3, { result: { status: "needs-user" } }),
    run(4, { state: "failed", result: { status: null } }),
    run(5),
    run(6, { state: "running", result: { status: null } }),
  ];
  const merged = [merge(1, 11, at(UNTIL, -10)), merge(2, 22, at(UNTIL, -9)), merge(5, 55, at(UNTIL, -2))];
  return snap(runs, merged);
};

test("counts first-pass, rework, blocked, abandoned and open apart, with the cohort denominator", () => {
  const q = measureQuality({ snapshot: base() });
  assert.equal(q.cohort, 6);
  assert.deepEqual(q.outcomes, { firstPass: 2, rework: 1, blocked: 1, abandoned: 1, open: 1, unknown: 0 });
  assert.equal(q.denominators.firstPass, 3);
  assert.equal(q.rates.firstPass, 0.667);
  assert.equal(q.rates.blocked, 0.167);
});

test("a verifier fail makes a merge rework even with no revise round", () => {
  const s = base();
  s.runs.push({ run: "v1", role: "verifier", phase: "verify", state: "recorded", ref: { issue: 1, pr: 11 }, times: { admitted: at(SINCE, 4) }, result: { status: "fail" } });
  const q = measureQuality({ snapshot: s });
  assert.equal(q.outcomes.firstPass, 1);
  assert.equal(q.outcomes.rework, 2);
});

test("a regression record inside seven days confirms; a revert alone does not", () => {
  const m1 = at(UNTIL, -10);
  const m2 = at(UNTIL, -9);
  const q = measureQuality({
    snapshot: base(),
    evidence: evidence(ev("eva.regression", 11, at(m1, 3), { coveredUntil: UNTIL }), ev("eva.revert", 22, at(m2, 1))),
  });
  assert.equal(q.regressions.confirmed, 1);
  assert.equal(q.regressions.revertOnly, 1);
  assert.equal(q.regressions.clean, 1);
  assert.equal(q.regressions.immature, 1);
  assert.equal(q.regressions.mature, 2);
  assert.equal(q.rates.regression, 0.5);
});

test("separates immature, unattributed and records after the cutoff", () => {
  const q = measureQuality({
    snapshot: base(),
    evidence: evidence(
      ev("eva.regression", 55, at(UNTIL, -1), { coveredUntil: UNTIL }),
      ev("eva.regression", 999, at(UNTIL, -3)),
      ev("eva.regression", 11, at(UNTIL, -1)),
      ev("eva.regression", 22, UNTIL),
    ),
  });
  assert.equal(q.regressions.unscored, 1);
  assert.equal(q.regressions.unattributed, 2);
  assert.equal(q.regressions.afterCutoff, 1);
  assert.equal(q.regressions.confirmed, 0);
});

test("maturity and record windows are half-open", () => {
  const exact = at(UNTIL, -7);
  const s = snap([run(1)], [merge(1, 11, exact)]);
  const mature = measureQuality({ snapshot: s, evidence: evidence(ev("eva.regression", 11, UNTIL, { coveredUntil: UNTIL })) });
  assert.equal(mature.regressions.mature, 1);
  // A record exactly at merge.at + 7 days is outside the window of that merge (and at the cutoff).
  assert.equal(mature.regressions.confirmed, 0);
  assert.equal(mature.regressions.afterCutoff, 1);
  const one = measureQuality({ snapshot: s, evidence: evidence(ev("eva.regression", 11, exact, { coveredUntil: UNTIL })) });
  assert.equal(one.regressions.confirmed, 1);
  const young = snap([run(1)], [merge(1, 11, new Date(Date.parse(exact) + 1).toISOString())]);
  assert.equal(measureQuality({ snapshot: young }).regressions.immature, 1);
});

test("a PR with two merge events is one regression unit, judged on its earliest merge", () => {
  const first = at(UNTIL, -10);
  const s = snap([run(1)], [merge(1, 11, first), merge(1, 11, at(first, 1), { sha: "b".repeat(40) })]);
  const q = measureQuality({ snapshot: s, evidence: evidence(ev("eva.regression", 11, at(first, 2), { coveredUntil: UNTIL })) });
  assert.equal(q.regressions.merges, 1);
  assert.equal(q.regressions.confirmed, 1);
});

test("the cohort is half-open on the first implementer run", () => {
  const s = snap([run(1, { times: { admitted: SINCE } }), run(2, { times: { admitted: at(UNTIL, -1) } })], []);
  assert.equal(measureQuality({ snapshot: s }).cohort, 2);
  const before = snap([run(1, { times: { admitted: at(SINCE, -1) } })], []);
  assert.equal(measureQuality({ snapshot: before }).cohort, 0);
});

test("no evidence file: every mature merge is missing, none is clean", () => {
  const q = measureQuality({ snapshot: base() });
  assert.equal(q.regressions.missing, 2);
  assert.equal(q.regressions.clean, 0);
  assert.equal(q.rates.regression, null);
  assert.equal(q.coverage.evidence, null);
});

test("evidence that does not cover the whole period leaves the merge missing", () => {
  const short = measureQuality({ snapshot: base(), evidence: evidence(ev("eva.revert", 999, at(UNTIL, -3), { coveredUntil: at(UNTIL, -3.5) })) });
  assert.equal(short.regressions.clean, 0);
  assert.equal(short.regressions.missing, 2);
  const none = measureQuality({ snapshot: base(), evidence: evidence(ev("eva.revert", 999, at(UNTIL, -3))) });
  assert.equal(none.regressions.missing, 2);
  const empty = measureQuality({ snapshot: base(), evidence: evidence("") });
  assert.equal(empty.regressions.clean, 0);
});

test("a dropped evidence line makes the file claim no completeness", () => {
  const e = evidence(ev("eva.revert", 999, at(UNTIL, -3), { coveredUntil: UNTIL }), JSON.stringify({ v: 1, kind: "eva.regression", pr: 11, evidence: "E", at: at(UNTIL, -8), note: "x" }));
  assert.equal(e.coverage.invalid, 1);
  const q = measureQuality({ snapshot: base(), evidence: e });
  assert.equal(q.regressions.clean, 0);
  assert.equal(q.regressions.missing, 2);
});

test("unmerged outcome: a failed report is abandoned, and a live run keeps the issue open", () => {
  const failed = run(1, { state: "recorded", result: { status: "failed" } });
  assert.equal(measureQuality({ snapshot: snap([failed], []) }).outcomes.abandoned, 1);
  const live = run(2, { state: "running", result: { status: null } });
  const later = { ...run(2, { role: "reviewer", phase: "review", state: "cancelled" }), times: { admitted: at(SINCE, 5) } };
  const q = measureQuality({ snapshot: snap([live, later], []) });
  assert.equal(q.outcomes.open, 1);
  assert.equal(q.outcomes.abandoned, 0);
});

test("an empty cohort gives null rates, never 0 or NaN", () => {
  const q = measureQuality({ snapshot: snap([], []) });
  assert.equal(q.cohort, 0);
  for (const v of Object.values(q.rates)) assert.equal(v, null);
  assert.deepEqual(q.groups.origin.values, {});
});

test("the merged fields of the snapshot label the issues: human, generated and an old event with unknown", () => {
  const runs = [run(1), run(2), run(5)];
  const merged = [
    merge(1, 11, at(UNTIL, -10), { origin: "human", size: "S", domain: "Kit" }),
    merge(2, 22, at(UNTIL, -9), { origin: "generated", size: "M" }),
    merge(5, 55, at(UNTIL, -2)),
  ];
  const q = measureQuality({ snapshot: snap(runs, merged) });
  assert.deepEqual(Object.keys(q.groups.origin.values).sort(), ["generated", "human", "unknown"]);
  assert.deepEqual(q.groups.origin.coverage, { labeled: 2, unknown: 1, invalid: 0 });
  assert.equal(q.groups.size.values.M.cohort, 1);
  assert.equal(q.groups.domain.values.Kit.cohort, 1);
  assert.equal(q.groups.domain.values.unknown.cohort, 2);
});

test("missing labels go to unknown and are counted; a labels map groups", () => {
  const none = measureQuality({ snapshot: base() });
  assert.deepEqual(Object.keys(none.groups.size.values), ["unknown"]);
  assert.equal(none.groups.size.coverage.unknown, 6);
  const q = measureQuality({
    snapshot: base(),
    labels: { 1: { origin: "user", size: "S", domain: "kit" }, 2: { origin: "user", size: "bad label!", domain: "kit" } },
  });
  assert.equal(q.groups.origin.values.user.cohort, 2);
  assert.equal(q.groups.origin.values.unknown.cohort, 4);
  assert.equal(q.groups.size.coverage.invalid, 1);
  assert.equal(q.groups.size.values.S.cohort, 1);
  assert.ok("lookbackEdge" in q.groups.size.exclusions);
});

test("an issue whose first visible run is not an implement run is excluded and counted", () => {
  const s = snap([run(1, { phase: "revise" }), run(2)], [merge(1, 11, at(UNTIL, -9)), merge(9, 99, at(UNTIL, -9)), merge(null, 77, at(UNTIL, -9))]);
  const q = measureQuality({ snapshot: s });
  assert.equal(q.cohort, 1);
  assert.deepEqual(q.exclusions, { lookbackEdge: 1, mergedWithoutIssue: 1, mergedOutsideCohort: 2 });
});

test("evidence parsing keeps only the listed fields and counts bad and repeated lines", () => {
  const good = ev("eva.regression", 5, UNTIL);
  const p = parseRegressionEvidence(
    [good, good, "not json", JSON.stringify({ v: 1, kind: "eva.regression", pr: 5, evidence: "E", at: UNTIL, note: "free text" }), ev("eva.other", 5, UNTIL), ev("eva.revert", 0, UNTIL), JSON.stringify({ v: 1, kind: "eva.revert", pr: 5, evidence: "/etc/passwd", at: UNTIL })].join("\n"),
  );
  assert.equal(p.records.length, 1);
  assert.deepEqual(p.coverage, { lines: 7, records: 1, invalid: 5, duplicate: 1 });
});

test("the baseline stays unless replace is true", () => {
  const q = measureQuality({ snapshot: base() });
  assert.equal(readBaseline(dir), null);
  writeBaseline(dir, q);
  assert.deepEqual(readBaseline(dir), q);
  const other = measureQuality({ snapshot: snap([], []) });
  assert.throws(() => writeBaseline(dir, other), /replace: true/);
  assert.deepEqual(readBaseline(dir), q);
  writeBaseline(dir, other, { replace: true });
  assert.deepEqual(readBaseline(dir), other);
  fs.writeFileSync(path.join(dir, "quality-baseline.json"), "{}");
  assert.throws(() => readBaseline(dir), /not an eva.quality/);
});

test("windows of a different length are not comparable", () => {
  const a = measureQuality({ snapshot: base() });
  const short = measureQuality({ snapshot: snap([], [], { since: SINCE, until: at(UNTIL, -1) }) });
  const c = compareToBaseline(short, a);
  assert.equal(c.comparable, false);
  assert.match(c.reason, /lengths/);
  assert.equal(compareToBaseline(a, null).comparable, false);
  const same = compareToBaseline(a, measureQuality({ snapshot: snap([], [], { since: at(SINCE, -14), until: SINCE }) }));
  assert.equal(same.comparable, true);
  assert.equal(same.rates.firstPass, null);
  assert.equal(same.cohort.baseline, 0);
});

test("the collector reads the evidence under the shared budget and leaves a truncated read partial", async () => {
  const file = path.join(dir, "evidence.jsonl");
  fs.writeFileSync(file, `${ev("eva.regression", 11, at(UNTIL, -7), { coveredUntil: UNTIL })}\n${ev("eva.revert", 22, at(UNTIL, -9))}\n`);
  const store = path.join(dir, "store");
  const opts = { storeDir: store, scratchRoot: path.join(dir, "scratch"), snapshot: base() };
  const ok = await runCollectors({ ...opts, collectors: [qualityCollector({ snapshot: base(), evidenceFile: file })] });
  assert.equal(ok.complete, true);
  const report = JSON.parse(fs.readFileSync(path.join(store, "report.json"), "utf8"));
  assert.equal(report.collectors[0].result.regressions.confirmed, 1);
  const before = fs.readFileSync(path.join(store, "report.json"), "utf8");
  const cut = await runCollectors({ ...opts, limits: { maxFileBytes: 10 }, collectors: [qualityCollector({ snapshot: base(), evidenceFile: file })] });
  assert.equal(cut.complete, false);
  assert.equal(cut.collectors[0].status, "partial");
  assert.equal(fs.readFileSync(path.join(store, "report.json"), "utf8"), before);
  const few = await runCollectors({ ...opts, limits: { maxRecords: 1 }, collectors: [qualityCollector({ snapshot: base(), evidenceFile: file })] });
  assert.equal(few.collectors[0].status, "partial");
});

test("exposes additive per-issue outcomes, merge PRs and regression status", () => {
  const m1 = at(UNTIL, -10);
  const q = measureQuality({
    snapshot: base(),
    evidence: evidence(ev("eva.regression", 11, at(m1, 3), { coveredUntil: UNTIL })),
  });
  assert.equal(q.issues.length, 6);
  const byIssue = new Map(q.issues.map((x) => [x.issue, x]));
  assert.deepEqual(byIssue.get(1), {
    issue: 1,
    outcome: "firstPass",
    prs: [11],
    regression: "confirmed",
    merges: [{ pr: 11, at: m1, status: "confirmed", revertOnly: false }],
  });
  assert.equal(byIssue.get(2).outcome, "rework");
  assert.deepEqual(byIssue.get(2).prs, [22]);
  assert.equal(byIssue.get(2).regression, "clean");
  assert.equal(byIssue.get(3).outcome, "blocked");
  assert.deepEqual(byIssue.get(3).prs, []);
  assert.equal(byIssue.get(3).regression, null);
  assert.equal(byIssue.get(5).regression, "immature");
});
