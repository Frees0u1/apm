# Worked examples

Each case gives the draft JSON and the commands. A test runs every case against a fake `gh` (`test/request-skill-examples.test.mjs`). The repository in these cases has `issueTypes: Bug, Feature, Task`, `intake.state: Triage` and the labels `Priority:P0-P2`, `Area:Kit`, `Area:Board`. Issue numbers and URLs are examples.

## Case: feature

The user asks: "Let the board filter cards by area."

```json
{
  "title": "[agent] Board: filter cards by area label",
  "body": "[agent] ## Problem\n\nThe board shows every card. A maintainer cannot see only the cards of one area.\n\n## Expected outcome\n\nA filter control limits the cards to one `Area:*` label.\n\n## Acceptance criteria\n\n- A user can pick one area and sees only its cards.\n- Clearing the filter shows all cards.\n\n## Scope\n\nBoard only. Size: unknown. Owner: unknown.",
  "type": "Feature",
  "labels": ["Priority:P2", "Area:Board"]
}
```

1. `apm-flow request check --file .apm/tmp/draft.json` prints `ok (state: Triage; type: Feature; labels: Priority:P2, Area:Board)`.
2. The user authorizes filing. `apm-flow request file --file .apm/tmp/draft.json` creates the issue and reads it back with no difference.
3. Report the URL. Report "no differences".

## Case: bug

The user asks: "The sync job loses the last comment."

```json
{
  "title": "[agent] Sync drops the last comment of an issue",
  "body": "[agent] ## Problem\n\nThe sync job does not copy the newest comment.\n\n## Reproduction steps\n\n1. Open an issue with 3 comments.\n2. Run the sync job.\n3. Read the copy. It has 2 comments.\n\n## Evidence\n\nLog line: `copied 2 of 3 comments`. Cause: unknown.\n\n## Expected outcome\n\nThe copy has all 3 comments.\n\n## Acceptance criteria\n\n- The copy has every comment of the source.",
  "type": "Bug",
  "labels": ["Priority:P1"]
}
```

The commands are the same as for the feature. A bug without reproduction steps and evidence is not ready. Ask the user for them. Never invent them.

## Case: task

The user asks: "Add a task to clean up old fixtures, not urgent."

```json
{
  "title": "[agent] Remove unused test fixtures",
  "body": "[agent] ## Problem\n\nSome files in `test/fixtures/` may have no test that reads them. Which files: unknown.\n\n## Expected outcome\n\nEvery fixture has a reader or is removed.\n\n## Acceptance criteria\n\n- A list of unused fixtures is in the PR.\n- Each unused fixture is removed.",
  "type": "Task",
  "state": "Backlog",
  "labels": ["Priority:P2", "Area:Kit"]
}
```

`state: Backlog` is allowed only when the user asks for it. `Triage` and `Backlog` are the only intake states.

## Case: draft-only

The user asks: "Draft an issue for a retry limit. Do not file it."

```json
{
  "title": "[agent] Limit retries of a failed worker start",
  "body": "[agent] ## Problem\n\nA failed start retries with no limit. Evidence: unknown.\n\n## Expected outcome\n\nThe engine stops after a set number of retries.\n\n## Acceptance criteria\n\n- The limit is a setting.\n- The engine asks the maintainer after the last retry.",
  "type": "Feature",
  "labels": ["Priority:P2"]
}
```

1. Run `apm-flow request check --file .apm/tmp/draft.json`. It prints `ok`.
2. Show the draft to the user. Do not run `apm-flow request file`.

## Case: duplicate

The user asks: "File an issue: the board filter by area."

1. Run `gh issue list --state all --search "filter area"`. It lists `#321 Board: filter cards by area label` (open).
2. Read #321. It covers the request.
3. Do not file. Give the user the URL `https://github.com/acme/app/issues/321`. Offer to add a comment to #321 only if the user asks.

```json
{
  "title": "[agent] Board: filter cards by area label",
  "body": "[agent] Duplicate of #321.",
  "type": "Feature",
  "labels": []
}
```

The draft above must not be filed.

## Case: missing-type

The user authorizes filing the feature draft. GitHub creates the issue but the response has no native type.

```json
{
  "title": "[agent] Board: sort cards by age",
  "body": "[agent] ## Problem\n\nCards have no age order.\n\n## Expected outcome\n\nA user can sort cards by age.\n\n## Acceptance criteria\n\n- Sorting by age works.",
  "type": "Feature",
  "labels": ["Priority:P2"]
}
```

`apm-flow request file` exits 1. It prints the observed `type=none`, the difference `type: requested "Feature", observed none`, and `recover: gh api -X PATCH repos/acme/app/issues/100 -f type=Feature`.

Report the URL and the difference. Do not say the filing worked. Run the `recover:` command only if the user authorizes it. Then run `apm-flow request verify 100 --type Feature --state Triage`.

## Case: uncertain-write

The user authorizes filing. The create times out.

```json
{
  "title": "[agent] Show the engine version on the board",
  "body": "[agent] ## Problem\n\nThe board does not show the engine version.\n\n## Expected outcome\n\nThe APM panel shows the version.\n\n## Acceptance criteria\n\n- The version is visible in the APM panel.",
  "type": "Feature",
  "labels": ["Priority:P2"]
}
```

1. `apm-flow request file` exits 1 and prints `request id <id>` and `retry: run the same command again with --request-id <id>`.
2. Run `apm-flow request file --file .apm/tmp/draft.json --request-id <id>` with the printed id.
3. The command finds the issue by its marker and creates no second issue. It prints `found by marker`. Report the URL and the readback.

## Case: epic

The user asks: "File one epic for the area filter, with the filter control first and its tests second."

```json
{
  "title": "[agent] Epic: filter board cards by area",
  "body": "[agent] ## Problem\n\nThe board has no area filter.\n\n## Expected outcome\n\nA user can filter the cards by area.",
  "type": "Feature",
  "labels": ["Priority:P2", "Area:Board"],
  "items": [
    { "key": "control", "title": "[agent] Board: add the area filter control", "body": "[agent] ## Expected outcome\n\nA control limits the cards to one area.\n\n## Acceptance criteria\n\n- A user can pick one area.", "size": "M" },
    { "key": "tests", "title": "[agent] Board: test the area filter", "body": "[agent] ## Expected outcome\n\nThe filter has tests.\n\n## Acceptance criteria\n\n- A test covers the filter.", "type": "Task", "size": "S", "mode": "Design", "dependsOn": ["control"] }
  ]
}
```

A draft with `items` is an epic draft. Each item has a unique `key`, a `title`, a `body`, an optional `type`, `size` and `mode`, and `dependsOn`. Set `mode` (`Design` or `Explore`) only when the user asks for it. The example asks for `Design` on the second item, as if the user wanted a designer on that item. The epic itself takes no `mode`. A single-issue draft takes `mode` in the same way. `dependsOn` names the keys of earlier items or issue numbers. An item takes the type of the epic unless it names one. An item takes the priority and area labels of the epic. An item cannot be an epic. Do not write a `Part of` line, a `Depends on` line, a checklist or a marker. The command writes them.

1. `apm-flow request check --file .apm/tmp/draft.json` prints `ok (state: Triage; type: Feature; labels: Priority:P2, Area:Board; epic with 2 items: control, tests)`.
2. The user authorizes filing. `apm-flow request file --file .apm/tmp/draft.json` files the epic with the `Epic` label. Then it files each item in the same state, with its size label, its mode label, `Part of #<epic>.` and one `Depends on #<n>` line for each dependency. It links each item as a sub-issue of the epic and writes the checklist in the epic. It reads the epic and each item back.
3. If the output has a `retry:` line, run `apm-flow request file` again with the printed `--request-id`. The command finds the epic and the items filed so far by their markers. It files only the rest.
4. Report the URL of the epic and of each item. Report every difference from the readback, word for word.
