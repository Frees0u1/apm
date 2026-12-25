# Exploration: batched merging for a repository with slow CI

Status: exploration only. This page changes no behavior. The merge rules are in [workflow/spec/merge.md](../../workflow/spec/merge.md). Issue: #1996.

## The problem

The engine merges one approved PR at a time ([merge.md section 1](../../workflow/spec/merge.md#1-when-the-engine-merges)). Condition 5 requires that the PR head contains the current commit of the default branch. When the head is behind, the engine asks GitHub to merge the default branch into the PR (update-branch). CI then runs on the new head, and the engine merges after CI passes. Thus one merge costs one full CI run, and the next PR waits for it.

Measurements from the event log of the APM repository (2026-12-06 to 2026-12-25):

| Measure | Value |
|---|---|
| Merges | 757 |
| One CI run | 90 to 135 seconds |
| One merge cycle (sync, CI, merge) | about 2.5 to 3 minutes |
| Merges less than 4 minutes after the previous merge (queue had a backlog) | 130 (17%) |
| Engine syncs (update-branch) | 514 |
| Queued PRs removed because of a conflict | 31 |
| Queued PRs removed because of red checks | 8 |

In this repository, a queue of 4 PRs drains in about 11 minutes, and a serial queue can merge about 20 PRs per hour. Demand is about 38 merges per day, so the serial queue is sufficient here.

A user repository can have a much slower CI. With a 30-minute CI, the same queue of 4 PRs drains in about 2 hours. The serial queue can then merge only about 2 PRs per hour. Many parallel agents can produce more approved PRs than that. Thus users with slow CI will see this problem, even if the APM repository does not.

## Two kinds of interaction between PRs

A batch is a set of PRs that merge together after one CI run. Two PRs can interact in two ways:

1. **Text conflict.** Git cannot merge the two changes. This needs no CI to detect. `git merge-tree --write-tree <base> <head>` computes the merge locally in milliseconds and reports conflicts. In the log above, 31 of 39 removals for these two reasons were conflicts.
2. **Semantic conflict.** Git merges the two changes cleanly, but the result fails CI. For example, one PR renames a function and another PR adds a new call to the old name. Only CI can detect this. In the log above, 8 removals were red checks, about 1.6% of the syncs. Not all of them were after a sync.

Bisection only helps with the second kind. A conflict pre-check handles the first kind without CI.

## A possible design

1. **Form the batch.** Take the queued PRs in FIFO order. Start with the tree of the default branch. Merge each PR head into the accumulated tree with `git merge-tree`. Add the PR to the batch if the merge is clean. Skip the PR if it conflicts. The conflict goes to the implementer as a `sync-main` turn, as today. Stop at a batch size limit.
2. **Test the batch once.** Push the accumulated result to a temporary branch, for example `apm/batch-<sha>`. CI runs on that commit. The PR branches do not change.
3. **Land the batch.** When CI passes, merge each PR in batch order with `gh pr merge --squash --match-head-commit <head>`. The PR heads did not change, so the maintainer approval and the verifier verdict stay valid on the exact head. This is simpler than today, where the approval carries over to the update-branch commit. After the last merge, compare the tree of the default branch with the tree of the batch commit. If they differ, raise a signal.
4. **Handle a red batch.** Two options:
   - **Fall back to serial.** Merge the batch members one at a time, as today. This needs no new logic. With a 1.6% failure rate per PR, a batch of 4 fails about 6% of the time.
   - **Bisect.** Split the batch into two halves and test each half on the default branch. Merge the halves that pass. Repeat on a half that fails. Each round needs CI runs, and about log2(n) rounds find one failing PR. It saves time only when batches are large or CI is slow.

Estimated effect in this repository: a queue of 4 PRs drains in about 4 minutes instead of 11. With a 30-minute CI, the same queue drains in about 35 minutes instead of 2 hours.

## Gas Town's Refinery

Gas Town is a public multi-agent orchestrator. Its Refinery role is the merge queue. Facts from public sources (the project source code was not read):

- The README says the Refinery "batches pending MRs" and runs verification gates on the merged stack. It also says: "If red: bisects to isolate the failing MR, merges the good ones". It calls this a "Bors-style bisecting queue". Failed MRs "are either fixed inline or re-dispatched".
- A merge request is a record in Gas Town's own task database, not a GitHub PR. An unofficial tutorial says that the Refinery runs `git merge --squash` locally, runs the configured test command, and pushes to the default branch. Thus it does not go through GitHub's merge button or rulesets.
- A conflict becomes a "Resolve merge conflicts" task for a worker, with higher priority.
- A critical blog post (August 2026) reports that the author of Gas Town started with batches of 10 and bisection on failure. The build took about 30 minutes, and agents produced about 250 commits per day. The queue grew past 100 entries, then to 166. The author then stopped gating the default branch and pushed 120 to 150 commits at one time. He used a swarm of agents to diagnose failures, not bisection. The post does not state that this was the Refinery itself. The writer of the post sells merge queues.

Lessons for APM:

1. Batching with bisection is necessary when the serial rate is below demand. At 30 minutes per CI run, a serial queue merges about 48 PRs per day, and Gas Town needed about 250.
2. Batching delays the limit but does not remove it. At a high enough rate, a faster CI or fewer, larger PRs help more than a cleverer queue.
3. A red default branch costs a single operator little. It costs a team that pulls from that branch much more. APM keeps the gate.

## What blocks this design in APM today

1. **The strict status-check rule.** The APM repository ruleset has `strict_required_status_checks_policy: true`. GitHub then refuses to merge a PR that does not contain the current default branch. In a batch, every PR after the first is behind, so GitHub refuses it. A repository must turn off the strict policy, and the engine must give the same guarantee from the batch CI run. This changes the guarantee of condition 5 in merge.md section 1. User repositories can have the same rule.
2. **GitHub's own merge queue is not available.** GitHub offers a native merge queue only for repositories that organizations own. The APM repository belongs to a personal account. Also, the engine does not depend on rulesets by design.
3. **CI triggers.** CI in this repository runs on `pull_request` and on a push to the default branch. A batch branch needs its own trigger, and the engine must read the checks of a commit that has no PR. Each user repository has its own CI configuration, so APM cannot assume a trigger.
4. **Intermediate commits.** After the batch lands, the default branch holds one commit per PR. CI tested only the last state, not each intermediate commit. The push CI on the default branch still runs on each commit.

## When to build it

Build batched merging when one of these is true:

- A user repository reports a queue that stays above 30 minutes.
- Typical CI time in user repositories is more than about 10 minutes.

Recommended first version: the conflict pre-check, one CI run per batch, and a fall back to serial merges on a red batch. Add bisection only when batches are larger than about 8 PRs.

## Sources

- Gas Town README: <https://github.com/gastownhall/gastown>
- Code-IQ, "Refinery: the merge engineer" (unofficial tutorial): <https://adityasoni99.github.io/Code-IQ/gastown/chapters/06-refinery--the-merge-engineer-.html>
- J. Danjou, "Steve Yegge Deleted the Wrong Thing" (August 2026): <https://julien.danjou.info/blog/steve-yegge-deleted-the-wrong-thing>
- GitHub Docs, "Managing a merge queue": <https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue>
