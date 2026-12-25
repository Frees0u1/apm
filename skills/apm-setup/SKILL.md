---
name: apm-setup
description: Sets up or repairs the APM agent workflow on a machine and repository. The skill covers required tools. The skill covers GitHub sign-in. The skill covers the APM plugin in Paseo. The engine in Paseo runs the work. The skill covers the config. The config uses .github/apm.example.yml as the shared file. The config uses one local profile for each maintainer. The skill covers `apm-flow migrate` from a v1 .github/apm.yml. The skill covers the verifier memory, labels, and skills for each provider. The skill covers the recommended bot identity. The work ends when `apm-flow doctor` passes. Use this skill for the first setup. Use this skill when an apm skill or doctor says "run apm-setup". Use this skill after an upgrade of apm-flow. Use this skill when a person asks to "set up APM" or "fix the APM setup".
license: MIT
compatibility: Requires a shell with git; installs or checks Node.js 22+, GitHub CLI 2.48+, the apm-flow CLI and Paseo with the APM plugin.
---

# Set up the APM workflow

**Language.** Output language: write GitHub text and repository text in `submit.language`. This covers titles and bodies of issues and PRs, comments, plans, review findings, verifier reports, the report details above the block, `summary`, `findings`, `apm-plan`, commit messages, code comments and defect filings. Write each decision-card field in `report.language`. The fields are `needs`, `options[].label`, `options[].does`, `options[].pros`, `options[].cons`, `recommendWhy` and the `--why` text of `apm-flow decide recommend`. Write the board UI, supervisor reports, notifications and replies to the user in `report.language`. Pick the writing skill from `docSkills` by the language of the text. The table is the Output language section of workflow/spec/report.md. Every step is idempotent. Check first. Change only items that do not exist. Do not overwrite the choices of the maintainer. Use `apm-flow` commands. Do not use hand-written shell commands. Ask the maintainer only for items that you cannot infer. Stop at an item that needs action by the maintainer. Examples are install of system software, sign-in, and creation of a GitHub App. Tell the maintainer the exact command or click.

## 1. Run the setup script first

The script does the mechanical part. Run the script before all other steps. Let the script lead the work.

1. Install `apm-flow` if the shell does not find the command. Run `npm install -g github:Frees0u1/apm`. Node.js 22+ and git are necessary. Read step 2 if Node.js or git does not exist. A fork uses the owner of the fork. Pin a release with `#v<version>`.
2. Run `apm-flow setup` in the primary checkout of the repository. Add `--prune-labels` if the maintainer wants removal of unused unlisted GitHub labels. The script does these steps in this order:
   - The script checks the tools. The script checks the `gh` sign-in. The script checks push access.
   - The script runs `apm-flow init`. The script runs `apm-flow labels sync`. The script runs `apm-flow skills install` for each agent CLI that the script finds.
   - The script runs doctor.
3. Do the lines under STOP if the script prints `STOP`. Do a line only if you can do the line in this repository. Tell the maintainer the exact command if the line needs action by the maintainer. Examples are install of software and `gh auth login`. Wait for the maintainer. Then run `apm-flow setup` again.
4. The script prints "What is left" when the script passes. This session may start before install of the skills. In that case, the script may say to restart agent sessions. Tell the maintainer to restart the sessions. Tell the maintainer to ask a new session for this skill. In other cases, do the items with the steps below. Do the APM plugin in step 2. Do the settings of the repository and the local profile in step 4. Do the verifier memory. Do commit of the new files in step 10. Do the bot identity in step 9.

The steps below state the work of the script. The steps below state the work that the script cannot do. That work needs judgment. That work needs choices of the maintainer.

## 2. Tools

| Need | Check | If missing |
|---|---|---|
| Node.js 22+ | `node --version` | ask the maintainer to install it (nodejs.org or their package manager) |
| git | `git --version` | ask the maintainer to install it |
| GitHub CLI 2.48+ | `gh --version` | https://cli.github.com |
| apm-flow | `apm-flow version` | `npm install -g github:Frees0u1/apm` (a release: `#v<version>`). In a clone of the kit, run `npm install -g .` |
| the agent CLI for each provider in use | `claude --version`, `codex --version`, … | the provider's install docs |
| Paseo with the APM plugin | `paseo plugin ls` lists `apm`. Doctor preflight checks the Paseo version. Doctor preflight checks that the engine ticks | the maintainer runs `paseo plugin install git:Frees0u1/apm`, then selects the repository in the board's Settings |

The engine of the plugin runs the delivery loop. The engine ticks each repository that the board selects. The engine starts each worker as a Paseo agent. The maintainer installs the plugin. The maintainer restarts Paseo. Do not do those actions without approval from the maintainer. Always do step 6 again after an upgrade of apm-flow. Installed skills carry the version for which a person made the skills. Keep exactly one copy of the CLI on PATH. Check the copies with `which -a apm-flow`. Agents may run with a PATH that differs from the PATH of your shell. For example, an agent may run with the Node of a tool first. An old copy in that place reads the config in an incorrect way. `apm-flow doctor` warns about extra copies.

## 3. GitHub sign-in for the acting identity

- `identity: human` (default): `gh auth status` must show the account that agents use. The maintainer runs `gh auth login` if the status does not show that account. The account needs push access.
- `identity: app` (optional): see step 9.

## 4. Repository config

In the repository's primary checkout:

1. Run `apm-flow init`. The command writes items that do not exist. The command writes the shared `.github/apm.example.yml`. The command writes `maintainers` from the login with the current sign-in. The command writes the verifier memory. The command writes issue forms. The command writes a PR template. No profile may be active. In that case, the command writes the local profile `default` of the maintainer. The profile is outside the checkout. The worktrees of the checkout share the profile. The command makes the profile active. The kit includes profile templates. The templates are `agy-only`, `claude-only`, `codebuddy-only`, `codex-only`, `frugal`, `muse-only`, `opencode-only`, and `top3`. A person does not need to copy a template into the repository. A machine may have Muse as the only agent CLI. On that machine, offer `apm-flow profile new muse-only --from repo:muse-only`. Then offer `apm-flow profile use muse-only`. A machine may have Antigravity as the only agent CLI. On that machine, offer `agy-only` in the same way.
   - **Shared** settings are facts of the repository. Examples are maintainers, labels, commands, and branch prefix. Put shared settings in `.github/apm.example.yml`. Commit shared settings.
   - **The maintainer's own** run policy is in the local profile of the maintainer. Examples are providers, models, cap, quota, notifications, report language, and identity. `apm-flow profile ls` lists the profiles. `apm-flow profile set <name> <key> <value>` edits one profile. `apm-flow profile new <name> --from repo:<template>` starts one profile from a committed template. `apm-flow profile use <name>` switches the profile. A shared starting point goes into a template by PR. Use `apm-flow profile export <name>` for that export.
   - **A repository set up before config v2** has a personal `.github/apm.yml`. The engine no longer reads that file. Run `apm-flow migrate`. The command does a dry run. Show the maintainer the items that the command would import. Run `apm-flow migrate --apply` only with approval from the maintainer. The command writes the items into the local profile `default`. The command makes that profile active. The dry run may say `blocked:`. In that case, the facts of the repository live only in `.github/apm.yml`. Move those facts into `.github/apm.example.yml` in a PR first.
2. Infer the values that you can infer. Then ask the maintainer to give or accept each other value:
   - **maintainers:** the logins whose comments count as decisions. `gh api repos/{owner}/{repo}/collaborators --jq '.[].login'` gives candidates.
   - **commands.test:** from `package.json` scripts, `Makefile`, CI workflows. The kit has no default, and `apm-flow init` writes no test command. Ask the maintainer for the command. `apm-flow init` can print the test command of the found stack. That command is a hint only. The maintainer can leave `commands.test` empty. In that case, tell the maintainer two facts. The implementer skips the full test before each handover, with a warning line in the PR body. `apm-flow doctor` warns until the repository sets the command.
   - **commands.setup:** what a fresh worktree needs, e.g. `npm ci`.
   - **checks, CI workflow, lint presets:** run `apm-flow init --propose`. The command detects the stack from files only. The files are `go.mod`, `pom.xml`, `build.gradle(.kts)`, `package.json`, `Cargo.toml`, and `pyproject.toml`. The command looks in the root and in folders one or two levels down. The command runs no toolchain. The command prints proposed `checks`. A folder stack gets checks with `paths`: they apply only to a change in that folder. The command prints a GitHub Actions workflow. The workflow runs the same commands. The command prints recommended lint presets. Examples are errcheck for Go and ArchUnit for Java. Show all three outputs to the maintainer. Run a write command only after the maintainer makes a choice. Run `apm-flow init --checks` to add the checks. The command adds checks to `.github/apm.example.yml` only if that file has no checks. The command keeps the comments in that file. Run `apm-flow init --ci` to write the workflow. The command writes `.github/workflows/apm-checks.yml` only if that file does not exist. `--force` replaces that file. Commit the result by PR. The command offers presets. The command never applies presets. Init writes no preset.
   - **commands.deploy:** ask the maintainer. An empty value is acceptable. The merge of the engine never runs this command. The command is for a separate flow. That flow follows merges.
   - **designSkills:** recommended design skills for `Design` work, one primary and up to two secondary. The kit recommends only `oil-ui`. Put the recommendation of the repository in `.github/apm.example.yml`. Each developer may choose a personal skill in the local profile of that developer. **docSkills:** recommended writing skills by document language, a map of a BCP 47 tag to a skill name (for English the kit recommends `asd-ste100`). Every role writes repository documents, the skill and agent files of the kit, contribution documents, and GitHub issue, PR, and comment text with the skill for that text's language. Put the recommendation of the repository in `.github/apm.example.yml`. Each developer may change or clear a language in their local profile (`docSkills: {en: ""}` turns English off). **selfReview:** opt-in self-review before handover (`selfReview.enabled: true | false`; kit default `false`, recommended `true`). When enabled, the implementer runs `ponytail-review` before handover and the verifier checks both the **Self-review** entry and the `ponytail-review` skill trace. When the maintainer accepts any of these recommended skills (`designSkills`, `docSkills`, `selfReview.enabled: true`), install those skills for every participating provider so `apm-flow doctor` passes afterward. `apm-flow doctor` fails with an error if any configured skill is missing on any participating provider.
   - **issueTypes:** `[]` if the repository has no native issue types. **Area labels:** `Area:*` entries for its main domains. Keep the defaults of `branchPrefix`, `approveCommand` and `board` unless the repository needs others.
3. Run `apm-flow config check` to check every layer. `apm-flow config` shows the effective result. `apm-flow config explain <key>` shows the source of a value.

### Verifier memory

The verifier reads `verifierMemory` before each verdict. The default value is `.github/apm/verifier-memory.md`. The rules are in the kit file `workflow/spec/memory.md`. `apm-flow init` writes an empty skeleton. The command adds the skeleton to `.gitignore`. The memory is local to the primary checkout. Worktrees read that copy. The lessons from each verdict need no PRs. A repository may already track the file. That repository keeps the file as a tracked file. To make the file local, add the file to `.gitignore`. Run `git rm --cached` on the file in a PR. Keep a copy. A pull of that PR removes the file from the checkout. The sections of the file may still be empty. In that case, fill the sections one time. Use the rules of the repository as the source:

1. Read `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, any known-issues document, the test, build and deploy commands (scripts, CI workflows) and release rules.
2. Keep only what a reviewer can check on a diff. Write one line per rule with its source, under:
   - **Invariants:** what must always hold (single sources of truth, forbidden patterns, contracts).
   - **Always check:** checks CI runs beyond `commands.test` (typecheck, lint, build, asset or version bumps).
   - **Recurring pitfalls:** known mistakes and known issues that a change can reintroduce.
   - **Intentional (not bugs):** things that look wrong but are deliberate.
3. Do not copy whole documents. Do not copy style preferences that tools already enforce. Stay well under the limit. Then run `apm-flow memory check`.

Leave the entries if the file already has entries. `apm-flow memory collect` adds the lessons of the verifier from this point.

## 5. Labels

`apm-flow labels sync --dry-run` shows the plan. Old labels with the same meaning become `aliases` on the new label. Issues keep the old labels through a rename in this way. Apply with `apm-flow labels sync`. `setup` or `labels check` may report unlisted GitHub labels. Examples are the default labels `bug`, `enhancement`, and `wontfix`. Show the list to the maintainer. Offer removal of unused labels with `apm-flow labels sync --prune`. Never prune without agreement from the maintainer. Then run `apm-flow labels check`. Repair or report each issue that the command lists. An existing open issue may have no state. Ask the maintainer for the state of that issue. Do not assume `Ready`.

## 6. Skills for each provider in use

Run `apm-flow skills install --provider <name>`. The default scope is user scope. Use `--scope project` to commit the skills with the repository. The command refuses overwrite of folders that the command did not install. Show the maintainer the paths with a conflict before use of `--force`. Run `apm-flow skills update` after each upgrade of the CLI. `apm-flow skills list --provider <name>` shows the installed versions.

Restart the agent session after install. The provider loads the new skills in this way.

## 7. Supervisor guard (optional, Claude Code only)

The maintainer may run supervisor sessions in Claude Code. In that case, offer `apm-flow hooks install --provider claude`. The default scope is user scope. The command adds a PreToolUse hook. The hook acts only in sessions with a start value of `APM_ROLE=supervisor`. The hook blocks edits. The hook blocks diffs. The hook blocks reads of agent transcripts. Other providers have no such hook. Skip this step for those providers. `apm-flow hooks status --provider claude` shows the install state.

## 8. Worker permissions and scheduled jobs (optional)

- The permission broker of the engine answers permission requests from a worker. The broker uses the policy of the role of that worker. The broker leaves other requests for the maintainer in Paseo. Use a provider from the providers of the maintainer. For each such provider, `apm-flow permissions init <provider>` prints a local permission profile. The checkout and the worktrees of the checkout share that profile. Review the example with the maintainer. Add only rules for real commands of the repository. `apm-flow permissions policy <role>` shows the actions that a role may do. Run `apm-flow doctor` after this step.
- Set these jobs only if the maintainer wants the jobs. Set `schedule.jobs` in the local profile of the maintainer. A `report` job sends a notification. The notification states a change in items that need the maintainer. The notification states a stall of the engine. An `audit` job does label upkeep. An audit job does checklist upkeep. Set `schedule.intervalMinutes`. Then run `apm-flow schedule install`. The command writes launchd agents on macOS. The command writes systemd user timers on Linux. The command sets PATH in an explicit way. On other systems, the command prints a crontab line. For desktop notifications, set `notify`.

## 9. Bot identity (strongly recommended, `identity: app`)

Agents can work without this identity. Agents work as the login of the maintainer without this identity. No person can separate agent items from maintainer items in that case. Agent items are issues, PRs, and comments. Maintainer items are issues, PRs, and comments. A maintainer cannot approve a PR that the maintainer "wrote" in that case. Recommend this identity each time doctor warns `identity.bot`. Guide the maintainer through this identity. Guide the maintainer unless the maintainer declines this identity. Do not assume a particular App. Each maintainer creates an App. Each maintainer may reuse an App of that maintainer.

1. Run `apm-flow identity guide`. The command lists the steps. The command shows the completed part of each step. The command ends with a **Next** line. That line gives the one command or link for the current step. The command has a link to the "new App" form on GitHub. The form has a value in each field. The values include a name, no webhook, and private visibility. The values include the permissions that this repository needs. The command gives the permissions with the labels of the form. A person can check an App with those labels. A person can set an App by hand with those labels. A person may reuse an App in this way. For an App of an organization, add `--org <org>`. For another name, add `--name <name>`.
2. Offer the maintainer two ways:
   - **By hand:** Guide the maintainer through the guide. Do one step at a time. Run the guide again after each step.
   - **By a browser agent**: the maintainer may have an agent that can use the browser with a current sign-in. Examples are Claude in Chrome and a computer-use agent. In that case, give the maintainer `apm-flow identity prompt` for paste into that agent. The prompt creates the App. The prompt installs the App. The prompt reports only three items. The items are the slug of the App, the Client ID, and the path of the downloaded key. The prompt never reports the key. You may have use of the browser. The maintainer may agree to that use. In that case, follow that prompt in person.
   Creating the App is an action of the maintainer on GitHub. Generation of the key of the App is an action of the maintainer on GitHub. Install of the App is an action of the maintainer on GitHub. Do not do those actions without approval from the maintainer.
   Go step by step. Run `apm-flow identity guide` again after each step. Do the Next line of the guide.
3. `apm-flow identity keys --slug <slug> --client-id <Client ID>` saves the key of the App for this repository. The file mode is 600. A rejected key replaces no file. A key of another App replaces no file. The command sets `identity: app` in the active local profile of the maintainer. The command sets `appSlug` in that profile. A person cannot look up a private App from `identity guide` with `GET /apps/<slug>`. GitHub returns 404 for that request. Copy the public **Client ID** from the settings page of the App. The system finds the newest `<slug>.*.private-key.pem` in Downloads in an automatic way. Pass `--pem` if the file is in another place. Public Apps and keys with a prior save can omit `--client-id`. Then a person may remove the downloaded .pem file.
4. `apm-flow identity session --shell` puts the agent-aware `gh`/`git` wrapper first on PATH in your shell profile. The wrapper is in `~/.paseo/bin/paseo-launch.sh` when that file is present. The wrapper is `env.PATH` for each available Paseo provider in `~/.paseo/config.json`. In this way, **any** provider uses the bot identity in an automatic way. The providers are `claude`, `agy`, `codex`, and Paseo. This rule is for repositories with `identity: app`. The wrapper stays transparent in your own human shell. The wrapper stays transparent on repositories without an App. For repo-local sessions in Claude Code, you may also run `apm-flow identity session --provider claude`. That command uses `.claude/settings.local.json`. Git ignores that file. You can also run any CLI on demand with `apm-flow identity run -- <command...>`. The engine publishes each report with the token of the App. Git must use the credentials of gh. Run `gh auth setup-git` for that setup. Restart agent sessions after this step. Restart the Paseo daemon after this step. In a human terminal, `identity.wrappers` may pass with "human shell uses … (expected)". That result is the expected result.
5. Run `apm-flow doctor`. Doctor checks the keys. Doctor checks the App. Doctor checks install of the App on this repository. Doctor checks the permissions of the App. Doctor gives a repair for each item. A person may give new permissions to the App at a later time. In that case, the owner accepts the permissions on the page of the installation.

Only `<appSlug>[bot]` has trust besides the maintainers. The maintainers then approve with the Approve button. This identity gives attribution. This identity does not give isolation. Agents could still reach the gh login of the maintainer.

## 10. Finish

Run `apm-flow doctor` until each required check passes. Warnings may stay if the maintainer accepts the warnings. Report the final output of doctor. Report each item that remains for the maintainer. You may change a file in this step. The files are `.github/apm.example.yml`, `.gitignore`, the issue forms, or the PR template. In that case, commit the files on a branch. Open a PR. The local profile of the maintainer stays local. A leftover `.github/apm.yml` stays local. The verifier memory stays local. Do not push to the default branch.

End with exactly one `apm-report` block. Put no text after that block. The kit spec is `workflow/spec/report.md`. Use status `ready` with next `none` when doctor passes. Use `needs-user` with next `maintainer` in another case. Put the step that needs action by the maintainer in `needs`. Use `failed` with next `maintainer` in another case. `apm-flow report template --role setup --status <status>` prints a valid block. Fill in that block.

```apm-report
{"v":1,"role":"setup","issue":null,"pr":null,"status":"ready","next":"none","needs":null,"summary":"doctor green; skills 0.2.0 for claude"}
```
