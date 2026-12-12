# Contributing

Thanks for helping. This repository holds two things that share one spec: the APM board (a Paseo plugin) and the workflow kit (the `apm-flow` CLI, skills and protocol). Code, docs, commits and comments are in English.

## Develop

```sh
npm ci
npm run typecheck
npm test                       # board and kit tests
npm run lint                   # ESLint over every source directory (eslint.config.mjs)
                               # no empty catch: handle or rethrow, or ignore("why", e) from shared/ignore.mjs (APM_DEBUG logs it);
                               # old sites are in eslint-suppressions.json, which only shrinks (docs/development.md)
                               # no branch on a literal provider name outside workflow/lib/providers/ (`apm/no-provider-branch`):
                               # add the fact to the adapter and read it through providerFor(id); today's sites are suppressed and only shrink
                               # no source file over 1000 lines (`apm/max-lines`; split by responsibility; pins in eslint.config.mjs only shrink)
node bin/apm-flow.mjs lint     # skills and agents, not ESLint; `npm run lint:skills` runs the same check
# Comments carry no issue numbers (`apm/no-issue-refs`, in every source file) and every eslint-disable
# gives ` -- <reason>` (`apm/disable-needs-reason`); history belongs in the commit message and the PR.
```

People working here run the commands above. Of the in-flow APM agents only the implementer does, in its worktree: the typecheck, `npm run lint` and the related tests before each push, the full suite before each handover. Every other role runs no tests; CI on the PR is the engine's final gate before it merges. `test/setup.mjs` points temporary files at a fresh `.apm/tmp/test-*` folder and gives git an empty config of its own, so no test writes outside the checkout or depends on the machine's git setup. No test opens a real port or socket or reaches the network: inject the boundary and fake it (the webhook tests pass a fake `createServer`). What cannot be faked gets no test.

Board: `paseo plugin install ./`, then `paseo plugin reload apm` after edits. Kit: run `node bin/apm-flow.mjs <command>` in any checkout, or `npm install -g .` to get `apm-flow` on your PATH.

Leave a test for non-trivial logic. Keep personal data out of code, docs and tests: use placeholders such as `acme/widgets` and `octocat`.

## How work flows

This repository uses its own workflow ([.github/apm.example.yml](.github/apm.example.yml), [states](workflow/spec/states.md)). `apm-flow init` writes the committed example and a local profile outside the checkout for your own settings; `.github/apm.yml` is never read, so do not create or commit one. Shared settings change in the example, through a PR.

- Open an issue from a form. It gets a type and `Triage`. A maintainer moves it to `Backlog` or, when it is ready, `PendingPick`.
- Pull requests close their issue (`Closes #n`) and describe how they were verified.
- Only maintainers give signals: an Approve review, `/approve` on their own PR (after the newest commit), `/reject`, or a review comment asking for changes.
- Agents prefix everything they write on GitHub with `[<agent>]`, for example `[claude]`, and start their comments with an `<!-- apm:… -->` marker.

## Changing a skill safely

Skills and the verifier agent are installed into other people's agents. Users pick up changes with `apm-flow skills update`, and doctor tells them when they need to.

1. Edit the source in `skills/<name>/SKILL.md` or `agents/<name>.md`. Never add `metadata.version`; `skills install` stamps it.
2. Keep the wording provider-neutral. Use `[<agent>]`, never a literal prefix, and put provider details into the adapter table in `workflow/lib/providers.mjs`.
3. If the change touches the protocol (states, markers, signals, the report envelope, the routing table), change `workflow/spec/` and the code constants in the same pull request. The routing table in the overseer skill and in `workflow/spec/report.md` is generated: paste `routingTable()` from `workflow/lib/report.mjs`, and regenerate `workflow/spec/report.schema.json` from `reportSchema()`. Tests fail until both match.
4. Mention every new `apm-flow` command in `CLI_COMMANDS` (`workflow/lib/lint.mjs`) and the help text.
5. Run `node bin/apm-flow.mjs lint` and `npm test` (people and the in-flow implementer; other agents run no tests).
6. Try it: `apm-flow skills install --provider <name> --scope project` in a scratch repository, then `apm-flow doctor`.
7. Update the relevant page in `docs/` and `workflow/spec/` for anything a user sees (commands, flags, config keys, skill behavior, the workflow, CI, install, release) in the same pull request.

## Release

**Builds from `main`.** After CI passes on an ordinary merge, it publishes a GitHub prerelease tagged `vX.Y.Z.<github.run_number>.<short-hash>`, for example `v1.2.4.128.0211f54`. Its npm archive uses the SemVer version `1.2.4-ci.128.g0211f54`. See [Development](docs/development.md#release) for installation details.

**Choose the version.** For an explicitly requested formal release, default to the next patch in the latest released series, starting from `0.6.0`. Reserve the next minor for substantial changes. Only the repository owner can authorize it by approving the release PR with the exact review body `/release-minor X.Y.0` (for example `/release-minor 0.7.0`). This approval must cover the proposed release head under the usual merge rules ([merge.md](workflow/spec/merge.md)).

In the release PR, bump the npm version with `npm version <x.y.z> --no-git-tag-version` and summarize notable changes since the last formal release in `CHANGELOG.md` under `## [<version>] - <date>`. Include any existing Unreleased notes in that section and review both READMEs for concise updates to capabilities, quick start or installation. Ordinary PRs leave these files out of their release checklist. When the release PR merges, the Release workflow tags `v<version>` on that commit and publishes a GitHub Release with that CHANGELOG section. The section is required. Rerun the workflow from Actions to retry. Never tag by hand. Users install with `npm i -g github:<owner>/apm#v<version>`.
