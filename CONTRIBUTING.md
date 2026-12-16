# Contributing

This repository contains two components that share one spec: the APM board (a Paseo plugin) and the workflow kit (`apm-flow` CLI, skills, and protocol). Write code, docs, commits, and comments in English.

## Develop

```sh
npm ci
npm run typecheck
npm test                       # board and kit tests
npm run lint                   # ESLint over every source directory (eslint.config.mjs)
node bin/apm-flow.mjs lint     # skills and agents (same as `npm run lint:skills`)
npm run state-chart            # issue lifecycle chart: workflow/spec/states.md vs code
```

- **Local setup**: Install the board with `paseo plugin install ./` and reload after edits with `paseo plugin reload apm`. Run the kit with `node bin/apm-flow.mjs <command>`, or install globally with `npm install -g .`.
- **Tests**: Add a test for non-trivial logic. `test/setup.mjs` isolates temporary files under `.apm/tmp/test-*` with an empty git config so tests run inside provider sandboxes. Never open a real port/socket or reach the network in tests—inject and fake the boundary (for example, webhook tests pass a fake `createServer`).
- **Privacy**: Keep personal data out of code, docs, and tests; use placeholders such as `acme/widgets` and `octocat`.
- **Rules and ratchets**: See [docs/development.md](docs/development.md#develop) for repository lint rules, module boundaries, ratchets, and run traces. See [AGENTS.md](AGENTS.md) for who runs which checks in the workflow.

## How work flows

This repository uses its own workflow ([.github/apm.example.yml](.github/apm.example.yml), [states](workflow/spec/states.md)). `apm-flow init` writes the committed example and a local profile outside the checkout for personal settings; `.github/apm.yml` is never read. Change shared settings in `.github/apm.example.yml` through a PR.

- Open an issue from a form. It receives a type and `Triage`. A maintainer moves it to `Backlog` or `PendingPick`.
- Pull requests close their issue (`Closes #n`) and document how they were verified.
- Only maintainers give signals: an Approve review, `/approve` on their own PR (after the newest commit), `/reject`, or a review comment requesting changes.

## Changing a skill safely

Skills and the verifier agent are installed into other people's agents. Users pick up changes with `apm-flow skills update`, and doctor tells them when they need to.

1. Edit the source in `skills/<name>/SKILL.md` or `agents/<name>.md`.
2. Keep the wording provider-neutral. Use `[<agent>]`, never a literal prefix, and put provider details into the adapters in `workflow/lib/providers/`.
3. If the change touches the protocol (states, markers, signals, the report envelope, the routing table), change `workflow/spec/` and the code constants in the same pull request. The routing table in `workflow/spec/report.md` is generated: paste `routingTable()` from `workflow/lib/report.mjs`, and regenerate `workflow/spec/report.schema.json` from `reportSchema()`. Tests fail until both match.
4. Mention every new `apm-flow` command in `CLI_COMMANDS` (`workflow/lib/lint.mjs`) and the help text.
5. Run `node bin/apm-flow.mjs lint` and `npm test`.
6. Try it: `apm-flow skills install --provider <name> --scope project` in a scratch repository, then `apm-flow doctor`.
7. Update the relevant page in `docs/` and `workflow/spec/` for anything a user sees (commands, flags, config keys, skill behavior, the workflow, CI, install, release) in the same pull request.

## Release

**CI prereleases**: Every passing merge to `main` publishes a GitHub prerelease tagged `vX.Y.Z.<github.run_number>.<short-hash>` (for example `v1.2.4.128.0211f54`) with npm archive `1.2.4-ci.128.g0211f54`. See [docs/development.md](docs/development.md#release) for installation and local packing details.

**Formal releases**:

1. **Choose the version**: Default to the next patch in the latest released series (starting from `0.6.0`). Reserve a minor bump for substantial changes; only the repository owner can authorize a minor bump by approving the release PR with the exact review body `/release-minor X.Y.0` (covering the release head under [merge.md](workflow/spec/merge.md)).
2. **Prepare the release PR**: Run `npm version <x.y.z> --no-git-tag-version` and summarize notable changes since the last formal release in `CHANGELOG.md` under `## [<version>] - <date>` (including any Unreleased notes). Review both READMEs for high-level updates to capabilities, quick start, or installation. Ordinary PRs skip these release files.
3. **Publish**: When the release PR merges, the Release workflow verifies the commit installs from Git and reaches `running` in a throwaway Paseo daemon, then tags `v<version>` and publishes a GitHub Release using the required `CHANGELOG.md` section. Rerun the workflow from Actions to retry; never tag by hand. Users install with `npm i -g github:<owner>/apm#v<version>` or `paseo plugin install git:<owner>/apm --ref v<version>`.
