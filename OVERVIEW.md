# APM — Agent Program Manager

A board for repositories where people and AI agents share the work, driven by issue state labels.

- **Several repositories**: pick one or more; both boards merge them, and a repository that fails to load is reported on its own without hiding the others.
- **Tasks**: one column per state label, in the order `PendingPick`, `Working`, `Blocked`, `PendingReview`, `Backlog`, `Triage`, then any other state labels in config order (first appearance across repositories). Issues labeled `PendingDesign` show in **Working** (when their repository has it), chipped **Design**; the others there are chipped **Coding**. Drag a card (web) or use **Move** on any card (touch, keyboard) to swap its state label; other labels are kept, and an issue never ends up with two states. Moves follow the workflow's state machine ([states.md](workflow/spec/states.md) section 1): Move disables, and drag does not accept, a step it does not allow from the card's state, and the server refuses one from the issue's current label (unless it has two state labels, which the move repairs). A `PendingDesign` card can still Move to `Working`. `PendingReview` may also go back to `Triage`, as `/reject` does. **Reply & unblock** moves to `board.unblockTo` as configured, outside this check. Moves to or from a state outside the kit are not restricted, and a repository whose state labels lack some of the kit's moves freely.
- **Blocked**: one state column can mean "waiting on me". Moving a card there asks for a reason and what is needed, posts that as a comment first, then swaps the label. Opening a blocked card shows the start of the issue, the newest such comment, and two replies: **Reply** comments as you and leaves the label to your own workflow, while **Reply & unblock** also moves the card to the unblock column.
- **Reviews**: open PRs in three columns. **To review** holds what waits on you: code reviews (an open PR labeled `PendingReview`, or an open PR with no state label) with **Approve**, and design reviews (a draft labeled `PendingDesign` or `PendingReview`) with **Accept**, which marks the draft Ready for review. A PR you requested changes on is back here once it waits on review again (labeled `PendingReview`, or, without a state label, new commits since your review), noted "You requested changes". A PR still labeled `Working` whose latest verifier verdict passed after its newest commit is in To review too, unless your change request is on that commit. A verdict counts only from a report comment (`<!-- apm:report -->`) by you or a `maintainers` entry, read from the shared `.github/apm.example.yml`. Accept also moves the PR's state label to `Working`. **Working** holds the rest, chipped **Coding**, **Designing** (a labeled draft) or **Draft**. A repository whose state labels have no `PendingReview` is placed as if its PRs had no state label. **Pending merge** holds PRs approved at their head commit (your Approve review, or your approve comment on your own PR) that are not merged yet. **Summary** expands in place with facts from GitHub only (size, checks, files, the latest verdict comment, description). Approve and Accept are two-step and pinned to the head commit you saw; if new commits landed, they refuse.
- **New request**: tap **New request** (the floating `+` button on a phone, `+ New request` on a wide screen, **New request** in the command center, or `/request <words>` in an agent's composer, which files at once), say what you need, Send. The sheet closes at once; an agent on this host drafts the issue in the repository's own issue forms and the board files it as you, in `Triage` by default. A toast or a push notification says `Filed #241 in Triage`, with **Open**, **Change** (the agent's chat in Paseo: what you type there is applied to the issue) and **Undo** (close as not planned). The **Requests** button in the toolbar lists the last day's requests: filing, filed (with similar open issues), or failed with **Retry**.
- **Your identity**: writes go through your own `gh` login. `GH_TOKEN`/`GITHUB_TOKEN` in the daemon environment are ignored, so a bot token inherited by the daemon is never used by accident.

## Setup

Requires the GitHub CLI on the daemon machine (`gh auth login`). Open the board and choose one or more repositories. The gear button holds the board's own settings, which Paseo stores for this host:

- **Repositories**: merged on both boards; cards name their repository when there are several.
- **Account**: which logged-in `gh` account to act as; empty means the active one.
- **gh path**: the `gh` command or its full path.
- **Requests**: the **Drafting agent** (providers without a plan or ask-first mode are listed but cannot be chosen) and its **Model**.

Everything about the workflow comes from each repository's shared `.github/apm.example.yml` on its default branch (a committed `.github/apm.yml` in older repositories) (see the [workflow kit](workflow/spec/config.md)), read through the GitHub API and cached for a minute:

- the columns are the labels with `group: state` (default `Backlog`, `Triage`, `PendingPick`, `Working`, `PendingDesign`, `PendingReview`, `Blocked`), shown in the board order above whatever their order in the file;
- `Blocked` means "waiting on me". Blocking a card posts `board.blockedTemplate` (default: an `<!-- apm:blocked -->` comment with **Reason** and **Needed**), and the newest `apm:blocked` or `apm:needs-user` comment shows on the card;
- `board.unblockTo` is where **Reply & unblock** moves a card (default `PendingPick`);
- `approveCommand` is what **Approve** posts on your own PR, since GitHub forbids approving it (default `/approve`). The PR counts as approved while that comment is newer than its latest commit;
- `board.verdictPattern` picks the newest PR comment shown as the verdict in the summary (default `verdict|review`);
- `intake.state` is where a New request lands (`Triage`, the default, or `Backlog`, which agents may pick up without a review), `intake.language` the language of filed issues (empty: the request's own), `intake.guidance` extra instructions for the drafting agent; the agent may suggest labels of the `priority` and `area` groups, and the native type when `issueTypes` lists any.

A repository without the file uses these defaults. A bad value falls back to its default and shows an error on the board. Settings lists the values in effect per repository, with a link to the file.

Upgrading from 0.1: the first start imports the repositories and gh settings once from `~/.config/apm/config.json` (or `APM_CONFIG`). The file is left in place, and its workflow keys are no longer read; move them into each repository's `.github/apm.yml`.

## Data and permissions

Reads and writes go only to GitHub through your local `gh`: issue labels (move), issue comments (block, reply), PR reviews (approve), and for New request one new issue per request, which the board may later update or close on your word in the drafting agent's chat. Nothing else is stored besides the plugin settings in Paseo and, on each drafting agent, the request's state (its words, the draft, the issue number).

The drafting agent runs on this host in its provider's plan mode (or a mode that asks before every tool, where any tool request is denied), in an empty folder under `~/.cache/apm/requests/`, removed a day after the request's last turn. Its prompt holds only your words and the repository's issue forms, labels and `intake.guidance`, never other issues; a turn that used any tool is discarded before anything is filed.
