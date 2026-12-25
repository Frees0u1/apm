# Blocked, split and the report fields

Read this file before you hand back `needs-user` or `split`, and when an issue carries an earlier block. **Language.** Output language: write GitHub text and repository text in `submit.language`. This covers titles and bodies of issues and PRs, comments, plans, review findings, verifier reports, the report details above the block, `summary`, `findings`, `apm-plan`, commit messages, code comments and defect filings. Write each decision-card field in `report.language`. The fields are `needs`, `options[].label`, `options[].does`, `options[].pros`, `options[].cons`, `recommendWhy` and the `--why` text of `apm-flow decide recommend`. Write the board UI, supervisor reports, notifications and replies to the user in `report.language`. Pick the writing skill from `docSkills` by the language of the text. The table is the Output language section of workflow/spec/report.md. In a `needs-user` report, the card fields use `report.language`. The `<!-- apm:needs-user -->` comment on GitHub uses `submit.language`.

## Block comment

Post this comment, then hand back `needs-user`. Never set `Blocked` yourself. The issue keeps its phase label while the decision card is open. The engine opens a card for the maintainer. The maintainer answers the card or parks the issue in `Blocked`. The card already has the engine options "Close issue as not planned", "Block" and "None of these — Reply". Do not offer an option of your own that means close or drop the issue. The engine wakes this session at an answer. Keep the worktree and the branch for the next run.

```
<!-- apm:needs-user -->
[<agent>] <one sentence>

**Reason**

<evidence: what you saw, where>

**Needed**

<a question the maintainer can answer directly, or options "A. … / B. …, reply A or B">
```

## Recheck an earlier block

An `apm:blocked` or `apm:needs-user` comment marks an earlier block. A reply alone makes the issue eligible again. Check every maintainer input against the newest **Needed**. If the **Needed** has no answer, post a fresh `<!-- apm:blocked -->` comment that says what you read and what is missing. Hand back `needs-user`. Stop.

## Report fields for `needs-user`

- `needs` is the one-line question. It matches **Needed**. Use `null` for every other status.
- For a choice, give `options` (2-6 items, ids `A` to `F`, each `{"id":"A","label":"<the choice in a few words>","does":"<what happens if picked>"}`) and `recommend` (the id) with `recommendWhy` (one short sentence with the decisive trade-off). Give `pros` and `cons` (1-3 short strings each) per option. **Needed** lists the same options.
- An option that means "wait until X" adds `"subscribe":{"signal":"<main-green|issue-closed|pr-merged|pr-closed|pr-ci-finished>","target":<issue or PR number, null for main-green>}`. The engine waits on the signal and sends one resume turn.
- Use `failed` only after an incomplete run. A `failed` report stalls the issue until the next reply of the maintainer. That reply returns to the same session.

## Split

The work can exceed the size in the issue by more than twice. Open a PR for the part that has its own merge path. File the rest as new issues in `Triage`:

- Give each new issue the same `Priority:*`. Write dependencies as `Depends on #<n>`.
- Set the native type with `gh api -X PATCH repos/{owner}/{repo}/issues/<new> -f type=<Bug|Feature|Task>`, only if the repository uses types.
- The maintainer approves a follow-up issue by moving it to `Backlog` or `Ready`. A planner plans it. An implementer starts after the plan.
- Hand back `split`.
