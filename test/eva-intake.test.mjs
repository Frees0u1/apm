// The intake eligibility library (workflow/spec/report.md, "Issue intake"): pure data in, pure data out.
// No file, no clock, no port, no network.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { DEFAULT_MAX_REPLAY_AGE_MS, GENERATED_P3_LIMIT, INTAKE_DETECTORS, INTAKE_KIND, INTAKE_VERSION, LINEAGE_NODE_LIMIT, REJECTION_REASONS, checkIntake } from "../scripts/eva/experiments/intake.mjs";

const REPO = "acme/gadgets";
const REV = "a".repeat(40);
const OLD = "b".repeat(40);
const NOW = Date.parse("2027-01-10T00:00:00.000Z");
const HOUR = 3_600_000;
const at = (ms) => new Date(ms).toISOString();

let n = 0;
const proposal = (over = {}) => ({
  key: `k${String(++n).padStart(3, "0")}`,
  detector: "doc-links",
  class: "missing-local-target",
  kind: "repair",
  target: { path: "docs/a.md", symbol: null },
  revision: REV,
  affected: 0,
  issues: [],
  evidence: { issues: [], prs: [], runs: [], other: [] },
  fingerprint: "f1",
  hypothesis: "hyp-missing-local-target",
  acceptance: "ac-missing-local-target",
  risk: "risk-low",
  rollback: "revert-change",
  ...over,
});
const withEvidence = (issues = [], prs = []) => ({ issues, prs, runs: [], other: [] });
const row = (over = {}) => ({ id: `c${++n}`, pair: "p", split: "holdout", detector: "doc-links", class: "missing-local-target", outcome: "detected", ...over });
const passingRows = () => [row({ id: "d1", pair: "d2" }), row({ id: "d2", pair: "d1", class: "unknown", outcome: "cleanPass" })];
const replayOf = (over = {}) => ({ v: 1, kind: "eva.replay", repository: REPO, at: at(NOW - HOUR), attempts: 2, stopped: null, limit: null, cases: passingRows(), quarantine: [], counts: {}, ...over });
const proposalsOf = (...ps) => ({ v: 2, kind: "eva.proposals", repository: REPO, proposals: ps });

function input(over = {}) {
  return {
    repository: REPO,
    proposals: proposalsOf(proposal()),
    replay: replayOf(),
    cases: [{ storedAt: at(NOW - 2 * HOUR) }],
    currentRevision: REV,
    now: NOW,
    lineage: [],
    openWork: [],
    decisions: [],
    ...over,
  };
}
const reasons = (out) => out.rejections.map((r) => r.reason);

test("a proposal that passes every check is eligible, and the output has its fixed shape", () => {
  const p = proposal();
  const out = checkIntake(input({ proposals: proposalsOf(p) }));
  assert.equal(out.v, INTAKE_VERSION);
  assert.equal(out.kind, INTAKE_KIND);
  assert.deepEqual(out.eligible, [p]);
  assert.deepEqual(out.rejections, []);
  assert.deepEqual(out.budget, { slots: 2, human: 0, generated: 0, free: 2, selected: 1 });
  assert.equal(out.replay.at, at(NOW - HOUR));
  assert.deepEqual(Object.keys(out.counts.byReason), [...REJECTION_REASONS]);
});

test("invalid: a broken proposal record is rejected, a good one is not", () => {
  const out = checkIntake(input({ proposals: proposalsOf(proposal(), { key: 7 }, proposal({ evidence: "x" }), proposal({ revision: "zz" })) }));
  assert.equal(out.eligible.length, 1);
  assert.deepEqual(reasons(out), ["invalid", "invalid", "invalid"]);
});

test("not-replayed: a failure class or a detector with no replay is rejected, a replayed detector is not", () => {
  const failure = proposal({ detector: "failures", class: "regression", kind: "diagnosis", revision: null });
  const other = proposal({ detector: "dead-code", class: "unused-export" });
  const out = checkIntake(input({ proposals: proposalsOf(failure, other, proposal()) }));
  assert.deepEqual(reasons(out), ["not-replayed", "not-replayed"]);
  assert.equal(out.eligible.length, 1);
  assert.deepEqual([...INTAKE_DETECTORS], ["doc-links", "eslint-suppressions", "coverage-gaps", "failures"]);
});

test("AC-4 (#2942): a coverage-gaps proposal passes after replay passes for its class, and is rejected without that replay", () => {
  const cov = () => proposal({ detector: "coverage-gaps", class: "complex-uncovered-branch" });
  const covRows = (over = {}) => [
    row({ id: "g1", pair: "g2", detector: "coverage-gaps", class: "complex-uncovered-branch", outcome: "detected", ...over }),
    row({ id: "g2", pair: "g1", detector: "coverage-gaps", class: "complex-uncovered-branch", outcome: "cleanPass" }),
  ];
  const replay = (over) => replayOf({ cases: [...passingRows(), ...covRows(over)] });
  const ok = checkIntake(input({ proposals: proposalsOf(cov()), replay: replay() }));
  assert.equal(ok.eligible.length, 1);
  assert.deepEqual(ok.rejections, []);
  assert.deepEqual(reasons(checkIntake(input({ proposals: proposalsOf(cov()), replay: replay({ outcome: "missed" }) }))), ["replay-failed"]);
  assert.deepEqual(reasons(checkIntake(input({ proposals: proposalsOf(cov()), replay: replayOf() }))), ["replay-failed"]);
});

test("AC-5 (#2941): a ci-unresolved proposal passes after replay passes for its class, with revision null and no stale check", () => {
  const failure = () => proposal({ detector: "failures", class: "ci-unresolved", kind: "diagnosis", revision: null });
  const failRows = (over = {}) => [
    row({ id: "f1", pair: "f2", detector: "failures", class: "ci-unresolved", outcome: "detected", ...over }),
    row({ id: "f2", pair: "f1", detector: "failures", class: "ci-unresolved", outcome: "cleanPass" }),
  ];
  const replay = (over) => replayOf({ cases: [...passingRows(), ...failRows(over)] });
  const ok = checkIntake(input({ proposals: proposalsOf(failure()), replay: replay() }));
  assert.equal(ok.eligible.length, 1);
  assert.deepEqual(ok.rejections, []);
  // A failed holdout row for the class rejects it, and another class is still not replayed.
  const bad = checkIntake(input({ proposals: proposalsOf(failure(), proposal({ detector: "failures", class: "regression", kind: "diagnosis", revision: null })), replay: replay({ outcome: "missed" }) }));
  assert.deepEqual(reasons(bad), ["not-replayed", "replay-failed"]);
  // A proposal with a revision still gets the stale check.
  const stale = checkIntake(input({ proposals: proposalsOf(proposal({ detector: "failures", class: "ci-unresolved", kind: "diagnosis", revision: OLD })), replay: replay() }));
  assert.deepEqual(reasons(stale), ["stale"]);
});

test("AC-2 (#2940): counts.notReplayedByClass counts the not-replayed rejections of each class", () => {
  const ps = [
    proposal({ detector: "failures", class: "regression", kind: "diagnosis", revision: null }),
    proposal({ detector: "failures", class: "regression", kind: "diagnosis", revision: null, fingerprint: "f2" }),
    proposal({ detector: "failures", class: "flaky", kind: "diagnosis", revision: null }),
    proposal({ detector: "dead-code", class: "complex-uncovered-branch" }),
    proposal(),
  ];
  const out = checkIntake(input({ proposals: proposalsOf(...ps) }));
  assert.deepEqual(out.counts.notReplayedByClass, { regression: 2, flaky: 1, "complex-uncovered-branch": 1 });
  assert.deepEqual(checkIntake(input()).counts.notReplayedByClass, {});
  // A class named "__proto__" is an ID, and stays an own key of the count.
  const p = proposal({ detector: "failures", class: "__proto__", kind: "diagnosis", revision: null });
  const counts = checkIntake(input({ proposals: proposalsOf(p) })).counts.notReplayedByClass;
  assert.equal(Object.keys(counts).length, 1);
  assert.equal(Object.getOwnPropertyDescriptor(counts, "__proto__").value, 1);
});

test("AC-5 (#2940): an old replay.json without notReplayableByClass gives the same verdicts", () => {
  const old = replayOf();
  assert.equal(old.counts?.notReplayableByClass, undefined);
  const withField = replayOf({ counts: { ...(old.counts ?? {}), notReplayableByClass: { "detector-not-replayable": { unknown: 1 }, "input-not-replayable": {} } } });
  const proposals = proposalsOf(proposal());
  const a = checkIntake(input({ proposals, replay: old }));
  const b = checkIntake(input({ proposals, replay: withField }));
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(a.eligible.length, 1);
});

test("replay-missing: no replay, another repository or a damaged replay is rejected", () => {
  for (const replay of [null, replayOf({ repository: "acme/other" }), replayOf({ kind: "eva.other" }), replayOf({ at: "soon" }), { ...replayOf(), stopped: undefined }, replayOf({ cases: "x" }), replayOf({ at: at(NOW + HOUR) })]) {
    const out = checkIntake(input({ replay }));
    assert.deepEqual(reasons(out), ["replay-missing"]);
    assert.equal(out.replay, null);
  }
  assert.equal(checkIntake(input()).eligible.length, 1);
});

test("replay-stopped: a replay that stopped early is rejected, a complete one is not", () => {
  assert.deepEqual(reasons(checkIntake(input({ replay: replayOf({ stopped: "budget" }) }))), ["replay-stopped"]);
  assert.deepEqual(reasons(checkIntake(input({ replay: replayOf({ stopped: "yielded" }) }))), ["replay-stopped"]);
  assert.equal(checkIntake(input({ replay: replayOf({ stopped: null }) })).eligible.length, 1);
});

test("replay-outdated: a replay older than the newest case is rejected, an equal time is not", () => {
  const cases = [{ storedAt: at(NOW - 3 * HOUR) }, { storedAt: at(NOW - 30 * 60_000) }];
  assert.deepEqual(reasons(checkIntake(input({ cases }))), ["replay-outdated"]);
  assert.equal(checkIntake(input({ cases: [{ storedAt: at(NOW - HOUR) }] })).eligible.length, 1);
  assert.equal(checkIntake(input({ cases: [] })).eligible.length, 1);
});

test("replay-expired: a replay older than the maximum age is rejected, a fresh one is not", () => {
  const old = replayOf({ at: at(NOW - DEFAULT_MAX_REPLAY_AGE_MS - 1) });
  assert.deepEqual(reasons(checkIntake(input({ replay: old, cases: [] }))), ["replay-expired"]);
  assert.equal(checkIntake(input({ replay: replayOf({ at: at(NOW - DEFAULT_MAX_REPLAY_AGE_MS) }), cases: [] })).eligible.length, 1);
  // A lower limit from the caller applies.
  assert.deepEqual(reasons(checkIntake(input({ maxReplayAgeMs: HOUR / 2 }))), ["replay-expired"]);
});

test("a bad maxReplayAgeMs or slots value throws", () => {
  for (const v of [0, -1, 1.5, "1", DEFAULT_MAX_REPLAY_AGE_MS + 1, Infinity]) assert.throws(() => checkIntake(input({ maxReplayAgeMs: v })), /maxReplayAgeMs/, String(v));
  for (const v of [-1, 1.5, "1", GENERATED_P3_LIMIT + 1]) assert.throws(() => checkIntake(input({ slots: v })), /slots/, String(v));
  assert.equal(checkIntake(input({ maxReplayAgeMs: DEFAULT_MAX_REPLAY_AGE_MS })).eligible.length, 1);
});

test("a bad input throws before any decision", () => {
  assert.throws(() => checkIntake({}), /repository/);
  assert.throws(() => checkIntake(input({ proposals: { ...proposalsOf(), v: 1 } })), /eva.proposals/);
  assert.throws(() => checkIntake(input({ proposals: { ...proposalsOf(), repository: "acme/other" } })), /eva.proposals/);
  assert.throws(() => checkIntake(input({ currentRevision: "main" })), /currentRevision/);
  assert.throws(() => checkIntake(input({ now: Number.NaN })), /now/);
  assert.throws(() => checkIntake(input({ cases: [{ storedAt: "x" }] })), /storedAt/);
  assert.throws(() => checkIntake(input({ cases: undefined })), /cases/);
  assert.throws(() => checkIntake(input({ lineage: undefined })), /lineage/);
  assert.throws(() => checkIntake(input({ openWork: {} })), /openWork/);
});

test("replay-failed: a class with a missed, false alarm or unstable holdout row, or with no detected row, is rejected", () => {
  const base = passingRows();
  for (const outcome of ["missed", "falseAlarm", "unstable"]) {
    const rows = [...base, row({ id: `x-${outcome}`, pair: "d1", outcome })];
    assert.deepEqual(reasons(checkIntake(input({ replay: replayOf({ cases: rows }) }))), ["replay-failed"], outcome);
  }
  // No detected row: only an unreplayable row, or nothing, or a row of another class.
  for (const rows of [[row({ outcome: "unreplayable" })], [], [row({ class: "other-class" })]]) {
    assert.deepEqual(reasons(checkIntake(input({ replay: replayOf({ cases: rows }) }))), ["replay-failed"]);
  }
  // Train rows never count: a failing train row does not fail the class, and a detected train row does not pass it.
  assert.equal(checkIntake(input({ replay: replayOf({ cases: [...base, row({ split: "train", outcome: "missed" })] }) })).eligible.length, 1);
  assert.deepEqual(reasons(checkIntake(input({ replay: replayOf({ cases: [row({ split: "train" })] }) }))), ["replay-failed"]);
  // A failing row of another detector does not fail this one.
  assert.equal(checkIntake(input({ replay: replayOf({ cases: [...base, row({ detector: "eslint-suppressions", outcome: "missed" })] }) })).eligible.length, 1);
});

test("replay-failed: an unknown class takes the class of its pair, and one that stays unknown rejects the whole detector", () => {
  // Real pairs: runReplay sets the class by ref, so both rows of a pair have the same class. A holdout miss is a missed detect
  // row of class unknown, paired with a cleanPass control of class unknown: it rejects every class of the detector.
  const other = [row({ id: "e1", pair: "e2", class: "obsolete-suppression", detector: "eslint-suppressions" }), row({ id: "e2", pair: "e1", class: "unknown", outcome: "cleanPass", detector: "eslint-suppressions" })];
  const both = proposalsOf(proposal(), proposal({ class: "other-class" }), proposal({ detector: "eslint-suppressions", class: "obsolete-suppression" }));
  const missPair = [row({ id: "m1", pair: "m2", class: "unknown", outcome: "missed" }), row({ id: "m2", pair: "m1", class: "unknown", outcome: "cleanPass" })];
  const out = checkIntake(input({ proposals: both, replay: replayOf({ cases: [...passingRows(), ...missPair, ...other] }) }));
  assert.deepEqual(out.rejections.map((r) => [r.detector, r.class, r.reason]), [["doc-links", "missing-local-target", "replay-failed"], ["doc-links", "other-class", "replay-failed"]]);
  assert.equal(out.eligible.length, 1);
  assert.equal(out.eligible[0].detector, "eslint-suppressions");
  // A false alarm control has a known class (the ref was found), and its detect row has the same class: only that class fails.
  const alarm = [row({ id: "a1", pair: "a2", class: "other-class", outcome: "missed" }), row({ id: "a2", pair: "a1", class: "other-class", outcome: "falseAlarm" })];
  const out1 = checkIntake(input({ proposals: both, replay: replayOf({ cases: [...passingRows(), ...alarm, ...other] }) }));
  assert.deepEqual(out1.rejections.map((r) => [r.class, r.reason]), [["other-class", "replay-failed"]]);
  assert.equal(out1.eligible.length, 2);
  // An unknown row takes the class of its pair when the pair is known.
  const half = [row({ id: "h1", pair: "h2", class: "unknown", outcome: "unstable" }), row({ id: "h2", pair: "h1", class: "other-class", outcome: "cleanPass" })];
  const out3 = checkIntake(input({ proposals: both, replay: replayOf({ cases: [...passingRows(), ...half, ...other] }) }));
  assert.deepEqual(out3.rejections.map((r) => [r.class, r.reason]), [["other-class", "replay-failed"]]);
  // A failing row with no pair in the result stays unknown: every class of its detector is rejected.
  const lost = row({ id: "l1", pair: "gone", class: "unknown", outcome: "unstable" });
  const out2 = checkIntake(input({ proposals: proposalsOf(proposal(), proposal({ detector: "eslint-suppressions", class: "obsolete-suppression" })), replay: replayOf({ cases: [...passingRows(), lost, ...other] }) }));
  assert.deepEqual(out2.rejections.map((r) => [r.detector, r.reason]), [["doc-links", "replay-failed"]]);
  assert.equal(out2.eligible[0].detector, "eslint-suppressions");
  // A clean unknown row of no pair does not reject.
  assert.equal(checkIntake(input({ replay: replayOf({ cases: [...passingRows(), row({ id: "z", pair: "gone", class: "unknown", outcome: "cleanPass" })] }) })).eligible.length, 1);
});

test("stale: a proposal of another revision is rejected, one of the current revision is not", () => {
  const out = checkIntake(input({ proposals: proposalsOf(proposal({ revision: OLD }), proposal()) }));
  assert.deepEqual(reasons(out), ["stale"]);
  assert.equal(out.eligible.length, 1);
});

test("unknown-origin: evidence with no lineage entry, an unknown origin or an unknown link is rejected", () => {
  const human = (id, links = []) => ({ id, origin: "human", links });
  const p = (issues, prs = []) => proposal({ evidence: withEvidence(issues, prs) });
  const out = checkIntake(
    input({
      proposals: proposalsOf(p(["issue-1"]), p([], ["pr-2"]), p(["issue-3"]), p(["issue-4"]), p(["issue-5"])),
      lineage: [human("issue-1"), human("pr-2", ["issue-9"]), { id: "issue-3", origin: "bot", links: [] }, human("issue-4", ["issue-10"]), human("issue-10")],
    }),
  );
  // issue-1 and issue-4 (whole chain known) pass. pr-2 links to an unknown id, issue-3 has an unknown origin, issue-5 has no entry.
  assert.deepEqual(reasons(out), ["unknown-origin", "unknown-origin", "unknown-origin"]);
  assert.equal(out.eligible.length, 2);
  // A proposal with no issue or PR evidence has no origin to check.
  assert.equal(checkIntake(input({ proposals: proposalsOf(proposal({ evidence: { issues: [], prs: [], runs: [], other: ["check:abc"] } })) })).eligible.length, 1);
});

test("unknown-origin: a walk that reaches the node limit is rejected", () => {
  const lineage = [];
  for (let i = 0; i <= LINEAGE_NODE_LIMIT + 5; i++) lineage.push({ id: `issue-${i}`, origin: "human", links: [`issue-${i + 1}`] });
  const out = checkIntake(input({ proposals: proposalsOf(proposal({ evidence: withEvidence(["issue-0"]) })), lineage }));
  assert.deepEqual(reasons(out), ["unknown-origin"]);
  // A short chain of the same shape passes.
  const short = lineage.slice(0, 3).map((e, i) => (i === 2 ? { ...e, links: [] } : e));
  assert.equal(checkIntake(input({ proposals: proposalsOf(proposal({ evidence: withEvidence(["issue-0"]) })), lineage: short })).eligible.length, 1);
});

test("eva-derived: evidence from an Eva issue, directly or through links, is rejected, with cycles", () => {
  const e = (id, origin, links = []) => ({ id, origin, links });
  const out = checkIntake(
    input({
      proposals: proposalsOf(proposal({ evidence: withEvidence(["issue-1"]) }), proposal({ evidence: withEvidence(["issue-2"]) }), proposal({ evidence: withEvidence([], ["pr-5"]) }), proposal({ evidence: withEvidence(["issue-7"]) })),
      lineage: [
        e("issue-1", "eva"),
        // A human issue that depends, through a cycle, on an Eva issue.
        e("issue-2", "human", ["issue-3"]),
        e("issue-3", "human", ["issue-2", "issue-4"]),
        e("issue-4", "eva"),
        e("pr-5", "human", ["issue-1"]),
        // A cycle of human work only passes.
        e("issue-7", "human", ["issue-8"]),
        e("issue-8", "human", ["issue-7"]),
      ],
    }),
  );
  assert.deepEqual(reasons(out), ["eva-derived", "eva-derived", "eva-derived"]);
  assert.equal(out.eligible.length, 1);
  // A duplicate entry that says Eva wins over one that says human.
  const dup = checkIntake(input({ proposals: proposalsOf(proposal({ evidence: withEvidence(["issue-1"]) })), lineage: [e("issue-1", "human"), e("issue-1", "eva")] }));
  assert.deepEqual(reasons(dup), ["eva-derived"]);
  // A duplicate entry with an unknown origin (the openWork word `generated`) makes the id unknown, whatever order the entries have.
  const mixed = [e("issue-1", "human"), e("issue-1", "generated")];
  for (const lineage of [mixed, [...mixed].reverse()]) {
    assert.deepEqual(reasons(checkIntake(input({ proposals: proposalsOf(proposal({ evidence: withEvidence(["issue-1"]) })), lineage }))), ["unknown-origin"]);
  }
  // Two human entries pass.
  assert.equal(checkIntake(input({ proposals: proposalsOf(proposal({ evidence: withEvidence(["issue-1"]) })), lineage: [e("issue-1", "human"), e("issue-1", "human")] })).eligible.length, 1);
});

test("open-work and rejected-unchanged: an open key, or a decided key with the same fingerprint, is rejected", () => {
  const a = proposal();
  const b = proposal({ fingerprint: "f2" });
  const c = proposal({ fingerprint: "f3" });
  const d = proposal({ fingerprint: "f4" });
  const out = checkIntake(
    input({
      proposals: proposalsOf(a, b, c, d),
      openWork: [{ key: a.key, priority: "P2", origin: "human" }],
      decisions: [{ key: b.key, fingerprint: "f2" }, { key: c.key, fingerprint: "changed" }],
    }),
  );
  assert.deepEqual(out.rejections.map((r) => [r.key, r.reason]).sort(), [[a.key, "open-work"], [b.key, "rejected-unchanged"]].sort());
  assert.deepEqual(out.eligible.map((p) => p.key), [c.key, d.key]);
});

test("capacity: open human P3 work takes slots first, then generated, and the rest are rejected", () => {
  const ps = [proposal(), proposal(), proposal()];
  const run = (openWork, slots) => checkIntake(input({ proposals: proposalsOf(...ps), openWork, slots }));
  const none = run([], undefined);
  assert.deepEqual(none.eligible.map((p) => p.key), [ps[0].key, ps[1].key]);
  assert.deepEqual(none.rejections, [{ key: ps[2].key, reason: "capacity", class: "missing-local-target", detector: "doc-links" }]);

  const oneHuman = run([{ key: "h1", priority: "P3", origin: "human" }], undefined);
  assert.deepEqual(oneHuman.budget, { slots: 2, human: 1, generated: 0, free: 1, selected: 1 });
  assert.deepEqual(oneHuman.eligible.map((p) => p.key), [ps[0].key]);

  const generated = run([{ key: "g1", priority: "P3", origin: "generated" }, { key: "h1", priority: "P3", origin: "human" }, { key: "g2", priority: "P3", origin: "generated" }], undefined);
  assert.deepEqual(generated.budget, { slots: 2, human: 1, generated: 1, free: 0, selected: 0 });
  assert.equal(generated.eligible.length, 0);
  assert.equal(reasons(generated).length, 3);

  // Other priorities take no slot, and the caller can lower the slots.
  assert.equal(run([{ key: "h1", priority: "P2", origin: "human" }], undefined).eligible.length, 2);
  assert.equal(run([], 1).eligible.length, 1);
  assert.equal(run([], 0).eligible.length, 0);
  // Open plus selected generated P3 work never exceeds the limit.
  for (const g of [0, 1, 2, 3, 5]) {
    const open = Array.from({ length: g }, (_, i) => ({ key: `g${i}`, priority: "P3", origin: "generated" }));
    assert.ok(g + run(open, undefined).eligible.length <= Math.max(GENERATED_P3_LIMIT, g), String(g));
  }
});

test("the first failing check gives the only reason", () => {
  // Stale, open and over capacity at once: stale comes first.
  const p = proposal({ revision: OLD });
  const out = checkIntake(input({ proposals: proposalsOf(p), openWork: [{ key: p.key }] }));
  assert.deepEqual(reasons(out), ["stale"]);
  // A failure class is not-replayed even when the replay is missing.
  const f = proposal({ detector: "failures", class: "regression", revision: null });
  assert.deepEqual(reasons(checkIntake(input({ proposals: proposalsOf(f), replay: null }))), ["not-replayed"]);
});

test("counts reconcile and every reason is in the fixed list, with a fixed sort", () => {
  const ps = [
    proposal({ class: "zeta", revision: OLD }),
    proposal({ detector: "failures", class: "regression", revision: null }),
    proposal({ class: "alpha", revision: OLD }),
    proposal(),
    proposal(),
    proposal(),
  ];
  // The classes zeta and alpha are not in the replay: replay-failed comes before stale.
  const out = checkIntake(input({ proposals: proposalsOf(...ps) }));
  const c = out.counts;
  assert.equal(c.proposals, ps.length);
  assert.equal(c.proposals, c.eligible + c.rejected);
  assert.equal(c.rejected, Object.values(c.byReason).reduce((a, b) => a + b, 0));
  assert.equal(c.rejected, out.rejections.length);
  assert.ok(reasons(out).every((r) => REJECTION_REASONS.includes(r)));
  const sorted = [...out.rejections].sort((a, b) => a.reason.localeCompare(b.reason) || (a.class ?? "").localeCompare(b.class ?? "") || a.key.localeCompare(b.key));
  assert.deepEqual(out.rejections, sorted);
  assert.deepEqual(reasons(out), ["capacity", "not-replayed", "replay-failed", "replay-failed"]);
});

test("the same input in another list order gives byte-identical output", () => {
  const ps = [proposal(), proposal({ fingerprint: "f2" }), proposal({ class: "zeta" })];
  const rows = [...passingRows(), row({ id: "m1", pair: "d1", class: "unknown", outcome: "missed", detector: "eslint-suppressions" })];
  const lineage = [{ id: "issue-1", origin: "human", links: ["issue-2", "pr-3"] }, { id: "issue-2", origin: "human" }, { id: "pr-3", origin: "human" }];
  const open = [{ key: "h", priority: "P3", origin: "human" }, { key: ps[2].key, priority: "P2", origin: "human" }];
  const decisions = [{ key: ps[1].key, fingerprint: "f2" }, { key: "x", fingerprint: "y" }];
  const cases = [{ storedAt: at(NOW - 3 * HOUR) }, { storedAt: at(NOW - 2 * HOUR) }];
  const a = checkIntake(input({ proposals: proposalsOf(...ps), replay: replayOf({ cases: rows }), lineage, openWork: open, decisions, cases }));
  const b = checkIntake(input({ proposals: proposalsOf(...ps), replay: replayOf({ cases: [...rows].reverse() }), lineage: [...lineage].reverse(), openWork: [...open].reverse(), decisions: [...decisions].reverse(), cases: [...cases].reverse() }));
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test("the library does not change its input", () => {
  const i = input({ proposals: proposalsOf(proposal(), proposal({ revision: OLD })), lineage: [{ id: "issue-1", origin: "eva", links: [] }] });
  const before = JSON.stringify(i);
  checkIntake(i);
  assert.equal(JSON.stringify(i), before);
});

test("the module imports no engine code, gate, file system or network module, and reads no clock", () => {
  const src = fs.readFileSync(new URL("../scripts/eva/experiments/intake.mjs", import.meta.url), "utf8");
  const imports = [...src.matchAll(/^import .*? from "([^"]+)";$/gm)].map((m) => m[1]).sort();
  assert.deepEqual(imports, ["../proposals.mjs", "../snapshot.mjs", "./sources.mjs"]);
  assert.doesNotMatch(src, /Date\.now|new Date\(\)|process\.|fetch\(|import\(/);
});
