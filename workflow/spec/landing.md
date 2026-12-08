# Landing: lock, rebase, merge, clean up

The lander (the apm-work-issue skill, phase land) or, in stand-alone use, the agent running apm-polish-pr merges an approved PR and cleans up after it. Landing does nothing else: it runs no tests, no deploy, no repository pre- or post-merge steps, and never waits for other agents. A maintainer's approval ([states.md](states.md) §3) is permission for every step below. The lander does not ask again.

Its steps: take the merge lock for the PR's base, rebase, read the checks until the required ones pass, merge, clean up (remote branch, worktree, labels, the issue), release the lock and report `done`. The engine then records the merge (section 3).

**One command per shell call.** Run every `git`, `gh` and `apm-flow` command as its own call: never chain commands with `&&`, `;`, `||` or `|`, and never put a merge, a push or a deletion in a chain. A provider's permission rules (for example `Bash(gh:*)`) allow a call only when every command in it is allowed; a chain with anything else is judged by the permission broker part by part and the strictest part decides, so one unclear command holds up the whole chain ([permissions.md](permissions.md)). **When a command is refused** by the permission system, do not retry it in another form or work around it: say so, with the exact command, in the report or comment you post next. Before the merge, a refused push or merge stops the run: if the rebase was already pushed, follow step 8 (post `apm:awaiting-approval`, hand back `awaiting-approval`); otherwise hand back `needs-user` with the command in `needs`. After the merge, a refused cleanup command is a leftover listed in the close-out.

## 1. Before the merge

1. **The approval covers the head.** `git fetch origin`. The PR's head (`origin/<branch>`) must be a commit a maintainer approved after the newest phase marker: a maintainer's Approve review whose `commit_id` is that head (`gh api repos/{owner}/{repo}/pulls/<pr>/reviews`), or a maintainer's `/approve` newer than it. If the head moved after the approval (commits arrived, or an earlier land run pushed its rebase and stopped), or a maintainer asked for a change after it, do not merge: make the requested change (if any) and continue at step 5.
2. **Take the merge lock** for the PR's base: `apm-flow merge-lock acquire --pr <pr> --base <base>` (`--base` defaults to the clone's default branch, `origin/HEAD`, else `main`). The lock only orders landers on the same base, so two landings never rebase onto or merge into the same branch at once; it never waits for implementers, verifiers or other running agents. From here on, release it (`apm-flow merge-lock release --pr <pr> --base <base>`) whenever the run ends: after the cleanup (section 2), and on every hand-back without a merge. If it exits 3 (another landing still holds it after the timeout), hand back `failed`: nothing changed, the approval stands, and the overseer retries.
3. **Rebase.** In the PR's worktree, `git status --porcelain` prints nothing. Run `git reset --hard <approved commit>`, so the branch is exactly what was approved, then `git rebase origin/<default>`. Commits that only merged the default branch in are dropped, and their conflicts come back while the PR's own commits are replayed.
   - **More than 5 conflicted files:** a light-tier lander does not resolve large rebases. Run `git rebase --abort`, release the merge lock, and hand back `escalate` naming the conflicted file count and list in the details/summary; the issue stays unblocked and the engine automatically queues an escalated lander (`escalated: true`) on the PR/issue's latest implementer provider/model/thinking (or implementer `modelChoice` fallback when no prior implementer run exists). An already-escalated lander runs on the implementer's model and may resolve >5 mechanical conflicts (still aborting with `needs-user` if any conflict requires a behavioral decision); if it reports `escalate` again, the engine opens an overseer decision request instead of re-queueing.
   - A conflict resolved without changing behavior keeps the approval: both sides' changes are kept, nothing else is edited. A conflict already resolved in an approved catch-up merge may be resolved the same way again.
   - A conflict that needs a decision: `git rebase --abort`, then hand back `needs-user` with the question.
4. **Re-read** the rebased head. Never run the test suite; review the diff once more if the default branch brought large changes next to the PR's code.
5. **A change beyond the rebase needs a new approval** (states.md §3.1). That includes fixing a check the rebase broke, a review finding, a behavior-changing conflict resolution, and a change a maintainer asked for after approving. Commit it and push it with the lease against the head now on `origin/<branch>`: `git push --force-with-lease=<branch>:<that head> origin HEAD:<branch>` (the approved commit, or your rebase if you already pushed it). CI judges the pushed head; restore the maintainer's review request (the approval removed it; [states.md](states.md) §1), then post `<!-- apm:awaiting-approval -->` listing every change since the approval, and hand back `awaiting-approval` without merging.
6. **Push** only when the rebase moved the head: `git push --force-with-lease=<branch>:<approved commit> origin HEAD:<branch>`. The lease names the approved commit, so the push fails if anything else arrived. On a rejected push, release the merge lock and start again at step 1.
7. **Merge.** Read `gh pr checks <pr>` until the required checks pass on the rebased head (re-read while they run, up to ~30 minutes); never run `apm-flow ci`. A failed check is handled as a change beyond the rebase (step 5); checks still running at the bound mean hand back `failed` and the call-back resumes here. Update the PR body to its final state (`gh api -X PATCH repos/{owner}/{repo}/pulls/<pr> -f body=…`). Then, as its own command, run `gh pr merge <pr> --squash --match-head-commit <rebased head>`. GitHub refuses the merge when the required checks have not passed on the head: the branch ruleset is the final merge gate. There is no `--delete-branch`: gh's local cleanup fails in a worktree after the merge succeeded, and section 2 deletes the remote branch. If the command exits non-zero, check `gh pr view <pr> --json state` before treating it as a failure: `MERGED` means it merged.
8. **A pushed rebase that did not merge.** The approval names the old head, so it is stale from now on and nothing would move the PR. Whenever the run ends after the rebase push without a merge (the merge was refused, the checks never finished, the run is stopping), restore the review request, post `<!-- apm:awaiting-approval -->` ("rebased onto <default> at <sha>, not merged: <reason>; approve the rebased head") and hand back `awaiting-approval`. If a land run is cut off before it can (a time or usage limit, a crash), the engine retries the lander within its budget; the retried lander finds the moved head at step 1 and hands back `awaiting-approval`.

Why rebase only here: during work and review, the branch's commits are what reviewers and the verifier refer to, so the branch is never rewritten and catches up by merging. Rebasing once, right before the merge, merges the PR on top of the current default branch after its required checks pass. The lease and `--match-head-commit` make sure nothing unseen gets in.

Branch protection that dismisses stale approvals, or that requires approval of the most recent push, may drop the approval on the rebase push. The merge is then refused and step 8 asks for approval of the rebased head, so such a repository pays one more approval whenever the default branch moved.

### Stand-alone approved PRs

A ready, same-repository PR targeting the default branch without an issue branch enters the same land queue once a maintainer approves its current head. Forks, drafts, PRs still marked Working, and PRs with changes requested do not enter via this path. The engine's launcher gives the lander the real head and base branch names and the full approved SHA.

Work in a separate detached worktree at the approved head. Fetch `refs/pull/<pr>/head` and check that it still resolves to the approved full SHA before starting. Use the PR's actual base branch, push `HEAD` back to its actual head branch with the lease against the approved SHA, and read `gh pr checks <pr>` until the required checks pass on the rebased head before the pinned merge. If the rebase cannot preserve behavior or the merge stops after pushing, ask for fresh approval on the PR. Report on the PR with `issue: null`; the engine records the run. There is no issue to close or relabel.

## 2. After the merge: clean up

In this order:

1. **Branch.** If `git ls-remote --heads origin <branch>` prints the branch, run `git push origin --delete <branch>`.
2. **Worktree.** Remove what the PR's work and this run created, and nothing the merge brought in: temporary and test files outside the committed tests, stashes, processes started for testing, then the worktree and the local branch (`git worktree remove <worktreeDir>/issue-<n>`, `git branch -D <branch>`, `git worktree prune`, `git fetch --prune`, from the primary checkout).
3. **Release the merge lock:** `apm-flow merge-lock release --pr <pr> --base <base>`.
4. **Close out** on the issue with `<!-- apm:done -->`: the merged commit, what was cleaned up, and follow-ups. Close the issue if `Closes #<n>` did not, then remove its state label, in separate commands.
5. **Report** `done` (next `none`). The issue's agents are archived by the engine, not by the lander (section 3).

A cleanup step that fails never reverts the merge: list the leftover in the close-out and still report `done`.

## 3. What the engine does with a landing

When a lander's run ends with `done`, the engine asks GitHub for the PR's merge facts (`gh pr view <pr> --json state,mergeCommit,baseRefName,files,changedFiles`; a PR with more than 100 files lists them from the paginated `pulls/<pr>/files` API) on its next tick and:

- appends one `merged` event `{ repo, pr, issue, base, sha, files }` to `events.jsonl` and queues a `merged` signal (key `merged:pr-<pr>`) for the overseer and any other subscriber, once per PR and merged commit;
- archives the Paseo agents of the issue's (or the PR's) runs that have ended; live runs of other issues are untouched;
- when GitHub does not show the PR merged yet (a merge queue, auto-merge, API lag), looks again on the next ticks; after three checks it queues a `run:<run>:not-merged` signal instead of an event.

Anything that should follow a merge (upgrading the machine that runs the kit, a deploy) subscribes to `merged` events; it is not part of landing. The APM repository's [maintainer checklist](../../.github/apm/post-merge.md) lists the upgrade steps a maintainer runs by hand until such a flow exists. `commands.deploy` is kept for that flow; the lander never runs it.

## 4. What an approval authorizes

A maintainer's approval of a PR (an Approve review on its head commit, or the `approveCommand` after that commit on a PR a maintainer opened, with no later change request) authorizes the engine to start **one lander** for that PR and commit, and nothing beyond what follows. The lander's permissions come from the broker and the provider's own rules ([permissions.md](permissions.md)). The two hard limits at the end of this section are enforced by code; the rest of the "Not authorized" list is the lander's instruction, which the broker does not check.

- **Authorized:** take the base branch's merge lock; `git fetch origin` and a mechanical `git rebase origin/<base>`; push the mechanically rebased commit to the PR's head branch with `--force-with-lease=<branch>:<approved sha>`; read `gh pr checks <pr>` until the required checks pass; merge with `gh pr merge <pr> --squash --match-head-commit <sha>`; delete the PR's remote branch; close the linked issue and clear its state label; release the lock; archive the issue's agents.
- **Not authorized:** any behavior-changing edit or non-mechanical conflict resolution (a fix after the rebase is pushed to the PR branch, the review request restored, `apm:awaiting-approval` posted, and the PR is not merged); a push to the default branch, or a force-push of any other branch; `commands.deploy` or any deployment; a change to repository settings, labels or workflows; approving or merging any other PR.

The two hard limits do not depend on the approval: only the lander may merge, and no role pushes to the default branch ([permissions.md](permissions.md), Tier 0).

## 5. Formal releases

APM’s formal releases use plain SemVer `X.Y.Z`. The release line starts at `0.6.0`. Default to the next patch in the latest released line and reserve a minor bump for substantial changes. Only the GitHub repository owner may authorize the next minor (`X.(Y+1).0`) by submitting an Approve review on its release PR with the exact body `/release-minor X.Y.0` for the proposed version. The usual head approval rules still apply. A major bump requires a change to this policy.

An explicitly requested formal release PR bumps the npm version and records release notes in the matching CHANGELOG section. Its README review covers top-level capabilities, quick start and installation. PR CI validates the version sequence against the base’s stable release tags and verifies the board installs from Git and reaches `running` in a throwaway Paseo daemon. The Release workflow checks authorization again, verifies the Git install, and tags the merged version-bump commit. A repeat run can publish its existing correct tag. The commit at that tag packs as the plain release version.

## 6. CI prereleases

After the check and Git-install jobs pass on an ordinary push to `main`, CI publishes a GitHub prerelease for that commit with the tag `vX.Y.Z.<github.run_number>.<short-hash>`. The base `X.Y.Z` comes from the merged `package.json`. The npm archive uses `X.Y.Z-ci.<github.run_number>.g<short-hash>` so npm accepts it. CI leaves the repository version and CHANGELOG untouched. A rerun uses the same tag and resumes any draft, and prereleases never replace the latest formal release. Commits that change the npm version go through the formal Release workflow.
