# Contributing

Thanks for helping. This repository holds two things that share one spec: the APM board (a Paseo plugin) and the workflow kit (the `apm-flow` CLI, skills and protocol). Code, docs, commits and comments are in English.

## Develop

```sh
npm ci
npm run typecheck
npm test                       # board and kit tests
node bin/apm-flow.mjs lint     # skills and agents; `npm run lint:skills` runs the same check
```

Board: `paseo plugin install ./`, then `paseo plugin reload apm` after edits. Kit: run `node bin/apm-flow.mjs <command>` in any checkout, or `npm install -g .` to get `apm-flow` on your PATH.

Leave a test for non-trivial logic. Keep personal data out of code, docs and tests: use placeholders such as `acme/widgets` and `octocat`.

## How work flows

This repository uses its own workflow ([.github/apm.example.yml](.github/apm.example.yml), [states](workflow/spec/states.md)). Run `apm-flow init` for your own git-ignored `.github/apm.yml`, and never commit it; shared settings change in the example, through a PR.

- Open an issue from a form. It gets a type and `Backlog`. A maintainer triages it to `PendingPick` when it is ready.
- Pull requests close their issue (`Closes #n`) and describe how they were verified.
- Only maintainers give signals: an Approve review, `/approve` on their own PR (after the newest commit), `/reject`, or a review comment asking for changes.
- Agents prefix everything they write on GitHub with `[<agent>]`, for example `[claude]`, and start their comments with an `<!-- apm:… -->` marker.

## Changing a skill safely

Skills and the verifier agent are installed into other people's agents, so a change there is a release-level change.

1. Edit the source in `skills/<name>/SKILL.md` or `agents/<name>.md`. Never add `metadata.version`; `skills install` stamps it.
2. Keep the wording provider-neutral. Use `[<agent>]`, never a literal prefix, and put provider details into the adapter table in `workflow/lib/providers.mjs`.
3. If the change touches the protocol (states, markers, signals, the report envelope, the routing table), change `workflow/spec/` and the code constants in the same pull request. The routing table in the overseer skill and in `workflow/spec/report.md` is generated: paste `routingTable()` from `workflow/lib/report.mjs`, and regenerate `workflow/spec/report.schema.json` from `reportSchema()`. Tests fail until both match.
4. Mention every new `apm-flow` command in `CLI_COMMANDS` (`workflow/lib/lint.mjs`) and the help text.
5. Run `node bin/apm-flow.mjs lint` and `npm test`.
6. Try it: `apm-flow skills install --provider <name> --scope project` in a scratch repository, then `apm-flow doctor`.
7. Update the relevant page in `docs/` and `workflow/spec/` for anything a user sees (commands, flags, config keys, skill behavior, the workflow, CI, install, release) in the same pull request. Keep `README.md` and `README.zh-CN.md` concise — update them only when top-level capabilities, quick-start/installation, or an existing statement in the README changes.
8. Add a CHANGELOG entry under "Unreleased". Users pick the change up with `apm-flow skills update`, and doctor tells them when they need to.

## Release

**Builds from `main`.** The tagged release commit packs as its plain release version. Later commits pack as `<major>.<minor>.<x>-<short hash>`, for example `0.6.13-0211f54`, where `x` counts commits since the release tag. The pack step stamps a copy. `apm-flow version`, installed skills and doctor report that build version.

**Choose the version.** Default to the next patch in the latest released series, starting from `0.6.0`. Only the repository owner can authorize the next minor by approving the release PR with the exact review body `/release-minor X.Y.0` (for example `/release-minor 0.7.0`). This approval must cover the proposed release head under the usual landing rules.

In one PR, bump `version` in `package.json` (SemVer, `npm version <x.y.z> --no-git-tag-version`) and move the CHANGELOG entries under a new `## [<version>] - <date>` heading. When it merges, the Release workflow tags `v<version>` on that commit and publishes a GitHub Release with that CHANGELOG section; it fails if the section is missing, and skips a version already released (run it by hand from the Actions tab to retry). Never tag by hand. There is no npm publish; users install with `npm i -g github:<owner>/apm#v<version>`.
