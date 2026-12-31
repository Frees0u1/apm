# Statistics per agent: what can be measured, and how

Issue #44 asks, for the overseer and each kind of agent it dispatches, for statistics such as type, duration, tokens and the equivalent API price, with `apm-flow` statistics kept optional.

## Conclusions

1. **No new storage is needed for Claude Code and Codex.** Both CLIs already write a full transcript on the machine that ran the agent, with the model, token usage and a timestamp per model call. `apm-flow stats` reads those transcripts. It records nothing and costs nothing until it runs, which is what keeps it optional.
2. **Role, issue and phase can be recovered reliably** from the prompts the kit itself writes ("phase implement", "run its "land" phase for PR #14 (issue #6)") and from Claude Code's subagent metadata (`agentType: apm-verifier`, `description`, `spawnDepth`, `parentAgentId`). An implementer the overseer calls back to land is a separate lander run, because the call-back arrives as a new prompt. A reviewer started by an implementer inherits the implementer's issue.
3. **Cost is an estimate at API list prices.** On a subscription nothing is billed per token, so the figure compares roles and issues, it is not a bill. The built-in list covers current Claude models and the OpenAI models that have an official API price (`gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.3-astra`). OpenAI charges nothing extra for a cache write, so those entries price a cache write at the input price. Other models are priced through `stats.prices`, or shown as unpriced (`*`). Gemini models (agy runs the dispatcher recorded) are priced through `stats.prices` too.
4. **Antigravity (`agy`) needs a recorder.** Its conversations are protobuf blobs in SQLite (`~/.gemini/antigravity-cli/conversations/*.db`), which is not a format to depend on. `agy -p --output-format json` does report `usage`, `duration_seconds` and `num_turns` at the end of a run. The dispatcher now runs agy with that flag and records each run's usage in `runs.jsonl` (issue #51); agy agents started any other way are still not counted.
5. **"Time" is active time:** the sum of the gaps between transcript entries, leaving out any gap over 30 minutes (waiting for a maintainer or a call-back). Long tool calls such as the CI gate stay in.

## What each source holds

| Source | Where | Per call | Identifies the run by |
|---|---|---|---|
| Claude Code session | `~/.claude/projects/<cwd with non-alphanumerics as ->/<session>.jsonl` | `message.model`, `message.usage` (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, split into 5m/1h), `timestamp` | cwd (primary checkout or `<worktreeDir>/issue-<n>`), first prompt; the overseer by its `apm-flow overseer claim` call or the apm-overseer skill |
| Claude Code subagent | `<session>/subagents/agent-<id>.jsonl` and `.meta.json` | the same | `agentType`, `description`, `spawnDepth`, `parentAgentId`; a call-back is a meta entry starting "The coordinator sent a message" |
| Codex | `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl` and `$CODEX_HOME/archived_sessions/*.jsonl` (`CODEX_HOME` defaults to `~/.codex`; Codex moves a finished session to the archive, and a session in both folders counts once) | `event_msg` `token_count`, whose `total_token_usage` is cumulative (`input_tokens` includes `cached_input_tokens`), `turn_context.model` | `session_meta.cwd`, the first user prompt that is not environment context |
| Run registry | the engine's run records in the state directory | `cwd`, `providerSessionKey` (the SHA-256 hash of the provider session id), `role`, `ref.issue`, `ref.pr` | the engine itself: see below the table |
| Antigravity | `~/.gemini/antigravity-cli/conversations/<id>.db` (SQLite, protobuf blobs) | not readable without a schema | not read; `agy -p --output-format json` prints `{conversation_id, status, response, duration_seconds, num_turns, usage: {input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens}}`, where `input_tokens` includes `cache_read_tokens` |
| Dispatcher | `<state dir>/logs/issue-<n>-<phase>-<time>.log`, `dispatch.log`; `<state dir>/runs.jsonl` for agy runs | the agent's output; for agy one line per run: `{provider, pool, model, role, phase, issue, pr, id, status, start, end, durationSeconds, turns, tokens, usage}` (thinking tokens count as output, cache reads are taken out of input) | the job it ran |

Engine runs work in Paseo worktrees, which are outside the repository folder. The run registry of a repository lists only its own runs. Thus `apm-flow stats` counts these folders as part of the repository:

- the `cwd` of each run record, for Claude Code (the project folder with that exact name) and for Codex (the session `cwd`, or a folder below it);
- the primary checkout and the folders under `<worktreeDir>`, as before.

A Paseo worktree that no run record names (for example, one of another repository) is not counted.

The role, issue and PR of a session come from its run record. The record is the one whose `providerSessionKey` equals the SHA-256 hash of the session id (the Claude Code file name, or the Codex `session_meta.id`). Without a session match, a session in a folder that exactly one record names uses that record. In the primary checkout, only a session-key match counts, because the maintainer's own sessions run there too. In all other cases the role comes from the prompt text, as before. A record role that is not a stats role (`setup`) counts as `other`.

Claude Code writes one JSONL entry per content block, so one model call can appear several times with the same `message.id` and usage. `apm-flow stats` counts each id once. Entries with `model: "<synthetic>"` are harness messages and are skipped.

Commands used to check these, on the machine that runs this repository's overseer:

```sh
ls ~/.claude/projects | grep paseo-apm                       # the primary checkout and one directory per worktree
cat ~/.claude/projects/<slug>/<session>/subagents/agent-<id>.meta.json
grep -m1 '"usage"' ~/.claude/projects/<slug>/<session>/subagents/agent-<id>.jsonl
grep -m1 '"token_count"' ~/.codex/sessions/2026/12/02/rollout-*.jsonl
sqlite3 ~/.gemini/antigravity-cli/conversations/<id>.db .schema
agy -p "reply ok" --output-format json --model=gemini-4-carbon-low --mode plan
```

## The command

```
apm-flow stats [--since <7d|12h|date|yesterday|all>] [--by role|issue|provider|model|run] [--json]
```

Default: the last 30 days, grouped by role. Example on this repository (all time, 2026-12-04 to 2026-12-05, Claude only):

```
role         runs   time  input  output  cache read  cache write  est. cost
overseer        3  4h19m    678  135.3k       34.8M         1.1M     $17.55
implementer    25  5h33m   2.8k    1.2M      215.6M         4.6M     $89.89
verifier       20    32m    294   76.6k        7.8M       678.8k      $3.87
lander          5    36m    292   66.6k       31.7M         1.7M     $16.03
reviewer      104  2h46m   1.6k  643.0k       51.9M         6.0M     $42.88
other          27  4h43m   1.5k  514.8k      122.6M         2.4M     $51.61
```

What this already shows: cache reads dominate the token count, and implementers on Opus cost most. Reviewers are many but cheap per run; most of them ran on Sonnet (`--by model`). `other` is interactive sessions in the checkout that are not APM roles, such as a maintainer's own chats.

`--json` returns `{since, until, by, groups, runs}`. `until` is an ISO timestamp for `--since yesterday`, else null. Each run is `{provider, id, role, phase, issue, pr, label, start, end, activeMs, messages, tokens: {input, output, cacheRead, cacheWrite, cacheWrite1h}, models: {<model>: {tokens, costUsd}}, costUsd, unpriced}`. This is the contract the board can read. `--since yesterday` reports the previous full calendar day in `config.report.timeZone` (host zone when unset) as `[since, until)`.

## Limits

- Only the machine that ran the agents has their transcripts. The board reads them only when its Paseo host is that machine and has a checkout of the repository.
- The transcripts are the CLIs' own files, not a documented API. A format change shows up as runs with zero tokens, and the tests pin the fields used.
- Claude Code may prune old transcripts (its `cleanupPeriodDays` setting), so "all time" means as long as they are kept.
- Classification is by prompt text. A run whose prompt does not follow the kit's wording counts as `other`, and a reviewer whose parent is unknown has no issue. A subagent started by another subagent counts as a reviewer unless its description names a role, so helpers a reviewer fans out to count as reviewer runs too.
- A session is found only when it ran in the primary checkout, under `worktreeDir`, or in a folder that a run record names. A run that the engine never recorded, in a Paseo worktree, is not counted.
- `--since` counts only activity inside the window, also for a session that started before it. A bare date (`2026-12-01`) is UTC midnight. `yesterday` counts only activity in `[since, until)`; Codex tokens are the last cumulative total before `until` less the last total before `since`. `--flow`, `--tabs`, `--slow-rpc` and `--quality` reject `--since yesterday` with exit 2.
- Fast mode (`usage.speed: "fast"`, a higher price) is priced at the standard rate.
- Codex totals are per session. A Codex session that worked on two issues counts once, under the first.
- An agy run counts only when `apm-flow dispatch` started it, as a whole, when it ended inside `--since`; its time is agy's own `duration_seconds`. agy prints its result only at the end, so its log fills only then, and a run killed by the timeout prints no result and is not recorded; nor is a run that used no tokens (refused on its quota). A run on the provider's default model (no `{model}`) is recorded without a model and stays unpriced.

## Follow-up slices

1. **Board: agent statistics view.** Done in issue #50 (PR #63): the board's Stats view, per role and per issue, and the PR summary's Agents section, from `apm-flow stats --json` run by the board's server in a checkout on the Paseo host (`docs/design.md` section 8).
2. **Dispatcher: record Antigravity usage.** Done in issue #51: agy runs with `--output-format json`, the report comes from its `response` field, and `runs.jsonl` in the state directory holds one line per run, read by `apm-flow stats` for providers without transcripts.
