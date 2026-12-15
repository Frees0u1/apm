# States, markers and signals

This is the normative protocol of the APM workflow kit. The board, the `apm-flow` CLI and the skills all follow it. Code constants live in [`workflow/lib/protocol.mjs`](../lib/protocol.mjs). When this file and the code disagree, fix one of them in the same PR.

## 1. Issue states

Every **open** issue carries exactly one state label. A **closed** issue carries none. Each state says who has the ball.

| State | Meaning | Set by |
|---|---|---|
| `Backlog` | Recorded and acceptable to schedule; the engine may promote it on its own (section 1.1) | Maintainers, the overseer and agents filing work |
| `Triage` | A maintainer must decide: whether, what scope, or what next | Issue forms (anyone who files an issue), automations, and agents filing work whose scope needs a decision |
| `PendingPick` | Ready for an agent to pick up | A maintainer, the engine or overseer (from `Backlog`), a planning agent |
| `Working` | An agent claimed it and is working | The implementing agent the engine started |
| `PendingDesign` | A design draft waits on a draft PR | The design agent |
| `PendingReview` | A PR waits for approval, or a merged change is being verified | The implementing agent |
| `Blocked` | Waiting on a maintainer's input: a decision, a definition, access, configuration | Anyone, with a blocker comment (section 4) |

Pull requests carry at most one of `Working`, `PendingDesign`, `PendingReview`, `Blocked` (set via `apm-flow pr-label <pr> <state|none>`), and none once merged or closed. A `Blocked` issue's open PR is labeled `Blocked` too (`apm-flow pr-label <pr> Blocked`), and the Reviews list shows a `Blocked` PR in **Agents revising** (the `Working` column), not in **Merging** (even if approved). The board also treats an open PR as blocked, label or not, when an issue it links to is `Blocked`. When the maintainer unblocks the issue, the engine sends a revise turn to the issue's bound implementer session, whose first step moves the open PR from `Blocked` to `Working` (`apm-flow pr-label <pr> Working`), and back to `PendingReview` / `PendingDesign` when it hands back; `apm-flow audit` and `apm-flow labels check` report an open PR still labeled `Blocked` while its issue is not. Next to its state, an open PR may carry one verdict label, `Verdict:Pass` or `Verdict:Fail`: the verifier's verdict on its current head, set by the workflow and cleared when the head moves ([report.md](report.md#verdict-labels)).

**The review request.** An agent names the first maintainer as reviewer when it creates a PR, draft or not (`gh pr create --reviewer <login>`), and checks that GitHub recorded it (`reviewRequests`). If not, it requests it through `POST repos/{owner}/{repo}/pulls/<pr>/requested_reviewers` and puts any refusal from GitHub in the PR body. GitHub never accepts a PR's author as its reviewer, so a PR opened under the maintainer's own login (`identity: human`) has no request, and the maintainer approves with `/approve`. The request does not make a PR ready: CI, `PendingReview` and the `apm:awaiting-approval` marker still decide that. A maintainer's review removes their request, so whenever a PR waits on them again (`apm:awaiting-approval` or `apm:design-review`) the agent restores a missing one (`ensureReviewer` in [`ops.mjs`](../lib/ops.mjs) is the check).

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
  Working --> PendingReview: PR opened or revised, handed over
  PendingReview --> Working: feedback (revise)
  Working --> Blocked: stuck, needs a maintainer
  Backlog --> Blocked: scheduled but missing input
  Triage --> Blocked: scheduled but missing input
  PendingPick --> Blocked: missing input found before starting
  Blocked --> Working: reply after an agent got stuck (resume the phase)
  Blocked --> Working: reply to a manual block (the engine starts the next phase)
  [*] --> PendingPick: the board marks an issue with no state ready
  Blocked --> Backlog: answered ask, back to the prior state
  Blocked --> PendingPick: answered ask, or planned again
  Blocked --> PendingDesign: answered ask or quota block lifted, draft PR open
  Blocked --> PendingReview: answered ask, quota block lifted, or work resumed
  Working --> Triage: dropped (a drop answer, /reject)
  Backlog --> Triage: dropped
  PendingPick --> Triage: dropped
  PendingDesign --> Triage: dropped
  PendingReview --> Triage: dropped, or /reject
  Blocked --> Triage: dropped
  PendingReview --> [*]: approved, merged, verified, closed
  Triage --> [*]: recovered, closed
  Backlog --> [*]: closed (work close)
  PendingPick --> [*]: closed (work close)
  Working --> [*]: closed (work close)
  PendingDesign --> [*]: closed (work close)
  Blocked --> [*]: closed (work close, tracker closed)
```

The test `test/lifecycle.test.ts` keeps this diagram and the code in step: every move the board, engine or CLI makes is an edge here (or one of the board's three extra steps below), and every edge here is a move the code makes. `npm run state-chart` draws both sides with each edge marked.

| Change | Who | How |
|---|---|---|
| open issue | anyone | with `Triage` (the issue forms preset it); maintainers, the overseer and agents may file straight into `Backlog` unless a maintainer must decide; and a native issue type when the repo has types |
| `Backlog`/`Triage` → `PendingPick` | maintainer, overseer, planner | `apm-flow` or `gh issue edit --add-label PendingPick --remove-label Backlog,Triage` |
| `Backlog` → `PendingPick` on its own | engine, overseer | engine Backlog step (`backlog.promote` event) or `apm-flow promote <n>`, which posts `apm:promoted` (section 1.1) |
| → `Working` | implementer | add `Working`, remove every other state; a revise moves its PR to `Working` too |
| `Working` → `PendingDesign` | design agent | after updating the draft PR description per [design-review.md](design-review.md) and posting `apm:design-review` |
| `Working` → `PendingReview` | implementer | after pushing the PR head and posting `apm:awaiting-approval`; GitHub CI judges on the PR, and the engine merges no head whose checks are red. The same after a revise, for the issue and the PR (a revised design draft posts `apm:design-review` and goes back to `PendingDesign` instead). As a safety net, the overseer moves both after a verifier `pass`. Until then the PR is labeled `Working` and is not listed for the maintainer's review (the board lists it once it carries `Verdict:Pass`, a verifier pass on its current head); if its agent dies there, the issue stays `Working` and the engine's run timeout recovers it like any stalled run |
| any → `Blocked` | engine, maintainer | a worker's `needs-user` or `failed` report leaves the issue in its current phase label while its `ask` or `stalled` decision card is open ([engine.md](engine.md#decision-requests)); `Blocked` is set only when the maintainer parks the issue (`work pause`, the `Block (park)` option on an issue `ask` card, or by hand). A maintainer blocking by hand **first** posts a blocker comment, then swaps the label, and labels the open PR `Blocked` (`apm-flow pr-label <pr> Blocked`) so the board shows it in Agents revising, not Merging. A `Blocked` the engine has no record for (a hand-set label nobody commented on, no open decision, stall, run, pause or quota cause, no `Manual`) gets an `ask` card of its own: Unblock to `board.unblockTo`, Reply or Drop ([engine.md](engine.md#decision-requests)); `apm-flow doctor` lists such issues |
| `Blocked` → prior state | engine | the maintainer answered an unexplained-`Blocked` card, a stand-alone PR merge-refusal card, or a legacy pre-upgrade `engineBlocked` `ask` card: `Blocked` goes back to the state the issue had before (a hand-set `Blocked` or paused work stays), and the worker is woken once |
| `Blocked` → resume | engine | a maintainer replied after the newest `apm:blocked`: the engine sends the issue's bound implementer its next turn (implement without a PR, revise with one), and lifts a stall; revise moves the open PR off `Blocked` first (`apm-flow pr-label <pr> Working`) |
| `Blocked` → resume | engine | a maintainer replied after the newest `apm:needs-user` (an agent's phase marker): as above |
| `/reject` on a PR | maintainer, overseer | close the PR, delete the branch, issue to `Triage` (the maintainer decides what next) |
| close | engine | after its merge: close the issue, remove every state label ([merge.md](merge.md) section 3) |

**On the board.** The Tasks tab moves an issue only along this diagram, plus three steps: any state to `Blocked` (with the blocker comment, section 4), `PendingReview` to `Triage` (as `/reject` does), and `Blocked` to `PendingPick` (marking an unblocked issue ready for the engine). An issue with no state can go to `Backlog`, `Triage`, `PendingPick` or `Blocked`. Moves to or from a state label outside these seven are not restricted, and a repository whose state labels do not include all seven moves freely. `PendingDesign` shows inside the `Working` column, so the board does not offer `Working` → `PendingDesign` (the design agent sets it); Move still offers `PendingDesign` → `Working`. The server checks the step on the issue's current labels, except for an issue with two state labels, which the move repairs. **Reply & unblock** moves to `board.unblockTo` as configured, without this check. Each card in a kit-workflow state also shows a one-click primary button (**Ready** for no state/`Triage`/`Backlog`/unblocked `Blocked` → `PendingPick`, **Start now** for `PendingPick` via `apm-flow admit` + `apm-flow start implementer <n>` — switching to **Open agent** when an active implementer run is already in the engine snapshot, or opening a confirmation dialog to jump to the agent's conversation when `admit` finds it already running, **Open agent** for `Working`, **Review design** for `PendingDesign`, **Review** for `PendingReview`, **Answer** for `Blocked` with something waiting), never setting `Working` or `PendingReview` by hand; custom states and custom workflows show no primary button. Code: `canMove`, `moveRefusal` in `shared/contracts.ts`, and `issuePrimaryAction` in `shared/cards.ts`.

**A reply does not unblock by itself.** It only makes the issue eligible again. The agent that picks it up rereads every maintainer input and checks whether the newest "Needed" was answered. If not, it goes back to `Blocked` with a fresh blocker comment that says what it read and what is still missing.

### 1.1 Picking from Backlog

When `PendingPick` has no ready work left for the free implementer capacity, the engine picks from `Backlog` after `fill` (and `apm-flow pool` / `apm-flow promote` expose the same ranking for manual use). The choice is mechanical, from labels, body and the state files only.

The engine promotes eligible `Backlog` issues to `PendingPick` (never while paused or drained) and posts the one-line `<!-- apm:promoted -->` comment with the bot identity, recording each promotion as a `backlog.promote` event in `events/<day>.jsonl` (shown in `apm-flow status` and the APM panel). The next tick starts them through the normal admission gates.

An issue qualifies when it is open in `Backlog`, does not carry `Manual`, has no `defer` or `hold` runtime entry, does not depend on an open issue (GitHub's native "blocked by" first, else `dependsPattern` in the body), has a native type when `issueTypes` is set, carries no label in `dispatch.backlog.exclude`, and no open PR is linked to it (branch `<branchPrefix><n>`). It must also be trusted: opened by a maintainer or, with `identity: app`, a bot account, or else the latest `labeled: Backlog` event on it was made by one of them. A stranger who files straight into `Backlog` (or labels it so) is never picked. An issue with the largest size label (the last `size` label in the catalog) is not implemented: its planner splits it into child issues (section 1.2).

Candidates are ranked by priority (catalog order, none last), then type (`issueTypes` order), then size (smaller first), then age (lowest number first). Code: `backlogCandidates` in [`protocol.mjs`](../lib/protocol.mjs).

Budget: at most `dispatch.capacity.implementer` (defaulting to `dispatch.maxImplementers`) running, at most `dispatch.backlog.maxPerRun` promoted per run (default: the cap), and only while some implementer provider's Paseo usage is below `dispatch.backlog.quotaPercent` (default 70, under `quota.pausePercent`), so work in flight keeps headroom. With the quota guard off or the usage unknown, only the cap applies, and `apm-flow pool` says so. `dispatch.backlog.enabled: false` turns it off.

With `quota.startWorkPercent` set, new implementations from PendingPick and automatic Backlog promotions also require a provider below its effective start threshold. Reserved work stays queued; the engine keeps collecting reports and acting on maintainer signals.

`apm-flow promote <n>` moves the issue to `PendingPick` and posts `<!-- apm:promoted -->` with one line: why, and the rank inputs. Then the engine starts it as usual.

### 1.2 Plans

No implementer starts without a plan ([docs/architecture-v3](../../docs/architecture-v3/README.zh-CN.md) section 4; code: `workflow/lib/plan.mjs`, `workflow/lib/engine/planning.mjs`).

- **Who plans.** Every tick the engine gives a planner job (the apm-plan-issue skill) to each `PendingPick` issue, then each trusted `Backlog` candidate in rank order, that has no current plan, as long as planner slots are free. Issues with `Manual`, a hold, a deferral, an open dependency, an agent PR or an implementer binding are skipped. A planner run admitted after the issue's last relevant change covers it. A maintainer's answer to a decision about the issue (the engine's own record, `answer.at`) counts as a relevant change: the planner run that asked no longer covers the issue, so it gets exactly one new planner (a later `needs-user` of that planner is covered again until the next answer), also after a restart.
- **The plan comment.** The planner reports `planned`; the publisher posts the report on the issue with `<!-- apm:report -->` and `<!-- apm:plan -->` leading and sets the issue's `Size:` label from the plan (a missing label is repaired on later ticks). It counts only from a trusted comment (a maintainer, or the App with `identity: app`). The comment ends with one fenced `apm-plan` block; the last one counts:

  ```apm-plan
  {"v":1,"size":"M","ac":["AC-1 …"],"nonGoals":["…"],"paths":["workflow/lib/engine/**"],
   "review":{"reviewers":[{"focus":"…","paths":["workflow/lib/engine/**"]}],"why":"…"}}
  ```

  `size` names a size label (`M` or `Size:M`); `ac` has at least one acceptance criterion; `paths` lists the files, folders or globs the change will likely touch; `review.reviewers` has 0 to `review.maxReviewers` entries, at least one when `paths` or a reviewer's paths overlap `review.criticalPaths`; `review.why` is required. `check` is optional: `<lint|type|test|doctor|api>: <what it checks>` or `none: <reason>`, the deterministic check that would have caught a bug. A plan for a Bug issue must carry it. The rule applies only when a plan arrives (delivery and publisher, with the issue type the planner job recorded on the run), so a plan posted before it stays valid and a Task or Feature plan needs none. A plan of the largest size is a split and names its `children` (at least two): `{key, title, body, size, dependsOn, type?}`, each `size` fitting one PR, `dependsOn` naming earlier children's keys or open issue numbers. The planner never writes to GitHub: the publisher files each child in the parent's state (`PendingPick` or `Backlog`: the maintainer approved the parent, so its split needs no second approval), with its `Size:` label, the parent's `Priority:`/`Area:` labels, `Part of #<parent>` and a `Depends on #<n>` line per dependency, links it natively (a sub-issue of the parent, "blocked by" each dependency; best effort, the body's lines stay), and adds `- [ ] #<n> <title> <!-- apm:child <key> -->` to the parent's tracker; a child already in the tracker is never filed again. Admission starts a child only once the issues it depends on are closed. When the last open child closes, the engine ticks the tracker's boxes, comments and closes the tracker, and a tracker that is itself a child closes its own tracker the same way (GitHub does not close a parent with its sub-issues); a tick step closes the trackers whose children were closed by hand or by any other means (engine.md). A `planned` report without a valid block is asked again with the problems, as a missing report is.
- **Current, stale, frozen.** A maintainer comment on the issue after the plan, a body edit after the plan (by a maintainer, an unknown editor, or the trusted bot on a non-split issue; engine tracker edits on a split issue do not invalidate the split), or a `Size:` label on the issue that differs from the plan's `size` makes the plan stale, and the engine plans again (for a `Size:L` label, that means splitting it). An issue with no `Size:` label stays valid so the engine can repair the missing label from the plan. Once an implementer is bound to the issue the plan is frozen: later comments go to the implementer as turns, and it records where it deviates in the PR. Plans include repository-required deliverables (such as docs and spec updates for user-visible changes) rather than excluding them in `nonGoals` unless a maintainer comment explicitly waives them; when a plan non-goal conflicts with a repository rule, the repository rule wins and the implementer records the departure in **Deviations from the plan**. A maintainer's reply on a `Blocked` issue that no implementer was ever bound to (the planner's question) re-plans it.
- **The plan gate.** `admit()` refuses a new implementer on an issue without a valid, current plan (including when the body was edited after the plan or the issue's `Size:` label differs from the plan's `size`), and on a tracker (a plan of the largest size: its child issues are the work). Turns of a bound implementer are not gated.
- **Self-review is not in the plan.** The implementer self-reviews before every handover (apm-work-issue) and quotes ponytail-review's verdict in the PR body, which the verifier requires; the plan decides only the optional reviewers. The self-review also names, per Must fix, the deterministic check that would have caught it (or `none: <reason>`).

## 2. Markers

An agent comment starts with a marker: an HTML comment on the first line. A comment may carry several, one per line, as its **leading marker lines** (for example `<!-- apm:report -->` followed by `<!-- apm:design-review -->`). The marker is the state protocol. It is never rendered, so it costs the reader nothing.

| Marker | Written by | Phase marker? | Meaning |
|---|---|---|---|
| `<!-- apm:plan -->` | implementer | yes | The plan before implementation |
| `<!-- apm:design-review -->` | design agent | yes | The draft PR is ready for design review ([design-review.md](design-review.md)) |
| `<!-- apm:awaiting-approval -->` | implementer | yes | The PR is ready; approve, comment or `/reject` |
| `<!-- apm:needs-user -->` | implementer, engine | yes | Stuck mid-phase; the next reply resumes that phase |
| `<!-- apm:done -->` | engine | yes | Merged and cleaned up ([merge.md](merge.md)) |
| `<!-- apm:rejected -->` | maintainer, overseer | yes | Closed after `/reject` |
| `<!-- apm:blocked -->` | people, overseer, planner, the board | no | Manual block before work started |
| `<!-- apm:dropped -->` | engine | yes | The maintainer gave the work up (a `drop` answer): the PR is closed with its branch kept, the issue is back in `Triage` |
| `<!-- apm:closed -->` | engine | yes | A maintainer closed the work for good (`apm-flow work close`): on the PR and on the issue, `closed by <who>: <reason>`; the issue is closed as not planned with no state label ([engine.md](engine.md), Closing work) |
| `<!-- apm:promoted -->` | engine, overseer (`apm-flow promote`) | no | Picked from `Backlog` on its own; the line gives the rank inputs |
| `<!-- apm:report -->` | the engine's publisher, for every worker's report | no | An agent's final report: details, then the `apm-report` block ([report.md](report.md)) |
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
| an **Approve** review on the head commit (section 3.1) | `approve` |
| on a PR whose author is a maintainer (GitHub forbids self-approval): a comment that is exactly `/approve`, newer than the head (the time the engine first saw it; the commit date without a snapshot) | `approve` |
| a draft PR whose newest phase marker is `apm:design-review` is no longer a draft | `design-ok`, implement on the same PR |
| any other text, a Request changes review, an inline comment | `revise` |

A `/approve` older than the head is stale. It is ignored, and a new `/approve` is needed. Feedback (any other text, a Request changes review) newer than the newest approval wins over it: the signal is `revise`, and the engine does not merge ([merge.md](merge.md)). Agents never convert their own draft PRs to Ready for review, and they never approve. Before accepting a design draft, the reviewer reads its rendered description: inline **Before** and **After** screenshots of the current proposal (hosted on the `pr-assets` branch, or GitHub attachments), no review-only screenshot files in the diff, and a Figma link or the reason there is none ([design-review.md](design-review.md) section 1). On the board, a maintainer accepts a design with **Accept** (Reviews, in the review sheet of a row in To review), which marks the draft Ready for review at the head commit they saw.

### 3.1 What an approval covers

An approval covers the commit it was given on: an Approve review the commit GitHub records for it, a `/approve` the head commit it is newer than. An Approve review on an older commit than the head is stale like an old `/approve`: neither approval nor feedback. Its text is not acted on either, since approval text is mostly assent; a change request on a moved head is a comment or a Request changes review. A review GitHub reports without a commit counts as stale. Code: `userSignal` in [`protocol.mjs`](../lib/protocol.mjs), and the board's Merging section.

Approval is strict: it covers exactly that commit, and no change keeps it. Any new head (a catch-up merge after a refused merge, a CI fix, a review finding) needs a new approval; nothing carries over. The engine merges only the approved head ([merge.md](merge.md)); what an approval authorizes is [merge.md section 4](merge.md). After a change the implementer pushes, lists it in an `<!-- apm:awaiting-approval -->` comment (a phase marker), and the PR goes back through verification and approval. A conflict it cannot resolve without a decision ends in `needs-user`.

### 3.2 Acting on signals: the engine

The engine reads the signals above from its snapshot every tick (`maintainerJobs` in [`engine/tick.mjs`](../lib/engine/tick.mjs)): `approve` starts no agent (the engine's merge step reads the approval, [merge.md](merge.md)), `revise` and `design-ok` an implementer turn, and a maintainer's reply on a `Blocked` issue resumes it. A signal is acted on once: a run of the same role on the same target admitted after the signal's time covers it, so no acknowledgement is written. A maintainer or the overseer keeps the engine away from an issue or PR with a runtime `hold` (`apm-flow hold <n> --reason <text> [--for <dur>]`, lifted by `apm-flow hold release <n>`); `apm-flow runtime ls` lists every entry with its expiry. For a persistent, GitHub-visible takeover without CLI holds, add the `Manual` mode label (on the issue or its PR, or with the board card's one-click **Take over manually** / **Hand back to APM** toggle): the engine never auto-promotes, auto-implements, auto-revises, auto-verifies or auto-merges a `Manual` item (or a PR linked to a `Manual` issue), cancels any active non-forced run on it, and `admit()` refuses automatic jobs with `manual: #<n> is managed manually` unless `--force` is passed explicitly (for example `apm-flow start verifier <pr> --force`). When the engine cannot settle something by its rules, it raises a decision request and sends it to the overseer ([engine.md](engine.md#overseer)).

**Paused work.** `apm-flow work pause <issue>` also sets the issue to `Blocked`, with an `<!-- apm:paused -->` comment `paused by <who>: <reason>`, but the issue waits for `work resume`, not for an answer: a maintainer's comment does not start it (the engine's hold refuses it until the resume, which sends it with the work) and `status` lists it under Paused work, not Blocked. Resume sets it to `PendingReview` (where it was) or `PendingPick`, with an `<!-- apm:resumed -->` comment ([engine.md](engine.md), Pausing work).

**Hand-set Blocked on live work.** A `Blocked` label a person sets on an issue with live work pauses that work as `work pause` does, in the second tick that sees it (an interrupt of the session is not a pause; engine.md, Pausing work). `apm-flow issue-state <n> Working` refuses a held or paused issue and one a person set to `Blocked`; the engine's own `Blocked` (its `apm:engine-blocked` comment) is still claimed as before.

**Waiting work.** An implementer binding may record a wait as a subscription `{signal, target}` (`main-green`, `issue-closed`, `pr-merged`, `pr-closed`, `pr-ci-finished`; [engine.md](engine.md), Subscriptions). The issue keeps its state label (it is not `Blocked`, and no decision card is opened): the engine sends no turn until the wait holds, then resumes the implementer with one event; a maintainer's comment ends the wait too. A stall's `hold` answer may carry a signal (`decide <id> hold --on <signal>[:<n>]`): the engine then removes the hold itself when the signal holds and retries the stall once (engine.md, Conditional stall hold); the stall's state does not change until then. A planner, reviewer or verifier may wait too: a `failed` report with `subscribe`, or a `subscribe` option the maintainer picks on a planner's or verifier's card, stores the wait on its run instead of a stall or a missing reviewer; when it holds the engine starts that role once more (a planner on the issue, a verifier or reviewer on the PR's current head). The issue and the PR keep their labels (engine.md, Subscriptions of a planner, reviewer or verifier).

### 3.3 Read by the board

The Paseo board reads each repository's engine on its host, read only. The APM panel reads through `apm-flow engine panel --json` in the checkout ([engine.md](engine.md), [design](../../docs/design.md) section 9). The agent avatars on cards read the state directory directly (`server/agents.ts`, [design](../../docs/design.md) 2.6): `runs/active.json` and the run records in `runs/<YYYY-MM-DD>/` (the indexed days and the last two; `ref.issue`, `ref.pr`, `role`, `state`, `backend.agentId`, `provider`, `times`) and `overseer.json` (`agent.agentId`, the engine's overseer agent). These files are specified in [engine.md](engine.md); a change to any of them updates the board's reader and its tests in the same pull request.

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

An agent stuck mid-phase writes `<!-- apm:needs-user -->` instead, with the same two sections. The engine then knows which phase to resume. `apm-flow labels check` (and `apm-flow audit`) reports a `Blocked` issue with neither comment, and an open PR still labeled `Blocked` while its issue is not.

## 5. Agent hand-back

Every agent run ends with the report envelope defined in [report.md](report.md): one `apm-report` block with `role`, `status` and `next` from closed lists. The issue state after an implementer run follows its `status`:

| `status` | Issue state afterwards |
|---|---|
| `awaiting-approval`, `split` | `PendingReview` |
| `design-review` | `PendingDesign` |
| `needs-user`, `failed`, or no valid report | `Blocked` |

After the engine merges the PR, the issue is closed without a state ([merge.md](merge.md) section 3).

An implementer's session stays bound to its issue through every hand-back, until the issue is closed: each follow-up (a verifier fail, a red CI, a maintainer comment) is a new turn of the same session, on the same model ([engine.md](engine.md#implementer-binding)). A merge GitHub refused comes back to it as a `sync-main` turn with GitHub's words ([merge.md](merge.md)); reviewer findings are not routed to it yet. A `failed` implementer report or a missing report stalls the issue instead of starting another agent; the maintainer's next comment on the issue or its PR, whatever its label, lifts the stall (a label change alone does not). Follow-up issues an implementer files (work found beyond its issue) start in `Triage`; no agent sets `PendingPick` or `Backlog` (Tier 0 `approve-work-maintainer-only`). A planner's split is filed by the engine ("The plan comment" above). After `split`, the parent is a tracker: once it has no open PR, its session is archived and the binding removed.

## 6. Branches and worktrees

An implementer works in `<worktreeDir>/issue-<n>` on branch `<branchPrefix><n>` (defaults `.worktrees` and `agent/issue-`). The branch name is how a PR maps back to its issue, so agents never rename it. While a PR is worked on and reviewed, its pushed branch is never rebased or force-pushed: reviewers and the verifier refer to its commits. To catch up with the default branch, merge it.

There is no exception: the engine squash-merges the approved head as it is, pinned with `--match-head-commit` ([merge.md](merge.md)). A ready, approved, same-repository PR targeting the default branch without an issue branch is merged by the same gate; when GitHub refuses it, it goes to `Blocked` for the maintainer.

## 7. Agent prefix

Everything an agent writes to GitHub (issue and PR titles and bodies, every comment) starts with `[<agent>]`, for example `[claude]` or `[codex]`. Shared skill text only ever contains the placeholder. `apm-flow skills install --provider <name>` binds it for a single-owner unit; when multiple providers share a skills directory, the installed unit carries a neutral shared binding and the engine launcher supplies the session's `[<provider>]` prefix in the run prompt.

One exception: an issue filed by the APM board's **New request** has no prefix. The words and the command to file are the maintainer's, the board files it with the maintainer's own `gh` login, the original words are attached in an "Original request" fold, and the body's last line is the hidden marker `<!-- apm:request <id> -->`. The same holds for the board's later updates to that issue on the maintainer's word in the drafting agent's chat.
