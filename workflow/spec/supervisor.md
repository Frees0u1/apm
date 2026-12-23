# Supervisor

The supervisor is the repository-level advisor and unattended operator. It replaces the legacy `overseer`. The engine owns the delivery loop ([engine.md](engine.md)): the engine starts, follows and routes every worker. The supervisor reacts to engine events and advises on decision cards. In `autopilot` mode only, it acts inside the gates of section 5.

Section 9 lists the few places that still read the legacy name `overseer`. All other names, in code and in emitted data, say `supervisor`.

## 1. Modes

The supervisor has three live modes.

| Mode | Event delivery | Decisions | Actions | Cost |
|---|---|---|---|---|
| `idle` | None. The engine archives the supervisor agent it created, one time. | Wait for the maintainer. | None. | 0 tokens. |
| `copilot` (default) | Advisory events: open decisions, stalls, blocked issues, pending permission requests. | Advice only. The engine refuses an agent answer. The supervisor writes advice on the card with `apm-flow decide recommend`, in `report.language`. | None. | Low. |
| `autopilot` | All events: quota pause and resume, idle pool, permissions, decisions, stalls, PRs that wait for approval, blocked issues. | Answers allowed `stalled` decisions. Answers Rework and Hold on a verifier-loop card (a PR the verifier failed too often in a row). Recommends maintainer-only decisions, and the Approve anyway option of that card. On a `host-fault` card (Paseo connection) it may answer `wait`. It may only recommend `retry`. | Routine worktree-scoped permissions, allowed stalled decisions, qualified PR approvals, one stale-target verifier re-queue. | Active when events occur. |

## 2. Mode switch

The mode is runtime state. The file is `${XDG_STATE_HOME:-~/.local/state}/apm/<owner>-<repo>/supervisor-mode.json` with `{ mode, by, at }` (`MODE_FILE` in `workflow/lib/supervisor-mode.mjs`).

- The maintainer sets the mode from the board (the **Engine** header of the APM view), the RPC `apm.supervisor.mode`, or `apm-flow supervisor mode <idle|copilot|autopilot>`. An agent session cannot set the mode, but may read it: `apm-flow supervisor mode [--json]` without a mode argument. Flags and the value of `--by` are not read as a mode.
- A switch writes `supervisor-mode.json`, appends a `supervisor.mode` event and nudges the engine. It needs no profile save and no restart.
- `idle`: the next tick stops event delivery and archives the supervisor agent the engine created. `apm-flow decide` and `apm-flow decide recommend` from an agent fail at once with the error code `SUPERVISOR_MODE`.
- Leaving `idle` starts delivery at the next tick.
- `supervisorModeOf` returns the recorded mode. When `supervisor-mode.json` is absent it returns `copilot` (`DEFAULT_SUPERVISOR_MODE`). It does not read the configuration.
- An agent answer that was recorded before a switch to `copilot` or `idle` is not applied. On its next pass the engine reopens the decision: it appends a `decision.reopened` event, keeps the answer as `voided`, and drops `briefed` so the next brief carries the decision again (`reopenDecision`, `applyDecision`).
- A one-time migration, run by the config upgrade ([engine.md](engine.md#upgrade-on-restart)), copies a legacy `overseer.mode` or `supervisor.mode` value into `supervisor-mode.json` (`migrateLegacyMode`): `on` → `autopilot`, `recommend` → `copilot`, `off` → `idle`. The migration writes nothing when `supervisor-mode.json` exists.
- `decide` and `decide recommend` take the mode words `idle`, `copilot` and `autopilot`. Only `autopilot` lets an agent answer: `copilot` and `idle` both refuse an agent's `decide`, with `SUPERVISOR_MODE`. In `idle`, `decide recommend` also fails, with the same code. In `idle`, `apm-flow status` and `engine panel` show every open decision as `maintainerOnly` (display only, never stored). The watch (section 3) runs in every mode.

## 3. The watch

Every tick the engine computes the facts the supervisor watches (`workflow/lib/engine/watch.mjs`, file `watch.json`). It reads its own files and the snapshot, never a transcript.

| Fact `kind` | Condition |
|---|---|
| `stall` | A recorded stall. |
| `slow-turn` | A live run older than 2 hours. |
| `quota-wait` | A run suspended on quota for more than 1 hour. |
| `idle` | An open issue or PR in `Working` or `PendingReview` with no change on GitHub for 24 hours and no live run. |
| `decision`, `permission` | An open decision or a permission request that waits more than 1 hour. |
| `design-wait` | An open draft PR in `PendingDesign` whose newest phase marker is `apm:design-review` and that waits more than 1 hour for the maintainer, with no live run on it. The key holds the marker time: a revised draft is a new fact. A draft with no design-review marker among the comments read gives no fact. A maintainer comment after the marker, or work for the bound implementer (a turn, a queued message or a quota-suspended run), also ends the fact. |
| `ci-red` | A PR head with failed checks and no implementer turn running, queued or waiting. A PR parked on `main-green` is not one. |
| `conflict` | An open outside-APM PR in `PendingReview` (or approved) that conflicts with the default branch; nobody syncs it ([merge.md](merge.md#a-pr-outside-the-agent-branch-scheme)). |
| `no-report` | A role × provider × model whose runs ended without a report (`no_report` or `lost`) at least one third of the time, over at least 4 runs in 7 days. |
| `merged` | A merge in the last hour. |
| `upgraded` | An upgrade of the state that changed something, shown for 1 day, with the list of changes. |

`digest` covers the fact keys, so a fact that only ages is no change. `apm-flow supervisor watch [--json]` prints the facts. The panel shows them with the report rates per role × provider × model (`models`).

## 4. Event delivery

The engine module `workflow/lib/engine/supervisor.mjs` keeps its state in `supervisor.json` in the repository state directory. The mode of section 1 governs it.

**Selection.** The engine computes events from live engine state and the snapshot, keyed by a content hash.

| Event | Mode | Condition |
|---|---|---|
| `quota` | `autopilot` | A provider session quota is exhausted (`pause`) or recovered (`resume`). |
| `idle` | `autopilot` | Candidate issues exist in `Ready` or `Backlog`, 0 runs are queued or live, implementer capacity is free, quota is available and nothing blocks, for 180 s (`IDLE_DELAY_MS`). |
| `permission` | all but `idle` | A permission request on non-paused work older than 4 s (`PERMISSION_DELAY_MS`). The event holds only the facts `{ run, request, issue, pr }`. |
| `decision` | all but `idle` | An open decision on non-paused work. |
| `stall` | all but `idle` | An active stall on non-paused work. |
| `review` | `autopilot` | A PR that waits for approval: not a draft, not `Manual`, `Working` or `Blocked`, a full 40-character head SHA, no live or queued run on the PR. The key is `(pr, head, latestVerifierRun)`. |
| `blocked` | all but `idle` | A `Blocked` issue that is not `Manual` and not paused. |

**Ledger.** `supervisor.json` keeps one `ledger` map. Each entry is one live event. The id of an entry is the event key. An entry has `{ id, kind, subject, deliveries, acked, first }`, and `dead: { at }` when the entry is dead (see below). `deliveries` lists the times of each delivery. `acked` is `null` or `{ at, by, reason }`. The ledger holds each event kind that a brief delivers: `quota`, `idle`, `permission`, `stall`, `review` and `blocked`. A `decision` event is not in the ledger. A decision reaches the supervisor through its own channel, and the answer to the decision is its handling. Only a disappearance from the live view retires an entry. The live view is the `autopilot` selection in every mode, so a `copilot` tick keeps the entries of events that only `autopilot` selects. The engine then appends a `supervisor.retired` event `{ key, eventKind }`. A key that returns later is a new item.

- An acked entry is never delivered again. An entry with no delivery is due at once.
- **Redelivery schedule.** The schedule is the same for each event kind. It uses `supervisor.delivery.maxDeliveries` (`max`, default 3, at most 10) and `supervisor.delivery.windowMinutes` (`windowMs`, default 60 min). The window starts at the first delivery, `deliveries[0]`. Delivery k+1 (k = 1 to `max` - 1) is due at `deliveries[0] + windowMs * (2^k - 1) / (2^max - 1)`. Each pause is twice the pause before it. With the defaults, the three deliveries are at 0 min, about 8.6 min and about 25.7 min. A busy supervisor can delay a delivery. The engine never delivers more than `max` times.
- **Dead.** At `deliveries[0] + windowMs`, an unacked entry becomes dead. The engine sets `dead: { at }` on the entry. A dead entry is never due again, also when fewer than `max` deliveries went out. A dead entry stays in the ledger until it leaves the live view. The engine does not mark an entry dead in `idle` mode, because that mode acks every entry.
- **Dead-letter log.** For each entry that becomes dead, the engine appends one JSON line `{ id, kind, subject, deliveries, deadAt, lastError }` to `supervisor-dead-letters.jsonl` in the state directory, and one `supervisor.dead-letter` event `{ key, eventKind }`. `deliveries` lists the delivery times. `lastError` is a short text, for example "no ack after 3 deliveries in 60 min". The engine appends the line under the lock of `supervisor.json`, as the last step of the tick before it writes the file. If the write of the file fails, or the process stops after the append, the entry is not stored as dead. The next tick then appends the line a second time. The engine never loses a line. A tick that fails before this step appends no line. The engine never prunes or rotates the log, and never delivers a dead letter again. `apm-flow supervisor dead-letters [--json]` lists the log, newest first. The panel field `supervisorDeadLetters` holds the number of distinct log ids whose entry in the ledger of `supervisor.json` is dead and not acked. A record without a ledger entry, or with an acked entry, is history and does not count.

- **Brief key.** The stored queue (`briefQueue` in `supervisor-session.json`) holds one brief per send. Each entry holds `{ agentId, ids, events, watch, id, text, sessionKey, createdAt, attempts, deliveries, nextAt, lastError }`. `id` is a hash of the agent id, the time the entry was made, the quota turn, the decision ids, the watch digest and the event keys. Each new entry has its own `id`, for the engine's agent and for a claiming session. `text` is the brief as first rendered. `events` and `watch` are what that text carries. A retry sends `text` under `id` and never renders again. When the backend holds the request, the engine records the delivery of `events` and the watch marker `watch` from the entry. Events and watch facts that appeared since stay due for the next brief. Decisions and events that no queued entry carries make a new entry. The engine tries the new entry in the same tick. The ledger records a delivery once for each brief id, so a second commit of the same brief adds no delivery. If the backend refuses the key with `agent_request_key_conflict`, it holds this request. The engine records a `supervisor.brief-key-conflict` event and counts the brief as delivered. A `briefIntent` without `text` (written by an older engine) is read once into the queue when it proves its key. Otherwise the engine drops it and its events stay due. A quota rejection is never a try. The entry leaves the queue and the next brief is new. A busy agent waits as before. When `sessionKey` changes, the engine drops queued entries for the old session. Open decisions and live events then go in a fresh brief.
- **Brief retry.** A send error stays on its own brief. The engine records `attempts + 1`, `lastError` and `nextAt = now + BRIEF_RETRY_BASE_MS * 2^(attempts - 1)`. `BRIEF_RETRY_BASE_MS` is 60 s and `BRIEF_RETRY_MAX` is 5. Both are constants, not config. It then tries the next due brief. The tick never fails because one brief failed. `briefSupervisor` returns `deliveryErrors: [{ id, error, attempts, nextAt }]` and the step stays healthy. `buildHealth` writes each entry into `health.error` as `supervisor brief <id>: <error> (try n of 5)`. The error clears when the brief is delivered or dead. A delivered brief records `lastDeliveredAt` in `supervisor-session.json`.
- **Brief dead letter.** After `BRIEF_RETRY_MAX` failed tries the brief is dead. The engine appends one JSON line `{ id, kind: "brief", subject: { agentId, decisions, events }, deliveries, deadAt, lastError }` to `supervisor-dead-letters.jsonl`. It also appends one `supervisor.brief-dead-letter` event `{ id, agentId }`. It marks the entry's ledger events dead, so they are never due again. It marks its decisions briefed to that agent, so they are never briefed again to that agent. A replacement agent still gets them. The dead brief is never sent again. `apm-flow supervisor dead-letters` lists brief records with their agent, decisions and last error.
- **Stale.** The panel sets `supervisor.stale` when briefs wait too long with no delivery. All of these hold: the mode is not `idle`, no quiet period is active, the queue holds at least one brief with a valid `createdAt`, the oldest brief is older than 30 minutes (`SUPERVISOR_STALE_MS` in `workflow/lib/engine/panel.mjs`), and the last delivery is absent or older than 30 minutes. `stale` is `{ pending, oldestAt, lastDeliveredAt }`. `pending` is the queue length. `oldestAt` is the oldest `createdAt` as an ISO time. `lastDeliveredAt` is the stored delivery time as an ISO string, or `null` when the stored value has no valid time. Both `panelState` and `livePanelState` set the same field. The shared schema in `shared/panel.ts` keeps it. The board shows a warning banner with the waiting count and the age of the oldest brief. It names the latest brief error from `health.error` when the text names a supervisor brief.
- **Quiet period.** The period starts when the provider of the supervisor has no quota or is paused (section 6, Quiet period). During the period the clock of the ledger stops. No entry is due. No entry becomes dead. The engine escalates no entry as "busy". The engine adds no delivery. An entry that leaves the live view is still retired. When the period ends, the engine adds to each entry the time that the entry lived through in the period. It stores the sum in `pausedMs` on the entry. The due test, the dead test and the 600 s test (`UNDELIVERED_ALERT_MS`) each add `pausedMs` to the clock of the entry. The redelivery schedule then continues where it stopped.
- The redelivery is slower than the old fixed wait. A `permission` entry was delivered again after 90 s. Now the first redelivery comes after about 8.6 min with the defaults.
- Each event line in a brief starts with the id in brackets. A line that the engine delivers again has the note "already delivered: ack if handled".
- In `autopilot`, a `permission` or `review` entry that waits 600 s (`UNDELIVERED_ALERT_MS`) without delivery escalates one time to the maintainer with `emitNotify` (event `supervisor.escalate`, see [notify.md](notify.md)). A `permission` or `review` entry that becomes dead escalates one time at that moment. The engine appends a `supervisor.escalate` event. The wait between escalations is 300 s (`ALERT_COOLDOWN_MS`).

**Ack.** `apm-flow supervisor ack <id...> [--reason <text>]` sets `acked` to `{ at, by, reason }`. `by` is `supervisor:<agent id>`, or the user name outside an agent session. The command writes under the state lock of `supervisor.json`, and each engine write of the file reads the current file under the same lock. An ack that the command writes during a tick or during a delivery stays. The command always exits 0. An id that is acked already keeps its first ack. An id that the ledger does not know is stored as a tombstone (`kind: null`). The command names such an id apart ("no such event now"), because the id can be a typing error. The tombstone applies if the event appears, and the engine drops it after 600 s (`ACK_TOMBSTONE_MS`) when no event claims it. The engine appends a `supervisor.ack` event `{ ids, by, reason }` for each ack that changes the ledger. The ledger is engine state, not session state. A new session, a resumed session, a replacement session, two sessions at once and an engine restart all see the same acks.

**Quiet-period ack.** When the engine sends a brief and the send fails on a quota rejection, the engine did not deliver the events of that brief. The engine then acks them with `{ by: "engine", reason: "quiet-period" }` and appends a `supervisor.ack` event. These entries are not due again and never become dead letters. The engine does this in the same tick. It also does it on the next tick when the stored queue (`briefQueue` in `supervisor-session.json`) still holds the brief whose `id` matches the recorded quota rejection (`quota.turn`). A rejection of another brief, or a pause with no rejection, acks nothing. The engine then drops the empty brief from the queue. The first brief after the period is built again from the live view. An entry with the reason `quiet-period` was not handled. The engine sends each such entry that is still live one more time in the first brief after the period, as a line that asks for a check of the live state. The engine then sets the reason to `quiet-period-checked`, and the entry is not sent again.

A `quota` event that the engine selects during the period stays pending: the engine keeps the stored quota state until a brief delivers the transition.

**Idle.** In `idle` mode no agent is briefed. Each tick, the engine selects the live events as in `autopilot`, acks each with `{ by: "engine", reason: "idle" }` and retires the entries that left the live view. After a switch to `copilot` or `autopilot`, the engine delivers only events with a new key. The watch digest still shows the facts that were live at the switch.

**Migration.** A `supervisor.json` in the old format (`seen`, `items`) becomes a ledger when the engine or the ack command reads it. Each `seen` key is acked with the reason `migrated`, so no backlog is briefed. Each lease in `items` keeps its delivery count.

**Stale-target recovery.** In `autopilot`, a `review` PR can have a latest verifier run that passed with `result.head` equal to the PR head but a different `targetHead`. When the PR also meets every one of these conditions, the engine queues one `verifier` re-run for the `(pr, head)` pair (`supervisor.reverify` event): open, complete, default branch, not from a fork, green checks, `MERGEABLE`, `REVIEW_REQUIRED`, merge-queue stage `awaiting-approval`, an available provider, not paused, not decided, not queued, not `Manual`, not `Blocked`.

**Autopilot pushes.** In `autopilot`, a push goes to the maintainer only when the maintainer must act. Five sources can push:

- The `permissions.askTimeoutFatal` reminder (a request that waited 60 minutes by default).
- The supervisor escalation "supervisor could not finish …" (section 4, cooldown of 300 seconds per entry).
- The lost-rights notice (section 5).
- The `apm-flow report` summary, only when an item awaits review, is Blocked or unanswered, or a decision card is `maintainerOnly`. A change in the other items, such as `toAct` or a card the supervisor can answer, sends no push.
- The stalled-engine line of `apm-flow report`.

The soft `permissions.askTimeout` push is off in `autopilot` while the supervisor can act ([permissions.md](permissions.md)). It stays on during a quiet period (`supervisor.json` `quiet`) and while no authorized agent is bound, because nobody escalates then. Every push of the engine passes through `emitNotify` ([notify.md](notify.md)). It skips a push when the same key went out inside the merge window (30 minutes, or `notifications.mergeWindow`). The key is the title and message, except for a supervisor escalation, where it is the ledger key of the event and its reason (`busy` or `retries`). The state document `notify` holds the keys and send times. The engine writes it under the state lock. `copilot` and `idle` keep their push rules, but the window applies in every mode.

## 5. Autopilot authorization and gated commands

Autopilot rights belong to one `agentId`: the agent that the maintainer's click on **Autopilot** (or **Start supervisor**) in Paseo creates. `supervisor-mode.json` records it as `authorizedAgentId`, through the single-use `authorizePending` handshake (`bindAuthorizedAgent`).

- The click archives any older engine-created supervisor agent (also one found only by its `apm.role=supervisor` label; a maintainer's claiming chat is never archived), creates one new agent and binds `authorizedAgentId` to it.
- Every mode switch clears `authorizedAgentId` at once: `setMode` always writes `authorizedAgentId: null`. Only a switch to `autopilot` with `--authorize` sets `authorizePending`.
- The authorized agent keeps its rights while its Paseo agent exists. Paseo status `closed` means "not running": a message wakes the agent, so the engine briefs it and keeps `authorizedAgentId`. The agent is gone only when it is archived or confirmed missing. A failed status lookup throws and changes nothing.
- On every tick in `autopilot` (not in hard off, not while `authorizePending` is set), before the "nothing to brief" return, the engine looks up `authorizedAgentId`. In `autopilot` the engine briefs only the bound agent. An agent that has the supervisor labels but that the engine did not create or bind gets no brief and no rights.
- Two cases move the rights with no click. `transferAuthorizedAgent` moves `authorizedAgentId` to the new agent and appends `supervisor.authorized` with `reason` and `from`. It acts only in `autopilot`, with no `authorizePending`, and only when `authorizedAgentId` names exactly the old agent. No `supervisor.reauth-needed` event and no notification follow.
  - **Rotation** (section 6): the engine archives the bound agent. `reason` is `"rotation"`. A rotated agent that has no replacement yet keeps the binding, and the next tick creates the replacement.
  - **Continuation**: the bound agent is archived or confirmed missing, and no rotation is in progress. When a brief is due, the engine creates one successor that carries the forked conversation of the bound agent. `reason` is `"continuation"`. The create uses the idempotency key `apm-supervisor:<repo>:after:<bound agent>`. After a crash between the create and the transfer, the next tick gets the same successor, so one agent only holds the rights. A click that is pending wins: the transfer does nothing.
- **Bind a claimed chat.** `apm-flow supervisor mode autopilot --bind-claim` (the board button **Bind this chat**) gives the rights to the chat that holds the fresh claim. `bindClaimedAgent` reads `paseoAgentId` from `supervisor-session.json` (`activeSession`). The caller types no agent id. In one write it sets `mode: "autopilot"`, `authorizedAgentId` to that id, `authorizePending: false` and `boundClaim: true`. This replaces any old binding. It appends `supervisor.mode` when the mode changes, and `supervisor.authorized` with `reason: "claim"` and `from` (the old binding or `null`). It changes nothing when the chat is already bound. It refuses when no claim is fresh, when the claim has no `paseoAgentId`, when the claim names an agent the engine created (`agent` or `previousAgent` in `supervisor-session.json`; such an agent also runs `supervisor start`), and when an agent session runs it (the guard of `mode` applies first). The panel shows `supervisor.claim: { agentId, bound }` while a fresh claim has an agent id that the engine did not create. While `boundClaim` is true and the bound agent is not the recorded `agent`, the quiet period ignores the provider of that recorded agent: the bound chat runs on its own provider.
  - `boundClaim` marks a chat that the maintainer owns. The engine briefs it. The engine never records it as `agent`, so no rotation, archive or switch-off touches it. `setMode`, `bindAuthorizedAgent` and `transferAuthorizedAgent` set `boundClaim: false`: a click, a rotation or a continuation makes the bound agent engine-owned again.
- To revoke the rights, the maintainer switches the mode to `idle` or `copilot`. Archiving the bound agent does not revoke them.
- When `autopilot` has no bound agent (a switch from `idle` or `copilot` without `--authorize`), the engine creates no agent. It clears `authorizedAgentId` (`clearAuthorizedAgent`, which acts only in `autopilot`), sends one notification with `emitNotify` (event `supervisor.reauth-needed`), appends one `supervisor.reauth-needed` event `{ previousAgentId }`, and waits for the maintainer to authorize with one click. `clearAuthorizedAgent` changes nothing while the record on disk has `authorizePending`, so a click during the tick is never lost. The handshake appends a `supervisor.authorized` event when it binds an agent.
- Among agents, only that `agentId` can run the three gated commands. The broker and the CLI refuse every other agent session, including an agent session that has no `PASEO_AGENT_ID`. A human terminal session (no `PASEO_AGENT_ID` and not an agent session) can also run `approve` and `allow`; the `allow` entry then records `by: maintainer` (`assertAutopilotAuthorized`). `answer` refuses a human terminal too: the maintainer answers with `apm-flow engine permission`.

**`apm-flow supervisor answer <run> <request> allow|deny|ask --reason <text>`.** The command answers one pending permission request of a worker run or bound implementer, once (`answerPermissionGated`, [permissions.md](permissions.md) section 4). It needs a Paseo connection, which it always closes. It refuses, each time with an error and without sending anything:

1. The caller is not the bound authorized agent, or the mode is not `autopilot`.
2. The `--reason` is empty after trimming, or the answer is not `allow`, `deny` or `ask`.
3. The target is `supervisor` or `overseer`.
4. No run or bound implementer holds the request as pending (`NOT_PENDING`), including a request the maintainer answered first.
5. The ask is a native question.
6. The agent no longer lists the request on the backend (`NOT_PENDING`).
7. The broker decides `deny` for the live request now, such as a Tier 0 or rule deny.
8. The broker could not judge the request (`broker-error`), or its wait is one that no standing allowance may settle. `decide` marks such a wait `held`: `invariant-text` (a local command whose line names a Tier 0 invariant), `agent-spawn` or `escapes-worktree`. These are the waits `unattended-allow` also leaves to the maintainer.

`allow` sends one allow (`once`). `deny` sends a deny whose message names the Autopilot supervisor and the reason. The command writes no grant and appends a `permission.answer` event with `by: supervisor:<first 8 characters of the agent id>`, `resolution: supervisor:once|deny` and `reason`; `apm-flow stats` counts it as `autopilot`. A maintainer's `apm-flow engine permission` stays the only way to answer `always` or a question. The first answer that settles the request wins. The manifest marks `supervisor answer` as `admin`. The supervisor broker approves it only for the authorized agent in `autopilot`, under the rule `autopilot-authorized`. `apm-flow engine asks` lists each ask with the `cwd` of its run.

`ask` records that the supervisor could not decide (`notePermission`). It passes checks 1 to 5 only: it never asks the backend and never applies checks 6 to 8, because it settles nothing. It keeps the request pending, sends nothing and writes `asks[id].supervisor = { note, by, at }` (on the run or on the bound implementer, inside the record's lock) with the reason as `note` and `by: supervisor:<first 8 characters of the agent id>`. It appends a `permission.note` event with `{ run, request, by, note, subject }`. A later `ask` replaces the note. Any answer to the request removes the ask and its note. `apm-flow stats` does not count `permission.note`. The panel's ask carries `supervisor`, and the board's permission card shows `Supervisor: <note>`.

**`apm-flow supervisor allow --role <implementer|planner|reviewer|verifier> --for <dur> [--reason <text>]`.** The command adds a worktree-scoped permission allowance for a worker role (`allowWorkerGated`). The role list is `WORKER_ALLOW_ROLES`. The maximum duration is 6 hours (`MAX_ALLOW_MS`); the default is `6h`. The role `supervisor` is not allowed. The Tier-0 hard denies and the worktree boundary still apply ([permissions.md](permissions.md)). The command appends a `supervisor.allow` event.

**`apm-flow supervisor approve <pr> --head <40-char-sha> [--reason <text>]`.** The command submits an `automated review` APPROVE through the maintainer's authenticated `gh` account, never through the bot (`approvePrGated`). Deterministic code checks every gate on live GitHub and in the APM runs first. Any failed gate stops the command with an error. The gates:

1. The verifier proof (`prApprovalProof`) holds. The latest recorded `verifier` run for the PR has `result.status` `pass`. Each head field it has (`result.head`, `targetHead`) equals the 40-character head. No live run exists on the PR. No newer `implementer` run was admitted at or after the verifier pass.
2. The authenticated `gh` login exists and is not a bot (a login that ends in `[bot]`).
3. The PR is open, not a draft, and not from a fork (`isCrossRepository` is `false`). The live `headRefOid` equals `--head`.
4. The PR targets the default branch (`defaultBranch` in the snapshot, else `main`).
5. The PR has no `Manual`, `Blocked` or `Working` label.
6. `mergeable` is `MERGEABLE`. `reviewDecision` is not `CHANGES_REQUESTED`. No maintainer's newest review on the current head is an approval (the same rule as the merge gate), read from all pages of the PR's reviews; GitHub keeps `reviewDecision` at `APPROVED` after a push, so an approval of an older commit does not stop the command. A failed read of the reviews refuses.
7. The PR author is known and is not the authenticated login. The command never approves a PR the maintainer account wrote.
8. `gh pr checks` returns every check with bucket `pass` or `skipping`. A check that cannot be read stops the command.

The review binds `commit_id` to the head and starts with `automated review:`. The command appends a `supervisor.approve` event. When any gate fails, the supervisor stops and notifies the maintainer. The supervisor never merges. The engine owns every merge ([merge.md](merge.md)).

## 6. The supervisor agent

The engine briefs one supervisor Paseo agent for each repository. In `autopilot`, the engine briefs only the bound `authorizedAgentId`. It uses no claim, no recorded agent and no label fallback. An archived or missing bound agent is continued by one successor with a forked conversation (`supervisor.handoff` with `reason: "original gone"`), and the rights move to it (section 5). In `copilot`, it picks the agent in this order:

1. The agent of the claiming session (`paseoAgentId` in `supervisor-session.json`), while the claim is fresh (60 minutes).
2. The agent the engine created earlier (`agent` in `supervisor-session.json`), while it is not archived. A `closed` agent counts: the brief wakes it.
3. In `copilot` only: any live agent (not `closed`, so an old supervisor is not revived) with the labels `apm.repo=<repo>` and `apm.role=supervisor`.
4. A new agent with those labels. Its title is `Supervisor · <owner/name>` and its first prompt is the brief. It runs on the provider of the agent it replaces, while the profile still lists that provider and the provider is available. Otherwise, with `balancer.enabled` on and no `supervisor.provider`, the balancer picks among the available planner providers ([engine.md](engine.md), Provider balancer); the pick and its reason are recorded in a `supervisor.created` event. Otherwise it runs on `supervisor.provider`, `supervisor.model` and `supervisor.effort`. Where `supervisor.model` or `supervisor.effort` is not set, the agent uses the middle tier of its provider (`tiers.standard`, `efforts.standard`), in every mode, pooled target or not. It carries the conversation of the old agent when the backend can fork it (`supervisor.handoff` event, `hasContext`). A rotated agent is the exception (see Rotation).

**Rotation.** The record of the engine-created agent in `supervisor-session.json` has `briefs` (briefs delivered to it) and `at` (its creation time). When a brief is due, the engine rotates the agent if all of these hold: it is the engine's own `agent` and not a claiming session, it is idle with no brief in flight, the provider of the replacement is available, in `autopilot` it is the bound agent (an unbound agent is never rotated), and either `briefs` is at least `supervisor.rotateAfterBriefs` or its age is at least `supervisor.rotateAfterHours` (`0` turns a limit off; defaults `20` and `12`). The engine first records the agent as `previousAgent` with `rotated: true` (and `agent: null`) under the session lock, then archives it. A refused write changes nothing. A failed archive is retried on the next tick, before the replacement is created. The engine creates the replacement on the same provider with no forked conversation. The first prompt of the replacement holds the rules, all open decisions, and all watch facts (each one new to it). The engine appends `supervisor.handoff` with `reason: "rotated"` and `hasContext: false`. In `autopilot`, the binding follows (section 5).

**Recovery.** The supervisor keeps its model, also across a rotation. The engine waits for a provider without quota and never switches away. A temporary lookup failure keeps the agent. The engine replaces only an agent that is confirmed gone. The replacement receives the open decisions.

**Quiet period.** The supervisor runs on the provider of its own agent. With no agent of the engine, it runs on the first available provider that the profile lists. A claiming session is never quiet. The period is active when that provider is paused (a runtime `pause`, which includes the quota-protection pause) or when the engine has a quota rejection or a usage threshold for it. With no agent, the period is active only when no listed provider is available. During the period the engine sends no brief. It creates no agent, also not a replacement. It does not mark a decision as briefed. It does not commit a delivery. The mode does not change this rule. The engine keeps the ledger as section 4 says. The engine does not switch to another provider.

The engine stores the period in `supervisor.json` as `quiet: { since, until, reason }`. `since` is the start time in ms and stays while the period lasts. `until` is the latest known end as an ISO time, or `null` when the end is not known. `until` follows the reset time of the quota or the end time of the pause, and the engine updates it when this time moves. `reason` is `paused` or `exhausted`. Because the period is on disk, an engine restart does not change it. The engine appends a `supervisor.quiet` event `{ phase, until, reason }` with `phase` of `start`, `update` or `end`. The `end` event also holds `pausedMs`. When the quota returns, the next brief holds all the due entries that are still live in one message.

`apm-flow supervisor status` adds `; quiet period (<reason>) until <until>` while the period is active. `engine panel --json` gives `supervisor.quiet: { until, reason }`, and the board shows "Quiet until HH:MM".

**Waking.** The engine briefs the supervisor in these cases: an unsent open decision exists; the watch has a fact the supervisor was not briefed on; the watch changed since the last brief, at most every 30 minutes (`SUPERVISOR_CHECK_MS`); a fresh supervisor event of section 4 exists (any kind except `decision`; a `review` event with a queued re-verification is not fresh); or an Autopilot authorization is pending (`authorizePending`). Unchanged facts wake nothing.

**The brief.** The brief holds the rules in force (`rule` runtime entries), each open decision with its facts, options, effects and the `apm-flow decide` line, a **Supervisor events** block with the fresh events of section 4, and, when the watch is due, the watch facts (new ones marked `*`) with the `supervisor say` line. The engine sends it while the agent is idle. A busy agent gets it on a later tick. The engine sends each open decision one time to each agent (`briefed` on the decision names the agent), so a decision briefed to a gone agent goes to its replacement. For a maintainer-only `implementer-handoff` decision the supervisor records a recommendation (`apm-flow decide recommend`) and tells the maintainer. One failed brief never blocks the briefs after it. Each send error stays on its own queued brief (see **Brief retry** in section 4).

**Permissions.** The engine runs the supervisor agent and has no run record for it. The engine brokers its permission requests when it looks for the agent (`brokerSupervisor`), under the `supervisor` policy ([permissions.md](permissions.md)). The rule depends on the mode:

| Mode | Broker rule |
|---|---|
| `idle` | The broker handles no request. |
| `copilot` | The policy keeps only the capabilities `read` and `gh-read`. Two commands keep the full policy: `apm-flow decide recommend` and `apm-flow supervisor say`, with no shell metacharacters. Other requests, such as `apm-flow rules add`, stay pending for the maintainer. |
| `autopilot` | The full policy applies. For the authorized agent, `apm-flow supervisor approve`, `apm-flow supervisor allow` and `apm-flow supervisor answer` are approved under the rule `autopilot-authorized`, when the command is one plain shell call. Two rules refuse the other cases (below). |

The autopilot refusal rules apply to any request whose command line runs `supervisor approve`, `allow` or `answer` as one of its commands. The broker's own command split finds the commands, and the prefixes `npx apm-flow` and `node bin/apm-flow.mjs` count. A quoted mention, such as a `grep` pattern or a `--why` text, is no command and keeps its usual decision.

- `autopilot-unauthorized`: the agent is not the bound `authorizedAgentId`. The message names the agent id, the bound id (or `none`) and the fix: the maintainer clicks **Create new supervisor** or **Autopilot** on the board, or runs `apm-flow supervisor mode autopilot --authorize`. A chat that holds the fresh claim is bound with **Bind this chat** or `apm-flow supervisor mode autopilot --bind-claim`.
- `autopilot-shell-meta`: the agent is the bound agent, but the line has a shell metacharacter (`;`, `&`, `|`, a backtick, `$`, `<`, `>`, `(`, `)` or a line break), for example `cd x && apm-flow supervisor approve …` or a pipe to `tail`. The limit guards against command chaining. It reads the whole line, so the `--reason` text must not hold these characters either. The message says so and gives the form that passes: one shell call, such as `apm-flow supervisor approve <pr> --head <sha> [--reason <text>]` or `apm-flow supervisor answer <run> <request> allow --reason <text>`, with no `cd`, `&&`, `;`, `|`, redirect or `$(…)`.
- `autopilot-form`: the agent is the bound agent and the line has no metacharacter, but it does not start with `apm-flow` (for example `npx apm-flow …` or `node bin/apm-flow.mjs …`). Only the bare `apm-flow` form passes. The message says so.

Both refusals add a `permission` event with the rule name. The brief to an agent that is not bound in `autopilot` has no approval duties. It says the session has no autopilot rights, allows `apm-flow decide recommend` and a notification, and names the fix above. A brief sent while `authorizePending` is set keeps the full text, because the new agent gets its rights at once.

The broker queues a `permission` signal for each request it leaves pending. A maintainer's claiming session is the maintainer's chat and the broker does not handle it.

**Panel.** The panel gives each decision `notifySupervisor`. It is `false` for a decision that the engine does not brief to the supervisor, such as the weekly-quota prompt. The board counts only the decisions with `notifySupervisor` not `false` as `openDecisions`. The engine state `supervisor-missing` (the board shows "Supervisor missing") means that no supervisor agent is online while the mode is not `idle` and either at least one such decision is open or the mode is `autopilot` (`shared/panel.ts`).

**Status.** `apm-flow supervisor say --now <text> --stuck <text> --needs <text>` records the supervisor status for the maintainer in `narrative.json`. All three parts are required. The board's APM panel shows it. The brief asks for one after each wake. The engine also adds the message to the outbox, the state doc `supervisor-outbox.json`: the newest 50 messages, newest first, written after `narrative.json` so a failed append cannot lose the latest status. A missing or malformed doc reads as an empty list. `engine panel --json` gives the list as `outbox`, and the board's toolbar **Outbox** shows it.

## 7. Relay

`apm-flow say <issue|pr> <text> [--by <label>]` is the one way an instruction reaches an implementer in the maintainer's name. It is not `supervisor say`.

- The target comes from the snapshot (`issueOfPr` for a PR) and must have a binding.
- Authorization depends on identity (`authorizeRelay` in `workflow/lib/engine/relay.mjs`). With `PASEO_AGENT_ID` set, the id must equal the supervisor agent id (`agent.agentId`), or `paseoAgentId` of a fresh claim. Without `PASEO_AGENT_ID`, any other agent session (`isAgentSession`: Claude Code, Codex, `APM_ROLE`) is refused. A human terminal passes only when its local `gh` login is in `maintainers`. `--by`, `$USER` and comment text give no authority.
- The command posts an inbox event `{ key: relay:<issue>@<time>, kind: revise|implement, source: maintainer, relayed: true, relayedBy, origin, text }`. The event lifts a stall like any maintainer event. The turn text shows it as `relayed by <who>: The maintainer's instruction`.
- The engine posts an `<!-- apm:relay -->` comment with the bot identity. The comment is a record. A comment with a marker is an agent item and never a signal. The engine reads no comment as a relay.
- `origin` is `--by <label>` when the caller gives one. Otherwise it is `supervisor` for the supervisor agent and `maintainer` for a human (section 9). The label sets `origin` only; the identity check above gives the authority, and `by` records it (`supervisor:<id>` for the supervisor agent).

## 8. Rules and sessions

**Rules.** `apm-flow rules add <text> [--for <dur>] [--scope <text>]` records a standing instruction of the maintainer as a `rule` runtime entry. `rules ls` lists the rules. `rules done <id>` ends one. The engine shows the rules to the supervisor and never interprets the text. The supervisor applies a rule with entries and jobs that the engine reads. For example, it can use `apm-flow start` for the issues that go first, because queued jobs fill before ready work.

**Session.** `apm-flow supervisor start [--force]` claims the repository and changes only `supervisor-session.json`. It prints, from the engine files and within seconds: the profile, the engine health, where briefs go, preflight problems, quota, rules, other runtime entries, open decisions, live runs, runs that need attention, and a summary of the snapshot. A second session is refused with exit code 1 while a claim is fresh, unless `--force`. The same Paseo session (its `PASEO_AGENT_ID` matches the claim) resumes its claim after a context reset. `apm-flow supervisor checkpoint` exits with code 1 while any decision has no answer. A claim that was not refreshed for 60 minutes belongs to a supervisor that is gone.

**CLI.** The command group is `apm-flow supervisor` (`workflow/lib/supervisor-cli.mjs`):

| Command | Does |
|---|---|
| `start [--force]`, `claim [--id <yours>] [--force]`, `release <id>`, `status`, `checkpoint` | The session claim. |
| `mode [idle\|copilot\|autopilot] [--authorize \| --bind-claim]` | Read or set the mode (section 2). `--bind-claim` is valid only with `autopilot` and not with `--authorize`. |
| `allow`, `approve`, `answer <run> <request> allow\|deny\|ask --reason <t>` | The gated commands (section 5). |
| `say --now <t> --stuck <t> --needs <t>`, `watch [--json]` | Status and the watch. |

The command `apm-flow overseer` no longer exists. `apm-flow engine permission <run|supervisor> …` also accepts the word `overseer` for the supervisor.

## 9. Names that still read the legacy `overseer`

These readers accept the old name so that old data and old input still work. Nothing writes the old name any more.

| Name | Where | Note |
|---|---|---|
| `overseer.json` | the state directory | The old name of the claim file. The first read renames it to `supervisor-session.json` (`LEGACY_LOCK`, `migrateSessionFile`) when the new file is absent. |
| `overseer` runtime and policy words | `config/upgrade.mjs` | The config upgrade moves `overseer` to `supervisor`: profile section (`provider`, `model`, `effort`, `mode`), `permissions.rules.overseer`, `permissions.policies.overseer` and grants with `role: overseer`. |
| `notifyOverseer` | a decision record, a panel decision | Read when `notifySupervisor` is absent. A record with `notifyOverseer: false` is not briefed and is not counted in `openDecisions`. |
| `overseer`, `overseerMode` | the panel JSON of an older engine | The board reads `supervisor ?? overseer`; `panelSupervisorMode` maps `on`, `recommend`, `off` to `autopilot`, `copilot`, `idle`. The panel and `apm-flow status --json` now emit `supervisor`, `supervisorMode` and `notifySupervisor`. |
| `overseer:<id>` | the `by` of a decision answer | An answer by `overseer:<id>` is still an agent's answer, never a maintainer's. |
| `startedBy.kind: "overseer"` | a run record | Shown as the supervisor. |
| `apm-overseer`, `overseer claim` | the transcript detection of `apm-flow stats` | Old sessions still count as supervisor sessions. |
| `overseer-guard.mjs`, `apm-overseer` | `workflow/lib/hooks.mjs`, `workflow/lib/doctor.mjs` | An old installed hook or skill is still recognised and cleaned up. |
| `engine permission overseer` | `apm-flow` | The word `overseer` still names the supervisor. |

The agent role label is `supervisor`: `apm.role=supervisor`, agent title `Supervisor · <owner/name>`, policy `supervisor` (`ROLE_POLICY` in `workflow/lib/policy.mjs`). The engine events are `supervisor.mode`, `supervisor.off`, `supervisor.handoff`, `supervisor.confine`, `supervisor.authorized`, `supervisor.reauth-needed`, `supervisor.retired`, `supervisor.escalate`, `supervisor.reverify`, `supervisor.ack`, `supervisor.dead-letter`, `supervisor.quiet`, `supervisor.allow`, `supervisor.approve` and `supervisor.defect`. A supervisor answer to a permission request is a `permission.answer` event, and its `ask` note is a `permission.note` event, not a `supervisor.*` event.

**Defects and the daily summary.** `apm-flow supervisor defect <issue> --title <text>` appends `supervisor.defect` `{ issue, title, by }`. Each call appends an event. The summary counts an issue once in any window. `apm-flow supervisor summary [--json] [--since <iso>]` prints `supervisorDay(events, { since })` (`workflow/lib/stats.mjs`): `{ since, swaps, permissions: { approved, escalated }, code: { approved, escalated }, defects }`. Only events at or after `since` count, but a `supervisor.allow` up to 6 hours earlier still covers a request. `swaps` is the number of `supervisor.handoff` events. `permissions.approved` is `permissionFlow().autopilot`. `permissions.escalated` is the `human.*` counts plus `unrecorded.open`. `code.approved` counts `approval` events with `decision: "approved"` and `role: "supervisor"`. An approval counts at `decidedAt` (the time of the decision), else at `at`. `code.escalated` counts approved `approval` events with another role. `defects` lists each distinct issue once. Both commands are open to the supervisor role (`workflow/lib/manifest.mjs`).

The board contract uses the supervisor names: the RPC `apm.supervisor.start`, the list field `supervisors`, the agent `open: "supervisor"` and the engine state `supervisor-missing`.
