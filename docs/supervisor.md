# Supervisor

The **supervisor** is your repository's standby advisor and unattended operator. The APM engine runs the delivery loop (starting, tracking, and routing every worker). See [Running the agents](running-agents.md) for engine core, runtime controls, quota, backlog pick, and stats.

## Permission requests in Autopilot


If the bound supervisor needs your permission, the engine holds the request on the board and denies the current call. The supervisor continues other work. Use the card or `apm-flow engine asks` to find the request ID. Answer with `apm-flow engine permission supervisor <id> once`, `always` or `deny`. For a question, use `answer --answers '<json>'`.

The supervisor gets your answer in a brief when it is free. Both approvals let it retry the exact command once within 24 hours. A deny rule still takes priority. Tool approvals and answers to questions give no command permission. Filing requests keep their separate process.

## Modes

Switch modes live at any time from the **APM panel (Engine → Supervisor)** or `apm-flow supervisor mode <idle|copilot|autopilot> [--authorize | --bind-claim]`. The change takes effect immediately with no restart.

- **Idle**: Does nothing. No event reaches an agent (zero cost). Use this mode while you work with APM directly.
- **Copilot**: Advises only. The supervisor listens to APM events and signals, writes advice onto each decision card in `report.language`, and takes no action.
- **Autopilot**: Runs under strict gates. Selecting **Autopilot** archives any previous supervisor chat and creates a fresh Autopilot agent bound to your authorization (`authorizedAgentId`). Only that authorized agent can run `apm-flow supervisor answer` (one waiting worker permission request, once, or a note when it cannot decide), `apm-flow supervisor approve` (qualified PR approval through your authenticated `gh` account after live CI and verifier checks) and `apm-flow supervisor allow` (worktree-scoped worker permissions for at most 6 hours). A stopped (`closed`) agent keeps its rights and is woken by the next brief. In Autopilot the engine briefs only the bound agent. If the bound agent is archived or missing, the engine creates one successor that carries its forked conversation, and the rights move to the successor with no click and no notification. To revoke the rights, switch the mode to Idle or Copilot. Archiving the agent does not revoke them. A switch from Idle or Copilot to Autopilot without authorization creates no agent. The engine notifies you once, and the board shows the banner "Supervisor has no autopilot rights" with **Create new supervisor** (one click archives the old agent and creates and binds a new one). An agent that has the supervisor labels but that the engine did not create or bind gets no brief. The broker refuses its gated commands with the rule `autopilot-unauthorized`. The broker uses `autopilot-authorized` for these calls, subject to the fixture capture rules below. The authorized agent must run each gated command as its own shell call. A line with `cd`, `&&`, `;`, `|`, a redirect or `$(…)`, or any of these characters in the `--reason` text, is refused with the rule `autopilot-shell-meta`. A line that starts with `npx` or `node` is refused with the rule `autopilot-form`. The engine also replaces the bound agent because of its age or brief count (see Configuration). The rights move to the replacement with no click.

In every mode, the supervisor does not ask you before it files a gap issue or comments on an existing one. In Copilot mode, the filing still waits on your card. Each `PR #N` or `issue #N` in a supervisor report has a short summary of the item, in `report.language`. The brief of the supervisor names both resolved languages. Gap issues and other GitHub text use `submit.language`. See the [Output language table](../workflow/spec/report.md#output-language).

## Configuration

Set the supervisor's provider, model, and reasoning effort in your local profile under `supervisor`:

- `supervisor.provider`: provider id (for example `claude`, `codex`, or `agy:gemini`).
- `supervisor.model`: model name for the supervisor agent. Default: the middle tier of the provider (`tiers.standard`).
- `supervisor.effort`: reasoning effort level. Default: `efforts.standard` of the provider.
- `supervisor.rotateAfterBriefs`: briefs after which the engine replaces its supervisor agent with a fresh one. Default `20`. `0` turns this limit off.
- `supervisor.rotateAfterHours`: age in hours after which the engine does the same. Default `12`. `0` turns this limit off.
- `supervisor.delivery.maxDeliveries`: how many times the engine delivers one unacked event. Default `3`. The minimum is `1` and the maximum is `10`.
- `supervisor.delivery.windowMinutes`: minutes after the first delivery at which an unacked event becomes a dead letter. Default `60`.

The defaults apply when you set no `supervisor` key. A supervisor agent that a different kit version created is also over its limit. After an upgrade or hot update, the next due brief goes to a fresh agent that loads the new skills. You do not restart the engine's own agent. The engine never replaces your own claiming session, so restart that chat yourself to load the new skills.

When a brief is due and the engine's own agent is idle and over a limit, the engine archives the agent and starts a new one on the same provider. The new agent has an empty conversation. Its first prompt holds the rules, all open decisions, and the current watch facts. The engine does not replace a busy agent or your own claiming session. A `supervisor.handoff` event with `reason: "rotated"` records each replacement.

The live mode (`idle`, `copilot`, `autopilot`) is stored in runtime state rather than in the profile file.

## Redelivery and dead letters

The engine delivers an unacked event at most `supervisor.delivery.maxDeliveries` times. The deliveries are inside `supervisor.delivery.windowMinutes` of the first delivery. The pause between deliveries doubles each time. With the defaults, the deliveries are at 0 min, about 8.6 min and about 25.7 min after the first one.

When the window ends and no one acked the event, the event becomes a dead letter. The engine writes it once to `supervisor-dead-letters.jsonl` in the state directory and never delivers it again. In `autopilot`, a `permission` or `review` event that becomes dead also sends one notification to you. The board shows the number of dead letters in the engine panel when it is greater than 0. The number counts only dead letters that are still dead and not acked in the current ledger. A record of an event that the ledger no longer holds, or that someone acked, does not count. Use `apm-flow supervisor dead-letters` to read retained records. Daily cleanup keeps dead and unacked ledger entries. Other records expire after `state.keepDays` UTC days.

## Brief retries

The engine keeps one brief per send in its stored queue (`briefQueue` in `supervisor-session.json`). A retry sends the stored text of the first attempt under the same request key. The engine records only the events and watch facts of that stored brief as delivered. Events that appeared since stay due for the next brief. If the backend refuses a key with the error `agent_request_key_conflict`, the backend already holds that brief. The engine counts the brief as delivered and the tick does not fail. Each new brief gets a new key. An intent from an older engine is read once into the queue when it proves its key. Otherwise the engine drops it and its events stay due. A quota rejection is never a try. The brief leaves the queue and the next brief is new.

One failed brief never blocks the briefs after it. A send error stays on its own brief. The engine records the try and waits twice as long as the last wait: 60 s, then 2, 4, 8 min. It still tries the next brief in the same tick. After 5 failed tries the brief is dead. The engine writes it to `supervisor-dead-letters.jsonl` with its last error. It never sends the brief again. Its events and decisions never reach that agent again. A replacement agent still gets them. A delivered brief records `lastDeliveredAt`. While a brief fails, `health.error` names the brief and its error, for example `supervisor brief <id>: <error> (try 1 of 5)`. The error clears when the brief is delivered or dead.

A permission request is delivered again later than in earlier versions. The first redelivery now comes after about 8.6 min, not after 90 s.

## Stale briefs

When briefs wait in the queue and the supervisor gets no delivery for 30 minutes, the panel marks the supervisor as stale. The board shows a warning banner with the waiting count and the age of the oldest brief. The banner also names the latest brief error when the engine recorded one. A delivery clears the marker. The marker never appears in idle mode or during a quiet period.

## Quiet period

A quiet period starts when the provider of the supervisor has no quota, or is paused. The quota-protection pause is one such pause. During the period the engine sends no brief and creates no supervisor agent. The engine also stops the clock for redelivery. No event becomes a dead letter, and no notification about a busy supervisor goes to you.

When the quota returns, the supervisor gets one brief. It holds only the events that are still live. The redelivery schedule continues where it stopped.

If a brief fails because the quota ran out, the engine acks its events with the reason `quiet-period`. The supervisor did not handle these events. After the period, the first brief lists each such event that is still live one more time, with a note to check the live state.

`apm-flow supervisor status` shows `quiet period (<reason>) until <time>`. The board shows "Quiet until HH:MM" in the engine panel.

## Commands

### Recovery after rotation

Run `apm-flow supervisor status` before takeover. Compare the caller, active holder and Autopilot binding. A missing agent ID is unknown. A pending binding awaits authorization. Rotation can bind the successor while the predecessor still holds the claim. At 25 minutes after the last refresh (`seen`), the 60-minute claim is still fresh. Check the exact refusal and any permission rule or held request. Report verified facts, unknowns and the specific maintainer action if needed. Get explicit consent for `--force` and check status again before takeover.

After recovery, check the live head and approval for each PR. For example, if #2590 and #2589 have confirmed approvals on their current heads, do not approve again. An older pass event with `approvedOnHead: false` can cause a plain ack to reject the entire batch. Check each event again. Use `--skip-approval "already approved on <short sha>"` for a verified older event. Otherwise use a specific skip reason only when approval is impossible or unnecessary. On a repeat brief, check live state before you act.

A claim conflict, permission refusal or ack guard alone does not prove a defect. For each distinct systemic or repeated failure, search for duplicates. Add evidence to a matching open issue or run `apm-flow request check` and `apm-flow request file` with an inline Triage draft. Respect holds and do not resubmit. Record each issue with `apm-flow supervisor defect <issue> --title "<title>"` and report each number once. Never ask which defect to file.

### Supervisor commands

Use `apm-flow supervisor <subcommand>` to inspect and operate the supervisor:

- `apm-flow supervisor status` (default when no subcommand is given): show the current mode, active claim, and supervisor state.
- `apm-flow supervisor mode autopilot --bind-claim`: give Autopilot rights to your own chat. First run `apm-flow supervisor claim` in that chat. While the claim is fresh and the chat is not bound, the board shows **Bind this chat** in the engine banners. The button runs this command. The command reads the agent id from the claim, so you type no id. It replaces the old binding in one write and appends `supervisor.authorized` with `reason: "claim"`. The engine briefs the bound chat. It never creates, rotates or archives that chat. The command refuses when no claim is fresh, when the claim has no agent id, when the claim names a supervisor agent that the engine created, and when an agent session runs it. The board does not show **Bind this chat** for a claim that an engine-created agent holds. Claim again from your own chat in that case. It also refuses with another mode and with `--authorize`.
- `apm-flow supervisor mode <idle|copilot|autopilot> [--authorize]`: switch the live mode (pass `--authorize` when enabling `autopilot` from the CLI so the engine can create a bound Autopilot agent). Without a mode, `apm-flow supervisor mode [--json]` only reads the current mode; an agent session may run it, but cannot switch the mode.
- `apm-flow supervisor start`: start and claim the supervisor session for the repository, printing health, preflight issues, quota, active rules, open decisions, and live runs.
- `apm-flow supervisor claim` / `apm-flow supervisor release`: claim or release the repository's supervisor session.
- `apm-flow supervisor checkpoint`: verify no open decision remains unanswered before ending a supervisor turn.
- `apm-flow supervisor say --now '<t>' --stuck '<t>' --needs '<t>'`: update the supervisor's plain-language status summary shown in the board's APM panel. Wrap each value in single quotes, with no `'` inside the text, so the shell does not expand `$(...)` or backticks. Each `say` also adds the message to the outbox history (the newest 50, in `supervisor-outbox.json`), which the board's toolbar **Outbox** lists.
- `apm-flow supervisor ack <id...> [--reason <text>] [--skip-approval <reason>]`: record that you handled a briefed event. A `review` line in a brief holds `verdict` and `approvedOnHead`. `approvedOnHead` is `true` when a maintainer's newest review on that exact commit is an approval. It does not use `reviewDecision`, which GitHub keeps after a push. If `verdict` is `pass` and `approvedOnHead` is `false`, the command refuses the ack and acks no id of that command, unless `--skip-approval` gives a reason. Run `apm-flow supervisor approve` first. If the head is approved already but the line still says `false`, ack with `--skip-approval "already approved"`. The reason goes in the ledger and in the `supervisor.ack` event. The PR card shows it as "The supervisor did not approve: <reason>. Review this PR." in the board language, and the card stays **Escalated**. Other events, entries from an older engine and reviews that are not `pass` keep the plain ack. Each event line in a brief starts with its id in brackets. The engine never briefs an acked event again. It briefs an unacked event again with the note "already delivered: ack if handled" (see [Redelivery and dead letters](#redelivery-and-dead-letters) above). The command always succeeds: an id that is acked already, or that the engine does not know, is no error. In `idle` mode the engine acks the live events itself, so a switch to `copilot` or `autopilot` starts with no backlog.
- `apm-flow supervisor dead-letters [--json]`: list the events that no one acked within the delivery window and the briefs that failed 5 times, newest first. Each brief line names its agent, decisions and last error. `--json` prints the raw list.
- `apm-flow supervisor defect <issue> --title <text>`: record a process-defect issue that the supervisor filed or commented on. The command appends a `supervisor.defect` event `{ issue, title, by }`. Each call appends an event. The summary counts an issue once, however often you record it.
- `apm-flow supervisor summary [--json] [--since <iso>]`: print the supervisor's work since the given time (default `1d`). The JSON has `since`, `swaps` (`supervisor.handoff` events), `permissions` (`approved`: autopilot settlements, `escalated`: settlements by the maintainer plus requests still open), `code` (`approved`: approvals by the supervisor, `escalated`: approvals by anyone else) and `defects` (the distinct recorded issues, each once).
- `apm-flow supervisor watch`: print the current operational facts the engine tracks.
- `apm-flow supervisor approve`: Autopilot-only gated PR approval command. A later implementer run does not make the verifier proof stale when it handed over on the verified head with no new commit (a recorded `awaiting-approval` result with the same full head). A different head, no head or another status keeps the proof stale. The command still checks the live head, so a push after the handover is refused. The command also compares the PR diff against the merge base and refuses with `core-contract` when a core contract file changes or a `contract: ` test is changed or removed (`workflow/lib/core-contracts.mjs`), leaving the PR for you. The screenshot runner scripts `scripts/screenshots/*.mjs` count as core contract files. When a gate refuses the approval, the PR card shows **Failed** with a plain note that names the next action. For example, "The verifier proof is stale. Review this PR or wait for a new verifier run." The raw gate text shows as a second muted line. See the status object in [the supervisor spec](../workflow/spec/supervisor.md).
- `apm-flow supervisor grant <run> --pattern <command> --reason <text>`: propose that one active run can run one command without a second permission card. The command opens a card for you, with the supervisor's reason as the recommendation. Your answer `allow` binds the grant to that run only. It ends when the run ends or 24 hours after your answer, whichever comes first. The supervisor cannot answer the card. The command works in Copilot and Autopilot mode and refuses in Idle mode. A grant never overrides a deny. It settles only the wait for your own `ask` entry and the wait for a command that leaves the worktree (see [permissions](../workflow/spec/permissions.md), Decision grants).
- `apm-flow supervisor allow`: Autopilot-only gated worktree-scoped worker permission command (at most 6 hours).
- `apm-flow supervisor answer <run> <request> allow|deny|ask --reason <text>`: Autopilot-only. It answers one waiting worker permission request once, with a reason that is always recorded. `ask` answers nothing: the request stays pending and the board's permission card shows the supervisor's reason as a note for you. It never grants "always allow", never answers a question, and never overrides a request the broker denies (Tier 0 or a rule). A request that only you may allow (for example, a command that leaves the worktree) can still get a `deny` with a reason, so the worker can correct the command. An issue filing stays with you for both answers. `apm-flow stats` counts it as autopilot.

**Fixture capture.** In Autopilot, the bound supervisor can use `supervisor answer <run> <request> allow --reason "<why>"` once without a maintainer card. The engine checks the pending worker request and checks it again before delivery. This includes Codex requests to run outside the sandbox. The engine writes no grant.

The exception covers the reviewed repository screenshot script with a fresh browser and fixture data. It uses local files. Only a local build on loopback can use the network. A `browser: true` entry alone gives no permission. Use `npm run screenshots` or `node scripts/screenshots/run.mjs` with a new output directory under `.apm/tmp` in the worktree. The engine checks the script, its sources and the output path. It compares `scripts/screenshots`, `client` and `shared` in the worktree with the default-branch commit that the engine recorded in the state directory. The two trees must have the same files with the same content. Any difference, link, missing record or unknown commit makes the card stay.

The broker checks the stored subject of the pending request. If it contains `screen`, `capture` or `snapshot` in any case, only a verified fixture capture qualifies for automatic approval. Missing subjects require a card. The card stays for changes to the capture code, unknown effects, desktop capture, signed-in profiles, external traffic and pages with credentials, tokens or personal data. User rules, holds and broker refusals still apply.

In `autopilot`, you get a push only when you must act: a decision only you can answer, a request the supervisor could not finish, a stalled engine, a request that waited the `askTimeoutFatal` time, or lost autopilot rights. The engine sends the same push only once in 30 minutes.

See [workflow/spec/supervisor.md](../workflow/spec/supervisor.md) for the full specification of event selection, delivery leases, escalation, and Autopilot PR approval gates.
