# The workflow in detail

The [README](../README.md#how-a-change-ships) shows how APM coordinates delivery as a technical program manager. This page covers the handoffs and checks that keep the work moving. The full protocol is in [workflow/spec/states.md](../workflow/spec/states.md).

Before asking for review, an implementer reviews its work in three rounds (a self-review, independent reviewers in parallel, whom it waits for, and a final self-review), then passes the CI gate: `apm-flow ci <pr>` waits until GitHub shows the commit just pushed as the PR's head and its checks are green. Red CI is the implementer's to fix. A revise moves the PR to `Working` while it runs, then the implementer moves the issue and the PR back to `PendingReview` (a design draft back to `PendingDesign`). For a PR that is not a draft, the overseer does it too after a verifier pass on the current head if the implementer did not.

Agents name the first entry of `maintainers` as reviewer when they create a PR, drafts included (`gh pr create --reviewer <login>`), and check that GitHub recorded it; a request GitHub refuses is explained in the PR body. CI and the `apm:awaiting-approval` marker, not the request, still say when a PR is ready (a marker counts anywhere in the comment's leading marker lines, for example after `<!-- apm:report -->`; [states.md](../workflow/spec/states.md)). GitHub never accepts a PR's author as its reviewer, so with `identity: human` a PR has no request and you use `/approve`. Your review removes your request, so whenever a PR waits on you again the agent restores it.

**Verdict labels.** The verifier stays read-only. When the engine publishes its report on the PR (the verifier only hands it back in its last message or its outbox), the workflow labels the PR `Verdict:Pass` or `Verdict:Fail` and removes the other. The report names the PR head it checked (`head` in the envelope, required on a pass or fail), and a label holds only for that commit:
- a push clears it: `apm-flow pr-label` (run after every push) and `apm-flow verdict <pr>` clear it. A push made outside the workflow (from the web, or a clone without `pr-label`) is caught by `apm-flow verdict` with no PR, which re-syncs every open PR that carries a verdict label;
- a late report for an older head never sets one;
- a verifier `needs-user` on the head, or one without a `head`, leaves neither label;
- a draft has neither, and a design draft's verdict no longer counts once the draft is accepted.

The board's Reviews tab places PRs by these labels ([board.md](board.md)). To turn it off, remove both labels from `labels` in `.github/apm.example.yml`: the workflow then sets none, and the board shows no shield and places PRs as before (the Revise column stays, empty). Labels already on the repository or its PRs stay until you delete them on GitHub.

**Design review happens on the draft PR's description.** For the first review and every revision of a `Design` draft, the design agent puts labeled **Before** and **After** screenshots of the same views and states, at comparable viewport sizes, in the draft PR's description. The description names the commit they were taken at. They are pushed to the repository's `pr-assets` branch under `pr-<PR number>/` and embedded by URL, so they render inline and the PR's diff carries no screenshot files just for review. GitHub's attachment upload (`gh --attach`) refuses GitHub App tokens, so agents writing as the App cannot use it; when even the push fails, the agent blocks and asks you instead of committing them to the PR's branch. When the Figma MCP server is set up and offers its zero-AI-credit Capture path, the agent also captures the running UI into Figma Design and links it next to the comparison; otherwise the description says why there is no link. Before accepting, check the rendered description: both images render, match, show the current proposal, and the Figma link or the reason is there; a verifier sent to a design draft checks the same ([design-review.md](../workflow/spec/design-review.md)).

Only maintainers give signals: an Approve review on the newest commit, `/approve` on their own PR after the newest commit, `/reject`, or any other review comment (rework). An approval covers the commit it was given on: any change after it, other than the lander's rebase and conflict resolution that changes no behavior, needs a new one. Agents mark their comments with `<!-- apm:… -->` and prefix them with `[<agent>]`, so they never count as signals. The full protocol is in [workflow/spec/states.md](../workflow/spec/states.md).

The APM engine runs the loop inside Paseo: it starts implementers, sends an independent read-only verifier, and starts a lander after approval. Landing takes the merge lock for the PR's base (`apm-flow merge-lock acquire --pr <n>`: one landing per base at a time, a second lander waits its turn), rebases the PR, waits for the checks, merges it, cleans up (remote branch, worktree, labels, the issue) and releases the lock ([landing.md](../workflow/spec/landing.md)). It never waits for other agents and runs no deploy or repository post-merge steps; the engine records each merge as a `merged` event that a separate flow can follow. The engine routes every agent by its report envelope and a fixed table ([report.md](../workflow/spec/report.md)); what no rule settles becomes a decision request for the overseer, an agent that only judges and never reads diffs or transcripts ([overseer.md](overseer.md)).

**Landing.** The engine lands only agent-branch PRs on approval. A ready, same-repository PR targeting the default branch without an issue branch is merged by the maintainer; `apm-flow start lander <pr>` starts a lander for it by hand, which rebases in a separate worktree, gates the new commit on CI and reports on the PR.

**Pause, resume and close one piece of work.** `apm-flow work pause <n>` stops what runs on an issue and its PR now and starts nothing new (paused hold, dropped queue, live runs cancelled with agents archived but workspaces kept, issue and PR to `Blocked` with `paused by <who>: <reason>`). `apm-flow work resume <n>` continues in the same workspace and branch as a continuation. `apm-flow work close <n> --reason <text>` ends it for good (pause, close PR, delete branch/worktree/workspace, close issue as not planned). The same buttons sit on the board's Tasks card and the run sheet. Setting `Blocked` by hand on live work auto-pauses it, interrupting or archiving its agent in Paseo pauses instead of retrying, and an implementer checks `apm-flow work check <n>` before claiming so it never overrides a pause. `apm-flow status` shows paused work separately with who/when/why, and the overseer never resumes it.


## Throughput

### Repository snapshot

The README snapshot counts merges in the public GitHub history for the half-open interval from 2026-12-04 14:00 UTC to 2026-12-05 14:00 UTC. It includes 51 merged PRs, 41 authored by the APM GitHub App. The window counts by merge time, so it can include PRs opened earlier. App authorship identifies who opened a PR. It does not attribute the work to one provider or establish the quota used. Examples include [provider quota fallback](https://github.com/Frees0u1/apm/pull/93), [deferring watch signals](https://github.com/Frees0u1/apm/pull/113), and [design review screenshots](https://github.com/Frees0u1/apm/pull/121).

To reproduce the count, query the repository's merged PRs and filter `mergedAt` exactly:

```sh
gh pr list -R Frees0u1/apm --state merged --limit 150 \
  --json author,mergedAt --search 'merged:2026-12-04..2026-12-05' \
  --jq '[.[] | select(.mergedAt >= "2026-12-04T14:00:00Z" and .mergedAt < "2026-12-05T14:00:00Z")] | {merged: length, appAuthored: ([.[] | select(.author.login == "app/apm-bot-frees0u1")] | length)}'
```

### Estimating your own throughput

For a planning estimate, divide the cumulative agent time your account can sustain by the agent time spent per merged PR. Use implementation, review, verification and landing time, including rework. The README example uses six agent-hours and 45–90 minutes per PR, so it implies 4–8 small PRs before bottlenecks such as CI queues or approvals. It assumes the same effective budget for any provider and makes no claim about subscription entitlements. Compare [local usage statistics](overseer.md) with actual merges. Local coverage varies by provider and launch mode, so measure only the runs your setup records.

## Session recovery

When a provider reports an explicit quota failure, the run enters **Waiting for quota** in the Runs panel. It keeps its original run, agent, workspace and target, frees its execution slot, and leaves its GitHub state and verdict alone. The panel offers **Resume** (one user-authorized attempt in the same agent) and **Restart** (a new run and agent). The engine never retries merely because the estimated reset time passed; if Resume is still rejected or the original agent is gone, it asks again. You can also open or cancel the suspended run.

Paseo's structured `turn_failed` signal (`provider`, `code` and `diagnostic`) is checked first. If the engine missed that live event, it reads the failed turn's durable timeline error; the agent's generic status text alone is not enough. Generic throttling, network errors, and assistant prose do not count as quota exhaustion. The rejected pool enters a provider-scoped cooldown for new work; an explicit Resume can attempt that same pool despite the cooldown. A quota-marked agent can still be resumed when its provider conversation is intact. Dispatch pauses, holds and closed targets still apply.

When an implementer returns to an issue, the engine checks the previous session's matching provider, model, reasoning effort, permission policy and worktree. An eligible session receives the new run's instructions in its existing conversation, with a new report and outbox. A new verification still uses its own agent. The overseer also keeps its conversation through transient status errors and quota waits, and briefs a replacement with the open decisions after the previous agent is confirmed unavailable.

For Paseo delivery, the engine checks the active turn before treating idle as complete. A valid report is collected immediately. If both report sources are empty, the engine gives the timeline and outbox 30 seconds to catch up before asking again.

The local event log records worker creation, reuse, quota suspension and resumption with their run identifiers. On the first engine tick after upgrading, old A/B/C decisions are migrated in place: A becomes Resume, B reopens for an explicit Resume/Restart choice, and C is dismissed. Back up the repository's APM state directory before upgrading if you need an audit copy; no manual decision-file cleanup is required. Use the Runs panel or `apm-flow engine status` to inspect the waiting runs, and `apm-flow quota` for the current quota gate.
