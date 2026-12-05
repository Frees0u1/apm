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
node bin/apm-flow.mjs lint  # skills and agents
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

CI runs typecheck, tests and lint on every pull request. `apm-flow labels check` (the repository's live issues and labels) runs on main, daily and on demand, not on pull requests, so an untyped issue elsewhere never turns a PR red.

**Versions.** `main` is installed as a build named `<major>.<minor>.<x>-<short hash>`, for example `0.5.13-0211f54`: the latest release tag's major and minor, `x` the commits on `main` since that tag, and the merged commit's short hash. This repository's post-merge steps install it with `node scripts/pack-main.mjs` (a copy of the merged commit is stamped; nothing is committed per merge, so concurrent PRs never conflict on `package.json`), and `apm-flow version`, the installed skills and `apm-flow doctor` (skills built for another version) show which merge a machine runs. Only a manual release moves the minor.

**Release.** One PR bumps `version` in `package.json` and moves the CHANGELOG entries under `## [<version>] - <date>`. When it merges, the Release workflow tags `v<version>` and publishes a GitHub Release with that section; users then install `github:<owner>/apm#v<version>`. Never tag by hand ([CONTRIBUTING.md](../CONTRIBUTING.md#release)).

**Keep the README in step.** A change to anything a user sees (a command or flag, a config key, a skill's behavior, the workflow, CI, install or release) updates the README (and `README.zh-CN.md`, and the `docs/` page that holds the detail) in the same pull request, along with the CHANGELOG and the spec. Agents follow the same rule from [AGENTS.md](../AGENTS.md).

See [CONTRIBUTING.md](../CONTRIBUTING.md), [SECURITY.md](../SECURITY.md) and [CHANGELOG.md](../CHANGELOG.md). The design record is [docs/workflow-kit-plan.md](workflow-kit-plan.md).
