# States, markers and signals

This is the normative protocol of the APM workflow kit. The board, the `apm-flow` CLI and the skills all follow it. Code constants live in [`workflow/lib/protocol.mjs`](../lib/protocol.mjs). When this file and the code disagree, fix one of them in the same PR.

## 1. Issue states

Every **open** issue carries exactly one state label. A **closed** issue carries none. Each state says who has the ball.

| State | Meaning | Set by |
|---|---|---|
| `Backlog` | Recorded and acceptable to schedule; the overseer and the dispatcher may pick it on their own (section 1.1) | Maintainers, the overseer and agents filing work |
| `Triage` | A maintainer must decide: whether, what scope, or what next | Issue forms (anyone who files an issue), automations, and agents filing work whose scope needs a decision |
| `PendingPick` | Ready for an agent to pick up | A maintainer, the overseer, a planning agent, the dispatcher (from `Backlog`) |
| `Working` | An agent claimed it and is working | The dispatcher or the implementing agent |
| `PendingDesign` | A design draft waits on a draft PR | The design agent |
| `PendingReview` | A PR waits for approval | The implementing agent |
| `Blocked` | Waiting on a maintainer's input: a decision, a definition, access, configuration | Anyone, with a blocker comment (section 4) |
| `Verifying` | Optional (section 1.2). The PR is merged; a live check a maintainer asked for (`/verify`) is still to be done before the issue counts as deployed | The lander, after the merge |

Pull requests carry at most one of `Working`, `PendingDesign`, `PendingReview`, `Blocked` (set via `apm-flow pr-label <pr> <state|none>`), and none once merged or closed. A `Blocked` issue's open PR is labeled `Blocked` too (`apm-flow pr-label <pr> Blocked`), and the board shows a `Blocked` PR in `Working`, not `Pending merge` (even if approved). The board also treats an open PR as blocked, label or not, when an issue it links to is `Blocked`, and shows an approved PR queued behind another landing's merge lock (or fleet hold) with a "Queued" chip. When the maintainer unblocks the issue, the overseer clears `Blocked` on its open PR via `apm-flow pr-label <pr> <state>` (for example `Working` when resuming work, or `PendingReview` / `PendingDesign` when returning to review); `apm-flow audit` and `apm-flow labels check` report an open PR still labeled `Blocked` while its issue is not. Next to its state, an open PR may carry one verdict label, `Verdict:Pass` or `Verdict:Fail`: the verifier's verdict on its current head, set by the workflow and cleared when the head moves ([report.md](report.md#verdict-labels)).

**The review request.** An agent names the first maintainer as reviewer when it creates a PR, draft or not (`gh pr create --reviewer <login>`), and checks that GitHub recorded it (`reviewRequests`). If not, it requests it through `POST repos/{owner}/{repo}/pulls/<pr>/requested_reviewers` and puts any refusal from GitHub in the PR body. GitHub never accepts a PR's author as its reviewer, so a PR opened under the maintainer's own login (`identity: human`) has no request, and the maintainer approves with `/approve`. The request does not make a PR ready: CI, `PendingReview` and the `apm:awaiting-approval` marker still decide that. A maintainer's review removes their request, so whenever a PR waits on them again (`apm:awaiting-approval` or `apm:design-review`) the agent restores a missing one, and the dispatcher does the same after such a run (`ensureReviewer` in [`ops.mjs`](../lib/ops.mjs), called from `settlePr` in [`dispatch.mjs`](../lib/dispatch.mjs)).

```mermaid
stateDiagram-v2
  [*] --> Backlog: maintainer or agent files work
  [*] --> Triage: anyone files an issue, or scope needs a decision
  Backlog --> PendingPick: scheduled, or promoted (section 1.1)
  Triage --> PendingPick: maintainer hands it to an agent
  Triage --> Backlog: maintainer defers it
  PendingPick --> Working: claimed
  Working --> PendingDesign: Design mode, draft PR opened
  PendingDesign --> Working: draft converted to Ready for review, or feedback
  Working --> PendingReview: PR opened or revised, CI green
  PendingReview --> Working: feedback (revise)
  Working --> Blocked: stuck, needs a maintainer
  Backlog --> Blocked: scheduled but missing input
  Triage --> Blocked: scheduled but missing input
  PendingPick --> Blocked: missing input found before starting
  Blocked --> Working: reply after an agent got stuck (resume the phase)
  Blocked --> PendingPick: reply to a manual block
  PendingReview --> [*]: approved, merged, verified, closed
  PendingReview --> Verifying: merged, a maintainer asked for /verify (section 1.2)
  Verifying --> [*]: verified, closed
  Verifying --> PendingPick: the check failed, fix needed
  Verifying --> Working: the check failed, fix needed
  Triage --> [*]: recovered, closed
```

| Change | Who | How |
|---|---|---|
| open issue | anyone | with `Triage` (the issue forms preset it); maintainers, the overseer and agents may file straight into `Backlog` unless a maintainer must decide; and a native issue type when the repo has types |
| `Backlog`/`Triage` → `PendingPick` | maintainer, overseer, planner | `apm-flow` or `gh issue edit --add-label PendingPick --remove-label Backlog,Triage` |
| `Backlog` → `PendingPick` on their own | overseer, dispatcher | `apm-flow promote <n>`, which posts `apm:promoted` (section 1.1) |
| → `Working` | dispatcher or implementer | add `Working`, remove every other state; a revise moves its PR to `Working` too |
| `Working` → `PendingDesign` | design agent | after updating the draft PR description per [design-review.md](design-review.md) and posting `apm:design-review` |
| `Working` → `PendingReview` | implementer | after `apm-flow ci <pr>` passes on the PR head, then posting `apm:awaiting-approval`; never with red CI. The same after a revise, for the issue and the PR (a revised design draft posts `apm:design-review` and goes back to `PendingDesign` instead). As safety nets, the dispatcher moves both after a run that reports `awaiting-approval` or `design-review` (a draft PR to `PendingDesign`), and the overseer after a verifier `pass`. Until then the PR is labeled `Working` and is not listed for the maintainer's review (the board lists it once it carries `Verdict:Pass`, a verifier pass on its current head); if its agent dies there, the issue stays `Working` and the dispatcher's timeout recovers it like any stalled run |
| any → `Blocked` | anyone | **first** post a blocker comment, then swap the label (`apm-flow issue-state <n> Blocked`), and label its open PR `Blocked` (`apm-flow pr-label <pr> Blocked`) so the board shows it in `Working`, not `Pending merge` |
| `Blocked` → `PendingPick` | dispatcher, overseer | a maintainer replied after the newest `apm:blocked`; the overseer clears `Blocked` on any open PR (`apm-flow pr-label <pr> <state>`) |
| `Blocked` → resume | dispatcher, overseer | a maintainer replied after the newest `apm:needs-user` (an agent's phase marker); the overseer clears `Blocked` on its open PR (`apm-flow pr-label <pr> <state>`) |
| `/reject` on a PR | dispatcher | close the PR, delete the branch, issue to `Triage` (the maintainer decides what next) |
| close | lander | remove every state label (not when the issue goes to `Verifying`, section 1.2) |
| merged → `Verifying` | lander | `apm-flow issue-state <n> Verifying` instead of closing, only for an issue marked `/verify` (section 1.2) |
| `Verifying` → closed | maintainer, or the overseer once the check is confirmed | close the issue and remove `Verifying` |
| `Verifying` → `PendingPick` / `Working` | maintainer, overseer | the live check failed: say what in a comment, then move it |

**On the board.** The Tasks tab moves an issue only along this diagram, plus two steps from the table below: any state to `Blocked` (with the blocker comment, section 4) and `PendingReview` to `Triage` (as `/reject` does). It never moves an issue into `Verifying` (only the lander sets it, section 1.2). An issue with no state can go to `Backlog`, `Triage` or `Blocked`. Moves to or from a state label outside these seven (and the optional `Verifying`, section 1.2) are not restricted, and a repository whose state labels do not include all seven moves freely. `PendingDesign` shows inside the `Working` column, so the board does not offer `Working` → `PendingDesign` (the design agent sets it); Move still offers `PendingDesign` → `Working`. The server checks the step on the issue's current labels, except for an issue with two state labels, which the move repairs. **Reply & unblock** moves to `board.unblockTo` as configured, without this check. Code: `canMove` and `moveRefusal` in `shared/contracts.ts`.

**A reply does not unblock by itself.** It only makes the issue eligible again. The agent that picks it up rereads every maintainer input and checks whether the newest "Needed" was answered. If not, it goes back to `Blocked` with a fresh blocker comment that says what it read and what is still missing.

### 1.1 Picking from Backlog

When `PendingPick` has nothing dispatchable and there is capacity, the overseer (through `apm-flow pool`) and the dispatcher pick from `Backlog`. The choice is mechanical, from labels, body and the state files only.

An issue qualifies when it is open in `Backlog`, is not in `handled.txt` or `deferred.txt`, does not depend on an open issue (`dependsPattern`), has a native type when `issueTypes` is set, carries no label in `dispatch.backlog.exclude`, and no open PR is linked to it (branch `<branchPrefix><n>`). It must also be trusted: opened by a maintainer or, with `identity: app`, a bot account, or else the latest `labeled: Backlog` event on it was made by one of them. A stranger who files straight into `Backlog` (or labels it so) is never picked. An issue with the largest size label (the last `size` label in the catalog) is not implemented: the overseer sends a planner to split it, which counts against the cap; the dispatcher leaves it alone.

Candidates are ranked by priority (catalog order, none last), then type (`issueTypes` order), then size (smaller first), then age (lowest number first). Code: `backlogCandidates` in [`protocol.mjs`](../lib/protocol.mjs).

Budget: at most `dispatch.maxImplementers` running, at most `dispatch.backlog.maxPerRun` promoted per run (default: the cap), and only while every quota window is below `dispatch.backlog.quotaPercent` (default 70, under `quota.pausePercent`), so work in flight keeps headroom. With the quota guard off or the quota unreadable, only the cap applies, and `apm-flow pool` says so. `dispatch.backlog.enabled: false` turns it off.

With `quota.startWorkPercent` set, new implementations from PendingPick and automatic Backlog promotions also require a provider below its effective start threshold. Reserved work stays queued. Watch continues polling for maintainer signals and worker completions and suppresses ready and pool wake-ups while the reserve is in effect.

`apm-flow promote <n>` moves the issue to `PendingPick` and posts `<!-- apm:promoted -->` with one line: why, and the rank inputs. Then it is dispatched as usual.

### 1.2 Verifying: merged, not yet verified

Some work only counts once it is checked in the real environment after the merge (a deploy, an upgrade, a live check). `Verifying` holds such an issue after its PR merged.

- **Optional.** It is a state label like the others, listed in the default catalog ([`workflow/templates/apm.example.yml`](../templates/apm.example.yml)). A repository that wants it adds the entry to its own `labels` list and runs `apm-flow labels sync` to create it; one whose `labels` list does not have it is still valid: `REQUIRED_STATES` in [`protocol.mjs`](../lib/protocol.mjs) leaves it out, and nothing uses it there. It is for issues only, never for a PR (a merged PR has no state).
- **Which issues.** Only those a maintainer marked: the issue body or a maintainer's comment has a line that is exactly `/verify`. Every other issue closes at the merge as before.
- **In.** The lander, after its post-merge steps ([landing.md](landing.md)): it posts `<!-- apm:done -->` listing what is still to verify, runs `apm-flow issue-state <n> Verifying`, leaves the issue open and reports `done`. Its PR ends with `Refs #<n>` instead of `Closes #<n>`, so the merge does not close the issue. The dispatcher's hand-back keeps `Verifying` on an open issue after a `done` land run instead of removing the state.
- **Out.** Whoever confirms the check closes the issue and removes `Verifying`; a failed check goes back to `PendingPick` (or `Blocked` with a blocker comment) with a comment saying what failed. No agent role or report status exists for the check: it is a person's, or the overseer's after a person confirmed it.
- **Checks.** An open `Verifying` issue is a state like any other: `apm-flow labels check` and `audit` need exactly one state label on it, and none once it is closed. Native Status (`nativeStatus`) shows it as `In review`, like a merged `PendingReview` issue.
- **On the board.** A `Verifying` column after `PendingReview`, in its own color family (lime). The board does not move an issue into it; from it, Move offers `Working`, `PendingPick` and `Blocked`.

## 2. Markers

An agent comment starts with a marker: an HTML comment on the first line. A comment may carry several, one per line, as its **leading marker lines** (for example `<!-- apm:report -->` followed by `<!-- apm:design-review -->`). The marker is the state protocol. It is never rendered, so it costs the reader nothing.

| Marker | Written by | Phase marker? | Meaning |
|---|---|---|---|
| `<!-- apm:plan -->` | implementer | yes | The plan before implementation |
| `<!-- apm:design-review -->` | design agent | yes | The draft PR is ready for design review ([design-review.md](design-review.md)) |
| `<!-- apm:awaiting-approval -->` | implementer, or a lander that changed the PR after approval | yes | The PR is ready; approve, comment or `/reject` |
| `<!-- apm:needs-user -->` | implementer, dispatcher | yes | Stuck mid-phase; the next reply resumes that phase |
| `<!-- apm:done -->` | lander | yes | Merged, post-merge flow run ([landing.md](landing.md)), verified |
| `<!-- apm:rejected -->` | dispatcher | yes | Closed after `/reject` |
| `<!-- apm:blocked -->` | people, overseer, planner, the board | no | Manual block before work started |
| `<!-- apm:promoted -->` | overseer, dispatcher (`apm-flow promote`) | no | Picked from `Backlog` on its own; the line gives the rank inputs |
| `<!-- apm:report -->` | any agent, or the overseer for a read-only agent | no | An agent's final report: details, then the `apm-report` block ([report.md](report.md)) |
| `<!-- apm:note -->` | any agent | no | Any other agent comment |

**Phase markers** split old from new: only maintainer comments after the newest phase marker are signals. Markers are read from a comment's leading marker lines: consecutive `<!-- <tool>:<word> -->` lines at the top, in any order. A blank line, other text, or text after a marker on its line ends the run, and a marker further down (quoted, in a code block) does not count. Only `apm:` markers named in the table count as phase markers; when the run holds several, the last one wins. The same run is read for `apm:blocked` and `apm:report`. The CLI (`phaseOf` in `workflow/lib/protocol.mjs`) and the board share one reader, `shared/markers.mjs`. `apm:blocked`, `apm:report` and `apm:note` mark agent text without moving that line. For example, a verdict posted after the maintainer's approval must not hide it.

Any first line of the form `<!-- <tool>:<word> -->` (for example `<!-- ops:report -->` from a repository's own automation) also marks an agent comment.

## 3. Who counts as a maintainer, and what is a signal

The repository's `.github/apm.yml` lists `maintainers`. A comment or review is a **signal** only when:

1. its author is a maintainer, and
2. it is not an agent comment: the author is not a bot (`user.type == "Bot"`), the first line is not a marker, and the text does not start with an agent prefix such as `[claude]`.

Comments by anyone else (bots, strangers on a public repository, agents) are never signals. Rule 2 matters when agents write as the maintainer (`identity: human`).

| Signal (newest maintainer input after the newest phase marker) | Action |
|---|---|
| `/reject` anywhere in a comment | `reject` |
| an **Approve** review on the head commit (section 3.1) | `land` |
| on a PR whose author is a maintainer (GitHub forbids self-approval): a comment that is exactly `/approve`, newer than the head commit | `land` |
| a draft PR whose newest phase marker is `apm:design-review` is no longer a draft | `design-ok`, implement on the same PR |
| any other text, a Request changes review, an inline comment | `revise` |

A `/approve` older than the head commit is stale. It is ignored, and a new `/approve` is needed. Agents never convert their own draft PRs to Ready for review, and they never approve. Before accepting a design draft, the reviewer reads its rendered description: inline **Before** and **After** screenshots of the current proposal (hosted on the `pr-assets` branch, or GitHub attachments), no review-only screenshot files in the diff, and a Figma link or the reason there is none ([design-review.md](design-review.md) section 1). On the board, a maintainer accepts a design with **Accept** (Reviews, To review), which marks the draft Ready for review at the head commit they saw.

### 3.1 What an approval covers

An approval covers the commit it was given on: an Approve review the commit GitHub records for it, a `/approve` the head commit it is newer than. An Approve review on an older commit than the head is stale like an old `/approve`: neither approval nor feedback. Its text is not acted on either, since approval text is mostly assent; a change request on a moved head is a comment or a Request changes review. A review GitHub reports without a commit counts as stale. Code: `userSignal` in [`protocol.mjs`](../lib/protocol.mjs), and the board's Pending merge column.

Only two changes keep an approval, and only the lander makes them, right before merging ([landing.md](landing.md)):

- rebasing the approved commits onto the default branch;
- resolving the conflicts of that rebase without changing behavior: both sides' changes kept, nothing else edited.

Any other change after an approval needs a new one. That includes a fix for a test the rebase broke, a review finding, and a conflict whose resolution changes behavior. The agent pushes the change, lists it in an `<!-- apm:awaiting-approval -->` comment (a phase marker, so the old approval no longer counts either way), and the PR goes back through verification and approval. A conflict it cannot resolve without a decision ends in `needs-user`.

### 3.2 Waking the overseer: one watch, handled signals acked

`apm-flow watch` polls GitHub and returns the signals above (plus unanswered maintainer comments, ready issues, the pool, audit findings and the quota guard) to the overseer. Code: [`watch.mjs`](../lib/watch.mjs), [`watchlock.mjs`](../lib/watchlock.mjs), [`acks.mjs`](../lib/acks.mjs), [`holds.mjs`](../lib/holds.mjs). When every configured provider for `implementer` is unavailable (over quota, probe error, or in runtime cooldown), (only the `implementer` role decides; the pause stops new work, never `land`, `reject` or `requeue`) the watch writes `PAUSED` and wakes the overseer once with `quota guard: paused: …` (naming every provider tried, why each was skipped, and the earliest reset time). Subsequent watches started while `PAUSED` already exists stay asleep on quota-paused passes (skipping ready-to-dispatch wakeups while still surfacing maintainer signals and ended spawned agents) until a provider's quota window or cooldown resets or `apm-flow quota resume` runs, (a watch started while `PAUSED` exists skips every other wakeup, such as the pool and audit, until then; restart it after `quota guard: paused`, and after `quota recovered` run `apm-flow status` and dispatch before restarting). At that point the watch clears `PAUSED` and wakes the overseer with `quota recovered: <provider> available…`.

- **One watch per repository.** A watch holds `watch.json` in the state directory (pid, overseer id, host, start time, last pass). While a live watch holds it, a new one prints `already watching: pid <pid> on <host> since <time>` and exits with code 4. The lock can be taken over when its pid is not running (same host), when it was not refreshed within max(30 minutes, 3 intervals), when its overseer id no longer holds the claim, or when it has no overseer id while an overseer is online. On every pass the watch checks that it still holds the lock and ends (code 4) when another took it over. It releases its own lock when it returns or is interrupted.
- **Quiet during a fleet hold.** While the merge lock is a fleet hold ([landing.md](landing.md)), nothing can be spawned or dispatched, so the watch keeps its guard, the ledger heal and its `agent ended` check but skips signals, the quota guard, the pool, the audit and ready issues, and sleeps. When the hold ends it returns once with `fleet hold released (<lock>); resume dispatching`; the signals that waited are then reported as usual.
- **Owned by the overseer.** `watch --id <id>` refreshes that overseer's claim and requires it: when the id does not hold the claim (`apm-flow overseer`), it exits with code 5, at start or at the next pass after another overseer's `claim --force` or a release. While an overseer is online, `watch`, `ack` and mutating `hold` commands without `--id` are refused with code 5 as well.
- **Handled signals are acked on disk.** `apm-flow ack <number:signal|number:comment@time>... [--id <id>]` writes one file per ack to `acks/` in the state directory (with `--id`, only for the current claim; code 5 otherwise) and clears any matching hold in `holds/`. Each signal the watch prints names its key (`(ack 420:land)`). Every watch rereads the acks on each pass and skips those signals, so handling an event needs an ack, not a new watch. An ack hides its signal for as long as GitHub shows it, and there is no unack: an agent that stops before its next marker is found through its report or its absence (`agents.md`, `apm-flow status`), not through the watch. A watch deletes an ack once GitHub no longer shows its signal, so the same signal returning later wakes the overseer again. Acks are an overseer's own records: a new claim moves `acks/` to `previous/` with `agents.md` and `handled.txt`. The positional `watch <number:signal>...` entries still work, for that watch only.
- **Unhandled signals can be held on disk.** `apm-flow hold <number:signal|number:comment@time>... --reason <text> [--for <dur>] [--id <id>]` writes one file per hold to `holds/` in the state directory (`{ key, reason, id, at, until }`), separate from `acks/`. Every watch rereads active holds on each pass and skips those exact signals so unrelated signals and ended workers still wake the overseer without spinning, while `apm-flow status` (text and `--json`) and `apm-flow hold list` surface active holds with their reason and optional expiry so nothing is silently forgotten. A hold ends when released (`apm-flow hold release <key>... [--id <id>]`), when the signal is acked, when its `--for` expiry passes (the watch wakes promptly at expiry), or when GitHub no longer shows that exact signal (so a newer signal on the same PR or issue wakes immediately). Like `acks/`, `holds/` is an overseer's own record and moves to `previous/` on a new overseer claim.

### 3.3 Read by the board

The Paseo board shows each repository's overseer from the state directory on its host, read only (`server/overseer.ts`, [design](../../docs/design.md) section 7). It relies on these files keeping their shapes: `PAUSED_DISPATCH` and `PAUSED` (present or not; plain-text line starting with an ISO timestamp followed by the exhaustion explanation and earliest reset time), `overseer.json` (`id`, `host`, `since`, `seen`), `watch.json` (`pid`, `id`, `host`), `dispatch.json` (`lastRunAt` in epoch milliseconds, `handled` keys `issue<n>`/`pr<n>`, optional `providerCooldowns` map of `<target>: { until, reason, setAt }`; `apm-flow status` finds a passed reset by parsing the `earliest reset <ISO>Z` wording of `PAUSED`, so keep that wording), `quota-<provider>.json`, and the dispatch records it counts: `handled.txt` (one number per line), `agents.md` (lines starting `#<n>`, `PR #<n>` or `<n>`), `logs/dispatch.log` (`start <phase> issue #<n> PR #<m>`), with their copies under `previous/*/`. A change to any of them updates the board's reader and its tests in the same pull request.

## 4. Blocker comment

Entering `Blocked` needs a comment posted **before** the label changes:

```
<!-- apm:blocked -->
[<agent>] <one sentence>

**Reason**

<what is missing and why work cannot go on>

**Needed**

<a question the maintainer can answer directly, or options: "A. … / B. …, reply A or B">
```

An agent stuck mid-phase writes `<!-- apm:needs-user -->` instead, with the same two sections. The dispatcher then knows which phase to resume. `apm-flow labels check` (and `apm-flow audit`) reports a `Blocked` issue with neither comment, and an open PR still labeled `Blocked` while its issue is not.

## 5. Agent hand-back

Every agent run ends with the report envelope defined in [report.md](report.md): one `apm-report` block with `role`, `status` and `next` from closed lists. The issue state after an implementer or lander run follows its `status`:

| `status` | Issue state afterwards |
|---|---|
| `awaiting-approval`, `split` | `PendingReview` |
| `design-review` | `PendingDesign` |
| `done` | closed, no state — except an issue marked `/verify`, which stays open in `Verifying` (section 1.2) |
| `needs-user`, `failed` | `Blocked`, except that an issue the land run's merge closed stays closed without a state ([landing.md](landing.md) §2) |
| no valid report | `Blocked`, except that an issue the land run's merge closed stays closed without a state ([landing.md](landing.md) §2), and an issue the land run left open in `Verifying` keeps that state (section 1.2) |

## 6. Branches and worktrees

An implementer works in `<worktreeDir>/issue-<n>` on branch `<branchPrefix><n>` (defaults `.worktrees` and `agent/issue-`). The branch name is how a PR maps back to its issue, so agents never rename it. While a PR is worked on and reviewed, its pushed branch is never rebased or force-pushed: reviewers and the verifier refer to its commits. To catch up with the default branch, merge it.

A ready, approved, same-repository PR targeting the default branch without an issue branch enters the land queue by PR number. The lander follows [the stand-alone landing flow](landing.md#stand-alone-approved-prs).

The one exception is landing. Every PR is rebased onto the default branch right before it merges, and pushed with `--force-with-lease` against the approved commit, so the push fails if anything else arrived. The rebased head is what the tests ran on and what is merged ([landing.md](landing.md)).

## 7. Agent prefix

Everything an agent writes to GitHub (issue and PR titles and bodies, every comment) starts with `[<agent>]`, for example `[claude]` or `[codex]`. Shared skill text only ever contains the placeholder. `apm-flow skills install --provider <name>` binds it for that provider.

One exception: an issue filed by the APM board's **New request** has no prefix. The words and the command to file are the maintainer's, the board files it with the maintainer's own `gh` login, the original words are attached in an "Original request" fold, and the body's last line is the hidden marker `<!-- apm:request <id> -->`. The same holds for the board's later updates to that issue on the maintainer's word in the drafting agent's chat.
