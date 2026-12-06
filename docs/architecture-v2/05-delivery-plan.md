# 5. Delivery plan

The maintainer's direction:

- Do the whole upgrade in one go. Cost is not a constraint.
- Paseo is the first-class platform; CLI and host-subagent paths remain as extensions.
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
| **W1 Engine core and run registry** | `workflow/lib/engine/`: registry, events, state machine, `admit()`, routing over records, tick, signal queue, decisions; snapshot cache (one GraphQL query); `status`/`pool`/`audit` on the snapshot | new `engine/`, `ledger.mjs` → view, `status.mjs`, `ops.mjs`, `watch.mjs`, `report.mjs`, `dispatch.mjs` | W0 |
| **W2 Paseo backend** | launcher on `agents.create`, worktree modes, labels and metadata, end-of-run events, timeline read, permission broker, usage-based quota, engine hosted in `index.server.ts`; process and host backends as extensions | `server/engine-host.ts`, `workflow/lib/engine/backends/*`, `spawn.mjs` | W0, W1 interfaces |
| **W3 Delivery** | structured output, last-turn parse, outbox, `report post --file`, publisher with bot identity, verifier timeout and "every PendingReview PR has a verdict or a verifier" rule | `report.mjs`, `verdict.mjs`, `engine/publisher.mjs` | W1 |
| **W4 Permissions** | role policies, per-provider compiler, command manifest and its test, preflight in `doctor` (identity check #119, Paseo version, hook paths, policy coverage), post-merge pipelines, `post-merge plan` and `run` and the deployer hand-off (5.4) | `permissions.mjs`, `agysettings.mjs`, `providers.mjs`, `doctor.mjs`, `identity.mjs`, templates | W1 |
| **W5 Config v2** | schema in `shared/`, layers, sources, profiles, runtime layer, `ConfigStore`, commands in 4.5, migration, recommended profiles in `.github/apm/profiles/` | `config.mjs` → `shared/config-schema.ts` + `workflow/lib/config/`, `bin/apm-flow.mjs`, `server/workflow.ts`, `server/config.ts` | — (parallel) |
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
| A10 | Land with post-merge steps | merge, then post-merge done, or a visible "merged, post-merge pending" with the remaining step |
| A11 | Maintainer says "Size:S first" | rule recorded, applied to dispatch order, survives an overseer restart |
| A12 | Migration from today's state directory | old files mapped; today's orphans (#88, #109-type) appear as `lost` runs to retry |
| A13 | Stale hook path in provider settings | `doctor` and the engine's preflight report it with the fix command |

Unit tests cover:

- the registry state machine;
- `admit()`;
- the schema and its refinements;
- the policy compiler per provider;
- the manifest coverage test;
- the delivery fallbacks;
- the signal queue dedupe.

## 5.4 Post-merge (decided: option C)

Today `.github/apm/post-merge.md` is free-form text that the lander, an LLM, follows. Steps 2 and 6–8 need the primary checkout, `node`, `npm -g` and `paseo plugin update`, which the worker profile refuses (#161).

Handing post-merge to the engine does not pollute any context: the engine is plain code with no LLM context. The question was whether the steps are deterministic commands or need judgment. Three options were weighed:

- **A.** Declarative steps run by the engine.
- **B.** A dedicated deployer agent.
- **C.** A, then B when a step fails or needs judgment.

**Decision: C.** Besides the deterministic deploy script, repositories and branches have their own needs. So post-merge is a set of **pipelines selected by conditions**, each made of deterministic steps plus an optional deployer brief for what needs judgment.

### Repository config (committed, a repository fact)

```yaml
postMerge:
  pipelines:
    - id: kit-release
      when:                          # all given conditions must match
        base: main                   # target branch, glob
        paths: ["bin/**", "workflow/**", "client/**", "shared/**", "server/**"]
      steps:
        - id: pull
          run: git pull --ff-only
          cwd: primary               # primary | worktree | <path>
        - id: pack
          run: node scripts/pack-main.mjs
          cwd: primary
        - id: install
          run: npm install -g ./apm-*.tgz
          cwd: primary
          machine: true              # changes this machine; a profile may skip it
        - id: plugin
          run: paseo plugin update apm --yes
          machine: true
        - id: verify
          run: apm-flow version
          expect: "{{mergedSha7}}"   # output must contain the merged commit
      onFailure: deployer            # deployer | maintainer | ignore
      deployer:
        brief: .github/apm/post-merge.md   # free-form steps and recovery hints
        when: on-failure             # on-failure | always | never
    - id: release-branch
      when: { base: "release/*" }
      steps:
        - { id: tag-check, run: "node scripts/check-release.mjs" }
      deployer: { brief: .github/apm/post-merge-release.md, when: always }
    - id: docs-only
      when: { paths: ["docs/**", "*.md"], only: true }   # every changed file matches
      steps: []
```

**Conditions (`when`):**

- `base` (target branch glob), `head` (source branch glob);
- `paths` (changed files, globs), with `only: true` meaning every changed file must match;
- `labels` on the issue or PR, and the issue `type`.

All matching pipelines run, in file order, unless one sets `exclusive: true`. A repository without `postMerge` keeps today's behavior: `post-merge.md` becomes the brief of a deployer run with `when: always`.

### Local profile (per machine, not committed)

A profile can specialize what only this machine knows:

```yaml
postMerge:
  skip: [plugin]                     # this machine has no Paseo board installed
  env: { NPM_CONFIG_PREFIX: /opt/homebrew }
  overrides:
    kit-release.install: { run: "npm install -g ./apm-*.tgz --prefix ~/.local" }
```

Only steps marked `machine: true` can be skipped or overridden by a profile. Any other step is part of the repository's contract, and a profile that touches it is a validation error.

### Execution

1. The lander stops after the merge and reports `done`. The engine records the merged commit and the changed files.
2. The engine resolves the matching pipelines and creates a `post-merge` run in the registry, with one entry per step. It runs the steps in order as the user, in the given checkout, with a timeout per step, and logs each one.
3. When every step succeeds and no deployer is required, the run is `published` and the issue's post-merge is recorded as done.
4. When a step fails (or `deployer.when: always`), the engine starts a **deployer** Paseo agent (role from #151) with the `deploy` policy. Its brief is the deployer file, the failed step, its output and the remaining steps. The deployer reports like any other role. A `needs-user` from it becomes a decision request and a board item.
5. Until the run ends, the issue and the board show **"merged, post-merge pending: <step>"**. A failed run that is left unhandled stays visible; it is never dropped.

### Supporting changes

- `apm-flow post-merge plan <pr>` prints the matching pipelines and steps (dry run). `apm-flow post-merge run <pr> [--from <step>]` reruns from a step.
- `doctor` checks that every step's command is runnable and that the deployer policy covers the deployer brief's needs.
- `apm-flow migrate` proposes a pipeline from the fenced commands in an existing `post-merge.md`, for the maintainer to confirm. The rest of the file stays as the deployer brief.

## 5.5 Open questions

**Decided:** one engine instance per repository. Each instance has its own config, state directory, snapshot, overseer agent and health; the plugin hosts one instance per selected repository, and an error in one repository never stalls another.

**Smaller questions to settle during W0:**

- Whether workers are `background` agents (hidden from tabs) or normal agents. Recommended: normal agents, archived by the engine after publishing (not `autoArchive`, spike S5), so the maintainer sees them while they run.
- The default overseer model per provider for the recommended profiles.
