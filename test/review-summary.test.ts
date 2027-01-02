import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyCheck, hasAttentionCheck, orderSummaryChecks, verdictSummaryDisplay } from "../client/review-summary.ts";

const check = (name: string, state: string) => ({ name, state });

test("classifyCheck splits failing, passing and running like the server rollup", () => {
  for (const s of ["failure", "error", "timed_out", "cancelled", "action_required", "startup_failure"]) assert.equal(classifyCheck(s), "failing", s);
  for (const s of ["success", "pass", "neutral", "skipped", "SUCCESS"]) assert.equal(classifyCheck(s), "passing", s);
  for (const s of ["pending", "in_progress", "queued", "stale", "", "unknown-word"]) assert.equal(classifyCheck(s), "running", s);
});

test("hasAttentionCheck is false only when every check passed and the PR rollup is not fail or pending", () => {
  const passed = [check("a", "success"), check("b", "skipped")];
  assert.equal(hasAttentionCheck(passed, "pass"), false);
  assert.equal(hasAttentionCheck([], "pass"), false);
  assert.equal(hasAttentionCheck(passed, "fail"), true);
  assert.equal(hasAttentionCheck(passed, "pending"), true);
  assert.equal(hasAttentionCheck([...passed, check("c", "failure")], "pass"), true);
  assert.equal(hasAttentionCheck([...passed, check("c", "in_progress")], "pass"), true);
});

test("orderSummaryChecks puts failing first, then running, then passing, and keeps the order inside a group", () => {
  const ordered = orderSummaryChecks([
    check("p1", "success"), check("r1", "queued"), check("f1", "failure"), check("p2", "neutral"), check("f2", "timed_out"), check("r2", "in_progress"),
  ]);
  assert.deepEqual(ordered.map((c) => c.name), ["f1", "f2", "r1", "r2", "p1", "p2"]);
});

const report = (status: string, body = "") => `<!-- apm:report -->\n<!-- apm:verifier -->\n${body}\n\n\`\`\`apm-report\n{"v":1,"role":"verifier","status":"${status}","head":"abc"}\n\`\`\`\n`;

test("verdict: a bare word shows once, as a localized status only when the facts box has no Verifier chip", () => {
  assert.equal(verdictSummaryDisplay("pass", true), null);
  assert.deepEqual(verdictSummaryDisplay("pass", false), { kind: "status", key: "review.verdict.pass" });
  assert.deepEqual(verdictSummaryDisplay("**Fail**", false), { kind: "status", key: "review.verdict.fail" });
  assert.equal(verdictSummaryDisplay("none", true), null);
  assert.equal(verdictSummaryDisplay("  ", false), null);
  assert.equal(verdictSummaryDisplay(null, false), null);
});

test("verdict: a passing report without findings adds nothing the chip does not say", () => {
  const text = report("pass", "## Verdict: pass\n\n### Blocking\n\n- none\n\n### Nits\n\n- none");
  assert.equal(verdictSummaryDisplay(text, true), null);
  assert.deepEqual(verdictSummaryDisplay(text, false), { kind: "status", key: "review.verdict.pass" });
});

test("verdict: a passing report with nits shows the findings, without the machine block", () => {
  const text = report("pass", "### Blocking\n\n- none\n\n### Nits\n\n- `client/a.ts:3` name is unclear");
  const shown = verdictSummaryDisplay(text, true);
  assert.equal(shown?.kind, "markdown");
  assert.ok(shown?.kind === "markdown" && shown.text.includes("name is unclear"));
  assert.ok(shown?.kind === "markdown" && !shown.text.includes("apm-report"));
});

test("verdict: a failing or needs-user report always shows", () => {
  const fail = verdictSummaryDisplay(report("fail", "### Blocking\n\n- the test is missing"), true);
  assert.equal(fail?.kind, "markdown");
  const asked = verdictSummaryDisplay(report("needs-user", "Which option do you want?"), true);
  assert.equal(asked?.kind, "markdown");
  assert.ok(asked?.kind === "markdown" && asked.text.includes("Which option"));
});

test("verdict: a custom comment shows as it is", () => {
  assert.deepEqual(verdictSummaryDisplay("Looks good, but check the phone layout.", true), { kind: "markdown", text: "Looks good, but check the phone layout." });
});
