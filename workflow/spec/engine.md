# Engine: run registry, admission, signals, decisions, snapshot

Status: architecture v3 (engine core, Paseo backend, launcher, engine host, delivery and publisher, permission broker). Design: [docs/architecture-v3](../../docs/architecture-v3/README.zh-CN.md); the v2 design that these sections still build on: [docs/architecture-v2/03](../../docs/architecture-v2/03-lifecycle-architecture.md) sections 3.2, 3.3 and 3.5. Code: [`workflow/lib/engine/`](../lib/engine/).

The engine is deterministic code with no LLM context. It owns the loop that today lives in the overseer's head: read state once per tick, decide by rule, start runs, collect their results and ask for a judgment only when a rule says so. The core has no Paseo import; backends are adapters behind one interface.

The run registry is the only record of runs. `status` and `engine runs` read it. Only the engine creates runs, and only the engine starts workers: as Paseo agents, through the launcher. The board's engine host runs one tick per repository every interval (below); `apm-flow engine tick` runs one pass from the shell; without `--paseo` it starts nothing, and admitted work becomes a `ready` signal.

`apm-flow migrate --apply` imports the v1 ledger once: each `running` line in `agents.md` (and archived `previous/*/agents.md`), newest per issue or PR and role, becomes a run in state `lost` with backend `{ kind: "v1", agentId }`, so it is routed like any lost run ([config.md](config.md)); a retry of one whose issue or PR is closed is dropped (Fill, below).

## Files

All in the repository's state directory (`apm-flow state`). They belong to the repository, not to an overseer: `overseer claim` never moves them.

| File | Content |
|---|---|
| `runs/<run>.json` | one record per run, written atomically under a per-run mutex |
| `events.jsonl` | append-only log: run transitions (`kind: run`), field updates (`run.update`), Backlog promotions (`backlog.promote`), signals, acks, decisions and answers. Past 8 MiB it becomes `events.1.jsonl` (one previous generation kept) and a new log starts |
| `signals/<key>.json` | the durable signal queue |
| `decisions/<id>.json` | decision requests and their answers |
| `queue.json` | jobs routing made that could not start yet (capacity, quota, a hold), or that were admitted without a launcher and wait for a run; retried every tick. An implementer follow-up never waits here: it is an event in the issue's inbox |
| `implementers/<issue>.json` | the issue's implementer binding: its session, pinned model, inbox, current turn and budgets ([Implementer binding](#implementer-binding)) |
| `drops.json` | work the maintainer gave up (a `drop` answer) that the drop step has still to carry out: `{ v, drops: [{ issue, pr, by, decision, reason, at, error }] }` |
| `stalls.json` | stall facts the engine recorded (`{ v, stalls: [{ key, kind, issue, pr, reason, at }] }`): work that cannot go on by rule until the maintainer's next instruction |
| `engine.lease` | the single-engine lease: `host`, `pid`, `at` of the tick in progress |
| `snapshot.json` | the last GitHub snapshot |
| `usage.json` | the last usage report Paseo gave per provider: `{ v, at, providers: { <paseo id>: { status, fetchedAt, windows: [{ id, label, usedPct, resetsAt }], error } } }` (Quota, below) |
| `overseer.json` | the overseer session's claim (`id`, `host`, `since`, `seen`, `paseoAgentId` inside Paseo), the overseer agent the engine started (`agent: { kind, agentId, provider, at }`) and the watch it was last briefed on (`watch: { digest, keys, at }`) |
| `watch.json` | what the overseer watches, computed every tick (below, "Overseer"): `{ v, at, digest, facts: [{ key, kind, issue, pr, text, since }] }` |
| `narrative.json` | the overseer's last status for the maintainer (`apm-flow overseer say`): `{ v, at, by, now, stuck, needs, watch }` |
| `state.json` | the state layout's version (`{ v: 3, at, changes }`), written by the first v3 tick ([Upgrade on restart](#upgrade-on-restart)) |
| `engine.json` | health: `host`, `pid`, `lastTick`, `durationMs`, `error`, `runs` (count per state), `snapshotAt`, `intervalSeconds`, `rateLimit` (`limit`, `remaining`, `resetAt`, `cost`, `identity`), and `rateLimitBackoff` (`attempts`, `until`, `at`) when rate-limited |

- **GitHub identity & rate limits.** When `identity: app`, `apm-flow engine tick` reads GitHub (snapshots, checks, labels, comments) with the GitHub App's installation token, keeping the maintainer's personal login for maintainer-only actions (approving PRs, moving cards, replying to blockers). The snapshot query includes `rateLimit { limit remaining resetAt cost }` at zero extra cost and records it in `snapshot.json` and `engine.json`. On a GitHub rate-limit error, the tick records an exponential back-off (`rate limited until <until>`, 60 s up to 15 min) in `engine.json`, skips GitHub refreshes until `until`, and defers GitHub-dependent starts in `fill()` (and keeps any rate-limited start `starting` instead of recording `failed`). `apm-flow engine status` and the board's APM panel show the remaining GraphQL budget and reset time; `apm-flow doctor` warns below 500 points or while rate-limited. The board's list reads (`listIssues`, `listPrs`) reuse the engine's fresh `snapshot.json` instead of polling GitHub directly, and `approvePr` / `selfApprovePr` pre-checks use REST (`gh api repos/<repo>/pulls/<n>`) to stay off the GraphQL quota.

## Run record

```json
{
  "v": 2, "run": "a0a289520cd1", "repo": "acme/widgets",
  "ref": { "issue": 100, "pr": 137 }, "role": "verifier", "phase": "verify", "attempt": 2,
  "state": "running",
  "startedBy": { "kind": "engine", "cause": "<run or decision id>" },
  "backend": { "kind": "paseo", "agentId": "…" },
  "provider": "codebuddy", "model": "deepseek-v4-pro", "thinking": "high",
  "permission": { "policy": "review", "caps": ["read", "gh-read"], "mode": "auto" },
  "times": { "admitted": "…", "starting": "…", "started": "…", "ended": null, "reported": null, "published": null, "recorded": null, "updated": "…" },
  "note": null, "result": null, "delivery": null, "routed": null
}
```

`role` is one of `implementer`, `verifier`, `planner`, `reviewer`, `setup`. `phase` defaults from the role (`implement`, `verify`, `plan`, `review`, `setup`); an implementer run is one turn of the issue's bound session ([Implementer binding](#implementer-binding)); its phase is the turn's kind (`implement`, `review-fix`, `revise`, `ci-fix`, `sync-main`). `cwd` is the agent's worktree (the backend's; the launcher's only for a run without a worktree of its own), where the outbox is read. `result` is the run's report (the `apm-report` envelope, [report.md](report.md)); `delivery` says where it came from (`source`: `last-message` or `outbox`, `path`, `text`: the details and the block), the sources `checked`, how often the agent was re-asked (`asks`), when (`askedAt`) and which turn failed (`failedTurn`), and the publisher's result (`published`) or its last error (`publishError`). `permissions` maps each permission request the broker saw to its decision (`approve`, `deny`, `pending`); `asks` holds the requests still pending for the maintainer (`subject`, the `rule` that left it pending, the proposed grant `pattern`, `at`), which the board's panel lists.

## States

| State | Meaning | Next |
|---|---|---|
| `queued` | admitted (`admit()` passed), waiting for the launcher; the design's `admitted` | `starting`, `failed`, `cancelled` |
| `starting` | the launcher called the backend | `running`, `waiting`, `ended`, `failed`, `lost`, `cancelled` |
| `running` | the backend confirmed the run | `waiting`, `ended`, `lost`, `cancelled` |
| `waiting` | running, but a permission request or a question is pending | `running`, `ended`, `lost`, `cancelled` |
| `ended` | the turn completed or the process exited; the report is being collected | `reported`, `no_report`, `running` (re-asked), `cancelled` |
| `reported` | a valid report was found | `published`, `recorded`, `cancelled` |
| `published` | the report is on GitHub with its labels (the publisher, below) | `recorded` |
| `recorded` | routing was applied | terminal |
| `failed` | the start failed | terminal |
| `lost` | the backend has no agent for the run and no end was seen | terminal |
| `suspended` | awaiting quota on its original provider session (`queued: quota`) | owns target only |
| `no_report` | ended, and no report after every source and re-ask | terminal |
| `cancelled` | stopped on purpose | terminal |

Rules:

- A run with no backend handle (a backend `kind` and an `agentId`) cannot be `running` or `waiting`.
- Several runs of one role on one issue coexist. Routing looks at the newest by `attempt`.
- `lost`, `no_report` and `failed` are never silent: they queue a `run` signal. An implementer's `lost` or `failed` turn goes back to its issue's inbox and is sent again to the bound session when it is still there (at most 2 in a row, then a stall); when the session is gone the issue stalls (below, Recovery order); its `no_report` stalls the issue. A reviewer that fails is missing at once (below). A verifier or planner run that is lost, gives no report or fails stalls its target at once ([Decision requests](#decision-requests)). The engine starts no new agent by itself after a failure: every replacement or fresh run is the maintainer's answer to the stall's decision (the overseer may recommend it). Every such stall's reason carries what the run left behind (`delivery.evidence`, `evidence.mjs`: how many seconds each turn ran after its message, the start of its last message, the backend's error, for a lost run its note), so a provider failure (a quota wall it did not name, a crash) can be told from a task failure. An orphan stalls at once. Until a tick has routed them, `status` lists them under "Runs needing attention".
- Every state change appends one event to `events.jsonl`.

## Implementer binding

One implementer session per issue is the single writer of its code from the first turn until the issue is merged or closed (docs/architecture-v3 section 5). `implementers/<issue>.json`:

`{ v, issue, pr, agent: { kind, agentId, sessionKey, workspaceId?, run, provider, model }, provider, model, thinking, worktree, worktreeKey, since, lastHandoverHead, handoverPending, handovers, inbox: [event], turn, counts, stall, split?, seen, history, goneAt? }`

- **Turns.** A run is one turn sent to the bound session. Kinds: `implement` (start), `revise` (a verifier fail, a maintainer comment or changes requested), `ci-fix` (a red CI on the current head), `sync-main` (the engine's merge was refused: a conflict, or a branch GitHub wants up to date; the event quotes GitHub's words, [merge.md](merge.md)), and `review-fix` (reviewer findings), reserved for later: the engine posts no `review-fix` event yet. No other agent writes the PR's branch: the engine merges without a worktree. The turn message names the current head, what to handle (each event with its source and head) and the previous handover head (`lastHandoverHead`, where the next incremental self-review starts), and tells the session to start by reading the GitHub state.
- **Handover head.** An implementer's `awaiting-approval` report names the head it handed over (`head`, [report.md](report.md)); the engine records it as `lastHandoverHead`. A report without one leaves the handover pending (`handoverPending`) until the verifier reports the head it checked; the engine never takes it from a snapshot that may be older. A turn sent while it is pending says the previous handover head is not recorded.
- **Inbox.** Every follow-up is an event `{ key, kind, head, source, text, at }`. One turn at a time: events arriving while a turn runs wait and are merged into the next turn, whose kind is the most urgent present (`sync-main`, `ci-fix`, `revise`, `review-fix`, `implement`). An event about a head that is no longer the PR's head is dropped (`implementer.drop`); an event key already handled is not added again. A red CI is one `ci-fix` event per head and set of failed check runs (a CheckRun by its id, a commit status by its name and time): a check that fails again after a re-run on the same head is a new event. When the same failures are still red in a snapshot taken after the `ci-fix` turn ended (no push, no re-run, no question to the maintainer), the issue stalls.
- **Pinned model.** The provider, model and thinking are pinned when the first session is created; every turn and every replacement uses them (`pinned` in admission). A profile change affects new issues only. Only the maintainer changes them, by answering a maintainer-only `implementer-handoff` decision (recovery step 4; options `model-<n>`, one per other implementer provider the config allows, and `wait`; an agent's answer is refused, the overseer may recommend one): the binding is re-pinned (`implementer.repin`), a turn still waiting on quota is cancelled and its events go back to the inbox, the answer is the maintainer's event for the next turn (it lifts the stall), and that turn goes to a replacement on the new model (without a named model, the replacement's resolved model is pinned). The decision opens when only a model change ends a stall: a pinned provider that the config no longer defines (it cannot come back by waiting; capacity, pauses, holds and quota wait instead), or a turn that waited on quota longer than `quota.handoffAfter`.
- **Recovery order.** (1) The bound session when its agent still exists with the bound provider conversation, runs on the pinned model and (Paseo) its worktree is on the issue's branch (`<branchPrefix><n>`, or the same name with dashes, as Paseo named worktree branches before v3: `agent-issue-218`), and is in the run's permission mode or can be switched to it with the backend's `setMode` (never into a bypass mode, `run.mode` event): the turn is sent to it. A session whose mode cannot be switched is not used for the turn. (2) Else a replacement on the same model carrying the old conversation (`forkContext`). (3) Else a replacement on the same model that reads its context from GitHub. A replacement is a new agent, so it needs the maintainer: without an approval on the binding (`replaceApproved`: a `retry` of the stall, `sessionGone`, a Hand off, or a resume after a hard off) the turn's run is cancelled, its events go back to the inbox and the issue stalls with `sessionGone` and the reason in plain words (its agent no longer exists, it runs another model, its worktree is on branch X instead of Y, or its mode could not be switched); its decision's `retry` ("Replace the session on the same model") is maintainer-only. A replacement records `run.handoff` (`context: "fork"` or `"github"`), archives the replaced agent and uses the approval up. When the backend cannot tell whether the bound session is alive (its status call fails: a disconnect, a timeout), the turn waits as a start intent and the next tick asks again; a replacement intent asks the bound session again before it creates anything, so a session the backend could not see is never replaced. (4) A model change is only the maintainer's decision (`implementer-handoff`, above). A turn whose session was lost or could not start goes back to the inbox with the budgets it used, so a turn sent again counts once; more than 2 such recoveries in a row stall the issue.
- **No report.** The same session is re-asked (at most 2 times; when a block was there but invalid, the re-ask names why, such as a summary over 120 characters); then the issue stalls. A missing report never creates an agent.
- **Quota.** A turn waits in place and resumes on its own when the quota returns, however long that takes: a quota wait is never a stall or a decision. Only the maintainer's **Hand off** on the run (the board's run sheet, or `apm-flow engine handoff <run> [--to <provider>]`) moves it: the turn gives way, its events go back to the inbox, the binding is re-pinned to the chosen provider and the next turn goes to a session there.
- **Bounded loops.** Revisions after a verifier fail: 3; CI fixes per head: 3; merge syncs: 3 (`sync-main` turns); turns per issue: 15. A turn that would exceed one stalls the issue instead.
- **Stalls.** A stall is a recorded fact (the binding's `stall` and an entry in `stalls.json`, `stall` event) with one decision ([Decision requests](#decision-requests)): no turn is sent until the maintainer's next event, or a `retry` answer to that decision, lifts it and starts the budgets over. The maintainer's events are their comments and reviews (a maintainer's comment after the stall on the issue or its PR, whatever the labels; a `revise` or `design-ok` signal; a reply on a `Blocked` issue), their answer to a decision about the issue, and `apm-flow start`. A bound issue back in `PendingPick` gets an engine event (who moved it is not known), which never lifts a stall; a stalled issue gets none.
- **Split.** An implementer's `split` marks the binding (`split`): the parent is a tracker and gets no more turns, so once it has no open PR (after the 2-minute grace of closed work) its agents are archived and the binding removed, which frees its `dispatch.maxOpenIssues` slot. A turn that starts before then clears the mark.
- **Capacity.** Only the active queue takes a slot: an implementer running a turn, and for `dispatch.maxOpenIssues` a binding that is not waiting. A binding waits (no slot) while it is stalled, while its turn is suspended for quota, or while it has no turn and an empty inbox after a turn that ended `needs-user`, `failed`, `lost`, `no_report` or `cancelled` (or it never ran one); an inbox event (the maintainer's reply) or a starting turn puts it back in the active queue, even past the cap. A standby session after a handover stays active.
- **End.** When the issue closes, after the grace for closed work, the engine archives the issue's agents and removes the binding.

## Session recovery

A `suspended` run has an explicit provider quota rejection (from `create`/`send` errors, structured diagnostics even on `idle` turns, quota-induced `failed` reports, or sanitized non-stale assistant-turn quota banners) and a persisted `queueReason` (`queued: quota`). Quota is a wait in place: the run owns its role and target, consumes **0** execution slots, **0** re-asks, and **0** `retryBudget`, opens no decision however long it lasts, and writes **nothing** to GitHub. Only the maintainer's **Hand off** on the run (the board's run sheet, or `apm-flow engine handoff <run> [--to <provider>]`) moves it to another provider: the targets are the active profile's other providers, the role's own first, each with its quota now (default: the first with quota). An implementer's issue is re-pinned (above); another role's run is cancelled, its agent archived, and a fresh run of the role is queued on the chosen provider (`run.handoff` event). The engine and the overseer never hand off. When the pool's `retryAt` expires (or fresh `usage.json` confirms availability), `resumeSuspended()` automatically resumes **one** probe run per pool (`quotaProbe`) on its original `agentId` and `providerSessionKey`; siblings wait until the probe completes a non-quota turn. A probe that does not finish within 20 minutes (`expireQuotaProbes`) loses its claim with `run.quota_probe_expired`, so a hung turn cannot hold the pool for ever. Historical `no_report`/`failed` runs are probed at most twice, and only within 24 hours of their end; one found to be a quota wait is suspended again and the stall its end recorded is lifted. Every suspended run waits on its own provider and model: a profile change affects new runs only, a changed permission mode is switched back (`setMode`, never toward a bypass mode), and a provider whose expected mode cannot be resolved (no mode mapping) does not block resume; muse maps `accept-edits` to `promptUnmatched` and `plan` to `denyUnmatched`. A session that is gone, whose mode cannot be switched, whose provider conversation changed, or (a verifier) whose PR head moved cannot resume: an implementer's turn goes back to the issue's inbox (the recovery order), any other run becomes `lost` (routing runs it once more, then stalls). A wait longer than `quota.handoffAfter` (default `2h`, `null` never) is recorded once as a stall (`quota:<run>`): an implementer's asks for a model change (`implementer-handoff`), another role's is a `stalled` decision whose `retry` cancels the suspended run and queues a fresh run of the role on a provider with quota. The stall is cleared when the run resumes or ends.

## Agent creation

No agent creation waits for an approval (docs/architecture-v3 section 10): a first run, a replacement implementer session on the pinned model, a retry of a verifier or planner, a reviewer's retry and the overseer are created by the engine. The bounds are the retry budgets and the stalls, not a gate. A create intent (`startIntent`) survives a lost reply and a restart: reconcile creates the agent with the same idempotency key.

Reconcile follows the bound agent ID and uses the originating `apm.run` label for targeted reads. The Paseo active-turn field takes precedence over idle. An empty or incomplete report gets a 30-second grace from the first idle observation. The engine checks for an existing delivery before retrying a persisted send intent and uses the same client message ID and queue policy for retries. Each implementer turn uses a new run ID with an independent outbox. Its report must explicitly name the new run. The previous timeline turn cannot supply the new report. The bound implementer stays after publication until its issue closes; publishing clears the completed outbox.

## Admission

`admit(job)` (`engine/admit.mjs`) is the one gate for every start path: the engine's fill step and `apm-flow admit`. A job is `{ role, issue?, pr?, phase?, provider?, model?, effort?, force?, continuation? }`. It returns `{ ok, provider, model, thinking, permission, reasons[], notes[], paseo, job }`; `reasons` lists every gate that refused, not only the first.

Its inputs are the run registry, the config v2 runtime layer (`runtime.json`: pauses, holds, deferrals; [config.md](config.md)) and the effective config (capacity, providers, models). An unreadable `runtime.json` refuses everything until it is fixed.

Gates, in order:

1. **Pause**: a `pause` entry without a provider stops everything.
2. **Duplicate**: a registry run that is live or `suspended` of the same role on the same target.
3. **Capacity per role**: live registry runs of the role, nothing else (a `Working` label on GitHub takes no slot; a `Working` issue without a run is an orphan, below). Caps: `dispatch.capacity.<role>`, else implementer `dispatch.maxImplementers` and planner 2, verifier 3, reviewer 4, setup 1. Only runs in the active queue count (`queued`, `starting`, `running`); a run that is `waiting` (on a permission answer or an unreachable backend) or `suspended` (quota) takes no slot until it runs again. An implementer counts only while it runs a turn; a bound implementer on standby takes no slot. **Open issues**: a new issue's first implementer is admitted only while fewer than `dispatch.maxOpenIssues` bindings (default twice the implementer cap) are in the active queue; a waiting binding (Capacity, above) takes none.
4. **Dependencies and deferrals** (implementer, planner): issues still open that block it: GitHub's native "blocked by" relation (the snapshot's `blockedBy`, else the dependencies API), or, when that names none, `dependsPattern` in the body; a `defer` entry for the issue (a label condition counts until the issue has a matching label). **Holds**: a `hold` entry whose number is the job's issue or PR.
5. **Providers**: a named `provider` must be in the role's providers (`dispatch.roles`, else `dispatch.providers`, else `dispatch.provider`), unless `force` or `pinned` (a bound implementer's turn keeps the model its issue started with), and is never swapped. A provider `pause` (a rate-limit cooldown is one) refuses a named provider, `force` or not; without a named provider the first one that is not paused (and, when the caller passes a provider status, has quota) wins, with a `fallback to …` note saying why the earlier ones were skipped. `force` ignores quota, never a pause. Admission reads the cached quota and observed pool cooldown. A reported pool rejection also applies to forced starts. `engine panel` reports the same status per provider.

Model and thinking come from the issue's labels for implementers, and from `providers.<name>.roles` for the other roles; `--model` and `--effort` override. `paseo` holds the same in Paseo terms (provider `agy` is `antigravity`, `codebuddy` is `codebuddy-code`, `opencode`, `gemini` and `muse` keep their names; accept-edits is OpenCode's `build`, and Gemini CLI stays in its default mode because it refuses `autoEdit` in an untrusted folder; Claude aliases resolve to full ids; agy's effort suffix becomes the thinking level; CodeBuddy thinking is `enabled` or `high`; Muse models take no thinking option, so effort runs as the model's default). `permission` is `{ policy, caps, mode }`: the role's policy (`read`, `review`, `implement`, `setup`, `overseer`), its capabilities with the active profile's override, and the mode the policy compiler chooses for the provider ([permissions.md](permissions.md)).

## Signal queue

`signals/` holds one file per key: `{ key, kind, text, ref, at, queued, ack }`. Kinds: `github`, `run`, `decision`, `ready`, `quota`, `engine`, `permission` (a request the broker left for the maintainer, [permissions.md](permissions.md)), `merged`.

- Keys: GitHub signals use the `ack` form (`<n>:<signal>`, `<n>:comment@<time>`); engine signals use `run:<id>:<status|state>`, `decision:<id>`, `permission:<run>:<request id>`, `merged:pr-<n>` and `ready:<role>:pr-<n>` (a job on a PR) or `ready:<role>:issue-<n>`. Key files percent-encode capitals and dots, so keys that differ only in case never share a file on a case-insensitive file system.
- **Dedupe.** Enqueueing a key that is already queued, acked or not, changes nothing, unless the new signal names an `at` newer than the queued one: the same situation came back, and the signal reopens.
- **Ack.** `apm-flow engine ack <key>...` acks a signal. Acking twice keeps the first ack.
- **Prune.** A tick drops acked `github` and `ready` signals whose situation is gone, so the same situation later wakes again.
- **Ready signals.** A `ready` signal is queued only when `admit()` passed, so a free slot exists. Work refused for capacity never wakes anyone (#138).

## Decision requests

`decisions/<id>.json`: `{ id: "d-<n>", kind, key, target, question, facts: { original, proposed, quota }, options: [{ id, label, effect }], ref, run, maintainerOnly?, context, status: open|answered|applied|superseded|dismissed, supersededBy?, answer, recommendation }` (`engine/decisions.mjs`; opened and applied by `engine/stalled.mjs`). There are two kinds (docs/architecture-v3 section 10):

| Kind | Opened for | Options | Who answers |
|---|---|---|---|
| `stalled` | every recorded stall (`stalls.json`): an implementer past a budget, a failed report or no report, a reviewer missing after its retry, a merge failing `MERGE_ATTEMPTS` (5) times, a verifier or planner run lost, without a report or failed past its retry, an orphan | `retry`: the same implementer (the stall is lifted, the budgets start over, the bound session takes the next turn), the missing reviewers again (two more attempts), the merge again (the back-off starts over), the orphan's implementer, or a fresh run of the role; `fresh` (an implementer stall with a session): a new session on the pinned model that reads the issue's state on GitHub instead of the old conversation, the old session archived once it is bound (`bind` with `how: "fresh"`), the stall lifted and the budgets started over; `hold`: a runtime `hold` on the issue or PR (the stall stays); `drop`: give the work up (below) | the overseer answers `retry` of an implementer or a merge (a session or a merge that exists) and `hold`; every option that starts a new agent (`retry` of reviewers, of a verifier or planner, of an orphan; `fresh`) and `drop` is the maintainer's (`maintainerOnly` on the option; an agent's answer is refused, the overseer may recommend it) |
| `implementer-handoff` | a stall only a model change ends: the pinned provider is gone | `model-<n>` per other implementer provider (re-pin; the next turn goes to a session on that model), `wait` | the maintainer only (`maintainerOnly`); the overseer may recommend |

needs-user is not a decision: the issue goes to `Blocked` and the overseer explains it to the maintainer. No-report retries, quota choices, profile mismatches, escalations and agent-creation approvals are gone.

- **One per stall, one per target and kind.** A decision's `key` names its stall and when it was recorded (`stall:<stall key>@<at>`): each stall is asked once. At most one decision is open per `target` (`issue-<n>` for an implementer, orphan or planner, else `pr-<n>`) and kind: a newer request closes the older one (`status: superseded`, `supersededBy` its id, the `decision` event lists `supersedes`). A stall that is lifted (a maintainer's event, the PR approved past a reviewer, a quota wait that ended) or whose work closed dismisses its open decision. The stalled run's `note` is only `stalled: decision <id>`.
- **Facts.** Every decision states the original model, the proposed model (the same model for an implementer's retry; the profile's choice for a fresh run; the target providers for a handoff), the quota now (from the provider status admission uses), and what each option does (`effect`). No option label reads like a manual instruction to create an agent.
- **Answer.** `apm-flow decide <id> <option> [--note <text>] [--by <who>]` answers it; option ids match case-insensitively. The answer records `by`: `--by` (the board passes the maintainer's gh login), else the overseer's Paseo agent id, else the local user. A maintainer-only decision is refused from an agent session (`PASEO_AGENT_ID`, Tier 0 `maintainer-only-decision` for `model-<n>` and `wait`), from a login outside `maintainers`, and again when applied.
- **Recommend.** `apm-flow decide recommend <id> <option> --why <text>` stores the overseer's recommendation on an open decision (`recommendation: { option, why, by, at }`; a later one replaces it). It answers nothing: the maintainer confirms it with one click on the board, where it is the primary button.
- **Apply.** The next tick (route) applies the answer once and marks the request `applied` (`what`: the option, `repin:<provider>`, `ignored-lifted` when the stall was gone, `rejected-unauthorized`). No answer changes GitHub labels.
- **Brief.** `describeDecision()` is the text sent to the overseer and printed by `decide list`: the question, the facts, each option with its effect, the recommendation, and the answer line, for example `apm-flow decide d-17 <retry|hold> [--note ...]`.

- **Giving up.** A `drop` answer is recorded in `drops.json`; the tick's drop step (after the merge step) carries it out with the engine's GitHub identity: every live run on the issue or PR is cancelled and its agent archived, the issue's binding is retired, an open PR (the decision's, else the one on the issue's branch) is closed with an `<!-- apm:dropped -->` comment and its branch kept, and an open issue goes back to `Triage` with an `<!-- apm:dropped -->` comment naming who gave it up and why (the answer's note, else the stall's reason). The stalls on it are cleared and a `drop` event is logged. A step that fails stays pending, with its error, and runs again next tick.

## Tick

`tick(engine)` runs these steps under the single-engine lease (`engine.lease`): a second tick while one runs returns `skipped: "lease"` and does nothing (`engine tick` prints who holds it). A lease is taken over when its holder's process is gone (same host) or it is older than 10 minutes. Each step catches its own error; `engine.json` names the step that failed, and the other steps still run.

0. **Upgrade.** Once per state directory, the first v3 tick upgrades it ([Upgrade on restart](#upgrade-on-restart)); then `state.json` records `v: 3` and this step does nothing.
0. **Broker.** Answer the pending permission requests of every live run and of the overseer from local state ([permissions.md](permissions.md)), and drop expired grants; a slow or failing GitHub call never holds a tool call. Then the ask timeouts: a request that waited `permissions.askTimeout` notifies once, one that waited `askTimeoutFatal` ends its run as `lost`.
1. **Snapshot.** Refresh `snapshot.json` (below), or use the cached one: with `--no-refresh`, or with `--snapshot-max-age <sec>` when the cached snapshot of this repository is younger than that. The board's engine host passes `--snapshot-max-age 600` on routine ticks of a repository that has had a verified webhook delivery since its listener started (a repository with no delivery reads every tick); the first tick of a repository, the tick a delivery nudges, the first tick 10 seconds or more after the delivery and the board's Retry now tick without it and refresh, at most once a minute per repository (`FORCED_REFRESH_MIN_MS`): a forced refresh inside that minute waits for the tick at its end, so a burst of CI check events does not spend the GraphQL budget (a snapshot costs about 30 points).
2. **Reconcile.** For each backend, list its agents by the `apm.repo` label and compare them with the live runs (`starting`, `running`, `waiting`):
   - no agent: the run is `lost` (a run still `starting` gets a 2-minute grace);
   - a pending permission: first the **permission broker** ([permissions.md](permissions.md)) decides each request it has not seen, with the run's worktree and the repository as its context: an approve or a deny is answered on the backend (`respondToPermission`) and no longer holds the run; a pending one queues a `permission` signal and leaves the request for the maintainer. While any request is left, the run is `waiting`; once the maintainer answers it in Paseo, the next tick moves the run back to `running`. Each request is answered once (`permissions` on the run); a pending one is decided again each tick and answered as soon as a grant or the policy covers it;
   - running: `running`;
   - idle, closed, archived or error: `ended`.

   Hook events are hints only (spike S1): they are lost while the plugin reloads, so the listing on every tick decides.
   Then **hard off**: if an active dispatch-wide `pause` entry has `hard: true` (`apm-flow pause --now`), every still-live run (`queued`, `starting`, `running`, `waiting`) is archived on its backend and marked `cancelled` with `"stopped by <who>: hard off"`, and its snapshot is recorded in the pause entry's `stopped` list. Worktrees, branches, PRs, delivered reports and queued jobs stay as they are.
   Then the **verifier timeout**: a live verifier run older than `verifier.timeoutMinutes` (default 20) since it started (its `started` time; a `starting` run without one counts from `starting`, else `admitted`) is archived on its backend and becomes `lost` with the note `timed out after <n> min`, so routing runs it once more, then stalls.
   Then the **orphans**: a `Working` issue in the snapshot that no implementer or planner run of the registry covers (a v1 orphan, a label set by hand) is adopted once as a `lost` implementer run (`startedBy.kind` `orphan`, `revise` when the issue has an open agent PR, else `implement`). Routing never retries an orphan by itself: it stalls (`orphan:<issue>`), because the work may no longer be wanted; a `retry` answer gives the issue an implementer turn.
   Then **red CI**: a live verifier on a head whose checks turned red is stopped (its agent archived, the run `cancelled`): its verdict could not merge that head, and the implementer's `ci-fix` makes a new one.
   Then **closed work**: a live run (`queued` to `waiting`) whose PR is no longer open (merged or closed) or whose issue is closed, as the snapshot shows for 2 minutes in a row (`goneAt` on the run), is stopped: its agent is archived and the run becomes `cancelled` (`run.cancel` by `engine`, with the reason). Each tick the snapshot shows such a target gone, the engine reads that issue or PR once from GitHub: `closed` stops it in that tick with no wait, `open` (the snapshot lagged) clears `goneAt`, and a failed read, a missing number, no GitHub client or an answer about another repository or number (a transferred issue) keeps the 2-minute rule. The same read applies to a bound implementer's removal (End, Split below).
3. **Collect.** For an `ended` run, the two delivery sources in order (below, "Delivery"); a valid report makes the run `reported`. A block whose `run`, `issue` or `pr` names another run, issue or PR does not count; a last message that is only the JSON envelope counts too (Codex under `outputSchema`).
   - Without one, the agent is re-asked (up to 2 times; the run goes back to `running`). After that the run is `no_report`, with the sources checked.
   - A re-asked agent whose last turn is still the one that failed is left alone until a newer turn arrives (at most the 2-minute start grace), so a backend that still lists it idle does not burn both re-asks in one go.
4. **Publish.** The publisher (below) puts each `reported` run's report on GitHub; the run becomes `published`. A run that fails to publish stays `reported` with `delivery.publishError` and `delivery.publishFailures`, the tick's health names it, and every tick tries again; the other runs still publish. From the third failure in a row the tick queues one `run` signal `run:<id>:publish-failing` naming the error, so the maintainer hears of it; the run still waits for publishing to work (no decision: there is nothing to choose but to fix GitHub access).
5. **Route.** The routing table ([report.md](report.md)) applies to each report once (`routed`), and each result is queued as a `run` signal. With a publisher, a report is routed once it is `published` (a revise reads it on GitHub); without one (tests), once `reported`.
   - `verify` queues a verifier job for the PR.
   - `implementer` (a verifier fail) posts a `revise` event about the checked head to the issue's implementer inbox.
   - An implementer's report ends its turn; `awaiting-approval` records the PR head as the binding's `lastHandoverHead`; `failed` stalls the issue.
   - `retry` (a failed report) records a stall (a fresh run of the role is the maintainer's `retry`); an implementer's stalls its issue.
   - `lost`, `no_report` and `failed` runs are retried within the budget, else they stall; an implementer's follow the binding's rules (requeue the turn, or stall); a reviewer's the reviewer step's.
   - Then every answered decision is applied (above, "Decision requests").
   - A published run becomes `recorded`.
   Before routing, the **quota** step reads usage from the backend (below, "Quota").
   Then the **merge** ([merge.md](merge.md)): the engine finishes a merge a tick left unfinished, then merges at most one PR whose current head a maintainer approved, the verifier did not fail and whose checks are green, cleans up and records one `merged` event; a refused merge is a `sync-main` event for the issue's implementer. Skipped while GitHub rate-limits the snapshot.
   Then the **maintainer signals**: from the snapshot, a maintainer's approval starts no agent (the merge step reads it), `revise` or `design-ok` an implementer phase, and a maintainer's reply on a `Blocked` issue resumes it (`implement` without a PR, else the phase its marker names, else `revise`). `/reject` is left to the maintainer and the overseer. A signal whose role already has a run on the same target admitted at or after the signal's time is done; the target is the PR or its issue, since one session works an issue, so a reply that resumed the issue (a run without a PR in its ref) also took the PR's feedback and starts no second turn; nothing else is recorded. An issue or PR with a runtime `hold` gets nothing (admission refuses it).
   Then the **CI** step: a bound PR whose head has a failed check gets one `ci-fix` event about that head.
   Then the **reviewers** (below, "Reviewers"): the plan's reviewers start on a PR's first head, a failed one is missing at once (a stall), and once all are in their findings go to the implementer in one review-fix turn.
   Then the **PendingReview rule** (below) queues a verifier for every PendingReview PR that has neither a verdict for its head nor a verifier, once the head is handed over and green.
   Then **planning** ([states.md](states.md) §1.2): planner jobs for `PendingPick` and `Backlog` issues without a current plan, up to the free planner slots, and the plan's `Size:` label for an issue with a valid plan that lacks one.
6. **Fill.** An implementer job for an issue that has a binding (or one with a PR or a follow-up phase) becomes an event in the issue's inbox. Then the next turn of every bound implementer with events waiting ([Implementer binding](#implementer-binding)), then the queued jobs, then ready work from the snapshot (`PendingPick`, no agent PR, in pick order, not taken by an implementer run admitted since the issue last changed), each through `admit()`.
   - With a launcher, an admitted job becomes a run: `queued`, then `starting`, then `create()` on the backend with what the launcher built (below), then `running`, or `failed` with the error.
   - Without a launcher (`engine tick` without `--paseo`), an admitted job becomes a `ready` signal. A queued job stays queued (and keeps its slot) until a run for it exists, so an ignored signal loses no work.
   - A job refused because the same run is live leaves the queue; any other refusal keeps it queued with its reasons.
   - A verifier job waits while its PR head's checks run or the issue's implementer is in a turn, and leaves the queue when the head's checks are red ([Verifier rules](#delivery)).
   - A retry (a continuation of a `lost`, `failed` or `no_report` run, or a decision's retry), and any other job queued before the current snapshot was taken (a verifier), is first checked against the snapshot: a verifier that names only its issue takes the issue's open PR from its branch. A job whose issue or PR is not open waits; once a snapshot taken 2 minutes or more after it was queued still does not show it, it leaves the queue (`dropped` in the tick's result). Closed work is never started again.
7. **Backlog promotion.** After fill, when a launcher is attached, `dispatch.backlog.enabled` is true, dispatch is not paused or drained, free implementer capacity (and room under `dispatch.maxOpenIssues`) remains after ready `PendingPick` work (a `PendingPick` issue waiting on an open dependency, held or deferred does not keep Backlog out), and some unpaused implementer provider is below `dispatch.backlog.quotaPercent` (and `quota.startWorkPercent` when set; unknown usage or the guard off means the cap only): promote up to `dispatch.backlog.maxPerRun` (else the free capacity) eligible `Backlog` issues (`backlogCandidates`, excluding largest-size `plan` issues, held, deferred, dependent or PR-linked issues, and issues already promoted against this snapshot) to `PendingPick` with the `<!-- apm:promoted -->` comment using the bot identity, and append a `backlog.promote` event (`issue`, `title`, `why`, `quota`, `by: "engine"`) to `events.jsonl`. The next tick starts them through `admit()`. Recent promotions (24 h) show in `apm-flow status` and `engine panel`.
8. **Stall decisions.** Every stall without its decision gets one (a `stalled` or `implementer-handoff` decision); stalls whose work closed or whose quota wait ended are cleared, and the open decisions of lifted stalls dismissed.
9. **Signals.** Queue run outcomes, ready work and the GitHub signals the snapshot shows; prune what is gone.
10. **Overseer.** Compute the watch (`watch.json`), then brief the overseer agent on every open decision it has not been sent and on the watch when it is due (below, "Overseer").
11. **Health.** Write `engine.json`. The engine is stale when its last tick is older than three intervals (default interval 30 s).

## Delivery

Spec of [03 section 3.4](../../docs/architecture-v2/03-lifecycle-architecture.md#34-result-delivery); code: [`engine/delivery.mjs`](../lib/engine/delivery.mjs) and [`engine/publisher.mjs`](../lib/engine/publisher.mjs). The engine collects and publishes every report; a worker only has to produce it and never posts to GitHub itself.

**The report contract.** The launcher appends it to every worker prompt: the report JSON Schema ([report.schema.json](report.schema.json)), the run id to put in the block (`"run": "<id>"`), the outbox path, and the rule that the engine publishes.

**Sources, in order.** For an `ended` run:

1. **The last message.** The last `apm-report` block in the agent's final assistant message (backend `lastTurn`). Provider output after the block is dropped.
2. **The outbox file** `<worktree>/.apm/outbox/<run>/report.md`, for a report too long for a message or with artifacts (screenshots, logs) next to it: the details, then the block, as in a message. It is inside the worktree so every sandbox can write it; `apm-flow init` adds `/.apm/` to `.gitignore`, and the launch adds `/.apm/` to the repository's `info/exclude` (shared by its worktrees) so a repository set up earlier never commits it either. Only a regular file whose real path is inside the worktree is read (no symlinks out of it); files over 1 MiB are not read.

A block counts only when it is valid and belongs to the run: the run's role, and its `run`, `issue` and `pr` where the block names them. The last message wins when both hold one. After the idle grace and quota checks, the agent is re-asked with `send` (the message names the outbox) at most twice; then the run is `no_report`, its note gives the reason per source and `delivery.checked` lists them (`last message` and the outbox path, or `outbox (no worktree recorded for the run)`).

**The publisher** runs inside the engine with the bot identity: with `identity: app`, `gh` runs with the App's installation token in `GH_TOKEN` (`identity.mjs`); otherwise as the person's own `gh` login. For each `reported` run it:

1. validates the report against the envelope;
2. replaces the agent's block with the validated report plus the run id, so a lenient block (without `v` or `next`, which collection completes) is posted complete and every strict reader (verdict labels, the PendingReview rule, a revise) parses it; the comment must parse strictly or nothing is posted. It posts `<!-- apm:report -->`, the details and the block on the PR, or on the issue when there is no PR (a run with neither, `setup`, posts nothing). Details are trimmed to fit one GitHub comment; the block always stays. **Idempotent:** when a trusted report comment (the same rule verdict reads use) naming this run is already there, nothing is posted again;
3. for a verifier report on a PR, syncs the verdict label for the PR's current head ([report.md](report.md#verdict-labels)); for an implementer or planner report of `needs-user` or `failed`, moves its issue to `Blocked` when it is open and not there yet ([states.md](states.md) section 5), so a worker that stopped before claiming the issue does not leave it `PendingPick` to be started again. When a `suspended` run later resumes, the tick also restores the `Blocked` label the engine itself set, but only when the newest `failed`/`needs-user` report of an implementer or planner is quota-caused, an engine-written `state: "Blocked"` stands behind it, and no maintainer `<!-- apm:blocked -->` marker is present; a hand-set label and a later non-quota failure stay `Blocked`.
4. archives the agent on its backend when the role's policy says so: always for `verifier` and `reviewer`; never for `implementer` (the bound session stays until its issue closes; then the engine archives it and removes the binding), and publishing clears its run outbox. Other agents are archived unless the status is `needs-user` or `failed`. Archiving clears the run outbox.

Every GitHub write goes through one injected `gh` layer (`github.mjs` shape); tests use a fake. `apm-flow engine tick` publishes with the bot identity.

**Verifier rules.**

- **Timeout.** `verifier.timeoutMinutes` (default 20), counted from the run's `started` time (for a `starting` run without one, from `starting`, else `admitted`): past it, the agent is archived and the run is `lost` (`timed out after <n> min`), then retried within the budget or put to the overseer.
- **Every PendingReview PR has a verdict for its head or a verifier.** For each open, non-draft PR in `PendingReview` (its own label, or its agent issue's), the engine queues a verifier job, which `admit()` then gates like any job, unless:
  - a verifier run for the PR is live or still being delivered (`queued` to `published`);
  - the head's checks are red (the implementer's `ci-fix` comes first; a live verifier on that head is cancelled) or still running, or the issue's implementer is in a turn: a verifier starts only on a handed-over, green head;
  - a verifier run's result, or a trusted `apm:report` on the PR, completed a verification of the current head (`pass`, `fail`, or `needs-user`, which waits on the maintainer);
  - a verifier job for the PR is already queued or routed this tick;
  - the newest verifier run for the PR, admitted after the head commit, stalled (lost or without a report past its retry): its `stalled` decision is answered, and a new head starts over.

## Reviewers

Code: `engine/reviews.mjs`; design: [docs/architecture-v3](../../docs/architecture-v3/README.zh-CN.md) section 6.

- **Once per PR.** When the engine first sees an open agent PR whose issue has a bound implementer, it records `reviews/pr-<n>.json`: the PR's head then (H0) and the reviewers the issue's plan names ([states.md](states.md) §1.2; none without a plan). It queues one `reviewer` job per planned reviewer, read-only (policy `review`), each on the reviewer providers in turn, preferring one other than the implementer's. No later head starts a reviewer.
- **Findings only.** A reviewer reports `reviewed` with the `head` it reviewed, its `focus` and `findings` (`[{ file, line, scenario, suggestion }]`, no severity, no fix verdict), or `failed` ([report.md](report.md)). The publisher posts the report on the PR.
- **Missing at once.** A reviewer that fails, is lost or gives no report is `missing` at once and the engine records a stall (`reviewer:pr-<n>`, with what the run left behind). Its `stalled` decision offers `retry` (the missing reviewers start again, one attempt each, on a provider not tried yet; the maintainer's only), `hold` or `drop`.
- **One review-fix turn.** Once every planned reviewer has reported or been skipped, all findings go to the issue's bound implementer as one `review-fix` event (not tied to a head, so a push in between does not drop it). None: nothing is sent.
- **The reviewer gate.** No verifier starts on the PR while a planned reviewer is open, while their findings are not sent, or while a `review-fix` event or turn is pending (`verifierHold`).
- **The maintainer's skip.** A maintainer's approval of the PR's current head releases the gate: every open reviewer is `skipped` (by that maintainer, running ones cancelled), the stall is cleared, and the findings that did come back still go to the implementer (a new head then needs a new approval).
- **By hand.** `apm-flow start reviewer <pr>` starts one reviewer on the whole change; it is outside the gate.

## Backend interface

A backend (`engine/backend.mjs`) has `kind` and:

| Method | Returns |
|---|---|
| `create(spec)` | the handle `{ kind, agentId, workspaceId?, cwd? }` (`cwd`: the agent's worktree, where the outbox is read; a backend that makes the worktree returns it). `spec`: `run`, `title` (the agent's name, role first), `workspaceTitle` (the workspace's name), `cwd`, `worktree`, `worktreeKey`, `prompt`, `outputSchema`, `provider`, `model`, `thinking` (Paseo terms), `mode`, `labels`, `metadata` (`apm.run`), `idempotencyKey` (= run id, so a retried create returns the same agent) |
| `list({ labels, runs })` | `[{ handle, labels, status, pendingPermissions, requests, archived }]` for every agent carrying the labels; `status` is `initializing`, `running`, `idle`, `error` or `closed`; `requests` are the pending permission requests |
| `status(handle)` | one agent in `list`'s shape, or null |
| `lastTurn(handle)` | `{ id?, text, at }` or null: the final assistant message, the first delivery source |
| `send(handle, text, options?)` | continues the agent with a stable message ID and optional queue policy |
| `hasMessage?(handle, id)` | checks whether a retried message is already visible in the backend timeline |
| `reload?(handle)` | reloads the existing agent session |
| `forkContext?(handle)` | a handoff attachment carrying the agent's conversation for a same-model replacement, or null |
| `sessionModeId?(target, mode)` | the backend's mode id for an APM permission mode on a provider (compared with an agent's `modeId`), or null |
| `setMode?(handle, modeId)` | switches a live agent's permission mode (Paseo `set_agent_mode`) and returns its view; the engine uses it for a bound implementer whose role policy changed |
| `respondToPermission(handle, requestId, response)` | answers a pending permission request (`{ behavior: "allow" \| "deny", message? }`) |
| `archive(handle)` | archives the agent; the engine archives after `published`, never with `autoArchive` (spike S5) |
| `usage()` (optional) | the provider accounts' usage windows (Paseo `providers.listUsage`, what `paseo usage ls` prints) |

Every agent carries the labels `apm.repo`, `apm.role`, `apm.run`, and `apm.issue` / `apm.pr` when set.

Paseo is the only backend the engine implements. `memory` is an in-memory fake for tests and the acceptance scenarios. Any other way to run an agent (a detached CLI process, a subagent inside another host) would implement this interface; none does, and nothing in the engine refers to one.

## Paseo backend

`engine/backends/paseo.mjs`, over the `@getpaseo/client` API.

- **Connection.** The engine's own daemon connection (`server/paseo-connect.mjs`): `ws://$PASEO_LISTEN/ws` (default `127.0.0.1:6767`), authenticated with `$PASEO_HOME/local-credential` (default `~/.paseo`), read again on every connect because the daemon rewrites it when it starts. A hook never has to hand the engine an API (spike S1).
- **create.** Labels `apm.repo`, `apm.role`, `apm.run`, `apm.issue`, `apm.pr`, plus `apm.worktree` (the launcher's worktree key); metadata `{ "apm.run": <run> }`; `idempotencyKey` = run id; never `autoArchive` (the engine archives after publishing, spike S5). The config is `provider/model` (an empty model is the first `isDefault` model of the provider's catalog), `thinkingOptionId`, and `modeId` when the provider lists a mode matching the APM permission mode (`accept-edits` or `acceptEdits`; otherwise the provider's default). `outputSchema` only for `codex` (spike S3): the launcher always builds the role's envelope and the backend drops it for every other provider.
- **One worktree per issue.** When an earlier agent of the repository with the same `apm.worktree` key sits in a workspace that is still live, the new agent is created in that workspace (`workspaceId`, spike S5). Otherwise Paseo makes the worktree from the launcher's `worktree` and a workspace for it.
- **list** reads agents by label, archived and background ones included, ordered with active agents (`running`, `initializing`, or pending permissions) first, ended non-archived agents next, and archived agents last. For reconcile it lists each live run's agent by the originating `apm.run` label, so the list stays small however many agents the repository has had; a list longer than 50 pages of 100 fails the step instead of being cut short (a run missing from a cut list would be marked `lost`); **lastTurn** reads `timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })` and joins the final turn's assistant messages; **send**, **respondToPermission** and **archive** act on the agent.
- **Archived and outdated titles.** Before `archive(handle)` archives an agent, the backend refreshes its snapshot and renames it in Paseo (`updateAgent`) with `[Archived] ` (upgrading `[Outdated] ` if present). When `create(spec)` reuses a live workspace, any earlier agent in that workspace that is already archived without `[Archived] ` or ended (`idle`, `closed`, `error`) without `[Outdated] ` / `[Archived] ` is marked before the new agent is created (best-effort, never blocking `create` or `archive`).

## Launcher

`engine/launcher.mjs`: `build(job, decision, run)` returns what `create()` gets.

- **Prompt.** The role's work, the rule to run each command as its own shell call, and the report contract: end the last message with one `apm-report` block naming `run`, `role`, `issue` and `pr` and the role's statuses, the report schema ([report.schema.json](report.schema.json)) inline, the outbox path for a long report, not to post the report on GitHub or set verdict labels, and to skip any `apm-flow report post` step a skill gives. Every role that can start (`implementer`, `planner`, `verifier`, `reviewer`) gets a prompt; the reviewer's is read-only, names its focus and files, and its report carries `head` and `findings`.
  - Implementer: the apm-work-issue skill's `implement` or `revise` phase. Planner: the apm-plan-issue skill. Verifier: the rules of `agents/apm-verifier.md`; the shared worktree may be behind the PR, so it pins the PR head first.
  - There is no lander: the engine merges ([merge.md](merge.md)).
- **Worktree.** Key `issue-<n>` (or `pr-<n>` for a PR without an issue). A PR is `{ mode: "checkout-pr", prNumber }`; an issue whose branch `<branchPrefix><n>` exists here or on origin is `{ mode: "checkout-branch", branch }`, otherwise `{ mode: "branch-off", newBranch }`.
- **Names.** The agent's name puts the role first, because its workspace already names the issue: `Implementer`, `Implementer · revise`, `Implementer · attempt 2`, `Verifier`, `Planner`, `Overseer · <owner/name>`; a run with a PR but no issue adds `· PR #n`. Nothing reads the name: the facts are the `apm.*` labels. The **workspace** is one per issue, named `#<n> <the issue's title from the snapshot>` (`PR #<n> <title>` for a PR without an issue), and named again at every create, so a renamed issue renames it. Runs that belong to no issue (the overseer) share one workspace named `No issue` (`apm.worktree` key `no-issue`). A backend that can name a workspace gets `spec.workspaceTitle`; a failure to name it only costs the name.
- **Workspace archive.** When the engine's merge is done, the issue's agents and bound session are archived, then each workspace of those runs that no live run still uses (`archiveWorkspace`; Paseo keeps a worktree with uncommitted changes). A failure only leaves the workspace listed.
- **Codex.** The role's envelope as a flat strict schema (every key required, nullable ones typed `[type, "null"]`, `run` fixed): Codex is the only provider that enforces Paseo's `outputSchema`.

## Engine host

The board's server (`server/engine-host.ts`, started by `index.server.ts`) hosts one engine per repository in the board's settings.

- Each repository has its own timer. A tick is the bundled `apm-flow engine tick --paseo --json`, run in the repository's checkout: the `statsCheckouts` setting, else the machine's repository registry (`repositories.json` in APM's config home, which `apm-flow init`, `setup` and every repo-scoped command keep; it counts while the path is still a checkout of that repository), else a Paseo workspace of it, found over the board's own daemon connection. The engine code is the CLI's library, which the plugin bundle cannot import, and a child process keeps a slow or failing tick out of the board's process.
- The next tick comes after `engine.intervalSeconds` from the tick's result (default 30 s). A repository whose tick fails (no checkout, no active profile, a failed step) logs the error and waits its interval; no other repository waits for it. The list of repositories is read again every minute.
- The hooks `agent.turn.after` and `agent.close.after` of an agent with `apm.run` metadata only bring the next tick forward (2 s); `agent.permission.before` of such an agent, or of the repository's overseer, runs `apm-flow engine broker --paseo` about 50 ms later (requests inside the window share one pass), which answers permission requests from local state without a GitHub call ([permissions.md](permissions.md)), and every tick brokers before it refreshes the snapshot; a tick already running ticks again right after. Hook events are lost while the plugin reloads, so the tick's label listing stays the record.
- Health is the tick's `engine.json`. The daemon does not restart a crashed plugin (spike S1): a stale `engine.json` shows it.

## Quota

Paseo reports each provider account's usage windows; APM starts no provider CLI to probe. Every tick with a backend that has `usage()` and a report (a Paseo daemon without the usage RPC has none: the cached file stays), the engine writes `usage.json` and, for each provider the active profile uses with the quota guard on (`quota.enabled`, or `quota.providers.<p>.enabled`), compares each window with `quota.pausePercent` (or `quota.providers.<p>.pausePercent`):

- over it, the engine writes a provider `pause` runtime entry (`by: engine`, reason `quota: …`, until the latest reset of the windows over it), unless another pause of that provider stands: a maintainer's pause is never replaced or removed;
- once every window is under it, the engine removes its own quota pause. Unknown usage never clears one.

Admission's provider status reads the same file: a provider over the threshold (for new implementation work, over the lower of it and `quota.startWorkPercent`) is skipped for the next one in the role's list. A report older than an hour, a provider Paseo has no usage source for (CodeBuddy, OpenCode, Gemini CLI, Muse), or a failed fetch (`status: error`, or no window with a usage figure) is unknown and counts as available. `apm-flow quota` prints usage, thresholds and pauses per provider; `apm-flow doctor` warns about a guarded provider without fresh usage.

## Overseer

The engine runs the loop; the overseer stands by, tells the maintainer in plain words what runs, what is stuck and what they need to do, answers `stalled` decisions and recommends the maintainer-only ones.

- **The watch.** Every tick the engine computes the facts the overseer watches (`watch.mjs`, `watch.json`), from its own files and the snapshot, never from transcripts: every stall (`stall`); a live run older than 2 hours (`slow-turn`); a run suspended on quota for over an hour (`quota-wait`); an open issue or PR in `Working` or `PendingReview` unchanged on GitHub for 24 hours with no live run (`idle`); an open decision or a permission request unanswered for an hour (`decision`, `permission`); a PR whose head has failed checks with no implementer turn running or queued (`ci-red`); a role × provider × model whose runs ended without a report (`no_report`, `lost`) at least a third of the time over at least 4 runs in 7 days (`no-report`); a merge in the last hour (`merged`); an upgrade of the state that changed something, for a day (`upgraded`, with the list of changes). `digest` covers the fact keys, so a fact that only ages is no change. `apm-flow overseer watch [--json]` prints them; the panel shows them with the report rates per role × provider × model (`models`).
- **Waking.** The engine briefs the overseer when a decision it has not been sent is open, when the watch has a fact whose key it has not been briefed on, and, at most every 30 minutes, when the watch changed since its last brief (a fact went away). Facts that stay the same wake nothing.
- **The agent.** The engine briefs one overseer Paseo agent per repository: the claiming session's own agent (`overseer.json` `paseoAgentId`, while the claim is fresh), else the agent it created earlier (`overseer.json` `agent`, while it is not archived), else any live agent labelled `apm.repo=<repo>`, `apm.role=overseer`, else a new one with those labels, whose first prompt is the brief. The new one runs on the provider its predecessor ran on while the profile still lists it, else on `overseer.provider` with `overseer.model` and `overseer.effort`; it carries the predecessor's conversation where the backend can fork it (`overseer.handoff` records `hasContext`).
- **Recovery.** The overseer keeps its model: a provider without quota is waited for, never switched away from, and a temporary lookup failure keeps the agent. Only an agent confirmed gone is replaced, and the replacement receives the open decisions.
- **Status.** `apm-flow overseer say --now <text> --stuck <text> --needs <text>` records the overseer's status for the maintainer (`narrative.json`, all three parts required), shown on the board's APM panel; the brief asks for one after every wake.
- **The brief.** The rules in force (`rule` runtime entries), each open decision with its facts, options and effects and the `apm-flow decide` line, and, when the watch is due, its facts with new ones marked `*` and the `overseer say` line. The overseer answers `stalled` decisions; for a maintainer-only `implementer-handoff` it records a recommendation (`apm-flow decide recommend`) and tells the maintainer. It is sent while the agent is idle (a busy one gets it on a later tick); each open decision is sent once to each agent (`briefed` on the decision names the agent), so one briefed to an agent that is gone goes to its replacement.
- **Permissions.** An overseer agent the engine runs (labelled `apm.role=overseer`) has no run record, so the engine brokers its permission requests when it looks for the agent: under the `overseer` policy, so `apm-flow decide` and `apm-flow rules add` need no approval; what the broker leaves pending queues a `permission` signal and keeps the agent busy. A maintainer's claiming session is their chat and is not brokered.
- **Rules.** `apm-flow rules add <text> [--for <dur>] [--scope <text>]` records a maintainer's standing instruction as a `rule` runtime entry; `rules ls` lists them, `rules done <id>` ends one. The engine shows rules to the overseer and never interprets their text: the overseer applies one through entries and jobs the engine does read (an ordering rule such as "Size:S first" by `apm-flow start` for the issues to go first, since queued jobs fill before ready work).
- **A session.** `apm-flow overseer start [--force]` claims the repository (only `overseer.json` changes) and prints, in seconds and from the engine's files, the profile, the engine's health, where briefs go, preflight problems, quota, rules, other runtime entries, open decisions, live runs, runs needing attention and a summary from the snapshot. A second session is refused while a claim is fresh (exit 1), unless `--force`; the same Paseo session starting again (its `PASEO_AGENT_ID` matches the claim, after a context reset) resumes the claim. `apm-flow overseer checkpoint` exits 1 while any decision is unanswered.

## Starting work by hand

`apm-flow start <role> <n>` writes a job to `queue.json`, deduplicated by role, target, phase and attempt, with `cause: start:<user>`. It starts no process. The engine's next tick passes it through `admit()` and the launcher like any other job; a refused job stays queued with its reasons. `<n>` is the issue for `implementer` and `planner`, the PR for `verifier`; a PR's issue comes from its `<branchPrefix><n>` head branch in the snapshot. An implementer with `--pr` runs the `revise` phase. `<n>` is the PR for `reviewer` as well.

## Snapshot

One GraphQL query per page reads every open issue and PR: labels, issue type, the last 50 comments, and for PRs the head, the last 50 reviews (20 inline comments each) and the head commit time. The result goes to `snapshot.json` (`{ v: 1, repo, at, tookMs, pages, defaultBranch, issues, prs }`), in the shapes the REST helpers return, with bot logins carrying `[bot]` as in REST. If GitHub does not know `issueType`, the query runs again without it.

- `apm-flow status` uses the snapshot while it is at most 2 minutes old and for this repository; otherwise it scans GitHub as before.
- `snapshotGh()` answers `scan()`'s reads from the snapshot. An item whose comments or reviews did not fit falls through to a live read, so a long thread is never judged on a partial page.

## Commands

| Command | Does |
|---|---|
| `apm-flow admit --role <r> [--issue <n>] [--pr <n>] [--phase <p>] [--provider <p>] [--model <m>] [--effort <e>] [--force] [--continue] [--json] [--dry-run]` | prints the admission; starts nothing; exit 0 admitted, 3 refused |
| `apm-flow decide <id> <option> [--note <text>] [--by <who>]`, `decide recommend <id> <option> --why <text>`, `decide list [--all] [--json]` | answer, recommend and list decision requests |
| `apm-flow start <role> <n> [--issue <n>] [--pr <n>] [--phase <p>] [--provider <p>] [--model <m>] [--effort <e>] [--force] [--json]` | queues a job for the engine; exit 2 on a usage error |
| `apm-flow engine tick [--no-refresh] [--snapshot-max-age <sec>] [--paseo] [--json]` | one tick; with `--paseo` (the engine host) it starts admitted work as Paseo agents, without it no backend and no launcher; exit 1 when a step failed or the daemon is unreachable |
| `apm-flow engine status [--json]`, `engine runs [--all] [--json]`, `engine signals [--all] [--json]`, `engine ack <key>... [--by <who>]` | health, the registry and the queue |
| `apm-flow overseer start [--force]`, `overseer checkpoint`, `overseer claim --id <id>`, `overseer release <id>`, `overseer say`, `overseer watch` | an overseer session, its status and the watch (above) |
| `apm-flow rules add <text> [--for <dur>] [--scope <text>]`, `rules ls`, `rules done <id>` | the maintainer's standing instructions |
| `apm-flow quota [--json]` | usage and pauses per provider |
| `apm-flow engine panel [--json]` | everything the board's APM panel shows, in one read: health and staleness, overseer, cached preflight failures, profile and overrides, runtime entries (expired ones for 10 minutes), the overseer's status (`narrative`), the watch, the stalls, the report rates per role × provider × model (`models`), open decisions, pending permission requests, PRs with no verdict, PRs with a verdict waiting for approval, recent runs (active, needing attention, or updated within 24 h), capacity per role, providers (allowed, running, pause, the usage Paseo reported in `usage.json`, and `status`: the quota gate admission applies on it, `{ available, kind, detail, pausePercent, resetsAt }`), queue, signals and recent Backlog promotions (24 h) |
| `apm-flow engine run <id> [--json]` | one run and its events |
| `apm-flow engine cancel <run> [--by <who>]` | for a `queued`, `starting`, `running`, `waiting` or `suspended` run: archives its agent and marks it `cancelled` (routed, so nothing retries it); an ended run is left to deliver its report; event `run.cancel` |
| `apm-flow engine retry <run> [--by <who>]` | queues the run's job again, attempt + 1, for a `failed`, `lost`, `no_report` or `cancelled` run; event `run.retry` |
| `apm-flow engine permission <run> <request> deny\|once\|always [--by <who>]` | the maintainer's answer to a pending permission request (below) |
| `apm-flow pause [--no-new \| --now] [--provider <p>] [--for <dur>\|--until <time>] [--reason <text>]` | graceful off (`drain: true`: live runs finish and report, fill starts nothing), no-new-work drain (`--no-new`, `noNew: true`: blocks new `implementer`/`planner` starts from `PendingPick` and `Backlog` promotion while allowing in-flight `revise`, `verifier`, `reviewer` and continuations to finish), hard off (`--now`: cancels and archives live runs, records them in `stopped`), or per-provider pause (`--provider`); the overseer is told via signal/brief and never resumes by itself |
| `apm-flow resume [--provider <p>] [--all] [--restart-stopped \| --drop-stopped] [--drop <run,...>]` | lifts the off state or provider pause; after a hard off, requeues stopped runs as continuations (`continuation: true`) unless `--drop-stopped` (or `--drop`) is passed |
| `apm-flow status [--json]` | the summary, plus the registry's live runs, runs needing attention, off/draining state (and runs stopped by a hard off), pauses and holds from the runtime layer, open decisions, and recent Backlog promotions (24 h) |

## Upgrade on restart

Moving from v2 to v3 needs no upgrade command: upgrading APM and restarting the engine is enough (`apm-flow migrate` remains only the one-time import from v1, above):

- **Profiles.** Loading the config (`config/upgrade.mjs`) deletes from every local profile the keys v3 removed: map keys naming the lander role or its `land` policy (`dispatch.roles.lander`, `dispatch.capacity.lander`, `providers.<p>.roles.lander`, `providers.<p>.pools.<pool>.roles.lander`, `permissions.rules.lander`) and `permissions.agentCreation`, plus the lander's grants in `permissions.yml`. A changed file keeps a backup next to it (`<file>.bak-<time>`), and each change is a `profile.upgrade` event in the state log. A deletion that would break the file (an anchor other keys still use) is left for you, and reported.
- **State.** The first v3 tick (`engine/upgrade.mjs`) upgrades the state directory once:
  - a lander run nobody routed is closed (an unfinished one is cancelled, "lander removed in v3"); routed runs are history;
  - a run still `awaiting_approval` goes back to `queued`;
  - an issue with an open implementer run (live or suspended) and no binding gets a binding from its newest run: its agent, provider, model, thinking and worktree, `since` the run's admission, and the run as the current turn. A suspended run waits in place and resumes once its quota is back; the v2 profile-mismatch pause is dropped from it;
  - an open decision of a removed kind is dismissed; where something is still stuck, v3 opens its own;
  - `merge-lock.json` is deleted.

  Issues with a PR but no binding get one from the next event, as usual. History, events, labels and comments are left as they are. What changed, the profile cleanup included, goes to the overseer's watch as an `upgraded` fact for a day, and the overseer reports it.

## Left for later

- `/reject` on a PR (close it, delete the branch, the issue to `Triage`, an `apm:rejected` comment) is done by the maintainer or the overseer; the engine does not act on it yet.
- A reply to a manual block without a PR starts an implementer directly instead of passing through `PendingPick`.
- Removing an agent's worktree after its report is published and the agent archived (the publisher removes only the run's outbox folder), and reading the cached preflight before starting work.
- The board's Control page (runs, decisions, permission requests).
