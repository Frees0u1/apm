# APM — Agent Program Manager

A Paseo board for repositories where maintainers and AI agents share delivery work through GitHub state labels. See [The Paseo board in detail](docs/board.md) for screenshots and full usage notes.

## Views and features

- **Multi-repository lanes.** Select one or more repositories in Settings. Both the **Tasks** and **Reviews** boards show one lane per repository under shared sticky column headers. Each lane header shows the repository link, card count, collapse button, and engine chip.
- **Engine chip and APM panel.** The engine chip shows the repository's live engine state (**Running**, **No new work**, **Draining (N left)**, **Paused**, **Paused (quota)**, **Off**, **Error**, **Supervisor missing**, or **Not set up**), active profile, live runs, and pending items. Click the chip to open the **APM** panel to inspect runs, switch supervisor modes, answer decisions, or adjust runtime settings.
- **Tasks board.** Displays one column per workflow state (`Ready`, `Working`, `Blocked`, `PendingReview`, `Backlog`, `Triage`, and custom states). Drag a card or use **Move** to change its state label according to the workflow state machine ([states spec](workflow/spec/states.md)). `Working` cards show active agent avatars; click an avatar to open its Paseo conversation.
- **Blocked items.** Moving a card to `Blocked` posts a comment with **Reason** and **Needed**, then applies the label. Open a blocked card to **Reply** as yourself or **Reply & unblock** to comment and move the card to `board.unblockTo`.
- **For you board.** Groups open PRs into **Needs you** (the PRs to review included) and **In flight** (every other PR, closest to merge first, with one stage chip each). The review sheet shows verifier verdict shields (`Verdict:Pass`, `Verdict:Fail`, or no verdict) and GitHub summary facts. **Approve** and **Accept** are two-step actions pinned to the head commit you reviewed.
- **Stats.** Shows four delivery KPI tiles (merged PRs, median cycle time, first-pass verifier, reviewer findings) with trends, estimated API-list cost and tokens, and a By agent table over 7 days, 30 days or all time, read from `apm-flow stats --json` in a local checkout.
- **New request.** Use **New request** (or `/request <words>` in an agent composer) to draft and file an issue in the repository's issue forms. Track recent requests in the **Requests** toolbar sheet with **Open**, **Change**, **Undo**, or **Retry**.
- **Your identity.** All board writes use your own `gh` login. The board ignores `GH_TOKEN` and `GITHUB_TOKEN` in the daemon environment so a bot token inherited by the daemon is never used by accident.

## Setup

Install and upgrade the plugin from a release tag:

```sh
paseo plugin install git:Frees0u1/apm --ref v<version>
paseo plugin update apm --ref v<version>
```

Use a directory install (`paseo plugin install <path>`) only when developing the board. After `git pull`, run `paseo plugin reload apm`.

Requirements and host settings:

1. Install and authenticate the GitHub CLI (`gh auth login`) on the Paseo daemon machine.
2. Open the board and select one or more repositories.
3. Open the gear menu to configure host settings stored by Paseo:
   - **Repositories**: lanes shown on both boards, in order.
   - **GitHub**: the board acts as the detected `gh` account. An **Account** choice appears only with several signed-in accounts. **Advanced** holds the `gh` path (command name or full path).
   - **Requests**: drafting agent and model (providers without a plan or ask-first mode cannot be chosen).

Repository workflow settings come from `.github/apm.example.yml` on each repository's default branch, read through the GitHub API and cached for one minute. See [Configuration](docs/configuration.md) and the [config spec](workflow/spec/config.md) for all keys (`labels`, `board.blockedTemplate`, `board.unblockTo`, `approveCommand`, `board.verdictPattern`, and `intake.*`). Repositories without the file use defaults; invalid values fall back to defaults and show a board error.

Upgrading from 0.1: the first start imports repository and `gh` settings once from `~/.config/apm/config.json` (or `APM_CONFIG`). Workflow keys in that file are no longer read; move them to `.github/apm.example.yml`.

## Data and permissions

The board reads the kit's local state directory for agent avatars and runs the bundled `apm-flow` CLI in the repository checkout for the **APM** panel and **Stats**. Every state change is recorded with your `gh` login.

All other reads and writes go directly to GitHub through your local `gh` CLI: issue labels, issue comments, PR reviews, and issues created by **New request**. Paseo stores only plugin settings, lane collapse state, and active request drafts.

The **New request** drafting agent runs on this host in its provider's plan or ask-first mode (any tool call is denied) inside the shared empty directory `~/.cache/apm/requests`. Its prompt contains only your request text and the repository's issue forms, labels, and `intake.guidance`. Any turn that attempts a tool call is discarded before filing.
