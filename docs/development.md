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
npm run lint                # ESLint over every source directory (eslint.config.mjs)
node bin/apm-flow.mjs lint  # skills and agents, not ESLint; `npm run lint:skills` runs the same check
npm run state-chart         # the issue lifecycle chart: workflow/spec/states.md against the code (`-- --out <file>` writes it)
paseo plugin install ./     # the board, from this directory
paseo plugin reload apm     # after edits
```

**Lifecycle.** `test/lifecycle.test.ts` keeps the `stateDiagram-v2` block in `workflow/spec/states.md` and the code's issue state moves in step (`workflow/lib/lifecycle.mjs`): the board's `BOARD_TRANSITIONS` in `shared/contracts.ts` plus `ENGINE_MOVES`, a table with one entry per place that sets an issue's state. Each such `setState(…, STATES, …)` call carries a `// lifecycle: <id>` tag naming its entry, and the test fails on an untagged call, an unknown id or an entry no call uses. A lifecycle change updates the diagram, the table and the tag together; `npm run state-chart` draws both sides with each edge marked, and is the review artifact for it.

`npm run lint` also enforces the repository's own constraints (the last section of `eslint.config.mjs`): every Node built-in import carries the `node:` prefix; `shared/` imports no Node built-in (static, dynamic or `require`), because Paseo bundles it for the client; `client/` imports no `child_process`, `net`, `http`, `https`, `dgram` or `tls`; `test/` imports no `net`, `http`, `https`, `dgram`, `tls` or `http2` as a value (`import type` is fine); library code (`workflow/lib`, `server`, `shared`, `client`, `index.*`) has no `console.log`; and `client/`, `server/`, `shared/` and `index.*` derive no path from `import.meta.dirname`, `.filename` or `.url`, except as the argument of `moduleDir(...)`. Flat config does not merge a rule's options across blocks, so each block there composes its full option list; a new restriction goes into that composition, not into a separate block. The one constraint that stays a test is `test/plugin-boundary.test.ts`: a relative import must not leave `client/`, `server/` or `shared/`, which no core rule can resolve. Two rules of the repository's own plugin (`eslint/rules/`) keep comments honest: `apm/no-issue-refs` refuses an issue reference such as `#123` in a comment in every source file (history belongs in the commit message and the PR; put a format example in backticks), and `apm/disable-needs-reason` refuses an `eslint-disable` directive without ` -- <reason>` everywhere. `test/lint-ratchet.test.mjs` also caps the number of directives (lower its `BASELINE` when you remove one).

**Module boundaries in `workflow/lib`.** Two boundaries are lint errors (blocks `constraints: engine backends` and `constraints: pure broker, policy and provider adapters` in `eslint.config.mjs`; `test/lint-rules.test.mjs` plants an offending and a compliant example of each). First, a file under `workflow/lib/engine/backends/` imports nothing from `workflow/lib/engine/` except `../models.mjs` (a path further up, such as `server/paseo-connect.mjs`, is not restricted). Second, `workflow/lib/broker.mjs`, `workflow/lib/policy.mjs` and everything under `workflow/lib/providers/` do no IO: they import no `node:fs`, `node:child_process` or `node:os` and use no `process`. The caller reads the host facts and passes them in: `hostContext(repo)` in `workflow/lib/engine/permissions.mjs` returns `{ home, defaultBranch, binExists }` for the broker's `ctx`, and `placeholderValues` (`agysettings.mjs`) carries `home` for the compiler's `vars`. Only the direct imports of those files are checked, not what their own imports pull in. Fix the cause (move the read to the caller); do not add an `eslint-disable`.

**No silent catch.** A `catch` block with no statement (a comment alone does not count) is a lint error in every linted directory (the local rule `apm/no-silent-catch` in `eslint.config.mjs`, its own rule ID so a recorded catch cannot absorb a `console.log` or `import.meta` violation in the same file). Fix the root cause: handle the error or rethrow it. When swallowing it really is right, call `ignore("why", e)` from `shared/ignore.mjs`: the reason must be a non-empty string, and the helper writes it to stderr only when `APM_DEBUG` is set. It imports no Node module, so `shared/`, `client/` and the kit all load it. `no-empty` no longer allows empty catches (`allowEmptyCatch` is gone).

**No timers in the engine.** In `workflow/lib/engine/**`, `setTimeout`, `setInterval`, `setImmediate`, `Atomics.wait` and imports of `node:timers` or `node:timers/promises` are lint errors. Return and let the engine host (`server/engine-host.ts`) tick again; the only wait is the lock retry in `locked()` (`workflow/lib/engine/store.mjs`), exempt by its function name.

**No provider branch.** In `workflow/**/*.mjs` and `bin/**/*.mjs` (not `workflow/lib/providers/**` and not `workflow/lib/providers.mjs`, the registry's command, tier and model table), `apm/no-provider-branch` fails any branch keyed by a literal provider name (the ids in `PROVIDER_IDS`): `===`, `!==`, `==`, `!=` against the literal, `case "<id>":`, `x["<id>"]` and `x.<id>`, `"<id>" in x`, `.includes`/`.has`/`.indexOf("<id>")`, and an object or array literal with two or more provider-id keys or elements (a `Map` of `[id, value]` pairs included). Add the fact to the provider's adapter in `workflow/lib/providers/` and read it through `providerFor(id)`. `client/`, `server/`, `shared/`, `scripts/` and `test/` are not linted by it.

**One settings writer.** A provider's settings file has one writer: `confineWorktree` (`workflow/lib/engine/confine.mjs`) writes `<provider>/settings.local.json`, through its exported `updateLocalSettings` (which `apm-flow identity session` also uses for `env.PATH`; a file that is not valid JSON is never overwritten), and `workflow/lib/hooks.mjs` writes the hook `settings.json`. In `workflow/`, `bin/`, `server/`, `shared/` and `scripts/` (not `workflow/lib/providers/**`, `workflow/lib/providers.mjs`, `confine.mjs` and `hooks.mjs`; `test/` is not linted by it), `apm/no-settings-path` fails a string or template part holding a `settings.json` or `settings.local.json` path segment (`agy-settings.json` is not one). Read the path from the adapter (`providerFor(id).localProfile`, `resolveProvider(...).hookSettings`). It has no suppressions.

**Suppression ratchet.** `eslint-suppressions.json` (ESLint bulk suppressions, applied by the CLI automatically) records violations that existed when a rule landed. It holds no catch today: every former silent catch is an `ignore("why", e)` call or handles the error. It holds only `apm/no-provider-branch` sites, which shrink as they move into adapters (what is left sits in `mcp.mjs`). A new empty catch fails, and so does a stale entry: after removing violations, run `npx eslint . --prune-suppressions` and commit the smaller file. Never raise a count or run `--suppress-all` to make lint pass. `test/lint-rules.test.mjs` pins the rule per directory and the ratchet (recorded site passes, new site fails, stale entry fails). There is no `workflow/spec` page for the repository's own lint rules, so this section is the specification.

**File-size ratchet.** `apm/max-lines` fails any source file (everything linted except `test/`, which has no limit) longer than 1000 lines, counted as `wc -l` does. The fix is to split the file by responsibility into smaller modules, never to compress code to fit. Five files were over the limit when the rule landed and are pinned at their length in `MAX_LINES_PINS` in `eslint.config.mjs`; a pinned file may not grow. A pin only goes down: lower it in the same change that shrinks the file, and delete it once the file is under 1000 lines. Never raise a pin. `test/lint-rules.test.mjs` fails on a pin above its file's real length, on a pin for a missing file, and on a pin that is no longer needed.

**Skill-size ratchet.** `apm-flow lint` (`npm run lint:skills`) fails when the lines of every `skills/*/SKILL.md` plus every `agents/*.md` exceed `TOTAL_LINES_LIMIT` in `workflow/lib/lint.mjs`. A skill or agent line must need judgment: a rule that a check enforces (`.gitignore`, a lint rule, `FORBIDDEN` and `rules.gaps`, `apm-flow corrections`) is deleted and the check named in the PR, and a rule that applies to several roles is written in full in one place and pointed to from the others. Lower the pin in the change that shrinks the text; never raise it. `test/skills-line-ratchet.test.mjs` plants an over-limit fixture.

In `client/` the `react-hooks` rules `rules-of-hooks`, `exhaustive-deps` and `refs` are errors. `refs` means no ref is read or written during render: create an `Animated.Value` with `useAnimatedValue` (`client/motion.ts`), sync a ref that handlers read from `useLayoutEffect`, and keep a value the render needs in state. `purity` means no `Date.now()` (or other impure call) during render: read the clock with `useNow(intervalMs)` (`client/useNow.ts`, 30 s by default, 1000 for a countdown, `null` to stop ticking) and use `nowMs()` in an event handler that needs a fresh reading. `set-state-in-effect` means an effect body does not set state synchronously: derive the value during render, move the reset into the event that causes it, or adjust state during render by comparing with the previous value (`if (prev !== value) { setPrev(value); … }`). Effects that set state inside a timer, a promise or a subscription are fine. The two remaining `eslint-disable` lines for these rules in `client/Screen.tsx` carry their reason.

**Run trace.** `npm run trace` runs five fixed scenarios through the engine `tick` on the memory backend, with a fixed clock and a fixed run-id sequence (`setIdSource` in `workflow/lib/engine/store.mjs`, set only by the trace and its test), and writes one JSON line per tick to `.apm/tmp/trace/trace.jsonl`: the events in (the step and the snapshot's issues), the state (runs, bindings, queue, decisions, signals, stalls, keys sorted) and the events out (the new `events/<day>.jsonl` lines, what the backend was sent and called, the confinement file written). The scenarios are an implementer start and handover (with a permission wait), a verifier pass, a verifier fail (the implementer gets the next turn), the broker's decisions (allow, deny, escalate) and a worktree confinement (`run.confine` and the provider settings written). The temp folder and process ids are normalised, so the same tree gives the same bytes. `test/workflow-engine-trace.test.mjs` runs the scenarios twice, asserts the bytes are equal and equal to the saved copy `test/fixtures/engine-trace.jsonl`; a change in engine behavior changes that file, and `npm run trace -- --update` rewrites it (review the diff: it is the artifact). `npm run trace -- --ref origin/main [--out <dir>]` also traces the ref's `workflow/` and `shared/` (extracted with `git archive`) and writes `trace.base.jsonl` and their `trace.diff`; a ref that predates the id source says it cannot produce a trace. The `verification` entry in `.github/apm.example.yml` asks a PR that touches `workflow/lib/engine/**` or `workflow/lib/broker.mjs` to show that diff.

People working here run the commands above. Of the in-flow APM agents only the implementer does, in its worktree (typecheck, `npm run lint` and related tests before each push, the full suite before each handover); every other role reads GitHub CI on the PR. `test/setup.mjs` keeps the suite sandbox-safe: temporary files under a fresh `.apm/tmp/test-*` folder, an empty git config of its own, and fresh APM config and state homes ([permissions.md](../workflow/spec/permissions.md) section 1a).

Layout:

- `shared/contracts.ts`: RPCs, plugin settings, the workflow schema.
- `server/`: gh calls and per-repository workflow resolution; `logic.ts` holds the pure parts.
- `client/`: the screen.
- `bin/` and `workflow/`: the CLI, its library, specs and templates.
- `skills/` and `agents/`: the kit's skills and agents.
- `docs/`: design specs, reports, and brand/README assets (`docs/assets/`, `docs/assets/brand/`).

CI runs typecheck, tests, lint, and a Git-source board install check (`.github/scripts/plugin-git-install.sh`, installing the PR or `main` revision into a throwaway Paseo daemon and asserting the `apm` plugin reaches `running`) on every pull request and push to `main`. `apm-flow labels check` audits the repository's live issues and labels on main, daily and on demand. Its findings are warnings and do not block the CI result, so an untyped or otherwise noncompliant issue elsewhere does not turn a PR red.

## Measuring Claude implementer context costs

Run this local experiment from the repository root. It uses existing Claude Code transcripts and engine run records. It never starts a job, switches a profile or sends logs elsewhere. Leave transcript retention enabled until the report is generated.

### Prepare once

Choose a completed baseline window and a non-overlapping observation start. Use timestamps with explicit UTC offsets. For example, to compare a profile transition against subsequent normal work, use the transition time, end of the initial workload and the same end as the observation start.

```sh
node scripts/context-experiment.mjs init PROFILE FROM TO SINCE
```

The command freezes an exclusive local snapshot at `.apm/context-experiment/baseline.json`. A second initialization refuses to overwrite it. For another study, pass the same unique name to both commands. Each study has its own baseline and latest comparison under `.apm/context-experiment/studies/NAME/`. Omitting the name keeps the original experiment accessible.

```sh
node scripts/context-experiment.mjs init PROFILE FROM TO SINCE --name stable-prefix
node scripts/context-experiment.mjs report --name stable-prefix
```

Choose one intervention per study. A later study can reuse the same historical window while the source logs exist. This tool matches the same profile, provider and effort and prices Sonnet 5.5 parent requests only. Runs of other providers are counted per provider in the report but carry no cost, because their logs have no comparable cache accounting. Cross-model comparisons require separate pricing and matching rules.

### Observe

Keep the same account, profile, model and effort where possible. Use routine work with no duplicate dispatch. The first observation tests whether the high initial writes recur under a stable profile. Do not change prompts or compress sessions during this observation. Record any unavoidable account, version or profile changes separately.

```sh
node scripts/context-experiment.mjs report
```

Run this on demand after normal turns finish. The report is regenerated from existing logs, so no watcher is needed. The latest rows, matched groups and summary are in `.apm/context-experiment/comparison.json`. Keep these files local. Missing and incomplete turns are flagged. A zero matched count means there is no comparison yet.

Compare first-request cache writes alongside reads, cost per turn, verifier outcomes and follow-up counts. Inspect excluded rows and small samples before interpreting changes. The model can do different amounts of work even in the same phase. An hour between messages is a grouping heuristic. It does not reveal individual cache entry lifetimes. A change in this observational comparison cannot establish a cause.

See the [measurement specification](../workflow/spec/context-experiment.md).

## Release

**CI prereleases.** Once typecheck, tests, lint and the Git-source install check pass on an ordinary merge to `main`, CI publishes a GitHub prerelease tagged `vX.Y.Z.<github.run_number>.<short-hash>` using the merged commit’s `package.json` version. For example, `v1.2.4.128.0211f54` includes the npm archive `apm-1.2.4-ci.128.g0211f54.tgz`. Download the archive from the release and run `npm install -g <archive>` for the CLI, or install the board from Git with `paseo plugin install git:<owner>/apm --ref <tag>`. Rerunning the original CI run keeps the same tag and resumes any draft. Local packing with `node scripts/pack-main.mjs` still uses the commit count when there is no CI run number, as `<base>-<count>.<short hash>` (for example `0.7.1-31.68ec121`).

**Formal version selection.** Start from `0.6.0` and take the next patch in the latest released series by default. Reserve a minor bump for substantial changes. The GitHub repository owner approves the release PR with the exact review body `/release-minor X.Y.0`. PR CI checks the version sequence, and the Release workflow checks the owner’s authorization. A major bump requires changing the [release policy](../workflow/spec/merge.md#5-formal-releases).

**Formal release.** Bump the npm version and summarize notable changes since the last formal release under `## [<version>] - <date>` in `CHANGELOG.md`. When the PR merges, the Release workflow verifies the resolved release commit installs from Git and reaches `running` in a throwaway Paseo daemon. It then tags `v<version>` and publishes a GitHub Release with that section. Install the CLI with `npm i -g github:<owner>/apm#v<version>` or the board with `paseo plugin install git:<owner>/apm --ref v<version>`. Never tag by hand. See [Contributing](../CONTRIBUTING.md#release).

**Documentation.** Update the relevant page in `docs/` and `workflow/spec/` when a PR changes user-visible behavior. Write the changelog for an explicitly requested formal release. Review both READMEs during that release for high-level updates. See [AGENTS.md](../AGENTS.md).

See [CONTRIBUTING.md](../CONTRIBUTING.md), [SECURITY.md](../SECURITY.md) and [CHANGELOG.md](../CHANGELOG.md). The design record is [docs/workflow-kit-plan.md](workflow-kit-plan.md).
