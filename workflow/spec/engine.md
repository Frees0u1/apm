# Engine: run registry, admission, signals, decisions, snapshot

Status: architecture v2, wave W1 (engine core). Design: [docs/architecture-v2/03](../../docs/architecture-v2/03-lifecycle-architecture.md) sections 3.2, 3.3 and 3.5. Code: [`workflow/lib/engine/`](../lib/engine/).

The engine is deterministic code with no LLM context. It owns the loop that today lives in the overseer's head: read state once per tick, decide by rule, start runs, collect their results and ask for a judgment only when a rule says so. The core has no Paseo import; backends are adapters behind one interface.

In this wave the core runs behind the existing commands. `apm-flow spawn` records its runs in the registry, `report parse --record` moves them on, `status` reads the snapshot and lists runs and decisions, and `apm-flow engine tick` runs one pass from the shell. Nothing is started by the engine yet: the Paseo launcher (W2) plugs in as the `launcher`. Until then, work the engine admits becomes a `ready` signal for the overseer.

## Files

All in the repository's state directory (`apm-flow state`). They belong to the repository, not to an overseer: `overseer claim` never moves them.

| File | Content |
|---|---|
| `runs/<run>.json` | one record per run, written atomically under a per-run mutex |
| `events.jsonl` | append-only log: run transitions (`kind: run`), field updates (`run.update`), signals, acks, decisions and answers. Past 8 MiB it becomes `events.1.jsonl` (one previous generation kept) and a new log starts |
| `signals/<key>.json` | the durable signal queue |
| `decisions/<id>.json` | decision requests and their answers |
| `queue.json` | jobs routing made that could not start yet (capacity, quota, a hold), or that were admitted without a launcher and wait for a run; retried every tick |
| `engine.lease` | the single-engine lease: `host`, `pid`, `at` of the tick in progress |
| `snapshot.json` | the last GitHub snapshot |
| `engine.json` | health: `host`, `pid`, `lastTick`, `durationMs`, `error`, `runs` (count per state), `snapshotAt`, `intervalSeconds` |
| `agents.md` | still written: a rendered view of the registry (below) |

## Run record

```json
{
  "v": 2, "run": "a0a289520cd1", "repo": "acme/widgets",
  "ref": { "issue": 100, "pr": 137 }, "role": "verifier", "phase": "verify", "attempt": 2,
  "state": "running",
  "startedBy": { "kind": "engine", "cause": "<run or decision id>" },
  "backend": { "kind": "paseo", "agentId": "…" },
  "provider": "codebuddy", "model": "deepseek-v4-pro", "thinking": "high",
  "permission": { "policy": "review", "mode": "accept-edits" },
  "times": { "admitted": "…", "starting": "…", "started": "…", "ended": null, "reported": null, "published": null, "recorded": null, "updated": "…" },
  "note": null, "result": null, "delivery": null, "routed": null
}
```

`role` is one of `implementer`, `lander`, `verifier`, `planner`, `reviewer`, `setup`, `deployer`. `phase` defaults from the role (`implement`, `land`, `verify`, `plan`, `review`, `setup`, `deploy`); an implementer's revise run has phase `revise`. `result` is the run's report (the `apm-report` envelope, [report.md](report.md)); `delivery` says where it came from (`last-turn`, `comment`) and how often the agent was re-asked.

## States

| State | Meaning | Next |
|---|---|---|
| `queued` | admitted (`admit()` passed), waiting for the launcher; the design's `admitted` | `starting`, `failed`, `cancelled` |
| `starting` | the launcher called the backend | `running`, `waiting`, `ended`, `failed`, `lost`, `cancelled` |
| `running` | the backend confirmed the run | `waiting`, `ended`, `lost`, `cancelled` |
| `waiting` | running, but a permission request or a question is pending | `running`, `ended`, `lost`, `cancelled` |
| `ended` | the turn completed or the process exited; the report is being collected | `reported`, `no_report`, `running` (re-asked), `cancelled` |
| `reported` | a valid report was found | `published`, `recorded`, `cancelled` |
| `published` | the report is on GitHub with its labels (W3's publisher) | `recorded` |
| `recorded` | routing was applied | terminal |
| `failed` | the start failed | terminal |
| `lost` | the backend has no agent for the run and no end was seen | terminal |
| `no_report` | ended, and no report after every source and re-ask | terminal |
| `cancelled` | stopped on purpose | terminal |

Rules:

- A run with no backend handle (an agent id, a pid, or a `host`/`memory` backend) cannot be `running` or `waiting`.
- Several runs of one role on one issue coexist. Routing looks at the newest by `attempt`.
- `lost`, `no_report` and `failed` are never silent: a tick retries them within the retry budget (default 1 retry) or opens a decision request, and queues a `run` signal. Until a tick has routed them, `status` lists them under "Runs needing attention".
- A run whose worker posts its own report (legacy delivery: the process backend) stays `ended` until `report parse --record` records it; the engine never records it from the log alone. Past a 10-minute grace it is listed under "Runs needing attention" and a tick queues a `run:<id>:unrecorded` signal.
- `report parse --record` of an invalid or missing report moves the run too: the first miss (`invalid -> resend`) leaves it `ended` and counts the miss (`delivery.misses`, `delivery.miss`); the second (`stuck -> maintainer`) makes it `no_report`.
- Every state change appends one event to `events.jsonl`.

## Ledger view

`agents.md` keeps its line format ([states.md](states.md), the board reads it). For each `(ref, role)` the newest registry run is rendered with `recordLine`:

- `queued`, `starting`, `running`, `waiting` and `ended` show `running -> report`, with `run:<id>` and the process `pid` when there is one. The pid stays while the run is `ended`, so `status` still lists a worker whose process is gone under "Ended without a recorded report".
- A run whose report was missed shows the miss: `invalid -> resend` (`ended`) or `stuck -> maintainer` (`no_report`), with `run:<id>`.
- `lost` shows `lost -> retry`, `no_report` shows `stuck -> maintainer`, `failed` shows `failed -> retry`, `cancelled` shows `cancelled -> none`.
- A run with a report shows the report's `status -> next`.
- A line written by the older paths (`report start`, `report parse --record`) that is newer than the run is left alone. So is any line, of the same run or not, written after the run last changed: the view never reverts an outcome another path recorded.

## Admission

`admit(job)` (`engine/admit.mjs`) is the one gate for every start path: the engine's fill step, `apm-flow admit` and `apm-flow spawn --dry-run`. A job is `{ role, issue?, pr?, phase?, provider?, model?, effort?, force?, continuation? }`. It returns `{ ok, provider, model, thinking, permission, reasons[], notes[], paseo, job }`; `reasons` lists every gate that refused, not only the first.

Gates, in order:

1. **Fleet hold** (merge lock with `fleet`): nothing starts.
2. **Merge lock**: a lander for another PR waits.
3. **Pause**: `PAUSED_DISPATCH` stops everything; a provider pause stops that provider. (The quota guard's `PAUSED` is read through the provider status.)
4. **Duplicate**: a live run (registry, or a `running` line in `agents.md` from an older path) of the same role on the same target.
5. **Capacity per role**: live runs of the role, counting registry runs and legacy `running` lines; for implementers also the `Working` count from the snapshot. Caps: implementer `dispatch.maxImplementers`; planner 2, verifier 3, reviewer 4, lander 1, setup 1, deployer 1 (settable once config v2 lands).
6. **Dependencies** (implementer, planner): issues named by `dependsPattern` in the body that are still open.
7. **Deferrals and handled**: `deferred.txt`; for a new implementation, `handled.txt`.
8. **Holds**: a hold whose key names the job's issue or PR.
9. **Provider policy**: a named `provider` must be in the role's providers (`dispatch.roles`, else `dispatch.providers`, else `dispatch.provider`), unless `force`. A named provider is never swapped.
10. **Quota and cooldowns**: the first available provider in the role's list wins (a `fallback to …` note says why the earlier ones were skipped); a lander ignores the soft quota threshold; `force` ignores both. Admission reads cached quota only, it never starts a probe.

Model and thinking come from the issue's labels for implementers and landers, and from `providers.<name>.roles` for the other roles; `--model` and `--effort` override. `paseo` holds the same in Paseo terms (provider `agy` is `antigravity`, `codebuddy` is `codebuddy-code`; Claude aliases resolve to full ids; agy's effort suffix becomes the thinking level; CodeBuddy thinking is `enabled` or `high`). `permission` is `{ policy, mode }`: the role's policy name (`implement`, `land`, `review`, `read`, `deploy`) and, until the per-provider compiler lands (W4), `dispatch.permissionMode`.

## Signal queue

`signals/` holds one file per key: `{ key, kind, text, ref, at, queued, ack }`. Kinds: `github`, `run`, `decision`, `ready`, `quota`, `engine`.

- Keys: GitHub signals use the `ack` form (`<n>:<signal>`, `<n>:comment@<time>`); engine signals use `run:<id>:<status|state>`, `run:<id>:unrecorded`, `decision:<id>` and `ready:<role>:pr-<n>` (a job on a PR) or `ready:<role>:issue-<n>`. Key files percent-encode capitals and dots, so keys that differ only in case never share a file on a case-insensitive file system.
- **Dedupe.** Enqueueing a key that is already queued, acked or not, changes nothing, unless the new signal names an `at` newer than the queued one: the same situation came back, and the signal reopens.
- **Ack.** `apm-flow engine ack <key>...` acks a signal. Acking twice keeps the first ack.
- **Prune.** A tick drops acked `github` and `ready` signals whose situation is gone, so the same situation later wakes again.
- **Ready signals.** A `ready` signal is queued only when `admit()` passed, so a free slot exists. Work refused for capacity never wakes anyone (#138).

## Decision requests

`decisions/<id>.json`: `{ id: "d-<n>", key, question, options: [{ id, label }], ref, run, status: open|answered|applied, answer }`.

- **One per situation.** While a request with the same `key` is open, no second one is made.
- **Answer.** `apm-flow decide <id> <option> [--note <text>]` answers it; option ids match case-insensitively. The answer records `by`: the overseer's Paseo agent id, else the local user.
- **Apply.** The next tick applies the answer once and marks the request `applied`. For a run's request: `A` retries it as the next attempt, `B` queues a `decision` signal for the maintainer, `C` drops it.
- **Brief.** `describeDecision()` is the text sent to the overseer: `Decision d-17: <question> Options: A …, B …. Answer with apm-flow decide d-17 <A|B> [--note ...].`

## Tick

`tick(engine)` runs these steps under the single-engine lease (`engine.lease`): a second tick while one runs returns `skipped: "lease"` and does nothing (`engine tick` prints who holds it). A lease is taken over when its holder's process is gone (same host) or it is older than 10 minutes. Each step catches its own error; `engine.json` names the step that failed, and the other steps still run.

1. **Snapshot.** Refresh `snapshot.json` (below), or use the cached one.
2. **Reconcile.** For each backend, list its agents by the `apm.repo` label and compare them with the live runs (`starting`, `running`, `waiting`):
   - no agent: the run is `lost` (a run still `starting` gets a 2-minute grace);
   - a pending permission: `waiting`;
   - running: `running`;
   - idle, closed, archived or error: `ended`.

   Hook events are hints only (spike S1): they are lost while the plugin reloads, so the listing on every tick decides.
3. **Collect.** For an `ended` run, read its last turn and take the last `apm-report` block of the run's role. A block whose `run`, `issue` or `pr` names another run, issue or PR does not count.
   - A valid block makes the run `reported`.
   - Without one, the agent is re-asked (up to 2 times; the run goes back to `running`). After that the run is `no_report`, with the sources checked.
   - A backend with legacy delivery (the process backend: the worker posts its own report) is not moved here: the run stays `ended` (marked `delivery.legacy`, the log's report kept as `delivery.logReport`, a hint only) until `report parse --record` confirms the comment.
4. **Publish.** With a publisher (W3), `reported` runs become `published`.
5. **Route.** The routing table ([report.md](report.md)) applies to each reported run once (`routed`), and each result is queued as a `run` signal.
   - `verify` queues a verifier job for the PR.
   - `implementer` queues a revise job.
   - `retry` queues the next attempt within the budget, else opens a decision.
   - `lost`, `no_report` and `failed` runs are retried within the budget, else they open a decision.
   - A published run becomes `recorded`. A legacy run becomes `recorded` through `report parse --record`; past the grace without it, a `run:<id>:unrecorded` signal is queued.
6. **Fill.** First the queued jobs, then ready work from the snapshot (`PendingPick`, no agent PR, in pick order, not taken by an implementer run admitted since the issue last changed), each through `admit()`.
   - With a launcher, an admitted job becomes a run: `queued`, then `starting`, then `create()` on the backend, then `running`, or `failed` with the error.
   - Without a launcher, an admitted job becomes a `ready` signal. A queued job stays queued (and keeps its slot) until a run for it exists, so an ignored signal loses no work.
   - A job refused because the same run is live leaves the queue; any other refusal keeps it queued with its reasons.
7. **Signals.** Queue run outcomes, ready work and the GitHub signals the snapshot shows; prune what is gone.
8. **Ledger view and health.** Render `agents.md`; write `engine.json`. The engine is stale when its last tick is older than three intervals (default interval 30 s).

## Backend interface

A backend (`engine/backend.mjs`) has `kind`, `delivery` (`last-turn` or `legacy`) and:

| Method | Returns |
|---|---|
| `create(spec)` | the handle `{ kind, agentId?, workspaceId?, pid?, logFile? }`. `spec`: `run`, `title` (`[apm:<role> PR #n] …` or `[apm:<role> #n] …`), `cwd`, `worktree`, `prompt`, `provider`, `model`, `thinking` (Paseo terms), `mode`, `labels`, `metadata` (`apm.run`), `idempotencyKey` (= run id, so a retried create returns the same agent) |
| `list({ labels, runs })` | `[{ handle, labels, status, pendingPermissions, archived }]` for every agent carrying the labels; `status` is `initializing`, `running`, `idle`, `error` or `closed` |
| `lastTurn(handle)` | `{ text, at }` or null |
| `send(handle, text)` | continues the agent (a re-ask, an overseer brief) |
| `archive(handle)` | archives the agent; the engine archives after `published`, never with `autoArchive` (spike S5) |

Every agent carries the labels `apm.repo`, `apm.role`, `apm.run`, and `apm.issue` / `apm.pr` when set.

Backends in this wave:

- `memory`: in-memory, for tests and the acceptance scenarios.
- `process`: reconciles `apm-flow spawn`'s detached processes by pid and reads the last turn from the run's log; it does not start runs yet.
- `paseo`: W2.

## Snapshot

One GraphQL query per page reads every open issue and PR: labels, issue type, the last 50 comments, and for PRs the head, the last 50 reviews (20 inline comments each) and the head commit time. The result goes to `snapshot.json` (`{ v: 1, repo, at, tookMs, pages, defaultBranch, issues, prs }`), in the shapes the REST helpers return, with bot logins carrying `[bot]` as in REST. If GitHub does not know `issueType`, the query runs again without it.

- `apm-flow status` uses the snapshot while it is at most 2 minutes old and for this repository; otherwise it scans GitHub as before.
- `snapshotGh()` answers `scan()`'s reads from the snapshot. An item whose comments or reviews did not fit falls through to a live read, so a long thread is never judged on a partial page.

## Commands

| Command | Does |
|---|---|
| `apm-flow admit --role <r> [--issue <n>] [--pr <n>] [--phase <p>] [--provider <p>] [--model <m>] [--effort <e>] [--force] [--continue] [--json] [--dry-run]` | prints the admission; starts nothing; exit 0 admitted, 3 refused |
| `apm-flow spawn … --dry-run` | also prints the admission, for comparison (spawn's own checks still decide); a real spawn records its run (process backend) |
| `apm-flow decide <id> <option> [--note <text>]`, `decide list [--all] [--json]` | answer and list decision requests |
| `apm-flow engine tick [--no-refresh] [--json]` | one tick from the shell (process backend, no launcher); exit 1 when a step failed |
| `apm-flow engine status [--json]`, `engine runs [--all] [--json]`, `engine signals [--all] [--json]`, `engine ack <key>... [--by <who>]` | health, the registry and the queue |
| `apm-flow report parse --record` | also moves the registry run it names (`--run`, or the run on its ledger line): to `recorded` with a valid report; with an invalid or missing one to `ended` (first miss) or `no_report` (stuck) |

## Left for later waves

- **W2:** collect a re-asked run only after a newer turn than the one that failed (a real backend may still list the agent idle on the next tick, which would burn both re-asks at once); the Paseo backend (`agents.create` with labels and `workspaceId`, label listing over the engine's own daemon connection, timeline read, archive), the engine host in the plugin, the launcher (prompt and worktree), and moving `spawn` behind `create()`.
- **W3:** the publisher, outbox and `report post --file`.
- **W4:** the per-provider permission compiler.
- **W5:** capacities and run policy in config v2, and the runtime layer replacing `deferred.txt`, `holds/` and `PAUSED*`.
- **W6:** `overseer claim` no longer archiving `agents.md`, `handled.txt`, `acks/` and `holds/`; `watch --loop` reading `signals/`.
