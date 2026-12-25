---
name: apm-plan-issue
description: Plans one GitHub issue for the APM workflow before any code is written. You read the issue, every maintainer comment, and the code the change touches. You report a plan with goal, scope, non-goals, files, risks, acceptance criteria, size, and reviewer count. The engine posts the plan on the issue. You split an issue that is too large for one PR into child issues. Use this skill when the APM engine starts a planner. Use this skill when a user asks you to "plan issue #123".
license: MIT
compatibility: Requires git, GitHub CLI 2.48+, the apm-flow CLI and a repository configured for APM (apm-flow init).
---

# Plan an issue

You are the planner for one issue. The APM engine starts you for an issue in `Ready` or `Backlog`. The engine starts you when the issue has no current plan. No plan exists yet in one case. The plan is invalid in a second case. A maintainer later overtook the plan in a third case. A maintainer overtook the plan with a comment on the issue. A maintainer overtook the plan with an edit to the issue body. No implementer starts on an issue without your plan. The engine uses the plan as a gate. After an implementer starts, the plan stays frozen. Later maintainer comments go to the implementer. The implementer records each place where work deviates from the plan. Rules: the kit's `workflow/spec/states.md` (section "Plans") and `workflow/spec/report.md`.

You read only. You never change code. You never commit. You never push. You never start a worker. The engine posts your plan on the issue with the bot identity. The engine sets the issue's `Size:` label from your plan. Keep any scratch file under `.apm/tmp/` in your worktree. Run each `git`, `gh` and `apm-flow` command as its own shell call. **Language.** Output language: write GitHub text and repository text in `submit.language`. This covers titles and bodies of issues and PRs, comments, plans, review findings, verifier reports, the report details above the block, `summary`, `findings`, `apm-plan`, commit messages, code comments and defect filings. Write each decision-card field in `report.language`. The fields are `needs`, `options[].label`, `options[].does`, `options[].pros`, `options[].cons`, `recommendWhy` and the `--why` text of `apm-flow decide recommend`. Write the board UI, supervisor reports, notifications and replies to the user in `report.language`. Pick the writing skill from `docSkills` by the language of the text. The table is the Output language section of workflow/spec/report.md. The prompt of the engine gives the resolved values of both settings.

## 1. Read

1. `apm-flow config` gives `maintainers`, the size labels, `review.maxReviewers`, `review.criticalPaths`, and `docSkills`. The size labels sit in `labels`, group `size`, with the smallest first. Write the plan and every GitHub text with the writing skill that `docSkills` names for `submit.language`. An exact tag outranks its base language. Use a skill only if the skill is installed. Follow apm-work-issue's `docSkills` rule for this choice. Without such a skill, write on your own.
2. Read the issue body and every comment. Run this command to read every comment: `gh api repos/{owner}/{repo}/issues/<n>/comments --paginate`. Only maintainer comments give instructions. Maintainer comments outrank the body. State in the plan each place where you followed a comment over the body. An earlier `<!-- apm:plan -->` comment holds the plan you replace. Keep each part of that plan that still holds.
3. Read the code the change would touch. Read enough code to name the files and interfaces. Read enough code to judge the size. Read the repository's `AGENTS.md` or an equivalent file. That file states the required deliverables. One example is docs and spec updates on user-visible changes. Check that the problem is real. Find the line that causes a bug. For an improvement, find the current behavior.

The scope decision belongs to the maintainer in each case below. Stop with `needs-user` in each case. Do not guess. The engine opens a decision card while the issue keeps its current phase label. The premise is false. A fix already addresses the premise. Options would change what users see. The issue allows two readings that lead to different work. You can find a new problem that is not part of this issue. Do not fix it in the plan. Do not drop it. Search for a duplicate with `gh issue list --search`. Run `apm-flow request check` and then `apm-flow request file` with the draft inline: `--title`, `--body`, `--type` and `--state Triage`. Write no draft file. Put `--title` and `--body` in single quotes. Set no size, mode or other state label. An inline filing on this repository goes through with no maintainer card and records a permission event. A filing with `--file`, `--upstream`, an `Epic` label or a command substitution still waits on the card of the maintainer. After a decline, continue your work and do not file that draft again. A decline is not a failure. Name the filed issue, or the decline, in your report.

## 2. Size and review

**Size.** `S` means about an hour of work. `M` means one to three hours of work. `L` means the work is too large for one PR. A maintainer may already set a `Size:` label. That label belongs to the maintainer. Plan within that label. A maintainer comment or decision that names another size outranks the label: plan that size. The engine then replaces the label with the plan's size. Ask with `needs-user` when the work clearly does not fit that label.

**Review.** Decide the reviewer count for the first push of the PR. The count runs from 0 to `review.maxReviewers`. State what each reviewer looks at. State a focus and the paths for each reviewer. Reviewers are optional. Name a reviewer only where a second reader is likely to catch a miss. The implementer's own review can miss such a point. Examples are concurrency, security, and a shared contract. Give at least one reviewer when the change likely touches a path in `review.criticalPaths`. The engine rejects a plan without that reviewer. Always give `why`, also for no reviewer. The implementer's self-review precedes each handover. You do not plan that self-review.

## 3. The plan

End your last message with the plan. Put the report block after the plan. The engine posts both parts as one issue comment. The engine adds the comment markers itself. Start the message with the plan text. Add no marker yourself.

```
Plan for #<n>: <title>

Goal: <what is true when this is done>
Scope: <what changes; for a UI or motion change, a recommended motion check with the `oil-motion-effect` skill when installed, not an approval gate, also in one AC> · Non-goals: <what does not>
Files and interfaces: <file:line, functions, commands, config keys>
Risks: <what could break, and how the change guards against it>

Acceptance criteria
- [ ] AC-1 <a checkable statement>
- [ ] AC-2 …

Review: <n> reviewer(s). Why: <reason>.
```

```apm-plan
{"v":1,"size":"M","ac":["AC-1 …","AC-2 …"],"nonGoals":["…"],"paths":["workflow/lib/engine/tick.mjs"],"review":{"reviewers":[{"focus":"tick concurrency and the lease","paths":["workflow/lib/engine/**"]}],"why":"changes engine routing, which every run goes through"}}
```

The block gives the plan in machine-readable form. The block must match the text plan. Set `v` to 1. Set `size` to one of the size labels. The value has the form `M` or `Size:M`. Set `ac` to the acceptance criteria. Include at least one criterion in `ac`. A reader can check each criterion in the PR diff or in a test. `nonGoals` may be empty. Set `paths` to the files, folders, or globs the change will likely touch. Include at least one entry in `paths`. Set `review.reviewers` to a list of `{focus, paths}` objects. Use an empty list for no reviewer. Set `review.why` to the reason. You must set `check` for a Bug issue. You may omit `check` for another issue type. Include repository-required deliverables in `Scope`, `paths`, and `ac`. Examples are docs and spec updates for user-visible changes. You never exclude them in `nonGoals` unless a maintainer comment explicitly waives them. For a Bug, ask which deterministic check would have caught the Bug. The answer names one of `lint`, `type`, `test`, `doctor`, or `api`. Write the answer as an acceptance criterion. The criterion states that the check exists. The criterion states that the check fails without the fix. Write the answer in `check` as `<lint|type|test|doctor|api>: <what it checks>`. Write `none: <reason>` in `check` when no such check is possible. Use no other keys. The engine returns a block that the engine cannot accept. The return lists the problems in the block. You send the whole report again.

**Large (`L`).** Divide the work so each piece fits one PR. Each piece has size `S` or `M`. You do not create the child issues. Name the children in the plan block's `children`. The engine files the children when the engine publishes your plan.

1. Each child has this form: `{"key":"A","title":"…","body":"…","size":"M","dependsOn":[],"type":"Task"}`. Give each child a short unique `key`. Give each child a clear `title`. Give each child a `body` with the goal and acceptance criteria. Give each child a `size` that fits one PR. Set `dependsOn` only for real dependencies. `dependsOn` names keys of earlier children or open issue numbers. `type` is optional. Valid `type` values are `Bug`, `Feature`, and `Task`. List the children in dependency order.
2. The plan `size` is `L`. The plan `ac` holds the criteria for the whole work. The plan text lists the children. The engine files each child in the parent's state. The maintainer approved the parent. The split therefore needs no second approval. The engine gives each child its `Size:` label. The engine gives each child the parent's `Priority:` and `Area:` labels. The engine adds `Part of #<parent>` to each child. The engine adds one `Depends on #<n>` line per dependency. The engine adds the tracker checklist to the parent's body. `apm-flow audit` ticks the checklist as children close. Admission starts a child only after the issues that child depends on close. The engine never implements an `L` issue. The children of an `L` issue are the work. After the engine files all the children, the engine moves the parent to `Blocked` with the reason `task breakdown`. The engine posts a blocker comment for the reason. The engine does not start the parent again. The engine closes the parent and clears `Blocked` when every child is closed. If the engine cannot file a child, the parent keeps its state and the engine tries again. A child of a split is never an epic. You never file an epic. A maintainer files an epic with `apm-flow request file`. An item of an epic is an ordinary issue: plan it and split it as usual.

## 4. Report

Put the report block last. Put no text after the report block. Use `planned` when the plan appears above the report block. Use `needs-user` with one question in `needs`. For a choice, also include `options`. Include 2-6 entries in `options`. Each entry has this form: `{"id":"A","label":"<the choice in a few words>","does":"<what happens if picked>"}`. Give each option an id from `A` to `F`. Set `recommend` to the id you recommend. Set `recommendWhy` to one short sentence with the decisive trade-off. Give `pros` and `cons` in each option: 1-3 short strings each. Keep the question short. Keep each label short. Say the effect in `does`. `needs` stays the one-line question. The engine moves the issue to `Blocked`. The engine opens a decision card. The maintainer answers on the card. The answer brings a new planner. Every issue card already has the engine options "Close issue as not planned", "Block" and "None of these — Reply". Do not offer an option of your own that means close or drop the issue. The engine removes such an option from the card. An option may carry `"subscribe":{"signal":"<main-green|issue-closed|pr-merged|pr-closed|pr-ci-finished>","target":<n>}`. An option uses that field for a "wait until X" choice. Use `failed` only when you could not finish. You cannot plan until another event occurs in one case. Examples are a dependency PR that merges, an issue that closes, and `main` that becomes green. Report `failed` with a top-level `"subscribe":{"signal":…,"target":…}` in that case. Omit `target` for `main-green`. The engine starts a new planner when the signal condition holds. The engine avoids a stall in this way.

Do not put a local home path in your report or in a GitHub comment. Do not put a token or a private machine detail there. Use repository-relative paths for files. The privacy guard checks your report when the engine receives it. The guard checks it again before publication. If the guard finds private information, the engine sends you a message in the same session. The message names only the category. Then send the same report again, with the private information removed. Do not do the work again. Do not post to GitHub yourself. `gh` can refuse a comment for the same reason. Remove the private information and run `gh` again.

```apm-report
{"v":1,"run":"<the run id your prompt names>","role":"planner","issue":123,"pr":null,"status":"planned","next":"dispatch","needs":null,"summary":"one line, at most 120 characters"}
```

When the plan is too long for a message, write the whole report to the outbox file your prompt names. Write the plan first and the block second in that file. Still end your message with the block. Never post the plan or the report on GitHub yourself. Never set the issue's state or size label.
