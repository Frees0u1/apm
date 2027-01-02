# Local context experiment

The offline script in `docs/development.md` ("Measuring Claude implementer context costs") reads the engine runs of this origin and the Claude Code projects directory. The directory is under `CLAUDE_CONFIG_DIR`, or the default home. Each window uses admission time, with an inclusive start and an exclusive end, and filters by profile. The script reads run records from the runs folder and its dated subfolders. Only Claude implementer turns are priced from transcripts. Turns of any other provider stay in the sample. They are excluded from cost means with the reason "no usage source" and counted for each provider. Comparison groups also include the provider.

- The unit is a completed implementer turn that ends at or before the cutoff. Only parent transcript requests in the run workspace between admission and end count. A user turn header and the report run ID anchor the attribution. A duplicate request ID counts once. Subagents are excluded. Missing matches, unfinished turns and unsupported models are excluded from cost means. The report shows the count of malformed lines. Incomplete usage or an unknown cache lifetime fails the calculation.
- The gap is the elapsed time between the preceding assistant record in the same transcript and the first observed response of the turn. First and later refer to the issue in each observation window. Compare only turns with equal phase, configured model, effort, position and gap band (under one hour, or at least one hour). An unknown gap has no match. Weight the baseline group means by the observed matched turn counts. A missing match or a zero denominator gives no percentage.
- For Claude Sonnet 5.5, the frozen [standard API rates](https://platform.claude.com/docs/en/about-claude/pricing) per million tokens are USD 2 input, 10 output, 2.50 five-minute write, 4 one-hour write and 0.10 cache read. Estimates exclude other charges and cannot predict subscription quota.
- The first verifier run for each issue admitted in a window counts toward the first-pass rate if its outcome is pass or fail. Other first outcomes are reported separately. All verifier fail verdicts and all revise, ci-fix and review-fix admissions are counted separately. These follow-ups can have causes other than verifier findings. Quality metrics span the whole window and can mix verifier models.
- Keep derived counts, timestamps, IDs and run metadata locally. Never store prompt text, tool results or workspace paths in the report. Baseline initialization needs a nonempty, complete sample. Excluded turns fail it unless you pass `--allow-excluded`. The excluded counts and reasons are then stored with the baseline. With that flag, the script also accepts a sample of providers without a usage source. That sample supports only quality and throughput figures. Reporting never changes the baseline, the provider transcripts or the engine state.
- The optional `--name` option selects a separate study below `.apm/context-experiment/studies/`. A name starts with a lowercase ASCII letter or digit. It can contain lowercase letters, digits, underscores and hyphens, up to 64 characters. Without the option, the original paths stay in use. Each study has its own baseline and its own latest comparison.

## Handover preflight

**Status (2026-12-22, #1373): adopted and rolled out to 100% (`handoverPreflight: true` by default).** With `handoverPreflight: true`, the launcher adds the advisory preflight to every implementer implementation turn and every turn carrying reviewer findings (including when a conflict or CI failure supplies the turn's phase). No per-issue arm assignment is written to new runs. Set `handoverPreflight: false` to disable it. Before returning `awaiting-approval`, the implementer runs the existing PR artifact and corrections checks and reconciles the current head, self-review range and local test evidence. For reviewer findings, the implementer uses the findings already read to check that each has a row in the PR body. The implementer addresses omissions in the same turn and records checks it cannot run. With `selfReview.enabled: true`, the preflight also tells the implementer to do two checks. First, confirm that the selected skill ran on the range of the latest Self-review entry, and that the entry names the tool, the range and the head. If the tool did not run, the implementer runs it in that turn. Second, when the Self-review range holds a merge commit, check that the entry records the `git show --remerge-diff` result for that merge ([merge.md](merge.md) section 2). With `skillPreflight: true` (the default since #1799), the preflight also tells the implementer to run `apm-flow skills check <pr>` and to state its required, loaded and missing result in the latest Self-review entry. The check is the one the verifier's prompt carries. The default `skillPreflight` follows `handoverPreflight`: `handoverPreflight: false` alone turns both off. An explicit `skillPreflight: true` with `handoverPreflight: false` is a validation error. The verifier still judges the handover. The preflight hash includes the selected skill name when self-review is enabled.

During the 2026-12-17 to 2026-12-22 A/B study, a stable hash of the experiment's salt, repository and issue assigned each issue to control or preflight and recorded the assignment on each experimental turn. `scripts/context-experiment.mjs handover` remains available to inspect historical runs.

- `node scripts/context-experiment.mjs handover [--since DATE] [--json]` uses the registry's first started implementation for enrollment. An issue already running when the experiment starts does not enter the comparison. Each issue has 48 hours from that first start, with pending and mixed-assignment issues counted separately. The overall results and the breakdown by initial profile, provider, model and effort use the same eligibility rules.
- The primary measure is turns per eligible issue that carry a verifier failure whose summary mentions self-review, corrections, checks or handover artifacts. The classifier is an approximation and also counts work bundled into a CI fix or branch sync. The report counts all revise-phase turns separately. It uses the first definitive verifier outcome that the engine has not marked as a head mismatch. It also reports merges recorded by the engine within 48 hours and mean start-to-merge hours.
- API-equivalent implementer cost per merged PR uses PRs with priced usage for every started implementation turn up to merge. The report shows that coverage separately. Unsupported models and providers, incomplete usage and missing transcripts leave that PR out of the cost mean. Verifier cost and subscription billing are outside this measure. Keep the registry, events and transcripts until the report runs.

## Version record

Each new implementer run record carries `experimentVersion`: `{ commit, version, template, layout, preflight }`. The engine writes it after it builds the prompt, on every implementer launch. It writes it again whenever it builds the prompt of the same run later (the held continuation, the quota resume and the retried create), so the record shows the version of the prompt the session received. `commit` is the short engine commit (null when unknown) and `version` is the kit version. The three hashes are the first 16 hex characters of a sha256 of text that holds no task content: `template` hashes the implementer role prompt built from a fixed placeholder job with the run's own arms, `layout` hashes the same prompt with the preflight off (it moves only when the layout, the report contract or the resolved `submit.language` or `report.language` changes, because the prompt carries the output-language rule with those values), and `preflight` hashes the preflight lines. No prompt text, tool result or path is stored. Records without the field stay valid and count as `unknown`.

The handover report lists the distinct `commits`, `templates`, `layouts` and `preflights` seen on the implementer runs of each arm, layout arm, cell and stratum. Only runs inside an issue's own window count: runs up to the issue's merge or the end of its follow-up, and only runs in the same handover and layout arms as the issue's first run. A turn after the window (for example a reopened issue) never changes the lists or raises a warning. Its `warnings` list names a change of the treatment text during the study: two or more known preflight hashes in the preflight arm, or in one layout arm two or more known layout hashes. `unknown` values never raise a warning.

## Prompt layout

**Status (2026-12-22, #1373): retired (no-op; original layout retained).** `promptLayoutExperiment` defaults to `false` and is ignored on new turns so existing local configs do not warn. See `docs/reports/context-experiment-handover-and-layout.md`.

During the study, with `promptLayoutExperiment: true`, a second stable hash assigned each issue to the original prompt layout or the stable-prefix layout. The two hashes used distinct, fixed, randomly generated salts, giving independent assignment with about one quarter of issues in each combination when both experiments were on. Both versioned assignments were logged on each implementer run.

The stable-prefix layout puts the shell rule, fixed report instructions and JSON schema first. Run ID, provider attribution, task, worktree, head and event details follow. The instructions and report schema stay the same. Both initial and continued implementer turns use the issue's assignment. Other roles use their existing layout.

The handover report shows each assignment on its own and the four combinations for issues in both experiments. The primary cache metrics use the first request of each issue's initial implementer turn, with the number of priced Claude turns. Follow-up turns have separate cache averages and counts. Each cache mean has a median next to it. The report also splits the initial and follow-up cache write and read figures by the gap before each turn: under 1 hour, at least 1 hour, or unknown (no gap, or a negative gap). The same bands apply to every arm, layout arm, cell and stratum, each with its turn count, mean and median. A few cold-start turns (gap of at least 1 hour) then cannot decide a comparison. A second table uses the concurrent session band: the time from the turn's first priced request back to the latest earlier request in any other scanned transcript of the sample, in the bands under 5 minutes, 5 minutes to under 1 hour, at least 1 hour, or none (no earlier request in another transcript). A continued turn in the same transcript never counts as another session. The band is an analysis stratum only. It does not predict cache lifetime or a cache hit. Rows keep only the derived number, never a path, session ID or text. The initial first request is mostly the provider's own prompt, so it may not separate the arms. The contrasts below stay on the means. The main effect for a factor is the mean of its two treatment-minus-control differences with the other factor held fixed. The interaction is the difference between those two differences. Each contrast requires a measurement in all four cells. Use the profile, provider, model and effort breakdown to inspect differences in sample mix.

## Sample size and stopping

**Target.** Each of the four cells (control/control, control/stable-prefix, preflight/control, preflight/stable-prefix) needs at least 22 mature issues. The number is the exported constant `MATURE_TARGET_PER_CELL` in `workflow/lib/handover-experiment.mjs`. A test asserts it.

**Primary metric and rule.** The primary metric is handover revises per mature issue. The test is the preflight main effect: the equal-weight mean of the two treatment-minus-control differences, as `summarizeGroups` computes it. It is judged only when every cell reaches the target. The layout effect and the interaction stay secondary.

**Sample size.** Two-sample normal approximation for a main effect over four equal cells. The main effect is the mean of two cells minus the mean of two cells, so its variance is `σ²/n` for `n` mature issues per cell. The per-cell number is `n = (z(1-α/2) + z(power))² · σ² / Δ²`.

| Input | Value |
|---|---|
| Source | handover-revise counts per issue in the local run records, all enrolled issues, counted as if each had its full follow-up |
| Date | 2026-12-18 |
| Issues | 58 (no issue was mature yet, so follow-up is truncated and σ may be low; every issue was counted over all its recorded turns, whatever the follow-up window) |
| σ, pooled within cells | 0.494 handover revises per issue (σ² = 0.2439) |
| Observed mean | 0.31 pooled over all issues; 0.48 with the handover flow as before, 0.18 with the preflight |
| α, two-sided | 0.05 (z = 1.96) |
| Power | 0.80 (z = 0.84) |
| Detectable effect Δ | 0.30 handover revises per issue: 62% of the control mean (0.48), 97% of the pooled mean |
| Result | `n = 7.84 · 0.2439 / 0.09 = 21.25`, rounded up to 22 |

The target is the larger of 20 and this number, so 22. Δ is large next to the observed means: 22 per cell detects only a large reduction, not a small one. A smaller effect needs a larger target (n grows with 1/Δ²). Recompute σ and `n` once every cell has 10 mature issues, using the report's `handoverRevisesSd`, and before anyone reads the effect. The target changes only upward, and only through a spec change.

**Decision criterion.** At the target, compute `effect = preflight` main effect and `SE = 0.5 · sqrt(Σ sd_i² / n_i)` over the four cells, with `sd_i` = `handoverRevisesSd` and `n_i` = mature count. Adopt the preflight only if `effect / SE < -1.96`, that is, fewer revises with the preflight at α = 0.05. Anything else is a null result, not proof of no effect.

**Stages.**

- Before the target, any look at the report is descriptive. No stop, no adoption.
- At the target, the maintainer picks one: (a) continue to a new, larger target recorded here: the final test then uses α = 0.0294 (`|z| > 2.18`) for two looks, so continuing does not raise the false-positive rate above 5%; (b) stop with a null result; (c) stop with an adoption decision for one or both factors.
- No automatic action happens at the target.

**Freeze.** `handoverPreflight`, `skillPreflight`, `promptLayoutExperiment`, `VERSION`, `LAYOUT_VERSION`, both salts, the preflight and layout prompt text, the `handoverFinding` classifier and `FOLLOW_UP_HOURS` (the 48-hour window that decides maturity) stay fixed until the target is reached. A change needs a new version and a new enrollment count. A change of the `skillPreflight` value changes the preflight text and its `preflight` hash. It starts a new version and enrollment count. Read the report with `handover --since <time of the switch>`. The drift warning names the change.

**Self-review and skill preflight change.** At the merge of the PR for #1799, the preflight text changed. With `selfReview.enabled: true`, two lines check the `ponytail-review` run and the `git show --remerge-diff` result. The `skillPreflight` default changed from `false` to `true`, so a repository that does not set the key now gets the skill line too. The `preflight` hash in `experimentVersion` changes. For a comparison that is clean, read the report with `handover --since <time of that merge>`.

**Sync-main text change.** The `sync-main` event text is not in the freeze list and is not in any `experimentVersion` hash. At the merge of the PR for #1113, the text changed: it now tells the implementer the merge handover rules (Self-review range up to the merge head with the `git show --remerge-diff` result, local test record on the merge head, Verification artifacts for that head; [merge.md](merge.md) section 2). The change can lower handover revises in both arms, because a sync-main turn gets it in the control arm and in the preflight arm. The drift warning does not name it. For a comparison that is clean, read the report with `handover --since <time of that merge>`.

**Implementer skill text cut (#1800).** The text of `skills/apm-work-issue/SKILL.md` is not in the freeze list and is not in any `experimentVersion` hash. At the merge of the PR for #1800, the file went from 38,255 to under 24,000 characters. Text that only some turns need moved to `skills/apm-work-issue/references/` (`design.md`, `ci-and-sync.md`, `blocked.md`), and the skill names each file with a trigger line. The change lowers the context of every implementer turn in both arms, and it can change handover revises and the first verifier pass rate, because a rule now loads only when its case occurs. The drift warning does not name it. For a clean comparison, read the report with `handover --since <time of that merge>`. Guard metrics: the first verifier pass rate and the handover revises per issue. #1793 starts enrollment after this merge.

The `handover` report prints `<cell>: <mature>/<target> mature` for each cell and whether every cell has reached the target. `--json` carries `target` (`perCell`, `cells`, `reached`) and, for each cell, `handoverRevisesSd`.

## Study outcome (2026-12-22, #1373)

All four cells passed the 22-mature-issue target (38 / 37 / 40 / 43; 158 mature Claude issues total). Full figures, window splits, confounders and root-cause analysis are recorded in `docs/reports/context-experiment-handover-and-layout.md`.

- **Handover preflight adopted:** 4-cell main effect on handover revises per mature issue was `-0.29` (SE `0.110`, `z = -2.59 < -1.96`), consistent across concurrency windows (`-29%` to `-64%`), with no cost or merge-time regression. Rolled out to 100% of eligible implementer turns (`handoverPreflight: true` by default).
- **Stable-prefix layout retired:** cache read share showed no lift (first request `-0.6` pp; `<1h` warm turns `0.0` pp at the `99.0%` ceiling) because Claude Code injects dynamic worktree context upstream of the user prompt and initial-request writes account for only `5.4%` of total cost. Combining `stable-prefix` with `preflight` also showed a negative interaction (`+0.58` handover revises/issue, `z = +2.62`). The original prompt layout is retained and `promptLayoutExperiment` is now a retired no-op.

## Handover rules experiment

Issue #2795 tests the implementer rules of #2785 and #2786. The repository key `handoverRulesExperiment` (default `false`) controls it. Code: [`workflow/lib/handover-experiment.mjs`](../lib/handover-experiment.mjs).

**Switch off.** Every implementer turn gets the rules. `apm-flow corrections` keeps its test-evidence check. The engine stores no extra field, reads no extra state and makes no extra `gh` call.

**Design.**

- Unit: one issue. `rulesAssignment(repo, issue)` hashes a fixed salt, the normalized repository slug (`owner/name`, lower case) and the issue number. It returns `{version: "handover-rules-v1", arm}` with the arm `control` or `treatment`. The engine and `apm-flow corrections` call the same function, so both get the same arm.
- Treatment: the implementer prompt holds the text of [`skills/apm-work-issue/references/handover-evidence.md`](../../skills/apm-work-issue/references/handover-evidence.md). The evidence check of `apm-flow corrections` stays on.
- Control: the prompt has no such text, and `apm-flow corrections` skips its test-evidence check. The handover preflight is the same in both arms.
- The verifier text ([`agents/apm-verifier.md`](../../agents/apm-verifier.md)) is the same for both arms, because the verifier measures the result.
- With the key on, each implementer run record holds `handoverRulesExperiment: {version, arm}`, and `experimentVersion` holds a `rules` hash of the reference file text.
- `apm-flow corrections` finds the issue from the branch: the head branch of the PR, or the current branch with `--body-file`. The branch is `<branchPrefix><n>` or the same name with `/` as `-`, the two names the engine accepts for an issue worktree. If the branch does not name the issue, the command uses the `Closes #<n>` line of the PR body. If it cannot find the issue, it keeps the check on.
- The command reads `handoverRulesExperiment` and `branchPrefix` from the config file of the primary checkout, not from the branch, so an old branch reads the same key as the engine.
- `SKILL.md` tells an agent inside the engine not to open `handover-evidence.md`, so a control-arm agent does not read the rules.

**Enrollment.** An issue enters when its first implementation turn starts after the deploy. An issue that is already running stays out.

**Maturity.** An issue is mature when it merged, or 48 hours after its first start. Count pending issues apart.

**Guardrails.** Stop the experiment and set the key to `false` when one of these holds. The report names the breach.

- Quality: more regressions or reverts within 7 days after merge in the treatment arm, or a reviewer finding left open at merge.
- Human work: more maintainer decisions for each issue in the treatment arm.
- Cost and time: implementer turns, implementer cost or hours to merge in the treatment arm rise by more than 20%.
- False block: the evidence check refuses a PR body that meets the rule. One confirmed case stops the experiment.
- Stalls: new stalls or Blocked issues that the treatment causes.

**Stop rule.** The primary measure H1 is verifier fails for each mature issue. The target is the sample size for each arm: n = 2 · (1.96 + 0.8416)² · 0.69² / 0.3² = 82.9, so 83 mature issues. The inputs are α = 0.05 (two-sided), power 0.8, σ = 0.69 (from the #1373 study) and Δ = 0.3. Adopt the treatment at the target only when every arm has at least 83 mature issues and the H1 effect has a confidence of 95% (z < −1.96). No automatic action happens at the target.

**Early adoption.** The maintainer can adopt the treatment before the target. This needs all four conditions:

1. The study is at least 3 days old. The study started at 2027-01-01T14:03Z (the deploy), so the first possible time is 2027-01-04T14:03Z.
2. Each arm has at least 30 mature issues.
3. The H1 effect has a confidence of 99.7% (z < −3, two-sided).
4. No guardrail has a real breach. A breach that comes from one event in an arm (one decision or one stall) is not a real breach. The report shows the numerators, so the maintainer can see the events.

Each daily look adds a chance of a false result. For this reason the early limit is z < −3 (the Haybittle-Peto limit) and not z < −1.96. No automatic action happens. The maintainer records the decision on #2801. When the four conditions are not all true, the 83-issue target and the 95% limit (z < −1.96) stay the rule.

**Freeze.** Do not change these items during the study: the key, `RULES_VERSION`, the salt, the text of `handover-evidence.md`, `EVIDENCE_PHRASES` in `workflow/lib/corrections.mjs` and the verifier text. A change to one of them starts a new study. The `rules` hash in `experimentVersion` shows drift in the reference text. The `failCause` classifier is not part of the freeze.

**Report command.** `node scripts/context-experiment.mjs rules [--since DATE] [--json]` prints the study. The function `rulesReport` in `workflow/lib/handover-experiment.mjs` computes it. The command reads local run records, events and decisions, the usage rows of the implementer runs, and one read-only `git log` of the current branch. It makes no network call, no `gh` call and no write. With the key off, no run record has an arm, so the report is empty: all counts are 0 and all rates are null.

- Enrollment: the first implementer run of the issue has the phase `implement`, starts at or after `--since`, and holds `handoverRulesExperiment` with the version `handover-rules-v1`. An issue whose first turn has no such field stays out.
- Maturity and mixed issues follow the rules above. A merge inside the 48 hours ends the window. An issue is mixed when an implementer run in its window has another arm or no arm.
- Per arm, the report gives the counts (enrolled, mature, pending, mixed, merged), verifier fails for each mature issue with the sample SD, and the first verifier pass rate. A verifier fail is a verifier run on the issue or its PR with the result `fail` and no reconciliation mismatch, that ended inside the issue window. Each run counts once.
- H1: `z = (mean_t − mean_c) / sqrt(sd_t² / n_t + sd_c² / n_c)`. The `z` is null when an arm has fewer than 2 mature issues or the denominator is 0. The report shows the target status against 83 mature issues for each arm.
- Early adoption: the report has an `early` field with `minDays` (3), `minMature` (30), `zLimit` (−3), `days`, `met` (`days`, `mature`, `z`) and `ready`. `days` is the time from the study start to `asOf`. The study start is `--since` when given. If not, it is the first start of the earliest enrolled issue. `days` is null when no issue is enrolled. `ready` is true only when `met.days`, `met.mature` and `met.z` are all true. The field does not decide the guardrail condition. The maintainer checks each breach by hand. See [Stop rule](#handover-rules-experiment) above.
- Fail causes: `failCause` reads the verifier `result.summary` and gives the first match of `failed-before`, `self-review`, `final-head`, `unmet-ac`, `docs-drift`, `deviations`, `corrections`, then `other`. The cause counts add up to the fail count. `failCause` reads the raw `result.summary` each time the report runs. It reclassifies all runs in both arms. It does not affect H1. A change to the classifier does not start a new study.
- Drift: the report warns when the treatment arm shows more than one `rules` hash.

Each guardrail shows a numerator and a denominator for each arm. "In the window" means from the first start of the issue to its merge, or 48 hours. The `breaches` list names each guardrail that holds.

| Guardrail | Numerator / denominator | Source | Breach |
|---|---|---|---|
| `reverts` | merged PRs reverted within 7 days / merged PRs at least 7 days old | `git log`: a commit whose body says `This reverts commit <merged sha>`, or whose subject is `Revert "… (#<pr>)"` | treatment rate above control |
| `findings` | merged PRs with a reviewer finding open at merge / merged PRs with a reviewer run | a reviewer run with findings, and no implementer turn after it before the merge (a local proxy) | one case in the treatment arm |
| `decisions` | decision records for the issue or its PR in the window / mature issues | decision records | treatment rate above control |
| `turns` | implementer turns / mature issues | run records | rise above 20% |
| `cost` | implementer cost / merged PRs with complete usage | usage rows | rise above 20% |
| `hours` | hours to merge / merged PRs | run records and `merged` events | rise above 20% |
| `stalls` | issues with a `stall` event in the window / mature issues | events | treatment rate above control |
| `blocked` | issues with a needs-user run or a `blocked:<n>` decision / mature issues | run records and decisions | treatment rate above control |
| `falseBlock` | printed as `manual`, with the treatment PR count as denominator | none locally | check by hand |

A rate guardrail compares the treatment rate with the control rate. A control arm with no data counts as rate 0. A rise guardrail needs data in both arms: with none in the control arm, it has no comparison and no breach. The change for the rises is treatment / control − 1, and it is empty when an arm has no data. A merge younger than 7 days counts as pending in `reverts`. If `git log` is not available, the report says so and `reverts` has no data.

The result report and the adopt-or-retire decision are tracked by #2801.

## Planned Eva trials

The studies above grant no permission for Eva strategy trials (`docs/project-eva/README.md`, Experimental scope).
Require the local `strategyTrials` grant and explicit maintainer selection of the repository and tasks before assignment.
Exclude unselected requests. Keep synthetic cases offline. Freeze the baseline and bound exposure before the first assignment.
Stop on revocation, harm or excess cost. Keep the baseline if evidence is incomplete.
A trial result cannot authorize rollout or change a shared prompt, profile or kit default.
