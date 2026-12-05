# Landing: rebase, merge, post-merge

The agent that merges a PR also finishes everything after the merge. That agent is the lander (the apm-work-issue skill, phase land) or, in stand-alone use, the agent running apm-polish-pr. A maintainer's approval ([states.md](states.md) §3) is permission for every step below. The lander does not ask again.

**One command per shell call.** Run every `git`, `gh` and `apm-flow` command as its own call: never chain commands with `&&`, `;`, `||` or `|`, and never put a merge, a push or a deletion in a chain. A provider's permission rules (for example `Bash(gh:*)`) allow a call only when every command in it is allowed; a chain with anything else goes to the provider's approval check, which may refuse an irreversible step because it cannot see that the maintainer authorized it. **When a command is refused** by the permission system, do not retry it in another form or work around it: say so, with the exact command, in the report or comment you post next. Before the merge, a refused push or merge stops the run: if the rebase was already pushed, follow landing step 9 (post `apm:awaiting-approval`, hand back `awaiting-approval`); otherwise hand back `needs-user` with the command in `needs`. After the merge, a refused command is a failed post-merge step (landing section 2, "When a step fails") or, for a cleanup step such as removing a worktree or branch, a leftover listed in the close-out.

## 1. Before the merge

1. **The approval covers the head.** `git fetch origin`. The PR's head (`origin/<branch>`) must be a commit a maintainer approved after the newest phase marker: a maintainer's Approve review whose `commit_id` is that head (`gh api repos/{owner}/{repo}/pulls/<pr>/reviews`), or a maintainer's `/approve` newer than it. If the head moved after the approval (commits arrived, or an earlier land run pushed its rebase and stopped), or a maintainer asked for a change after it, do not merge: make the requested change (if any) and continue at step 6.
2. **Take the merge lock.** `apm-flow merge-lock acquire --pr <pr> --issue <n>` (no `--issue` for a stand-alone PR). One landing runs at a time per repository: a second lander waits here for its turn, so two landings never rebase onto, merge into or upgrade the same default branch at once. From here on, release it (`apm-flow merge-lock release --pr <pr>`) whenever the run ends: after the post-merge flow (section 2), and on every hand-back without a merge. If it exits 3 (another landing still holds it after the timeout), hand back `failed`: nothing changed, the approval stands, and the overseer retries.
3. **Repository pre-merge steps.** If `preMerge` is set, read that file from the default branch and follow it (section 4), before the rebase, so a hand-back from it leaves the approved head untouched. A repository whose merges change what running agents use (the workflow kit itself) holds the fleet here: `apm-flow merge-lock acquire --pr <pr> --issue <n> --fleet` stops `apm-flow spawn` and `apm-flow dispatch` and waits until no other agent in `agents.md` runs. If it exits 3 (agents still running), release the lock and hand back `failed`.
4. **Rebase.** In the PR's worktree, `git status --porcelain` prints nothing. Run `git reset --hard <approved commit>`, so the branch is exactly what was approved, then `git rebase origin/<default>`. Commits that only merged the default branch in are dropped, and their conflicts come back while the PR's own commits are replayed.
   - A conflict resolved without changing behavior keeps the approval: both sides' changes are kept, nothing else is edited. A conflict already resolved in an approved catch-up merge may be resolved the same way again.
   - A conflict that needs a decision: `git rebase --abort`, then hand back `needs-user` with the question.
5. **Test** the rebased head with the full `commands.test`. Review once more if the default branch brought large changes next to the PR's code.
6. **A change beyond the rebase needs a new approval** (states.md §3.1). That includes fixing a test the rebase broke, a review finding, a behavior-changing conflict resolution, and a change a maintainer asked for after approving. Commit it and push it with the lease against the head now on `origin/<branch>`: `git push --force-with-lease=<branch>:<that head> origin HEAD:<branch>` (the approved commit, or your rebase if you already pushed it). Pass the CI gate on the pushed head (`apm-flow ci <pr>` exits 0), restore the maintainer's review request (the approval removed it; [states.md](states.md) §1), then post `<!-- apm:awaiting-approval -->` listing every change since the approval, and hand back `awaiting-approval` without merging.
7. **Push** only when the rebase moved the head: `git push --force-with-lease=<branch>:<approved commit> origin HEAD:<branch>`. The lease names the approved commit, so the push fails if anything else arrived. On a rejected push, release the merge lock and start again at step 1.
8. **Merge.** Pass the CI gate on the rebased head: `apm-flow ci <pr>` exits 0 (green, or the repository has no CI). A failed check is a failing test (step 6). Update the PR body to its final state (`gh api -X PATCH repos/{owner}/{repo}/pulls/<pr> -f body=…`). Then, as its own command, run `gh pr merge <pr> --squash --match-head-commit <rebased head>`. GitHub refuses the merge if the head is not the commit that was tested. There is no `--delete-branch`: gh's local cleanup fails in a worktree after the merge succeeded, and section 2 deletes the remote branch. If the command exits non-zero, check `gh pr view <pr> --json state` before treating it as a failure: `MERGED` means it merged.
9. **A pushed rebase that did not merge.** The approval names the old head, so it is stale from now on and nothing would move the PR. Whenever the run ends after the rebase push without a merge (the merge was refused, the checks never finished, the run is stopping), restore the review request, post `<!-- apm:awaiting-approval -->` ("rebased onto <default> at <sha>, not merged: <reason>; approve the rebased head") and hand back `awaiting-approval`. If a headless land run is cut off before it can (a time or usage limit, a crash), the dispatcher posts that comment when it sees the head moved, and restores the request. A retried lander finds the moved head at step 1.

Why rebase only here: during work and review, the branch's commits are what reviewers and the verifier refer to, so the branch is never rewritten and catches up by merging. Rebasing once, right before the merge, tests and merges the PR on top of the current default branch. The lease and `--match-head-commit` make sure nothing unseen gets in.

Branch protection that dismisses stale approvals, or that requires approval of the most recent push, may drop the approval on the rebase push. The merge is then refused and step 9 asks for approval of the rebased head, so such a repository pays one more approval whenever the default branch moved.

### Stand-alone approved PRs

A ready, same-repository PR targeting the default branch without an issue branch enters the same land queue once a maintainer approves its current head. Forks, drafts, PRs still marked Working, and PRs with changes requested do not enter via this path. An overseer or dispatcher gives the lander the real head and base branch names and the full approved SHA.

Work in a separate detached worktree at the approved head. Fetch `refs/pull/<pr>/head` and check that it still resolves to the approved full SHA before starting. Use the PR's actual base branch, push `HEAD` back to its actual head branch with the lease against the approved SHA, and run `apm-flow ci <pr> --head <rebased-sha>` before the pinned merge. If the rebase cannot preserve behavior or the merge stops after pushing, ask for fresh approval on the PR. Run repository post-merge steps for default-branch merges. Record the run with `apm-flow report start --pr <pr>` and report directly on the PR with `issue: null`. There is no issue to close or relabel.

## 2. After the merge: the common flow

In this order:

1. **Branch.** If `git ls-remote --heads origin <branch>` prints the branch, run `git push origin --delete <branch>`.
2. **Deploy.** If `commands.deploy` is empty, skip this step. Otherwise run it only in the primary checkout, on the default branch, with no uncommitted changes: `git pull --ff-only`, then the command. If it cannot run there, leave the primary checkout alone. Either way, a deploy that did not happen is a failed step ("merged, not deployed: <reason>").
3. **Repository hook.** If `postMerge` is set, follow that file (section 3).
4. **Verify** each acceptance criterion in the real environment where possible. Mark each one as seen live, covered only by tests, or not verified, with the reason.
5. **Clean up** what the PR's work and this run created, and nothing the merge brought in:
   - temporary and test files outside the repository's committed tests: screenshots, scratch scripts, generated fixtures, temp directories, logs;
   - stashes, and processes or instances started for testing (dev servers, containers, test databases);
   - test data written to shared environments;
   - the worktree and the local branch. The headless dispatcher removes them after the land run. In an interactive run, remove them from the primary checkout: `git worktree remove <worktreeDir>/issue-<n>`, `git branch -D <branch>`, then `git worktree prune` and `git fetch --prune`.
6. **Release the merge lock:** `apm-flow merge-lock release --pr <pr>`, also when a step failed. A fleet hold ends with it, after the repository's own post-merge steps upgraded what the fleet uses.
7. **Close out** on the issue with `<!-- apm:done -->`: what was verified and how, which post-merge steps ran, what was cleaned up, and follow-ups. Close the issue if `Closes #<n>` did not, then remove its state label, in separate commands.

   **Exception: `/verify`.** When the issue body or a maintainer comment has a line that is exactly `/verify` ([states.md](states.md) section 1.2), do not close it (reopen it if the merge already closed it through `Closes #<n>`). List what is still to verify in the `apm:done` comment, run `apm-flow issue-state <n> Verifying` and report `done`; the issue stays open until someone confirms the check. If the repository has no `Verifying` label, close it as usual and say in the comment that the check is left to the maintainer.

**When a step fails** (deploy or the hook): the PR is merged, so never revert it on your own. Skip the remaining deploy and hook steps, keep what the failed one printed, and still verify what you can and clean up. Then post `<!-- apm:needs-user -->` on the issue instead of `apm:done`, with every step and its outcome, what failed and why, and what the maintainer must do. Close the issue if the merge did not, and leave it closed without a state label. No agent resumes it, because the dispatcher only resumes open issues: the maintainer finishes or reruns the step. Hand back `needs-user`.

## 3. The repository hook: `postMerge`

A repository adds its own post-merge steps (deploy, smoke tests, cache purges, release notes) without changing the kit. `postMerge` in the shared `.github/apm.example.yml` names a Markdown file committed in the repository, for example `.github/apm/post-merge.md`. The merging agent follows it, so the steps are written like a skill: numbered steps, the commands to run, and what counts as success. Keep them provider-neutral. They can call the repository's own scripts.

- **Source:** the file as merged on the default branch: `git fetch origin`, then `git show origin/<default>:<path>`. A PR that changes the steps lands with its own new steps.
- **When:** after the deploy step (section 2, step 2), before verification. Steps that touch the primary checkout follow the deploy rules.
- **Limits:** the steps add to the kit's rules and never loosen them. A step never pushes to the default branch, approves anything or skips the cleanup.
- **Failure:** stop at the failed step and follow "When a step fails" in section 2: "merged, post-merge step <n> failed: <reason>".

When a merge renames the global npm package that supplies `apm-flow`, remove the previous package before installing the replacement. Refresh any configured GitHub App wrapper paths because they are inside the installed package directory.

The APM repository's [post-merge steps](../../.github/apm/post-merge.md) update the board on the landing host when its files change. Git installs update through Paseo. Directory installs pull and reload from the configured plugin checkout. Paseo stages Git installs and updates with the build declared in `paseo-plugin.json`.
- **Missing file:** with `postMerge` set and the file absent on the default branch, that is a failed step too. `apm-flow doctor` warns ahead of time when the file is missing from the checkout it runs in.

Example `.github/apm/post-merge.md`:

```markdown
# Post-merge steps

1. Purge the CDN cache: `scripts/purge-cdn.sh`. It prints `purged` on success.
2. Smoke test: `curl -fsS https://example.com/health` returns `ok`.
3. If the PR changed `api/`, add a line under "Unreleased" in `docs/api-changes.md` on a new branch and open a PR for it.
```

## 4. The repository hook: `preMerge`

`preMerge` names a Markdown file, like `postMerge`, with the steps the lander follows after taking the merge lock and before the rebase (section 1, step 3). Same source (the default branch), the same limits, and a missing file blocks the landing. Its usual job is to decide whether the merge changes what running agents use, and if so to hold the fleet with `apm-flow merge-lock acquire --pr <pr> --issue <n> --fleet`. The repository's `postMerge` steps then upgrade the machine (the CLI, skills, labels) before section 2 releases the lock. Without that, a merge can change the CLI's config schema or the report envelope under agents that are still running: the installed CLI rejects the merged config, and reports written by the old rules are refused.

The APM repository's [pre-merge steps](../../.github/apm/pre-merge.md) hold the fleet when a PR changes the CLI, the workflow library, skills, agents, the package or the shared labels.

## 5. Formal releases

APM’s formal releases use plain SemVer `X.Y.Z`. The release line starts at `0.6.0`; the next release is the next patch in the latest released line. Only the GitHub repository owner may authorize the next minor (`X.(Y+1).0`) by submitting an Approve review on its release PR with the exact body `/release-minor X.Y.0` for the proposed version. The usual head approval rules still apply. A major bump requires a change to this policy.

A release PR bumps the npm version and moves the Unreleased notes into the matching CHANGELOG section. PR CI validates the version sequence against the base’s release tags and verifies the board installs from a Git source and reaches `running` in a throwaway Paseo daemon. APM pre-merge checks the owner’s authorization for a minor bump. The Release workflow checks that authorization again, verifies the resolved release commit installs from Git and reaches `running`, and then tags the merged version-bump commit. A repeat run can publish its existing correct tag. The commit at that tag packs as the plain release version; subsequent main builds carry the release line, commit count and short hash.
