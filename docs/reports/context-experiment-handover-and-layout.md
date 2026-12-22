# Handover Preflight and Stable-Prefix Layout Experiment Report

**Study window:** 2026-12-17 to 2026-12-22 (analysis snapshot: 2026-12-21T22:07Z / 2026-12-22 06:07 UTC+8)
**Repository:** `Frees0u1/apm`
**Spec:** [workflow/spec/context-experiment.md](../../workflow/spec/context-experiment.md)
**Outcome issue:** #1373

## 1. Executive Summary and Decisions

All four cells of the 2x2 factorial study exceeded the pre-specified target of 22 mature issues (48-hour follow-up):

- `control / control`: **38 / 22** mature
- `control / stable-prefix`: **37 / 22** mature
- `preflight / control`: **40 / 22** mature
- `preflight / stable-prefix`: **43 / 22** mature
- **Total:** **158 mature issues** (all Claude, all merged; 207 enrolled total including 49 pending issues)

### Adoption Decisions

1. **Adopt `handoverPreflight` (100% rollout, default `true`).**
   - Pre-specified 4-cell main effect on handover revises per mature issue: **`-0.29`** (SE `0.110`, 95% CI `[-0.50, -0.07]`, **`z = -2.59`**), passing the spec adoption threshold (`z < -1.96`).
   - Two-group mature comparison: `0.83 -> 0.54` (`-0.28`, `-34.4%`, 95% CI `[-0.50, -0.06]`).
   - Direction was consistent across every concurrency and cutover window (`-29%` to `-64%`), with no increase in implementer cost or time to merge.
2. **Retire `promptLayoutExperiment` (`stable-prefix` layout; keep original layout).**
   - Core cache hypothesis failed: cache read share showed zero lift on first requests (`47.3% -> 46.7%`, `-0.6` pp), all turns (`97.8% -> 97.8%`, `0.0` pp), and `<1h` warm turns (`99.1% -> 99.0%`, `0.0` pp, already at the ceiling).
   - Combining `stable-prefix` with `preflight` produced a statistically significant **negative interaction** (`+0.58` handover revises/issue, 95% CI `[+0.14, +1.01]`, `z = +2.62`), regressing handover revises from `0.43` (`preflight / original`) back to `0.65` (`preflight / stable-prefix`).
   - `promptLayoutExperiment` is kept as a retired no-op config key (default `false`) so existing local configs do not error.

---

## 2. Experiment 1: Handover Preflight Results

All differences are treatment minus control, with relative change (`%`) and 95% normal confidence intervals. Cost is Claude Sonnet 5.5 API-equivalent implementer cost (excluding verifier runs).

| Metric | Mature issues (`n = 75 / 83`, Claude) | All enrolled (`n = 100 / 107`) |
|---|---|---|
| **Handover revises / issue (primary)** | `0.83 -> 0.54`, **`-0.28` (`-34.4%`)**, `[-0.50, -0.06]` | `0.82 -> 0.49`, **`-0.33` (`-40.7%`)**, `[-0.52, -0.15]` |
| All revise-type turns / issue | `1.71 -> 1.47`, `-0.24` (`-13.9%`), `[-0.59, +0.11]` | `1.77 -> 1.55`, `-0.22` (`-12.4%`), `[-0.54, +0.10]` |
| First verifier pass rate | `34.7% -> 48.8%`, `+14.1` pp (`+40.7%`), `[-1.3, +29.5]` | `29.9% -> 42.5%`, `+12.6` pp (`+42.0%`), `[-0.6, +25.7]` |
| Merge rate | `100.0% -> 98.8%`, `-1.2` pp (`-1.2%`), `[-3.6, +1.2]` | `97.0% -> 98.1%`, `+1.1` pp (`+1.2%`), `[-3.1, +5.4]` |
| Implementer USD / issue (Claude) | `$2.40 -> $2.30`, `-$0.09` (`-3.9%`), `[-0.52, +0.33]` | `$2.43 -> $2.33`, `-$0.10` (`-4.0%`), `[-0.52, +0.33]` |
| Implementer turns / issue | `3.19 -> 2.96`, `-0.22` (`-7.0%`), `[-0.75, +0.30]` | `3.21 -> 3.01`, `-0.20` (`-6.3%`), `[-0.65, +0.24]` |
| Hours to merge | `1.64 -> 1.64`, `+0.01` (`+0.5%`), `[-0.64, +0.66]` | `1.74 -> 1.74`, `+0.00` (`+0.0%`), `[-0.55, +0.55]` |

### Window Consistency (Handover Revises / Issue)

| Window (UTC+8) | Enrolled (mature) | Control -> Preflight | Diff (`%`) |
|---|---|---|---|
| W2: concurrency 2 (before 12-18 21:18) | 78 (78) | `0.58 -> 0.38` | `-0.20` (`-34.4%`) |
| W5a: concurrency 5, pre-#1116 (12-18 21:18 to 12-19 11:39) | 34 (34) | `1.24 -> 0.88` | `-0.35` (`-28.6%`) |
| W5b: concurrency 5, post-#1116 (12-19 11:39 to 12-19 23:30) | 44 (44) | `0.87 -> 0.62` | `-0.25` (`-28.8%`) |
| W1+: concurrency 1 and post-12-21 override removal (from 12-19 23:30) | 51 (2) | `0.81 -> 0.29` | `-0.52` (`-64.2%`) |

Recomputed pooled within-cell standard deviation across the 158 mature issues is `0.693` (higher than the initial truncated estimate of `0.494`), corresponding to `42` issues/cell for 80% power at `Δ = 0.30`. The observed cell sizes (`37`–`43`) already sit at that scale.

---

## 3. Experiment 2: Stable-Prefix Layout Results

### Core Cache and Per-Request Cost Metrics (Claude Priced)

| Metric | Mature issues (`n = 77 / 80`) | All enrolled (`n = 82 / 87`) |
|---|---|---|
| **First-request cache read share** | `47.3% -> 46.7%`, `-0.6` pp (`-1.2%`), `[-2.7, +1.5]` | `47.6% -> 47.0%`, `-0.5` pp (`-1.1%`), `[-2.5, +1.4]` |
| All-turns cache read share | `97.8% -> 97.8%`, `0.0` pp (`0.0%`), `[-0.3, +0.3]` | `97.8% -> 97.8%`, `0.0` pp (`0.0%`), `[-0.3, +0.3]` |
| `<1h` warm-turn cache read share | `99.1% -> 99.0%`, `0.0` pp (`0.0%`), `[-0.2, +0.1]` | `99.1% -> 99.0%`, `-0.1` pp (`-0.1%`), `[-0.2, +0.1]` |
| `<1h` cache write tokens / request | `1773 -> 1737`, `-36` (`-2.0%`), `[-303, +231]` | `1768 -> 1745`, `-23` (`-1.3%`), `[-274, +228]` |
| **USD / request (pooled per issue)** | `$0.0335 -> $0.0315`, `-$0.0020` (`-6.0%`), `[-0.0041, +0.0001]` | `$0.0336 -> $0.0315`, `-$0.0021` (`-6.1%`), `[-0.0041, -0.0000]` |
| USD / request median | `$0.0309 -> $0.0306` (`-0.9%`) | `$0.0319 -> $0.0308` (`-3.4%`) |
| Context tokens / request | `153k -> 146k`, `-7.5k` (`-4.9%`), `[-18.8k, +3.7k]` | `153k -> 146k`, `-7.5k` (`-4.9%`), `[-18.5k, +3.5k]` |
| Implementer USD / issue | `$2.49 -> $2.22`, `-$0.27` (`-10.9%`), `[-0.69, +0.15]` | `$2.52 -> $2.25`, `-$0.27` (`-10.8%`), `[-0.70, +0.15]` |

### Guardrail Metrics

| Metric | Mature issues (`n = 78 / 80`) | All enrolled (`n = 102 / 105`) |
|---|---|---|
| Handover revises / issue | `0.71 -> 0.65`, `-0.06` (`-7.8%`), `[-0.28, +0.17]` | `0.70 -> 0.60`, `-0.10` (`-13.8%`), `[-0.29, +0.10]` |
| All revise-type turns / issue | `1.67 -> 1.50`, `-0.17` (`-10.0%`), `[-0.52, +0.18]` | `1.79 -> 1.52`, `-0.27` (`-15.1%`), `[-0.58, +0.04]` |
| First verifier pass rate | `37.7% -> 46.3%`, `+8.6` pp (`+22.8%`), `[-6.9, +24.1]` | `32.7% -> 40.2%`, `+7.5` pp (`+23.0%`), `[-5.7, +20.8]` |
| Merge rate | `98.7% -> 100.0%`, `+1.3` pp (`+1.3%`), `[-1.2, +3.8]` | `99.0% -> 96.2%`, `-2.8` pp (`-2.9%`), `[-7.0, +1.3]` |
| Implementer turns / issue | `3.19 -> 2.95`, `-0.24` (`-7.6%`), `[-0.76, +0.27]` | `3.29 -> 2.92`, `-0.37` (`-11.2%`), `[-0.81, +0.07]` |
| Hours to merge | `1.76 -> 1.53`, `-0.23` (`-12.9%`), `[-0.89, +0.43]` | `1.78 -> 1.70`, `-0.07` (`-4.0%`), `[-0.63, +0.48]` |

---

## 4. Four-Cell Breakdown and Negative Interaction

| Cell (mature issues) | Mature | Handover revises / issue | First verifier pass | Complete-PR USD / issue | Priced USD / issue (mean / med) | USD / req (mean / med) |
|---|---:|---:|---:|---:|---:|---:|
| `control / control` | 38 | `1.00` | `21.1%` | `$2.62` | `$2.62` / `$2.52` | `$0.0346` / `$0.0328` |
| `control / stable-prefix` | 37 | `0.65` | `48.6%` | `$2.17` | `$2.17` / `$1.77` | `$0.0316` / `$0.0300` |
| **`preflight / control`** | **40** | **`0.43`** | **`53.8%`** | **`$2.21`** | `$2.36` / **`$1.91`** | `$0.0324` / **`$0.0298`** |
| `preflight / stable-prefix` | 43 | `0.65` | `44.2%` | `$2.26` | `$2.26` / `$2.10` | `$0.0314` / `$0.0312` |

- Under the original layout, adding `preflight` cut handover revises from `1.00` to `0.43` (`-57%`).
- Under `stable-prefix`, adding `preflight` produced `0.65 -> 0.65` (`0%`). The interaction term is `+0.58` (95% CI `[+0.14, +1.01]`, `z = +2.62`).
- Likewise, the apparent `-6%` / `-11%` cost difference for `stable-prefix` in the marginal table comes almost entirely from the high-rework `control / control` cell (`$2.62`, 74.1 requests/issue). Once `preflight` is enabled (`preflight / control` vs. `preflight / stable-prefix`), adding `stable-prefix` yields no reliable cost reduction (`-$0.10` / `-4.2%` mean, 95% CI `[-$0.69, +$0.49]`; median cost per issue rises from `$1.91` to `$2.10`, and median USD/request rises from `$0.0298` to `$0.0312`).

---

## 5. Experiment 2 Diagnosis: Workload Nature vs. Prompt Characteristics

An anatomy of the 157 priced mature Claude issues (`471` turns, `10,948` requests, `$368.73` total API-equivalent cost) shows why `stable-prefix` had negligible cache impact. Both prompt architecture and workload shape bound the effect tightly:

### Prompt Characteristics

1. **Tiny share of initial context:** The entire APM implementer user prompt (`rolePrompt`) is `9,145` chars (`~2,286` tokens), only **3.8%** of the `~60k`-token initial request (`28.1k` cached read + `31.8k` fresh write). Reordering increased the cross-issue common prefix from `70` chars to `7,418` chars (`~1,855` tokens). Even with 100% cross-session cache hits on every initial turn, the theoretical upper bound on savings is `157 * 1,855 * ($4.00 - $0.10) / 1M = $1.14` total — **0.31% of total cost** (`<$0.01/issue`).
2. **Cache break sits upstream of the user prompt:** In Claude Code, the `~28k` cross-session cached prefix is the provider's system prompt and tool definitions. Between that prefix and our user message, the host injects worktree- and session-specific context (worktree path `.worktrees/issue-N`, git branch/status, project metadata), forcing `~31.8k` fresh tokens to be written on every new session. Reordering text inside the user message cannot cross that upstream cache boundary, so measured first-request cache reads did not move.
3. **Instruction salience trade-off:** Moving `7.4k` chars of JSON schema and boilerplate ahead of the task and preflight checklist pushes the actionable preflight rules to the bottom of the prompt, plausibly explaining why `preflight / stable-prefix` underperformed `preflight / control` on handover revises (`0.65` vs. `0.43`).

### Workload Nature

| Cost component (157 mature Claude issues) | Turns / Requests | USD | Share of total cost |
|---|---|---:|---:|
| Initial turns (first request write alone: `$19.94`, **5.4%**) | 157 turns / 6,912 req (`44.0` req/turn) | `$224.45` | `60.9%` |
| Warm follow-up turns (`<1h` gap, 99.0% cache read) | 294 turns / 3,757 req (`12.8` req/turn) | `$124.04` | `33.6%` |
| Cold follow-up turns (`>=1h` gap, avg `161k` rewrite) | 20 turns / 279 req (`14.0` req/turn) | `$20.24` | `5.5%` |
| **By token class:** Cache read (`$0.10/M`) | — | `$176.83` | **`48.0%`** |
| **By token class:** Cache write (`$4.00/M` 1h TTL) | — | `$128.71` | **`34.9%`** (`~29.5%` in-turn growth + `5.4%` init 1st-req) |
| **By token class:** Output (`$10.00/M`) | — | `$63.14` | **`17.1%`** |
| **By token class:** Uncached input (`$2.00/M`) | — | `$0.05` | `0.0%` |

- **Long multi-step tool loops dominate cost:** Because each turn averages `23.2` API requests (`44.0` on initial turns), **94.6% of total cost** occurs *after* the first request of the initial turn.
- **Warm continuations are already at the cache ceiling:** `62.4%` of turns resume within 1 hour and already read `99.0%` of their input from cache (`~188k` read vs. `~5.0k` write on the first request of the turn).

### Worthwhile Next Directions for Cost and Rework Reduction

1. **Shrink in-turn context growth (targets `48.0%` cache reads + `~29.5%` in-turn cache writes):** Every `10k` tokens of noisy tool output (full test logs, large un-scoped file reads, verbose diffs) written early in an initial turn is paid once at `$4/M` and re-read ~40 times at `$0.10/M`. Steering implementers toward targeted reads and compact test output has orders of magnitude more leverage than user-prompt reordering.
2. **Continue eliminating follow-up turns (targets `33.6%` warm follow-ups + `5.5%` cold rewrites):** Avoiding one extra revise/review-fix/sync-main turn at `~190k` context saves dozens of high-context requests. Candidates include evaluating `skillPreflight` where repo skills are configured, and extending handover preflight guidance to pure `sync-main` turns if sync-main handover failures persist.
3. **Avoid `>=1h` idle gaps on high-context sessions (targets `5.5%` cold rewrites):** Cold follow-ups rewrite an average of `161k` tokens (`~$0.65` on the first request alone). Prompt review/decision turnaround and keeping CI/merge latency under 1 hour directly prevent cache expiry.
4. **Stop repeating the full JSON report schema on follow-up turns:** `reportSchema()` adds `~7k` chars to every continued turn's user message even though the session already received it on turn 1. Sending a compact reminder on continued turns reduces per-turn write noise without harming prompt salience.

---

## 6. Confounders and Timeline Cutovers

The following operational changes occurred during the study (times in UTC+8):

- **2026-12-18 21:18 / 21:21:** Concurrency raised from 2 to 5 (`maxOpenIssues` to 5 then 10). Handover revises roughly doubled in W5a (`0.46 -> 1.06`) before `#1116`.
- **2026-12-19 11:39:** `#1116` added explicit merge handover instructions to `sync-main` events (lowering handover revises in both arms in W5b).
- **2026-12-19 11:46 / 11:53:** `#1117` and `#1121` split `Screen.tsx` and `tick.mjs` and dropped `MAX_LINES_PINS` entries, reducing `eslint.config.mjs` merge conflicts.
- **2026-12-19 23:30:** Concurrency reduced to 1 via overrides.
- **2026-12-20 12:40 onward:** Report schema updates shifted the `layout` hash for 47 newly enrolled issues (all pending; only 2 mature issues had a different hash, negligible impact on mature estimates).
- **2026-12-21 12:08:** Concurrency-1 overrides removed; pending issues enrolled after 12-20 shifted heavily to `muse`, `agy:gemini`, and `codex` (37 of 49 pending), while all 158 mature issues remained Claude.
