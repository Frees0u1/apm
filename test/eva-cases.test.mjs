import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  CASES_KIND, CASE_KIND, CASE_VERSION, DEFAULT_HOLDOUT_PERCENT, EXCLUSION_REASONS, EXPECTED, SPLITS, caseId, freezeCases, groupKey, parseCase, serializeCase, splitOf, validateCase,
} from "../scripts/eva/experiments/cases.mjs";
import { sampleId } from "../scripts/eva/sample.mjs";

const OPTS = { home: "/Users/someone", hostname: "build-host-1" };
const PRIVACY = OPTS;
const REPO = "owner/name";
const ENV = { node: 22 };
const rev = (n) => String(n).repeat(40).slice(0, 40);
const R = [rev(1), rev(2), rev(3), rev(4)];
const AT = ["2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z", "2026-12-03T00:00:00Z", "2026-12-04T00:00:00Z"];

function sample(path, cls, r, over = {}) {
  const rec = {
    v: "1.0", kind: "eva.sample", source: "snapshot", domain: "backend", size: "M", repository: REPO,
    detector: { id: "doc-links", version: "0.1.0" }, class: cls, target: { path }, evidence: [],
    observation: { at: AT[r], revision: R[r] }, input: { kind: "eva.snapshot", v: 1 }, ...over,
  };
  rec.id = sampleId(rec);
  return rec;
}

const symSample = (path, symbol, cls, r, over = {}) => sample(path, cls, r, { target: { path, symbol }, ...over });

// Two findings (f, g) on a.mjs and on b.mjs. a.f is seen at revisions 0 and 1 and is gone at 2, where a.g shows the detector looked at a.mjs.
// b.f at 0 is gone at 2, where b.g is seen. a.g and b.g have no later revision.
const SAMPLES = [
  symSample("a.mjs", "f", "churn", 0),
  symSample("a.mjs", "f", "churn", 1),
  symSample("a.mjs", "g", "churn", 1),
  symSample("a.mjs", "g", "churn", 2),
  symSample("b.mjs", "f", "slow", 0, { evidence: ["issue-7"] }),
  symSample("b.mjs", "g", "slow", 2, { evidence: ["issue-7"] }),
];
const freeze = (over = {}) => freezeCases({ repository: REPO, environment: ENV, samples: SAMPLES, privacy: PRIVACY, ...over });
// The failure pairing tests use a check that replays every class: the `failures` entry of the source list has no class yet.
const ANY = () => null;
const detects = (r) => r.cases.filter((c) => c.expected === "detect");

function goodCase() {
  const r = freeze();
  return structuredClone(r.cases[0]);
}
const errorsOf = (rec) => {
  const r = validateCase(rec, OPTS);
  assert.equal(r.ok, false);
  return r.errors.join("\n");
};

test("AC-1: the module imports no engine code and reads no file, network, clock or process state", () => {
  const src = fs.readFileSync(new URL("../scripts/eva/experiments/cases.mjs", import.meta.url), "utf8");
  const specs = [...src.matchAll(/^import\s[^;]*?from\s*["']([^"']+)["']/gm)].map((m) => m[1]).sort();
  assert.deepEqual(specs, ["../../../server/github-privacy.mjs", "../failures.mjs", "../sample.mjs", "../snapshot.mjs", "./sources.mjs", "node:crypto"]);
  assert.doesNotMatch(src, /node:(fs|net|http|https|child_process|os)|\bfetch\(|Date\.now|new Date\(|process\.|import\(/);
  assert.doesNotMatch(src, /workflow\/lib/);
});

test("AC-2: a frozen case pins repository, base, environment, input and expected outcome, and passes validation", () => {
  const c = goodCase();
  assert.equal(c.repository, REPO);
  assert.match(c.base, /^[0-9a-f]{40}$/);
  assert.deepEqual(c.environment, { node: 22, detector: { id: "doc-links", version: "0.1.0" }, input: { kind: "eva.snapshot", v: 1 } });
  assert.equal(c.input.kind, "eva.sample");
  assert.deepEqual(EXPECTED, ["detect", "clean"]);
  assert.deepEqual(SPLITS, ["train", "holdout"]);
  assert.ok(EXPECTED.includes(c.expected) && SPLITS.includes(c.split));
  assert.equal(c.kind, CASE_KIND);
  assert.equal(freeze().kind, CASES_KIND);
  assert.equal(c.v, `${CASE_VERSION.major}.${CASE_VERSION.minor}`);
  assert.equal(validateCase(c, OPTS).ok, true);
  assert.deepEqual(parseCase(serializeCase(c), OPTS), c);
  assert.equal(caseId(c), c.id);
});

test("AC-2: validateCase rejects a missing field, free text, an unknown field and private content", () => {
  for (const field of ["repository", "base", "environment", "input", "expected", "pair", "group", "split", "source"]) {
    const c = goodCase();
    delete c[field];
    assert.match(errorsOf(c), new RegExp(`${field}`), field);
  }
  const c1 = goodCase();
  delete c1.environment.node;
  assert.match(errorsOf(c1), /environment\.node: missing/);
  const c2 = goodCase();
  c2.source = "a free text note";
  assert.match(errorsOf(c2), /source: bad-value/);
  const c3 = goodCase();
  c3.note = "x";
  assert.match(errorsOf(c3), /note: unknown-field/);
  const c4 = goodCase();
  c4.input.extra = "x";
  assert.match(errorsOf(c4), /input\.extra: unknown-field/);
  const c5 = goodCase();
  c5.input.path = "/Users/someone/x.mjs";
  assert.match(errorsOf(c5), /private-content \(home path\)|unsafe-path/);
  const c6 = goodCase();
  c6.source = "build-host-1";
  assert.match(errorsOf(c6), /private-content \(local hostname\)/);
  const c7 = goodCase();
  c7.environment.detector.version = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  assert.match(errorsOf(c7), /private-content \(credential\)/);
  const c8 = goodCase();
  c8.id = "0".repeat(32);
  assert.match(errorsOf(c8), /id: mismatch/);
  const c9 = goodCase();
  c9.pair = c9.id;
  assert.match(errorsOf(c9), /pair: self/);
  assert.match(errorsOf({ ...goodCase(), v: "2.0" }), /unsupported-major/);
  // Control: the unchanged case still passes.
  assert.equal(validateCase(goodCase(), OPTS).ok, true);
});

test("compatibility: a later minor version may add an ID-valued top-level field; the current minor may not", () => {
  const later = { ...goodCase(), v: `1.${CASE_VERSION.minor + 1}`, extra: "flag-1" };
  const r = validateCase(later, OPTS);
  assert.equal(r.ok, true);
  assert.equal(r.case.extra, "flag-1");
  assert.match(errorsOf({ ...later, extra: "free text here" }), /extra: free-text/);
  assert.match(errorsOf({ ...goodCase(), extra: "flag-1" }), /extra: unknown-field/);
});

test("AC-3 (#2940): freezeCases writes the class, 1.0 records without class stay valid, and the id does not change", () => {
  assert.equal(CASE_VERSION.minor, 1);
  const r = freeze();
  assert.ok(r.cases.every((c) => c.v === "1.1" && (c.class === "churn" || c.class === "slow")));
  const c = r.cases[0];
  assert.equal(validateCase(c, OPTS).ok, true);
  assert.equal(validateCase(c, OPTS).case.class, c.class);
  // A 1.0 record has no class: it validates and keeps its id.
  const v10 = { ...c, v: "1.0" };
  delete v10.class;
  const ok = validateCase(v10, OPTS);
  assert.equal(ok.ok, true);
  assert.equal(ok.case.class, undefined);
  assert.equal(ok.case.id, c.id);
  assert.equal(caseId(v10), caseId(c));
  assert.match(errorsOf({ ...c, class: "free text" }), /class: bad-value/);
});

test("AC-3 (#2940): a failure case stores the class of its candidate", () => {
  const sha = "a".repeat(40);
  const ctrl = "b".repeat(40);
  const evidence = { records: [{ kind: "eva.revert", pr: 5, evidence: `sha:${ctrl}` }] };
  const r = freezeCases({ repository: REPO, environment: ENV, failures: [{ class: "regression", evidence: [`sha:${sha}`, "pr-5"] }], evidence, privacy: PRIVACY, canReplay: ANY });
  assert.equal(r.cases.length, 2);
  assert.ok(r.cases.every((c) => c.class === "regression"));
});

test("AC-3: each failure case has a paired clean control, and the counts reconcile", () => {
  const r = freeze();
  for (const c of r.cases) assert.equal(validateCase(c, OPTS).ok, true, c.id);
  const byId = new Map(r.cases.map((c) => [c.id, c]));
  for (const d of detects(r)) {
    const k = byId.get(d.pair);
    assert.equal(k.expected, "clean");
    assert.equal(k.pair, d.id);
    assert.equal(k.group, d.group);
    assert.equal(k.split, d.split);
    assert.equal(k.input.ref, d.input.ref);
  }
  // A is seen at revisions 0 and 1. The first later revision without A is 2 (B and C are seen there).
  const a1 = detects(r).find((c) => c.input.path === "a.mjs");
  assert.equal(a1.base, R[1], "the nearer observation holds the control");
  assert.equal(byId.get(a1.pair).base, R[2]);
  const { counts } = r;
  assert.equal(counts.candidates, SAMPLES.length);
  assert.equal(counts.byReason.duplicate, 1, "A at revision 0 shares its control with A at revision 1");
  assert.equal(counts.candidates, counts.cases + counts.excluded);
  assert.equal(counts.excluded, Object.values(counts.byReason).reduce((a, b) => a + b, 0));
  assert.equal(counts.cases, detects(r).length);
  assert.equal(counts.controls, counts.cases);
  assert.equal(counts.bySplit.train + counts.bySplit.holdout, r.cases.length);
  assert.deepEqual(Object.keys(counts.byReason), EXCLUSION_REASONS);
});

test("AC-3: an input with no proven control, no revision or no validity is excluded with a counted reason", () => {
  const bad = { ...sample("e.mjs", "churn", 0), size: "huge" };
  const leak = sample("f.mjs", "churn", 0, { source: "build-host-1" });
  const other = sample("g.mjs", "churn", 0, { repository: "owner/other" });
  const dup = symSample("a.mjs", "f", "churn", 0, { evidence: ["pr-9"] });
  const lone = sample("z.mjs", "churn", 3, { source: "lonely", observation: { at: AT[3], revision: R[3] } });
  const failures = { candidates: [{ class: "regression", issues: [1], evidence: ["issue-1", "pr-1"] }, { class: 5, issues: [] }] };
  const r = freeze({ samples: [...SAMPLES, bad, leak, other, dup, lone], failures });
  const reasons = (name) => r.exclusions.filter((x) => x.reason === name).length;
  assert.equal(reasons("invalid"), 2, "the bad sample and the bad candidate");
  assert.equal(reasons("private-content"), 1);
  assert.equal(reasons("other-repository"), 1);
  assert.equal(reasons("duplicate"), 2, "A at revision 0 shares its control with A at revision 1, and the copy repeats a case");
  assert.equal(reasons("no-revision"), 1);
  assert.equal(reasons("no-control"), r.counts.byReason["no-control"]);
  assert.ok(r.counts.byReason["no-control"] >= 1, "the lonely sample has no later revision of its source");
  assert.equal(r.counts.candidates, SAMPLES.length + 5 + 2);
  assert.equal(r.counts.candidates, r.counts.cases + r.counts.excluded);
  assert.ok(r.exclusions.every((x) => EXCLUSION_REASONS.includes(x.reason) && /^x-[0-9a-f]{16}$/.test(x.ref)));
});

test("AC-3: a failure candidate needs a sha: evidence ID, and a control comes from a revert record of its PR", () => {
  const sha = (n) => `sha:${rev(n)}`;
  const failures = [
    { class: "ci-unresolved", issues: [4], evidence: ["issue-4", "pr-4", sha(5)] },
    { class: "ci-repeated", issues: [8], evidence: ["issue-8", "pr-8", sha(6)] },
  ];
  const evidence = { records: [{ kind: "eva.revert", pr: 4, evidence: sha(7), at: "2026-12-05T00:00:00.000Z" }, { kind: "eva.regression", pr: 8, evidence: sha(9), at: "2026-12-05T00:00:00.000Z" }] };
  const r = freezeCases({ repository: REPO, environment: ENV, samples: [], failures, evidence, privacy: PRIVACY, canReplay: ANY });
  assert.equal(detects(r).length, 1, "only the candidate with a revert record has a control");
  const d = detects(r)[0];
  assert.equal(d.base, rev(5));
  assert.equal(d.input.kind, "eva.failure");
  assert.equal(r.cases.find((c) => c.id === d.pair).base, rev(7));
  assert.equal(r.counts.byReason["no-control"], 1);
  for (const c of r.cases) assert.equal(validateCase(c, OPTS).ok, true);
});

test("AC-4: failures linked by a sample id, a target and an issue or PR share one group and one split", () => {
  // A "z" finding on each path, at a later revision, shows that the detector looked at the path: it makes the control of the other findings.
  const sym = (path, symbol, r, over = {}) => symSample(path, symbol, "churn", r, over);
  const witness = (path, r, over = {}) => symSample(path, "z", "slow", r, over);
  const xf0 = sym("x.mjs", "f", 0);
  const xf2 = sym("x.mjs", "f", 2);
  const xg = sym("x.mjs", "g", 0);
  const xz = [symSample("x.mjs", "z", "churn", 1), symSample("x.mjs", "z", "churn", 3)];
  const m = symSample("m.mjs", "f", "slow", 0, { evidence: ["issue-5"] });
  const n = symSample("n.mjs", "f", "slow", 0, { evidence: ["issue-5"] });
  const w = symSample("w.mjs", "f", "slow", 0, { evidence: ["pr-3"] });
  const v = symSample("v.mjs", "f", "slow", 0, { evidence: ["pr-3"] });
  const lone = symSample("q.mjs", "f", "slow", 0);
  const witnesses = ["m.mjs", "n.mjs", "w.mjs", "v.mjs", "q.mjs"].map((p) => witness(p, 1));
  const r = freeze({ samples: [xf0, xf2, xg, ...xz, m, n, w, v, lone, ...witnesses] });
  const groupOf = (path, base, symbol) => detects(r).find((c) => c.input.path === path && (base == null || c.base === base) && (symbol == null || c.input.ref === sampleId(sym(path, symbol, 0))))?.group;
  assert.ok(groupOf("x.mjs", R[0], "f") && groupOf("x.mjs", R[2], "f"));
  assert.equal(groupOf("x.mjs", R[0], "f"), groupOf("x.mjs", R[2], "f"), "one sample id at two revisions");
  assert.equal(groupOf("x.mjs", R[0], "f"), groupOf("x.mjs", R[0], "g"), "one detector, class and path");
  assert.equal(groupOf("m.mjs"), groupOf("n.mjs"), "a shared issue");
  assert.equal(groupOf("w.mjs"), groupOf("v.mjs"), "a shared PR");
  assert.notEqual(groupOf("m.mjs"), groupOf("w.mjs"));
  assert.notEqual(groupOf("q.mjs"), groupOf("m.mjs"));
  const splitsByGroup = new Map();
  for (const c of r.cases) splitsByGroup.set(c.group, new Set([...(splitsByGroup.get(c.group) ?? []), c.split]));
  assert.ok(splitsByGroup.size >= 4);
  for (const [g, s] of splitsByGroup) assert.equal(s.size, 1, `group ${g} spans one split`);
  // Control: with several groups, the split is not constant, so the check can fail.
  const many = Array.from({ length: 40 }, (_, i) => splitOf(groupKey([`g${i}`])));
  assert.ok(many.includes("train") && many.includes("holdout"));
  // The same group always gives the same split, and 0 and 100 percent are the two ends.
  assert.equal(splitOf("g", { holdoutPercent: 0 }), "train");
  assert.equal(splitOf("g", { holdoutPercent: 100 }), "holdout");
  assert.equal(splitOf("g"), splitOf("g", { holdoutPercent: DEFAULT_HOLDOUT_PERCENT }));
  assert.throws(() => splitOf("g", { holdoutPercent: 101 }), /holdoutPercent/);
  assert.throws(() => freeze({ holdoutPercent: 1.5 }), /holdoutPercent/);
});

test("AC-5: two freezes of the same input, also in shuffled order, are byte-identical", () => {
  const failures = [
    { class: "ci-unresolved", issues: [4], evidence: ["issue-4", "pr-4", `sha:${rev(5)}`] },
    { class: "ci-repeated", issues: [8], evidence: ["pr-8", "issue-8", `sha:${rev(6)}`, `sha:${rev(7)}`] },
  ];
  const evidence = { records: [{ kind: "eva.revert", pr: 8, evidence: `sha:${rev(9)}`, at: "2026-12-05T00:00:00.000Z" }, { kind: "eva.revert", pr: 4, evidence: `sha:${rev(8)}`, at: "2026-12-05T00:00:00.000Z" }] };
  const junk = [{ nonsense: true }, undefined, symSample("a.mjs", "f", "churn", 0, { evidence: ["pr-9"] })];
  const run = (samples, f, ev) => JSON.stringify(freezeCases({ repository: REPO, environment: ENV, samples: [...samples, ...junk], failures: f, evidence: ev, privacy: PRIVACY, canReplay: ANY }));
  const a = run(SAMPLES, failures, evidence);
  assert.equal(run(SAMPLES, failures, evidence), a);
  assert.equal(a.length > 100, true);
  const ordered = (samples) => JSON.stringify(freezeCases({ repository: REPO, environment: ENV, samples, failures: [...failures].reverse(), evidence: { records: [...evidence.records].reverse() }, privacy: PRIVACY, canReplay: ANY }));
  assert.equal(ordered([...SAMPLES, ...junk]), ordered([...SAMPLES, ...junk].reverse()));
  assert.equal(ordered([...SAMPLES, ...junk]), a);
  // Control: a different input gives different bytes.
  assert.notEqual(run(SAMPLES.slice(1), failures, evidence), a);
});

test("a control needs the same detector to see another finding on the same path at the later revision", () => {
  const x = symSample("x.mjs", "f", "churn", 0);
  const control = (...later) => {
    const r = freeze({ samples: [x, ...later] });
    return { cases: detects(r).filter((c) => c.input.path === "x.mjs").length, reasons: r.counts.byReason };
  };
  // Control: the same detector sees another finding on x.mjs at revision 2.
  assert.equal(control(symSample("x.mjs", "g", "churn", 2)).cases, 1);
  // Only another path is seen: nothing shows that the detector looked at x.mjs.
  const otherPath = control(symSample("y.mjs", "g", "churn", 2));
  assert.deepEqual([otherPath.cases, otherPath.reasons["no-control"]], [0, 2]);
  // Only another detector, or another source, sees x.mjs.
  assert.equal(control(symSample("x.mjs", "g", "churn", 2, { detector: { id: "other", version: "1" } })).cases, 0);
  assert.equal(control(symSample("x.mjs", "g", "churn", 2, { source: "unknown" })).cases, 0);
  // The same finding at the later revision is no control.
  assert.equal(control(symSample("x.mjs", "f", "churn", 2), symSample("y.mjs", "g", "churn", 2)).cases, 0);
});

test("a failure candidate with more than one PR has no control, so no pair compares two unrelated revisions", () => {
  const sha = (n) => `sha:${rev(n)}`;
  const records = [{ kind: "eva.revert", pr: 4, evidence: sha(8), at: "2026-12-05T00:00:00.000Z" }];
  const two = { class: "ci-repeated", issues: [4, 8], evidence: ["issue-4", "issue-8", "pr-4", "pr-8", sha(1), sha(9)] };
  const one = { class: "ci-repeated", issues: [4], evidence: ["issue-4", "pr-4", sha(1)] };
  const run = (c) => freezeCases({ repository: REPO, environment: ENV, failures: [c], evidence: { records }, privacy: PRIVACY, canReplay: ANY });
  assert.equal(run(two).counts.byReason["no-control"], 1);
  assert.equal(run(two).cases.length, 0);
  assert.equal(detects(run(one)).length, 1, "control: one PR with its own revert record gives a pair");
});

test("a failure keeps its ref, case ids and split when a later window adds an issue to the candidate", () => {
  const sha = (n) => `sha:${rev(n)}`;
  const records = [{ kind: "eva.revert", pr: 4, evidence: sha(8), at: "2026-12-05T00:00:00.000Z" }];
  const freezeOf = (issues) => freezeCases({
    repository: REPO, environment: ENV, failures: [{ class: "ci-repeated", issues, evidence: ["pr-4", ...issues.map((i) => `issue-${i}`), sha(1)] }], evidence: { records }, privacy: PRIVACY, canReplay: ANY,
  });
  const a = detects(freezeOf([4]))[0];
  const b = detects(freezeOf([4, 12]))[0];
  assert.equal(a.input.ref, b.input.ref);
  assert.equal(a.id, b.id);
  assert.equal(a.pair, b.pair);
  assert.equal(a.split, b.split);
});

test("AC-2 (#2944): a sample of a detector that replay cannot run gives no case and a counted not-replayable exclusion", () => {
  assert.ok(EXCLUSION_REASONS.includes("not-replayable"));
  const other = SAMPLES.map((s) => sample(s.target.path, s.class, R.indexOf(s.observation.revision), { target: s.target, evidence: s.evidence, detector: { id: "review-outcomes", version: "0.1.0" } }));
  const r = freeze({ samples: other });
  assert.equal(r.cases.length, 0);
  assert.equal(r.counts.byReason["not-replayable"], r.exclusions.length);
  assert.ok(r.exclusions.length > 0 && r.exclusions.every((x) => x.reason === "not-replayable"));
  assert.equal(r.counts.candidates, r.counts.cases + r.counts.excluded);
  assert.ok(freeze().cases.length > 0, "a doc-links sample still gives cases");
});

test("AC-4 (#2942): coverage-gaps samples freeze into detect and clean cases, with no not-replayable exclusion", () => {
  const cov = SAMPLES.map((s) => sample(s.target.path, s.class, R.indexOf(s.observation.revision), { target: s.target, evidence: s.evidence, detector: { id: "coverage-gaps", version: "1.0-cc1" } }));
  const r = freeze({ samples: cov });
  assert.ok(r.cases.length > 0);
  assert.equal(r.counts.byReason["not-replayable"] ?? 0, 0);
  assert.ok(r.cases.every((c) => c.environment.detector.id === "coverage-gaps" && c.input.kind === "eva.sample"));
  assert.deepEqual(new Set(r.cases.map((c) => c.expected)), new Set(["detect", "clean"]));
});

test("AC-3 (#2944): a failure candidate with a sha: base is not-replayable while the failures entry replays no class", () => {
  const sha = `sha:${rev(5)}`;
  const records = [{ kind: "eva.revert", pr: 5, evidence: `sha:${rev(6)}` }];
  const args = { repository: REPO, environment: ENV, failures: [{ class: "regression", evidence: [sha, "pr-5"] }], evidence: { records }, privacy: PRIVACY };
  const r = freezeCases(args);
  assert.equal(r.cases.length, 0);
  assert.deepEqual(r.exclusions.map((x) => x.reason), ["not-replayable"]);
  assert.equal(freezeCases({ ...args, canReplay: ANY }).cases.length, 2, "the pairing code works when a class replays");
});

test("the freeze needs a repository and a Node major version from the caller", () => {
  assert.throws(() => freezeCases({ environment: ENV }), /repository/);
  assert.throws(() => freezeCases({ repository: REPO }), /environment\.node/);
  assert.deepEqual(freezeCases({ repository: REPO, environment: ENV }).counts.candidates, 0);
});
