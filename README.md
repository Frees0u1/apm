<p align="center">
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/svg/logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/brand/svg/logo-color.svg">
    <img alt="APM — Agent Program Manager" src="docs/assets/brand/svg/logo-color.svg" width="319" height="80">
  </picture>
</p>

<h1 align="center">APM — Agent Program Manager</h1>

<p align="center">
  <strong>A GitHub workflow board and provider-neutral AI agent orchestration kit for repositories where people and coding agents ship together.</strong>
</p>

<p align="center">
  Manage GitHub issues and pull requests with <strong>Claude Code</strong>, <strong>Codex</strong>, and <strong>Antigravity CLI (<code>agy</code>)</strong> through a label-driven state machine, automated multi-round code review, CI gating, and an interactive <a href="https://paseo.sh">Paseo</a> kanban board (<code>apm</code> + <code>apm-flow</code>).
</p>

<p align="center">
  <a href="https://github.com/Frees0u1/apm/actions/workflows/ci.yml"><img src="https://github.com/Frees0u1/apm/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/Frees0u1/apm/releases"><img src="https://img.shields.io/github/v/release/Frees0u1/apm?color=20744A" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Frees0u1/apm?color=3b82f6" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D22.6-339933?logo=node.js&logoColor=white" alt="Node.js >= 22.6"></a>
  <a href="https://paseo.sh"><img src="https://img.shields.io/badge/Paseo-plugin%20%3E%3D0.18.2-20744A" alt="Paseo Plugin >= 0.18.2"></a>
  <a href="#quick-start"><img src="https://img.shields.io/badge/agents-Claude%20%7C%20Codex%20%7C%20AGY-6366f1" alt="Supported Agents: Claude, Codex, AGY"></a>
  <a href="https://github.com/Frees0u1/apm/stargazers"><img src="https://img.shields.io/github/stars/Frees0u1/apm?style=flat" alt="GitHub Stars"></a>
</p>

<p align="center">
  <a href="#highlights">Highlights</a> &middot;
  <a href="#quick-start">Quick Start</a> &middot;
  <a href="#screenshots">Screenshots</a> &middot;
  <a href="#the-workflow">The Workflow</a> &middot;
  <a href="#pick-your-setup">Setup</a> &middot;
  <a href="#documentation">Docs</a>
</p>

---

## Highlights

- **GitHub-native state machine** — Issues and PRs move through explicit state labels (`Backlog`, `Triage`, `PendingPick`, `Working`, `PendingDesign`, `PendingReview`, `Blocked`) with human-only approval signals and commit-pinned approvals.
- **Provider-neutral multi-agent orchestration** — Run **Claude Code**, **OpenAI Codex**, **Antigravity CLI (`agy`)**, or any custom CLI with per-role model tiers, reasoning efforts, quota pools, and automatic quota-wall failover.
- **Three-round review & CI gate** — Before asking a human to review, implementers run self-review, parallel independent reviewers, a final self-review, and wait for green CI on the pushed head (`apm-flow ci`).
- **Interactive Paseo board plugin** — Multi-repository lanes with live overseer health chips, color-coded state columns, clickable agent avatars on PR and Working issue cards, facts-only PR summaries, commit-pinned **Approve** / **Accept**, **New request** (with screenshot upload or paste), and an agent **Stats** view.
- **Safe unattended execution & bot identity** — Run interactively with the overseer skill or headless on a schedule (`apm-flow dispatch`), backed by scoped local permission profiles (`apm-flow permissions`), optional GitHub App bot attribution (`identity: app`), and per-role token/cost tracking (`apm-flow stats`).
- **One-command setup** — `apm-flow setup` checks prerequisites, initializes config, syncs GitHub labels, installs provider skills, and validates the repository with `apm-flow doctor`.

APM (**Agent Program Manager**) is two things that share one spec, for GitHub repositories where people and AI agents share the work:

- **The board**, a [Paseo](https://paseo.sh) plugin: one lane per repository with the overseer's status, issues in state columns, a PR review board, commit-pinned approve, an agent **Stats** view and **New request**, all through your own `gh` login. See [the board in detail](docs/board.md) and [OVERVIEW.md](OVERVIEW.md).
- **The workflow kit**, `apm-flow` plus agent skills: a label-driven state machine, a comment protocol, and skills that let agents pick up issues, open reviewed PRs and land them once a maintainer approves. It works with Claude Code, Antigravity CLI (`agy`), Codex, or any agent CLI you configure.

## Quick start

You need [Node.js](https://nodejs.org) 22+ and [git](https://git-scm.com/downloads). `apm-flow setup` tells you about anything else it needs: the [GitHub CLI](https://cli.github.com) 2.48+ signed in with `gh auth login`, and an agent CLI ([Claude Code](https://claude.com/claude-code), [Codex](https://github.com/openai/codex), or Antigravity CLI (`agy`)). Then three commands:

```sh
npm install -g github:Frees0u1/apm           # the newest code; pin a release with #v<version> (see Releases); a fork uses its own owner
cd your-repo                                 # the folder you cloned your GitHub repository into
apm-flow setup
```

`apm-flow setup` checks the tools, writes the config, syncs the labels, installs the skills for the agent CLIs it finds and runs `apm-flow doctor`. When something needs you, it stops with `STOP` and says exactly what to do; do it, then run `apm-flow setup` again.

Then restart your agent sessions and, in a new one, say "Run the apm-setup skill". To run the loop, start `APM_ROLE=overseer claude` in the repository and ask it to "run the overseer". Everything `setup` leaves for you, EACCES fixes, handing setup to an agent and keeping the install healthy: [docs/setup.md](docs/setup.md).

## Screenshots

### Tasks board — state-colored columns

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-tasks-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/board-tasks-light.png">
  <img alt="APM Tasks board showing state-colored columns (PendingPick, Working, Blocked, PendingReview) and live agent avatars on Working cards" src="docs/assets/board-tasks-light.png">
</picture>

*State-machine-enforced columns in per-state color families (`PendingPick` blue, `Working` green, `Blocked` red, `PendingReview` purple), with agent avatars on `Working` cards (and any other column with an active agent).*

### Pull request reviews — facts-only summary & commit-pinned Approve

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-reviews-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/board-reviews-light.png">
  <img alt="APM PR Reviews board showing To review, Working, and Pending merge columns with an expanded facts-only PR summary and commit-pinned Approve button" src="docs/assets/board-reviews-light.png">
</picture>

*Expandable facts-only PR summaries and commit-pinned **Approve** and **Accept** actions. This screenshot predates the **Revise** column.*

## The workflow

```mermaid
stateDiagram-v2
  [*] --> Backlog: maintainer or agent files work
  [*] --> Triage: issue forms, or scope needs a decision
  Triage --> PendingPick: maintainer hands it to an agent
  Backlog --> PendingPick: scheduled, or picked when the queue is empty
  PendingPick --> Working: agent claims
  Working --> PendingDesign: Design mode, draft PR
  PendingDesign --> Working: draft marked ready, or feedback
  Working --> PendingReview: 3 review rounds and PR, or revised, CI green
  PendingReview --> Working: maintainer asks for changes
  Working --> Blocked: needs a maintainer
  Blocked --> Working: reply, the agent resumes
  Blocked --> PendingPick: reply to a manual block
  PendingReview --> [*]: approved, rebased, CI green, merged, verified

  classDef queue fill:#dbeafe,stroke:#3b82f6,color:#1e3a8a
  classDef agent fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef maintainer fill:#ffedd5,stroke:#ea580c,color:#7c2d12
  class Backlog,PendingPick queue
  class Working agent
  class Triage,PendingDesign,PendingReview,Blocked maintainer
```

Colors say who has the ball: **blue** waits in the queue for an agent, **green** an agent is working, **orange** waits for a maintainer. Not drawn, to keep the entry states on top: a maintainer may defer a `Triage` issue to `Backlog`, and `/reject` on a PR sends its issue back to `Triage`. Any state can also go to `Blocked` when input is missing. The full diagram and every rule are in [states.md](workflow/spec/states.md).

Only maintainers give signals: an Approve review on the newest commit, `/approve` on their own PR after the newest commit, `/reject`, or any other review comment (rework). Review rounds, the CI gate, verdict labels, design review, landing and the overseer loop: [docs/workflow.md](docs/workflow.md).

## Pick your setup

| You want | Install | Then |
|---|---|---|
| The board only | `paseo plugin install git:<owner>/apm` | choose repositories in the board; no workflow CLI needed |
| An interactive overseer in Claude Code | `npm i -g github:<owner>/apm` | `apm-flow skills install --provider claude`; start `APM_ROLE=overseer claude`, then "run the overseer" |
| Codex | the same CLI | `apm-flow skills install --provider codex`; Codex runs work-issue, polish-pr and the verifier |
| Unattended runs | the same CLI | `schedule.jobs: [dispatch]` in `.github/apm.yml`, then `apm-flow schedule install` |

Agents act as your `gh` login by default; for work told apart from yours, give them a [bot identity](docs/bot-identity.md) (`identity: app`, strongly recommended).

## Documentation

| Topic | Page |
|---|---|
| Setup in detail: what `apm-flow setup` does, what is left, upgrades | [docs/setup.md](docs/setup.md) |
| Configuration: the two config files, models, pools, reasoning effort, provider routing, quota fallback | [docs/configuration.md](docs/configuration.md) |
| The workflow: review rounds, CI gate, verdict labels, design review, landing, the overseer loop | [docs/workflow.md](docs/workflow.md) |
| Running the agents: overseer, spawn, watch, unattended dispatcher, backlog pick, `apm-flow stats` | [docs/overseer.md](docs/overseer.md) |
| The Paseo board: lanes, New request, Reviews and verdicts, agent avatars, Stats view | [docs/board.md](docs/board.md) |
| Headless permissions per provider (Claude Code, Codex, `agy`) | [docs/headless-permissions.md](docs/headless-permissions.md) |
| Bot identity (GitHub App) | [docs/bot-identity.md](docs/bot-identity.md) |
| Figma for design review | [docs/figma-design-review.md](docs/figma-design-review.md) |
| Feedback, development, versions and releases | [docs/development.md](docs/development.md) |

Formal releases use plain `0.6.x` versions by default. Only the repository owner can authorize the next minor. Builds after a release tag include a commit hash.

Also: [workflow/spec/](workflow/spec/) (the protocol), [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [CHANGELOG.md](CHANGELOG.md) and the design record [docs/workflow-kit-plan.md](docs/workflow-kit-plan.md).

## Feedback and contributing

Found a bug in `apm-flow` or a skill? File it from any directory with `apm-flow feedback bug --title "…" "What I ran, what I saw, what I expected."` ([details](docs/development.md#feedback)). To work on APM itself: `npm ci`, `npm run typecheck`, `npm test`, `node bin/apm-flow.mjs lint` ([docs/development.md](docs/development.md)).

**Keep the README in step.** A change to anything a user sees (a command or flag, a config key, a skill's behavior, the workflow, CI, install or release) updates the README (and its Chinese version, [README.zh-CN.md](README.zh-CN.md)) and the page in `docs/` that holds the detail, in the same pull request, along with the CHANGELOG and the spec. Agents follow the same rule from [AGENTS.md](AGENTS.md).
