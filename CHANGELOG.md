# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Upgrade notes

- The overseer skill changed (it acks handled signals and keeps one watch): run `apm-flow skills update --provider <name>` and restart overseer sessions. `apm-flow watch <number:signal>...` still accepts its positional exclusions, for that watch only; prefer `apm-flow ack`.

### Added

- `apm-flow stats [--since <7d|12h|date|all>] [--by role|issue|provider|model|run] [--json]`: for each agent role (overseer, implementer, verifier, lander, reviewer, planner), the runs, active time, input/output/cache tokens and an API-equivalent cost estimate. It reads the Claude Code and Codex transcripts already on the machine for the primary checkout and its worktrees, and records nothing. `--since` counts only activity inside the window. An implementer called back to land counts as a lander run, and a reviewer gets its parent implementer's issue. New optional config key `stats.prices` prices models missing from the built-in Claude list. Antigravity runs are not counted yet. Research and plan: `docs/reports/agent-stats.md`.
- One watch per repository, and handled signals acked on disk. `apm-flow watch` holds `watch.json` in the state directory. A second watch exits at once with `already watching: pid … since …` (exit code 4). A lock whose pid is gone, that was not refreshed for 30 minutes (or 3 intervals), or whose overseer no longer holds the claim is taken over. `watch --id` must hold the overseer claim and ends at its next pass when the claim is taken over or released (exit code 5); while an overseer is online, `watch` and `ack` need its `--id`. The new `apm-flow ack <number:signal|number:comment@time>... [--id <id>]` writes to `acks/`, which every watch rereads on each pass and skips, until GitHub no longer shows the signal; the watch prints each signal's key (`(ack 420:land)`). A new overseer claim moves `acks/` aside with the other records. The overseer skill acks after handling an event instead of restarting the watch with exclusions ([states.md](workflow/spec/states.md) section 3.2).
- Board, Reviews: **Accept** on a design review (a draft PR labeled `PendingDesign` or `PendingReview`) marks the draft Ready for review, in two steps and pinned to the head commit you saw, like Approve, and moves its state label to `Working`. It needs the draft's newest agent marker to be `apm:design-review`, since only then does the conversion start the implementation.
- `apm-flow setup --prune-labels`: passes `--prune` to `labels sync` to remove unused unlisted GitHub labels during setup; without it, `setup` lists kept unlisted labels in "What is left" with the exact prune command, and `apm-setup` prompts the maintainer to clean them up.
- Repository post-merge hook (`.github/apm/post-merge.md`, enabled via `postMerge` in `.github/apm.example.yml`): automatically pulls `main` and runs `paseo plugin reload apm` when a merged PR changes Paseo board plugin files (`paseo-plugin.json`, `index.client.*`, `index.server.*`, `client/`, `server/`, `shared/`).
- Built-in Antigravity CLI (`agy`) provider adapter in `workflow/lib/providers.mjs` with separate built-in quota pools (`agy:gemini` and `agy:claude-gpt`, parsed from one cached `agy usage` call), candidate model lists per size/mode (`S`/`M`/`L`), reasoning efforts, `--mode plan` read-only review, `~/.gemini/config/skills`, and auto-detection in `apm-flow setup`.
- Multi-provider & multi-pool participation and per-role fallback: `providers.<name>.pools.<pool>` and `models`/`roles` candidate lists; `dispatch.providers` and `dispatch.roles` (`implementer`, `planner`, `verifier`, `reviewer`, `lander`, `setup`) accept `<provider>` or `<provider>:<pool>` targets in priority/fallback order. `apm-flow doctor` checks every participating provider without requiring unused built-in providers.
- Reasoning effort configuration (`providers.<name>.efforts`, levels `low | medium | high | xhigh | max`, `{effort}` placeholder in commands) and `apm-flow model [<issue>|<role>] [--effort <level>] [--json]`, allowing the overseer to judge and override reasoning effort at dispatch time.
- Configurable permission mode (`dispatch.permissionMode`: `accept-edits` default, `auto`, `plan`) mapped cleanly per provider (`--permission-mode` on Claude Code, `--mode` on `agy`), with the overseer skill documenting that `auto` requires the overseer session itself to run in `auto` mode or higher.
- Multi-provider quota optimization and agent-modifiable quota: per-provider thresholds (`quota.providers.<name>`), automatic quota-wall failover across a role's provider list (`apm-flow quota --role <role>`), per-provider resume (`apm-flow quota resume --provider <name>`), and `apm-flow quota set [--enabled true|false] [--pause <1-100>] [--backlog <1-100>] [--provider <name>]` so agents or maintainers can update `.github/apm.yml` directly.

### Changed

- Board, New request: the form opens with no repository selected and a labeled **Repository** selector, shown even with one configured repository; Send stays disabled until you choose one, and the issue is filed there. Changing the repository keeps the words typed. **Edit** on a failed request keeps the repository it was sent to.
- Board, Tasks: columns in a fixed order, `PendingPick`, `Working`, `Blocked`, `PendingReview`, `Backlog`, `Triage`, then other state labels in config order, instead of the labels' order in the config (which put `Backlog` and `Triage` first). `PendingDesign` no longer has its own column when the repository has `Working`: those issues show in Working, chipped **Design**, and the others there **Coding**. Move and drag follow the state machine in [states.md](workflow/spec/states.md): steps it does not allow are disabled in Move, not accepted as drops, and refused by the server; `PendingReview` may also go back to `Triage`, as `/reject` does. A repository whose state labels lack some of the kit's moves freely (issue #29).
- Board: each column has its own soft color family, and every card in it takes that family's background, so a card's color tells its column (issue #39). The families are far apart on the wheel: `PendingPick` blue, `Working` green, `Blocked` red, `PendingReview` and To review purple, `PendingDesign` magenta, `Triage` amber, `Backlog` gray, Pending merge cyan. They are mixed from the Paseo theme's own colors, pastel on light themes and muted deep tones on dark ones: a faint lane behind the column, a dot before its title, and the family's card background and outline. On a phone the column pills carry the dot, and the selected one takes its family's tint with a colored outline. A repository's own state labels take spare families (lime, teal, indigo, violet); only "No state" stays neutral. Muted text, check results and errors on a colored card are adjusted to keep 4.5:1 contrast ([docs/design.md](docs/design.md) 1.1.1). On the Reviews board a PR in the repository's blocked label, whatever it is named, gets the Blocked color and no Coding chip.
- Board, Reviews: three columns instead of four. **To review** (code reviews: open PRs labeled `PendingReview` or with no state label; design reviews: drafts labeled `PendingDesign` or `PendingReview`), **Working** (everything else, chipped Designing or Coding) and **Pending merge** (approved at the head commit, not merged). A PR you requested changes on is no longer kept apart: once it waits on review again (its label, or without one new commits) it is in To review, noted "You requested changes". A repository whose state labels have no `PendingReview` is placed as if unlabeled. A PR still labeled `Working` whose latest verifier verdict passed after its newest commit is in To review, unless your change request is on that commit; a verdict counts only from a report comment by you or a `maintainers` entry.
- A revise moves the PR to `Working` while it runs (the dispatcher and the revise phase), so it leaves the review list. After a revise, the issue and the PR go back to `PendingReview`: the revise phase of apm-work-issue moves both, and as safety nets the dispatcher moves the PR too after a run that reports `awaiting-approval` or `design-review` (and after a revise that ends without a report and is retried), and the overseer moves both after a verifier `pass`. A revised PR used to keep its `Working` label and drop off the maintainer's review list. A revised design draft posts `apm:design-review` again and goes back to `PendingDesign`, so converting it still counts as accepting the design. The Reviews count includes design reviews.

### Fixed

- Board, Reviews (issue #40): **Accept** is refused on a PR that is already Ready for review ("already ready for review"), so a stale card or a direct call can no longer move an ordinary code review from `PendingReview` to `Working`. The one exception is an accepted design whose label move failed (newest agent marker still `apm:design-review`). That label move is now tried twice by the server; if both fail, the error says to move the label to `Working` on GitHub, instead of offering a Retry the refreshed card no longer has. A failed read of your own PR's comments no longer empties that repository's Reviews board: the card stays where its labels put it. A `maintainers` key set to anything but a non-empty list of logins is now reported in the board's Settings, with `apm-flow`'s message, instead of being read silently as an empty list (an unset key stays quiet on the board). Retry on an Approve or Accept error repeats the action and commit that were confirmed, so it never turns an Accept into an Approve once the card has refreshed.
- Bot identity setup for private GitHub Apps: `identity guide`, `identity prompt` and `apm-setup` now ask for the App's public Client ID alongside its slug (`--client-id`), since GitHub's `GET /apps/<slug>` returns 404 for private Apps; `identity keys` explains this on 404 and reuses already-saved keys for private Apps without requiring `--client-id` again.

## [0.4.0] - 2026-12-04

### Upgrade notes

- Reinstall the CLI (`npm install -g github:Frees0u1/paseo-apm#v0.4.0`), then run `apm-flow setup` in each repository: it updates the skills for your agent CLIs and runs doctor. Restart agent sessions afterwards.
- Skills changed (apm-setup, apm-overseer, apm-work-issue, apm-polish-pr): agents now run one command per shell call, and landers are told who approved which commit.
- With `identity: human`, doctor now warns `identity.bot`: a bot identity is strongly recommended. Run `apm-flow identity guide`.

### Added

- `apm-flow setup [--provider <a,b>] [--dry-run]`: sets up a machine and repository in one command. It checks Node.js, git, gh 2.48+, the `gh` sign-in and push access, then runs `init`, `labels sync`, `skills install` (for the given or installed agent CLIs) and `doctor`; when the configured `dispatch.provider` is not installed, it sets an installed one in `.github/apm.yml`. It checks every tool before writing anything, stops at anything that needs a person with the exact command, and ends with "What is left", in order: restart the agent sessions, run the apm-setup skill, commit the new `.github` files in a PR, set up the bot identity. It can be run again at any time. The README's install section is now three copyable commands, a fix for npm's EACCES, a prompt to paste into an agent, and a step-by-step Bot identity section, and the apm-setup skill starts with it.
- `identity keys` needs only `--slug`: the Client ID is looked up on GitHub (`gh api apps/<slug>`), and the key is the newest `<slug>.*.private-key.pem` in Downloads; `--client-id` and `--pem` remain for other cases. Without a downloaded key it reuses the key already saved for the repository (after a fresh clone, for example). `identity guide` checks git's credential helper too (step 7) and ends with a **Next** line naming the one command or link to do now. The browser-agent prompt asks only for the slug and the key's path.
- Bot identity is now strongly recommended and guided, for any maintainer's own GitHub App. `apm-flow identity guide [--name] [--org]` lists the steps with what is done and a link that opens GitHub's new-App form filled in with this repository's permissions; `identity prompt` prints the steps for a browser-capable agent (it reports the App's slug and the key's path, never the key); `identity keys` checks the key with GitHub, saves it (mode 600) and sets `identity: app` and `appSlug` in `.github/apm.yml`; `identity session --provider <name>` puts the gh wrapper first on PATH for that provider's sessions started in the primary checkout (as the overseer starts agents), and the headless dispatcher now puts it first on PATH for the agents it starts in worktrees. `apm-flow doctor` warns `identity.bot` under `identity: human`. Under `identity: app` it now also asks GitHub (`identity facts`): a rejected key or a key of another App (`identity.app`), an App that cannot see the repository (`identity.install`) and missing permissions (`identity.permissions`) fail, each with its fix; an unreadable answer from GitHub, a key file others can read (`identity.keys.mode`) and git not using gh's credentials (`identity.git`) warn. The apm-setup skill (step 9) guides the setup; the overseer recommends it once per session.
- `identity guide` and `identity prompt` list the App's permissions as GitHub's form labels them under "Repository permissions" (for example "Pull requests: Read and write", "Metadata: Read-only"), what stays "No access", and the webhook and install-scope settings, so they can be checked, or set by hand on a reused App.
- **New request** on the board (issue #6): tap **New request** (floating `+` button on compact, `+ New request` on wide, the command center, or `/request <words>` in an agent's composer), say it, Send. An agent on the Paseo host drafts the issue from the repository's issue forms in plan mode in an empty folder; the board files it with your `gh` login (no agent prefix, your original words attached, a hidden `apm:request` marker so nothing is filed twice), tells you with a toast or a push notification (**Open**, **Change**, **Undo**), and applies what you later tell the agent in Paseo's chat to the issue. The toolbar's Requests indicator and list show filing, filed (with similar open issues) and failed requests with **Retry**. Settings gains a Requests section (drafting agent, model) and the Workflow card shows Issue formats, New requests land in and Issue language.
- `intake` in the shared `.github/apm.example.yml`: `state` (`Triage` default, or `Backlog`), `language` (BCP 47, empty for the request's own) and `guidance`. `apm-flow` and the board validate it with the same rules; [states.md](workflow/spec/states.md) section 7 notes that requests filed from the board carry no agent prefix.
- One overseer per repository: `apm-flow overseer claim [--id <yours>] [--force] | release <id> | status`. A second overseer is refused while one is online (only the holder refreshes the claim, with `claim --id` and `watch --id`; an hour without a refresh counts as gone; simultaneous claims are serialized); a claim moves the previous overseer's `agents.md` and `handled.txt` to `previous/<time>/`; `apm-flow dispatch` does nothing while an overseer is online. The overseer skill claims right after preflight.
- Model tiers: `providers.<name>.tiers` names models (claude built-in: `light` haiku, `standard` sonnet, `deep` opus); `models` (by label) and the new `roles` (verifier, reviewer, planner, setup) take a tier or a model id. `apm-flow model <issue|role>` prints the model to start an agent with, and the overseer uses it before creating any agent. Reviewers get `roles.reviewer` (the claude review command now passes `--model`). A revise or land run the dispatcher starts uses the issue's model, as the implementer did, instead of the CLI's default. The example config carries a suggested set.
- `AGENTS.md` (and `CLAUDE.md`, which imports it): agents keep README.md in step with every user-visible change, in the same pull request. The README now covers the review rounds, the CI gate, design skills, one CLI on PATH, CI's labels check and releases.
- Release workflow: a version bump merged to main tags `v<version>` and publishes a GitHub Release with that version's CHANGELOG section.

### Fixed

- README's workflow diagram: a semicolon in an edge label split it into stray states (`;`, `a`, `maintainer`, `must`). The diagram now follows states.md (resume after a block, review rounds and CI before review, landing), keeps both entry states on top, and colors states by who has the ball.

### Changed

- Agents run one `git`, `gh` or `apm-flow` command per shell call and never chain a merge, push or deletion: permission rules allow a call only when every command in it is allowed, and Claude Code's auto mode refused landers' chained merges. A refused command is never retried in another form: before the merge it stops the run (`awaiting-approval` when the rebase was already pushed, `needs-user` otherwise, naming the command); after the merge it is a failed post-merge step or a listed leftover. Lander briefs from the overseer and the headless dispatcher's land prompt now state who approved which commit and that this authorizes the merge. In apm-work-issue, apm-polish-pr, apm-overseer (which passes the rule to every brief) and `workflow/spec/landing.md`; README's Headless permissions explains it.

## [0.3.0] - 2026-12-04

### Upgrade notes

- Skills and the verifier changed: run `apm-flow skills update --provider <name>` and restart agent sessions.
- The config is split: the committed `.github/apm.example.yml` is shared, and each developer's `.github/apm.yml` is git-ignored and layered over it. A repository that commits `.github/apm.yml` keeps working; to convert it, `git mv .github/apm.yml .github/apm.example.yml` in a PR, then each developer runs `apm-flow init` and moves their own choices (provider, models, cap, schedule, notifications, report language, identity) into their `.github/apm.yml`.
- The verifier memory is now local by default. To switch an existing repository, add the file to `.gitignore` and `git rm --cached` it in a PR; keep a copy, because pulling that PR deletes it from the checkout.

### Added

- `designSkills` (one primary, up to two secondary): design skills recommended for `Design` work, never required. The design agent uses those installed, `apm-flow doctor` warns (`design.skills`) about missing ones, and the overseer asks the maintainer at its preflight whether to install them. The kit recommends only `oil-ui`; this repository sets it in `.github/apm.example.yml`.
- **Post-merge flow.** The merging agent runs one documented flow: remote branch deleted, deploy, the repository's own steps, verification, and cleanup of the worktree, local branch, temp and test files, then `apm:done` ([landing.md](workflow/spec/landing.md)).
- `postMerge` in the shared `.github/apm.example.yml`: a Markdown file with the repository's own post-merge steps (deploy, smoke tests, release notes), followed by the merging agent after `commands.deploy`. `apm-flow doctor` warns when the file is missing, and the apm-setup skill asks for it.
- `apm-flow feedback <bug|feature|feedback> --title <title> [<text>]`: files a public issue on the kit's own repository (package.json `repository`, or `APM_FEEDBACK_REPO`) through the signed-in `gh`, in `Triage` (typed `Bug` or `Feature` where the repository has issue types), with the apm-flow, Node and OS versions unless `--no-env`. Works outside a configured repository; `--dry-run` prints the issue instead.
- `apm-flow config [--json]`: the effective config and the files behind it. Skills and the verifier read settings from it.
- `apm-flow ci <pr> [--timeout <minutes>] [--json]`, the CI gate: waits for the check runs and commit statuses on the PR's current head commit and exits 0 (green, or no CI after a grace period), 1 (a check failed, with links to the failed runs) or 3 (still running at the timeout). A rerun replaces the failed run of the same name. Read only.

### Changed

- CI runs `apm-flow labels check` (live issues and labels) on main, daily and on demand, no longer on pull requests: an untyped issue turned every PR red and blocked the CI gate.
- **Every PR is rebased right before it merges.** The lander rebases onto the default branch, reruns the tests, pushes with `--force-with-lease` against the approved commit and merges with `--match-head-commit`. Everywhere else the rule stays: never rebase or force-push a pushed branch, merge to catch up ([landing.md](workflow/spec/landing.md)).
- **An approval covers the commit it was given on.** An Approve review on an older commit than the head no longer lands the PR (`apm-flow status`, `watch`, the dispatcher), and the board shows such a PR under To review again. Rebasing and conflict resolution that changes no behavior keep the approval; any other change after it, including a lander's fix, goes back for approval. New report route `lander awaiting-approval -> verify` ([states.md](workflow/spec/states.md) §3.1). When a headless land run stops after pushing its rebase, the dispatcher posts a note asking for approval of the new head.
- The lander merges without `--delete-branch` (its local cleanup fails inside a worktree) and deletes the remote branch in the post-merge flow. A failed deploy or post-merge step leaves the merged issue closed with a `needs-user` comment; the dispatcher no longer labels a closed issue.
- Implementers pass the CI gate before they ask for review: the PR opens labeled `Working` without a reviewer, and only a green `apm-flow ci` leads to the reviewer request, `apm:awaiting-approval` and `PendingReview`. The same gate runs after a revision and before a merge (apm-work-issue, apm-polish-pr). Failures outside the change are checked against the default branch, rerun once when flaky, and otherwise blocked.
- The verifier runs `apm-flow ci` and fails a PR whose head has a failed or unfinished check.
- `apm-flow status` (and `report`/`watch`) no longer lists a PR still labeled `Working` as waiting for the maintainer's review.
- Two config files: `.github/apm.example.yml` (committed, shared; what CI, the board and fresh clones read) and `.github/apm.yml` (each developer's own, git-ignored). The personal file is layered over the example: mappings merge key by key, a list or value replaces. Linked worktrees read the primary checkout's personal file. `init` writes both and ignores yours (never replacing it, even with `--force`); `doctor` warns when `.github/apm.yml` is committed next to an example. The board reads the example, then a legacy `.github/apm.yml`. Agents never commit `.github/apm.yml`, and the overseer answers requests to change a personal setting with the line to add instead of an issue.
- The verifier memory is git-ignored and local to the primary checkout: `apm-flow init` adds it to `.gitignore`, and the overseer no longer opens a PR for every collected lesson. In a linked worktree, `apm-flow memory`, `doctor` and the verifier (through `apm-flow memory path`) use the primary checkout's file. A repository that tracks the file keeps the old behavior, PRs included.

### Fixed

- apm-polish-pr round two waits for every reviewer before going on and never ends a run while one is running; a headless implementer lost its reviewers' reports when its run ended (issue #6).
- `apm-flow ci <pr>` run right after a push could read the previous head's checks, because GitHub shows a push on the PR a few seconds late, and pass a commit CI never saw. Run in the PR branch's checkout, it now waits until the PR's head is the local HEAD (exit 3 if it still is not after 3 minutes: push or pull); `--head <sha>` names the commit explicitly.
- `apm-flow doctor` warns when more than one apm-flow is on PATH: agents with another PATH (a tool's own Node first) ran an older copy that misread the config. apm-setup now says to keep one copy.
- The macOS `notify` example in the `apm.yml` template passes title and message to `osascript` as arguments. The old form broke on double quotes in the text and could run it as a shell command. If you copied the old line into your own `.github/apm.yml`, replace it with the new one.

## [0.2.0] - never tagged; its changes first ship in 0.3.0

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
