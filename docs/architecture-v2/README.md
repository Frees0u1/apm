<p align="center">
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

# APM architecture v2: research report

Status: **proposal, for maintainer review** (2026-12-06). Tracks epic [#169](https://github.com/Frees0u1/apm/issues/169).

Running the delivery loop in December 2026 produced a stream of failures: the overseer idled, work was orphaned after takeovers, verdicts never reached PRs, workers were refused the commands they needed, and run modes were switched by editing YAML. This folder confirms the problems with data, finds their common causes, and proposes one architecture upgrade that fixes them together.

## Contents

1. [Findings](01-findings.md): measurements from this repository's own runs, five root causes, why the overseer starts slowly, and a map from every epic issue to its fix.
2. [Paseo as the platform](02-paseo-platform.md): what Paseo 0.19.1 already provides (agents, events, permission requests, usage, worktrees) and the spikes to run first.
3. [Worker lifecycle architecture](03-lifecycle-architecture.md): engine, run registry, launcher, result delivery, wake-up, overseer as a decision agent, permissions.
4. [Config and runtime state](04-config-and-runtime-state.md): research of today's config, repository facts vs run policy, layers and profiles, runtime entries, the board's Control page, migration.
5. [Delivery plan](05-delivery-plan.md): one integration branch, workstreams, acceptance scenarios, open questions.
6. [Status panel design](06-status-panel-design.md): the board's APM panel with a Status tab and a Settings tab.
7. [Permissions: declared in config, enforced by tooling](07-permissions-design.md): POSIX-aware command parser and full tool normalizer (shell, file, search, fetch, subagent, MCP), four-tier evaluation (hard invariants, grants and profile rules, repository and kit defaults, capability fallback), worktree settings delivery and `about 50 ms` fast-path brokering, `pr-assets push` and `.apm/tmp/`, broker-managed `unattended-allow`, tooling (`explain`, `replay`), measured asking, and reviewable grants. Tracks issue [#206](https://github.com/Frees0u1/apm/issues/206).
8. [Session recovery, quota wait, and usage attribution](08-session-recovery.md): session reuse across phases and quota cooldowns, `Resume` / `Restart` decisions without touching GitHub labels, and per-turn usage attribution.
9. [Deployment in APM v2: Deploy view, `deployer` runs, and history](09-deployment-design.md): the board's **Deploy** view (merged-commit cards, live divider, commit-pinned **Deploy** trigger, active deployment banner, and history), `deployer` as a first-class v2 engine run (`deploy` policy, `deployed` / `failed` / `needs-user` report contract), `apm-deploy` skill and `.github/apm/deploy.md` (retiring manual `post-merge.md`), manual and `onMerge` path-glob triggers, engine-owned `deployments.jsonl` ledger (deciding the fate of #164 and #166), single-flight target safety, and seven S/M implementation slices. Tracks issue [#189](https://github.com/Frees0u1/apm/issues/189).

## The proposal in one page

**The problem is structural.** No component owns a worker from start to delivered result. Run records belong to an overseer session and are archived on every takeover. An LLM runs the event loop and must remember to re-arm it. A result reaches GitHub only if the worker itself is allowed to post it. Policy and config are applied in several places that disagree.

**The fix:**

- **A deterministic engine** runs inside the APM Paseo plugin. It owns the loop: one GitHub snapshot per tick, run reconciliation, delivery, routing, filling capacity, a durable signal queue.
- **A run registry** keyed by run and owned by the repository. Every run has an identity, a platform handle and an explicit end state, including `lost` and `no_report`. A takeover moves nothing.
- **Workers are Paseo agents.** Every role is started through one launcher with one admission gate. Workers are labelled for the board, return their report as structured output, and ask for permissions through a broker that applies role policy and leaves the rest for the maintainer.
- **Delivery by the platform.** The engine collects the report (last message, then outbox file) and publishes it with the bot identity.
- **The overseer becomes a decision agent.** It answers short decision requests and keeps the maintainer's rules. It no longer polls or counts, so a small model can do it.
- **Config v2:**
  - The repository holds repository facts and profile templates only.
  - Each machine keeps several local profiles per repository outside the checkout, with one active, switched in one step.
  - Temporary overrides, pauses, holds, deferrals and rules are typed entries with expiry and author.
  - Every effective value shows its source.
- **The board's Control page** shows health, the active profile, effective config with sources, providers and quota, runtime entries, runs, decisions and permission requests, and changes them with confirmation.

## Decisions taken

| Topic | Decision |
|---|---|
| Platform | Paseo is the only implemented backend; other backends (CLI process, host subagent) keep an interface only. Nothing is kept for v1 compatibility |
| Engine | one instance per repository, hosted by the APM plugin |
| Overseer | deterministic engine runs the loop; the overseer agent makes judgments only (small models allowed) |
| Scope | the whole upgrade in one release on one integration branch; cost is not a constraint |
| Config location | outside the worktree, per repository and machine; the repository holds templates only; several profiles, one-step switch |
| Board writes | switch profile, edit a local profile, or add a temporary override; never committed files ([4.6](04-config-and-runtime-state.md#46-board-control-page)) |
| Merge and deploy | separate: landing only merges and cleans up (branch, worktree, agents, labels) and records a `merged` event; it never waits for other workers. Deploy is a separate flow, outside v2 ([5.4](05-delivery-plan.md#54-merge-and-deploy-decided-separate)) |
| Status panel | both entries (lane engine chip and toolbar segment `APM`); the board can start the overseer; dark theme derived from tokens, no dark frames ([6.7](06-status-panel-design.md#67-decisions-maintainer-2026-12-06)) |
| Permission "Always allow" | a grant in the repository's local `permissions.yml`, applied under every profile ([4.3](04-config-and-runtime-state.md)) |

## Status panel Figma

[APM status panel — Status & Settings (architecture v2)](https://www.figma.com/design/HA237YDG47fhgQpDsBXnEn): cover, foundations, components, Status and Settings (wide and compact), the confirm and override dialogs, and the key states. Light theme only. Spec: [06](06-status-panel-design.md).
