# Blocked, split and the report fields

Read this file before you hand back `needs-user` or `split`, and when an issue carries an earlier block. **Language.** Output language: write GitHub text and repository text in `submit.language`. This covers titles and bodies of issues and PRs, comments, plans, review findings, verifier reports, the report details above the block, `summary`, `findings`, `apm-plan`, commit messages, code comments and defect filings. Write each decision-card field in `report.language`. The fields are `needs`, `options[].label`, `options[].does`, `options[].pros`, `options[].cons`, `recommendWhy` and the `--why` text of a decide recommend call. Write the board UI, supervisor reports, notifications and replies to the user in `report.language`. Pick the writing skill from `docSkills` by the language of the text. The table is the Output language section of `<kit>/workflow/spec/report.md`. `<kit>` is the package root of the installed kit: `apm-flow version --root` prints it. In a `needs-user` report, the card fields use `report.language`. The `<!-- apm:needs-user -->` comment on GitHub uses `submit.language`.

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

## Sandbox refusal

Use this section when the provider sandbox refused a command of your own work. The command result shows it, for example `fatal: Unable to create '<git dir>/index.lock': Operation not permitted`. A missing broker event is not proof. Do not treat a broker denial as a sandbox refusal. A broker request that a maintainer can grant opens a permission card, so wait for the answer.

A browser that stops in the sandbox is not a refusal of this kind. This applies to the command of a `verification` entry with `browser: true` and to the one-off capture command of the plan. Run that command again outside the sandbox (Phase 1, step 5, "A browser in the sandbox"). Every other command stays in the sandbox.

A reply on a `needs-user` card cannot change the provider sandbox or a broker denial. Do not ask the maintainer to allow the action. Do this:

1. Record the command, the error text and the path. Replace each private path prefix with a placeholder such as `<git dir>`.
2. Name a permitted next step, for example a command that needs no write to that path. If none exists, recommend `Blocked` until a kit fix.
3. Search for a duplicate with `gh issue list --search "<error text>"`. If a defect exists, cite its number. If none exists, file a kit `Bug` with the evidence. Use the filing rule of your role (Phase 1, step 5).
4. Hand back `needs-user`. The `needs` question says that the provider sandbox refused the action, that a reply cannot change the sandbox, and asks which next step to take. It does not ask for permission.

Example `needs` (`report.language` `zh-CN`) for the refusal of `git commit` in #2160:

```
provider 沙箱拒绝了 `git commit`（`fatal: Unable to create '<git dir>/index.lock': Operation not permitted`）。回复无法修改沙箱。请选择下一步：A. 等待内核修复（#2166）后继续；B. 改用不需写入该路径的步骤。
```

## Recheck an earlier block

An `apm:blocked` or `apm:needs-user` comment marks an earlier block. A reply alone makes the issue eligible again. Check every maintainer input against the newest **Needed**. If the **Needed** has no answer, post a fresh `<!-- apm:blocked -->` comment that says what you read and what is missing. Hand back `needs-user`. Stop.

## Report fields for `needs-user`

- `needs` is the one-line question. It matches **Needed**. Use `null` for every other status.
- For a choice, give `options` (2-6 items, ids `A` to `F`, each `{"id":"A","label":"<the choice in a few words>","does":"<what happens if picked>"}`) and `recommend` (the id) with `recommendWhy` (one short sentence with the decisive trade-off). Give `pros` and `cons` (1-3 short strings each) per option. **Needed** lists the same options.
- An option that means "wait until X" adds `"subscribe":{"signal":"<main-green|issue-closed|pr-merged|pr-closed|pr-ci-finished>","target":<issue or PR number, null for main-green>}`. The engine waits on the signal and sends one resume turn.
- Your turn can list open maintainer questions on this PR or issue, each with a decision id. If your question is the same as one of them, add `"sameAs":"<that id>"` (for example `"d-12"`). The engine then opens no second card, and one answer settles both. Do this only for the same question. For a different question, leave `sameAs` out.
- Use `failed` only after an incomplete run. A `failed` report stalls the issue until the next reply of the maintainer. That reply returns to the same session.

## Split

The work can exceed the size in the issue by more than twice. Open a PR for the part that has its own merge path. File the rest as new issues in `Triage`:

- Give each new issue the same `Priority:*`. Write dependencies as `Depends on #<n>`.
- Set the native type with `gh api -X PATCH repos/{owner}/{repo}/issues/<new> -f type=<Bug|Feature|Task>`, only if the repository uses types.
- The maintainer approves a follow-up issue by moving it to `Backlog` or `Ready`. A planner plans it. An implementer starts after the plan.
- Hand back `split`.
