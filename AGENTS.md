# Agent instructions for this repository

These apply to every agent working here (Claude Code reads them through CLAUDE.md). Details: CONTRIBUTING.md.

## Every pull request

- **Keep docs and specs in step.** For any user-visible change, update the relevant `docs/` page and `workflow/spec/` in the same PR. Update `CHANGELOG.md` only for an explicitly requested formal release. Review both READMEs when preparing that release and edit them only where the top-level capabilities, quick start or installation guidance need an update. Keep technical details in the docs and specs.
- Name the human reviewer when you create the PR, inside APM or not: `gh pr create --reviewer <first entry of maintainers in apm-flow config>` (drafts too), then check `gh pr view <pr> --json reviewRequests` shows it. GitHub refuses the PR's own author; any other refusal goes, with GitHub's message, in the PR body.
- Local tests are the implementer's (the agent writing the change, in its worktree): before each push run `npm run typecheck`, `npm run lint` (ESLint, not the skills lint) and the tests related to the change (`node --experimental-strip-types --import ./test/setup.mjs --test test/<file>`; `npm run lint:skills` when skills or agents change), and the full `npm test` before each handover to the maintainer. The PR body names the commands, their results and the head they ran on. `test/setup.mjs` keeps every temporary file under `.apm/tmp/` and git off the machine's config, so the suite runs inside a provider's sandbox. Every other role (reviewer, verifier, overseer, and the apm-setup agent; no agent merges, the engine does) runs no tests and reads GitHub CI with `gh pr checks <pr>` (and `gh run view <run id> --log-failed` for failures). `apm-flow ci` is maintainer-only.
- Settings come from `apm-flow config`. Never commit `.github/apm.yml` (personal) or the verifier memory (local).
- Never push to `main`; never tag by hand (the Release workflow tags a version bump).
- Write GitHub text in English.
