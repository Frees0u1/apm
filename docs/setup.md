# Setup in detail

The quick-start commands are in [README.md](../README.md#quick-start). This guide explains what `apm-flow setup` does, what remains after it finishes, and how to keep your installation healthy. For settings, see [configuration.md](configuration.md) and [workflow/spec/config.md](../workflow/spec/config.md).

## Prerequisites and installation

You need [Node.js](https://nodejs.org) 22.6+, [git](https://git-scm.com/downloads) and [Paseo](https://paseo.sh). The engine and the board run as a Paseo plugin, so APM cannot run its delivery loop without Paseo today; a standalone version is planned. `apm-flow setup` checks for everything else: [GitHub CLI](https://cli.github.com) 2.48+ signed in with `gh auth login`, and at least one agent CLI ([Claude Code](https://claude.com/claude-code), [CodeBuddy Code](https://codebuddy.ai), [Codex](https://github.com/openai/codex), Antigravity CLI (`agy`), [OpenCode](https://opencode.ai), or [Muse](https://dev.meta.ai)).

Run these three commands:

```sh
npm install -g github:Frees0u1/apm           # latest code; pin a release with #v<version> (see Releases); a fork uses its own owner
cd your-repo                                 # your local clone of the GitHub repository
apm-flow setup
```

Use the latest formal release (see [Releases](https://github.com/Frees0u1/apm/releases) and the [Changelog](../CHANGELOG.md)). Each new release deprecates the earlier releases, and they get no fixes. To pin a release, add `#v<version>` to the npm source. Give the same `--ref v<version>` to `paseo plugin install` or `paseo plugin update apm`.

If `npm install -g` fails with `EACCES`, your Node.js installation is system-wide. Install Node.js with a version manager such as [nvm](https://github.com/nvm-sh/nvm) or [fnm](https://github.com/Schniz/fnm), or run `npm config set prefix ~/.npm-global` and add `~/.npm-global/bin` to your `PATH`.

The global npm package is named `apm`. If you installed the older `paseo-apm` package, remove it first:

1. Run `npm uninstall -g paseo-apm`.
2. Install `apm` with `npm install -g github:Frees0u1/apm`.
3. If you configured GitHub App wrappers, run `apm-flow identity session --shell` again.
4. For repository-local Claude Code wrappers, also run `apm-flow identity session --provider claude`.
5. Restart your agent sessions so they load the new wrapper path.

## What `apm-flow setup` does

`apm-flow setup` runs these steps in order:

1. **Tool checks:** Verifies required tools, `gh` sign-in, and repository push access.
2. **Config, labels, skills, and dependencies:**
   - Writes the config (`apm-flow init`).
   - Syncs GitHub labels (`apm-flow labels sync`, or `--prune` when you pass `--prune-labels`).
   - Installs skills for detected agent CLIs (pass `--provider` to choose one).
   - On an npm repository whose local `node_modules` is missing or older than its lockfile, runs `commands.setup` (for example `npm ci`) so checks run locally as well as in CI. A repository without `commands.setup` gets a "What is left" item instead. `apm-flow doctor` reports the same staleness as `deps`.
3. **Paseo project:** Creates the Paseo project (`<repo>/agents`) where planner, reviewer, and verifier checkouts live, so Paseo does not register one project per run. If no Paseo daemon is running, setup notes this and the engine creates it on first run (or run `apm-flow engine project` manually).
4. **Doctor preflight:** Runs `apm-flow doctor`, which checks:
   - Identity, Paseo version against the plugin requirement, hook command paths, and a fresh engine.
   - Role policies compiled against sample Paseo and local worktree paths; a deny rule covering either path fails the check ([permissions.md](../workflow/spec/permissions.md)).
   - Configured `checks` commands: warns when a program is missing locally (`checks.resolve`) or absent from `.github/workflows` `run:` steps (`checks.ci`).
   - Review paths: warns when a `review.criticalPaths` glob, or a path glob of the repository's own `review.domains`, matches no tracked file (`review.paths`).
   - Agent CLIs: probes each CLI with its XDG data and cache directories pointed at a scratch folder so CLIs that write startup logs probe cleanly inside a sandboxed agent session. Missing or failing CLIs still fail.

If setup needs manual action, it stops with `STOP` and prints the exact step. Complete that step and run `apm-flow setup` again; completed steps are preserved.

Run `apm-flow setup --dry-run` to preview file changes without writing them. Doctor checks and "What is left" run only on a real run.

## After setup finishes

When `apm-flow setup` passes, it prints only the **What is left** items that apply, in order:

1. Restart your agent sessions so they load the new skills.
2. In a new session, say "Run the apm-setup skill" to confirm repository settings and populate verifier memory from `AGENTS.md`.
3. Commit the new `.github` files on a branch and open a PR (the `apm-setup` skill does this). Your personal settings stay in your local profile outside the checkout.
4. Optional: remove unused unlisted GitHub labels with `apm-flow labels sync --prune` or `apm-flow setup --prune-labels`.
5. Set up a [bot identity](bot-identity.md) for your agents.
6. Optional: read [best-practices.md](best-practices.md) to adapt your code layout, docs and settings for parallel agents.

You can also delegate setup to your agent. Paste this prompt into Claude Code, Codex, or Antigravity CLI in your repository:

> Set up the APM workflow kit in this repository: run `npm install -g github:Frees0u1/apm`, then `apm-flow setup`. If it prints STOP, do what it says when it is a command you can run here, or tell me exactly what I must do; then run it again. When it passes, tell me to restart this session. In the new session I will ask you to run the apm-setup skill, which does the rest.

The **apm-setup** skill runs these steps idempotently, starting with `apm-flow setup`, and finishes when `apm-flow doctor` passes.

## Manual setup and stack checks

To run the setup steps by hand:

```sh
apm-flow init
apm-flow labels sync
apm-flow skills install --provider claude   # also supports codebuddy, codex, agy, opencode, muse
apm-flow doctor
```

**Proposing checks for your stack.** `apm-flow init --propose` inspects marker files for Go, Maven, Gradle, npm, Rust, and Python without running any toolchain. It looks in the root and in folders one or two levels down, such as `demos/web/`. It prints proposed `checks`, a matching CI workflow, and recommended lint presets. When the repository has a web UI (a `client/`, `frontend/`, `web/` or `ui/` folder, HTML templates, or a front-end dependency in `package.json`), it also prints a proposed `screenshots` `verification` entry, also when no stack marker exists. The entry holds placeholders: the repository must add the capture script or command that it names. `init --checks` and `--ci` never write it: add it to the repository config (`.github/apm/config.yml`) by PR. `apm-flow doctor` warns (`verification.ui`) while a web UI has no matching entry. When the repository uses screenshots (a `verification` entry, a primary design skill or a web UI) and `oxipng` is not on PATH, doctor also warns (`tools.oxipng`) and names the install command. `oxipng` stays optional: without it, `apm-flow pr-assets push` pushes the original PNG files. A folder stack that the root does not have gets path-scoped checks (`{command, paths}`): the implementer runs them only when a change touches that folder.

The command also prints proposed values for `coreContracts.paths`, `coreContracts.tests`, `docPaths`, `selfReview` (`enabled: true` and the skill `ponytail-review`) and `assetBranch` (`pr-assets`). It derives them from the files of the repository. It finds contract files (`*.proto`, `*.graphql`, `openapi.*`), test layouts and document folders. When it finds no contract file, it prints an empty `coreContracts.paths` list and a note: the core-contract gate protects nothing until you list paths. A key that the repository file already sets prints as "already set". The `--json` output carries the same values in `repoKeys`. The command prints only. Add the values you choose to `.github/apm/config.yml` by PR. `apm-flow doctor` then warns when a `coreContracts.paths`, `coreContracts.tests` or `docPaths` glob matches no tracked file (`core-contracts.globs`). It warns when a `verification[].capture.command` names a missing script (`verification.captureCommand`). It warns when `assetBranch` is not a valid branch name (`assetBranch`).

Nothing is written until you choose:

- `apm-flow init --checks` adds checks to the repository config file that the checkout has when it has none. This file is `.github/apm/config.yml`.
- `apm-flow init --ci` writes `.github/workflows/apm-checks.yml` when it is missing (`--force` replaces it). The workflow runs on pushes to the default branch of the repository. When `origin/HEAD` is not set, the file names `main` and a comment tells you to set your default branch.
- Lint presets (such as `errcheck` for Go or `ArchUnit` for Java) are printed only.
- A plain `apm-flow init` writes the repository config and the machine files that do not exist yet: `.github/apm/config.yml`, `settings.yml` and the machine profile `default`. It selects that profile when the repository has no selection. It keeps every file that exists. If only `.github/apm.example.yml` exists, run `apm-flow migrate` first. For the stack, it only reports what it detected. Commit the generated repository files by PR. The machine files are outside the checkout: do not commit them.

Review each rule. To add one, run `apm-flow permissions entry add --scope repo --role implementer --match "command go test *" --decision allow`.
The text and JSON proposals include permission entries for the implementer. No init flag writes these entries.
The rules use fixed folder paths and omit install and download commands. Check the arguments and scripts before you allow a rule.
For Python, init detects uv from `uv.lock`, `uv.toml`, or a `[tool.uv]` or `[tool.uv.*]` section in `pyproject.toml`.
The command `uv run` can sync the environment. To prevent this, add `--no-sync` after `uv run` in the rule and the command.

**Shared skill directories.** Providers that share a skills directory (such as Codex, Muse, and Antigravity at project scope `.agents/skills`) coexist in any install order. Shared units record `metadata.providers` with a neutral binding. `apm-flow skills uninstall --provider <name>` removes only that provider from shared units instead of deleting them for remaining providers. If `apm-flow doctor` reports a same-version binding conflict (for example a legacy copy bound to another provider), run `apm-flow skills update --provider <name> --scope <scope>` to repair or migrate it.

## Upgrades and maintenance

- **One `apm-flow` on PATH:** Check with `which -a apm-flow`. Agents can run with a different `PATH` than your shell and pick up an older copy. Doctor warns about extra copies as `cli.copies`.
- **Updating skills and hooks after an upgrade:** Follow the Hot-Update or Formal Release Deployment checklist in [.github/apm/post-merge.md](../.github/apm/post-merge.md): update user-scope skills for every configured provider (`apm-flow skills update --provider <name> --scope user --force`), reinstall hooks for hook-capable providers such as `claude` (`apm-flow hooks install --provider <name>`), verify with `apm-flow doctor` and `apm-flow engine status`, and restart agent sessions. Skills of an older build of the same major version do not stop dispatch: new runs start while you update, and doctor only warns. When installed skills are blocking drift (newer, of another major version or unreadable, also with a matching kit contract), the engine's admission gate holds new non-`setup` runs quietly (exempting `setup`) and retries an in-flight verifier once if it fails `apm-flow doctor --offline` during the update window. Dispatch resumes once those skills match the running build.
- **CLI and Paseo plugin alignment:** The engine ticks with the global `apm-flow` (found with `npm root -g` of the npm on the Paseo daemon's PATH) when it speaks the board's engine-host protocol (`apm.engineHost` in `package.json`). So `npm i -g` updates the CLI and the engine together: the next tick runs the new code, with no plugin update or reload. An older global CLI, or none, means the plugin's bundled copy; so does Windows. `APM_ENGINE_CLI=bundled` (or a path to `bin/apm-flow.mjs`) in the daemon's environment forces the choice, and `paseo plugin logs apm` shows it. While `npm i -g` replaces the global copy, a call that fails before it acts (the CLI could not load, or the kit guard exited with code 75) runs once more with the bundled copy; the log says so. That one pass uses the bundled copy's permission policy. The plugin carries the board; doctor warns as `plugin.pin` when it is at another commit than the CLI, and `paseo plugin update apm --ref <commit>` then `paseo plugin reload apm` aligns it. Without a global install the engine uses the plugin's own copy, and `engine.version` says so. The engine and the installed skills must share one **kit contract**: a hash of the shipped skill and agent texts, the CLI command table and the state layout version. Skills carry it in their stamp (`metadata.contract`), and the engine writes its own to `engine.json`. Builds with the same contract work together, whatever their commits. After a CLI upgrade that changes the contract, skills of an older build of the same major version still work. `apm-flow doctor` and `apm-flow status` warn and name `apm-flow skills update`, and runs go on. Skills that are newer, of another major version or unreadable stop new non-`setup` runs until `apm-flow skills update` has run for each provider. An older state directory with no live record of the renamed state also runs with a warning that names `apm-flow migrate`. A global `apm-flow` without the board's engine-host protocol is not run: the bundled copy runs, and the plugin log names the fix. A plugin that is older than the one on disk logs a warning once for each version. Run `paseo plugin reload apm` to load the new one. Skills stamped before the contract existed fall back to the old rule: the same commit when both sides name one, else the same `X.Y.Z` base.
- **Upgrading from a lander version:** No migrate command is needed. Loading the config removes obsolete keys (keeping a backup beside each changed profile), the engine upgrades its state on the first tick, and the supervisor reports both ([engine.md](../workflow/spec/engine.md#upgrade-on-restart)).
- **Renamed GitHub repository:** Follow the [local migration steps](../workflow/spec/config.md).
