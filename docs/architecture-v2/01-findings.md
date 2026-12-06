# 1. Findings: what breaks today and why

Evidence comes from three places: the issues grouped under epic [#169](https://github.com/Frees0u1/apm/issues/169), a read of the code at `6a45f54`, and this repository's own state directory and watch logs from 2026-12-04 to 2026-12-06. File references are relative to the repository root.

## 1.1 Measured on this machine

| Symptom | Measurement |
|---|---|
| Overseer churn drops work | 14 `overseer claim` takeovers in three days (3 on 12-04, 10 on 12-05, 1 on 12-06). Each one moved `agents.md` to `previous/<ts>/`. The archived ledgers still hold about 35 `running` or `lost` lines that no one tracked afterwards. |
| Verifiers cannot be tracked | 45 verifier lines across all ledgers, **0 with a pid**. They can only turn `lost` after the 240-minute run TTL. |
| The watch is re-armed by hand | 23 watch logs (`/tmp/apm-watch*.log`) between 12:49 and 15:58 local time, one re-arm about every 8 minutes. Two signals fired twice, and one restart collided with a live watch. After the 15:58 wake-up ("fleet hold released") no watch was started again, so nothing was watching. |
| Work stuck at the time of writing | PR #144 in PendingReview with no verdict and no verifier running. Issues #88 and #109 `Working` with planners that reported `planned -> dispatch` at 05:47Z and nothing dispatched since. PRs #164 and #165 approved and waiting for a lander. |
| Slow commands | One `apm-flow status` took **48 s** of wall time. |
| Unstable landing | 9 of 44 lander lines are `needs-user` (about 20 %), mostly post-merge steps refused by the worker permission profile (#161). |
| Config changed by hand | Four manual backups `apm.yml.pre-{split,tiers,identity,claude-only}.backup` plus `config-backups/`: switching run mode means editing YAML. `override.json` is expired since 12-05 and never cleaned. `deferred.txt` is hand-written. The ledger format changed once (two line formats in `previous/`). |
| A stale hook path broke sessions | `~/.claude/settings.json` pointed the overseer guard at `node_modules/paseo-apm/...` after the package was renamed to `apm`. `doctor` did not notice. |

## 1.2 Root causes

The 14 issues are symptoms of five structural gaps.

### R1. No one owns a worker's life

There are four start paths, and each does something different.

| Path | Ledger line | Run id | pid | Gates | Roles |
|---|---|---|---|---|---|
| `apm-flow spawn` (`workflow/lib/spawn.mjs:52-131`) | written by spawn | yes | yes | claim, fleet hold, quota; **no cap** | implement, revise, land only |
| `apm-flow dispatch` (`workflow/lib/dispatch.mjs:294`) | **none** | no | own process | quota, cap on promotion only | implementer, lander |
| Overseer subagent (skill) | `report start` by hand | optional | **never** | manual quota and cap | the only path for verifier and planner |
| Hand-run CLI, `review plan` reviewers | none | no | no | none | anything |

Consequences: there is no `verify` or `plan` phase in `spawn`, verifiers have no pid, the cap is counted differently in each path (`Working` labels vs ledger lines), and model choice, the land quota fallback and rate-limit handling are written twice (`spawn.mjs:76-79` vs `dispatch.mjs:286-292`).

### R2. Run records belong to an overseer session, not to the repository

- `overseer claim` renames `agents.md`, `handled.txt`, `acks/` and `holds/` into `previous/` (`workflow/lib/overseer.mjs:17,110-123`). Workers that are still running, and reports they post later, are no longer tracked; `mergelock` stops seeing them as busy.
- The ledger key is `ref + role`, so a second run of the same role overwrites the first, run id included.
- The heal turns a stale line into `lost -> retry` and drops `run` and `pid` (`workflow/lib/ledger.mjs:96`). A dead pid with no report waits for the full TTL. No watch reason ever reports a `lost` line.

### R3. An LLM runs the event loop

- `apm-flow watch` returns the first wake reason and exits (`workflow/lib/watch.mjs:493-559`). Re-arming it is a sentence in a 34 KB skill. When the overseer's turn ends, the loop ends.
- The ready signal ignores capacity (`watch.mjs:538-556`), and ready issues have no ack key, so with full slots the watch wakes on every restart (#138).
- The close-out checks (ended workers recorded, PendingReview PRs have a verdict or a live verifier, free slots used) exist only as prose.
- The overseer reads many shell results, so it needs a large model and still drifts.

### R4. Delivery depends on the worker's own permissions

- A report reaches the overseer only as a GitHub comment the worker posts itself, through `report post` reading stdin (`dispatch.mjs:167`).
- Read-only agy verifiers cannot run it; CodeBuddy refuses heredocs and pipes in non-interactive mode (#160); some runs have no network or identity (#168).
- `dispatch` posts the report from the process output when the agent did not (`dispatch.mjs:639-642`). `spawn` has no such fallback.
- Eleven distinct loss points are listed in the lifecycle code survey, from an untrusted author login to a `since` window that hides an early comment.

### R5. Policy and config are applied in many places

- **Providers:** two reviewer resolvers disagree (`workflow/lib/review.mjs:67-74` vs `workflow/lib/providers.mjs:140-152`). An empty `review.providers` pulls in every configured provider block, including ones kept only to parse old reports (#162).
- **Permission mode:** one global `dispatch.permissionMode` for every role (`workflow/lib/config.mjs:53`). The overseer typed `--permission-mode plan` for CodeBuddy verifiers, which then could not run any check (#160).
- **Repeated work:** `status`, `pool` and `quota` each rescan GitHub. The watch calls `reportedSince` twice per running line per pass. A quota probe starts a real `claude -p` with a 90 s timeout (`providers.mjs:303-307`).
- **Config:**
  - Run mode lives in YAML comments, hand-written files and chat.
  - `config --json` does not say where a value came from.
  - Validation is hand-written and differs between CLI and board.
  - `setPersonal` writes into a linked worktree and shadows the primary file (`bin/apm-flow.mjs:601`).
  - The board reads only the committed example from GitHub (`server/workflow.ts:147-161`), never the effective settings.
  - Details: [4. Config and runtime state](04-config-and-runtime-state.md).

## 1.3 Why the overseer starts slowly

What the skill makes a new overseer do before its first dispatch (lifecycle survey, `skills/apm-overseer/SKILL.md`):

1. Load the skill (174 lines, 34 KB, one paragraph alone is a screen) and `workflow/spec/states.md`.
2. `apm-flow doctor`: gh calls, git probes, every provider's `--version`, an identity subprocess with a 40 s timeout.
3. `hooks install`, `overseer claim`, `config`.
4. `apm-flow status`: full scan, including the comments of every open issue (48 s measured).
5. `quota --role`/`--start-work`: may launch a provider CLI (up to 90 s for claude, 60 s for agy).
6. `pool`, then `apm-flow model <n> --json` and the comments of every candidate issue, one shell call each (the skill requires one command per call).
7. `spawn` per worker, write `handled.txt`, start `watch`.

Every step reloads config and most rescan GitHub. The time is spent on serial, repeated reads that a resident process would do once per tick.

## 1.4 Issue map

| Issue | Root cause | Addressed in |
|---|---|---|
| #146 watch not re-armed, overseer idle | R3 | [3.5 Engine loop](03-lifecycle-architecture.md#35-engine-loop-and-wake-up) |
| #138 ready signal ignores capacity | R3, R5 | 3.5 |
| #139 stale deferrals | R3, R5 | 3.5, [4.4 Runtime layer](04-config-and-runtime-state.md#44-runtime-layer) |
| #162 claim orphans work, pid-less verifiers, review providers | R1, R2, R5 | [3.2 Run registry](03-lifecycle-architecture.md#32-run-registry), 3.3, 4.3 |
| #133 role guessed in stats | R1 | 3.2 (role is a field of the run) |
| #134 run mode, spoken rules, status page | R5 | 4 |
| #167 workers as Paseo agents | R1, R3 | [3.3 Launcher](03-lifecycle-architecture.md#33-launcher) |
| #160 stdin report post, templates, verifier mode | R4, R5 | [3.4 Delivery](03-lifecycle-architecture.md#34-result-delivery), [3.6 Permissions](03-lifecycle-architecture.md#36-permissions) |
| #168 local message board | R4 | 3.4 |
| #161 post-merge refused | R4, R5 | 3.6, [5.4 Post-merge](05-delivery-plan.md#54-post-merge-decided-option-c) |
| #119 canonical identity check | R5 | 3.6 (preflight) |
| #135 approve without verdict | R5 | [4.6 Board](04-config-and-runtime-state.md#46-board-control-page) |
| #100 why a PR waits in Pending merge | R5 | 4.6 |
| stale hook path | R5 | 3.6 (preflight) |
