// Which board lists a burst of webhook events may have changed: check-only bursts skip the issue list, and
// anything else (or nothing) refreshes both, an `issues` delivery included (a PR reads its linked issue's labels) (shared/contracts.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { webhookScopes } from "../shared/contracts.ts";

test("webhookScopes: check events skip the issue list", () => {
  assert.deepEqual(webhookScopes(["check_run"]), { issues: false, prs: true });
  assert.deepEqual(webhookScopes(["check_suite", "status", "workflow_run"]), { issues: false, prs: true });
});

test("webhookScopes: comments, labels and pull request events refresh both lists", () => {
  // issue_comment also fires on pull requests, and a label may sit on either.
  // A PR is Blocked or manual through its linked issue's labels, so an issues delivery moves PR cards too.
  assert.deepEqual(webhookScopes(["issues"]), { issues: true, prs: true });
  assert.deepEqual(webhookScopes(["issue_comment"]), { issues: true, prs: true });
  assert.deepEqual(webhookScopes(["label"]), { issues: true, prs: true });
  assert.deepEqual(webhookScopes(["pull_request", "pull_request_review", "pull_request_review_comment", "pull_request_review_thread"]), { issues: true, prs: true });
  assert.deepEqual(webhookScopes(["issues", "check_run"]), { issues: true, prs: true });
});

test("webhookScopes: unknown or missing events refresh both, so no list goes stale", () => {
  assert.deepEqual(webhookScopes([]), { issues: true, prs: true });
  assert.deepEqual(webhookScopes(["brand_new_event"]), { issues: true, prs: true });
});
