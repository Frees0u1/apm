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

APM (Agent Program Manager) takes on the coordination work of a technical program manager. It moves work from the GitHub backlog through planning, implementation, review, verification, revisions, merge and follow-up. Agents hand off work by role, and independent changes move in parallel. Issue status, reviews and approvals stay in GitHub. Maintainers set priorities, resolve trade-offs and approve the commits that ship.

## How a change ships

![Delivery flow from the GitHub queue through dispatch, implementation, review and revision, maintainer approval, and merge with follow-up.](docs/assets/readme-delivery-flow-en.png)

1. **Dispatch and implement.** The APM engine, running inside Paseo, picks eligible issues using the queue, dependencies, available worker slots and the providers' usage as Paseo reports it, and starts each worker as a Paseo agent. Different issues can run in parallel, each in its own Git worktree. Larger work can go to a planner first.
2. **Review and verify.** An implementer runs three rounds of review and checks CI on the pushed head. A separate verifier checks the PR against the task and sends it back for revision when needed. Each agent run carries a unique run id, and a report from an earlier run is not read as the current one.
3. **Approve and land.** A maintainer approves a specific commit. The lander takes the merge lock for the PR's base, rebases, waits for the checks, merges and cleans up; it never waits for other agents, and the engine records each merge as a `merged` event. Agents surface blockers that require a decision so other work can continue.

## Get more out of your AI subscriptions

- **51 PRs merged in 24 hours in this repository.** The APM bot opened 41 of them.
- **An estimated 4–8 small PRs merged per day** with one Pro-tier or equivalent account.

[Measurement and estimation method](docs/workflow.md#throughput).

## Highlights

- **GitHub-native state machine.** Issues and PRs move through explicit GitHub labels from the backlog through design, implementation, review, or a blocker. A maintainer approves a specific commit.
- **Multi-agent orchestration across providers.** Use Claude Code, CodeBuddy Code (`codebuddy`), Codex, Antigravity CLI (`agy`), OpenCode (`opencode`), Gemini CLI (`gemini`), or a configured CLI. Set models, reasoning effort and quota pools by role, with configurable fallback when a provider reaches its limit. Workers run as Paseo agents that the engine starts, labels and tracks (`apm-flow start <role> <n>` asks it for one), with one Paseo workspace per issue and agents named by role; a provider you name with `--provider` that is paused is refused, not silently switched. Headless `agy` runs get per-role permission rules generated from the role policies (a repository's `.github/apm/agy-settings.json` only adds to them), including git access in linked worktrees with the sandbox on ([details](docs/headless-permissions.md)).
- **Three rounds of review and a CI gate.** The implementer runs a self-review, independent review in parallel and a final self-review. `apm-flow ci` checks the pushed head before it goes to the maintainer.
- **Issue hygiene stays visible without blocking delivery.** CI reports label and type problems in existing issues as a warning; code checks on pull requests remain blocking.
- **An engine, an overseer for judgment, bot identity and usage stats.** The engine runs the loop on its own — including promoting the best eligible `Backlog` issue to `PendingPick` when `PendingPick` has no ready work for the free capacity and provider quota is under `dispatch.backlog.quotaPercent` (`backlog.promote` events show in `apm-flow status` and the APM panel; `dispatch.backlog.enabled: false` turns it off). The overseer only answers the decisions the engine cannot settle by rule (`apm-flow overseer start`, `apm-flow decide`) and records your standing instructions as rules (`apm-flow rules add`). When a provider's usage passes `quota.pausePercent`, the engine pauses it until the window resets, and hands off retried workers and an engine-owned overseer to the next available provider with their Paseo conversation context attached. Agents run under **role-based access control**: each role may do only what its job needs, routine work goes ahead without asking you, and a few things (merging by anyone but the lander, pushing to the default branch) stay off limits whatever a prompt says ([how it works](docs/headless-permissions.md)). Agents write to GitHub as a GitHub App, never silently as your own login, and you can track time, tokens and estimated cost by role with `apm-flow stats`.
- **One-command repository setup, discovery and MCP inventory.** `apm-flow setup` checks prerequisites, writes config, syncs labels, installs skills and runs doctor. `apm-flow repos` lists every APM repository on the machine from the local registry (`${APM_CONFIG_HOME:-${XDG_CONFIG_HOME:-~/.config}/apm}/repositories.json`) and optional `--scan` roots. `apm-flow mcp list` inventories MCP servers across those repositories and providers (`claude`, `codex`, `codebuddy`, `agy`), de-duplicating shared servers and reporting each server's auth state ([details](docs/mcp-auth.md)).
- **Profiles and runtime overrides.** Keep run policy in a local profile outside the checkout and switch with `apm-flow profile use <name>`; the kit ships built-in templates (`balanced`, `claude-only`, `codebuddy-only`, `frugal`) available in every repository without copying them (`apm-flow profile new <name> --from repo:<template>`), and a repository may optionally add or override templates under `.github/apm/profiles/`. Change a value for a while with `apm-flow override`, turn a repository's engine off gracefully (`apm-flow pause` to drain live runs) or immediately (`apm-flow pause --now` to cancel and archive live runs, resuming them as continuations with `apm-flow resume [--restart-stopped | --drop-stopped]`), pause one provider with `--provider <p>`, defer with a reason with `apm-flow defer`, and see where every value comes from with `apm-flow config explain`. `.github/apm.yml` is no longer read: `apm-flow migrate` imports it and the v1 state files (pauses, cooldowns, deferrals, holds, agents still running; work whose issue or PR has since closed is not restarted) once, drops retired keys (such as the `dispatch` schedule job) with a note, and refuses while the repository's facts live only in that file ([details](docs/configuration.md#profiles-overrides-and-the-runtime-layer)).
- **Optional Paseo board.** Track each repository in its own lane with its engine's state (running, draining with runs left, off, paused, or paused for quota with when it resumes), turn the engine off via **Drain** or **Stop now** (with a live-agent confirmation) and **Resume** (choosing which stopped runs to continue), answer what waits on you (decisions, permission requests) and change the run settings in the **APM** panel, see active agents and blockers, open PR summaries, approve a specific commit or accept a design draft, preview new requests with screenshots, and inspect agent stats. Optionally, a GitHub webhook listener on the Paseo host (off by default, set under **Webhook** in Board settings) refreshes the boards the moment GitHub reports a change, behind a reverse proxy or tunnel you run ([details](docs/board.md)).

## Quick start

Install Node.js 22.6 or later, Git, GitHub CLI, and at least one supported agent CLI. Sign in with `gh auth login`, then run these commands:

```sh
npm install -g github:Frees0u1/apm
cd your-repo
apm-flow setup
```

Setup initializes the repository config, syncs GitHub labels, installs the skills it finds a provider for, and runs `apm-flow doctor`. If it prints `STOP`, follow the instruction and run setup again. Restart your agent session and ask it to run the `apm-setup` skill. See the [setup guide](docs/setup.md) for prerequisites, pinned installs and troubleshooting.

The engine runs inside Paseo with the APM plugin and ticks each repository on its own. To talk with it, start an overseer session in the repository (`APM_ROLE=overseer claude`, then ask it to run the overseer): `apm-flow overseer start` claims the repository and shows everything that needs a judgment in one screen. A GitHub App gives agents and engine reads their own identity and quota on GitHub (keeping your personal login for maintainer actions like Approve and Move), and agents never fall back to your login if its token cannot be minted. See [running the agents](docs/overseer.md) and [bot identity](docs/bot-identity.md).

## Optional visualization

The Paseo board gives you a view of the pipeline: queued work, active agents, blockers and PRs waiting for review. A Tasks card shows chips for whichever of priority, size, issue type and mode it has, plus a one-click primary action button per workflow state (**Ready**, **Start now**, **Open agent**, **Review design**, **Review**, or **Answer** on Blocked cards with open items) acting through the v2 engine or opening the relevant view, and both issue and PR cards show a **Manual** badge with a one-click **Take over** / **Hand back** toggle for the `Manual` mode label (when `Manual` is set on an issue or its linked PR, the engine cancels active non-forced runs and starts no automatic workers unless `--force` is passed explicitly). On the Reviews board, an approved PR whose issue is Blocked leaves Pending merge and shows what the maintainer must answer, an approved PR waiting behind another landing shows why ("Queued: PR #N is landing"), and approving a code PR with no verifier verdict shows a warning-styled confirmation ("No verifier verdict for this commit" with **Approve anyway**) pinned to the commit. The board currently runs as a Paseo plugin. A standalone web page is one possible future interface for the same workflow. You can run and review work through the terminal and GitHub today.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-tasks-dark.png">
  <img alt="Paseo Tasks board showing queued issues, active agents, blocked work, and issues waiting for review" src="docs/assets/board-tasks-light.png">
</picture>

```sh
paseo plugin install git:Frees0u1/apm --ref v<version>
paseo plugin update apm --ref v<version>
```

Install and upgrade from a release tag (a directory install is for developing the board only). Select your repositories in the board after installing it. See the [board guide and screenshots](docs/board.md).

## Documentation and contributing

| Topic | Guide |
|---|---|
| Installation, upgrades and troubleshooting | [Setup](docs/setup.md) |
| Issue states, review, verification and landing | [Workflow](docs/workflow.md) |
| Models, quota, concurrency and repository settings | [Configuration](docs/configuration.md) · [Single Claude subscription and quota reserve](docs/configuration.md#single-claude-subscription) |
| Engine, overseer, quota and stats | [Running the agents](docs/overseer.md) |
| Engine: Paseo workers started by the board's engine host, `apm-flow start`, run registry, admission gate (`apm-flow admit`), report delivery (last message, then `.apm/outbox/`) and publishing with the bot identity, verifier timeout, signals, decisions (`apm-flow decide`), `apm-flow engine` | [Running the agents](docs/overseer.md#engine-core) · [spec](workflow/spec/engine.md) |
| Permissions (role policies, broker, preflight: `apm-flow doctor`, `apm-flow identity check`) and bot attribution | [Permissions](docs/headless-permissions.md) · [spec](workflow/spec/permissions.md), [GitHub App](docs/bot-identity.md) |
| MCP server inventory and auth states (`apm-flow mcp list`) | [MCP auth](docs/mcp-auth.md) · [spec](workflow/spec/mcp.md) |
| Design review and Figma | [Design review](docs/figma-design-review.md) |
| Feedback, development and releases | [Development](docs/development.md) |

Formal releases use plain `0.6.x` versions by default. Only the repository owner can authorize the next minor. CI and the Release workflow verify that the board installs from Git and reaches `running` before a release is tagged. Builds after a release tag include a commit hash.

When contributing a user-visible change, update both READMEs, the relevant docs and spec, and the changelog in the same PR. See [Contributing](CONTRIBUTING.md), [agent instructions](AGENTS.md) and [Security](SECURITY.md).
