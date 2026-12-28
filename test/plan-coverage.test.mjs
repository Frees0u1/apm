import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { coverageProblems, issueOf, parseAcTable, parseDeviations, planAcIds, readPlanAcIds } from "../workflow/lib/plan-coverage.mjs";
import { planBlock } from "../workflow/lib/plan.mjs";

const table = (...rows) => `## Acceptance criteria\n\n| AC | Done in | Evidence |\n|---|---|---|\n${rows.join("\n")}\n`;
const IDS = ["AC-1", "AC-2"];

test("a partial row with a matching Deviations entry passes", () => {
  const body = `${table("| AC-1 | a.mjs | test: a |", "| AC-2 | b.mjs | partial, see known limits |")}\n## Deviations from the plan\n\n- AC-2: only half done, because the API has no field.\n\nCloses #5\n`;
  assert.deepEqual(coverageProblems({ body, planAcIds: IDS }), { problems: [], warnings: [] });
});

test("a partial row without a Deviations entry fails", () => {
  const body = `${table("| AC-1 | a.mjs | test: a |", "| AC-2 | b.mjs | Partial |")}\n## Deviations from the plan\n\n- AC-1: changed the name.\n`;
  const { problems } = coverageProblems({ body, planAcIds: IDS });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /AC-2 is not fully done .*row 2/);
});

test("a partial row with `Deviations: none` fails, also with no Deviations section", () => {
  for (const dev of ["## Deviations from the plan\n\nnone\n", "**Deviations from the plan**: none\n", ""]) {
    const body = `${table("| AC-1 | a | ok |", "| AC-2 | b | not done |")}\n${dev}`;
    const { problems } = coverageProblems({ body, planAcIds: IDS });
    assert.equal(problems.length, 1, dev);
    assert.match(problems[0], /AC-2/);
  }
});

test("not met and skipped count, a done row does not", () => {
  const body = table("| AC-1 | a | not met |", "| AC-2 | b | skipped |", "| AC-3 | c | done, tests pass |");
  assert.equal(coverageProblems({ body, planAcIds: null }).problems.length, 2);
});

test("a plan AC without a row fails", () => {
  const body = table("| AC-1 | a | ok |");
  assert.deepEqual(coverageProblems({ body, planAcIds: IDS }).problems, ["AC-2 of the plan has no row in the Acceptance criteria table"]);
});

test("AC-1 does not match AC-10, in a row or in Deviations", () => {
  const rows = coverageProblems({ body: table("| AC-10 | a | ok |"), planAcIds: ["AC-1"] });
  assert.equal(rows.problems.length, 1);
  const dev = `${table("| AC-1 | a | partial |")}\n## Deviations from the plan\n\n- AC-10: another case.\n`;
  assert.match(coverageProblems({ body: dev, planAcIds: ["AC-1"] }).problems[0], /AC-1 is not fully done/);
});

test("an unreadable plan is a warning, the partial-row check still runs", () => {
  const ok = coverageProblems({ body: table("| AC-1 | a | ok |"), planAcIds: null, planNote: "gh failed" });
  assert.deepEqual(ok.problems, []);
  assert.match(ok.warnings[0], /AC ids of the plan are unknown \(gh failed\)/);
  const bad = coverageProblems({ body: table("| AC-1 | a | partial |"), planAcIds: null });
  assert.equal(bad.problems.length, 1);
});

test("an old body with no table is a warning and no problem", () => {
  const r = coverageProblems({ body: "## Summary\n\nChange.\n\nCloses #1\n", planAcIds: IDS });
  assert.deepEqual(r.problems, []);
  assert.match(r.warnings[0], /no Acceptance criteria table/);
});

test("a partial row with no AC id in its first cell is a problem", () => {
  const { problems } = coverageProblems({ body: table("| first | a | partial |"), planAcIds: null });
  assert.match(problems[0], /names no AC id/);
});

test("the table and the Deviations section are found by a bold line, and the section ends at the next one", () => {
  const body = "**Acceptance criteria**\n\n| AC | Done in | Evidence |\n|---|---|---|\n| AC-1 | a | partial |\n\n**Deviations from the plan**\n\nnone\n\n**Corrections**\n\nAC-1 is mentioned here\n";
  assert.equal(parseAcTable(body).length, 1);
  assert.equal(parseDeviations(body).includes("Corrections"), false);
  assert.equal(coverageProblems({ body, planAcIds: null }).problems.length, 1);
});

test("planAcIds and issueOf", () => {
  assert.deepEqual(planAcIds({ ac: ["AC-1 first", "ac-2 second", "no id"] }), ["AC-1", "ac-2"]);
  assert.equal(issueOf("text\nCloses #12\n"), 12);
  assert.equal(issueOf("Refs #3 and later Closes #4"), 4);
  assert.equal(issueOf("nothing"), null);
});

const config = { maintainers: ["boss"], identity: "user", appSlug: "" };
const plan = { v: 1, size: "S", ac: ["AC-1 one", "AC-2 two"], nonGoals: [], paths: ["a.mjs"], review: { reviewers: [], why: "small" } };
const item = (body, login = "boss", at = "2026-01-01T00:00:00Z") => ({ body, at, login, bot: false });

test("readPlanAcIds reads the newest trusted plan, and every failure is a note", () => {
  const body = "Closes #7";
  const comment = `<!-- apm:plan -->\n${planBlock(plan)}`;
  assert.deepEqual(readPlanAcIds({ body, gh: { issueItems: () => [item(comment)] }, loadConfig: () => config }).ids, ["AC-1", "AC-2"]);
  assert.match(readPlanAcIds({ body, gh: { issueItems: () => [item(comment, "stranger")] }, loadConfig: () => config }).note, /no trusted plan/);
  assert.match(readPlanAcIds({ body, gh: { issueItems: () => [item("<!-- apm:plan -->\nno block")] }, loadConfig: () => config }).note, /invalid/);
  assert.match(readPlanAcIds({ body, gh: { issueItems: () => { throw new Error("network down\nmore"); } }, loadConfig: () => config }).note, /reading #7 failed: network down$/);
  assert.match(readPlanAcIds({ body: "no issue", gh: {}, loadConfig: () => config }).note, /no `Closes/);
});

test("apm-flow artifacts --body-file: a partial row fails (exit 1), an old body warns on stderr and prints ok", () => {
  const dir = path.join(process.cwd(), ".apm", "tmp", `plan-coverage-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const bin = path.resolve("bin/apm-flow.mjs");
    const cli = (text) => {
      const file = path.join(dir, "body.md");
      fs.writeFileSync(file, text);
      return spawnSync(process.execPath, [bin, "artifacts", "--body-file", file, "--base", "HEAD"], { encoding: "utf8" });
    };
    const bad = cli(table("| AC-1 | a | partial |"));
    assert.equal(bad.status, 1, bad.stderr);
    assert.match(bad.stdout, /AC-1 is not fully done/);
    assert.match(bad.stderr, /^warning: the AC ids of the plan are unknown/m);
    const old = cli("No table here.\n");
    assert.equal(old.status, 0, old.stderr);
    assert.equal(old.stdout.trim(), "ok");
    assert.match(old.stderr, /^warning: the PR body has no Acceptance criteria table/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("review-fix 1: bullets under the AC heading, then a bold section with a results table, give no AC rows", () => {
  const body = "## Acceptance criteria\n\n- AC-1 done\n- AC-2 done\n\n**Verification**\n\n| Suite | Result |\n|---|---|\n| unit | 3 skipped |\n";
  assert.equal(parseAcTable(body), null);
  const r = coverageProblems({ body, planAcIds: null });
  assert.deepEqual(r.problems, []);
  assert.match(r.warnings[0], /no Acceptance criteria table/);
});

test("review-fix 1: a table whose header is not `AC` is not read", () => {
  assert.equal(parseAcTable("## Acceptance criteria\n\n| Suite | Result |\n|---|---|\n| unit | skipped |\n"), null);
});

test("review-fix 2: a fenced example is skipped, for the table and for the Deviations section", () => {
  const example = "```md\n## Acceptance criteria\n\n| AC | Done in | Evidence |\n|---|---|---|\n| AC-9 | x | partial |\n\n## Deviations from the plan\n\nnone\n```\n";
  const body = `${example}\n${table("| AC-1 | a | ok |", "| AC-2 | b | partial |")}\n## Deviations from the plan\n\n- AC-2: half done.\n`;
  assert.deepEqual(coverageProblems({ body, planAcIds: IDS }).problems, []);
  assert.equal(parseAcTable(example), null);
  assert.equal(parseDeviations(example), "");
});

test("review-fix 3: an entry on the same line as the bold label counts", () => {
  const body = `${table("| AC-1 | a | ok |", "| AC-2 | b | partial |")}\n**Deviations from the plan**: AC-2 is partial because the API lacks the field.\n\n**Corrections**\n\nnone\n`;
  assert.deepEqual(coverageProblems({ body, planAcIds: IDS }).problems, []);
  assert.equal(coverageProblems({ body: body.replace("AC-2 is partial", "it is partial"), planAcIds: IDS }).problems.length, 1);
});

test("review-fix 3: a bold `**AC-2**` line inside Deviations is content", () => {
  const body = `${table("| AC-1 | a | partial |")}\n**Deviations from the plan**\n\n**AC-1**\nonly half done\n`;
  assert.deepEqual(coverageProblems({ body, planAcIds: ["AC-1"] }).problems, []);
});

test("review-fix 4: a recognized table with no data rows gives a missing-row problem per plan AC", () => {
  const body = "## Acceptance criteria\n\n| AC | Done in | Evidence |\n|---|---|---|\n\nCloses #1\n";
  assert.deepEqual(parseAcTable(body), []);
  assert.equal(coverageProblems({ body, planAcIds: IDS }).problems.length, 2);
  assert.deepEqual(coverageProblems({ body, planAcIds: null }).problems, []);
});

test("self-review: a prose line that starts like the label does not hide the real Deviations section", () => {
  const body = `Deviations from the plan are listed below.\n\n${table("| AC-1 | a | partial |")}\n## Deviations from the plan\n\n- AC-1: half done.\n`;
  assert.deepEqual(coverageProblems({ body, planAcIds: ["AC-1"] }).problems, []);
});
