# Verifier memory

Read by the apm-verifier before every verdict. Keep each entry to one line and the whole file under 120 lines.
Entries cite where the rule comes from (a file, an issue, a PR). The overseer adds lessons with `apm-flow memory add`.

## Invariants

- 2026-12-04: Workflow rules live in each repository's `.github/apm.yml`; the board's own settings hold only repos, gh account and path (CHANGELOG 0.2.0).
- 2026-12-04: Markers and state names are defined once, in `workflow/spec/states.md` and the code constants (`shared/contracts.ts`, `workflow/lib/protocol.mjs`); nothing else hardcodes them.
- 2026-12-04: Skills and agents are provider-neutral; provider details live only in the adapter table `workflow/lib/providers.mjs` (workflow/spec/config.md).
- 2026-12-04: Every `gh` call drops `GH_TOKEN` and `GITHUB_TOKEN` so the configured login acts (server/gh.ts).
- 2026-12-04: No personal data in code, docs or tests: placeholder repos such as `acme/widgets`, no real logins, emails or home paths (CONTRIBUTING.md).

## Always check

- 2026-12-04: `npm run typecheck`, `npm test` and `node bin/apm-flow.mjs lint` pass (CI).
- 2026-12-04: A skill or agent change bumps nothing by hand; `metadata.version` is stamped at install, and the CHANGELOG has an entry (CONTRIBUTING.md).
- 2026-12-04: A new CLI command is added to `CLI_COMMANDS` in `workflow/lib/lint.mjs`, the help text and the README.
- 2026-12-04: The Paseo plugin still loads: `paseo plugin reload apm` after a server or contract change (README, Develop).

## Recurring pitfalls

- 2026-12-04: Label colors in YAML must be quoted, or `5319E7` parses as a number (workflow/spec/labels.md).
- 2026-12-04: Review slices must be deterministic; sort before splitting (test/workflow-review.test.mjs).

## Intentional (not bugs)

- 2026-12-04: Unknown labels on GitHub are warnings, not failures; `labels sync --prune` removes them on request only.
- 2026-12-04: `@owner` in `maintainers` resolves from the origin remote, so committed config holds no login.
