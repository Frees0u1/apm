# Notifications

The kit sends every push notification through one function, `emitNotify` (`workflow/lib/notify.mjs`). No other module calls the internal sender. The board records its own notices with `notify emit` ([section 2.3](#23-emit-command)) and delivers the push itself. Each notification belongs to one event in the catalog (`shared/notify-events.mjs`, `NOTIFY_EVENTS`).

## 1. Catalog

| id | sender | category | severity | needsYou |
|---|---|---|---|---|
| `report.needs-you` | report, when the maintainer must act | report | high | true |
| `report.status` | report, in all other cases | report | info | false |
| `follow-up.report` | engine, when a follow-up run stored a report with status `on-track` or `unknown` ([engine.md](engine.md), Follow-ups) | follow-up | info | false |
| `follow-up.needs-you` | engine, when a follow-up run stored a report with status `needs-attention` or `done` | follow-up | high | true |
| `engine.stalled` | report, when the stall line is the only line, and for each plugin reload (Stopped engine) | engine | high | true |
| `engine.host-overloaded` | engine, when it extends a host load pause that has held for 30 minutes, one time in 24 hours for each pause ([engine.md](engine.md), Host load guard) | engine | high | true |
| `permission.waiting` | permission wait reaches `permissions.askTimeout` | permission | normal | true |
| `permission.still-waiting` | permission wait reaches `permissions.askTimeoutFatal` | permission | high | true |
| `supervisor.escalate` | autopilot supervisor escalates a stuck item | supervisor | high | true |
| `supervisor.reauth-needed` | autopilot rights are lost | supervisor | high | true |
| `pr.ready` | board, when a PR becomes ready for approval | board | high | true |
| `pr.merged` | board, when a PR is merged | board | info | false |
| `issue.blocked` | board, when an issue becomes blocked | board | high | true |

Every event has the default channel `push`. The `notifications` key of the config changes the channel ([section 3](#3-channels-and-rules)).

## 2. Emit rule

`emitNotify(config, eventId, vars, opts)` sends one notification.

- An unknown `eventId` throws. The cause is a programming error.
- The template of the event builds the title and the message from `vars` ([section 2.1](#21-templates)).
- The channel comes from the rules in section 3.
- A `push` with an empty `notify` command does nothing.
- A failing `notify` command does not stop the caller.
- `opts` is `dir`, `key`, `windowMs`, `now`, `run`, `repo` and `ref`. `repo` is `owner/name` or null. `ref` is `{ kind, number }` with `kind` `issue` or `pr`, or null.
- With `dir`, a notification whose key went out inside the merge window is skipped. The key is the title and message, unless the caller gives `key`. The merge window is `opts.windowMs`, else `notifications.events.<id>.mergeWindow`, else `notifications.mergeWindow`, else `NOTIFY_WINDOW_MS` (30 minutes). The report passes `windowMs: 0`, because it has its own 10-minute throttle.
- Without `dir`, every call pushes. No mode, rate limit or log applies. The autopilot rules are in [supervisor.md](supervisor.md).

A test keeps the table in section 1 equal to `NOTIFY_EVENTS`.

### 2.1 Templates

Each event in `NOTIFY_EVENTS` has a `template` function. The function takes the `vars` of the call, plus `repo` and `ref` from `opts`. It returns `{ title, message }`, where each part is a `kit.notify.*` catalog message (`{ key, vars }`) or a plain string. `renderNotify(eventId, vars, tag)` renders both parts in `report.language`, with English as the default. An unknown language tag gives English. The key, the log and the `notify` command all use the rendered text. The `notify` command still gets only `{title}` and `{message}`.

`renderNotify` adds the brand to each title, after it renders the title. The title is `APM <emoji> <text>`. `<text>` is the catalog title. The `APM` prefix and the emoji are the same in every language. A push, a board push and an inbox entry all use this title, because they all take it from `renderNotify`. The title of `report.needs-you` and `report.status` already starts with `APM `. The renderer removes that built-in prefix, so `APM` shows once. The renderer decides by the catalog key of the title and not by the text. A repository name that starts with `APM` stays unchanged.

| event | emoji |
|---|---|
| `report.needs-you`, `follow-up.needs-you` | 🔔 |
| `report.status` | 📊 |
| `follow-up.report` | 📋 |
| `engine.stalled` (both titles) | ⏳ |
| `engine.host-overloaded` | 🔥 |
| `permission.waiting` | 🔑 |
| `permission.still-waiting` | ⏰ |
| `supervisor.escalate` | 🚨 |
| `supervisor.reauth-needed` | 🔐 |
| `pr.ready` | ✅ |
| `pr.merged` | 🎉 |
| `issue.blocked` | ⛔ |

The default merge key is the title and message, so the new title changes the default key. A key that was saved before the update can let one repeat go out during its remaining merge window. An explicit `key` does not change. The log keeps the title as stored. An older entry keeps its title without the brand, and no migration runs.

- Agent-written summaries and engine summaries stay unchanged as plain strings.
- PR titles, issue titles and `needed` lines stay unchanged.
- Glossary terms (`PR`, `AI`, `Agent`, `Rebase`) stay English in every `kit.notify.*` value.
- The log keeps the text rendered at send time. A later language change does not translate old entries.

| event | `vars` |
|---|---|
| `report.needs-you`, `report.status` | `summary` |
| `follow-up.report`, `follow-up.needs-you` | `summary` (the agent's), `title` (the follow-up's, optional) |
| `engine.stalled` | `summary`, `needs` |
| `engine.host-overloaded` | `repo`, `minutes`, `reason` |
| `permission.waiting`, `permission.still-waiting` | `run`, `role`, `waitMin`, `subject` |
| `supervisor.escalate` | `what`, `why`, `msg` |
| `supervisor.reauth-needed` | none |
| `pr.ready`, `pr.merged` | `subject` (the PR title) |
| `issue.blocked` | `subject` (the issue title), `needed` (the first line of what the issue needs, optional) |

The title of a follow-up event is "Follow-up report" or "Follow-up needs you". The message is the follow-up title, a colon and the summary. The notification stays on the local machine. It never goes to GitHub.

The catalog title of `engine.stalled` is "APM needs you" when `needs` is true, and "APM status" in all other cases. Both titles show the stall emoji.

### Stopped engine

Paseo does not restart a plugin that stopped. The `report` job (`reloadStalledPlugin` in `workflow/lib/notify.mjs`) reloads it from outside Paseo. This step runs first in `report()`, before the GitHub scan, so a host that cannot reach GitHub still gets the reload.

- **When.** `engine.json` has a `lastTick`, that tick is more than 10 minutes old (`RELOAD_AFTER_MS`), the engine is stale (`engineStale`), no quiesce marker is active and `schedule.reloadStalledPlugin` is not `false`. A hard pause does not count: its ticks still write `engine.json`.
- **Two looks.** The first run that sees the stale tick only records it (`seen` in `plugin-reload.json` in the repository's state directory). The next run reloads when the tick is still the same. A computer that woke from sleep has an old tick for a moment, and one run must not reload a plugin that works. The second look counts only 2 minutes or more after the first (`seenAt`, `SECOND_LOOK_MS`).
- **Hot update.** A hot update stops the ticks on purpose (the quiesce marker) and reloads the plugin itself. A run in the quiet window does nothing and drops the recorded look, so both looks come after the window, and the engine that the hot update started has the time between them to tick. An engine that ticks again is never reloaded; one that still does not tick after the window is stopped, and the job reloads it. With the default `schedule.intervalMinutes` the reload comes 20 to 30 minutes after the last tick.
- **What.** The job runs `paseo plugin reload apm` (60 second limit) and sends `engine.stalled` with the line `The engine has not ticked since <lastTick>: reloaded the APM plugin …`. This notification is separate from the summary, so the summary cannot cut it. When the command fails, the line gives the first line of the command's error output and the command to run by hand.
- **Once for a stopped period.** `plugin-reload.json` records the tick as `reloadFor`, after a reload that worked and after one that failed. The job does not reload again for the same tick: a plugin that stays stopped needs the maintainer. A new tick starts a new period.
- **Once for the computer.** One plugin serves every repository. A second `plugin-reload.json`, beside the repositories' state directories, holds the time of the last reload (`at`). No job reloads inside 10 minutes of that time; a job that is held back this way looks again on its next run.
- **Dry run.** `apm-flow report --dry-run` prints `would reload the APM plugin` on the second look and runs and records nothing.
- **PATH.** `apm-flow schedule install` adds the directory of `paseo` to the job's `PATH`.

The catalog titles of the board events are "Ready for approval", "Merged" and "Blocked". The message is the ref text and `subject`. For `issue.blocked`, the message is the ref text and `needed` when `needed` is set.

When `ref` is set, the text shows `#<n>` for an issue or `PR #<n>` for a PR. The permission events show the run id when `ref` is null. The `supervisor.escalate` event shows `msg` when `ref` is null.

### 2.2 Log command

`apm-flow notify log [--json]` prints the log, newest first. Each line shows the time, channel, event, repository, issue or PR, and text. With `--json`, the command prints an array of the log entries. An entry from before `repo` and `ref` existed shows both as null.

### 2.3 Emit command

`apm-flow notify emit <event> [--vars <json>] [--ref issue:<n>|pr:<n>] [--key <k>] [--json]` records one notification. It is for a sender that delivers the push itself: the board. The maintainer and the board run it. No agent runs it.

- `<event>` is an id of the catalog. An unknown id is an error.
- `--vars` is a JSON object for the template. `--ref` sets the `ref` of the log entry and the template.
- `--key` is the merge key. The default is the title and message.
- The command uses `routeNotify` (`workflow/lib/notify.mjs`). `routeNotify` is the record step of `emitNotify`: it picks the channel with the rules in section 3, claims the key and writes the log. `emitNotify` runs the same step, and then the `notify` command.
- The command never runs the `notify` command. It records a `push` also when the `notify` command is empty, because the caller delivers the push.
- The command prints the channel: `off`, `inbox` or `push`. It prints `collapsed` when the merge window skipped the key. With `--json`, it prints `{ channel, title, message }`, and `channel` is null for a skipped key.
- `off` and a skipped key write no log entry.

The board finds its notices with a live GitHub read of the repository. The board starts no read of a repository sooner than 10 seconds after its previous read started. Webhook bursts inside that time, or during a read, share one read that starts when the time ends. The read does not fetch the bodies of the items of an epic. The board runs the command in the checkout of the repository for each notice. It sends the Paseo notice only for the channel `push`. The notice opens the screen `apm` with the parameters `repo` and `notifications`. `notifications` is a value that is new for each notice. If the command fails, the board logs the error and sends the notice, because a notice is best effort.

## 3. Channels and rules

| channel | effect |
|---|---|
| `push` | Records the notification in the log and runs the `notify` command. |
| `inbox` | Records the notification in the log. The `notify` command does not run. |
| `off` | Sends nothing and records nothing. |

`resolveChannel` and `emitNotify` pick the channel in this order:

1. The channel of the event: `notifications.events.<id>.channel`. The default is `push`. An id has a dot, so a key command writes it in brackets: `notifications.events["pr.ready"].channel` ([config.md](config.md), Key form).
2. The mode override: `notifications.events.<id>.modes.<mode>.channel` for the live supervisor mode ([supervisor.md](supervisor.md)). It wins over step 1.
3. Quiet hours: inside `notifications.quietHours` (`from` and `to` as `HH:MM` in the local time of `report.timeZone`, or of the host when no zone is set), a `push` becomes `inbox`. The window includes the `from` minute and excludes the `to` minute. A window with `from` later than `to` crosses midnight. A window with `from` equal to `to` is empty. When a clock change repeats a minute, both copies of the minute use the same rule.
4. The rate limit: when `notifications.rateLimit` (`max` and `per`) is set and the log holds `max` pushes inside `per`, a `push` becomes `inbox`. The check runs under the state lock.

Quiet hours and the rate limit never drop a notification. The notification goes to the inbox. An inbox entry does not block a later push of the same key: the push goes out when quiet hours end or the rate limit allows it, and then the key collapses as usual. This holds for a sender that tries the same key again. The board does not: it notices each change once. A board notice that quiet hours or the rate limit turned into `inbox` stays an inbox entry, and the board sends no push for it later. The pushes of the board count toward `notifications.rateLimit` in the same way as the pushes of the kit.

The state document `notify` keeps each key with its own expiry (`until`) and the channel it took. A call with a short merge window never removes the keys of another call.

The log is the `log` list of the state document `notify`. Each entry has `at`, `event`, `channel`, `title`, `message`, `repo` and `ref`. `repo` is the repository the entry is about, or null. `ref` is the issue or PR the entry is about as `{ kind, number }`, or null. The report entries have a null `ref`, because one summary covers many items. The log keeps the newest 200 entries. A notification that the merge window skips is not recorded.

With no `notifications` key, every event has the channel `push` and a merge window of 30 minutes.
