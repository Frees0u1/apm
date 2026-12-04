# APM — Agent Program Manager

A board for repositories where people and AI agents share the work, driven by issue state labels.

- **Several repositories**: pick one or more; both boards merge them, and a repository that fails to load is reported on its own without hiding the others.
- **Tasks**: one column per state label. Drag a card (web) or use **Move** on any card (touch, keyboard) to swap its state label; other labels are kept, and an issue never ends up with two states.
- **Blocked**: one state column can mean "waiting on me". Moving a card there asks for a reason and what is needed, posts that as a comment first, then swaps the label. Opening a blocked card shows the start of the issue, the newest such comment, and two replies: **Reply** comments as you and leaves the label to your own workflow, while **Reply & unblock** also moves the card to the unblock column.
- **Reviews**: open PRs in four columns by *your* latest review: to review, changes requested, approved, draft. **Summary** expands in place with facts from GitHub only (size, checks, files, the latest verdict comment, description). **Approve** is two-step and pinned to the head commit you saw; if new commits landed, it refuses.
- **Your identity**: writes go through your own `gh` login. `GH_TOKEN`/`GITHUB_TOKEN` in the daemon environment are ignored, so a bot token inherited by the daemon is never used by accident.

## Setup

Requires the GitHub CLI on the daemon machine (`gh auth login`). Open the board and choose one or more repositories. The gear button holds the board's own settings, which Paseo stores for this host:

- **Repositories**: merged on both boards; cards name their repository when there are several.
- **Account**: which logged-in `gh` account to act as; empty means the active one.
- **gh path**: the `gh` command or its full path.

Everything about the workflow comes from each repository's shared `.github/apm.example.yml` on its default branch (a committed `.github/apm.yml` in older repositories) (see the [workflow kit](workflow/spec/config.md)), read through the GitHub API and cached for a minute:

- the columns are the labels with `group: state`, in order (default `Backlog`, `Triage`, `PendingPick`, `Working`, `PendingDesign`, `PendingReview`, `Blocked`);
- `Blocked` means "waiting on me". Blocking a card posts `board.blockedTemplate` (default: an `<!-- apm:blocked -->` comment with **Reason** and **Needed**), and the newest `apm:blocked` or `apm:needs-user` comment shows on the card;
- `board.unblockTo` is where **Reply & unblock** moves a card (default `PendingPick`);
- `approveCommand` is what **Approve** posts on your own PR, since GitHub forbids approving it (default `/approve`). The PR counts as approved while that comment is newer than its latest commit;
- `board.verdictPattern` picks the newest PR comment shown as the verdict in the summary (default `verdict|review`).

A repository without the file uses these defaults. A bad value falls back to its default and shows an error on the board. Settings lists the values in effect per repository, with a link to the file.

Upgrading from 0.1: the first start imports the repositories and gh settings once from `~/.config/apm/config.json` (or `APM_CONFIG`). The file is left in place, and its workflow keys are no longer read; move them into each repository's `.github/apm.yml`.

## Data and permissions

Reads and writes go only to GitHub through your local `gh`: issue labels (move), issue comments (block, reply) and PR reviews (approve). Nothing else is stored besides the plugin settings in Paseo.
