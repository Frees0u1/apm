---
name: apm-polish-pr
description: Turns the current branch into a reviewed pull request in three rounds (a self-review, independent reviewers in parallel planned by `apm-flow review plan`, a final self-review), fixing after each round, then has the PR merged once the maintainer approved its head (`apm-flow merge`, the engine's own merge) and cleans up. Use when asked to "polish the PR", "review a few rounds before merging" For stand-alone use; inside the APM workflow the engine runs the reviewers and apm-work-issue self-reviews before each handover.
license: MIT
compatibility: Requires git, GitHub CLI 2.48+, the apm-flow CLI, the public ponytail skills (ponytail-review), and each review provider's review tool (checked by apm-flow doctor).
---

# Polish a PR

Asking for a polish authorizes the whole sequence: commit, push, open the PR, fix review findings and clean up. The merge itself needs the maintainer's approval of the PR's final head and goes through `apm-flow merge` (section 4). The only exceptions are the stop conditions at the end. Inside apm-work-issue, do not run this skill's rounds: the apm-work-issue skill runs one incremental self-review before each handover, and the engine starts the plan's reviewers and merges. The three rounds below are for stand-alone use.

Preflight: `apm-flow doctor --offline` must pass, else stop and point to the apm-setup skill. With `agentPrefix: true`, every title, body and comment on GitHub starts with `[<agent>]`. Write and revise the PR body, review text and every comment with the writing skill `docSkills` in `apm-flow config` names for that text's language (an exact tag wins, then its base language), each only if it is installed, as apm-work-issue's `docSkills` rule states; brief reviewers to do the same for their reports.

Run every `git`, `gh` and `apm-flow` command as its own shell call and never retry or work around a refused one: apm-work-issue states both rules ("One command per shell call"). A refused push or merge stops the run with `needs-user`; after the merge, a refused cleanup command is a leftover listed in the close-out.

## 0. Commit and open the PR

- On the default branch? Create a branch first, using a worktree if the primary checkout has someone else's changes.
- Run the local checks as apm-work-issue's "Local tests" rule says, and follow the repository's own release steps (e.g. asset version bumps) from its `AGENTS.md`.
- After every push, CI runs on the PR. A failed check is fixed like a review finding: read it with `gh pr checks <n>` and `gh run view <run id> --log-failed`, fix the cause, commit and push. Never weaken or skip a check to make it pass.
- The PR body has four parts: what users will notice, how it works, how far it is verified (the local checks with their head, CI on the PR, a real environment), and known limits. Reuse the existing PR if there is one.
- Open it with its human reviewer as apm-work-issue's "The reviewer is set when the PR is created" rule says.

## 1. Round one: self-review with ponytail-review

You (the implementing agent) run the ponytail-review skill on the whole PR (`<default>...HEAD`). It must be a real call of that skill, not a self-check under its name. If it is not installed, install it first: https://github.com/DietrichGebert/ponytail. Fix every Must fix and Should fix. Fix Nice to have items if cheap.

## 2. Round two: independent reviewers in parallel

This round is never a self-review. Plan it with `apm-flow review plan --json`. The planner splits the change into slices by domain from `review.domains` in `apm-flow config` (e.g. frontend, backend, docs; tests follow their code). A single-domain change is split by module, and there are at most `review.maxReviewers` slices. Each slice gets a provider from `review.providers` in round-robin order, cross-provider when more than one is configured, together with that provider's review tool:

- **`skill`:** the review skill to invoke inside a session of that provider (e.g. Claude Code's `code-review`).
- **`command`:** a headless command that already contains the base, files and focus (e.g. `codex exec review --base … "Review only these files: …"`).

Start one reviewer per slice, all at the same time:

- **Slice on your own provider, and you can start subagents:** start a subagent, on the slice's `model` when the plan shows one, whose first step invokes the slice's `skill`. Without subagents, run the slice's `command` in the background. If the maintainer denies subagent or reviewer creation, fall back cleanly to a structured self-review for that slice and note the denial in the PR and report.
- **Slice on another provider:** run its `command` as a background process.
- **A headless Antigravity CLI (`agy`) run** may start reviewer commands only when its role has the `review` group in `.github/apm/agy-settings.json`, which no role has by default. Without it, do not try (a denied command empties your whole answer): mark each slice you cannot start as not done, with that reason, in the report and the PR.

**Wait for every reviewer before you go on,** and never end your turn while one is still running. A worker run the engine started, or a subagent, stops when its turn ends and takes its background reviewers with it, so their reports are lost and the round is not done. Start subagent reviewers so that their results come back to you in this turn (in parallel, not detached), and wait for background commands to exit.

Reviewers do not see each other, round one, or your opinions. Each report must start with the exact tool it invoked. If the invocation fails or the tool is missing, that slice's review is **not done**. Say so in the report and the PR, and never replace it with your own reading.

Brief each reviewer (the planned command already carries files and focus; add the rest to a subagent's brief):

- read only; no edits, commits or deploys;
- the slice's files and the code they call;
- what the feature does and which trade-offs are intentional (e.g. `shortcut:` comments);
- the slice's focus;
- for every finding: file:line, a concrete scenario, severity and the smallest fix;
- a word limit.

Do not put your own suspicions in the brief: that only buys agreement.

Check every finding yourself before acting: read the lines and confirm the scenario. Write down why you reject the ones that do not hold. Fix the ones that do. **A valid finding is fixed even when it is small.** "Small scale" or "rarely happens" is never a reason to skip it. Raise it with the maintainer only when the fix would change confirmed behavior or cost far more than it saves.

## 3. Round three: final self-review with ponytail-review

After everything is pushed and **before** asking for approval, run ponytail-review again on the final diff. Hand over only when nothing but Nice to have is left. If Must fix items remain, fix them and repeat this round, at most twice.

## After every round

1. One commit per round, describing what it fixed, with the configured `checks` and related tests run before the push; CI judges on the PR as well (fix red checks flagged there).
2. One line to the maintainer: found N, fixed M, and what was not fixed and why.

## 4. Merge and clean up (stand-alone use only)

No agent runs `gh pr merge` or the merge API: the engine's merge does it, with the App identity, on exactly the head a maintainer approved (the kit's `workflow/spec/merge.md`). In short:

1. Update the PR body to its final state with `gh api -X PATCH repos/{owner}/{repo}/pulls/<n> -f body=…`. The branch is never rebased or force-pushed; if the default branch moved and conflicts, `git merge origin/<default>`, resolve, run the checks and push.
2. Ask the maintainer to approve the final head (an Approve review on it, or `/approve` after it on a PR they opened). A push after the approval needs a new one: approval is strict, per head.
3. Once it is approved, in the maintainer's own session run `apm-flow merge <n>`. It merges only when the approval is of the current head, the verifier did not fail or question that head, and every check on it is green; otherwise it prints why not (checks pending: run it again later). On success it deletes the remote branch, closes the issue, clears the state labels and records the merge. A refusal (a conflict, a branch GitHub wants up to date) prints GitHub's words: merge the default branch in, push, and ask for approval of the new head. Merge only after all three rounds really ran.
4. Clean up: put the primary checkout back on the default branch and pull; delete the local branch and any worktree; delete screenshots, temp scripts, temp directories, stashes and test instances this work created. Merging runs no deploy and no repository post-merge steps.

## Stop and ask

- Must fix items remain after the final round's second repeat.
- A finding's fix would change behavior or design the maintainer confirmed.
- Checks on the PR cannot be made to pass, or a merge conflict is not mechanical.
- The fix needs something the repository reserves for people (secrets, deleting data, infrastructure).

## Report

The findings and fixes per round, what was not fixed and why, the PR link and merge result, what was cleaned up, and what remains unverified. Then exactly one `apm-report` block, nothing after it (kit spec `workflow/spec/report.md`):

- inside apm-work-issue, these details go into that skill's report, which carries the block and goes where its Hand-back says (never posted by you);
- stand-alone: role `implementer`, status `awaiting-approval` (next `verify`) once pushed (the summary says when `apm-flow merge` merged it), or `needs-user` (next `maintainer`) on a stop condition, with the question in `needs`.

Stand-alone, `apm-flow report template --role <role> --status <status> --issue <n>` prints a valid block to fill in.

```apm-report
{"v":1,"role":"implementer","issue":null,"pr":130,"status":"awaiting-approval","next":"verify","needs":null,"summary":"three rounds done; merged by apm-flow merge after approval, cleaned up"}
```
