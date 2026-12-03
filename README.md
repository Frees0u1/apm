# paseo-apm

APM (Agent Program Manager), a workflow board plugin for [Paseo](https://paseo.sh). See [OVERVIEW.md](OVERVIEW.md) for features and setup.

## Example: a label-driven agent workflow

```json
{
  "repo": "owner/name",
  "stateLabels": ["Backlog", "Triage", "PendingPick", "Working", "PendingDesign", "PendingReview", "PendingUser"],
  "verdictPattern": "verdict|reviewed by"
}
```

Dragging an issue to `PendingPick` hands it to whatever dispatcher watches that label.

## Develop

```sh
npm install
npm run typecheck
npm test
paseo plugin install ./     # install from this directory
paseo plugin reload apm     # after edits
```

Layout: `shared/contracts.ts` (RPCs and config schema), `server/` (gh calls; `logic.ts` holds the pure, tested parts), `client/` (screen and web drag and drop).
