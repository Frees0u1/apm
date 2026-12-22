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

# APM: AI coding agents from GitHub issue to merged PR

**The TPM for the agent era. Automate the delivery cycle and get more out of your AI subscriptions.**

APM (Agent Program Manager) is an open-source orchestrator for AI coding agents. It takes GitHub issues from the backlog to merged pull requests. Agents plan, implement, review and verify in parallel. Each agent works in its own Git worktree. You set the priorities, answer the decisions and approve the commits that ship.

> [!IMPORTANT]
> **APM runs inside [Paseo](https://paseo.sh) today.** You need Paseo to run the agents.[^paseo] **We plan a standalone version.**

![APM Agents tab: each issue moves on a lane through Plan, Implement, Review, Verify, Approval and Merge](docs/assets/board-agents-live.png)

## How a change ships

![Delivery flow: queue, dispatch, implementation, review, approval and merge](docs/assets/readme-delivery-flow-en.png)

1. **Dispatch.** The engine selects the next issue from GitHub and starts an agent on it.[^dispatch]
2. **Review.** The agent tests its change and opens a PR. Other agents review and verify the PR. GitHub CI checks every push.
3. **Merge.** You approve a commit. The engine merges the PR and cleans up.[^merge] When an agent needs a decision, it asks you on the board, and other work continues.

## Results

- **51 PRs merged in 24 hours** in this repository. The APM bot opened 41 of them.[^throughput]
- **About 4–8 small PRs merged per day** with one Pro-tier account.

## Highlights

- **GitHub stays the source of truth.** Issue states, reviews and approvals are labels and reviews in GitHub.
- **Many agents, one queue.** Use Claude Code, Codex, CodeBuddy Code, Antigravity CLI, OpenCode, Muse or a custom CLI.[^providers]
- **Quota-aware.** APM pauses an agent at its quota limit and moves the work to another agent.
- **A supervisor agent.** It watches the work, gives advice, or answers routine requests for you.[^supervisor]
- **Safe by default.** Each agent gets only the permissions that its role needs. Agents cannot push to `main` or merge a PR.[^permissions]
- **Notifications.** You choose which events reach you.

## The board

The board shows each repository's queue, agents, decisions and PRs. It also works on a phone.

| For you | Tasks |
|---|---|
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-reviews-dark.png"><img alt="For you tab with the decisions that wait for you" src="docs/assets/board-reviews-light.png"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-tasks-dark.png"><img alt="Tasks board with issues in columns by state" src="docs/assets/board-tasks-light.png"></picture> |
| **APM** | **Stats** |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-apm-dark.png"><img alt="APM tab with the running agents, the engine and the supervisor mode" src="docs/assets/board-apm-light.png"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-stats-dark.png"><img alt="Stats tab with merged PRs, cycle time, cost and permission requests" src="docs/assets/board-stats-light.png"></picture> |

The screenshots show sample data.[^screenshots]

## Quick start

You need [Paseo](https://paseo.sh), Node.js 22.6 or later, Git, the GitHub CLI (`gh`) and one supported agent CLI.

```sh
npm install -g github:Frees0u1/apm
cd your-repo
apm-flow setup
paseo plugin install git:Frees0u1/apm --ref v0.7.2
```

Then open the board in Paseo, select your repository and turn on the engine. Move an issue to `Ready`, and an agent starts work.[^setup]

## Documentation

| Topic | Guide |
|---|---|
| Install and upgrade | [Setup](docs/setup.md) |
| Issue states, review and merge | [Workflow](docs/workflow.md) |
| Models, quota and profiles | [Configuration](docs/configuration.md) |
| Engine and supervisor | [Running the agents](docs/running-agents.md) · [Supervisor](docs/supervisor.md) |
| Permissions, bot identity and MCP | [Headless permissions](docs/headless-permissions.md) · [Bot identity](docs/bot-identity.md) · [MCP auth](docs/mcp-auth.md) |
| Board and design review | [Board](docs/board.md) · [Feature map](docs/board-feature-map.md) · [Design review](docs/figma-design-review.md) |
| Best practices, development and releases | [Best practices](docs/best-practices.md) · [Development](docs/development.md) · [Changelog](CHANGELOG.md) |

See [Contributing](CONTRIBUTING.md), [Agent instructions](AGENTS.md) and [Security](SECURITY.md).

## Notes

[^paseo]: The APM engine and the board run as a Paseo plugin. The `apm-flow` CLI works without Paseo for setup, status and configuration. It cannot run the delivery loop without Paseo.
[^dispatch]: The engine reads queue priority, dependencies, free capacity and provider quota. It sends a large issue to a planner agent first.
[^merge]: The engine merges only when CI is green on the current `main` and the verifier passes. It then deletes the branch and closes the issue. See the [merge spec](workflow/spec/merge.md).
[^throughput]: See [Throughput](docs/workflow.md#throughput) for the measurement method. The daily figure is an estimate.
[^providers]: Each role can use a different provider, model and quota pool, with automatic fallback. See the [provider reference](docs/configuration.md#provider-reference).
[^supervisor]: The supervisor has three modes: `idle`, `copilot` (it gives advice on decision cards) and `autopilot` (it answers routine permissions and approves qualified PRs under strict rules).
[^permissions]: The permission rules apply whatever the prompt says. Agents write to GitHub through a GitHub App, not through your personal login. Each GitHub post passes a privacy check.
[^screenshots]: The screenshots come from fixture data with `npm run screenshots`.
[^setup]: If `apm-flow setup` prints `STOP`, do its instruction and run it again. Then ask your agent to run the `apm-setup` skill. To update the plugin, run `paseo plugin update apm --ref v<version>`.
