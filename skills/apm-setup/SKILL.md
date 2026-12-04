---
name: apm-setup
description: Sets up or repairs the APM agent workflow on a machine and repository. It covers required tools, GitHub sign-in, .github/apm.yml, labels, skills per provider, and the optional scheduler and bot identity, finishing when `apm-flow doctor` passes. Use the first time, when any apm skill or the dispatcher says "run apm-setup", after upgrading apm-flow, or when asked to "set up APM" or "fix the APM setup".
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

After upgrading apm-flow, always do step 6 again, because installed skills carry the version they were built for.

## 3. GitHub sign-in for the acting identity

- `identity: human` (default): `gh auth status` must show the account agents will act as. If not, the maintainer runs `gh auth login`. The account needs push access.
- `identity: app` (optional): see step 8.

## 4. Repository config

In the repository's primary checkout:

1. If `.github/apm.yml` is missing, run `apm-flow init`. It fills `maintainers` from the signed-in login, and adds issue forms and a PR template where none exist.
2. Infer what you can, then confirm or ask:
   - **maintainers:** the logins whose comments count as decisions; `gh api repos/{owner}/{repo}/collaborators --jq '.[].login'` gives candidates.
   - **commands.test:** from `package.json` scripts, `Makefile`, CI workflows.
   - **commands.setup:** what a fresh worktree needs, e.g. `npm ci`.
   - **commands.deploy:** ask; empty is fine.
   - **branchPrefix:** keep the default unless existing agent branches use another prefix.
   - **dispatch.provider and models:** which agent CLI runs headless work.
   - **issueTypes:** `[]` if the repository has no native issue types.
   - **area labels:** `Area:*` entries for the repository's main domains.
3. Run `apm-flow doctor --offline` to validate the file.

## 5. Labels

`apm-flow labels sync --dry-run` shows the plan. Old labels with the same meaning become `aliases` on the new label, so issues keep them through a rename. Apply with `apm-flow labels sync`. Use `--prune` only if the maintainer agrees to delete unused labels that are not in the list. Then run `apm-flow labels check` and fix or report each issue it lists. When an existing open issue has no state, ask the maintainer which state it should have. Do not assume `PendingPick`.

## 6. Skills for each provider in use

`apm-flow skills install --provider <name>` (user scope by default, `--scope project` to commit them with the repository). It refuses to overwrite folders it did not install. Show the maintainer the conflicting paths before using `--force`. Run `apm-flow skills update` after every upgrade of the CLI. `apm-flow skills list --provider <name>` shows the installed versions.

Restart the agent session after installing, so the provider picks up the new skills.

## 7. Scheduled jobs (optional)

Only if the maintainer wants unattended runs:

- set `schedule.jobs` in `.github/apm.yml` (`dispatch`, `report`, `audit`) and `schedule.intervalMinutes`;
- run `apm-flow schedule install`. It writes launchd agents on macOS and systemd user timers on Linux, with PATH set explicitly. Elsewhere it prints a crontab line for the maintainer;
- for desktop notifications, set `notify` (see the comments in the config file).

Never schedule `dispatch` for a repository where an interactive overseer also runs.

## 8. Bot identity (optional, `identity: app`)

1. The maintainer creates a GitHub App (repository permissions: contents, issues and pull requests read and write; metadata read), installs it on the repository, and saves the client id and a private key to the directory that `apm-flow doctor` names (`client-id`, `app.pem`, mode 600).
2. Agent sessions need `apm-flow identity path` first on PATH. Set it in the provider's session environment, not in the maintainer's own shell. git's credential helper must be `gh auth git-credential` (`gh auth setup-git`).
3. Set `identity: app` in `.github/apm.yml`. Maintainers then approve with the Approve button.

This gives attribution, not isolation: agents could still reach the maintainer's own gh login.

## 9. Finish

Run `apm-flow doctor` until every required check passes; warnings may stay if the maintainer accepts them. Report the final doctor output and anything left for the maintainer. If you changed `.github/apm.yml`, the issue forms or the PR template, commit them on a branch and open a PR. Do not push to the default branch.
