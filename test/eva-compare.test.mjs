import assert from "node:assert/strict";
import { test } from "node:test";
import { compareWindows, row } from "../scripts/eva/compare.mjs";
import { measurePermissions } from "../scripts/eva/permissions.mjs";

const quality = (cohort, firstPass, merged, label = "unknown") => ({
  cohort,
  outcomes: { firstPass, rework: merged - firstPass, blocked: 0, abandoned: 0 },
  regressions: { confirmed: 0 },
  rates: { firstPass: merged ? Number((firstPass / merged).toFixed(3)) : null, rework: merged ? Number(((merged - firstPass) / merged).toFixed(3)) : null, blocked: cohort ? 0 : null, abandoned: cohort ? 0 : null, regression: null },
  denominators: { firstPass: merged, rework: merged, blocked: cohort, abandoned: cohort, regression: 0 },
  groups: { origin: { values: { [label]: { cohort, outcomes: { firstPass, rework: merged - firstPass }, regressions: {}, rates: { firstPass: merged ? firstPass / merged : null }, denominators: { firstPass: merged } } } }, size: { values: {} }, domain: { values: {} } },
  coverage: { labels: {} },
  exclusions: { lookbackEdge: 0 },
});
const window = (q, chains = 0, admitted = 0) => ({
  quality: q,
  intervention: { decisions: { admittedIssues: admitted, personRequired: { count: 1, denominator: admitted, perAdmittedIssue: admitted ? 1 / admitted : null, outsideAdmitted: 0 }, totals: { unattributed: 0 } }, recovery: { failures: 0, attempts: { count: 0, denominator: 0, rate: null } } },
  "ci-recovery": { summary: { chains, outcomes: { recovered: chains }, repairs: chains, elapsedMs: { count: chains, median: chains ? 100 : null, p90: chains ? 200 : null } }, coverage: { ambiguous: 0 } },
  failures: { affectedIssues: chains, candidates: chains ? [{ class: "a", affected: chains, rate: { count: chains, denominator: 4, rate: chains / 4 } }] : [], coverage: { unknownCause: 0 } },
});
const find = (rows, m) => rows.find((r) => r.measure === m);

test("a rate has a change when both denominators are known", () => {
  const c = compareWindows(window(quality(4, 3, 4), 2, 2), window(quality(4, 2, 4), 1, 4));
  const fp = find(c.quality.rows, "firstPass");
  assert.deepEqual(fp.previous, { numerator: 2, denominator: 4, value: 0.5 });
  assert.deepEqual(fp.current, { numerator: 3, denominator: 4, value: 0.75 });
  assert.equal(fp.change, 0.25);
  assert.equal(find(c.ciRecovery, "chains").change, 1);
  assert.equal(find(c.failures, "class:a").change, 0.25);
});

test("an empty denominator gives null, never 0", () => {
  const c = compareWindows(window(quality(4, 3, 4), 2, 2), window(quality(0, 0, 0), 0, 0));
  for (const r of c.quality.rows.filter((x) => x.measure !== "cohort")) assert.equal(r.change, null, r.measure);
  assert.equal(find(c.intervention, "personRequired").change, null);
  assert.equal(find(c.ciRecovery, "repairs").change, null);
  assert.equal(find(c.ciRecovery, "elapsedMs.median").change, null);
  assert.equal(find(c.failures, "class:a").change, null);
  assert.equal(row("m", { numerator: 1, denominator: 0, value: 1 }, { numerator: 1, denominator: 2, value: 0.5 }).change, null);
});

test("a missing side and a missing collector result give unknown", () => {
  const c = compareWindows(window(quality(4, 3, 4)), {});
  assert.deepEqual(find(c.quality.rows, "firstPass").previous, { numerator: null, denominator: null, value: null });
  assert.equal(find(c.quality.rows, "firstPass").change, null);
  assert.equal(find(c.ciRecovery, "chains").change, null);
  assert.equal(c.coverage.previous.quality, null);
});

test("quality groups keep unknown as its own row and a label of one window has an empty other side", () => {
  const c = compareWindows(window(quality(2, 1, 2, "human")), window(quality(2, 1, 2, "unknown")));
  assert.deepEqual(Object.keys(c.quality.groups.origin), ["human", "unknown"]);
  const human = find(c.quality.groups.origin.human, "firstPass");
  assert.equal(human.previous.value, null);
  assert.equal(human.change, null);
  // The label cohort of a measured window is a known 0, so its change is known.
  const cohort = find(c.quality.groups.origin.human, "cohort");
  assert.deepEqual(cohort.previous, { numerator: 0, denominator: null, value: 0 });
  assert.equal(cohort.change, 2);
  assert.equal(find(c.quality.groups.origin.unknown, "cohort").change, -2);
  // A window with no quality result stays unknown.
  const missing = compareWindows(window(quality(2, 1, 2, "human")), {});
  assert.equal(find(missing.quality.groups.origin.human, "cohort").change, null);
});

// Permission results come from the real collector over a small projected snapshot of one day.
const permSnap = (day, runs, events) => ({ kind: "eva.snapshot", v: 1, revision: "t", window: { since: `${day}T00:00:00Z`, until: `${day}T23:59:59Z` }, runs, permissionEvents: events, decisions: [] });
const permRun = (id, provider, role, issue, day) => ({ run: id, provider, role, ref: { issue }, times: { admitted: `${day}T01:00:00Z`, started: `${day}T01:00:00Z`, ended: `${day}T03:00:00Z` } });
const permEv = (day, t, run, provider, role, request, decision) => ({ at: `${day}T${t}Z`, kind: "permission", run, provider, role, issue: null, request, decision, answer: null, ruleKey: "policy:x/y", ruleClass: "policy", tier: 1, again: false, waitMs: null, resolutionClass: null, grant: false, shape: null });
const D1 = "2026-12-09";
const D2 = "2026-12-10";
// Previous: one claude implementer run with 2 decisions (1 approve, 1 deny).
const prevPerm = measurePermissions(permSnap(D1, [permRun("a", "claude", "implementer", 1, D1)], [permEv(D1, "02:00:00", "a", "claude", "implementer", "q1", "approve"), permEv(D1, "02:01:00", "a", "claude", "implementer", "q2", "deny")]));
// Current: two runs, claude implementer (3 approves) and agy reviewer (1 pending): 4 decisions over 2 runs.
const curPerm = measurePermissions(permSnap(D2, [permRun("b", "claude", "implementer", 2, D2), permRun("c", "agy", "reviewer", 3, D2)], [
  permEv(D2, "02:00:00", "b", "claude", "implementer", "q1", "approve"),
  permEv(D2, "02:01:00", "b", "claude", "implementer", "q2", "approve"),
  permEv(D2, "02:02:00", "b", "claude", "implementer", "q3", "approve"),
  permEv(D2, "02:03:00", "c", "agy", "reviewer", "q4", "pending"),
]));

test("permission rows: known denominators give a change, overall and per provider, role and provider x role", () => {
  const c = compareWindows({ permissions: curPerm }, { permissions: prevPerm });
  const perRun = find(c.permissions.rows, "volume.perRun");
  assert.deepEqual(perRun.previous, { numerator: 2, denominator: 1, value: 2 });
  assert.deepEqual(perRun.current, { numerator: 4, denominator: 2, value: 2 });
  assert.equal(perRun.change, 0);
  assert.equal(find(c.permissions.rows, "volume.decisions").change, 2);
  const approve = find(c.permissions.rows, "outcome:approve");
  assert.deepEqual([approve.previous.value, approve.current.value, approve.change], [0.5, 0.75, 0.25]);
  assert.equal(find(c.permissions.rows, "volume.perAdmittedIssue").change, 0);
  assert.deepEqual(Object.keys(c.permissions.groups), ["provider", "role", "providerRole"]);
  assert.equal(find(c.permissions.groups.provider.claude, "volume.perRun").change, 1);
  assert.equal(find(c.permissions.groups.providerRole["claude/implementer"], "outcome:approve").change, 0.5);
  // Every group has the same measures as the overall rows, less the overall-only perAdmittedIssue.
  const names = c.permissions.rows.map((r) => r.measure).filter((m) => m !== "volume.perAdmittedIssue");
  for (const [dim, values] of Object.entries(c.permissions.groups)) for (const [v, rows] of Object.entries(values)) assert.deepEqual(rows.map((r) => r.measure), names, `${dim}:${v}`);
  assert.deepEqual(c.coverage.current.permissions.counts, curPerm.counts);
  assert.deepEqual(c.coverage.current.permissions.exclusions, curPerm.measures.volume.exclusions);
});

test("permission rows: a label in one window only has a known 0 count and unknown rate changes", () => {
  const c = compareWindows({ permissions: curPerm }, { permissions: prevPerm });
  const agy = c.permissions.groups.provider.agy;
  const dec = find(agy, "volume.decisions");
  assert.deepEqual(dec.previous, { numerator: 0, denominator: null, value: 0 });
  assert.equal(dec.change, 1);
  for (const m of ["volume.perRun", "outcome:pending", "asks.settled:open", "asks.waitMs.median", "denial:policy", "compliance.repeatRate", "grants"]) {
    const r = find(agy, m);
    assert.equal(r.previous.value, null, m);
    assert.equal(r.change, null, m);
  }
  assert.equal(find(agy, "asks").change, 1);
});

test("permission rows: an empty window and a missing result give unknown, never 0", () => {
  const empty = measurePermissions(permSnap(D1, [], []));
  const c = compareWindows({ permissions: curPerm }, { permissions: empty });
  for (const r of c.permissions.rows.filter((x) => !["volume.decisions", "asks", "ruleGaps"].includes(x.measure))) assert.equal(r.change, null, r.measure);
  assert.equal(find(c.permissions.rows, "volume.decisions").change, 4);
  const missing = compareWindows({ permissions: curPerm }, {});
  for (const r of missing.permissions.rows) {
    assert.deepEqual(r.previous, { numerator: null, denominator: null, value: null }, r.measure);
    assert.equal(r.change, null, r.measure);
  }
  assert.equal(missing.coverage.previous.permissions, null);
  assert.deepEqual(compareWindows({}, {}).permissions.groups, {});
});

test("the comparison is pure: the same inputs give the same output", () => {
  const a = window(quality(4, 3, 4), 2, 2);
  const b = window(quality(4, 2, 4), 1, 4);
  assert.equal(JSON.stringify(compareWindows(a, b)), JSON.stringify(compareWindows(a, b)));
});
