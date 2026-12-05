# Bot identity


- `identity: human` (the default): agents act as the signed-in `gh` user. Their issues, PRs and comments carry your name, so you tell them apart only by the `[<agent>]` prefix. GitHub does not let you approve a PR that is yours, so you approve them with an `/approve` comment.
- `identity: app` with `appSlug` (**strongly recommended**): agents act as a GitHub App you create (or reuse), shown as `<appSlug>[bot]`. Their work is told apart from yours, and you approve their PRs with GitHub's Approve button. Only that bot is trusted besides the maintainers. `apm-flow doctor` warns `identity.bot` until it is set, and the overseer recommends it once per session.

Setting it up takes about five minutes. Run `apm-flow identity guide`, do its **Next** line, and run it again after each step. The steps it walks through:

1. Open the link it prints: GitHub's new-App form, already filled in (`--org <org>` for an organization's App). Check that under "Repository permissions" it shows:
   - Contents, Issues and Pull requests: *Read and write*;
   - Metadata, Checks and Commit statuses: *Read-only*;
   - Workflows: *Read and write*, only when the repository has `.github/workflows`;
   - everything else: *No access*.

   Also check that the webhook's "Active" is unticked and the App is installable "Only on this account". Then click "Create GitHub App".
2. On the App's settings page, copy its **Client ID** (private Apps cannot be looked up via `GET /apps/<slug>`), and under "Private keys" click "Generate a private key". Then run `apm-flow identity keys --slug <slug> --client-id <Client ID>`, where the slug is the last part of the App's public link, `github.com/apps/<slug>`. This command:
   - takes the newest `<slug>.*.private-key.pem` from Downloads (or `--pem <file>`); for public Apps or already-saved keys, `--client-id` can be omitted;
   - checks the key with GitHub;
   - saves it (mode 600);
   - sets `identity: app` and `appSlug` in your `.github/apm.yml`.
3. Install the App on this repository only (the guide prints the link).
4. Run `apm-flow identity session --shell`. It adds the agent-aware `gh`/`git` wrapper to your shell profile, to `~/.paseo/bin/paseo-launch.sh` when present, and as a full `env.PATH` for every available Paseo provider (`claude`, `codex`, `opencode`, `antigravity`, …) in `~/.paseo/config.json` (Paseo does not expand `$PATH` there, and a provider's `env.PATH` overrides the daemon's), so **any** provider (`claude`, `agy`, `codex`, Paseo) automatically acts as the bot in `identity: app` repositories while staying completely transparent in your own human shell and in non-app repositories. (For Claude Code repo-local settings, `apm-flow identity session --provider claude` also updates `.claude/settings.local.json`; to wrap a single command ad hoc, run `apm-flow identity run -- <command...>`.) The headless dispatcher sets this itself for the agents it starts. Restart your agent sessions, and the Paseo daemon if you use it, afterwards. `apm-flow doctor` run from your own terminal reports `identity.wrappers` as ok when `gh` is the real one there but a wrapper is configured for agent sessions; inside an agent session it fails if `gh` is not the wrapper.
5. Run `gh auth setup-git`, so git pushes with the same credentials.

**Fail closed.** In an agent session on an `identity: app` repository, `gh` and these git commands (`push`, `fetch`, `pull`, `clone`, `ls-remote`) never run with your own login. When the App token cannot be minted (missing or revoked key, App not installed, offline, unreadable config), the wrapper stops with an error that says what to fix. Setting `APM_IDENTITY=app` makes this strict everywhere: the wrapper also refuses outside an `identity: app` repository or outside a git repository, and a token is never silently skipped (so even `git clone` needs a repository to run in). An unreadable config does not block `gh`/`git` without `APM_IDENTITY=app`: the wrapper warns and runs as you. `APM_IDENTITY=human` is the explicit way to write as yourself. Local git commands (`status`, `diff`, `commit`, `log`, `worktree`, …) and `gh --version`/`gh --help` (as the first argument) do not need a token and always work. Minting reads only `identity` from the config, so a config written by a newer `apm-flow` (an unknown key or label group) cannot stop it. The wrappers also work through a renamed or symlinked checkout and from linked worktrees, and `apm-flow doctor` accepts any copy of the wrapper directory (`.../workflow/identity/bin`), not only this checkout's.

Doctor then checks the key, the App, its installation and its permissions, each with a fix. `apm-flow identity prompt` prints steps 1 to 3 for an agent that can use your signed-in browser. That agent reports only the App's slug, Client ID and the key's path, never the key. The apm-setup skill, step 9, guides you through all of it.

**A repository that already has labels.** Its labels stay: unlisted labels only cause warnings and are never deleted without `--prune`. List the ones you want to keep in group `area` or `custom`, or rename them into the scheme with `aliases`. Do not reuse the kit's keys (`Priority:`, `Size:`, `Source:`) for your own labels; the config check rejects that. Details and an example: [labels.md](../workflow/spec/labels.md).
