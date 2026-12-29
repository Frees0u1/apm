# Performance audit: engine, CLI, and board (2026-12-29)

This report identifies the slow or costly parts of the APM engine, the `apm-flow` CLI, and the board. All measurements come from read-only inspection of the live repository state on 2026-12-29, with no extra full test runs and no changes to host or runner settings during the #2270 comparison window.

## 1. Conclusions

1. **Idle engine ticks spend ~1.6 to 1.9 seconds on synchronous disk scans.** Even with 0 `gh` calls, a 30-second tick takes ~1,600 to 1,879 ms. Four per-tick steps call `events.read(...)` with no `since` filter (~510 to 570 ms total). Multiple steps re-read all 482 `decisions/` files with no per-tick cache (~250 to 350 ms total). The `activity` step adds 217 to 269 ms on every tick even when no source file changed.
2. **Four state stores grow with no retention bound.** Daily retention prunes `runs`, `decisions`, `events`, and `logs` (#660), but never prunes unacked `github` and `ready` files in `signals/` (1,176 files), `reviews/pr-*.json` (909 files), `supervisor-dead-letters.jsonl`, or `test-runs.jsonl`.
3. **Steady-state ticks make 0 `gh` calls, while per-run transitions burst serial REST calls.** A snapshot refresh uses 1 GraphQL call (1,392 to 1,589 ms, cost 30 of 5,000 points/hour). In contrast, `admit.mjs`, `publisher.mjs`, `merge.mjs`, `handback-check.mjs`, and `github.mjs` issue 3 to 6 serial `gh` subprocesses per action, often re-reading fields already present in a fresh snapshot.
4. **Two board paths remain heavy: `Agents · Full flow` first push (1.30 MB) and `For you` server latency (295 ms p50).** `apm-flow engine line --at <now> --json` emits 1,300,811 bytes and takes 942 ms, driving `Agents · Full flow` p90 open time to 2,672 ms. `For you` has the highest server RPC p50 (294.8 ms, p90 395.9 ms) across 79 opens.
5. **`apm-flow status` takes 703 to 1,041 ms and `apm-flow stats` takes 14 seconds.** `status` loads all 6,882 historical runs (267 ms) and reads `decisions/` twice (50 ms). `config` takes 246 to 400 ms, and `test` host start-up takes ~260 to 310 ms before `commands.test` begins. `stats` re-parses every recent Claude and Codex transcript from disk on every run.

---

## 2. Evidence

### 2.1 Engine tick step times

Data sources: `apm-flow engine status`, `apm-flow engine status --json`, `apm-flow stats --flow`, and `workflow/lib/engine/tick.mjs:649-656,851`.

Measured across three observed ticks on live state (6,882 total runs, 482 decisions, 1,176 signals):

| Tick type | Total duration | Top 3 slowest steps |
|---|---:|---|
| Idle tick (0 `gh` calls, no spawn) | 1,879 ms | `activity` (256 ms), `dispatch-order` (154 ms), `backlog` (151 ms) |
| Snapshot refresh tick (1 `gh` call, no spawn) | 3,210 ms | `snapshot` (1,602 ms), `activity` (217 ms), `merge-queue` / `dispatch-order` (138 ms each) |
| Snapshot refresh + agent spawn tick (1 `gh` call) | 9,719 ms | `fill` (6,533 ms), `snapshot` (1,397 ms), `activity` (269 ms) |

Detailed per-step breakdown from the two JSON health records:

| Step | Snapshot tick | Snapshot + spawn tick | Root cause in code |
|---|---:|---:|---|
| `fill` | 38 ms | 6,533 ms | Spawning a new agent session and worktree (`workflow/lib/engine/queue.mjs:153-360`) |
| `snapshot` | 1,602 ms | 1,397 ms | Single GitHub GraphQL query (`workflow/lib/engine/snapshot.mjs:157-207`) |
| `activity` | 217 ms | 269 ms | Full `activityInventory` stat scan, 3 `fsync` calls, and `reconcileHot` on every tick (`workflow/lib/engine/state/activity.mjs:36-45,555-561`) |
| `dispatch-order` | 138 ms | 164 ms | Calls `backlogSkip`, which runs `events.read({ kind: "backlog.promote" })` with no `since` (`workflow/lib/engine/queue.mjs:106`) |
| `merge-queue` | 138 ms | 151 ms | Calls `events.read({ kind: "supervisor.approve" })` with no `since` (`workflow/lib/engine/merge-queue.mjs:349`) |
| `backlog` | 130 ms | 148 ms | Calls `backlogSkip` a second time in the same tick (`workflow/lib/engine/queue.mjs:106,385`) |
| `stall-decisions` | 118 ms | 146 ms | Repeated uncached `allDecisions` / `openDecisions` reads over 482 files (`workflow/lib/engine/stalled.mjs:241-258`) |
| `approvals` | 100 ms | 107 ms | Calls `events.read({ kind: "supervisor.approve" })` and `events.read({ kind: "approval" })` with no `since` (`workflow/lib/engine/approvals.mjs:84,91`) |
| `asks` | 79 ms | 89 ms | Repeated uncached `decisions` directory reads (`workflow/lib/engine/state/common.mjs:280`) |
| `quota-waits` | 56 ms | 64 ms | Repeated uncached `decisions` directory reads |
| `rule-gap-decisions` | 49 ms | 57 ms | Event reads plus legacy fallback `events.read({ kind: "permission" })` (`workflow/lib/engine/rule-gaps.mjs:59`) |
| `signals-settle` | 41 ms | 48 ms | Reads all 1,176 signal JSON files (`workflow/lib/engine/signals.mjs:42-64`) |

Direct measurement of the `since` omission on live state:
- `st.events.read({ kind: "backlog.promote" })` (no `since`): **129 ms** (31 matches across all event day files).
- `st.events.read({ kind: "backlog.promote", since: snap.at })`: **1 ms** (0 matches).

**Concrete case:** Every 30-second tick stalls the engine event loop for ~1.6 to 1.9 seconds on local disk I/O before any GitHub or Paseo work starts. Under 5 implementers plus reviewers and verifiers, slower ticks delay permission brokering and work dispatch.

From `apm-flow stats --flow` (829 PRs, 1,986 implementer turns): first handover to first verifier start has p50 1.9 min and p90 16.9 min.

Already covered by closed issues: per-tick `runs` caching (#1165) and event-loop yields with per-step timers (#1168).

---

### 2.2 `gh` calls per tick and per run

Data sources: `workflow/lib/github.mjs:37-62,123-135`, `engine.json` `gh` meter and `rateLimit`, and `gh api rate_limit`.

Measured rate-limit usage:
- `gh api rate_limit` (user token): `core` 45 / 5,000 used (4,955 remaining), `graphql` 40 / 5,000 used (4,960 remaining), `search` 0 / 30 used.
- `engine.json` `rateLimit` (GitHub App token): `limit` 5,000, `remaining` 4,502 to 4,926, `cost` 30 GraphQL points per snapshot refresh.
- Steady-state tick (snapshot age under max age): **0 calls, 0 ms**.
- Snapshot-refresh tick: **1 `api graphql` call, 1,392 to 1,589 ms, 30 GraphQL points**. At one refresh per minute, snapshots use ~1,800 points/hour (36% of the 5,000/hour App budget).

Per-run and per-action `gh` call repeats found in code:

| Call site | Calls issued | Repeat / batch candidate |
|---|---|---|
| `workflow/lib/engine/admit.mjs:458-518` | Up to 4 to 6 serial `gh.json` calls (`pulls/<pr>`, `issues/<n>`, `dependencies/blocked_by`, each blocker `issues/<dep>`, plus GraphQL) | Re-reads PR and issue state already in a fresh snapshot. Batch blocker checks into one GraphQL query. |
| `workflow/lib/engine/publisher.mjs:84,159,186,191,210` | `pr list --state open --limit 200`, `pr view --json isDraft`, and `issues/<n>` (sometimes twice for one issue) | Reuse fresh snapshot open PRs and cache `issues/<n>` within one publish pass. |
| `workflow/lib/engine/merge.mjs:189,198,202,218,221,474,852,876` | 4 to 6 serial `gh` calls per merge candidate (`pr view`, `compare`, `commits`, `issues/<n>`, `pulls/<pr>/files`) | Combine `pr view` and issue fields into one GraphQL query. |
| `workflow/lib/engine/handback-check.mjs:38-53` | 3 to 4 serial `gh` calls (`issues/<n>`, `pr view`, `pr list`, `issues/<issueNo>`) | Batch PR and linked issue lookup into one GraphQL query. |
| `workflow/lib/github.mjs:123-128` (`prItems`) | 3 separate paginated REST calls (`issues/<n>/comments`, `pulls/<n>/reviews`, `pulls/<n>/comments`) | Replace fallback with one GraphQL query when snapshot lacks a complete PR. |
| `workflow/lib/github.mjs:131-135` (`setState`) | Always runs `gh api repos/{owner}/{repo}/issues/<n>` before `POST`/`DELETE` labels | Skip pre-read when caller passes known labels from a fresh snapshot or earlier read. |

**Concrete case:** When 5 implementers hand over or admit work in the same tick, each transition spawns 3 to 6 serial `gh` child processes (~400 to 900 ms each), creating multi-second tick spikes and extra REST API usage.

---

### 2.3 Board view open times, first-push sizes, and slowest RPCs

Data sources: `apm-flow stats --tabs` (14-day window, 131 recorded opens), `apm-flow engine panel --live --part <part> --json`, `apm-flow engine line --at <now> --json`, `server/apm.ts:470-550`, and `server/line.ts:1-160`.

Tab open times from `apm-flow stats --tabs`:

| Tab | Opens | Total p50 | Total p90 | Server RPC p50 | Server RPC p90 | Cold / Warm | Kept / Live |
|---|---:|---:|---:|---:|---:|---:|---:|
| For you | 79 | 230 ms | 801 ms | 294.8 ms | 395.9 ms | 9 / 70 | 69 / 10 |
| Tasks | 19 | 177 ms | 561 ms | 1.1 ms | 1.1 ms | 6 / 13 | 14 / 5 |
| Agents · Full flow | 17 | 182 ms | 2,672 ms | unknown | unknown | 4 / 13 | 17 / 0 |
| APM | 7 | 117 ms | 911 ms | unknown | unknown | 4 / 3 | 7 / 0 |
| Stats | 4 | 338 ms | 580 ms | 27.0 ms | 62.7 ms | 3 / 1 | 0 / 4 |
| Docs | 3 | 442 ms | 656 ms | 45.4 ms | 90.7 ms | 3 / 0 | 0 / 3 |
| Agents · Lite | 2 | 130 ms | 143 ms | unknown | unknown | 1 / 1 | 2 / 0 |

Measured first-push payload sizes and cold CLI read times:

| View / part command | Payload size | Cold CLI p50 | Notes |
|---|---:|---:|---|
| `engine line --at <now> --json` | **1,300,811 bytes (1.30 MB)** | 942 ms | Drives `Agents · Full flow` (p90 2,672 ms). |
| `engine panel --live --part inbox --json` | 58,159 bytes (58 KB) | 407 ms | Used by `For you` and `APM` (`compactForYou` trims before push). |
| `engine panel --live --part status --json` | 50,975 bytes (51 KB) | 408 ms | Used by `APM` (`compact` trims quota history and outbox). |
| `engine panel --live --part runs --json` | 14,788 bytes (15 KB) | 376 ms | Used by `For you` and `APM`. |
| `engine panel --live --part sidebar --json` | 1,793 bytes (1.8 KB) | 402 ms | Used by sidebar summary feed. |
| `engine panel --live --part runtime --json` | 1,525 bytes (1.5 KB) | 367 ms | Used by `APM` runtime tab. |

Slowest board RPCs and causes:
1. **`For you` (`apm.for-you`) — server p50 294.8 ms, p90 395.9 ms:** `watchForYou` (`server/apm.ts:520-526`) awaits `readPrList(repo, false)` sequentially before calling `Promise.all([read(repo, "inbox"), read(repo, "runs")])`. On a cold or expired read, the user waits for the sum of both phases.
2. **`Agents · Full flow` (`apm.line.at` / `apm.line.changed`) — total p90 2,672 ms:** Even when served in-process from `line/hot.json` (`server/line.ts:86-140`), serializing and rendering a 1.30 MB JSON payload causes nearly 3-second p90 opens.
3. **`Docs` (`docs.list` / `docs.read`) — server p50 45.4 ms, p90 90.7 ms** and **`Stats` (`agent.stats`) — server p50 27.0 ms, p90 62.7 ms** (fast because of saved reads from #1584).

**Concrete case:** Opening `Agents · Full flow` on a cold or updated tick stalls the UI up to 2.7 seconds while transferring and parsing 1.30 MB of JSON. Opening `For you` (60% of all tab opens) incurs 295 to 396 ms of server work on cold reads.

Already covered by closed issues: board open/load epic (#929), warm panel worker (#1347), `server/agents.ts` mtime cache (#1348), Stats tab cold open (#1584), tab-open instrumentation (#1962, #2408), show last data first (#2137), slim first events and shared shell feeds (#2138, #2144, #2156), and PR summary Agents section waiting 4 s on `apm-flow stats` (#2409).

---

### 2.4 CLI command wall times

Data sources: timed runs of `node bin/apm-flow.mjs <args>` (3 runs each, reporting median p50) and in-process phase timing of `workflow/lib/cli-kit.mjs`, `workflow/lib/cli/local.mjs:242-259`, and `workflow/lib/cli/work.mjs:98-135`.

| Command | Wall time p50 (runs) | Output size | Primary cost |
|---|---:|---:|---|
| `apm-flow status` | **703 to 1,041 ms** (701, 715, 754 ms, and 904, 1,041, 1,149 ms under load) | 5,740 bytes | `listRuns(dir)` reads all 6,882 runs (267 ms), `openDecisions(dir)` runs twice (50 ms), ESM imports take 74 ms, and Node plus config boot take ~300 ms. |
| `apm-flow status --fast` | **703 to 909 ms** (699, 703, 703 ms, and 838, 909, 916 ms under load) | 5,740 bytes | Same local disk scans as `status` (`--fast` only skips unanswered check). |
| `apm-flow config` | **246 to 400 ms** (235, 246, 267 ms, and 400, 400, 462 ms under load) | 10,333 bytes | Node boot, `git` calls, and YAML parse and stringify (`workflow/lib/cli/config.mjs:14-48`). |
| `apm-flow config --json` | **240 to 389 ms** (236, 240, 253 ms, and 389, 389, 399 ms under load) | 14,026 bytes | Same boot and config load without YAML stringify. |
| `apm-flow test` start-up (host, no test run) | **~260 to 310 ms** | — | CLI boot + arg check (`test --help`: 125 to 161 ms) + `import cli-kit` (33 to 51 ms) + `repoRoot` git (13 to 15 ms) + `loadConfig(root, { fromBase: true })` (109 to 139 ms) + `containerSettings` (0 ms). |
| `apm-flow stats` | **14,000 ms** (14 s) | 12,906 bytes | Full re-scan and JSON parse of all recent Claude and Codex session `.jsonl` files (`workflow/lib/stats.mjs:283-306,377-407`). |

Why `apm-flow status` is the slowest frequent agent command:
- `workflow/lib/cli/work.mjs:109` calls `listEngineRuns(dir)`, reading all 6,882 runs across day folders and archives (267 ms) even though `status` only prints live runs (`ACTIVE_STATES` + `suspended`) and attention runs.
- `workflow/lib/cli/work.mjs:112` and `:122` call `engineDecisions.openDecisions(dir)` twice, reading all 482 files in `decisions/` twice (50 ms).

Why `apm-flow test` start-up stays small on host:
- Host start-up before spawning `commands.test` is ~260 to 310 ms (`workflow/lib/cli/local.mjs:242-259`), dominated by `loadConfig(root, { fromBase: true })` (109 to 139 ms) and Node ESM boot (125 to 161 ms). When all `testSlots` are busy, `takeSlot` polls every 500 ms (`workflow/lib/test-slot.mjs:23,207-216`).
- Container-mode start-up (`workflow/lib/test-container.mjs:92-120`: `tar` copy + `npm ci` inside Docker) is already under evaluation in #2268, #2270, and #2323.

Already covered by closed issues: per-process git and config cache (#1557) and unbounded Node compile cache during tests (#2259).

---

### 2.5 Unbounded state files, logs, and whole-file readers

Data sources: `workflow/lib/engine/state/files.mjs`, `workflow/lib/engine/state/common.mjs:279-331`, `workflow/lib/engine/state/index.mjs:67-86`, `workflow/lib/engine/signals.mjs:42-64`, `workflow/lib/cli/local.mjs:263-271`, and `workflow/lib/stats.mjs:283-407,566-573`.

#### Unbounded state files and logs

| Store / file | Current live count | Why it grows with no limit | Code reference |
|---|---:|---|---|
| `signals/` | **1,176 files** (0 acked: 1,112 `github`, 51 `merged`, 7 `ready`, 4 `permission`, 2 `engine`) | `expireSignals` only expires `EXPIRING_KINDS` (`run`, `permission`, `merged`, `engine`, `decision`, `quota`). Unacked `github` and `ready` signals never expire, and `pruneSignals` only removes acked files. | `workflow/lib/engine/signals.mjs:42-64` |
| `reviews/pr-*.json` | **909 files** | Zero callers invoke `reviews.remove(...)`. Daily `prune()` never touches `reviews/`. | `workflow/lib/engine/state/files.mjs:56`, `workflow/lib/engine/state/common.mjs:306-331` |
| `supervisor-dead-letters.jsonl` | 2 lines (grows with every dead letter) | Explicitly excluded from `prune` (marked as append-only line file that `prune` never touches). | `workflow/lib/engine/state/files.mjs:60,545-561` |
| `test-runs.jsonl` | Grows with every `apm-flow test` run | Appended by `appendTestRun` with no rotation or retention pruning. | `workflow/lib/cli/local.mjs:263-271` |

#### Whole-file and whole-history readers

| Reader | Scope read on each call | Call frequency | Code reference |
|---|---|---|---|
| `events.read({ kind })` with no `since` | Every event day file from day 1 | 4 times per 30 s tick (`backlog`, `dispatch-order`, `merge-queue`, `approvals`) plus issue close, merge, rule-gaps, verifier-loop | `queue.mjs:106`, `merge-queue.mjs:349`, `approvals.mjs:84,91`, `snapshot.mjs:256`, `merge.mjs:426,728`, `rule-gaps.mjs:59`, `verifier-loop.mjs:143,148` |
| `decisions.open()` -> `decisions.all()` | All 482 decision JSON files | 6+ times per 30 s tick, and twice per `apm-flow status` | `workflow/lib/engine/state/common.mjs:279-280` |
| `signals.all()` | All 1,176 signal JSON files | Every 30 s tick (`signals-settle`) | `workflow/lib/engine/signals.mjs:55,63` |
| `readClaude` / `readCodex` | Every recent `.jsonl` transcript and subagent file | Every `apm-flow stats` run (14 s wall time) | `workflow/lib/stats.mjs:283-306,377-407` |
| `readPermissionStats` / `readKinds` | Full event log window, scanned twice | Every `apm-flow stats` run | `workflow/lib/stats.mjs:566-573` |
| `readLines("dead-letters")` | Entire `supervisor-dead-letters.jsonl` | Every panel or dead-letter read | `workflow/lib/engine/state/files.mjs:545-561` |

**Concrete case:** Over months of operation, `signals/` and `reviews/` accumulate thousands of dead files, increasing every tick's `signals-settle` time and every board cold scan. Unbounded `events.read` and `decisions.all` calls grow linearly with `state.keepDays` and issue volume.

Already covered by closed issues: base retention for `events`, `runs`, `decisions`, and `logs` (#660), run day-archive packing (#1268), activity projection store (#1272), and cache/leftover bounds (#1629, #1668).

---

## 3. Follow-up slices

Ranked by value to the user and maintainer. All 7 P1 and P2 slices were filed via `apm-flow request file` with `--state Triage` and `Part of #2443`.

| Rank | Priority | Size | Title | Files touched | Filed issue |
|---:|---|---|---|---|---|
| 1 | P1 | M | Engine tick: bound per-tick event-log reads and cache decisions per tick | `workflow/lib/engine/queue.mjs`, `workflow/lib/engine/merge-queue.mjs`, `workflow/lib/engine/approvals.mjs`, `workflow/lib/engine/snapshot.mjs`, `workflow/lib/engine/merge.mjs`, `workflow/lib/engine/rule-gaps.mjs`, `workflow/lib/engine/verifier-loop.mjs`, `workflow/lib/engine/state/common.mjs`, `workflow/lib/engine/tick.mjs` | #2447 (`Triage`, `Task`, `Priority:P1`) |
| 2 | P1 | M | Engine state: prune unbounded `signals/`, `reviews/`, `supervisor-dead-letters.jsonl`, and `test-runs.jsonl` | `workflow/lib/engine/signals.mjs`, `workflow/lib/engine/state/common.mjs`, `workflow/lib/engine/state/files.mjs`, `workflow/lib/engine/state/index.mjs`, `workflow/lib/cli/local.mjs` | #2449 (`Triage`, `Task`, `Priority:P1`) |
| 3 | P1 | M | Engine `activity` step: skip redundant directory `fsync` and `reconcileHot` on unchanged ticks | `workflow/lib/engine/state/activity.mjs`, `workflow/lib/engine/tick.mjs` | #2451 (`Triage`, `Task`, `Priority:P1`) |
| 4 | P2 | M | Engine `gh` calls: reuse fresh snapshot and batch per-run admission, publish, and merge reads | `workflow/lib/engine/admit.mjs`, `workflow/lib/engine/publisher.mjs`, `workflow/lib/engine/merge.mjs`, `workflow/lib/engine/handback-check.mjs`, `workflow/lib/github.mjs` | #2446 (`Triage`, `Task`, `Priority:P2`) |
| 5 | P2 | M | Board: shrink `Agents · Full flow` first push (1.30 MB) and speed up `For you` cold server read | `shared/line-history.mjs`, `server/line.ts`, `server/apm.ts`, `workflow/lib/engine/panel.mjs` | #2450 (`Triage`, `Task`, `Priority:P2`) |
| 6 | P2 | S | CLI `apm-flow status`: read only live and recent runs and call `openDecisions` once | `workflow/lib/cli/work.mjs`, `workflow/lib/engine/runs.mjs` | #2448 (`Triage`, `Task`, `Priority:P2`) |
| 7 | P2 | M | CLI `apm-flow stats`: cache per-file transcript summaries and combine permission event reads | `workflow/lib/stats.mjs`, `workflow/lib/cli/local.mjs` | #2445 (`Triage`, `Task`, `Priority:P2`) |
