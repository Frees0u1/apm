# CI status, `ci-fix` and `sync-main`

Read this file in a `ci-fix` or `sync-main` turn, and when a check on your PR is red.

## CI status (read, don't run)

- GitHub CI judges every push on the PR. Read a failure with `gh pr checks <pr>`. Read the failed run with `gh run view <run id> --log-failed`.
- Fix the cause in the worktree. Run the failing tests again on your machine. Commit and push the fix.
- Never weaken, skip or remove a check for a pass. Do not wait for checks that still run: hand over the PR.
- A failure can have a cause outside the change. Check the same check on the default branch with `gh run list --branch <default> --limit 3`. A check can read repository state and not code (a label check, an issue-type check). Fix the failure if the state of this issue causes it (its labels, its type).
- A check that looks flaky: run it once more with `gh run rerun <run id> --failed`. Say the rerun in your hand-back.
- Block in other cases. Block after three fix rounds with red checks too. Name the failing check and your tries in the block (read [blocked.md](blocked.md)).

## Turn `ci-fix`

Read the logs. Fix the cause. Run the failing tests again on your machine. Push the fix. A turn that ends with the same red failures, with no fix pushed and no check run again, stalls the issue.

## Turn `sync-main`

The engine could not merge the approved head. The turn quotes the words of GitHub (a conflict, or a branch that must be up to date).

1. Run `git fetch origin`. Run `git merge origin/<default>`. Never rebase the branch. Never force-push the branch.
2. Resolve each conflict. Keep the intent of both sides. Keep the entries of both sides in each append-only file that the repository rules name (for example `CHANGELOG.md`, when the repository keeps one).
3. Run the checks. Push the result. Complete the merge handover of steps 7 and 8 (the `git show --remerge-diff` result for the merge commit).
4. Hand back `awaiting-approval`. The engine checks the new head again, and the maintainer approves it again.

A conflict that needs a behavioral decision is a block.
