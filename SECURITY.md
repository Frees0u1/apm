# Security

Please report vulnerabilities privately through GitHub's private vulnerability reporting (the **Security** tab, "Report a vulnerability"), not in a public issue. You will get an answer within a week.

In scope:

- credential handling: the board and `apm-flow` drop `GH_TOKEN` and `GITHUB_TOKEN` from the environment so the configured `gh` login acts; the optional GitHub App mode (`workflow/identity/`) mints installation tokens and stores them with mode 600;
- anything that lets a non-maintainer's comment trigger agent work (`maintainers` in `.github/apm.yml`, [states.md](workflow/spec/states.md) §3);
- the overseer guard hook and the scheduled jobs (`apm-flow schedule`);
- forged agent reports and dispatchable work: `apm:report` comments count, and `Backlog` issues are auto-picked, only when a maintainer or, with `identity: app`, the configured App (`<appSlug>[bot]`) wrote them or put them in `Backlog`. Other bots and other users are not trusted; the issue forms file into `Triage`.

Agents act on issue and PR text, which anyone who can comment can influence. The default provider commands keep permission checks (Claude Code `--permission-mode acceptEdits`) and the sandbox (Codex `--sandbox workspace-write`) on. Two flags turn them off, and `.github/apm.yml` must set them explicitly: Claude Code's `--dangerously-skip-permissions` and Codex's `--dangerously-bypass-approvals-and-sandbox`. Use them only on a machine and repository you trust, with no secrets the agent can reach; `apm-flow schedule install dispatch` warns when the dispatcher would run that way. The App identity gives attribution, not isolation.

Antigravity CLI (`agy`) runs get only the rules in `.github/apm/agy-settings.json` for their role (never `--dangerously-skip-permissions`). Command rules match by words from the start, so they are as narrow as the command: `command(gh api)`, in the read-only group the verifier, reviewer and planner get, also allows writes such as `gh api -X POST`, because the verifier reads comments and reviews through `gh api` and agy offers no narrower match the kit could confirm. Read-only there means no file writes, no test runs and no git or gh write subcommands; it is not a GitHub-side guarantee. The `write` group of implementers and landers is as broad as the skills need: `command(git push)` also allows `git push --force`, and `command(git reset)` allows `git reset --hard`. Only landers get `gh pr merge` and `commands.deploy`. Implementers may start headless reviewers (`agy -p`, `claude -p`, `codex exec`), which adds no reach: they already run repository code through `tests`.
