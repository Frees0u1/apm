# Stats data: the repository data that Eva and the stats reads already collect

Issue #2599, part of the Stats epic (#2598). This report lists each dataset that exists today. It states the source, the fields, the window rule, the denominator, and whether the board can read it today. It states the read cost and the freshness of each dataset. It ends with one candidate list. No code changed.

## Conclusions

1. **The board can read five live datasets today.** These are the `apm.stats` RPC (transcript totals, permission stats, delivery stats), the `apm.supervisor.summary` RPC (the supervisor day), and the transcript reads behind them. Every one of them follows the Stats window the user selects. Every one of them is a hero-number or section candidate.
2. **Eva holds twelve offline datasets.** These are the snapshot inputs (runs, merged, events, decisions, CI events, implementer events, permission events) and the eight collectors (quality, intervention, ci-recovery, permissions, failures, review-outcomes, coverage-gaps, proposals), plus the two sample sources that feed proposals (eslint-suppressions, doc-links). None of them is board-readable today. Each one needs a new collection (for example, the board reads `report.json` or a new RPC serves it). None of them is a candidate as it stands.
3. **Hero numbers must be pure counts, rates, or medians with a stated denominator.** Five board datasets meet this bar (see the candidate list). A dataset that carries a target path, a symbol, a file list, or a raw command example is not a hero number as it stands, even when the board reads it today. The permission `top` list with its command example is such a case.
4. **The two sources use different windows and different denominators.** Eva uses a fixed UTC window passed as arguments. The board uses the selected Stats window (24h, 7d, 30d, all). A candidate never mixes the two. Each candidate below names its own denominator.

## Candidate list

### Hero-number candidates

| Candidate | Source | Reason |
|---|---|---|
| Merged PRs in the window | `delivery.merged` | A hard count with the window itself as the denominator. |
| Median cycle time | `delivery.cycleMedianMs` | One number per window. Null-safe (null when no start time exists). |
| First-pass rate | `delivery.firstPassRate` | A quality signal with a stated denominator (merged PRs in the window). |
| Total cost and total tokens | `apm.stats` totals | Single sums. Cost is a list-price estimate, and the view must keep that label. |
| Total active time | `apm.stats` totals | A single sum with a stated rule (gaps over 30 minutes are out). |

### Section candidates

| Candidate | Source | Reason |
|---|---|---|
| Per-day delivery series | `delivery.series` | One row per UTC day. Feeds the tile trend lines. |
| By-agent table | `delivery.byAgent` | Per-profile PRs, merges, revise rounds, cost, and tokens. |
| Permission flow | `permissionStats.flow` | Request ends that already feed the board chart. |
| By-role and by-issue cost tables | `apm.stats` byRole and byIssue | Already computed. Issue titles come from the board. The "No issue" row stays labeled. |
| Supervisor day counts | `supervisorDay` | Daily operations load with a calendar-day window. |

### Not candidates as they stand

| Dataset | Reason |
|---|---|
| Every Eva collector and every snapshot input | Offline only. Each one needs a new collection before the board can read it. |
| `proposals`, `coverage-gaps`, `eslint-suppressions`, `doc-links` samples | Each sample carries a file path and a symbol target. |
| Snapshot `merged[].files` | Each merge carries its repo-relative file list. Aggregate before display. |
| Board `permissionStats.top[].example` | Each entry carries a raw command example. Scrub before hero use. |
| `quality` regression rate | Offline, and it also needs a local regression-evidence file. |

## Evidence: the datasets

### Snapshot inputs (`scripts/eva/snapshot.mjs`, `readSnapshot`)

The snapshot is one versioned JSON document (`eva.snapshot` v1). It reads the engine state directory. It imports no engine code and migrates nothing.

| Input | Fields | Window rule | Denominator | Board-readable today |
|---|---|---|---|---|
| `runs` | run, role, phase, attempt, state, ref (issue, pr), profile, provider, model, times (admitted, started, ended, reported, updated), result (status, findings count, head) | Admitted in reach (one window length before `since`), kept when admitted before `until` | Input (none) | No |
| `merged` | pr, issue, sha, base, at, files (SAFE_PATH only, capped at 200 per PR), origin, domain, size | `at` in [`since`, `until`) | Input (none) | No |
| `events` | kind, at, id, key, run, issue, pr, target, decisionKind, option, resolutionClass, reasonClass | `at` in [`since`, `until`) | Input (none) | No |
| `decisions` | id, kind, key, target, ref, status, at, closedAt, answer (option, at, actor) | Open, or touched at or after `since` (with one window of lookback) | Input (none) | No |
| `ciEvents` | at, issue, pr, head, failures (sha256 hash, 16 hex chars) | `at` in [`since` − length, `until`) (one window of lookback for linking) | Input (none) | No |
| `implementerEvents` | at, issue, pr, event | `at` in [`since` − length, `until`) (one window of lookback for linking) | Input (none) | No |
| `permissionEvents` | at, kind, run, role, provider, issue, request, decision, answer, ruleKey, ruleClass, tier, waitMs, resolutionClass, grant, shape (safe pattern only) | `at` in [`since`, `until`) | Input (none) | No |

Window rule for all: the caller passes explicit `since` and `until` ISO instants. Nothing defaults to the clock. Raw commands, rule texts with hosts or paths, and failure classes never enter the snapshot: CI failures are hashed, permission shapes pass only a safe grammar, and unknown fields count as nulled.

- Read cost: bounded by the shared budget (`maxBytes`, `maxFileBytes`, `maxRecords`). The report records per-input coverage (files, records, bytes, missing, invalid, truncated, afterCutoff, nulled).
- Freshness: offline report only (`npm run eva:report`). Never live, never cached.
- Private text: `merged[].files` carries repo-relative paths. This input needs aggregation before display.

### Quality (`scripts/eva/quality.mjs`, `measureQuality`)

- Fields: cohort size, outcomes (firstPass, rework, blocked, abandoned, open, unknown), regressions (merges, mature, immature, confirmed, clean, missing, revertOnly), rates, denominators, exclusions, per-issue entries with labels.
- Window rule: the cohort is the set of issues whose first visible implementer run was admitted in [`since`, `until`). A merge is mature when `merge.at + 7 days <= cutoff` (default `maturityDays` 7). Only a regression record inside [`merge.at`, `merge.at + 7 days`) of a mature merge confirms.
- Denominators: firstPass and rework use merged PRs; blocked and abandoned use cohort issues; regression uses evaluated merges (confirmed plus clean).
- Board-readable today: no. It needs a new collection.
- Read cost: pure function over the snapshot plus an optional local JSONL evidence file. Bounded by the budget.
- Freshness: offline report only.
- Private text: none as it stands (counts and issue numbers only). It still needs a new collection, so it is not a candidate as it stands. Without an evidence file, regressions stay `missing` (missing evidence never reads as success).

### Intervention (`scripts/eva/intervention.mjs`, `measureIntervention`)

- Fields: person-required counts per admitted issue (with origin, size, and domain splits), recovery classes (auto, quota, retry, manual-retry, maintainer), stall delays.
- Window rule: the snapshot window. Stall recovery uses a 24-hour horizon (`DEFAULT_HORIZON_MS`).
- Denominators: admitted issues in the window (per admitted issue for the headline measure).
- Board-readable today: no. It needs a new collection.
- Read cost: pure function over the snapshot. Bounded by the budget.
- Freshness: offline report only.
- Private text: none as it stands (counts only). Not a candidate as it stands (no collection).

### CI recovery (`scripts/eva/ci-recovery.mjs`, `traceCiRecovery`)

- Fields: traces that link CI-fix events to CI-fix implementer runs and merges, with classes `ci-unresolved`, `ci-repeated`, and `ci-rerun`, plus ambiguous links with reasons.
- Window rule: the snapshot window (CI events carry the lookback of one window length).
- Denominators: one per class (affected PRs or issues). Stated per trace.
- Board-readable today: no. It needs a new collection.
- Read cost: pure function over the snapshot. Bounded by the budget.
- Freshness: offline report only.
- Private text: none as it stands (issue and PR numbers and failure hashes only). Not a candidate as it stands (no collection).

### Permissions (`scripts/eva/permissions.mjs`, `measurePermissions`)

- Fields: volume (per admitted issue), outcomes, asks by settler (maintainer, supervisor, grant, broker, paseo, dismissed, other, open), denials by class (invariant, rule, manifest, policy, needs, other), grant and rule-gap counts, top asked rule keys and top denied shapes. Each measure carries a numerator, a denominator, coverage, exclusions, and provider, role, and provider-by-role splits.
- Window rule: the snapshot window.
- Denominators: broker decisions per run admitted in the window, and per admitted issue for all records. Calls that compiled rules allow never reach the broker, so no per-call denominator exists (the stated blind spot).
- Board-readable today: no. It needs a new collection.
- Read cost: pure function over the snapshot. Bounded by the budget.
- Freshness: offline report only.
- Private text: none as it stands (rule keys and safe shapes only). Not a candidate as it stands (no collection).

### Failures (`scripts/eva/failures.mjs`, `failuresCollector`)

- Fields: ranked failure classes (regression, rework, verify-fail, review-findings, human-intervention, unrecovered-failure, repeated-failure, stall-delay, open-decision-wait, ci-unresolved, ci-repeated, ci-rerun) with affected-issue counts and capped evidence (100 max). A class recurs when it covers at least 3 issues. Sub-cause rules cover rework and verify-fail.
- Window rule: the snapshot window (it reuses the quality, intervention, review-outcomes, and ci-recovery measures).
- Denominators: one per class (affected issues, with the class count).
- Board-readable today: no. It needs a new collection.
- Read cost: pure function over the snapshot. Bounded by the budget.
- Freshness: offline report only.
- Private text: evidence entries name runs, issues, and PRs. Not a candidate as it stands.

### Review outcomes (`scripts/eva/review-outcomes.mjs`, `extractReviewOutcomes`)

- Fields: samples in 8 classes (`review-findings`, `review-clean`, `review-failed`, `verify-pass`, `verify-fail`, `verify-needs-user`, `verify-failed`, `report-missing`) with target (`issues/<n>` or `prs/<n>`), role as symbol, and evidence (run, issue, PR, attempt, findings count). One outcome per (target, role, class, revision).
- Window rule: the sample counts when its observation time (reported, ended, or updated) falls in [`since`, `until`).
- Denominators: classified reviewer and verifier runs (with excluded, unclassifiable, no-revision, duplicate, and outside-window counts).
- Board-readable today: no. It needs a new collection.
- Read cost: pure function over the snapshot. Bounded by the budget.
- Freshness: offline report only.
- Private text: none as it stands (the snapshot holds no finding text, summary, or path). Not a candidate as it stands (no collection).

### Coverage gaps (`scripts/eva/coverage-gaps.mjs`, `detectCoverageGaps`)

- Fields: samples of class `complex-uncovered-branch` with file path and function symbol targets.
- Window rule: none (a point in time). The source tree counts at the report revision, and the observation time is the end of the window. Default roots: `bin/`, `scripts/`, `server/`, `shared/`, `workflow/lib/`. Default complexity threshold: 10.
- Denominators: scanned files and functions (with exclusion reasons).
- Board-readable today: no. It needs a new collection, plus an lcov file at report time.
- Read cost: parses source text and reads an existing lcov file. Runs no test and spawns no process. Bounded by the budget.
- Freshness: live scan at report time, pinned to the report revision. Still offline only.
- Private text: each sample carries a file path and a symbol. Not a candidate as it stands.

### Proposals (`scripts/eva/proposals.mjs`, `selectProposals`)

- Fields: at most 2 repair or diagnosis proposals (`SLOT_LIMIT`), keyed and deduplicated, with fixed template texts (hypothesis, acceptance, risk, rollback), affected-issue lists, and exclusion reasons (capacity, duplicate, open-work, rejected-unchanged, and others).
- Window rule: none (selection over the current failures and samples).
- Denominators: affected issues per proposal.
- Board-readable today: no. It needs a new collection.
- Read cost: pure function over failures and samples. Bounded by the budget.
- Freshness: offline report only.
- Private text: each proposal carries a target path or symbol. Not a candidate as it stands.

### ESLint suppressions (`scripts/eva/eslint-suppressions.mjs`, `scanSuppressions`)

- Fields: samples in 2 classes (`active-violation`, `obsolete-suppression`) with file path and rule-symbol targets. Input checkpoint: `eslint.suppressions` v1 (the `eslint-suppressions.json` file at the report revision).
- Window rule: none (a point in time). The scan reads the tree at the report revision.
- Denominators: scanned suppression entries (with reason counts: stale-revision, rule-unavailable, file-missing, parse-error, too-large, bad-entry).
- Board-readable today: no. It needs a new collection.
- Read cost: a tree scan at one revision. Bounded by the budget.
- Freshness: live scan at report time, pinned to the report revision. Still offline only.
- Private text: each sample carries a file path and a rule symbol. Not a candidate as it stands.

### Doc links (`scripts/eva/doc-links.mjs`, `scanLinks`)

- Fields: samples of class `missing-local-target` with source path and link targets. Scan roots: `docs` and `workflow/spec`. Input checkpoint: `git.tree` v1.
- Window rule: none (a point in time). The scan reads the tree at the report revision.
- Denominators: scanned links (with exclusion reasons).
- Board-readable today: no. It needs a new collection.
- Read cost: a tree scan at one revision. Bounded by the budget.
- Freshness: live scan at report time, pinned to the report revision. Still offline only.
- Private text: each sample carries paths, but only under the public docs roots. Still not a candidate as it stands (no collection).

### Board transcript reads (`workflow/lib/stats.mjs`, `collect`)

- Fields: per run: provider, id, role, phase, issue, PR, label, start, end, activeMs, messages, tokens (input, output, cacheRead, cacheWrite, cacheWrite1h), models, costUsd, unpriced flag. Cost is an API list-price estimate (a subscription is not billed per token).
- Window rule: the selected Stats window (`--since 24h, 7d, 30d, or all`; a bare date is UTC midnight). Only activity inside the window counts. Default: last 30 days for the CLI, 7d for the board view.
- Denominators: runs in the window. Grouped by role, issue, provider, model, or run.
- Board-readable today: yes, through the `apm.stats` RPC (totals, byRole, byIssue). Only on the host that ran the agents and holds a checkout of the repository.
- Read cost: parses every transcript file of the window (Claude, Codex, agy run records). A full-window read can time out or exceed its buffer. The server caps a read at 60 seconds (120 seconds for all time).
- Freshness: live CLI read per request, held in a 2-minute server cache (`STATS_TTL`). A cold server first serves its last saved read marked `stale`, then refreshes.
- Private text: none in the aggregates. Transcript contents stay on the host.

### Board permission and delivery reads (`permissionStats`, `deliveryStats`, `permissionFlow`)

- Fields: permission rates (requests, rule, denied, pending, unattended, manual and manual rate, runs, manual runs, run rate), the permission flow (whitelist, blacklist, escalated ends: autopilot, human once or always or denied or answered or advance, later allowed or denied, unrecorded closed or open), per-day and per-role splits, top commands with counts and one example each; delivery figures (merged, median cycle time, first-pass rate, findings per PR), the previous window, the change, the per-day series, and the per-agent rows (PRs, merged, revise rounds, median, cost, tokens, unpriced).
- Window rule: the selected Stats window. Delivery also reads the previous window of equal length. Delivery is null for `--since all`.
- Denominators: broker requests in the window (permission rates), merged PRs in the window (delivery rates), one UTC day (series rows).
- Board-readable today: yes, through the `apm.stats` RPC. The flow already feeds the board chart. The tiles, the totals strip, and the agent table already show the delivery figures.
- Read cost: same transcript and event read as above, plus the engine run records and merge events. Same timeouts.
- Freshness: same live read with the same 2-minute cache and stale-saved startup.
- Private text: `top[].example` carries one raw command per command. It is not a candidate as it stands.

### Supervisor day (`supervisorDay`, `apm.supervisor.summary`)

- Fields: swaps, permissions (approved, escalated), code decisions (approved, escalated), and filed process-defect issues (issue plus title).
- Window rule: the calendar day of the effective report time zone (the host zone by default), from its first instant.
- Denominators: events of that day (counts only).
- Board-readable today: yes, through the `apm.supervisor.summary` RPC with the same checkout resolution (Settings path, registry, or workspace).
- Read cost: reads the supervisor events of one day. Held in a 60-second cache (`SUPERVISOR_TTL`).
- Freshness: live read per request.
- Private text: defect titles name issues. Titles stay inside the board.

## Follow-up slices

1. **Stats tab build (epic #2598).** Uses the candidate list above. Needs the Stats tab design first (out of scope here).
2. **A new collection for Eva figures.** Serve `report.json` (or one new RPC over it) so the board can read offline quality, intervention, and delivery-history figures. Needs a privacy pass over paths and examples first. Size M.
