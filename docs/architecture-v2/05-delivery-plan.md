# 5. Delivery plan

The maintainer's direction:

- Do the whole upgrade in one go. Cost is not a constraint.
- Paseo is the only implemented platform. Other backends keep an interface, not an implementation.
- Simplify: v1 is retired at release, so nothing is kept for compatibility with it; no speculative features.
- The repository holds templates only.
- Several local profiles, switched in one step.

## 5.1 Shape of the delivery

All workstreams share one integration branch, `refactor/architecture-v2`. It lands as one minor release, `0.7.0`; the repository owner authorizes the minor bump. The branch is feature-complete and passes the acceptance scenarios (5.3) before it merges. There is no period where half of the system runs on the old model.

Each workstream still goes through review in its own PR **into the integration branch**, with the usual three review rounds and the verifier. This keeps review slices small without shipping partial behavior to `main`.

The epic issues (#100, #119, #133–#135, #138, #139, #146, #160–#162, #167, #168) are closed by the release PR, which links this design. #160 and #162 are split into the workstream issues below, and the originals are kept as the discussion record.

## 5.2 Workstreams

| WS | Scope | Key files | Depends on |
|---|---|---|---|
| **W0 Spikes** (done 2026-12-06) | The Paseo spikes in [2.4](02-paseo-platform.md#24-risks-and-spikes), results in [2.5](02-paseo-platform.md#25-spike-results-2026-12-06). Folded into 3.3–3.5: own daemon connection and label reconcile (S1), schema in the prompt with re-ask (S3), model mapping table (S4), `workspaceId` and no `autoArchive` (S5) | findings in 02 | — |
| **W1 Engine core and run registry** | `workflow/lib/engine/`: registry, events, state machine, `admit()`, routing over records, tick, signal queue, decisions; snapshot cache (one GraphQL query); `status`/`pool`/`audit` on the snapshot | new `engine/`, `ledger.mjs` (removed), `status.mjs`, `ops.mjs`, `watch.mjs`, `report.mjs`, `dispatch.mjs` | W0 |
| **W2 Paseo backend** (backend, launcher, engine host, `apm-flow start` and the permission broker wiring built; usage-based quota left) | launcher on `agents.create`, worktree modes, labels and metadata, end-of-run events, timeline read, permission broker, usage-based quota, engine hosted in `index.server.ts`; the `Backend` interface (other backends not implemented) | `server/engine-host.ts`, `workflow/lib/engine/backends/paseo.*`, `spawn.mjs` (removed) | W0, W1 interfaces |
| **W3 Delivery** | last-message report with re-ask, outbox, publisher with bot identity, verifier timeout and "every PendingReview PR has a verdict or a verifier" rule | `report.mjs`, `verdict.mjs`, `engine/publisher.mjs` | W1 |
| **W4 Permissions** | role policies, per-provider compiler, command manifest and its test, preflight in `doctor` (identity check #119, Paseo version, hook paths, policy coverage); landing without the fleet hold, branch and worktree cleanup and the `merged` event (5.4) | `permissions.mjs`, `agysettings.mjs`, `providers.mjs`, `doctor.mjs`, `identity.mjs`, templates | W1 |
| **W5 Config v2** | schema in `shared/`, layers, sources, profiles, runtime layer, `ConfigStore`, commands in 4.5, migration, profile templates in `.github/apm/profiles/` | `config.mjs` → `shared/config-schema.ts` + `workflow/lib/config/`, `bin/apm-flow.mjs`, `server/workflow.ts`, `server/config.ts` | — (parallel) |
| **W6 Overseer and skills** | overseer as decision agent; `overseer start`, `checkpoint`, `decide`, `rules`; rewrite `apm-overseer` (target < 10 KB), update `apm-work-issue`, `apm-polish-pr`, `apm-setup` for outbox, `--file`, no stdin, Paseo start | `skills/*`, `overseer.mjs` | W1, W3 |
| **W7 Board** | Control page (design draft first), Runs view with `lost` / `no_report` / `waiting`, decisions and permissions inbox, Lost and No agent avatars, approve-without-verdict warning, Pending merge reasons, live subscriptions | `client/*`, `server/*`, `shared/contracts.ts`, `docs/design.md`, prototype | W1, W5 contracts |
| **W8 Docs, spec, migration, release** | `workflow/spec/` (states, report, landing, config, new runs and engine spec), README and README.zh-CN, `docs/*`, CHANGELOG, `apm-flow migrate`, upgrade notes | docs and spec | all |

W1 and W5 start in parallel right after W0. W2 and W3 build on W1's interfaces. W6 and W7 come last on top of the contracts. W8 runs alongside, and every PR updates its own docs, as AGENTS.md requires.

## 5.3 Acceptance scenarios

Each incident from [1.1](01-findings.md#11-measured-on-this-machine) becomes an end-to-end scenario. The scenarios run against a fake Paseo API and a fake GitHub (fixtures), plus one live run on this repository before release.

| # | Scenario | Pass when |
|---|---|---|
| A1 | The overseer agent is killed; a new one claims | every run still tracked; no `previous/` move; work continues without the maintainer |
| A2 | No overseer at all for 1 h with 3 workers ending | the engine records, publishes, starts verifiers and fills capacity; decisions wait in the queue |
| A3 | A verifier that cannot run any command | its report arrives through structured output or the last turn, is posted with the verdict label |
| A4 | A worker dies mid-run | `lost` within one tick; retried within budget or a decision raised |
| A5 | A worker ends without any report | `no_report` with checked paths, visible in `status` and on the board within one tick |
| A6 | A CodeBuddy worker needs `npm view …` | the broker leaves the request pending; the maintainer approves once on the board; the run continues |
| A7 | Capacity full, ready work present | no wake-up for ready work; it starts as soon as a slot frees |
| A8 | Profile switched to `codebuddy-only` | no new run, reviewer slice or verifier on another provider; running ones flagged on the board |
| A9 | Overseer start-up | `overseer start` returns in under 10 s; `status` under 1 s on a warm snapshot |
| A10 | An approved, green PR lands while another worker has pushed a revision and waits for CI | the PR merges without waiting for that worker; branch and worktree are cleaned up; one `merged` event is recorded |
| A11 | Maintainer says "Size:S first" | rule recorded and survives an overseer restart; the overseer applies it by queueing the ready Size:S issues with `apm-flow start`, which the engine starts before other ready work (the engine never reads rule text) |
| A12 | Migration from today's state directory | old files mapped; today's orphans (#88, #109-type: `Working` with no agent) appear as `lost` runs and are put to the overseer as decisions, not retried by themselves; they take no capacity |
| A13 | Stale hook path in provider settings | `doctor` and the engine's preflight report it with the fix command |

Unit tests cover:

- the registry state machine;
- `admit()`;
- the schema and its refinements;
- the policy compiler per provider;
- the manifest coverage test;
- the delivery fallbacks;
- the signal queue dedupe.

## 5.4 Merge and deploy (decided: separate)

Landing and deploying are two flows. v2 only does landing; deploy will be designed separately by the maintainer.

**Why.** Today one landing does both: merge the PR and upgrade this machine (CLI, skills, plugin) from `post-merge.md`. Because the upgrade changes what running workers use, `.github/apm/pre-merge.md` holds the fleet before the merge (`merge-lock acquire --fleet`) and waits for every other agent to end. On 2026-12-06 that stopped PR #163, approved and clean, because #98's implementer was waiting for CI; the fleet wait timed out and nothing merged ([report](https://github.com/Frees0u1/apm/issues/34#issuecomment-7454578155)). A GitHub merge only moves the remote branch; it never needed the fleet.

**Landing in v2** (role `lander`, policy `land`):

1. Take the merge lock. It only orders landers on the same base branch; it never waits for other runs. The fleet hold (`--fleet`) and `preMerge` are retired.
2. Rebase if needed, wait for checks, merge.
3. Clean up: delete the agent branch, remove its worktree, archive the Paseo agents of the issue, set the issue and PR labels and close the issue.
4. Report `done`.

The engine records the merged commit and changed files and appends a **`merged` event** (`{repo, pr, issue, base, sha, files}`) to `events.jsonl` and the signal queue. That event is the only hook v2 leaves for deploy; v2 does not define what consumes it.

**Out of v2:** post-merge pipelines, machine steps and their profile overrides, the deployer role and its hand-off, `post-merge plan` / `run`, a "post-merge pending" state. The lander no longer runs `post-merge.md`. Until the separate deploy flow exists, the file stays as the maintainer's checklist for upgrading this machine; `apm-flow migrate` leaves it untouched.

## 5.5 Open questions

**Decided:** one engine instance per repository. Each instance has its own config, state directory, snapshot, overseer agent and health; the plugin hosts one instance per selected repository, and an error in one repository never stalls another.

**Smaller questions to settle during W0:**

- Whether workers are `background` agents (hidden from tabs) or normal agents. Recommended: normal agents, archived by the engine after publishing (not `autoArchive`, spike S5), so the maintainer sees them while they run.
- The default overseer model per provider for the profile templates.
