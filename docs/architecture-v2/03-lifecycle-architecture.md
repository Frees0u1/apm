# 3. Target architecture: worker lifecycle

## 3.1 Overview

```mermaid
flowchart LR
  subgraph Paseo daemon
    subgraph APM plugin server
      E[Engine<br/>reconcile loop]
      L[Launcher]
      B[Permission broker]
      P[Publisher]
      S[(Snapshot cache)]
    end
    A1[Worker agents<br/>implementer, planner, reviewer,<br/>verifier, lander]
    O[Overseer agent<br/>small model, decisions only]
  end
  GH[(GitHub<br/>labels, PRs, comments)]
  ST[(State dir<br/>runs/, events.jsonl)]
  CFG[(Config<br/>profiles, runtime)]
  BOARD[Board<br/>Tasks, Reviews, Control]

  E -- admit + start --> L --> A1
  A1 -- turn.after / close --> E
  A1 -- permission request --> B
  E -- structured report --> P --> GH
  E <--> S <-- one query per tick --> GH
  E <--> ST
  CFG --> E
  E -- decision request --> O -- apm-flow decide --> E
  E -- live events --> BOARD -- profile / override / approve --> CFG
```

The **engine** is deterministic code. It owns the loop: read state, decide by rule, start runs, collect results, publish, and ask the overseer only when a rule says a judgment is needed. The engine has no LLM context, so nothing it does can fill one.

The **overseer** becomes a decision agent. It no longer polls, re-arms watches or counts slots. It answers decision requests and talks with the maintainer, which a small model can do.

The core is a plain Node library in `workflow/lib/engine/` with no Paseo import, so it can be tested with fakes. Hosts and backends are adapters:

| Seam | First-class | Extensions |
|---|---|---|
| Engine host | APM Paseo plugin server | `apm-flow engine --foreground` (launchd/systemd, CI) |
| Launcher backend | Paseo agent (`agents.create`) | detached process (today's `spawn`), host subagent (registered via `apm-flow run register`) |
| Delivery | structured output, last-turn report | outbox file, `report post --file`, GitHub comment |
| Wake-up | engine `send` to the overseer agent | `apm-flow watch --loop` for an overseer outside Paseo |

## 3.2 Run registry

This replaces `agents.md` as the source of truth. It is keyed by **run**, owned by the **repository**, and never moved by a claim.

- `runs/<run-id>.json`: one file per run, rewritten atomically under a per-run lock.
- `events.jsonl`: append-only log of every transition, used for audit, stats and recovery.
- `agents.md` is still written, as a rendered view for humans and old tooling.

Run record (sketch):

```json
{
  "v": 2,
  "run": "a0a289520cd1",
  "repo": "Frees0u1/apm",
  "ref": { "issue": 100, "pr": 137 },
  "role": "verifier",
  "phase": "verify",
  "attempt": 2,
  "state": "running",
  "startedBy": { "kind": "engine", "overseer": "99c6a501", "decision": "d-17" },
  "backend": { "kind": "paseo", "agentId": "8b68bc6f-…", "workspaceId": "wks_…" },
  "provider": "codebuddy-code", "model": "deepseek-v4-pro", "thinking": "enabled",
  "permission": { "policy": "verifier", "mode": "auto" },
  "config": { "profile": "codebuddy-only", "revision": "c9f2…" },
  "times": { "admitted": "…", "started": "…", "ended": null, "published": null },
  "result": null,
  "delivery": null
}
```

State machine:

```mermaid
stateDiagram-v2
  [*] --> admitted: admit() passed
  admitted --> starting: launcher called
  starting --> running: backend confirms
  starting --> failed: start error
  running --> waiting: permission pending / question
  waiting --> running
  running --> ended: turn completed / process exit
  running --> lost: backend gone, no end event
  ended --> reported: report found and valid
  ended --> no_report: none after fallbacks
  reported --> published: on GitHub, labels synced
  published --> recorded: routing applied
  failed --> [*]
  lost --> [*]
  no_report --> [*]
  recorded --> [*]
```

Rules:

- Several runs of the same role on one issue can coexist. Routing looks at the latest by `attempt`.
- `lost`, `no_report` and `failed` are terminal states. The engine reacts to them: retry within budget or ask the overseer. They are never silent.
- Liveness comes from the backend. For Paseo it is agent status and events. For the process backend it is pid plus process start time, so a reused pid cannot look alive. A run with no backend handle cannot be in `running`; `run register` refuses it (fixes pid-less verifiers).
- An overseer claim only changes `overseer.json`. Runs, holds, acks and deferrals stay.
- Stats read `role` from the run record, not from prompt guessing (#133).

## 3.3 Launcher

There is one entry point for every role and every start path: `apm-flow spawn` from a shell, `engine.start()` inside the plugin. Both call the same `admit()` and `launch()`.

**`admit(job)`** applies every gate in one place, used by the engine, `spawn` and the scheduled path alike:

- paused flags (the merge lock only orders landers and is not a gate here; the fleet hold is retired, 5.4);
- capacity per role from the effective config;
- open dependencies (`dependsPattern`);
- provider policy (3.6) and quota from the Paseo usage cache, with cooldowns;
- deferrals and holds from the runtime layer.

The result is `{ok, provider, model, thinking, permission, reasons[]}`. `--dry-run` prints it.

**`launch(run)`** builds the prompt, chooses the worktree and starts the run on the backend:

- **Paseo backend:**
  - `agents.create` with `worktree` (`checkout-branch` for `agent/issue-<n>`, `checkout-pr` for revise, verify and land), the provider mode chosen by the permission policy, and `workspaceId` (required in 0.19.1, spike S5). `outputSchema` is passed only to providers that enforce it (Codex, spike S3); every other provider gets the report schema in the prompt.
  - Model and thinking go through a per-provider mapping table (`agy` → `antigravity`, `codebuddy` → `codebuddy-code`; CodeBuddy thinking is only `enabled` or `high`), checked by `doctor` (spike S4).
  - Workers never use `autoArchive`: the engine archives after `published`, so the timeline stays readable for delivery (spike S5).
  - Labels: `apm.repo`, `apm.issue`, `apm.pr`, `apm.role`, `apm.run`. Metadata: the run record id. `idempotencyKey` = run id.
  - Workers are top-level and visible. The title format is fixed: `[apm:verifier PR #144] …`.
- **Process backend (extension):** today's `spawn` wrapped by `apm-flow run-worker`, which records start, exit code and log path into the run and performs the same delivery fallbacks.
- **Host subagent (extension):** `apm-flow run register --backend host --agent <id>` creates the run record. The host must call `run end` itself, and the engine treats a missing end after the role timeout as `lost`.

New phases: `plan`, `review` and `verify` join `implement`, `revise` and `land`. `dispatch`'s own job loop is retired; the scheduled path calls the engine's tick.

## 3.4 Result delivery

A result must not depend on what the worker is allowed to run. The engine collects and publishes; the worker only has to produce it. The engine tries these sources in order:

1. **Structured output**: validated against `workflow/spec/report.schema.json`. Only Codex enforces Paseo's `outputSchema` (spike S3). For other providers the schema is in the prompt and the engine parses the last message; an invalid or missing report is re-asked with `handle.send` at most twice before the next source is tried.
2. **Last turn**: the `apm-report` block in the final assistant turn, read from the timeline (Paseo) or the log (process backend).
3. **Outbox file**: `<worktree>/.apm/outbox/<run>/report.md` (git-ignored, inside every sandbox). Artifacts such as screenshots and logs sit next to it. This is the channel for the "local message board" of #168. The same folder can hold `question.md` for a peer or the overseer, delivered by the engine.
4. **A comment the worker posted itself**: `report post --file` keeps working for agents that can run it. It gets a `--file` flag; stdin stays supported.

The **publisher** runs inside the engine with the bot identity. It:

- checks the report strictly (same format rules as `report post`), adds the run id and posts the report marker comment on the issue or PR;
- syncs the verdict label, records `published`, and archives the agent and its worktree when the role's policy says so.

If no source yields a report, the run becomes `no_report`, with the paths that were checked. It appears in `status` and on the board within one tick.

Verifier specifics: there is a verifier-specific timeout (default 20 min, configurable). Every PendingReview PR must have either a verdict for its head or a live verifier run; otherwise the engine starts one (subject to `admit`).

## 3.5 Engine loop and wake-up

One tick runs every `engine.intervalSeconds` (default 30 s, faster right after an event):

1. **Snapshot.** One GraphQL query refreshes open issues, PRs, labels, heads, reviews and recent comments since the last cursor. It uses ETags or `updatedAt` filters and is written to `snapshot.json`. `status`, `pool`, `audit` and the board read the snapshot. Target: `apm-flow status` under 1 s.
2. **Reconcile runs.**
   - Apply backend events received since the last tick. Hook events (`agent.turn.after`, `agent.close.after`) are hints only: they are lost while the plugin reloads (spike S1).
   - List agents by the `apm.run` label over the engine's own daemon connection (`~/.paseo/local-credential`, spike S1) and compare with the registry, so a missed event costs one tick, not a run.
   - Mark runs whose backend is gone as `lost`.
   - Collect and publish reports.
3. **Route.** Apply the routing table (`workflow/lib/report.mjs`) to recorded results. Deterministic outcomes are executed directly: start the verifier, set labels, queue a land after approval. Outcomes that need judgment become **decision requests**.
4. **Fill capacity.** Take ready work from the pool (dependencies, deferrals, priority from the active profile and rules), pass it through `admit`, and launch.
5. **Signals.** Write new signals (maintainer comment, approval, quota recovered, run ended without report) into a durable queue, `signals/`, with an ack key and dedupe. Nothing is lost between two wake-ups, and "ready" is only a signal when capacity exists (#138).
6. **Health.** Write `engine.json` (pid or host, last tick, last error, tick duration) and push changes to board subscribers. The daemon does not restart a crashed plugin (spike S1), so the board shows a stale `engine.json` as **Engine error** and `apm-flow doctor` reports it with the fix.

**Overseer as a decision agent:**

- The engine creates or reuses one overseer Paseo agent per repository, labelled `apm.role=overseer`, on the profile's overseer model (a small model is enough).
- When a decision is needed, the engine sends a short, self-contained request. Example: "Decision d-17: lander for PR #137 returned needs-user: checks failed after rebase. Options: A retry the landing, B send back to the implementer, C ask maintainer. Answer with `apm-flow decide d-17 <A|B|C> [--note …]`."
- The answer is applied by the engine. Pending decisions are visible on the board, and the maintainer can answer them there too.
- Spoken maintainer instructions become `apm-flow rules add …` entries (4.4), which the engine applies (priority, pauses) and includes in every brief.
- **Closing a turn:** `apm-flow overseer checkpoint` fails while decisions are unanswered. Everything else (ended runs, free slots, missing verdicts) is the engine's job, so no LLM can forget it.
- `apm-flow overseer start` replaces the start-up sequence with one command:
  - claim, without moving records;
  - print the effective profile, active rules, open decisions and a one-screen summary from the snapshot.
- The skill shrinks to judgment guidance: routing exceptions, sizing, how to talk to the maintainer. Target: under 10 KB.

**Wake-up paths:**

- the engine's `send` to the overseer agent (primary);
- Paseo's own notifications to the maintainer;
- for an overseer outside Paseo, `apm-flow watch --loop`, which reads the signal queue and never needs re-arming.

## 3.6 Permissions

**Policy by role, compiled per provider.** Each role has a named policy in the kit: `read`, `review`, `implement`, `land`, `overseer`. A policy is a list of capabilities: read files, run tests, write the worktree, git in the worktree, push the agent branch, gh read, gh write, merge, primary checkout, global install, paseo plugin. A profile can override a policy. The tooling compiles the policy per provider:

- into the provider's permission mode (for example plan for agy read roles, `auto` with a read profile for CodeBuddy);
- into its allowlist or settings file (Claude and CodeBuddy settings, Codex sandbox flags, agy settings).

The overseer no longer types modes.

**Command manifest.**

- Every `apm-flow` subcommand declares the capabilities it needs and which roles may call it. Permission templates are generated from the manifest, not maintained by hand.
- A test fails when a subcommand has no manifest entry (#160).
- Workers never need stdin forms: every input has a `--file` flag.

**Permission broker (Paseo).**

- On `agent.permission.before`, the broker checks the request against the run's role policy.
- Inside the policy: approve. Clearly forbidden for the role (for example a verifier editing files): deny with the rule name.
- Anything else stays pending. It shows in Paseo and on the board ("#98 implementer asks to run `npm view puppeteer version`") for the maintainer to approve once or always. "Always" writes a grant into the repository's local `permissions.yml` (4.3), which applies under every profile, so switching profiles never takes back a command the maintainer allowed. A grant is scoped to a role and a command pattern, records who allowed it and when, and can be revoked from the board or with `apm-flow permissions revoke`.
- This replaces hard refusals and needs-user round trips (#160, #161, #167).

**Preflight (`apm-flow doctor`, run by `overseer start` and by the engine at start-up, cached):**

- identity through one `identity check --json` (#119);
- Paseo version and plugin installed;
- every provider in the active profile available, with quota readable;
- compiled policies valid for each role and provider pair;
- hook commands in provider settings that point to files that exist (the stale `paseo-apm` path);

Landing: merge and clean up only, then a `merged` event; deploy is a separate flow outside v2; see [5.4](05-delivery-plan.md#54-merge-and-deploy-decided-separate).

## 3.7 What is removed or changes meaning

| Today | After |
|---|---|
| `agents.md` as truth | rendered view of `runs/` |
| `overseer claim` archives records | claim changes only `overseer.json` |
| `apm-flow watch` one-shot | `watch --loop` reading `signals/` (extension path only) |
| `apm-flow dispatch` job loop | thin wrapper over one engine tick |
| `report start` by hand | `run register` (extension backends only) |
| `handled.txt`, `deferred.txt`, `holds/`, `acks/`, `PAUSED*`, `override*.json` | typed entries in the runtime layer and the signal queue (4.4) |
| `quota*.json` probes | Paseo usage cache (CLI probe kept for the non-Paseo host) |
| `.worktrees/issue-<n>` made by hand | Paseo-managed worktrees (process backend keeps `.worktrees/`) |
