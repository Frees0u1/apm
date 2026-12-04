# Landing: rebase, merge, post-merge

The agent that merges a PR also finishes everything after the merge. That agent is the lander (the apm-work-issue skill, phase land) or, in stand-alone use, the agent running apm-polish-pr. A maintainer's approval ([states.md](states.md) §3) is permission for every step below. The lander does not ask again.

## 1. Before the merge

1. **The approval covers the head.** `git fetch origin`. The PR's head (`origin/<branch>`) must be the approved commit: the newest Approve review's `commit_id` (`gh api repos/{owner}/{repo}/pulls/<pr>/reviews`), or for `/approve` the head it is newer than. If commits arrived after the approval, or a maintainer asked for a change after it, do not merge: make the requested change (if any) and continue at step 4.
2. **Rebase.** In the PR's worktree, with the branch checked out at the approved commit and no local changes, run `git rebase origin/<default>`. Commits that only merged the default branch in are dropped, and their conflicts come back while the PR's own commits are replayed.
   - A conflict resolved without changing behavior keeps the approval: both sides' changes are kept, nothing else is edited.
   - A conflict that needs a decision: `git rebase --abort`, then hand back `needs-user` with the question.
3. **Test** the rebased head with the full `commands.test`. Review once more if the default branch brought large changes next to the PR's code.
4. **A change beyond the rebase needs a new approval** (states.md §3.1). That includes fixing a test the rebase broke, a review finding, a behavior-changing conflict resolution, and a change a maintainer asked for after approving. Commit it and push it (as in step 5 if you rebased, else a plain push), post `<!-- apm:awaiting-approval -->` listing every change since the approval, and hand back `awaiting-approval` without merging.
5. **Push** only when the rebase moved the head: `git push --force-with-lease=<branch>:<approved commit> origin HEAD:<branch>`. The lease names the approved commit, so the push fails if anything else arrived. On a rejected push, start again at step 1.
6. **Merge.** If the repository has required checks, wait for them on the rebased head: `gh pr checks <pr> --watch --required`. A failing check is a failing test (step 4). Update the PR body to its final state (`gh api -X PATCH repos/{owner}/{repo}/pulls/<pr> -f body=…`). Then, as its own command, run `gh pr merge <pr> --squash --delete-branch --match-head-commit <rebased head>`. GitHub refuses the merge if the head is not the commit that was tested.
7. **A pushed rebase that did not merge.** The approval names the old head, so on the next scan it is stale and nothing would move the PR. If the merge fails after the rebase was pushed, post `<!-- apm:awaiting-approval -->` ("rebased onto <default> at <sha>, not merged: <reason>; approve the rebased head") and hand back `awaiting-approval`.

Why rebase only here: during work and review, the branch's commits are what reviewers and the verifier refer to, so the branch is never rewritten and catches up by merging. Rebasing once, right before the merge, tests and merges the PR on top of the current default branch. The lease and `--match-head-commit` make sure nothing unseen gets in.

## 2. After the merge: the common flow

In this order:

1. **Branch.** `git ls-remote --heads origin <branch>` prints nothing. Otherwise run `git push origin --delete <branch>`.
2. **Deploy.** Only if `commands.deploy` is set. Run it only in the primary checkout, on the default branch, with no uncommitted changes: `git pull --ff-only`, then the command. Otherwise leave the primary checkout alone and hand back `needs-user` with "merged, not deployed: <reason>".
3. **Repository hook.** If `postMerge` is set, follow that file (section 3).
4. **Verify** each acceptance criterion in the real environment where possible. Mark each one as seen live, covered only by tests, or not verified, with the reason.
5. **Clean up** what the PR's work and this run created, and nothing the merge brought in:
   - temporary and test files outside the repository's committed tests: screenshots, scratch scripts, generated fixtures, temp directories, logs;
   - stashes, and processes or instances started for testing (dev servers, containers, test databases);
   - test data written to shared environments;
   - the worktree and the local branch. The headless dispatcher removes them after a `done` report. In an interactive run, remove them from the primary checkout: `git worktree remove <worktreeDir>/issue-<n>`, `git branch -D <branch>`, then `git worktree prune` and `git fetch --prune`.
6. **Close out** on the issue with `<!-- apm:done -->`: what was verified and how, which post-merge steps ran, what was cleaned up, and follow-ups. Close the issue if `Closes #<n>` did not, then remove its state label, in separate commands.

## 3. The repository hook: `postMerge`

A repository adds its own post-merge steps (deploy, smoke tests, cache purges, release notes) without changing the kit. `postMerge` in `.github/apm.yml` names a Markdown file in the repository, for example `.github/apm/post-merge.md`. The merging agent follows it, so the steps are written like a skill: numbered steps, the commands to run, and what counts as success. Keep them provider-neutral. They can call the repository's own scripts.

- **Source:** the file as merged on the default branch (`git show origin/<default>:<path>` after a fetch). A PR that changes the steps lands with its own new steps.
- **When:** after the deploy step (2.2), before verification. Steps that touch the primary checkout follow the deploy rules.
- **Limits:** the steps add to the kit's rules and never loosen them. A step never pushes to the default branch, approves anything or skips the cleanup.
- **Failure:** the PR is already merged, so never revert it on your own. Stop at the failed step, keep what it printed, still run the cleanup (2.5), and hand back `needs-user` with "merged, post-merge step <n> failed: <reason>". The blocker comment replaces the `apm:done` close-out, and the issue stays open in `Blocked`. Either comment lists every step and its outcome.
- **Missing file:** with `postMerge` set and the file absent on the default branch, hand back `needs-user` the same way. `apm-flow doctor` warns ahead of time when the file is missing from the checkout it runs in.

Example `.github/apm/post-merge.md`:

```markdown
# Post-merge steps

1. Purge the CDN cache: `scripts/purge-cdn.sh`. It prints `purged` on success.
2. Smoke test: `curl -fsS https://example.com/health` returns `ok`.
3. If the PR changed `api/`, add a line under "Unreleased" in `docs/api-changes.md` on a new branch and open a PR for it.
```
