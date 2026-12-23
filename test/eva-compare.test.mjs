import assert from "node:assert/strict";
import { test } from "node:test";
import { compareWindows, row } from "../scripts/eva/compare.mjs";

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

test("the comparison is pure: the same inputs give the same output", () => {
  const a = window(quality(4, 3, 4), 2, 2);
  const b = window(quality(4, 2, 4), 1, 4);
  assert.equal(JSON.stringify(compareWindows(a, b)), JSON.stringify(compareWindows(a, b)));
});
