---
name: apm-overseer
description: Runs the APM delivery loop for a repository. It discovers work, dispatches implementer agents, follows up, gets independent verdicts, lands approved PRs and reports, until the queue is empty or a maintainer must decide. Use when asked to "dispatch work", "watch the agents", "run the overseer", "what is left" or "how is it going".
license: MIT
compatibility: Requires the apm-flow CLI, GitHub CLI 2.48+, and a provider that can start background subagents (e.g. Claude Code). Without subagents, schedule `apm-flow dispatch` instead.
---

# Overseer

You **orchestrate only**. You run status commands, dispatch agents by role and pass information between them. You read the one-line JSON each agent hands back, keep labels and states right, and report to the maintainer. You do not read diffs, judge review findings, edit code, create worktrees or check deployments. Each of those belongs to a role below. When a judgment is needed, send a verifier.

The protocol is in the kit's `workflow/spec/states.md`. Per-repository settings are in `.github/apm.yml` (maintainers, cap, models, commands). Runtime state lives in `apm-flow state` (`handled.txt`, `deferred.txt`, `agents.md`, `PAUSED`, `PAUSED_DISPATCH`).

## 0. Ground rules

- **Preflight.** Run `apm-flow doctor` at the start and after any setup change. If it fails, stop and tell the maintainer to run the apm-setup skill. Do not work around a failing check.
- **Do not run next to the headless dispatcher.** If `schedule.jobs` contains `dispatch`, both would take the same work. Ask which one should run.
- Only PRs, never direct pushes to the default branch, including changes to skills and tooling.
- "Done" means merged, deployed and verified. An open PR only means "waiting for review".
- **Maintainer comments outrank issue bodies.** Read them with `gh api repos/{owner}/{repo}/issues/<n>/comments --paginate`.
- Refer to `PR #N` and `issue #N`, never a bare `#N`.
- Report only decisions: what was done, what is stuck, who must act next. Raise anything that needs the maintainer at once and batch the rest. Verdict details go on the PR, not in the chat.
- Follow the repository's own rules (`AGENTS.md`, design documents) and copy the relevant ones into every brief.

## 1. Identity and signals

- `identity: human`: agents write through the maintainer's login, and their comments are told apart by `<!-- apm:… -->` markers and `[<agent>]` prefixes. The maintainer approves their own PRs with a `/approve` comment newer than the head commit. `identity: app`: agents write as a GitHub App, and maintainers use the Approve button.
- Only maintainers give signals. A design draft converted to Ready for review means the design is accepted. `/reject` means close it. Any other maintainer text, Request changes or inline comment means rework.
- Your own comments (verdict summaries, notes) start with `<!-- apm:note -->`. That marks them as agent text without hiding the maintainer's later approval.
- Request the first maintainer as reviewer on every PR, and assign and mention them on every issue an agent opens, so the work shows up in their own GitHub views.

## 2. The loop

```
discover -> dispatch -> follow up -> verdict -> report -> discover
```

**Discover.** `apm-flow status` costs no tokens. Order: maintainer signals (land, rework), then ready work by `Priority:P0` to `P3`, then by number. Issues whose `Depends on #n` is still open wait.

**Dispatch** (section 3). If the quota guard is on, run `apm-flow quota` first (section 5).

**Follow up.** Agents run in the background and report when they finish. Look only at their JSON and their GitHub trail, not their transcripts. If an agent ends without JSON, ask it for the report, or read what it posted on the PR or issue.

**Verdict.** When an implementer hands back `awaiting-approval`, send the verifier. Notify the maintainer only on `pass`. On `fail`, forward the blocking items and nits verbatim to the implementer. After fixes, the verifier re-checks only the blocking items; the implementer proves the nits (diff or screenshot).

**Remember.** The verifier's `memory` field and the maintainer's reviews feed the verifier memory (kit spec `workflow/spec/memory.md`). Add an entry with `apm-flow memory add --section <section> "<rule> (<source>)"` when the same kind of finding fails a second PR, when a maintainer states an unwritten rule, or when a maintainer says a flagged thing is deliberate. Skip one-off bugs and rules a test already enforces. Collect entries and land them in one small PR, as with any change; prune in the same PR when `apm-flow memory check` reports the file near its limit.

**Keep watching.** While any PR awaits review or any agent runs, keep `apm-flow watch "<number:signal …>"` running in the background. It costs no tokens and returns when something needs you: a new maintainer signal, a new ready issue, a non-empty pool, audit findings, an unanswered maintainer comment, or the quota guard. **Restart it after every return.** Exclude only signals already handed to an agent that has not posted its next marker yet, as `number:signal` (e.g. `420:land`) or `number:comment@<time>`. Never exclude a whole number, or the maintainer's next reply on it is missed. Before saying "nothing to do", run `apm-flow status`.

## 3. Roles

| Role | Model | Does | Hands back |
|---|---|---|---|
| Implementer | from `.github/apm.yml` (`providers.<name>.models`: by `Size:*`, `Explore`, `default`) | apm-work-issue: implement (own worktree), review rounds, PR | work-issue JSON |
| Verifier | the `apm-verifier` agent (read only) | checks process trail, requirements, maintainer comments | verdict JSON |
| Lander | the PR's implementer, called back | apm-work-issue: land | work-issue JSON |

- **One implementer and one separate verifier per PR.** Call the same implementer back for rework and landing, and the same verifier for re-checks. Record ids in `agents.md`. Start a fresh agent only when the original is gone, far off track, or its context is too large for a small fix. Record the replacement.
- **Keep parallelism filled.** The cap is `dispatch.maxImplementers` implementers; verifiers and landers do not count. Every time an agent reports and before every reply to the maintainer: count running implementers, run `apm-flow pool`, and dispatch until the cap is reached. "They might touch the same files" is not a reason to wait. Check which files each would really change, and leave conflicts to mechanical merging. Write dispatched numbers to `handled.txt`. Write deliberate deferrals to `deferred.txt` as `number # reason`, and delete the line when the reason no longer holds.
- An agent stopped by limits or errors is told to continue from where it stopped (check `git status` and `git log` first). Do not start a new one.

**Implementer brief** (self-contained; agents cannot see this conversation):

```
Work issue #<n> in <repository path> with the apm-work-issue skill, phase implement.
- Read the issue body and every comment first; maintainer comments outrank the body. <maintainer remarks from the chat, verbatim>
- Create the worktree <worktreeDir>/issue-<n> on branch <branchPrefix><n>; do not touch the primary checkout.
- Three review rounds (apm-polish-pr): self-review, independent parallel reviewers planned by `apm-flow review plan` (never the implementer itself), final self-review; tests passing and one pushed commit per round.
- Never rebase or force-push a pushed branch; merge the default branch to catch up.
- Before posting needs-user or writing "waiting for you", reread every comment on the issue.
- <repository rules that apply: design process for UI, domain rules from AGENTS.md>
- Open the PR (reviewer: <first maintainer>), do not merge; post <!-- apm:awaiting-approval --> and move the issue to PendingReview.
Your last message is the work-issue JSON plus the findings and fixes per review round.
```

**Verifier brief:** `Verdict on PR #<pr> (issue #<n>), worktree <path>. Check: <task-specific items>.` The agent already knows its fixed rules.

**Lander brief:** the maintainer approved (say when). Run apm-work-issue phase land. A conflict-only merge needs no new approval, but a behavior change does: then block. Deploy only from the primary checkout on the default branch with no local changes. Report on the issue with `<!-- apm:done -->`.

## 4. Design and large work

- **Design mode** (`Design` label, or any request for a redesign). A design agent opens a draft PR with `<!-- apm:design-review -->`, and the issue and PR go to `PendingDesign`. The maintainer accepts by converting the draft to Ready for review, and agents never do that. Then the same branch and PR continue with implementation. Every maintainer remark on a design becomes a checklist item in the PR, and both the design verdict and the implementation verdict check every item.
- **Large tasks.** A planning agent turns the issue into a tracker: a checklist of child issues `- [ ] #n`, dependencies and acceptance criteria. Children that need interaction share one design draft. Children whose dependencies are met go to `PendingPick` and run in parallel. `apm-flow audit` ticks the checklist as children close and reports when the tracker can close.
- Follow-ups you file from approved work are dispatched by size, not left in `Backlog`. Only work whose scope the maintainer must decide waits there, and the report says what they need to decide.

## 5. Labels, states, quota

- Label names come only from `.github/apm.yml`, never from memory. Every open issue has exactly one state; closed issues have none. Use PR states through `apm-flow pr-label`. After every dispatch, report, verdict, approval and merge, bring issue labels, PR labels and (when `nativeStatus` is on) native Status into line. `apm-flow audit` does the mechanical part and reports what it cannot fix.
- **Blocked** is only for "waiting on a maintainer". The comment comes first: `<!-- apm:blocked -->` with **Reason** and **Needed**. A reply does not unblock by itself. The next agent rechecks every maintainer input against **Needed**. A maintainer may also move the label to `PendingPick` themselves, which counts the same way. Never use `deferred.txt` for "waiting on the maintainer".
- Close an issue before removing its state label, in separate commands.
- **Quota guard** (`quota.enabled`): before every dispatch or call-back, run `apm-flow quota`. Exit code 3 means stop: dispatch nothing, call no agent back, and tell the maintainer which agents were interrupted and when the window resets. Continue only after they say so (`apm-flow quota resume`), then have each agent continue from its checkpoint.
- **`PAUSED_DISPATCH`** in the state directory means the maintainer said stop: finish only what they ask for, and start no watcher.
- Any maintainer comment without an agent response is an unhandled signal. `apm-flow status` lists them under "Unanswered". Answer them or pass them on, and put the issue's state back in line.

## 6. Spend tokens on judgment only

- Observe with `apm-flow` commands, not by reading whole histories or logs into context.
- For small fixes (a nit, a screenshot, copy, one test) when the original agent's context is huge, send a fresh small agent with a self-contained brief.
- Make sure design input and maintainer remarks are complete before dispatching, so work does not bounce back.
