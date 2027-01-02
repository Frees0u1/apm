# Agent reports and routing

Every worker started by the engine (`implementer`, `verifier`, `planner`, `reviewer`, `setup`) ends its run with the same report envelope. The engine reads only the envelope and routes by the table below ([engine.md](engine.md)). Quality doubts go to the verifier; nothing inspects transcripts, logs, or diffs to judge a run (`docs/research/orchestrator-discipline.md`). Code: [`workflow/lib/report.mjs`](../lib/report.mjs).

## Envelope

The worker's final message ends with one fenced `apm-report` block. Readers take the **last** `apm-report` block in the text, ignoring earlier quoted blocks and trailing provider output (such as Codex usage lines). CRLF line endings are accepted.

````
<details for the GitHub trail: findings, fixes, check status, blocking items>

```apm-report
{"v":1,"role":"implementer","issue":12,"pr":34,"status":"awaiting-approval","next":"verify","needs":null,"summary":"Export button on the report page"}
```
````

| Key | Value |
|---|---|
| `v` | `1` |
| `role` | `implementer`, `verifier`, `planner`, `reviewer`, `setup` (`ROLES`) |
| `issue`, `pr` | Positive integers or `null`. At least one must be set, except for `setup`. |
| `status` | Closed list per role (Routing table below). |
| `next` | Fixed by `role` and `status` (Routing table below); a mismatch is invalid. |
| `needs` | Non-empty question for the maintainer when `status` is `needs-user`; otherwise `null`. A reply cannot change a broker denial or a refusal by the provider sandbox. For such a refusal, `needs` says that the provider sandbox refused the action and asks for the next step, not for permission. A request that a maintainer can grant uses a permission card. |
| `summary` | Single line, 1–120 characters (`SUMMARY_MAX`). |
| `run` | Optional. Run id from the worker prompt (`^[\w.:-]{1,64}$`, `RUN_ID`). The publisher injects it into the posted block. A block naming another run does not count for this run; legacy blocks without `run` remain readable. |
| `head` | Full 40-character lowercase hex SHA of a PR head commit (`HEAD_ROLES`: `verifier`, `implementer`, `reviewer`). Required on `verifier` `pass`/`fail`/`needs-user` and `reviewer` `reviewed` (a verifier report holds only the head it names); optional on other `verifier`/`reviewer` statuses and on `implementer` (set on `awaiting-approval` to record the handover head). Forbidden on `planner` and `setup`. |
| `focus` | Optional string, `reviewer` only: the reviewer's focus from the plan. |
| `findings` | `reviewer` only (required on `reviewed`, optional on `failed`): array of `{ "file", "line", "scenario", "suggestion" }` (`file`, `scenario`, `suggestion` non-empty strings; `line` positive integer or `null`; empty array when none). |
| `options` | `needs-user` only for `OPTION_ROLES` (`implementer`, `planner`, `verifier`): 2–6 choices, each `{ "id", "label", "does" }` with unique `id` in `A`–`F` and non-empty strings. Becomes the choices on the maintainer's `ask` decision card ([engine.md](engine.md#decision-requests)). The board shows each choice as a lettered bubble with a short letter button. The `id` stays the answer: the board sends it unchanged, and a letter that the board shows for another kind of id (a number or a name) is a display label only. Each option can also carry `"subscribe": { "signal", "target" }` (`target` positive integer, or absent/`null` for `main-green`): picking it registers a wait instead of waking immediately ([engine.md](engine.md), Subscriptions). An option of the `implementer` or the `planner` can also carry `"allows": { "pattern", "run": "resume" }`. `pattern` is one command line of at most 160 printable ASCII characters (letters, digits, punctuation and spaces), with no space at either end. Its first word uses only letters, digits and `. _ / : = % @ + -`, so the first word has no glob syntax and names one command. The broker matches a pattern as a glob. The ASCII limit keeps control, bidirectional and zero-width characters out, so the maintainer reads the command that the grant matches. If the maintainer picks the option, the run that the answer starts can run that one command without a second permission card ([permissions.md](permissions.md), Decision grants). An option cannot carry both `allows` and `subscribe`. The engine applies only `subscribe` and `allows` from an option. The text of an option (`label`, `does`, `pros`, `cons`) is for display only, and the engine does not act on it. |
| `subscribe` | Top-level wait on `failed` only for `SUBSCRIBE_ROLES` (`planner`, `reviewer`, `verifier`): `{ "signal", "target" }` as above. Stores a wait on the run instead of stalling and starts one fresh run of the same role when the signal holds. A `null` value counts as absent. Forbidden on `implementer`, `setup`, and all other statuses. |
| `options[].pros`, `options[].cons` | Optional, on an option. Each is a list of 1–3 short non-empty strings: the advantages and the drawbacks of that choice. The engine stores them on the decision option. |
| `recommend` | `id` of one entry in `options`; requires `options`. |
| `recommendWhy` | Optional non-empty string, `needs-user` only: the decisive trade-off behind `recommend`; requires `recommend`. The engine stores it as the reason of the recommendation. Without it, the reason is "the <role> recommends it". |
| `sameAs` | Optional decision id (`d-<n>`), `needs-user` only, for the `implementer` and the `verifier`. It says that this question is the same as the question on that open `ask` card, on the same PR or issue. The brief of each of these roles lists the open worker cards with their ids. The engine opens no second card. It links the run to the named card, and one answer settles both runs ([engine.md](engine.md#decision-requests)). The engine ignores the link, and opens the run's own card, when the card is closed, is not a worker card, or is on another PR or issue. Leave `sameAs` out for a different question. |
| `findingResults` | Optional, `implementer` only, on `awaiting-approval` and `design-review`: the answer for each finding ID that the engine sent. An array of `{ "id", "status", "reason" }`. `id` is `<run>:f<n>` (a reviewer finding) or `<run>:b<n>` (a verifier Blocking item), as in the turn text. `status` is `fixed` or `rejected`. `reason` is a string. It is required and non-empty when `status` is `rejected`, and optional otherwise. An `id` appears once. A missing or `null` `findingResults` is valid. After it routes the report, the engine records each valid answer on the matching `findingOutcomes` entry of the source run ([engine.md](engine.md#run-record)). An ID with no answer stays `open`. Any other role or status with this key is invalid. |

No other keys are allowed. Under lenient parsing (used by the engine and `report parse`), `null` values for `head`, `focus`, `findings`, `findingResults` (and a `null` `reason` in one of its entries), `options`, `recommend`, `recommendWhy`, `subscribe`, `sameAs`, or option `subscribe`, `allows`, `pros` or `cons` (and empty `options: []`, `recommend: ""`, `recommendWhy: ""`, or an empty `pros` or `cons` list) are treated as absent for strict-schema providers such as Codex.

Example:

```json
{"v":1,"role":"implementer","issue":12,"pr":null,"status":"needs-user","next":"maintainer","needs":"Which export format should the button produce?","summary":"Export format is a product decision","options":[{"id":"A","label":"CSV","does":"Exports a flat CSV; no nesting.","pros":["Opens in any spreadsheet"],"cons":["Loses nested data"]},{"id":"B","label":"JSON","does":"Exports the full report as JSON.","pros":["Keeps all data"],"cons":["Needs a tool to read it"]}],"recommend":"B","recommendWhy":"Keeping all data matters more than spreadsheet use."}
```

Obtain `head` from `gh pr view <pr> --json headRefOid`. Generate a starter block with `apm-flow report template --role <role> --status <status> --issue <n>` (or `--pr <n>`, plus `--head <sha>` for `verifier`, `implementer`, or `reviewer`; without `--head`, `verifier` `pass`/`fail`/`needs-user` and `reviewer` `reviewed` emit a placeholder to replace). The JSON Schema in [report.schema.json](report.schema.json) is generated from [`workflow/lib/report.mjs`](../lib/report.mjs) — do not hand-edit it. The worker prompt carries this schema in full on a first turn, in a new session, on each turn of an external session and in the re-ask for a missing or rejected block. A continued turn in a live session that APM created gets only the envelope line and the `apm-flow report template` command ([engine.md](engine.md#delivery)). Text above the block is for the GitHub trail, not for routing.

## Delivery and the GitHub trail

Workers never post reports to GitHub. A worker ends its final message with the block or, for a long report or artifacts, writes the full report to `<worktree>/.apm/outbox/<run>/report.md` (read-only verifiers return the complete report in their final message without an outbox file). The engine collects the report (last message first, then outbox), re-asks at most twice if neither holds a valid block for the run, and the **publisher** posts it once per run under the bot identity ([engine.md](engine.md#delivery)):

- Target: the PR, or the issue if no PR exists (`setup` reports are not posted).
- Format: `<!-- apm:report -->` on the first line, followed by optional phase markers in the leading marker lines ([states.md](states.md#2-markers)), then the details, then the validated block with `run`.
- Message selection: uses the last message of the final turn that holds the block, dropping earlier progress messages. If that message has under 200 characters of non-block text, the preceding message is kept as details; a message containing an `apm-plan` block keeps everything after it. A last message that is only a JSON object also counts as the report message, because a provider with an output schema (Codex) sends the bare envelope as its final message. The earlier progress messages are then dropped. An earlier message with an `apm-plan` block stays. The engine then wraps the bare JSON in an `apm-report` fence, so the joined text parses as the plan followed by the report. A turn without a block and without such a last message keeps all messages for the re-ask.
- Local-link stripping: removes `file://` images (replaced with `(local image not published)`), links, and bare URLs from prose and report string fields while preserving fenced code blocks and inline code spans.

`<!-- apm:report -->` is agent text ([states.md](states.md#2-markers)): it does not move the phase boundary and is never a maintainer signal. Only reports from maintainers, or from the bot account under `identity: app`, are trusted.

### Verdict labels

Because the verifier does not write to GitHub, the workflow manages verdict labels (`Verdict:Pass`, `Verdict:Fail`; [labels.md](labels.md)). After posting a verifier report on a PR, the publisher runs the same sync as `apm-flow verdict <pr>`:

1. Read the open PR's current head and its trusted `<!-- apm:report -->` comments.
2. Select the newest verifier report whose `head` matches the current head (a report without `head` is invalid and counts for no head). `pass` sets `Verdict:Pass`; `fail` sets `Verdict:Fail`; `needs-user` clears both; `failed` changes nothing.
3. Remove the other verdict label (or both if no matching report exists).
4. Draft PRs carry no verdict label: a design-draft verdict applies only to the design. Once converted to Ready for review, only reports posted after conversion count.
5. Before posting an actionable verifier `pass` or setting `Verdict:Pass`, the publisher reconciles `run.targetHead`, `report.head`, and the live PR head ([engine.md](engine.md)). On any mismatch, it suppresses the pass comment, clears stale verdict labels via `syncVerdict`, and preserves `targetHead` and `report.head` on the run record for audit. Review consumers (`merge-queue`, `server/notices.ts`) also track the newest verdict's timestamp/run identity.

`apm-flow pr-label` runs the same sync on every push/handover, clearing stale verdicts when the head moves. Only labels in group `verdict` are touched; closed PRs are left alone. `apm-flow verdict` with no PR argument re-syncs every open PR carrying a verdict label.

The board trusts the verdict label on GitHub (`apm-flow verdict <pr>` repairs manual edits). When verdicts are enabled and a code PR that is a PR item in **Needs you** (the For you model, [merge.md](merge.md#3b-the-for-you-model)) has no verdict label, the board warns ("No verifier verdict for this commit") and requires an explicit **Approve anyway** confirmation pinned to the head commit (including for `/approve` self-approval). PRs with `Verdict:Pass`, repositories with verdicts disabled, and draft design **Accept** actions use the standard confirmation.

## Output language

Each role brief gives the resolved `report.timeZone`. Use this zone for each day and time in the outputs that use `report.language`. This includes follow-up reports and the `--why` text of supervisor recommendations. Give the end time for each partial day. Keep stored times as ISO instants with a zone.

Two settings choose the language of each output. `submit.language` is the language of the repository and its GitHub trail (the key belongs to the repository file `.github/apm/config.yml`; default `en`; change it by PR; see [config.md](config.md)). `report.language` is the language of the maintainer (host scope, default `en`; see [config.md](config.md)). The engine writes both resolved values into the brief of every role (`languageRule` in [`workflow/lib/engine/language-rule.mjs`](../lib/engine/language-rule.mjs)). Each role skill and [agents/apm-verifier.md](../../agents/apm-verifier.md) carries the same rule in the same words (`LANGUAGE_RULE` in that file; a test checks the wording). The rule also names this section as `<kit>/workflow/spec/report.md`. `<kit>` is the package root of the installed kit, and `apm-flow version --root` prints it. Shipped text cites every kit file this way, because a repository of a user has no `workflow/` folder.

| Output | Setting |
|---|---|
| Issue titles and bodies, including a defect filing (`apm-flow request file`) | `submit.language` |
| Plans, including the `apm-plan` block | `submit.language` |
| PR titles and bodies | `submit.language` |
| GitHub comments | `submit.language` |
| Review findings | `submit.language` |
| Verifier reports | `submit.language` |
| Report details above the block, `summary` and `findings` | `submit.language` |
| Commit messages and code comments | `submit.language` |
| Repository documents with no language tag in the file name | `submit.language` |
| Board UI | `report.language` |
| Decision cards, including the fields in the dual-destination rule | `report.language` |
| Supervisor reports and recommendations | `report.language` |
| Notifications | `report.language` |
| Interactive replies to the user | `report.language` |

**Dual-destination rule.** The engine posts a report block on GitHub, and it also shows part of the block on a decision card. Text that stays on GitHub as trail prose or metadata uses `submit.language`: the details above the block, `summary`, `findings` and `apm-plan`. These fields of a `needs-user` report are decision-card fields and use `report.language`, even though the block is also posted on GitHub: `needs`, `options[].label`, `options[].does`, `options[].pros`, `options[].cons` and `recommendWhy`. The `--why` text of `apm-flow decide recommend` uses `report.language` too.

**Writing skill.** `docSkills` selects the writing skill by the language of the text ([config.md](config.md)). GitHub text and repository text use the skill for `submit.language`. A file name tag, such as `README.zh-CN.md`, gives the language of that document.

## PR body tables

The report envelope is routing-only. Detailed responses live in the PR body alongside **Deviations from the plan** (which records any departure from the plan's scope or non-goals, including when a repository rule overrides a plan non-goal):

- **Corrections**: `| # | From | Correction | Fixed in | Check |` — one row per maintainer comment addressed and one row per verifier blocking item. Use `verifier fail` in the `From` cell for each verifier row.
- **Reviewer findings**: `| # | Finding | Fixed in / why not | Check |` — one row per reviewer finding. A `test: <path>` check names each cited test case. For each case or assertion group the row says `failed before the fix` or `argued from the diff`, in the `Fixed in / why not` cell or after the path in the `Check` cell. The row also names untested wiring. Example: `| 1 | stale head | abc123 | test: test/x.test.mjs (case "stale head" failed before the fix; the CLI wiring is untested) |`. An AC row in **Acceptance criteria** that claims a test fails on the base follows the same rule. The verifier checks each case against the pinned head. The implementer rules for this evidence are in [`skills/apm-work-issue/references/handover-evidence.md`](../../skills/apm-work-issue/references/handover-evidence.md).

Each `Check` cell names what now catches that mistake: `<kind>: <path or name>` where `kind` is `lint`, `type`, `test`, `doctor`, `api`, or a configured name under `checks`, or `none: <reason>` when no deterministic check is possible (a skill or `AGENTS.md` edit is allowed as the fix only for a `none:` row). A `test:` or `lint:` target must be a file in the PR's diff. The PR body also lists every local check and test command run, its result, and the commit head it ran on.

`apm-flow corrections <pr>` (or `--body-file <f> [--base <ref>]`; code: [`workflow/lib/corrections.mjs`](../lib/corrections.mjs)) validates these tables and reports empty cells, unknown kinds, `none:` without a reason, `test:`/`lint:` files outside the diff, missing `Check` columns, short rows, and Reviewer findings rows with a `test:` check that has neither `failed before the fix` nor `argued from the diff` (whole words, any case, spaces or tabs between words; a phrase in the `Finding` cell does not count). To update an old row, add the case and one of the two statements. With `handoverRulesExperiment: true`, the command skips that test-evidence check for an issue in the control arm ([experiment](context-experiment.md#handover-rules-experiment)); a PR or issue it cannot map keeps the check. It exits `1` on problems and prints `ok` otherwise (bodies with no such tables or no rows pass). The verifier runs it and treats every problem as blocking.

The command counts top-level list items under `### Blocking` in each trusted verifier fail report on the PR. A nested item belongs to its parent item. The top level is the lowest indent among the list lines of the section. Each report requires at least one row. The command adds these counts and compares the total with the number of Corrections rows whose `From` cell contains `verifier` (case insensitive). It reports a missing or empty table or too few rows. The verifier checks maintainer comments by hand.

The draft form reads comments from the current branch's PR. If the branch has no PR, the count is zero. Other GitHub errors stop the command.

- **Verification: `<name>`**: one heading (or bold line) per matching `verification` entry, holding that entry's artifact. `apm-flow artifacts <pr>` (or `--body-file <f> [--base <ref>]`; code: [`workflow/lib/artifacts.mjs`](../lib/artifacts.mjs)) reads `verification` entries from the base branch's `.github/apm/config.yml` on GitHub (never the PR's copy or a local `origin/*` ref) and the PR's full paged changed-file list, then reports any matching entry whose section is missing or empty (quoted failure output counts as content) or that lacks a `name`. It exits `1` on problems and prints `ok` otherwise. The verifier runs it, treats every line as blocking, and still inspects each artifact.
- **AC coverage.** `apm-flow artifacts` also checks the **Acceptance criteria** table (`| AC | Done in | Evidence |`) against **Deviations from the plan** and the plan (code: [`workflow/lib/plan-coverage.mjs`](../lib/plan-coverage.mjs)). It reports two problems. First, a row has a cell after the first one that says `partial`, `partially`, `not done`, `not met` or `skipped`, and the Deviations section has no entry that names the AC id of the row as a whole token (`AC-1` does not match `AC-10`). A Deviations section that says only `none` has no entry. Second, an AC of the plan has no row. The plan ACs are the `AC-<n>` ids that start the `ac` strings of the newest trusted plan comment of the issue that the body names with `Closes #<n>` or `Refs #<n>`. Each case that the check cannot read gives a `warning:` line on stderr and no problem, and the command still prints `ok` and exits `0`. These cases are: a body with no table (an old body), a body with no issue, a failed read, and no trusted or valid plan. In the last three cases only the missing-row check is skipped. A word list cannot read the sense of a cell, so a row such as "done; partial cleanup left for #123" also matches. Name the AC in Deviations, or reword the row. The check has no rule for a change against a non-goal: the skill text covers it.
- **Skills evidence.** `apm-flow skills check <pr> [--json]` (a sub-command of `skills`, which installs the kit's skills; code: [`workflow/lib/skill-check.mjs`](../lib/skill-check.mjs)) prints `required`, `loaded` and `missing` skills, each with a reason. It reads the PR's changed files, the `Design` mode label of its issue, `selfReview.enabled`, and the `skills` record of the issue's implementer runs ([engine.md](engine.md), Collect; the union of all runs, so an earlier turn's load counts). A `Design` issue requires `designSkills.primary`. A changed repository document (a changed file that matches `docPaths`, see [config.md](config.md)) requires `docSkills` for its language: the file-name tag (`README.zh-CN.md` is `zh-CN`), else `submit.language` (`en` when it is not set); a language with no skill requires nothing. When `selfReview.enabled` is `true`, the skill named by `selfReview.skill` is required before handover; when `false`, it is omitted. A skill that is not installed (no `SKILL.md` in the provider's skills folders) is never missing; its reason says so. When no run has a record (`skills: null`, unknown), a required skill is neither loaded nor missing; its reason says "no record of the loaded skills". The command itself enforces nothing. The engine computes the same result (one shared helper) for the verifier's prompt as the skill fact: required, loaded and missing skills with reasons, or "skill check unavailable" when the read fails (the verifier still starts). A `missing` skill is a blocking issue for the verifier, unless the handover says the skill could not load for the run's provider ([agents/apm-verifier.md](../../agents/apm-verifier.md)). A required skill is not `missing` in two more cases. The run record is `truncated`, which means the oldest entries were cut, and it does not list the skill. Or the issue has no implementer run, or no run with a record. The implementer prompt names the configured, installed skill to load before the first edit, and the `awaiting-approval` and `design-review` handovers name the skill used per kind of work, or the reason there was none.

## Flow metrics

`apm-flow stats --flow [--since <d>] [--json]` measures handover-to-verifier latency from the engine's run registry alone ([`workflow/lib/flow-stats.mjs`](../lib/flow-stats.mjs); no GitHub, no transcripts). It counts PRs whose first handover (an implementer run reporting `awaiting-approval`) falls in the window:

- **Implementer turns** per PR by kind (`implement`, `revise`, `review-fix`, `sync-main`, `ci-fix`) and mean per PR.
- **First handover to first verifier start**: minutes from the first handover that no reviewer took to the first verifier run started after it (p50 and p90).
- **Handovers to reviewers** (`reviewed`): handovers with a reviewer run of the same PR started after them and before the next handover. The engine sends such a head to the planned reviewers, not to a verifier, so it is not counted as unverified.
- **Handovers no verifier ran on**: handovers with no verifier run started after them and before the next handover, leaving out the handovers to reviewers. The share divides by `handovers` minus `reviewed`, and is `null` when that is 0. `handovers` still counts every handover.

The JSON output keeps its fields and adds `reviewed` (per PR and in `totals`). Before #2216 a handover to reviewers counted as unverified, and the wait to the verifier included the reviewer time.

Baseline before the conflict hold (PRs first handed over on or after 2026-12-11 UTC): 120 PRs, 3.33 implementer turns per PR (121 implement, 98 revise, 91 review-fix, 60 sync-main, 30 ci-fix), first handover to first verifier p50 7.4 min and p90 29.0 min, 139 of 360 handovers (39%) unverified. Re-measure with `apm-flow stats --flow --since <date>`.

## Tab open metrics

`apm-flow stats --tabs [--since <d>] [--json]` prints the board's tab open log ([`workflow/lib/tab-stats.mjs`](../lib/tab-stats.mjs)). The board server writes the log in `tab-opens/` of the state directory ([engine.md](engine.md)). The command reads only that folder: no GitHub data, no transcripts and no write. The default for `--since` is `14d`. For each tab, the text output gives the number of opens, the p50 and p90 of `totalMs`, the columns `server p50` and `server p90`, and the counts of cold, warm, kept and live opens. The server time of an open is the largest known `rpcs[].serverMs` of the open: the time that the board server used for a read, from the start of its handler to its answer. An open with no known server time does not count for these two columns. A tab with no such open shows `unknown`. A record of an older board has no `serverMs`, and its server time is unknown. The server sets `serverMs` only when exactly one handler call fits the read by name, time (ended not more than 30 s before the answer, started not more than 5 s before the answer minus the round trip) and duration; it stays `null` for a `cached`, `pending` or `error` read, when no call or more than one call fits, when the client sends no `sinceEndMs`, and for a record of an older board server. The p50 and p90 use the nearest-rank method. `--json` prints `{ since, count, tabs }` with the same figures (`p50Ms`, `p90Ms`, `serverP50Ms`, `serverP90Ms`, `serverOpens`, `cold`, `warm`, `kept`, `live`). `serverOpens` is the number of opens with a known server time. `serverP50Ms` and `serverP90Ms` are `null` when it is 0. With no records, the text output is one line and `tabs` is empty. `stats` without `--tabs` prints what it printed before. `stats` is a read command for every worker role, so the follow-up role runs `stats --tabs` with no permission ask.

## Slow RPC metrics

`apm-flow stats --slow-rpc [--since <d>] [--method <prefix>] [--json]` reads Paseo's daemon log in the `apm-flow` process ([`workflow/lib/slow-rpc.mjs`](../lib/slow-rpc.mjs)). It reads `<PASEO_HOME>/daemon.log` and its rotated siblings (`*-<basename>`), or the `log.file.path` in `<PASEO_HOME>/config.json`. `PASEO_HOME` defaults to `~/.paseo`. The command takes no `--log` path flag, reads no GitHub data and writes nothing. The default for `--since` is `7d`.

Each matching line must parse as JSON, have `msg === "ws_slow_request"`, have a valid `time`, have a finite non-negative `durationMs` and have a valid method string. The method is `method` when present, else `requestType`. The method must match `/^[A-Za-z0-9._:/-]{1,200}$/` and must not start with `/` or contain a `..` path segment. A line that contains `ws_slow_request` but fails any check counts in `skipped` and is never printed. Other log lines are ignored. No other text from the log, no file path and no error detail leaves the command.

`--method <prefix>` keeps only rows whose method starts with `<prefix>`. Text output prints one line per row (ISO time, method, duration in milliseconds), oldest first, then one line with the count and the skipped count. With no log file, text output prints one line without a path and exits 0. `--json` prints `{ since, method, count, skipped, rows: [{ at, method, durationMs }] }`. `stats` without `--slow-rpc` prints what it printed before. The `follow-up` role runs `stats --slow-rpc` with no permission ask.

## Delivery metrics

`apm-flow stats --json` includes a `delivery` block and an `until` key. Text output adds a "Delivery" section. With `--since all`, `delivery` is `null`. `until` is an ISO timestamp for `--since yesterday`, else null.

The delivery source uses run facts from a valid activity projection. If the projection is unavailable or invalid, the source reads version 2 run records with `runsStore.peek()`. The source sorts both sets of runs by admission time and run ID.

The read-only merge query folds legacy event lines in memory to match the result of migration. The delivery source makes no GitHub calls and leaves the state directory unchanged.

The current window starts at `--since` (default `30d`) and ends at the current time. The previous window has the same length and ends at `--since`. Both are half-open `[start, end)`. A PR belongs to the window of its `merged` event. Runs match by `ref.pr`, or `ref.issue` before a PR exists. `--since yesterday` reports the previous full calendar day in `config.report.timeZone` (host zone when unset) as `[since, until)`; its previous window is the calendar day before yesterday in the same zone, whose length can differ across a clock change. `--since yesterday` rejects `--flow`, `--tabs`, `--slow-rpc` and `--quality` with exit 2.

**Explicit bounds.** The flags `--since <ISO> --until <ISO> --previous-since <ISO>` set the window directly:
- Each value is an ISO instant with a zone. The window is `[since, until)`. The comparison window is `[previousSince, since)`.
- `--until` defaults to the current time. `--previous-since` defaults to `since - (until - since)`. The command reads the clock once.
- Transcript activity, permission requests, asks and merges all use these bounds. No part reads the clock again.
- The command exits 2 when `until <= since`, when `previousSince >= since`, when `--since` is not an ISO instant (`7d`, `yesterday`, `all` or a bare date), or when `--flow`, `--tabs`, `--slow-rpc` or `--quality` is also given.
- The `apm.stats` RPC accepts the optional input `bounds = { timeZone, previousSince, since, until }` and echoes it in the result. The host runs the command with the three flags only after these checks:
  - `timeZone` is a valid IANA name and equals the effective report zone.
  - The window is `yesterday`, `7d` or `30d`.
  - For `yesterday`, the three instants are consecutive midnights of the zone.
  - For `7d` or `30d`, `until - since` is exactly 7 or 30 days, and `previousSince = since - (until - since)`.

  If a check fails, the RPC returns `status: "error"` with the reason. The bounds and the zone are part of the memory cache key and the saved-read key. A saved read whose `delivery.days.timeZone` is another zone keeps its figures and loses `days`.
- **`delivery.days`** is `{ timeZone, rows }`. It has one row per calendar day of `timeZone` (`config.report.timeZone`, host zone when unset), from the day that holds `since` to the last day that starts before `until`. A day of 23 or 25 hours is one row. Each row has `day` (`YYYY-MM-DD`), `merged`, `cycleMedianMs`, `firstPassRate` and `findingsPerPr`. The first row counts only merges at or after `since`. `days` replaces the UTC `series`. `series` stays for older readers, and a new reader uses `days`. An older CLI prints no `days`.

- **Merged PRs**: `merged` events in the window.
- **Median cycle time** (mean of two middle values for an even count): from first implementer start (`times.started`, else `times.admitted`) to `merged`, for merged PRs with a start (`cycleN` counts them).
- **First-pass verifier rate**: merged PRs with no verifier `fail`, divided by merged PRs.
- **Reviewer findings per PR**: sum of `result.findings` across reviewer runs, divided by merged PRs.
- **By agent**: one row per profile (the profile of a PR's first implementer run): `prs`, `merged`, `reviseRounds`, `medianMs`, and `costUsd`, `tokens` (all five kinds) and `unpriced`, summed from the transcript runs (`stats.collect`) whose issue, or else PR, that profile owns. A run with no owner is left out, so the rows can add up to less than the totals. The three fields are `null` for a profile with no transcript run, and absent from an older CLI.
- Each metric includes a UTC daily series (`series`, zero/`null` days kept; replaced by `days`, see above) and `change` (absolute difference vs. previous window). An empty denominator yields `null`, never `0` or `NaN`.
- **By agent**: grouped by the `profile` of each issue's first implementer run, tracking merges, cycle time, and `revise` rounds. Total PRs includes issues whose first implementer run started in the window plus those merged in it, so merged never exceeds PRs.
- A `--since` timestamp in the future yields an empty window (`delivery: null`).

### By role, provider and model

`delivery.byRoleModel` is an array with one row for each role, provider and model. It reads the run records and the transcript runs of the local machine. It makes no GitHub call and writes no file. It has no regression rate. An older CLI prints no `byRoleModel`. A reader that does not know the key ignores it. `byAgent` does not change.

- **Join.** Each transcript run has `run`, the engine run ID of its record. It is `null` when no record matches. A transcript run with a `run` joins the record with that ID. A subagent of a session that has a record carries the run ID of that record.
- **Main model.** The main model of a transcript run is its model with the most output tokens (a tie goes to the first model). When several transcript runs join one record, the main model is the model with the most output tokens over all of them, and the record and each of those transcript runs use it. The run counts under its main model. The cost of each other model (`models[m].costUsd`) goes to the row with the same role and provider and that model. That cost adds no run. The costs of the rows add up to the cost of the transcript run.
- **Row key.**
  - `role`: the `role` of the joined record. Without a record, the classified role of the transcript run when it is `planner`, `implementer`, `reviewer` or `verifier`. Every other run is `unknown`.
  - `provider`: `record.provider`, else the provider of a joined transcript run, else the provider of the transcript run, else `unknown`. The record and its transcript runs use the same rule.
  - `model`: the main model of a joined transcript run, else `record.model`, else `unknown`.
- **Window.** A record counts when `times.started`, else `times.admitted`, is in `[since, until)`. The quality figures use the PRs merged in the window. The transcript runs are already cut to the window.
- **Every row.** `role`, `provider`, `model`, `runs` (records in the window, and transcript runs with no record), `costUsd` (`null` when no transcript cost reached the row) and `unpriced`. A cost-per figure is `null` when its cost or its denominator is `null` or 0.
- **Rates.** A rate is `{ rate, n }`. `rate` is `null` when `n` is 0, never 0 or `NaN`.
- **Planner.** `plans` (runs with `result.status` `planned`) and `costPerPlan`. `firstPass` and `rework` are over the merged PRs of the window whose issue has a planned run with this key. A PR is first-pass when it has no verifier `fail`. A PR is rework when it has a `revise` run.
- **Implementer.** `prs` (keys `issue`, else `pr`, as in `byAgent`), `merged`, `sharedPrs`, `reviseRounds` and `costPerMerged`. A PR that more than one key worked on counts once for each key, and adds 1 to `sharedPrs` in each row. `firstPass` is the share of merged PRs with no verifier `fail`. `rework` is the share with at least one `revise` run of this key. `reviseRounds` counts the `revise` runs of this key on the merged PRs.
- **Reviewer.** `reviews` (reviewer runs), `findings` (sum of `result.findings`), `findingsPerReview` and `costPerFinding`.
- **Verifier.** `verifications` (runs with result `pass` or `fail`), `blocking` (sum of `blocking`), `blockingN` (runs that have the `blocking` field) and `costPerBlocking`. A run without `blocking` is no sample. `firstVerdictFail` uses, for each merged PR, the verifier run with the earliest verdict. The time of a verdict is `times.reported`, else `times.ended`, else the start of the run. It is the share of those first verdicts that are `fail`.
- **Accepted rate (reviewer and verifier rows).** Each reviewer row and each verifier row has `outcomes: { fixed, rejected, open, unknown }` and `acceptedRate: { rate, n }`. The figures come from `findingOutcomes` of the run records ([engine.md](engine.md), Run record). A reviewer run in the window adds its counts. A verifier run with result `fail` adds its counts. A run with no `findingOutcomes` (a legacy record) has a result that is unknown. A reviewer run of this kind adds its finding count to `unknown`. A verifier `fail` run of this kind adds its `blocking` count to `unknown`, or 0 when it has no `blocking`. `n` is `fixed + rejected`, and `rate` is `fixed / n` rounded to 3 decimals, or `null` when `n` is 0. `open` and `unknown` never enter `n`. The activity projection and the source records give the same figures, except for a record that has `findingOutcomes` but no projected `outcomes` (see engine.md). Its items count as `unknown` on the projection path. On the source path they count as `fixed`, `rejected` or `open`, as the record says. So the accepted rate can differ between the two paths for a finding that an implementer answered before this field deployed and whose record file did not change after that. The rate is the same for a finding that is still `open`. A record written again after the deploy, for example when another answer arrives, is projected with its counts.
- **Unknown.** A row with role `unknown` has only the fields of every row.
- **Order.** Role (`planner`, `implementer`, `reviewer`, `verifier`, `unknown`), then provider, then model.

## Delivery snapshot

`npm run eva:snapshot` ([`scripts/eva/snapshot.mjs`](../../scripts/eva/snapshot.mjs)) reads run records, decision records, `merged` events, `implementer.event` records, allowlisted intervention events and broker permission events of one fixed UTC window from the engine state directory. It writes one JSON document to stdout. Later Eva scripts read this document and not the engine state. The reader is offline and read-only. It makes no GitHub call. It does not migrate, lock or write the state directory. It imports no engine code.

**Format.** `{ v, kind, repo, revision, window, cutoff, limits, inputs, coverage, runs, merged, events, decisions, ciEvents, implementerEvents, permissionEvents }`.

- `v` is `1`. `kind` is `"eva.snapshot"`. `revision` is a hash of the window, `runs`, `merged`, `events`, `decisions`, `ciEvents`, `implementerEvents` and `permissionEvents`. The same input gives the same revision. Adding `ciEvents`, `implementerEvents` and `permissionEvents` changes `revision` within major version `1`. A snapshot of the same window from an older reader has a different revision.
- `window` is `{ since, until }`. It is half open: `[since, until)`, in UTC. `cutoff` equals `until`. The command requires both. Nothing defaults to the current time.
- `inputs` names the input versions: run records version `2`, event kinds (`merged`, `implementer.event` and the intervention and recovery event kinds), decision records version `1` and the permission event kinds (`permission`, `permission.answer`, `permission.resolved` and `permission.timeout`).
- `runs`, `merged`, `events`, `decisions`, `ciEvents`, `implementerEvents` and `permissionEvents` are arrays. Runs are sorted by `(times.admitted, run)`. Merged events are sorted by `(at, pr, sha)`. Events are sorted by `(at, canonical JSON)`. Decisions are sorted by `(at, id)`. `ciEvents` is sorted by `(at, issue, head, failures)`. `implementerEvents` is sorted by `(at, issue, event)`. `permissionEvents` is sorted by `(at, canonical JSON)`. The output is deterministic.

**Version rule.** A reader rejects an unknown major `v`. A new field in the same major version is compatible. A reader ignores a field it does not know.

**Window.** A `merged` event, an intervention event or a permission event is in the window when `since <= at < until`. A run is in the window when `times.admitted < until` and `times.admitted >= since - (until - since)`. `ciEvents` and `implementerEvents` use the same lookback as runs (`since - (until - since) <= at < until`). The lookback of one window length lets the runs and CI failures of a PR that merged in the window match it, as in the delivery metrics above. A decision record is kept when `at < until` and either `at >= since - (until - since)`, its answer or close time is in `[since, until)`, or its status is `open`. An answer or close time at or after `until` is clamped so the decision stays `open` at the cutoff. A record with `at >= until` is dropped and counted in `afterCutoff`.

**Input.** Events come from `events/<YYYY-MM-DD>.jsonl` for the UTC days of the window and lookback, and the legacy `events.1.jsonl` and `events.jsonl` files when they exist. The reader reads the legacy files in place and does not migrate them. Runs come from `runs/<YYYY-MM-DD>/*.json`, from `runs/archive/<YYYY-MM-DD>.json` (`{ v: 1, day, runs: { <id>: record } }`) for the UTC days of the window and lookback, and from the legacy flat `runs/*.json` and `runs/_migrating/*.json` files. An archive file counts as one file for the byte limits, and each run in it counts as one record. A bad archive envelope counts as `invalid`. Decisions come from `decisions/*.json`. Runs are deduplicated by `run`, and the record with the newer `times.updated` stays. On equal `times.updated`, a copy from a day folder or a legacy file stays over a copy from an archive. Merged events are deduplicated by `(pr, sha)`. Intervention events and permission events are deduplicated by their projected canonical JSON. Decisions are deduplicated by `id`. `ci-fix` events are deduplicated by `(issue, head, failures)`, and the record with the earlier `at` stays. Other `implementer.event` records are deduplicated by `(issue, event, at)`.

**Limits.** `limits` gives `maxBytes` (all files), `maxFileBytes` (one file) and `maxRecords` (all records). The defaults match [Run budget](#run-budget). The reader checks the size of a file with a stat before it reads the file. It does not open a file that exceeds a limit. It stops taking records when `maxRecords` is reached. Each event line costs one record, also when the line goes to both `events` and `permissionEvents`.

**Coverage.** `coverage.runs`, `coverage.events`, `coverage.decisions` and `coverage.permissionEvents` each give `files`, `records`, `bytes` and these separate counters:

- `missing`: an absent directory or an unreadable file.
- `invalid`: a line or record that does not parse or has no valid `run`, `pr`, `id` or time.
- `truncated`: files and records not read because of a limit.
- `afterCutoff`: records at or after the cutoff.
- `nulled`: fields set to `null` because their value failed the pattern for the field.

`coverage.permissionEvents` counts the permission lines. Its `files` and `bytes` stay `0`, because `coverage.events` counts the event files. A permission line that also goes to `events` counts in `coverage.events` too, so `coverage.events` does not change. An event file that a limit leaves unread counts as `truncated` in both. When the record limit stops an event file partway, the rest of the file counts as `truncated` in both.

**Origin, size and domain.** The engine writes `origin`, `size` and `domain` on each `merged` event. It derives them from the issue that the merge closes. It uses the issue that the merge cleanup already read, so it makes no extra GitHub call. A PR with no issue, or a failed issue read, gives no fields, and the merge and its event still complete. The event holds short values only: never a title, a body or a login.

- `origin` is `generated` when the issue shows at least one agent signal: the author is a GitHub bot, the body ends with the `<!-- apm:request <id> -->` marker (also when a maintainer is the author), or the title starts with `[<provider id>] `. A title such as `[WIP]` is no signal.
- `origin` is `human` when the author is a person and no agent signal is present.
- `origin` is `unknown` when there are no facts. The reader gives `unknown` for each merge from before the engine wrote the fields. It never guesses.
- `origin` is `other` only in the reader: it names any value that is not `human`, `generated` or `unknown`, and counts it in `nulled`. The engine never writes it.
- `size` is the suffix of the issue's label of the `size` group (`Size:M` gives `M`). No such label gives `unknown`.
- `domain` is the suffix of the only label of the `area` group (`Area:Kit` gives `Kit`). No area label, or more than one, gives `unknown`.

The snapshot keeps `size` and `domain` only when they match the short-ID pattern. A value that does not match gives `unknown` and counts in `nulled`. The fields are the same and only their values change, so `v` stays `1`.

**Projection.** The reader keeps an allowlist of fields. A run keeps `run, role, phase, attempt, state, ref{issue,pr}, profile, provider, model, times{admitted,started,ended,reported,updated}, result{status, findings, head}`. `result.findings` is a count. `result.head` is the PR head that the report names. It must match the SHA pattern. Any other value becomes `null` and counts in `nulled`. `result.head` is a new field in the same major version, so `v` stays `1`. A merged event keeps `pr, issue, sha, base, at` and the safe relative `files` (at most 200). It adds `origin`, `domain` and `size` from the event (rules below). A `ci-fix` event keeps only `at`, `issue`, `pr`, `head` and `failures`. `failures` is a 16-character SHA-256 hash of the failure-set suffix of the event `key`. Every other `implementer.event` record goes into `implementerEvents` and keeps only `at`, `issue`, `pr` and `event`. An event in `events` keeps `kind, at, id, key, run, issue, pr, target, decisionKind, option, resolutionClass, reasonClass` (plus allowlisted `ids` on `decision.dismissed` and `supersedes` on `decision`). Allowed event kinds are `decision`, `decision.answer`, `decision.reopened`, `decision.applied`, `decision.dismissed`, `permission` (only when `decision` is `"pending"` or `resolution` is `"broker"`), `permission.answer`, `permission.resolved`, `permission.timeout`, `stall`, `stall.cleared`, `stall.resolved` and `run.retry`. A decision keeps `id, kind, key, target, ref{issue,pr}, status, at, closedAt, supersededBy, answer{option, at, actor}`. `actor` is `"agent"` when `fromAgent` is `true`, `"engine"` when `by` is `"engine"`, `"person"` when `by` is another non-empty string, and `"unknown"` otherwise. The reader drops the raw `key`, check names, `text`, `preview`, `by`, `note`, `error`, `subject`, `answers`, `question`, `result.summary`, `needs`, the text of findings, `title`, `config`, `startedBy` and each absolute path, `~` path or `..` path. A `ci-fix` event without a valid `at`, `issue`, `head` or `key` projects to `null` and counts in `invalid` (and in `nulled` when a present field fails its pattern).

**Permission events.** `permissionEvents` keeps the broker permission facts. It keeps every `permission` event, including the routine broker approve and deny events that `events` leaves out. It also keeps every `permission.answer`, `permission.resolved` and `permission.timeout` event. Each entry keeps only these fields:

- `at`, `kind`, `run`, `role`, `provider`, `issue`, `request` (the `request` or `id` of the event), `decision` and `answer`.
- `ruleKey` and `ruleClass`: the rule is kept only as `<class>:<id>`. The class is one of `invariant`, `rule`, `manifest`, `policy`, `needs` or `kit`. The id is words joined by one space or one slash, with no `..` and no `:/`, at most 120 characters for the whole rule. A rule from the maintainer's config (`rule:command <words>` or `rule:mcp <server>/<tool>`) can name hosts or paths. It gives the fixed `ruleKey` `"rule:configured"` with `ruleClass` `"rule"`. A kit rule keeps its name (`rule:read-outside`). Any other rule gives `"other"` in both fields and counts in `nulled`. Examples are `broker-error: <message>`, `grant:<id>`, `no-run` and a combined rule (`<rule> + <rule>`). A missing rule gives `null`.
- `tier` (an integer from `0` to `3`), `again` (a boolean), `waitMs` (a non-negative integer) and `resolutionClass` (the same classes as in `events`). A value that fails its bound gives `null` and counts in `nulled`.
- `grant`: a boolean. It is `true` when the event names a grant id or its rule is `grant:<id>`. The grant id itself is not kept.
- `shape`: only on a `permission` event with `decision: "deny"`. The engine writes a normalized denial shape there ([permissions](permissions.md)). The reader keeps the shape only when both conditions are true:
  1. The event has an integer `tier`. The engine wrote the raw command on deny events until #815 and added `tier` in #832. So a deny event without a tier can hold a raw command.
  2. The shape follows the grammar of the normalizer, at most 120 characters. The grammar is one `mcp <server>/<tool>`, or at most 4 parts joined by ` && `. A part is `unrecognized command (<cap>)`, `shell redirect`, or a program word with at most 2 lower-case subcommand or flag words (`git push --force`, `apm-flow request file`). A word has no dot and no slash, and it starts with a letter after any leading dashes.

  Any other value gives `null` and counts in `nulled`. On every other event `shape` is `null`.

The reader never copies `subject`, `by`, `reason`, `note`, `answers` or a grant id from a permission event. On approve, pending, answer, resolved and timeout events `subject` holds raw command text or a file path.

## Run budget

[`scripts/eva/run.mjs`](../../scripts/eva/run.mjs) runs Eva collectors under one shared budget ([`scripts/eva/budget.mjs`](../../scripts/eva/budget.mjs)). The run is offline. It makes no network call and no GitHub call. It runs outside the engine tick. It imports no engine code. It publishes nothing. It does not change dispatch, provider quotas or supervisor authority.

**Collector.** A collector is `{ id, version, dependsOn?, run(ctx) }`. It runs in the same process. `ctx` gives `signal` (an AbortSignal that belongs to this worker), `read(file)`, `readFrom(file, from, expectHead)`, `take()`, `coverage`, `scratch(path, data)` and `results`. `readFrom` reads the bytes of a file from a byte offset and charges only those bytes. The `id` of each collector is unique in a run.

**Dependency.** `dependsOn` lists the ids of collectors that come earlier in the list. A listed id that is unknown or later in the list is refused. The harness starts the collector after each dependency ended. `ctx.results[id]` holds the result of each dependency. A dependency that does not end `ok` leaves the collector `notStarted` with the reason `dependency:<id>`. A dependency never makes the dependent collector run when the run is cancelled: the reason is then `cancelled`.

**Limits.** One budget sets six non-negative integer limits (`DEFAULT_LIMITS` in `scripts/eva/budget.mjs`):

- `maxBytes`: total bytes read across all files (default `268435456`, 256 MiB).
- `maxFileBytes`: maximum size of one file (default `8388608`, 8 MiB).
- `maxRecords`: total records read across all inputs and collectors (default `500000`).
- `maxElapsedMs`: maximum wall-clock time for the run (default `300000`, 5 minutes).
- `maxConcurrency`: maximum collectors that run at once (default `4`).
- `maxOutputBytes`: maximum size of `report.json` (default `8388608`, 8 MiB).

The snapshot read and all collectors use the same budget when the caller passes it to `readSnapshot` and to `runCollectors`.

**Admission.** Before the harness starts a worker, it checks the elapsed time, the free slots, the bytes and the records. When no slot is free, the harness waits for a worker to end. When another limit is spent, the harness starts no more workers. It records each collector it did not start with status `notStarted` and reason `budget:<limit>`.

**Cancellation.** The deadline, an outer `signal` or an exhausted limit aborts only the AbortControllers that the harness made. The harness sends no process signal. When a worker spends a limit, that worker keeps its own result and the other workers stop. The deadline stays latched after the timer fires: the harness starts no more workers. A worker that was aborted cannot read, take records or write scratch files. The harness stops waiting for a worker that ignores its abort. It drops the late results and the late writes of that worker.

**Files.** The default store is `.apm/eva/`. The default scratch directory is `.apm/tmp/eva/<run>/`. Git ignores both. A write guard refuses each path that resolves outside the store or the scratch directory. This includes `..` paths and symlink escapes. The guard also refuses a path that exists but does not resolve, such as a dangling symlink. The run id has 1 to 64 letters, digits, `_` or `-`. The harness refuses a scratch directory that already exists. The harness removes its own scratch directory at the end of the run.

- A complete run writes `report.json`: `{ v, kind: "eva.report", snapshot, coverage, collectors }`. The write is atomic: the harness writes a temporary file in the same directory, flushes it and renames it. A failed write removes the temporary file. The run also removes an old `incomplete.json`.
- An incomplete run leaves `report.json` unchanged. It writes `incomplete.json`: `{ v, kind: "eva.incomplete", snapshot, coverage }`. `coverage.complete` is `false`. `coverage.collectors` gives a `status` and a `reason` for each collector. A status is `ok`, `partial`, `cancelled`, `error` or `notStarted`. A reason is `budget:<limit>`, `budget:truncated`, `cancelled`, `error`, `notStarted` or `dependency:<id>`. A report over `maxOutputBytes` is also incomplete. Its `coverage.reason` is `budget:maxOutputBytes`.
- The files hold no error text and no absolute path.
- With `write: false` the harness writes no report file. It returns `report` (a complete run) or `incomplete`, and the caller commits them. [Offline report](#offline-report) does this.

## Delivery sample

A detector reads a snapshot and emits delivery samples. [`scripts/eva/sample.mjs`](../../scripts/eva/sample.mjs) defines the format and checks each record. The module is pure. It reads no file, makes no network call and imports no engine code.

**Format.** `{ v, kind, id, source, domain, size, repository, detector, class, target, evidence, observation, input }`.

- `v` is a string `"<major>.<minor>"`. The current version is `"1.0"`. `kind` is `"eva.sample"`.
- `source` is an ID or `"unknown"`. `domain` is `frontend`, `backend`, `docs`, `workflow` or `unknown`. `size` is `S`, `M`, `L` or `unknown`. A detector writes `"unknown"` when it does not know a value.
- `repository` is `owner/name`. `detector` is `{ id, version }`. `class` is an ID.
- `target` is `{ path, line?, symbol? }`. `path` is a safe relative path in canonical form. An absolute path, a `~` path, a `..` segment, a drive letter and a scheme are rejected. An empty segment (`a//b`), a `.` segment (`./a`) and a trailing `/` are rejected, so one file has one `path` and one `id`.
- `evidence` is a list of at most 100 IDs. The reader sorts the list and removes duplicates.
- `observation` is `{ at, revision }`. `at` is a UTC time that ends in `Z`. `revision` is a git SHA.
- `input` is `{ kind, v }`. It names the input version that the detector read, for example `eva.snapshot` version `1`.

**Identity.** `id` is a hash of `repository`, `detector.id`, `class`, `target.path` and `target.symbol`. It does not contain `observation.at`, `observation.revision` or `target.line`. The same finding keeps its `id` at a new time, at a new revision and after a line move. `validateSample` rejects a record whose `id` does not match.

**Rejection.** Every string must match the pattern of its field. The format has no field for free text. `validateSample` passes each string to the privacy guard of the repository. It rejects a token, a home path, a local host name and a local network address. Each error reads `<field>: <code>`.

**Compatibility.**

- A reader rejects an unknown major version.
- A new field in a later minor version is compatible. The field can be at the top level or in `detector`, `target`, `observation` or `input`. A reader keeps the field in a round trip.
- The value of such a field is a boolean, a number, `null`, or an ID string. An ID string has at most 64 characters of `A-Z`, `a-z`, `0-9`, `_`, `.`, `:` and `-`. A list or an object holds the same kinds of value. So the value cannot hold free text or a path.
- A record of the current minor version or an older minor version has no unknown field.
- A new value for `domain` or `size` needs a new minor version. A reader of an older minor version stores the new value as `"unknown"`. A record of the current minor version or an older minor version with such a value is rejected.
- The sample version, the input version (`input.v`) and the detector version (`detector.version`) are independent. A change of one does not change the others.

`serializeSample` writes canonical JSON with sorted keys. `parseSample` and `serializeSample` give a stable round trip.

## Sample history

[`scripts/eva/history.mjs`](../../scripts/eva/history.mjs) keeps validated delivery samples and one checkpoint for each source. A later run reads only the input that is new since the checkpoint. The result is the same as a full read of the same retained window. The module is offline. It makes no network call and imports no engine code. It writes only under its history directory. The write guard of [Run budget](#run-budget) checks each path (`scripts/eva/fsutil.mjs`).

**Layout.** The default directory is `.apm/eva/history/`. Git ignores it.

- `samples/<source>.jsonl` holds one canonical sample on each line. The store appends to it.
- `checkpoints/<source>.json` holds the checkpoint of one source.
- `.lock` is the writer lock. The store writes the owner record to a private temporary file and makes a hard link to it, so no other writer sees an empty lock. A second live writer is refused. A lock that cannot be read counts as live. A lock whose owner process is gone is renamed away, and the store checks that the renamed file is the lock it read, before it creates its own. `close()` removes the lock only when the lock holds the token of this store.

**Dedupe.** The key of a sample is `(id, observation.at, observation.revision)`. The store writes a sample once for each key. Each sample passes `validateSample` before the store writes it. When one sample is invalid, the store refuses the whole commit and writes nothing. `commit` does not store a sample whose `observation.at` is older than the retention window, so a re-read from 0 does not bring back what `prune()` dropped. `commit` returns `{ appended, duplicates, expired }`.

**Commit order.** `commit(source, samples, nextCheckpoint)` does two steps in this order:

1. Append the new samples and flush them with fsync. When the commit creates the samples file or its directory, it also flushes the parent directory.
2. Replace the checkpoint atomically: write a temporary file in the same directory, flush it, rename it and flush the directory.

Each write continues after a short write and fails when a write makes no progress. If a run stops between the two steps, the old checkpoint stays. The next run reads the same records again, and the dedupe key removes the repeats. When a sample write fails, the store cuts the samples file back to its last complete line. A reader skips an incomplete last line.

**Checkpoint.** `{ v, kind: "eva.checkpoint", source, detector{id,version}, sample, input{kind,v}, files }`.

- `v` is `1`. `sample` is the major version of the sample format.
- `files` maps each relative input name to `{ offset, size, head }`. `head` is the SHA-256 hash of the first `offset` bytes.
- The offset moves only to the end of the last complete line that the run processed. A partial trailing line, a record that the budget truncated and a file that the run did not read do not move it.
- The store keeps no watermark on event time. A record that is appended later to an older file is therefore still read.

**Reading.** The reader opens each input file once (`budget.readFrom`). From that one descriptor it checks the file against the checkpoint and reads only the bytes from `offset` to the end. Offsets and `head` hashes are raw byte positions, so a file with invalid UTF-8 is not read again. The budget charges only the bytes that it reads. One run reads at most `min(maxFileBytes, free maxBytes)` bytes of a file. A larger new part is read over several runs, and `coverage.truncated` counts each partial read.

**Rotation.** When a file is smaller than its offset, or the first `offset` bytes no longer hash to `head`, the reader reads the file from 0. An example is the rotation of `events.jsonl` to `events.1.jsonl`. The reader removes a file that no longer exists from the checkpoint. `coverage` counts `rotated` and `deleted` files.

**Reset.** The store resets the checkpoint and the samples of one source, and no other source, in these cases. The source then rebuilds from the inputs that are still available. `coverage.reset` gives the reason.

- `corrupt:json`: the checkpoint does not parse.
- `corrupt:version`: the checkpoint `v` is unknown.
- `corrupt:offset`: an offset is not valid, or is larger than its `size`.
- `corrupt:schema`: another field is not valid.
- `version:detector`, `version:sample` or `version:input`: the checkpoint differs from the current run in the detector `id` or `version`, in the sample major version, or in the input `kind` or `v`.

A rebuild cannot restore input that the engine already removed.

**Retention.** `retentionDays` has the default 90. `maxStoreBytes` has the default 64 MiB. The caller gives the current time as `now`. `prune()` rewrites each samples file atomically. It drops samples that are older than the retention window. While the store is above the byte bound, it drops the oldest samples first. It does not change checkpoints. `commit` applies the retention window but not the byte bound. A sample that `prune()` dropped for size can return in a re-read, and the next `prune()` drops it again.

## Local link samples

[`scripts/eva/doc-links.mjs`](../../scripts/eva/doc-links.mjs) checks relative Markdown file links in `docs/` and `workflow/spec/` at one fixed git revision. It emits one delivery sample for each link whose local target does not exist at that revision. The detector is offline. It makes no network call and writes nothing to the working tree, the index or refs.

**Input and scope.** The detector resolves `revision` once to a full commit SHA with `git rev-parse --verify <rev>^{commit}`. It lists `.md` files under `docs/` and `workflow/spec/` with `git ls-tree` and reads each blob with `git cat-file`. It checks whether a target exists against the full tree listing at that SHA. A file target exists when its path is in the listing. A directory target exists when at least one path in the listing starts with `<dir>/`. The detector never reads the working tree, so local edits do not change the result.

**Ignored links.** The parser reads inline links, inline images and reference definitions with their line numbers. It skips fenced code blocks (`` ``` `` and `~~~`, also inside a list item or a blockquote), indented code blocks and inline code spans. A line that only looks like a reference definition is also scanned for inline links. It classifies external URLs (any URI scheme or `//host`), fragment-only links (`#x`) and root-absolute links (`/…`) without checking them. The result counts each skipped kind.

**Path rules.** The detector removes `?query` and `#fragment`, percent-decodes the file part and normalizes it against the source directory with POSIX rules. Fragment anchors are out of scope. The detector rejects a target that resolves outside the repository, uses a backslash or Windows drive prefix, fails percent-decoding, or fails `SAFE_PATH` and the canonical-path rule. It counts each rejected target as `outOfTree`, never passes it to `git` and never emits a sample for it.

**Sample fields.** Each sample passes `validateSample` with:

- `class`: `"missing-local-target"`, `source`: `"doc-links"`, `domain`: `"docs"`, `size`: `"unknown"`.
- `detector`: `{ id: "doc-links", version }`.
- `target`: `{ path: <source file>, line: <link line>, symbol: "link:<hash of normalized target>" }`.
- `evidence`: one check ID that hashes the commit SHA, source path and normalized target.
- `observation`: `{ at, revision: <full SHA> }`.
- `input`: `{ kind: "git.tree", v: 1 }`.

The collector result also lists `{ source, line, target }` for each sample so the finding is reproducible. If the target text matches the privacy guard (`privateContent`), the list gives `redacted:<hash>` instead of the target.

**Stale and incomplete runs.** The detector resolves `revision` again at the end of the scan. If `revision` does not resolve at the start, or if a ref moved during the scan, the detector drops all samples and returns `complete: false` with `reason: "stale-revision"`. Under `runCollectors`, each Markdown file costs one `take()`. The detector checks each blob size with `git cat-file -s` against `maxFileBytes` before it reads the blob. It checks `ctx.signal` between files. A budget cap or an abort produces an incomplete result (`complete: false`, collector status `partial` or `cancelled`), distinct from a clean result (`complete: true` with zero samples).

## Coverage gaps

[`scripts/eva/coverage-gaps.mjs`](../../scripts/eva/coverage-gaps.mjs) is an Eva detector. It finds complex functions that have at least one uncovered branch. It is offline. It only parses source text and reads an lcov file that already exists. It runs no test, no coverage tool and no repository script. It spawns no process and writes no file. It publishes nothing and does not change dispatch or supervisor authority.

**Targets.** The detector reads the roots `bin/`, `scripts/`, `server/`, `shared/` and `workflow/lib/`. It reads only files that end in `.js`, `.mjs`, `.cjs`, `.ts` or `.tsx`. The caller can give a smaller set. Each path must be a canonical safe path. The collector does not follow a symbolic link. It refuses a file whose real path is outside the root.

**Exclusions.** The detector excludes a path with a `node_modules`, `dist` or `build` segment, `test/fixtures/`, and `*.min.js`. It excludes a file when one of its first 5 lines contains `@generated` or `DO NOT EDIT`. `excluded` counts each skipped file by reason: `node_modules`, `dist`, `build`, `fixtures`, `minified`, `generated`, `symlink`, `extension` or `unsafe-path`. `lcov-path` counts the lcov lines that the detector ignored (see Evidence).

**Complexity.** The detector parses each file with the TypeScript parser. It measures the cyclomatic complexity of each function. The count starts at 1. It adds 1 for each `if`, `?:`, `case` (not `default`), `for`, `for-in`, `for-of`, `while`, `do`, `catch`, `&&`, `||` and `??`. A nested function has its own count and adds nothing to its parent. The default threshold is complexity 10 or more. The caller can change it. The detector version `1.0-cc1` includes the version of the measure. A change of the measure changes the version.

**Evidence.** The input is `{ revision, lcov }`. The `revision` is the revision at which the caller made the lcov. The detector reads the records `SF`, `DA`, `BRDA` and `end_of_record`. An `SF` path is made relative to the repository root. An absolute path outside the root, a `..` path and an unsafe path are ignored and counted. A bad `DA` or `BRDA` line is ignored and counted. A line number and a hit count are plain decimal digits. A hit count can also be `-`, which means 0 hits. An empty, blank, hex or negative value is ignored and counted, never read as 0 hits. A branch belongs to the innermost function that contains its line. The collector matches an absolute `SF` path against the root as given and against its real path, because Node writes the real path.

**Gap rule.** The detector proposes a gap only when all of these are true:

- The revision of the coverage equals the pinned revision of the source.
- The complexity of the function is at or above the threshold.
- At least one branch entry in the lines of the function has 0 or `-` hits.

A complex function with only covered branches gives no sample. A complex function with no branch entry gives no sample: there is no measurable uncovered branch.

**Unknown.** The detector never turns missing or old coverage into a gap. It counts each complex function it cannot judge in `unknown`:

- `missing`: no coverage was given.
- `stale`: the coverage revision differs from the source revision, or the file does not match its lcov record. The file does not match when a `DA` or `BRDA` line is after the end of the file. It also does not match when the last `DA` line is neither the last line of the file nor one more (a final empty line). Node writes a `DA` record for each source line, so a file that grew or shrank after the coverage run is stale.
- `notInstrumented`: the lcov has no `SF` record for the file.

**Sample.** Each gap is a delivery sample. `class` is `complex-uncovered-branch`. `detector` is `{ id: "coverage-gaps", version }`. `target` is `{ path, line, symbol }`. `symbol` is the function name, with the class name for a method. A function inside another function has the symbol `<parent symbol>:<name>`. A callback has the name of the function that receives it, for example `outer:map`. Other unnamed functions are `anonymous`. A repeated symbol gets `#2`, `#3` in source order, and the name is cut so that the symbol has at most 100 characters. The remaining order dependence is this: two functions with the same symbol under the same parent swap their suffixes when one is added before the other. `evidence` is `cc-<n>`, `branches-<total>`, `uncovered-<n>` and `threshold-<n>`. `input` is `{ kind: "eva.coverage", v: 1 }`. `domain`, `size` and `source` are `"unknown"`. The detector sorts the samples by `id`, so the same input gives the same output. The `id` holds no line number: a function that moves keeps its `id`.

**Collector.** `coverageGapsCollector(options)` returns a collector for [Run budget](#run-budget). It reads every file through `ctx.read` and counts each sample with `ctx.take`, so the shared budget applies. A `maxFileBytes` or `maxRecords` limit makes the status `partial`. The run is then incomplete, and the harness writes no report that looks complete. The result is `{ samples, unknown, excluded }`.

## Delivery quality

[`scripts/eva/quality.mjs`](../../scripts/eva/quality.mjs) measures what happened to the work of a fixed cohort. It reads one [delivery snapshot](#delivery-snapshot) and an optional local file of regression evidence. It is offline. It makes no network call and no GitHub call. It imports no engine code and runs outside the engine tick. It publishes nothing and does not change dispatch or supervisor authority. It is a library and has no command. The result is `{ v: 1, kind: "eva.quality", snapshot, window, cutoff, maturityDays, cohort, outcomes, regressions, rates, denominators, groups, issues, coverage, exclusions }`. `issues` lists each cohort issue with `{ issue, outcome, prs, regression, merges }`, sorted by issue number.

**Cohort.** The cohort is the set of issues whose first visible implementer run was admitted in `[since, until)`. The outcomes are as of the `cutoff`, which is `until`. The snapshot has runs from one window before `since` only. An issue whose first visible implementer run is not an `implement` run probably began before that reach. The measure leaves it out and counts it in `exclusions.lookbackEdge`. `exclusions.mergedWithoutIssue` and `exclusions.mergedOutsideCohort` count the merges in the window that no cohort issue owns.

**Outcomes.** Each cohort issue has exactly one outcome:

- `firstPass`: merged, with no verifier `fail` run and no `revise` implementer run. The rule is `isFirstPass` in `workflow/lib/delivery-stats.mjs`.
- `rework`: merged, with at least one of those two.
- `blocked`: not merged, and the newest run is `suspended` or reported `needs-user`.
- `open`: not merged, and any run is live (a run that reported `failed` is not live), or the newest run is recorded with another status.
- `abandoned`: not merged, no run is live, and the newest run ended as `failed`, `cancelled`, `lost` or `no_report`, or was recorded with the report status `failed`.
- `unknown`: not merged, and the newest run has a state that the measure does not know.

An issue with more than one merge uses its earliest merge. The measure never infers success. `rates` give `firstPass` and `rework` as a share of the merged issues, `blocked` and `abandoned` as a share of the cohort, and `regression` as `confirmed / (confirmed + clean)`. `denominators` gives each divisor. A rate with a divisor of 0 is `null`.

**Regression evidence.** The caller gives a JSONL file. Each line is `{ "v": 1, "kind": "eva.regression" | "eva.revert", "pr": <integer>, "evidence": <ID>, "at": <ISO instant with time zone>, "coveredUntil": <ISO instant> }`. `coveredUntil` is optional. A line with another key, a bad value or a free-text field is invalid and is counted. A repeated (`kind`, `pr`, `evidence`) counts once. `coveredUntil` says that the file is complete up to that instant. The latest value in the file counts. A caller that gives no `coveredUntil` makes no claim of completeness. A file with an invalid line also makes no claim, because the dropped line can hold a regression. Each mature merge without a record is then `missing`.

**Regressions.** A merge is mature when `merge.at + maturityDays <= cutoff`. The default is 7 days. Each merge of a cohort issue has one status:

- `immature`: not yet mature. Its evidence is not scored.
- `confirmed`: mature, with an `eva.regression` record whose `at` is in `[merge.at, merge.at + maturityDays)`.
- `clean`: mature, with no such record, and `coveredUntil` is at or after `merge.at + maturityDays`.
- `missing`: mature, with no such record, and no evidence file, no `coveredUntil`, or a `coveredUntil` that is too early. Missing evidence is never `clean`.

An `eva.revert` record never confirms a regression. `revertOnly` counts the mature merges that have a revert record and no confirmed regression. Record counters: `unattributed` (the PR is not a cohort merge, or `at` is outside its window), `unscored` (the record belongs to an immature merge) and `afterCutoff` (`at` is at or after the cutoff). All intervals are half-open.

**Groups.** `groups.origin`, `groups.size` and `groups.domain` each hold `{ coverage, exclusions, values }`. The label of an issue comes from the optional `labels` map `{ <issue>: { origin, size, domain } }`, then from the `merged` fields of the snapshot. A missing label, a label of `unknown` and an invalid label go to the value `unknown`. `coverage` counts `labeled`, `unknown` and `invalid` issues. Each entry in `values` has the same counts, `rates` and `denominators` as the whole result. `exclusions` is the cohort exclusion count, which applies to every group.

**Baseline.** `writeBaseline(storeDir, result, { replace })` stores a result as `quality-baseline.json` in the Eva store, `.apm/eva/`, in one atomic write. It refuses to overwrite a baseline unless the caller passes `replace: true`. A run never replaces the baseline by itself. `readBaseline` returns `null` when there is none and throws for a file that is not a quality result. `compareToBaseline(current, baseline)` compares only results with a window of the same length and the same `maturityDays`. Otherwise it returns `{ comparable: false, reason }`. A comparable result holds the change in each rate, current minus baseline, in total and for each group value. A change is `null` when either rate is `null`.

**Collector.** `qualityCollector({ snapshot, evidenceFile, labels, maturityDays })` returns a collector for [Run budget](#run-budget). It reads the file through `ctx.read` and counts each record with `ctx.take`. A refused read or record makes the status `partial`. The measure then treats the evidence as missing, and the run writes no report that looks complete. The collector writes no file.

## Review outcome samples

[`scripts/eva/review-outcomes.mjs`](../../scripts/eva/review-outcomes.mjs) is an Eva detector. It turns the reviewer and verifier runs of a [delivery snapshot](#delivery-snapshot) into delivery samples. It is offline. It reads only the projected snapshot. The snapshot holds no finding text, summary, comment, transcript or path. The detector reads no file, makes no network call and imports no engine code. It publishes nothing and does not change dispatch or supervisor authority.

**Input.** A snapshot of kind `eva.snapshot` and major version `1`. The detector refuses any other snapshot, a bad `repository` and an invalid window. It uses only runs with the role `reviewer` or `verifier`. `counts.runs` is the number of those runs. A run that is not an object is ignored.

**Classes.** The class comes from `role`, `state`, `result.status` and `result.findings`. The states `reported`, `published` and `recorded` mean that the engine collected a report.

| Role | State | Status | Findings | Class |
|---|---|---|---|---|
| reviewer | reported | `reviewed` | more than 0 | `review-findings` |
| reviewer | reported | `reviewed` | 0 | `review-clean` |
| reviewer | reported | `failed` | any | `review-failed` |
| verifier | reported | `pass` | any | `verify-pass` |
| verifier | reported | `fail` | any | `verify-fail` |
| verifier | reported | `needs-user` | any | `verify-needs-user` |
| verifier | reported | `failed` | any | `verify-failed` |
| either | `no_report` or `lost` | any | any | `report-missing` |

A run in any other state has no report yet or has none to read: it is counted in `excluded` and gives no sample. A run in a reported state with an unknown or missing status is counted in `unclassifiable`. A `reviewed` run with a `findings` count that is not a whole number of 0 or more is also `unclassifiable`. A run with no valid `run` ID, no issue and no PR, or no time is `unclassifiable`. A run ID is valid only when `run:<run>` fits the 64-character ID rule, so a run ID of 61 characters or more is `unclassifiable`. Clean outcomes also give samples, so later metrics have a denominator.

**Revision.** The revision of a sample is `result.head`. A `report-missing` run usually has no head. When it has one (the engine collected a report, sent it back to the agent and then lost the run), the run keeps its own head. Otherwise it takes the head of the newest earlier run on the same PR in the snapshot, from any role. A run with no usable head is counted in `noRevision` and gives no sample.

**Sample fields.** Each sample passes `validateSample` with:

- `source` and `detector.id`: `"review-outcomes"`. `domain` and `size`: `"unknown"`.
- `class`: the class above.
- `target`: `{ path: "issues/<issue>", symbol: "<role>" }`. When the run has no issue, the path is `prs/<pr>`. The path is a synthetic key for this source. It is not a file.
- `evidence`: `run:<run>`, `issue-<n>`, `pr-<n>` and `attempt-<n>`, and `findings-<n>` for a reviewer run that reported a count.
- `observation`: `{ at, revision }`. `at` is `times.reported`, else `times.ended`, else `times.updated`.
- `input`: `{ kind: "eva.snapshot", v: 1 }`.

**Dedupe.** The detector keeps one sample for each `(issue or PR, role, class, revision)`. It keeps the earliest `observation.at`. It counts each repeat in `duplicates`. A later failure on a different revision has a different key, so the detector keeps it. The `id` of a sample holds no time and no revision. The history store removes a re-read of the same sample with its own key `(id, at, revision)`.

**Window.** The detector checks the window after the dedupe. It keeps a sample only when `since <= observation.at < until`. It counts the others in `outsideWindow`. So the repeat of an outcome in the next window does not count the outcome again.

**Counts.** `counts` holds only numbers: `runs`, `samples`, `byClass` (one number for each class), `excluded`, `unclassifiable`, `noRevision`, `duplicates` and `outsideWindow`. The detector sorts the samples by `(id, revision)`, so the same input gives the same output.

**Collector.** `reviewOutcomesCollector({ snapshot, repository })` returns a collector for [Run budget](#run-budget). It counts each sample with `ctx.take` and checks `ctx.signal` before each sample. A `maxRecords` limit makes the status `partial`. The result is `{ samples, counts }`.

**Store.** `commitReviewOutcomes(history, samples)` calls `checkpoint("review-outcomes", expect)` and then `commit("review-outcomes", samples, checkpoint)` on a [sample history](#sample-history) store. The input is a snapshot and not a file, so the checkpoint has no `files`. A second commit of the same samples appends nothing.

## ESLint suppression samples

[`scripts/eva/eslint-suppressions.mjs`](../../scripts/eva/eslint-suppressions.mjs) reads `eslint-suppressions.json` at a pinned git revision and emits delivery samples. It exports `scanSuppressions` and `createCollector`. The module runs offline under the shared run budget. It never installs packages, runs `npm` or `npx`, or modifies tracked files.

**Input.** The collector resolves `revision` to a full 40-character SHA. It reads `<sha>:eslint-suppressions.json` and each target file with `git cat-file` through `execFileSync` with argument arrays and no shell. Each target path must match `SAFE_PATH` and the canonical-path rule before git reads it. The collector checks each blob size with `git cat-file -s` against `maxFileBytes` before it reads the blob. An empty suppression file (`{}`) produces zero samples and zero failed checks.

**Classes.** The collector lints each file in memory with the ESLint Node API (`new ESLint({ cwd, overrideConfigFile, fix: false, cache: false })` and `lintText`). It applies no suppressions and counts only messages whose `ruleId` matches the entry.

- `active-violation`: the rule reports one or more messages.
- `obsolete-suppression`: the rule reports zero messages.

Each sample passes `validateSample`. `source` and `detector.id` are `"eslint-suppressions"`. `input` is `{ kind: "eslint.suppressions", v: 1 }`. `target.symbol` encodes the rule ID reversibly (`/` becomes `:`, leading `@` becomes `$`). `evidence` holds a deterministic check ID hashed from the revision, path and rule. `observation.revision` equals the pinned SHA.

**Failed checks.** Any other outcome becomes a failed check `{ check, path, rule, reason }` and produces no sample. A failed check holds no error text, no absolute path and no private text. Reason codes:

- `stale-revision`: the revision does not resolve, or `eslint.config.mjs` or `eslint/**` in the checkout differs from the pinned revision. A file with type-aware parsing (`parserOptions.projectService` or `parserOptions.project`) also fails with `stale-revision` when the checkout differs from the pinned revision or has untracked files. The collector lints no stale entry.
- `rule-unavailable`: the rule is undefined, disabled or absent from the config for the file.
- `file-missing`: the file is absent at the pinned revision.
- `parse-error`: ESLint reports a fatal parse error for the file.
- `too-large`: the blob exceeds `maxFileBytes`.
- `bad-entry`: the entry has an unsafe path, an invalid shape, private content or an unencodable rule ID.

**Isolation and budget.** Each entry costs one `take()`. Entries beyond `maxRecords` or after an abort count as `truncated`, so the collector finishes as `partial` instead of `ok`. The scan writes nothing to the worktree, the index, refs or `eslint-suppressions.json`.

## Intervention and recovery

[`scripts/eva/intervention.mjs`](../../scripts/eva/intervention.mjs) derives human-decision load and automatic-recovery measures from one delivery snapshot. It exports `measureIntervention`, `interventionCollector`, `DETECTOR_ID`, `DETECTOR_VERSION` and `DEFAULT_HORIZON_MS`. The module is pure and offline. It imports no engine code, makes no network call and writes nothing outside the Eva store. It ranks no proposals and does not change dispatch or supervisor authority.

**Admitted issue.** An issue with at least one run whose `times.admitted` is in `[since, until)`. This count is the denominator for `decisions.personRequired.perAdmittedIssue`. The numerator `decisions.personRequired.count` includes only person-answered entries for admitted issues. Person-answered entries for issues outside the admitted set go to `decisions.personRequired.outsideAdmitted`.

**Groups.** `decisions.groups.origin`, `decisions.groups.size` and `decisions.groups.domain` each hold `{ coverage: { labeled, unknown }, values }`. Each entry in `values` holds `{ admittedIssues, person, perAdmittedIssue }`: the admitted issues with that value, the person-answered entries for them, and their ratio. The value of an issue is the first value other than `unknown` in its `merged` entries of the snapshot. An admitted issue with no merge, or with no known value, goes to `unknown`. The counts of the values add up to `admittedIssues` and to `personRequired.count`.

**Distinct decision.** One entry for each `(issue, key)` pair for decision cards, and one entry for each `(run, request id)` pair for permission asks. Supersede chains (`supersededBy` on decision records and `supersedes` on `decision` events) merge into the terminal successor's group even when keys differ. Reopens, retries and duplicate event lines collapse into one count. If any card in a group was answered by a person, the group counts as `person`. Otherwise the latest non-superseded card decides the bucket. A `pr-N` target maps to its issue through `runs` or `merged`. A target that does not map to an issue is counted separately in `unattributed`.

**Decision outcomes.** Decision cards and permission asks are reported as separate classes (`decisionCards` and `permissionAsks`) and in `totals`. Each attributed entry lands in one bucket:

- `person`: a decision record with `answer.actor === "person"`, or a `permission.answer` with `resolutionClass === "maintainer"`. A `decision.answer` event without a decision record never counts as `person`.
- `automatic`: a decision record with `answer.actor` equal to `"agent"` or `"engine"`, a `permission.answer` with `resolutionClass === "supervisor"`, or a broker resolution.
- `dismissed`: a dismissed or superseded decision without an answer, or a permission resolved as `vanished`, `archived` or `covered`.
- `open`: a decision or permission ask that stays unresolved at `cutoff`.
- `unknownActor`: an answered decision with no record or `actor === "unknown"`, or a permission resolved in Paseo (`paseo`) or with an unknown resolution.

**Failure and recovery attempt.** A failure is a `stall` episode (per stall `key`, refreshed lines deduplicated while active), a failed, cancelled or `no_report` run in `runs`, or a manual `run.retry` whose run is not already counted. Automatic recovery attempts (`attempts`) count automatic stall lifts (`stall.resolved`, or `stall.cleared` with `reasonClass` equal to `"auto"`, `"quota"` or `"retry"`) and automatic run retries (a later run of the same `(issue, role)` with a higher `attempt` and no `run.retry` event). Manual recovery attempts (`manualAttempts`) count `run.retry` events and `stall.cleared` events with `reasonClass === "manual-retry"`.

**Observation horizon and recovery.** The default horizon is 24 hours (`DEFAULT_HORIZON_MS`), and the caller can pass `horizonMs`. Only failures that start in `[since, until - horizonMs)` are mature. Later failures go to `immature` and never to `unrecovered`. A mature stall recovers when `stall.resolved` or a recovery-class `stall.cleared` (`auto`, `quota`, `retry`, `manual-retry`, `maintainer`) occurs within `horizonMs` and before `until`. A `stall.cleared` with a non-recovery class (`closed`, `orphan`, `other`, `null`) goes to `closedWithoutRecovery` and is excluded from `recovered`, `unrecovered` and `durationMs`. A mature run failure recovers when a later successful run of the same `(issue, role)` finishes within `horizonMs` and before `until`. Recovery duration is `recoveredAt - failureStartAt` in milliseconds.

**Unknown outcomes.** A mature failure whose outcome cannot be determined stays in `unknown` and is excluded from the denominator of `recovered` and `unrecovered`. This covers a `run.retry` with no matching run record, a failed run whose follow-up run has no terminal state, and a `stall` with no `key` and no `issue`.

**Recurrence.** A recovered failure enters the `repeatedFailures` denominator only when `recoveredAt + horizonMs <= until`. Recovered failures with `recoveredAt + horizonMs > until` go to `repeatedFailures.immature`. A recurrence-mature recovered failure counts in `repeatedFailures.count` when another failure of the same `(issue, failureClass)` starts within `horizonMs` after `recoveredAt` and before `until`. `failureClass` is `stall:<key>` for a stall and `run:<role>` for a run failure. A stall that clears and reopens under its key counts as a repeat.

**Denominators and quantiles.** Every rate is `{ count, denominator, rate }`. An empty denominator gives `rate: null`, never `0` or `NaN`. `durationMs` gives `{ count, median, p90 }`, with `null` when `count` is `0`. `decisions.admittedIssueIds` lists the admitted issue numbers in ascending order. `decisions.entries` lists each attributed or unattributed decision and permission entry with `{ kind, id, issue, outcome, at, run }`. `recovery.episodes` lists each failure episode with `{ kind, issue, failureClass, outcome, startAt, endedAt, recoveredAt, run, repeated }`, where `run` holds run IDs only and `endedAt` records the clear time of a `stall.cleared` or `stall.resolved` event.

**Collector.** `interventionCollector({ snapshot, horizonMs })` returns a collector for [Run budget](#run-budget). It charges each processed snapshot record through `ctx.take()` and checks `ctx.signal`, so the shared budget applies.

## CI recovery

[`scripts/eva/ci-recovery.mjs`](../../scripts/eva/ci-recovery.mjs) traces local CI failures through rework and recovery. It exports `traceCiRecovery(snapshot)`, `ciRecoveryCollector(options)`, `COLLECTOR_ID` and `CI_RECOVERY_VERSION`. The module is pure and offline. It makes no network call, imports no engine code and writes no file. It publishes nothing and does not change dispatch or supervisor authority.

**Classes.** For each issue, the tracer links `ciEvents`, implementer runs and `merged` events by issue, PR, head SHA and time. Each attributed chain classifies its steps as follows:

- `initial-failure`: the first red head of a chain, or a new failed head after a code change.
- `rerun`: a new failure set on the same head, with no code change.
- `repair`: a `ci-fix` implementer run that starts at or after the event, on that issue, before the next event or merge. Subsequent `ci-fix` runs after a failed, lost, `no_report` or cancelled turn before the next event or merge attach to the same repair with `requeued: true` and count in `requeued`.
- `subsequent-success`: a `merged` event for the PR after the last failure in the chain (including when `sha` is `null`, because `merged.sha` is the merge commit, not the PR head).
- `unresolved`: a chain that starts at or after `window.since` and has no matching `subsequent-success` merge before the cutoff. A chain that starts before `window.since` and has no in-window merge counts in `coverage.outOfWindow`, not as `unresolved`.

**Ambiguous matches.** These cases are recorded in `ambiguous` with a reason ID and are never attributed to CI:

- `multiple-events-one-turn`: two or more `ci-fix` events on the same head precede the same implementer turn.
- `combined-turn`: a non-`ci-fix` `implementer.event` (such as `revise` or `review-fix`) arrived for the same turn as a `ci-fix` event.
- `other-phase-turn`: a `ci-fix` event precedes a turn of another phase (such as `sync-main`, which outranks `ci-fix`).
- `stale-head`: a `revise` or `review-fix` turn overlaps the event or runs next with no `ci-fix` turn, or a later `ci-fix` event on a different head arrives before the next turn starts.
- `missing-ci-run`: a `ci-fix` event has no matching implementer run.
- `missing-ci-event`: a `ci-fix` run has no matching `ci-fix` event and is not a requeued retry of a matched turn.
- `overlapping-repair`: two `ci-fix` runs on the same issue overlap in time.

**Metrics and non-CI work.** `summary` reports distinct `affectedIssues` and `affectedPrs`, chain counts by outcome, `events`, `repairs`, `repeatedChains`, `attempts` (`total`, `max`, `median`) and `elapsedMs` from first failure to success (`count`, `median`, `p90`). An empty denominator gives `null`, never `0` or `NaN`. `nonCiWork` counts `revise`, `review-fix`, `reviewer` and `verifier` runs separately and never as CI rework. `coverage` reports `eventsRead`, `runsRead`, `matched`, `ambiguous`, `ambiguousByReason`, `outOfWindow` and `unknown` (malformed or incomplete `ciEvents`, never counted as failures).

**Collector and limits.** `ciRecoveryCollector({ snapshot })` returns a collector for [Run budget](#run-budget). It charges `ctx.take()` for each snapshot record it reads and honors `ctx.signal`. Budget truncation marks the collector `partial`, so the harness writes `incomplete.json` instead of `report.json`. Output holds only IDs, numbers, SHAs, hashes and UTC timestamps, with no free text and no file paths. Results stay in collector output and `report.json`, not in sample history, because a CI chain has no file target.

## Failure ranking

[`scripts/eva/failures.mjs`](../../scripts/eva/failures.mjs) ranks recurring delivery failures with traceable evidence from one [delivery snapshot](#delivery-snapshot). It exports `rankFailures(snapshot, options)`, `failuresCollector(options)`, `COLLECTOR_ID`, `FAILURES_VERSION`, `FAILURES_KIND`, `MAX_EVIDENCE`, `RECURRING_MIN_ISSUES` and `SUB_CAUSES`. The module is pure and offline. It makes no network call, imports no engine code and writes no file. It does not change supervisor authority, dispatch, the engine tick or `watch.json`.

**Sources.** `rankFailures` reuses `measureQuality`, `measureIntervention`, `extractReviewOutcomes` and `traceCiRecovery` on the same snapshot. Every incident collapses to one `(issue, class)` key. Retries, duplicate events and repeated runs on the same issue and class add evidence IDs but never add a second affected issue. Top-level `affectedIssues` counts distinct issues across all classes, so one incident with multiple signals counts once.

**Candidates and tiers.** Each candidate is `{ class, tier, affected, exposed, rate: { count, denominator, rate }, recurring, cause, issues, subCauses, evidence, overlaps }`. `issues` lists the affected issue numbers in ascending order.

- `quality` tier: `regression`, `verify-fail`, `review-findings`, `rework`, `report-missing`, `verify-failed` and `review-failed`.
- `intervention` tier: `human-intervention`, `intervention-unknown-actor`, `unrecovered-failure`, `repeated-failure` and `unknown-failure-outcome`.
- `delay` tier: `ci-unresolved`, `ci-repeated`, `ci-rerun`, `stall-delay` and `open-decision-wait`.

`exposed` is the number of issues that could show the class (evaluated regression issues, merged cohort issues, reviewed or verified issues, admitted issues or CI-exposed issues). A missing or zero denominator gives `rate.rate: null`, never `0` or `NaN`. `recurring` is `true` only when `affected >= 3` (`RECURRING_MIN_ISSUES`). Evidence IDs are deduplicated, sorted and capped at `100` (`MAX_EVIDENCE`).

**Sub-causes.** `SUB_CAUSES` is a fixed table of rules. Each rule reads only the count of verifier fail runs that the snapshot records for one issue. No rule reads fail-reason text, because the snapshot has none. `subCauses` is `[{ id, issues, evidence }]`, sorted by `id`. `evidence` holds the evidence IDs of the sub-cause issues. A sub-cause is listed only when it covers at least `RECURRING_MIN_ISSUES` issues. For `rework`, the rule reads the runs of the earliest merged PR, the same runs that mark the rework.

| Class | Sub-cause | Rule for one issue |
|---|---|---|
| `rework` | `verify-fail-first` | The verifier failed the earliest merged PR at least once. |
| `rework` | `revise-without-verify-fail` | The issue had revise rounds and no verifier fail. The cause is maintainer feedback or CI. |
| `verify-fail` | `repeat-fail` | The verifier failed the issue on two or more runs. |

**Ranking order.** Candidates sort by tier (`quality`, then `intervention`, then `delay`), then `recurring` (`true` first), then `affected` descending, then `rate.rate` descending (with `null` last) and finally `class` ascending. Two calls on the same snapshot produce byte-identical output.

**Unknown causes and overlapping waits.** A candidate without an attributable cause (such as `report-missing`, a `verify-fail` with no head or `unknown-failure-outcome`) has `cause: "unknown"` and counts in `coverage.unknownCause`. For delay classes, overlapping wait intervals on the same issue across distinct wait families (CI, stall, open decision) appear in `overlaps` as `{ issue, withClass, overlapMs }`. Top-level `delay` reports `{ mergedMs, overlapMs, overlappingIssues }` using interval union per issue, so overlapping waits are never summed twice.

**Watch signals.** `watchSignals` lists every fact kind from [Supervisor section 3](supervisor.md#3-the-watch). Signals derivable from the snapshot (`ci-red`, `decision`, `merged`, `no-report`, `permission`, `stall`) have `{ kind, available: true, source, count }`. Unavailable signals (`conflict`, `design-wait`, `idle`, `quota-wait`, `slow-turn`, `upgraded`) have `{ kind, available: false, reason }`.

**Collector and limits.** `failuresCollector({ snapshot, evidence, horizonMs, maturityDays, repository })` returns a collector for [Run budget](#run-budget). It charges `ctx.take()` for each snapshot record it reads and honors `ctx.signal`. A `maxRecords` limit marks the collector `partial`, so `runCollectors` writes `incomplete.json` and keeps the previous `report.json`. Output holds only IDs, numbers, SHAs and UTC timestamps, with no free text and no file paths. Ranked candidates stay in collector output and are not stored in sample history.

## Repair proposals

[`scripts/eva/proposals.mjs`](../../scripts/eva/proposals.mjs) selects local repair proposals from [ranked failures](#failure-ranking) and from repository samples. It exports `selectProposals(input)`, `proposalsCollector(options)`, `proposalKey`, `evidenceFingerprint`, `groupEvidence`, `COLLECTOR_ID`, `PROPOSALS_VERSION` (2), `PROPOSALS_KIND` (`"eva.proposals"`), `SLOT_LIMIT` (2), `TEMPLATES`, `SUB_TEMPLATES`, `TEMPLATE_TEXT` and `EXCLUSION_REASONS`. The module is pure and offline. It publishes nothing, makes no network call, imports no engine code and writes no file. It does not change supervisor authority, dispatch, the engine tick or `watch.json`.

**Input.** `{ repository, failures, sources, openWork, decisions, slots }`.

- `failures` is the result of `rankFailures`, or `null`.
- `sources` is a list of `{ id, complete, status?, samples, unknown? }`. There is one entry for each detector result: `doc-links`, `eslint-suppressions` and `coverage-gaps`. Each sample must pass `validateSample`. A sample that does not pass, or that has another repository, is counted in `counts.invalid` and is never a candidate.
- `openWork` is a local list of `{ key, origin: "human" | "generated", priority }`.
- `decisions` is a local list of earlier rejections `{ key, fingerprint }`.

**Key.** The key is a hash of `repository`, `detector.id`, `class`, `target.path` and `target.symbol`. For a sample it equals `sampleId`. For a failure candidate, the detector is `failures`. The target symbol is the failure class, or `<class>:<sub-cause>` when the candidate has a qualifying sub-cause. A whole-class proposal keeps the key that it had before sub-causes. The key holds no revision, no time and no line number. When several records have the same key, the first record in the fixed order is the candidate. Each other record is excluded as `duplicate`, and its evidence IDs join the candidate.

**Fingerprint.** The fingerprint is a hash of the sorted, unique evidence IDs of the candidate, taken as the four lists `issues`, `prs`, `runs` and `other`. The counters `attempt-<n>` and `findings-<n>` are not evidence and are removed. Evidence IDs that hash the revision are removed: `sha:` (failures), `check:` (doc-links) and `chk-` (ESLint suppressions). A new revision alone does not change the fingerprint. The hash is over one flat list, so a fingerprint of a sample is the same as in version 1. Version 2 removes the counters, so one earlier rejection of a failure-class proposal whose evidence had counters can come back once. A repair hashes only the evidence of its own sub-cause issues. A rejection suppresses a candidate when the key and the fingerprint are the same. Changed evidence makes the candidate eligible again.

**Qualification.** A failure candidate qualifies only when `recurring` is `true`. A repository sample qualifies on its own, because it is a reproducible check with a clean control. A candidate that fails a check gets the first reason in this list:

1. `incomplete-scan`: the source has `complete` other than `true`, or a `status` other than `ok`. The source gives no proposal. Its `unknown` counts appear in `coverage.sources` and never become candidates.
2. `duplicate`: the key is already a candidate.
3. `unknown-evidence`: the failure has `cause: "unknown"`, or the candidate has no evidence ID.
4. `no-template`: the class is not in `TEMPLATES`.
5. `not-recurring`: a failure candidate with `recurring: false`.
6. `open-work`: `openWork` has the key.
7. `rejected-unchanged`: `decisions` has the key with the same fingerprint.
8. `capacity`: the candidate qualifies, but no free slot is left.

**Template table.** `TEMPLATES` gives `hypothesis`, `acceptance`, `risk` and `rollback` as fixed ID strings for each class. It holds no free text and no repository text. The classes are `missing-local-target`, `active-violation`, `obsolete-suppression`, `complex-uncovered-branch` and the failure classes that have an attributed cause: `regression`, `rework`, `verify-fail`, `review-findings`, `human-intervention`, `unrecovered-failure`, `repeated-failure`, `stall-delay`, `open-decision-wait`, `ci-unresolved`, `ci-repeated` and `ci-rerun`. A failure class row holds diagnosis IDs (`hyp-diagnose-<class>`, `ac-diagnose-<class>`). `SUB_TEMPLATES` has one repair row for each sub-cause, keyed `<class>:<sub-cause>`.

**Repair or diagnosis.** A repository sample is a `repair`. Each qualifying sub-cause of a failure candidate is its own `repair` candidate, largest first. Its `target.symbol` is `<class>:<sub-cause>`, and its `issues` are the issues of that sub-cause. Open work on the whole-class key also excludes its repairs as `open-work`. A failure candidate with no qualifying sub-cause is a `diagnosis`: the task is to find what the issues share, not to change code. Its `target.symbol` is the class.

**Plain text.** `TEMPLATE_TEXT` maps each template ID to one fixed English sentence. The summary reads this table. `report.json` keeps the IDs only.

**Budget.** `slots` is 2 by default. Open `P3` work takes slots first: human work, then generated work. Work with another priority takes no slot. The free slots go to the eligible candidates in a fixed order: failure candidates in ranking order, then samples by class and key. The other eligible candidates are excluded as `capacity`. With full capacity, no proposal is selected. `budget` is `{ slots, human, generated, free, selected }`.

**Output.** `{ v, kind, repository, budget, proposals, exclusions, counts, coverage }`.

- A proposal is `{ key, detector, class, kind, target, revision, affected, issues, evidence, fingerprint, hypothesis, acceptance, risk, rollback }`. `kind` is `repair` or `diagnosis`. `affected` is the length of `issues`. `evidence` is `{ issues, prs, runs, other }`, and no list holds an `attempt-` or `findings-` counter.
- An exclusion is `{ key, reason, class, detector }`. Each reason is in `EXCLUSION_REASONS`.
- `counts` is `{ candidates, selected, excluded, byReason, invalid }`. It reconciles: `candidates` equals `selected` plus `excluded`, and `excluded` equals the sum of `byReason`.
- The output holds only IDs, numbers, SHAs, safe relative paths from validated samples and UTC timestamps. Every list has a fixed sort, so the same input gives byte-identical output.

**Collector.** `proposalsCollector(options)` takes the same input as `selectProposals` and returns a collector for [Run budget](#run-budget). It calls `ctx.take()` once for each input record (failure candidate, sample, open-work entry and decision) and honors `ctx.signal`. A `maxRecords` limit marks the collector `partial`, so the harness keeps the previous `report.json`. [Offline report](#offline-report) connects the collectors into one run. It declares `dependsOn` for `failures`, `doc-links`, `eslint-suppressions` and `coverage-gaps`, and builds `failures` and `sources` from `ctx.results`. A source is complete when its result says so: `doc-links` reads `complete`, `eslint-suppressions` needs a revision and no failed check, and `coverage-gaps` is always complete (its `unknown` counts stay in the coverage).

## Permission measures

[`scripts/eva/permissions.mjs`](../../scripts/eva/permissions.mjs) measures the broker permission decisions of one window from the snapshot fields `permissionEvents`, `runs` and `decisions`. It exports `measurePermissions(snapshot, { take })`, `permissionsCollector({ snapshot })`, `DETECTOR_ID` (`"permissions"`), `DETECTOR_VERSION`, `DIMENSIONS`, `BLIND_SPOT` and `TOP_N` (10). The module is pure and offline. It reads no file, makes no network call and imports no engine code. It reads only the projected snapshot ([Permission events](#delivery-snapshot)), so it never sees `subject` or other raw command text.

**Output.** `{ detector, window, input, blindSpot, dimensions, counts, measures }`. `counts` is `{ events, windowRuns, admittedIssues }`. `measures` holds seven measures. Each measure has `numerator`, `denominator`, `rate` or `rates`, `coverage` and `exclusions`.

| Measure | What it counts |
|---|---|
| `volume` | Broker decisions per run of the window (`perRun`). For all records only, also decisions per admitted issue (`perAdmittedIssue`). |
| `outcomes` | The share of decisions that the broker approved, denied or left pending (asked). |
| `asks` | Who settled each ask (`maintainer`, `supervisor`, `grant`, `broker`, `paseo`, `dismissed`, `other`, `open`), the wait median and p90 (`waitMs`), and the share of run time spent waiting (`waitingShare`). |
| `denials` | Denials by rule class: `invariant`, `rule`, `manifest`, `policy`, `needs` and `other`. |
| `compliance` | The share of denials that the same run repeats later with the same shape (`rate`), and `compliance` as 1 minus that share. |
| `grants` | Answers that added a grant, and the rule-gap cards of the window with their outcomes. |
| `topShapes` | The ten most asked rule keys and the ten most denied shapes. |

**Dimensions.** Each measure also has `by.<dimension>.<value>` with the same shape. `dimensions` lists the dimensions: `provider`, `role` and `providerRole` (`<provider>/<role>`). An event gets its provider and role from the event, else from its run record, else from its ask. An event with no run is the supervisor's. A value that is not known is `unknown`.

**Denominator.** The volume denominator is the runs admitted in the window. Each run record has a role and a provider, so every split uses the same kind of denominator. The per-admitted-issue figure gives a cross-check against [Intervention and recovery](#intervention-and-recovery). A per-call denominator is not possible: see the blind spot.

**Null, not 0.** A denominator of nothing is `null`, and its rate is `null`. The report never shows such a rate as 0.

**Blind spot.** A call that the compiled rules of a provider allow never reaches the broker. The event log does not record it, and these measures do not count it. `blindSpot` holds this sentence, and the report shows it.

## Replay cases

[`scripts/eva/experiments/cases.mjs`](../../scripts/eva/experiments/cases.mjs) defines the replay case format and the deterministic freeze of Phase 1 output into cases. The module is pure. It reads no file, makes no network call, reads no clock and no `process` state, and imports no engine code. It stores nothing. Only the [Replay case store](#replay-case-store) loads it, and only after the replay grant. No engine tick, no Stats read and no other command loads the module.

**Format.** `{ v, kind, id, repository, base, environment, input, expected, pair, group, split, source, class? }`.

- `v` is a string `"<major>.<minor>"`. The current version is `"1.1"`. `kind` is `"eva.case"`.
- `class` is optional (minor version 1.1). It is an ID: the class of the sample, or of the failure candidate. `freezeCases` writes it. A record of version 1.0 has no `class`, and stays valid. `class` is not part of `id`, so the ids of stored cases do not change. A reader of version 1.0 keeps `class` as a later-minor field. A stored case keeps no `class` until it expires and a later freeze stores it again. Replay of a `failures` case needs the stored `class` (see [Replay runs](#replay-runs)). A 1.0 failure case has none, so replay does not replay it.
- `repository` is `owner/name`. `base` is the git SHA that the case pins.
- `environment` is `{ node, detector: { id, version }, input: { kind, v } }`. `node` is the Node major version, a positive integer that the caller gives. `detector` and `input` name the detector and the input version that made the case.
- `input` is `{ kind, ref, path? }`. `ref` is an ID: the sample `id` of a delivery sample, or the ID of a failure candidate. `path` is the canonical safe path of the sample target.
- `expected` is `detect` or `clean`. A `detect` case expects the finding at `base`. A `clean` case expects no finding at `base`.
- `pair` is the `id` of the other case of the pair. `group` is a group key. `split` is `train` or `holdout`. `source` is an ID.

**Identity.** `id` is a hash of `repository`, `base`, `input.ref` and `expected`. It contains no time. `validateCase` rejects a record whose `id` does not match. The same input at the same revision with the same outcome always has the same `id`.

**Rejection.** Every string must match the pattern of its field. The format has no field for free text. `validateCase` passes each string to the privacy guard of the repository. It rejects a token, a home path, a local host name and a local network address. A missing field, an unknown field in the current minor version or an older one, a `pair` that equals `id` and a bad `id` are rejected. Each error reads `<field>: <code>`.

**Compatibility.**

- A reader rejects an unknown major version.
- A later minor version may add a top-level field. The value is a boolean, a number, `null` or an ID string. A reader keeps the field in a round trip.
- A record of the current minor version or an older one has no unknown field. Nested objects have no unknown field in any minor version.

`serializeCase` writes canonical JSON with sorted keys. `parseCase` and `serializeCase` give a stable round trip.

**Pairing.** Each failure case has one clean control that points back to it. `freezeCases` derives a control only from positive evidence.

- A delivery sample is a `detect` candidate at its `observation.revision`. Its control is the earliest later revision where the same detector of the same source saw another finding on the same `target.path` and did not see this finding. Another path, another detector or another source at that revision shows nothing about this finding, so it gives no control.
- A failure candidate from [Failure ranking](#failure-ranking) is a `detect` candidate at its smallest `sha:` evidence ID (by text order). Its `input.ref` is a hash of its class and that SHA. It holds no issue number, so a later window that adds an issue to the candidate keeps the same `ref`. Its control is an `eva.revert` record of [Delivery quality](#delivery-quality) for its PR, when the record names a different `sha:` revision. A candidate with more than one `pr-<n>` evidence ID has no control, because the evidence does not say which PR a SHA belongs to.
- One control belongs to one failure case. When two observations of one finding share a control, the later observation keeps it. The other one is a duplicate.

**Exclusions.** An input that gives no case is not dropped. `exclusions` lists it with one reason from `EXCLUSION_REASONS`. The `ref` of an exclusion is a hash of the input.

| Reason | Meaning |
|---|---|
| `duplicate` | Another input has the same case, or holds the same control. |
| `invalid` | The sample or the candidate does not pass validation. |
| `no-control` | No clean control is proven. |
| `no-revision` | A failure candidate has no `sha:` evidence. |
| `not-replayable` | [Replay runs](#replay-runs) cannot run the item: its detector, input kind or class is not in `scripts/eva/experiments/sources.mjs`. |
| `other-repository` | The sample belongs to another repository. |
| `private-content` | The sample holds private content. |

The freeze applies the replay source list to each item after validation and before it claims a control. Replay reads the same list with the same detector ID, input kind and class. An item with the reason `not-replayable` claims no control, so it causes no `duplicate`. The `failures` entry of the list has no class that replay can run. So each failure candidate that has a `sha:` base is `not-replayable` until a class enters the list.

`counts` is `{ candidates, cases, controls, excluded, byReason, bySplit }`. `cases` counts failure cases and `controls` counts controls. `candidates` equals `cases + excluded`. `excluded` equals the sum of `byReason`. `bySplit` counts every case record, controls included.

**Groups and split.** Related failure cases share one group. Two failure cases are related when they share a sample `id`, a `(detector, class, target.path)` key or an issue or PR evidence ID (`issue-<n>`, `pr-<n>`). The groups are the connected components of these links. The group key is a hash of the smallest case `id` in the group. A control takes the group of its failure.

`splitOf(group, { holdoutPercent })` gives `holdout` when a hash of the group key, modulo 100, is below `holdoutPercent` (default 20). Otherwise it gives `train`. So all cases of one group are in one split, and a control is in the split of its failure.

**Scope of a group.** A group key and a split are valid only inside one freeze. A later freeze can add a link or a smaller case `id`, and then the same case gets another group key and possibly another split. A store that keeps cases of several freezes for one repository must keep the first split of each stored `(repository, base, input.ref, expected)`, or freeze the whole store again at once. Otherwise one failure can be in both splits and the holdout leaks.

**Determinism.** `freezeCases({ repository, environment, samples, failures, evidence, holdoutPercent })` returns `{ v, kind: "eva.cases", repository, cases, exclusions, counts }`. The caller gives the environment, so the freeze reads no process state. `cases` sort by group, then `id`. `exclusions` sort by reason, then `ref`. Two freezes of the same input give byte-identical serialized output, also when the input lists are in another order.

## Replay case store

[`scripts/eva/cases.mjs`](../../scripts/eva/cases.mjs) is the command `npm run eva:cases`. [`scripts/eva/experiments/case-store.mjs`](../../scripts/eva/experiments/case-store.mjs) is the store. They freeze Phase 1 output with `freezeCases` and keep the cases of one repository. The `replay` capability of [Eva experiment permissions](config.md#eva-experiment-permissions) must be granted for that repository. The command does not run replays or isolated checks. The [Replay command](#replay-command) does that.

**What the store holds.** The store holds only cases that replay can run. A detector needs samples from two or more revisions before it gives cases, because a control is a later revision. A detector that replay cannot run gives no case: the freeze counts it as `not-replayable` ([Replay cases](#replay-cases)). A case that an older run stored for such a detector stays in the store until it expires. Replay reports it `unreplayable` with the reason `detector-not-replayable`.

**Command.** `npm run eva:cases -- --repo <owner/repo> [flags]`.

| Flag | Meaning |
|---|---|
| `--repo` | Required. The command takes no repository name from git, so it does no I/O before the gate. |
| `--report` | The Phase 1 `report.json`. Default `.apm/eva/report.json`. The command reads the result of the `failures` collector. |
| `--history` | The history folder. Default `.apm/eva/history`. The command reads `samples/*.jsonl` with a plain read. It makes no folder and takes no writer lock. |
| `--evidence` | An optional regression evidence file for `parseRegressionEvidence`. |
| `--max-cases`, `--max-bytes`, `--max-age-days` | Lower limits. A value must be a positive integer that is not above its default. |
| `--prune-only` | Remove expired cases and leftover scratch files. Read no input and freeze nothing. |

**Gate first.** The first step is `experimentGrant({ slug, capability: "replay" })`. The file imports only Node built-ins and the gate. After a yes, it loads the store and the freeze module with `import()`. With no grant, the command writes the reason to stderr and exits 1. It reads no input, loads no experiment module and makes no file. A grant for another repository or another capability gives the same result.

**Layout.** The store is one file, `cases.json`, in `experimentDir(slug, "replay")`. It holds `{ v, kind: "eva.case-store", repository, cases: [{ storedAt, case }] }`. Each `case` is a validated [replay case](#replay-cases). The store never writes under `.apm/eva/history/`, the report store or the folder of another repository. A store file that names another repository (two slugs can share one folder key) or that fails validation is refused and left as it is.

**Limits.** `DEFAULT_CASE_LIMITS` is `maxCases` 5000, `maxBytes` 8 MiB (the size of `cases.json`) and `maxAgeDays` 90. If the merged store is above `maxCases` or `maxBytes`, the command refuses, exits 1 and writes nothing. The expiry of that run is not written either.

**Merge.** The store adds a pair whole or not at all. If either case of a new pair has the `id` of a stored case, the store drops both new cases, and the stored cases keep their first `group` and `split` (see [Scope of a group](#replay-cases)). This also holds when a later freeze gives a stored detect case another control. A new pair takes `storedAt` of the run. Before any write, each new case must pass `parseCase`, belong to the repository and have its `pair` in the same freeze, and the partner must point back. Otherwise the run throws and writes nothing.

**Expiry.** A case expires when `storedAt` is more than `maxAgeDays` old. The case and its `pair` expire together. After that pass, the store also drops each case whose `pair` is not stored, so no control stays alone. Each store run and each prune applies it.

**Cleanup.** `--prune-only` removes expired cases and the scratch files `.cases.json.<8 hex digits>.tmp` of an interrupted write. It touches no other name, no symlink and no folder, and nothing outside the store folder.

**Cancellation and revocation.** The store checks the grant again before each write and each prune, and the write checks it and the abort signal again just before the rename. SIGINT aborts the run. An abort or a revoked grant before the rename leaves the old `cases.json` as it was and no temp file.

**Recovery.**

- A refusal for a full store: run `--prune-only`, or set a lower `--max-age-days`, or move `cases.json` away to start a new store. A flag cannot raise a limit above its default.
- A damaged `cases.json`: the command names the problem. Move the file away and run the command again.
- A leftover scratch file after a crash: run `--prune-only`.
- To stop at once: remove `replay` from the grant in `settings.yml`. The next call is refused. Stored files stay until you delete the folder.

## Replay runs

[`scripts/eva/experiments/replay.mjs`](../../scripts/eva/experiments/replay.mjs) replays stored [replay cases](#replay-cases) in disposable local clones. [`scripts/eva/experiments/replay-worker.mjs`](../../scripts/eva/experiments/replay-worker.mjs) runs the detector in a child process. The [Replay command](#replay-command) is the only caller. No engine tick, no Stats read and no other command imports it. The `replay` capability of [Eva experiment permissions](config.md#eva-experiment-permissions) must be granted for the repository.

**Contract.** `runReplay({ env, slug, cases, sourceRoot, attempts, spawn, clock, meter, beforeCase, signal, io, commands })` returns `{ result, written }`. The caller gives the process spawn, the clock, the resource meter and the abort signal. `commands` is optional. It is `{ setup, checks, test }`: `setup` and `test` are strings, and `checks` is a list of strings. Only a non-empty string counts. It gives the commands for a `failures` case (see Command adapter). `attempts` is an integer from 1 to 10. The default is 2. `cases` are the `case` records of the store. A case that fails validation, or that belongs to another repository, is refused before any clone. The limits, the yield to engine work and the command are in the [Replay command](#replay-command). The library only offers the hooks below.

**Gate.** The first step is `experimentDir({ slug, capability: "replay" })`. With no grant, the library throws the reason, makes no clone and writes no file. It asks the gate and the signal again before each attempt, before each step of an attempt and just before the rename of the result.

**Clone and hooks.** Each attempt uses a new scratch folder `<experimentDir>/clones/<run>-<n>`. The library runs these steps through `spawn`:

1. `git -c core.hooksPath=<empty folder> clone --no-hardlinks --no-checkout -- <sourceRoot> <scratch>/repo`.
2. `git -c core.hooksPath=<empty folder> checkout --detach <base>` in the clone.
3. The worker, with the clone as `root` and `base` as `revision`.

The source repository gets no worktree, ref, hook, config entry or file. The library removes the scratch folder in a `finally` block, also after an error or an abort. A clone that fails gives `unstable` (`clone-failed`). A `base` that the clone cannot check out gives `unreplayable` (`base-unavailable`).

**Child environment.** The library builds the environment of every child from an allowlist: `PATH`, `LANG`, `TZ`, `HOME` (the scratch folder), `GIT_CONFIG_NOSYSTEM=1` and `GIT_TERMINAL_PROMPT=0`. It never copies `process.env`. A credential key, such as `GH_TOKEN`, `GITHUB_TOKEN`, a `*_TOKEN`, `*_SECRET` or `*_KEY` variable or an SSH agent variable, never reaches a child.

**Detector adapters.** The worker runs `scanLinks` for `doc-links`, `scanSuppressions` for `eslint-suppressions` and `detectCoverageGaps` for `coverage-gaps` (see the coverage adapter). It prints one JSON line: `{ ok, ids, classes, failed, error? }`. `ids` are the sample ids found and `classes` maps each id to its class. A sample id holds no time, so `input.ref` matches across revisions. The worker runs as a child process because ESLint loads the config at `base`, and that config is repository code. The clone has no `node_modules`.

**Coverage adapter.** A `coverage-gaps` case needs the optional key `commands.coverage` (`{ command, lcov }`, no default). The `lcov` value is a path relative to the checkout, with no absolute path and no `..` segment. Without a usable key, the case is `unreplayable` (`command-missing`), with no clone. After the clone and the checkout, the library runs `setup` (if set), then the coverage `command`. Each runs as `sh -c <command>` in the clone, with the same spawn, meter watch, child environment, abort, grant check, process-group kill and kernel limits as the [command adapter](#replay-runs) children. A `setup` that exits non-zero gives `unreplayable` (`setup-failed`). A non-zero exit of the coverage command is no finding, because failing tests can still write the LCOV file. A signal exit (134, 137, 152 or 153) is a spent limit (`budget`) and stops the run. The library then resolves the real path of the `lcov` file. If the file is missing, is no regular file or has a real path outside the clone, the attempt is `unreplayable` (`detector-error`). The worker then starts with the extra argument `lcov`. It reads the candidate files of the clone with the default roots of the detector, reads the LCOV file, and runs `detectCoverageGaps` with `coverage.revision` equal to `base`. The worker looks only at the file of the case (`input.path`). If the detector cannot judge that file against the LCOV file (no record for it, lines that do not match the source, or an unreadable source), or if the worker fails, the attempt is `unreplayable` (`detector-error`). Either reason is never `missed`. Each attempt uses a fresh clone, so a coverage run that differs between attempts is `unstable`.

**Command adapter.** A `failures` case of class `ci-unresolved` does not start the worker. After the clone and the checkout, the library runs these commands in the clone, in this order: `setup`, each entry of `checks`, then `test`. Each command runs as `sh -c <command>` through the same spawn, with the same meter watch, child environment, abort, grant check and process-group kill as the other children. The commands come from the config of the source checkout. The [Replay command](#replay-command) gives them to the library. The library never reads a command from the clone.

- `setup` that exits non-zero gives `unreplayable` (`setup-failed`). Such a case shows nothing about the failure.
- A check or the test that exits non-zero is a finding. The library runs no later command in that attempt. The finding has the stored class of the case.
- All commands that exit with 0 give no finding.
- A command that cannot start, or that ends by a signal with no spent limit, gives `unstable` (`command-error`).
- A child that the meter stops gives `unreplayable` (`budget`), never `missed`.
- The kernel limits reach nested processes, but the meter sees only the leader. A command that exits with 134 or 137 gives `unreplayable` (`budget`, limit `memory`). Exit 152 gives limit `cpuTime`. Exit 153 gives limit `disk`. These are the codes of a shell whose child a signal ended. A tool that hides the signal, such as a wrapper that exits 1 when its child is killed, cannot be detected. Its exit is a finding.

Each command gets `TMPDIR`, `TMP` and `TEMP` set to `<scratch>/tmp`, so temporary files stay in the scratch folder. The disk watch counts them and the cleanup removes them.

A case with no plain check and no test command is `unreplayable` (`command-missing`). This check runs before any clone. Such a case starts no clone, does not call `beforeCase` and spends no budget. `setup` alone does not count as a command.

**Outcomes.**

| Case | Found | Not found |
|---|---|---|
| `detect` | `detected` | `missed` |
| `clean` | `falseAlarm` | `cleanPass` |

| Outcome | Reason |
|---|---|
| `unreplayable` | `detector-not-replayable` (a detector that is not in the replay source list of this section), `input-not-replayable` (an input kind or class that the source list does not give for the detector), `config-unloadable` (ESLint cannot load the config at `base`), `base-unavailable`, `command-missing` (a `failures` case has no plain check and no test command), `setup-failed` (the setup command exits non-zero), `budget`, `yielded` |
| `unstable` | `detector-error`, `worker-exit`, `clone-failed`, `scan-failed`, `command-error` (a command cannot start), `attempts-differ` |

A reader of `replay.json` accepts a reason that it does not know.

A case that the detector could not check is never `missed`. If the worker reports `rule-unavailable` and does not find the finding, the case is `unreplayable` (`config-unloadable`). An `unreplayable` case stops its attempts.

**Attempts and quarantine.** Each case runs `attempts` times, each in a new clone. Equal answers give the outcome of the table. Answers that differ, a detector error or a non-zero worker exit give `unstable`. `quarantine` lists the ids of the `unstable` cases.

**Replay source list.** [`scripts/eva/experiments/sources.mjs`](../../scripts/eva/experiments/sources.mjs) is the one list of replayable sources. It is pure. Each entry is `{ detector, input, classes? }`. The entries are `doc-links`, `eslint-suppressions` and `coverage-gaps` (input kind `eva.sample`), and `failures` (input kind `eva.failure`, `classes: ["ci-unresolved"]`). `REPLAYABLE_DETECTORS` is the list of detectors that replay something. Replay and [Issue intake](#issue-intake) both read it, so the two cannot differ. `replayable({ detector, input, class })` returns `null`, `detector-not-replayable` or `input-not-replayable`. An entry with `classes` replays only those classes. A missing `input` or `class` skips that check. Replay passes the stored class of a case, or `unknown` when the case stores none. So a 1.0 case of a source with `classes` is `input-not-replayable`.

**Class.** The class of a `failures` case is its stored class, on every row. For the other detectors, the class of a case is the class of the finding `input.ref` that an attempt found in this run. If no attempt found it, the class is `unknown`. A case with the reason `detector-not-replayable` or `input-not-replayable` has no attempt. It takes the `class` that it stores, or `unknown` when it stores none.

**Result.** `replay.json` in `experimentDir({ slug, capability: "replay" })` holds `{ v: 1, kind: "eva.replay", repository, at, attempts, stopped, cases, quarantine, counts }`. `at` comes from the clock. `stopped` is `null`, `"budget"` or `"yielded"`. `limit` is the name of the spent limit when `stopped` is `"budget"` and the meter named one. Otherwise it is `null`. Each entry of `cases` is `{ id, pair, split, detector, class, outcome, reason? }`, sorted by `id`. `counts` is `{ byDetector, byClass, bySplit, notReplayableByClass }`. Each bucket is `{ detected, missed, cleanPass, falseAlarm, unstable, unreplayable, detectionRate, falseAlarmRate }`. `notReplayableByClass` is `{ "detector-not-replayable": { <class>: n }, "input-not-replayable": { <class>: n } }`. It counts the cases with that reason by their class. A reader must accept a `replay.json` without this field.

- `detectionRate` is `detected / (detected + missed)`. `falseAlarmRate` is `falseAlarm / (falseAlarm + cleanPass)`.
- A rate with a denominator of 0 is `null`.
- `unstable` and `unreplayable` cases are counted, and are in no rate.
- `bySplit` uses the stored `split` of each case. The `train` and `holdout` counts are never merged.

The library writes the file with an atomic write. The gate and the signal are checked again just before the rename.

**Meter.** The library calls `meter.allow()` before each attempt. The answer is `true`, `false` or the name of a spent limit. Any other answer than `true` stops the run with `stopped: "budget"`. `limit` is the name, or `null` for `false`. The case in progress and each later case that needs a clone are `unreplayable` (`budget`). The library writes this partial result.

**Watch hook.** All hooks are optional. If `meter.watch(child, { scratch, report })` exists, the library calls it after it starts each child. `scratch` is the scratch folder of the attempt. The meter returns a handle with `stop(exit)`. The library calls `stop({ code, signal })` once, when the child has closed. `stop` returns the name of a spent limit, or `null`. The meter can also call `report(limit)` at any time. Then the library stops only that child, as it does on an abort (SIGTERM, SIGKILL after the grace period, on the process group of the child). It removes the scratch folder. The case is `unreplayable` (`budget`) and the run stops with `stopped: "budget"` and that `limit`. The library writes the partial result. An abort outranks a spent limit.

**Yield hook.** If `beforeCase()` exists, the library calls it before each case that needs a clone. A case that is not replayable does not call it. The answer is `true` or `"yielded"`. On `"yielded"` the run stops with `stopped: "yielded"`. This case and each later case are `unreplayable` (`yielded`). The library writes this partial result.

**Abort.** The library tracks each child that it starts. On POSIX each child leads its own process group. On an abort the library sends SIGTERM to the group of each child of the run, and only to those groups. It sends SIGKILL after the grace period (`killGraceMs`, default 2000 ms). It waits until the child has closed, then ends the group once more, so a grandchild that traps SIGTERM does not write in the clone. It gives up on a child that survives SIGKILL for one more grace period. Then it removes the scratch folder of the case, writes no `replay.json` and throws the abort reason. If the removal fails after an abort, the abort reason stays the error.

## Replay command

[`scripts/eva/replay.mjs`](../../scripts/eva/replay.mjs) is the command `npm run eva:replay`. [`scripts/eva/experiments/replay-limits.mjs`](../../scripts/eva/experiments/replay-limits.mjs) holds the limits, the meter, the day ledger, the probe, the run lock and the prune. The command replays the cases of the [Replay case store](#replay-case-store) with the library of [Replay runs](#replay-runs). The `replay` capability of [Eva experiment permissions](config.md#eva-experiment-permissions) must be granted for that repository. The command never runs in the engine tick and uses no delivery slot. It calls no publisher, no `gh` and no model.

**Command.** `npm run eva:replay -- --repo <owner/repo> [flags]`.

| Flag | Meaning |
|---|---|
| `--repo` | Required. The command takes no repository name from git, so it does no I/O before the gate. |
| `--source` | The repository to clone. Default: the current folder. The command reads it only after the gate. |
| `--max-wall-ms`, `--max-cpu-seconds`, `--max-memory-mib`, `--max-disk-bytes`, `--concurrency`, `--max-runs`, `--max-runs-per-day`, `--yield-wait-ms` | Lower limits. A value must be a positive integer that is not above its default. |
| `--prune-only` | Remove leftovers. Read no case and start no process. |

**Gate first.** The first step is `experimentGrant({ slug, capability: "replay" })`. The file imports only Node built-ins and the gate. After a yes, it loads the case store, the library and the limits module with `import()`. With no grant, the command writes the reason to stderr and exits 1. It reads no case, loads no experiment module, starts no process and makes no file, also for `--prune-only`. A grant for another repository or another capability gives the same result. After the gate, the command refuses Windows, because the CPU and memory limits use POSIX `ulimit`.

**Commands of a failures case.** After the gate, the command loads `workflow/lib/config.mjs` and `shared/config-schema.mjs` with `import()`. It reads `loadConfig(<source>)` of the source checkout, never a file of the clone. It gives `runReplay` the `commands.setup` value, the `commands.test` value and the `command` of each `checks` entry that has no `paths`. An entry with `paths` does not run. It also gives `runReplay` the `commands.coverage` value, if the config sets it. If the config cannot load, the command gives no command. Then each `failures` case and each `coverage-gaps` case is `unreplayable` (`command-missing`).

**Limits.** Each limit is finite. A flag can lower a limit and never raise it.

| Limit | Default | Spent when |
|---|---|---|
| `wallMs` | 120000 | one child runs longer than this (`wallTime`) |
| `cpuSeconds` | 60 | one child uses more CPU time (`cpuTime`) |
| `memoryMiB` | 1024 | one child uses more memory (`memory`) |
| `diskBytes` | 512 MiB | the scratch folder of a case is larger than this, or `clones/` is larger before an attempt (`disk`) |
| `concurrency` | 1 | not spendable. The library is sequential, so 1 is the only value. |
| `maxRunsPerInvocation` | 200 | the invocation has started this many case runs (`runs`) |
| `maxRunsPerDay` | 1000 | the UTC day has this many case runs in the ledger (`runsPerDay`) |
| `yieldWaitMs` | 600000 | see Yield |

One case run is one attempt: one clone and one worker. The run stops at the first spent limit. `replay.json` has `stopped: "budget"` and `limit: <name>`. The library stops only the child that spent a limit and removes its scratch folder.

**Enforcement.** The command starts each POSIX child as `sh -c 'ulimit -S -t <cpu>; ulimit -S -v <kb> 2>/dev/null; exec "$@"'`. The shell replaces itself with the child. The node worker gets `--max-old-space-size=<memoryMiB>` and no `ulimit -v`, because its address space also holds thread stacks, malloc arenas and the code range. Other children, such as `git`, get `ulimit -v`. A repository command of a `failures` case gets `ulimit -t` only: it starts node and other tools in nested processes, so no address-space limit and no heap flag apply to it. The kernel and V8 enforce CPU and memory. SIGXCPU gives `cpuTime`. A V8 heap abort (SIGABRT) gives `memory`. `ulimit -v` is not enforced on macOS, so the memory limit is best effort there. The wall time is a timer for each child. The disk limit is a size walk with `lstat` before each child and every second while it runs.

**Day ledger.** `quota.json` in `experimentDir(slug, "replay")` holds `{ v: 1, kind: "eva.replay-quota", repository, day, runs }`. `day` is the UTC date from the clock. The meter counts an attempt and writes the ledger with an atomic write just before it starts, so a crash during the attempt still counts it. The gate and the signal are checked again before the rename. A new UTC day starts at 0. A ledger that is damaged, or that names another repository, refuses the run before any case. The file stays as it is.

**Yield.** Before each case that needs a clone, a read-only probe reads `<state directory>/runs/active.json` (`{run: day}`) and the records `runs/<day>/*.json`. Live work is an indexed record whose `state` is `queued`, `starting` or `running`. The probe imports no engine code, takes no lock and writes nothing. A missing file or a partial JSON file counts as no answer: the next probe reads it again. While live work exists, the command starts no case and probes every 5 seconds. After `yieldWaitMs` it stops with `stopped: "yielded"`. The command writes no run record, queue entry, decision, event or notification.

**Run lock.** `replay.lock` in the replay folder holds the pid. The command writes the pid to a scratch file and makes the lock as a hard link to it, so the lock never exists without its pid. The command removes the lock at the end, also after an error. A lock of a pid that is gone, or a lock with no valid pid, is taken over. If the holder removes the lock during the read, the command makes it again. A live lock refuses a second run and `--prune-only` with exit 1.

**Exit codes.** 0 when the command writes a result, complete or partial. The output names `stopped` and `limit`. 0 also for an empty store (the command writes no file) and for a prune. 1 for a refusal, an abort, a revoked grant or an error.

**Cleanup.** `--prune-only` removes the folders `clones/<8 hex digits>-<n>`, the scratch files `.replay.json.<8 hex digits>.tmp`, `.quota.json.<8 hex digits>.tmp` and `.replay.lock.<8 hex digits>.tmp`, and a stale `replay.lock`. It touches no other name, no symlink and nothing outside the replay folder. It checks the grant again before each removal.

**Cancellation and revocation.** The first SIGINT, SIGTERM or SIGHUP aborts the run. A second signal sends SIGKILL to the process group of each child that the command tracks, and the command exits with 130. The command also checks the grant every second, so a revoked grant stops the run while a child runs. The library then signals only the process groups of the children of the run, removes the scratch folder, keeps the old `replay.json` and throws. The command releases the lock and exits 1.

**Recovery.**

- A damaged or foreign `quota.json`: move the file away and run the command again.
- A leftover clone, scratch file or stale lock after a crash: run `--prune-only`.
- `stopped: "budget"`: read `limit`. Lower the work, wait for the next UTC day (`runsPerDay`), or run again (`runs`). A flag cannot raise a limit above its default.
- `stopped: "yielded"`: run the command again when the engine is idle.
- To stop at once: remove `replay` from the grant in `settings.yml`. Stored files stay until you delete the folder.

## Issue intake

[`scripts/eva/experiments/intake.mjs`](../../scripts/eva/experiments/intake.mjs) decides which proposals of [Repair proposals](#repair-proposals) can go to issue intake. `checkIntake(input)` is a pure function. It reads no file, no clock and no network. It writes nothing and imports no engine code and no gate. Only the [Intake command](#intake-command) calls it, through the journal. Each proposal is eligible, or has exactly one rejection reason.

**Input.**

| Field | Meaning |
|---|---|
| `repository` | Required. `owner/repo`. |
| `proposals` | Required. A version 2 `eva.proposals` result of the same repository. |
| `replay` | The latest `eva.replay` result of the repository, or `null`. |
| `cases` | The entries of the [Replay case store](#replay-case-store): `[{ storedAt, case }]`. Only `storedAt` is read. |
| `currentRevision` | The current commit SHA. The caller gives it. |
| `now` | The current time in milliseconds. The caller gives it. |
| `maxReplayAgeMs` | Optional. A positive integer that is not above 7 days (the default). Any other value throws. |
| `lineage` | A local list `[{ id, origin, links }]`. `id` is `issue-<n>` or `pr-<n>`. `origin` is `human` or `eva`. `links` lists the parent and dependency ids. |
| `openWork`, `decisions` | The same shapes as in [Repair proposals](#repair-proposals). |
| `slots` | Optional. The caller can only lower the default of 2. A higher value throws. |

A missing list, or a list that is not a list, throws before any decision.

**Reasons.** The checks run in this order. The first check that fails gives the only reason.

| Reason | The proposal is rejected when |
|---|---|
| `invalid` | The record fails validation. |
| `not-replayed` | The [replay source list](#replay-runs) has no replay for the detector and class. Today the only replayed failure class is `ci-unresolved`. Every other failure class and every diagnosis is not replayed. A `coverage-gaps` proposal is replayed, and passes this check after replay passes for its class. |
| `replay-missing` | `replay` is `null`, has another kind, version or repository, is damaged, or has an `at` later than `now`. |
| `replay-stopped` | `replay.stopped` is not `null`. |
| `replay-outdated` | `replay.at` is older than the newest `storedAt` in `cases`. |
| `replay-expired` | `now - replay.at` is more than the maximum age. |
| `replay-failed` | The holdout rows of the same detector and class have no `detected` row, or have a `missed`, `falseAlarm` or `unstable` row. |
| `stale` | `proposal.revision` is not `null` and is not `currentRevision`. A failure proposal has `revision: null`, so it has no stale check. |
| `unknown-origin` | An `issue-` or `pr-` evidence id, or an id reached through links, has no lineage entry or no known origin. Two entries for one id give Eva's origin if either says `eva`, and an unknown origin if either is unknown. A walk of more than 1000 ids also gives this reason. |
| `eva-derived` | An evidence id, or an id reached through links, has origin `eva`. The walk is transitive and safe against cycles. |
| `open-work` | `openWork` holds the key. |
| `rejected-unchanged` | `decisions` holds the key with the same fingerprint. |
| `capacity` | No slot is free (see Capacity). |

**Replay pass rule.** Only rows with `split: "holdout"` count. A row whose class is `unknown` takes the class of its `pair`. A failing row whose class stays `unknown` rejects every class of its detector. Rows that are `unreplayable` or `cleanPass` neither pass nor fail a class.

**Capacity.** Open human P3 work takes slots first. Open generated P3 work takes the next slots. The proposals that pass all other checks take the free slots in the order of `proposals.proposals`. Each other proposal is rejected as `capacity`. Open plus selected generated P3 issues never exceed 2 for each repository.

**Output.** `{ v: 1, kind: "eva.intake-eligibility", repository, replay, budget, eligible, rejections, counts }`.

- `replay` is `{ at }`, or `null` when `replay-missing`.
- `budget` is `{ slots, human, generated, free, selected }`.
- `eligible` holds the proposal records, in the order of the input.
- `rejections` holds `{ key, reason, class, detector }`. The list is sorted by reason, then class, then key.
- `counts` is `{ proposals, eligible, rejected, byReason, notReplayedByClass }`. `proposals` equals `eligible` plus `rejected`. `rejected` equals the sum of `byReason`. `byReason` has a key for each reason. `notReplayedByClass` maps each class to the number of its `not-replayed` rejections.

The order of `cases`, `lineage`, `openWork`, `decisions` and the rows of `replay` does not change the output. The order of `proposals.proposals` decides only who gets a free slot.

The [Intake journal](#intake-journal) publishes an eligible proposal as an issue.

## Intake journal

[`scripts/eva/experiments/intake-journal.mjs`](../../scripts/eva/experiments/intake-journal.mjs) publishes one eligible proposal as an issue. It is safe after a timeout, an error, a lost reply or a restart. The module makes no network call and runs no `gh`. The caller gives the publisher. Only the [Intake command](#intake-command) calls it, with the simulated publisher or with the live publisher. It is an experiment module under the `issueIntake` capability, which is off by default.

**Storage.** All files are in `experimentDir({ slug, capability: "issueIntake" })`. Each exported function that reads or writes a file asks the gate first. With no grant, or with the grant of another repository or capability, it throws before it reads or writes anything. Each write asks the gate and the abort signal again just before the rename. A revocation during a write leaves the old file and no temp file. A file of another repository, or a damaged file, is refused and stays as it is.

| File | Content |
|---|---|
| `journal.json` | `{ v: 1, kind: "eva.intake-journal", repository, entries }`. Each entry is `{ key, fingerprint, state, attempts, intentAt, updatedAt, issue, evidence }`. `state` is `intent` or `published`. `evidence` is `{ issues, prs }` of the proposal. `issue` is `null` for an intent. |
| `paused.json` | `{ v: 1, kind: "eva.intake-pause", repository, at, key, reason }`. It exists only while a pause stands. |
| `simulated.json` | The issues of the simulated publisher: `{ v: 1, kind: "eva.intake-simulated", repository, next, issues: [{ number, key, title, createdAt }] }`. |
| `live-journal.json` | The journal of the live channel. It has the layout of `journal.json`. |
| `live-paused.json` | The pause of the live channel. It has the layout of `paused.json`. |

**Channel.** `publishProposal`, `readJournal` and `readPause` take a `channel` option: `"simulated"` (the default) or `"live"`. The simulated channel uses `journal.json` and `paused.json`. The live channel uses `live-journal.json` and `live-paused.json`. The two channels share no file. Simulated issue numbers never enter the live lineage or the live reconciliation. Any other value throws.

**Publisher interface.** `findByKey(key, { signal, since })` gives `{ issue }` or `null`. `since` is an ISO time hint for a publisher that reads a list: the `intentAt` of the entry less one hour, for clock skew. The simulated publisher ignores it. `create(draft, { signal })` gives `{ issue }`. The publisher rejects on a timeout. The publisher must meet two rules. `findByKey` sees every issue that `create` made, at once, with no search delay. A `create` that rejected never makes an issue later. Without both rules, a retry can make a second issue for one key. `issueDraft(proposal)` gives the draft: `{ key, fingerprint, title, body, priority: "P3", origin: "eva" }`. The body holds an acceptance criterion that asks for a regression test. The exact GitHub markers are not part of this module.

**Steps of `publishProposal`.** `maxAttempts` is an integer from 1 to 3. The default is 2.

1. Ask the gate. If `paused.json` exists, return `paused`. Make no publisher call and no write.
2. If the key has a `published` entry, return it. No publisher call happens.
3. If the key has an `intent` entry from an earlier run, call `findByKey`. If the issue exists, record `published` and return. If the call fails, pause. If the issue does not exist and the attempts of the entry are used up, reset them to 0. Two cases reach this: a maintainer removed `paused.json` after a check on GitHub, or an earlier run stopped on its last attempt (an abort or a crash) and wrote no pause. Each case gets a new set of attempts. This is safe, because step 3 calls `findByKey` before any `create`. The limit of `maxAttempts` holds for each run, not across runs.
4. If `attempts` is not below `maxAttempts`, pause.
5. Ask the gate again. Call `recheck()`. Add the entries of the journal to `openWork`, and the published entries to `lineage`. An `intent` entry counts as open work, because its issue may exist. The entry of the key itself does not count. Run `checkIntake`. If the key is not eligible, return `ineligible` with the reason. A lost grant throws. Each of these stops the run with no `create` call. The `intent` entry stays.
6. Save the `intent` entry with `attempts + 1` with an atomic write. Only then call `create`.
7. On success, record `published` with the issue number.
8. On a timeout, an error or a lost reply, call `findByKey` before any retry. If the issue exists, record `published`. If the call fails, pause. If the issue does not exist, go to step 4.

An abort stops the run and leaves the `intent` entry. The next run starts at step 3.

**Pause.** The run pauses when the result is uncertain: `findByKey` fails, or no attempt is left and the issue is not found. The pause covers every key of the repository, so no other proposal is published until the pause is cleared.

**Lineage and capacity.** `journalLineage(journal)` gives each published issue as `{ id: "issue-<n>", origin: "eva", links }`. `links` are the evidence ids of the proposal. `journalOpenWork(journal)` gives each entry, published or `intent`, as open generated P3 work. An `intent` entry counts because a crash can leave an issue that the journal did not record. The call can leave one key out. A proposal derived from a published issue is rejected as `eva-derived`. The entries count for [capacity](#issue-intake), even when the caller's own lists lag.

**Revocation.** Each call to `findByKey`, and each call to `create`, is preceded by a check of the grant. A revocation during `create` stops the run before the next `findByKey`.

**Simulated publisher.** `createSimulatedPublisher({ env, slug, io })` implements the publisher interface. It keeps its issues in `simulated.json`, so that `findByKey` works after a restart. Each call asks the gate first. It writes atomically and makes no network call.

**Recovery.**

- A `paused.json` file: check on GitHub whether the issue for `key` exists. Remove the file. The next run calls `findByKey` for that key first. If the issue does not exist, the entry gets a new set of attempts. If the result is still uncertain, the run pauses again.
- An `intent` entry with no pause: run again. The run calls `findByKey` before any `create`.
- An `intent` entry of a key that no run publishes again holds one capacity slot. Run that key again, so that step 3 reconciles the entry. Or check on GitHub that no issue exists for the key, and remove its entry from `journal.json`.
- A damaged file: move it away. Check GitHub for issues of the lost keys before you run again.
- To stop at once: remove `issueIntake` from the grant in `settings.yml`. Stored files stay until you delete the folder.

## Intake command

[`scripts/eva/intake.mjs`](../../scripts/eva/intake.mjs) is the command `npm run eva:intake`. [`scripts/eva/experiments/intake-limits.mjs`](../../scripts/eva/experiments/intake-limits.mjs) holds the limits, the day ledger, the run lock and the prune. The command publishes the eligible proposals of [Issue intake](#issue-intake) with the [Intake journal](#intake-journal). By default it uses the simulated publisher. It makes no network call and runs no `gh`. With the flag `--live`, it uses the [live publisher](#live-publisher) and creates real GitHub issues. Live publication is off by default. The command never runs in the engine tick and uses no delivery slot.

**Command.** `npm run eva:intake -- --repo <owner/repo> [flags]`.

| Flag | Meaning |
|---|---|
| `--repo` | Required. The command takes no repository name from git, so it does no I/O before the gate. |
| `--report <file>` | The Phase 1 report. Default: `.apm/eva/report.json`. The command reads the `proposals` collector result. |
| `--open-work`, `--decisions`, `--lineage <file>` | Optional local lists, each a JSON array. The default is an empty list. The formats are those of [Issue intake](#issue-intake). |
| `--revision <sha>` | The current commit. Default: `git rev-parse HEAD`, run after the gate. |
| `--max-issues`, `--max-issues-per-day`, `--min-interval-ms`, `--max-attempts` | Lower limits. A value must be a positive integer that is not above its default. |
| `--live` | Publish with the live publisher. See [Live publisher](#live-publisher). |
| `--prune-only` | Remove leftovers. Read no input and publish nothing. |

`--live` is the only flag that selects a publisher. No config key and no environment variable selects it.

**Gate first.** The first step is `experimentGrant` for the capabilities `issueIntake` and `replay`. The command needs `replay` because it reads `replay.json` and the case store from the replay folder. The file imports only Node built-ins and the gate. After both grants, it loads the journal, the limits module, the case store, the replay library, the eligibility module and `workflow/lib/supervisor-mode.mjs` with `import()`. With no grant, with the grant of another repository, or with only one of the two capabilities, the command writes the reason to stderr and exits 1. It reads no input, loads no module and makes no file, also for `--prune-only`.

**Limits.** Each limit is finite. A flag can lower a limit and never raise it. A value above the default, zero, or a value that is not an integer is refused before the run starts.

| Limit | Flag | Default | Spent when |
|---|---|---|---|
| `maxPerInvocation` | `--max-issues` | 2 | this invocation has reserved this many publications |
| `maxPerDay` | `--max-issues-per-day` | 2 | the UTC day has this many publications in the ledger |
| `minIntervalMs` | `--min-interval-ms` | 60000 | not spendable. The command waits this long after a publication and before the next one. An abort ends the wait. |
| `maxAttempts` | `--max-attempts` | 2 | passed to `publishProposal`. The flag can only lower the default. |

When a limit is spent, the run stops and exits 0. The output names the limit in `stopped:`.

**Day ledger.** `quota.json` in the `issueIntake` folder holds `{ v: 1, kind: "eva.intake-quota", repository, day, published }`. `day` is the UTC date from the clock. The command takes one slot for each `publishProposal` call that reaches `create`. It writes the ledger with an atomic write just before the first `create` of the call, after the journal saved the `intent`. A crash during the call still counts the slot. A retry of `create` in the same call takes no second slot. A call that ends before `create` takes no slot: an `intent` key that the recheck rejects, or an `intent` whose issue is found by key. The gate and the signal are checked again before the rename. A new UTC day starts at 0. A damaged ledger, or a ledger of another repository, refuses the run before any write and stays as it is.

**Candidates.** The command checks the eligibility of all proposals with the journal entries as open work and lineage. The keys with an `intent` entry come first, so that the journal reconciles them by key. The eligible proposals follow, in the order of the proposals. `publishProposal` reads the inputs again, with a fresh `now`, before each attempt. If a result is `paused`, the run stops and exits 0. The output names the reason. A standing `paused.json` stops the run before the first slot is reserved, so a paused run does not use the ledger of the day.

**Rejections.** The command prints the proposals that are not candidates. Before the first publication, it prints one line for each rejected proposal: `not eligible <key>: <reason>`. An empty key prints as `(no key)`. A key that is not a plain one-line string prints as JSON. A key with an `intent` entry is a candidate, so it has no such line. After the summary line `published <n> <kind> issue(s) of <m> candidate(s); stopped: <x>`, it prints one line for each reason with a count above 0: `rejected <reason>: <n>`. The count lines follow the order of the reasons in [Issue intake](#issue-intake). For example, `rejected not-replayed: 2`. The lines hold only keys, reason IDs and counts. The summary line does not change. A run that stops on a standing pause, and `--prune-only`, print no rejection line, because they do not check eligibility.

**Supervisor mode.** The command reads the mode with `supervisorModeOf` from the state folder of the repository at three points: before the lock, before each `publishProposal` call, and inside the publisher just before each `create`. `idle` stops the run with exit 1 and no further write. A stop before `create` aborts the run, so the journal keeps the `intent` entry and writes no pause. The next run reconciles it. `copilot` and `autopilot` allow simulated publication. A missing or unreadable mode record reads as the default, `copilot`. With `--live`, only `autopilot` passes. Any other mode stops the run with exit 1 and no further write.

**Run lock.** `intake.lock` in the `issueIntake` folder holds the pid, with the rules of the [replay lock](#replay-command). A live lock refuses a second run and `--prune-only` with exit 1. A stale lock is taken over. The command removes the lock at the end, also after an error.

**Cancellation and revocation.** The first SIGINT, SIGTERM or SIGHUP aborts the run through the signal that goes to `publishProposal`. A second signal exits with 130. Without `--live`, the command starts no child process, except one `git rev-parse HEAD` when `--revision` is not given. A `--live` run also starts `gh` for each lookup page and each create. It reads the revision once after the gate, and every recheck uses that value. It checks both grants before each proposal and after each wait, and the journal checks the grant before each read and write. A revoked grant stops the run with exit 1.

**Exit codes.** 0 for a complete run, including a spent limit, a pause and an empty candidate list, and for a prune. 1 for a refusal, a mode of `idle`, an abort, a revoked grant or an error.

**Cleanup.** `--prune-only` removes the scratch files `.journal.json.<8 hex digits>.tmp`, `.simulated.json.<8 hex digits>.tmp`, `.paused.json.<8 hex digits>.tmp`, `.quota.json.<8 hex digits>.tmp`, `.live-journal.json.<8 hex digits>.tmp`, `.live-paused.json.<8 hex digits>.tmp` and `.intake.lock.<8 hex digits>.tmp`, and a stale `intake.lock`. It never removes `journal.json`, `paused.json`, `simulated.json`, `quota.json`, `live-journal.json` or `live-paused.json`. It follows no symlink and touches nothing outside the intake folder. It checks the grant again before each removal.

**Recovery.**

- A damaged or foreign `quota.json`: move the file away and run the command again.
- A leftover scratch file or stale lock after a crash: run `--prune-only`.
- `stopped: maxPerInvocation` or `maxPerDay`: wait for the next run or the next UTC day. A flag cannot raise a limit above its default.
- A crash between the ledger write and `create` loses one slot for the day. This is by design. It stops a retry from going over the limit.
- A mode of `idle`: switch the supervisor mode and run again. The next run reconciles the `intent` entry first.
- A live run that stopped on a mode other than `autopilot`: switch the mode to `autopilot` and run again with `--live`. The next run reconciles the `intent` entry by key first.
- A `live-paused.json` file: check on GitHub whether an issue with the marker `<!-- eva:key=<key> -->` exists, in open and closed issues. Remove the file. The next live run calls `findByKey` for that key first.
- For a `paused.json` file and for an `intent` entry, see the recovery steps of the [Intake journal](#intake-journal).
- To stop at once: remove `issueIntake` or `replay` from the grant in `settings.yml`. Stored files stay until you delete the folder.

### Live publisher

[`scripts/eva/experiments/intake-publish.mjs`](../../scripts/eva/experiments/intake-publish.mjs) is the publisher of `--live`. Live publication is off by default. The epic acceptance of Project Eva uses the simulated publisher.

- **Three conditions.** A live write needs all three: the flag `--live`, the `issueIntake` grant and the supervisor mode `autopilot`. The command checks all three before the lock, before each `publishProposal` call and inside `create`, just before the write. A mode or a grant that changes during the run stops the run at the next check, with exit 1 and no further `create` call. Without `--live`, the command uses the simulated publisher in every mode. With `--live` and a mode other than `autopilot`, the command stops. It never falls back to the simulated publisher.
- **Labels.** After the checks and before the lock, the command reads the label names from the repository config: the P3 label of the `priority` group and the `Triage` label of the `state` group. The working directory must be a checkout of the `--repo` repository. Otherwise the run stops with exit 1 before any write. If one label is missing, the run stops with exit 1 before any write. Each live issue gets both labels, so that an agent does not start it before a maintainer decides.
- **Markers.** The body of a live issue is the body of `issueDraft` with two hidden markers: `<!-- eva:key=<key> -->` and `<!-- eva:origin=eva -->`. The body keeps the acceptance criterion that asks for a regression test. A key that holds `-->` or a line break is refused.
- **Create.** `create` runs `gh issue create --repo <owner/repo> --title … --body-file - --label <P3> --label Triage` with a timeout and the abort signal. It reads the issue number from the URL in the output. It rejects on a timeout, on a non-zero exit and on output with no issue URL.
- **Lookup.** `findByKey` reads the REST list `repos/<owner/repo>/issues?state=all&sort=created&direction=desc&since=<since>&per_page=100`, page by page. It does not use search, because search has an index delay. It sees open and closed issues. It skips pull requests. It matches the exact key marker in the body. It reads at most 10 pages. If it reaches that limit with no answer, it throws, and the journal pauses.
- **No retry.** A live run passes `maxAttempts` 1. After a failed `create`, the journal calls `findByKey` once. If the issue exists, it is recorded. If not, the run pauses. The command never retries a live `create`, because a `gh` that the runner killed on a timeout can still land later. One limit stays across runs: after a crash or an abort during `create`, the next run calls `findByKey` and, if it finds nothing, makes one more `create`. An abort kills the `gh` child. After a crash, check GitHub for the key before you run again.
- **Files.** The live channel uses `live-journal.json` and `live-paused.json`. The day ledger and the run lock are shared with the simulated channel.
- **Output.** A live publication prints `published <key> as live issue #<n>`.

**Revoke live publication.** Do any one of these: omit `--live`, switch the supervisor mode away from `autopilot`, or remove `issueIntake` from the grant in `settings.yml`. Each one stops the next write. Stored files stay until you delete the folder.

## Planned Eva experiment data

The experimental phases (`docs/project-eva/README.md`, Experimental scope) must leave Phase 1 reads and manual reports independent.
A proposal is local evidence. It grants no publication authority.
Never collect cases, create experiment storage or migrate experiment data on a Stats read, report run or ordinary engine tick.
After permission, keep separate stores per repository for cases, trial outcomes and recovery records.
Limit bytes, case count and retention time. Expire disposable data without deleting Phase 1 history or unresolved recovery evidence.

## Offline report

[`scripts/eva/report.mjs`](../../scripts/eva/report.mjs) runs the Phase 1 chain in one local command, `npm run eva:report`. It exports `generateReport`, `renderSummary` and `main`. The command is offline. It makes no network call and no GitHub call. It imports no engine module. It never writes the engine state directory. It publishes nothing. It does not change supervisor authority, dispatch, the engine tick or `watch.json`. It runs no test and no coverage tool: the caller gives the lcov file.

**Chain.** The command makes one budget ([Run budget](#run-budget)) and reads one snapshot with it. It then runs these collectors in this order with `runCollectors`: `eslint-suppressions`, `doc-links`, `coverage-gaps`, `review-outcomes`, `ci-recovery`, `quality`, `intervention`, `permissions`, `failures` and `proposals`. `--since` and `--until` are required. Each sample gets the `until` instant as its `observation.at`, so one window gives one set of samples.

**Previous window.** After the chain, the command measures the previous window of equal length, `[since - (until - since), since)`. It computes the start from the arguments and never reads the clock. It reads a second snapshot with the same budget. It runs five collectors on that snapshot: `ci-recovery`, `quality`, `intervention`, `permissions` and `failures`. The sample sources and `proposals` run on the current window only, and the previous window commits nothing to the sample history. The previous window follows the same completeness rule as the current window: a truncated snapshot, or a collector that does not end `ok`, makes the run incomplete.

**Comparison.** [`scripts/eva/compare.mjs`](../../scripts/eva/compare.mjs) exports `compareWindows(current, previous)`. It is pure: it does no I/O and reads no clock. It returns `quality` (`rows` and `groups` by `origin`, `size` and `domain`), `intervention`, `ciRecovery`, `failures`, `permissions` (`rows` and `groups` by each permission dimension) and `coverage`. Each measure is a row `{ measure, previous, current, change }`. A side is `{ numerator, denominator, value }`, and a side that does not exist is `null` in all three. `change` is `current.value - previous.value`. `change` is `null` and never 0 when a value is `null`, or when a denominator is 0, `null` or missing on either side. A plain count (`cohort`, `admittedIssues`, `failures`, `chains`, `affectedIssues`, `candidates`) has no denominator, and its change is the difference of the two counts. A failure class that exists in one window only has an empty side and an unknown change. A quality label that exists in one window only has an empty tally in the other measured window: its cohort is 0, so the cohort change is known, and every rate change is unknown because each denominator is 0. The `unknown` label is a row of its own. `coverage.previous` and `coverage.current` give the coverage and exclusions of each window: the quality `coverage` and `exclusions`, the intervention `outsideAdmitted` and `unattributed`, the CI recovery `ambiguous`, the failure `unknownCause`, and the permission `counts` with the `coverage` and `exclusions` of the volume measure.

**Permission rows.** `permissions.rows` compares the [permission measures](#permission-measures) of all records. `permissions.groups.<dimension>.<value>` compares the same measures for one value. The groups use the dimensions that the collector names in `dimensions`. The rows are:

- `volume.decisions` (a count) and `volume.perRun`.
- `outcome:<approve|deny|pending>`.
- `asks` (a count), `asks.settled:<settler>`, `asks.waitMs.median`, `asks.waitMs.p90` and `asks.waitingShare`. A wait statistic has the count of asks with a wait as its denominator.
- `denial:<class>` and `compliance.repeatRate`.
- `grants` (grants over answers), `ruleGaps` (a count) and `ruleGaps.answered`.
- For all records only, `volume.perAdmittedIssue`.

The class labels come from the measures of all records, so every group has the same rows. A value that a measured window does not have is an empty node there. Its counts are 0, and its rates have no denominator, so each rate change is unknown. A window with no permissions result has empty sides. The comparison does not compare `topShapes`, because the lists hold names and no rates.

**Files.** The default directory is `.apm/eva/`. Git ignores it.

- `report.json` is the harness report plus `window`, `repository`, `revision` (the scanned commit), `snapshotCoverage`, `deliveries`, `samples` and `history`, and three keys for the comparison. `windows` is `{ current, previous }`, the two windows as `{ since, until }`. `previous` is `{ snapshot, snapshotCoverage, coverage }` for the previous window. `comparison` is the result of `compareWindows`, and it holds the numerator, denominator, coverage and exclusions of both windows. The other keys keep their meaning for the current window. `deliveries.byOrigin` counts the `merged` entries of the snapshot as `human`, `generated`, `unknown` and `other`. A merge from before the engine wrote origins is `unknown`, and the report keeps `unknown`: it never counts an unknown origin as human. `samples.harvested.bySource` counts the samples of each source apart from the deliveries. `history.retained` is the number of samples that the history store holds for each source.
- `summary.md` is made only from the parsed `report.json`. It shows the window, the coverage of each collector, the deliveries by origin, the harvested samples, the quality and intervention counts (cohort, outcomes, denominators, exclusions), the quality and person-required groups by origin, size and domain (each with its `unknown` row), the CI recovery summary, the failure candidates, the permission section, one table for each compared measure (`Measure`, `Previous`, `Current`, `Change`, with `unknown` for a `null` change), and the proposals with the exclusions by reason. Every count is the same number as in the JSON. A list is shown by its length.
  The permission section (`## Permissions`) shows the blind spot, the denominator and `counts`. It has one table for each measure, with a row for all records and a row for each value of each dimension. It ends with the most asked rule keys and the most denied shapes. A `null` figure shows `none`, never 0.
  Each selected proposal has one block: its kind (`Repair` or `Diagnosis task`), its target, the affected issue count with up to five issue numbers, and the change or task, the test, the risk and the rollback as `TEMPLATE_TEXT` sentences. A sample block:

  ```markdown
  ### Repair: rework:revise-without-verify-fail

  - class: rework (failures)
  - affected issues: 7 (#1, #2, #3, #4, #5 and 2 more)
  - change: These pull requests needed revise rounds with no verifier fail. The cause is maintainer feedback or CI. Find the common request and put it in the implementer instructions or a check.
  - test: In the next window, fewer merged pull requests of this kind need a revise round.
  - risk: Medium risk: the change can alter how delivery runs behave.
  - rollback: Revert the change.
  ```
- `incomplete.json` is `{ v, kind: "eva.incomplete", snapshot, coverage }`. When the previous window is the cause, it also has `window: "previous"`, `snapshot` is the previous snapshot, and `coverage.collectors` lists the five collectors of the previous window. `coverage.reason` is one of `cancelled`, `budget:<limit>`, `budget:truncated`, `budget:maxOutputBytes`, `write:failed` or `history:failed`, or the reason of the first collector that did not end `ok`. A snapshot with truncated input is `budget:truncated` too.

**Commit order.** A run is complete when every collector of both windows ended `ok` and neither snapshot is truncated. The command checks the previous window before step 1, so an incomplete previous window commits nothing to the history. Then the command does these steps in this order:

1. For each sample source (`eslint-suppressions`, `doc-links`, `coverage-gaps`, `review-outcomes`), the command commits the samples to the history store and then its checkpoint ([Sample history](#sample-history)). The store drops a sample that it already has. A failed commit writes `incomplete.json` with `history:failed` and ends the run with an error. The sources that were committed stay.
2. The command writes `report.json` atomically.
3. The command writes `summary.md` atomically. When this write fails, the command puts the previous `report.json` back (or removes the new one when there was none), writes `incomplete.json` with `write:failed` and ends with an error.
4. The command removes an old `incomplete.json`.

An incomplete run (a cancel, an exhausted budget, a collector that did not end `ok`) leaves `report.json` and `summary.md` byte for byte as they were. It writes `incomplete.json` and exits with code 1.

**Resume.** A run that stops after it committed some sources and a rerun over the same window give the same `report.json` as a fresh run with an empty history. A repeat of a complete run adds no sample. The report holds no value that depends on the earlier state of the history, except `history.retained`, which counts the retained samples of each source.

**Local inputs.** `--open-work` and `--decisions` are JSON arrays that have the shapes of [Repair proposals](#repair-proposals). `--evidence` is the regression evidence file of [Delivery quality](#delivery-quality). `--lcov` is the coverage file of [Coverage gaps](#coverage-gaps), and its revision is the scanned commit. A file over 8 MiB, a file over `maxFileBytes` (the evidence file), a missing file or a file that is not valid JSON is refused. The error names the input and never the path. The budget limits of the run also apply to the git blobs that `eslint-suppressions` and `doc-links` read.

**Count command.** `apm-flow eva --json --since <ISO> --until <ISO> --previous-since <ISO> [--max-elapsed-ms <n>]` prints the count datasets of one window and the comparison with the window `[previous-since, since)`. It is read only. It reads the state directory of the repository with `readSnapshot`, one time for each window, under one budget with the default limits. It runs `review-outcomes`, `ci-recovery`, `quality`, `intervention` and `failures` on the current snapshot. It runs `ci-recovery`, `quality`, `intervention` and `failures` on the previous snapshot. It runs all of them through `runCollectors` with `write: false`. Then it applies `compareWindows`. The `intervention` output holds `admittedIssues`, `personRequired`, `decisionCards`, `permissionAsks` and `recovery`. `decisionCards` and `permissionAsks` each hold the outcome buckets `total`, `person`, `automatic`, `dismissed`, `open`, `unknownActor` and `unattributed`. Each bucket is a number or `null`. The command runs no tree scan, no proposal and no permissions collector, and it reads no evidence file. The harness needs a store folder and a scratch folder. The command puts both in one temporary folder and removes it before it ends. It writes no `report.json`, `summary.md`, sample history or checkpoint. Each value is an ISO instant with a time zone. The command exits with code 2 when a bound is missing, is not an instant, or when the order `previous-since < since < until` does not hold. The board reads the command through the RPC `apm.eva` (`docs/design.md`, section 8.5). The RPC runs it with `--max-elapsed-ms 50000` and a 60 s timeout. It checks that `windows` in the output equals the requested bounds. It returns only fixed error messages, so no command output or path reaches the board.

The output is `{ v, kind: "eva.counts", complete, reason?, windows, coverage, … }`. The module `workflow/lib/eva-public.mjs` builds it field by field from an allowlist, and never removes fields from a copy. It holds counts, rates, numerators, denominators, medians and p90 in ms, class, tier, cause and outcome names from fixed lists, group values that are one short word, and issue and PR numbers. A target `issues/<n>` or `prs/<n>` becomes the number. A failure class keeps at most 5 issue numbers from the sorted `issues` list. A file path, symbol, run ID, head, command text, evidence list and episode list never pass. A name that is not on its list is left out. `coverage.current` and `coverage.previous` give, for `runs`, `events` and `decisions`, the records `read` and `cut`, and `recordsCut` in total. A read that reaches a limit, or ends with a truncated input, returns `complete: false` with the `reason` (`budget:<limit>` or `budget:truncated`, or the reason of the first collector that did not end `ok`) and the windows and coverage only.

## Quality metrics

`apm-flow stats --quality` measures the inner loop from GitHub alone ([`workflow/lib/quality.mjs`](../lib/quality.mjs)), reading merged PRs in the window (`--since`, up to `--limit`) and regression issues. Without `--quality`, `stats` makes no GitHub calls.

- **Merged PR**: PR merged in the window (denominator for all metrics below).
- **Revert**: merged PR whose title starts with `Revert` (after an optional `[agent]` prefix), or whose body contains `Reverts #<n>` or `This reverts commit`.
- **Escaped bug**: issue whose title contains, or whose body has at line start, `Regression of #<n>` or `Regressed by #<n>` where `#<n>` is a merged PR in the window.
- **Hotfix**: merged PR closing an issue with a regression line, regardless of the regressed PR's merge date.
- **Truncation**: when PR or issue reads hit `--limit`, `quality.truncated` is `true` and text output warns. PRs with 100 listed comments are re-read in full.
- **Hotfixes and reverts per merged PR**: `(hotfixes + reverts) / merged PRs` (omitted when 0 merged PRs).
- **Corrections by kind**: rows from **Corrections** (grouped by `From`: verifier fail vs. maintainer comment) and **Reviewer findings**.
- **Named-check share**: rows with a valid `<kind>: <target>` (excluding `none:`) over all rows, with per-kind counts; `none:` rows counted separately.
- **Verifier fail reasons**: `### Blocking` items from trusted verifier `fail` comments, classified by keyword into checklist areas (corrections, reviewer findings, self-review, screenshots, local tests, verifier memory, plan/AC, maintainer comment) or `other`. Local tests include the [test runner commands](permissions.md) in prose or inline code. This includes `npm --prefix dir run test`. File references alone do not count. The first matching area in the listed order wins.

**Autonomy rule.** Do not expand agent autonomy (fewer reviewers or approvals) until these metrics show a clean loop. Record a baseline on the tracking issue (#382) and re-read when each workstream closes; the tool does not enforce this.

## Reading a report

`apm-flow report` (no subcommand) is the scheduled push summary, not an agent report. In `autopilot` it pushes only when an item awaits review, is Blocked or unanswered, or a decision card is `maintainerOnly`, or when the engine is stalled. See [supervisor.md](supervisor.md) section 4.

`apm-flow report parse` reads stdin, or with `--pr <n>` / `--issue <n>` reads the newest trusted `<!-- apm:report -->` comment (`--issue` also checks the issue's agent PR on `<branchPrefix><n>`). `--since <iso>` (1-second slack), `--role`, and `--run <id>` filter to one run: reports naming another run are skipped, and a report naming this run beats a legacy report. A malformed block inside the window is invalid, not missing. Output is one line (`#12 implementer awaiting-approval -> verify`, plus ` · needs: …` when set) or `invalid report · <reasons>` with exit code `1`. `--json` outputs the parsed report and routed action. It writes no state.

Lenient parsing fills a missing `v` (`1`) and a missing `next` from the Routing table (an explicit `next` must still match), and accepts a bare JSON envelope (as Codex outputs under `outputSchema`). The publisher always posts complete blocks.

## Phase markers

Workers do not post their reports. The engine publisher (`commentBody` in `workflow/lib/engine/comment-body.mjs`) adds the phase marker after `<!-- apm:report -->` from the report's role and status: planner `planned` gets `apm:plan`, implementer `design-review` gets `apm:design-review`, implementer `awaiting-approval` gets `apm:awaiting-approval`. Other reports get none. Any phase marker in the leading lines of the worker's text is removed first, so the engine's is the only phase marker. For those two implementer statuses the publisher then moves the issue and the PR from `Working` to `PendingReview` or `DesignReview`, after the marked comment is posted.

## Routing

The engine applies this table to each collected report once. It is generated from `ROUTES` in `workflow/lib/report.mjs`, and `test/workflow-report.test.mjs` verifies that this copy matches `routingTable()`.

| Role | Status | Next | Engine action |
|---|---|---|---|
| implementer | `awaiting-approval` | verify | The engine records the report's `head` as the issue's handover head (where the next incremental self-review starts; without one, the head the verifier then checks) and starts a verifier on the PR once the head's checks are green (none while they are red or running). |
| implementer | `design-review` | maintainer | A run signal: the design draft PR waits for the maintainer. |
| implementer | `split` | dispatch | The child issues are ready work: the engine starts them as capacity allows. The parent is a tracker: once it has no open PR, the engine archives its implementer session and removes the binding. |
| implementer | `needs-user` | maintainer | A run signal: the supervisor passes `needs` to the maintainer verbatim (implementation question); the issue keeps its current phase label while the ask card is open. |
| implementer | `failed` | retry | The engine records a stall for the issue: its bound implementer session stays, no agent is created; the maintainer's next comment on the issue or its PR lifts the stall and goes to the same session. |
| verifier | `pass` | maintainer | The publisher posts the report on the PR and sets `Verdict:Pass` for the head it checked; a run signal tells the maintainer the PR is ready for approval. Once the maintainer approves that head and its checks are green, the engine merges it. |
| verifier | `fail` | implementer | The publisher posts the report on the PR and sets `Verdict:Fail`; the engine sends a revise turn about the checked head to the issue's bound implementer session, which fixes every blocking item and nit in that report. |
| verifier | `needs-user` | maintainer | A run signal: the supervisor passes `needs` to the maintainer verbatim (the verdict needs a decision); the issue keeps its current phase label while the ask card is open. |
| verifier | `failed` | retry | The target stalls with a `stalled` decision: the engine starts no new agent by itself, and a fresh run of the role is the maintainer's `retry`. |
| planner | `planned` | dispatch | The publisher posts the plan on the issue (`<!-- apm:plan -->`) and sets its Size label; the plan gate then lets an implementer start on it. A plan of the largest size is a tracker: the publisher files the children its plan names in the parent's state, and its child issues are ready work, and no implementer starts on the parent. |
| planner | `needs-user` | maintainer | A run signal: the supervisor passes `needs` to the maintainer verbatim (scope decision); the issue keeps its current phase label while the ask card is open. |
| planner | `failed` | retry | The target stalls with a `stalled` decision: the engine starts no new agent by itself, and a fresh run of the role is the maintainer's `retry`. |
| reviewer | `reviewed` | review | The engine records the findings; once every reviewer the plan asked for has reported on the PR's first head (or the maintainer approved the current head), it sends all findings in one review-fix turn to the issue's bound implementer, which addresses every one. Until then no verifier starts. |
| reviewer | `failed` | review | The review is missing at once: a stall until the maintainer answers `retry` (another attempt on a provider not tried yet) or approves the current head, which skips it. |
| setup | `ready` | none | Nothing: the engine goes on. |
| setup | `needs-user` | maintainer | A run signal: the supervisor passes `needs` to the maintainer verbatim. |
| setup | `failed` | maintainer | A run signal: setup failed, with the summary, for the maintainer. |
| any | missing or invalid block, first time | resend | The engine re-asks the agent for its block (at most twice), naming the outbox file. |
| any | missing or invalid block, second time | no_report | The run is `no_report`, with the sources checked. An implementer's issue stalls (the same session keeps it, never a new agent); another role is retried within the budget, else its target stalls with a `stalled` decision. |

A valid report that holds private information (a home path, a credential, a machine detail) is re-asked the same way, with the category only and never the matched value; after the second re-ask the run is `no_report`.

A `needs-user` report keeps the issue's current phase label while its `ask` decision card is open; `Blocked` is set only when the maintainer parks the issue ([states.md](states.md#1-issue-states), [engine.md](engine.md#decision-requests)).

Quality doubts are omitted from the table intentionally: the verifier judges and routes its own report. A stall becomes a decision request for the supervisor or maintainer ([engine.md](engine.md#decision-requests)).

## The supervisor's boundary

- The supervisor handles decision requests and talks with the maintainer; it starts no worker, posts no report, and reads no agent transcript (`apm-supervisor` skill).
- **Optional hard boundary (Claude Code only).** `apm-flow hooks install --provider claude` registers a PreToolUse hook ([`workflow/hooks/supervisor-guard.mjs`](../hooks/supervisor-guard.mjs)). In a session with `APM_ROLE=supervisor`, it denies `Edit`, `Write`, `MultiEdit`, and `NotebookEdit`, Bash commands running `gh pr diff`, `git diff`, `git show`, or `git log -p`/`--patch` (with any git global options), and reading agent transcripts, task output files, or `apm-flow` run logs. Subagent tool calls (carrying `agent_id`) are unaffected.

## Reports to the maintainer

The supervisor reports in a fixed template in `report.language` from the effective config (default `en`). Only section labels are translated:

```
[apm] supervisor · <owner/repo> · <running>/<cap> running

Needs you
- #12 Export button — PendingReview — maintainer
Done
- #9 Fix login redirect — merged — none
Running
- #14 Search filters — Working — implementer
Stuck
- #15 Upload limit — no report after two re-asks — maintainer
```

Keep sections in this order and omit empty sections. Format each item as `#n title — state — next owner`. Verdict details stay on the PR; do not add extra links.

### Private information in published reports

Before posting a report, the publisher scans the complete formatted body for machine-specific home paths, local host or network identifiers, and recognizable credential formats (GitHub, `sk-` and bearer tokens, private-key headers, and AWS, Slack, Google, npm and GitLab tokens). On any match, it refuses publication, logs a category-only diagnostic without the rejected value, and neither posts a verdict nor marks the run published. The GitHub command adapters apply the same check to write arguments, files, and known input streams, refusing uninspectable input while allowing repository-relative paths. These checks are a conservative guard, not proof that images, encoded data, or unknown formats are safe; the implementer must inspect artifacts before publishing.

### Verifying reviewer findings

The verifier reads each reviewer finding, the pinned head, the claimed fix, and the recorded check. It evaluates whether the fix and evidence cover the reported failure, including triggering inputs and ordering. A table row or changed line alone is insufficient. Any missing fix, unresolved finding, or insufficient evidence is blocking, and the report must name the gap and required evidence. The verifier reads relevant code and tests without running tests or performing a full new review.
