# Workflow kit design

> **Historical.** This is the original v1 design plan (it still describes the lander role, `.github/apm.yml` as the only config, and `apm-flow dispatch` and `schedule`). The current architecture is in [architecture-v3](architecture-v3/README.md); configuration is in [configuration.md](configuration.md). `overseer` in the v1 file and skill names below is the old name of the supervisor.

Status: accepted, implemented in this pull request, except migrating the origin project (section 6). The proposal this replaces recommended other options for several decisions. The maintainer's choices are recorded in section 2 and the rest of this document follows them.

## Goal

APM began as a board: issues in columns by state label, plus a PR review board. The agent workflow behind that board has been run privately in one project (the "origin project"). It has five parts: a label taxonomy, an issue state machine, a comment-marker protocol, agent skills (supervisor, work-issue, polish-pr) and the scripts that drive them. This repository now ships that workflow as a **workflow kit** that any GitHub repository can adopt, provider-neutral (Claude Code, Codex, and any provider with a headless CLI). The board and the kit share one spec.

Out of scope: the origin project's own operations, and its migration to the kit (section 6).

## 1. Inventory

Classes: **(a)** generic, move as is (translate to English only). **(b)** generic after parameterizing, with the hardcoded parts listed. **(c)** project-specific, stays in the origin project.

### 1.1 Supervisor skill (local, `~/.agents/skills/agent-overseer/`)

| File | Class | What it does / what is hardcoded |
|---|---|---|
| `SKILL.md` | b | The loop: discover → dispatch → follow up → verdict → report. Role table (implementer, verifier, lander), brief templates, parallelism cap, label and status upkeep, quota pause, token-saving rules. Hardcoded: repo path and `owner/name`, maintainer login (signal author, `--reviewer`, `--assignee`), bot app name, branch `codex/issue-<n>`, worktree `.worktrees/issue-<n>`, model per size (`S` → sonnet, else opus), cap of 5, deploy command, and Chinese copy with dated incident notes. Also mixes in project-only rules: a media-server feature rule, the UI design-skill routing, the screenshot branch `pr-assets`, the test login, and docker deploy. Those go to the adopter's own brief notes. Uses Claude Code primitives (Agent tool, SendMessage, ListAgents, `run_in_background`), so it is **Claude Code only**. |
| `ab-review.md` | c | A/B experiment log (self-review by the implementer vs. independent reviewers). It is data, not a rule. Not migrated. polish-pr keeps a single fixed mode (section 3.6). |
| `scripts/overseer-status.mjs` | b | Zero-token snapshot: PRs with a user signal, PRs awaiting review, stuck Blocked issues, unanswered user comments, the ready queue. Hardcoded: repo path, owner login, PR filter `^codex/`. **Coupling:** it imports `userSignal` from the origin repo's `scripts/codex-dispatch.mjs` by absolute path. **Inconsistency:** it treats any author other than the owner as a bot, while the dispatcher treats only `user.type == "Bot"` as a bot. On a public repo the dispatcher's rule lets any stranger's comment trigger work. |
| `scripts/watch-signals.sh` | b | Polls every 120 s and exits to wake the supervisor on: a new user signal, a new PendingPick, a non-empty pool after 15 min, audit findings, or the quota guard. Hardcoded: `cd` into the repo, state dir paths. Needs `jq`, `node`, `gh`. |
| `scripts/pool.sh` | b | Lists PendingPick issues not in `handled.txt`/`deferred.txt`, plus agent-opened Backlog follow-ups. Hardcoded: repo `cd`, `[claude]`/`[codex]` title prefixes. |
| `scripts/audit-issues.mjs` | b | Ticks tracking-issue checklists from child issue state, reports trackers ready to close, runs the label check, syncs native Status. Hardcoded: repo path and `owner/name`, and the label-checker path in the origin repo. |
| `scripts/issue-status.sh` | b | Syncs GitHub's native issue Status from the state label plus linked PRs. Hardcoded: repo, owner, **Status option node IDs** (`IS_kg…`), branch `codex/issue-N`. Optional feature: native Status is not on every repo. |
| `scripts/pr-label.sh` | b | Sets exactly one state label on a PR. Hardcoded: repo `cd` and `owner/name`, and the list of PR states. |
| `scripts/quota-check.sh`, `quota-probe.sh` | b, optional | Pauses at 90% of the 5-hour or 7-day window, probing with a cheap `claude -p` and reading the `rate_limit_event`. Claude-subscription specific. Hardcoded: the time zone, state paths. Needs `jq`, `bc`, `timeout`. |
| `agents.md`, `handled.txt`, `deferred.txt`, `quota.json`, `PAUSED`, `PAUSED_DISPATCH`, `USER_OVERRIDE_UNTIL`, `.audit-last` | state, not migrated | Runtime state. A generic version keeps the same files per repo under `${XDG_STATE_HOME:-~/.local/state}/apm/<owner>/<repo>/`, outside any working tree so they never dirty a checkout. `agents.md` maps PR to implementer and verifier agent ids. `handled.txt` holds dispatched numbers. `deferred.txt` holds numbers with a reason. The quota and pause files are flags. |

### 1.2 Origin project repository

| File | Class | Notes |
|---|---|---|
| `.github/labels.yml` | b | The only label list, with a `group` field per label. Generic: the mode (`Explore`, `Design`), `Priority:P0–P3`, `Size:S/M/L`, and the seven state labels. Project-only: the `Area:*` values (domain words, not English) and `Source:Ops`. |
| `docs/labels.md` | b | Rules: naming, dimensions and exclusivity, exactly one state on every open issue and none on closed ones, required native issue type, the state diagram, the transition table, the Blocked comment format. About half the file is the one-time migration record (old → new table, decisions, rollout). That half stays in the origin project. |
| `scripts/labels-migrate.mjs` | b (check, sync) / c (migration) | The `check()` rules are generic. `--apply`/`--revert` use a hardcoded rename map and a per-issue decisions file from that migration. Generic replacement: `labels sync` with an `aliases` field per label (renames keep issue associations). Depends on the `yaml` npm package. |
| `scripts/labels-review.mjs` | c | One-time snapshot report for the migration. |
| `scripts/codex-dispatch.mjs` | b (pure functions) / c (runner) | Headless Codex dispatcher started by launchd. The pure functions are the protocol and are generic: `userSignal`, `resumeSignal`, `blockedReply`, `pickIssue` (priority, then number, skipping open dependencies), `stateAfter`, `branchFor`/`issueFromBranch`. The runner is Codex-specific: binary path, model names, service tier, quota from Codex session files, `osascript` notifications, `data/` paths. **Currently disabled** (the supervisor dispatches Claude subagents instead). The dependency syntax is a Chinese phrase plus `#n`. |
| `scripts/codex-monitor.mjs` | c | Tails the dispatcher log and sends macOS notifications. |
| `scripts/overseer-status.mjs` (repo copy) | c | An older copy superseded by the skill's own script. Stays until the origin project adopts the kit. |
| `scripts/overseer-report.mjs` | c | Pushes status into one chat thread through a personal CLI and a thread id. A generic kit would offer a `notify` command hook at most, and nothing in the first release. |
| launchd plists for the dispatcher, monitor and report (`scripts/com.<project>.*.plist`) | c | launchd, absolute user paths, explicit PATH. |
| `.claude/skills/work-issue/SKILL.md` | b | Phases implement / revise / land, the Blocked protocol, plan comment, four review rounds, PR and JSON hand-back. Hardcoded: maintainer login, bot name, branch and worktree names, `npm test`, frontend asset-version bump, deploy (docker compose in the primary checkout), verification commands, the project's AGENTS.md rules, Chinese copy. It contains a Codex-specific self-review variant (`codex exec review`). |
| `.claude/skills/polish-pr/SKILL.md` | b | Four review rounds: ponytail-review → two parallel independent code-review subagents → ponytail-review, then merge and clean up. Hardcoded: the backend/frontend split by directory, the asset-version bump, the deploy step, the `gh pr edit` workaround. Depends on the public `ponytail` skill and Claude Code's `code-review`. |
| `.codex/skills/{work-issue,polish-pr}` | a (pattern) | Thin pointer files that bind `[<agent>]` to `[codex]` and point to the shared body. This pattern carries over as is. |
| `.codex/skills/ponytail-review` | c | A vendored copy of a third-party skill. The kit references the upstream skill instead. |
| `.codex/skills/{daily-ops,new-indexer}`, `.claude/skills/{daily-ops,new-indexer}` | c | Operations and site onboarding for that project. |
| `docs/research/agent-github-identity.md` | b (as docs) | Research on GitHub App vs. machine user vs. deploy key vs. token switching, and why authors cannot approve their own PRs. The findings are generic; the measurements are project-specific. Condense into the kit's identity guide. |
| `scripts/bot-bin/{gh,git}`, `scripts/bot-token.mjs`, `src/shared/github-app.js` | b, optional | Mint a GitHub App installation token and put it into `GH_TOKEN` for `gh` and for `git push`/`fetch`. Hardcoded: `/opt/homebrew/bin/gh`, `/usr/bin/git`, config dir name, `owner/name`. **Coupling:** activated by putting `scripts/bot-bin` first on `PATH` in the project's local agent settings, with an absolute path. |
| `AGENTS.md` | b / c | Generic: the label section, the `[<agent>]` prefix rule, the "agents write as the App" rule, "a bot comment is never a user signal", "use a worktree for side branches", and "only the user makes the other writes". Everything else is project-specific. |
| `docs/workflow/todo.md` | c | An old backlog. Its workflow section describes the retired `/approve` comment flow for that repo. |
| `.github/ISSUE_TEMPLATE/` | a (pattern) | Issue forms that preset the native type and the `Triage` label. |

### 1.3 Review agent and rules

| Source | Class | Notes |
|---|---|---|
| `~/.claude/agents/<project>-verifier.md` | b | Read-only verdict agent: reads every maintainer comment first, lists them verbatim, marks each respected or not, lists all blocking issues and nits at once, runs the test suite, and returns one JSON line. Hardcoded: repo path and name, maintainer and bot logins, the supervisor skill path, docker/curl rules, the design doc. |
| Workflow rules (from the maintainer's notes) | requirements | **Orchestrate only:** the supervisor never reads diffs, edits code or judges findings, and sends a verifier for any judgment. **Keep parallelism filled:** count running agents and refill up to the cap before every report, and do not hold work back because of possible conflicts. **Reuse original agents:** one implementer and one separate verifier per PR, and call the same ones back for rework, landing and re-verification. **Fix small findings too:** "small scale" is never a reason to skip a valid finding. **Self-PR approve comment:** on a PR the maintainer authored, a maintainer comment that is exactly `/approve`, newer than the head commit, counts as approval. **Agent prefix:** everything written to GitHub starts with `[<agent>]`, and shared templates use the placeholder and never a literal. **Automation boundary:** opening issues is automatic, merging needs an approval signal, and confirmations are asynchronous through comments, never "wait in the terminal". **Revisit root constraints** before choosing a brute-force option. |

### 1.4 Hidden couplings to remove

1. Scripts `cd` into one absolute repo path and hardcode `owner/name` → resolve the repo from the current checkout (`gh repo view`) or from `--repo`.
2. A maintainer login is hardcoded as the only signal author → `maintainers` in config.
3. The supervisor imports a function from the origin repo by absolute path → one shared `signals` module inside the kit.
4. Branch name `codex/issue-<n>` is how PRs map back to issues (status, native Status, pool) → `branchPrefix` in config. The origin project keeps `codex/issue-`.
5. Comment markers `<!-- work-issue:<state> -->`, `<!-- blocked -->`, `<!-- daily-ops:… -->`, plus `[claude]`/`[codex]` prefixes for older comments → one marker rule in the spec (section 3.3).
6. `PATH` with `bot-bin` first, set in local agent settings → an optional identity mode, documented, never on by default.
7. Native Status option ids hardcoded → looked up by name at runtime, and only when enabled.
8. Model names per size, the cap of 5, the time zone, and tool paths (`/opt/homebrew/bin/gh`, `/usr/local/bin/docker`, `~/.local/bin/codex`) → config or `PATH`.
9. The dependency syntax in issue bodies is a Chinese phrase → `Depends on #n` by default, with a configurable pattern (the origin project sets its own).
10. `gh issue view --comments` and `gh pr edit` fail with a Projects GraphQL error on some `gh` versions → the kit uses `gh api` REST everywhere, as the scripts already do.

## 2. Decisions

| # | Question | Decision |
|---|---|---|
| 1 | Config format | **YAML**, one file `.github/apm.yml` per repository, labels included. The CLI depends on the `yaml` package, which is why it ships as an npm package. |
| 2 | Install path | **npm package plus installed skills, provider-neutral.** `npm i -g github:<owner>/apm` installs `apm-flow`; `apm-flow skills install --provider claude\|codex [--scope user\|project]` installs the skills and the verifier for each provider. Provider details live in one adapter table; the dispatcher runs agents through command templates. Not published to npm. |
| 3 | Default states | The origin project's names: `Backlog`, `Triage`, `PendingPick`, `Working`, `PendingDesign`, `PendingReview`, `Blocked`. The board's defaults changed to match. |
| 4 | Marker namespace | **`<!-- apm:… -->`**, defined once in [states.md](../workflow/spec/states.md) and in code constants. Any `<!-- tool:word -->` first line still marks an automation's comment. |
| 5 | First-release scope | **Everything**, including the headless dispatcher, the monitor and the report as `apm-flow dispatch` and `apm-flow report`, and `apm-flow schedule install` (launchd on macOS, systemd user timers on Linux, a crontab line elsewhere; explicit PATH). The quota guard is off by default. `maintainers` fixes the bot-detection disagreement between the old status script and the dispatcher. |

Later decisions, from review of this pull request:

- **No A/B review experiment.** polish-pr has one mode: a self-review, then independent parallel reviewers, then a final self-review (section 3.6).
- **Setup and preflight are part of the kit.** The apm-setup skill installs and configures everything idempotently. `apm-flow doctor` checks every requirement, with a fix per check. The supervisor, work-issue, polish-pr and the dispatcher run it first and stop on failure. Installed skills carry a version stamp, and doctor reports drift. Practices: [skill-kit-maintenance.md](skill-kit-maintenance.md).
- **Verifier memory per repository** in `.github/apm/verifier-memory.md` ([memory.md](../workflow/spec/memory.md)).
- **Configuration scope.** Every workflow setting lives in the repository's `.github/apm.yml`. The board reads it from each repository. The board's own settings (repositories, gh account and path) are Paseo plugin settings (section 4).
- **Structural orchestrator discipline.** One report envelope for every role, a routing table the supervisor follows, a one-line-per-agent ledger, and an optional Claude Code hook ([report.md](../workflow/spec/report.md), [research](research/orchestrator-discipline.md)).

## 3. What the kit is

### 3.1 Layout

```
bin/apm-flow.mjs                 the CLI (`apm-flow help`)
workflow/
  spec/                          normative: states, labels, config, memory, report (+ JSON Schema)
  lib/                           config, protocol, github, labels, providers, review, status, dispatch,
                                 watch, schedule, skills, lint, doctor, identity, memory, report, hooks
  templates/                     apm.yml, issue forms, PR template (copied by `apm-flow init`)
  identity/bin/{gh,git}          optional GitHub App wrappers
  hooks/overseer-guard.mjs       optional Claude Code PreToolUse hook
skills/                          apm-setup, apm-overseer, apm-work-issue, apm-polish-pr (Agent Skills format)
agents/apm-verifier.md           read-only verdict agent (Markdown for Claude Code, TOML for Codex)
.github/apm.yml                  this repository's own config (dogfood)
```

An adopting repository gets `.github/apm.yml`, `.github/apm/verifier-memory.md`, the issue forms and the PR template. Project rules stay in its own `AGENTS.md`, which the skills read.

### 3.2 Labels and states

Unchanged from the origin project, now normative in [labels.md](../workflow/spec/labels.md) and [states.md](../workflow/spec/states.md): exactly one state on every open issue and none on closed ones, `Priority:P0-P3`, `Size:S/M/L`, the `Explore`/`Design` mode, repository-specific `Area:*` and `Source:*`, and native issue types where the repository has them. `labels sync` creates and updates labels, renames through `aliases`, and deletes only with `--prune`. `labels check` enforces the per-issue rules in CI.

### 3.3 Markers and signals

Phase markers `apm:plan`, `apm:design-review`, `apm:awaiting-approval`, `apm:needs-user`, `apm:done`, `apm:rejected` split old from new. `apm:blocked`, `apm:report` and `apm:note` mark agent text without moving the phase line. Only **maintainers** give signals: an Approve review, an exact `approveCommand` (default `/approve`) after the head commit on a maintainer's own PR, `/reject`, a draft converted to Ready for review, or any other text (rework). Comments by bots, agents and strangers never count.

### 3.4 Providers

One adapter table ([config.md](../workflow/spec/config.md#providers)) holds each provider's headless command, models, review tool, skill and agent directories, quota reader and optional hook. `providers.<name>` in `.github/apm.yml` overrides it or adds a provider. The skills contain only neutral wording and the `[<agent>]` placeholder, which `skills install` binds.

### 3.5 Identity

`identity: human` (default): agents use the maintainer's `gh` login, and their text is told apart by markers and prefixes. `identity: app`: agents write as a GitHub App through `apm-flow identity path`, which gives attribution, not isolation.

### 3.6 Review rounds

polish-pr runs three rounds: a self-review with ponytail-review; independent reviewers in parallel, planned by `apm-flow review plan` (changed files split into domains such as frontend, backend and docs; tests follow their code; at most `review.maxReviewers` slices; providers assigned round-robin, each running its own review tool); and a final self-review. A reviewer whose tool fails leaves its slice "not done", and nobody else's reading replaces it.

### 3.7 Operations

`apm-flow status`, `pool`, `watch`, `audit`, `pr-label`, `dispatch`, `report`, `quota` and `schedule` replace the private scripts. Runtime state lives under `${XDG_STATE_HOME:-~/.local/state}/apm/<owner>-<repo>/`, outside every working tree.

## 4. The board and the kit

The board reads each repository's `.github/apm.yml` from its default branch through the GitHub API, cached for a minute. It takes the state labels (the `group: state` labels, in order), `approveCommand`, and `board.unblockTo`, `board.verdictPattern` (only the fallback for the latest verdict: the board first shows the newest verifier report on the current head that agrees with the `Verdict:*` label) and `board.blockedTemplate`. A missing file means the kit's defaults. A key with a bad value falls back to its default, and the board shows the error. Its own settings (repositories, gh account, gh path) are Paseo plugin settings with host scope. On first start it imports these from the old `~/.config/apm/config.json` (or `APM_CONFIG`) once, and it never deletes that file. Settings shows the workflow in effect per repository, read-only, with a link to the file.

## 5. Open-source setup

README in two parts (board, workflow kit), CONTRIBUTING (including how to change a skill safely), SECURITY (private vulnerability reporting), issue forms and a PR template, CI (typecheck, tests, skill lint, `labels check`), a CHANGELOG in Keep a Changelog format, and SemVer with one version in `package.json` that `skills install` stamps into every installed skill. Version 0.2.0 is prepared; tagging and publishing stay with the maintainer.

## 6. The origin project

Nothing changes there in this pull request. To adopt the kit later, it:

1. runs `apm-flow init`, converts its `labels.yml` into `.github/apm.yml` (keeping its `Area:*` values, `Source:Ops`, `branchPrefix`, `dependsPattern`, `identity: app`), and moves its markers to `apm:` (agents read only new markers after the switch, so in-flight issues need one fresh marker comment);
2. installs the skills for its providers and moves project rules into `AGENTS.md`, `commands.*` and its verifier memory;
3. retires its status, monitor, report and dispatcher scripts and its bot wrappers in favor of `apm-flow` and `identity: app`.

