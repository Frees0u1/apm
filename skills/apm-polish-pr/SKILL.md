---
name: apm-polish-pr
description: Turns the current branch into a reviewed pull request in three rounds (a self-review, independent reviewers in parallel planned by `apm-flow review plan`, a final self-review), fixing after each round, then merges and cleans up when authorized. Use when asked to "polish the PR", "review a few rounds before merging", or as the review step of apm-work-issue.
license: MIT
compatibility: Requires git, GitHub CLI 2.48+, the apm-flow CLI, the public ponytail skills (ponytail-review), and each review provider's review tool (checked by apm-flow doctor).
---

# Polish a PR

Asking for a polish authorizes the whole sequence: commit, push, open the PR, fix review findings, rebase, merge, delete the branch and clean up. The only exceptions are the stop conditions at the end. Inside apm-work-issue, run rounds 1-3 only and stop before merging.

Preflight: `apm-flow doctor --offline` must pass. If it does not, stop and point to the apm-setup skill.

With `agentPrefix: true` in `apm-flow config`, every title, body and comment on GitHub starts with `[<agent>]`.

## Every round

**One command per shell call.** Run every `git`, `gh` and `apm-flow` command as its own call: never chain commands with `&&`, `;`, `||` or `|`, and never put a merge, a push or a deletion in a chain. A provider's permission rules (for example `Bash(gh:*)`) allow a call only when every command in it is allowed; a chain with anything else goes to the provider's approval check, which may refuse an irreversible step because it cannot see that the maintainer authorized it. **When a command is refused** by the permission system, do not retry it in another form or work around it: say so, with the exact command, in the report or comment you post next. Before the merge, a refused push or merge stops the run: if the rebase was already pushed, follow landing step 8 (post `apm:awaiting-approval`, hand back `awaiting-approval`); otherwise hand back `needs-user` with the command in `needs`. After the merge, a refused cleanup command is a leftover listed in the close-out.

## 0. Commit and open the PR

- On the default branch? Create a branch first, using a worktree if the primary checkout has someone else's changes.
- You implement, so you run the local checks in your worktree: before each push the typecheck (`npm run typecheck` or the repository's equivalent) and the tests related to the change, and the full `commands.test` before handing the PR to the maintainer. The PR body names the commands, their results and the head they ran on. Never run `apm-flow ci` (maintainer-only); GitHub CI judges on the PR as well. Follow the repository's own release steps (e.g. asset version bumps) from its `AGENTS.md`.
- After every push, CI runs on the PR. A failed check is fixed like a review finding: read it with `gh pr checks <n>` and `gh run view <run id> --log-failed`, fix the cause, commit and push. Never weaken or skip a check to make it pass.
- The PR body has four parts: what users will notice, how it works, how far it is verified (the local checks with their head, CI on the PR, a real environment), and known limits. Reuse the existing PR if there is one.
- Open it with its human reviewer, the first entry of `maintainers` in `apm-flow config`: `gh pr create … --reviewer <login>` (with `--draft` too). Check GitHub recorded it with `gh pr view <pr> --json author,reviewRequests`; if not, request it with `gh api -X POST repos/{owner}/{repo}/pulls/<pr>/requested_reviewers -f 'reviewers[]=<login>'`. GitHub refuses the PR's own author as reviewer: when you are signed in as that maintainer, leave it out and say so in the PR body. Put any other refusal's exact message in the PR body.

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

After everything is pushed and **before** merging, run ponytail-review again on the final diff. Merge only when nothing but Nice to have is left. If Must fix items remain, fix them and repeat this round, at most twice.

## After every round

1. One commit per round, describing what it fixed, with the typecheck and related tests run before the push; CI judges on the PR as well (fix red checks flagged there).
2. One line to the maintainer: found N, fixed M, and what was not fixed and why.

## 4. Merge and clean up (stand-alone use only)

The full rules are in the kit's `workflow/spec/landing.md`. In short:

0. **Take the merge lock** for the PR's base first: `apm-flow merge-lock acquire --pr <n> --base <base>` (it waits only for another landing on that base; exit 3 means stop and try later). Release it (`apm-flow merge-lock release --pr <n> --base <base>`) when you finish or stop, merged or not.
1. **Rebase** right before merging, the only time a pushed branch is rewritten: `git fetch origin`, `git status --porcelain` prints nothing, `git rebase origin/<default>`. Resolve conflicts only where both sides' changes can be kept (`CHANGELOG.md` and other append-only release-note entries are always kept from both sides). If more than 5 files conflict on a light-tier lander, or any conflict cannot be resolved that way, run `git rebase --abort`, release the merge lock and hand back `escalate` (listing the conflicted files in the details/summary) so the engine starts an escalated lander on the implementer's model; an already-escalated lander resolves the rebase itself and never hands back `escalate` again (still aborting with `needs-user` if any conflict needs a behavioral decision). Never run the test suite. Push with `git push --force-with-lease=<branch>:<origin head before the rebase> origin HEAD:<branch>`.
2. If the PR was approved, the approval covers only that commit plus this rebase. Any other change after it, including a fix for a check the rebase broke, needs green required checks on the PR and then a new approval before merging. If you stop after pushing the rebase without merging, ask for approval of the rebased head.
3. Update the PR body to its final state with `gh api -X PATCH repos/{owner}/{repo}/pulls/<n> -f body=…`.
4. Read `gh pr checks <n>` until the required checks pass on the rebased head (re-read while they run, up to ~30 minutes); never run `apm-flow ci`. A failed check means fix it like a review finding, and with an approval it needs a new one. Then `gh pr merge <n> --squash --match-head-commit <rebased head>` as its own command; on a non-zero exit, `gh pr view <n> --json state` says whether it merged. Merge only after all three rounds really ran.
5. Delete the remote branch if `git ls-remote --heads origin <branch>` still shows it. Landing runs no deploy and no repository post-merge steps.
6. Clean up: put the primary checkout back on the default branch and pull; delete the local branch and any worktree; delete screenshots, temp scripts, temp directories, stashes and test instances this work created.

## Stop and ask

- Must fix items remain after the final round's second repeat.
- A finding's fix would change behavior or design the maintainer confirmed.
- Checks on the PR cannot be made to pass, or a merge or rebase conflict is not mechanical.
- The fix needs something the repository reserves for people (secrets, deleting data, infrastructure).

## Report

The findings and fixes per round, what was not fixed and why, the PR link and merge result, what was cleaned up, and what remains unverified. Then exactly one `apm-report` block, nothing after it (kit spec `workflow/spec/report.md`):

- inside apm-work-issue, these details go into that skill's report, which carries the block and goes where its Hand-back says (never posted by you);
- stand-alone and stopped before merging: role `implementer`, status `awaiting-approval` (next `verify`) once pushed, or `needs-user` (next `maintainer`) on a stop condition, with the question in `needs`;
- stand-alone and merged: role `lander`, status `done`, next `none`.

Stand-alone, `apm-flow report template --role <role> --status <status> --issue <n>` prints a valid block to fill in.

```apm-report
{"v":1,"role":"lander","issue":null,"pr":130,"status":"done","next":"none","needs":null,"summary":"merged after three rounds, cleaned up"}
```
