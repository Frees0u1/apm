# States, markers and signals

This is the normative protocol of the APM workflow kit. The board, the `apm-flow` CLI and the skills all follow it. Code constants live in [`workflow/lib/protocol.mjs`](../lib/protocol.mjs). When this file and the code disagree, fix one of them in the same PR.

## 1. Issue states

Every **open** issue carries exactly one state label. A **closed** issue carries none. Each state says who has the ball.

| State | Meaning | Set by |
|---|---|---|
| `Backlog` | Recorded, not yet scheduled | Whoever opens the issue (people, agents) |
| `Triage` | Found by an automation; a maintainer decides what to do | The automation that opened it |
| `PendingPick` | Ready for an agent to pick up | A maintainer, the overseer, a planning agent |
| `Working` | An agent claimed it and is working | The dispatcher or the implementing agent |
| `PendingDesign` | A design draft waits on a draft PR | The design agent |
| `PendingReview` | A PR waits for approval, or a merged change is being verified | The implementing agent |
| `Blocked` | Waiting on a maintainer's input: a decision, a definition, access, configuration | Anyone, with a blocker comment (section 4) |

Pull requests carry at most one of `Working`, `PendingDesign`, `PendingReview`, and none once merged or closed.

```mermaid
stateDiagram-v2
  [*] --> Backlog: person or agent opens an issue
  [*] --> Triage: automation opens an issue
  Backlog --> PendingPick: scheduled
  Triage --> PendingPick: maintainer hands it to an agent
  Triage --> Backlog: maintainer defers it
  PendingPick --> Working: claimed
  Working --> PendingDesign: Design mode, draft PR opened
  PendingDesign --> Working: draft converted to Ready for review, or feedback
  Working --> PendingReview: PR opened
  PendingReview --> Working: feedback (revise)
  Working --> Blocked: stuck, needs a maintainer
  Backlog --> Blocked: scheduled but missing input
  Triage --> Blocked: scheduled but missing input
  PendingPick --> Blocked: missing input found before starting
  Blocked --> Working: reply after an agent got stuck (resume the phase)
  Blocked --> PendingPick: reply to a manual block
  PendingReview --> [*]: approved, merged, verified, closed
  Triage --> [*]: recovered, closed
```

| Change | Who | How |
|---|---|---|
| open issue | anyone | with `Backlog` (automations: `Triage`) and a native issue type when the repo has types |
| `Backlog`/`Triage` → `PendingPick` | maintainer, overseer, planner | `apm-flow` or `gh issue edit --add-label PendingPick --remove-label Backlog,Triage` |
| → `Working` | dispatcher or implementer | add `Working`, remove every other state |
| `Working` → `PendingDesign` | design agent | after posting `apm:design-review` |
| `Working` → `PendingReview` | implementer | after posting `apm:awaiting-approval` |
| any → `Blocked` | anyone | **first** post a blocker comment, then swap the label |
| `Blocked` → `PendingPick` | dispatcher | a maintainer replied after the newest `apm:blocked` |
| `Blocked` → resume | dispatcher | a maintainer replied after the newest `apm:needs-user` (an agent's phase marker) |
| `/reject` on a PR | dispatcher | close the PR, delete the branch, issue back to `Backlog` |
| close | lander | remove every state label |

**A reply does not unblock by itself.** It only makes the issue eligible again. The agent that picks it up rereads every maintainer input and checks whether the newest "Needed" was answered. If not, it goes back to `Blocked` with a fresh blocker comment that says what it read and what is still missing.

## 2. Markers

An agent comment starts with a marker: an HTML comment on the first line. The marker is the state protocol. It is never rendered, so it costs the reader nothing.

| Marker | Written by | Phase marker? | Meaning |
|---|---|---|---|
| `<!-- apm:plan -->` | implementer | yes | The plan before implementation |
| `<!-- apm:design-review -->` | design agent | yes | The draft PR is ready for design review |
| `<!-- apm:awaiting-approval -->` | implementer | yes | The PR is ready; approve, comment or `/reject` |
| `<!-- apm:needs-user -->` | implementer, dispatcher | yes | Stuck mid-phase; the next reply resumes that phase |
| `<!-- apm:done -->` | lander | yes | Merged, deployed, verified |
| `<!-- apm:rejected -->` | dispatcher | yes | Closed after `/reject` |
| `<!-- apm:blocked -->` | people, overseer, planner, the board | no | Manual block before work started |
| `<!-- apm:report -->` | any agent, or the overseer for a read-only agent | no | An agent's final report: details, then the `apm-report` block ([report.md](report.md)) |
| `<!-- apm:note -->` | any agent | no | Any other agent comment |

**Phase markers** split old from new: only maintainer comments after the newest phase marker are signals. `apm:blocked`, `apm:report` and `apm:note` mark agent text without moving that line. For example, a verdict posted after the maintainer's approval must not hide it.

Any first line of the form `<!-- <tool>:<word> -->` (for example `<!-- ops:report -->` from a repository's own automation) also marks an agent comment.

## 3. Who counts as a maintainer, and what is a signal

The repository's `.github/apm.yml` lists `maintainers`. A comment or review is a **signal** only when:

1. its author is a maintainer, and
2. it is not an agent comment: the author is not a bot (`user.type == "Bot"`), the first line is not a marker, and the text does not start with an agent prefix such as `[claude]`.

Comments by anyone else (bots, strangers on a public repository, agents) are never signals. Rule 2 matters when agents write as the maintainer (`identity: human`).

| Signal (newest maintainer input after the newest phase marker) | Action |
|---|---|
| `/reject` anywhere in a comment | `reject` |
| an **Approve** review | `land` |
| on a PR whose author is a maintainer (GitHub forbids self-approval): a comment that is exactly `/approve`, newer than the head commit | `land` |
| a draft PR whose newest phase marker is `apm:design-review` is no longer a draft | `design-ok`, implement on the same PR |
| any other text, a Request changes review, an inline comment | `revise` |

A `/approve` older than the head commit is stale. It is ignored, and a new `/approve` is needed. Agents never convert their own draft PRs to Ready for review, and they never approve.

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

An agent stuck mid-phase writes `<!-- apm:needs-user -->` instead, with the same two sections. The dispatcher then knows which phase to resume. `apm-flow labels check` reports a `Blocked` issue with neither comment.

## 5. Agent hand-back

Every agent run ends with the report envelope defined in [report.md](report.md): one `apm-report` block with `role`, `status` and `next` from closed lists. The issue state after an implementer or lander run follows its `status`:

| `status` | Issue state afterwards |
|---|---|
| `awaiting-approval`, `split` | `PendingReview` |
| `design-review` | `PendingDesign` |
| `done` | closed, no state |
| `needs-user`, `failed`, or no valid report | `Blocked` |

## 6. Branches and worktrees

An implementer works in `<worktreeDir>/issue-<n>` on branch `<branchPrefix><n>` (defaults `.worktrees` and `agent/issue-`). The branch name is how a PR maps back to its issue, so agents never rename it. Pushed branches are never rebased or force-pushed. To catch up with the default branch, merge it.

## 7. Agent prefix

Everything an agent writes to GitHub (issue and PR titles and bodies, every comment) starts with `[<agent>]`, for example `[claude]` or `[codex]`. Shared skill text only ever contains the placeholder. `apm-flow skills install --provider <name>` binds it for that provider.
