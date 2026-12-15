# Agent reports and routing

Every worker the engine starts (implementer, verifier, planner, setup) ends its run with the same report envelope. The engine reads only the envelope and acts by the routing table below ([engine.md](engine.md)). Nothing judges a result by opening an agent's transcript, log or diff: a doubt about quality goes to the verifier. Why: [docs/research/orchestrator-discipline.md](../../docs/research/orchestrator-discipline.md).

## Envelope

The agent's final message ends with exactly one fenced block. Readers take the **last** `apm-report` block in the text, so a block quoted earlier (an example, a transcript) is ignored, and so is provider output after it (Codex prints usage lines after the final message). CRLF line ends are accepted.

````
<details for the GitHub trail: findings, fixes, check status, blocking items>

```apm-report
{"v":1,"role":"implementer","issue":12,"pr":34,"status":"awaiting-approval","next":"verify","needs":null,"summary":"Export button on the report page"}
```
````

| Key | Value |
|---|---|
| `v` | `1` |
| `role` | `implementer`, `verifier`, `planner`, `setup` |
| `issue`, `pr` | positive integers or `null`; at least one is set except for `setup` |
| `status` | closed list per role (table below) |
| `next` | fixed by `role` and `status` (table below); a mismatch is invalid |
| `needs` | the question for the maintainer when `status` is `needs-user`, otherwise `null` |
| `summary` | one line, at most 120 characters |
| `run` | the id of the run that wrote the report (1-64 characters of letters, digits, `.`, `:`, `_`, `-`), from the worker's prompt. The publisher puts it into the posted block. A block that names another run does not count for this one. Reports without it, posted before run ids existed, stay valid to read |
| `head` | the full SHA (40 lowercase hex characters) of a PR head commit. The verifier: the head it checked, required on its `pass` and `fail`, optional on its other statuses. The implementer: the head it handed over, optional (set it on `awaiting-approval`; the engine records it as the issue's handover head). Not allowed for other roles |
| `options` | only on a `needs-user` report of the implementer, planner or verifier: 2-6 choices for the maintainer, each `{ "id", "label", "does" }` (all non-empty strings, ids `A`-`F`, unique): `label` is the choice in a few words, `does` what happens if the maintainer picks it. Give them whenever the question is a choice; `needs` stays the one-line question. For an implementer or planner they become the options of the maintainer's `ask` decision card (`does` is the option's effect, `recommend` its recommendation; without options the card offers Reply and Give up), see [engine.md](engine.md#decision-requests). An implementer's option may also carry `"subscribe": { "signal", "target" }` (a signal from [engine.md](engine.md), `target` a positive integer except for `main-green`, where it is absent or null): when the maintainer picks it, the engine registers that subscription on the implementer instead of waking it, and the implementer gets one resume turn once the signal holds. Use it for a "wait until X" choice. A planner's or verifier's option may carry it too: the subscription is then registered on the asking run, and that role starts again once the signal holds (engine.md, Subscriptions). The reviewer has no `needs-user` and no options |
| `subscribe` | only on a `failed` report of the planner, the reviewer or the verifier: `{ "signal", "target" }` as above. "I cannot finish until X; run me again then." The engine stores it as a wait on the run instead of a stall (planner, verifier) or a missing reviewer slot, and starts one new run of the same role when the signal holds, with a note naming it (engine.md, Subscriptions). A `null` `subscribe` counts as absent. Not allowed on any other status or on an implementer's report |
| `recommend` | the `id` of the one option the worker recommends; needs `options` and must name one of them |

No other keys. A `null` `options`, `recommend` or option `subscribe` counts as absent (Codex's strict output schema sends every key). Example:

```json
{"v":1,"role":"implementer","issue":12,"pr":null,"status":"needs-user","next":"maintainer","needs":"Which export format should the button produce?","summary":"Export format is a product decision","options":[{"id":"A","label":"CSV","does":"Exports a flat CSV; no nesting."},{"id":"B","label":"JSON","does":"Exports the full report as JSON."}],"recommend":"B"}
```

A verifier or implementer gets the head from `gh pr view <pr> --json headRefOid`; a verifier's verdict label is set for that commit only (below), and only a verifier's report sets one. `apm-flow report template --role <role> --status <status> --issue <n>` (or `--pr <n>`, and `--head <sha>` for a verifier or implementer) prints a valid block to fill in; without `--head`, a verifier's `pass` or `fail` gets a placeholder to replace. The JSON Schema is [report.schema.json](report.schema.json), generated from the table in `workflow/lib/report.mjs`. Text above the block is for the GitHub trail, not for routing.

## Delivery and the GitHub trail

A worker never posts its report. It ends its last message with the block, or, for a long report or one with artifacts, writes the whole report to the outbox file `<worktree>/.apm/outbox/<run>/report.md` that its prompt names (read-only verifiers return the complete report directly in their final message without writing an outbox file). The engine collects it (the last message first, then the outbox), re-asks the agent at most twice when neither holds a valid block for the run, and then the **publisher** posts it with the bot identity, once per run ([engine.md](engine.md#delivery)):

- on the PR, or on the issue when there is no PR (a `setup` report is not posted);
- as a comment whose first line is `<!-- apm:report -->`, then the details, then the validated block with the run id. A phase marker may follow on the second line (markers sit in the comment's leading marker lines, [states.md](states.md) §2), so a report that is also a phase change, such as `<!-- apm:design-review -->`, counts as that phase.
- from the last message of the final turn that holds the block: the progress lines the agent wrote in earlier messages are not published. When that message is only the block with a short lead-in (under 200 characters of other text), the message before it is its details and stays; a message holding an `apm-plan` block stays with everything after it. A turn without a block keeps all its messages, for the re-ask.
- without local links: the publisher removes `file://` images (replaced by `(local image not published)`), links and bare URLs from the prose, and from the report's own string fields. Fenced code blocks (the `apm-report` and `apm-plan` blocks among them) and inline code spans stay as written.

The comment is agent text (states.md §2): it moves no phase line and is never a maintainer signal. Reports count only from maintainers, or from the bot account with `identity: app`.

### Verdict labels

The verifier writes nothing to GitHub, so the workflow labels its verdict. After the publisher posts a verifier report on a PR, it runs the same sync as `apm-flow verdict <pr>`:
- It reads the open PR's current head and its trusted `apm:report` comments.
- The newest verifier report whose `head` is exactly that commit decides; a `needs-user` without a `head` counts too, since it can only clear a verdict. `pass` means `Verdict:Pass`, `fail` means `Verdict:Fail`, and `needs-user` means neither. `failed` is no verdict and changes nothing.
- The other verdict label is removed. With no such report, both are removed.
- A draft carries neither: the verifier's verdict on a design draft is about the design. Once the draft is Ready for review (accepted, often at the same head), only reports posted after that count.
- Before posting an actionable verifier `pass` or setting `Verdict:Pass`, the publisher reconciles `run.targetHead`, `report.head`, and the live PR head ([engine.md](engine.md)): on any mismatch, the `<!-- apm:report -->` pass comment is suppressed, any stale verdict label is cleared via `syncVerdict`, and the original `targetHead` and `report.head` are preserved on the run record for audit. Review consumers (`merge-queue`, `server/notices.ts`) also carry the newest verdict's timestamp/run identity so a fresh consistent verdict on the same commit is observable.

The same sync runs in `apm-flow pr-label` (every implementer and revise ends with it after pushing). So a push clears a verdict for an older head, and a report for an older head that arrives late never sets one. Only labels listed with group `verdict` are set (labels.md); a closed PR is left as it is. `apm-flow verdict` with no PR re-syncs every open PR that carries a verdict label, for a push made outside the workflow.

The board trusts the label as it finds it: anyone who can label PRs can set one by hand. Only the workflow should; `apm-flow verdict <pr>` puts it back from the reports. When verdicts are enabled and a code PR in the board's To review column (the "To review" section) carries neither verdict label, the board warns before approving ("No verifier verdict for this commit") and requires an explicit **Approve anyway** confirmation pinned to the head commit (including for configured self-approval comments); PRs with `Verdict:Pass`, repositories with verdicts off, and draft design **Accept** actions keep the standard confirmation.

## PR body tables

The report block stays routing-only. What a PR answers is recorded in its body, in two tables the verifier reads (alongside **Deviations from the plan**, which records any departure from the plan's scope or non-goals, including when a repository rule requires work that a plan non-goal excluded):

- **Corrections**: `| # | From | Correction | Fixed in | Check |`, one row per maintainer comment or verifier fail the PR answers.
- **Reviewer findings**: `| # | Finding | Fixed in / why not | Check |`, one row per reviewer finding.

The `Check` cell names what now catches that kind of mistake: `<kind>: <path or name>` with kind `lint`, `type`, `test`, `doctor` or `api`, or `none: <reason>` when no check is possible (a skill or AGENTS.md line is allowed as the fix only for a `none:` row). A `test:` or `lint:` target must be a file in the PR's diff. A name under the repository's `checks` (config.md) is also a kind, with any non-empty target (for example `typecheck: <path or name>`); a name equal to a built-in kind keeps that kind's rules. The PR body also lists every check and test command the implementer ran, each with its result and the head it ran on. Nothing in the format assumes a language or tool.

`apm-flow corrections <pr>` (or `--body-file <f> [--base <ref>]` for a draft body) reads the tables and lists every problem: an empty cell, an unknown kind, `none:` without a reason, a `test:` or `lint:` file outside the diff, a table without a `Check` column, a row with too few cells. It exits 1 with problems and prints `ok` otherwise; a body with no such tables or no rows passes. The verifier runs it and counts every problem as blocking.

- **Verification: `<name>`**: one heading (or bold line) per `verification` entry the PR must show, holding that entry's artifact. `apm-flow artifacts <pr>` (or `--body-file <f> [--base <ref>]` for a draft body) takes the entries from the base branch's `.github/apm.example.yml` as GitHub serves it (never the PR's own copy, never a local `origin/*` ref an agent could move) and the changed files from the PR's full paged file list, matches their `paths` against the changed files and lists each matching entry whose section is missing or empty (the command's own failure output, quoted, counts as content), and each matching entry without a `name`. It exits 1 with the list and prints `ok` otherwise. The verifier runs it and counts every line as blocking, and still opens each artifact.

## Flow metrics

`apm-flow stats --flow [--since <d>] [--json]` measures how fast a handed-over head reaches a verifier, from the engine's run registry alone (`workflow/lib/flow-stats.mjs`; no GitHub, no transcripts). It counts PRs whose first handover (an implementer run that reported `awaiting-approval`) is inside the window:

- **Implementer turns** per PR, by kind (`implement`, `revise`, `review-fix`, `sync-main`, `ci-fix`), and the mean per PR.
- **First handover to first verifier start**: minutes from the PR's first handover to the first verifier run started after it (p50 and p90 over the PRs that have one).
- **Handovers no verifier ran on**: a handover counts as verified when a verifier run for the PR started after it and before the next handover; the share of handovers with none.

Baseline before the conflict hold (this engine, PRs first handed over on or after 2026-12-11 UTC): 120 PRs, 3.33 implementer turns per PR (121 implement, 98 revise, 91 review-fix, 60 sync-main, 30 ci-fix), first handover to first verifier p50 7.4 min and p90 29.0 min, 139 of 360 handovers (39%) with no verifier. Re-measure a week after the change with `apm-flow stats --flow --since <date of the change>`.

## Delivery metrics

`apm-flow stats --json` has a `delivery` block (null with `--since all`; the text output gains a "Delivery" section), computed by `workflow/lib/delivery-stats.mjs` from the run registry and the `merged` events alone (no GitHub). The window is `--since` (default 30d) up to now; the previous window is the same length immediately before it. Both are half-open `[start, end)`, so a merge exactly on a boundary counts in one window only. A PR belongs to the window of its `merged` event; its runs are matched by `ref.pr`, or by `ref.issue` for a run with no PR yet.

- **Merged PRs**: `merged` events in the window.
- **Median cycle time** (the mean of the two middle values for an even count): from the PR's first implementer start (`times.started`, else `times.admitted`) to the `merged` event; merged PRs only. A PR with no start has no cycle time and is left out (`cycleN` counts those in the median).
- **First-pass verifier rate**: merged PRs with no verifier run whose `result.status` is `fail`, over merged PRs.
- **Reviewer findings per PR**: `result.findings` summed over the PR's reviewer runs, over merged PRs.
- Each has a daily series (UTC days, zero or null days kept) and `change`, the absolute difference to the previous window. An empty denominator gives null, never 0 or NaN.
- **By agent**: per implementer `profile`. A PR (keyed by its issue) belongs to the profile of its first implementer run, which gets its merge, cycle time and revise rounds (implementer runs with phase `revise`). PRs: those whose first implementer run started in the window, plus those merged in it, so merged never exceeds PRs.
- A `--since` later than now gives an empty window: `delivery` is null.

## Quality metrics

`apm-flow stats --quality` measures the inner loop from GitHub alone (`workflow/lib/quality.mjs`); it reads merged PRs in the window (`--since`, at most `--limit`) and the issues that name a regression, and nothing about the repository's language, layout or toolchain. Without `--quality`, `stats` calls no GitHub. Definitions:

- **Merged PR**: a PR merged inside the window. Every metric below counts over these.
- **Revert**: a merged PR whose title starts with `Revert` (after an optional `[agent]` prefix), or whose body has `Reverts #<n>` or `This reverts commit`.
- **Escaped bug**: an issue whose title contains, or whose body has at the start of a line, `Regression of #<n>` or `Regressed by #<n>`, where `#<n>` is a merged PR of the window. The line is the convention for marking one; nothing writes it automatically.
- **Hotfix**: a merged PR that closes (its closing issue references) an issue carrying a regression line, whatever the regressed PR's merge date, so a short window still counts today's fix of an older escape.
- **Truncation**: GitHub lists merged PRs by creation time; when the PR or issue read reaches `--limit`, `quality.truncated` is true and the text output warns. A PR whose list entry holds 100 comments (the most `gh pr list` returns) has its comments re-read in full.
- **Hotfixes and reverts per merged PR**: (hotfixes + reverts) / merged PRs; none without merged PRs.
- **Corrections by kind**: the rows of the merged PRs' tables ("PR body tables" above): **Corrections** rows by their `From` cell (a cell naming the verifier is a verifier fail, any other a maintainer comment) and **Reviewer findings** rows as reviewer findings.
- **Named-check share**: rows whose `Check` cell is a valid `<kind>: <target>` (not `none:`) over all rows, with a count per kind; `none:` rows are counted apart.
- **Verifier fail reasons**: each `### Blocking` item of a trusted verifier `apm:report` comment with status `fail` on those PRs, sorted by keyword into one area of the verifier's checklist (corrections, reviewer findings, self-review, screenshots, local tests, verifier memory, plan/AC, maintainer comment) or `other`.

**Autonomy rule.** More agent autonomy (fewer reviewers, fewer maintainer approvals) is not granted until these numbers say the loop is clean. A baseline is recorded on the tracking issue (#382) when the metrics land and a reading when each workstream closes; the maintainer reads the trend. The tool enforces nothing.

## Reading a report

`apm-flow report parse` reads a message on stdin, or with `--pr <n>` / `--issue <n>` the newest trusted `apm:report` comment there; `--issue` also reads the issue's agent PR (branch `<branchPrefix><n>`). `--since <iso>` (with a second of slack), `--role` and `--run <id>` narrow it to one run: a report that names another run is skipped, and one that names this run beats a legacy one. A malformed block inside the window is invalid, not missing. It prints one line, `#12 implementer awaiting-approval -> verify` (with ` · needs: …` when set), or `invalid report · <reasons>`, and exits 1 on an invalid or missing report; `--json` prints the report with its routed action. It records nothing.

Parsing is forgiving where the value follows from the rest: a missing `v` is `1` and a missing `next` is taken from the table below; a `next` that is given must still match. The publisher posts only complete blocks. A Codex worker may answer with the bare JSON envelope, under Paseo's `outputSchema`; the engine reads that too.

## Routing

The engine applies this table to each collected report once. It is generated from `ROUTES` in `workflow/lib/report.mjs`, and a test checks that this copy matches it.

| Role | Status | Next | Engine action |
|---|---|---|---|
| implementer | `awaiting-approval` | verify | The engine records the report's `head` as the issue's handover head (where the next incremental self-review starts; without one, the head the verifier then checks) and starts a verifier on the PR once the head's checks are green (none while they are red or running). |
| implementer | `design-review` | maintainer | A run signal: the design draft PR waits for the maintainer. |
| implementer | `split` | dispatch | The child issues are ready work: the engine starts them as capacity allows. The parent is a tracker: once it has no open PR, the engine archives its implementer session and removes the binding. |
| implementer | `needs-user` | maintainer | A run signal: the overseer passes `needs` to the maintainer verbatim (implementation question); the worker left the issue in Blocked. |
| implementer | `failed` | retry | The engine records a stall for the issue: its bound implementer session stays, no agent is created; the maintainer's next comment on the issue or its PR lifts the stall and goes to the same session. |
| verifier | `pass` | maintainer | The publisher posts the report on the PR and sets `Verdict:Pass` for the head it checked; a run signal tells the maintainer the PR is ready for approval. Once the maintainer approves that head and its checks are green, the engine merges it (workflow/spec/merge.md). |
| verifier | `fail` | implementer | The publisher posts the report on the PR and sets `Verdict:Fail`; the engine sends a revise turn about the checked head to the issue's bound implementer session, which fixes every blocking item and nit in that report. |
| verifier | `needs-user` | maintainer | A run signal: the overseer passes `needs` to the maintainer verbatim (the verdict needs a decision); the worker left the issue in Blocked. |
| verifier | `failed` | retry | The target stalls with a `stalled` decision: the engine starts no new agent by itself, and a fresh run of the role is the maintainer's `retry`. |
| planner | `planned` | dispatch | The publisher posts the plan on the issue (`<!-- apm:plan -->`) and sets its Size label; the plan gate then lets an implementer start on it. A plan of the largest size is a tracker: the publisher files the children its plan names in the parent's state, and its child issues are ready work, and no implementer starts on the parent. |
| planner | `needs-user` | maintainer | A run signal: the overseer passes `needs` to the maintainer verbatim (scope decision); the worker left the issue in Blocked. |
| planner | `failed` | retry | The target stalls with a `stalled` decision: the engine starts no new agent by itself, and a fresh run of the role is the maintainer's `retry`. |
| reviewer | `reviewed` | review | The engine records the findings; once every reviewer the plan asked for has reported on the PR's first head (or the maintainer approved the current head), it sends all findings in one review-fix turn to the issue's bound implementer, which addresses every one. Until then no verifier starts. |
| reviewer | `failed` | review | The review is missing at once: a stall until the maintainer answers `retry` (another attempt on a provider not tried yet) or approves the current head, which skips it. |
| setup | `ready` | none | Nothing: the engine goes on. |
| setup | `needs-user` | maintainer | A run signal: the overseer passes `needs` to the maintainer verbatim. |
| setup | `failed` | maintainer | A run signal: setup failed, with the summary, for the maintainer. |
| any | missing or invalid block, first time | resend | The engine re-asks the agent for its block (at most twice), naming the outbox file. |
| any | missing or invalid block, second time | no_report | The run is `no_report`, with the sources checked. An implementer's issue stalls (the same session keeps it, never a new agent); another role is retried within the budget, else its target stalls with a `stalled` decision. |

"The worker left the issue in Blocked": when an implementer or planner stopped before moving it (for example before claiming it), the publisher moves the open issue to `Blocked` ([engine.md](engine.md#delivery), the publisher).

Any doubt about the quality of a result is not in the table on purpose: the verifier judges, and its report is routed like any other. A stall becomes a decision request for the overseer or the maintainer ([engine.md](engine.md#decision-requests)).

## The overseer's boundary

- The overseer answers decision requests and talks with the maintainer; it starts no worker, posts no report and reads no agent transcript (the apm-overseer skill).
- **Optional hard boundary (Claude Code only).** `apm-flow hooks install --provider claude` registers a PreToolUse hook (`workflow/hooks/overseer-guard.mjs`). In a session started with `APM_ROLE=overseer`, it denies Edit, Write, MultiEdit and NotebookEdit, Bash commands with `gh pr diff`, `git diff`, `git show` or `git log -p` (with any git global options), and reading agent transcripts, task output files or apm-flow run logs. Tool calls made inside subagents are not affected (their hook input carries an `agent_id`).

## Reports to the maintainer

The overseer reports in a fixed template, in `report.language` from the effective config (default `en`). Only the labels are translated:

```
[apm] overseer · <owner/repo> · <running>/<cap> running

Needs you
- #12 Export button — PendingReview — maintainer
Done
- #9 Fix login redirect — merged — none
Running
- #14 Search filters — Working — implementer
Stuck
- #15 Upload limit — no report after two re-asks — maintainer
```

Sections come in this order and are left out when empty. One line per item: `#n title — state — next owner`. Verdict details stay on the PR; the report links nothing else.

### Private information in published reports

Before posting a report, the publisher checks its complete formatted body for machine-specific home paths, local host or network identifiers and recognizable credential formats. It refuses publication if a check matches and records a category-only diagnostic without the rejected value. It does not post a verdict or mark the run published after a refusal. The common GitHub command adapters apply the same check to write arguments and inspect text supplied from files or a known input stream. Uninspectable input is refused. Repository-relative references remain usable. These checks are a conservative guard, not proof that images, encoded data or unknown formats are safe; the implementer must inspect artifacts before publishing.

### Verifying reviewer findings

The verifier reads each reviewer finding, the final pinned head, the claimed fix and recorded check. It assesses whether the fix and evidence cover the reported failure, including triggering inputs and ordering. A table row or changed line alone is insufficient. A missing fix, an unresolved finding or insufficient evidence is blocking and the report names the gap and evidence needed. The verifier reads relevant code and test sources but does not run tests or replace the reviewer with a full new review.
