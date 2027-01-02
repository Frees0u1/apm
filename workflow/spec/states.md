# States, markers, and signals

This document defines the normative protocol of the APM workflow kit. The board, `apm-flow` CLI, and skills follow it. Code constants live in [`workflow/lib/protocol.mjs`](../lib/protocol.mjs) and [`shared/markers.mjs`](../../shared/markers.mjs). When this specification and the code disagree, update one of them in the same PR.

## 1. Issue states

Every **open** issue carries exactly one state label. A **closed** issue carries none. Each state identifies the current owner.

| State | Meaning | Set by |
|---|---|---|
| `Backlog` | Recorded and acceptable to schedule; the engine can promote it automatically (section 1.1). | Maintainers, the supervisor, and agents filing work |
| `Triage` | A maintainer must decide whether to do the work, its scope, or the next step. | Issue forms (anyone), automations, and agents filing work whose scope needs a decision |
| `Ready` | Ready for an agent to pick up. | Maintainers, the engine or supervisor (from `Backlog`), and planning agents |
| `Working` | An agent claimed the issue and is working on it. | The implementing agent started by the engine |
| `DesignReview` | A design draft waits for review on a draft PR. | The design agent |
| `PendingReview` | A PR waits for approval, or a merged change is under verification. | The implementing agent |
| `Blocked` | Waiting on maintainer input (decision, definition, access, or configuration). | Anyone, with a blocker comment (section 4) |

**`Ready` is a state, not a PR status.** The state `Ready` (a label on an issue) means that an agent can pick the issue up. A pull request that is "Ready for review" is a different thing: GitHub shows it when the PR is not a draft. The two words share only the English word. The state was named `PendingPick` before #408; `apm-flow migrate` renamed it once ([config.md](config.md#migration-of-the-state-name)), and nothing reads or writes the old name afterwards. The `ready` signal, the `ready:<role>:pr-<n>` keys and the status line `Ready <n>` keep their names.

Pull requests carry at most one state label from `Working`, `DesignReview`, `PendingReview`, or `Blocked` (set via `apm-flow pr-label <pr> <state|none>`), and none once merged or closed (`PR_STATES` in [`workflow/lib/protocol.mjs`](../lib/protocol.mjs)). Label the open PR of a `Blocked` issue as `Blocked` (`apm-flow pr-label <pr> Blocked`); the For you model ([merge.md](merge.md#3b-the-for-you-model)) never gives a `Blocked` PR a merge stage, even if it is approved. The PR is an In flight row with stage `blocked`, or a Needs you item when its merge hold is marked `needsYou`. The board also treats an open PR as blocked whenever a linked issue is `Blocked`. When a maintainer unblocks the issue, the engine sends a revise turn to the bound implementer session, which moves the PR to `Working` (`apm-flow pr-label <pr> Working`) and then back to `PendingReview` or `DesignReview` on handover. `apm-flow audit` and `apm-flow labels check` report any open PR still labeled `Blocked` while its issue is not. An open PR can also carry one verdict label (`Verdict:Pass` or `Verdict:Fail`), managed by the workflow ([report.md](report.md#verdict-labels)).

**Review request.** When an agent creates a PR (draft or ready), it names the first maintainer as reviewer (`gh pr create --reviewer <login>`) and verifies that GitHub recorded the request (`reviewRequests`). If the request is missing, the agent requests it via `POST repos/{owner}/{repo}/pulls/<pr>/requested_reviewers` and records any GitHub refusal in the PR body. GitHub does not allow a PR author to review their own PR, so a PR opened under the maintainer's own login (`identity: human`) has no review request and the maintainer approves with `/approve`. A review request alone does not make a PR ready; CI, `PendingReview`, and `<!-- apm:awaiting-approval -->` control readiness. Because a maintainer's review removes their request, the agent restores a missing request whenever the PR waits on the maintainer again (`apm:awaiting-approval` or `apm:design-review`; checked by `ensureReviewer` in [`workflow/lib/ops.mjs`](../lib/ops.mjs)).

```mermaid
stateDiagram-v2
  [*] --> Backlog: maintainer or agent files work
  [*] --> Triage: anyone files an issue, or scope needs a decision
  Backlog --> Ready: scheduled, or promoted (section 1.1)
  Triage --> Ready: maintainer hands it to an agent
  Triage --> Backlog: maintainer defers it
  Ready --> Working: claimed
  Working --> DesignReview: Design mode, draft PR opened
  DesignReview --> Working: draft converted to Ready for review, or feedback
  Working --> PendingReview: PR opened or revised, handed over, or manual work handed back (work handback)
  PendingReview --> Working: feedback (revise)
  DesignReview --> PendingReview: accepted design handed over with awaiting-approval, PR no longer a draft
  Working --> Blocked: stuck, needs a maintainer
  Backlog --> Blocked: scheduled but missing input
  Triage --> Blocked: scheduled but missing input
  Ready --> Blocked: missing input found before starting
  Blocked --> Working: reply after an agent got stuck (resume the phase)
  Blocked --> Working: reply to a manual block (the engine starts the next phase)
  [*] --> Ready: the board marks an issue with no state ready
  Blocked --> Backlog: answered ask, back to the prior state
  Blocked --> Ready: answered ask, or planned again
  Blocked --> DesignReview: answered ask or quota block lifted, draft PR open
  Blocked --> PendingReview: answered ask, quota block lifted, or work resumed
  Working --> Triage: dropped (a drop answer, /reject)
  Backlog --> Triage: dropped
  Ready --> Triage: dropped
  DesignReview --> Triage: dropped
  PendingReview --> Triage: dropped, or /reject
  PendingReview --> Ready: a merged stage accepted, or merged with Refs, plan the next one (section 1.3)
  Blocked --> Triage: dropped
  PendingReview --> [*]: approved, merged, verified, closed
  Triage --> [*]: recovered, closed
  Backlog --> [*]: closed (work close)
  Ready --> [*]: closed (work close)
  Working --> [*]: closed (work close)
  DesignReview --> [*]: closed (work close)
  Blocked --> [*]: closed (work close, tracker closed)
```

`test/lifecycle.test.ts` keeps this diagram aligned with [`workflow/lib/lifecycle.mjs`](../lib/lifecycle.mjs) (`ENGINE_MOVES`) and [`shared/contracts.ts`](../../shared/contracts.ts) (`BOARD_TRANSITIONS`). Every move the board, engine, or CLI makes must appear as an edge above (or in the board's three extra steps below), and every diagram edge must correspond to a code move. Run `npm run state-chart` to compare both sides.

| Transition | Actor | Mechanism |
|---|---|---|
| Open issue | Anyone | Presets `Triage` via issue forms. Maintainers, the supervisor, and agents can file directly into `Backlog` when no maintainer decision is needed. Set a native issue type when `issueTypes` is configured ([labels.md](labels.md#issue-types)). |
| `Backlog` / `Triage` → `Ready` | Maintainer, supervisor, planner | `apm-flow issue-state <n> Ready` or `gh issue edit --add-label Ready --remove-label Backlog,Triage`. |
| `Backlog` → `Ready` (automatic) | Engine, supervisor | Engine Backlog step (`backlog.promote` event) or `apm-flow promote <n>`, which posts `<!-- apm:promoted -->` (section 1.1). |
| Any → `Working` | Implementer | Add `Working` and remove all other state labels. A revise turn moves the PR to `Working` as well. |
| `Working` → `DesignReview` | Design agent | Update the draft PR description per [design-review.md](design-review.md), hand back `design-review` (the engine publisher adds `<!-- apm:design-review -->` to the posted report, then moves issue and PR to `DesignReview`). |
| `Working` → `PendingReview` | Implementer | Push the PR head, hand back `awaiting-approval` (the engine publisher adds `<!-- apm:awaiting-approval -->` to the posted report, then moves issue and PR to `PendingReview`; the label moves after the marked comment, so maintainer input made once the label shows counts as new) (a revised design draft hands back `design-review`, gets `<!-- apm:design-review -->` and returns to `DesignReview`; while an agent revises the draft, or a job for it waits, the draft is not listed for review, even if it still carries `DesignReview`). GitHub CI judges on the PR; the engine does not merge a red head. Until handover, the PR stays `Working` and is not listed for review (the board lists it once it carries `Verdict:Pass` on its current head). If the agent dies before handover, the issue stays `Working` and the engine's run timeout recovers it. |
| `Working` PR, or PR with no state label → `DesignReview` or `PendingReview` (PR label only) | Engine tick | The report named no PR, or the PR never got the label `Working`, so the publisher did not label the PR, but the issue waits in `DesignReview` or `PendingReview`. The step `handover-pr-sync` gives the open PR the label of its issue when the PR is idle and its draft state and newest phase marker match the handover. Otherwise it records a `handover-pr-drift` stall. The publisher also looks up the open PR of the issue when the report and the run name none ([engine.md](engine.md#delivery), "Handover PR lookup"). |
| `DesignReview` → `PendingReview` | Engine publisher | The design was accepted (the PR is no longer a draft) but the labels still show `DesignReview`. The implementer hands back `awaiting-approval`. After it posts the report, the publisher moves issue and PR to `PendingReview`. A draft PR in `DesignReview` does not move. |
| Any → `Blocked` | Engine, maintainer | A worker's `needs-user` or `failed` report keeps the issue's current phase label while its `ask` or `stalled` decision card is open ([engine.md](engine.md#decision-requests)). Non-supervisor engine runs cannot set `Blocked` on an issue or PR: Tier 0 (`blocked-engine-only` in [permissions.md](permissions.md)) and the `apm-flow issue-state` / `apm-flow pr-label` CLI refuse it without changing labels and direct the worker to hand back a `needs-user` report instead. The CLI treats a caller as an engine run when its `PASEO_AGENT_ID` names a run in engine state; a person's own agent session may set `Blocked`. `Blocked` is set only when the maintainer parks the issue (`work pause`, the `Block (park)` option on an `ask` card, or manually). When blocking manually, post the blocker comment **first** (section 4), swap the issue label, and label any open PR `Blocked`. An unexplained `Blocked` label (no open dependency, no valid current blocker comment, open decision, stall, run, pause, quota cause, `Manual` label, or `Epic` label) receives an `ask` card (Unblock to `board.unblockTo`, Reply, or Drop) and is flagged by `apm-flow doctor`. A blocker comment is valid when a maintainer or the App bot wrote it, it has a non-empty **Reason** and **Needed** (section 4), and no decision, resume, later blocker comment, phase marker or maintainer comment follows it. An open dependency (`Depends on #<n>` or the native "blocked by" relation) also explains the label. See [engine.md](engine.md#decision-requests). |
| `PendingReview` → `Ready` / closed | Engine | A maintainer answers a stage card (`accept`, `close`; section 1.3). |
| `Blocked` → prior state | Engine | After a maintainer answers an unexplained-`Blocked` card, a stand-alone PR merge-refusal card, or a legacy `engineBlocked` `ask` card, `Blocked` returns to the prior state (hand-set `Blocked` or paused work stays) and the worker wakes once. |
| `Blocked` → resume | Engine | A maintainer reply after the newest `<!-- apm:blocked -->` or `<!-- apm:needs-user -->` sends the bound implementer its next turn (implement without a PR, revise with one) and lifts any stall. Revise moves the open PR off `Blocked` to `Working` first. |
| `/reject` on a PR | Maintainer, supervisor | Close the PR, delete the branch, and move the issue to `Triage`. |
| Close | Engine | After merge, close the issue and remove all state labels ([merge.md](merge.md) section 3). |

**On the board.** The Tasks tab moves an issue only along this diagram, plus three steps: any state to `Blocked` (with the blocker comment, section 4), `PendingReview` to `Triage` (as `/reject` does), and `Blocked` to `Ready` (marking an unblocked issue ready for the engine). An issue with no state can move to `Backlog`, `Triage`, `Ready`, or `Blocked`. Moves to or from state labels outside these seven are unrestricted, and repositories without all seven state labels move freely. `DesignReview` renders inside the `Working` column, so the board does not offer `Working` → `DesignReview` (the design agent sets it); Move still offers `DesignReview` → `Working`. The server validates each move against current labels, except when repairing an issue that has two state labels. **Reply & unblock** moves to `board.unblockTo` without this check. Cards in kit-workflow states show a one-click primary button (**Ready** for no state/`Triage`/`Backlog`/unblocked `Blocked` → `Ready`; **Start now** for `Ready` via `apm-flow admit` + `apm-flow start implementer <n>`, switching to **Open agent** if an active implementer run is in the snapshot or prompting to jump if `admit` detects it running; **Open agent** for `Working`; **Review design** for `DesignReview`; **Review** for `PendingReview`; **Answer** for `Blocked` with something waiting). The board never sets `Working` or `PendingReview` manually; custom states and custom workflows show no primary button. Code: `canMove`, `moveRefusal` in [`shared/contracts.ts`](../../shared/contracts.ts); `issuePrimaryAction` in [`shared/cards.ts`](../../shared/cards.ts).

**A reply does not unblock by itself.** A maintainer reply only makes a `Blocked` issue eligible again. The resuming agent rereads all maintainer inputs and verifies whether the newest **Needed** item was answered. If not, it moves the issue back to `Blocked` with a new blocker comment stating what it read and what remains missing.

### 1.1 Picking from Backlog

When `Ready` has no ready work for free implementer capacity, the engine promotes from `Backlog` after `fill`. `apm-flow pool` and `apm-flow promote` expose the same ranking for manual use. Selection is mechanical from labels, body, and state files.

The engine promotes eligible `Backlog` issues to `Ready` (never while paused or drained), posts a one-line `<!-- apm:promoted -->` comment as the bot, and logs a `backlog.promote` event in `events/<day>.jsonl` (shown in `apm-flow status` and in `apm-flow engine panel` output). The next tick starts them through normal admission gates.

An issue qualifies when all of the following hold:
- open and labeled `Backlog`;
- no `Manual` label, no `Epic` label, no active `defer` or `hold` runtime entry, and no label in `dispatch.backlog.exclude`;
- no open dependency (GitHub native "blocked by" first, else `dependsPattern` in the body);
- has a native issue type when `issueTypes` is configured;
- no open PR linked to it (branch `<branchPrefix><n>`);
- trusted: opened by a maintainer or (with `identity: app`) the bot account, or its latest `labeled: Backlog` event came from one of them. Issues filed or labeled `Backlog` by strangers are never picked.

An issue that the type rule alone keeps out is listed, not hidden. `apm-flow pool` and `apm-flow status` show its number, priority, reason, and remedy. The list appears even when no candidate qualifies and even when budget or capacity stops Backlog work. `apm-flow promote` names the same reason for that issue. A missing type reads `issue type missing`. A type outside `issueTypes` names that type. A read without type data reads `issue type unavailable`. Once the type is set, the issue returns to its priority rank on the next scan. With `issueTypes: []`, the list is empty. The list creates no decision card, notification, or engine event, and it does not change `needsUser`. Code: `typeProblem` and `backlogTypeExclusions` in [`workflow/lib/protocol.mjs`](../lib/protocol.mjs).

Issues with the largest size label (the last `size` label in the catalog) are not auto-implemented; a planner splits them into child issues (section 1.2). Once the engine has filed every child, it moves the parent to `Blocked` with the reason `task breakdown` (an engine blocker comment carrying `<!-- apm:blocked -->` and `<!-- apm:engine-blocked -->`; the move is `planner-split-block` in [`workflow/lib/lifecycle.mjs`](../lib/lifecycle.mjs), along the existing edges into `Blocked`), so nothing starts it again. If filing fails part way, the parent keeps its state and the publish fails, so the engine publishes again until it succeeds (the report comment, the filed children and the blocker comment are never posted twice). A paused parent gets the blocker comment too, and `apm-flow work resume` leaves a parent with filed children `Blocked`. A `Blocked` issue whose body lists engine-filed children (`<!-- apm:child <key> -->`) is explained: it gets no unexplained-`Blocked` card, no `apm-flow doctor` warning, no `needsUser` entry and no push notification. The tracker sweep closes the parent and clears `Blocked` when every child is closed ([merge.md](merge.md)).

**One queue order.** Ready dispatch (`Ready`), planner order, Backlog promotion, `apm-flow status` and `apm-flow pool` all use the same order: priority (catalog order, unlabeled last), then lowest issue number. The issue number is the age; the engine records no ready time. Issue type and size do not rank: they only decide eligibility (a listed type when `issueTypes` is set; the largest size goes to a planner). An issue with an open dependency does not rank: it waits, and takes its ranked place once the dependency closes. Waiting issues are listed with prerequisites before dependents (a dependency cycle ends in queue order, all waiting). There is no priority inheritance: a prerequisite keeps its own priority. The rank is not a promise to start: a plan-less, held, deferred or refused issue can be passed by a lower rank, and a promoted issue can show rank 2 when rank 1 waits for a split. `status` shows the rank and priority of the next Ready issues and the open issues each waiting issue depends on; `pool` lists `Ready` in this order, waiting issues last. Code: `compareQueue`, `queueOrder` and `backlogCandidates` in [`workflow/lib/protocol.mjs`](../lib/protocol.mjs).

**Board order.** The Tasks board shows the `Ready` and `Backlog` columns in the order the engine takes work. The first cards are the engine's candidates, in the order of `dispatch-order.json` ([engine.md](engine.md)). The candidates of `Ready` are the issues that `fill` offers to admission: a valid plan, no implementer, and not held, deferred or waiting. The candidates of `Backlog` are the issues that the promotion step can promote. Every other issue of the column follows the candidates in queue order. When the record is missing, unreadable, of another version or older than 15 minutes, the board shows the whole column in queue order. Other columns keep their order.

Budget limits: at most `dispatch.capacity.implementer` (default 5) running, at most `dispatch.backlog.maxPerRun` promoted per run (default: the cap), and only while at least one unpaused implementer provider is below its Backlog quota limit. That limit is the lowest of `dispatch.backlog.quotaPercent` (default 70), `quota.pausePercent`, and `quota.startWorkPercent` when set. Backlog checks apply that limit to both weekly windows (`isLongWindow`) and session windows with the session estimate (`runningTurnEstimate`). The session must have more than the cost of one turn left after a deduction of that cost per pending turn or start that lacks a strictly later provider read. The cost of one turn is learned from the usage history of the pool (5 points when the history is too short; [engine.md](engine.md), Session estimate). Each issue promoted earlier in the same tick counts as `+1` planned turn on that provider so near-threshold session usage does not promote a burst. General admission and `syncQuotaPauses` pause on weekly windows at `quota.weeklyAskPercent` (default 98, or the provider override). If the quota guard is off or usage is unknown, only the cap applies (`apm-flow pool` reports this). Set `dispatch.backlog.enabled: false` to disable automatic promotion.

When `quota.startWorkPercent` is set, new implementations from `Ready` and automatic `Backlog` promotions also require a provider below its effective start threshold. Reserved work stays queued while the engine continues collecting reports and handling maintainer signals.

`apm-flow promote <n>` moves the issue to `Ready` and posts `<!-- apm:promoted -->` with the rank (`rank <n> of <m>`) and the priority.

### 1.2 Plans

No implementer starts without a current plan (`docs/architecture-v3/README.zh-CN.md` section 4; code: `workflow/lib/plan.mjs`, `workflow/lib/engine/planning.mjs`).

- **Who plans.** Each tick, the engine assigns a planner (`apm-plan-issue`) to every `Ready` issue, then every trusted `Backlog` candidate in rank order, that lacks a current plan, up to free planner slots. Issues with `Manual`, a hold, a deferral, an open dependency, an agent PR, or an implementer binding are skipped. A planner run admitted after the issue's last relevant change covers it. A maintainer's answer to a decision on the issue (`answer.at`) counts as a relevant change, so the engine starts one new planner run (including after a restart).
- **Epics.** An epic is an issue with the `Epic` label. It is a tracker above the split items. Its state is `Backlog` plus `Epic`, and it does not get `Manual`. The engine starts no planner and no implementer on an epic. `admit()` refuses both with `epic: #<n> is an epic: its items are the work`, and the engine never promotes an epic from `Backlog`. The Ready list leaves an epic out and `readySkipped` gives the reason `epic`. An epic in `Blocked` gets no unexplained-state card. `apm-flow status` lists each open epic after its other lines (`Epics`, then one indented line for each item). The state of an item is its state label, or `closed` when the item is not open. A split item adds `done/total` children from its own tracker checklist. The `--json` output has the data in `epics`. The status read makes no extra GitHub call. An epic causes no `needsUser` entry and no push notification. The board shows the same on the card of the epic, which has no primary button. The Tasks tab shows each epic and each standalone split parent in a separate Trackers section, not in a state column. An item of an epic in the same repository shows only on the epic card while its state is `Backlog` or the blocked state. An item in `Ready` or a later state also stays in its state column. The section changes only where the board shows a card. It adds no state and no lifecycle edge. The items of an epic are planned as in this section: an item of the largest size gets a planner split, and a PR-sized item goes to an implementer. A tracker has at most two levels: the epic, the split item, and the PR-sized child of that item. `apm-flow doctor` warns (`trackers.depth`) when an epic lists an epic or when a tracker sits at a third level. **Exit criteria.** An epic has an exit-criteria section when its body has a level-2 or level-3 Markdown heading with the text "Exit criteria", and at least one non-empty line follows it before the next heading. The match ignores case and allows a trailing colon. When every item of such an epic is closed, the engine ticks the boxes but does not close the epic. It posts one `<!-- apm:epic-exit -->` comment that lists the items and names the exit criteria. It opens one maintainer-only decision card with the key `epic-exit:<n>`. **Close the epic** closes the epic as completed and clears its state labels. **Keep it open** posts one `<!-- apm:epic-exit-answered -->` comment and changes nothing else. After either answer, no new card opens: the marker on GitHub keeps the rule after the engine prunes the answered card. If an item is not closed when the maintainer answers **Close the epic**, the epic stays open and the card opens again. A `Manual` epic gets no comment and no card. An epic without the section, and a tracker without the `Epic` label, close when all items close.
- **Parked epics.** An open issue with both labels `Epic` and `Epic:Parked` is a parked epic. `Epic:Parked` is a `custom` label in the example catalogs, and `apm-flow labels sync` creates it. The marked items of the epic (`apm:child` lines of its checklist) and the marked split children of those items are parked work. `workflow/lib/parked.mjs` gives one lookup of parked work, from the open issue list. Snapshot admission and live admission both use it. `admit()` refuses a new planner start and a new implementer start on parked work with `parked epic #<n>: new work on #<m> waits until Epic:Parked is removed`. `--force` does not skip this gate. A job in the queue is checked again at each tick, so a job queued before the park waits and starts after the release. A planner start for the issue is judged also when the job names a PR. Live admission reads the open issue list. A tick that has no snapshot also reads it live. When that read fails, or no reader exists, eligibility is unknown, and admission refuses the start with `parked: cannot read the open issues`. A snapshot that a job check refreshes during the tick gives the later jobs of that tick its own parked lookup. A bound implementer turn, a verifier, a reviewer and a run in progress are not new work, so the gate does not stop them. The Ready list, the planner selection and Backlog promotion leave parked work out, so it takes no rank, no planner slot and no promotion slot. A bound issue keeps its place in the Ready list for its turns. Queued planner jobs for parked work take no planner slot. `readySkipped` gives the reason `parked epic #<n>`. `apm-flow pool` and `apm-flow promote` apply the same rule. To release, remove `Epic:Parked`: the state is the label, so the engine keeps nothing to clear, and a restart changes nothing. `apm-flow epic park <n>` and `apm-flow epic release <n>` do this for a maintainer. Both use one operation, `setEpicParked` (`workflow/lib/epic-park.mjs`). It refuses an agent session and a gh login that is not in `maintainers`. It accepts only an open issue with the label `Epic`. It changes only the label `Epic:Parked`, and a repeat call writes nothing and exits 0. After a successful write it sets that issue's labels in the cached snapshot, under the snapshot lock and only for this repository's snapshot. A failed write leaves the snapshot as it was. An epic without the label has no park. A park causes no `needsUser` entry, no decision card and no push notification. `apm-flow status` adds `parked` and `parkedIssues` (the open items and split children that wait) to each entry of `epics`, and the `Epics` line says `parked`. The Ready count and `nextUp` leave parked work out. The board shows the park on each epic card as a **Released** or **Parked** switch. It reads the label `Epic:Parked`, and it writes with `apm-flow epic park|release <n> --json`. The board adds no rule of its own: a refusal of the command shows on the card, and the card keeps its value. A park does not change the tracker sweep, the issue states or the other epic labels.
- **The plan comment.** The planner reports `planned`; the publisher posts the report on the issue with `<!-- apm:report -->` and `<!-- apm:plan -->` leading and sets the issue's `Size:` label from the plan (missing labels are repaired on later ticks). A `Size:` label that differs from the plan's size is replaced too, before the comment is posted, when it is still the label the planner started with (the run's `sizeAtStart`); a label that changed during planning, or a run with no `sizeAtStart`, is left alone, and the plan is then stale. If the replacement fails, nothing is posted and the publisher tries again. Only trusted comments (maintainer, or the App under `identity: app`) count. The comment ends with one fenced `apm-plan` block (the last block counts):

  ```apm-plan
  {"v":1,"size":"M","ac":["AC-1 …"],"nonGoals":["…"],"paths":["workflow/lib/engine/**"],
   "review":{"reviewers":[{"focus":"…","paths":["workflow/lib/engine/**"]}],"why":"…"}}
  ```

  Field rules: `size` names a size label (`M` or `Size:M`); `ac` has at least one acceptance criterion; `paths` lists likely files, folders, or globs; `review.reviewers` has `0` to `review.maxReviewers` entries (at least one when `paths` or a reviewer's paths overlap `review.criticalPaths`); `review.why` is required. `check` is optional (`<lint|type|test|doctor|api>: <what it checks>` or `none: <reason>`) and required for `Bug` issues when the plan arrives. `browser` is optional (`true` or `false`): `true` when an acceptance criterion needs screenshots or a real browser, also when `paths` has no UI file. The engine then treats the work as browser work ([engine.md](engine.md), Browser work). A plan without the key stays valid. A plan of the largest size is a split and must include `children` (at least two `{key, title, body, size, dependsOn, type?}` items, each sized for one PR, with `dependsOn` referencing earlier child keys or open issue numbers). The planner never writes to GitHub: the publisher files each child in the parent's state (`Ready` or `Backlog`), copies `Priority:`/`Area:` labels, adds `Part of #<parent>` and `Depends on #<n>` lines, links sub-issues and "blocked by" natively (best effort), and appends `- [ ] #<n> <title> <!-- apm:child <key> -->` to the parent tracker without duplicating existing children. Admission starts a child only after its dependencies close. When the last open child closes, the engine checks off the tracker boxes, comments, and closes the tracker (propagating upward if the tracker is itself a child). An invalid `planned` block is re-asked like a missing report. A planner with no valid block at all is re-asked for the whole report: the plan with its `apm-plan` block, then the `apm-report` block ([engine.md](engine.md#delivery)).

  The filer checks the child key and request marker first. Then it compares normalized titles among open issues. It prefers a direct child, then the lowest issue number at the same priority. A native parent, an exact `Part of #<n>` line or a marked checklist entry identifies a child. The filer checks at most two levels under the same open epic. It records the reused number in the checklist and uses it for later dependencies. It preserves an existing native parent and skips known links and self-dependencies.

  On retry, the filer reads the current native links for each open child, including children already in the checklist. It attempts only missing links. If two keys share an issue, the filer remembers successful writes for the rest of the pass.
- **Compatibility line.** The plan text has a `Compatibility:` line. It names the config key, state layout, CLI flag, marker or skill contract that the change touches, and the migration, or `none`. The `apm-plan` block has no field for it (process rule 4 in `CONTRIBUTING.md`).
- **Deferred work stays tracked.** The plan names each part of the request that it defers for later implementation, in a non-goal or in a later issue. A part that the plan drops, with no later build, needs only its reason in the non-goals. For each deferred part, the plan states how the work stays tracked: an issue that the planner files inline with `apm-flow request file`, an open issue that covers the work, or a PR that will end with `Refs #<n>` ([merge.md](merge.md), "Merged with `Refs`"). The same rule binds the implementer and the verifier. A PR that has `Closes #<n>` and leaves proposed work with no tracking issue is a blocking issue for the verifier.
- **Current, stale, frozen.** A plan becomes stale if a maintainer comments after the plan, the issue body is edited after the plan (by a maintainer, unknown editor, or the bot on a non-split issue; engine tracker updates on split issues do not invalidate the split), or the issue's `Size:` label differs from the plan's `size`. An issue with no `Size:` label stays valid so the engine can repair it. Once an implementer binds to the issue, the plan freezes: later comments become implementer turns, and departures are recorded in **Deviations from the plan** in the PR body. Plans must include repository-required deliverables (such as docs and spec updates for user-visible changes) rather than excluding them in `nonGoals`, unless a maintainer comment explicitly waives them; when a plan non-goal conflicts with a repository rule, the repository rule wins and the implementer records the departure in **Deviations from the plan**. A maintainer reply on a `Blocked` issue with no bound implementer triggers re-planning.

**Verification gap.** When an acceptance criterion needs screenshots or a real-browser run, the planner reads `verification` from the config and looks for an entry whose `paths` match the plan's `paths`. With no matching entry, the plan names the gap and the planner ends with `needs-user` before work starts, unless a maintainer comment or decision already picked an option: the planner then follows it and records it in the plan. The options are: add a `verification` entry first, go on with a one-off capture request through the broker, or drop the criterion. With the one-off option the plan holds the exact plain capture command. The rule applies only to such criteria. The implementer with no matching entry runs the capture command one time so that the broker asks the maintainer, and never hands back "no allowed command" without that request.
- **The plan gate.** `admit()` refuses a new implementer on any issue without a valid, current plan and on any tracker (largest-size split). Follow-up turns of a bound implementer are not gated.
- **Self-review.** When `selfReview.enabled` is `true`, the implementer runs the skill named by `selfReview.skill` before every handover (`apm-work-issue`) and quotes its verdict in the PR body (naming a deterministic check or `none: <reason>` per Must fix), and the verifier checks both the entry and the selected skill-load evidence. When `selfReview.enabled` is `false`, the implementer skips self-review and the verifier requires neither. The plan controls only optional independent reviewers.

### 1.3 A merged stage outside the closing path

A PR on a branch outside `branchPrefix` that merges with `Refs #n` (not a closing keyword) leaves #n open in `PendingReview`, with no PR and nothing running. The engine's `stage-decisions` step finds such an issue when it meets all of these in two ticks in a row: it is open and in `PendingReview`, not `Manual`, held or paused, and not a split parent; no open PR links to it (by branch, by a closing reference, or by `Refs`, `References`, `Part of`, `Follow-up to` before `#n`, or `(#n)` in the title); nothing runs, is queued, stalled or asked on it. It then reads the issue's cross-references from GitHub (one GraphQL call, at most once per 10 minutes per issue, never while rate limited) and uses the newest merged PR of this repository that refers to it. It opens one maintainer-only `ask` card per issue and merged PR (key `ask:stage:issue-<n>:pr-<m>`, `context.role` `stage`):

| Option | Effect |
|---|---|
| `accept` | Posts the decision comment, which also carries `<!-- apm:stage-accepted -->`, retires the issue's idle implementer binding (a bound session would resume the old plan on "continue it"; the answer waits and retries while it cannot be retired), and moves the issue to `Ready`. A trusted `apm:stage-accepted` comment counts as new input to the plan like a maintainer comment (section 1.2), so the old plan is stale and a planner plans the next stage; no implementer starts on the old plan. |
| `wait` | Posts the decision comment only. The same PR gets no new card for 7 days. |
| `close` | Closes the issue as completed, clears its state label and finishes a tracker whose children are closed. |

An answer is applied only while the issue is still open in `PendingReview` and still a candidate (no PR, job or run appeared since the card opened); otherwise the decision comment says nothing changed and no marker is posted. Each step is recorded, so a retry repeats none. The card is dismissed when the issue closes, leaves `PendingReview`, or gets an open PR, a queued job or a live run. A plain maintainer comment does not dismiss it. The engine does not read acceptance from chat or from a comment's text.

**A merge on an APM branch with `Refs`.** The same rule applies to a PR on the issue's own branch (`<branchPrefix><n>`), for example a design PR whose accepted design still asks for implementation. When the engine merges such a PR, and its title or body refers to #n (`Refs`, `References`, `Part of`, `Follow-up to` before `#n`, or `(#n)` in the title) and GitHub lists no closing reference to #n, the cleanup does not close #n. It posts one `<!-- apm:stage-accepted -->` comment that names the PR and the merged commit, posts no `apm:done` comment, and moves the issue to `Ready` (lifecycle edge `merge-stage`). The cleanup retires the implementer binding as it does for every merge. The old plan is stale, so a planner plans the work that is left (a plan of the largest size splits it). A retry posts the comment only once. With `Closes #n`, or with no reference to #n, the cleanup closes the issue as before ([merge.md](merge.md#3-after-the-merge)). No card is opened, because the engine already knows the answer.

### 1.4 A handed-back PR with no implementer agent

A PR can reach a turn with no implementer agent that APM started (a maintainer wrote it in Manual mode and handed it back). The engine starts no agent for it by itself. It opens a maintainer-only card with `new` (a new agent takes the waiting events) and `manual` (adds `Manual` to the issue and drops the events). The issue keeps its state label while the card is open. A maintainer's `apm-flow start implementer` and the retry of an orphan stall count as consent and open no card. See [engine.md](engine.md#starting-work-by-hand).

## 2. Markers

Agent comments begin with one or more **leading marker lines** of the form `<!-- <tool>:<word> -->` (for example, `<!-- apm:report -->` followed by `<!-- apm:design-review -->`). Markers are invisible in rendered Markdown and drive the state protocol. Code: `PHASES`, `leadingMarkers`, `phaseOf` in [`shared/markers.mjs`](../../shared/markers.mjs).

| Marker | Written by | Phase marker? | Meaning |
|---|---|---|---|
| `<!-- apm:plan -->` | Planner (via publisher) | yes | The plan before implementation |
| `<!-- apm:design-review -->` | Engine publisher, for an implementer `design-review` report | yes | The draft PR is ready for design review ([design-review.md](design-review.md)) |
| `<!-- apm:awaiting-approval -->` | Engine publisher, for an implementer `awaiting-approval` report | yes | The PR is ready; approve, comment, or `/reject` |
| `<!-- apm:needs-user -->` | Implementer, engine | yes | Stuck mid-phase; the next reply resumes that phase |
| `<!-- apm:done -->` | Engine | yes | Merged and cleaned up ([merge.md](merge.md)) |
| `<!-- apm:rejected -->` | Maintainer, supervisor | yes | Closed after `/reject` |
| `<!-- apm:blocked -->` | People, supervisor, planner, board | no | Manual block before work started |
| `<!-- apm:dropped -->` | Engine | no | Maintainer dropped the work (`drop` answer): PR closed with branch kept, issue moved to `Triage` |
| `<!-- apm:closed -->` | Engine | no | Maintainer closed the work (`apm-flow work close`, or the `Close issue as not planned` answer on an `ask` or `stalled` card): `closed by <who>: <reason>`, issue closed as not planned with no state label ([engine.md](engine.md)). Every `ask` card offers `None of these — Reply` for a free-text answer |
| `<!-- apm:promoted -->` | Engine, supervisor (`apm-flow promote`) | no | Promoted from `Backlog` automatically; includes the rank and priority |
| `<!-- apm:report -->` | Engine publisher | no | Worker final report: details followed by the `apm-report` block ([report.md](report.md)) |
| `<!-- apm:note -->` | Any agent | no | Any other agent comment |

**Phase markers** (`PHASES = ["plan", "design-review", "awaiting-approval", "needs-user", "done", "rejected"]` in [`shared/markers.mjs`](../../shared/markers.mjs)) separate old input from new: only maintainer comments after the newest phase marker count as signals. Readers scan consecutive leading `<!-- <tool>:<word> -->` lines at the top of a comment in any order; a blank line, non-marker text, or trailing text on a marker line ends the run, and markers further down (quoted or in code blocks) are ignored. When multiple phase markers appear in the leading run, the last one wins. Non-phase markers (`apm:blocked`, `apm:report`, `apm:note`, `apm:dropped`, `apm:closed`, `apm:promoted`) identify agent text without moving the phase boundary. Any leading `<!-- <tool>:<word> -->` line (for example `<!-- ops:report -->`) also marks a comment as agent text.

## 3. Maintainers and signals

`.github/apm.yml` (and `.github/apm.example.yml`) lists `maintainers`. A comment or review is a **signal** only when:

1. its author is in `maintainers`, and
2. it is not agent text: the author is not a bot (`user.type == "Bot"`), the first line is not a marker, and the text does not start with an agent prefix such as `[claude]`.

Comments by bots, non-maintainers, or agents are never signals. Rule 2 prevents agent comments from acting as signals under `identity: human`. One exception exists, and it is not a signal. The engine posts a maintainer's answer to a decision as an `<!-- apm:decision -->` comment. The verifier treats that comment as maintainer input when the decision is in its brief. The comment starts or stops no phase.

| Signal (newest maintainer input after newest phase marker) | Action |
|---|---|
| `/reject` anywhere in a comment | `reject` |
| **Approve** review on the head commit (section 3.1) | `approve` |
| On a PR authored by a maintainer (GitHub forbids self-approval): a comment that is exactly `/approve`, newer than the head (first seen by the engine, or commit date without a snapshot) | `approve` |
| Draft PR whose newest phase marker is `apm:design-review` is converted to Ready for review | `design-ok` (implement on the same PR) |
| Any other text, Request changes review, or inline comment | `revise` |

The engine refuses an implementer `design-review` report on a PR that is no longer a draft, because that report would start a new `design-ok` turn. It asks the agent again to implement the accepted design and then hand back `awaiting-approval` (or `needs-user`). The refusal stays on the run, so a stall for no report names it. A design-only issue with no code left hands back `awaiting-approval` on the same PR.

A `/approve` older than the head is stale and ignored. Feedback newer than the newest approval overrides it: the signal becomes `revise` and the engine does not merge ([merge.md](merge.md)). Agents never convert their own draft PRs to Ready for review and never approve. Before accepting a design draft, verify its rendered description: inline **Before** and **After** screenshots hosted on `assetBranch` (default `pr-assets`) (or GitHub attachments), no review-only screenshot files in the diff, and a review link: a valid `Prototype: <server> <slug>/r<N>` line, else a Figma link, else the reason there is none ([design-review.md](design-review.md) section 1). On the board, **Accept** (Reviews sheet) converts the draft to Ready for review at the head commit shown.

### 3.1 Approval scope

An approval covers only the exact commit it was given on: the commit GitHub records for an Approve review, or the head commit a `/approve` comment is newer than. An Approve review on an older commit or without a recorded commit is stale (neither approval nor feedback). Code: `userSignal` in [`workflow/lib/protocol.mjs`](../lib/protocol.mjs), and the board's merge column placement.

Approval does not carry over to any new head (catch-up merge, CI fix, or review fix). The engine merges only the approved head ([merge.md](merge.md)). After any push, the implementer hands back `awaiting-approval`, the engine publisher adds `<!-- apm:awaiting-approval -->` to the posted report, and the PR goes through verification and approval again. An unresolvable conflict ends in `needs-user`.

### 3.2 Engine signal handling

Each tick, the engine reads signals from its snapshot (`maintainerJobs` in [`workflow/lib/engine/tick.mjs`](../lib/engine/tick.mjs)): `approve` starts no agent (the merge step consumes it), `revise` and `design-ok` send an implementer turn, and a maintainer reply on a `Blocked` issue resumes it. Each signal is acted on once (covered by a run of the same role admitted after the signal's timestamp).

- **Holds.** `apm-flow hold <n> --reason <text> [--for <dur>]` keeps the engine off an issue or PR (`apm-flow hold release <n>` lifts it; `apm-flow runtime ls` lists active holds).
- **Manual mode.** Adding the `Manual` label (on the issue or PR, or via the board's **Take over manually** / **Hand back to APM** toggle) stops automatic promotion, implementation, revision and verification on the issue and its linked PR (an approved, green PR still merges, and needs no verifier verdict: [merge.md](merge.md)), cancels active non-forced runs, and makes `admit()` refuse automatic jobs with `manual: #<n> is managed manually` unless `--force` is passed.
- **Decisions.** When the engine cannot settle a situation by rules, it opens a decision request for the supervisor ([engine.md](engine.md#decision-requests)).
- **Handing manual work back.** `apm-flow work handback <issue|pr> [--agent <id> | --no-agent]` checks the agent, the PR body's evidence and the state, then asks the engine to bind the agent, re-verify a head whose newest verdict is a fail, move an open non-draft PR and its issue to `PendingReview`, wake a `Working` issue that has no PR (a card asks when no agent is named) and remove `Manual` last, with an `<!-- apm:handback -->` comment ([engine.md](engine.md)).
- **Paused work.** `apm-flow work pause <issue>` sets the issue to `Blocked` with `<!-- apm:paused -->` (`paused by <who>: <reason>`). Maintainer comments do not resume paused work; `apm-flow work resume <issue>` restores it to `PendingReview` (if it had a PR) or `Ready` with `<!-- apm:resumed -->` ([engine.md](engine.md)).
- **Hand-set `Blocked` on live work.** A manual `Blocked` label on an issue with live work pauses it on the second tick that observes it. `apm-flow issue-state <n> Working` refuses held, paused, or manually blocked issues (engine-set `Blocked` with `apm:engine-blocked` remains claimable).
- **Waiting work (subscriptions).** An implementer binding can record a `{signal, target}` wait (`main-green`, `issue-closed`, `pr-merged`, `pr-closed`, `pr-ci-finished`; [engine.md](engine.md)). The issue keeps its state label and no decision card opens; the engine resumes the implementer when the signal holds or a maintainer comments. A stall's `hold --on <signal>[:<n>]` removes the hold and retries once when the signal holds. A planner, reviewer, or verifier can also wait via `subscribe` on a `failed` report or a picked `needs-user` option, starting a fresh run of that role when the signal holds.

### 3.3 Board reads

The Paseo board reads each repository's engine state read-only. The APM panel calls `apm-flow engine panel --json` ([engine.md](engine.md), `docs/design.md` section 9). Card agent avatars read the state directory directly (`server/agents.ts`, `docs/design.md` section 2.6): `runs/active.json`, run records in `runs/<YYYY-MM-DD>/` (indexed days plus the last two: `ref.issue`, `ref.pr`, `role`, `state`, `backend.agentId`, `provider`, `times`), and `supervisor-session.json` (`agent.agentId`, the engine's supervisor agent; `server/agents.ts` falls back to the legacy `overseer.json` when the new file is absent). The board keeps each parsed run record with its file's modification time and size and parses it again only when either changes; the entry of a file that is gone is dropped, and a file that cannot be read or parsed is not kept. Any format change to these files must update the board reader and its tests in the same PR.

## 4. Blocker comment

Before moving an issue to `Blocked`, post a blocker comment:

```markdown
<!-- apm:blocked -->
[<agent>] <one sentence>

**Reason**

<what is missing and why work cannot continue>

**Needed**

<a direct question for the maintainer, or options: "A. … / B. …, reply A or B">
```

An agent stuck mid-phase posts `<!-- apm:needs-user -->` instead, with the same **Reason** and **Needed** sections, so the engine knows which phase to resume. `apm-flow labels check` and `apm-flow audit` report any `Blocked` issue lacking both markers, and any open PR still labeled `Blocked` when its issue is not.

## 5. Agent hand-back

Every worker run ends with the report envelope defined in [report.md](report.md). After an implementer run, the issue state follows `status`:

| `status` | Issue state afterwards |
|---|---|
| `awaiting-approval`, `split` | `PendingReview` |
| `design-review` | `DesignReview` |
| `needs-user`, `failed`, or no valid report | `Blocked` |

After the engine merges the PR, it closes the issue and removes all state labels ([merge.md](merge.md) section 3).

An implementer session stays bound to its issue until the issue closes; follow-ups (verifier fail, red CI, maintainer comment, refused merge `sync-main`) arrive as new turns of the same session on the same model ([engine.md](engine.md#implementer-binding)). A `failed` or missing implementer report stalls the issue without starting another agent; the maintainer's next comment on the issue or PR lifts the stall (a label change alone does not). Follow-up issues filed by an implementer start in `Triage`; no agent sets `Ready` or `Backlog`. After `split`, the parent is a tracker; once it has no open PR, its session is archived and the binding removed.

## 6. Branches and worktrees

An implementer works in `<worktreeDir>/issue-<n>` on branch `<branchPrefix><n>` (defaults: `.worktrees`, `agent/issue-`). Do not rename the branch: it maps the PR back to the issue. Never rebase or force-push a pushed PR branch; merge the default branch to catch up.

The engine squash-merges the approved head as-is with `--match-head-commit` ([merge.md](merge.md)). A ready, approved, same-repository PR targeting the default branch without an issue branch uses the same gate; if GitHub refuses the merge, the PR is labeled `Blocked`.

## 7. Agent prefix

Every issue title, PR title, body, and comment written by an agent starts with `[<agent>]` (for example, `[claude]` or `[codex]`). Shared skill files keep the literal `[<agent>]` placeholder. `apm-flow skills install --provider <name>` binds it for single-owner directories; for shared skill directories, the engine launcher supplies the session's `[<provider>]` prefix in the run prompt.

Exception: issues filed via the board's **New request** have no prefix. The board files them under the maintainer's own `gh` login, attaches the original text in an "Original request" fold, and appends `<!-- apm:request <id> -->` on the last line. Subsequent board updates to that issue follow the same rule. A request that was never filed is not an issue: the board's **Clear** on a failed request removes it from the Requests list only, and changes no issue or label.
