# Agent instructions for this repository

These apply to every agent working here (Claude Code reads them through CLAUDE.md). Details: CONTRIBUTING.md.

## Every pull request

- **Keep docs and specs in step.** For any user-visible change, update the relevant `docs/` page and `workflow/spec/` in the same PR. Update `CHANGELOG.md` only for an explicitly requested formal release. Review both READMEs when preparing that release and edit them only where the top-level capabilities, quick start or installation guidance need an update. Keep technical details in the docs and specs.
- Name the human reviewer when you create the PR, inside APM or not: `gh pr create --reviewer <first entry of maintainers in apm-flow config>` (drafts too), then check `gh pr view <pr> --json reviewRequests` shows it. GitHub refuses the PR's own author; any other refusal goes, with GitHub's message, in the PR body.
- Never run the test suite or CI tooling: no `npm test`, `npm run typecheck`, `node bin/apm-flow.mjs lint`, `commands.setup`, or `apm-flow ci` (maintainer-only). Push, and GitHub CI judges on the PR; read the result with `gh pr checks <pr>` (and `gh run view <run id> --log-failed` for failures) when you need it.
- Settings come from `apm-flow config`. Never commit `.github/apm.yml` (personal) or the verifier memory (local).
- Never push to `main`; never tag by hand (the Release workflow tags a version bump).
- Write GitHub text in English.
