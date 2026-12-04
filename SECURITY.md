# Security

Please report vulnerabilities privately through GitHub's private vulnerability reporting (the **Security** tab, "Report a vulnerability"), not in a public issue. You will get an answer within a week.

In scope:

- credential handling: the board and `apm-flow` drop `GH_TOKEN` and `GITHUB_TOKEN` from the environment so the configured `gh` login acts; the optional GitHub App mode (`workflow/identity/`) mints installation tokens and stores them with mode 600;
- anything that lets a non-maintainer's comment trigger agent work (`maintainers` in `.github/apm.yml`, [states.md](workflow/spec/states.md) §3);
- the overseer guard hook and the scheduled jobs (`apm-flow schedule`).

Agents in this workflow run with broad permissions on the machine that runs them. The App identity gives attribution, not isolation.
