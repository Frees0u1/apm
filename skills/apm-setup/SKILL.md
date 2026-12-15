---
name: apm-setup
description: Sets up or repairs the APM agent workflow on a machine and repository. It covers required tools, GitHub sign-in, the APM plugin in Paseo (whose engine runs the work), the config (.github/apm.example.yml shared, a local profile per maintainer, `apm-flow migrate` from a v1 .github/apm.yml), the verifier memory, labels, skills per provider, and the recommended bot identity, finishing when `apm-flow doctor` passes. Use the first time, when any apm skill or doctor says "run apm-setup", after upgrading apm-flow, or when asked to "set up APM" or "fix the APM setup".
license: MIT
compatibility: Requires a shell with git; installs or checks Node.js 22+, GitHub CLI 2.48+, the apm-flow CLI and Paseo with the APM plugin.
---

# Set up the APM workflow

Every step is idempotent: check first, change only what is missing, and never overwrite the maintainer's choices. Use `apm-flow` commands rather than hand-written shell. Ask the maintainer only for what cannot be inferred. Stop at anything that needs their hands (installing system software, signing in, creating a GitHub App) and tell them the exact command or click.

## 1. Run the setup script first

The mechanical part is a script; run it before anything else and let it lead:

1. If `apm-flow` is not found, install it: `npm install -g github:Frees0u1/apm` (Node.js 22+ and git needed; see step 2 if they are missing). A fork uses its own owner; pin a release with `#v<version>`.
2. In the repository's primary checkout, run `apm-flow setup` (add `--prune-labels` if the maintainer wants unused unlisted GitHub labels removed). In order, it:
   - checks the tools, the `gh` sign-in and push access;
   - runs `apm-flow init`, `apm-flow labels sync` and `apm-flow skills install` for the agent CLIs it finds;
   - runs doctor.
3. If it prints `STOP`, do what the lines under it say when you can (a command in this repository). When it needs the maintainer's hands, such as installing software or `gh auth login`, tell them the exact command and wait. Then run `apm-flow setup` again.
4. When it passes, it prints "What is left". If it says to restart agent sessions and this session started before the skills were installed, tell the maintainer to restart and to ask a new session for this skill. Otherwise do the items with the steps below: the APM plugin (step 2), the repository's settings and the local profile (step 4), the verifier memory, committing the new files (step 10), and the bot identity (step 9).

The steps below say what the script does and what it cannot: judgment and the maintainer's choices.

## 2. Tools

| Need | Check | If missing |
|---|---|---|
| Node.js 22+ | `node --version` | ask the maintainer to install it (nodejs.org or their package manager) |
| git | `git --version` | ask the maintainer to install it |
| GitHub CLI 2.48+ | `gh --version` | https://cli.github.com |
| apm-flow | `apm-flow version` | `npm install -g github:Frees0u1/apm` (a release: `#v<version>`); in a clone of the kit, `npm install -g .` |
| the agent CLI for each provider in use | `claude --version`, `codex --version`, … | the provider's install docs |
| Paseo with the APM plugin | `paseo plugin ls` lists `apm`; doctor's preflight checks the Paseo version and that the engine ticks | the maintainer runs `paseo plugin install git:Frees0u1/apm`, then selects the repository in the board's Settings |

The plugin's engine runs the delivery loop: it ticks every repository selected in the board and starts every worker as a Paseo agent. Installing the plugin and restarting Paseo are the maintainer's actions; never do them without their go-ahead. After upgrading apm-flow, always do step 6 again, because installed skills carry the version they were built for. Keep exactly one copy of the CLI on PATH (check with `which -a apm-flow`): agents may run with another PATH than your shell, for example with a tool's own Node first, and an old copy there misreads the config. `apm-flow doctor` warns about extra copies.

## 3. GitHub sign-in for the acting identity

- `identity: human` (default): `gh auth status` must show the account agents will act as. If not, the maintainer runs `gh auth login`. The account needs push access.
- `identity: app` (optional): see step 9.

## 4. Repository config

In the repository's primary checkout:

1. Run `apm-flow init`. It writes what is missing: the shared `.github/apm.example.yml` (with `maintainers` from the signed-in login), the verifier memory, issue forms and a PR template, and, when no profile is active, the maintainer's local profile `default` (outside the checkout, shared by its worktrees), made active. Profile templates (`agy-only`, `balanced`, `claude-only`, `codebuddy-only`, `frugal`, `muse-only`) are built into the kit and do not need to be copied into the repository. On a machine whose only agent CLI is Muse, offer `apm-flow profile new muse-only --from repo:muse-only` (then `apm-flow profile use muse-only`); on an Antigravity-only machine, offer `agy-only` in the same way.
   - **Shared** settings, the repository's facts (maintainers, labels, commands, branch prefix, …), go in `.github/apm.example.yml` and are committed.
   - **The maintainer's own** run policy (providers, models, cap, quota, notifications, report language, identity) lives in their local profile: `apm-flow profile ls` lists them, `apm-flow profile set <name> <key> <value>` edits one, `apm-flow profile new <name> --from repo:<template>` starts one from a committed template, `apm-flow profile use <name>` switches. A shared starting point goes into a template by PR (`apm-flow profile export <name>`).
   - **A repository set up before config v2** has a personal `.github/apm.yml`, which is no longer read. Run `apm-flow migrate` (a dry run) and show the maintainer what it would import; with their go-ahead, `apm-flow migrate --apply` writes it into the local profile `default` and makes it active. If the dry run says `blocked:`, the repository's facts live only in `.github/apm.yml`: move them into `.github/apm.example.yml` in a PR first.
2. Infer what you can, then confirm or ask:
   - **maintainers:** the logins whose comments count as decisions; `gh api repos/{owner}/{repo}/collaborators --jq '.[].login'` gives candidates.
   - **commands.test:** from `package.json` scripts, `Makefile`, CI workflows.
   - **commands.setup:** what a fresh worktree needs, e.g. `npm ci`.
   - **checks, CI workflow, lint presets:** run `apm-flow init --propose`. It detects the stack from `go.mod`, `pom.xml`, `build.gradle(.kts)`, `package.json`, `Cargo.toml` and `pyproject.toml` (files only, no toolchain runs) and prints proposed `checks`, a GitHub Actions workflow that runs the same commands, and recommended lint presets (errcheck for Go, ArchUnit for Java, and so on). Show all three to the maintainer. Only after they choose, run `apm-flow init --checks` (adds the checks to `.github/apm.example.yml` when it has none, keeping its comments) and/or `apm-flow init --ci` (writes `.github/workflows/apm-checks.yml` when missing; `--force` replaces it), and commit the result by PR. Presets are offered, never applied: init writes none.
   - **commands.deploy:** ask; empty is fine. The engine's merge never runs it: it is for a separate flow that follows merges.
   - **designSkills:** recommended design skills for `Design` work, one primary and up to two secondary. The kit recommends only `oil-ui`; put the repository's recommendation in `.github/apm.example.yml`, and each developer may choose their own in their local profile. Nothing requires them; offer to install the named ones for the maintainer's provider. **docSkills:** recommended writing skills by document language, a map of a BCP 47 tag to a skill name (for English the kit recommends `asd-ste100`). Every role writes repository documents, the kit's skill and agent files, contribution documents, and GitHub issue, PR and comment text with the skill for that text's language. Put the repository's recommendation in `.github/apm.example.yml`, and each developer may change or clear a language in their local profile (`docSkills: {en: ""}` turns English off). Nothing requires them; offer to install the named ones for the maintainer's provider.
   - **issueTypes:** `[]` if the repository has no native issue types. **Area labels:** `Area:*` entries for its main domains. Keep the defaults of `branchPrefix`, `approveCommand` and `board` unless the repository needs others.
3. Run `apm-flow config check` to validate every layer; `apm-flow config` shows the effective result and `apm-flow config explain <key>` where a value comes from.

### Verifier memory

The verifier reads `verifierMemory` (default `.github/apm/verifier-memory.md`) before every verdict; the rules are in the kit's `workflow/spec/memory.md`. `apm-flow init` writes an empty skeleton and adds it to `.gitignore`: the memory is local to the primary checkout (worktrees read that copy), so the lessons collected after each verdict need no PRs. A repository that already tracks the file keeps it tracked; to make it local, add it to `.gitignore` and `git rm --cached` it in a PR, keeping a copy, because pulling that PR deletes the file from the checkout. If its sections are still empty, fill them once by distilling the repository's own rules:

1. Read `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, any known-issues document, the test, build and deploy commands (scripts, CI workflows) and release rules.
2. Keep only what a reviewer can check on a diff. Write one line per rule with its source, under:
   - **Invariants:** what must always hold (single sources of truth, forbidden patterns, contracts);
   - **Always check:** checks CI runs beyond `commands.test` (typecheck, lint, build, asset or version bumps);
   - **Recurring pitfalls:** known mistakes and known issues that a change can reintroduce;
   - **Intentional (not bugs):** things that look wrong but are deliberate.
3. Do not copy whole documents or style preferences that tools already enforce. Stay well under the limit, then run `apm-flow memory check`.

If the file already has entries, leave them; `apm-flow memory collect` adds the verifier's lessons from here.

## 5. Labels

`apm-flow labels sync --dry-run` shows the plan. Old labels with the same meaning become `aliases` on the new label, so issues keep them through a rename. Apply with `apm-flow labels sync`. If `setup` or `labels check` reports unlisted GitHub labels (such as default `bug`, `enhancement`, `wontfix`), show the list to the maintainer and offer to delete unused ones with `apm-flow labels sync --prune` (never prune without their agreement). Then run `apm-flow labels check` and fix or report each issue it lists. When an existing open issue has no state, ask the maintainer which state it should have. Do not assume `PendingPick`.

## 6. Skills for each provider in use

`apm-flow skills install --provider <name>` (user scope by default, `--scope project` to commit them with the repository). It refuses to overwrite folders it did not install. Show the maintainer the conflicting paths before using `--force`. Run `apm-flow skills update` after every upgrade of the CLI. `apm-flow skills list --provider <name>` shows the installed versions.

Restart the agent session after installing, so the provider picks up the new skills.

## 7. Overseer guard (optional, Claude Code only)

If the maintainer runs overseer sessions in Claude Code, offer `apm-flow hooks install --provider claude` (user scope by default). It adds a PreToolUse hook that, only in sessions started with `APM_ROLE=overseer`, blocks edits, diffs and reading agent transcripts. Other providers have no such hook; skip this step for them. `apm-flow hooks status --provider claude` shows whether it is installed.

## 8. Worker permissions and scheduled jobs (optional)

- The engine's permission broker answers a worker's permission requests by its role's policy and leaves the rest for the maintainer in Paseo. For each provider the maintainer uses, `apm-flow permissions init <provider>` prints a local permission profile shared by the checkout and its worktrees; review the example with the maintainer and add only rules for the repository's real commands. `apm-flow permissions policy <role>` shows what a role may do. Run `apm-flow doctor` afterwards.
- Only if the maintainer wants them: set `schedule.jobs` in their local profile (`report`: a notification when what needs them changes or the engine stalls; `audit`: label and checklist upkeep) and `schedule.intervalMinutes`, then run `apm-flow schedule install`. It writes launchd agents on macOS and systemd user timers on Linux, with PATH set explicitly; elsewhere it prints a crontab line. For desktop notifications, set `notify`.

## 9. Bot identity (strongly recommended, `identity: app`)

Agents work without it, as the maintainer's own login, but then nobody can tell their issues, PRs and comments from the maintainer's, and a maintainer cannot approve a PR they "wrote". Recommend it every time doctor warns `identity.bot`, and guide the maintainer through it unless they decline. Never assume a particular App: each maintainer creates or reuses their own.

1. Run `apm-flow identity guide`. It lists the steps with what is already done, ends with a **Next** line (the one command or link to do now), and has a link that opens GitHub's "new App" form with every field filled in (name, no webhook, private, the permissions this repository needs), and the permissions as the form labels them, to check or to set by hand on an App the maintainer reuses. For an organization's App, add `--org <org>`; for another name, `--name <name>`.
2. Offer the maintainer two ways:
   - **By hand**: walk them through the guide one step at a time, rerunning it after each.
   - **By a browser agent**: if they have an agent that can use their signed-in browser (Claude in Chrome, a computer-use agent), give them `apm-flow identity prompt` to paste. It creates and installs the App and reports only the App's slug, Client ID and the downloaded key's path, never the key itself. If you can use the browser yourself and the maintainer agrees, follow that prompt yourself.
   Creating the App, generating its key and installing it are the maintainer's actions on GitHub; never do them without their go-ahead.
   Go step by step: after each one, run `apm-flow identity guide` again and do its Next line.
3. `apm-flow identity keys --slug <slug> --client-id <Client ID>` saves the App's key for this repository (mode 600; a rejected key or another App's key replaces nothing) and sets `identity: app` and `appSlug` in the maintainer's active local profile. Private Apps created by `identity guide` cannot be looked up via `GET /apps/<slug>` (GitHub returns 404), so copy the public **Client ID** from the App's settings page; the newest `<slug>.*.private-key.pem` in Downloads is found automatically (pass `--pem` when it is elsewhere). Public Apps and already-saved keys can omit `--client-id`. Then the downloaded .pem can be deleted.
4. `apm-flow identity session --shell` puts the agent-aware `gh`/`git` wrapper first on PATH in your shell profile, in `~/.paseo/bin/paseo-launch.sh` when present, and as `env.PATH` for every available Paseo provider in `~/.paseo/config.json`, so **any** provider (`claude`, `agy`, `codex`, Paseo) uses the bot identity automatically on `identity: app` repositories while staying transparent in your own human shell and on non-app repositories. For Claude Code repo-local sessions you may also run `apm-flow identity session --provider claude` (`.claude/settings.local.json`, git-ignored). You can also launch any CLI ad hoc via `apm-flow identity run -- <command...>`. The engine publishes every report with the App's token. git must use gh's credentials: `gh auth setup-git`. Restart agent sessions (and the Paseo daemon) afterwards. In a human terminal, `identity.wrappers` passing with "human shell uses … (expected)" is correct.
5. Run `apm-flow doctor`: it checks the keys, the App, that it is installed on this repository, and its permissions, with a fix for each. When the App was given new permissions later, the owner accepts them on the installation's page.

Only `<appSlug>[bot]` is trusted besides the maintainers, who then approve with the Approve button. This gives attribution, not isolation: agents could still reach the maintainer's own gh login.

## 10. Finish

Run `apm-flow doctor` until every required check passes; warnings may stay if the maintainer accepts them. Report the final doctor output and anything left for the maintainer. If you changed `.github/apm.example.yml`, `.gitignore`, the issue forms or the PR template, commit them on a branch and open a PR. The maintainer's local profile, a leftover `.github/apm.yml` and the verifier memory stay local. Do not push to the default branch.

End with exactly one `apm-report` block, nothing after it (kit spec `workflow/spec/report.md`): status `ready` (next `none`) when doctor passes, `needs-user` (next `maintainer`, the step that needs their hands in `needs`), or `failed` (next `maintainer`). `apm-flow report template --role setup --status <status>` prints a valid block to fill in.

```apm-report
{"v":1,"role":"setup","issue":null,"pr":null,"status":"ready","next":"none","needs":null,"summary":"doctor green; skills 0.2.0 for claude"}
```
