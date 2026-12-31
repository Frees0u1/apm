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

This repository uses its own workflow ([`.github/apm/config.yml`](.github/apm/config.yml), [states](workflow/spec/states.md)). Use `apm-flow migrate` for old files. `apm-flow init` writes the committed repository file. It also writes `settings.yml` and a machine profile outside the checkout for personal settings; `.github/apm.yml` is never read. Change shared settings in the repository file through a PR. Machine keys live in `settings.yml` and in the machine profiles ([configuration](docs/configuration.md)).

- Open an issue from a form. It receives a type and `Triage`. A maintainer moves it to `Backlog` or `Ready`.
- A pull request closes its issue (`Closes #n`) and states how it was verified.
- Only maintainers give signals. Which signals count: [states](workflow/spec/states.md#3-maintainers-and-signals).

## Process rules

Rules 1 to 3 come from the host overload incident of 2026-12-23 ([report](docs/reports/host-overload-2026-12-23.md)). Rule 4 comes from epic #2089. Each rule closes a gap that let a mistake through.

1. **A guard that stops or holds work has two tests.** A guard is a pause, a hold or a limit that acts on a measured host or runtime reading (load, memory, quota, rate). A fixed cap or a mutex has no such reading and is no guard here. A PR that adds or changes a guard has these tests:
   - One test uses readings that match real work on a normal host. The guard must not stop work.
   - One test shows that the guard lifts by itself when the cause is gone.

   The PR body names the source of the realistic values. Example: a guard on the load average must not use readings that are only over or under the limit. Normal work can keep the load average over the limit while the CPU is mostly idle.
2. **A time or a speed-up names the load.** A PR, issue or report that gives a measured time or speed-up as evidence (a set value, such as a timeout or an interval, is not one) states the host load at the time of the measurement. It gives the load average and the CPU busy share. It also gives the number of runs. A before and after comparison uses the same load. If the loads differ, the text says so and claims no saving.
3. **A hotfix merges after its review findings are fixed.** If the maintainer merges earlier on purpose, a follow-up issue lists each open finding before the merge. The PR links that issue. The engine already holds the merge of an engine PR while its reviewer findings are open. This rule covers a PR that the maintainer merges by hand.

4. **A user-visible change keeps backward compatibility.** Users exist, so an old config key, state layout, CLI flag, marker or skill contract keeps working. If it cannot, the change shows a warning that names the migration. A version or form that the kit cannot read safely still fails closed, and the message gives the reason and the fix. A PR that breaks an old form has the old path, the warning and a test with the old input. The PR body records each break.

The verifier and the reviewers check rules 1, 2 and 4 on the PRs they apply to ([apm-verifier](agents/apm-verifier.md)).

## Kit for All

Users install the kit into their own repositories. This repository is only one of them. Keep two kinds of text apart:

- **General user need**: behavior that users of any repository need. It belongs in the kit (`skills/`, `agents/`, `workflow/`, shipped docs).
- **APM development preference**: a path, a stack assumption or a command that only this repository uses. It stays local: in [`.github/apm/config.yml`](.github/apm/config.yml), in `docs/` or in the contributor files.

Rules for a change:

- Old workflows keep working ([process rule 4](#process-rules)).
- Experimental storage, computation and publication are off by default.
- A concern about a violation names concrete evidence: a file and line in a shipped file, or a command that a user would run. A general worry is not evidence.
- A dev-only test scans shipped text and rendered role prompts for repository-only commands and paths ([Portability checks](docs/skill-kit-maintenance.md#portability-checks)).
- The rule adds no approval step to ordinary work. Nobody asks for a maintainer decision only because of this rule.

How each role applies the rule:

| Role | Application |
|---|---|
| Intake (`apm-request`) | Write the request as a user need. Ask for a local preference as a repository setting, not as kit behavior. |
| Planning | Mark each file in the plan as shipped or local. Name a local fact as a config key, not as kit text. |
| Implementation | Read a repository fact from `apm-flow config`. Do not write it into a shipped file. |
| Review | Raise a finding only with the evidence named above. |
| Verification | Check the diff of shipped files for APM-only paths, stack assumptions and commands. Fail only with evidence. |
| Supervision | Treat a breach as a gap to file. Do not stop ordinary work for it. |
| Follow-up | Report a breach with its file and line. |
| Setup | Put machine and repository choices in the config files. Do not add them to the kit. |

**General change.** A shipped skill needs the check commands of a repository. The change reads `checks` from `apm-flow config`. It does not write a fixed `npm` command into the skill.

**Local exception.** The `client/**` screenshot capture stays in the `verification` entry of [`.github/apm/config.yml`](.github/apm/config.yml). Only this repository has that board client. The shipped lint ([`workflow/lib/lint.mjs`](workflow/lib/lint.mjs), `REPO_ONLY`) refuses such repository facts in shipped files.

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
