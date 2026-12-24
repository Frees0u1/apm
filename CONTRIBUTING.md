# Contributing

This repository contains two components that share one spec: the APM board (a Paseo plugin) and the workflow kit (`apm-flow` CLI, skills, and protocol). Write code, docs, commits, and comments in English.

## Develop

```sh
npm ci
npm run typecheck
npm test                       # board and kit tests (an implementer runs `apm-flow test`, which adds a host-wide test slot)
npm run lint                   # ESLint over every source directory (eslint.config.mjs), then Markdown links and anchors (scripts/check-links.mjs; EXCLUDE list for historical files)
node bin/apm-flow.mjs lint     # skills and agents (same as `npm run lint:skills`)
npm run state-chart            # issue lifecycle chart: workflow/spec/states.md vs code
```

- **Dependency audit**: CI runs `npm audit --omit=dev --audit-level=moderate`, so only production dependencies block a PR. The full `npm audit` still reports 11 moderate warnings. All come from one advisory, GHSA-c6wh-w8c3-cv3g (glob ≤14.0.5), reached through the dev dependency `react-native` 0.81.5. This repository never runs those code paths, so the maintainers accepted the risk. A maintainer looks at it again when the Paseo host (`@getpaseo/plugin`) supports a `react-native` release with the fix. Until then, do not add an `overrides` entry for glob or upgrade `react-native` and `react` to clear it.
- **Local setup**: Install the board with `paseo plugin install ./` and reload after edits with `paseo plugin reload apm`. Run the kit with `node bin/apm-flow.mjs <command>`, or install globally with `npm install -g .`.
- **Tests**: Add a test for non-trivial logic. `test/setup.mjs` isolates temporary files in a folder of its own for each run (in the system temporary folder, or under `.apm/tmp/test-*` when a sandbox refuses it) with an empty git config so tests run inside provider sandboxes. `apm-flow test` runs the full suite (`commands.test`) after it waits for a host-wide test slot (`engine.hostLoad.testSlots`, see [Test slots](docs/development.md#test-slots)). `npm test` runs the tests directly and takes no slot. Each test file process removes the folders of dead runs (a killed run leaves its folder only until the next run). Never open a real port/socket or reach the network in tests—inject and fake the boundary (for example, webhook tests pass a fake `createServer`).
- **Privacy**: Keep personal data out of code, docs, and tests; use placeholders such as `acme/widgets` and `octocat`.
- **Rules and ratchets**: See [docs/development.md](docs/development.md#develop) for repository lint rules, module boundaries, ratchets, and run traces. See [AGENTS.md](AGENTS.md) for who runs which checks in the workflow.

## How work flows

This repository uses its own workflow ([.github/apm.example.yml](.github/apm.example.yml), [states](workflow/spec/states.md)). `apm-flow init` writes the committed example and a local profile outside the checkout for personal settings; `.github/apm.yml` is never read. Change shared settings in `.github/apm.example.yml` through a PR.

- Open an issue from a form. It receives a type and `Triage`. A maintainer moves it to `Backlog` or `Ready`.
- A pull request closes its issue (`Closes #n`) and states how it was verified.
- Only maintainers give signals. Which signals count: [states](workflow/spec/states.md#3-maintainers-and-signals).

## Changing a skill safely

Skills and the verifier agent are installed into other people's agents. Users pick up changes with `apm-flow skills update`, and doctor tells them when they need to.

1. Edit the source in `skills/<name>/SKILL.md` or `agents/<name>.md`.
2. Keep the wording provider-neutral. Use `[<agent>]`, never a literal prefix, and put provider details into the adapters in `workflow/lib/providers/`.
3. If the change touches the protocol (states, markers, signals, the report envelope, the [routing table](workflow/spec/report.md#routing)), change `workflow/spec/` and the code constants in the same pull request. The routing table in `workflow/spec/report.md` is generated: paste `routingTable()` from `workflow/lib/report.mjs`, and regenerate `workflow/spec/report.schema.json` from `reportSchema()`. Tests fail until both match.
4. Mention every new `apm-flow` command in `CLI_COMMANDS` (`workflow/lib/lint.mjs`) and the help text.
5. Run `node bin/apm-flow.mjs lint` and the full suite (`apm-flow test`, or `npm test`).
6. Try it: `apm-flow skills install --provider <name> --scope project` in a scratch repository, then `apm-flow doctor`.
7. Update the relevant page in `docs/` and `workflow/spec/` for anything a user sees (commands, flags, config keys, skill behavior, the workflow, CI, install, release) in the same pull request.

## Release

**Local prereleases**: CI publishes no GitHub prerelease. Make a prerelease build on your computer with `node scripts/pack-main.mjs`. Version naming: [merge](workflow/spec/merge.md#6-local-prereleases). Installation: [docs/development.md](docs/development.md#release).

**Formal releases**: The policy (version choice, release PR, publish, retry) is in [merge](workflow/spec/merge.md#5-formal-releases). Steps for the release PR:

1. Run `npm version <x.y.z> --no-git-tag-version`. Never tag by hand: the Release workflow tags the merged version bump.
2. Move the `Unreleased` notes, and add the notable changes since the last formal release, under `## [<version>] - <date>` in `CHANGELOG.md`. The Release workflow fails without a `## [<version>]` section.
3. Review both READMEs for updates to capabilities, quick start or installation.

Rerun the Release workflow from Actions to retry a failed publish. Ordinary PRs skip `CHANGELOG.md` and the version bump. Users install with `npm i -g github:<owner>/apm#v<version>` or `paseo plugin install git:<owner>/apm --ref v<version>`.
