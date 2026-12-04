# Security

Please report vulnerabilities privately through GitHub's private vulnerability reporting (the **Security** tab, "Report a vulnerability"), not in a public issue. You will get an answer within a week.

In scope:

- credential handling: the board and `apm-flow` drop `GH_TOKEN` and `GITHUB_TOKEN` from the environment so the configured `gh` login acts; the optional GitHub App mode (`workflow/identity/`) mints installation tokens and stores them with mode 600;
- anything that lets a non-maintainer's comment trigger agent work (`maintainers` in `.github/apm.yml`, [states.md](workflow/spec/states.md) §3);
- the overseer guard hook and the scheduled jobs (`apm-flow schedule`);
- forged agent reports and dispatchable work: `apm:report` comments count, and `Backlog` issues are auto-picked, only when a maintainer or, with `identity: app`, the configured App (`<appSlug>[bot]`) wrote them or put them in `Backlog`. Other bots and other users are not trusted; the issue forms file into `Triage`.

Agents act on issue and PR text, which anyone who can comment can influence. The default provider commands keep permission checks (Claude Code `--permission-mode acceptEdits`) and the sandbox (Codex `--sandbox workspace-write`) on. Two flags turn them off, and `.github/apm.yml` must set them explicitly: Claude Code's `--dangerously-skip-permissions` and Codex's `--dangerously-bypass-approvals-and-sandbox`. Use them only on a machine and repository you trust, with no secrets the agent can reach; `apm-flow schedule install dispatch` warns when the dispatcher would run that way. The App identity gives attribution, not isolation.
