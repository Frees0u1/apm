import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CI_RECOVERY_VERSION, ciRecoveryCollector, COLLECTOR_ID, traceCiRecovery } from "../scripts/eva/ci-recovery.mjs";
import { runCollectors } from "../scripts/eva/run.mjs";
import { readSnapshot } from "../scripts/eva/snapshot.mjs";
import { assertPublicText } from "../server/github-privacy.mjs";

const SINCE = "2026-12-10T00:00:00.000Z";
const UNTIL = "2026-12-12T00:00:00.000Z";

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "eva-ci-rec-"));
}

function makeSnap({ ciEvents = [], implementerEvents = [], runs = [], merged = [], revision = "rev0000000000001" } = {}) {
  return {
    v: 1,
    kind: "eva.snapshot",
    repo: "owner/repo",
    revision,
    window: { since: SINCE, until: UNTIL },
    cutoff: UNTIL,
    runs,
    merged,
    ciEvents,
    implementerEvents,
  };
}

const ciEv = (issue, pr, at, head, failures) => ({ at, issue, pr, head, failures });
const otherEv = (issue, pr, at, event) => ({ at, issue, pr, event });
const runRec = (run, issue, pr, phase, admitted, { role = "implementer", state = "recorded", started = admitted, ended = null, status = "awaiting-approval" } = {}) => ({
  run,
  role,
  phase,
  attempt: 1,
  state,
  ref: { issue, pr },
  profile: "claude",
  provider: "claude",
  model: "claude-x",
  times: { admitted, started, ended, reported: ended, updated: ended ?? admitted },
  result: { status, findings: null },
});
const mergeRec = (issue, pr, at, sha) => ({ pr, issue, sha, base: "main", at, files: ["scripts/a.mjs"], origin: "unknown", domain: "unknown", size: "unknown" });

test("AC-2: classifies initial-failure, rerun, repair, subsequent-success and unresolved", () => {
  const snap = makeSnap({
    ciEvents: [
      // Issue 1: initial failure -> repair -> merge on new head (subsequent-success, elapsed 30m)
      ciEv(1, 101, "2026-12-10T10:00:00Z", "aaaaaaa1", "f000000000000001"),
      // Issue 2: initial failure -> repair -> rerun on same head (new failure set) -> repair -> merge on same head (subsequent-success, elapsed 60m)
      ciEv(2, 102, "2026-12-10T11:00:00Z", "bbbbbbb1", "f000000000000002"),
      ciEv(2, 102, "2026-12-10T11:20:00Z", "bbbbbbb1", "f000000000000003"),
      // Issue 3: initial failure -> repair -> no merge before cutoff (unresolved)
      ciEv(3, 103, "2026-12-11T09:00:00Z", "ccccccc1", "f000000000000004"),
    ],
    runs: [
      runRec("r1", 1, 101, "ci-fix", "2026-12-10T10:05:00Z", { ended: "2026-12-10T10:15:00Z" }),
      runRec("r2", 2, 102, "ci-fix", "2026-12-10T11:05:00Z", { ended: "2026-12-10T11:15:00Z" }),
      runRec("r3", 2, 102, "ci-fix", "2026-12-10T11:25:00Z", { ended: "2026-12-10T11:40:00Z" }),
      runRec("r4", 3, 103, "ci-fix", "2026-12-11T09:05:00Z", { ended: "2026-12-11T09:20:00Z" }),
    ],
    merged: [
      mergeRec(1, 101, "2026-12-10T10:30:00Z", "m1111111"),
      mergeRec(2, 102, "2026-12-10T12:00:00Z", "m2222222"),
    ],
  });

  const out = traceCiRecovery(snap);
  assert.equal(out.v, CI_RECOVERY_VERSION);
  assert.equal(out.kind, "eva.ci-recovery");
  assert.equal(out.summary.affectedIssues, 3);
  assert.equal(out.summary.affectedPrs, 3);
  assert.equal(out.summary.chains, 3);
  assert.deepEqual(out.summary.outcomes, { "subsequent-success": 2, unresolved: 1 });
  assert.deepEqual(out.summary.events, { "initial-failure": 3, rerun: 1 });
  assert.equal(out.summary.repairs, 4);
  assert.equal(out.summary.repeatedChains, 1);
  assert.deepEqual(out.summary.attempts, { total: 4, max: 2, median: 1 });
  assert.deepEqual(out.summary.elapsedMs, { count: 2, median: 45 * 60_000, p90: 60 * 60_000 });
  assert.equal(out.coverage.eventsRead, 4);
  assert.equal(out.coverage.matched, 4);
  assert.equal(out.coverage.ambiguous, 0);
  assert.equal(out.coverage.unknown, 0);

  const [c1, c2, c3] = out.chains;
  assert.equal(c1.issue, 1);
  assert.equal(c1.outcome, "subsequent-success");
  assert.deepEqual(
    c1.steps.map((s) => s.kind),
    ["initial-failure", "repair", "subsequent-success"],
  );
  assert.equal(c1.elapsedMs, 30 * 60_000);

  assert.equal(c2.issue, 2);
  assert.equal(c2.outcome, "subsequent-success");
  assert.equal(c2.attempts, 2);
  assert.equal(c2.reruns, 1);
  assert.deepEqual(
    c2.steps.map((s) => s.kind),
    ["initial-failure", "repair", "rerun", "repair", "subsequent-success"],
  );

  assert.equal(c3.issue, 3);
  assert.equal(c3.outcome, "unresolved");
  assert.equal(c3.resolvedAt, null);
  assert.equal(c3.elapsedMs, null);
  assert.deepEqual(
    c3.steps.map((s) => s.kind),
    ["initial-failure", "repair"],
  );
});

test("AC-3: marks ambiguous cases with reason IDs and does not attribute them to CI", () => {
  const snap = makeSnap({
    ciEvents: [
      // 1. Multiple events served by one turn (issue 10)
      ciEv(10, 210, "2026-12-10T01:00:00Z", "1010101", "a100000000000001"),
      ciEv(10, 210, "2026-12-10T01:05:00Z", "1010101", "a100000000000002"),
      // 2. Served by a turn of another phase (sync-main outranks ci-fix, issue 11)
      ciEv(11, 211, "2026-12-10T02:00:00Z", "1111111", "a110000000000001"),
      // 3. Stale head: PR moved on through revise turn with no ci-fix turn (issue 12)
      ciEv(12, 212, "2026-12-10T03:00:00Z", "1212121", "a120000000000001"),
      // 3b. Stale head: active review-fix turn overlapped the event and no ci-fix followed (issue 13)
      ciEv(13, 213, "2026-12-10T04:05:00Z", "1313131", "a130000000000001"),
      // 4a. Missing CI record: event without a run (issue 14)
      ciEv(14, 214, "2026-12-10T05:00:00Z", "1414141", "a140000000000001"),
      // 5. Overlapping repairs: two ci-fix runs overlap in time on issue 16
      ciEv(16, 216, "2026-12-10T07:00:00Z", "1616161", "a160000000000001"),
    ],
    runs: [
      runRec("r10", 10, 210, "ci-fix", "2026-12-10T01:10:00Z", { ended: "2026-12-10T01:20:00Z" }),
      runRec("r11", 11, 211, "sync-main", "2026-12-10T02:05:00Z", { ended: "2026-12-10T02:15:00Z" }),
      runRec("r12", 12, 212, "revise", "2026-12-10T03:05:00Z", { ended: "2026-12-10T03:15:00Z" }),
      runRec("r13", 13, 213, "review-fix", "2026-12-10T04:00:00Z", { ended: "2026-12-10T04:20:00Z" }),
      // 4b. Missing CI record: ci-fix run without an event (issue 15)
      runRec("r15", 15, 215, "ci-fix", "2026-12-10T06:00:00Z", { ended: "2026-12-10T06:10:00Z" }),
      // Overlapping ci-fix runs on issue 16
      runRec("r16a", 16, 216, "ci-fix", "2026-12-10T07:05:00Z", { ended: "2026-12-10T07:30:00Z" }),
      runRec("r16b", 16, 216, "ci-fix", "2026-12-10T07:10:00Z", { ended: "2026-12-10T07:25:00Z" }),
    ],
  });

  const out = traceCiRecovery(snap);
  assert.equal(out.summary.affectedIssues, 0);
  assert.equal(out.summary.affectedPrs, 0);
  assert.equal(out.summary.chains, 0);
  assert.equal(out.summary.repairs, 0);
  assert.deepEqual(out.summary.elapsedMs, { count: 0, median: null, p90: null });
  assert.equal(out.coverage.matched, 0);
  assert.deepEqual(out.coverage.ambiguousByReason, {
    "missing-ci-event": 1,
    "missing-ci-run": 1,
    "multiple-events-one-turn": 2,
    "other-phase-turn": 1,
    "overlapping-repair": 2,
    "stale-head": 2,
  });
  assert.equal(out.nonCiWork.revise, 1);
  assert.equal(out.nonCiWork.reviewFix, 1);
});

test("AC-4: revise, review-fix, reviewer and verifier turns are counted separately and never as CI rework", () => {
  const snap = makeSnap({
    runs: [
      runRec("i1", 20, 320, "implement", "2026-12-10T01:00:00Z", { ended: "2026-12-10T01:20:00Z" }),
      runRec("rev1", 20, 320, "review", "2026-12-10T01:25:00Z", { role: "reviewer", ended: "2026-12-10T01:30:00Z", status: "reviewed" }),
      runRec("rf1", 20, 320, "review-fix", "2026-12-10T01:35:00Z", { ended: "2026-12-10T01:45:00Z" }),
      runRec("v1", 20, 320, "verify", "2026-12-10T01:50:00Z", { role: "verifier", ended: "2026-12-10T01:55:00Z", status: "fail" }),
      runRec("rv1", 20, 320, "revise", "2026-12-10T02:00:00Z", { ended: "2026-12-10T02:10:00Z" }),
      runRec("v2", 20, 320, "verify", "2026-12-10T02:15:00Z", { role: "verifier", ended: "2026-12-10T02:20:00Z", status: "pass" }),
    ],
    merged: [mergeRec(20, 320, "2026-12-10T02:30:00Z", "2020202")],
  });

  const out = traceCiRecovery(snap);
  assert.equal(out.summary.affectedIssues, 0);
  assert.equal(out.summary.chains, 0);
  assert.equal(out.summary.attempts.median, null);
  assert.deepEqual(out.summary.elapsedMs, { count: 0, median: null, p90: null });
  assert.deepEqual(out.nonCiWork, { revise: 1, reviewFix: 1, reviewer: 1, verifier: 2 });
});

test("unknown or malformed ciEvents count in coverage.unknown, never as failures", () => {
  const snap = makeSnap({
    ciEvents: [
      { at: "2026-12-10T01:00:00Z", issue: 1, pr: 10, head: null, failures: null },
      { at: "bad-time", issue: 2, pr: 11, head: "aaaaaaa", failures: "1234" },
      null,
    ],
  });
  const out = traceCiRecovery(snap);
  assert.equal(out.coverage.unknown, 3);
  assert.equal(out.coverage.eventsRead, 0);
  assert.equal(out.summary.chains, 0);
});

test("AC-5: ciRecoveryCollector runs under runCollectors, charges take(), honors signal, reports partial and passes privacy guard", async () => {
  const snap = makeSnap({
    ciEvents: [
      ciEv(1, 101, "2026-12-10T10:00:00Z", "aaaaaaa1", "f000000000000001"),
      ciEv(2, 102, "2026-12-10T11:00:00Z", "bbbbbbb1", "f000000000000002"),
    ],
    runs: [
      runRec("r1", 1, 101, "ci-fix", "2026-12-10T10:05:00Z", { ended: "2026-12-10T10:10:00Z" }),
      runRec("r2", 2, 102, "ci-fix", "2026-12-10T11:05:00Z", { ended: "2026-12-10T11:10:00Z" }),
    ],
    merged: [
      mergeRec(1, 101, "2026-12-10T10:20:00Z", "aaaaaaa2"),
      mergeRec(2, 102, "2026-12-10T11:20:00Z", "bbbbbbb2"),
    ],
  });

  // Full run succeeds and writes report.json that passes the repository privacy guard.
  const dir1 = tmp();
  const res1 = await runCollectors({
    snapshot: snap,
    collectors: [ciRecoveryCollector({ snapshot: snap })],
    storeDir: path.join(dir1, "store"),
    scratchRoot: path.join(dir1, "scratch"),
    runId: "full-run",
  });
  assert.equal(res1.complete, true);
  assert.equal(res1.collectors[0].id, COLLECTOR_ID);
  assert.equal(res1.collectors[0].status, "ok");
  assert.equal(res1.collectors[0].coverage.records, 6);
  const reportText = fs.readFileSync(path.join(dir1, "store", "report.json"), "utf8");
  assert.doesNotThrow(() => assertPublicText(reportText));
  const report = JSON.parse(reportText);
  assert.equal(report.collectors[0].result.summary.affectedIssues, 2);

  // Truncated budget makes the collector partial and writes incomplete.json.
  const dir2 = tmp();
  const res2 = await runCollectors({
    snapshot: snap,
    collectors: [ciRecoveryCollector({ snapshot: snap })],
    limits: { maxRecords: 2 },
    storeDir: path.join(dir2, "store"),
    scratchRoot: path.join(dir2, "scratch"),
    runId: "trunc-run",
  });
  assert.equal(res2.complete, false);
  assert.equal(res2.collectors[0].status, "partial");
  assert.equal(res2.collectors[0].reason, "budget:truncated");
  assert.deepEqual(res2.files, ["incomplete.json"]);

  // Aborted outer signal stops the collector.
  const ac = new AbortController();
  ac.abort();
  const dir3 = tmp();
  const res3 = await runCollectors({
    snapshot: snap,
    collectors: [ciRecoveryCollector({ snapshot: snap })],
    signal: ac.signal,
    storeDir: path.join(dir3, "store"),
    scratchRoot: path.join(dir3, "scratch"),
    runId: "abort-run",
  });
  assert.equal(res3.complete, false);
  assert.equal(res3.collectors[0].reason, "cancelled");
});

test("sequential terminal ci-fix runs without ended timestamps do not false-overlap, and truncated snapshots propagate partial", async () => {
  const snap = makeSnap({
    ciEvents: [
      ciEv(30, 330, "2026-12-10T10:00:00Z", "3030301", "f300000000000001"),
      ciEv(30, 330, "2026-12-10T10:20:00Z", "3030302", "f300000000000002"),
    ],
    runs: [
      runRec("r30a", 30, 330, "ci-fix", "2026-12-10T10:05:00Z", { ended: null }),
      runRec("r30b", 30, 330, "ci-fix", "2026-12-10T10:25:00Z", { ended: null }),
    ],
    merged: [mergeRec(30, 330, "2026-12-10T10:40:00Z", "3030303")],
  });
  const out = traceCiRecovery(snap);
  assert.equal(out.summary.chains, 1);
  assert.equal(out.chains[0].attempts, 2);
  assert.equal(out.chains[0].outcome, "subsequent-success");
  assert.equal(out.coverage.ambiguous, 0);

  const truncSnap = { ...snap, coverage: { runs: { truncated: 0 }, events: { truncated: 1 } } };
  const dir = tmp();
  const res = await runCollectors({
    snapshot: truncSnap,
    collectors: [ciRecoveryCollector({ snapshot: truncSnap })],
    storeDir: path.join(dir, "store"),
    scratchRoot: path.join(dir, "scratch"),
    runId: "trunc-snap-run",
  });
  assert.equal(res.complete, false);
  assert.equal(res.collectors[0].status, "partial");
});

test("reviewer fixes: null merge sha, lookback-only chains, requeued turns, combined turns and superseded stale heads", () => {
  // 1. Null merge sha still classifies as subsequent-success, never unresolved.
  const nullShaOut = traceCiRecovery(
    makeSnap({
      ciEvents: [ciEv(40, 440, "2026-12-10T10:00:00Z", "4040401", "f400000000000001")],
      runs: [runRec("r40", 40, 440, "ci-fix", "2026-12-10T10:05:00Z", { ended: "2026-12-10T10:10:00Z" })],
      merged: [mergeRec(40, 440, "2026-12-10T10:20:00Z", null)],
    }),
  );
  assert.equal(nullShaOut.chains.length, 1);
  assert.equal(nullShaOut.chains[0].outcome, "subsequent-success");
  assert.equal(nullShaOut.chains[0].mergedSha, null);

  // 2. Lookback-only chain (before window.since with no in-window merge) counts in coverage.outOfWindow, not unresolved;
  //    lookback chain that merges inside [since, until) still counts as subsequent-success.
  const lookbackOut = traceCiRecovery(
    makeSnap({
      ciEvents: [
        ciEv(41, 441, "2026-12-08T10:00:00Z", "4141411", "f410000000000001"),
        ciEv(42, 442, "2026-12-09T22:00:00Z", "4242421", "f420000000000001"),
      ],
      runs: [
        runRec("r41", 41, 441, "ci-fix", "2026-12-08T10:05:00Z", { ended: "2026-12-08T10:15:00Z" }),
        runRec("r42", 42, 442, "ci-fix", "2026-12-09T22:05:00Z", { ended: "2026-12-09T22:20:00Z" }),
      ],
      merged: [mergeRec(42, 442, "2026-12-10T01:00:00Z", "m4242422")],
    }),
  );
  assert.equal(lookbackOut.coverage.outOfWindow, 1);
  assert.equal(lookbackOut.summary.outcomes.unresolved, 0);
  assert.equal(lookbackOut.summary.outcomes["subsequent-success"], 1);
  assert.equal(lookbackOut.chains.length, 1);
  assert.equal(lookbackOut.chains[0].issue, 42);

  // 3. Requeued ci-fix turn (lost/failed followed by retry run) attaches as requeued retry, not missing-ci-event.
  const requeueOut = traceCiRecovery(
    makeSnap({
      ciEvents: [ciEv(43, 443, "2026-12-10T10:00:00Z", "4343431", "f430000000000001")],
      runs: [
        runRec("r43a", 43, 443, "ci-fix", "2026-12-10T10:05:00Z", { state: "lost", ended: "2026-12-10T10:07:00Z", status: null }),
        runRec("r43b", 43, 443, "ci-fix", "2026-12-10T10:10:00Z", { state: "recorded", ended: "2026-12-10T10:20:00Z" }),
      ],
      merged: [mergeRec(43, 443, "2026-12-10T10:30:00Z", "m4343432")],
    }),
  );
  assert.equal(requeueOut.coverage.ambiguous, 0);
  assert.equal(requeueOut.chains.length, 1);
  assert.equal(requeueOut.chains[0].attempts, 1);
  assert.equal(requeueOut.chains[0].requeued, 1);
  assert.deepEqual(
    requeueOut.chains[0].steps.filter((s) => s.kind === "repair").map((s) => [s.run, Boolean(s.requeued)]),
    [
      ["r43a", false],
      ["r43b", true],
    ],
  );

  // 4. Combined turn (ci-fix + revise queued for one turn) is marked ambiguous combined-turn and never attributed to CI,
  //    while an earlier implement event does not falsely trigger combined-turn.
  const combinedOut = traceCiRecovery(
    makeSnap({
      ciEvents: [
        ciEv(44, 444, "2026-12-10T10:00:00Z", "4444441", "f440000000000001"),
        ciEv(45, 445, "2026-12-10T11:05:00Z", "4545451", "f450000000000001"),
        ciEv(47, 447, "2026-12-10T12:00:00Z", "4747471", "f470000000000001"),
      ],
      implementerEvents: [
        otherEv(44, 444, "2026-12-10T10:02:00Z", "revise"),
        otherEv(45, 445, "2026-12-10T11:00:00Z", "review-fix"),
        otherEv(47, null, "2026-12-10T09:00:00Z", "implement"),
      ],
      runs: [
        runRec("r44", 44, 444, "ci-fix", "2026-12-10T10:05:00Z", { ended: "2026-12-10T10:15:00Z" }),
        runRec("r45", 45, 445, "ci-fix", "2026-12-10T11:10:00Z", { ended: "2026-12-10T11:20:00Z" }),
        runRec("r47", 47, 447, "ci-fix", "2026-12-10T12:05:00Z", { ended: "2026-12-10T12:15:00Z" }),
      ],
      merged: [
        mergeRec(44, 444, "2026-12-10T10:30:00Z", "m4444442"),
        mergeRec(45, 445, "2026-12-10T11:30:00Z", "m4545452"),
        mergeRec(47, 447, "2026-12-10T12:30:00Z", "m4747472"),
      ],
    }),
  );
  assert.equal(combinedOut.summary.chains, 1);
  assert.equal(combinedOut.summary.affectedIssues, 1);
  assert.equal(combinedOut.chains[0].issue, 47);
  assert.deepEqual(combinedOut.coverage.ambiguousByReason, { "combined-turn": 2 });

  // 5. Stale event E1 on head A during active revise R1 followed by E2 on head B and ci-fix R2:
  //    E1 is stale-head, and E2 cleanly matches R2 as a real repair.
  const staleSupersededOut = traceCiRecovery(
    makeSnap({
      ciEvents: [
        ciEv(46, 446, "2026-12-10T04:05:00Z", "aaaaaaa1", "f460000000000001"),
        ciEv(46, 446, "2026-12-10T04:15:00Z", "bbbbbbb2", "f460000000000002"),
      ],
      runs: [
        runRec("r46rev", 46, 446, "revise", "2026-12-10T04:00:00Z", { ended: "2026-12-10T04:10:00Z" }),
        runRec("r46fix", 46, 446, "ci-fix", "2026-12-10T04:20:00Z", { ended: "2026-12-10T04:30:00Z" }),
      ],
      merged: [mergeRec(46, 446, "2026-12-10T04:40:00Z", "m4646463")],
    }),
  );
  assert.deepEqual(staleSupersededOut.coverage.ambiguousByReason, { "stale-head": 1 });
  assert.equal(staleSupersededOut.chains.length, 1);
  assert.equal(staleSupersededOut.chains[0].outcome, "subsequent-success");
  assert.equal(staleSupersededOut.chains[0].attempts, 1);
  assert.equal(staleSupersededOut.chains[0].steps[0].head, "bbbbbbb2");
  assert.equal(staleSupersededOut.chains[0].steps[1].run, "r46fix");
});

test("AC-6: module is offline, imports no engine code and writes no file", () => {
  const src = fs.readFileSync(new URL("../scripts/eva/ci-recovery.mjs", import.meta.url), "utf8");
  const code = src.replace(/\/\/.*$/gm, "");
  assert.ok(!/node:(fs|net|http|https|child_process)|workflow\/lib|\bfetch\b/.test(code));
});

test("AC-4: a ci-fix run packed in runs/archive matches its ci-fix event", () => {
  const dir = tmp();
  const rec = runRec("rc1", 1, 101, "ci-fix", "2026-12-10T10:05:00Z");
  fs.mkdirSync(path.join(dir, "runs/archive"), { recursive: true });
  fs.writeFileSync(path.join(dir, "runs/archive/2026-12-10.json"), JSON.stringify({ v: 1, day: "2026-12-10", runs: { rc1: rec } }));
  fs.mkdirSync(path.join(dir, "events"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "events/2026-12-10.jsonl"),
    `${JSON.stringify({ at: "2026-12-10T10:00:00Z", kind: "implementer.event", event: "ci-fix", issue: 1, pr: 101, head: "aaaaaaa1", key: "ci-fix:aaaaaaa1:1001", source: "ci" })}\n`,
  );
  const s = readSnapshot(dir, { since: SINCE, until: UNTIL });
  const out = traceCiRecovery({ ...s, repo: "owner/repo" });
  assert.ok(out.coverage.runsRead > 0);
  assert.equal(out.chains.length, 1);
  assert.equal(out.coverage.ambiguousByReason["missing-ci-run"] ?? 0, 0);
});
