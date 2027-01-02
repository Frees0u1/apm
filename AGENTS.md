# Agent instructions for this repository

These rules apply to every agent in this repository. Claude Code reads them through CLAUDE.md. Details: [CONTRIBUTING.md](CONTRIBUTING.md).

- **Keep docs and specs in step.** For a user-visible change, update the relevant `docs/` page and `workflow/spec/` in the same PR. Update `CHANGELOG.md` only for a formal release that a maintainer requests. For that release, review both READMEs. Edit them only where the top-level capabilities, quick start or installation guidance need an update. Put technical details in the docs and specs.
- **Load the skills that this repository requires.** Load each skill by name. This rule also applies to manual work outside the engine.
  - `asd-ste100`: load it before you write or revise English text. This text includes `docs/`, `workflow/spec/`, `README.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, `AGENTS.md`, `skills/`, `agents/`, and the text of GitHub issues, PRs and comments.
  - `stc`: load it before you write or revise Simplified Chinese text. This text includes `*.zh-CN.md`, decision cards, supervisor reports, follow-up reports, notifications, and Chinese replies to the user.
  - `ponytail-review`: run it as the self-review before each handover to the maintainer.
  - `oil-ui`: load it before design work on the board.
  - `oil-motion-effect`: load it before motion design on the board.
  - `docSkills`, `selfReview` and `designSkills` in `.github/apm/config.yml` set the same skills for the engine. Use `apm-flow migrate` to convert the old file `.github/apm.example.yml`. When you change this list, change those keys in the same PR.
- **Name the human reviewer** when you create a PR, inside APM or not (also a draft PR): `gh pr create --reviewer <first entry of maintainers in apm-flow config>`. Then check that `gh pr view <pr> --json reviewRequests` shows the reviewer. GitHub refuses the PR author. Put any other refusal, with the GitHub message, in the PR body (full rule: apm-work-issue).
- **Local tests belong to the implementer** (the agent that writes the change, in its worktree). Before each push, run `npm run typecheck`, `npm run lint` (ESLint, not the skills lint) and the tests for the change: `node --experimental-strip-types --import ./test/setup.mjs --test test/<file>`. Run `npm run lint:skills` when skills or agents change. Before each handover to the maintainer, run the full suite with `apm-flow test`. The PR body names each command, its result and the head it ran on.
- **Other roles run no tests.** The reviewer, verifier, supervisor and apm-setup agent read GitHub CI with `gh pr checks <pr>` (for a failure: `gh run view <run id> --log-failed`). No agent merges; the engine merges ([merge](workflow/spec/merge.md)). `apm-flow ci` is for maintainers only.
- **Close APM-tracked work with `apm-flow work close <issue> --reason <text>`.** Do not use `gh issue close` or `gh pr close`. The command is for maintainers only. A role agent asks the maintainer to close the work.
- **Keep backward compatibility.** Users exist. A user-visible change keeps an old config key, state layout, CLI flag, marker or skill contract working. If it cannot, it shows a warning that names the migration. Every role checks this ([process rule 4](CONTRIBUTING.md#process-rules)).
- **Kit for All.** Shipped behavior serves the general needs of users of any repository. APM development preferences, repository paths, stack assumptions and commands stay local to this repository (config, `docs/`, contributor files). Keep old workflows working. Keep experimental storage, computation and publication off by default. Examples and role use: [CONTRIBUTING.md](CONTRIBUTING.md#kit-for-all).
- **Settings** come from `apm-flow config`. `.gitignore` keeps `.github/apm.yml` and the verifier memory out of commits.
- **Never push to `main`. Never tag by hand.** The Release workflow tags a version bump ([formal releases](workflow/spec/merge.md#5-formal-releases)).
- Write GitHub text in English.
