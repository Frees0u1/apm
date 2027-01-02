// The By role · model section (client/stats-kpis.ts helpers, docs/design.md 8.2 item 4a).
import assert from "node:assert/strict";
import { test } from "node:test";
import { deliveryStatsSchema } from "../shared/stats.ts";
import { t, setLanguage } from "../client/i18n/index.ts";
import { labelWithDefinition, rateCell, roleCell, roleGroups, roleModelLabel, roleModelState, ROLE_COLUMNS, SMALL_SAMPLE, tipContent, type RoleKey, type RoleModelRow } from "../client/stats-kpis.ts";

const row = (o: Partial<RoleModelRow> & { role: RoleKey }): RoleModelRow => ({ provider: "claude", model: "opus", runs: 3, costUsd: 1.5, unpriced: false, ...o });
const heads = (role: RoleKey) => ROLE_COLUMNS[role].map((c) => t(`stats.rm.col.${c.id}`));

test("each role shows its own columns; the implementer has no regression rate", () => {
  assert.deepEqual(heads("planner"), ["Plans", "Cost", "Per plan", "First pass", "Rework"]);
  assert.deepEqual(heads("implementer"), ["PRs", "Merged", "Cost", "Per merged", "First pass", "Rework", "Revise"]);
  assert.deepEqual(heads("reviewer"), ["Reviews", "Cost", "Per finding", "Findings", "Per review"]);
  assert.deepEqual(heads("verifier"), ["Checks", "Cost", "Per block", "Blocking", "Fail rate"]);
  assert.deepEqual(heads("unknown"), ["Runs", "Cost"]);
  assert.ok(!ROLE_COLUMNS.implementer.some((c) => /regress/i.test(c.id)));
});

test("rate cell: the count below the threshold, the rate with n from it, a dash for no sample", () => {
  assert.equal(SMALL_SAMPLE, 5);
  assert.equal(rateCell({ rate: 2 / 3, n: 3 }), "2/3");
  assert.equal(rateCell({ rate: 0.8, n: 10 }), "80% · 10");
  assert.equal(rateCell({ rate: 0.8, n: 5 }), "80% · 5");
  assert.equal(rateCell({ rate: null, n: 0 }), "–");
  assert.equal(rateCell(undefined), "–");
  assert.equal(rateCell({ rate: 14 / 9, n: 9 }, true), "1.6 · 9");
});

test("cost cells: null is a dash, never $0.00; an unpriced row carries the star", () => {
  const cost = ROLE_COLUMNS.planner[1]!;
  const perPlan = ROLE_COLUMNS.planner[2]!;
  assert.equal(roleCell(cost, row({ role: "planner", costUsd: null })), "–");
  assert.equal(roleCell(perPlan, row({ role: "planner", costPerPlan: null })), "–");
  assert.equal(roleCell(cost, row({ role: "planner", costUsd: 12.5 })), "$12.50");
  assert.equal(roleCell(cost, row({ role: "planner", costUsd: 12.5, unpriced: true })), "$12.50*");
});

test("the row label reads the whole row and says when PRs are shared", () => {
  const r = row({ role: "implementer", model: "gpt-5", prs: 2, merged: 2, sharedPrs: 2, reviseRounds: 1, costPerMerged: 15.6, firstPass: { rate: 1, n: 2 }, rework: { rate: 0.5, n: 10 } });
  const label = roleModelLabel(r, t);
  assert.ok(label.startsWith("Implementer, claude gpt-5: "));
  for (const part of ["PRs 2", "merged 2", "estimated cost $1.50", "cost per merged PR $15.60", "first pass 100% from 2 samples", "rework 50% from 10 samples", "revise rounds 1", "2 PRs shared with another row"]) {
    assert.ok(label.includes(part), part);
  }
  assert.ok(!roleModelLabel({ ...r, sharedPrs: 0 }, t).includes("shared"));
  assert.ok(roleModelLabel(row({ role: "verifier", firstVerdictFail: { rate: null, n: 0 } }), t).includes("first-verdict Fail rate none"));
});

test("a partly priced cost is spoken as partly priced", () => {
  const label = roleModelLabel(row({ role: "implementer", costUsd: 31.2, unpriced: true, costPerMerged: 15.6 }), t);
  assert.ok(label.includes("estimated cost $31.20, partly priced"));
  assert.ok(label.includes("cost per merged PR $15.60, partly priced"));
  assert.ok(!roleModelLabel(row({ role: "implementer", costUsd: 31.2 }), t).includes("partly"));
});

test("Blocking: no verdict with a number is unknown, not 0; a partial count shows its coverage", () => {
  const blocking = ROLE_COLUMNS.verifier[3]!;
  const perBlock = ROLE_COLUMNS.verifier[2]!;
  const none = row({ role: "verifier", verifications: 8, blocking: 0, blockingN: 0, costPerBlocking: 0 });
  assert.equal(roleCell(blocking, none), "–");
  assert.equal(roleCell(perBlock, none), "–");
  assert.ok(roleModelLabel(none, t).includes("Blocking items none"));
  const some = row({ role: "verifier", verifications: 8, blocking: 3, blockingN: 2, costPerBlocking: 3.2 });
  assert.equal(roleCell(blocking, some), "3 (2/8)");
  assert.ok(roleModelLabel(some, t).includes("Blocking items 3, counted over 2 of 8 verifications"));
  assert.equal(roleCell(blocking, row({ role: "verifier", verifications: 8, blocking: 3, blockingN: 8 })), "3");
  assert.equal(roleCell(blocking, row({ role: "verifier", verifications: 8, blocking: 3 })), "3", "an older CLI with no blockingN: full coverage");
});

test("the compact line writes a sample count in brackets, so the joining dot is not a second figure", () => {
  const firstPass = ROLE_COLUMNS.planner[3]!;
  const r = row({ role: "planner", firstPass: { rate: 0.8, n: 10 } });
  assert.equal(roleCell(firstPass, r, true), "80% (10)");
  assert.equal(roleCell(firstPass, r), "80% · 10");
});

test("the section gate: no field is hidden, an empty array is empty, rows are rows", () => {
  assert.equal(roleModelState({}), "hidden");
  assert.equal(roleModelState({ byRoleModel: [] }), "empty");
  assert.equal(roleModelState({ byRoleModel: [row({ role: "planner" })] }), "rows");
});

test("the label carries the definition of the tip, and zh-CN has every key", () => {
  const label = labelWithDefinition("x", "byRoleModel", "7d", t);
  assert.ok(label.includes(tipContent("byRoleModel", "7d", t).denominator));
  setLanguage("zh-CN");
  try {
    assert.equal(t("stats.byRoleModel"), "按角色与模型");
    assert.match(roleModelLabel(row({ role: "reviewer", findingsPerReview: { rate: 1, n: 2 } }), t), /^评审，/);
  } finally { setLanguage("en"); }
});

test("roles appear in a fixed order, unknown last, and an empty role is left out", () => {
  const rows = [row({ role: "unknown" }), row({ role: "verifier" }), row({ role: "planner", model: "a" }), row({ role: "planner", model: "b" })];
  assert.deepEqual(roleGroups(rows).map((g) => [g.role, g.rows.map((r) => r.model)]), [["planner", ["a", "b"]], ["verifier", ["opus"]], ["unknown", ["opus"]]]);
  assert.deepEqual(roleGroups([]), []);
});

test("an older CLI sends no byRoleModel: the field is optional; an empty array parses", () => {
  const base = { window: { since: "a", until: "b" }, previous: { since: "a", until: "b", merged: 0, cycleMedianMs: null, cycleN: 0, firstPassRate: null, findingsPerPr: null }, merged: 0, cycleMedianMs: null, cycleN: 0, firstPassRate: null, findingsPerPr: null, change: { merged: null, cycleMedianMs: null, firstPassRate: null, findingsPerPr: null }, series: [], byAgent: [] };
  assert.equal(deliveryStatsSchema.safeParse(base).success, true);
  assert.equal(deliveryStatsSchema.parse(base).byRoleModel, undefined);
  assert.deepEqual(deliveryStatsSchema.parse({ ...base, byRoleModel: [] }).byRoleModel, []);
});
