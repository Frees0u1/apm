---
name: apm-polish-pr
description: Runs the single independent code review on an existing pull request — parallel reviewers planned by `apm-flow review plan`, findings checked, valid ones fixed in one commit. It does not open PRs, run self-reviews, or merge. Use only when the maintainer asks for an independent review ("polish the PR", "review this before I look"), never as a routine step of apm-work-issue.
license: MIT
compatibility: Requires git, GitHub CLI 2.48+, the apm-flow CLI, and each review provider's review tool (checked by apm-flow doctor).
---

# Independent review of a PR

Your only job is the review the implementer cannot give itself: fresh eyes on the code. The implementer already ran its one self-review; the verifier audits maintainer intent, memory and claimed fixes, and never hunts code issues; GitHub CI judges tests; the lander merges. Do none of those jobs here.

Preflight: `apm-flow doctor --offline` must pass, else stop and point to the apm-setup skill. Run every `git`, `gh` and `apm-flow` command as its own shell call (no chains), and never run the test suite or CI tooling locally — read failures from `gh pr checks <n>` and `gh run view <run id> --log-failed` instead.

## The one pass

1. **Plan.** `apm-flow review plan --json` splits the change into at most `review.maxReviewers` slices (tests follow their code) and assigns each a provider and its review tool (`skill` inside a session, or a headless `command`).
2. **Start every reviewer at the same time and wait for all of them.** Slice on your own provider with subagents available: a subagent whose first step invokes the slice's `skill`. Other providers, or no subagents: the slice's `command` as a background process you wait on. Never end your turn while a reviewer still runs — its report dies with your turn. A headless Antigravity (`agy`) run may start reviewers only with the `review` group in `.github/apm/agy-settings.json`, which no role has by default: without it, mark those slices not done with that reason; do not attempt the command. Reviewer creation denied by the maintainer: same, mark not done — never substitute your own reading for a slice.
3. **Brief each reviewer** (the planned command already carries files and focus): read only, no edits; the slice's files and the code they call; what the change does and which trade-offs are intentional; for every finding: file:line, a concrete scenario, severity, the smallest fix; a word limit. Do not add your own suspicions. Each report must name the tool it actually invoked; a failed invocation means that slice is **not done**, stated in your report.
4. **Check every finding yourself** against the lines. Fix the valid ones — a valid finding is fixed even when small; "rare" or "small scale" is not a reason to skip. Reject the rest with a written reason. A fix that would change behavior or design the maintainer confirmed is not made: it goes to the maintainer as a stop condition instead.
5. **One commit** with all fixes, pushed. CI judges on the PR.

## Stop and ask

Must-fix findings whose fix changes confirmed behavior or costs far more than it saves, checks that cannot be made to pass, or a fix needing something reserved for people (secrets, data deletion, infrastructure).

## Report

Per slice: tool invoked (or not done and why), findings, fixed or rejected with reason, checks read from the PR, what remains unverified. Stand-alone, end with exactly one `apm-report` block, nothing after it (`apm-flow report template --role implementer --status <status> --issue <n>` prints one): `awaiting-approval` -> `verify` once pushed, or `needs-user` -> `maintainer` on a stop condition with the question in `needs`. Inside an engine run, follow the report contract in your prompt instead.
