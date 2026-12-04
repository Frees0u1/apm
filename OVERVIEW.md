# APM — Agent Program Manager

A board for repositories where people and AI agents share the work, driven by issue state labels.

- **Several repositories**: pick one or more; both boards merge them, and a repository that fails to load is reported on its own without hiding the others.
- **Tasks**: one column per state label. Drag a card (web) or use **Move** on any card (touch, keyboard) to swap its state label; other labels are kept, and an issue never ends up with two states.
- **Blocked**: one state column can mean "waiting on me". Moving a card there asks for a reason and what is needed, posts that as a comment first, then swaps the label. Opening a blocked card shows the start of the issue, the newest such comment, and two replies: **Reply** comments as you and leaves the label to your own workflow, while **Reply & unblock** also moves the card to the unblock column.
- **Reviews**: open PRs in four columns by *your* latest review: to review, changes requested, approved, draft. **Summary** expands in place with facts from GitHub only (size, checks, files, the latest verdict comment, description). **Approve** is two-step and pinned to the head commit you saw; if new commits landed, it refuses.
- **Your identity**: writes go through your own `gh` login. `GH_TOKEN`/`GITHUB_TOKEN` in the daemon environment are ignored, so a bot token inherited by the daemon is never used by accident.

## Setup

Requires the GitHub CLI on the daemon machine (`gh auth login`). Open the board and choose a repository (everything else is under the gear button), or write `~/.config/apm/config.json` (override with `APM_CONFIG`):

```json
{
  "repos": ["owner/name"],
  "stateLabels": ["Backlog", "Todo", "In progress", "In review"],
  "ghUser": "",
  "ghPath": "gh",
  "verdictPattern": "verdict|review",
  "blocked": {
    "label": "Blocked",
    "markerPattern": "<!-- blocked",
    "template": "<!-- blocked -->\n**Reason**\n\n{reason}\n\n**Needed**\n\n{needed}\n"
  }
}
```

- `repos`: one or more repositories, merged on both boards; cards name their repository when there are several. An older config with a single `"repo"` still works and is saved as `repos` next time.
- `stateLabels`: the columns, in order. They must exist as labels in the repo.
- `ghUser`: which logged-in `gh` account to act as; empty means the active one.
- `verdictPattern`: the newest PR comment whose start matches this regex is shown as the verdict in the summary.
- `selfApprove`: GitHub does not let you approve your own pull request, so **Approve** on your own PR posts this comment instead (default `/approve`; empty turns it off). The PR counts as approved while that comment is newer than its latest commit.
- `blocked.label`: the state label that means "waiting on me". The feature is off when it is not one of `stateLabels`.
- `blocked.markerPattern`: a regex that the first line of a blocker comment must start with. Widen it to also match comments other tools write, for example `<!-- (blocked|agent:needs-user)`.
- `blocked.unblockTo`: where **Reply & unblock** moves a blocked card. It must be a state label other than the blocked one; when empty, the first other column is used.
- `blocked.template`: the comment posted when you block a card. `{reason}` and `{needed}` are filled in, and its first line must match `markerPattern`.

## Data and permissions

Reads and writes go only to GitHub through your local `gh`: issue labels (move), issue comments (block, reply) and PR reviews (approve). Nothing else is stored besides the config file.
