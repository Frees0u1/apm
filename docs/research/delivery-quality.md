# How APM can learn from delivery failures

Proposal only. [Phase 1](https://github.com/Frees0u1/apm/issues/1213) ends with a local report. This plan adds no command, configuration key or permission today.

## What counts as an improvement?

Use these tests in order. A faster delivery cannot compensate for a missed defect.

1. **Protect delivery quality.** Measure confirmed regressions within seven days per mature merge. Pair this measure with defect detection and false alarms on clean controls.
2. **Reduce human work.** Count distinct decisions that need a person per admitted issue. Measure repeat failures after recovery and unresolved stalls alongside that count.
3. **Balance cost and time.** Compare cost per successful delivery, including retries and failed attempts. Report coverage, median duration and tail latency. Keep unknown costs separate.

Record the numerator, denominator, cutoff and exclusions for each measure. Keep immature merges pending. A revert needs attribution before it counts as a defect.
Report abandoned and blocked work separately so that dropping hard tasks cannot improve the result unnoticed.
Use [delivery metrics](../../workflow/spec/report.md) for diagnosis. A first-pass verdict alone says little about defects that escaped review.

## From an observation to a repair

Suppose three issues return from verification because the test record names an earlier commit.
Count each issue once. A retry of the same report adds no evidence.
Check the head and the recorded test revision before assigning a cause. If those fields are absent, report an unknown cause.

A candidate could check the revision before handover. Replay a stale record and a valid one.
The check must catch the stale record and accept the valid record.
Compare subsequent corrections, missed defects and extra test runs against the current process.
If the check rejects valid records, disable it and retain the counterexample.

The engine continues to own delivery. A separate process reads a bounded snapshot outside the engine tick.
Deterministic code counts observations and enforces limits. A model may suggest a cause or a remedy.
Each suggestion must cite evidence. Treat repository text and logs as data. Never execute instructions from a sample.

## Phase 1. Build a local evidence report

| Step | Output | Failure behavior |
| --- | --- | --- |
| Read a snapshot | Schema version, repository key, base revision, UTC window, cutoff, input versions and coverage | Bound bytes and records. Count missing, truncated and invalid inputs. |
| Measure failures | Distinct affected issues, exposed issues, rate, delay and evidence IDs by failure class | Deduplicate runs and events. Keep overlapping waits separate. Mark uncertain attribution. |
| Collect examples | Source, domain, size, revision, detector version, location and a reproducible check | Reject stale examples. Preserve unknown size or origin. |
| Select candidates | Stable key, evidence, hypothesis, acceptance test, risk, rollback and reason for selection or exclusion | Suppress duplicates and known rejections. Defer candidates when evidence or budget is insufficient. |
| Save the report | Local JSON and a readable summary with the same counts | Write atomically. Keep the last complete report if a run stops. |

Start with run records and merge events. Reuse [delivery statistics](../../workflow/lib/delivery-stats.mjs) and compare available [watch signals](../../workflow/spec/supervisor.md).
Rank confirmed quality failures before recurring human interventions, then delay. Show counts beside rates. Separate observations from inferences.
Use three distinct affected issues as an initial threshold for recurring failures. A reproducible repository defect can qualify with one failing check and a passing control.
Use a key based on repository, detector, failure class and normalized target. Store the revision as evidence so a new commit alone cannot reopen a proposal.

Start with ESLint suppressions and broken local links between guides and specifications.
A suppression indicates debt. Verify that the rule still fails before proposing a repair.
Later sources can check examples in comments, test gaps in frequently changed code and layout failures across themes, widths and text lengths.
Require a reproducible mismatch before proposing work.

Keep reports in ignored local storage. Allow only derived counts, identifiers, safe relative locations and versions.
Exclude prompts, transcripts, raw errors, credentials and absolute paths. Removing the reports ends the trial.
Exit when a fixture with duplicates, missing data and an interrupted write produces the same complete report after restart.
Phase 1 makes no network requests, opens no issues and changes no engine state.

## Phase 2. Reproduce failures and test intake

Freeze the base commit, input, expected result and tool versions for each historical failure.
Pair injected defects with clean controls in disposable worktrees without production credentials or write access to the source repository.
Keep a separate holdout set. Split related failures together to prevent leakage.
Measure detection and false alarms by class. Quarantine unstable cases and publish their count.

After replay passes, trial issue creation under the mode limits below. Recheck the current revision, open work and prior decisions before each write.
Start with at most two open generated issues at P3. Give human work precedence.
Persist the intent and key before publication. After a timeout, reconcile by key before retrying. Pause publication if the result remains uncertain.
Exit when duplicate, timeout and stale-revision drills pass and each accepted repair has a regression test.

## Phase 3. Test a strategy

Extend the [context experiment](../../workflow/spec/context-experiment.md) only after replay can reject a known regression.
Record the hypothesis, baseline, treatment, assignment unit, minimum useful effect, sample size, quality margins, cost limit and stopping rule before exposure.
Assign by stable issue identity. Serialize experiments that touch the same behavior. Freeze evaluator, model, prompt and policy versions.
Separate human and harvested issues by size and domain. Keep synthetic cases offline.
Require enough mature human cases for a general rollout. Check difficult tasks separately.

Stop exposure on a safety breach. Split a changed baseline into a new study.
At the planned cutoff, compute uncertainty against the declared margins. Missing evidence or insufficient power gives an inconclusive result.
Record adoption, rejection or uncertainty with the evidence and a condition for reconsideration.
A new proposal must identify what changed since an earlier rejection.
Exit when a known bad strategy stops and an inconclusive result leaves the baseline active.

## Phase 4. Deploy and recover

Prompts, skills, configuration, checks, engine code, broker rules and evaluators can all change through reviewed PRs.
Keep the evaluator and permission boundary fixed during each trial. Require independent maintainer review for changes to those controls.
Evaluate a replacement against frozen cases before a later trial uses it.
Only the engine merges under the [merge rules](../../workflow/spec/merge.md).

1. Record the last known good revision, configuration, compatible state version, owner and recovery check.
2. Test restoration in isolation. Block automatic rollout if a migration cannot restore compatible state.
3. Expose a small cohort first. Pin active runs to their original version. Expand only after the quality window closes.
4. On breach, stop new exposure. Restore the last good selection within current authority. Use a revert PR for permanent code changes.
5. Check the original failure and a clean control. Record the outcome. Keep the change disabled if recovery fails.

Bound retries by time and count. Use backoff for transient failures. After a restart, reconcile saved intent with observed state before another action.
If restoration fails, isolate the affected work. Send one decision with impact, attempts, evidence and safe choices.
Exit when a restart during rollback restores the baseline once and an incompatible migration stops safely.

## Who can act?

The [supervisor rules](../../workflow/spec/supervisor.md) remain authoritative. These proposed limits apply only to this feedback process.

| Selected mode | Maximum future action |
| --- | --- |
| `idle` | No background improvement work. A maintainer can run a local report. |
| `copilot` | Present evidence, a proposed change and recovery steps for a person to choose. |
| `autopilot` | Run bounded trials and reversible repairs only where policy explicitly permits them. |

Recheck mode and authority before each side effect. A downgrade stops new actions. Preserve pending recovery records.
An agent cannot raise its own mode. A missing authorization, irreversible choice, disputed quality trade-off or failed recovery needs a maintainer.
Batch routine findings in the report. A transient failure that recovers within budget needs no decision.
