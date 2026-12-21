# The workflow in detail

[README.md](../README.md#how-a-change-ships) shows how APM coordinates delivery as a technical program manager. This guide covers the handoffs, checks, merge gates, and recovery rules that keep work moving. The full protocol is in [workflow/spec/states.md](../workflow/spec/states.md).

## Planning and splitting

Every issue is planned before implementation starts. The engine starts a planner (`apm-plan-issue`) for each `Ready` or `Backlog` issue that lacks a current plan.

- **Plan contents:** The plan is posted on the issue and names the goal, scope, non-goals, files, risks, acceptance criteria, size (which sets the `Size:` label; the plan's size replaces a label that no one changed while the planner worked), and how many independent reviewers the change gets.
- **Splitting large issues:** An issue too large for one PR is split into child issues. The engine files them from the plan in the parent's state (no second approval needed), links them as GitHub sub-issues with native "blocked by" dependencies, and starts them in dependency order. When the last child merges, the engine closes the parent.
- **Dependencies:** The engine reads GitHub's native "blocked by" relation first, and falls back to `Depends on #<n>` lines in the body only when an issue has none.
- **Bug plans:** A plan for a `Bug` issue must name the deterministic check (`lint`, `type`, `test`, `doctor`, or `api`) that would have caught the bug, or explain why none would. The engine re-plans a `Bug` plan that omits this.
- **Freezing:** No implementer starts without a plan. A maintainer comment or body edit before the implementer starts triggers a re-plan; after implementation starts, the plan is frozen ([states.md](../workflow/spec/states.md) §1.2).

## Implementation, self-review, and reviewers

- **Self-review:** When `selfReview.enabled` is `true`, the implementer runs `ponytail-review` before every handover to the verifier on only what changed since its previous handover (the whole PR on the first handover), fixes what it finds, then pushes and hands over. When `selfReview.enabled` is `false`, this step is skipped.
- **Independent reviewers:** Planned reviewers are optional and read-only. The engine starts them once per PR on its first head and sends all findings to the implementer in one turn; the implementer addresses every finding. No verifier starts until every planned reviewer reports, unless you approve the current head, which skips missing reviewers (the board shows `Reviewer x/y`). A missing reviewer gets one more try when the PR gets a new head, and a stall card opens again if its card was closed; a manual retry keeps the reviewer's scope.
- **Local tests and CI:** The implementer runs typecheck and related tests before each push, and the full test suite before each handover, recording commands, results, and head SHA in the PR body. It never waits on CI. GitHub CI judges every push; when a check fails on the current head, the implementer fixes it (`gh pr checks <pr>` and `gh run view <run id> --log-failed`).
- **Revising:** A revise turn moves the PR to `Working`, then the implementer moves the issue and PR back to `PendingReview` (or `PendingDesign` for a design draft). For a non-draft PR, the supervisor also restores `PendingReview` after a verifier pass on the current head if the implementer did not.
- **Review requests:** Agents name the first entry of `maintainers` as reviewer when creating a PR, drafts included (`gh pr create --reviewer <login>`), and verify GitHub recorded it; any refusal is explained in the PR body. The `apm:awaiting-approval` marker (valid anywhere in leading marker lines, for example after `<!-- apm:report -->`; [states.md](../workflow/spec/states.md)) signals readiness. With `identity: human`, GitHub refuses self-review requests, so you use `/approve`. Because your review removes your request, the agent restores it whenever the PR waits on you again.

## Verification and verdicts

**What the verifier checks.** The verifier checks process compliance only ([apm-verifier](../agents/apm-verifier.md)):

- Every maintainer comment is carried out.
- Every acceptance criterion is covered in the PR table, and departures are explained.
- Every planned reviewer returned (or was skipped by your approval), and each finding is fixed or answered with evidence. The verifier traces each reviewer finding to the final commit, fix, and recorded check—a table entry alone is not proof, and missing or weak evidence goes back to the implementer.
- When `selfReview.enabled` is `true`, a self-review is recorded for the range since the previous handover (`ponytail-review` verdict quoted as Must fix, Should fix, and Nit, not just "nothing to fix") and `ponytail-review` is loaded. When `selfReview.enabled` is `false`, neither is required.
- Local test commands and results are recorded for the head.
- Repository rules are checked independently of plan non-goals: if a user-visible PR misses a required docs or spec update, the verifier blocks it even when a plan non-goal excluded it, unless a maintainer comment explicitly waived it. It does not flag a non-goal violation when the diff satisfies a repository rule recorded in **Deviations from the plan**.

The engine gives the verifier the handover range, the reviewer count and the answered maintainer decisions of the PR and its issue. The verifier does not ask again a question that an answered decision covers, unless the facts changed. The verifier runs no tests and does not judge code quality, test coverage, or CI.

**Verdict labels.** The verifier runs read-only on an engine-prepared detached checkout pinned to the expected PR head and returns its report directly in its final message without fetching, switching commits, or writing files. When the engine publishes the report, the workflow sets `Verdict:Pass` or `Verdict:Fail` and removes the other. A verdict holds only for the commit named in `head`:

- A push clears it: `apm-flow pr-label` (after every push) and `apm-flow verdict <pr>` clear it. `apm-flow verdict` with no PR re-syncs every open PR carrying a verdict label to catch out-of-band pushes.
- A late report for an older head never sets a verdict label.
- If a verifier `pass` (or moved-head `failed` report) has disagreeing admission target head, reported head, and live PR head, the engine does not publish `Verdict:Pass`. It refreshes the snapshot, schedules at most one eligible re-verification for the current head, and surfaces a persistent mismatch as an explicit stall (`verifier-mismatch:pr-<pr>`).
- A verifier `needs-user` sets neither label. Every verifier report carries `head`, and a report counts only for that head. A `needs-user` question holds only its own head. After the maintainer answers it, the PR waits for the new verifier run and does not ask again.
- A draft PR has neither label, and a design draft's verdict no longer counts once the draft is accepted.

To turn off verdict labels, remove both labels from `labels` in `.github/apm.example.yml`. The board then shows no shield and places PRs without verdicts ([board.md](board.md)); existing labels on GitHub stay until you delete them.

**Skills evidence.** The engine records the skills each run loaded (a `Skill` call, or an agy read of a `SKILL.md`). `apm-flow skills check <pr> [--json]` lists the writing, design, and self-review skills the PR requires (from `docSkills`, `designSkills`, `selfReview.enabled`, and the changed files), those the issue's implementer runs loaded, and the missing ones with reasons; a skill that is not installed is never missing. The implementer prompt names the configured, installed skill to load before the first edit, the handover names the skill used (or the reason there was none), and the verifier prompt carries the same check: a missing skill is a blocking issue that names it ([report.md](../workflow/spec/report.md)).

**Verification artifacts.** A PR that changes a path under `verification` (`paths`, `artifact`, `command` in `.github/apm.example.yml`) must include that entry's artifact in a `Verification: <name>` section of the PR body. `apm-flow artifacts <pr>` reads entries from the base branch and lists missing or empty sections; the verifier counts each line as blocking ([report.md](../workflow/spec/report.md)). For APM's own `client/**` entry, `npm run screenshots` renders the client in Chrome on fixture data (`--height <px>` for taller views, `--open <label>` to click a control by accessible name); the implementer captures before and after screenshots, captions them with names from the [board feature map](board-feature-map.md) (`View › Name`, see [board.md](board.md#feature-map)), and embeds both in the PR body.

**Corrections.** When a PR answers a maintainer comment, verifier fail, or reviewer finding, the **Corrections** and **Reviewer findings** tables must name the check (`lint`, `type`, `test`, `doctor`, or `api`) that now catches that mistake, or explain why none is possible. `apm-flow corrections <pr>` validates the tables and the verifier counts every listed problem as blocking ([report.md](../workflow/spec/report.md)).

**Intake request validation.** `apm-flow request check` validates an intake draft against the repository config (`labels`, `issueTypes`, and `intake`). It accepts `--file <path|->` (JSON) or flags (`--title`, `--body`, `--type`, `--state`, repeatable `--label`, `--json`). It exits 1 when the draft has a validation error. `apm-flow request verify <n>` reads issue `#<n>` back from GitHub and compares the observed native type, state, priority, and requested links (`--parent`, `--milestone`, `--project`, `--depends-on`) against the requested values. It exits 1 on any difference and never reports a requested value as observed. Both commands are read-only (`read`, `gh-read`) and available to all roles.

## Design review

Design review happens on the draft PR's description ([design-review.md](../workflow/spec/design-review.md)). For the first review and every revision of a `Design` draft:

- The design agent puts labeled **Before** and **After** screenshots of the same views and states, at comparable viewport sizes, in the draft PR's description, naming the commit they were taken at.
- Screenshots are pushed to the `pr-assets` branch under `pr-<PR number>/` and embedded by URL so they render inline without adding screenshot files to the PR diff.
- GitHub's `gh --attach` refuses GitHub App tokens, so App agents cannot use it. If pushing to `pr-assets` fails, the agent blocks and asks you instead of committing images to the PR branch.
- When the Figma MCP server is set up ([figma-design-review.md](figma-design-review.md)), the agent also creates a Figma file by the free HTML path (Capture, or a `send_code_to_figma` HTML import of the screenshot renderer's page as a code layer; no generative or read-metered tools) and links it beside the comparison. A static HTML prototype in the diff (for example `docs/design/*.html`) is an import source too. The description writes `Capture: none` with the path tried and the reason only when that path failed or Figma is not set up; `apm-flow artifacts --design` checks the line (and `work handback` checks any `Capture:` line it finds).
- Before accepting, verify in the rendered description that both images render and match the current proposal, and that the Figma link or reason is present. A verifier on a design draft checks the same.

## Maintainer signals and merging

Only maintainers give signals: an Approve review on the newest commit, `/approve` on their own PR after the newest commit, `/reject`, or any other review comment (rework). An approval covers only the commit it was given on; any newer commit needs a new approval. Agent comments carry `<!-- apm:… -->` and `[<agent>]`, so they never count as signals.

**Engine merge loop.** The APM engine runs inside Paseo: it starts implementers, dispatches a read-only verifier once a handed-over head's checks are green, and merges the PR itself after approval. No agent merges.

1. The engine merges when you approved the exact current head, the verifier passed it (or you approved without a verdict), and every check is green. Running checks make it wait ([merge.md](../workflow/spec/merge.md)). A PR outside the agent branch scheme that closes an issue normally needs a verdict, but a `Manual` PR, or one that closes only `Manual` issues, merges on your approval alone; a verifier `fail` still holds it.
2. A head behind the default branch is never merged on old CI: the engine asks GitHub to merge the default branch into the PR branch (merge commit, no rebase) and waits for CI on the new head. Your approval and the verifier's verdict carry over only when the new head is GitHub's own verified merge of the approved head with the default branch; any other new head needs a new approval.
3. The engine squash-merges pinned to that head, deletes the branch, closes the issue, clears labels, collects verifier lessons, and archives the implementer.
4. A merge GitHub refuses (conflict or out-of-date branch) returns to the implementer with GitHub's message; it merges the default branch, and the new head is verified and approved anew. A conflict seen in the snapshot sends the same `sync-main` text. The text says: merge, never rebase or force-push. It also lists the merge handover: a Self-review entry whose range ends at the merge head, with the `git show --remerge-diff` result of the merge commit; the full suite run on the merge head, with the local test record naming that head; and Verification artifacts that cover that head. The verifier checks the recorded remerge-diff result. Only the implementer runs the command.
5. The merge runs no deploy or post-merge steps; it records a `merged` event for downstream flows.

The engine routes every agent by its report envelope and a fixed table ([report.md](../workflow/spec/report.md)). Anything no rule settles becomes a decision request for the supervisor ([supervisor.md](supervisor.md); engine core and stats in [running-agents.md](running-agents.md)).

**Merging by hand.** `apm-flow merge <pr>` runs the same gate, merge, and cleanup from your session using the bot identity. A ready, same-repository PR targeting the default branch without an issue branch uses the same gate; if GitHub refuses it, it moves to `Blocked`. After you update the branch and approve the new head, the engine lifts its own `Blocked` (a human-set `Blocked` stays) and merges on the next tick. On such a PR, a plain comment after approval does not hold the merge, but a change request or `/reject` does.

## Orphans and cleanup

Orphans are leftover worktrees, local branches, agents, Paseo workspaces or projects, run checkouts, or request folders not claimed by any open issue, running run, or live request. They appear in `apm-flow doctor` (`orphans`) and on the board's APM panel with path or id, size, and age.

- A run's checkout and workspace are not reported while the engine keeps them or in the first 10 minutes after the run ends.
- `apm-flow cleanup --orphans` removes orphans, requires a fresh engine snapshot (at most 10 minutes old), and skips anything with uncommitted changes, unpushed commits, or a running agent (printing why and exiting 1).
- A branch whose PR was squash-merged is removed when its tip is inside the merged PR's head; commits after that head or a failed lookup keep it. Pass `--force` to remove those too.
- Worktrees APM did not create are listed as "not APM's" and are never touched. See [engine.md](../workflow/spec/engine.md).

## Throughput

### Repository snapshot

The README snapshot counts merges in public GitHub history for the half-open interval `2026-12-04 14:00 UTC` to `2026-12-05 14:00 UTC`: 51 merged PRs, 41 authored by the APM GitHub App. Because the window counts by merge time, it includes PRs opened earlier. App authorship identifies who opened a PR; it does not attribute work to one provider or establish quota used. Examples include [provider quota fallback](https://github.com/Frees0u1/apm/pull/93), [deferring watch signals](https://github.com/Frees0u1/apm/pull/113), and [design review screenshots](https://github.com/Frees0u1/apm/pull/121).

Reproduce the count:

```sh
gh pr list -R Frees0u1/apm --state merged --limit 150 \
  --json author,mergedAt --search 'merged:2026-12-04..2026-12-05' \
  --jq '[.[] | select(.mergedAt >= "2026-12-04T14:00:00Z" and .mergedAt < "2026-12-05T14:00:00Z")] | {merged: length, appAuthored: ([.[] | select(.author.login == "app/apm-bot-frees0u1")] | length)}'
```

### Estimating your own throughput

Divide the cumulative agent time your account can sustain by the agent time spent per merged PR (implementation, review, verification, and rework). The README example uses six agent-hours and 45–90 minutes per PR, implying 4–8 small PRs before bottlenecks such as CI queues or approvals. It assumes the same effective budget for any provider and makes no claim about subscription entitlements. Compare [local usage statistics](running-agents.md) with actual merges; local coverage varies by provider and launch mode.

## Session recovery

### Quota waits and handoff

When a provider reports an explicit quota failure, the run enters **Waiting for quota** (`suspended`, `queued: quota`):

- It keeps its original run, agent, workspace, and target, frees its execution slot, sends 0 re-asks, opens no decision, and writes nothing to GitHub.
- Paseo's structured `turn_failed` signal (`provider`, `code`, `diagnostic`) is checked first, then the failed turn's durable timeline error, quota-induced `failed` reports whose text starts with the provider banner, or anchored current-turn assistant quota banners. Generic throttling, network errors, and assistant prose do not count as quota exhaustion.
- The rejected pool enters a provider-scoped cooldown for new work (an explicit Resume can still try that pool). Once the reset/cooldown elapses or fresh usage confirms availability, the engine resumes one probe run per pool on its original `agentId` and `providerSessionKey` without switching models or spawning replacements.
- Maintainer pauses default to `--auto-resume` (`--no-auto-resume` to opt out) and lift automatically when observed quota exhaustion recovers.
- Weekly quota exhaustion: when a guarded provider reports its weekly window at 100%, APM pauses that provider until its reported reset even if the session window has capacity. Below 100%, the weekly threshold remains an advisory decision. Unknown usage does not clear an existing quota pause.
- Engine pause: when every provider of the active profile is out of quota, the engine pauses itself (no new work, no planning, no Backlog promotion, no supervisor messages). Runs in progress finish, and approved PRs still merge. The pause lifts when one provider has quota again, or at the earliest reset. To lift it sooner, use the engine control on the board or run `apm-flow resume`. The engine then does not pause itself again before that reset time.
- A quota wait is never a stall, and the engine never moves the work itself. A run that waited 2 hours while another provider of its role has quota opens one **Quota wait** card in **Needs you**: **Move to <provider>** or **Wait for <provider>**. You can also press **Hand off** on the board or run `apm-flow engine handoff <run> [--to <provider>]`: an implementer's issue moves to that provider and continues there; other roles start a fresh run there. Only you hand off; the engine and supervisor wait.
- A run waiting for a provider that the active profile dropped (with no `drain` entry) gives way at once instead of waiting: an implementer's turn goes back to its issue and opens a **Move to another model** card; another role's run is lost and its **Stalled** card names the provider. A move cancels every waiting implementer run of the issue.
- If a quota-suspended verifier or reviewer targets an obsolete or unverifiable PR head, the engine supersedes it (cancelling the stale run with preserved evidence and retargeting any reviewer slot to the current head) even while quota is unavailable, schedules at most one eligible fresh run for the current head, and dismisses obsolete stall decisions once recovery is queued, in-flight, or complete—while respecting `Manual`, runtime holds, and unresolved current-head failures.

### Bound implementer sessions, budgets, and cleanup

- **One session per issue:** Each issue has one implementer session bound to its starting model until merged or closed. Switching to a profile that drops that provider turns it off until a profile uses it again; use `apm-flow profile use <name> --drain` (or `apm-flow profile drain <provider> --yes`) to let it finish current work first.
- **Follow-ups and recovery:** Verifier fails, red CI on the current head, maintainer comments, refused-merge syncs, and reviewer findings all go to the same session as new turns (concurrent follow-ups merge into the next turn; older-head follow-ups are dropped). A worktree left detached at its branch tip with no changes is reattached automatically. If the session is gone or its permission mode cannot match the current policy, the issue stalls and asks you; your `retry` starts a replacement on the same model (forking the old conversation when supported, else reading GitHub). A stall caused by a temporarily unavailable session lifts itself once the session can take a turn again.
- **Start retries:** A worker start can fail for a short time when the connection to the Paseo host drops (for example `Transport closed (code 1006)`). The engine retries the start itself, up to `engine.startRetry.count` times (default 2). It waits 30 seconds before the first retry and 120 seconds before the second. It retries only after the host answered a list request. After the last retry fails, the engine waits one more delay and checks that Paseo did not create the agent anyway. It adopts an agent it finds. A stalled card opens only when none exists, and the card lists every error. An error that is not a connection error, and a failure after the worker started, still stall at once. When 3 different runs fail to start in 10 minutes (`engine.transportFault`), the engine opens one **Paseo connection** card in place of one stalled card for each run. The card asks you to reload the plugin (`paseo plugin reload apm`) when no implementer is active. The engine never reloads it. **Reloaded: retry the held starts** is yours only. The first start that works clears the card and retries the held starts once.
- **Turn and retry budgets:** Missing reports are re-asked in the same session up to twice. Exceeding budgets (3 CI fixes per head, 3 syncs after refused merges, 15 turns per issue; a retried turn after a lost session counts once), a `failed` report, a CI failure still red after a CI-fix turn, or an unconfigured pinned provider stalls the issue until your next comment or a `retry` decision. Verifier fails have no turn budget. When the verifier fails the same PR on more heads in a row than `verifier.failsTolerated` allows (default 2), the engine sends no more revise turns and opens a decision card on the PR. The card lists each failed head with the verifier's summary and the open findings. **Rework** sends the implementer back for one more round and starts the count again. **Approve anyway** is yours only: it records that the verifier failed the head and you overrode it, and the engine merges that head once the checks are green. **Hold** parks the issue. The supervisor may answer Rework and Hold. It may only recommend Approve anyway.
- **Slots and trackers:** `dispatch.maxOpenIssues` (default `2 × dispatch.capacity.implementer`) bounds active implementer issues; issues waiting on you, stalled, failed, or waiting on quota take no slot. Live runs waiting on a tool permission keep their `dispatch.capacity` slot; other `waiting` and `suspended` quota runs take none. After a `split`, the parent becomes a tracker, its session is archived once it has no open PR, it takes no slot, and it closes automatically once every engine-filed child closes.
- **End-of-issue cleanup:** On merge (and after the grace period on close without merge), the engine archives agents and Paseo workspaces, removes the worktree and planner/reviewer/verifier checkouts, and deletes local branches whose commits are on the remote or in the merged PR. It matches by Paseo labels (`apm.repo`, `apm.issue`), path, and run records. Anything with uncommitted or unpushed work is kept, shown on the board, and flagged by `apm-flow doctor`.
- **Paseo report collection:** The engine checks the active turn before treating idle as complete. A valid report is collected immediately; if both report sources are empty, the engine waits 30 seconds for the timeline and outbox to catch up before asking again.

### Interactive questions and stalls

- **Codex questions:** Answer the **APM decision card**. APM dismisses the duplicate Codex async prompt without selecting an option and delivers your decision through the normal follow-up.
- **Claude `AskUserQuestion`:** APM preserves the prompt, choices, descriptions, selection mode, and free-text option in **Needs you** and `apm-flow engine asks` (never auto-approving), and delivers your structured answer to Paseo once, keeping delivery failures visible and retryable across restarts.
- **Merged stage, issue still waiting:** When a PR with `Refs #n` merges outside APM and #n stays in `PendingReview` with no PR and nothing running, the engine opens a maintainer-only decision card: `accept` (the issue goes to `Ready` and a planner plans the next stage), `wait` (asked again after 7 days) or `close` (closes the issue as completed).
- **Stall decisions:** Every stall opens one decision of two kinds: **stalled** (`retry`, `fresh`, `hold`, `drop`, or `close`; the supervisor may answer a same-session or merge retry or a hold, while starting a new agent or dropping work is maintainer-only) and **implementer-handoff** (pick another provider's model or `wait`; maintainer-only). Each card shows the issue/PR, what failed, per-turn timing/error details behind **Details**, and what each option does. A `needs-user` report opens a maintainer-only `ask` card while keeping the current phase label (offering `None of these — Reply`, `Block (park)` and `Close issue as not planned`). The report can give short pros and cons for each option and the reason for its recommendation. The card stores them. Both cards on an issue offer **Close issue as not planned**. The engine then stops all work on the issue, closes its open PR with a closed note, deletes its branch and worktree, and closes the issue as not planned, the same as `apm-flow work close`. Only the maintainer can pick it. Inspect waiting runs with the Runs panel or `apm-flow engine status`, and quota with `apm-flow quota`.

### Waiting, holding, pausing, and closing work

- **Waiting on a signal:** An implementer, planner, reviewer, or verifier can wait without being blocked via a subscription to one of five signals: `main-green`, `issue-closed`, `pr-merged`, `pr-closed`, or `pr-ci-finished`. The engine parks a PR on `main-green` automatically when `main` is red and every failed PR check is also red on `main`. While waiting, the run takes no slot and appears under `Waiting on` in `apm-flow status`; a maintainer comment ends an implementer wait early.
- **Holding a stall:** Answer a stall with `apm-flow decide <id> hold --on <signal>[:<number>]` (for example `--on pr-merged:627` or `--on main-green`) so the hold lifts itself and retries once when the signal holds. A plain `hold` stays until `apm-flow hold release` (which does not retry).
- **Pausing work (`apm-flow work pause`):** `apm-flow work pause <issue> --reason "<why>" [--wait-for <issue>[,...]]` stops all runs on the issue and its PR at the next tick, archives agents, drops queued jobs, keeps the workspace and branch, and marks the issue `Blocked` with `apm:paused`. Without `--wait-for`, the pause is indefinite. With `--wait-for`, the engine releases the pause once every named dependency issue is confirmed closed as `completed` (never on missing, inaccessible, PR, or `not_planned` issues). Running an unconditional `work pause` upgrades a conditional pause to indefinite. `apm-flow work resume <issue>` (maintainers only) resumes in the same workspace and branch on a replacement session carrying the old conversation.
- **Closing work (`apm-flow work close`):** `apm-flow work close <issue> --reason "<why>"` (maintainers only; reason required) stops all runs, closes the PR with `apm:closed`, deletes its branch once GitHub shows the PR closed, removes the worktree and workspace (discarding uncommitted changes), and closes the issue as not planned. Unlike `drop`, nothing is kept.

### Engine state and GitHub privacy

- **Inspecting state:** `apm-flow state` prints the state directory. `apm-flow state export` prints all record kinds (v2 runs, events, signals, decisions, implementer bindings, reviews, other documents, and runtime config entries) as one JSON document ([engine.md](../workflow/spec/engine.md#storage-interface)).
- **GitHub publication privacy:** The report publisher, engine report collector, and common GitHub adapters scan outgoing text for recognizable local paths, machine names, local network addresses, and credentials. A match blocks publication with a category-only diagnostic; the engine sends that message back to the same session up to twice to strip the private detail before the run ends as `no_report`. The collector checks the exact comment body, so a refused report never reaches the publisher. These checks cannot verify screenshots, encoded content, or unknown formats—inspect artifacts locally before uploading.
