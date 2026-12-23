import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  COLLECTOR_ID,
  EXCLUSION_REASONS,
  evidenceFingerprint,
  groupEvidence,
  PROPOSALS_KIND,
  PROPOSALS_VERSION,
  proposalKey,
  proposalsCollector,
  SLOT_LIMIT,
  SUB_TEMPLATES,
  selectProposals,
  TEMPLATE_TEXT,
  TEMPLATES,
} from "../scripts/eva/proposals.mjs";
import { runCollectors } from "../scripts/eva/run.mjs";
import { sampleId } from "../scripts/eva/sample.mjs";
import { ID } from "../scripts/eva/snapshot.mjs";

const REPO = "owner/repo";
const SHA1 = "a".repeat(40);
const SHA2 = "b".repeat(40);

function mkSample({ detector = "doc-links", cls = "missing-local-target", file = "docs/a.md", symbol, line = 3, revision = SHA1, evidence = ["check-1"], repository = REPO } = {}) {
  const target = { path: file, line, ...(symbol ? { symbol } : {}) };
  const rec = {
    v: "1.0",
    kind: "eva.sample",
    source: detector,
    domain: "unknown",
    size: "unknown",
    repository,
    detector: { id: detector, version: "1.0" },
    class: cls,
    target,
    evidence,
    observation: { at: "2026-12-10T00:00:00.000Z", revision },
    input: { kind: "eva.test", v: 1 },
  };
  return { ...rec, id: sampleId(rec) };
}

const src = (id, samples, extra = {}) => ({ id, complete: true, status: "ok", samples, ...extra });
const failure = (cls, extra = {}) => ({ class: cls, tier: "quality", affected: 3, recurring: true, cause: "attributed", evidence: ["issue-1", "issue-2"], ...extra });
const failures = (...candidates) => ({ v: 1, kind: "eva.failures", snapshot: "rev-1", candidates });

const reconciles = (out) => out.counts.candidates === out.counts.selected + out.counts.excluded && out.counts.excluded === Object.values(out.counts.byReason).reduce((a, b) => a + b, 0);

test("AC-1: one finding at two revisions and after a line move is one candidate", () => {
  const a = mkSample({ line: 3, revision: SHA1 });
  const b = mkSample({ line: 40, revision: SHA2 });
  assert.equal(a.id, b.id);
  const out = selectProposals({ repository: REPO, sources: [src("doc-links", [a, b])] });
  assert.equal(out.kind, PROPOSALS_KIND);
  assert.equal(out.v, PROPOSALS_VERSION);
  assert.equal(out.proposals.length, 1);
  assert.equal(out.counts.byReason.duplicate, 1);
  assert.equal(out.proposals[0].key, a.id);
  assert.equal(out.proposals[0].revision, SHA1);
  assert.ok(reconciles(out));
  // The key follows repository, detector, class and target.
  assert.notEqual(mkSample({ file: "docs/b.md" }).id, a.id);
  assert.notEqual(mkSample({ detector: "other" }).id, a.id);
  assert.notEqual(mkSample({ cls: "active-violation" }).id, a.id);
  assert.notEqual(mkSample({ repository: "owner/other" }).id, a.id);
  assert.equal(proposalKey({ repository: REPO, detector: "failures", class: "rework", symbol: "rework" }), proposalKey({ repository: REPO, detector: "failures", class: "rework", symbol: "rework" }));
});

test("AC-2: open work excludes a candidate; an unchanged rejection stays suppressed at a new revision", () => {
  const s = mkSample({ evidence: ["check-1"] });
  const open = selectProposals({ repository: REPO, sources: [src("doc-links", [s])], openWork: [{ key: s.id, origin: "human", priority: "P3" }] });
  assert.equal(open.proposals.length, 0);
  assert.equal(open.counts.byReason["open-work"], 1);

  const fp = evidenceFingerprint(["check-1"]);
  const same = selectProposals({
    repository: REPO,
    sources: [src("doc-links", [mkSample({ revision: SHA2, line: 9, evidence: ["check-1"] })])],
    decisions: [{ key: s.id, fingerprint: fp }],
  });
  assert.equal(same.proposals.length, 0);
  assert.equal(same.counts.byReason["rejected-unchanged"], 1);

  const changed = selectProposals({
    repository: REPO,
    sources: [src("doc-links", [mkSample({ revision: SHA2, evidence: ["check-2"] })])],
    decisions: [{ key: s.id, fingerprint: fp }],
  });
  assert.equal(changed.proposals.length, 1);
  assert.ok(reconciles(same) && reconciles(changed) && reconciles(open));
});

test("review finding 1: revision-salted check IDs do not change the fingerprint across revisions", () => {
  const cases = [
    { detector: "doc-links", cls: "missing-local-target", file: "docs/a.md", ids: ["check:aaaa1111", "check:bbbb2222"] },
    { detector: "eslint-suppressions", cls: "obsolete-suppression", file: "scripts/y.mjs", ids: ["chk-aaaa1111", "chk-bbbb2222"] },
  ];
  for (const c of cases) {
    const rev1 = mkSample({ ...c, revision: SHA1, evidence: [c.ids[0]] });
    const rev2 = mkSample({ ...c, revision: SHA2, evidence: [c.ids[1]] });
    assert.equal(evidenceFingerprint([c.ids[0]]), evidenceFingerprint([c.ids[1]]));
    const out = selectProposals({
      repository: REPO,
      sources: [src(c.detector, [rev2])],
      decisions: [{ key: rev1.id, fingerprint: evidenceFingerprint(rev1.evidence) }],
    });
    assert.equal(out.proposals.length, 0, c.detector);
    assert.equal(out.counts.byReason["rejected-unchanged"], 1);
    // A stable evidence ID that changes brings the candidate back.
    const changed = selectProposals({
      repository: REPO,
      sources: [src(c.detector, [mkSample({ ...c, revision: SHA2, evidence: [c.ids[1], "rule-new"] })])],
      decisions: [{ key: rev1.id, fingerprint: evidenceFingerprint(rev1.evidence) }],
    });
    assert.equal(changed.proposals.length, 1);
  }
});

test("AC-3: each proposal has all fields; each exclusion has a known reason; counts reconcile", () => {
  const out = selectProposals({
    repository: REPO,
    slots: 5,
    failures: failures(failure("rework"), failure("rework-x-none", { evidence: [] }), failure("ci-rerun", { recurring: false })),
    sources: [src("doc-links", [mkSample()]), src("coverage-gaps", [mkSample({ detector: "coverage-gaps", cls: "complex-uncovered-branch", file: "scripts/x.mjs", symbol: "f", evidence: ["cc-12"] }), mkSample({ cls: "no-such-class", file: "docs/z.md" })])],
  });
  for (const p of out.proposals) {
    for (const f of ["hypothesis", "acceptance", "risk", "rollback", "fingerprint"]) assert.ok(typeof p[f] === "string" && p[f].length > 0 && ID.test(p[f]), f);
    assert.ok(p.evidence.issues.length + p.evidence.prs.length + p.evidence.runs.length + p.evidence.other.length > 0);
    assert.ok(["repair", "diagnosis"].includes(p.kind));
  }
  for (const e of out.exclusions) assert.ok(EXCLUSION_REASONS.includes(e.reason));
  assert.equal(out.counts.byReason["no-template"], 1);
  assert.equal(out.counts.byReason["unknown-evidence"], 1); // no evidence wins over no template
  assert.equal(out.counts.byReason["not-recurring"], 1);
  assert.ok(reconciles(out));
});

test("a sub-cause makes a repair; a class with none is a diagnosis with the same key as before", () => {
  const sub = [{ id: "revise-without-verify-fail", issues: [1, 2, 3] }];
  const out = selectProposals({
    repository: REPO,
    slots: 5,
    failures: failures(
      failure("rework", { issues: [1, 2, 3, 4], subCauses: sub, evidence: ["issue-1", "pr-10", "run:r1", "attempt-2", "findings-3", "sha:abc"] }),
      failure("verify-fail", { issues: [5, 6, 7], subCauses: [], evidence: ["issue-5", "attempt-1"] }),
    ),
  });
  const [repair, diag] = out.proposals;
  assert.equal(repair.kind, "repair");
  assert.equal(repair.target.symbol, "rework:revise-without-verify-fail");
  assert.deepEqual(repair.issues, [1, 2, 3]);
  assert.equal(repair.affected, 3);
  assert.equal(repair.hypothesis, "hyp-rework-revise-without-verify-fail");
  assert.deepEqual(repair.evidence, { issues: ["issue-1"], prs: ["pr-10"], runs: ["run:r1"], other: ["sha:abc"] });
  assert.equal(diag.kind, "diagnosis");
  assert.equal(diag.target.symbol, "verify-fail");
  assert.equal(diag.affected, 3);
  // A whole-class proposal keeps the key it had; a sub-cause has its own stable key.
  assert.equal(diag.key, proposalKey({ repository: REPO, detector: "failures", class: "verify-fail", symbol: "verify-fail" }));
  assert.equal(repair.key, proposalKey({ repository: REPO, detector: "failures", class: "rework", symbol: "rework:revise-without-verify-fail" }));
  // Dedupe and rejection still work on the new keys.
  const again = selectProposals({
    repository: REPO,
    failures: failures(failure("verify-fail", { issues: [5, 6, 7], evidence: ["issue-5", "attempt-9"] })),
    openWork: [],
    decisions: [{ key: diag.key, fingerprint: diag.fingerprint }],
  });
  assert.equal(again.counts.byReason["rejected-unchanged"], 1);
  const open = selectProposals({ repository: REPO, failures: failures(failure("verify-fail")), openWork: [{ key: diag.key, origin: "human", priority: "P3" }] });
  assert.equal(open.counts.byReason["open-work"], 1);
});

test("review findings: flat fingerprint, own-issue evidence, every sub-cause, whole-class open work", () => {
  // 1. The fingerprint is the flat v1 hash; counters never change it.
  assert.equal(evidenceFingerprint(["issue-1", "pr-2", "attempt-3"]), evidenceFingerprint(["pr-2", "issue-1"]));
  assert.equal(evidenceFingerprint(["check-1"]), evidenceFingerprint(groupEvidence(["check-1"])));
  const a = { id: "revise-without-verify-fail", issues: [1, 2, 3], evidence: ["issue-1", "issue-2", "issue-3", "pr-10"] };
  const b = { id: "verify-fail-first", issues: [4, 5, 6, 7], evidence: ["issue-4", "issue-5", "issue-6", "issue-7"] };
  const cand = (extra = {}) => failure("rework", { issues: [1, 2, 3, 4, 5, 6, 7], subCauses: [a, b], evidence: ["issue-1", "issue-9"], ...extra });
  // 3. Both qualifying sub-causes become candidates, largest first.
  const out = selectProposals({ repository: REPO, slots: 5, failures: failures(cand()) });
  assert.deepEqual(out.proposals.map((p) => p.target.symbol), ["rework:verify-fail-first", "rework:revise-without-verify-fail"]);
  assert.ok(reconciles(out));
  // 2. A repair's evidence and fingerprint come from its own issues; an unrelated issue changes neither.
  const [big, small] = out.proposals;
  assert.deepEqual(small.evidence.issues, ["issue-1", "issue-2", "issue-3"]);
  const later = selectProposals({ repository: REPO, slots: 5, failures: failures(cand({ evidence: ["issue-1", "issue-9", "issue-10"] })) });
  assert.equal(later.proposals[1].fingerprint, small.fingerprint);
  const rejected = selectProposals({ repository: REPO, slots: 5, failures: failures(cand()), decisions: [{ key: big.key, fingerprint: big.fingerprint }] });
  assert.deepEqual(rejected.proposals.map((p) => p.target.symbol), ["rework:revise-without-verify-fail"]);
  assert.equal(rejected.counts.byReason["rejected-unchanged"], 1);
  // 4. Open work on the whole-class key keeps the class's repairs out.
  const classKey = proposalKey({ repository: REPO, detector: "failures", class: "rework", symbol: "rework" });
  const open = selectProposals({ repository: REPO, slots: 5, failures: failures(cand()), openWork: [{ key: classKey, origin: "human", priority: "P3" }] });
  assert.equal(open.counts.byReason["open-work"], 2);
});

test("every template ID has plain text and no ID list holds a counter", () => {
  const ids = new Set(["risk-low", "risk-medium", "revert-change"]);
  for (const t of [...Object.values(TEMPLATES), ...Object.values(SUB_TEMPLATES)]) for (const f of ["hypothesis", "acceptance", "risk", "rollback"]) ids.add(t[f]);
  for (const id of ids) assert.ok(typeof TEMPLATE_TEXT[id] === "string" && TEMPLATE_TEXT[id].length > 0, id);
  const g = groupEvidence(["attempt-1", "findings-2", "issue-3", "pr-4", "run:x"]);
  assert.deepEqual(g, { issues: ["issue-3"], prs: ["pr-4"], runs: ["run:x"], other: [] });
});

test("AC-4: budget gives slots to human work, then generated work, then new proposals", () => {
  const samples = ["a", "b", "c"].map((n) => mkSample({ file: `docs/${n}.md`, evidence: [`check-${n}`] }));
  const run = (openWork) => selectProposals({ repository: REPO, sources: [src("doc-links", samples)], openWork });
  const none = run([]);
  assert.equal(SLOT_LIMIT, 2);
  assert.deepEqual(none.budget, { slots: 2, human: 0, generated: 0, free: 2, selected: 2 });
  assert.equal(none.counts.byReason.capacity, 1);

  const one = run([{ key: "x".repeat(8), origin: "human", priority: "P3" }]);
  assert.deepEqual(one.budget, { slots: 2, human: 1, generated: 0, free: 1, selected: 1 });

  const mixed = run([{ key: "k1", origin: "generated", priority: "P3" }, { key: "k2", origin: "human", priority: "P3" }, { key: "k3", origin: "generated", priority: "P3" }]);
  assert.deepEqual(mixed.budget, { slots: 2, human: 1, generated: 1, free: 0, selected: 0 });

  const humans = run([{ key: "k1", origin: "human", priority: "P3" }, { key: "k2", origin: "human", priority: "P3" }, { key: "k3", origin: "generated", priority: "P3" }]);
  assert.deepEqual(humans.budget, { slots: 2, human: 2, generated: 0, free: 0, selected: 0 });

  // Full capacity: zero selected, every candidate is excluded with capacity.
  assert.equal(humans.proposals.length, 0);
  assert.equal(humans.counts.byReason.capacity, 3);
  assert.ok(reconciles(humans) && reconciles(mixed));

  // Work with another priority takes no P3 slot.
  assert.equal(run([{ key: "k1", origin: "human", priority: "P1" }]).budget.free, 2);

  // Repeated runs give identical output, also with the input in another order.
  const again = selectProposals({ repository: REPO, sources: [src("doc-links", [...samples].reverse())] });
  assert.equal(JSON.stringify(again), JSON.stringify(none));
});

test("AC-4: unknown evidence is excluded", () => {
  const out = selectProposals({
    repository: REPO,
    failures: failures(failure("report-missing", { cause: "unknown" }), failure("rework", { evidence: [] }), failure("ci-rerun")),
    sources: [src("doc-links", [mkSample({ evidence: [] })])],
    slots: 5,
  });
  assert.equal(out.counts.byReason["unknown-evidence"], 3);
  assert.deepEqual(out.proposals.map((p) => p.class), ["ci-rerun"]);
  assert.ok(reconciles(out));
});

test("AC-5: coverage-gap samples become proposals; unknown counts and incomplete sources do not", () => {
  const gap = mkSample({ detector: "coverage-gaps", cls: "complex-uncovered-branch", file: "scripts/x.mjs", symbol: "f", evidence: ["cc-12", "uncovered-2"] });
  const link = mkSample();
  const supp = mkSample({ detector: "eslint-suppressions", cls: "obsolete-suppression", file: "scripts/y.mjs", evidence: ["rule-a"] });
  const ok = selectProposals({
    repository: REPO,
    slots: 5,
    sources: [src("coverage-gaps", [gap], { unknown: { missing: 4, stale: 1, notInstrumented: 2 } }), src("doc-links", [link]), src("eslint-suppressions", [supp])],
  });
  assert.equal(ok.proposals.length, 3);
  assert.deepEqual(ok.coverage.sources.find((s) => s.id === "coverage-gaps").unknown, { missing: 4, notInstrumented: 2, stale: 1 });
  assert.equal(ok.counts.candidates, 3); // unknown counts never become candidates

  for (const bad of [{ complete: false }, { status: "partial" }, { status: "error" }]) {
    const out = selectProposals({ repository: REPO, slots: 5, sources: [src("coverage-gaps", [gap], bad), src("doc-links", [link])] });
    assert.deepEqual(out.proposals.map((p) => p.class), ["missing-local-target"]);
    assert.equal(out.counts.byReason["incomplete-scan"], 1);
    assert.ok(reconciles(out));
  }

  // A sample of another repository or one that fails validation is counted and never proposed.
  const odd = selectProposals({ repository: REPO, sources: [src("doc-links", [mkSample({ repository: "owner/other" }), { bad: true }])] });
  assert.equal(odd.proposals.length, 0);
  assert.equal(odd.counts.invalid, 2);
});

test("AC-6: a non-recurring failure is excluded; a single sample qualifies", () => {
  const out = selectProposals({
    repository: REPO,
    failures: failures(failure("ci-rerun", { recurring: false, affected: 2 })),
    sources: [src("doc-links", [mkSample()])],
  });
  assert.equal(out.counts.byReason["not-recurring"], 1);
  assert.deepEqual(out.proposals.map((p) => p.class), ["missing-local-target"]);
});

test("failure candidates come first in ranking order, then samples by class and key", () => {
  const out = selectProposals({
    repository: REPO,
    slots: 10,
    failures: failures(failure("ci-rerun"), failure("regression")),
    sources: [src("doc-links", [mkSample({ file: "docs/b.md" }), mkSample({ file: "docs/a.md" })])],
  });
  assert.deepEqual(out.proposals.map((p) => p.class), ["ci-rerun", "regression", "missing-local-target", "missing-local-target"]);
  const keys = out.proposals.slice(2).map((p) => p.key);
  assert.deepEqual(keys, [...keys].sort());
});

test("output holds only IDs and safe values", () => {
  const out = selectProposals({ repository: REPO, slots: 5, failures: failures(failure("rework")), sources: [src("doc-links", [mkSample()])] });
  const text = JSON.stringify(out);
  assert.ok(!/\/Users\/|\/home\/|https?:/.test(text));
  for (const p of out.proposals) for (const f of ["key", "hypothesis", "acceptance", "risk", "rollback", "fingerprint"]) assert.ok(ID.test(p[f]));
  assert.throws(() => selectProposals({ repository: "bad" }), /repository/);
  assert.throws(() => selectProposals({ repository: REPO, failures: { kind: "x" } }), /eva.failures/);
});

test("AC-7: proposalsCollector runs under runCollectors, charges take(), is partial on truncation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eva-proposals-"));
  try {
    const samples = ["a", "b", "c"].map((n) => mkSample({ file: `docs/${n}.md`, evidence: [`check-${n}`] }));
    const options = { repository: REPO, failures: failures(failure("rework")), sources: [src("doc-links", samples)], openWork: [{ key: "k1", origin: "human", priority: "P3" }], decisions: [] };
    const snapshot = { revision: "rev-1" };

    const ok = await runCollectors({ snapshot, collectors: [proposalsCollector(options)], storeDir: path.join(dir, "ok"), scratchRoot: path.join(dir, "s1") });
    assert.equal(ok.complete, true);
    assert.equal(ok.collectors[0].id, COLLECTOR_ID);
    assert.equal(ok.collectors[0].status, "ok");
    assert.equal(ok.collectors[0].coverage.records, 1 + 3 + 1);
    const report = JSON.parse(fs.readFileSync(path.join(dir, "ok", "report.json"), "utf8"));
    assert.equal(report.collectors[0].result.kind, PROPOSALS_KIND);

    const cut = await runCollectors({ snapshot, collectors: [proposalsCollector(options)], limits: { maxRecords: 2 }, storeDir: path.join(dir, "cut"), scratchRoot: path.join(dir, "s2") });
    assert.equal(cut.complete, false);
    assert.equal(cut.collectors[0].status, "partial");
    assert.deepEqual(cut.files, ["incomplete.json"]);

    // An aborted signal stops the reads.
    const ctl = new AbortController();
    ctl.abort();
    let taken = 0;
    proposalsCollector(options).run({ signal: ctl.signal, take: () => { taken++; return true; } });
    assert.equal(taken, 0);

    const code = fs.readFileSync(new URL("../scripts/eva/proposals.mjs", import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
    assert.ok(!/workflow\/lib\/engine|node:(net|http|https|fs|child_process)|\bfetch\s*\(/.test(code));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
