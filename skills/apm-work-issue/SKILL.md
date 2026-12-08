---
name: apm-work-issue
description: Implements or revises one GitHub issue in the APM workflow. Implement claims the issue, confirms the problem, builds the smallest change, runs one self-review and opens the PR; revise applies the feedback on it. Landing is a separate engine-prompt role, not part of this skill. Use when the APM engine starts an implement or revise phase, or when asked to "work issue #123" or "revise PR #130".
license: MIT
compatibility: Requires Node.js 22+, git, GitHub CLI 2.48+, the apm-flow CLI and a repository configured for APM (apm-flow init).
---

# Work an issue

You write code and open the PR. You do not independently review it (the verifier audits intent and claimed fixes; an independent code review is the apm-polish-pr skill, run only when the maintainer asks), you do not run tests or CI (GitHub CI judges), and you do not land it (the engine starts the lander with its own prompt; the rules are `workflow/spec/landing.md`). The protocol is `workflow/spec/states.md`; the report envelope is `workflow/spec/report.md`.

| Phase | Starts when | Ends with |
|---|---|---|
| `implement #<issue>` | the issue is `PendingPick`, or a design draft was accepted | a PR, issue `PendingReview` (or `PendingDesign`), or `Blocked` |
| `revise #<pr>` | a maintainer or the verifier left feedback on the PR | pushed changes, issue and PR back in `PendingReview` (`PendingDesign` for a design draft) |

## Preflight

Run `apm-flow doctor --offline`; on non-zero, stop with a `needs-user` report ("apm-flow doctor failed; run the apm-setup skill") and do nothing else. Run `apm-flow config` for `maintainers`, `branchPrefix`, `worktreeDir` and `agentPrefix`.

## Rules for both phases

- With `agentPrefix: true`, every title, body and comment on GitHub starts with `[<agent>]`, and a comment's first line is a marker from the spec (e.g. `<!-- apm:plan -->`; `<!-- apm:note -->` otherwise).
- Only maintainers give signals; bots, strangers and other agents are context. **Maintainer comments outrank the issue body**: read them all (`gh api repos/{owner}/{repo}/issues/<n>/comments --paginate`, plus PR reviews and inline comments) and follow them on conflict, saying so in the plan.
- Work only in `<worktreeDir>/issue-<n>` on branch `<branchPrefix><n>`; never rename it, never commit in the primary checkout. Never rebase or force-push a pushed branch; catch up with `git merge origin/<default branch>`.
- **Never run tests or CI tooling** (no `commands.test`/`setup`, typecheck, lint, build, no `apm-flow ci`). Push and read results only when a failure is flagged on your PR: `gh pr checks <pr>`, `gh run view <run id> --log-failed`. Never weaken, skip or delete a check to make it pass; after three fix rounds on the same failing check, block.
- **One command per shell call** (no `&&`, `;`, `||`, `|` chains; merges, pushes and deletions always alone), so permission rules can judge each command. When a command is refused, do not retry it in another form: name the exact command in your next comment or report and hand back `needs-user`.
- Set the reviewer when the PR is created: `gh pr create … --reviewer <first maintainer>`, then confirm with `gh pr view <pr> --json author,reviewRequests`; restore a missing request with `gh api -X POST repos/{owner}/{repo}/pulls/<pr>/requested_reviewers -f 'reviewers[]=<first maintainer>'`. GitHub refuses the PR's own author as reviewer: then leave it out and note `/approve` in the PR body. Any other refusal goes verbatim into the PR body. Restore the request again whenever the PR returns to waiting on the maintainer.
- Never commit `.github/apm.yml`; shared settings go in `.github/apm.example.yml`. Follow the repository's `AGENTS.md`. Keep state labels exact with `apm-flow issue-state` / `apm-flow pr-label` (which clears the stale verdict on push); never set verdict labels yourself.
- Work more than twice the issue's size: PR the part that merges alone, file the rest as `PendingPick` issues with the same `Priority:*`, `Depends on #<n>` and native type, and hand back `split`.

## Blocked

Stop when the premise is false or already fixed, a product decision is needed, access or credentials are missing, the default branch itself fails, CI fails for a cause this change cannot fix, or a conflict needs a decision. Post `<!-- apm:needs-user -->` with **Reason** (evidence) and **Needed** (one directly answerable question or "A. … / B. …"), then `apm-flow issue-state <n> Blocked`, keep the worktree, and hand back `needs-user`.

## Phase 1: implement #<issue>

1. **Claim and read.** `apm-flow issue-state <n> Working`. Read body and comments; an open `Depends on #m` blocks. If the issue was blocked before, recheck every maintainer input against the newest **Needed**; still unanswered means a fresh `<!-- apm:blocked -->` comment and stop.
2. **Confirm the problem** in code and data, not just the issue text: for a bug, find the causing line and write a failing test first where possible; for `Explore`, list the questions and sources. Not real: block and say what you found.
3. **Plan.** Post `<!-- apm:plan -->` (cause at file:line, smallest complete change with callers and tests, what you are not doing, how CI or a real environment verifies it) and continue without waiting.
4. **Implement** the smallest complete change, fixing causes at the shared call site, with a test for non-trivial logic. `Explore` instead delivers `docs/reports/<slug>.md` (conclusions, evidence, follow-up slices). Keep scratch under `.apm/tmp/` in the worktree. **Design mode:** use the configured `designSkills` when installed (say which were missing), open a **draft** PR whose description follows `workflow/spec/design-review.md`: labeled **Before** and **After** screenshots of the same views, states and viewport sizes, hosted on the `pr-assets` branch via `apm-flow pr-assets push` and embedded by URL (never committed to the PR branch; `gh --attach` refuses GitHub App tokens, so do not use it), a `Screenshots at <short sha>` line, and a Figma Design link or the reason why there is none. Then post `<!-- apm:design-review -->`, set issue and PR to `PendingDesign`, and hand back `design-review`; only the maintainer converts the draft.
5. **One self-review.** Run ponytail-review once on `<default>...HEAD` (install it first if missing: https://github.com/DietrichGebert/ponytail). Fix every Must fix and Should fix, cheap Nice to have items too, in one commit, and push. This is the only review round in this skill.
6. **Open the PR** (`gh pr create --base <default> --head <branch> --title "[<agent>] <issue title>" --reviewer <first maintainer>`; reuse an existing PR instead of creating a second). Body: what users notice, how it works, verification (CI on the PR, plus a real environment if tried), known limits, the self-review line (found N, fixed M, what was not fixed and why), ending with `Closes #<n>`. Then `apm-flow pr-label <pr> Working` and confirm the review request.
7. **Hand over.** Confirm the review request again, post `<!-- apm:awaiting-approval -->` ("Ready for review at <short sha>; CI judges on the PR. Approve (or `/approve`) and I rebase, merge and clean up. Comment and I revise. `/reject` closes it."), then `apm-flow issue-state <n> PendingReview` and `apm-flow pr-label <pr> PendingReview`.

## Phase 2: revise #<pr>

1. Move issue and PR to `Working`. Read comments, reviews and inline comments after the newest `apm:` phase marker — those are the new points (from `Blocked`, the reply is on the issue; recheck it as in implement step 1). Contradictory points, or points overturning a confirmed maintainer decision, block.
2. `git fetch origin`, then `git merge origin/<default>` (separate calls), then fix each listed point and nothing beyond it. If a fix genuinely needs more scope, say so in the reply comment instead of silently growing the PR.
3. Commit, push, and reply with `<!-- apm:awaiting-approval -->` listing each point and what changed (or why not). Restore the review request if a review removed it, then move both back to `PendingReview`. On a design draft, first refresh its **Before**/**After** screenshots and Figma line to the current proposal, post `<!-- apm:design-review -->`, and move both to `PendingDesign` instead.

## Hand-back

End with the report details (change, self-review or revised points, known limits, leftovers), then exactly one block, nothing after it. Never post the report on GitHub yourself: the engine collects and publishes it.

```apm-report
{"v":1,"run":"<the run id your prompt names>","role":"implementer","issue":123,"pr":130,"status":"awaiting-approval","next":"verify","needs":null,"summary":"one line, at most 120 characters"}
```

Statuses: `awaiting-approval` -> `verify`, `design-review` -> `maintainer`, `split` -> `dispatch`, `needs-user` -> `maintainer` (question in `needs`), `failed` -> `retry` (only when a call-back can continue from your checkpoint). Too long for a message, or with artifacts: write the whole report to the outbox file your prompt names (`.apm/outbox/<run>/report.md`, never committed).
