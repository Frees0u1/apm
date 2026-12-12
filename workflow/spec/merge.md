# Merge: the engine merges, cleans up and records

No agent merges. The engine process merges an approved PR itself (`workflow/lib/engine/merge.mjs`, design: [docs/architecture-v3](../../docs/architecture-v3/README.zh-CN.md) section 8), with the App identity, and `apm-flow merge <pr>` runs the same function by hand (the maintainer, or the apm-polish-pr skill in the maintainer's own session). Merging runs no tests, no deploy and no repository pre- or post-merge steps. There is no lander, no merge lock and no rebase: a pushed branch is never rewritten, and a PR catches up with its base by a merge commit the implementer makes.

## 1. When the engine merges

Each tick, after routing, the engine looks at the open PRs of the snapshot and merges at most one whose gate passes, so GitHub settles one merge before the next PR is judged against the new default branch. All of these must hold on the PR's **current head**; nothing depends on a GitHub ruleset or branch protection:

1. **The maintainer approved exactly that commit** (strict approval): a maintainer's Approve review whose commit is the head, with no later change request by a maintainer on the same commit; or, on a PR a maintainer opened (GitHub does not let them approve it), the `approveCommand` (default `/approve`) posted after the engine first saw the head (`headSeenAt`: the snapshot keeps the time it first showed each PR's current head; a commit's own date is when it was made, not pushed, so a command posted while the maintainer looked at the previous head never approves a head pushed after it, and a command posted between a push and the engine's next snapshot must be posted again). A new head needs a new approval; nothing carries over. **The approval is the maintainer's last word**: a maintainer's comment, change request or `/reject` after it, on the PR or its issue, holds the merge; it is a `revise` signal for the implementer ([states.md](states.md)), whose new head needs a new approval (a maintainer who only said thanks approves again).
2. **The verifier passed that head, or gave no verdict on it** (the maintainer approved anyway). A `fail` or `needs-user` verdict on the head holds the merge, and so does a verifier still checking that head: its verdict comes first.
3. **Every check on the head is green.** The snapshot reads each PR head's `statusCheckRollup` (its overall state and up to 50 contexts). The engine judges every check, not only the ones a ruleset marks required; GitHub still enforces its own required checks when the engine merges. Pending checks: the PR waits (not a failure). A check that finished without passing (failure, timed out, cancelled, stale, action required, startup failure; a commit status in `failure` or `error`), or a rollup state `FAILURE`/`ERROR` with no listed red check: no merge; the red CI is the implementer's `ci-fix` turn (one naming no check when none is listed). A head with no checks at all waits 5 minutes after the engine first saw it (CI may not have registered its runs yet), then merges without checks (a repository without CI); `apm-flow merge` on a head the engine's snapshot has not shown waits too.
4. The PR is open, not a draft, not from a fork, targets the default branch, and neither it nor its issue is `Manual`, `Blocked` or `Working`. The issue's implementer is not in a turn and has no event waiting in its inbox (a `ci-fix`, the maintainer's feedback, a turn not yet started): it may push a new head. A dispatch-wide pause stops every merge; a hold on the PR or its issue stops that one.

The verifier gate before it ([engine.md](engine.md)): a head whose CI is red never starts a verifier, and a live verifier on a head that turned red is cancelled; a verifier starts only after the implementer handed the head over (`awaiting-approval`, no turn running) and its checks are green.

## 2. The merge

The engine writes its intent (`merges.json`: PR, issue, head, branch, base, state `merging`), then runs `gh pr merge <pr> --squash --match-head-commit <head>` with the App identity. `--match-head-commit` makes GitHub refuse the merge if the head moved after the gate read it.

| Outcome | What the engine does |
|---|---|
| Merged | The cleanup (section 3), one `merged` event, the intent removed. When `gh` fails after GitHub merged (a lost reply), the PR's state decides: `MERGED` is a success. |
| Checks still running | Not tried: the gate waits. |
| Conflict, or GitHub refused the merge (a branch that must be up to date, a required check GitHub still misses) | A conflict is also seen before any approval: the engine's conflict step sends a `sync-main` event once per (PR head, default-branch head) for a PR the snapshot shows as `CONFLICTING`, without waiting for approval or a verdict. After a refusal, GitHub's own words go to the issue's bound implementer as a `sync-main` turn about that head ([engine.md](engine.md#implementer-binding)): it merges the default branch in, runs the checks and pushes; the new head is verified and approved anew. The refused head is not tried again. |
| The head is not the approved one | Not merged: the new head goes through verification and the maintainer approves it anew. |
| Rate limit, network error, GitHub 5xx | Backs off (1, 2, 4 ... minutes, at most 15) and tries again; after 5 failures in a row the merge is recorded as a stall for the overseer and keeps backing off. |
| A stand-alone PR (no issue branch) GitHub refused | The PR goes to `Blocked` with GitHub's words and says it is outside APM, so nobody updates it; the maintainer updates the branch or closes it, and approves the new head (or runs `apm-flow merge <pr>`). No `sync-main` event is sent: no implementer is bound to the branch. |

### A PR outside the agent branch scheme

The engine binds an implementer to a PR by its branch name only (`<branchPrefix><n>`). A PR on any other branch (for example one a maintainer's session opened) is **outside APM**: it has no implementer, so a conflict or a refusal is never routed to anyone, and the board and `apm-flow status` say so.

A closing reference is a weaker, read-only link (`workflow/lib/engine/link.mjs`, from the snapshot's `closingIssuesReferences`, kept on the PR as `closes`). When the branch maps to no issue and the PR closes **exactly one open issue that no other open PR links** (by its branch or by a closing reference of its own), the engine queues a verifier for the PR once it is in `PendingReview` (the PR's or that issue's label) or approved by a maintainer; the verifier job carries no issue, so a verifier fail never becomes an implementer job. Drafts do not count as another PR. Separately, the gate holds **any** PR whose branch maps to no issue and that closes an open issue with `no-verdict` until a verifier verdict exists on its head, whether or not another PR names that issue, so an approval alone never merges it; `apm-flow merge <pr>` reads the closing references live and applies the same hold. It never binds an implementer, sends `sync-main` or touches the branch. A PR linked by its branch keeps today's gate ("approved without a verdict" stays).

Duplicates: open, non-draft PRs on the same issue family (the same linked issue, by branch or closing reference, or one on a parent and one on its child) each carry `duplicateOf`, the other PRs' numbers, so only one gets reviewed. The engine closes and relabels nothing.

The engine does not presume the repository's GitHub settings: it acts on what GitHub answers. A repository that does not require branches to be up to date merges a PR that is behind; only a real conflict goes back to the implementer. A repository that requires it gets the same `sync-main` route when GitHub refuses.

When the outcome of a `merging` intent is unknown (the tick stopped), the next tick looks at the PR's state; GitHub may lag, so it looks up to three times before dropping the intent and letting the gate decide again.

## 3. After the merge

In this order, each step tried once; a step that fails is a leftover named in the `merge.done` event and in a signal for the overseer, never a reason to undo or retry the merge:

1. **Branch.** The PR's remote branch is deleted (a branch already gone is fine).
2. **Issue.** If the issue is still open, an `<!-- apm:done -->` comment names the merged commit and the issue is closed; then its state labels are cleared (close first, so a failed label call never leaves it open). When the issue is a split's child (`Part of #<parent>`) and every child in the parent's engine-filed `## Children` list is now closed, the tracker gets the same treatment: boxes ticked, an `<!-- apm:done -->` comment listing the children, closed, its state labels cleared.
3. **PR labels.** The PR's state labels are cleared.
4. **Verifier memory.** The lessons the verifier proposed in its latest report on the PR go into a local verifier memory ([memory.md](memory.md)); a tracked memory changes only through a PR.
5. **Agents.** The issue's implementer binding is retired: the agents of its ended runs and its bound session are archived, then the workspace once none of its runs is live, and the binding is removed. `apm-flow merge` without `--paseo` has no agent backend: it leaves the binding (a leftover says so), and the engine host's closed-work sweep archives its agents and workspace and removes it once the issue is closed.
6. **Event.** One `merged` event `{ repo, pr, issue, base, sha, files }` in `events.jsonl` and a `merged` signal (key `merged:pr-<pr>`), once per PR and merged commit. `files` comes from `gh pr view --json files` (a PR with more than 100 files lists them from the paginated `pulls/<pr>/files` API).

Anything that should follow a merge (upgrading the machine that runs the kit, a deploy) subscribes to `merged` events; it is not part of the merge. The APM repository's [maintainer checklist](../../.github/apm/post-merge.md) lists the upgrade steps a maintainer runs by hand until such a flow exists. `commands.deploy` is kept for that flow; the engine never runs it.

## 3a. The merge queue record

Every tick, on every path (a normal pass, a dispatch-wide pause, a tick that finished a merge cleanup, GitHub rate limiting; never on a dry run), the engine writes `merge-queue.json` in the state directory after the merge step: `{ v: 1, at, snapshotAt, paused, prs: [...] }`. It is built from the snapshot and the engine's own files and calls nothing on GitHub (for a PR whose snapshot comments are partial it reuses the items the merge step already read). `snapshotAt` is the date of the snapshot it judged (`null` without one); `paused` is the reason nothing merges (a dispatch-wide pause, `GitHub rate limited until <time>`) or `null`. `apm-flow engine panel --json` (`mergeQueue`, plus `merged`: the `merged` events of the last 15 minutes as `{ pr, issue, sha, at }`) and `apm-flow status` (a "Merge queue" section, and `mergeQueue` in `--json`) show it from the file.

One entry per open, non-draft PR without the `Manual` label (on the PR or its issue) that is in `PendingReview` or has a maintainer approval: `{ pr, issue, title, head, approvedHead, approvedBy, outside, linkedBy, linkedIssue, duplicateOf, stage, why, clears, needsYou, attempts, until }`. `approvedHead` is the commit of the newest maintainer approval that no later change request on that commit takes back; when it is not `head`, the approval is stale. `outside` is true when the branch maps to no issue; `linkedBy` is `"closes"` (and `linkedIssue` the issue) when a closing reference links it, else `null`; `duplicateOf` lists the open PRs on the same issue family. `apm-flow status` prints `[outside APM: no implementer, no verifier]` (or `[outside APM: verifier via #n]`) and `[duplicate of PR #x]`. A refused merge of an outside PR reads `conflicts with main: outside APM, so nobody syncs it; update the branch yourself or close it` (a conflict) or `GitHub refused the merge: <first line>; outside APM, so nobody updates it`.

Stages (first match wins): `merging` (a `merges.json` record `merging` or `merged` on this head, or a merge finished this tick); `refused` (GitHub refused this head); `backing-off` (a transient failure, `attempts` of `MERGE_ATTEMPTS` and `until`); `waiting` with code `conflicting` (the snapshot shows the PR as `CONFLICTING`; checked before the approval and checks reasons, since GitHub runs no CI on it; a `blocked`, `fork`, `base`, `working` or `verifier-needs-user` hold, or a stalled implementer, keeps its own entry; no event is sent from a snapshot older than the implementer's last turn end); `waiting` with the first other hold of a PR that has no approval of its head (see below); `stale-approval` (approved only an older commit); `awaiting-approval`; `waiting` (checks pending or not registered yet, the implementer in a turn or with events waiting, a verifier still running); `held` (any other gate failure, a runtime hold, a pause); `unknown` (the snapshot cut the PR's comments and the merge step did not read the rest this tick, so the verdict cannot be judged; the entry has `partial: true`); `next` (the gate passes and nothing holds it: it merges when its turn comes, one merge per tick).

A PR without an approval of its head is `awaiting-approval` (or `stale-approval`) only when the approval is the one thing missing. Otherwise the entry is `waiting` with the first of these holds, in the order a merge would meet them, except that the verifier's question to the maintainer comes first (only the maintainer clears it): `verifier-needs-user`; the implementer in a turn or with events waiting; reviewers still open, findings not sent, or a review-fix not handled (`reviewers`); `verifier-fail`; `verifier-running`; `conflicting`; `checks-red`, `checks-pending`, `no-checks`; `no-verdict` (no verdict on this head and no verifier running). `apm-flow status` ("Your review"), the overseer, notifications and the board's approve list read this record: a PR is listed only when its stage is `awaiting-approval` or `stale-approval`, or its `needsYou` is true. An entry counts only for the head it was written for and not when its stage is `unknown`; a PR without such an entry (a draft, a stale record, no record yet) keeps the earlier rule. What may merge does not change.

`why` is the gate's reason and `clears` what ends the hold, by a stable hold code (`needsYou` is true for `blocked`, `verifier-needs-user` and a refused stand-alone PR):

| Code | Clears when | Needs you |
|---|---|---|
| `no-head`, `draft`, `fork`, `base`, `manual` | the PR has a head, is ready for review, targets the default branch, loses `Manual` (a fork's PR is merged by hand) | no |
| `blocked` | the maintainer answers the blocker | yes |
| `working` | the implementer hands over | no |
| `conflicting` | the implementer merges the default branch in and pushes (stage `waiting`; `why` is `conflicting: sync-main sent` once the event went out) | no |
| `no-approval` | a maintainer approves this head (shown as `awaiting-approval` / `stale-approval`, only when no other hold applies) | no |
| `reviewers` | the reviewers report and the implementer addresses their findings; `why` is the reviewer gate's text, which names admit's refusal of a queued reviewer (`reviewer not started: …`, `; resumes by itself` for a quota or timed pause, no approval hint then) | no |
| `no-verdict` | the verifier is started and reports on this head; `why` is `verifier not started: <admit's reasons>` (with `; resumes by itself` likewise) while its job waits refused in the queue | no |
| `later-words` | the implementer answers the maintainer's words after the approval | no |
| `verifier-fail`, `checks-red` | the implementer pushes a fix | no |
| `verifier-needs-user` | the maintainer answers the verifier | yes |
| `checks-pending`, `no-checks` | the checks finish or register | no |
| `runtime-hold`, `paused` | the hold is lifted, dispatch resumes | no |
| `implementer-turn`, `implementer-inbox`, `verifier-running` | the turn ends, the events are handled, the verifier reports | no |
| `backoff` | the back-off ends | no |
| `refused` | the branch is updated and the new head approved | stand-alone PR only |

## 4. What an approval authorizes

A maintainer's approval of a PR's head authorizes the engine to merge that commit and clean up after it, nothing else: no change to the branch, no deploy, no change to repository settings, labels or workflows, no other PR. Tier 0 ([permissions.md](permissions.md)) forbids every agent to run `gh pr merge`, the merge API or `apm-flow merge`, and to push to the default branch, whatever its policy or grants; only the engine process merges.

## 5. Formal releases

APM’s formal releases use plain SemVer `X.Y.Z`. The release line starts at `0.6.0`. Default to the next patch in the latest released line and reserve a minor bump for substantial changes. Only the GitHub repository owner may authorize the next minor (`X.(Y+1).0`) by submitting an Approve review on its release PR with the exact body `/release-minor X.Y.0` for the proposed version. The usual head approval rules still apply. A major bump requires a change to this policy.

An explicitly requested formal release PR bumps the npm version and records release notes in the matching CHANGELOG section. Its README review covers top-level capabilities, quick start and installation. PR CI validates the version sequence against the base’s stable release tags and verifies the board installs from Git and reaches `running` in a throwaway Paseo daemon. The Release workflow checks authorization again, verifies the Git install, and tags the merged version-bump commit. A repeat run can publish its existing correct tag. The commit at that tag packs as the plain release version.

## 6. CI prereleases

After the check and Git-install jobs pass on an ordinary push to `main`, CI publishes a GitHub prerelease for that commit with the tag `vX.Y.Z.<github.run_number>.<short-hash>`. The base `X.Y.Z` comes from the merged `package.json`. The npm archive uses `X.Y.Z-ci.<github.run_number>.g<short-hash>` so npm accepts it. CI leaves the repository version and CHANGELOG untouched. A rerun uses the same tag and resumes any draft, and prereleases never replace the latest formal release. Commits that change the npm version go through the formal Release workflow.
