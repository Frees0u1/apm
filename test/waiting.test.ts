import assert from "node:assert/strict";
import { test } from "node:test";
import { issueWaiting, prWaiting, reasonKind, type QueuedJob } from "../shared/contracts.ts";

const job = (reasons: string[], over: Partial<QueuedJob> = {}): QueuedJob => ({ role: "implementer", phase: "revise", issue: 1, pr: 2, attempt: 1, at: null, reasons, selfClearing: false, ...over });

test("reasonKind reads admission's words", () => {
  assert.equal(reasonKind("capacity: 2 of 2 implementer slots busy"), "capacity");
  assert.equal(reasonKind("verifier not started: claude paused (quota)"), "quota");
  assert.equal(reasonKind("no implementer provider available (claude 5h 95%)"), "quota");
  assert.equal(reasonKind("held: #5 (spec)"), "held");
  assert.equal(reasonKind("deferred: #5"), "held");
  assert.equal(reasonKind("paused: release freeze"), "paused");
  assert.equal(reasonKind("already running: #5"), "queued");
});

test("PR waiting: conflict beats a queued job, which beats CI", () => {
  const jobs = [job(["capacity: 1 of 1 implementer slots busy"])];
  assert.equal(prWaiting({}), null);
  assert.equal(prWaiting({ checks: "pass" }), null);
  assert.equal(prWaiting({ checks: "pending" })?.label, "Waiting for CI");
  assert.equal(prWaiting({ checks: "pending", jobs })?.label, "Waiting for capacity");
  const both = prWaiting({ conflicting: true, checks: "pending", jobs });
  assert.equal(both?.label, "Conflict · queued");
  assert.equal(both?.tone, "danger");
  assert.match(both?.detail ?? "", /Merge conflict; Queued revise · capacity/);
  assert.equal(prWaiting({ conflicting: true })?.label, "Conflict");
});

test("PR waiting: several jobs name the most blocking reason, every job is in the detail", () => {
  const w = prWaiting({ jobs: [job(["capacity: full"]), job(["claude paused (quota)"], { role: "verifier", phase: null, selfClearing: true })] });
  assert.equal(w?.label, "Waiting for quota");
  assert.equal(w?.detail.split("\n").length, 2);
  assert.match(w?.detail ?? "", /resumes by itself/);
  assert.equal(prWaiting({ jobs: [job([])] })?.label, "Queued");
  assert.match(prWaiting({ jobs: [job([])] })?.detail ?? "", /waiting for a tick/);
});

test("issue waiting: pause beats a queued job, which beats the Start now refusal", () => {
  assert.equal(issueWaiting({}), null);
  const paused = issueWaiting({ paused: { text: "Paused by ann 2h ago" }, jobs: [job(["capacity: full"])], refusal: "held: #1 (x)" });
  assert.deepEqual([paused?.label, paused?.detail], ["Paused", "Paused by ann 2h ago"]);
  assert.equal(issueWaiting({ paused: { closing: true, text: "Closing, asked by ann 1m ago" } })?.label, "Closing");
  assert.equal(issueWaiting({ jobs: [job(["capacity: full"])], refusal: "held: #1 (x)" })?.label, "Waiting for capacity");
  assert.equal(issueWaiting({ refusal: "held: #1 (waiting on spec)" })?.label, "Held");
  assert.equal(issueWaiting({ refusal: "capacity: 2 of 2 implementer slots busy" })?.label, "Waiting for capacity");
  // Several reasons: the most blocking names the chip; a hold's own words never read as capacity.
  assert.equal(issueWaiting({ refusal: "paused: freeze; capacity: 2 of 2 implementer slots busy" })?.label, "Paused");
  assert.equal(issueWaiting({ refusal: "held: #1 (waiting on capacity)" })?.label, "Held");
  // A refusal that is no wait still says why on a touch screen, where a button tooltip never shows.
  const cant = issueWaiting({ refusal: "No checkout of acme/widgets on this host." });
  assert.deepEqual([cant?.label, cant?.detail], ["Can't start", "No checkout of acme/widgets on this host."]);
  assert.equal(issueWaiting({ refusal: "already running: #1 implementer (run r9)" })?.label, "Can't start");
});

test("PR waiting: a design draft waits for you, after a conflict or queued job and before CI, aged from designAge", () => {
  const w = prWaiting({ designAge: "3h", checks: "pending" });
  assert.equal(w?.label, "Design waits for you · 3h");
  assert.equal(w?.kind, "design");
  assert.match(w?.detail ?? "", /convert the draft to Ready for review/);
  assert.equal(prWaiting({ designAge: null }), null);
  assert.equal(prWaiting({ designAge: "3h", conflicting: true })?.label, "Conflict");
  assert.equal(prWaiting({ designAge: "3h", jobs: [job(["capacity: full"])] })?.label, "Waiting for capacity");
});
