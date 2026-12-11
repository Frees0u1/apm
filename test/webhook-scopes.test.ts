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

const NONE = { issues: false, prs: false };
const BOTH = { issues: true, prs: true };
const PRS = { issues: false, prs: true };
const ISSUES = { issues: true, prs: false };

// Cards show GitHub's updated_at, which these bump, so each refetches its own list only (never the other one).
test("webhookScopes: assignments, milestones and locks refetch only their own list; a new label definition nothing", () => {
  for (const a of ["assigned", "unassigned", "milestoned", "demilestoned", "pinned", "unpinned", "locked", "unlocked"]) assert.deepEqual(webhookScopes([`issues.${a}`]), ISSUES, a);
  for (const a of ["assigned", "unassigned", "review_requested", "review_request_removed", "milestoned", "demilestoned", "locked", "unlocked", "auto_merge_enabled", "auto_merge_disabled", "enqueued", "dequeued"]) assert.deepEqual(webhookScopes([`pull_request.${a}`]), PRS, a);
  assert.deepEqual(webhookScopes(["pull_request_review_comment.created", "pull_request_review_thread.resolved"]), PRS);
  assert.deepEqual(webhookScopes(["label.created"]), NONE);
});

test("webhookScopes: card-changing actions refetch the lists they can move", () => {
  for (const a of ["opened", "edited", "closed", "reopened", "deleted", "transferred", "labeled", "unlabeled", "typed", "untyped"]) assert.deepEqual(webhookScopes([`issues.${a}`]), BOTH, a);
  assert.deepEqual(webhookScopes(["issue_comment.created"]), BOTH);
  assert.deepEqual(webhookScopes(["label.edited"]), BOTH);
  assert.deepEqual(webhookScopes(["label.deleted"]), BOTH);
  for (const a of ["opened", "closed", "reopened", "synchronize", "edited", "labeled", "ready_for_review", "converted_to_draft"]) assert.deepEqual(webhookScopes([`pull_request.${a}`]), PRS, a);
  assert.deepEqual(webhookScopes(["pull_request_review.submitted"]), PRS);
  assert.deepEqual(webhookScopes(["check_run.completed", "workflow_run.completed", "status"]), PRS);
});

test("webhookScopes: scopes of one burst are OR-ed; unknown or action-less entries refresh both lists", () => {
  assert.deepEqual(webhookScopes(["pull_request.assigned", "check_run.completed"]), PRS);
  assert.deepEqual(webhookScopes(["issues.assigned", "check_run.completed"]), BOTH);
  assert.deepEqual(webhookScopes(["label.created", "label.created"]), NONE);
  assert.deepEqual(webhookScopes(["issues.assigned", "issue_comment.created"]), BOTH);
  assert.deepEqual(webhookScopes(["issues.assigned", "issues"]), BOTH);
  assert.deepEqual(webhookScopes(["issues.assigned", "brand_new_event.created"]), BOTH);
});
