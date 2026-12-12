// The GitHub events the board's webhook listener acts on (server/webhook.ts) and `apm-flow webhook` subscribes a
// repository hook to (workflow/lib/webhook.mjs). One list, so the two cannot drift. Imports nothing from Node: the
// plugin bundle and the CLI both load this file.
export const WATCHED_EVENT_LIST = [
  "issues", "issue_comment", "label", "pull_request", "pull_request_review", "pull_request_review_comment",
  "pull_request_review_thread", "check_run", "check_suite", "status", "workflow_run",
];
