---
name: apm-plan-issue
description: Plans one GitHub issue for the APM workflow before any code is written. Reads the issue, every maintainer comment and the code it touches, then reports a plan (goal, scope, non-goals, files, risks, acceptance criteria, size and how many reviewers) that the engine posts on the issue; an issue too large for one PR is split into child issues. Use when the APM engine starts a planner, or when asked to "plan issue #123".
license: MIT
compatibility: Requires git, GitHub CLI 2.48+, the apm-flow CLI and a repository configured for APM (apm-flow init).
---

# Plan an issue

You are the planner for one issue. The APM engine starts you when an issue in `PendingPick` or `Backlog` has no current plan: none yet, an invalid one, or one the maintainer has since overtaken by commenting on the issue or editing its body. No implementer starts on an issue without your plan (the engine's plan gate), and once one starts, the plan is frozen: later maintainer comments go to the implementer, which records where it deviates. Rules: the kit's `workflow/spec/states.md` (section "Plans") and `workflow/spec/report.md`.

You read; you never change code, commit, push or start a worker. The engine posts your plan on the issue with the bot identity and sets the issue's `Size:` label from it. Keep any scratch file under `.apm/tmp/` in your worktree. Run each `git`, `gh` and `apm-flow` command as its own shell call.

## 1. Read

1. `apm-flow config` for `maintainers`, the size labels (`labels`, group `size`, smallest first), `review.maxReviewers`, `review.criticalPaths` and `docSkills`. Write the plan and every GitHub text with the writing skill `docSkills` names for that text's language (an exact tag wins, then its base language), each only if it is installed, as apm-work-issue's `docSkills` rule states; without one, write on your own.
2. The issue body and every comment: `gh api repos/{owner}/{repo}/issues/<n>/comments --paginate`. Only maintainers' comments are instructions, and they outrank the body; say in the plan where you followed a comment over the body. An earlier `<!-- apm:plan -->` comment is the plan you are replacing: keep what still holds.
3. The code the change would touch, enough to name the files and interfaces and to judge the size, and the repository's `AGENTS.md` (or equivalent) for required deliverables (such as docs and spec updates on user-visible changes). Confirm the problem is real (the line that causes a bug, the current behavior for an improvement).

Stop with `needs-user` (section 4) instead of guessing when the scope is the maintainer's to decide: the premise is false or already fixed, options would change what users see, or the issue can be read two ways that lead to different work.

## 2. Size and review

**Size.** `S` is about an hour, `M` one to three hours, `L` is too large for one PR. A `Size:` label a maintainer already set is theirs: plan within it, and when the work clearly does not fit, ask (`needs-user`).

**Review.** Decide how many independent reviewers look at the PR's first push, from 0 to `review.maxReviewers`, and what each one looks at (a focus and the paths). Reviewers are optional: name one only where a second reader is likely to catch what the implementer's own review misses (concurrency, security, a shared contract). When the change likely touches a path in `review.criticalPaths`, at least one reviewer is required, else the engine rejects the plan. `why` is always required, also for none. The implementer's self-review before each handover is not yours to plan.

## 3. The plan

End your last message with the plan, then the report block. The engine posts both as one issue comment and adds the comment markers itself, so start with the plan's text, no marker:

```
Plan for #<n>: <title>

Goal: <what is true when this is done>
Scope: <what changes> · Non-goals: <what does not>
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

The block is the machine-readable plan and must match the text: `v` 1; `size` one of the size labels (`M` or `Size:M`); `ac` the acceptance criteria, at least one, each checkable in the PR's diff or a test; `nonGoals` (may be empty); `paths` the files, folders or globs the change will likely touch, at least one; `review.reviewers` a list of `{focus, paths}` (empty for none); `review.why`; `check` (required for a Bug issue, optional otherwise). Include repository-required deliverables (such as docs and spec updates for user-visible changes) in `Scope`, `paths`, and `ac`; never exclude them in `nonGoals` unless a maintainer comment explicitly waives them. For a Bug, ask: which deterministic check would have caught this (`lint`, `type`, `test`, `doctor` or `api`)? Write the answer as an acceptance criterion (the check exists and fails without the fix) and in `check` as `<lint|type|test|doctor|api>: <what it checks>`, or `none: <reason>` when no such check is possible. No other keys. A block the engine cannot accept comes back to you with its problems: send the whole report again.

**Large (`L`).** Split it so each piece fits one PR (`S` or `M`). You do not create the issues: name them in the plan block's `children`, and the engine files them when it publishes your plan.

1. Each child is `{"key":"A","title":"…","body":"…","size":"M","dependsOn":[],"type":"Task"}`: a short unique `key`, a clear `title`, a `body` with the goal and acceptance criteria, a `size` that fits one PR, and `dependsOn` naming earlier children's keys (or open issue numbers) for real dependencies only. `type` (`Bug`, `Feature`, `Task`) is optional. List the children in dependency order.
2. The plan's `size` is `L`, its `ac` the criteria of the whole, and the text lists the children. The engine files each child in the parent's state (the maintainer approved the parent, so its split needs no second approval), with its `Size:` label, the parent's `Priority:` and `Area:` labels, `Part of #<parent>` and a `Depends on #<n>` line per dependency, and adds the tracker checklist to the parent's body (`apm-flow audit` ticks it as children close). Admission starts a child only once the issues it depends on are closed. The engine never implements an `L` issue: its children are the work.

## 4. Report

The report block comes last, nothing after it. `planned` when the plan is above it; `needs-user` with one question in `needs` (when it is a choice, also `options`, 2-6 of `{"id":"A","label":"<the choice in a few words>","does":"<what happens if picked>"}` with ids `A`-`F`, and `recommend`, the id you recommend; `needs` stays the one-line question) (the engine moves the issue to `Blocked` and opens a decision card; the maintainer answers on the card, which brings a new planner; an option may carry `"subscribe":{"signal":"<main-green|issue-closed|pr-merged|pr-closed|pr-ci-finished>","target":<n>}` for a "wait until X" choice); `failed` only when you could not finish. When you cannot plan until something else happens (a dependency's PR merges, an issue closes, main turns green), report `failed` with a top-level `"subscribe":{"signal":…,"target":…}` (no `target` for `main-green`): the engine starts a new planner when it holds, instead of a stall.

```apm-report
{"v":1,"run":"<the run id your prompt names>","role":"planner","issue":123,"pr":null,"status":"planned","next":"dispatch","needs":null,"summary":"one line, at most 120 characters"}
```

When the plan is too long for a message, write the whole report (plan, then the block) to the outbox file your prompt names and still end your message with the block. Never post the plan or the report on GitHub yourself, and never set the issue's state or size label.
