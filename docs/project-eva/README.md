# Project Eva

Project Eva aims to help APM detect delivery failures, test possible repairs and recover from changes that reduce quality.
Phase 1 provides read-only statistics and a manual offline report. Phase 2 and all later phases are experimental and off by default.

This roadmap describes proposed behavior. The [workflow rules](../../workflow/spec/states.md) still govern APM.
The [Project Eva board](https://github.com/users/Frees0u1/projects/2) tracks progress. Each issue lists its dependencies and acceptance criteria.

## How a phase starts

| Milestone | Tracking epic | Input | Result for the maintainer |
| --- | --- | --- | --- |
| [Phase 1](https://github.com/Frees0u1/apm/milestone/1) | [#1213](https://github.com/Frees0u1/apm/issues/1213) | Local records and repository files | A report with trends, evidence and proposed repairs |
| [Phase 2](https://github.com/Frees0u1/apm/milestone/2) | [#1221](https://github.com/Frees0u1/apm/issues/1221) | Phase 1 samples and proposals | Replay results and a trial of issue creation |
| [Phase 3](https://github.com/Frees0u1/apm/milestone/3) | [#1222](https://github.com/Frees0u1/apm/issues/1222) | Replay results and a strategy to test | A decision with evidence and conditions for another trial |
| [Phase 4](https://github.com/Frees0u1/apm/milestone/4) | [#1223](https://github.com/Frees0u1/apm/issues/1223) | An approved change and a known good version | A staged release with evidence that recovery works |

Phase 1 passed [final acceptance](https://github.com/Frees0u1/apm/issues/1213#issuecomment-8246165450).
Keep each later epic under `Epic:Parked` until the maintainer accepts the previous phase and chooses to start development.
Follow the [parked epic rules](../../workflow/spec/states.md). A P3 item can stay in Backlog while its epic is parked.
Keep the marked checklist, native sub-issues, GitHub **Blocked by** links and `Depends on` lines in sync.
Each later epic and its children depend on the preceding epic. [#2673](https://github.com/Frees0u1/apm/issues/2673) is the first Phase 2 task. All subsequent tasks depend on it directly.
[#2673](https://github.com/Frees0u1/apm/issues/2673) itself depends on [#2680](https://github.com/Frees0u1/apm/issues/2680). That task adds the checks that find repository-specific assumptions in shipped files and ordinary workflows. Do not start #2673 before #2680 is done.

The maintainer uses `apm-flow epic release <number>` to allow development.
Closing an epic does not release the next one. Releasing an epic grants no runtime permission.
Before acceptance, record evidence for all children and the isolation checks below on the epic.

## Experimental scope

Keep the Phase 1 board, CLI counts, manual report and local proposals available without experiment settings.
Opening Stats or running a report must never start an experiment.
Use the [local permissions](../../workflow/spec/config.md#eva-experiment-permissions) for every repository, including APM itself.
The gate `experimentGrant` and the storage path `experimentDir` are available. The command `npm run eva:cases` uses them for the `replay` capability. It stores frozen replay cases with finite limits for count, size and age. See [Replay case store](../../workflow/spec/report.md#replay-case-store) for the limits, cleanup and recovery steps. The command `npm run eva:replay` replays the stored cases in disposable clones. Each child has a wall time, CPU time and memory limit. The scratch folder has a disk limit. A day ledger limits the case runs. The command yields to live engine work and stops cleanly on SIGINT and on a revoked grant. See [Replay command](../../workflow/spec/report.md#replay-command). The command `npm run eva:intake` needs the `issueIntake` and `replay` capabilities. By default it publishes eligible proposals with the offline simulated publisher. It has finite limits for issues per run, issues per day and the time between two issues. It reads the supervisor mode before each write and refuses in `idle`. See [Intake command](../../workflow/spec/report.md#intake-command). Live publication to GitHub is off by default. It needs the flag `--live`, the `issueIntake` grant and the supervisor mode `autopilot`. The epic acceptance uses the simulated publisher. To revoke live publication, do any one of these: omit `--live`, switch the mode away from `autopilot`, or remove `issueIntake` from `settings.yml`. See [Live publisher](../../workflow/spec/report.md#live-publisher). Replay and intake read one list of replayable sources, `scripts/eva/experiments/sources.mjs`. A proposal or case that replay cannot replay is counted by class: `counts.notReplayedByClass` in the intake output, and `counts.notReplayableByClass` in `replay.json`. A frozen case stores an optional `class` for this count (case format 1.1). The case freeze uses the same list: it stores only cases that replay can run, and counts each other item as `not-replayable`. A detector needs samples from two or more revisions before it gives cases. See [Replay runs](../../workflow/spec/report.md#replay-runs). The list has a `failures` source for the class `ci-unresolved`. Replay runs the commands of the source checkout in the disposable clone at `base`: `commands.setup`, each `checks` entry that has no `paths`, then `commands.test`. The command reads the config of the source checkout after the gate, never from the clone. A failing check at `base` is a detection. A case with no such command is `unreplayable` (`command-missing`). A failing setup is `unreplayable` (`setup-failed`). A command that cannot start is `unstable` (`command-error`). A failure proposal has `revision: null`, so intake skips the stale check for it. The list also has a `coverage-gaps` source. It needs the optional config key `commands.coverage` (`command` and `lcov`, no default). Replay runs `commands.setup`, then the coverage command, in the clone at `base`. It then runs the `coverage-gaps` detector on the clone files and the LCOV file. A failing coverage command is no finding. A case with no key is `unreplayable` (`command-missing`). A case with no LCOV file, or an LCOV file outside the clone, is `unreplayable` (`detector-error`). Neither case is ever `missed`. See [Replay command](../../workflow/spec/report.md#replay-command). The [isolation checks](../development.md#testing-eva-isolation) exist and run in CI.
Only a hand edit of `repos.<owner/repo>.experiments.eva` in `settings.yml` can grant. No apm-flow command writes it.

| Capability | Scope of one grant |
| --- | --- |
| `replay` | Collect bounded cases and run isolated checks. |
| `issueIntake` | Publish eligible proposals after replay passes and publication checks succeed. |
| `strategyTrials` | Test one strategy on explicitly selected tasks. |
| `rollout` | Apply an approved change to the authorized cohort and recover within existing authority. |

A grant cannot enable another capability. Every new capability starts off.
For each phase, compare a fresh installation and an upgrade with ordinary delivery.
Test two repositories on one profile, a fork and revocation during work.
With experiments off, verify that APM loads no experiment module, starts no experimental scan, timer or worker, and creates no experiment storage.
Check for zero extra GitHub or model calls, jobs, decisions, notifications and writes.
Confirm that prompts, checks, dispatch, quotas and user task priority stay unchanged.
Repeat with one grant and check that every other capability and repository stays inactive.
The isolation checks run in CI for this repository (`test/eva-isolation.test.mjs`). A change to an experiment needs a passing run before the maintainer approves it.
Each experiment gets storage only from `experimentDir`. Cleanup removes only paths that this function gives.
Supported controls: the grant in `settings.yml` (revoke it at once by editing the file) and a stop of the engine. The resource limits, the recovery rule and the cleanup rule are in the [development checks](../development.md#testing-eva-isolation).
Add a check that tries to bypass the permission gate. Each of these must fail to enable an experiment: global settings, a profile, a committed file, a runtime override, an agent, `init`, a migration and every supervisor mode.
The verifier records the evidence for each check on the PR: the command, the result and the head. A PR without this evidence fails verification.
See the [development checks](../development.md#testing-eva-isolation) for cleanup and resource limits.

## What counts as an improvement?

Use these tests in order. A faster delivery cannot compensate for a missed defect.

1. **Protect delivery quality.** Count regressions per mature merge during the first seven days. Require evidence that links each regression to the merge. Pair this measure with defect detection and false alarms on clean controls.
2. **Reduce human work.** Count distinct decisions that need a person per admitted issue. Measure repeat failures after recovery and unresolved stalls alongside that count.
3. **Balance cost and time.** Compare cost per successful delivery, including retries and failed attempts. Report coverage, median duration and tail latency. Keep unknown costs separate.

Record the numerator, denominator, cutoff and exclusions for each measure. Keep immature merges pending. A revert alone cannot establish a defect.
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

### Build the report

Start with [#1214](https://github.com/Frees0u1/apm/issues/1214). Read run records and merge events outside the engine tick.
Record the repository key, base revision, input versions, UTC window, cutoff and coverage.
Count invalid, missing and truncated inputs separately. Reuse [delivery statistics](../../workflow/lib/delivery-stats.mjs) and available [watch signals](../../workflow/spec/supervisor.md).

| Work | Depends on | Responsibility |
| --- | --- | --- |
| [#1233](https://github.com/Frees0u1/apm/issues/1233) and [#1234](https://github.com/Frees0u1/apm/issues/1234) | [#1214](https://github.com/Frees0u1/apm/issues/1214) | Define the sample schema and enforce a shared resource budget. |
| [#1235](https://github.com/Frees0u1/apm/issues/1235) | [#1233](https://github.com/Frees0u1/apm/issues/1233) and [#1234](https://github.com/Frees0u1/apm/issues/1234) | Store samples and advance each source checkpoint only after a successful write. |
| [#1216](https://github.com/Frees0u1/apm/issues/1216) and [#1217](https://github.com/Frees0u1/apm/issues/1217) | [#1214](https://github.com/Frees0u1/apm/issues/1214), [#1233](https://github.com/Frees0u1/apm/issues/1233) and [#1234](https://github.com/Frees0u1/apm/issues/1234) | Check ESLint suppressions and local links. |
| [#1240](https://github.com/Frees0u1/apm/issues/1240) | [#1233](https://github.com/Frees0u1/apm/issues/1233) and [#1234](https://github.com/Frees0u1/apm/issues/1234) | Compare complexity with local test coverage. |
| [#1236](https://github.com/Frees0u1/apm/issues/1236) and [#1237](https://github.com/Frees0u1/apm/issues/1237) | [#1235](https://github.com/Frees0u1/apm/issues/1235) | Measure delivery quality, human decisions and recovery. |
| [#1238](https://github.com/Frees0u1/apm/issues/1238) and [#1239](https://github.com/Frees0u1/apm/issues/1239) | [#1235](https://github.com/Frees0u1/apm/issues/1235) | Extract review failures and trace CI repairs. |
| [#1215](https://github.com/Frees0u1/apm/issues/1215) | [#1214](https://github.com/Frees0u1/apm/issues/1214) and [#1236](https://github.com/Frees0u1/apm/issues/1236) through [#1239](https://github.com/Frees0u1/apm/issues/1239) | Rank failures by quality impact, repeated human intervention and then delay. |
| [#1218](https://github.com/Frees0u1/apm/issues/1218) | [#1215](https://github.com/Frees0u1/apm/issues/1215), [#1216](https://github.com/Frees0u1/apm/issues/1216), [#1217](https://github.com/Frees0u1/apm/issues/1217) and [#1240](https://github.com/Frees0u1/apm/issues/1240) | Select local proposals and explain exclusions. |
| [#1219](https://github.com/Frees0u1/apm/issues/1219) | [#1218](https://github.com/Frees0u1/apm/issues/1218) | Produce JSON and a readable summary with identical counts. |
| [#1712](https://github.com/Frees0u1/apm/issues/1712) | [#1219](https://github.com/Frees0u1/apm/issues/1219) | Measure broker permission decisions by provider and role, and compare them with the previous window. |

### Count command

`apm-flow eva --json --since <ISO> --until <ISO> --previous-since <ISO>` prints the count datasets of one window and its previous window as JSON ([issue #2649](https://github.com/Frees0u1/apm/issues/2649)). The board reads it. The command writes no file. It runs no tree scan, no proposal and no permissions collector. Its output holds counts, rates, medians and issue numbers only, and no path, symbol, run ID or command text. See [Offline report](../../workflow/spec/report.md#offline-report).

### Permission measures

`npm run eva:report` has a permission section in `summary.md` and in `report.json`.
The section counts broker decisions, outcomes, asks and their waits, denials by class, repeated denials, grants and rule gaps.
Each measure shows all records, then each provider, each role and each provider and role pair.
The comparison sets each measure beside the previous window of equal length.

The denominator is the runs admitted in the window. Each run has a role and a provider, so every split uses the same kind of denominator.
For all records, the report also gives decisions per admitted issue.
A call that the compiled rules of a provider allow never reaches the broker. The report cannot count such calls, so no per-call denominator exists.
The [specification](../../workflow/spec/report.md#permission-measures) gives each measure.

### Five sample sources

| Source | Evidence for a candidate | Exclusions and controls |
| --- | --- | --- |
| ESLint suppressions | The rule still fails at the recorded revision. | An empty file yields zero candidates. Separate obsolete entries from failed scans. |
| Guide and specification links | A relative link points to a missing local file. | Ignore code examples and external URLs. Reject paths outside the repository. |
| Complex code | A function exceeds the declared complexity threshold and has an uncovered branch. | Missing coverage or a revision mismatch leaves coverage unknown. |
| Reviewer and verifier records | Structured outcomes identify a finding or a failed verdict. | Separate roles and revisions. A missing report cannot establish a defect. |
| CI and rework | Issue, revision and time connect a failure to a repair or rerun. | Distinguish reruns from code changes. Preserve ambiguous and unresolved outcomes. |

Future sources could check comment examples and layouts across themes, screen widths and text lengths.

### Evidence and storage

Version samples independently of snapshot inputs. Record the source, domain, size, revision, detector version, safe relative target and evidence IDs.
Keep unknown values explicit. Exclude raw text, prompts, transcripts, credentials and absolute paths.
Treat repeated observations of the same incident as one affected issue per failure class.

Compare two equivalent windows by source, size and domain. Count a merge as mature after seven days of observation.
Record recovery attempts, duration, repeated failures and unresolved cases. Separate automatic replies from decisions that require a person.
Report affected and exposed issues together. Keep overlapping waits separate.

Require three distinct affected issues for a recurring failure. A reproducible repository defect can qualify with one failing check and a passing control.
Key each proposal by repository, detector, failure class and normalized target. A new revision alone cannot reopen a rejection.
Include evidence, a hypothesis, an acceptance test, risk and a rollback procedure.
Simulate a two-issue limit with local fixtures. Give human work precedence.

### Isolation and acceptance

Limit elapsed time, concurrency, bytes, records and output size across the run. Stop only workers that the run owns.
Use isolated scratch space and ignored local storage. Bound retention and disk use.
Keep sample history disposable. Document how to rebuild it from retained inputs.
Phase 1 makes no network requests, opens no issues and changes no engine state.

Before closing [#1213](https://github.com/Frees0u1/apm/issues/1213), check these results.

- Each source has a positive fixture and a clean control. Empty inputs produce no invented findings.
- Both windows show coverage, exclusions and denominators. The report separates human work from generated tasks.
- Incremental collection matches a fresh read of the same retained window after duplicates, late events and a restart.
- Cancellation, an interrupted write or budget exhaustion preserves the last complete report. The next run resumes without skipping unread records.
- The guide and specification describe the command, sample output, limits and cleanup. The epic records the results.

## Phase 2. Reproduce failures and test intake

Implement the local permission check in [#2673](https://github.com/Frees0u1/apm/issues/2673) first.
Verify the disabled path before collecting cases. Build the case set in [#1224](https://github.com/Frees0u1/apm/issues/1224). Measure detection in [#1227](https://github.com/Frees0u1/apm/issues/1227). Test issue creation in [#1230](https://github.com/Frees0u1/apm/issues/1230).
Freeze the base commit, input, expected result and tool versions for each historical failure.
Pair injected defects with clean controls in disposable worktrees without production credentials or write access to the source repository.
Keep a separate holdout set. Split related failures together to prevent leakage.
Measure detection and false alarms by class. Quarantine unstable cases and publish their count.

After replay passes, test issue creation with a simulated publisher. Keep live publication off by default. Apply the mode limits below. Recheck the current revision, open work and prior decisions before each write.
Require separate permission for live intake. Give human work precedence. Allow at most two open generated P3 issues per repository.
Set finite publication rate and total limits before enabling writes. Check both limits and open capacity before each attempt.
Reject proposals with unknown origins. Reject proposals derived directly or indirectly from issues that Eva created.
Persist the intent and key before publication. After a timeout, reconcile by key before retrying. Pause publication if the result remains uncertain.
Require a regression test for each accepted repair. Accept Phase 2 only if timeouts and retries cannot create duplicates and stale proposals cannot proceed.

## Phase 3. Test a strategy

Define the experiment in [#1225](https://github.com/Frees0u1/apm/issues/1225). Evaluate the results in [#1228](https://github.com/Frees0u1/apm/issues/1228). Record the decision in [#1231](https://github.com/Frees0u1/apm/issues/1231).
Extend the [context experiment](../../workflow/spec/context-experiment.md) only after replay can reject a known regression.
Record the hypothesis, baseline, treatment, assignment unit, minimum useful effect, sample size, quality margins, cost limit and stopping rule before exposure.
Require a separate trial grant and an explicit task list. Exclude human requests unless the maintainer selects them.
Measure added latency, disk use, token consumption and delivery capacity against the baseline. Stop on a budget breach.
Assign by stable issue identity. Serialize experiments that touch the same behavior. Freeze evaluator, model, prompt and policy versions.
Separate human and harvested issues by size and domain. Keep synthetic cases offline.
Require enough mature human cases before recommending wider use. Check difficult tasks separately.

Stop exposure on a safety breach. Split a changed baseline into a new study.
At the planned cutoff, compute uncertainty against the declared margins. Missing evidence or insufficient power gives an inconclusive result.
Record adoption, rejection or uncertainty with the evidence and a condition for reconsideration.
A new proposal must identify what changed since an earlier rejection.
Accept Phase 3 only if a harmful trial stops and an inconclusive trial leaves the baseline active. Neither trial can replace the baseline.

## Phase 4. Deploy and recover

Prepare restoration in [#1226](https://github.com/Frees0u1/apm/issues/1226). Limit rollout in [#1229](https://github.com/Frees0u1/apm/issues/1229). Test interrupted recovery in [#1232](https://github.com/Frees0u1/apm/issues/1232).
Prompts, skills, configuration, checks, engine code, broker rules and evaluators can all change through reviewed PRs.
Keep the evaluator and permission boundary unchanged during each trial. Require independent maintainer review for changes to those controls.
Evaluate a replacement against frozen cases before a later trial uses it.
Only the engine merges under the [merge rules](../../workflow/spec/merge.md).

Require a separate rollout grant before saving a snapshot. Limit every expansion to the approved repository and cohort.
Leave other repositories, shared profiles and kit defaults unchanged.

1. Record the last known good revision, configuration, compatible state version, owner and recovery check.
2. Test restoration in isolation. Block automatic rollout if a migration cannot restore compatible state.
3. Expose a small cohort first. Pin active runs to their original version. Expand only after the quality window closes.
4. On breach, stop new exposure. Restore the last good selection within current authority. Use a revert PR for permanent code changes.
5. Check the original failure and a clean control. Record the outcome. Keep the change disabled if recovery fails.

Bound retries by time and count. Use backoff for transient failures. After a restart, reconcile saved intent with observed state before another action.
If restoration fails, isolate the affected work. Send one decision with impact, attempts, evidence and safe choices.
Accept Phase 4 only if a restart during rollback restores the baseline once and an incompatible migration stops safely.

### Changes to kit defaults

A successful experiment cannot change the kit defaults. Propose a generally useful improvement in a separate PR.
Show benefits across repository types and languages, check compatibility and quantify storage, runtime and maintenance costs.
Require independent review and maintainer approval. Users must be able to receive the improvement with experiments off.

## Who can act?

The [supervisor rules](../../workflow/spec/supervisor.md) remain authoritative. The following limits apply only after explicit local permission. No supervisor mode can enable experiments.

| Selected mode | Maximum future action |
| --- | --- |
| `idle` | No background improvement work. A maintainer can run a local report. |
| `copilot` | Present evidence, a proposed change and recovery steps for a person to choose. |
| `autopilot` | Run bounded trials and reversible repairs only where policy explicitly permits them. |

Recheck mode and authority before each side effect. A downgrade stops new actions. Preserve pending recovery records.
An agent cannot raise its own mode. A missing authorization, irreversible choice, disputed quality trade-off or failed recovery needs a maintainer.
Batch routine findings in the report. A transient failure that recovers within budget needs no decision.
