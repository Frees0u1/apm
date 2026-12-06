# Agent reports and routing

Every agent the overseer starts (implementer, verifier, lander, planner, deployer, setup) ends its run with the same report envelope. The overseer reads only the envelope, through `apm-flow report parse`, and acts by the routing table below. It does not judge, and it never opens an agent's transcript, log or diff to fill a gap. Why: [docs/research/orchestrator-discipline.md](../../docs/research/orchestrator-discipline.md).

## Envelope

The agent's final message ends with exactly one fenced block. Readers take the **last** `apm-report` block in the text, so a block quoted earlier (an example, a transcript) is ignored, and so is provider output after it (Codex prints usage lines after the final message). CRLF line ends are accepted.

````
<details for the GitHub trail: findings, fixes, test results, blocking items>

```apm-report
{"v":1,"role":"implementer","issue":12,"pr":34,"status":"awaiting-approval","next":"verify","needs":null,"summary":"Export button on the report page"}
```
````

| Key | Value |
|---|---|
| `v` | `1` |
| `role` | `implementer`, `verifier`, `lander`, `planner`, `deployer`, `setup` |
| `issue`, `pr` | positive integers or `null`; at least one is set except for `setup` and `deployer` |
| `status` | closed list per role (table below) |
| `next` | fixed by `role` and `status` (table below); a mismatch is invalid |
| `needs` | the question for the maintainer when `status` is `needs-user`, otherwise `null` |
| `summary` | one line, at most 120 characters |
| `run` | optional, any role: the id of the agent run that wrote the report (1-64 characters of letters, digits, `.`, `:`, `_`, `-`). `apm-flow report post --run <id>` puts it into the block (only the flag: an environment variable would pass from a worker to the subagents it starts). Reports without it (posted before run ids existed) stay valid |
| `deploy` | optional, the deployer only: the deployment id (1-64 characters of letters, digits, `.`, `:`, `_`, `-`), not allowed for other roles |
| `head` | the verifier only: the full SHA (40 lowercase hex characters) of the PR head commit it checked. Required on its `pass` and `fail`, optional on its other statuses, and not allowed for other roles |

No other keys. A verifier gets the head from `gh pr view <pr> --json headRefOid`; its verdict label is set for that commit only (below). `apm-flow report template --role <role> --status <status> --issue <n>` (or `--pr <n>`, `--head <sha>` for a verifier, `--deploy <id>` for a deployer) prints a valid block to fill in; without `--head`, a verifier's `pass` or `fail` gets a placeholder to replace. The JSON Schema is [report.schema.json](report.schema.json), generated from the table in `workflow/lib/report.mjs`. Text above the block is for the GitHub trail, not for the overseer.

## The GitHub trail

The same message is posted on the PR (or the issue when there is no PR) as a comment whose first line is `<!-- apm:report -->`. A phase marker may follow it on the next line (markers sit in the comment's leading marker lines, [states.md](states.md) §2), so a report that is also a phase change, such as `<!-- apm:design-review -->` on the second line, counts as that phase:

- agents that write to GitHub post it themselves: `apm-flow report post --pr <n> < message` (or `--issue <n>`); it refuses a message without a valid block;
- for the read-only verifier, the overseer posts the verifier's message the same way, without editing it;
- the headless dispatcher posts the block when the agent did not.

The comment is agent text (states.md §2): it moves no phase line and is never a maintainer signal.

### Verdict labels

The verifier writes nothing to GitHub, so the workflow labels its verdict. After `apm-flow report post --pr <n>` puts a verifier report on a PR, it runs the same sync as `apm-flow verdict <pr>` (a verifier report posted with `--issue` sets nothing, and the command says so):
- It reads the open PR's current head and its trusted `apm:report` comments.
- The newest verifier report whose `head` is exactly that commit decides; a `needs-user` without a `head` counts too, since it can only clear a verdict. `pass` means `Verdict:Pass`, `fail` means `Verdict:Fail`, and `needs-user` means neither. `failed` is no verdict and changes nothing.
- The other verdict label is removed. With no such report, both are removed.
- A draft carries neither: the verifier's verdict on a design draft is about the design. Once the draft is Ready for review (accepted, often at the same head), only reports posted after that count.

The same sync runs in `apm-flow pr-label` (every implementer and revise ends with it after pushing) and in the dispatcher after each run on a PR (a revise, the lander's rebase). So a push clears a verdict for an older head, and a report for an older head that arrives late never sets one. Only labels listed with group `verdict` are set (labels.md); a closed PR is left as it is. A failed sync after posting is reported, and the report stays posted: run `apm-flow verdict <pr>`. A report whose `head` is no longer the PR's head sets no label, and `report post` says so. A push made outside the workflow is caught at the start of each dispatcher run, which re-syncs every open PR that carries a verdict label (`apm-flow verdict` with no PR does the same).

The board trusts the label as it finds it: anyone who can label PRs can set one by hand. Only the workflow should; `apm-flow verdict <pr>` puts it back from the reports.

## Parsing

`apm-flow report parse` reads a message on stdin, or with `--pr <n>` / `--issue <n>` the newest `apm:report` comment there that belongs to the run being read. **A new run never reads an older run's report.** The comments considered are the trusted ones posted at or after `--since <iso>` (a second of slack) and, with `--role`, of that role; with `--run <id>`, a report that names another run is skipped, and a report that names this run beats a legacy one. A report without `run` (legacy) falls back to the time and role filters. Without `--since` and `--run`, `--role` and `--record` take them from the agent's `running`, `invalid` or `stuck` line in `agents.md` (`since`, `run`); with no such line and no flags nothing is filtered, as before, so pass `--since` when the start time is known. When nothing matches, the report is missing: `invalid report · no ```apm-report block` and exit 1 (3 the second time with `--record`), so the overseer resends or marks the agent stuck. A malformed block inside the window is invalid, not missing. The same selection decides whether a `running` line is *due* (`reportedSince`).

**Run id.** `apm-flow spawn` generates one `runId` per worker, writes ` · run:<id>` on its running line tells it `report post --issue <n> --run <id>` and prints it in the `report parse` command. `report start --run <id>` does the same for a subagent (it makes one and prints it when none is given). The id is core workflow state, independent of the provider. Parsing is forgiving where the value follows from the rest: a missing `v` is `1` and a missing `next` is taken from the table below; a `next` that is given must still match. `report post` and the dispatcher accept only complete blocks. It prints one line, `#12 implementer awaiting-approval -> verify` (with ` · needs: …` when set), or `invalid report · <reasons>`, and exits 1 on an invalid report. `--json` prints the report with its routed action.

With `--record`, it also updates `agents.md` in the state directory. That file holds one line per agent, keyed by number and role:

```
#12 implementer awaiting-approval -> verify · since 2026-12-04T10:20:00.000Z · id:<agent id> · provider:claude
#12 implementer running -> report · since 2026-12-04T10:20:00.000Z · id:<agent id> · provider:claude · run:<run id> · pid:<pid>
```

The `run` field exists only on a running line (and on one whose report was missed); the recorded report replaces it.

**One key per agent.** A line is keyed by its issue (`#<issue>`), also for an agent PR (a PR whose branch is `branchPrefix<issue>`): `report start --pr <n>` resolves it the way `report parse --record` does, so the verifier's running line and its recorded report are the same line. Only a stand-alone PR is keyed `PR #<n>`. **The ledger heals itself** (`workflow/lib/ledger.mjs`; `apm-flow status`, `apm-flow watch` and the fleet wait of `merge-lock` run it): a line still keyed by an agent PR moves to its issue's key (or is dropped when the issue's line for that role is newer); a `running` line without a live process and without a posted report becomes `closed -> none` when its issue or PR is closed, or `lost -> retry` when it is older than `dispatch.timeoutMinutes`. A running line whose report is already on GitHub (a trusted `apm:report` of its role, newer than the line) is not healed: it is **due**. `apm-flow watch` returns `agent ended: <ref> <role> (<why>); record it: …` and `apm-flow status` lists it, for a spawned worker whose process ended (`pid <n> gone`) and for any agent whose report is posted but not recorded (`report posted`); the overseer records it with the printed `report parse` command and routes it by the table. A failed GitHub call is "not known": it closes nothing.

`apm-flow spawn` (an overseer starting a worker from the shell) records its worker the same way and adds ` · pid:<pid>` to the running line. A running line whose pid no longer runs on this machine is an ended agent: `apm-flow watch` returns `agent ended: <ref> <role> (pid <pid>); record it: apm-flow report parse …` and `apm-flow status` lists it, until `report parse --record` replaces the line (a missing report records `invalid`, so it is not reported again; when the command carries `--agent` and `--provider`, the report is missing or `needs-user`/`failed`, and the worker's log ends in a rate limit, that provider also gets a runtime cooldown, as after a dispatched run). Lines without a pid (subagents) are never judged by process.

When the overseer starts or calls back an agent, `apm-flow report start --issue <n> --role <role> --agent <id> [--provider <name>]` writes the same line with `running -> report`; the agent's report then replaces it. A line that is `invalid` or `stuck` for the same agent id is left as it is, so a resend does not reset the miss count; a different id (a replacement) starts a fresh line. Both commands change `agents.md` under a mutex in the state directory and replace it atomically; a new overseer claim moves it aside under the same mutex. A report that names no issue (the verifier's, on a PR) is recorded on the issue's line when `--issue` or `--number` gives it, so `report parse --pr <n> --number <issue> --record` replaces the verifier's running line. Without either, the issue is taken from the PR's agent branch (`branchPrefix<n>`).

An invalid report is recorded as `invalid -> resend` the first time and `stuck -> maintainer` the second time (exit code 3). Once stuck, further misses keep it stuck. Recording an invalid report needs `--role` and the number it belongs to: `--issue`/`--pr` (which read GitHub), or `--number <n>` for a message on stdin; otherwise the command refuses, so one agent's miss never lands on another's line. Pass `--agent <id>` once to keep the agent's id, and `--provider <name>` (a `dispatch.providers` entry such as `claude` or `agy:gemini`) once to keep the provider it runs on; later entries for the same line keep both (the provider only while the id stays the same). The APM board reads this file (and archived `previous/*/agents.md`) on the same host to show each PR's current and past agents, with the provider's avatar.

`--issue <n>` reads the issue and its agent PR (branch `<branchPrefix><n>`), so a report posted on the PR is found either way. Reports count only from maintainers, or from bot accounts with `identity: app`.

When a headless run ends in `failed` or `needs-user` and the agent posted no blocker comment, the dispatcher posts an `apm:needs-user` comment (**Reason**, **Needed**) before setting `Blocked`, so a maintainer's reply resumes the phase.

## Routing

The overseer follows this table. It is generated from `ROUTES` in `workflow/lib/report.mjs`, and a test checks that this copy and the one in the apm-overseer skill match it.

| Role | Status | Next | Overseer action |
|---|---|---|---|
| implementer | `awaiting-approval` | verify | Dispatch the verifier on the PR (the PR's own verifier if it has one). |
| implementer | `design-review` | maintainer | Tell the maintainer the design draft PR waits for them. |
| implementer | `split` | dispatch | Run `apm-flow pool` and dispatch its items up to the cap; an item marked `(from Backlog)` goes through `apm-flow promote <n>` first. |
| implementer | `needs-user` | maintainer | Put the issue in Blocked if it is open and not there yet (`apm-flow issue-state <issue> Blocked`, and `apm-flow pr-label <pr> Blocked` for its open PR), then pass `needs` to the maintainer verbatim (implementation question). |
| implementer | `failed` | retry | Call the same agent back once to continue from its checkpoint. A second `failed` from it: mark it stuck and tell the maintainer. |
| verifier | `pass` | maintainer | Post the report on the PR. If the PR is not a draft, its head is still the commit the verifier checked, no implementer is running for the issue, and the issue or the PR is still in `Working` (a revise left it there), move that one to `PendingReview` (`apm-flow issue-state <n> PendingReview` for the issue, `apm-flow pr-label <pr> PendingReview` for the PR). Then tell the maintainer the PR is ready for their approval. |
| verifier | `fail` | implementer | Post the report on the PR, then call the PR's implementer back: "Fix every blocking item and nit in the latest apm:report comment on the PR." |
| verifier | `needs-user` | maintainer | Put the issue in Blocked if it is open and not there yet (`apm-flow issue-state <issue> Blocked`, and `apm-flow pr-label <pr> Blocked` for its open PR), then pass `needs` to the maintainer verbatim (the verdict needs a decision). |
| verifier | `failed` | retry | Call the same agent back once to continue from its checkpoint. A second `failed` from it: mark it stuck and tell the maintainer. |
| lander | `done` | none | Run `apm-flow audit`; the issue is done. |
| lander | `awaiting-approval` | verify | The lander changed the PR after approval, so the approval no longer counts. Dispatch the PR's verifier again; the maintainer approves anew. |
| lander | `needs-user` | maintainer | Put the issue in Blocked if it is open and not there yet (`apm-flow issue-state <issue> Blocked`, and `apm-flow pr-label <pr> Blocked` for its open PR), then pass `needs` to the maintainer verbatim (landing needs approval or a decision). |
| lander | `failed` | retry | Call the same agent back once to continue from its checkpoint. A second `failed` from it: mark it stuck and tell the maintainer. |
| planner | `planned` | dispatch | Run `apm-flow pool` and dispatch its items up to the cap; an item marked `(from Backlog)` goes through `apm-flow promote <n>` first. |
| planner | `needs-user` | maintainer | Put the issue in Blocked if it is open and not there yet (`apm-flow issue-state <issue> Blocked`, and `apm-flow pr-label <pr> Blocked` for its open PR), then pass `needs` to the maintainer verbatim (scope decision). |
| planner | `failed` | retry | Call the same agent back once to continue from its checkpoint. A second `failed` from it: mark it stuck and tell the maintainer. |
| deployer | `succeeded` | none | Deployment succeeded; report the result to the maintainer. |
| deployer | `needs-user` | maintainer | Pass `needs` to the maintainer verbatim (deployment needs a decision). |
| deployer | `failed` | retry | Call the same agent back once to continue from its checkpoint. A second `failed` from it: mark it stuck and tell the maintainer. |
| setup | `ready` | none | Continue the loop. |
| setup | `needs-user` | maintainer | Stop the loop and pass `needs` to the maintainer verbatim. |
| setup | `failed` | maintainer | Stop the loop and tell the maintainer setup failed, with the summary. |
| any | missing or invalid block, first time | resend | Ask the agent once: "Resend only your apm-report block." Do not open its transcript or the diff. |
| any | missing or invalid block, second time | maintainer | The agent is stuck. Tell the maintainer; do not fill the gap yourself. |

Any doubt about the quality of a result is not in the table on purpose: the overseer dispatches the verifier and routes its report.

## Anchoring the overseer

- `apm-flow status` and every `apm-flow watch` return start with a three-line reminder: orchestrate only; read agents only through `apm-flow report parse`; doubt goes to the verifier.
- `agents.md` stays one line per agent, so the overseer's view of the work is a short ledger, not a history.
- **Optional hard boundary (Claude Code only).** `apm-flow hooks install --provider claude` registers a PreToolUse hook (`workflow/hooks/overseer-guard.mjs`). In a session started with `APM_ROLE=overseer`, it denies Edit, Write, MultiEdit and NotebookEdit, Bash commands with `gh pr diff`, `git diff`, `git show` or `git log -p` (with any git global options), and reading agent transcripts, task output files or apm-flow run logs. The denial message points to this table. Tool calls made inside subagents are not affected (their hook input carries an `agent_id`). Agent CLIs the overseer starts from the shell must run with `env -u APM_ROLE`; `apm-flow dispatch` removes it for the agents it starts. Providers without such hooks rely on the envelope and the table, which are the cross-provider part.

## Reports to the maintainer

The overseer reports in a fixed template, in `report.language` from `.github/apm.yml` (default `en`). Only the labels are translated:

```
[apm] overseer · <owner/repo> · <running>/<cap> running

Needs you
- #12 Export button — PendingReview — maintainer
Done
- #9 Fix login redirect — merged and deployed — none
Running
- #14 Search filters — Working — implementer
Stuck
- #15 Upload limit — no valid report twice — maintainer
```

Sections come in this order and are left out when empty. One line per item: `#n title — state — next owner`. Verdict details stay on the PR; the report links nothing else.
