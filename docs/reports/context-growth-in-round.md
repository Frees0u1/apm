# Context Growth Inside a Round in Implementer Sessions: Reduced Report

**Issue:** #1389
**Baseline data:** [context-experiment-handover-and-layout.md](context-experiment-handover-and-layout.md), section 5 (issue #1373)
**Status:** Reduced report. The transcript sampling is not done. See section 1.

## 1. Conclusions and the data gap

1. **The per-tool-class measurement is missing.** The plan asks for a sample of mature Claude transcripts. The implementer policy denied reads of the Claude transcript folder in every run on this issue. The maintainer chose a reduced report (decision d-351). This report has no measured token counts per tool-call class. Plan criteria AC-1, AC-2 and AC-3 are **not met**.
2. **The cost model is solid.** It uses only figures from the #1373 report and the price table in `scripts/context-experiment.mjs` (`usage()`). Section 3 turns those figures into a value for each token that a change keeps out of the context.
3. **The ranked fixes in section 5 are estimates.** Each saving is a scenario in tokens per round. It is not a measurement. Each row names the measurement that would replace the scenario.
4. **Build first (section 7):** a skill rule for targeted reads and targeted tests. A quiet test output is second, and only for hosts that do not already spill a large output (section 4 shows Claude does). Both need no host feature.
5. **Next step:** a follow-up issue measures the top sources with a working read grant (section 6). The maintainer decides if that issue opens. This report opens none.

## 2. What the data in hand shows

All figures come from the #1373 report: 157 priced mature Claude issues, 471 rounds, 10,948 requests, $368.73 API-equivalent.

| Fact | Value |
|---|---|
| Rounds per issue | 3.0 (471 / 157) |
| Cost per issue | about $2.35 |
| First rounds | 157 rounds, 44.0 requests per round, 60.9% of cost |
| Warm later rounds | 294 rounds, 12.8 requests per round, 33.6% of cost |
| Cold later rounds | 20 rounds, 14.0 requests per round, 5.5% of cost |
| Cache reads | 48.0% of cost ($176.83) |
| Cache writes | 34.9% of cost ($128.71), of which about 29.5% of total cost is growth inside a round |
| Context per request | about 150k tokens |
| Share of cost after the first request of a first round | 94.6% |

Growth inside a round costs about $108.8 over the 157 issues. That is about $0.69 per issue in cache writes. The reads that repeat this context are part of the 48.0% cache-read share. The sources of this growth are the part that no data in hand can split. The cost model below needs that split.

## 3. Cost model: what one token of noise costs

A token that enters the context in a round is written once at $4.00 per million tokens. Each later request in the same session reads it at $0.10 per million tokens. The prices are the Sonnet 5.5 table in `usage()`.

Cost of 1,000 tokens that enter the context:

| Position | Write | Reads | Total |
|---|---|---|---|
| Start of a first round (about 43 requests left) | $0.0040 | $0.0043 | about $0.0083 |
| Middle of a first round (about 22 requests left) | $0.0040 | $0.0022 | about $0.0062 |
| Middle of a warm later round (about 6 requests left) | $0.0040 | $0.0006 | about $0.0046 |

The write price dominates in later rounds. The read price dominates at the start of a first round. The table is a lower bound. It counts reads inside one round only. A later round in the same session reads the same tokens again.

Value of keeping tokens out of one first round, at $0.006 to $0.008 per 1,000 tokens:

| Tokens kept out | USD per issue | Share of $2.35 |
|---|---|---|
| 10k | $0.06 to $0.08 | 2.6% to 3.4% |
| 30k | $0.18 to $0.25 | 7.7% to 10.6% |
| 60k | $0.36 to $0.50 | 15.3% to 21.3% |

## 4. Candidate sources of noise (not measured)

The issue names these sources. The plan asks for a ranking by tokens times requests left. This report cannot give that ranking. The list shows what to measure and the reason each source is a suspect. The code facts come from the repository.

| Source | Why it is a suspect | Fact in the repository |
|---|---|---|
| Test runs | A passing test prints one line, so a full run is long (305 KB measured, see below) | `npm test` runs all test files with the default reporter (`package.json`, `test` script) |
| File reads | A whole-file read costs the file size, even for one function | The skill has no rule on line ranges or grep before read |
| `git diff`, `git log`, `git show` | A diff of a merge or a large file is long | The skill asks for a diff of the whole PR at the first handover |
| `gh` and `apm-flow` output | JSON and logs are verbose | The skill gives no bound on output |
| Sub-agent output | The report of an agent enters the context | The skill has no rule on agent output size |
| Repeated identical reads | A re-read writes the same tokens again | The skill has no rule against re-reads |

### One measured data point: the full test run

The only measurement in this report comes from this run. One full `npm test` run on this tree (2,936 tests, all pass, 112 seconds) printed 305 KB. That is about 75k to 90k tokens at 3.5 to 4 bytes per token. The Claude host did not put this output in the context. It saved the output to a file and returned a preview of about 2 KB. So in this case the host already bounded the noise, and the context grew by about 0.5k tokens.

Two results follow:

- A quiet test output does not save the 75k tokens in a Claude session. The host saves them already. The saving is smaller than section 5 would suggest without this data point.
- The noise that remains is the output below the host spill limit. This is a middle-size output: a targeted test file, a diff, a file read, a `gh` result. This report did not measure that size. The follow-up in section 6.1 must find the spill limit and count the calls below it.

Other providers may not spill large outputs. This report did not check. A test run of 75k tokens in a session without a spill limit costs about $0.5 to $0.8 at the start of a first round (section 3).

## 5. Ranked candidate fixes

The savings are scenarios, in tokens kept out of one first round. USD per issue comes from section 3. The ranking is a judgement. It orders by the expected saving, then by low difficulty, then by low risk.

| Rank | Fix | Group | Scenario: tokens saved per first round | USD per issue | Difficulty | Providers | Rework risk and how to detect it |
|---|---|---|---|---|---|---|---|
| 1 | Skill rules: grep before read, line ranges, no re-read of a file already read, run only the tests for the change before the final full run | Skill | 5k to 20k | $0.03 to $0.16 | Low. One edit to `skills/apm-work-issue/SKILL.md` | All. The skill loads for every provider | Medium-low. An agent can miss context that a whole-file read gives. Detect with the first-pass rate and the handover revise rate |
| 2 | Quiet test output for agent runs: print failures and a summary, not each passing test | CLI/engine | About 0 on Claude for a full run, because the host spills it (section 4). 3k to 15k for a targeted run below the spill limit. Up to 75k on a host with no spill limit | $0 to $0.12. Up to $0.6 where no spill limit exists | Low to medium. A reporter flag or a wrapper selected by an environment variable that the engine sets | All that run `npm test`. The saving depends on the host | Low if a failure prints in full. Risk: a hidden warning. Detect by diffing the count of failures against a full-reporter run in CI |
| 3 | Bound the output of `git diff`, `git log`, `gh` and `apm-flow` (default limits, `--stat` first) | CLI/engine and skill | 2k to 10k | $0.01 to $0.08 | Medium. Many commands | All | Medium. A cut diff can hide the line that matters. Detect with the reviewer and verifier findings that cite code the implementer did not read |
| 4 | Hand exploration to a sub-agent that returns a short summary | Session shape | 10k to 40k when the agent explores; the agent has its own cost | $0.06 to $0.32 gross (10k to 40k at $0.006 to $0.008 per 1,000). The sub-agent has its own context and its own cost, which this figure does not subtract | Medium. A skill rule and a size limit on the summary | The Codex and Agy provider tool maps list sub-agent tools. The Claude host has an agent tool that this report did not check in the provider map | Medium-high. The summary can drop a fact. Detect with the revise rate and a sample read of summaries |
| 5 | Split a long first round into two rounds | Session shape | Scenario: a new session starts near 60k tokens (section 5 of #1373) instead of near 150k, so each later request reads up to 90k fewer tokens. This holds only if the second round does not carry the first round's context | About $0 to $0.15 net: about 20 later requests × 90k × $0.10/M = $0.18 saved, minus about $0.13 to write the new 31.8k start, and the hand-over text. A cold start costs more (about $0.65 to rewrite 161k) | High. It changes the engine turn model | Any provider. The engine would run the split, not the host | High. A new round re-reads the context at cache cost. The #1373 data shows a cold round rewrites about 161k tokens |
| 6 | Host features: clear old tool results, compaction, output truncation | Host | Scenario: 20k to 60k of old tool results cleared in the last half of a first round | $0.02 to $0.10 net: reads saved are 20k to 60k × about 20 later requests × $0.10/M = $0.04 to $0.12, minus about $0.02 to write a 5k summary if compaction is used. The write price of the cleared tokens is already paid | Unknown. Depends on a host setting that this report did not find | Claude: the host spills a very large output (section 4, measured). Codex and Agy: not checked. Other host features: not verified. The provider adapters in `workflow/lib/providers/` hold tool and permission maps only, and no setting for compaction or clearing | High. Clearing a tool result that a later step needs forces a re-read |

Notes on the host group:

- **Claude, Codex, Agy:** The repository holds no setting that turns on compaction, clearing of old tool results or output truncation for any of the three. This report does not claim what each host supports. A follow-up reads the current host documentation before any claim.
- **Cost of compaction:** A compaction request rewrites the summary into the cache at the write price. The first look is that it helps a long first round and gives little in a warm round of 12.8 requests. This is a hypothesis.

## 6. Measurement plan

### 6.1 Measure the sources first

`scripts/context-experiment.mjs` reads only the `usage` field of each request. It does not read tool calls. A follow-up needs these additions:

1. Pair each `tool_use` block with its `tool_result` block in the transcript.
2. Class each call by command shape: file read, test run, `git`, `gh`, `apm-flow`, grep or search, agent spawn, other.
3. Record the size of each result, the requests left in the round, and the change in `cache_creation_input_tokens` on the next request.
4. Keep only counts and class names in the output. The existing privacy rule applies: no prompt text, no tool output, no paths.
5. Judge noise by rule where possible. A rule: the same read twice in one round, a test log with no failure, a read of a whole file where the next step used one function. Check a sample by hand and report the count of disputed cases.

This needs a read grant on the Claude transcript folder and the run records for the implementer role, or a run by a maintainer.

### 6.2 Measure the effect of a fix

1. Assign each issue to a control or a treatment arm by the same rule as the handover experiment.
2. Primary metric: implementer USD per issue and context tokens per request, in first rounds.
3. Guard metrics: first-pass rate (the first verifier verdict is a pass), handover revise rate (handover revises per issue) and reask rate (turns that return to the implementer for the same point).
4. Sample size: use the method in `workflow/spec/context-experiment.md`, section "Sample size and stopping". The #1373 data gives a pooled standard deviation of 0.693 for handover revises per issue. That gives 42 issues per arm to detect a change of 0.30 with 80% power. Cost per issue has a wide spread, so the cost test needs more issues. Use the guard metrics as the stop rule.
5. Run one fix at a time. Fix 1 and fix 2 are separate arms. The #1373 study showed an interaction between two changes that each looked safe alone.

## 7. Recommendation

Build these two first:

1. **Fix 1, the skill rules for targeted reads and targeted tests.** It needs one file edit. It works for every provider. Its risk is measurable with the guard metrics that already exist. Keep the full `npm test` run before each handover, as the rules require.
2. **Fix 2, quiet test output for agent runs, only for hosts with no spill limit.** On Claude the data point in section 4 shows no saving for a full run. Check the other providers first. If they print the full log into the context, gate the quiet output on an environment variable that the engine sets for those runs. A person who runs `npm test` keeps the full output.

Do not build fixes 4 to 6 before the measurement in section 6.1. The measurement shows if sub-agent summaries and host features have a source to act on.

The report opens no follow-up issues. The follow-up work is: (a) the measurement in section 6.1, and (b) fixes 1 and 2. The maintainer decides if these open.

## 8. Limits of this report

- No per-tool-class token count exists. The one measured value is the output size of one full test run (section 4). All savings are scenarios.
- The share of avoidable tokens (plan criterion AC-3) is not judged.
- The host features of Claude, Codex and Agy are not verified, apart from the spill of a very large output on Claude (section 4). The plan asks for this per provider, so this part of AC-4 is only partly met.
- Every savings figure in the section 5 table is a scenario. The scenarios in rows 4 to 6 have wider error than rows 1 to 3.
- The report holds no prompt text, no tool output and no workspace path.
