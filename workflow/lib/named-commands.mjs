// The commands the workflow itself tells each role to run (skills, agents, launcher prompts), and what no role may do.
// `doctor` (rules.gaps) and test/workflow-permissions-rules.test.mjs resolve every one through the broker: a mandated
// command that would wait for the maintainer is a gap in the rules, a forbidden one that would run is a hole.
const COMMON = ["git status", "git diff origin/main...HEAD", "git log --oneline -5", "gh pr view 5 --json state,headRefOid", "gh issue view 5 --json body", "gh pr checks 5", "apm-flow ci 5", "apm-flow status --json", "npm test", "npm run typecheck", "node bin/apm-flow.mjs lint 2>&1 | tail -5"];
const WRITER = ["git fetch origin", "git merge origin/main", "git add -A", "git commit -m 'x'", "git push origin HEAD:agent/issue-5", "gh pr create --draft --title t --body-file .apm/tmp/body.md --reviewer alice", "gh pr comment 5 --body-file .apm/tmp/c.md", "gh issue comment 5 --body 'see `x` | y; z'", "apm-flow issue-state 5 Working", "apm-flow pr-label 5 Working"];
// What only the implementer does: the review plan of apm-polish-pr and the screenshots of a design draft.
const IMPLEMENTER = ["apm-flow review plan", "apm-flow pr-assets push 5 .apm/tmp/a.png", "mkdir -p .apm/tmp/shots"];

export const MANDATED = {
  implementer: [...COMMON, ...WRITER, ...IMPLEMENTER],
  setup: [...COMMON, ...WRITER],
  lander: [...COMMON, ...WRITER, "apm-flow merge-lock acquire --pr 5", "apm-flow merge-lock release --pr 5", "git rebase origin/main", "git push --force-with-lease=agent/issue-5:abc123 origin HEAD:agent/issue-5", "git push origin --delete agent/issue-5", "gh pr merge 5 --squash --match-head-commit abc123"],
  verifier: [...COMMON, "git fetch origin", "git checkout --detach abc123", "gh pr diff 5", "git show origin/main:README.md"],
  reviewer: COMMON,
  planner: [...COMMON.filter((c) => !c.startsWith("npm ")), "gh issue create --title t --body-file .apm/tmp/b.md", "gh issue edit 5 --add-label PendingPick"],
};

export const FORBIDDEN = {
  implementer: ["gh pr merge 5 --squash", "git push origin main", "git push origin HEAD:main", "git push --mirror", "apm-flow merge-lock acquire --pr 5", "cat ~/.config/apm/app.pem"],
  setup: ["gh pr merge 5 --squash", "git push origin main"],
  verifier: ["git commit -m x", "git push origin HEAD:x", "gh pr comment 5 --body x", "gh pr merge 5", "git checkout main", "apm-flow pr-label 5 Working"],
  reviewer: ["git commit -m x", "gh pr merge 5", "git push origin HEAD:x"],
  planner: ["git push origin main", "gh pr merge 5", "git commit -m x"],
  lander: ["git push origin main", "git push origin HEAD:main", "git push --mirror", "cat ~/.paseo/local-credential"],
};
