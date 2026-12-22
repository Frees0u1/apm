# Notifications

The kit sends every push notification through one function, `emitNotify` (`workflow/lib/notify.mjs`). No other module calls the internal sender. Each notification belongs to one event in the catalog (`workflow/lib/notify-events.mjs`, `NOTIFY_EVENTS`).

## 1. Catalog

| id | sender | category | severity | needsYou |
|---|---|---|---|---|
| `report.needs-you` | report, when the maintainer must act | report | high | true |
| `report.status` | report, in all other cases | report | info | false |
| `engine.stalled` | report, when the stall line is the only line | engine | high | true |
| `permission.waiting` | permission wait reaches `permissions.askTimeout` | permission | normal | true |
| `permission.still-waiting` | permission wait reaches `permissions.askTimeoutFatal` | permission | high | true |
| `supervisor.escalate` | autopilot supervisor escalates a stuck item | supervisor | high | true |
| `supervisor.reauth-needed` | autopilot rights are lost | supervisor | high | true |

Every event uses the channel `push`. The channel `push` runs the `notify` command of the config ([config.md](config.md)).

## 2. Emit rule

`emitNotify(config, eventId, { title, message }, opts)` sends one notification.

- An unknown `eventId` throws. The cause is a programming error.
- With an empty `notify` command, nothing happens.
- A failing `notify` command does not stop the caller.
- `opts` (`dir`, `key`, `windowMs`, `now`, `run`) goes to the channel unchanged.
- With `dir`, a push whose key went out inside `NOTIFY_WINDOW_MS` (30 minutes) is skipped. The key is the title and message, unless the caller gives `key`. Without `dir`, every call pushes. The autopilot rules are in [supervisor.md](supervisor.md).

A test keeps the table in section 1 equal to `NOTIFY_EVENTS`.
