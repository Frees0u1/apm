import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createBudget } from "../scripts/eva/budget.mjs";
import { DETECTOR_ID, DETECTOR_VERSION, interventionCollector, measureIntervention } from "../scripts/eva/intervention.mjs";
import { runCollectors } from "../scripts/eva/run.mjs";
import { readSnapshot } from "../scripts/eva/snapshot.mjs";

const SINCE = "2026-12-10T00:00:00Z";
const UNTIL = "2026-12-14T00:00:00Z";
const HOUR = 60 * 60 * 1000;

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "eva-int-"));
}
function write(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
const mkRun = (id, issue, admitted, extra = {}) => ({
  run: id,
  role: "implementer",
  phase: "implement",
  attempt: 1,
  state: "done",
  ref: { issue, pr: extra.pr ?? null },
  profile: "claude",
  provider: "claude",
  model: "claude-x",
  times: { admitted, ended: extra.ended ?? admitted, updated: extra.ended ?? admitted },
  result: { status: extra.status ?? "awaiting-approval", findings: null },
  ...extra,
});
const emptySnap = (overrides = {}) => ({
  v: 1,
  kind: "eva.snapshot",
  revision: "rev0000000000001",
  window: { since: SINCE, until: UNTIL },
  cutoff: UNTIL,
  runs: [],
  merged: [],
  events: [],
  decisions: [],
  ...overrides,
});

test("empty input gives zero counts and null rates and durations", () => {
  const m = measureIntervention(emptySnap(), { horizonMs: 6 * HOUR });
  assert.equal(m.detector.id, DETECTOR_ID);
  assert.equal(m.detector.version, DETECTOR_VERSION);
  assert.equal(m.decisions.admittedIssues, 0);
  assert.equal(m.decisions.personRequired.count, 0);
  assert.equal(m.decisions.personRequired.denominator, 0);
  assert.equal(m.decisions.personRequired.perAdmittedIssue, null);
  assert.equal(m.decisions.personRequired.outsideAdmitted, 0);
  assert.deepEqual(m.decisions.totals, { total: 0, person: 0, automatic: 0, dismissed: 0, open: 0, unknownActor: 0, unattributed: 0 });
  assert.equal(m.recovery.failures, 0);
  assert.equal(m.recovery.mature, 0);
  assert.equal(m.recovery.immature, 0);
  assert.equal(m.recovery.unknown, 0);
  assert.equal(m.recovery.closedWithoutRecovery, 0);
  assert.equal(m.recovery.attempts.rate, null);
  assert.equal(m.recovery.manualAttempts.rate, null);
  assert.equal(m.recovery.recovered.rate, null);
  assert.equal(m.recovery.unrecovered.rate, null);
  assert.equal(m.recovery.durationMs.median, null);
  assert.equal(m.recovery.durationMs.p90, null);
  assert.equal(m.recovery.repeatedFailures.rate, null);
  assert.equal(m.recovery.repeatedFailures.immature, 0);
});

test("decisions: person per admitted issue, separate classes and buckets, pr-N mapping and unattributed", () => {
  const snap = emptySnap({
    runs: [
      mkRun("r1", 10, "2026-12-10T01:00:00Z", { pr: 101 }),
      mkRun("r2", 20, "2026-12-10T02:00:00Z", { pr: 202 }),
      // Lookback run before since: maps pr-303 -> issue 30, not counted as admitted in window.
      mkRun("r0", 30, "2026-12-09T01:00:00Z", { pr: 303 }),
    ],
    decisions: [
      // Person answer via pr-101 -> issue 10
      { id: "d-1", kind: "ask", key: "ask:1", target: "pr-101", ref: { issue: null, pr: 101 }, status: "answered", at: "2026-12-10T02:00:00Z", closedAt: null, answer: { option: "A", at: "2026-12-10T02:10:00Z", actor: "person" } },
      // Automatic (agent) answer on issue 10
      { id: "d-2", kind: "stalled", key: "stall:1", target: "issue-10", ref: { issue: 10, pr: null }, status: "applied", at: "2026-12-10T03:00:00Z", closedAt: null, answer: { option: "retry", at: "2026-12-10T03:05:00Z", actor: "agent" } },
      // Dismissed on issue 20
      { id: "d-3", kind: "stalled", key: "stall:2", target: "issue-20", ref: { issue: 20, pr: null }, status: "dismissed", at: "2026-12-10T04:00:00Z", closedAt: "2026-12-10T04:30:00Z", answer: null },
      // Still open at cutoff on issue 20
      { id: "d-4", kind: "ask", key: "ask:open", target: "issue-20", ref: { issue: 20, pr: null }, status: "open", at: "2026-12-10T05:00:00Z", closedAt: null, answer: null },
      // Unknown actor on issue 10
      { id: "d-5", kind: "ask", key: "ask:unk", target: "issue-10", ref: { issue: 10, pr: null }, status: "answered", at: "2026-12-10T06:00:00Z", closedAt: null, answer: { option: "A", at: "2026-12-10T06:05:00Z", actor: "unknown" } },
      // Unattributed repo-level decision
      { id: "d-6", kind: "host-fault", key: "host:1", target: "repo", ref: { issue: null, pr: null }, status: "answered", at: "2026-12-10T07:00:00Z", closedAt: null, answer: { option: "retry", at: "2026-12-10T07:05:00Z", actor: "person" } },
      // Person answer for issue 30 (admitted before since, lookback only) -> outsideAdmitted, does not inflate perAdmittedIssue
      { id: "d-7", kind: "ask", key: "ask:lookback", target: "pr-303", ref: { issue: null, pr: 303 }, status: "answered", at: "2026-12-10T07:30:00Z", closedAt: null, answer: { option: "A", at: "2026-12-10T07:35:00Z", actor: "person" } },
    ],
    events: [
      // Decision answer event with NO decision record -> must be unknownActor, never person!
      { kind: "decision", at: "2026-12-10T08:00:00Z", id: "d-missing", key: "ask:missing", target: "issue-10", decisionKind: "ask" },
      { kind: "decision.answer", at: "2026-12-10T08:05:00Z", id: "d-missing", option: "A" },
      // Permission asks: person, automatic (supervisor), dismissed (archived), open (timeout), unknownActor (paseo), unattributed
      { kind: "permission.answer", at: "2026-12-10T09:00:00Z", id: "p-1", run: "r1", option: "once", resolutionClass: "maintainer" },
      { kind: "permission.answer", at: "2026-12-10T09:05:00Z", id: "p-2", run: "r1", option: "once", resolutionClass: "supervisor" },
      { kind: "permission.resolved", at: "2026-12-10T09:10:00Z", id: "p-3", run: "r2", resolutionClass: "archived" },
      { kind: "permission.timeout", at: "2026-12-10T09:15:00Z", id: "p-4", run: "r2", resolutionClass: "waiting" },
      { kind: "permission.resolved", at: "2026-12-10T09:20:00Z", id: "p-5", run: "r2", resolutionClass: "paseo" },
      { kind: "permission.answer", at: "2026-12-10T09:25:00Z", id: "p-6", run: "r-unknown", option: "once", resolutionClass: "maintainer" },
    ],
  });

  const m = measureIntervention(snap, { horizonMs: 6 * HOUR });
  assert.equal(m.decisions.admittedIssues, 2);
  assert.deepEqual(m.decisions.decisionCards, { total: 8, person: 2, automatic: 1, dismissed: 1, open: 1, unknownActor: 2, unattributed: 1 });
  assert.deepEqual(m.decisions.permissionAsks, { total: 6, person: 1, automatic: 1, dismissed: 1, open: 1, unknownActor: 1, unattributed: 1 });
  assert.equal(m.decisions.personRequired.count, 2);
  assert.equal(m.decisions.personRequired.denominator, 2);
  assert.equal(m.decisions.personRequired.perAdmittedIssue, 1);
  assert.equal(m.decisions.personRequired.outsideAdmitted, 1);
});

test("groups: person-required entries and admitted issues by origin, size and domain, with unknown", () => {
  const person = (id, issue) => ({ id, kind: "ask", key: `ask:${id}`, target: `issue-${issue}`, ref: { issue, pr: null }, status: "answered", at: "2026-12-10T05:00:00Z", closedAt: null, answer: { option: "A", at: "2026-12-10T05:05:00Z", actor: "person" } });
  const snap = emptySnap({
    runs: [mkRun("r1", 10, "2026-12-10T01:00:00Z"), mkRun("r2", 20, "2026-12-10T02:00:00Z"), mkRun("r3", 30, "2026-12-10T03:00:00Z")],
    merged: [
      { pr: 1, issue: 10, at: "2026-12-10T06:00:00Z", origin: "generated", size: "M", domain: "Kit" },
      { pr: 2, issue: 20, at: "2026-12-10T06:00:00Z", origin: "human", size: "unknown", domain: "unknown" },
    ],
    decisions: [person("d-1", 10), person("d-2", 30)],
  });
  const m = measureIntervention(snap, { horizonMs: 6 * HOUR });
  const g = m.decisions.groups;
  assert.deepEqual(g.origin.coverage, { labeled: 2, unknown: 1 });
  assert.deepEqual(g.origin.values.generated, { admittedIssues: 1, person: 1, perAdmittedIssue: 1 });
  assert.deepEqual(g.origin.values.human, { admittedIssues: 1, person: 0, perAdmittedIssue: 0 });
  assert.deepEqual(g.origin.values.unknown, { admittedIssues: 1, person: 1, perAdmittedIssue: 1 });
  assert.deepEqual(g.size.coverage, { labeled: 1, unknown: 2 });
  assert.equal(g.domain.values.Kit.admittedIssues, 1);
  for (const dim of ["origin", "size", "domain"]) {
    const vs = Object.values(g[dim].values);
    assert.equal(vs.reduce((a, v) => a + v.admittedIssues, 0), m.decisions.admittedIssues);
    assert.equal(vs.reduce((a, v) => a + v.person, 0), m.decisions.personRequired.count);
  }
});

test("dedupe: duplicate event lines, supersede chains with distinct keys, reopened and reused-key cards", () => {
  const dupPerm = { kind: "permission.answer", at: "2026-12-10T09:00:00Z", id: "p-1", run: "r1", option: "once", resolutionClass: "maintainer" };
  const snap = emptySnap({
    runs: [mkRun("r1", 10, "2026-12-10T01:00:00Z")],
    decisions: [
      // Superseded chain with DIFFERENT keys on same kind and target (real engine behavior) -> counted once as person, dismissed 0
      { id: "d-1", kind: "stalled", key: "stall:10@t1", target: "issue-10", ref: { issue: 10, pr: null }, status: "superseded", supersededBy: "d-2", at: "2026-12-10T02:00:00Z", closedAt: "2026-12-10T02:10:00Z", answer: null },
      { id: "d-2", kind: "stalled", key: "stall:10@t2", target: "issue-10", ref: { issue: 10, pr: null }, status: "answered", supersededBy: null, at: "2026-12-10T02:10:00Z", closedAt: null, answer: { option: "retry", at: "2026-12-10T02:20:00Z", actor: "person" } },
      // Reopened decision (record is open after reopen event) -> counted once as open
      { id: "d-3", kind: "ask", key: "ask:10", target: "issue-10", ref: { issue: 10, pr: null }, status: "open", supersededBy: null, at: "2026-12-10T03:00:00Z", closedAt: null, answer: null },
      // Two cards reusing key "blocked:10": first answered by person, later one open at cutoff -> counted once as person
      { id: "d-4", kind: "ask", key: "blocked:10", target: "issue-10", ref: { issue: 10, pr: null }, status: "applied", supersededBy: null, at: "2026-12-10T04:00:00Z", closedAt: null, answer: { option: "resume", at: "2026-12-10T04:05:00Z", actor: "person" } },
      { id: "d-5", kind: "ask", key: "blocked:10", target: "issue-10", ref: { issue: 10, pr: null }, status: "open", supersededBy: null, at: "2026-12-10T05:00:00Z", closedAt: null, answer: null },
    ],
    events: [
      { kind: "decision", at: "2026-12-10T02:10:00Z", id: "d-2", key: "stall:10@t2", target: "issue-10", supersedes: ["d-1"] },
      { kind: "decision", at: "2026-12-10T03:00:00Z", id: "d-3", key: "ask:10", target: "issue-10" },
      { kind: "decision.answer", at: "2026-12-10T03:05:00Z", id: "d-3", option: "A" },
      { kind: "decision.reopened", at: "2026-12-10T03:10:00Z", id: "d-3", option: "A", reasonClass: "supervisor" },
      dupPerm,
      dupPerm,
    ],
  });

  const m = measureIntervention(snap, { horizonMs: 6 * HOUR });
  assert.deepEqual(m.decisions.decisionCards, { total: 3, person: 2, automatic: 0, dismissed: 0, open: 1, unknownActor: 0, unattributed: 0 });
  assert.deepEqual(m.decisions.permissionAsks, { total: 1, person: 1, automatic: 0, dismissed: 0, open: 0, unknownActor: 0, unattributed: 0 });
});

test("recovery: retry, reopened stall as recurrence, missing outcome as unknown, immature at cutoff, median/p90", () => {
  const horizonMs = 6 * HOUR;
  const snap = emptySnap({
    runs: [
      // Failed run r1 retried and followed by successful r2 in 1h -> recovered (3600_000 ms)
      mkRun("r1", 10, "2026-12-10T01:00:00Z", { state: "failed", ended: "2026-12-10T02:00:00Z", status: "failed" }),
      mkRun("r2", 10, "2026-12-10T02:10:00Z", { state: "done", ended: "2026-12-10T03:00:00Z", status: "awaiting-approval" }),
      // Failed run r3 retried, later run r4 still running with no end -> missing outcome (unknown)
      mkRun("r3", 20, "2026-12-10T04:00:00Z", { state: "cancelled", ended: "2026-12-10T04:30:00Z", status: null }),
      mkRun("r4", 20, "2026-12-10T04:40:00Z", { state: "running", times: { admitted: "2026-12-10T04:40:00Z", ended: null, updated: "2026-12-10T04:45:00Z" }, result: { status: null, findings: null } }),
    ],
    events: [
      // Duplicate stall event lines + stall clears in 2h (auto lift) + reopens 1h later (recurrence!) and does not clear (unrecovered)
      { kind: "stall", at: "2026-12-11T00:00:00Z", key: "implementer:10", issue: 10, reasonClass: "no-report" },
      { kind: "stall", at: "2026-12-11T00:00:00Z", key: "implementer:10", issue: 10, reasonClass: "no-report" },
      { kind: "stall.resolved", at: "2026-12-11T02:00:00Z", issue: 10, reasonClass: "auto" },
      { kind: "stall", at: "2026-12-11T03:00:00Z", key: "implementer:10", issue: 10, reasonClass: "no-report" },
      // Retries for r1 and r3, plus a retry for a missing run record (unknown)
      { kind: "run.retry", at: "2026-12-10T02:05:00Z", run: "r1" },
      { kind: "run.retry", at: "2026-12-10T04:35:00Z", run: "r3" },
      { kind: "run.retry", at: "2026-12-10T05:00:00Z", run: "r-missing" },
      // Immature stall starting inside [until - horizon, until) -> must be immature, never unrecovered
      { kind: "stall", at: "2026-12-13T21:00:00Z", key: "implementer:30", issue: 30, reasonClass: "timeout" },
    ],
  });

  const m = measureIntervention(snap, { horizonMs });
  // Failures: 3 stalls (2 on issue 10 + 1 immature on issue 30) + 3 run failures (r1, r3, r-missing) = 6
  assert.equal(m.recovery.failures, 6);
  assert.equal(m.recovery.mature, 5);
  assert.equal(m.recovery.immature, 1);
  assert.equal(m.recovery.unknown, 2); // r3 (pending outcome) + r-missing (no run record)
  assert.equal(m.recovery.closedWithoutRecovery, 0);
  // Automatic attempts: 1 automatic stall lift; manual attempts: 3 manual run.retry events
  assert.deepEqual(m.recovery.attempts, { count: 1, denominator: 6, rate: 1 / 6 });
  assert.deepEqual(m.recovery.manualAttempts, { count: 3, denominator: 6, rate: 3 / 6 });
  // Known mature outcomes: 2 recovered (r1 in 1h, first stall in 2h) + 1 unrecovered (second stall) = 3
  assert.deepEqual(m.recovery.recovered, { count: 2, denominator: 3, rate: 2 / 3 });
  assert.deepEqual(m.recovery.unrecovered, { count: 1, denominator: 3, rate: 1 / 3 });
  // Durations: [1h, 2h] -> median 1.5h, p90 2h
  assert.deepEqual(m.recovery.durationMs, { count: 2, median: 1.5 * HOUR, p90: 2 * HOUR });
  // Recurrence: first stall reopened 1h after recovery (within 6h horizon) -> 1 of 2 recurrence-mature recovered
  assert.deepEqual(m.recovery.repeatedFailures, { count: 1, denominator: 2, rate: 0.5, immature: 0 });
});

test("recovery: automatic engine retries, closed-without-recovery stalls, manual stall retry, and recurrence maturity", () => {
  const horizonMs = 6 * HOUR;
  const snap = emptySnap({
    runs: [
      // Automatic engine retry (no run.retry event): attempt 1 fails, attempt 2 succeeds in 1h
      mkRun("a1", 40, "2026-12-10T01:00:00Z", { role: "verifier", attempt: 1, state: "no_report", ended: "2026-12-10T01:30:00Z", status: "no_report" }),
      mkRun("a2", 40, "2026-12-10T01:40:00Z", { role: "verifier", attempt: 2, state: "done", ended: "2026-12-10T02:30:00Z", status: "pass" }),
    ],
    events: [
      // Stall cleared as "closed" (given up / work closed) -> closedWithoutRecovery, not recovered or automatic attempt
      { kind: "stall", at: "2026-12-10T03:00:00Z", key: "implementer:41", issue: 41, reasonClass: "timeout" },
      { kind: "stall.cleared", at: "2026-12-10T04:00:00Z", key: "implementer:41", reasonClass: "closed" },
      // Stall cleared by manual retry -> recovered, manualAttempts (not automatic attempts)
      { kind: "stall", at: "2026-12-10T05:00:00Z", key: "implementer:42", issue: 42, reasonClass: "timeout" },
      { kind: "stall.cleared", at: "2026-12-10T06:00:00Z", key: "implementer:42", reasonClass: "manual-retry" },
      // Mature stall starting 7h before cutoff that recovers 2h before cutoff -> recovered, but immature for recurrence
      { kind: "stall", at: "2026-12-13T17:00:00Z", key: "implementer:43", issue: 43, reasonClass: "timeout" },
      { kind: "stall.resolved", at: "2026-12-13T22:00:00Z", issue: 43, reasonClass: "auto" },
    ],
  });

  const m = measureIntervention(snap, { horizonMs });
  assert.equal(m.recovery.failures, 4);
  assert.equal(m.recovery.mature, 4);
  assert.equal(m.recovery.closedWithoutRecovery, 1);
  // Automatic attempts: a1 (attempt 1 -> 2) + stall 43 (stall.resolved) = 2
  assert.deepEqual(m.recovery.attempts, { count: 2, denominator: 4, rate: 0.5 });
  // Manual attempts: stall 42 (manual-retry) = 1
  assert.deepEqual(m.recovery.manualAttempts, { count: 1, denominator: 4, rate: 0.25 });
  // Recovered: a1, stall 42, stall 43 (closed stall 41 excluded from recovered/unrecovered)
  assert.deepEqual(m.recovery.recovered, { count: 3, denominator: 3, rate: 1 });
  assert.deepEqual(m.recovery.unrecovered, { count: 0, denominator: 3, rate: 0 });
  // Recurrence: a1 and stall 42 have full 6h post-recovery window; stall 43 recovered 2h before cutoff -> immature: 1
  assert.deepEqual(m.recovery.repeatedFailures, { count: 0, denominator: 2, rate: 0, immature: 1 });
});

test("recovery: follow-up run attributed only via ref.pr still counts as recovered", () => {
  const snap = emptySnap({
    merged: [{ pr: 505, issue: 50, sha: "abcdef1", base: "main", at: "2026-12-10T10:00:00Z", files: [], origin: "unknown", domain: "unknown", size: "unknown" }],
    runs: [
      mkRun("v1", null, "2026-12-10T01:00:00Z", { role: "verifier", pr: 505, state: "failed", ended: "2026-12-10T02:00:00Z", status: "failed" }),
      mkRun("v2", null, "2026-12-10T02:10:00Z", { role: "verifier", pr: 505, state: "done", ended: "2026-12-10T02:30:00Z", status: "pass" }),
    ],
    events: [{ kind: "run.retry", at: "2026-12-10T02:05:00Z", run: "v1" }],
  });
  const m = measureIntervention(snap, { horizonMs: 6 * HOUR });
  assert.deepEqual(m.recovery.recovered, { count: 1, denominator: 1, rate: 1 });
  assert.equal(m.recovery.durationMs.median, 0.5 * HOUR);
});

test("collector runs under runCollectors with shared budget, writes only to store, and imports no engine code", async () => {
  const dir = tmp();
  const stateDir = path.join(dir, "state");
  const storeDir = path.join(dir, "store");
  const scratchRoot = path.join(dir, "scratch");

  write(stateDir, "runs/2026-12-10/r1.json", JSON.stringify(mkRun("r1", 10, "2026-12-10T01:00:00Z")));
  write(stateDir, "decisions/d-1.json", JSON.stringify({
    id: "d-1", kind: "ask", key: "ask:1", target: "issue-10", ref: { issue: 10, pr: null }, status: "answered",
    at: "2026-12-10T02:00:00Z", answer: { option: "A", by: "alice", at: "2026-12-10T02:10:00Z" },
  }));
  write(stateDir, "events/2026-12-10.jsonl", `${JSON.stringify({ at: "2026-12-10T03:00:00Z", kind: "stall", key: "implementer:10", issue: 10, reason: "timeout" })}\n`);

  const budget = createBudget({ maxRecords: 100 });
  const snapshot = readSnapshot(stateDir, { since: SINCE, until: UNTIL, budget });
  const res = await runCollectors({
    snapshot,
    collectors: [interventionCollector({ snapshot, horizonMs: 6 * HOUR })],
    budget,
    storeDir,
    scratchRoot,
  });

  assert.equal(res.complete, true);
  assert.deepEqual(res.files, ["report.json"]);
  assert.equal(res.collectors[0].id, DETECTOR_ID);
  assert.equal(res.collectors[0].status, "ok");
  assert.ok(res.collectors[0].coverage.records >= 3);

  const report = JSON.parse(fs.readFileSync(path.join(storeDir, "report.json"), "utf8"));
  assert.equal(report.collectors[0].result.decisions.personRequired.count, 1);
  assert.equal(report.collectors[0].result.recovery.unrecovered.count, 1);

  // Tight shared budget triggers partial / incomplete cleanly.
  const tight = createBudget({ maxRecords: 4 });
  const snap2 = readSnapshot(stateDir, { since: SINCE, until: UNTIL, budget: tight });
  const res2 = await runCollectors({
    snapshot: snap2,
    collectors: [interventionCollector({ snapshot: snap2, horizonMs: 6 * HOUR })],
    budget: tight,
    storeDir: path.join(dir, "store2"),
    scratchRoot: path.join(dir, "scratch2"),
  });
  assert.equal(res2.complete, false);
  assert.equal(res2.collectors[0].status, "partial");

  // Module imports no engine code and makes no network call.
  const src = fs.readFileSync(new URL("../scripts/eva/intervention.mjs", import.meta.url), "utf8");
  const codeOnly = src.replace(/\/\/.*$/gm, "");
  assert.ok(!/workflow\/lib\/engine|node:(net|http|https)|\bfetch\s*\(/.test(codeOnly));
});

test("exposes additive per-episode recovery details and per-entry decision outcomes", () => {
  const snap = emptySnap({
    runs: [
      mkRun("r1", 10, "2026-12-10T01:00:00Z", { state: "failed", ended: "2026-12-10T01:05:00Z", status: "failed" }),
      mkRun("r2", 10, "2026-12-10T01:20:00Z", { attempt: 2, state: "done", ended: "2026-12-10T01:30:00Z", status: "awaiting-approval" }),
      mkRun("r3", 10, "2026-12-10T02:00:00Z", { attempt: 3, state: "failed", ended: "2026-12-10T02:05:00Z", status: "failed" }),
    ],
    decisions: [
      { id: "d-1", kind: "ask", key: "ask:1", target: "issue-10", ref: { issue: 10, pr: null }, status: "answered", at: "2026-12-10T02:00:00Z", closedAt: null, answer: { option: "A", at: "2026-12-10T02:10:00Z", actor: "person" } },
    ],
    events: [
      { kind: "stall", at: "2026-12-10T03:00:00Z", key: "implementer:10", issue: 10 },
      { kind: "stall.resolved", at: "2026-12-10T03:30:00Z", key: "implementer:10", issue: 10 },
    ],
  });
  const m = measureIntervention(snap, { horizonMs: 6 * HOUR });
  assert.equal(m.recovery.episodes.length, 3);
  assert.deepEqual(m.recovery.episodes[0], {
    kind: "run.failure",
    issue: 10,
    failureClass: "run:implementer",
    outcome: "recovered",
    startAt: "2026-12-10T01:05:00.000Z",
    endedAt: "2026-12-10T01:30:00.000Z",
    recoveredAt: "2026-12-10T01:30:00.000Z",
    run: "r1",
    repeated: true,
  });
  assert.equal(m.recovery.episodes[2].kind, "stall");
  assert.equal(m.recovery.episodes[2].run, null);
  assert.equal(m.recovery.episodes[2].endedAt, "2026-12-10T03:30:00.000Z");
  assert.equal(m.recovery.episodes[2].failureClass, "stall:implementer:10");
  assert.deepEqual(m.decisions.admittedIssueIds, [10]);
  assert.deepEqual(m.decisions.entries, [
    { kind: "decision", id: "d-1", issue: 10, outcome: "person", at: "2026-12-10T02:00:00.000Z", run: null },
  ]);
});
