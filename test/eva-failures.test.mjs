import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  COLLECTOR_ID,
  FAILURES_KIND,
  FAILURES_VERSION,
  failuresCollector,
  MAX_EVIDENCE,
  rankFailures,
} from "../scripts/eva/failures.mjs";
import { parseRegressionEvidence } from "../scripts/eva/quality.mjs";
import { runCollectors } from "../scripts/eva/run.mjs";
import { ID } from "../scripts/eva/snapshot.mjs";

const SINCE = "2026-12-01T00:00:00.000Z";
const UNTIL = "2026-12-15T00:00:00.000Z";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const SHA1 = "a".repeat(40);
const SHA2 = "b".repeat(40);
const SHA3 = "c".repeat(40);

const at = (base, offsetMs) => new Date(Date.parse(base) + offsetMs).toISOString();

function mkSnap(overrides = {}) {
  return {
    v: 1,
    kind: "eva.snapshot",
    repo: "owner/repo",
    revision: "rev-0001",
    window: { since: SINCE, until: UNTIL },
    cutoff: UNTIL,
    coverage: {},
    runs: [],
    merged: [],
    events: [],
    decisions: [],
    ciEvents: [],
    implementerEvents: [],
    ...overrides,
  };
}

const mkRun = (id, issue, admitted, extra = {}) => ({
  run: id,
  role: "implementer",
  phase: "implement",
  attempt: 1,
  state: "recorded",
  ref: { issue, pr: extra.pr ?? null },
  profile: "claude",
  provider: "claude",
  model: "claude-x",
  times: {
    admitted,
    started: "started" in extra ? extra.started : admitted,
    ended: "ended" in extra ? extra.ended : admitted,
    reported: "reported" in extra ? extra.reported : ("ended" in extra ? extra.ended : admitted),
    updated: "ended" in extra ? extra.ended : admitted,
  },
  result: { status: "awaiting-approval", findings: null, head: null },
  ...extra,
});

const mkMerge = (issue, pr, when, sha = SHA1) => ({
  pr,
  issue,
  sha,
  base: "main",
  at: when,
  files: [],
  origin: "unknown",
  domain: "unknown",
  size: "unknown",
});

test("AC-1 & AC-3: two vs three distinct issues for recurring, retries and duplicate events count once", () => {
  const mkVerifierFailSnap = (issueNumbers) => {
    const runs = [];
    for (const n of issueNumbers) {
      runs.push(mkRun(`imp-${n}`, n, at(SINCE, n * HOUR), { pr: n * 10 }));
      // Two retries / repeated verifier fails on different heads + duplicate event on same issue.
      runs.push(
        mkRun(`ver-${n}-1`, n, at(SINCE, n * HOUR + 1000), {
          role: "verifier",
          phase: "verify",
          pr: n * 10,
          attempt: 1,
          state: "reported",
          result: { status: "fail", findings: null, head: SHA1 },
        }),
      );
      runs.push(
        mkRun(`ver-${n}-2`, n, at(SINCE, n * HOUR + 2000), {
          role: "verifier",
          phase: "verify",
          pr: n * 10,
          attempt: 2,
          state: "reported",
          result: { status: "fail", findings: null, head: SHA2 },
        }),
      );
      // Duplicate verifier fail on same head SHA2.
      runs.push(
        mkRun(`ver-${n}-3`, n, at(SINCE, n * HOUR + 3000), {
          role: "verifier",
          phase: "verify",
          pr: n * 10,
          attempt: 3,
          state: "reported",
          result: { status: "fail", findings: null, head: SHA2 },
        }),
      );
    }
    // Add one passing issue so exposed > affected.
    runs.push(mkRun("imp-99", 99, at(SINCE, 20 * HOUR), { pr: 990 }));
    runs.push(
      mkRun("ver-99", 99, at(SINCE, 20 * HOUR + 1000), {
        role: "verifier",
        phase: "verify",
        pr: 990,
        state: "reported",
        result: { status: "pass", findings: null, head: SHA3 },
      }),
    );
    return mkSnap({ runs });
  };

  const two = rankFailures(mkVerifierFailSnap([1, 2]));
  const c2 = two.candidates.find((c) => c.class === "verify-fail");
  assert.ok(c2);
  assert.equal(c2.affected, 2);
  assert.equal(c2.exposed, 3);
  assert.deepEqual(c2.rate, { count: 2, denominator: 3, rate: 0.667 });
  assert.equal(c2.recurring, false);
  // Evidence IDs are sorted and deduplicated.
  assert.deepEqual(c2.evidence, [...c2.evidence].sort());
  assert.ok(c2.evidence.includes("run:ver-1-1"));
  assert.ok(c2.evidence.includes("run:ver-1-2"));

  const three = rankFailures(mkVerifierFailSnap([1, 2, 3]));
  const c3 = three.candidates.find((c) => c.class === "verify-fail");
  assert.ok(c3);
  assert.equal(c3.affected, 3);
  assert.equal(c3.exposed, 4);
  assert.deepEqual(c3.rate, { count: 3, denominator: 4, rate: 0.75 });
  assert.equal(c3.recurring, true);
});

test("AC-2: ranking order (tier -> recurring -> affected -> rate -> class) and byte-identical stability", () => {
  const runs = [];
  const merged = [];
  const decisions = [];
  const ciEvents = [];

  // 3 issues with human-intervention (intervention tier, recurring = true).
  for (const n of [1, 2, 3]) {
    runs.push(mkRun(`imp-${n}`, n, at(SINCE, n * HOUR), { pr: n * 10 }));
    decisions.push({
      id: `d-${n}`,
      kind: "ask",
      key: `ask:${n}`,
      target: `issue-${n}`,
      ref: { issue: n, pr: null },
      status: "answered",
      at: at(SINCE, n * HOUR + 1000),
      closedAt: null,
      answer: { option: "A", at: at(SINCE, n * HOUR + 2000), actor: "person" },
    });
  }

  // 1 issue with verify-fail (quality tier, recurring = false) — must STILL rank above intervention tier!
  runs.push(
    mkRun("ver-1", 1, at(SINCE, 5 * HOUR), {
      role: "verifier",
      phase: "verify",
      pr: 10,
      state: "reported",
      result: { status: "fail", findings: null, head: SHA1 },
    }),
  );

  // 1 issue with review-findings (quality tier, recurring = false, same affected=1 & rate=1 -> ties broken by class ID ascending: review-findings < verify-fail).
  runs.push(
    mkRun("rev-1", 1, at(SINCE, 5 * HOUR + 500), {
      role: "reviewer",
      phase: "review",
      pr: 10,
      state: "reported",
      result: { status: "reviewed", findings: 2, head: SHA1 },
    }),
  );

  // 3 issues with ci-unresolved (delay tier, recurring = true) — must rank below intervention tier!
  for (const n of [1, 2, 3]) {
    ciEvents.push({ at: at(SINCE, 10 * HOUR + n * 1000), issue: n, pr: n * 10, head: SHA1, failures: `f${n}` });
    runs.push(mkRun(`ci-${n}`, n, at(SINCE, 10 * HOUR + n * 1000 + 500), { phase: "ci-fix", pr: n * 10 }));
  }

  // 1 merged rework issue (quality tier, recurring = false).
  merged.push(mkMerge(1, 10, at(SINCE, 2 * DAY)));

  const snap = mkSnap({ runs, merged, decisions, ciEvents });
  const a = rankFailures(snap, { horizonMs: 6 * HOUR });
  const b = rankFailures(snap, { horizonMs: 6 * HOUR });

  // Byte-identical across calls.
  assert.equal(JSON.stringify(a), JSON.stringify(b));

  const classes = a.candidates.map((c) => `${c.tier}:${c.class}`);
  const firstIntervention = classes.findIndex((x) => x.startsWith("intervention:"));
  const firstDelay = classes.findIndex((x) => x.startsWith("delay:"));
  assert.ok(firstIntervention > 0);
  assert.ok(firstDelay > firstIntervention);
  // Quality tier classes come before intervention, and within equal (recurring, affected, rate) are sorted by class ID ascending.
  assert.deepEqual(classes.slice(0, 3), ["quality:review-findings", "quality:rework", "quality:verify-fail"]);
});

test("AC-4: unknown causes counted in coverage and overlapping delay intervals marked and not summed twice", () => {
  const runs = [
    mkRun("imp-10", 10, at(SINCE, 1 * HOUR), { pr: 100 }),
    // Report-missing (unknown cause)
    mkRun("ver-miss", 10, at(SINCE, 2 * HOUR), {
      role: "verifier",
      phase: "verify",
      pr: 100,
      state: "no_report",
      result: { status: null, findings: null, head: null },
    }),
    // Verifier fail with no head (unknown cause)
    mkRun("ver-nohead", 10, at(SINCE, 2 * HOUR + 1000), {
      role: "verifier",
      phase: "verify",
      pr: 100,
      state: "reported",
      result: { status: "fail", findings: null, head: null },
    }),
    // Failed run followed by non-terminal run -> intervention episode with outcome "unknown" (unknown cause)
    mkRun("imp-fail", 10, at(SINCE, 3 * HOUR), {
      state: "failed",
      ended: at(SINCE, 3 * HOUR),
      result: { status: "failed", findings: null, head: null },
    }),
    mkRun("imp-hang", 10, at(SINCE, 4 * HOUR), {
      attempt: 2,
      state: "running",
      ended: null,
      reported: null,
      result: { status: null, findings: null, head: null },
    }),
    // CI-fix run during an overlapping stall
    mkRun("ci-10", 10, at(SINCE, 11 * HOUR), { phase: "ci-fix", pr: 100 }),
  ];

  // Stall on issue 10 from +10h to +16h (6 hours).
  const events = [
    { kind: "stall", at: at(SINCE, 10 * HOUR), key: "implementer:10", issue: 10 },
    { kind: "stall.resolved", at: at(SINCE, 16 * HOUR), key: "implementer:10", issue: 10 },
  ];

  // CI failure on issue 10 from +11h to +18h (7 hours), resolved by merge at +18h.
  // Wait: make it unresolved? Or ci-repeated (2 attempts) so it's in delay tier and has a bounded end at +18h!
  // Let's make 2 CI events (at +11h and +14h) resolved at +18h -> ci-repeated interval is [11h, 18h] (7h).
  // Overlap with stall [10h, 16h] is [11h, 16h] = 5h!
  // Merged union is [10h, 18h] = 8h (NOT 6h + 7h = 13h!).
  const ciEvents = [
    { at: at(SINCE, 11 * HOUR), issue: 10, pr: 100, head: SHA1, failures: "f1" },
    { at: at(SINCE, 14 * HOUR), issue: 10, pr: 100, head: SHA2, failures: "f2" },
  ];
  runs.push(mkRun("ci-10-2", 10, at(SINCE, 14 * HOUR + 1000), { phase: "ci-fix", pr: 100 }));
  const merged = [mkMerge(10, 100, at(SINCE, 18 * HOUR), SHA3)];

  const res = rankFailures(mkSnap({ runs, events, ciEvents, merged }), { horizonMs: 6 * HOUR });

  const reportMissing = res.candidates.find((c) => c.class === "report-missing");
  const verifyFail = res.candidates.find((c) => c.class === "verify-fail");
  const unknownOutcome = res.candidates.find((c) => c.class === "unknown-failure-outcome");
  assert.equal(reportMissing?.cause, "unknown");
  assert.equal(verifyFail?.cause, "unknown");
  assert.equal(unknownOutcome?.cause, "unknown");
  assert.equal(res.coverage.unknownCause, 3);

  const stall = res.candidates.find((c) => c.class === "stall-delay");
  const ciRep = res.candidates.find((c) => c.class === "ci-repeated");
  assert.ok(stall);
  assert.ok(ciRep);
  assert.deepEqual(stall.overlaps, [{ issue: 10, withClass: "ci-repeated", overlapMs: 5 * HOUR }]);
  assert.deepEqual(ciRep.overlaps, [{ issue: 10, withClass: "stall-delay", overlapMs: 5 * HOUR }]);
  assert.equal(res.delay.mergedMs, 8 * HOUR);
  assert.equal(res.delay.overlapMs, 5 * HOUR);
  assert.equal(res.delay.overlappingIssues, 1);
});

test("AC-5: missing or zero denominator gives rate null, never 0 or NaN", () => {
  // Decision card for issue 77 in window, but NO runs admitted in window -> admittedIssues = 0!
  const snap = mkSnap({
    decisions: [
      {
        id: "d-77",
        kind: "ask",
        key: "ask:77",
        target: "issue-77",
        ref: { issue: 77, pr: null },
        status: "answered",
        at: at(SINCE, 2 * HOUR),
        closedAt: null,
        answer: { option: "A", at: at(SINCE, 3 * HOUR), actor: "person" },
      },
    ],
  });

  const res = rankFailures(snap, { horizonMs: 6 * HOUR });
  const cand = res.candidates.find((c) => c.class === "human-intervention");
  assert.ok(cand);
  assert.equal(cand.affected, 1);
  assert.equal(cand.exposed, 0);
  assert.deepEqual(cand.rate, { count: 1, denominator: 0, rate: null });
  assert.equal(Number.isNaN(cand.rate.rate), false);
});

test("AC-6: one incident with several signals (verifier fail, rework, run failure, CI red) counts that issue once", () => {
  const runs = [
    mkRun("imp-42", 42, at(SINCE, 1 * HOUR), { pr: 420 }),
    // Verifier fail
    mkRun("ver-42", 42, at(SINCE, 2 * HOUR), {
      role: "verifier",
      phase: "verify",
      pr: 420,
      state: "reported",
      result: { status: "fail", findings: null, head: SHA1 },
    }),
    // Unrecovered run failure (implementer revise failed)
    mkRun("rev-42", 42, at(SINCE, 3 * HOUR), {
      phase: "revise",
      pr: 420,
      state: "failed",
      ended: at(SINCE, 3 * HOUR),
      result: { status: "failed", findings: null, head: null },
    }),
    // CI-fix run
    mkRun("ci-42", 42, at(SINCE, 4 * HOUR), { phase: "ci-fix", pr: 420 }),
    // Second CI-fix run (same issue, different head -> repeated chain)
    mkRun("ci-42-2", 42, at(SINCE, 5 * HOUR), { phase: "ci-fix", pr: 420 }),
  ];
  const ciEvents = [
    { at: at(SINCE, 4 * HOUR - 1000), issue: 42, pr: 420, head: SHA1, failures: "f1" },
    { at: at(SINCE, 5 * HOUR - 1000), issue: 42, pr: 420, head: SHA2, failures: "f2" },
  ];
  // Merged at +6h -> rework (because of verifier fail + revise)
  const merged = [mkMerge(42, 420, at(SINCE, 6 * HOUR), SHA3)];

  const res = rankFailures(mkSnap({ runs, ciEvents, merged }), { horizonMs: 6 * HOUR });
  assert.equal(res.affectedIssues, 1);
  for (const c of res.candidates) {
    assert.equal(c.affected, 1, `class ${c.class} should count issue 42 once`);
  }
  const names = new Set(res.candidates.map((c) => c.class));
  assert.ok(names.has("verify-fail"));
  assert.ok(names.has("rework"));
  assert.ok(names.has("unrecovered-failure"));
  assert.ok(names.has("ci-repeated"));
});

test("AC-7: confirmed regression from quality evidence enters quality tier", () => {
  const mergeAt = at(UNTIL, -10 * DAY);
  const runs = [mkRun("imp-1", 1, at(SINCE, 1 * HOUR), { pr: 11 })];
  const merged = [mkMerge(1, 11, mergeAt, SHA1)];
  const ev = parseRegressionEvidence(
    JSON.stringify({ v: 1, kind: "eva.regression", pr: 11, evidence: "REG-11", at: at(mergeAt, 2 * DAY), coveredUntil: UNTIL }),
  );
  const res = rankFailures(mkSnap({ runs, merged }), { evidence: ev });
  const reg = res.candidates.find((c) => c.class === "regression");
  assert.ok(reg);
  assert.equal(reg.tier, "quality");
  assert.equal(reg.affected, 1);
  assert.equal(reg.exposed, 1);
  assert.equal(reg.rate.rate, 1);
});

test("AC-8: watchSignals lists every fact kind of workflow/spec/supervisor.md section 3", () => {
  const res = rankFailures(mkSnap());
  const byKind = new Map(res.watchSignals.map((w) => [w.kind, w]));
  const availableKinds = ["stall", "ci-red", "no-report", "decision", "permission", "merged"];
  const unavailableKinds = ["slow-turn", "quota-wait", "idle", "design-wait", "conflict", "upgraded"];

  assert.equal(res.watchSignals.length, availableKinds.length + unavailableKinds.length);
  for (const k of availableKinds) {
    const w = byKind.get(k);
    assert.ok(w, `missing available watchSignal ${k}`);
    assert.equal(w.available, true);
    assert.equal(typeof w.source, "string");
    assert.ok(ID.test(w.source));
    assert.equal(typeof w.count, "number");
  }
  for (const k of unavailableKinds) {
    const w = byKind.get(k);
    assert.ok(w, `missing unavailable watchSignal ${k}`);
    assert.equal(w.available, false);
    assert.equal(typeof w.reason, "string");
    assert.ok(ID.test(w.reason));
  }
});

test("AC-9: failuresCollector charges ctx.take(), marks partial under maxRecords, and has no free text, paths, engine import or network call", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eva-failures-"));
  try {
    const runs = [
      mkRun("imp-1", 1, at(SINCE, 1 * HOUR), { pr: 10 }),
      mkRun("ver-1", 1, at(SINCE, 2 * HOUR), {
        role: "verifier",
        phase: "verify",
        pr: 10,
        state: "reported",
        result: { status: "fail", findings: null, head: SHA1 },
      }),
      mkRun("imp-2", 2, at(SINCE, 3 * HOUR), { pr: 20 }),
    ];
    const snap = mkSnap({ runs });

    const storeOk = path.join(dir, "store-ok");
    const ok = await runCollectors({
      snapshot: snap,
      collectors: [failuresCollector({ snapshot: snap })],
      storeDir: storeOk,
      scratchRoot: path.join(dir, "scratch-ok"),
    });
    assert.equal(ok.complete, true);
    assert.deepEqual(ok.files, ["report.json"]);
    assert.equal(ok.collectors[0].id, COLLECTOR_ID);
    assert.equal(ok.collectors[0].version, FAILURES_VERSION);
    assert.equal(ok.collectors[0].status, "ok");
    assert.equal(ok.collectors[0].coverage.records, 3);

    const report = JSON.parse(fs.readFileSync(path.join(storeOk, "report.json"), "utf8"));
    const out = report.collectors[0].result;
    assert.equal(out.kind, FAILURES_KIND);
    assert.equal(out.v, FAILURES_VERSION);
    assert.ok(out.candidates[0].evidence.length <= MAX_EVIDENCE);

    // Every string in candidates' evidence and watchSignals is a strict ID (no spaces, no paths).
    for (const c of out.candidates) {
      for (const e of c.evidence) assert.ok(ID.test(e), `bad evidence id: ${e}`);
    }

    // Budget limit maxRecords = 2 -> partial + incomplete.json.
    const storeCut = path.join(dir, "store-cut");
    const cut = await runCollectors({
      snapshot: snap,
      collectors: [failuresCollector({ snapshot: snap })],
      limits: { maxRecords: 2 },
      storeDir: storeCut,
      scratchRoot: path.join(dir, "scratch-cut"),
    });
    assert.equal(cut.complete, false);
    assert.deepEqual(cut.files, ["incomplete.json"]);
    assert.equal(cut.collectors[0].status, "partial");

    // Static hygiene: no engine import and no network call.
    const src = fs.readFileSync(new URL("../scripts/eva/failures.mjs", import.meta.url), "utf8");
    const codeOnly = src.replace(/\/\/.*$/gm, "");
    assert.ok(!/workflow\/lib\/engine|node:(net|http|https)|\bfetch\s*\(/.test(codeOnly));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("review finding 1: one unresolved CI chain with attempts=2 and reruns=1 does not self-overlap", () => {
  const start = at(SINCE, 10 * HOUR);
  const runs = [
    mkRun("imp-10", 10, at(SINCE, 1 * HOUR), { pr: 100 }),
    mkRun("ci-10-1", 10, at(SINCE, 10 * HOUR + 1000), { phase: "ci-fix", pr: 100 }),
    mkRun("ci-10-2", 10, at(SINCE, 12 * HOUR + 1000), { phase: "ci-fix", pr: 100 }),
  ];
  const ciEvents = [
    { at: start, issue: 10, pr: 100, head: SHA1, failures: "f1" },
    { at: at(SINCE, 12 * HOUR), issue: 10, pr: 100, head: SHA1, failures: "f2" },
  ];
  const res = rankFailures(mkSnap({ runs, ciEvents }), { horizonMs: 6 * HOUR });
  const unres = res.candidates.find((c) => c.class === "ci-unresolved");
  const rep = res.candidates.find((c) => c.class === "ci-repeated");
  const rerun = res.candidates.find((c) => c.class === "ci-rerun");
  assert.ok(unres && rep && rerun);
  assert.deepEqual(unres.overlaps, []);
  assert.deepEqual(rep.overlaps, []);
  assert.deepEqual(rerun.overlaps, []);
  assert.equal(res.delay.overlappingIssues, 0);
  assert.equal(res.delay.overlapMs, 0);
  assert.equal(res.delay.mergedMs, Date.parse(UNTIL) - Date.parse(start));
});

test("review finding 2: earlier-admitted issues with person decisions never produce rate > 1", () => {
  const runs = [mkRun("imp-10", 10, at(SINCE, 1 * HOUR), { pr: 100 })];
  const decisions = [
    { id: "d-1", kind: "ask", key: "ask:1", target: "issue-1", ref: { issue: 1, pr: null }, status: "answered", at: at(SINCE, 2 * HOUR), closedAt: null, answer: { option: "A", at: at(SINCE, 3 * HOUR), actor: "person" } },
    { id: "d-2", kind: "ask", key: "ask:2", target: "issue-2", ref: { issue: 2, pr: null }, status: "answered", at: at(SINCE, 4 * HOUR), closedAt: null, answer: { option: "A", at: at(SINCE, 5 * HOUR), actor: "person" } },
  ];
  const res = rankFailures(mkSnap({ runs, decisions }), { horizonMs: 6 * HOUR });
  const hi = res.candidates.find((c) => c.class === "human-intervention");
  assert.ok(hi);
  assert.equal(hi.affected, 2);
  assert.equal(hi.exposed, 3);
  assert.deepEqual(hi.rate, { count: 2, denominator: 3, rate: 0.667 });
});

test("review finding 3: stall cleared with non-recovery reason ends at endedAt, not cutoff", () => {
  const runs = [
    mkRun("imp-10", 10, at(SINCE, 1 * HOUR), { pr: 100 }),
    mkRun("ci-10", 10, at(SINCE, 10 * HOUR + 1000), { phase: "ci-fix", pr: 100 }),
  ];
  const events = [
    { kind: "stall", at: at(SINCE, 2 * HOUR), key: "implementer:10", issue: 10 },
    { kind: "stall.cleared", at: at(SINCE, 3 * HOUR), key: "implementer:10", issue: 10, reasonClass: "closed" },
  ];
  const ciEvents = [{ at: at(SINCE, 10 * HOUR), issue: 10, pr: 100, head: SHA1, failures: "f1" }];
  const res = rankFailures(mkSnap({ runs, events, ciEvents }), { horizonMs: 6 * HOUR });
  const stall = res.candidates.find((c) => c.class === "stall-delay");
  const ci = res.candidates.find((c) => c.class === "ci-unresolved");
  assert.ok(stall && ci);
  assert.deepEqual(stall.overlaps, []);
  assert.deepEqual(ci.overlaps, []);
  assert.equal(res.delay.overlappingIssues, 0);
  assert.equal(res.delay.overlapMs, 0);
  assert.equal(res.delay.mergedMs, 1 * HOUR + (Date.parse(UNTIL) - Date.parse(at(SINCE, 10 * HOUR))));
});

test("review finding 4: watchSignals dedupes permission requests and ci-red events", () => {
  const runs = [mkRun("imp-10", 10, at(SINCE, 1 * HOUR), { pr: 100 })];
  const events = [
    { kind: "permission", at: at(SINCE, 2 * HOUR), id: "p-1", run: "imp-10" },
    { kind: "permission.answer", at: at(SINCE, 2 * HOUR + 1000), id: "p-1", run: "imp-10", resolutionClass: "maintainer" },
    { kind: "permission.answer", at: at(SINCE, 2 * HOUR + 1000), id: "p-1", run: "imp-10", resolutionClass: "maintainer" },
  ];
  const ciEvents = [
    { at: at(SINCE, 3 * HOUR), issue: 10, pr: 100, head: SHA1, failures: "f1" },
    { at: at(SINCE, 3 * HOUR + 500), issue: 10, pr: 100, head: SHA1, failures: "f1" },
  ];
  const res = rankFailures(mkSnap({ runs, events, ciEvents }));
  const byKind = new Map(res.watchSignals.map((w) => [w.kind, w]));
  assert.equal(byKind.get("permission").count, 1);
  assert.equal(byKind.get("ci-red").count, 1);
});

test("review finding 5: verifier fail with no head merges into verify-fail so 3 issues are recurring with cause unknown", () => {
  const runs = [
    mkRun("ver-1", 1, at(SINCE, 1 * HOUR), { role: "verifier", phase: "verify", pr: 10, state: "reported", result: { status: "fail", findings: null, head: SHA1 } }),
    mkRun("ver-2", 2, at(SINCE, 2 * HOUR), { role: "verifier", phase: "verify", pr: 20, state: "reported", result: { status: "fail", findings: null, head: SHA2 } }),
    mkRun("ver-3", 3, at(SINCE, 3 * HOUR), { role: "verifier", phase: "verify", pr: 30, state: "reported", result: { status: "fail", findings: null, head: null } }),
  ];
  const res = rankFailures(mkSnap({ runs }));
  const vf = res.candidates.find((c) => c.class === "verify-fail");
  assert.ok(vf);
  assert.equal(vf.affected, 3);
  assert.equal(vf.recurring, true);
  assert.equal(vf.cause, "unknown");
  assert.equal(res.candidates.some((c) => c.class === "verify-fail-no-head"), false);
});

test("sub-causes: three revise-only reworks qualify, two do not, and the issues are listed", () => {
  const mk = (issues) => {
    const runs = [];
    const merged = [];
    for (const n of issues) {
      runs.push(mkRun(`imp-${n}`, n, at(SINCE, n * HOUR), { pr: n * 10 }));
      runs.push(mkRun(`rev-${n}`, n, at(SINCE, n * HOUR + 1000), { phase: "revise", attempt: 2, pr: n * 10 }));
      merged.push(mkMerge(n, n * 10, at(SINCE, n * HOUR + 5000)));
    }
    return rankFailures(mkSnap({ runs, merged }));
  };
  const three = mk([1, 2, 3]).candidates.find((c) => c.class === "rework");
  assert.deepEqual(three.issues, [1, 2, 3]);
  assert.deepEqual(three.subCauses.map(({ id, issues }) => ({ id, issues })), [{ id: "revise-without-verify-fail", issues: [1, 2, 3] }]);
  const two = mk([1, 2]).candidates.find((c) => c.class === "rework");
  assert.deepEqual(two.subCauses, []);
});

test("rework rule counts verifier fails on the earliest merged PR only", () => {
  const runs = [];
  const merged = [];
  for (const n of [1, 2, 3]) {
    runs.push(mkRun(`imp-${n}`, n, at(SINCE, n * HOUR), { pr: n * 10 }));
    runs.push(mkRun(`rev-${n}`, n, at(SINCE, n * HOUR + 1000), { phase: "revise", attempt: 2, pr: n * 10 }));
    // A verifier fail on another PR of the same issue does not make the first PR a verify-fail-first case.
    runs.push(mkRun(`ver-${n}`, n, at(SINCE, n * HOUR + 2000), { role: "verifier", phase: "verify", pr: n * 10 + 1, state: "reported", result: { status: "fail", findings: null, head: SHA1 } }));
    merged.push(mkMerge(n, n * 10, at(SINCE, n * HOUR + 5000)));
  }
  const c = rankFailures(mkSnap({ runs, merged })).candidates.find((x) => x.class === "rework");
  assert.deepEqual(c.subCauses.map((s) => s.id), ["revise-without-verify-fail"]);
  assert.ok(c.subCauses[0].evidence.includes("issue-1"));
});
