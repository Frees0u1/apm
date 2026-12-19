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

# APM — The TPM for the agent era

**Automate the full delivery cycle and get more out of your AI subscriptions.**

APM (Agent Program Manager) coordinates AI coding agents from backlog to merge. Agents handle planning, implementation, review, verification, and revision in parallel across isolated Git worktrees. Issue states, reviews, and approvals stay in GitHub. Maintainers set priorities, resolve blockers, and approve the exact commits that ship.

## How a change ships

![Delivery flow from the GitHub queue through dispatch, implementation, review and revision, maintainer approval, and merge with follow-up.](docs/assets/readme-delivery-flow-en.png)

1. **Dispatch and implement.** The APM engine runs inside Paseo. It selects eligible issues from GitHub using queue priority, dependencies, available capacity, and provider quota. It starts each worker in its own Git worktree, and routes large issues to a planner first.
2. **Review and verify.** The implementer runs configured checks and local tests before pushing and handing over, then runs a self-review. Independent reviewers inspect the pull request in parallel, GitHub CI judges every push, and a separate verifier checks the PR against the plan. Each run carries a unique run id so old reports are never reused.
3. **Approve and merge.** A maintainer approves a specific commit. Once CI is green and verification passes, the APM engine merges the PR directly, deletes the branch, closes the issue, and cleans up the session ([merge spec](workflow/spec/merge.md)). When a decision is needed, agents mark the issue `Blocked` so other work continues.

## Get more out of your AI subscriptions

- **51 PRs merged in 24 hours in this repository.** The APM bot opened 41 of them.
- **An estimated 4–8 small PRs merged per day** with one Pro-tier or equivalent account.

See [Throughput](docs/workflow.md#throughput) for the measurement method.

## Highlights

- **GitHub-native state machine.** Issues and PRs move through explicit GitHub state labels from backlog to merge. Maintainers always approve a specific commit ([Workflow](docs/workflow.md)).
- **Multi-provider orchestration.** Route roles across Claude Code (`claude`), CodeBuddy Code (`codebuddy`), Antigravity CLI (`agy`), Codex (`codex`), OpenCode (`opencode`), Muse (`muse`), or a custom CLI. Configure models, reasoning effort, and quota pools per role with automatic fallback ([Provider reference](docs/configuration.md#provider-reference)).
- **Local tests, independent review, and CI.** Implementers run configured checks and tests locally before pushing and handing over. Other roles do not run tests and read GitHub CI instead ([Implementation, self-review, and reviewers](docs/workflow.md#implementation-self-review-and-reviewers)).
- **Engine, three-mode supervisor, and bot identity.** The engine runs the delivery loop, promotes eligible `Backlog` issues when `Ready` is empty, and pauses providers at `quota.pausePercent` ([Running the agents](docs/running-agents.md)). The supervisor runs in `idle`, `copilot` (writes advice on decision cards), or `autopilot` (handles routine permissions, stalls, and qualified PR approvals under strict authorization gates) ([Supervisor](docs/supervisor.md)). Agents act through a GitHub App identity and never fall back to your personal login ([Bot identity](docs/bot-identity.md)).
- **Role-based access control.** Each agent role receives only the permissions its job requires. Forbidden actions, such as pushing to the default branch or merging a PR directly, stay blocked regardless of prompt input ([Headless permissions](docs/headless-permissions.md)).
- **Profiles, overrides, and discovery.** Store run policy in local profiles outside your checkout, apply temporary overrides with `apm-flow override`, and pause or resume runs gracefully ([Profiles, overrides and the runtime layer](docs/configuration.md#profiles-overrides-and-the-runtime-layer)). List configured repositories with `apm-flow repos` and audit MCP servers across providers with `apm-flow mcp list` ([MCP auth](docs/mcp-auth.md)).
- **Optional Paseo board.** Track repositories in lanes, control the engine, answer decisions, approve commits, file new requests, inspect usage stats, and watch the Agents tab production line with replay in Paseo ([The Paseo board](docs/board.md)).

## Quick start

Prerequisites:

- Node.js 22.6 or later
- Git
- GitHub CLI (`gh`), signed in with `gh auth login`
- At least one supported agent CLI

Install APM and initialize your repository:

```sh
npm install -g github:Frees0u1/apm
cd your-repo
apm-flow setup
```

Next steps:

1. If `apm-flow setup` prints `STOP`, follow its instruction and run `apm-flow setup` again.
2. Restart your agent session and ask it to run the `apm-setup` skill to finish verification and bot identity setup.
3. Start the engine by installing the Paseo plugin below, or run `apm-flow supervisor start` in your repository to inspect status and open decisions.

See [Setup in detail](docs/setup.md) for pinned installs, manual setup, and troubleshooting. See [Bot identity](docs/bot-identity.md) to configure a GitHub App for agent writes.

## Optional visualization

The Paseo board displays queued issues, active agents, blockers, and PRs waiting for review across one or more repositories. It lets you control the engine, toggle `Manual` mode, approve commits, accept design drafts, file new requests, and view usage statistics. Its Agents tab shows each work item on a lane through the five stations, with a replay of past events. You can also run the full workflow from the terminal and GitHub without the board.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-tasks-dark.png">
  <img alt="Paseo Tasks board showing queued issues, active agents, blocked work, and issues waiting for review" src="docs/assets/board-tasks-light.png">
</picture>

Install and upgrade the plugin from a release tag:

```sh
paseo plugin install git:Frees0u1/apm --ref v<version>
paseo plugin update apm --ref v<version>
```

After installation, open the board and select your repositories. Use a directory install only when developing the board. See [The Paseo board in detail](docs/board.md) for screenshots and controls.

## Documentation and contributing

| Topic | Guide |
|---|---|
| Installation, upgrades, and troubleshooting | [Setup](docs/setup.md) |
| Issue states, review, verification, and merging | [Workflow](docs/workflow.md) · [Merge spec](workflow/spec/merge.md) |
| Models, quota, profiles, and repository settings | [Configuration](docs/configuration.md) · [Single Claude subscription](docs/configuration.md#single-claude-subscription) |
| Three-mode supervisor (`idle`, `copilot`, `autopilot`) | [Supervisor](docs/supervisor.md) · [Supervisor spec](workflow/spec/supervisor.md) |
| Engine core, runtime controls, quota, and stats | [Running the agents](docs/running-agents.md#engine-core) · [Engine spec](workflow/spec/engine.md) |
| Role permissions, broker, and bot identity | [Headless permissions](docs/headless-permissions.md) · [Permissions spec](workflow/spec/permissions.md) · [Bot identity](docs/bot-identity.md) |
| MCP server inventory and authorization | [MCP auth](docs/mcp-auth.md) · [MCP spec](workflow/spec/mcp.md) |
| Design review and Figma capture | [Design review](docs/figma-design-review.md) |
| Board views, controls, and feature names | [Board](docs/board.md) · [Board feature map](docs/board-feature-map.md) |
| Code layout, handovers, and cost for parallel agents | [Best practices](docs/best-practices.md) |
| Feedback, development, and releases | [Development](docs/development.md) |

See [Contributing](CONTRIBUTING.md), [Agent instructions](AGENTS.md), and [Security](SECURITY.md).
