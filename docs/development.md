# Feedback and development

## Feedback

Found a bug in `apm-flow` or a skill, or want something new? File it from any directory, no setup needed:

```sh
apm-flow feedback bug --title "doctor hangs on labels" "What I ran, what I saw, what I expected."
apm-flow feedback feature --title "Size:XL" --body-file notes.md
apm-flow feedback feedback --title "Three review rounds feel slow" --dry-run "..."
```

It opens a **public** issue on this kit's repository (never on the repository you run it in) through your `gh` login, in `Triage`, typed `Bug` or `Feature` when the repository uses issue types. It adds the apm-flow, Node and OS versions unless you pass `--no-env`, and nothing else about your machine or repository. `--dry-run` prints the issue without filing it. Forks point it elsewhere with `APM_FEEDBACK_REPO=owner/repo`.

## Develop

```sh
npm ci
npm run typecheck
npm test
node bin/apm-flow.mjs lint  # skills and agents; `npm run lint:skills` runs the same check
paseo plugin install ./     # the board, from this directory
paseo plugin reload apm     # after edits
```

Layout:

- `shared/contracts.ts`: RPCs, plugin settings, the workflow schema.
- `server/`: gh calls and per-repository workflow resolution; `logic.ts` holds the pure parts.
- `client/`: the screen.
- `bin/` and `workflow/`: the CLI, its library, specs and templates.
- `skills/` and `agents/`: the kit's skills and agents.
- `docs/`: design specs, reports, and brand/README assets (`docs/assets/`, `docs/assets/brand/`).

CI runs typecheck, tests, lint, and a Git-source board install check (`.github/scripts/plugin-git-install.sh`, installing the PR or `main` revision into a throwaway Paseo daemon and asserting the `apm` plugin reaches `running`) on every pull request and push to `main`. `apm-flow labels check` audits the repository's live issues and labels on main, daily and on demand. Its findings are warnings and do not block the CI result, so an untyped or otherwise noncompliant issue elsewhere does not turn a PR red.

**Versions.** A formal release and the build packed from its tag use plain `X.Y.Z`. Later `main` builds carry the latest release’s major and minor, the commit count since the tag, and the short hash (for example `0.6.13-0211f54`). `node scripts/pack-main.mjs` stamps a copy of the commit. The CLI, installed skills and doctor report which version is installed.

**Version selection.** Start from `0.6.0` and take the next patch in the latest released series by default. To move to the next minor, the GitHub repository owner approves the release PR with the exact review body `/release-minor 0.7.0`. An approval without this directive only permits the usual patch release. PR CI checks the version sequence, and pre-merge and the Release workflow check the owner’s authorization. A major bump requires changing the [release policy](../workflow/spec/landing.md#5-formal-releases).

**Release.** One PR bumps `version` in `package.json` and moves the CHANGELOG entries under `## [<version>] - <date>`. When it merges, the Release workflow verifies the resolved release commit installs from Git and reaches `running` in a throwaway Paseo daemon, then tags `v<version>` and publishes a GitHub Release with that section; users then install the CLI with `github:<owner>/apm#v<version>` and the board with `paseo plugin install git:<owner>/apm --ref v<version>`. Never tag by hand ([CONTRIBUTING.md](../CONTRIBUTING.md#release)).

**Keep the README in step.** A change to anything a user sees (a command or flag, a config key, a skill's behavior, the workflow, CI, install or release) updates the README (and `README.zh-CN.md`, and the `docs/` page that holds the detail) in the same pull request, along with the CHANGELOG and the spec. Agents follow the same rule from [AGENTS.md](../AGENTS.md).

See [CONTRIBUTING.md](../CONTRIBUTING.md), [SECURITY.md](../SECURITY.md) and [CHANGELOG.md](../CHANGELOG.md). The design record is [docs/workflow-kit-plan.md](workflow-kit-plan.md).
