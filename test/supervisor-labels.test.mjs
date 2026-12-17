import assert from "node:assert/strict";
import { test } from "node:test";
import { pendingPermissions } from "../workflow/lib/engine/panel.mjs";
import { label } from "../workflow/lib/engine/permissions.mjs";
import { actorText, groupOf, runLabel } from "../shared/panel.ts";
import { ROLES } from "../shared/stats-view.mjs";

test("a supervisor ask is emitted as supervisor", () => {
  const lock = { permissions: { asks: { q1: { subject: "git fetch", rule: "r", pattern: null, at: null } }, seen: { q1: "pending" } } };
  const [p] = pendingPermissions([], lock);
  assert.equal(p.run, "supervisor");
  assert.equal(p.role, "supervisor");
});

test("a run or ask without an issue or PR names its role once", () => {
  assert.equal(label({ role: "supervisor", ref: null }), "supervisor");
  assert.equal(label({ role: "verifier", ref: { pr: 5 } }), "PR #5 verifier");
  assert.equal(label({ role: "implementer", ref: { issue: 7, pr: 9 } }), "#7 implementer");
  assert.equal(actorText(null, "supervisor"), "Supervisor");
  assert.equal(actorText({ issue: 3 }, "planner"), "#3 planner");
  assert.equal(runLabel(undefined, "supervisor", " \u00b7 "), "supervisor");
  assert.equal(runLabel({ pr: 5 }, "verifier", " \u00b7 "), "verifier \u00b7 PR #5");
});

test("stats roles and settings group use supervisor", () => {
  assert.equal(ROLES[0], "supervisor");
  assert.equal(groupOf("supervisor.provider"), "Roles and models");
});

test("closed decisions in the history keep their target before the question", async () => {
  const { formatDecision } = await import("../workflow/lib/engine/cli.mjs");
  const base = { id: "d-1", title: "Issue 12", ref: { issue: 12, pr: null }, question: "The implementer stopped: x." };
  assert.equal(formatDecision({ ...base, status: "dismissed", dismissed: { reason: "resolved" } }), 'd-1 dismissed: resolved · #12 "Issue 12": The implementer stopped: x.');
  assert.equal(formatDecision({ ...base, status: "superseded", supersededBy: "d-2" }), 'd-1 superseded by d-2 · #12 "Issue 12": The implementer stopped: x.');
  assert.match(formatDecision({ ...base, status: "answered", answer: { option: "retry", by: "maintainer" } }), /by maintainer · #12 "Issue 12": The implementer stopped/);
});
