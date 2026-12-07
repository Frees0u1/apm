# Agent instructions for this repository

These apply to every agent working here (Claude Code reads them through CLAUDE.md). Details: CONTRIBUTING.md.

## Every pull request

- **Keep docs, specs and CHANGELOG in step; keep README concise.** If the change alters anything a user sees (an `apm-flow` command or flag, a config key or its default, a skill's or the verifier's behavior, the workflow or its states, CI, installation or release), update the relevant `docs/` page, `workflow/spec/` where the behavior is specified, and a CHANGELOG entry under "Unreleased" in the same pull request. Keep `README.md` and `README.zh-CN.md` concise and high-level: update them only when a change alters top-level capabilities, quick-start/installation, or a statement already in the README — put flags, config keys, model defaults and other technical details in `docs/` and `workflow/spec/` instead. A user-visible change without its `docs/` and `workflow/spec/` updates is blocking; leaving technical details out of `README.md` is not.
- Name the human reviewer when you create the PR, inside APM or not: `gh pr create --reviewer <first entry of maintainers in apm-flow config>` (drafts too), then check `gh pr view <pr> --json reviewRequests` shows it. GitHub refuses the PR's own author; any other refusal goes, with GitHub's message, in the PR body.
- Run `npm run typecheck`, `npm test` and `node bin/apm-flow.mjs lint` before pushing, and pass `apm-flow ci <pr>` before asking for approval.
- Settings come from `apm-flow config`. Never commit `.github/apm.yml` (personal) or the verifier memory (local).
- Never push to `main`; never tag by hand (the Release workflow tags a version bump).
- Write GitHub text in English.
