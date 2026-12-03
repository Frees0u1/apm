# APM — Agent Program Manager

A board for repositories where people and AI agents share the work, driven by issue state labels.

- **Tasks**: one column per state label. Drag a card (web) or use **Move** on any card (touch, keyboard) to swap its state label; other labels are kept, and an issue never ends up with two states.
- **Reviews**: open PRs in four columns by *your* latest review: to review, changes requested, approved, draft. **Summary** expands in place with facts from GitHub only (size, checks, files, the latest verdict comment, description). **Approve** is two-step and pinned to the head commit you saw; if new commits landed, it refuses.
- **Your identity**: writes go through your own `gh` login. `GH_TOKEN`/`GITHUB_TOKEN` in the daemon environment are ignored, so a bot token inherited by the daemon is never used by accident.

## Setup

Requires the GitHub CLI on the daemon machine (`gh auth login`). Open the board and choose a repository (everything else is under the gear button), or write `~/.config/apm/config.json` (override with `APM_CONFIG`):

```json
{
  "repo": "owner/name",
  "stateLabels": ["Backlog", "Todo", "In progress", "In review"],
  "ghUser": "",
  "ghPath": "gh",
  "verdictPattern": "verdict|review"
}
```

- `stateLabels`: the columns, in order. They must exist as labels in the repo.
- `ghUser`: which logged-in `gh` account to act as; empty means the active one.
- `verdictPattern`: the newest PR comment whose start matches this regex is shown as the verdict in the summary.

## Data and permissions

Reads and writes go only to GitHub through your local `gh`: issue labels (move) and PR reviews (approve). Nothing else is stored besides the config file.
