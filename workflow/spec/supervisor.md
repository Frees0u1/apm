# Supervisor

The supervisor replaces the legacy `overseer` as the repository-level advisor and unattended operator. The APM engine still owns the deterministic delivery loop (starting, following, and routing every worker); the supervisor responds to engine events, advises on decision cards, and — only in Autopilot — acts within strict unattended gates.

## 1. Three live modes

The supervisor operates in one of three modes:

| Mode | Event delivery | Decisions | Actions | Cost |
|---|---|---|---|---|
| `idle` | None. No event reaches an agent. Any engine-created supervisor agent is archived once. | Wait for the maintainer. | None. | 0 tokens. |
| `copilot` (default) | Advisory events only (open decisions, stalls, blocked issues, pending permissions). | Advises only; engine refuses agent answers. Writes advice directly onto the decision card via `apm-flow decide recommend` in `report.language`. | None. | Low (advisory turns only). |
| `autopilot` | All events (quota pause/resume, idle pool check, permissions, decisions, stalls, PRs awaiting approval, blocked issues). | Answers allowed `stalled` decisions; recommends maintainer-only decisions in `report.language`. | Routine worktree-scoped permissions, allowed stalled decisions, qualified PR approvals, one-time stale-target verifier re-queue. Pauses itself when quota runs out; notifies only for important events. | Active when events occur. |

## 2. Runtime mode switch

The active mode is **runtime state**, stored atomically in `${XDG_STATE_HOME:-~/.local/state}/apm/<owner>-<repo>/supervisor-mode.json` (`{ mode, by, at }`).

- Switching via the APM board (**Engine** header or **APM Settings → Supervisor**), RPC (`apm.supervisor.mode`), or CLI (`apm-flow supervisor mode <idle|copilot|autopilot>`) writes `supervisor-mode.json`, appends a `supervisor.mode` event, and nudges the engine.
- The switch takes effect immediately with no profile save and no restart:
  - Switching to `idle` stops event delivery and archives any engine-created supervisor agent on the very next tick; `apm-flow decide` and `apm-flow decide recommend` from an agent are refused immediately.
  - Leaving `idle` starts event delivery on the next tick.
- When `supervisor-mode.json` is absent, the mode falls back to `supervisor.mode` in config, else legacy `overseer.mode` (`on -> autopilot`, `recommend -> copilot`, `off -> idle`), else `copilot`.

## 3. Event selection, delivery leases, and escalation

The engine's supervisor module (`workflow/lib/engine/supervisor.mjs`) persists its state in `supervisor.json` inside the repository state directory:

- **Selection**: computes deterministic events from live engine state and the GitHub snapshot, keyed by content hash.
  - `quota`: detects provider session quota exhaustion (`pause`) and recovery (`resume`) in `autopilot`.
  - `idle`: detects when candidate issues exist in `PendingPick`/`Backlog` with 0 queued/live runs, free implementer capacity, available quota, and no blockers for 3 minutes (`180s`) in `autopilot`.
  - `permission`: pending permission asks on non-paused work older than `4s`, extracted as safe structured `{ run, request, issue, pr }` facts.
  - `decision`: open decisions on non-paused work.
  - `stall`: active stalls on non-paused work.
  - `review`: PRs awaiting approval in `autopilot` (non-draft, non-`Manual`/`Working`/`Blocked`, full 40-char SHA, no live or queued runs on the PR), keyed by `(pr, head, latestVerifierRun)`.
  - `blocked`: non-`Manual`, non-paused `Blocked` issues.
- **Delivery leases**: `permission` and `review` events are tracked as leases — only disappearance from the live view retires them.
  - Maximum 2 delivery attempts per key, with retry cooldowns (`90s` for `permission`, `150s` for `review`).
  - If an item waits `>= 10m` (`600s`) without delivery, or remains pending after 2 attempts, the engine escalates once (with a `5m` cooldown) to the maintainer via `sendNotify` and records a `supervisor.escalate` event.
- **Stale-target recovery**: in `autopilot`, if a `review` PR's latest recorded verifier passed on `result.head === head` but had a stale `targetHead !== head`, and the PR meets every safety gate (open, complete, `main`, non-fork, green checks, `MERGEABLE`, `REVIEW_REQUIRED`, in merge queue `awaiting-approval`, available provider, not paused/decided/queued/`Manual`/`Blocked`), the engine queues a single `verifier` re-run per `(pr, head)`.

## 4. Autopilot authorization binding and gated commands

Autopilot's elevated capabilities are bound strictly to **the single `agentId` created when the maintainer clicks Autopilot (or Start supervisor) in Paseo** (`supervisor-mode.json` records `authorizedAgentId` via a single-use `authorizePending` handshake):
- Clicking **Autopilot** archives any previous engine-created agent, immediately creates one fresh Autopilot agent, and binds `authorizedAgentId` to it.
- Switching out of `autopilot` immediately clears `authorizedAgentId`.
- If the authorized Autopilot agent dies or is archived, the engine **never** auto-creates a replacement Autopilot agent: it clears `authorizedAgentId`, sends a one-time notification via `sendNotify`, and waits for the maintainer to re-authorize with one click.
- Only that exact `authorizedAgentId` (never an engine auto-created agent or another role) is allowed by the broker and CLI to run two deterministic gated commands:
  1. `apm-flow supervisor allow --role <implementer|planner|reviewer|verifier> --for <dur>` (max `6h`, worker roles only, never `supervisor`, still bounded by Tier-0 hard denies and worktree boundaries).
  2. `apm-flow supervisor approve <pr> --head <40-char-sha>` — deterministic code verifies **every** gate below on live GitHub and APM runs before submitting an `automated review` APPROVE through the maintainer's authenticated `gh` account (never a bot):

1. PR is open, non-draft, non-fork (`isCrossRepository === false`), targets `main`, and carries no `Manual`, `Blocked`, or `Working` label.
2. No unresolved change requests, `mergeable === "MERGEABLE"`, and all required CI checks are green on the exact 40-char `headRefOid`.
3. Latest recorded `verifier` run for the PR has `result.status === "pass"`, all present head fields (`result.head`, `targetHead`) equal `headRefOid`, no live runs exist on the PR, and no newer `implementer` run was admitted at or after the verifier pass.
4. Approval is submitted only through an authenticated maintainer GitHub account whose login is not the PR author, bound to `commit_id === headRefOid`, and explicitly labeled as an `automated review`. Bot self-approval is forbidden.
5. If the maintainer account is unavailable, lacks permission, authored the PR, or any rule forbids approval, the supervisor stops without approving and notifies the maintainer.
6. Merging is never performed by the supervisor; the engine owns every merge.
