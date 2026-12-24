# 9. Quota-wall queueing, automatic session resume, and strict agent-creation governance

> **Historical: superseded by [architecture-v3](../architecture-v3/README.md).** This page is a v2 design record. The current text is in [workflow/spec/](../../workflow/spec/).

Status: **technical proposal and implementation plan, for maintainer review** (2026-12-08). Tracks issue [#248](https://github.com/Frees0u1/apm/issues/248) (including the P0 conversation-preservation addendum from [#189](https://github.com/Frees0u1/apm/issues/189), related to [#229](https://github.com/Frees0u1/apm/issues/229)), and specifies the maintainer's repository-wide security mandate: **tighten all newly created agents' permissions and require explicit maintainer approval for every new agent creation outside initial new-task dispatch**.

---

## 9.0 What this design changes, in one page

Live runs on 2026-12-07 and 2026-12-08 exposed two coupled failure classes across quota handling, session lifecycle, and agent proliferation:

1. **Quota walls still leak into `no_report`, `Blocked`, and manual stalls:**
   - **Unclassified quota signal paths (#189, #196):** In `workflow/lib/engine/tick.mjs` (`reconcile`), `backendError` and `backendFailure` are recorded only when `agent.status === "error"`. Antigravity (`agy`) emits `"Individual quota reached…"` / `"Third-party quota reached…"` in the final assistant message (`turn.text`) while leaving `status === "idle"` and backend error fields `null`. `collect()` (`workflow/lib/engine/delivery.mjs`) does not inspect `turn.text` (or quota-induced `failed` reports), so the run burns 2 report re-asks, becomes `no_report` (or publishes `failed` -> `Blocked` via `BLOCKS = ["needs-user", "failed"]` in `publisher.mjs`), and piles up routine overseer decisions (`d-43..d-48`).
   - **No automatic resume after quota recovery:** PR #235 introduced `suspended`, but `suspendRun()` and `resumeSuspended()` (`workflow/lib/engine/recovery.mjs`) open a manual `Resume` / `Restart` decision on every suspension and refuse to resume until `manualRequested` is set. Maintainer pauses (`apm-flow pause` / board drain) also remain permanently active after quota resets.
2. **Unapproved new-agent creation and over-privileged newly spawned agents:**
   - **Six silent or agent-driven proliferation paths exist today:** (a) `route()` (`tick.mjs`) automatically spawns a replacement Paseo agent via `retryBudget` (default `1`) on `lost`, `no_report`, `failed`, or `retry`; (b) the Overseer LLM answers `apm-flow decide <id> restart` (or `resume`, which silently falls back to `createAgent()` when reuse fails); (c) `launch()` silently falls back to `createAgent()` when `reusableImplementer()` returns `null` during `revise` / `unblock` / profile drift; (d) `briefOverseer()` (`overseer.mjs`) automatically spawns a new Overseer Paseo agent whenever `findOverseer()` returns `null` (causing 57 silent overseer handoffs on 2026-12-07); (e) `KIT_RULES` (`rules.mjs`) auto-allows every `sub_agent` call (`"subagent-review": (u) => u.kind === "sub_agent"`) for `implementer` and `setup`, while `PASEO_CONTROL` exempts `role === "overseer"` from `mcp_paseo_create_agent`; and (f) `unattended-allow` auto-approves unclassified `paseo agent` or nested provider CLI spawns.
   - **First-turn confinement race and wide defaults on new agents:** `createAgent()` (`launch.mjs`) calls `confineWorktree()` *after* `backend.create()` has already launched the agent's first turn; compiled `gh-write` rules grant blanket `Bash(gh api:*)` / `command(gh api)`; `MANIFEST` grants `overseer` `engine retry`, `engine cancel`, `resume`, and unrestricted `override add`; and `paseo.mjs` omits `modeId` when `pickMode()` misses, risking host-default bypass modes.

This proposal resolves both classes under two invariants:

1. **Quota walls are local queue waits (`queued: quota`), never `Blocked` or replacement spawns:** Every confirmed quota failure across all roles and signal paths (create/send errors, structured diagnostics, quota-induced `failed` reports, and sanitized current-turn assistant quota banners) enters `suspended` before re-asking, retry routing, or GitHub publication. The original run, Paseo agent, `providerSessionKey`, worktree, model, thinking, and permission mode persist across restarts and profile changes, and **automatically resume on the original conversation** via a half-open per-pool probe once quota recovers. Maintainer pauses gain `--auto-resume` (default on; `--no-auto-resume` to opt out).
2. **New-task-only automatic creation + hardened new-agent permissions:**
   - **Only initial new-task dispatch** (the first agent for an unstarted issue/stage where no prior agent exists for that `{repo, target, role}` — or first `verifier` per PR head / first `lander` per approved head — plus direct maintainer actions) may call `backend.create()` automatically.
   - **Every other new-agent creation** (retries, dead/archived/incompatible session replacement, profile-mismatch replacement, lander escalation onto a new agent, headless Overseer creation/replacement, in-session subagents, and nested provider CLI spawns) **blocks on an explicit Maintainer-Only Approval Gate** (`maintainerOnly: true`, never delegable to `overseer` and exempt from `unattended-allow`).
   - Newly created agents are pre-confined **before** launch, run in verified non-bypass modes, and inherit tightened Tier 0 invariants, broker-checked `gh api`, and narrowed `MANIFEST` permissions.

---

## 9.1 Unified quota-wall detection across all roles and signal paths

### Four canonical signal sources

Quota classification (`workflow/lib/engine/recovery.mjs`) applies identically to every worker role (`implementer`, `planner`, `verifier`, `lander`, `reviewer`, `setup`) and to `overseer`, regardless of whether `quota.enabled` is on or `usage.json` is fresh:

1. **Backend `create()` errors** (`launch.mjs` `createAgent`, `overseer.mjs` `briefOverseer`).
2. **Backend `send()` / `deliverMessage()` errors** (`recovery.mjs` `resumeSuspended` and `dispatchContinuation`, `delivery.mjs` `collect` re-ask, `overseer.mjs` `briefOverseer`).
3. **Structured turn/agent diagnostics (`turn_failed`, `lastError`, timeline error items):**
   - Fix `reconcile()` (`tick.mjs` L117–121): populate `delivery.backendError` and `delivery.backendFailure` whenever `agent.lastFailure` or `agent.lastError` corresponds to the latest turn, **not** only when `agent.status === "error"`.
   - Fix `viewWithHistoricalFailure()` (`backends/paseo.mjs` L118–132): when `failures` has no live entry after a plugin reload or daemon restart, inspect the tail turn's `error` / error-level `notification` timeline entries even if Paseo reports `agent.status === "idle"`.
4. **Current assistant turn quota-wall banner (`assistantQuotaRejection(target, turn, run, now)`):**
   - Evaluated in `collect()` (`delivery.mjs`) and `briefOverseer()` (`overseer.mjs`) when structured fields are `null` (the #189 failure mode).
   - **Stale-turn exclusion:** Reject immediately if `!turn?.text`, if `stale` holds (`turnKey(turn) === run.delivery?.previousTurn` or `Date.parse(turn.at) < Date.parse(run.delivery?.dispatchedAt)`), or if `turnKey(turn)` was already classified on an earlier suspension (`run.suspension?.failedTurn`).
   - **Quoted/discussion exclusion:** Strip fenced blocks (` ```[\s\S]*?``` `), inline code spans (`` `[^`\n]+` ``), HTML comments (`<!--[\s\S]*?-->`), and Markdown blockquotes (`^\s*>.*$`gm). The banner patterns are anchored to the start of the tested text (no multiline `^`). Test the final paragraph and the final non-empty line, each only if `<= 600` characters, free of diff/code markers, and starting with an anchored provider quota-banner pattern; a pasted line in the middle of a turn never counts, and a banner on the last line of a long turn does (`AGY_LIMIT` for `Individual` / `Third-party quota reached`, Claude `You've hit your … limit`, Codex usage/spend limit banner, CodeBuddy quota output). Ordinary prose discussing quota (for example an agent working on `#248`) or quoting test fixtures never matches.
   - **Quota-induced `failed` report interception:** Before transitioning a run with `found.report` to `reported`, if `found.report.status === "failed"` and `strictQuotaRejection(r.provider, found.report.failure || found.report.summary, at, now)` matches (the text starts with an anchored provider banner; prose that merely mentions quota never does), intercept it as a quota wall rather than publishing `failed` -> `Blocked`.

### Immediate suspension contract

In `collect()` (`delivery.mjs`), move quota evaluation **ahead** of `reportGraceMs`, `reask()`, `no_report`, and `reported` publication for quota-failed reports:

- Transition directly to `suspended` via `suspendRun(engine, r, quota, turn, { autoResume: true })`.
- Record pool cooldown in `quota-rejections.json` (`pool`: `agy:gemini`, `agy:claude-gpt`, or `<target>`, plus `retryAt` from parsed reset window or bounded exponential backoff `min(30m, 2^failures * 1m)`).
- Consume **0** report re-asks (`delivery.asks` unchanged) and **0** `retryBudget`.
- Open **0** routine decisions (neither maintainer nor overseer).
- Write **nothing** to GitHub: never set `Blocked`, never post `apm:report`, and never alter PR labels or `Verdict:*`.

---

## 9.2 Quota queue sub-state (`queued: quota`) and conversation-preserving auto-resume

### Queue sub-state model

A run waiting on quota (`state === "suspended"`) and a job in `queue.json` refused solely for quota expose a normalized `queueReason` object in `runs/<run>.json`, `queue.json`, `apm-flow status`, `apm-flow engine runs`, and `apm-flow engine panel --json`:

```json
{
  "substate": "queued: quota",
  "kind": "quota",
  "pool": "agy:gemini",
  "provider": "agy",
  "observedAt": "2026-12-08T05:10:00Z",
  "retryAt": "2026-12-08T06:42:00Z",
  "resetsAt": "2026-12-08T06:42:00Z",
  "failures": 1,
  "detail": "Individual quota reached · resets in 1h 32m"
}
```

- **GitHub state:** Unchanged (`Working`, `PendingReview`, `PendingDesign`, `Ready`).
- **Board & CLI presentation:**
  - `apm-flow status` and `apm-flow engine runs` display `queued: quota (agy:gemini, resets 14:42)` alongside active/queued items instead of listing the run under errors or `Blocked`.
  - Tasks cards, Reviews cards, and APM Panel run rows render a `queued: quota` pill (`family: "ready"`, `Clock` icon) with `queueReason.detail` in the subtitle/tooltip and keep **Open agent** active so the maintainer can inspect the preserved conversation in Paseo.

### Automatic recovery and single-run pool probing

Routine quota suspensions no longer require `manualRequested` in `resumeSuspended()` (`recovery.mjs`):

1. **Recovery eligibility:** On each tick after `refreshQuota()`, a `suspended` run with `suspension.autoResume !== false` and `!suspension.decisionId` is eligible when:
   - Target is open (`!run.goneAt`), lacks `Manual`, and has no `hold` runtime entry;
   - No active dispatch-wide pause or provider pause covers `run.provider`;
   - Both `quota-rejections.json[hold.pool].retryAt <= now` (or cleared because fresh `usage.json` fetched after `hold.observedAt` shows all windows for `hold.pool` `< pausePercent`) and `usageProviderStatus` reports `hold.pool` available.
2. **Half-open probe per pool:** When `retryAt <= now`, **at most one** eligible `suspended` run per `pool` resumes first (`quotaProbe: hold.pool`), sending the deterministic resume prompt with `messageId(run.run, "quota:" + hold.failures)` (`activeTurnBehavior: "queue"`, deduplicated via `backend.hasMessage`).
   - Sibling `suspended` runs and queued jobs on that `pool` remain `queued: quota` (`detail: "waiting for quota recovery probe"`).
   - When the probe run completes a turn without quota rejection (or transitions to `reported`), `clearQuotaRejection(dir, pool)` removes the pool cooldown so remaining runs on that pool auto-resume on the next tick.
   - If the probe is quota-rejected again, `suspendRun()` increments `failures`, updates `retryAt`, and re-suspends silently without opening a decision.
   - A probe that never ends must not hold its pool for ever: after `PROBE_TIMEOUT_MINUTES` (20) the claim (`run.quotaProbe`) is cleared, `run.quota_probe_expired` is logged, and the next eligible run may probe.

### Multi-provider rules and strict session preservation

| Work state | Multi-provider quota behavior | Session / model rule |
|---|---|---|
| **New unstarted work** (`Ready` or `queue.json` job with no existing conversation) | Admitted as soon as **at least one** candidate provider in `dispatch.roles.<role>` is unpaused and has quota (`admit.mjs` fallback). Engine quota pauses lift per pool as soon as that pool recovers. | Picks first healthy candidate provider and its configured role/size model. |
| **In-flight `suspended` run** (owns a Paseo agent & conversation) | Waits for **its own pool** (`hold.pool` / `run.provider`) to recover. Healthy quota on another provider **never** replaces a suspended conversation or switches its model. | Continues the exact `run`, `backend.agentId`, `providerSessionKey`, `cwd`/`worktree`, `model`, `thinking`, and `permission.mode`. |

**Persistence across restarts and profile changes:**

- `providerSessionKey` (SHA-256 of Paseo's `persistence.sessionId ?? runtimeInfo.sessionId`) is persisted on `runs/<run>.json` as soon as `createAgent()` or the first `reconcile()` sees the agent, alongside `backend`, `cwd`, `worktreeKey`, `provider`, `model`, `thinking`, `permission`, and `sessionPolicy`.
- **Profile change while suspended:** If the active profile changes so `run.provider` is no longer in `dispatch.roles[run.role]` or `sessionPolicy` differs, `resumeSuspended()` **never** creates a replacement agent. It holds the run in `suspended` (`substate: "paused: profile-mismatch"`) and opens a **Maintainer-Only Decision** offering `resume-original` (continue original conversation under its recorded model/provider once security rules still compile), `approve-new-agent` (explicit replacement), or `hold`.
- **Unrecoverable session:** If `backend.status(run.backend)` is missing, `archived`, `closed`, `sessionKey !== run.providerSessionKey`, `modeId` changed, or (for `verifier`/`lander`) `pr.headRefOid !== run.targetHead` / approval no longer covers `headRefOid`, `resumeSuspended()` records the exact reason in `suspension.resumeUnavailable` and opens a **Maintainer-Only Agent-Creation Approval Decision** (§9.4). It **never** falls back from `Resume` to `createAgent()`.

---

## 9.3 Maintainer pauses with quota auto-resume and historical migration

### `apm-flow pause` and board auto-resume (`--auto-resume` / `--no-auto-resume`)

Extend `pause` runtime entries (`workflow/lib/config/commands.mjs`, `shared/panel.ts`, `server/apm.ts`, `client/Apm.tsx`):

- **CLI:** `apm-flow pause [--provider <p>] [--now | --no-new] [--auto-resume | --no-auto-resume] [--for <dur> | --until <time>] --reason <text>`.
  - `autoResumeOnQuota` defaults to **`true`** (`--no-auto-resume` opts out).
- **Board UI:** The Pause / Drain / Stop sheet includes a **"Resume automatically when quota recovers"** toggle, checked by default.
- **Arming & transition semantics (preventing premature lift on non-quota pauses):**
  - On `pause` creation, record `autoResumeOnQuota: boolean` and snapshot currently quota-exhausted targets/pools (`usageCheck.over`, active engine quota pauses, `quota-rejections.json` entries with `retryAt > now`, or `suspended` runs' pools) into `quotaTargets: string[]` (`quotaArmed: quotaTargets.length > 0`).
  - While a draining / `--no-new` pause is active, any in-flight run that hits a quota wall appends its `pool` to `pause.quotaTargets` and sets `quotaArmed = true`.
  - **Auto-lift rule (`syncManualQuotaPauses` in `quota.mjs`):** A pause with `autoResumeOnQuota: true` and `quotaArmed: true` automatically lifts once all `quotaTargets` it stopped report confirmed availability (fresh usage `< pausePercent`, or expired cooldown + passed probe; `"usage unknown"` never clears a usage-armed target):
    - Removes the `pause` entry (`by: "engine"`, `reason: "quota recovered"`), logs `{ kind: "engine.auto_resume", pauseId, quotaTargets }` in `events.jsonl`, and applies `--restart-stopped` semantics to any `pause.stopped` runs (resuming unarchived sessions in place; any archived stopped run that would require `backend.create()` routes through the §9.4 Maintainer Approval Gate unless `--now` + `--auto-resume` was explicitly confirmed by the maintainer with pre-authorized restart).
  - A pause with `autoResumeOnQuota: false` (`--no-auto-resume`), or one where `quotaArmed` never became `true` (a manual maintenance pause on a healthy host), stays until the maintainer runs `apm-flow resume` (or `until` expires).

### Historical reconciliation and `Blocked` migration

1. **Run reconciliation (`reconcileHistoricalQuotaRuns`, idempotent on tick startup):**
   - Inspect terminal `no_report` and `failed` runs on still-open issues/PRs where no newer run owns `{role, target}` and no job is queued in `queue.json` for `{role, target}`. A failed GitHub snapshot (`snap` null) reconciles nothing: without it the still-open check cannot run, and a run on a since-closed issue must not be revived.
   - The probe (a `lastTurn` timeline read, sometimes a status) is bounded: a run is looked at at most twice, and only within 24 hours of its end, so an old run cannot cost a timeline read on every tick.
   - If `delivery.backendFailure`, `delivery.backendError`, an anchored provider banner at the start of `result?.failure` or `result?.summary`, or an anchored banner ending `backend.lastTurn(r.backend)` is a confirmed quota rejection and `backend.status(r.backend)` confirms the original Paseo agent is still unarchived with a matching (or unreported) `providerSessionKey`:
     - Transition the run to `suspended` (`autoResume: true`, `quotaReconciledAt: <iso>`), dismiss any open `run:<id>:no_report` / `run:<id>:failed` decision (`ignored-reconciled-quota`) without replaying already-applied decisions, and log `run.quota_reconciled`.
   - A quota-failed report that already reached `reported`/`published` is terminal, so it cannot be suspended: cancel it (`published -> cancelled` is allowed) and requeue the work as a continuation (`requeueStoppedRuns`), dismissing its open `run:<id>:quota:` decisions and logging `run.quota_reconciled` with `requeued: true`.
2. **GitHub `Blocked` restoration (`reconcileQuotaBlockedIssues` + `apm-flow audit`, and the tick after a resume):**
   - The run to judge is the **newest `failed`/`needs-user` report of an implementer, planner or lander**, and the issue is restored only when that run is quota-caused (reconciled, a suspended pool, a structured backend failure, or an anchored provider banner as its one-line summary). A later non-quota `failed`/`needs-user` report keeps the issue `Blocked`.
   - Only the engine's own block is restored: one of those reports must carry a publish outcome of `state: "Blocked"`, otherwise the label was set by hand. A maintainer `<!-- apm:blocked -->` comment also leaves the issue alone.
   - Restore the issue state label to its prior working state (`PendingReview` when an open non-draft agent PR exists, `PendingDesign` for a design draft PR, else `Working`) and record `issue.quota_unblocked`. The tick does this once for the issues in its snapshot after a `suspended` run resumes; `apm-flow audit --fix` still sweeps historical cases. Ambiguous histories remain `Blocked` and are listed by `apm-flow audit` for maintainer review.

---

## 9.4 Agent-creation governance: mandatory maintainer approval outside new-task dispatch

### Central rule: `authorizeAgentCreation()`

Every code path that creates a new agent — `backend.create()` in the engine and `sub_agent` / CLI / MCP agent spawns inside running sessions — is governed by one rule:

> **Automatic agent creation is permitted ONLY for initial new-task dispatch. Every replacement, retry, recovery fallback, escalation onto a new agent, headless Overseer creation/replacement, or agent-initiated subagent/CLI spawn requires explicit Maintainer approval.**

### Complete classification of agent creation paths

| # | Path | Code location | Classification | Auto-create allowed? | New behavior |
|---|---|---|---|---|---|
| 1 | First `implementer` or `planner` on a `Ready` issue (no prior run with an agent for `{repo, issue, role}`) | `queue.mjs` `fill` -> `launch.mjs` `launch` | **New task dispatch** | **Yes** | Proceeds through `admit()` and pre-confined `createAgent()`. |
| 2 | First `verifier` for an unverified `{pr, headRefOid}`, or first `lander` for a maintainer-approved `{pr, approvalSha}` | `delivery.mjs` `pendingReviewJobs`, `tick.mjs` `maintainerJobs` / `route` | **New stage task dispatch** | **Yes** | One agent per distinct `{pr, headRefOid}` verification or `{pr, approvalSha}` landing. Retrying the *same* head after failure/timeout is **not** a new task (row 6). |
| 3 | Maintainer **New request** draft or maintainer manual `Start now` / `apm-flow start --by <maintainer>` on unstarted work | `server/intake.ts`, `server/apm.ts` | **Maintainer-initiated task** | **Yes** | Direct authenticated maintainer action. |
| 4 | Follow-up `implementer` phase (`revise`, `design-ok`, `Blocked` reply) when `reusableImplementer()` succeeds | `launch.mjs` `launch` -> `dispatchContinuation` | **Existing session reuse** (0 new agents) | **Yes** (`send`) | Continues in the retained Paseo agent with a new `run` ID and outbox. |
| 5 | Follow-up `implementer` phase when a prior implementer agent existed for `#issue` but `reusableImplementer()` is `null` (archived, missing, branch/policy mismatch) | `launch.mjs` `launch` | **Replacement agent creation** | **No** | Do **not** fall through to `createAgent()`. Enter `awaiting_approval` and open a Maintainer-Only `agent-create` decision naming `priorAgentId` and mismatch reason. |
| 6 | Any run ending in `lost`, `no_report`, `failed`, verifier timeout, or `status: "retry"` | `tick.mjs` `route` (L438–454) | **Retry / replacement creation** | **No** | Retire automatic `createAgent()` retries (`retryBudget` never spawns a new agent). If original agent is intact, offer `resume` (same session); creating a new agent requires Maintainer approval. |
| 7 | `suspended` run whose original agent/session is missing, archived, mode-changed, head-changed, or profile-incompatible | `recovery.mjs` `resumeSuspended` (L175–223) | **Unrecoverable session replacement** | **No** | Keep `suspended`, record `resumeUnavailable`, and open a Maintainer-Only `agent-create` decision. Remove silent `resumeCreate` fallback. |
| 8 | Light-tier `lander` reporting `escalate` (>5 conflicted files) | `tick.mjs` `route` (L421–437) | **Escalated new agent** | **No** | Do not auto-spawn a second lander agent; open a Maintainer-Only `agent-create` decision (`approve-escalated-lander` vs `manual`) naming the conflicted files. |
| 9 | Headless `overseer` creation or replacement when `findOverseer()` returns `null` | `overseer.mjs` `briefOverseer` (L293–311) | **Overseer agent creation** | **No** | Never auto-create in `briefOverseer()`. First creation requires maintainer **Start overseer**; if a prior `overseer.json` `agent.agentId` goes unavailable, set state `overseer-missing` and request Maintainer approval before creating a replacement. |
| 10 | In-session subagent / workflow / swarm tools (`Agent`, `Task`, `invoke_subagent`, `define_subagent`, `run_workflow`, `swarm`, `spawn_agent`) | `broker.mjs`, `rules.mjs` (`KIT_RULES`) | **Agent-initiated child agent** | **No** | Remove `"subagent-review"` from `KIT_RULES` `allow`. `implementer`/`setup` -> **`ask`** (maintainer approval per spawn or explicit maintainer grant); all other roles -> **`deny`**. Exempt from `unattended-allow`. |
| 11 | Paseo control MCP (`mcp_paseo_create_agent`, etc.), `paseo agent *` CLI, or nested provider CLIs (`claude`, `codex`, `agy`, `opencode`, `gemini`, `codebuddy`) | `rules.mjs`, `broker.mjs`, `policy.mjs` | **Out-of-band agent spawn** | **No** | Paseo control MCP & `paseo agent/workspace/daemon` CLI -> **Tier 0 `deny` for ALL roles (including `overseer`)**. Nested provider CLIs -> **`ask`** for `implementer`/`setup` (exempt from `unattended-allow`), **`deny`** for all other roles. |

### Enforcing Maintainer-Only approval (`awaiting_approval` & `maintainerOnly: true`)

1. **Run state `awaiting_approval`:**
   - Added to `runs.mjs` (`OWNING_STATES` includes `awaiting_approval`, `ACTIVE_STATES` does not): owns `{role, target}` so duplicate jobs are not queued, consumes **no** role capacity slot, and transitions to `starting` -> `running` only after an authenticated maintainer decision (`approve-create-agent`), or to `cancelled` on `cancel`.
2. **Non-delegable `agent-create` decisions (`decisions.mjs`, `manifest.mjs`, `rules.mjs`, `tick.mjs`):**
   - Every decision that can trigger `backend.create()` carries `kind: "agent-create"`, `maintainerOnly: true`, `notifyOverseer: false`, `priorAgentId`, and `reason`.
   - **Three-layer enforcement so no agent (including `overseer`) can self-approve:**
     1. **Tier 0 broker invariant (`invariant:maintainer-only-decision`):** Any `apm-flow decide` shell call from an agent role whose option is `restart`, `approve-create-agent`, `approve-escalated-lander`, or `approve-create-overseer` (or targeting a `maintainerOnly` decision file) is **Tier 0 `deny`**.
     2. **CLI guard (`bin/apm-flow.mjs` `case "decide"`):** Refuses `maintainerOnly` decisions when `process.env.PASEO_AGENT_ID` is set or when `--by` is not in `config.maintainers` (when configured).
     3. **Engine application guard (`tick.mjs` `route`):** Before executing `createAgent()` from an answered `agent-create` decision, verifies `decision.answer.fromAgent !== true` and `isMaintainer(decision.answer.by, engine.config.maintainers)`.

---

## 9.5 Comprehensive permission tightening for newly created agents

Every newly created agent (whether for initial new-task dispatch or after maintainer approval) receives seven defense-in-depth tightenings:

1. **Pre-launch worktree confinement (eliminating the first-turn race):**
   - Refactor `createAgent()` (`launch.mjs`) and `paseoBackend.create()` (`backends/paseo.mjs`): when reusing an existing workspace (`reused.workspaceDirectory`) or preparing a worktree directory, write `.claude/settings.local.json` / `.codebuddy/settings.local.json` (`confineWorktree`) and `.git/info/exclude` (`excludeOutbox`) **before** starting the agent's initial prompt turn. Surface any compilation or file-write error in `problems` and refuse launch on non-empty `compile().problems` instead of swallowing exceptions.
2. **Fail-closed provider permission modes (`policy.mjs`, `backends/paseo.mjs`):**
   - In `paseoBackend.create()`, resolve `modeId` before creation and **refuse** to launch if the resolved or fallback default mode is in `BYPASS_MODES` (`full-access`, `bypassPermissions`, `danger-full-access`).
   - For read-only policies (`read`, `review`, `overseer`), update `modeFor()` / `pickMode()` to prefer `plan` / `read-only` / `safe` modes across **all** providers that expose them (Claude Code, OpenCode, Antigravity, Codex `--sandbox read-only`), never defaulting read-only roles to permissive `auto` when a planning/read-only mode exists.
3. **Expanded Tier 0 hard invariants (`rules.mjs`, `policy.mjs`):**
   - **Remove the `role !== "overseer"` exemption** on `PASEO_CONTROL`: **every** agent role (including `overseer`) is Tier 0 `deny` for `mcp_paseo_(respond_to_permission|cancel_agent|archive_agent|create_agent|fork_agent|reload_agent|update_agent|delete_agent|create_workspace|archive_workspace)`.
   - **Block Paseo CLI & daemon socket/HTTP access in Tier 0:** Deny `paseo (agent|agents|workspace|workspaces|daemon)\b` and guard the entire `~/.paseo/**` directory tree (not just `~/.paseo/local-credential`) in `CREDENTIALS`, `GUARDED`, and `TIER0_TOOL_DENY`.
   - **Block privilege-escalation `apm-flow` commands in Tier 0:** `apm-flow (permissions grant|permissions revoke|runtime allow|engine permission|engine retry)\b` are Tier 0 `deny` for every agent role.
4. **Subagent & nested provider CLI gating + `unattended-allow` exemption (`broker.mjs`, `rules.mjs`):**
   - Normalize `Agent`, `Task`, `invoke_subagent`, `define_subagent`, `run_workflow`, `swarm`, `spawn_agent`, and `detail.type === "sub_agent"` to `kind: "sub_agent"`.
   - Classify shell invocations of `claude`, `codex`, `agy`, `antigravity`, `opencode`, `gemini`, and `codebuddy` (including via `npx` or path prefixes) as capability `spawn-agent`.
   - Replace `allow("subagent-review")` in `KIT_RULES` with `{ match: "spawn-agent", decision: "ask" }` for `implementer` and `setup`, and `deny("spawn-agent")` for `verifier`, `lander`, `reviewer`, `planner`, and `overseer`. Update `apm-polish-pr/SKILL.md` so Round-2 review falls back cleanly to structured self-review if the maintainer denies subagent creation.
   - In `broker.mjs` (`decide()` L282), **never** let `ctx.unattended` (`unattended-allow`) auto-approve `kind === "sub_agent"` or `cap === "spawn-agent"`.
5. **Scoped `gh-write` compilation (`policy.mjs`, `broker.mjs`):**
   - Remove blanket `Bash(gh api:*)` and `command(gh api)` from compiled provider `allow` lists (`TOOL_RULES["gh-write"]`, `AGY_RULES["gh-write"]`), and remove `gh issue close` and `gh pr ready` from non-lander / non-maintainer compiled allowlists.
   - Route mutating `gh api` calls through the `~50 ms` fast-path broker, adding Tier 0 / Tier 2 checks that deny repo/admin/release/merge endpoints (`DELETE`, `/repos/*/*/settings`, `/collaborators`, `/hooks`, `/releases`) and restrict `implementer` issue closure (`only lander closes issues on merge`).
6. **Narrowed `MANIFEST` authority for `overseer` (`manifest.mjs`, `config/commands.mjs`):**
   - Move `resume`, `engine retry`, and `engine cancel` from `OVERSEER` to `NONE` (`admin`, maintainer-only).
   - Move `override add` and `override rm` to `NONE` (maintainer-only), preventing any agent session from mutating `permissions.*`, `dispatch.capacity.*`, `dispatch.providers`, or `quota.*` at runtime.
   - Restrict `apm-flow start` when called from an agent session (`PASEO_AGENT_ID` set): rejects `--force`, rejects `--provider`/`--model` escalation outside profile policy, and routes through `authorizeAgentCreation()` so it can only queue unstarted new tasks.
7. **Grant scoping for agent creation (`broker.mjs` `patternFor`):**
   - If a maintainer clicks **Allow once** on a `sub_agent` or `spawn-agent` permission request, only that single invocation proceeds. **Always allow** on `spawn-agent` requires an explicit repository-scoped, time-bounded grant (default `--for 24h` suggested on the board, never wildcard `*`).

---

## 9.6 Config, state, CLI, and board contracts

```yaml
# Optional run-policy additions in profile / .github/apm.example.yml (shared/config-schema.mjs)
permissions:
  agentCreation:
    # "non-new-task" (default): initial new-task dispatch auto-creates via admit(); every replacement,
    # retry, overseer spawn, or subagent/CLI spawn requires explicit maintainer approval.
    # "all": even initial new-task dispatch waits for maintainer approval before backend.create().
    requireApprovalFor: non-new-task   # enum: non-new-task | all
```

| Surface | Contract |
|---|---|
| `runs/<run>.json` | Adds `"awaiting_approval"` to `RUN_STATES`; persists `providerSessionKey: string \| null`, `queueReason: QueueReason \| null`, `quotaReconciledAt?: string`, and `creationApproval?: { decisionId: string, approvedBy?: string, approvedAt?: string, reason: string }`. |
| `runtime.json` (`pause`) | Adds `autoResumeOnQuota?: boolean` (default `true`), `quotaArmed?: boolean`, `quotaTargets?: string[]`. |
| `decisions/<id>.json` | Adds `kind?: "agent-create" \| "recovery" \| "escalate"`, `maintainerOnly?: boolean`, `priorAgentId?: string \| null`, `reasonCode?: string`. |
| CLI | `apm-flow pause [--auto-resume \| --no-auto-resume]`; `apm-flow status` and `apm-flow engine runs` print `queued: quota (<pool>, resets <time>)` and `awaiting approval (new agent: <reason>)`; `apm-flow audit [--fix]` audits and restores historical quota-only `Blocked` issues. |
| Paseo Board (`client/Apm.tsx`, `shared/panel.ts`, `shared/cards.ts`) | Tasks/Reviews cards & Runs list show `queued: quota` and `awaiting approval · new agent` pills; Pause dialog adds **"Resume automatically when quota recovers"** (checked by default); **Waits on you** renders **New Agent Approval** cards with `priorAgentId` link, reason, **Approve new agent**, **Resume original** (if live), and **Cancel**. |

---

## 9.7 Implementation plan (dependency-ordered slices)

Deliver on one integration branch (or sequential PR slices) in dependency order; update `workflow/spec/` and `docs/` in the slice that changes each behavior:

| Slice | Title & scope | Priority | Size | Depends on | Key files |
|---|---|---|---|---|---|
| **1** | **Unified quota-wall classifier & immediate `suspended` entry (#248, #189):** capture `lastError`/`lastFailure` on `idle` turns; add sanitized non-stale `assistantQuotaRejection` and quota-`failed` report interception before re-asks or `publisher.mjs`; zero re-asks, zero `Blocked`, zero routine decisions across all roles. | Priority:P0 | Size:M | — | `workflow/lib/engine/recovery.mjs`, `delivery.mjs`, `tick.mjs`, `overseer.mjs`, `backends/paseo.mjs`, `publisher.mjs` |
| **2** | **Maintainer-Only Agent-Creation Gate (`authorizeAgentCreation` & `awaiting_approval`):** add `awaiting_approval` run state and `maintainerOnly` `agent-create` decisions; remove silent `createAgent()` from `retryBudget`, `reusableImplementer` fallback, `resumeSuspended` fallback, lander `escalate`, and `briefOverseer`; enforce `PASEO_AGENT_ID` + maintainer-login verification in `decide` and `route`. | Priority:P0 | Size:M | — | `workflow/lib/engine/runs.mjs`, `decisions.mjs`, `tick.mjs`, `recovery.mjs`, `overseer.mjs`, `bin/apm-flow.mjs`, `shared/config-schema.mjs` |
| **3** | **Hardened new-agent permissions & pre-launch confinement:** pre-launch `confineWorktree` before `agents.create`; fail-closed non-bypass `modeId` selection; Tier 0 `PASEO_CONTROL` for all roles (including `overseer`), `~/.paseo/**` guard, `paseo` CLI & self-approval command blocks; `sub_agent` + provider CLI `spawn-agent` -> `ask`/`deny` (exempt from `unattended-allow`); scoped `gh api` brokering; narrowed `MANIFEST` (`resume`, `engine retry`, `engine cancel`, `override add/rm` -> maintainer-only); `apm-polish-pr` fallback. | Priority:P0 | Size:M | #2 | `workflow/lib/rules.mjs`, `broker.mjs`, `policy.mjs`, `manifest.mjs`, `engine/confine.mjs`, `engine/backends/paseo.mjs`, `skills/apm-polish-pr/SKILL.md`, `skills/apm-overseer/SKILL.md` |
| **4** | **Conversation-preserving quota auto-resume & multi-provider pool probing (#248):** persist `providerSessionKey` on creation/reconcile; auto-resume `suspended` runs on pool recovery via single-run `quotaProbe` without `manualRequested`; multi-provider admission for new work without replacing suspended sessions; safe `paused: profile-mismatch` handling. | Priority:P0 | Size:M | #1, #2 | `workflow/lib/engine/recovery.mjs`, `quota.mjs`, `admit.mjs`, `tick.mjs` |
| **5** | **Maintainer pause `--auto-resume` (`--no-auto-resume`) & historical quota reconciliation (#248):** `autoResumeOnQuota` + `quotaArmed`/`quotaTargets` on `pause` entries and `--restart-stopped` lift on quota recovery; idempotent reconciliation of older quota `no_report`/`failed` runs with live sessions; restoration of quota-only `Blocked` issues on recovery and in `apm-flow audit`. | Priority:P1 | Size:M | #1, #4 | `workflow/lib/config/commands.mjs`, `config/runtime.mjs`, `engine/quota.mjs`, `engine/tick.mjs`, `ops.mjs`, `bin/apm-flow.mjs` |
| **6** | **Board & CLI visibility (`queued: quota`, Pause auto-resume toggle, New Agent Approval UI):** `queueReason` in `panel.mjs`, `status`, `engine runs`, `shared/panel.ts`, `shared/cards.ts`; `queued: quota` and `awaiting approval · new agent` chips on Tasks/Reviews/APM panel; Pause sheet auto-resume checkbox; **Waits on you** approval actions. | Priority:P1 | Size:M | #2, #4, #5 | `workflow/lib/engine/panel.mjs`, `cli.mjs`, `shared/panel.ts`, `shared/cards.ts`, `server/apm.ts`, `client/Apm.tsx` |
| **7** | **Specs, docs, doctor checks & end-to-end verification:** update `workflow/spec/{engine,states,permissions,config}.md` + generated schemas, `docs/{workflow,board,overseer,headless-permissions}.md` (leave `CHANGELOG.md` and all `README*` files untouched outside an explicitly requested formal release per `AGENTS.md`); add `doctor` check for unapproved/bypass modes; run full acceptance matrix. | Priority:P1 | Size:S | #1–#6 | `workflow/spec/*.md`, `docs/*.md`, `workflow/lib/doctor.mjs` |

---

## 9.8 Verification and regression test matrix

Every slice ships with unit and integration coverage under `test/`:

- **Quota classification & zero-burn suspension (`test/workflow-engine-delivery.test.mjs`, `test/workflow-engine-paseo.test.mjs`):**
  - Replays #189 (`agy` `"Individual quota reached…"` in `turn.text` with `status: "idle"` and `null` backend errors): enters `suspended` on first collect pass, `asks === 0`, no `no_report`, no decision, issue remains `Working`.
  - Structured `turn_failed`, `lastError` on idle turn, `create()`/`send()` quota errors, and quota-induced `failed` report (#196) never write `Blocked`; works with `quota.enabled: false` and unknown `usage.json`.
  - Stale turns (`turn.at < dispatchedAt`), Markdown blockquotes, fenced code blocks, and prose mentioning quota phrases never trigger false quota suspension.
- **Session preservation, auto-resume & multi-provider isolation (`test/workflow-engine-quota-{detect,suspended,reconcile,cards,pin}.test.mjs`):**
  - Single-pool and multi-pool (`agy:gemini` vs `agy:claude-gpt` vs `claude`) recovery: one probe run resumes on its original `agentId` + `providerSessionKey` + `model`; healthy alternative provider admits new `Ready` work but **never** replaces or model-switches a `suspended` conversation.
  - Persist across engine/daemon restart and profile switch: incompatible profile holds in `suspended` (`paused: profile-mismatch`) instead of spawning a replacement; missing/archived/mutated `sessionKey` or moved PR head halts and opens a Maintainer-Only `agent-create` decision.
  - Manual `apm-flow pause` (default `--auto-resume`) arms on quota exhaustion and lifts with `--restart-stopped` when stopped providers recover; `--no-auto-resume` and non-quota pauses stay manual; historical quota `no_report` runs and quota-only `Blocked` issues reconcile idempotently without duplicate jobs or decision replay.
- **Agent-creation approval gate & new-agent permission confinement (`test/workflow-broker.test.mjs`, `test/workflow-manifest.test.mjs`, `test/workflow-engine-overseer.test.mjs`):**
  - Initial `Ready` dispatch creates 1 pre-confined agent; `lost`/`no_report`/`failed` runs, non-reusable `revise` phases, lander `escalate`, and missing-overseer ticks create **0** agents until an authenticated maintainer (`!PASEO_AGENT_ID`, login in `config.maintainers`) answers the `agent-create` decision; Overseer attempts to run `apm-flow decide <id> restart` or `engine retry` are denied at Tier 0, CLI, and `route()`.
  - `confineWorktree` writes `.claude/settings.local.json` / `.codebuddy/settings.local.json` *before* `agents.create` first turn; `BYPASS_MODES` default is refused; `mcp_paseo_create_agent`, `paseo agent *`, and `~/.paseo/**` are Tier 0 `deny` for **all** roles including `overseer`; `sub_agent` and nested provider CLIs require maintainer `ask` even when `unattended-allow` is active; mutating `gh api` calls hit the broker; `override add/rm` and `resume` are denied to agents.
