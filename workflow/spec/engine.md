# Engine: run registry, admission, signals, decisions, snapshot

Status: architecture v2, wave W1 (engine core). Design: [docs/architecture-v2/03](../../docs/architecture-v2/03-lifecycle-architecture.md) sections 3.2, 3.3 and 3.5. Code: [`workflow/lib/engine/`](../lib/engine/).

The engine is deterministic code with no LLM context. It owns the loop that today lives in the overseer's head: read state once per tick, decide by rule, start runs, collect their results and ask for a judgment only when a rule says so. The core has no Paseo import; backends are adapters behind one interface.

The run registry is the only record of runs. `status` and `engine runs` read it; nothing reads or writes `agents.md` for the engine. Only the engine creates runs: `apm-flow spawn` (v1, kept until W6) starts its process but records nothing in the registry, and `report parse --record` does not move registry runs. `apm-flow engine tick` runs one pass from the shell. Nothing is started by the engine yet: the Paseo launcher (W2) plugs in as the `launcher`. Until then, work the engine admits becomes a `ready` signal for the overseer.

`apm-flow migrate --apply` imports the v1 ledger once: each `running` line in `agents.md` (and archived `previous/*/agents.md`), newest per issue or PR and role, becomes a run in state `lost` with backend `{ kind: "v1", agentId }`, so it is routed like any lost run ([config.md](config.md)).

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

## Run record

```json
{
  "v": 2, "run": "a0a289520cd1", "repo": "acme/widgets",
  "ref": { "issue": 100, "pr": 137 }, "role": "verifier", "phase": "verify", "attempt": 2,
  "state": "running",
  "startedBy": { "kind": "engine", "cause": "<run or decision id>" },
  "backend": { "kind": "paseo", "agentId": "…" },
  "provider": "codebuddy", "model": "deepseek-v4-pro", "thinking": "high",
  "permission": { "policy": "review", "caps": ["read", "gh-read", "test"], "mode": "auto" },
  "times": { "admitted": "…", "starting": "…", "started": "…", "ended": null, "reported": null, "published": null, "recorded": null, "updated": "…" },
  "note": null, "result": null, "delivery": null, "routed": null
}
```

`role` is one of `implementer`, `lander`, `verifier`, `planner`, `reviewer`, `setup`. `phase` defaults from the role (`implement`, `land`, `verify`, `plan`, `review`, `setup`); an implementer's revise run has phase `revise`. `cwd` is the agent's worktree (the backend's, else the launcher's), where the outbox is read. `result` is the run's report (the `apm-report` envelope, [report.md](report.md)); `delivery` says where it came from (`source`: `last-message` or `outbox`, `path`, `text`: the details and the block), the sources `checked`, how often the agent was re-asked (`asks`), and the publisher's result (`published`) or its last error (`publishError`).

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
| `no_report` | ended, and no report after every source and re-ask | terminal |
| `cancelled` | stopped on purpose | terminal |

Rules:

- A run with no backend handle (a backend `kind` and an `agentId`) cannot be `running` or `waiting`.
- Several runs of one role on one issue coexist. Routing looks at the newest by `attempt`.
- `lost`, `no_report` and `failed` are never silent: a tick retries them within the retry budget (default 1 retry) or opens a decision request, and queues a `run` signal. Until a tick has routed them, `status` lists them under "Runs needing attention".
- Every state change appends one event to `events.jsonl`.

## Admission

`admit(job)` (`engine/admit.mjs`) is the one gate for every start path: the engine's fill step and `apm-flow admit`. A job is `{ role, issue?, pr?, phase?, provider?, model?, effort?, force?, continuation? }`. It returns `{ ok, provider, model, thinking, permission, reasons[], notes[], paseo, job }`; `reasons` lists every gate that refused, not only the first.

Its inputs are the run registry, the config v2 runtime layer (`runtime.json`: pauses, holds, deferrals; [config.md](config.md)) and the effective config (capacity, providers, models). It reads no v1 file (`agents.md`, `PAUSED*`, `deferred.txt`, `holds/`, the merge lock). An unreadable `runtime.json` refuses everything until it is fixed.

Gates, in order:

1. **Pause**: a `pause` entry without a provider stops everything.
2. **Duplicate**: a live registry run (`queued`, `starting`, `running`, `waiting`) of the same role on the same target.
3. **Capacity per role**: live registry runs of the role; for implementers also the `Working` count from the snapshot. Caps: `dispatch.capacity.<role>`, else implementer `dispatch.maxImplementers` and planner 2, verifier 3, reviewer 4, lander 1, setup 1.
4. **Dependencies and deferrals** (implementer, planner): issues named by `dependsPattern` in the body that are still open; a `defer` entry for the issue (a label condition counts until the issue has a matching label). **Holds**: a `hold` entry whose number is the job's issue or PR.
5. **Providers**: a named `provider` must be in the role's providers (`dispatch.roles`, else `dispatch.providers`, else `dispatch.provider`), unless `force`, and is never swapped. A provider `pause` (a rate-limit cooldown is one) refuses a named provider, `force` or not; without a named provider the first one that is not paused (and, when the caller passes a provider status, has quota) wins, with a `fallback to …` note saying why the earlier ones were skipped. `force` ignores quota, never a pause. Admission reads cached quota only, it never starts a probe.

Model and thinking come from the issue's labels for implementers and landers, and from `providers.<name>.roles` for the other roles; `--model` and `--effort` override. `paseo` holds the same in Paseo terms (provider `agy` is `antigravity`, `codebuddy` is `codebuddy-code`; Claude aliases resolve to full ids; agy's effort suffix becomes the thinking level; CodeBuddy thinking is `enabled` or `high`). `permission` is `{ policy, caps, mode }`: the role's policy (`read`, `review`, `implement`, `land`, `overseer`), its capabilities with the active profile's override, and the mode the policy compiler chooses for the provider ([permissions.md](permissions.md)).

## Signal queue

`signals/` holds one file per key: `{ key, kind, text, ref, at, queued, ack }`. Kinds: `github`, `run`, `decision`, `ready`, `quota`, `engine`, `permission` (a request the broker left for the maintainer, [permissions.md](permissions.md)), `merged`.

- Keys: GitHub signals use the `ack` form (`<n>:<signal>`, `<n>:comment@<time>`); engine signals use `run:<id>:<status|state>`, `decision:<id>`, `permission:<run>:<request id>`, `merged:pr-<n>` and `ready:<role>:pr-<n>` (a job on a PR) or `ready:<role>:issue-<n>`. Key files percent-encode capitals and dots, so keys that differ only in case never share a file on a case-insensitive file system.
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
   Then the **verifier timeout**: a live verifier run older than `verifier.timeoutMinutes` (default 20) since it started (its `started` time; a `starting` run without one counts from `starting`, else `admitted`) is archived on its backend and becomes `lost` with the note `timed out after <n> min`, so routing retries it or asks.
3. **Collect.** For an `ended` run, the two delivery sources in order (below, "Delivery"); a valid report makes the run `reported`. Without one, the agent is re-asked (up to 2 times; the run goes back to `running`). After that the run is `no_report`, with the sources checked.
4. **Publish.** The publisher (below) puts each `reported` run's report on GitHub; the run becomes `published`. A run that fails to publish stays `reported` with `delivery.publishError` and `delivery.publishFailures`, the tick's health names it, and every tick tries again; the other runs still publish. From the third failure in a row the tick queues one `run` signal `run:<id>:publish-failing` naming the error, so the maintainer hears of it; the run still waits for publishing to work (no decision: there is nothing to choose but to fix GitHub access).
5. **Route.** The routing table ([report.md](report.md)) applies to each report once (`routed`), and each result is queued as a `run` signal. With a publisher, a report is routed once it is `published` (a revise reads it on GitHub); without one (tests), once `reported`.
   - `verify` queues a verifier job for the PR.
   - `implementer` queues a revise job.
   - `retry` queues the next attempt within the budget, else opens a decision.
   - `lost`, `no_report` and `failed` runs are retried within the budget, else they open a decision.
   - A published run becomes `recorded`.
   - A lander's `done` becomes one `merged` event `{ repo, pr, issue, base, sha, files }` in `events.jsonl` and a `merged` signal, from the PR's facts on GitHub, and the issue's ended agents are archived ([landing.md](landing.md) section 3). Without the facts (GitHub unreachable) it waits for a later tick.
   Then the **PendingReview rule** (below) queues a verifier for every PendingReview PR that has neither a verdict for its head nor a verifier.
6. **Fill.** First the queued jobs, then ready work from the snapshot (`PendingPick`, no agent PR, in pick order, not taken by an implementer run admitted since the issue last changed), each through `admit()`.
   - With a launcher, an admitted job becomes a run: `queued`, then `starting`, then `create()` on the backend, then `running`, or `failed` with the error.
   - Without a launcher, an admitted job becomes a `ready` signal. A queued job stays queued (and keeps its slot) until a run for it exists, so an ignored signal loses no work.
   - A job refused because the same run is live leaves the queue; any other refusal keeps it queued with its reasons.
7. **Signals.** Queue run outcomes, ready work and the GitHub signals the snapshot shows; prune what is gone.
8. **Health.** Write `engine.json`. The engine is stale when its last tick is older than three intervals (default interval 30 s).

## Delivery

Spec of [03 section 3.4](../../docs/architecture-v2/03-lifecycle-architecture.md#34-result-delivery); code: [`engine/delivery.mjs`](../lib/engine/delivery.mjs) and [`engine/publisher.mjs`](../lib/engine/publisher.mjs). The engine collects and publishes every report; a worker only has to produce it and never posts to GitHub itself.

**The report contract.** The launcher appends it to every worker prompt: the report JSON Schema ([report.schema.json](report.schema.json)), the run id to put in the block (`"run": "<id>"`), the outbox path, and the rule that the engine publishes.

**Sources, in order.** For an `ended` run:

1. **The last message.** The last `apm-report` block in the agent's final assistant message (backend `lastTurn`). Provider output after the block is dropped.
2. **The outbox file** `<worktree>/.apm/outbox/<run>/report.md`, for a report too long for a message or with artifacts (screenshots, logs) next to it: the details, then the block, as in a message. It is inside the worktree so every sandbox can write it; `apm-flow init` adds `/.apm/` to `.gitignore`, and the launch adds `/.apm/` to the repository's `info/exclude` (shared by its worktrees) so a repository set up earlier never commits it either. Only a regular file whose real path is inside the worktree is read (no symlinks out of it); files over 1 MiB are not read.

A block counts only when it is valid and belongs to the run: the run's role, and its `run`, `issue` and `pr` where the block names them. The last message wins when both hold one. When neither does, the agent is re-asked with `send` (the message names the outbox) at most twice; then the run is `no_report`, its note gives the reason per source and `delivery.checked` lists them (`last message` and the outbox path, or `outbox (no worktree recorded for the run)`).

**The publisher** runs inside the engine with the bot identity: with `identity: app`, `gh` runs with the App's installation token in `GH_TOKEN` (`identity.mjs`); otherwise as the person's own `gh` login. For each `reported` run it:

1. validates the report against the envelope;
2. replaces the agent's block with the validated report plus the run id, so a lenient block (without `v` or `next`, which collection completes) is posted complete and every strict reader (verdict labels, the PendingReview rule, a revise) parses it; the comment must parse strictly or nothing is posted. It posts `<!-- apm:report -->`, the details and the block on the PR, or on the issue when there is no PR (a run with neither, `setup`, posts nothing). Details are trimmed to fit one GitHub comment; the block always stays. **Idempotent:** when a trusted report comment (the same rule verdict reads use) naming this run is already there, nothing is posted again;
3. for a verifier report on a PR, syncs the verdict label for the PR's current head ([report.md](report.md#verdict-labels));
4. archives the agent on its backend when the role's policy says so: always for `verifier`, `reviewer` and `lander`; for the other roles unless the status is `needs-user` or `failed`, so the maintainer can still open the agent. Once the agent is archived, the run's outbox folder is removed; otherwise it stays with the agent.

Every GitHub write goes through one injected `gh` layer (`github.mjs` shape); tests use a fake. `apm-flow engine tick` publishes with the bot identity.

**Verifier rules.**

- **Timeout.** `verifier.timeoutMinutes` (default 20), counted from the run's `started` time (for a `starting` run without one, from `starting`, else `admitted`): past it, the agent is archived and the run is `lost` (`timed out after <n> min`), then retried within the budget or put to the overseer.
- **Every PendingReview PR has a verdict for its head or a verifier.** For each open, non-draft PR in `PendingReview` (its own label, or its agent issue's), the engine queues a verifier job, which `admit()` then gates like any job, unless:
  - a verifier run for the PR is live or still being delivered (`queued` to `published`);
  - a verifier run's result, or a trusted `apm:report` on the PR, completed a verification of the current head (`pass`, `fail`, or `needs-user`, which waits on the maintainer);
  - a verifier job for the PR is already queued or routed this tick;
  - the newest verifier run for the PR, admitted after the head commit, was routed to a decision: the overseer decides, and a new head starts over.

## Backend interface

A backend (`engine/backend.mjs`) has `kind` and:

| Method | Returns |
|---|---|
| `create(spec)` | the handle `{ kind, agentId, workspaceId?, cwd? }` (`cwd`: the agent's worktree, where the outbox is read). `spec`: `run`, `title` (`[apm:<role> PR #n] …` or `[apm:<role> #n] …`), `cwd`, `worktree`, `prompt`, `provider`, `model`, `thinking` (Paseo terms), `mode`, `labels`, `metadata` (`apm.run`), `idempotencyKey` (= run id, so a retried create returns the same agent) |
| `list({ labels, runs })` | `[{ handle, labels, status, pendingPermissions, archived }]` for every agent carrying the labels; `status` is `initializing`, `running`, `idle`, `error` or `closed` |
| `lastTurn(handle)` | `{ text, at }` or null: the final assistant message, the first delivery source |
| `send(handle, text)` | continues the agent (a re-ask, an overseer brief) |
| `archive(handle)` | archives the agent; the engine archives after `published`, never with `autoArchive` (spike S5) |

Every agent carries the labels `apm.repo`, `apm.role`, `apm.run`, and `apm.issue` / `apm.pr` when set.

Paseo (W2) is the only backend v2 implements. `memory` is an in-memory fake for tests and the acceptance scenarios. Any other way to run an agent (a detached CLI process, a subagent inside another host) would implement this interface; none does.

## Snapshot

One GraphQL query per page reads every open issue and PR: labels, issue type, the last 50 comments, and for PRs the head, the last 50 reviews (20 inline comments each) and the head commit time. The result goes to `snapshot.json` (`{ v: 1, repo, at, tookMs, pages, defaultBranch, issues, prs }`), in the shapes the REST helpers return, with bot logins carrying `[bot]` as in REST. If GitHub does not know `issueType`, the query runs again without it.

- `apm-flow status` uses the snapshot while it is at most 2 minutes old and for this repository; otherwise it scans GitHub as before.
- `snapshotGh()` answers `scan()`'s reads from the snapshot. An item whose comments or reviews did not fit falls through to a live read, so a long thread is never judged on a partial page.

## Commands

| Command | Does |
|---|---|
| `apm-flow admit --role <r> [--issue <n>] [--pr <n>] [--phase <p>] [--provider <p>] [--model <m>] [--effort <e>] [--force] [--continue] [--json] [--dry-run]` | prints the admission; starts nothing; exit 0 admitted, 3 refused |
| `apm-flow decide <id> <option> [--note <text>]`, `decide list [--all] [--json]` | answer and list decision requests |
| `apm-flow engine tick [--no-refresh] [--json]` | one tick from the shell (no backend, no launcher); exit 1 when a step failed |
| `apm-flow engine status [--json]`, `engine runs [--all] [--json]`, `engine signals [--all] [--json]`, `engine ack <key>... [--by <who>]` | health, the registry and the queue |
| `apm-flow status [--json]` | the summary, plus the registry's live runs, runs needing attention, pauses and holds from the runtime layer, and open decisions |

## Left for later waves

- **W2:** collect a re-asked run only after a newer turn than the one that failed (a real backend may still list the agent idle on the next tick, which would burn both re-asks at once); the Paseo backend (`agents.create` with labels and `workspaceId`, label listing over the engine's own daemon connection, timeline read, archive), the engine host in the plugin, the launcher (prompt and worktree), and the engine starting work instead of `spawn`.
- **W3:** the publisher, outbox and `report post --file`.
- **W2 (from W4):** wire the permission broker (`onPermission`, answering Paseo's `agent.permission.before`) and the compiled settings into the Paseo backend's launch; read the cached preflight before starting work. `onPermission` moves a run to `waiting` on a pending request; nothing moves it back yet: when the maintainer answers (allow once, always allow, deny), the backend moves the run back to `running` (reconcile also does, once the agent has no pending permission). Pass the run's worktree and repository as the broker's `ctx`, so reads outside them stay pending.
- **W6 (from W4):** `skills/apm-work-issue/SKILL.md` and `skills/apm-overseer/SKILL.md` still tell workers to run `apm-flow report post`, which the manifest and the broker deny for every worker role (the engine publishes reports). Rewrite those steps when the skills move to v2.
- **W6:** removing the v1 paths (`spawn`, `dispatch`, `watch`, `agents.md`, `handled.txt`, `acks/`, `holds/`, `PAUSED*`) and `overseer claim`'s archiving of them; `watch --loop` reading `signals/`.
- **W2/W4:** removing an agent's worktree after its report is published and the agent archived (03 section 3.4 names it with the publisher; the publisher here archives the agent and removes only the run's outbox folder).
- **W4:** the per-provider permission compiler.
- **W6:** removing the v1 paths (`spawn`, `dispatch`, `watch`, the merge lock, `agents.md`, `handled.txt`, `acks/`, `holds/`, `PAUSED*`) and `overseer claim`'s archiving of them; `watch --loop` reading `signals/`.
