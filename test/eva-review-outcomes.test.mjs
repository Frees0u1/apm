import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openHistory } from "../scripts/eva/history.mjs";
import { commitReviewOutcomes, extractReviewOutcomes, reviewOutcomesCollector } from "../scripts/eva/review-outcomes.mjs";
import { runCollectors } from "../scripts/eva/run.mjs";

const REPO = "owner/name";
const H1 = "1".repeat(40);
const H2 = "2".repeat(40);
const NOW = Date.parse("2026-12-20T00:00:00Z");

let n = 0;
// A projected run, as readSnapshot writes it.
const run = (over = {}) => {
  n++;
  const { result, times, ref, ...rest } = over;
  return {
    run: `r${n}`,
    role: "reviewer",
    phase: "review",
    attempt: 1,
    state: "recorded",
    ref: { issue: 5, pr: 7, ...ref },
    times: { admitted: "2026-12-10T01:00:00.000Z", started: null, ended: null, reported: "2026-12-10T02:00:00.000Z", updated: null, ...times },
    result: { status: "reviewed", findings: 0, head: H1, ...result },
    ...rest,
  };
};
const snapshot = (runs, window = { since: "2026-12-10T00:00:00.000Z", until: "2026-12-12T00:00:00.000Z" }) => ({ v: 1, kind: "eva.snapshot", repo: REPO, revision: "x", window, runs, merged: [] });
const extract = (runs, window) => extractReviewOutcomes(snapshot(runs, window), { repository: REPO });
const classes = (r) => r.samples.map((s) => `${s.target.symbol}:${s.class}`).sort();

test("clean reviewer and passing verifier give samples with issue, revision, role and evidence", () => {
  const r = extract([run({ run: "rv" }), run({ run: "vf", role: "verifier", result: { status: "pass", findings: null } })]);
  assert.deepEqual(classes(r), ["reviewer:review-clean", "verifier:verify-pass"]);
  const s = r.samples.find((x) => x.target.symbol === "reviewer");
  assert.equal(s.target.path, "issues/5");
  assert.equal(s.observation.revision, H1);
  assert.equal(s.observation.at, "2026-12-10T02:00:00.000Z");
  assert.deepEqual(s.evidence, ["attempt-1", "findings-0", "issue-5", "pr-7", "run:rv"]);
  assert.equal(s.source, "review-outcomes");
  assert.deepEqual(s.input, { kind: "eva.snapshot", v: 1 });
  assert.equal(r.counts.samples, 2);
  assert.equal(r.counts.byClass["review-clean"], 1);
});

test("reviewer findings, failed verifier and the other classes are told apart", () => {
  const r = extract([
    run({ result: { findings: 3 } }),
    run({ result: { status: "failed", findings: null } }),
    run({ role: "verifier", result: { status: "fail", findings: null } }),
    run({ role: "verifier", result: { status: "needs-user", findings: null } }),
    run({ role: "verifier", result: { status: "failed", findings: null } }),
  ]);
  assert.deepEqual(classes(r), ["reviewer:review-failed", "reviewer:review-findings", "verifier:verify-failed", "verifier:verify-fail", "verifier:verify-needs-user"].sort());
  assert.ok(r.samples.find((s) => s.class === "review-findings").evidence.includes("findings-3"));
});

test("a missing report takes the head of the newest earlier run on the same PR", () => {
  const r = extract([
    run({ role: "implementer", state: "recorded", result: { status: "awaiting-approval", head: H2 }, times: { admitted: "2026-12-10T00:30:00.000Z" } }),
    run({ role: "verifier", state: "no_report", result: { status: null, findings: null, head: null }, times: { admitted: "2026-12-10T03:00:00.000Z", reported: null, ended: "2026-12-10T04:00:00.000Z" } }),
  ]);
  assert.equal(r.samples.length, 1);
  assert.equal(r.samples[0].class, "report-missing");
  assert.equal(r.samples[0].observation.revision, H2);
  assert.equal(r.samples[0].observation.at, "2026-12-10T04:00:00.000Z");
  assert.ok(!r.samples[0].evidence.some((e) => e.startsWith("findings-")));
});

test("a missing-report run that has its own head keeps it, also when the PR has an earlier head", () => {
  const r = extract([
    run({ role: "implementer", result: { status: "awaiting-approval", head: H2 }, times: { admitted: "2026-12-10T00:30:00.000Z" } }),
    run({ role: "verifier", state: "no_report", result: { status: "pass", findings: null, head: H1 }, times: { admitted: "2026-12-10T03:00:00.000Z", reported: "2026-12-10T03:30:00.000Z" } }),
  ]);
  assert.equal(r.samples.length, 1);
  assert.equal(r.samples[0].class, "report-missing");
  assert.equal(r.samples[0].observation.revision, H1);
  assert.equal(r.counts.noRevision, 0);
});

test("a run ID that is too long for the run evidence entry is unclassifiable and does not shadow a later repeat", () => {
  const long = "x".repeat(62);
  const r = extract([
    run({ run: long, times: { admitted: "2026-12-10T01:00:00.000Z", reported: "2026-12-10T02:00:00.000Z" } }),
    run({ run: "short", times: { admitted: "2026-12-10T02:00:00.000Z", reported: "2026-12-10T03:00:00.000Z" } }),
  ]);
  assert.equal(r.counts.unclassifiable, 1);
  assert.equal(r.samples.length, 1);
  assert.ok(r.samples[0].evidence.includes("run:short"));
  const ok = extract([run({ run: "y".repeat(60) })]);
  assert.equal(ok.samples.length, 1);
});

test("a missing report with no earlier head is counted as noRevision and gives no sample", () => {
  const r = extract([run({ role: "reviewer", state: "lost", ref: { issue: 5, pr: null }, result: { status: null, findings: null, head: null } })]);
  assert.equal(r.samples.length, 0);
  assert.equal(r.counts.noRevision, 1);
  const r2 = extract([run({ state: "recorded", result: { head: null } })]);
  assert.equal(r2.counts.noRevision, 1);
});

test("repeats on one revision give one sample, the earliest, and are counted", () => {
  const r = extract([
    run({ run: "a", times: { admitted: "2026-12-10T01:00:00.000Z", reported: "2026-12-10T05:00:00.000Z" } }),
    run({ run: "b", times: { admitted: "2026-12-10T02:00:00.000Z", reported: "2026-12-10T03:00:00.000Z" } }),
    run({ run: "c", times: { admitted: "2026-12-10T02:30:00.000Z", reported: "2026-12-10T06:00:00.000Z" } }),
    run({ run: "a", times: { admitted: "2026-12-10T01:00:00.000Z", reported: "2026-12-10T05:00:00.000Z" } }),
  ]);
  assert.equal(r.samples.length, 1);
  assert.equal(r.counts.duplicates, 3);
  assert.equal(r.samples[0].observation.at, "2026-12-10T03:00:00.000Z");
  assert.ok(r.samples[0].evidence.includes("run:b"));
});

test("a later failure on a new revision is kept as a second sample", () => {
  const r = extract([
    run({ role: "verifier", result: { status: "fail", findings: null, head: H1 } }),
    run({ role: "verifier", result: { status: "fail", findings: null, head: H2 }, times: { admitted: "2026-12-10T05:00:00.000Z", reported: "2026-12-10T06:00:00.000Z" } }),
  ]);
  assert.equal(r.samples.length, 2);
  assert.equal(r.samples[0].id, r.samples[1].id);
  assert.deepEqual(r.samples.map((s) => s.observation.revision).sort(), [H1, H2]);
  assert.equal(r.counts.duplicates, 0);
});

test("malformed, active and cancelled runs are counted and never throw", () => {
  const r = extract([
    run({ result: { status: "mystery" } }),
    run({ result: { status: null } }),
    run({ result: { findings: null } }),
    run({ result: { status: "pass", head: null }, state: "recorded", role: "verifier" }),
    run({ ref: { issue: null, pr: null } }),
    run({ state: "running" }),
    run({ state: "cancelled" }),
    run({ role: "verifier", result: { status: "reviewed" } }),
    run({ times: { admitted: "2026-12-10T01:00:00.000Z", reported: null, ended: null, updated: null } }),
    run({ run: "bad id with spaces" }),
    run({ role: "planner" }),
    null,
    "text",
    {},
  ]);
  assert.equal(r.samples.length, 0);
  assert.equal(r.counts.excluded, 2);
  assert.equal(r.counts.unclassifiable, 7);
  assert.equal(r.counts.noRevision, 1);
  assert.equal(extractReviewOutcomes({ ...snapshot([]), runs: "x" }, { repository: REPO }).counts.runs, 0);
});

test("a snapshot that is not version 1, or a bad repository, is refused", () => {
  assert.throws(() => extractReviewOutcomes({ ...snapshot([]), v: 2 }, { repository: REPO }), /eva\.snapshot/);
  assert.throws(() => extractReviewOutcomes(null, { repository: REPO }), /eva\.snapshot/);
  assert.throws(() => extractReviewOutcomes(snapshot([]), { repository: "bad" }), /owner\/name/);
  assert.throws(() => extractReviewOutcomes({ ...snapshot([]), window: {} }, { repository: REPO }), /window/);
});

test("the window is half open and a repeat in the next window is not counted again", () => {
  const w = { since: "2026-12-10T00:00:00.000Z", until: "2026-12-12T00:00:00.000Z" };
  const at = (t) => ({ admitted: "2026-12-09T00:00:00.000Z", reported: t });
  const r = extract(
    [
      run({ ref: { issue: 1, pr: null }, times: at("2026-12-09T23:59:59.000Z") }),
      run({ ref: { issue: 2, pr: null }, times: at("2026-12-10T00:00:00.000Z") }),
      run({ ref: { issue: 3, pr: null }, times: at("2026-12-12T00:00:00.000Z") }),
      run({ ref: { issue: 4, pr: null }, times: at("2026-12-10T01:00:00.000Z") }),
      run({ ref: { issue: 4, pr: null }, times: at("2026-12-11T01:00:00.000Z") }),
    ],
    w,
  );
  assert.deepEqual(r.samples.map((s) => s.target.path).sort(), ["issues/2", "issues/4"]);
  assert.equal(r.counts.outsideWindow, 2);
  assert.equal(r.counts.duplicates, 1);
  // The earlier outcome sits before the window: the repeat inside the window is a duplicate and not a new sample.
  const r2 = extract([run({ ref: { issue: 9, pr: null }, times: at("2026-12-09T20:00:00.000Z") }), run({ ref: { issue: 9, pr: null }, times: at("2026-12-10T20:00:00.000Z") })], w);
  assert.equal(r2.samples.length, 0);
  assert.equal(r2.counts.outsideWindow, 1);
});

test("a run with a PR and no issue targets the PR", () => {
  const r = extract([run({ ref: { issue: null, pr: 7 } })]);
  assert.equal(r.samples[0].target.path, "prs/7");
});

test("no finding text, summary, comment or path reaches a sample or the counts", () => {
  const secret = "SECRET-TOKEN-ghp_123 /Users/alice/private";
  const dirty = run({ note: secret, needs: secret, summary: secret, transcript: secret, path: "/Users/alice/x", result: { status: "reviewed", findings: 2, summary: secret, text: [secret] } });
  const r = extract([dirty]);
  const text = JSON.stringify(r);
  for (const bad of ["SECRET", "ghp_", "/Users", "alice", "private"]) assert.ok(!text.includes(bad), bad);
  assert.equal(r.samples.length, 1);
  for (const v of Object.values(r.counts)) assert.ok(typeof v === "number" || (typeof v === "object" && Object.values(v).every((x) => typeof x === "number")));
});

test("the same input gives the same output", () => {
  const runs = [run({ run: "a", result: { findings: 1 } }), run({ run: "b", role: "verifier", result: { status: "fail", findings: null } })];
  assert.deepEqual(extract(runs), extract([...runs].reverse()));
});

let tmp;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eva-review-outcomes-"));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("the collector runs under runCollectors and charges one record for each sample", async () => {
  const snap = snapshot([run({ ref: { issue: 1, pr: null } }), run({ ref: { issue: 2, pr: null } }), run({ ref: { issue: 3, pr: null } })]);
  const col = reviewOutcomesCollector({ snapshot: snap, repository: REPO });
  const ok = await runCollectors({ snapshot: snap, collectors: [col], storeDir: path.join(tmp, "store"), scratchRoot: path.join(tmp, "scratch"), now: () => NOW });
  assert.equal(ok.complete, true);
  assert.equal(ok.collectors[0].status, "ok");
  assert.equal(ok.collectors[0].coverage.records, 3);
  const report = JSON.parse(fs.readFileSync(path.join(tmp, "store", "report.json"), "utf8"));
  assert.equal(report.collectors[0].result.samples.length, 3);
  assert.equal(report.collectors[0].result.counts.samples, 3);
});

test("a maxRecords cap makes the collector partial and the run incomplete", async () => {
  const snap = snapshot([run({ ref: { issue: 1, pr: null } }), run({ ref: { issue: 2, pr: null } }), run({ ref: { issue: 3, pr: null } })]);
  const col = reviewOutcomesCollector({ snapshot: snap, repository: REPO });
  const res = await runCollectors({ snapshot: snap, collectors: [col], limits: { maxRecords: 2 }, storeDir: path.join(tmp, "store"), scratchRoot: path.join(tmp, "scratch"), now: () => NOW });
  assert.equal(res.complete, false);
  assert.equal(res.collectors[0].status, "partial");
  assert.ok(fs.existsSync(path.join(tmp, "store", "incomplete.json")));
});

test("an aborted run takes no sample", async () => {
  const snap = snapshot([run()]);
  const col = reviewOutcomesCollector({ snapshot: snap, repository: REPO });
  const signal = AbortSignal.abort();
  const seen = [];
  const res = await col.run({ signal, take: () => (seen.push(1), true), coverage: {} });
  assert.deepEqual(res.samples, []);
  assert.equal(seen.length, 0);
  assert.equal(res.counts.samples, 1);
});

test("commitReviewOutcomes stores the samples once and a second commit appends nothing", () => {
  const h = openHistory({ dir: path.join(tmp, "history"), now: () => NOW });
  try {
    const { samples } = extract([run(), run({ role: "verifier", result: { status: "fail", findings: null } })]);
    assert.deepEqual(commitReviewOutcomes(h, samples), { appended: 2, duplicates: 0, expired: 0 });
    assert.deepEqual(commitReviewOutcomes(h, samples), { appended: 0, duplicates: 2, expired: 0 });
    assert.equal(h.samples({ source: "review-outcomes" }).length, 2);
    assert.ok(fs.existsSync(path.join(tmp, "history", "checkpoints", "review-outcomes.json")));
  } finally {
    h.close();
  }
});

test("the module imports no engine code and makes no network or process call", () => {
  const src = fs.readFileSync(new URL("../scripts/eva/review-outcomes.mjs", import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
  assert.ok(!/workflow\/lib|engine|child_process|\bhttps?\b|node:(net|http|https|fs)/.test(src));
});
