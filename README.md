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
  <a href="#adopt-the-kit"><img src="https://img.shields.io/badge/agents-Claude%20%7C%20Codex%20%7C%20AGY-6366f1" alt="Supported Agents: Claude, Codex, AGY"></a>
  <a href="https://github.com/Frees0u1/apm/stargazers"><img src="https://img.shields.io/github/stars/Frees0u1/apm?style=flat" alt="GitHub Stars"></a>
</p>

<p align="center">
  <a href="#highlights">Highlights</a> &middot;
  <a href="#screenshots">Screenshots</a> &middot;
  <a href="#the-workflow">The Workflow</a> &middot;
  <a href="#adopt-the-kit">Quick Start</a> &middot;
  <a href="#usage-by-environment">Usage</a> &middot;
  <a href="#bot-identity">Bot Identity</a> &middot;
  <a href="#develop">Develop</a>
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

- **The board**, a [Paseo](https://paseo.sh) plugin: one lane per repository, headed by what that repository's overseer on this host is doing (running, scheduled, paused, stopped or off) and how many issues and PRs it has dispatched; issues in columns by state label (agent work first, moves limited to the state machine, each column and its cards in their own soft color family), a PR review board (To review, Revise, Working, Pending merge) with a facts-only summary, commit-pinned approve and design accept, an agent **Stats** view (runs, active time, tokens and estimated cost per role and per issue), and **New request**, which files an issue from a sentence, all through your own `gh` login. See [OVERVIEW.md](OVERVIEW.md).
- **The workflow kit**, `apm-flow` plus agent skills: a label-driven state machine, a comment protocol, and skills that let agents pick up issues, open reviewed PRs and land them once a maintainer approves. It works with Claude Code, Antigravity CLI (`agy`), Codex, or any agent CLI you configure.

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

Before asking for review, an implementer reviews its work in three rounds (a self-review, independent reviewers in parallel, whom it waits for, and a final self-review), then passes the CI gate: `apm-flow ci <pr>` waits until GitHub shows the commit just pushed as the PR's head and its checks are green. Red CI is the implementer's to fix. A revise moves the PR to `Working` while it runs, then the implementer moves the issue and the PR back to `PendingReview` (a design draft back to `PendingDesign`). The dispatcher (after a run that waits on the maintainer) and, for a PR that is not a draft, the overseer (after a verifier pass on the current head) do it too if it did not.

Agents name the first entry of `maintainers` as reviewer when they create a PR, drafts included (`gh pr create --reviewer <login>`), and check that GitHub recorded it; a request GitHub refuses is explained in the PR body. CI and the `apm:awaiting-approval` marker, not the request, still say when a PR is ready (a marker counts anywhere in the comment's leading marker lines, for example after `<!-- apm:report -->`; [states.md](workflow/spec/states.md)). GitHub never accepts a PR's author as its reviewer, so with `identity: human` a PR has no request and you use `/approve`. Your review removes your request, so whenever a PR waits on you again the agent, and after its run the dispatcher, restores it.

**Verdict labels.** The verifier stays read-only. When its report is posted on the PR (`apm-flow report post --pr <n>`, which the overseer runs with the verifier's message), the workflow labels the PR `Verdict:Pass` or `Verdict:Fail` and removes the other. The report names the PR head it checked (`head` in the envelope, required on a pass or fail), and a label holds only for that commit:
- a push clears it: `apm-flow pr-label` (run after every push), the dispatcher after each run on a PR, and `apm-flow verdict <pr>` all clear it. A push made outside the workflow (from the web, or a clone without `pr-label`) is caught at the start of the next dispatcher run, or by `apm-flow verdict` with no PR, which re-syncs every open PR that carries a verdict label;
- a late report for an older head never sets one;
- a verifier `needs-user` on the head, or one without a `head`, leaves neither label;
- a draft has neither, and a design draft's verdict no longer counts once the draft is accepted.

The board's Reviews tab places PRs by these labels (below). To turn it off, remove both labels from `labels` in `.github/apm.example.yml`: the workflow then sets none, and the board shows no shield and places PRs as before (the Revise column stays, empty). Labels already on the repository or its PRs stay until you delete them on GitHub.

**Design review happens on the draft PR's description.** For the first review and every revision of a `Design` draft, the design agent puts labeled **Before** and **After** screenshots of the same views and states, at comparable viewport sizes, in the draft PR's description. The description names the commit they were taken at. They are pushed to the repository's `pr-assets` branch under `pr-<PR number>/` and embedded by URL, so they render inline and the PR's diff carries no screenshot files just for review. GitHub's attachment upload (`gh --attach`) refuses GitHub App tokens, so agents writing as the App cannot use it; when even the push fails, the agent blocks and asks you instead of committing them to the PR's branch. When the Figma MCP server is set up and offers its zero-AI-credit Capture path, the agent also captures the running UI into Figma Design and links it next to the comparison; otherwise the description says why there is no link. Before accepting, check the rendered description: both images render, match, show the current proposal, and the Figma link or the reason is there; a verifier sent to a design draft checks the same ([design-review.md](workflow/spec/design-review.md)).

Only maintainers give signals: an Approve review on the newest commit, `/approve` on their own PR after the newest commit, `/reject`, or any other review comment (rework). An approval covers the commit it was given on: any change after it, other than the lander's rebase and conflict resolution that changes no behavior, needs a new one. Agents mark their comments with `<!-- apm:… -->` and prefix them with `[<agent>]`, so they never count as signals. The full protocol is in [workflow/spec/states.md](workflow/spec/states.md).

The overseer skill runs the loop: it dispatches implementers, sends an independent read-only verifier, and lands work after approval. Landing takes the repository's merge lock (`apm-flow merge-lock`: one landing at a time, a second lander waits its turn), runs the repository's own `preMerge` steps, rebases the PR onto the default branch, merges it, runs the post-merge flow (deploy, the repository's own `postMerge` steps, verification and cleanup) and releases the lock ([landing.md](workflow/spec/landing.md)). A merge that changes what running agents use (in this repository: the CLI, the workflow library, skills, agents, the package or the shared config) holds the fleet: its `preMerge` steps run `apm-flow merge-lock acquire --pr <n> --fleet`, which stops `apm-flow spawn` and `apm-flow dispatch` from starting agents and waits until no other agent runs, and its `postMerge` steps reinstall `apm-flow`, update the installed skills, sync labels and run doctor before the lock is released, so no agent runs on a version that no longer matches the merged config or report format. It routes every agent by a one-line report envelope and a fixed table ([report.md](workflow/spec/report.md)), and never reads diffs or transcripts itself. Without an interactive session, `apm-flow dispatch` runs the same work headless on a schedule.

## Adopt the kit

You need [Node.js](https://nodejs.org) 22+ and [git](https://git-scm.com/downloads). `apm-flow setup` tells you about anything else it needs: the [GitHub CLI](https://cli.github.com) 2.48+ signed in with `gh auth login`, and an agent CLI ([Claude Code](https://claude.com/claude-code), [Codex](https://github.com/openai/codex), or Antigravity CLI (`agy`)). Then three commands:

```sh
npm install -g github:Frees0u1/apm           # the newest code; pin a release with #v<version> (see Releases); a fork uses its own owner
cd your-repo                                 # the folder you cloned your GitHub repository into
apm-flow setup
```

If `npm install -g` fails with a permissions error (EACCES), your Node.js was installed for all users: install it with a version manager such as [nvm](https://github.com/nvm-sh/nvm) or [fnm](https://github.com/Schniz/fnm) instead, or run `npm config set prefix ~/.npm-global` and put `~/.npm-global/bin` on your PATH.

`apm-flow setup` does the rest in order:
1. It checks the tools, your `gh` sign-in and your push access.
2. It writes the config (`apm-flow init`), syncs the labels (`apm-flow labels sync`, or `--prune` with `--prune-labels`), and installs the skills for the agent CLIs it finds (`--provider` to choose).
3. It runs `apm-flow doctor`.

When something needs you, it stops with `STOP` and says exactly what to do. Do it, then run `apm-flow setup` again; what it already did is kept.

When it passes, it ends with **What is left**, only the items that apply, in order:
1. Restart your agent sessions, so they load the new skills.
2. In a new session, say "Run the apm-setup skill". It confirms the repository's settings with you and fills in the verifier memory from your `AGENTS.md`.
3. Commit the new `.github` files on a branch and open a PR; the apm-setup skill does this. Your own `.github/apm.yml` stays uncommitted.
4. Optional: remove unused unlisted GitHub labels if any were kept (`apm-flow labels sync --prune`, or rerun `apm-flow setup --prune-labels`).
5. Give your agents a [bot identity](#bot-identity).

`apm-flow setup --dry-run` previews what it would write. The doctor checks and "What is left" come only with the real run.

You can also hand all of it to your agent. Paste this into Claude Code, Codex, or Antigravity CLI, opened in your repository:

> Set up the APM workflow kit in this repository: run `npm install -g github:Frees0u1/apm`, then `apm-flow setup`. If it prints STOP, do what it says when it is a command you can run here, or tell me exactly what I must do; then run it again. When it passes, tell me to restart this session. In the new session I will ask you to run the apm-setup skill, which does the rest.

The global npm package is named `apm`. If you installed the older `paseo-apm` package, remove it with `npm uninstall -g paseo-apm` before installing the new package. If you configured the GitHub App wrappers, run `apm-flow identity session --shell` again after installing. For repository-local Claude Code wrappers, also run `apm-flow identity session --provider claude`. Restart sessions so they load the new wrapper path.

If your GitHub repository was renamed, see the [local migration steps](workflow/spec/config.md).

The steps `apm-flow setup` runs, by hand: `apm-flow init`, `apm-flow labels sync`, `apm-flow skills install --provider claude` (and/or `codex`, `agy`), `apm-flow doctor`.

Keep exactly one `apm-flow` on PATH (`which -a apm-flow`): agents may run with another PATH than your shell, for example with a tool's own Node first, and would pick up an older copy. Doctor warns about extra copies (`cli.copies`). After upgrading, run `apm-flow skills update --provider <name>` and restart agent sessions.

The **apm-setup** skill does all of the above idempotently as well, starting with `apm-flow setup`, and finishes when `apm-flow doctor` passes. Settings are documented in [workflow/spec/config.md](workflow/spec/config.md).

The config is two files. **`.github/apm.example.yml` is committed**: the repository's shared settings, which CI, the board and every clone read. **`.github/apm.yml` is yours and git-ignored**: only what you choose differently (provider, models, cap, schedule, notifications, report language, identity), layered over the example. `apm-flow config` prints the result. Never commit `.github/apm.yml`; agents don't either.

```yaml
# .github/apm.example.yml (committed)
maintainers: ["@owner"]           # "@owner" is the repository owner
commands:
  test: npm test
  setup: npm ci
labels:                           # apm-flow init writes the full default list
  - {name: PendingPick, group: state, color: "0E8A16", description: Ready for an agent}
  # ...
```

```yaml
# .github/apm.yml (yours, git-ignored)
report: {language: zh-CN}
dispatch: {provider: codex, maxImplementers: 3}
designSkills: {primary: oil-ui, secondary: [oil-motion-effect]}
```

**Design skills are recommended, never required.** `designSkills` names one primary skill that leads `Design` work and up to two secondary ones; the kit recommends only `oil-ui`, and a repository puts its recommendation in `.github/apm.example.yml` (this one: `oil-ui`). The design agent uses those that are installed and designs without them otherwise. `apm-flow doctor` warns (`design.skills`) when one is missing for the dispatch provider, and the overseer then asks you once whether to install it.

**Models, pools, reasoning effort, multi-provider routing and quota fallback.** Each provider names models as tiers (`light`, `standard`, `deep`), optional reasoning `efforts` (`low`, `medium`, `high`, `xhigh`, `max`), and optional **quota pools** (`providers.<name>.pools.<pool>`) when one CLI tracks separate quota buckets (for example `agy:gemini` and `agy:claude-gpt`, each with its own `S` / `M` / `L` candidate model lists). Before creating an agent, the overseer checks `apm-flow quota --role <role>` (to pick the active provider/pool or fall back down the role's configured list when a provider is over quota or in runtime cooldown) and `apm-flow model <issue|role> --provider <target> --json` (which returns the candidate model list, default effort and `sizeFrom`: whether the size came from a label, a mode label or `models.default`; the overseer may override `--effort` based on task complexity). It runs that check for **every** issue it dispatches, and reads and labels an issue without a `Size:` label (S, M or L) before starting it; `apm-flow pool` marks such issues `[no Size label]`. Size picks the model list, `efforts` picks the reasoning depth: unsized work runs as `M` (built-in `models.default: M`, which on Claude is opus then sonnet at `efforts.M: medium` and on `agy:gemini` is `gemini-4-neon-medium` then `gemini-4-neon-high` — the same model list and effort a `Size:M` issue gets), never the deepest setting by accident, and `apm-flow doctor` warns when a worker's `models.default` starts deeper than its `M` entry. Built-in `agy` commands do not pass `--effort` because `agy` model names already encode depth (e.g. `gemini-4-neon-medium`); `apm-flow model` reports the effort implied by the chosen model name, and `apm-flow doctor` warns (`agy.effort.<target>`) if a configured `agy` command passes `--effort` together with a depth-suffixed model. The lander calls back the PR's original implementer and keeps its provider, pool and model, unless that provider hits a runtime limit: then the lander falls back down the `lander` role's list. Every headless `agy` run gets its role's permission rules from the repository's `.github/apm/agy-settings.json` ([Headless permissions](#headless-permissions)), so a second maintainer or a new machine needs no hand-edited `~/.gemini` file. Set `dispatch.providers` and `dispatch.roles` in your `.github/apm.yml`, and adjust quota thresholds directly with `apm-flow quota set`:

```yaml
dispatch:
  provider: agy:gemini
  providers: [agy:gemini, agy:claude-gpt, claude]
  roles:
    planner: [claude, agy:claude-gpt, agy:gemini]
    implementer: [agy:gemini, agy:claude-gpt, claude]
    reviewer: [claude]
  permissionMode: auto   # requires the overseer session to run in auto mode or higher
quota:
  enabled: true
  pausePercent: 90
  providers: {"agy:gemini": {pausePercent: 90}, "agy:claude-gpt": {pausePercent: 90}, claude: {pausePercent: 90}}
providers:
  claude:
    tiers: {light: haiku, standard: sonnet, deep: opus}
    models: {S: [standard], M: [deep, standard], L: [deep], default: M}   # unsized work runs as M
    roles: {verifier: [standard], reviewer: [standard], planner: [deep], setup: [light]}
    efforts: {light: low, standard: medium, deep: high, M: medium, default: medium}
  agy:
    pools:
      gemini:
        quotaGroup: gemini
        models: {S: [gemini-4-neon-medium, gemini-4-carbon-high], M: [gemini-4-neon-medium, gemini-4-neon-high], L: [gemini-4-neon-xhigh, gemini-4-neon-high], default: M}
      claude-gpt:
        quotaGroup: claude-gpt
        models: {S: [claude-sonnet-5-5-high, claude-sonnet-5-5-medium], M: [claude-opus-5-5-medium, claude-sonnet-5-5-high], L: [claude-opus-5-5-high], default: M}
```

| Provider | Headless run | Review tool | Skills | Verifier | Quota reader |
|---|---|---|---|---|---|
| Claude Code (`claude`) | `claude -p` | `code-review` skill | `~/.claude/skills` | `~/.claude/agents/apm-verifier.md` | `claude -p` stream |
| Antigravity CLI (`agy`) | `agy -p --settings <rules>` | `agy -p --mode plan --settings <rules>` | `~/.gemini/config/skills` | installed as a skill | `agy usage` |
| Codex (`codex`) | `codex exec` | `codex exec review` | `~/.agents/skills` | `~/.codex/agents/apm-verifier.toml` | session logs |
| other | `providers.<name>.command` | `providers.<name>.review` | `providers.<name>.skillsDir` | installed as a skill | — |

**Quota fallback, auto-recovery and manual re-dispatch.** Both pre-dispatch checks (`apm-flow quota`, `apm-flow spawn`, `apm-flow dispatch`) and mid-run rate limits in `apm-flow dispatch` fall back down the role's configured ordered list (`dispatch.roles.<role>`, else `dispatch.providers`, else `[dispatch.provider]`) without launching unlisted CLIs. Each fallback switches model, reasoning effort and local permissions to the chosen provider or pool. When a dispatched run hits a usage limit mid-run, the dispatcher records a per-provider cooldown in `dispatch.json` (`providerCooldowns`, isolating pools such as `agy:gemini` and `agy:claude-gpt`) and immediately retries the work in the same worktree on the next available configured provider (recorded cooldowns are honored even when `quota.enabled: false`; with no quota, no cooldown and no `PAUSED`, `apm-flow quota` and `watch` report that the guard is off). When every configured provider for the role is unavailable, no GitHub comment is posted; instead the explanation — every provider tried, why each was skipped (quota threshold, probe error, or runtime cooldown), and the earliest reset time — appears across operator surfaces: `PAUSED` (shown read-only in the board's `OverseerSheet`), `apm-flow quota`, `apm-flow status` (read-only, zero live probes), `logs/dispatch.log`, desktop notifications (`notify`), and `apm-flow watch`. The pause stops new work only (implement, revise, planning and the like); `land`, `reject` and `requeue` still run. Blocked work returns to `PendingPick` / `PendingReview` without being marked handled, and recovers automatically once any provider's quota window or cooldown resets: `evaluateQuotaGate` clears `PAUSED`, the next scheduled `apm-flow dispatch` resumes automatically, and `apm-flow watch` waits quietly while paused until recovery, then wakes the overseer with `quota recovered: <provider> available…`. `apm-flow spawn` likewise falls back automatically and exits 3 with the exhaustion explanation instead of launching an exhausted primary provider. To re-dispatch manually without waiting for reset, run `apm-flow quota resume [--provider <name>] [--hours <n>] [--dispatch]` (clears `PAUSED`, runtime cooldowns and cached probe errors, writes a temporary override for `--hours` hours, default 5, which makes the guard ignore usage while a provider that refused work stays in cooldown; with `--dispatch`, which cannot be combined with `--json`, runs `dispatch` immediately) or `apm-flow dispatch --force` (bypasses pause and cooldowns for one immediate run).

### Figma for design review

Recommended, never required: set up the Figma MCP server in your agent's MCP client, not in `.github/apm.yml`, so design drafts come with a Figma link. The rules the design agent follows are in [design-review.md](workflow/spec/design-review.md) section 3.

1. **Connect:** add Figma's remote server `https://mcp.figma.com/mcp` (HTTP) to your MCP client, or install Figma's plugin for it. Capture needs the remote server, not the desktop one. See [Figma's setup guide](https://help.figma.com/hc/en-us/articles/32132100833559-Get-started-with-the-Figma-MCP-server).
2. **Sign in:** sign in to Figma when the client first connects and choose **Allow access**; the `whoami` tool shows the account and plan.
3. **Destination file:** captures go to a new file in your drafts, to an existing Figma Design file you can edit (give the agent its URL), or to the clipboard. Editing outside your drafts needs a Full seat; for a team-shared review file, give the signed-in account edit access first.
4. **AI credits are not rate limits:** AI credits are spent only by generative tools (`generate_image`, and Figma Make's `send_prompt`), which design review never uses. Rate limits count calls to tools that read from Figma; Capture (`generate_figma_design`) writes, and is exempt. The Capture path is available when your Figma server lists `generate_figma_design` and your plan includes [Code to canvas](https://developers.figma.com/docs/figma-mcp-server/code-to-canvas/).
5. **Test capture:** run the app, open a view in the browser, and ask your agent to capture it into a new file in your drafts with `generate_figma_design`; check the layers in Figma.
6. **The link:** open the file (**Open file** in the agent's result), select the frame, **Copy link to selection**. That `https://www.figma.com/design/…?node-id=…` link is what goes into the draft PR. Captured layers are flat, not linked to your component libraries.

### Headless permissions

Use `apm-flow permissions init <provider>` to create a local profile outside Git. The command prints the file to edit, and `apm-flow permissions path <provider>` prints it again. Each clone and its linked worktrees share the same profile. Add `--example` to copy the [example for that provider](workflow/templates/permissions) into a new profile. Existing profiles are kept.

- **AGY:** add local `allow` or `deny` lists under `roles.implementer` or `roles.lander`. APM adds those rules when it renders that role's repository settings. The reviewer, verifier and planner still use the repository's read-only rules. For a shell launch, keep using `apm-flow agy-settings --role <role> --cwd <dir>`.
- **Claude Code:** add native `permissions.allow`, `deny`, or `ask` lists. **Codex:** use `networkAccess` and `allowGitMetadata` for a workspace-write run. APM applies these profiles during dispatch or when you start the provider with `apm-flow permissions run <claude|codex> -- <native arguments>`.

To migrate a legacy local AGY settings file, put the rules you still need under their respective worker roles in the new profile. Remove the old explicit `--settings` argument so APM can render the repository rules and the local additions together.

Headless runs (`apm-flow dispatch`, scheduled jobs) use each provider's safe default: Claude Code with `--permission-mode acceptEdits`, Codex with `--sandbox workspace-write`, Antigravity CLI (`agy`) with the repository's own rules. For Claude Code and Codex, edits work, but `git push` and `gh` (opening PRs, comments) are blocked until you allow them in the provider's own settings:

- **Claude Code:** add to `permissions.allow` in `~/.claude/settings.json` (or the repository's `.claude/settings.json`): `"Bash(git push:*)"`, `"Bash(gh:*)"`, and your test command, e.g. `"Bash(npm test:*)"`.
- **Codex:** in `~/.codex/config.toml`, give the sandbox network access, and let it write the primary checkout's `.git` (agent worktrees keep their git data there):

  ```toml
  [sandbox_workspace_write]
  network_access = true
  writable_roots = ["/path/to/repo/.git"]
  ```

- **Antigravity CLI (`agy`):** the shared role defaults work without a local profile. `agy -p` cannot ask, so it denies every tool no rule allows, and a single denial leaves the run's answer empty. The rules ship with the repository in `.github/apm/agy-settings.json` (without one, the kit's defaults in `workflow/templates/agy-settings.json`): named groups of rules, and the groups each role gets. `read` (the repository and its worktrees, the apm-flow state directory, agy's skills, `git diff|show|log` without `--output`, `git status`, `gh api` GET requests on `repos/` paths, `gh pr view`, `gh issue view`, all without `--jq` or `--template` since those can print the App token, and the read-only `apm-flow` commands) goes to the verifier, reviewer and planner; implementers and landers also get `tests` (this repository: `npm test`, `npm run typecheck`, `node bin/apm-flow.mjs lint`) and `write` (`write_file` on their own worktree, and the git, gh and apm-flow writes the skills use), and only landers `land` (`gh pr merge`, `commands.deploy`, and here the post-merge plugin reload). The kit's defaults cover `commands.test`, `commands.setup` and `commands.deploy`: list any other command agents must run in your file. A `review` group would let implementers start their round-two reviewers (`agy -p`, `claude -p`, `codex exec`), but no role has it by default: those prefixes also allow each CLI's permission-bypass flag, so a run with it can leave the rules entirely, and deny rules for the flags do not catch a reordered or abbreviated flag. Without it, an agy implementer marks those review slices as not done. Adding it is your call ([SECURITY.md](SECURITY.md)). The verifier stays read-only, so an agy verifier judges the tests from CI instead of running them; to let it run them, add `"tests"` to `roles.verifier`. agy only takes absolute real paths (no `~`, `$HOME` or `..`), so paths in the file are placeholders, `{repo}`, `{worktree}`, `{state}` and `{skills}`, filled in on each machine, and so are `{test}`, `{setup}` and `{deploy}` (the `commands` of those names). `apm-flow dispatch` and `apm-flow review plan` write the role's rules to the state directory and add `--settings <file>` to agy commands (unless the command already has `--settings`); for an agy verifier or planner you start yourself, `apm-flow agy-settings --role verifier --cwd <dir>` prints the file to pass. While a run uses it, its allow list replaces the one in `~/.gemini/antigravity-cli/settings.json`; other keys there (model, trusted folders) still apply. A rule like `command(git status)` matches by words from the start and allows any flag after it; the read group uses `regex:` rules where a flag would write (`git diff --output`, `gh api -X POST`), with every word limited to plain characters, because agy matches them before the shell expands quotes, braces or globs. Never add `read_file(*)`, `write_file(*)` or `command(*)`: `apm-flow doctor` (`agy.settings`) fails on a file that does not parse, lacks a role or cannot be rendered on this machine, and warns on a filled-in command that is not one plain command, and on such wildcards or when the kit's defaults are used.

These rules allow a shell call only when every command in it is allowed, so agents run one command per call. A chained call (the pattern to avoid: a merge joined to a branch deletion with `&&`) goes to the provider's approval check instead, which in Claude Code's auto mode may refuse a merge it cannot see you authorized. An agent never retries a refused command in another form: it names the command in its report (a refused merge stops the run and comes back to you), and the lander's brief states who approved which commit, so the check can see the merge is authorized.

`apm-flow doctor` warns while push or `gh` is not allowed for the dispatch provider. Interactive sessions ask as usual, so this matters only for unattended runs. Turning all checks off (`--dangerously-…` flags in `providers.<name>.command`) is possible but unsafe: see [SECURITY.md](SECURITY.md).

Agents act as your `gh` login by default. **Give them a bot identity**: with `identity: app` they write as your own GitHub App, so their work is told apart from yours ([Bot identity](#bot-identity), [config.md](workflow/spec/config.md)).

**Landing.** A ready, same-repository PR targeting the default branch without an issue branch enters the land queue when a maintainer approves its current head. The lander rebases in a separate worktree, gates the new commit on CI and reports on the PR. `apm-flow report start --pr <n>` records stand-alone runs.

## Usage by environment

| You want | Install | Then |
|---|---|---|
| The board only | `paseo plugin install git:<owner>/apm` | choose repositories in the board; no workflow CLI needed |
| An interactive overseer in Claude Code | `npm i -g github:<owner>/apm` | `apm-flow skills install --provider claude`; start `APM_ROLE=overseer claude`, then "run the overseer" |
| Codex | the same CLI | `apm-flow skills install --provider codex`; Codex runs work-issue, polish-pr and the verifier |
| Unattended runs | the same CLI | `schedule.jobs: [dispatch]` in `.github/apm.yml`, then `apm-flow schedule install` |

**The overseer on the board.** Both boards show one lane per repository (in Settings order, collapsible, a card dragged only within its own lane; on a phone, one section per repository). Each lane header shows the state of the overseer working in this host's checkout of that repository, read from its state directory (`~/.local/state/apm/<owner>-<name>/`): **Running** (claim refreshed within the hour), **Scheduled** (no overseer, the scheduled `dispatch` ran within 30 minutes; with `schedule.intervalMinutes` above 30 it can read Off between runs), **Paused** (the quota guard's `PAUSED`), **Stopped** (`PAUSED_DISPATCH`), **Off**, or **Not on this host** when this machine has no state for it. The number beside it counts the issues and PRs dispatched there, from the records the overseer and the dispatcher already keep (`handled.txt`, `agents.md` and their copies under `previous/`, `dispatch.json`, `logs/dispatch.log`). It counts issues and PRs, not agent runs: for runs, active time and tokens per role, see `apm-flow stats` below. Press it for the watch, the last dispatcher run, the cached quota and the dispatched items still open. The board only reads these files.

**The board only.** It reads each repository's `.github/apm.example.yml` (or, in a repository from before the split, a committed `.github/apm.yml`) and uses the defaults otherwise, so a repository needs nothing else. A value it cannot use, such as an `approveCommand` that is not one word, is shown as an error in its Settings. On a PR that is already Ready for review, **Accept** is refused, so it never relabels a code review; the one exception is an accepted design whose move to `Working` failed, where only the label moves (if that fails twice, move the label on GitHub). Its own settings (repositories, gh account, the drafting agent) live in Paseo ([OVERVIEW.md](OVERVIEW.md)).

For a GitHub installation, the Paseo host needs Node.js 22.6 or later and `npm` on the daemon's PATH. Paseo installs the locked build dependencies when it stages a Git revision. `paseo plugin update apm --yes` applies the repository's current default-branch revision. The APM post-merge steps run that command for GitHub installs on the landing host. To pick up changes merged outside the APM workflow, run the same command periodically on the Paseo host.

Use `--ref v<version>` on `paseo plugin install` or `paseo plugin update apm` to select a release tag explicitly.

**New request.** Tap **New request** on the board (the floating `+` button on a phone, `+ New request` in the toolbar on a wide screen, or **New request** in Paseo's command center), choose the **Repository** (a new form has none selected, even with one configured repository, and Draft stays disabled until you pick one; changing it keeps your words), say what you need in your own words, and tap **Draft**. On web and in the desktop app you can add up to 5 images (PNG, JPEG, WebP or GIF, 3 MB each) with the image button, by pasting a screenshot into the field, or by dropping files on it; they go only to the drafting agent, which describes what they show in the issue, and are never uploaded to GitHub (the phone apps show no image control). In the composer of an agent working in a checkout of a board repository, `/request <words>` starts drafting at once and opens the Requests list (`/request` alone opens the sheet). An agent on the Paseo host drafts the issue in the repository's own issue forms (`.github/ISSUE_TEMPLATE`, else the kit's Bug, Feature and Task), and **nothing is filed on GitHub until you preview and confirm it**. When the draft is ready, the board opens the **Preview request** sheet (or notifies you when you are away) showing the repository, issue type, start state (`Triage` by default), suggested labels, title and Markdown body. From the preview you can tap **Confirm & file** to create the issue with your `gh` login (without an `[agent]` prefix and with your original words attached), enter feedback and tap **Regenerate** to have the agent rewrite the draft and show the updated preview (repeating as many times as needed; a failed regeneration keeps the previous draft), or **Discard** to drop the draft without touching GitHub. Once confirmed and filed, a toast (or a push notification) says `Filed #241 in Triage`, with **Open**, **Change** (talk to the same agent in Paseo's chat; the board applies each new draft to the issue) and **Undo** (close as not planned). The toolbar's Requests button lists the last day's requests (a draft you never confirm leaves the list with them, its agent archived and nothing filed): drafting, ready-to-review (`1 to review`, with **Preview** and **Discard**), still-filing and failed requests (`1 failed`, with **Retry** and **Edit**, since your words are kept; Edit reopens the form on the request's repository, with any words you typed since kept below) appear first, while submitted requests are collapsed by default in a **Submitted** section that paginates when expanded (5 per page). Each submitted request syncs its linked GitHub issue's native type, GitHub status (`Open` / `Closed`) and current APM state label as chips whenever the list reconciles: on open, after agent activity, and on refresh (alongside similar open issues, **Open**, **Change** and **Close**). Change and Close work for about a day, and only while the issue is still in its start state; after that, edit it on GitHub. The agent runs in its provider's plan mode in an empty folder, sees only your words and the repository's forms, labels and guidance, and a turn that uses any tool is discarded. Choose the agent and model under Settings, Requests; providers without a plan or ask-first mode (Codex today) are listed but cannot be chosen. Configure it per repository in the shared `.github/apm.example.yml`:

```yaml
intake:
  state: Triage   # or Backlog, which lets agents pick unreviewed requests on their own
  language: en    # empty: the language of the request
  guidance: "Name the screen or command affected."
```

**Verdicts on Reviews cards.** The Reviews tab has four columns: **To review**, **Revise**, **Working** and **Pending merge**.
- A PR that waits on review or on a revision (labeled `PendingReview` or `Working`, or with no state label) goes by its verdict label: `Verdict:Fail` puts it in **Revise**, and `Verdict:Pass` puts it in **To review**.
- Without either label it stays where it was before: `PendingReview` or no state label in To review, `Working` in Working.
- Approved at its head, it is in **Pending merge** whatever its verdict.
- Drafts, `Blocked` and an accepted design keep their columns.

Code reviews in To review and Revise show a shield: green for **Verification passed**, red for **Verification failed**, gray for **No verdict**. The label is also the shield's name for screen readers and its hover text. A repository that lists no verdict labels in `labels` has verdicts off: no shield, and PRs placed as without a verdict.

**Agents on PR and issue cards.** Every PR card on the Reviews board shows the agents that are working on or worked on that PR and its linked issues (matched from the PR's branch prefix and, for a PR by you or a maintainer, closing keywords in its body) as small avatars: the provider's own (a circle with a smile for Claude, a rounded square with a cursor for Codex, a helmet with a visor for agy, a neutral face otherwise), in that provider's color family with a shade and a badge per role (planner, implementer, verifier, lander, setup), and a Docker-style name such as `brave_turing`, computed from the agent's id, in its label and the agents list. On the Tasks board, issue cards in `Working` (including folded `PendingDesign`) show the same avatars for `#<issue>` (current and past agents, so a stuck or ended agent stays visible), and cards in any other column show them while an agent is active (running or needs input); cards with no recorded agent show none. Active (running) agents pulse with a slow breathing ring in their avatar's color scheme (static when Reduce Motion is on); a dashed ring means the agent needs your input in Paseo; past (inactive) agents appear next to active ones with no ring. Press an avatar to open the agent's conversation in Paseo; a subagent opens the overseer's conversation instead, or nothing when the overseer is not a fresh Paseo session. With more than three agents, `+N` opens the list; on a phone, the row opens the agent or the list. The board reads the overseer's current `agents.md`, the newest 50 archived `previous/*/agents.md`, and `overseer.json` in the state directory of the host it runs on (so a headless `apm-flow dispatch`, which writes no ledger, shows nothing), plus Paseo agents labelled `apm.issue=<owner/name>#<n>` (or `apm.pr=<owner/name>#<n>`) and `apm.role=<role>`. Nothing in the kit sets these labels yet: they appear only on agents started by hand with `paseo run --label apm.issue=<owner/name>#<n> --label apm.role=<role>` (add `--label apm.pr=<owner/name>#<n>` to tie one to a PR). Until the overseer and `apm-flow dispatch` launch agents that way, the avatars come from the overseer's ledger.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/design/avatars-wide-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/design/avatars-wide-light.png">
  <img alt="APM agent avatars by provider (Claude, Codex, AGY) and role badges in an earlier board layout and the Agents sheet" src="docs/design/avatars-wide-light.png">
</picture>

**Agent statistics on the board.** The toolbar's third segment, **Stats**, shows what the agents spent in one repository over a window (`24h`, `7d`, `30d` or `All`; `7d` first): the estimated cost, active time, runs and tokens, a **By role** table (overseer, implementer, verifier, lander, reviewer, planner, other) and a **By issue** table sorted by cost (5 issues first, **Show more** adds 25; runs that name no issue are **No issue**, last), each with runs, time, input, output, cache read, cache write and est. cost. A PR's expanded summary ends with an **Agents** section: the runs of that PR and of the issue it closes, over all time, per role; it is left out when there are none. The figures are `apm-flow stats --json` (below), run by the board's server on the Paseo host, because only the machine that ran the agents has their transcripts. It finds a checkout of the repository among the Paseo workspaces on the host (a linked worktree is enough: it runs in the primary checkout) or uses the path set under **Agent statistics** in Settings (checked on Save: it must be a checkout of that repository), runs the plugin's own bundled `bin/apm-flow.mjs` there in a child process (killed after 60 s, 120 s for `All`), and caches the result for 2 minutes; **Refresh** (pull to refresh on a phone) reads again. So it reads that checkout's `.github/apm.example.yml` and `.github/apm.yml` (`worktreeDir`, `stats.prices`) as the CLI does. With no checkout on the host the view says so and links to Settings. The cost is an estimate at API list prices, not a bill, and agy runs count only when the dispatcher started them.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/design/stats-wide-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/design/stats-wide-light.png">
  <img alt="APM Stats view showing agent runs, active time, tokens and estimated cost by role and by issue" src="docs/design/stats-wide-light.png">
</picture>

**Claude Code, interactive.**
1. Run `apm-flow init` and `apm-flow labels sync` in the repository.
2. Run `apm-flow skills install --provider claude`, and optionally `apm-flow hooks install --provider claude` to fence the overseer.
3. Start `APM_ROLE=overseer claude` in the primary checkout and ask it to run the overseer.

Subagents do the work, and approvals happen on GitHub.

**Codex.** `apm-flow skills install --provider codex` installs the skills in `~/.agents/skills` and the verifier as a Codex agent. Codex runs apm-work-issue, apm-polish-pr and the verifier, takes review slices (`review.providers`), and can be the headless dispatch provider (`dispatch.provider: codex`). The overseer skill relies on background subagents and has so far been run only in Claude Code.

**Unattended dispatcher.**
1. First allow push and `gh` for headless runs (above).
2. `apm-flow schedule install` writes the unit for your system:
   - macOS: a launchd agent in `~/Library/LaunchAgents`;
   - Linux: a systemd user timer;
   - anywhere else: a crontab line for you to add (`schedule.intervalMinutes` must divide an hour).
3. Check it with `apm-flow doctor` and remove it with `apm-flow schedule uninstall`.

**One overseer at a time.** The overseer starts with `apm-flow overseer claim`: a second one is refused while the first is online (only the holder refreshes its claim, by id: `claim --id <id>` at every loop pass and `watch --id <id>` while it waits; an hour without that counts as gone), and `--force` takes over when you say so. A new overseer starts from its own records: the previous one's `agents.md`, `handled.txt`, `acks/` and `holds/` move to `previous/` in the state directory, and GitHub stays the shared truth. After a context reset the same overseer re-claims with `--id <its id>`. Run inside Paseo, the claim also records the session's Paseo agent id (`PASEO_AGENT_ID`) as `paseoAgentId` in `overseer.json`, where the board finds the conversation a subagent's avatar opens. The ledger keeps one line per agent and issue (an agent PR's verifier is keyed by the PR's issue, not by the PR) and heals itself: `apm-flow status`, `apm-flow watch` and the merge lock's fleet wait close a `running` line whose agent cannot be running (no live process and no posted report, and its issue or PR closed, or older than `dispatch.timeoutMinutes`), and `watch` and `status` name every agent whose process ended or whose report is posted but not recorded, with the `report parse --record` command for the overseer to run. `apm-flow report start --issue <n> --role <role> --agent <id> --provider <name>`, run by the overseer when it starts an agent, marks the agent running in `agents.md` until its report is recorded (`report parse --record`), and keeps the provider it runs on, for its avatar. **Workers started from the shell.** An overseer whose provider cannot start background subagents (or that needs another provider for a worker) starts one with `apm-flow spawn --id <its id> --issue <n> [--pr <n>] --phase implement|revise|land [--provider <p>] [--model <m>] [--effort <level>] [--brief-file <path|->] [--dry-run]`. It prints the resolved model, effort and where the size came from (a `Size:` label, a mode label, or `models.default` for an unlabeled issue), the dry run included. It makes the run `apm-flow dispatch` would (worktree, prompt, model and effort from the issue's labels, permission mode, agy rules or the clone's local profile, no `APM_ROLE`), adds the overseer's brief, starts the provider detached so the run outlives the overseer's shell call, writes its output to `logs/spawn-issue-<n>-…` in the state directory, moves the issue (and for a revise, its PR) to `Working`, and records the agent in `agents.md` as running with ` · pid:<pid>`. Only the overseer holding the claim may spawn (exit code 5 otherwise). The worker posts its report with `apm-flow report post`; when its process exits, `apm-flow watch` returns `agent ended: …` with the `report parse --record` command, and `apm-flow status` lists such workers (`ended` in `--json`) until their report is recorded, so a worker that died never shows as running. `apm-flow overseer status` shows who is online and their id, `apm-flow overseer release <id>` ends it, and `apm-flow dispatch` does nothing while an overseer is online. Scheduled `dispatch` on the same host can take over when the overseer releases its claim or stops refreshing it for an hour. While dispatch owns the queue, an overseer cannot take it over.

**One watch at a time, handled signals acked, deferred signals held.** An issue's state changes only through `apm-flow issue-state <issue> <state>` (one state label, the others dropped), a PR's through `apm-flow pr-label <pr> <Working|PendingDesign|PendingReview|Blocked|none>`; a Blocked issue's open PR is labeled Blocked, which keeps it in Working rather than the board's Pending merge column. When the maintainer unblocks the issue, the overseer clears `Blocked` on its open PR via `apm-flow pr-label <pr> <state>`, and `apm-flow audit` / `apm-flow labels check` report an open PR still labeled `Blocked` while its issue is not. The overseer waits with `apm-flow watch --id <id>`, which returns when something needs it. Only one watch runs per repository: a second exits at once with `already watching: pid … since …` (exit code 4), and a watch whose overseer was replaced or released ends at its next pass (exit code 5; while an overseer is online, `watch`, `ack` and mutating `hold` commands need its `--id`). While an upgrade is landing (the fleet is held), the watch does not wake the overseer for signals it could not act on; it returns `fleet hold released: …` once the hold ends, and `agent ended: …` still comes through. A crashed watch (its pid gone) or one that stopped refreshing (30 minutes, or 3 intervals if longer) does not block the next. A watch must be running whenever the overseer is idle: when an overseer is online without a live watch (no `watch.json`, or a stale one), `apm-flow status` prints `No watch is running for overseer <id>` and tells it to start `apm-flow watch --id <id>` in the background; a signal the overseer queued behind other work or handed to an agent counts as handled, so it acks it and restarts the watch. After handling a signal, the overseer records it with `apm-flow ack --id <id> <key>`, the key the watch printed beside the signal (`420:land`, `27:comment@<time>`); every watch skips acked signals until GitHub no longer shows them, so a returning signal still wakes it. When the overseer intentionally holds an unhandled signal (for example, waiting on maintainer confirmation or an in-flight verifier), it runs `apm-flow hold --id <id> <key> --reason "<why>" [--for <dur>]` instead of leaving `watch` stopped: `watch` skips that exact signal so unrelated events and ended workers keep waking it, while `apm-flow status` and `apm-flow hold list` surface held signals with their reason and optional expiry. Release a hold with `apm-flow hold release --id <id> <key>` (acking the signal, expiry, or the signal leaving GitHub also clears it). Both `acks/` and `holds/` live in the state directory and move aside with the other records when a new overseer claims ([states.md](workflow/spec/states.md) section 3.2).

**What each agent costs.** `apm-flow stats` shows, per role (overseer, implementer, verifier, lander, reviewer, planner), how many runs there were, their active time (pauses over 30 minutes left out), their input, output and cache tokens, and what those tokens would cost at API list prices. `other` is any session in the checkout that matches no role, such as your own chats. Use `--by issue|provider|model|run` to group differently, `--since 7d|12h|<date>|all` to change the window (default `30d`; only activity inside it counts, and a bare date is UTC midnight), and `--json` to get every run. It reads the transcripts Claude Code and Codex already keep on this machine (`~/.claude/projects`, and `$CODEX_HOME/sessions`, which defaults to `~/.codex/sessions`) for the primary checkout and its worktrees under `worktreeDir`. So it records nothing for them and costs nothing until you run it. Antigravity (`agy`) keeps no readable transcript, so the dispatcher runs it with `--output-format json` (added when your `providers.agy.command` runs `agy` itself and sets no output format), takes the agent's text from the result, and appends each run's model, role, phase, issue, duration and token usage to `runs.jsonl` in the state directory, which `apm-flow stats` also reads. Such a run counts as a whole when it ended inside `--since`; one killed by the timeout prints no result, and one that used no tokens is not recorded. Only runs `apm-flow dispatch` started are counted: agy agents the overseer starts itself, and reviews run through agy, are not. Gemini models have no built-in price; add them under `stats.prices` (a prefix such as `gemini-4-neon` covers `gemini-4-neon-high`). A subscription is not billed per token, so on a subscription the cost is a comparison, not a bill. A cost marked `*` includes tokens of a model without a price: add prices for models the built-in Claude list lacks (Codex models, for example) under `stats.prices` in your `.github/apm.yml`. The board shows the same figures in its Stats view (above). The research behind it, with the limits: [docs/reports/agent-stats.md](docs/reports/agent-stats.md).

**Backlog pick.** Both the overseer and the dispatcher take `PendingPick` first. When it is empty and there is capacity, they promote the best `Backlog` issue (`apm-flow promote`), ranked by priority, type, size and age, and only while quota use is under `dispatch.backlog.quotaPercent`. Only issues a maintainer or the trusted bot opened or put in `Backlog` count; the issue forms file into `Triage`. File anything a maintainer must decide in `Triage`, not `Backlog`. Turn it off with `dispatch.backlog.enabled: false` ([states.md](workflow/spec/states.md) section 1.1).

### Bot identity

- `identity: human` (the default): agents act as the signed-in `gh` user. Their issues, PRs and comments carry your name, so you tell them apart only by the `[<agent>]` prefix. GitHub does not let you approve a PR that is yours, so you approve them with an `/approve` comment.
- `identity: app` with `appSlug` (**strongly recommended**): agents act as a GitHub App you create (or reuse), shown as `<appSlug>[bot]`. Their work is told apart from yours, and you approve their PRs with GitHub's Approve button. Only that bot is trusted besides the maintainers. `apm-flow doctor` warns `identity.bot` until it is set, and the overseer recommends it once per session.

Setting it up takes about five minutes. Run `apm-flow identity guide`, do its **Next** line, and run it again after each step. The steps it walks through:

1. Open the link it prints: GitHub's new-App form, already filled in (`--org <org>` for an organization's App). Check that under "Repository permissions" it shows:
   - Contents, Issues and Pull requests: *Read and write*;
   - Metadata, Checks and Commit statuses: *Read-only*;
   - Workflows: *Read and write*, only when the repository has `.github/workflows`;
   - everything else: *No access*.

   Also check that the webhook's "Active" is unticked and the App is installable "Only on this account". Then click "Create GitHub App".
2. On the App's settings page, copy its **Client ID** (private Apps cannot be looked up via `GET /apps/<slug>`), and under "Private keys" click "Generate a private key". Then run `apm-flow identity keys --slug <slug> --client-id <Client ID>`, where the slug is the last part of the App's public link, `github.com/apps/<slug>`. This command:
   - takes the newest `<slug>.*.private-key.pem` from Downloads (or `--pem <file>`); for public Apps or already-saved keys, `--client-id` can be omitted;
   - checks the key with GitHub;
   - saves it (mode 600);
   - sets `identity: app` and `appSlug` in your `.github/apm.yml`.
3. Install the App on this repository only (the guide prints the link).
4. Run `apm-flow identity session --shell`. It adds the agent-aware `gh`/`git` wrapper to your shell profile, to `~/.paseo/bin/paseo-launch.sh` when present, and as a full `env.PATH` for every available Paseo provider (`claude`, `codex`, `opencode`, `antigravity`, …) in `~/.paseo/config.json` (Paseo does not expand `$PATH` there, and a provider's `env.PATH` overrides the daemon's), so **any** provider (`claude`, `agy`, `codex`, Paseo) automatically acts as the bot in `identity: app` repositories while staying completely transparent in your own human shell and in non-app repositories. (For Claude Code repo-local settings, `apm-flow identity session --provider claude` also updates `.claude/settings.local.json`; to wrap a single command ad hoc, run `apm-flow identity run -- <command...>`.) The headless dispatcher sets this itself for the agents it starts. Restart your agent sessions, and the Paseo daemon if you use it, afterwards. `apm-flow doctor` run from your own terminal reports `identity.wrappers` as ok when `gh` is the real one there but a wrapper is configured for agent sessions; inside an agent session it fails if `gh` is not the wrapper.
5. Run `gh auth setup-git`, so git pushes with the same credentials.

Doctor then checks the key, the App, its installation and its permissions, each with a fix. `apm-flow identity prompt` prints steps 1 to 3 for an agent that can use your signed-in browser. That agent reports only the App's slug, Client ID and the key's path, never the key. The apm-setup skill, step 9, guides you through all of it.

**A repository that already has labels.** Its labels stay: unlisted labels only cause warnings and are never deleted without `--prune`. List the ones you want to keep in group `area` or `custom`, or rename them into the scheme with `aliases`. Do not reuse the kit's keys (`Priority:`, `Size:`, `Source:`) for your own labels; the config check rejects that. Details and an example: [labels.md](workflow/spec/labels.md).

## Feedback

Found a bug in `apm-flow` or a skill, or want something new? File it from any directory, no setup needed:

```sh
apm-flow feedback bug --title "doctor hangs on labels" "What I ran, what I saw, what I expected."
apm-flow feedback feature --title "Size:XL" --body-file notes.md
apm-flow feedback feedback --title "Three review rounds feel slow" --dry-run "..."
```

It opens a **public** issue on this kit's repository (never on the repository you run it in) through your `gh` login, in `Triage`, typed `Bug` or `Feature` when the repository uses issue types. It adds the apm-flow, Node and OS versions unless you pass `--no-env`, and nothing else about your machine or repository. `--dry-run` prints the issue without filing it. Forks point it elsewhere with `APM_FEEDBACK_REPO=owner/repo`.

## Develop

```sh
npm ci
npm run typecheck
npm test
node bin/apm-flow.mjs lint  # skills and agents
paseo plugin install ./     # the board, from this directory
paseo plugin reload apm     # after edits
```

Layout:

- `shared/contracts.ts`: RPCs, plugin settings, the workflow schema.
- `server/`: gh calls and per-repository workflow resolution; `logic.ts` holds the pure parts.
- `client/`: the screen.
- `bin/` and `workflow/`: the CLI, its library, specs and templates.
- `skills/` and `agents/`: the kit's skills and agents.
- `docs/`: design specs, reports, and brand/README assets (`docs/assets/`, `docs/assets/brand/`).

CI runs typecheck, tests and lint on every pull request. `apm-flow labels check` (the repository's live issues and labels) runs on main, daily and on demand, not on pull requests, so an untyped issue elsewhere never turns a PR red.

**Versions.** `main` is installed as a build named `<major>.<minor>.<x>-<short hash>`, for example `0.5.13-0211f54`: the latest release tag's major and minor, `x` the commits on `main` since that tag, and the merged commit's short hash. This repository's post-merge steps install it with `node scripts/pack-main.mjs` (a copy of the merged commit is stamped; nothing is committed per merge, so concurrent PRs never conflict on `package.json`), and `apm-flow version`, the installed skills and `apm-flow doctor` (skills built for another version) show which merge a machine runs. Only a manual release moves the minor.

**Release.** One PR bumps `version` in `package.json` and moves the CHANGELOG entries under `## [<version>] - <date>`. When it merges, the Release workflow tags `v<version>` and publishes a GitHub Release with that section; users then install `github:<owner>/apm#v<version>`. Never tag by hand ([CONTRIBUTING.md](CONTRIBUTING.md#release)).

**Keep the README in step.** A change to anything a user sees (a command or flag, a config key, a skill's behavior, the workflow, CI, install or release) updates this README in the same pull request, along with the CHANGELOG and the spec. Agents follow the same rule from [AGENTS.md](AGENTS.md).

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) and [CHANGELOG.md](CHANGELOG.md). The design record is [docs/workflow-kit-plan.md](docs/workflow-kit-plan.md).
