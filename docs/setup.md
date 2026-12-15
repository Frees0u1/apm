# Setup in detail

The three commands to start are in the [README quick start](../README.md#quick-start). This page covers what `apm-flow setup` does, what is left afterwards, and how to keep the install healthy. Configuration is in [configuration.md](configuration.md).

## Adopt the kit

You need [Node.js](https://nodejs.org) 22+ and [git](https://git-scm.com/downloads). `apm-flow setup` tells you about anything else it needs: the [GitHub CLI](https://cli.github.com) 2.48+ signed in with `gh auth login`, and an agent CLI ([Claude Code](https://claude.com/claude-code), [CodeBuddy Code](https://codebuddy.ai), [Codex](https://github.com/openai/codex), Antigravity CLI (`agy`), [OpenCode](https://opencode.ai), or [Muse](https://dev.meta.ai)). Then three commands:

```sh
npm install -g github:Frees0u1/apm           # the newest code; pin a release with #v<version> (see Releases); a fork uses its own owner
cd your-repo                                 # the folder you cloned your GitHub repository into
apm-flow setup
```

If `npm install -g` fails with a permissions error (EACCES), your Node.js was installed for all users: install it with a version manager such as [nvm](https://github.com/nvm-sh/nvm) or [fnm](https://github.com/Schniz/fnm) instead, or run `npm config set prefix ~/.npm-global` and put `~/.npm-global/bin` on your PATH.

`apm-flow setup` does the rest in order:
1. It checks the tools, your `gh` sign-in and your push access.
2. It writes the config (`apm-flow init`), syncs the labels (`apm-flow labels sync`, or `--prune` with `--prune-labels`), and installs the skills for the agent CLIs it finds (`--provider` to choose). On an npm repository whose local install is missing or older than its lockfile, it also runs the repository's own `commands.setup` (for example `npm ci`), so the checks work on this machine and not only in CI; a repository with no setup command gets that as a "What is left" item instead of a guess. `apm-flow doctor` reports the same staleness as `deps`.
3. It makes the Paseo project the planner, reviewer and verifier checkouts live in (`<repo>/agents`), so Paseo does not register one project per run. Without a Paseo daemon it says so and the engine makes it on its first run (`apm-flow engine project` does it by hand).
4. It runs `apm-flow doctor`, which includes the engine's preflight: identity, a Paseo version that meets the plugin's requirement, hook commands that point at files that exist, role policies that compile against sample Paseo and local worktree paths (a deny rule covering either one fails the check), and a fresh engine ([permissions.md](../workflow/spec/permissions.md)). It also warns (`checks.resolve`, `checks.ci`) about a configured `checks` command whose program is not found on this machine, and one no `run:` step under `.github/workflows` runs. Doctor probes each CLI by running it with its XDG data and cache dirs pointed at a scratch directory, so a CLI that writes a log at startup still probes cleanly inside a sandboxed agent session; a missing or failing CLI still fails.

When something needs you, it stops with `STOP` and says exactly what to do. Do it, then run `apm-flow setup` again; what it already did is kept.

When it passes, it ends with **What is left**, only the items that apply, in order:
1. Restart your agent sessions, so they load the new skills.
2. In a new session, say "Run the apm-setup skill". It confirms the repository's settings with you and fills in the verifier memory from your `AGENTS.md`.
3. Commit the new `.github` files on a branch and open a PR; the apm-setup skill does this. Your own settings live in your local profile, outside the checkout.
4. Optional: remove unused unlisted GitHub labels if any were kept (`apm-flow labels sync --prune`, or rerun `apm-flow setup --prune-labels`).
5. Give your agents a [bot identity](bot-identity.md).

`apm-flow setup --dry-run` previews what it would write. The doctor checks and "What is left" come only with the real run.

You can also hand all of it to your agent. Paste this into Claude Code, Codex, or Antigravity CLI, opened in your repository:

> Set up the APM workflow kit in this repository: run `npm install -g github:Frees0u1/apm`, then `apm-flow setup`. If it prints STOP, do what it says when it is a command you can run here, or tell me exactly what I must do; then run it again. When it passes, tell me to restart this session. In the new session I will ask you to run the apm-setup skill, which does the rest.

The global npm package is named `apm`. If you installed the older `paseo-apm` package, remove it with `npm uninstall -g paseo-apm` before installing the new package. If you configured the GitHub App wrappers, run `apm-flow identity session --shell` again after installing. For repository-local Claude Code wrappers, also run `apm-flow identity session --provider claude`. Restart sessions so they load the new wrapper path.

If your GitHub repository was renamed, see the [local migration steps](../workflow/spec/config.md).

**Checks for your stack.** `apm-flow init --propose` detects the stack from its marker files (Go, Maven, Gradle, npm, Rust, Python; it reads files only and runs no toolchain) and prints proposed `checks`, a CI workflow that runs the same commands and recommended lint presets. Nothing is written until you choose: `apm-flow init --checks` adds the checks to `.github/apm.example.yml` when it has none, `apm-flow init --ci` writes `.github/workflows/apm-checks.yml` when it is missing (`--force` replaces it). Presets (errcheck for Go, ArchUnit for Java, ...) are only printed. A plain `init` just mentions what it detected. Commit the results by PR.

The steps `apm-flow setup` runs, by hand: `apm-flow init`, `apm-flow labels sync`, `apm-flow skills install --provider claude` (and/or `codebuddy`, `codex`, `agy`, `opencode`, `muse`), `apm-flow doctor`. Providers that share a skills directory (such as Codex, Muse, and Antigravity at project scope `.agents/skills`) coexist safely in any install order: shared units record `metadata.providers` with a neutral binding, while `apm-flow skills uninstall --provider <name>` downgrades shared units instead of deleting them for remaining providers. If `apm-flow doctor` reports a same-version binding conflict (for example a legacy copy bound to another provider), run `apm-flow skills update --provider <name> --scope <scope>` to repair or migrate it.

Keep exactly one `apm-flow` on PATH (`which -a apm-flow`): agents may run with another PATH than your shell, for example with a tool's own Node first, and would pick up an older copy. Doctor warns about extra copies (`cli.copies`). After upgrading, run `apm-flow skills update --provider <name>` and restart agent sessions. While installed skills lag the upgraded CLI, the engine's admission gate holds new non-`setup` runs quietly (exempting `setup`) and automatically retries an in-flight verifier once if it fails `apm-flow doctor --offline` during the update window, resuming normal dispatch as soon as the skills match the running build. The global CLI is the authority: a CI or dev version names its commit (`0.7.1-ci.1336.g57bf59e`), and the engine, which runs from the Paseo plugin's checkout, must be at that commit, else it holds new runs and names the fix, `paseo plugin update apm --ref <commit>`; `apm-flow doctor` warns the same way (`plugin.pin`). A release build names no commit, so only its `X.Y.Z` base is compared. Upgrading from a version with a lander needs no migrate command: loading the config removes the keys that version had (a backup of each changed profile stays next to it), the engine's first tick upgrades its state, and the overseer reports both ([engine.md](../workflow/spec/engine.md#upgrade-on-restart)).

The **apm-setup** skill does all of the above idempotently as well, starting with `apm-flow setup`, and finishes when `apm-flow doctor` passes. Settings are documented in [workflow/spec/config.md](../workflow/spec/config.md).
