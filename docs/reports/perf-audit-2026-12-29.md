# Performance audit: engine, CLI, and board (2026-12-29)

This report identifies the slow or costly parts of the APM engine, the `apm-flow` CLI, and the board. All measurements come from read-only inspection of the live repository state on 2026-12-29 on a 12-core macOS host, with no changes to host or runner settings during the #2270 comparison window.

## 1. Conclusions

1. **Observed idle engine ticks took 1,598 ms (`loadavg 1.39, 1.74, 1.56`) and 1,613 ms (`loadavg 1.22, 2.74, 2.30`) of elapsed wall time with 0 `gh` calls, and an observed snapshot tick took 3,603 ms (`loadavg 1.04, 2.53, 2.24`).** `workflow/lib/engine/tick.mjs:649-656` yields between steps via `setImmediate`, so timers can run between steps rather than waiting for the full tick. In the two idle ticks, the 3 slowest steps were `activity` (207 to 243 ms), `merge-queue` (146 to 152 ms), and `dispatch-order` (136 to 141 ms). Up to four steps call `events.read(...)` with no `since` filter when backlog promotion is active and slots are free (paired synchronous read: 110 ms without `since` versus 1 ms with `since`, `n=5`, `loadavg 1.36, 1.26, 1.30`). Multiple steps also re-read all 482 `decisions/` files with no per-tick cache.
2. **Four state stores grow with no retention bound.** Daily retention prunes `runs`, `decisions`, `events`, and `logs` (#660), but never prunes unacked `github` and `ready` files in `signals/` (1,164 to 1,176 files), `reviews/pr-*.json` (909 files), `supervisor-dead-letters.jsonl`, or `test-runs.jsonl`.
3. **Steady-state ticks make 0 `gh` calls, while live fallbacks, publishing, and merges issue serial REST/CLI calls.** An observed snapshot refresh used 1 GraphQL call (1,860 ms, cost 30 of 5,000 points/hour, `loadavg 1.04, 2.53, 2.24`). With a snapshot, `fill` passes `gh: null` to admission (`queue.mjs:255`). Without a snapshot, `admit.mjs:458-518` makes live calls that scale with dependency count (`3 + D` to `6 + D`). `publisher.mjs`, `merge.mjs` (manual `mergeNow` and post-merge cleanup), `handback-check.mjs`, and `github.mjs` also issue avoidable serial `gh` subprocesses.
4. **In `npm run bench:tabs` (`n=5`, `loadavg 1.36, 1.26, 1.30`), the slowest cold reads are `boardPrs` (899 ms on `For you`, 735 ms on `Tasks`), `sidebarSummary` (771 ms on `Shell`), `repoWorkflows` (665 ms on `About`), and `runsPage` (613 ms cold, 50.2 KB on `APM`).** `APM` is also the slowest warm tab open at 215 ms (tab-level warm time across its 4 reads). In the 14-day live `state.tabOpens` log (132 opens), 8 opens matched a server RPC time, with `For you :: apm.supervisor.summary` slowest at 294.8 ms p50 and 395.9 ms p90 (`n=2`).
5. **At `loadavg 1.36, 1.26, 1.30` to `1.77, 1.35, 1.33` (`n=5`), `apm-flow status` has a median wall time of 734 ms and `apm-flow config` has a median of 239 ms.** `status` loads all 6,889 historical runs and reads `decisions/` twice. Separate component estimates for `apm-flow test` host start-up sum to ~258 ms before slot acquisition (`141 ms` CLI boot at `n=5`, `loadavg 1.36 -> 1.77` plus `117 ms` cold handler setup at `loadavg 1.17, 2.65, 2.28`). One `apm-flow stats` run took 13.1 s (`n=1`, `loadavg 1.17 -> 1.14`) because `readClaude` and `readCodex` re-parse every recent transcript from disk.

---

## 2. Evidence

### 2.1 Engine tick step times

Data sources: three `apm-flow engine status --json` snapshots paired with `uptime` host load average (`n=1` per tick), `apm-flow stats --flow` (829 PRs over 30 days), and `workflow/lib/engine/tick.mjs:649-656,851`. Live state at measurement: 6,887 to 6,889 total runs, 482 decisions, 1,164 signals, 909 review records.

Observed ticks paired with `uptime` host load average (12 CPUs):

| Tick type | Sample count (`n`) | Host loadavg (1m, 5m, 15m) | Elapsed tick wall time | Top 3 slowest steps (step wall time) |
|---|---:|---|---:|---|
| Idle tick 1 (0 `gh` calls, no spawn) | 1 | `1.39, 1.74, 1.56` | 1,598 ms | `activity` (243 ms), `merge-queue` (146 ms), `dispatch-order` (136 ms) |
| Idle tick 2 (0 `gh` calls, no spawn) | 1 | `1.22, 2.74, 2.30` | 1,613 ms | `activity` (207 ms), `merge-queue` (152 ms), `dispatch-order` (141 ms) |
| Snapshot refresh tick (1 `gh` call, no spawn) | 1 | `1.04, 2.53, 2.24` | 3,603 ms | `snapshot` (1,865 ms), `activity` (259 ms), `merge-queue` (155 ms) |

Detailed per-step wall times from the three paired JSON health records (each step total includes all work inside that step, not only event or decision reads):

| Step | Idle tick 1 (`loadavg 1.39`) | Idle tick 2 (`loadavg 1.22`) | Snapshot tick (`loadavg 1.04`) | Root cause in code |
|---|---:|---:|---:|---|
| `snapshot` | 0 ms | 1 ms | 1,865 ms | Single GitHub GraphQL query (`workflow/lib/engine/snapshot.mjs:157-207`) |
| `activity` | 243 ms | 207 ms | 259 ms | Full `activityInventory` stat scan, 3 `fsync` calls, and `reconcileHot` on every tick (`workflow/lib/engine/state/activity.mjs:36-45,555-561`) |
| `merge-queue` | 146 ms | 152 ms | 155 ms | Calls `events.read({ kind: "supervisor.approve" })` with no `since` (`workflow/lib/engine/merge-queue.mjs:349`) |
| `dispatch-order` | 136 ms | 141 ms | 146 ms | When `dispatch.backlog.enabled` is true (`workflow/lib/engine/queue.mjs:139`), calls `backlogSkip`, which runs `events.read({ kind: "backlog.promote" })` with no `since` (`queue.mjs:106`) |
| `backlog` | 128 ms | 132 ms | 135 ms | When `dispatch.backlog.enabled` is true and free implementer slots exist (`workflow/lib/engine/queue.mjs:383-385`), calls `backlogSkip` a second time in the same tick (`queue.mjs:106`) |
| `stall-decisions` | 114 ms | 119 ms | 129 ms | Repeated uncached `allDecisions` / `openDecisions` reads over 482 files (`workflow/lib/engine/stalled.mjs:241-258`) |
| `approvals` | 99 ms | 105 ms | 106 ms | Calls `events.read({ kind: "supervisor.approve" })` with no `since` (`workflow/lib/engine/approvals.mjs:84`), and `hasApproval` (`approvals.mjs:91`) calls `events.read({ kind: "approval" })` with no `since` once per qualifying PR |
| `asks` | 77 ms | 83 ms | 86 ms | Repeated uncached `decisions` directory reads (`workflow/lib/engine/state/common.mjs:280`) |
| `quota-waits` | 57 ms | 56 ms | 61 ms | Repeated uncached `decisions` directory reads |
| `rule-gap-decisions` | 49 ms | 51 ms | 53 ms | Event reads plus legacy fallback `events.read({ kind: "permission" })` (`workflow/lib/engine/rule-gaps.mjs:59`) |
| `signals-settle` | 41 ms | 42 ms | 44 ms | Reads all 1,164 signal JSON files (`workflow/lib/engine/signals.mjs:42-64`) |
| `fill` | 36 ms | 37 ms | 40 ms | Queue check when no new agent starts (`workflow/lib/engine/queue.mjs:153-360`) |

Paired alternating measurement of the synchronous `events.read` call on live state (`n=5` alternating pairs, host load average `1.36, 1.26, 1.30` before and after):
- `st.events.read({ kind: "backlog.promote" })` (no `since`): **p50 110 ms** (runs: 116, 110, 106, 105, 110 ms).
- `st.events.read({ kind: "backlog.promote", since: snap.at })`: **p50 1 ms** (runs: 1, 1, 1, 1, 1 ms).

**Concrete case:** Because `workflow/lib/engine/tick.mjs:649-656` yields via `setImmediate` before each step, heartbeats can run between steps rather than waiting for the full 1,598 to 1,613 ms elapsed idle tick. Each unbounded synchronous `events.read` call measured 110 ms p50 (`n=5`), and cumulative local disk work keeps observed idle tick duration around 1.6 s, delaying the start of the next tick's `broker` pass and work dispatch under load.

From `apm-flow stats --flow` (829 PRs, 1,986 implementer turns over 30 days, historical log): first handover to first verifier start has p50 1.9 min and p90 16.9 min.

Already covered by closed issues: per-tick `runs` caching (#1165) and event-loop yields with per-step timers (#1168).

---

### 2.2 `gh` calls per tick and per run

Data sources: `workflow/lib/github.mjs:37-62,123-135`, `engine.json` `gh` meter and `rateLimit`, and `gh api rate_limit` (`n=1` read).

Measured rate-limit usage:
- `gh api rate_limit` (user token): `core` 45 / 5,000 used (4,955 remaining), `graphql` 40 / 5,000 used (4,960 remaining), `search` 0 / 30 used.
- `engine.json` `rateLimit` (GitHub App token): `limit` 5,000, `remaining` 4,260 to 4,517, `cost` 30 GraphQL points per snapshot refresh.
- Steady-state tick (snapshot age under max age, `n=2`, `loadavg 1.39` and `1.22`): **0 calls, 0 ms**.
- Snapshot-refresh tick (`n=1`, `loadavg 1.04, 2.53, 2.24`): **1 `api graphql` call, 1,860 ms, 30 GraphQL points**. At one refresh per minute, snapshots use ~1,800 points/hour (36% of the 5,000/hour App budget).

Per-run and per-action `gh` call patterns found in code:

| Call site | Path and exact call count | Repeat / batch candidate |
|---|---|---|
| `workflow/lib/engine/admit.mjs:458-518` | **With a snapshot:** 0 `gh` calls because `fill` passes `gh: null` (`workflow/lib/engine/queue.mjs:255`). **Live fallback (no snapshot):** `pulls/<pr>` (if PR job), `issues/<n>`, `dependencies/blocked_by`, **1 call per dependency** (`issues/<dep>` for each of `D` dependencies at `:480-487`), `openIssues` (if parked check runs), `issueItems` (if new implementer), and 1 GraphQL node query for `lastEditedAt` — scaling as `3 + D` to `6 + D` calls. | Batch live-fallback issue, dependency, and `lastEditedAt` reads into one GraphQL query. |
| `workflow/lib/engine/publisher.mjs:84,159,186,191,210` | `pr list --state open --limit 200`, `pr view --json isDraft`, and `issues/<n>` (sometimes twice for one issue). | Reuse fresh snapshot open PRs and cache `issues/<n>` within one publish pass. |
| `workflow/lib/engine/merge.mjs:189-225,474,794-885` | **Engine tick (`mergeStep`, `:794-840`):** 0 `gh` calls for candidates that fail `mergeGate` on a complete snapshot. Only when `pr.complete === false` does it call `issueItems`. A passing candidate adds `compare` (`behindBy`, `:189`), optional `commits` + `compare` (`isSyncCommit`, `:198-202`), and `pr merge` (`:703`). **Manual `mergeNow` (`:845-885`):** `pr view` (`:876`) + `prItems` (3 REST calls) + 1 `issues/<k>` per linked issue (`:852`) + `issueItems` (`:865`). **Post-merge cleanup (`:218-224,474`):** `pr view`, plus paginated `pulls/<pr>/files` (`:221`) only when `changedFiles > 100`, plus `issues/<n>` (`:474`) before closing. | Batch `mergeNow` PR and linked-issue reads into one GraphQL query, and reuse `prItems` comments instead of re-calling `issueItems`. |
| `workflow/lib/engine/handback-check.mjs:38-53` | **Issue number:** 2 calls (`issues/<n>` + `pr list --head`). **PR number:** 3 calls (`issues/<n>` + `pr view` + linked `issues/<issueNo>`). The two PR lookups are mutually exclusive. | Combine target resolution into one GraphQL query. |
| `workflow/lib/github.mjs:123-128` (`prItems`) | 3 separate paginated REST calls (`issues/<n>/comments`, `pulls/<n>/reviews`, `pulls/<n>/comments`). | Replace fallback with one GraphQL query when snapshot lacks a complete PR. |
| `workflow/lib/github.mjs:131-135` (`setState`) | Always runs `gh api repos/{owner}/{repo}/issues/<n>` before `POST`/`DELETE` labels. | Skip pre-read when caller passes known labels from a fresh snapshot or earlier read. |

**Concrete case:** When a tick runs without a snapshot or handles multiple publish, merge, or handback actions under 5 implementers plus reviewers and verifiers, each action spawns serial `gh` child processes (2 to `6 + D` calls per action), adding tick latency and extra REST API usage.

---

### 2.3 Board view open times, first-push sizes, and slowest RPCs

Data sources:
- Board tab benchmark (`npm run bench:tabs`, `n=5` runs per tab, cold = new process, warm = second open in same process, tree `0d8d648b`, host load average `1.36, 1.26, 1.30` on 12 CPUs measured immediately after the benchmark, measuring real RPC answers and first subscription events).
- Historical passive tab-open log (`apm-flow stats --tabs` and `state.tabOpens.list`, 14-day window, 132 recorded opens). `server/tab-opens.ts` does not record host load average.
- Deterministic raw CLI JSON output sizes (`apm-flow engine panel --live --part <part> --json` and `apm-flow engine line --at <now> --json`).

#### Board benchmark: open times, RPC answers, and first subscription events (`npm run bench:tabs`, `n=5`, `loadavg 1.36, 1.26, 1.30`)

| Tab | Cold tab p50 | Warm tab p50 | Slowest cold read | Total bytes (UTF-8 JSON) | Breakdown (RPC answers and first subscription events) |
|---|---:|---:|---|---:|---|
| For you | 899 ms | 12 ms | `boardPrs` (899 ms) | 4.1 KB | `boardPrs` 1.5 KB, `runsFeed` 1.1 KB, `runtimeFeed` 1.1 KB, `boardPrPreview` 214 B, `supervisorSummary` 200 B |
| Shell | 771 ms | 1 ms | `sidebarSummary` (771 ms) | 35.6 KB | `forYouFeed` (first event) **27.2 KB**, `engineStatus` (first event) **7.3 KB**, `inbox` 731 B, `sidebarSummary` 287 B, `whoami` 32 B |
| Tasks | 735 ms | 4 ms | `boardPrs` (735 ms) | 47.6 KB | `boardIssues` **24.0 KB**, `boardIssuePreview` **19.8 KB**, `boardPrs` 1.5 KB, `runsFeed` 1.1 KB, `runtimeFeed` 1.1 KB, `boardPrPreview` 214 B (first content 10 ms) |
| About | 665 ms | 0 ms | `repoWorkflows` (665 ms) | 2.7 KB | `repoWorkflows` 2.7 KB |
| APM | 613 ms | **215 ms** | `runsPage` (613 ms) | **52.4 KB** | `runsPage` (answer) **50.2 KB**, `runsFeed` 1.1 KB, `runtimeFeed` 1.1 KB, `attentionPage` 52 B |
| Agents | 375 ms | 2 ms | `runtimeFeed` (375 ms) | 31.8 KB | `lineAt` (answer) **29.7 KB**, `runsFeed` 1.1 KB, `runtimeFeed` 1.1 KB |
| APM permissions | 366 ms | 19 ms | `permissionsGet` (366 ms) | 44.0 KB | `permissionsGet` **44.0 KB** |
| APM config | 349 ms | 16 ms | `configGet` (349 ms) | 24.3 KB | `configGet` **24.3 KB** |
| Docs | 68 ms | 42 ms | `docsList` (68 ms) | 2.6 KB | `docsList` 2.6 KB |
| Stats | 25 ms | 15 ms | `agentStats` (25 ms) | 10.2 KB | `agentStats` 10.2 KB, `statsCheckouts` 94 B |

Note: `npm run bench:tabs` records per-read timings for the cold pass and tab-level total time for the warm pass. For `APM`, `runsPage` is the slowest cold read (613 ms) and the largest single RPC payload (50.2 KB), while the 215 ms warm time is the tab-level warm open time across all 4 `APM` reads (`runsFeed`, `runtimeFeed`, `attentionPage`, `runsPage`).

#### Historical live tab open times and matched RPCs (`state.tabOpens`, 14-day window, 132 opens)

`index.server.ts:99` times request RPCs via `rpcTimings.time` and excludes subscriptions (`apm.for-you`, `apm.line.changed`, `apm.status`, `apm.inbox`, `apm.runs`, `apm.runtime`, `apm.sidebar`). `shared/tab-opens.mjs:80-105` reports the slowest matched RPC per open and counts matched opens in `serverOpens`.

| Tab | Opens | Total p50 | Total p90 | Matched `serverOpens` | Server RPC p50 | Server RPC p90 | Cold / Warm | Kept / Live |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| For you | 79 | 230 ms | 801 ms | 3 / 79 | 294.8 ms | 395.9 ms | 9 / 70 | 69 / 10 |
| Tasks | 19 | 177 ms | 561 ms | 1 / 19 | 1.1 ms | 1.1 ms | 6 / 13 | 14 / 5 |
| Agents · Full flow | 17 | 182 ms | 2,672 ms | 0 / 17 | unknown | unknown | 4 / 13 | 17 / 0 |
| APM | 7 | 117 ms | 911 ms | 0 / 7 | unknown | unknown | 4 / 3 | 7 / 0 |
| Stats | 4 | 338 ms | 580 ms | 2 / 4 | 27.0 ms | 62.7 ms | 3 / 1 | 0 / 4 |
| Docs | 3 | 442 ms | 656 ms | 2 / 3 | 45.4 ms | 90.7 ms | 3 / 0 | 0 / 3 |
| Agents · Lite | 2 | 130 ms | 143 ms | 0 / 2 | unknown | unknown | 1 / 1 | 2 / 0 |

Individual matched RPC server times from the 132 historical records (small sample sizes, `n=1` to `n=3`):

| Tab :: RPC name | Matched samples (`n`) | Server p50 | Server p90 | Max |
|---|---:|---:|---:|---:|
| `For you :: apm.supervisor.summary` | 2 | **294.8 ms** | **395.9 ms** | 395.9 ms |
| `Docs :: apm.docs.list` | 2 | 45.4 ms | 90.7 ms | 90.7 ms |
| `Stats :: apm.stats` | 2 | 27.0 ms | 32.6 ms | 32.6 ms |
| `Stats :: apm.stats.checkouts` | 2 | 25.9 ms | 62.7 ms | 62.7 ms |
| `For you :: apm.prs.preview` | 3 | 23.3 ms | 44.7 ms | 44.7 ms |
| `For you :: apm.prs` | 3 | 20.3 ms | 39.1 ms | 39.1 ms |
| `Tasks :: apm.issues.preview` | 1 | 1.1 ms | 1.1 ms | 1.1 ms |

Raw CLI output sizes (not board wire payloads): `apm-flow engine line --at <now> --json` prints **1,300,811 bytes** because `workflow/lib/engine/reads.mjs:25,158-171` pretty-prints the full line. In contrast, the board reads the hot projection through `apm.line.at` (`server/line.ts:86-140`, **29.7 KB** in `bench:tabs`), and its `apm.line.changed` subscription sends only a small change notice when the file identity moves (`server/apm.ts:569-590`). For `Agents · Full flow`, the 14-day log records `serverOpens: 0` and `kept: 17, live: 0`, so it does not establish whether server work or client rendering caused the 2,672 ms p90. Raw CLI panel part outputs: `inbox` 58,159 B, `status` 50,975 B, `runs` 14,788 B, `sidebar` 1,793 B, `runtime` 1,525 B. The board compacts these before push (#2158).

Slowest board RPCs and causes:
1. **`runsPage` (`APM` tab, 50.2 KB, 613 ms cold in `bench:tabs`, `n=5`) and `APM` warm open (215 ms tab-level warm p50):** `runsPage` is the largest single RPC answer and slowest cold read on `APM`, and `APM` is the slowest warm tab open in `bench:tabs` (every other tab except `Docs` at 42 ms opens warm in 0 to 19 ms).
2. **`boardPrs` (`For you` 899 ms cold, `Tasks` 735 ms cold, `n=5` in `bench:tabs`) and `forYouFeed` (27.2 KB first event in `Shell`):** `boardPrs` is the slowest cold read on `For you` and `Tasks`, and `forYouFeed` remains 27.2 KB even after #2158 compaction.
3. **`apm.supervisor.summary` (294.8 ms p50, 395.9 ms p90 in the `n=2` matched live `For you` opens):** `server/stats.ts:402-403` spawns a fresh `apm-flow supervisor summary --json` Node process on every uncached call instead of using the warm worker or reading in-process.

**Concrete case:** In `npm run bench:tabs` (`n=5`), opening `APM` cold transfers 50.2 KB for `runsPage` (613 ms) and opening `APM` warm takes 215 ms tab-level. In live opens, uncached `apm.supervisor.summary` calls spawn a fresh CLI subprocess (`294.8` to `395.9 ms` across the 2 matched opens).

Already covered by closed issues: board open/load epic (#929), warm panel worker (#1347), `server/agents.ts` mtime cache (#1348), Stats tab cold open (#1584), tab-open instrumentation (#1962, #2408), show last data first (#2137), slim first events and shared shell feeds (#2138, #2144, #2156), compact `inbox`, `runs`, `For you`, and `runtime` events (#2158), and PR summary Agents section waiting 4 s on `apm-flow stats` (#2409).

---

### 2.4 CLI command wall times

Data sources: timed runs of `node bin/apm-flow.mjs <args>` (`n=5`, host load average `1.36, 1.26, 1.30` before and `1.77, 1.35, 1.33` after on 12 CPUs), one `apm-flow stats` run (`n=1`, host load average `1.17, 2.65, 2.28` before and `1.14, 2.60, 2.26` after), and separate in-process `test` handler setup timings (`n=5`, host load average `1.17, 2.65, 2.28` before and after) of `workflow/lib/cli-kit.mjs` and `workflow/lib/cli/local.mjs:242-259`.

| Command | Sample count (`n`) | Host loadavg (before -> after) | Median p50 | Runs | Output size | Primary cost |
|---|---:|---|---:|---|---:|---|
| `apm-flow status` | 5 | `1.36, 1.26, 1.30` -> `1.77, 1.35, 1.33` | **734 ms** | 782, 750, 734, 729, 722 ms | 5,617 B | `listEngineRuns(dir)` (`workflow/lib/cli/work.mjs:109`) reads all 6,889 runs, and `openDecisions(dir)` (`:112,122`) reads all 482 decision files twice. |
| `apm-flow status --fast` | 5 | `1.36, 1.26, 1.30` -> `1.77, 1.35, 1.33` | **748 ms** | 747, 748, 748, 758, 795 ms | 5,618 B | Same local disk scans as `status` (`--fast` only skips unanswered check). |
| `apm-flow config` | 5 | `1.36, 1.26, 1.30` -> `1.77, 1.35, 1.33` | **239 ms** | 234, 225, 242, 243, 239 ms | 10,333 B | Node boot, `git` calls, and YAML parse and stringify (`workflow/lib/cli/config.mjs:14-48`). |
| `apm-flow config --json` | 5 | `1.36, 1.26, 1.30` -> `1.77, 1.35, 1.33` | **228 ms** | 227, 228, 221, 243, 253 ms | 14,026 B | Same boot and config load without YAML stringify. |
| `apm-flow test --help` | 5 | `1.36, 1.26, 1.30` -> `1.77, 1.35, 1.33` | **141 ms** | 142, 139, 141, 140, 141 ms | 752 B | Node boot + `cli.mjs` arg check (exits at `bin/cli.mjs:45-47` before loading the `test` handler). |
| `apm-flow stats` | 1 | `1.17, 2.65, 2.28` -> `1.14, 2.60, 2.26` | **13,128 ms** | 13,128 ms | 12,728 B | Full re-scan and JSON parse of all recent Claude and Codex session `.jsonl` files (`workflow/lib/stats.mjs:283-306,377-407`). |

Why `apm-flow status` is the slowest frequent agent command:
- `workflow/lib/cli/work.mjs:109` calls `listEngineRuns(dir)`, reading all 6,889 runs across day folders and archives even though `status` only prints live runs (`ACTIVE_STATES` + `suspended`) and attention runs.
- `workflow/lib/cli/work.mjs:112` and `:122` call `engineDecisions.openDecisions(dir)` twice, reading all 482 files in `decisions/` twice.

Separate component estimates for `apm-flow test` host start-up (no full test run started during measurement, and timing stopped before `runTest` and `acquireSlot` in `workflow/lib/test-slot.mjs:330-340`):
- CLI boot + arg check (`apm-flow test --help`, exits at `bin/cli.mjs:45-47`): **p50 141 ms** (`n=5`, range 139 to 142 ms, `loadavg 1.36, 1.26, 1.30` -> `1.77, 1.35, 1.33`).
- In-process handler setup (`workflow/lib/cli/local.mjs:242-259`, `n=5`, `loadavg 1.17, 2.65, 2.28` before and after): first cold call took **117 ms** (`repoRoot` 14 ms + `loadConfig(root, { fromBase: true })` 103 ms + `containerSettings` 0 ms). Calls 2 to 5 hit the per-process cache (#1557) in 1 to 2 ms (runs: `117, 2, 2, 1, 1 ms`).
- Combined pre-slot estimate for a fresh `apm-flow test` process (sum of the two separate measurements): **~258 ms**, excluding module import overhead for `cli-kit` / `test-slot`, `prepareDir` / `acquireSlot` (`workflow/lib/test-slot.mjs:330-340`), and any 500 ms slot-wait polling (`test-slot.mjs:23,207-216`) when all `testSlots` are busy.
- Container-mode start-up (`workflow/lib/test-container.mjs:92-120`: `tar` copy + `npm ci` inside Docker) is already tracked in open issues **#2268**, **#2270**, and **#2323**.

Already covered by issues:
- **Open issues:** host vs container test runner comparison and `fseventsd` load (#2268, #2270, #2323).
- **Closed issues:** per-process git and config cache (#1557) and unbounded Node compile cache during tests (#2259).

---

### 2.5 Unbounded state files, logs, and whole-file readers

Data sources: `workflow/lib/engine/state/files.mjs`, `workflow/lib/engine/state/common.mjs:279-331`, `workflow/lib/engine/state/index.mjs:67-86`, `workflow/lib/engine/signals.mjs:42-64`, `workflow/lib/cli/local.mjs:263-271`, and `workflow/lib/stats.mjs:283-407,566-603`.

#### Unbounded state files and logs

| Store / file | Current live count | Why it grows with no limit | Code reference |
|---|---:|---|---|
| `signals/` | **1,164 to 1,176 files** (0 acked at breakdown: 1,112 `github`, 51 `merged`, 7 `ready`, 4 `permission`, 2 `engine`) | `expireSignals` only expires `EXPIRING_KINDS` (`run`, `permission`, `merged`, `engine`, `decision`, `quota`). Unacked `github` and `ready` signals never expire, and `pruneSignals` only removes acked files. | `workflow/lib/engine/signals.mjs:42-64` |
| `reviews/pr-*.json` | **909 files** | Zero callers invoke `reviews.remove(...)`. Daily `prune()` never touches `reviews/`. | `workflow/lib/engine/state/files.mjs:56`, `workflow/lib/engine/state/common.mjs:306-331` |
| `supervisor-dead-letters.jsonl` | 2 lines (grows with every dead letter) | Explicitly excluded from `prune` (marked as append-only line file that `prune` never touches). | `workflow/lib/engine/state/files.mjs:60,545-561` |
| `test-runs.jsonl` | Grows with every `apm-flow test` run | Appended by `appendTestRun` with no rotation or retention pruning. | `workflow/lib/cli/local.mjs:263-271` |

#### Whole-file and whole-history readers

| Reader | Scope read on each call | Call frequency and conditions | Code reference |
|---|---|---|---|
| `events.read({ kind })` with no `since` | Every event day file from day 1 (110 ms p50 vs 1 ms with `since`, `n=5`, `loadavg 1.36, 1.26, 1.30`) | `merge-queue` and `approvals` run every tick. `dispatch-order` runs when `backlog.enabled`. `backlog` runs when `backlog.enabled` and free slots exist. `approvals.mjs:91` runs once per qualifying PR. Also called on issue close, merge, rule-gaps, and verifier-loop. | `queue.mjs:106,139,383-385`, `merge-queue.mjs:349`, `approvals.mjs:84,91`, `snapshot.mjs:256`, `merge.mjs:426,728`, `rule-gaps.mjs:59`, `verifier-loop.mjs:143,148` |
| `decisions.open()` -> `decisions.all()` | All 482 decision JSON files | 6+ times per 30 s tick, and twice per `apm-flow status` | `workflow/lib/engine/state/common.mjs:279-280` |
| `signals.all()` | All 1,164 to 1,176 signal JSON files | Every 30 s tick (`signals-settle`) | `workflow/lib/engine/signals.mjs:55,63` |
| `readClaude` / `readCodex` | Every recent `.jsonl` transcript and subagent file | Every `apm-flow stats` run (13,128 ms wall time, `n=1`, `loadavg 1.17 -> 1.14`) | `workflow/lib/stats.mjs:283-306,377-407` |
| `readPermissionStats` via `source.events` (`readMigratedEvents`) | Event day files scanned twice with two distinct lookback windows (`since` for `PERMISSION_KINDS`, `since - MAX_ALLOW_MS` for `supervisor.allow`) | Every `apm-flow stats` run (`readStatsState` passes `source.events`, which calls `readMigratedEvents`, and default `readKinds` is not used on this CLI path) | `workflow/lib/stats.mjs:567-573,596-603`, `workflow/lib/engine/state/files.mjs:478-480` |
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
| 4 | P2 | M | Engine `gh` calls: batch live admission fallback, publisher, merge, and handback reads | `workflow/lib/engine/admit.mjs`, `workflow/lib/engine/publisher.mjs`, `workflow/lib/engine/merge.mjs`, `workflow/lib/engine/handback-check.mjs`, `workflow/lib/github.mjs` | #2446 (`Triage`, `Task`, `Priority:P2`) |
| 5 | P2 | M | Board: eliminate cold `apm.supervisor.summary` subprocess and speed up `APM` tab / `runsPage` | `server/stats.ts`, `server/apm.ts`, `workflow/lib/engine/panel.mjs`, `workflow/lib/engine/reads.mjs` | #2450 (`Triage`, `Task`, `Priority:P2`) |
| 6 | P2 | S | CLI `apm-flow status`: read only live and recent runs and call `openDecisions` once | `workflow/lib/cli/work.mjs`, `workflow/lib/engine/runs.mjs` | #2448 (`Triage`, `Task`, `Priority:P2`) |
| 7 | P2 | M | CLI `apm-flow stats`: cache per-file transcript summaries and combine `source.events` permission reads | `workflow/lib/stats.mjs`, `workflow/lib/engine/state/files.mjs`, `workflow/lib/cli/local.mjs` | #2445 (`Triage`, `Task`, `Priority:P2`) |
