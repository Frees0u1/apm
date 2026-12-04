# paseo-apm

APM (Agent Program Manager), a workflow board plugin for [Paseo](https://paseo.sh). See [OVERVIEW.md](OVERVIEW.md) for features and setup.

## Example: a label-driven agent workflow

```json
{
  "repos": ["owner/name"],
  "stateLabels": ["Backlog", "Triage", "PendingPick", "Working", "PendingDesign", "PendingReview", "Blocked"],
  "verdictPattern": "verdict|reviewed by",
  "blocked": {
    "label": "Blocked",
    "markerPattern": "<!-- (blocked|agent:needs-user)",
    "template": "<!-- blocked -->\n**Reason**\n\n{reason}\n\n**Needed**\n\n{needed}\n"
  }
}
```

Dragging an issue to `PendingPick` hands it to whatever dispatcher watches that label. `Blocked` means it waits on you. Blocking a card from the board posts a `<!-- blocked -->` comment with the reason and what is needed. Agents that get stuck write their own `<!-- agent:needs-user -->` comment, and the card shows whichever is newest. Your reply from the card is the signal the dispatcher acts on.

## Develop

```sh
npm install
npm run typecheck
npm test
paseo plugin install ./     # install from this directory
paseo plugin reload apm     # after edits
```

Layout: `shared/contracts.ts` (RPCs and config schema), `server/` (gh calls; `logic.ts` holds the pure, tested parts), `client/` (screen and web drag and drop).
