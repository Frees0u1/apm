# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **Post-merge flow.** The merging agent runs one documented flow: remote branch deleted, deploy, the repository's own steps, verification, and cleanup of the worktree, local branch, temp and test files, then `apm:done` ([landing.md](workflow/spec/landing.md)).
- `postMerge` in `.github/apm.yml`: a Markdown file with the repository's own post-merge steps (deploy, smoke tests, release notes), followed by the merging agent after `commands.deploy`. `apm-flow doctor` warns when the file is missing, and the apm-setup skill asks for it.

### Changed

- **Every PR is rebased right before it merges.** The lander rebases onto the default branch, reruns the tests, pushes with `--force-with-lease` against the approved commit and merges with `--match-head-commit`. Everywhere else the rule stays: never rebase or force-push a pushed branch, merge to catch up ([landing.md](workflow/spec/landing.md)).
- **An approval covers the commit it was given on.** An Approve review on an older commit than the head no longer lands the PR (`apm-flow status`, `watch`, the dispatcher), and the board shows such a PR under To review again. Rebasing and conflict resolution that changes no behavior keep the approval; any other change after it, including a lander's fix, goes back for approval. New report route `lander awaiting-approval -> verify` ([states.md](workflow/spec/states.md) §3.1). When a headless land run stops after pushing its rebase, the dispatcher posts a note asking for approval of the new head.
- The lander merges without `--delete-branch` (its local cleanup fails inside a worktree) and deletes the remote branch in the post-merge flow. A failed deploy or post-merge step leaves the merged issue closed with a `needs-user` comment; the dispatcher no longer labels a closed issue.

### Fixed

- The macOS `notify` example in the `apm.yml` template passes title and message to `osascript` as arguments. The old form broke on double quotes in the text and could run it as a shell command. If you copied the old line into your own `.github/apm.yml`, replace it with the new one.

## [0.2.0] - not yet released

### Upgrade notes

- `identity: app` now requires `appSlug`, the App's slug from `github.com/apps/<slug>`. Without it the config is invalid, and only `<appSlug>[bot]` is trusted besides the maintainers; other bots no longer count.

### Added

- **Workflow kit.** The `apm-flow` CLI, installable with `npm i -g github:<owner>/paseo-apm`:
  - `init`, `doctor`, `skills install|update|uninstall|list`, `labels sync|check`, `status`, `pool`, `watch`, `audit`, `pr-label`, `dispatch`, `report`, `quota`, `review plan`, `schedule`, `identity`, `memory`, `hooks`, `lint`;
  - specs in `workflow/spec/` for states, labels, config, verifier memory, and the report envelope with its JSON Schema.
- Provider-neutral skills (`apm-setup`, `apm-overseer`, `apm-work-issue`, `apm-polish-pr`) and the `apm-verifier` agent:
  - installed per provider (Claude Code, Codex, or any provider configured in `.github/apm.yml`);
  - each install is stamped with the CLI version, and `doctor` reports drift.
- `.github/apm.yml`, one file per repository: maintainers, labels, commands, dispatch, schedule, quota, review domains, providers, approve command, board settings, and `report.language`.
- Every `apm-flow` command rejects flags it does not know (exit 2) before it runs, and `--help`/`-h` prints its usage and exits 0. After `--`, everything is positional (`memory add --section pitfalls -- "- rule"`).
- `apm-flow doctor`: every requirement with a fix per check. The skills and the dispatcher run it first.
- The headless dispatcher and the scheduler: launchd on macOS, systemd user timers on Linux, a crontab line elsewhere. The quota guard is off by default.
- Review planning: changed files are split into domains, and each slice is assigned to a provider's own review tool, round-robin.
- Verifier memory in `.github/apm/verifier-memory.md`:
  - `init` creates it, and `apm-setup` distills the repository's rules into it;
  - the verifier reads it first, the overseer collects the verifier's proposals with `memory collect`, and doctor checks its size.
- The report envelope: every agent role ends with one `apm-report` block.
  - `report parse` prints one routing line and keeps a one-line-per-agent ledger;
  - `report parse` fills in a missing `v` and `next` (a wrong `next` is still an error); `report post` accepts only complete blocks;
  - `report template --role <r> --status <s>` prints a valid block, and the skills point to it;
  - `report post` puts the report on GitHub as an `apm:report` comment;
  - the overseer routes by a fixed table and reports in a fixed template.
- Optional Claude Code PreToolUse hook (`hooks install`) that blocks edits, diffs and transcript reads in an `APM_ROLE=overseer` session.
- Repository-defined labels:
  - the kit finds labels by group, never by name, so a repository may rename its priorities, sizes and modes;
  - groups `area` and `custom` hold any number of the repository's own labels, which the kit never reads;
  - reusing a kit group's key there (for example `Priority:High`) or duplicating a name is a config error;
  - labels on GitHub that are not listed are left alone.
- Backlog pick: when `PendingPick` has nothing ready and there is capacity, the overseer (`apm-flow pool`) and the dispatcher promote `Backlog` issues.
  - Eligibility is mechanical (state, `handled.txt`/`deferred.txt`, open dependencies, native type, `dispatch.backlog.exclude`, no linked PR); the largest size goes to a planner instead.
  - Only trusted work: a maintainer or the App (`<appSlug>[bot]`) opened the issue, or made its latest `labeled: Backlog` event (all event pages are read, once per run). A stranger's self-labeled issue is never picked.
- `appSlug`, required with `identity: app`: only that App's bot is trusted besides the maintainers, for reports and for Backlog work; other bots are not.
  - The dispatcher counts `Working` issues against `dispatch.maxImplementers`, as `pool` does.
  - Ranked by priority, type, size, then age; only while quota use is under `dispatch.backlog.quotaPercent` (default 70), cap only when the quota is off or unreadable.
  - `apm-flow promote <n>` moves the issue to `PendingPick` with an `<!-- apm:promoted -->` comment.
- CI (typecheck, tests, skill lint, label check), issue forms, a PR template, CONTRIBUTING and SECURITY.

### Changed

- `Backlog` now means "acceptable to schedule" and `Triage` "a maintainer must decide". Agents file work with an open scope question in `Triage`, `/reject` returns the issue to `Triage` instead of `Backlog`, and the issue forms apply `Triage`.
- The board's defaults follow the kit: the states are `Backlog`, `Triage`, `PendingPick`, `Working`, `PendingDesign`, `PendingReview` and `Blocked`, markers are `<!-- apm:… -->`, and "Reply & unblock" moves to `PendingPick`.
- **Board configuration moved.** Workflow settings now come from each repository's `.github/apm.yml` on its default branch: state labels, blocked template, unblock target, approve command, verdict pattern. A missing file means the defaults. The board's own settings (repositories, gh account, gh path) are Paseo plugin settings.
  - On first start, the board imports `repos`, `ghUser` and `ghPath` once from `~/.config/apm/config.json` (or `APM_CONFIG`) and then stops reading that file.
  - The file is not deleted.
  - Its other keys (`stateLabels`, `verdictPattern`, `blocked.*`, `selfApprove`) are no longer used: move them into each repository's `.github/apm.yml`.
