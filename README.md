<p align="center">
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img alt="APM: your AI coding agents, shipping like a team. From GitHub issue to merged PR, agents plan, build, review and verify in parallel" src="docs/assets/readme-hero-en.jpg">
</p>

# APM: the program manager for AI coding agents

**One person, one AI engineering team.** APM (Agent Program Manager) is an open-source orchestrator for AI coding agents such as Claude Code and Codex. It takes issues from GitHub and moves them through a delivery line: plan, code, test, review and verify. You approve what merges.

You do not watch each agent session or copy prompts between them. Agents cannot change `main` on their own. You do three things: **set priorities, answer questions and approve merges**.

> [!IMPORTANT]
> **APM runs inside [Paseo](https://paseo.sh) today.** The APM engine and board run in Paseo.[^paseo]
> **We plan a standalone version that runs without Paseo.**

## Why APM

- **Agents work as a team.** A planner, an implementer, reviewers and a verifier hand one issue to each other. The agent that writes the code never reviews its own work.
- **Every change gets checked.** Each change gets local tests, an independent review, a verifier check and GitHub CI. You approve one exact commit, and the engine merges it on a fresh `main`.[^merge]
- **Use all of your subscriptions.** Six agent CLIs share the work.[^providers] When one account reaches its quota, the next one continues. This repository merged 51 PRs in 24 hours.[^throughput]
- **A supervisor keeps the work moving.** In Copilot mode it advises on each decision. In Autopilot mode it answers routine requests, approves qualified PRs and wakes you only when it must.[^supervisor]
- **You set the rules.** Each role gets only the access it needs. You add `allow`, `ask` and `deny` entries. No agent can push to `main` or merge.[^permissions]
- **It learns.** A bug fix comes with the check that would have caught the bug, when such a check is possible. The verifier keeps the lessons. You name the skills that each job must use, and the verifier checks that each run used them.
- **GitHub stays the record.** Issue states, review comments and approvals are labels and comments in GitHub. Your team needs no new tool.

## From issue to merged code

![One issue from Ready to merged. The planner, implementer, reviewers and verifier hand off the work. The engine runs each step, and you approve one exact commit. Below: the three supervisor modes. In Idle you answer every request. In Copilot the supervisor advises. In Autopilot it answers routine requests](docs/assets/readme-delivery-flow-en.png)

1. **Dispatch.** Move an issue to `Ready`. The engine selects it by priority and dependencies and starts an agent.[^dispatch]
2. **Build and review.** The agent writes code and runs tests in its own Git worktree, then opens a PR. Other agents review and verify the PR.
3. **Merge.** You approve on the board, or the supervisor approves in Autopilot mode. The engine merges the PR, closes the issue and cleans up. When an agent needs a decision, it asks on the board. Other work continues.

## Highlights

| | |
|---|---|
| <img alt="Roles, not prompts: each agent gets a role and only the permissions of that role" src="docs/assets/readme-feature-roles-en.jpg"> | <img alt="Approved, merged, cleaned up: the engine lands each PR on a fresh main, one at a time" src="docs/assets/readme-feature-ship-en.jpg"> |
| <img alt="Every agent, one pool: six agent CLIs share the work, and the next one continues when one runs out of quota" src="docs/assets/readme-feature-pool-en.jpg"> | <img alt="It runs while you sleep: the supervisor modes Idle, Copilot and Autopilot, with an Autopilot log" src="docs/assets/readme-feature-supervisor-en.jpg"> |
| <img alt="It learns: a fix ships with the check that catches it, and the verifier remembers the lesson" src="docs/assets/readme-feature-learns-en.jpg"> | <img alt="Your skills, enforced: the config names the skills each job must use, and the verifier checks the evidence" src="docs/assets/readme-feature-skills-en.jpg"> |

## The board

One board shows the progress, decisions and PRs of all your repositories. It works on a phone and in a browser, in English or Simplified Chinese.

| Agents: where each issue is | For you: what waits for you |
|---|---|
| <img alt="Agents tab: each issue moves on a lane through Plan, Implement, Review, Verify, Approval and Merge" src="docs/assets/board-agents-live.png"> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-reviews-dark.png"><img alt="For you tab with permission requests, issue drafts and questions from agents" src="docs/assets/board-reviews-light.png"></picture> |
| **Tasks: issues by state** | **Stats: delivery and cost** |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-tasks-dark.png"><img alt="Tasks board with issues in columns by state" src="docs/assets/board-tasks-light.png"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-stats-dark.png"><img alt="Stats tab with merged PRs, cycle time, cost and permission requests" src="docs/assets/board-stats-light.png"></picture> |

The screenshots show sample data.[^screenshots]

## Quick start

You need [Paseo](https://paseo.sh), Node.js 22.6 or later, Git, the GitHub CLI (`gh`) with a signed-in account, and one AI coding agent CLI.

```sh
npm install -g github:Frees0u1/apm#v0.7.4
cd your-repo
apm-flow setup
paseo plugin install git:Frees0u1/apm --ref v0.7.4
```

Open the APM board in Paseo. Select your repository and turn on the engine. Move an issue to `Ready`, and an agent starts work.[^setup]

## Early development

APM is in early development. Try it, open issues and send PRs: we welcome contributors.

Do you have a project that needs only a developer? Start a [discussion](https://github.com/Frees0u1/apm/discussions) and we can talk about collaboration.

## Documentation

| Topic | Guide |
|---|---|
| Short answers | [FAQ](docs/faq.md) |
| Install and upgrade | [Setup](docs/setup.md) |
| Issue states, review and merge | [Workflow](docs/workflow.md) |
| Models, quota and profiles | [Configuration](docs/configuration.md) |
| Engine and supervisor | [Running the agents](docs/running-agents.md) · [Supervisor](docs/supervisor.md) |
| Permissions, bot identity and MCP | [Headless permissions](docs/headless-permissions.md) · [Bot identity](docs/bot-identity.md) · [MCP auth](docs/mcp-auth.md) |
| Board and design review | [Board](docs/board.md) · [Feature map](docs/board-feature-map.md) · [Design review](docs/figma-design-review.md) |
| Best practices, development and releases | [Best practices](docs/best-practices.md) · [Development](docs/development.md) · [Changelog](CHANGELOG.md) |

To contribute, read [Contributing](CONTRIBUTING.md), [Agent instructions](AGENTS.md) and [Security](SECURITY.md).

## Notes

[^paseo]: The APM engine and the board run as a Paseo plugin. The `apm-flow` CLI works without Paseo for setup, status and configuration. The delivery loop needs Paseo.
[^throughput]: The APM bot opened 41 of the 51 PRs. One Pro-tier account can merge about 4–8 small PRs per day (an estimate). See [Throughput](docs/workflow.md#throughput) for the measurement method.
[^merge]: The engine merges only when the verifier passes and CI is green on the current `main`. See the [merge spec](workflow/spec/merge.md).
[^providers]: APM supports Claude Code, Codex, CodeBuddy Code, Antigravity CLI, OpenCode, Muse and custom CLIs. Each role can use a different provider, model and quota pool, with automatic fallback. See the [provider reference](docs/configuration.md#provider-reference).
[^permissions]: The permission rules apply whatever the prompt says. Agents write to GitHub through a GitHub App, not through your personal account. Each GitHub post passes a privacy check.
[^supervisor]: The supervisor has three modes: `idle` (off), `copilot` (advice only) and `autopilot` (it answers routine permission requests and approves qualified PRs under strict rules).
[^dispatch]: The engine reads queue priority, dependencies, free capacity and provider quota. It sends a large issue to a planner agent first.
[^screenshots]: `npm run screenshots` makes the screenshots from fixture data. `scripts/readme-hero/render.mjs` makes the top image, and `scripts/readme-flow/render.mjs` makes the delivery image. The Highlights images are frames of the APM promo video.
[^setup]: If `apm-flow setup` prints `STOP`, do its instruction and run it again. Then ask your agent to run the `apm-setup` skill. To update the plugin, run `paseo plugin update apm --ref v<version>`.
