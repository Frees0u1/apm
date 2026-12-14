// The PR card's progress line (shared/progress.ts, docs/architecture-v3 section 14).
import assert from "node:assert/strict";
import test from "node:test";
import { progressDetail, progressOf, progressParts } from "../shared/progress.ts";

const A = "a".repeat(40), B = "b".repeat(40);

test("progress: nothing from the engine means no line", () => {
  assert.equal(progressOf({}), null);
});

test("progress: plan, Reviewer x/y, handover with its self-review, CI, verifier and ready to approve", () => {
  const p = progressOf({
    planned: true,
    binding: { handovers: 2, lastHandoverHead: B, history: [{ what: "handover", head: A }, { what: "handover", head: B }], turn: null },
    review: { planned: 2, slots: [{ focus: "lease handling", providers: ["codex"], status: "returned" }, { focus: "docs", provider: "claude", status: "returned" }] },
  })!;
  assert.deepEqual(progressParts(p, { checks: "pass", verdict: "pass" }), ["Plan ✓", "Reviewer 2/2", "Handover #2 (self-review ✓)", "CI ✓", "Verifier ✓", "Ready to approve"]);
  assert.match(progressDetail(p), /Reviewer lease handling \(codex\): returned/);
  assert.match(progressDetail(p), /Self-review covered aaaaaaa\.\.bbbbbbb/);
  assert.match(progressDetail(p), /Implementer: standby/);
});

test("progress: a waiting reviewer holds the verifier and says how to skip; none planned is Reviewer —", () => {
  const waiting = progressOf({ planned: true, binding: { handovers: 1, lastHandoverHead: A, history: [{ what: "handover", head: A }], turn: { kind: "review-fix" } }, review: { planned: 2, slots: [{ focus: "x", status: "returned" }, { focus: "y", status: "running" }] } })!;
  const parts = progressParts(waiting, { checks: "pending", verdict: "pass" });
  assert.ok(parts.includes("Reviewer 1/2"));
  assert.ok(!parts.includes("Ready to approve"));
  assert.match(progressDetail(waiting), /approve the current head to skip them/);
  assert.match(progressDetail(waiting), /Self-review covered start\.\.aaaaaaa/);
  assert.match(progressDetail(waiting), /Implementer: running review-fix/);
  const skipped = progressOf({ review: { planned: 2, slots: [{ focus: "x", status: "returned" }, { focus: "y", status: "skipped" }] } })!;
  assert.deepEqual(progressParts(skipped, { checks: "none", verdict: null }), ["Reviewer 1/2 (1 skipped)"]);
  const none = progressOf({ planned: false, binding: { handovers: 0 }, stall: { reason: "15 turns spent" } })!;
  assert.deepEqual(progressParts(none, { checks: "fail", verdict: "fail" }), ["Plan …", "Reviewer —", "CI ✗", "Verifier ✗"]);
  assert.match(progressDetail(none), /stalled: 15 turns spent/);
});

test("progress: a waiting reviewer slot and a waiting verifier run say what they wait on (#635)", () => {
  const p = progressOf({
    review: { planned: 2, slots: [{ focus: "x", status: "returned" }, { focus: "y", status: "waiting", wait: { signal: "pr-merged", target: 623 } }] },
    runWaits: [{ role: "verifier", wait: { signal: "main-green", target: null } }],
  })!;
  assert.equal(p.reviewers!.slots[1].wait, "waiting on pr-merged #623");
  assert.equal(p.reviewers!.waiting, 1, "the open slot keeps the gate closed");
  assert.deepEqual(p.waiting, ["Verifier waiting on main-green"]);
  assert.match(progressDetail(p), /Reviewer y: waiting on pr-merged #623/);
  assert.match(progressDetail(p), /Verifier waiting on main-green/);
  assert.ok(progressParts(p, { checks: "pass", verdict: null }).includes("Verifier waiting on main-green"));
  assert.deepEqual(progressOf({ review: { planned: 1, slots: [{ status: "returned" }] } })!.waiting, []);
});

test("progress: a recorded wait says what it waits on, before standby", () => {
  const main = progressOf({ binding: { handovers: 1, wait: { signal: "main-green", target: null } } })!;
  assert.equal(main.implementer, "waiting on main-green");
  assert.match(progressDetail(main), /Implementer: waiting on main-green/);
  assert.equal(progressOf({ binding: { wait: { signal: "pr-merged", target: 623 } } })!.implementer, "waiting on pr-merged #623");
  assert.equal(progressOf({ binding: { wait: { signal: "pr-ci-finished", target: 9 } } })!.implementer, "waiting on pr-ci-finished #9");
  // An old-shape record reads the same.
  assert.equal(progressOf({ binding: { wait: { on: "issue-closed", issue: 5 } } })!.implementer, "waiting on issue-closed #5");
  assert.equal(progressOf({ binding: { wait: { on: "main-green" } } })!.implementer, "waiting on main-green");
});
