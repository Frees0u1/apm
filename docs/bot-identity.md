# Bot identity

APM supports two GitHub identities for agents:

- `identity: human` (default): Agents act as your signed-in `gh` user. Their issues, PRs, and comments carry your name and are identified only by the `[<agent>]` prefix. Because GitHub does not let you approve your own PR, you approve them with an `/approve` comment.
- `identity: app` with `appSlug` (**recommended**): Agents act as a GitHub App you create or reuse, shown as `<appSlug>[bot]`. Their work is separated from yours, and you approve their PRs with GitHub's Approve button. Only that bot is trusted besides the maintainers. `apm-flow doctor` warns `identity.bot` until it is configured.

## Setup

Setup takes about five minutes. Run `apm-flow identity guide`, complete its **Next** step, and run it again after each step.

1. Open the prefilled GitHub new-App URL printed by the guide (pass `--org <org>` for an organization App). Verify **Repository permissions**:
   - Contents, Issues, and Pull requests: *Read and write*.
   - Metadata, Checks, and Commit statuses: *Read-only*.
   - Workflows: *Read and write* (only when the repository has `.github/workflows`).
   - Everything else: *No access*.

   Confirm the webhook **Active** box is unchecked and installation is set to **Only on this account**, then click **Create GitHub App**.
2. On the App's settings page, copy its **Client ID** (private Apps cannot be looked up via `GET /apps/<slug>`), and click **Generate a private key** under **Private keys**. Run `apm-flow identity keys --slug <slug> --client-id <Client ID>`, where `<slug>` is the last segment of `github.com/apps/<slug>`. This command:
   - Reads the newest `<slug>.*.private-key.pem` from Downloads (or `--pem <file>`); for public Apps or already-saved keys, `--client-id` is optional.
   - Verifies the key with GitHub.
   - Saves the key with mode `600`.
   - Sets `identity: app` and `appSlug` in the section `repos.<owner/repo>` of `settings.yml` (in your active local profile, while the repository is in the old layout). Other repositories keep their own identity. The command prints the file that it wrote. If `identity: app` sits at the top level of `settings.yml` or in the default profile, every repository on the machine reads it. `apm-flow doctor` then warns `config.identityScope` and names the commands that move it into `repos.<owner/repo>`.
3. Install the App on this repository only using the link printed by the guide.
4. Run `apm-flow identity session --shell`. This adds the agent-aware `gh`/`git` wrapper to your shell profile, to `~/.paseo/bin/paseo-launch.sh` when present, and as a full `env.PATH` for every available Paseo provider (`claude`, `codex`, `opencode`, `antigravity`, …) in `~/.paseo/config.json` (Paseo does not expand `$PATH` there, and a provider's `env.PATH` overrides the daemon's). Every provider then acts as the bot in `identity: app` repositories while your human shell and non-app repositories stay transparent.
   - For Claude Code repo-local settings, `apm-flow identity session --provider claude` also updates `.claude/settings.local.json`.
   - To wrap one command ad hoc, run `apm-flow identity run -- <command...>`.
   - Restart agent sessions and the Paseo daemon afterward.
   - `apm-flow doctor` reports `identity.wrappers` as ok from your human terminal when a wrapper is configured for agent sessions; inside an agent session, it fails if `gh` is not the wrapper.
5. Run `gh auth setup-git` so git pushes use the same credentials.

`apm-flow doctor` then verifies the key, App, installation, and permissions, printing a fix for any problem. `apm-flow identity prompt` prints steps 1 to 3 for a browser-capable agent, which reports only the App's slug, Client ID, and key path—never the key itself. Step 9 of the `apm-setup` skill walks through this setup.

## Fail-closed behavior

In an agent session on an `identity: app` repository, `gh` and remote git commands (`push`, `fetch`, `pull`, `clone`, `ls-remote`) never fall back to your personal login. If an App token cannot be minted (missing or revoked key, App not installed, offline, or unreadable config), the wrapper stops with an error explaining what to fix.

- Setting `APM_IDENTITY=app` enforces strict mode everywhere: the wrapper also refuses outside an `identity: app` or git repository, and never skips token minting (so even `git clone` requires a repository).
- Without `APM_IDENTITY=app`, an unreadable config warns and runs as you.
- Setting `APM_IDENTITY=human` explicitly runs as yourself.
- Local git commands (`status`, `diff`, `commit`, `log`, `worktree`, …) and `gh --version`/`gh --help` (as the first argument) need no token and always work.
- The wrappers keep the token of each checkout in a quick file in your cache directory (`apm/app/quick/`, readable only by you) for 10 minutes at most. While it is good, a `gh` or remote git call starts no extra Node process for the token. A change of `identity` reaches a running agent after 10 minutes at most.
- Token minting reads only `identity` from the config, so unknown keys from a newer `apm-flow` cannot break it.
- Wrappers work through renamed or symlinked checkouts and linked worktrees, and `apm-flow doctor` accepts any copy of `.../workflow/identity/bin`.

## Repositories with existing labels

Existing labels are preserved: unlisted labels produce warnings only and are never deleted without `--prune`. List labels you want to keep under `area` or `custom`, or rename them with `aliases`. Do not reuse kit prefixes (`Priority:`, `Size:`, `Source:`) for custom labels; config validation rejects them. See [workflow/spec/labels.md](../workflow/spec/labels.md).
