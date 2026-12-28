# Running the agents: engine, supervisor, stats

This guide explains how the APM delivery loop runs, how you control it, and how you measure its cost and quality.

## Delivery loop and supervisor

The APM engine runs the delivery loop without an LLM. Install Paseo with the APM plugin (the `apm-setup` skill does this). The plugin's engine ticks every configured repository on its own:

- Reads GitHub state.
- Starts each worker as a Paseo agent.
- Collects and publishes each worker's report.
- Routes the next step and retries within budget.
- Acts on maintainer signals (approvals merge once the head is verified and green; revise requests and blocker replies start the next turn).

Nothing has to be scheduled and no session has to stay open. See [Engine core](#engine-core) for internal mechanics.

When work stalls or needs judgment, the **supervisor** acts as the repository's standby advisor and unattended operator. See [Supervisor](supervisor.md) for live modes (`idle`, `copilot`, `autopilot`), configuration, and `apm-flow supervisor` commands.

## Runtime controls

Your standing instructions and temporary controls live in the runtime layer that the engine reads on every tick:

- **Rules**: Add a standing preference with `apm-flow rules add "<text>" [--for <dur>] [--scope <text>]`. Every supervisor brief lists the rules in force. The engine does not interpret rule text; the supervisor applies it (for example, prioritizing `Size:S` issues with `apm-flow start implementer <n>`).
- **Pause**: Stop new starts with `apm-flow pause [--provider <p>]`.
- **Hold**: Keep the engine away from an issue or PR with `apm-flow hold <n> --reason <why>`.
- **Defer**: Postpone work with `apm-flow defer`.
- **Override**: Temporarily change a config value with `apm-flow override add`.
- **Follow-ups**: Keep a question that you want answered again with `apm-flow follow-up add --title <t> --question <q> [--subject <n>] [--hint <text>] [--until <date>] [--at HH:MM [--days daily|mon,tue,...]]`. Add `--at` to set the schedule in the same command. `--days` needs `--at`. Run `follow-up list`, `follow-up show <id>`, `follow-up schedule <id> --at HH:MM [--days daily|mon,tue,...]` (or `--off`, `--on`) `follow-up seen <id> [--at <report time>]` (marks the reports up to `--at` as read, default now: a report that is newer than `--at` stays unseen) and `follow-up remove <id>`. The records stay in the engine state. The panel `inbox` part holds them as `followUps`. No command writes to GitHub. You can also ask the supervisor in chat. It runs `follow-up add` for you and shows the id and the schedule.
  To change a question, run `apm-flow follow-up edit fu-1 --question "Did CI pass?" --add-hint "Check the latest run"`. Use `--title`, `--subject <n>` or `--until <YYYY-MM-DD>` to change other fields. Use `--no-subject` or `--no-until` to remove a value. Repeat `--hint <text>` to replace all hints, or use `--clear-hints` to remove them. Each `--add-hint <text>` appends a hint after these changes. The next run uses the new values. Use `--by <who>` to name the editor and `--json` to print the record as JSON.
- **Inspect**: Run `apm-flow runtime ls` to list all active runtime entries with their expiry.
- **State labels**: Change an issue's state only through `apm-flow issue-state <issue> <state>`, and a PR's state through `apm-flow pr-label <pr> <state>`.
- **Park an epic**: Run `apm-flow epic park <n>` to stop new work on the items of an open epic. Run `apm-flow epic release <n>` to start it again. Only a maintainer can run them. A repeat call changes nothing. Add `--json` for `{issue, parked, changed}`.

### Holding a stall until a signal

You or the supervisor can answer a stall with `apm-flow decide <id> hold --on <signal>[:<number>]` (for example `--on pr-merged:627`). The engine removes the hold automatically when the signal matches and retries the stall once.

`apm-flow runtime ls` and `apm-flow status` show this entry as `held until <signal>`. The supervisor cannot set `hold --on` when the stall's retry would start a new agent.

### Pausing one piece of work

Run `apm-flow work pause <issue> --reason "<why>"` to stop runs on an issue and its PR (see [workflow.md](workflow.md)). The supervisor may run `work pause`.

Run `apm-flow work resume <issue>` to resume it. Only a maintainer can resume paused work. `apm-flow status` lists paused work under **Paused work**, separate from **Blocked**.

### Handing manual work back

Run `apm-flow work handback <issue|pr> --agent <agent id>` to give work you did by hand (the `Manual` label) back to APM and name the session that continues. Run it from your own shell as a maintainer, or from the agent session itself (it then names itself and `--agent` is optional). Use `--no-agent` to name nobody. A session with an APM role cannot run it.

The command checks everything first and, if any check fails, prints each problem, exits with a non-zero code and changes nothing:

- The agent: it must exist, be a live session in this repository that APM did not start, run a provider the profile uses for implementers, not be in a bypass mode, and not be the implementer of another issue. The engine checks again before it binds.
- The PR body: the evidence sections that `apm-flow artifacts` asks for. `--anyway` goes on without them.
- The state: the issue must be open, not `Blocked`, and its PR open.

At its next tick the engine binds the agent, so a later verifier fail or red CI goes to that session and opens no hand-back card. If the newest verifier verdict on the current head is a fail, the engine drops that fail's waiting event and queues one verifier job for the same head, so a fail that only asked for evidence is checked again. An open PR that is not a draft moves with its issue to `PendingReview`. A `Working` issue with no PR gets an `implement` turn for the agent; with `--no-agent` the engine opens the hand-back card instead and starts no agent. `Manual` is removed last, from the issue and its PR, and one `apm:handback` comment says what happened.

`apm-flow work handback <issue|pr> --check --json` writes nothing and prints `{ ok, agent, refused, missing, state, actions, suggestions }`: the problems, the facts it read, what the engine would do, and the sessions in the issue's worktree that could take the work.

## Quota from Paseo

Paseo reports each provider account's usage windows. On every tick, the engine caches them in `usage.json`. Paseo reports no Muse usage, so the engine reads the Muse session and weekly windows from `muse usage --json` instead. The engine runs that command at most once every 5 minutes.

When the quota guard is enabled (`apm-flow quota set --enabled true`):

- A provider over `quota.pausePercent` is paused until its window resets, and admission falls back to the next provider for that role.
- For each guarded pool with fresh usage, subtract 5 percentage points from session headroom for each pending turn and each start that the provider read does not cover. Only a read strictly after the start covers it, even if the turn ended. Admission and Backlog require more than 5 points left. When counted starts refuse a job, or stop a Backlog issue that the engine could promote, the engine requests a fresh read of the held pool. It requests at most once per minute per pool. A start on another pool requests no read. Other providers can take the work.
- New work can use an available fallback provider.
- The supervisor waits for its existing provider.
- An active run that receives an explicit Antigravity quota rejection waits for its pool and resumes in the original agent (see [session recovery](workflow.md#session-recovery)).
- The engine lifts its own pause when usage drops below the threshold, and never removes a pause you set manually. A failed or empty usage report counts as unknown and lifts nothing.

Run `apm-flow quota` to view usage, thresholds, and pauses. `apm-flow doctor` warns when a guarded provider has no fresh usage data. Explain quota limits to the maintainer in chat, not on GitHub issues.

## Scheduled jobs

Run `apm-flow schedule install report audit` to install the optional notification (`report`) and label-drift (`audit`) jobs. This installs a `launchd` agent on macOS, a `systemd` user timer on Linux, or a `crontab` entry elsewhere. The delivery loop itself needs no schedule.

Paseo does not restart a plugin that stopped, and a stopped plugin means a stopped engine. The `report` job watches for this from outside Paseo. When two runs of the job in a row find the same last tick, more than 10 minutes old, the job reloads the plugin once with `paseo plugin reload apm` and tells you. The quiet window of a hot update does not count: the job waits until the window has ended, and reloads only if the engine still does not tick. With more than one repository, the jobs together reload it once. If the engine still does not tick, restart Paseo from your current login session and run `apm-flow doctor`. Doctor's `host.dns` check tells you when a process cannot resolve `api.github.com`: a Paseo daemon that survived a restart of the login session has no name resolution, and only a new start of Paseo repairs it. Set `schedule.reloadStalledPlugin: false` to do the reload yourself. Install the job again after an upgrade (`apm-flow schedule install report`), so that its `PATH` includes `paseo`.

## Backlog pick

The engine always picks `Ready` issues first. Ready and Backlog use one order: priority, then lowest issue number (issue type and size do not rank); an issue with an open dependency waits until it closes. `apm-flow status` and `apm-flow pool` show the order, and the promotion comment names the rank. When no `Ready` work remains and implementer capacity is free, the engine promotes eligible `Backlog` issues to `Ready`:

- Promotion posts an `apm:promoted` comment and logs a `backlog.promote` event in `events/<day>.jsonl` (shown in `apm-flow status` and in `apm-flow engine panel` output).
- Candidates are ranked by priority, then lowest issue number.
- Each tick promotes at most `dispatch.backlog.maxPerRun` issues (or the free capacity if unset), and only while an unpaused implementer provider stays below `dispatch.backlog.quotaPercent` (and `quota.pausePercent` / `quota.startWorkPercent` when lower, each per provider when set under `quota.providers.<p>`) on both weekly windows and estimated session windows. The session must have more than 5 percentage points left after a deduction of 5 points per pending turn or start that lacks a strictly later provider read. Each issue promoted earlier in the same tick counts as `+1` planned turn.
- The next tick starts promoted issues through the normal admission gates.
- Only issues opened or moved to `Backlog` by a maintainer or the trusted bot are eligible. Paused, held, drained, deferred, blocked-by-dependency, or open-PR issues are skipped.
- An issue with no type or with a type outside `issueTypes` stays out. `apm-flow pool` and `apm-flow status` list each such issue with its number, priority, reason, and remedy. The list appears even when no candidate qualifies and even when budget or capacity stops Backlog work. `apm-flow promote` reports the same reason for that issue.
- A missing type reads `issue type missing`. A type outside the list names that type. A read without type data reads `issue type unavailable`. Set one of the configured types to return the issue to its priority rank.
- Issue forms file into `Triage`. File anything that needs a maintainer decision in `Triage`, not `Backlog`.

Disable automatic promotion with `dispatch.backlog.enabled: false`. You can still promote one issue manually with `apm-flow promote <n>` ([states.md](../workflow/spec/states.md) section 1.1).

## Stats and metrics

### Agent cost and token usage

`apm-flow stats` shows, per role (`supervisor`, `implementer`, `verifier`, `reviewer`, `planner`, plus `other` for unmatched sessions such as your own chats):

- Run count and active time (pauses over 30 minutes excluded).
- Input, output, and cache tokens.
- Estimated cost at API list prices.

Useful flags:

- `--by issue|provider|model|run`: change the grouping.
- `--since 7d|12h|<date>|all`: set the time window (default `30d`; a bare date is UTC midnight).
- `--json`: emit every run as JSON.

`stats` reads existing local transcripts from Claude Code (`~/.claude/projects`) and Codex (`$CODEX_HOME/sessions`, default `~/.codex/sessions`) for the primary checkout and worktrees under `worktreeDir`. It records nothing and costs nothing until you run it. Antigravity (`agy`) keeps no readable transcript, so its runs are not counted.

Gemini models have no built-in prices; add them under `stats.prices` in your profile (a prefix such as `gemini-4-neon` covers `gemini-4-neon-high`). A subscription is not billed per token, so the cost is a comparison rather than a bill. A cost marked `*` includes tokens from a model without a price; add missing prices (such as Codex models) under `stats.prices`. The board shows the same figures in its Stats view ([board.md](board.md)). Background and limits: [docs/reports/agent-stats.md](reports/agent-stats.md).

### Flow metrics

`apm-flow stats --flow [--since <d>] [--json]` reads only the engine's run registry (no GitHub calls). It prints, per PR and in total:

- Implementer turns by kind.
- Minutes from the first handover that no reviewer took to the first verifier start (`p50`, `p90`).
- Handovers that went to reviewers first (`reviewed`).
- Share of the other handovers that no verifier ran on.

While a PR's reviewers are running, the engine holds a conflict's `sync-main` so it joins the `review-fix` turn instead of costing an extra turn and handover. Definitions: [workflow/spec/report.md](../workflow/spec/report.md) ("Flow metrics").

### Permission asking

Plain `apm-flow stats` also prints how permission requests were settled in the `--since` window (`permissions` in `--json`), per role and per day:

- Total requests, rule-approved, rule-denied, asked-user, and `unattended-allow` counts.
- Both asked-user and `unattended-allow` count as **manual**, shown per request and per run (a run is manual if any of its requests was).
- The commands that asked most often.
- A `flow` (also in `--json`): where each request ended. **Whitelist** (rule-approved), **Blacklist** (denied), and **escalated**, split into **autopilot** (an `unattended-allow` covered by a `supervisor allow` allowance), **human** (`permission.answer`: once, always, denied, answered; or an `unattended-allow` the maintainer opened, "in advance"), a **later rule** (a re-decision by the broker) and **no decision** (closed in Paseo, or still open). The board's Stats view draws it as a Sankey chart ([board.md](board.md)).

Each request counts once regardless of how many times the broker re-evaluated it. Because it reads only the current event log, a long window may be truncated; the output names the oldest event read. Counting rules: [workflow/spec/permissions.md](../workflow/spec/permissions.md) ("Measured asking").

### Delivery metrics

Plain `apm-flow stats` prints a **Delivery** section (`delivery` in `--json`). Stats reads run facts from the activity projection if the projection is valid. Otherwise, stats reads the run records directly. Stats reads merge events from the event log. Plain stats leaves the state directory unchanged and makes no GitHub calls.

Delivery reports merged PRs, median cycle time, first-pass verifier rate, and reviewer findings per PR. Cycle time runs from the first implementer start to the merge. Stats compares the `--since` window with the preceding window of equal length and shows daily values and changes between windows. The per-agent table shows PRs, merges, revise rounds, and median cycle time.

The JSON includes `costUsd`, `tokens`, and `unpriced` from transcript runs for the profile's issues and PRs. These fields are `null` for an agent with no transcript runs. See [Delivery metrics](../workflow/spec/report.md#delivery-metrics).

### Quality metrics

`apm-flow stats --quality [--limit <n>]` adds a section read from GitHub (requiring `gh` and taking longer than offline `stats`; the board's Stats view runs plain `stats --json`). It reads PRs merged in the `--since` window up to `--limit` (default `200`). GitHub lists PRs by creation time, so if the read hits the limit, the output warns, `quality.truncated` is `true`, and you should raise `--limit`.

With `--json`, the figures appear in `quality`:

- Merged PRs, reverts, hotfixes, and hotfixes plus reverts per merged PR.
- Escaped bugs.
- Maintainer corrections by kind (maintainer comment, verifier fail, reviewer finding) and the share closed with a named check (with counts per check kind).
- Verifier fail reasons by checklist area (`other` when none fits; sorted by keyword, so read as a trend).

Counting rules:

- A PR counts as a **revert** when its title starts with `Revert` or its body contains `Reverts #<n>` or `This reverts commit`.
- Mark an **escaped bug** by writing `Regression of #<n>` (or `Regressed by #<n>`) naming the regressed merged PR in the issue body or title.
- A **hotfix** is a merged PR that closes such an issue, even if the regressed PR merged before the window. Escaped bugs count only those naming a PR merged in the window. Until issues carry that line, both read `0`.

Autonomy relaxations (fewer reviewers or fewer maintainer approvals) wait on these metrics. Definitions: [workflow/spec/report.md](../workflow/spec/report.md) ("Quality metrics").

<a id="engine-core"></a>
## Engine core

**Activity projection**

The engine writes a v3 manifest at `line/activity.json` and immutable shard files under `line/shards/<key>.<sha>.json` in the repository's state directory. One shard covers each UTC day (`events/<day>.jsonl`, `runs/<day>/*.json` and `runs/archive/<day>.json`), and one `current` shard holds undated runs and legacy event files. Each normal tick writes only the shards whose source files changed, syncs `line/shards/`, replaces the manifest atomically, syncs `line/` and the state directory, and removes unreferenced shards. Daily retention removes shards for days that expire under `state.keepDays`.

The engine also writes `line/hot.json`, a self-contained v3 body with no shards. It keeps the facts of the last day and of the open issues. The Agents tab reads the live line from this file. Thus the Shipped belt and the Shipped count cover the merges of the last day. Issue history, Stats and the CLI read `line/activity.json` and its shards.

Run `apm-flow engine rebuild-line` to rebuild all shards and the manifest from the persisted files and remove unreferenced shards. If the command reports `BUSY`, wait for the other writer to finish. If the command reports a source change, retry the rebuild.

The projection requires a supported local filesystem and Python 3 for OS locking. The engine still prunes source files if the locking helper fails or times out. The history and stats commands continue to read the source files.

The engine runs the delivery loop without an LLM ([design](architecture-v3/README.zh-CN.md), [spec](../workflow/spec/engine.md)).

Codex planners, reviewers, and verifiers can start from a symlinked APM state directory. The engine registers each detached checkout in Paseo using its resolved path.

- **Engine host**: The APM board's server runs one engine per configured repository. Every `engine.intervalSeconds` (default `30s`) it runs `apm-flow engine tick --paseo` of the global install (else the plugin's bundled copy) in the repository's checkout (`statsCheckouts`, or a Paseo workspace of it). A failing repository logs its error and retries on the next interval without delaying other repositories. A run's turn ending, agent closing, or permission request brings the next tick forward. A tick of a repository never starts sooner than `engine.minTickGapSeconds` (default `10`, `0` = no gap) after the previous tick of that repository ended. Several events inside the gap cause one tick at the end of the gap. A gap longer than `engine.intervalSeconds` sets the real interval. Permission requests are not delayed. `engine.json` in the state directory records the last tick time and any failure. A tick that takes longer than `engine.slowTickSeconds` (default `60`) raises a slow-tick alert. A last tick older than three intervals raises a stale alert. When `engine.minTickGapSeconds` is longer than the interval, three gaps count in place of three intervals. `apm-flow status`, `apm-flow engine status` and the board show both alerts. `apm-flow doctor` warns on a slow tick. `engine.json` also holds the time of each step of the last tick. `apm-flow engine status` shows the 3 slowest steps on the `Slowest` line. `engine.json` also holds the number and wall time of the `gh` calls of the last tick, in total, for each step and for each kind of call. `apm-flow engine status` shows the totals on the `gh calls` line. The cleanup of closed issues archives at most `engine.cleanupArchivesPerTick` Paseo workspaces per tick (default `3`), so a backlog of leftovers does not overload the Paseo daemon. The next ticks archive the rest, and a `cleanup.deferred` event records how many wait.
- **Workers are Paseo agents**: The engine starts each admitted job as a Paseo agent labeled `apm.repo`, `apm.issue`, `apm.pr`, `apm.role`, `apm.run`, and `apm.worktree`, named `#<issue>/PR<pr>/<role> <task>` (`#88/plan Fix X`, `#88/PR90/impl Fix X`, `#88/PR90/reviewer2 Fix X`, `PR198/verify Release`). The `PR<pr>` part shows only when the run has a PR. When a PR opens, the engine renames the implementer session at its next turn. Each issue gets one worktree (a new `agent/issue-<n>` branch, existing branch, or checked-out PR) and one Paseo workspace for its implementer turns. The workspace has the same name form (`#88/impl Fix X`, then `#88/PR90/impl Fix X`). That workspace sits in the repository's `<repo>/agents` Paseo project, like the workspaces of the planners, reviewers, and verifiers, which read in a detached checkout under the engine's state directory, removed when the run ends. The supervisor has its own workspace named `APM/Supervisor`, on the repository root, in the project that already has that root. After merge, the engine archives the issue's agents and workspace. Each worker ends its last message with an `apm-report` block (or writes `.apm/outbox/<run>/report.md`) and never posts it directly. Permission requests go through the broker on the next tick ([permissions](headless-permissions.md)).
- **Follow-up reports**: `apm-flow follow-up report <id>` queues one read-only run of the role `follow-up`. The engine starts it on the next tick, with the question, the subject, the hints and the last stored report. The agent answers with one `apm-follow-up` JSON block of format v3: `status`, a headline `summary` of at most 100 characters, `needsYou` (at most 5), `items` (at most 12), `metrics` (at most 5), `missing` (at most 10), `changes` (at most 5) and `action`. `missing` lists what the run could not read. Each item has `what`, `reason`, `provider` and `source` (`sandbox` for a refusal by the sandbox of the provider, `broker` for an APM permission denial, `other`). The engine keeps the list on the report and on the run record (`run.missing`, next to `run.denials`). `apm-flow engine run <id>` and `apm-flow follow-up show <id>` print it. The board shows each part in its own group. A report of format v1 (`summary`, `changes`, `action`) or v2 (v3 without `missing`) is still read, and a record that exists keeps working. The limits are in [engine.md](../workflow/spec/engine.md). The engine stores the answer in the follow-up record (the last 20 are kept) and sends one notification: `follow-up.report` for `on-track` and `unknown`, `follow-up.needs-you` for `needs-attention` and `done`. Nothing goes to GitHub. A follow-up with a schedule gets its report from the tick at the local time of the host. The tick queues it only when a provider has quota. Otherwise it records the skip and the reason, and `follow-up show` prints them. Times that the engine missed give one report. Set `followUps.schedule: false` to stop all scheduled reports. On-demand reports still run. To test a new follow-up before its schedule starts, run `apm-flow follow-up try <id>`, or add `--try` to `apm-flow follow-up add`. A trial queues one normal report run. It follows the quota rules of a scheduled run. When a pause or a quota gate stops every provider, it queues nothing and prints the reason. With `add --try`, the record stays and the exit code is 0. At most one follow-up run is live, also when `dispatch.capacity.follow-up` is higher. A bad answer gets one re-ask, then the engine stores `unknown`. When a report has a new `missing` item, or the run has a new broker denial, the engine opens one decision card for the follow-up (`follow-up-missing:<id>`). The card proposes read-only `allow` entries for the role `follow-up` and shows how often each pattern matched in the last 7 days. Answer `allow`, `edit` (close the card, then run `apm-flow follow-up edit <id>`) or `ignore`. While the card is open, the same items open no second card, and a new item updates it. After `edit` or `allow`, an item that a later report names again opens the card again. After `ignore`, it does not. You can also run `apm-flow follow-up missing <id>` to list the items, `--allow <key>` to add the entries and `--ignore <key>` to stop the questions for an item. `follow-up show` marks each item that an entry now allows with `(allowed)`. An entry does not change the sandbox of a provider: when a sandbox refuses an item that an entry allows, the card says so.
- **A session you started yourself (`external`)**: APM never archives a session it did not create (a handle marked `external: true`). A stop (pause, cancel, Manual, close, a replacement, the merge) only cancels its running turn. While the session is live, its workspace and the issue's worktree stay, and the cleanup lists them as kept. Archive the session yourself in Paseo: the next cleanup then removes the workspace and worktree.
- **Handing a PR back to your own session**: When a PR you wrote yourself gets a turn (a verifier fail, a red CI, a conflict, feedback), the engine asks you what to do on a card. Pick **Use my session** and put your Paseo agent ID in the note, or pick one of the suggested agents (sessions that work in the issue's worktree and that APM did not start). The engine takes the session only if it is not archived, runs a provider the profile uses for implementers (not Codex: its sandbox is set when a session is created), is not in a bypass mode, is not an APM agent or the supervisor, works inside this repository, and is not bound to another issue. If it refuses, the card opens again and says why. A bound session gets the waiting turn and every later turn under the implementer permissions, but only while it works in the issue's linked worktree and can be switched to the role's permission mode (never to a bypass mode); otherwise the issue stalls and you can continue in a new session.
- **A worktree you made by hand**: If a linked worktree already has the issue branch (`agent/issue-<n>`, or `agent-issue-<n>`) checked out, a new implementer session starts in that folder. The engine asks Paseo for no second checkout, and opens the folder as a workspace of the repository's `<repo>/agents` Paseo project. It resets, stashes and removes nothing: uncommitted files and unpushed commits stay, and the first turn text names them (and a `worktree.reused` event records them) so the agent keeps and reviews that work. It does write the role's settings in the folder; a settings or rules file of yours that these replace is first copied to `.apm/tmp/backup/<run>/` in the folder. The engine removes that backup when the run is over and every backed-up file is byte-equal to the file in the folder. Otherwise it keeps the backup for `state.keepDays` (default 30), then removes it. If the folder holds the dashed branch name `agent-issue-<n>`, the agent is told to push to `agent/issue-<n>`. If the primary checkout has the branch, no agent starts: the issue stalls and says to switch the primary checkout to another branch, then answer Retry. With neither, the worktree is made as before. `apm-flow work close` can still discard uncommitted files in a worktree it removes.
- **Relaying an instruction to an implementer**: `apm-flow say <issue|pr> <text> [--by <label>]` writes an instruction into the bound implementer's inbox (mapping a PR to its issue via `agent/issue-<n>`). The engine sends it as the next turn marked "relayed by …" and lifts any stall. Only the supervisor session or a maintainer at a human terminal (`gh` login in `maintainers`) may run `say`; `--by` is only a label. It requires a bound implementer and creates none. It posts `<!-- apm:relay -->` on GitHub as a record only (not a signal). Do not confuse this with `apm-flow supervisor say`, which updates the supervisor's status line.
- **Starting work by hand**: `apm-flow start <role> <n>` queues a job for the engine to admit on its next tick; it starts no process itself. From a supervisor session, the job is recorded as `start:agent:<id>`: `--force` and `--model` are refused, and it never lifts a stall (only a maintainer's own comment, answer, or start does). `<n>` is the issue for an implementer or planner, and the PR for a verifier; an implementer with `--pr <n>` starts a revise turn. `apm-flow engine status` shows the queue.
- **Run registry**: Every run starts as a file in `runs/<day>/<run>.json` in the state directory, and `runs/active.json` lists live and unrouted runs. Once a day, before pruning, the engine packs older ended runs into one archive file per UTC admission day at `runs/archive/<YYYY-MM-DD>.json`. A run moves only when it is terminal, routed, not referenced by an implementer binding, and both admitted and last updated before yesterday at 00:00 UTC (the 2-UTC-day recent window). Packing writes the archive atomically before it deletes day files, so a retry after a crash loses no run. When both a day file and an archive copy exist, readers return each run once, the newer `times.updated` wins, and the day file wins a tie. Daily retention removes whole archive files strictly before the first kept day of `state.keepDays` (default `30`), after restoring any live, unrouted, or bound run. Older binaries do not read `runs/archive/` and cannot see packed runs. `engine runs --all`, `decide list --all`, and `permissions replay` print their covered date range (`--json` keeps array shapes unless `--range` is passed for `{ range, runs }` / `{ range, decisions }`). Run states are `queued`, `starting`, `running`, `waiting`, `ended`, `reported`, `published`, `recorded`, and end states `failed`, `lost`, `no_report`, `cancelled`. Every state change is logged to `events/<day>.jsonl`. The registry belongs to the repository; a supervisor claim does not move it.
- **One admission gate**: `apm-flow admit --role <role> --issue <n> [--pr <n>] [--provider <p>] [--json]` prints what a start would receive (provider, model, thinking, permission policy) and every gate that refuses it (pause, live run of the same role, capacity, open dependencies, deferrals, holds, provider list). Exit code `0` means admitted; `3` means refused.
- **Signals and decisions**: `apm-flow engine tick` refreshes the GitHub snapshot with one GraphQL query, reconciles runs, collects reports (last message, then `<worktree>/.apm/outbox/<run>/report.md`, re-asking at most twice; a last message that is only a JSON object counts as the report, and a planner with no valid block is re-asked for the whole report, the plan and then the block, and its prompt names the outbox file for a provider that sends only the bare JSON (Codex); the engine removes that outbox folder when the run is cancelled, failed, lost or has no report, unless a quota recovery can still revive the run), publishes reports with the bot identity (once per run, plus verdict label for verifiers), applies routing, queues verifiers for `PendingReview` PRs without a verdict for their head, and queues signals in `signals/`. Each signal has a unique key and is acked with `apm-flow engine ack <key>`; unacked signals expire once settled or after 24 hours. A maintainer's `revise`, `design-ok`, or reply on a `Blocked` issue starts the matching run once; an approval starts no agent because the engine merges the approved head itself ([merge.md](../workflow/spec/merge.md)). A lost implementer turn moves to a replacement session on the same model automatically; one without a report stalls the issue until the maintainer replies ([workflow](workflow.md)). A planner, verifier or reviewer run that is lost because its agent is gone at quota resume gets one fresh run. Other lost or no-report runs open a decision request at once. Retries for closed issues or PRs are dropped. Capacity counts live runs only (standby implementers take no slot). One exception exists: a bound implementer session that runs in the backend with no live engine run counts as one busy implementer slot for other work. When you answer `retry` on a stall, the next turn for that session claims it at once, even when all implementer slots are busy. If no turn is queued for such a session after 10 minutes, the engine cancels its running turn. It never archives the session. An orphan `Working` issue is recorded as lost and opened as a decision, never auto-restarted. A verifier that worked for `verifier.timeoutMinutes` (default `20`) is archived and marked lost. The time that the verifier waits for a permission answer does not count. `apm-flow decide list` shows open decisions (including rejection notes), and `apm-flow decide <id> <option> [--note <text>]` answers one as the GitHub login `gh` is signed in as (`--by` is ignored; an agent session never answers a maintainer-only decision). Maintainer-only decisions, maintainer-only options, and `hold --on` when `retry` is maintainer-only are checked against `maintainers`; unauthorized answers are rejected without side effects and reopen the decision with rejection history preserved (stranded `rejected-unauthorized` stalls also recover on the next tick). A worker's `needs-user` report or GitHub's refusal to merge a PR outside APM opens an `ask` card. The worker can give each option short pros and cons, and the reason for its recommendation. The engine stores them on the card. The supervisor may explain and run `apm-flow decide recommend <id> <option> --why <text>`, but only a maintainer answers it; the answer posts on the issue, wakes the worker once, and lifts engine-set `Blocked` (hand-set `Blocked` stays). When the verifier fails one PR on more heads in a row than `verifier.failsTolerated` allows (default `2`), the engine sends no revise turn and opens an `ask` card on the PR with Rework, Approve anyway and Hold. The supervisor may answer Rework and Hold, and may only recommend Approve anyway. Approve anyway records the override and counts as your approval of that head.
- **Quiet window for a hot update**: `apm-flow engine quiesce [--for <dur>] [--reason <text>] [--wait [--timeout <dur>]]` stops the ticks of every repository on this machine from running steps. The default window is 15 minutes. `--wait` returns when the running ticks have ended. `engine quiesce --off` ends the window. Running agents continue, and the engine still answers permission requests. While a marker is active, `apm-flow doctor` keeps `skills.<provider>` drift at error level with a `"hot update in progress"` note and a wait-and-rerun fix. The `apm-work-issue` preflight waits about 60 seconds and retries up to 3 times before asking the maintainer. `node scripts/hot-update.mjs` runs these commands for you. Before the quiet window, it checks the config of each registered repository with the new CLI. It skips a missing checkout. When one config is invalid, it stops before it changes anything. When the plugin stops, it also waits up to 10 minutes for a running tick. Only a maintainer can run this command.
- **Inspecting the engine**: `apm-flow engine status`, `engine runs`, and `engine signals` show engine health, version or skills drift (each with its fix: usually `apm-flow skills update`; an older state shows a `State` line that names `apm-flow migrate`; older skills or an older engine of the same major version are warnings, and runs go on), remaining GitHub GraphQL budget and identity, runs, and the queue (with each queued job's blocking `reasons` or `waiting for a tick`; a bound implementer's waiting turn that admission refused is listed there too, and the merge queue entry of its PR ends with `not sent: <reasons>`; also under `queued` in `--json` and `apm-flow status`). Use `engine runs --state lost,failed` to filter states, `engine asks [--json]` for unanswered permission requests, and `decide show <id> [--json]` for one decision. `engine line --at <ISO>` prints the production line at that time (crates, station words, shipped count). `engine line --events [--since <ISO>] [--issue <n>] [--since-merge <pr>]` prints the line events of a range, oldest first. The events are runs, handovers, verdicts, merges, holds, and quota waits. Both commands read the run records and the event log. They change nothing in the state directory. They answer `truncated: true` when the time is before the first day that `state.keepDays` keeps. The supervisor works from these commands, `supervisor watch`, `engine panel --json`, and `status --json`; inline scripts (`node -e`, `python3 -c`, `bash -c`), heredoc writes, and `echo $?` are denied for it as for other roles. With `identity: app`, engine reads use the GitHub App installation token so your personal GraphQL quota stays reserved for personal actions. On a GitHub rate-limit error, the engine backs off exponentially (`rate limited until <reset>`) and defers new starts. `apm-flow doctor` warns when GraphQL budget is low.
- **Faster status**: While the snapshot is under 2 minutes old, `apm-flow status` reads it instead of scanning GitHub item by item. It lists runs from the run registry only (live runs and runs needing attention: lost, no report, failed, waiting), runtime pauses and holds, open decisions (`needsUser` counts maintainer-only ones; an issue waiting on an open decision appears on `Decisions`, not under To act, Blocked, or Unanswered), and the merge queue from `merge-queue.json` (also `mergeQueue` in `apm-flow engine panel --json`). The merge queue lists only PRs that can merge now (approved, green, non-conflicting) in FIFO order (`1, 2, ...`), including `Manual` PRs, plus the 2 most recent merges. The queue moves one PR at a time: while the head syncs, backs off or merges, no later PR syncs or merges. Queue entries log `merge.queue.added` and `merge.queue.removed` events.
