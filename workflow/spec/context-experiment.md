# Local context experiment

The offline script in [the guide](../../docs/development.md#measuring-claude-implementer-context-costs) reads the engine runs of this origin and the Claude Code projects directory. The directory is under `CLAUDE_CONFIG_DIR`, or the default home. Each window uses admission time, with an inclusive start and an exclusive end, and filters by profile. The script reads run records from the runs folder and its dated subfolders. Only Claude implementer turns are priced from transcripts. Turns of any other provider stay in the sample. They are excluded from cost means with the reason "no usage source" and counted for each provider. Comparison groups also include the provider.

- The unit is a completed implementer turn that ends at or before the cutoff. Only parent transcript requests in the run workspace between admission and end count. A user turn header and the report run ID anchor the attribution. A duplicate request ID counts once. Subagents are excluded. Missing matches, unfinished turns and unsupported models are excluded from cost means. The report shows the count of malformed lines. Incomplete usage or an unknown cache lifetime fails the calculation.
- The gap is the elapsed time between the preceding assistant record in the same transcript and the first observed response of the turn. First and later refer to the issue in each observation window. Compare only turns with equal phase, configured model, effort, position and gap band (under one hour, or at least one hour). An unknown gap has no match. Weight the baseline group means by the observed matched turn counts. A missing match or a zero denominator gives no percentage.
- For Claude Sonnet 5.5, the frozen [standard API rates](https://platform.claude.com/docs/en/about-claude/pricing) per million tokens are USD 2 input, 10 output, 2.50 five-minute write, 4 one-hour write and 0.10 cache read. Estimates exclude other charges and cannot predict subscription quota.
- The first verifier run for each issue admitted in a window counts toward the first-pass rate if its outcome is pass or fail. Other first outcomes are reported separately. All verifier fail verdicts and all revise, ci-fix and review-fix admissions are counted separately. These follow-ups can have causes other than verifier findings. Quality metrics span the whole window and can mix verifier models.
- Keep derived counts, timestamps, IDs and run metadata locally. Never store prompt text, tool results or workspace paths in the report. Baseline initialization needs a nonempty, complete sample. Excluded turns fail it unless you pass `--allow-excluded`. The excluded counts and reasons are then stored with the baseline. With that flag, the script also accepts a sample of providers without a usage source. That sample supports only quality and throughput figures. Reporting never changes the baseline, the provider transcripts or the engine state.
- The optional `--name` option selects a separate study below `.apm/context-experiment/studies/`. A name starts with a lowercase ASCII letter or digit. It can contain lowercase letters, digits, underscores and hyphens, up to 64 characters. Without the option, the original paths stay in use. Each study has its own baseline and its own latest comparison.

## Handover preflight

With `handoverPreflight: true`, a stable hash of the experiment's salt, repository and issue assigns the issue to control or preflight. In the preflight arm, the launcher adds the preflight on implementation turns and turns carrying reviewer findings, including when a conflict or CI failure supplies the turn's phase. Before returning `awaiting-approval`, the implementer runs the existing PR artifact and corrections checks and reconciles the current head, self-review range and local test evidence. For reviewer findings, the implementer uses the findings already read to check that each has a row in the PR body. The implementer addresses omissions in the same turn and records checks it cannot run. The verifier still judges the handover. Each experimental turn records its assignment and any verifier run IDs in its inbox.

- `node scripts/context-experiment.mjs handover [--since DATE] [--json]` uses the registry's first started implementation for enrollment. An issue already running when the experiment starts does not enter the comparison. Each issue has 48 hours from that first start, with pending and mixed-assignment issues counted separately. The overall results and the breakdown by initial profile, provider, model and effort use the same eligibility rules.
- The primary measure is turns per eligible issue that carry a verifier failure whose summary mentions self-review, corrections, checks or handover artifacts. The classifier is an approximation and also counts work bundled into a CI fix or branch sync. The report counts all revise-phase turns separately. It uses the first definitive verifier outcome that the engine has not marked as a head mismatch. It also reports merges recorded by the engine within 48 hours and mean start-to-merge hours.
- API-equivalent implementer cost per merged PR uses PRs with priced usage for every started implementation turn up to merge. The report shows that coverage separately. Unsupported models and providers, incomplete usage and missing transcripts leave that PR out of the cost mean. Verifier cost and subscription billing are outside this measure. Keep the registry, events and transcripts until the report runs.

## Version record

Each new implementer run record carries `experimentVersion`: `{ commit, version, template, layout, preflight }`. The engine writes it after it builds the prompt, on every implementer launch. It writes it again whenever it builds the prompt of the same run later (the held continuation, the quota resume and the retried create), so the record shows the version of the prompt the session received. `commit` is the short engine commit (null when unknown) and `version` is the kit version. The three hashes are the first 16 hex characters of a sha256 of text that holds no task content: `template` hashes the implementer role prompt built from a fixed placeholder job with the run's own arms, `layout` hashes the same prompt with the preflight off (it moves only when the layout or the report contract changes), and `preflight` hashes the preflight lines. No prompt text, tool result or path is stored. Records without the field stay valid and count as `unknown`.

The handover report lists the distinct `commits`, `templates`, `layouts` and `preflights` seen on the implementer runs of each arm, layout arm, cell and stratum. Only runs inside an issue's own window count: runs up to the issue's merge or the end of its follow-up, and only runs in the same handover and layout arms as the issue's first run. A turn after the window (for example a reopened issue) never changes the lists or raises a warning. Its `warnings` list names a change of the treatment text during the study: two or more known preflight hashes in the preflight arm, or in one layout arm two or more known layout hashes. `unknown` values never raise a warning.

## Prompt layout

With `promptLayoutExperiment: true`, a second stable hash assigns each issue to the original prompt layout or the stable-prefix layout. The two hashes use distinct, fixed, randomly generated salts. This gives independent assignment with about one quarter of issues in each combination when both experiments are on. The observed counts can differ. Keep each salt fixed for its experiment version. Log both versioned assignments on each implementer run.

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

**Freeze.** `handoverPreflight`, `promptLayoutExperiment`, `VERSION`, `LAYOUT_VERSION`, both salts, the preflight and layout prompt text, the `handoverFinding` classifier and `FOLLOW_UP_HOURS` (the 48-hour window that decides maturity) stay fixed until the target is reached. A change needs a new version and a new enrollment count.

The `handover` report prints `<cell>: <mature>/<target> mature` for each cell and whether every cell has reached the target. `--json` carries `target` (`perCell`, `cells`, `reached`) and, for each cell, `handoverRevisesSd`.
