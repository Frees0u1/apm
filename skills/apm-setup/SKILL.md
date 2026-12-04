---
name: apm-setup
description: Sets up or repairs the APM agent workflow on a machine and repository. It covers required tools, GitHub sign-in, the config (.github/apm.example.yml shared, .github/apm.yml personal), the verifier memory, labels, skills per provider, and the optional scheduler and bot identity, finishing when `apm-flow doctor` passes. Use the first time, when any apm skill or the dispatcher says "run apm-setup", after upgrading apm-flow, or when asked to "set up APM" or "fix the APM setup".
license: MIT
compatibility: Requires a shell with git; installs or checks Node.js 22+, GitHub CLI 2.48+ and the apm-flow CLI.
---

# Set up the APM workflow

Every step is idempotent: check first, change only what is missing, and never overwrite the maintainer's choices. Use `apm-flow` commands rather than hand-written shell. Ask the maintainer only for what cannot be inferred. Stop at anything that needs their hands (installing system software, signing in, creating a GitHub App) and tell them the exact command or click.

## 1. Find out where things stand

Run `apm-flow doctor`. If `apm-flow` is not found, go to step 2. Otherwise fix the failing checks in the order below. Each failure prints its fix.

## 2. Tools

| Need | Check | If missing |
|---|---|---|
| Node.js 22+ | `node --version` | ask the maintainer to install it (nodejs.org or their package manager) |
| git | `git --version` | ask the maintainer to install it |
| GitHub CLI 2.48+ | `gh --version` | https://cli.github.com |
| apm-flow | `apm-flow version` | `npm install -g github:<owner>/paseo-apm` (or from npm once published); in a clone, `npm install -g .` |
| the agent CLI for each provider in use | `claude --version`, `codex --version`, … | the provider's install docs |

After upgrading apm-flow, always do step 6 again, because installed skills carry the version they were built for. Keep exactly one copy of the CLI on PATH (check with `which -a apm-flow`): agents may run with another PATH than your shell, for example with a tool's own Node first, and an old copy there misreads the config. `apm-flow doctor` warns about extra copies.

## 3. GitHub sign-in for the acting identity

- `identity: human` (default): `gh auth status` must show the account agents will act as. If not, the maintainer runs `gh auth login`. The account needs push access.
- `identity: app` (optional): see step 9.

## 4. Repository config

In the repository's primary checkout:

1. Run `apm-flow init`. It writes what is missing: the shared `.github/apm.example.yml` (with `maintainers` from the signed-in login), the maintainer's own git-ignored `.github/apm.yml`, the verifier memory, issue forms and a PR template. A repository that commits `.github/apm.yml` and has no example is from before the split: propose `git mv .github/apm.yml .github/apm.example.yml` in a PR, then run init again.
   - **Shared** settings (everything below except the provider choices) go in `.github/apm.example.yml` and are committed.
   - **The maintainer's own** choices go in `.github/apm.yml`, only where they differ: provider, models, cap, schedule, quota, notifications, report language, identity. Never commit it.
2. Infer what you can, then confirm or ask:
   - **maintainers:** the logins whose comments count as decisions; `gh api repos/{owner}/{repo}/collaborators --jq '.[].login'` gives candidates.
   - **commands.test:** from `package.json` scripts, `Makefile`, CI workflows.
   - **commands.setup:** what a fresh worktree needs, e.g. `npm ci`.
   - **commands.deploy:** ask; empty is fine.
   - **postMerge:** ask what else must happen after every merge (smoke tests, cache purges, release notes). If anything, write those steps as numbered, provider-neutral Markdown to `.github/apm/post-merge.md` and set `postMerge` to that path in the shared `.github/apm.example.yml` (both committed); otherwise keep `""`. Rules: the kit's `workflow/spec/landing.md`.
   - **designSkills:** recommended design skills for `Design` work, one primary and up to two secondary. The kit recommends only `oil-ui`; put the repository's recommendation in `.github/apm.example.yml`, and each developer may choose their own in `.github/apm.yml`. Nothing requires them; offer to install the named ones for the maintainer's provider.
   - **branchPrefix:** keep the default unless existing agent branches use another prefix.
   - **dispatch.provider and models:** which agent CLI runs headless work.
   - **issueTypes:** `[]` if the repository has no native issue types.
   - **area labels:** `Area:*` entries for the repository's main domains.
   - **approveCommand** and **board** keys: keep the defaults unless the maintainer uses other words.
3. Run `apm-flow doctor --offline` to validate both files together; `apm-flow config` shows the result.

### Verifier memory

The verifier reads `verifierMemory` (default `.github/apm/verifier-memory.md`) before every verdict; the rules are in the kit's `workflow/spec/memory.md`. `apm-flow init` writes an empty skeleton and adds it to `.gitignore`: the memory is local to the primary checkout (worktrees read that copy), so the overseer's lessons need no PRs. A repository that already tracks the file keeps it tracked; to make it local, add it to `.gitignore` and `git rm --cached` it in a PR, keeping a copy, because pulling that PR deletes the file from the checkout. If its sections are still empty, fill them once by distilling the repository's own rules:

1. Read `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, any known-issues document, the test, build and deploy commands (scripts, CI workflows) and release rules.
2. Keep only what a reviewer can check on a diff. Write one line per rule with its source, under:
   - **Invariants:** what must always hold (single sources of truth, forbidden patterns, contracts);
   - **Always check:** commands beyond `commands.test` (typecheck, lint, build, asset or version bumps);
   - **Recurring pitfalls:** known mistakes and known issues that a change can reintroduce;
   - **Intentional (not bugs):** things that look wrong but are deliberate.
3. Do not copy whole documents or style preferences that tools already enforce. Stay well under the limit, then run `apm-flow memory check`.

If the file already has entries, leave them; the overseer maintains it from here.

## 5. Labels

`apm-flow labels sync --dry-run` shows the plan. Old labels with the same meaning become `aliases` on the new label, so issues keep them through a rename. Apply with `apm-flow labels sync`. Use `--prune` only if the maintainer agrees to delete unused labels that are not in the list. Then run `apm-flow labels check` and fix or report each issue it lists. When an existing open issue has no state, ask the maintainer which state it should have. Do not assume `PendingPick`.

## 6. Skills for each provider in use

`apm-flow skills install --provider <name>` (user scope by default, `--scope project` to commit them with the repository). It refuses to overwrite folders it did not install. Show the maintainer the conflicting paths before using `--force`. Run `apm-flow skills update` after every upgrade of the CLI. `apm-flow skills list --provider <name>` shows the installed versions.

Restart the agent session after installing, so the provider picks up the new skills.

## 7. Overseer guard (optional, Claude Code only)

If the maintainer runs the overseer in Claude Code, offer `apm-flow hooks install --provider claude` (user scope by default). It adds a PreToolUse hook that, only in sessions started with `APM_ROLE=overseer`, blocks edits, diffs and reading agent transcripts. Other providers have no such hook; skip this step for them. `apm-flow hooks status --provider claude` shows whether it is installed.

## 8. Scheduled jobs (optional)

Only if the maintainer wants unattended runs:

- **headless permissions first.** The default commands keep the provider's checks on (Claude Code `acceptEdits`, Codex `workspace-write` sandbox), which block `git push` and `gh` in headless runs. Show the maintainer what to allow, ask before writing to their settings, and add it:
  - Claude Code: `permissions.allow` entries `"Bash(git push:*)"`, `"Bash(gh:*)"` and the test command (e.g. `"Bash(npm test:*)"`) in `~/.claude/settings.json`, or in the repository's `.claude/settings.json` if they want it per project;
  - Codex: in `~/.codex/config.toml`, `[sandbox_workspace_write]` with `network_access = true` and the primary checkout's `.git` in `writable_roots`.
  Then `apm-flow doctor` shows `headless.<provider>` as ok. Never switch to the `--dangerously-…` flags on your own; that is the maintainer's explicit choice (SECURITY.md);

- set `schedule.jobs` in the maintainer's own `.github/apm.yml` (`dispatch`, `report`, `audit`) and `schedule.intervalMinutes`;
- run `apm-flow schedule install`. It writes launchd agents on macOS and systemd user timers on Linux, with PATH set explicitly. Elsewhere it prints a crontab line for the maintainer;
- for desktop notifications, set `notify` (see the comments in the config file).

Never schedule `dispatch` for a repository where an interactive overseer also runs.

## 9. Bot identity (optional, `identity: app`)

1. The maintainer creates a GitHub App (repository permissions: contents, issues and pull requests read and write; metadata read), installs it on the repository, and saves the client id and a private key to the directory that `apm-flow doctor` names (`client-id`, `app.pem`, mode 600).
2. Agent sessions need `apm-flow identity path` first on PATH. Set it in the provider's session environment, not in the maintainer's own shell. git's credential helper must be `gh auth git-credential` (`gh auth setup-git`).
3. Set `identity: app` and `appSlug: <the App's slug>` (from `github.com/apps/<slug>`) in the maintainer's own `.github/apm.yml`; only `<slug>[bot]` is trusted besides the maintainers. Maintainers then approve with the Approve button.

This gives attribution, not isolation: agents could still reach the maintainer's own gh login.

## 10. Finish

Run `apm-flow doctor` until every required check passes; warnings may stay if the maintainer accepts them. Report the final doctor output and anything left for the maintainer. If you changed `.github/apm.example.yml`, `.gitignore`, the issue forms or the PR template, commit them on a branch and open a PR. The maintainer's `.github/apm.yml` and the verifier memory stay local. Do not push to the default branch.

End with exactly one `apm-report` block, nothing after it (kit spec `workflow/spec/report.md`): status `ready` (next `none`) when doctor passes, `needs-user` (next `maintainer`, the step that needs their hands in `needs`), or `failed` (next `maintainer`). `apm-flow report template --role setup --status <status>` prints a valid block to fill in.

```apm-report
{"v":1,"role":"setup","issue":null,"pr":null,"status":"ready","next":"none","needs":null,"summary":"doctor green; skills 0.2.0 for claude"}
```
