<p align="center">
  <strong>English</strong> | <a href="best-practices.zh-CN.md">简体中文</a>
</p>

# Best practices for repositories that use the APM kit

This page lists changes that you can make to your repository. The changes help APM agents in three ways: fewer merge conflicts, fewer failed handovers and lower token cost. Each practice gives its reason, its evidence and a check that you can run.

**About the figures.** All figures come from one repository: the APM repository itself, for 2026-12-07 to 2026-12-19. Your repository can give other values. Measure your own repository (section 5) before you act on a figure. Costs are API-equivalent. They do not predict subscription quota.

For the settings that this page names, see [configuration.md](configuration.md) and [workflow/spec/config.md](../workflow/spec/config.md).

## 1. Code layout for parallel agents

Several agents change your repository at the same time. Two changes to the same lines cause a conflict. The engine then sends a `sync-main` turn to the implementer. That turn costs tokens and time.

**Evidence.** From 2026-12-07 to 2026-12-19, 103 of 313 PRs needed at least one `sync-main` turn. There were 123 such turns. Three causes stood out:

- A shared pin list, `MAX_LINES_PINS` in `eslint.config.mjs`, that each PR edited: 17 of 123 turns.
- Large files with many changes: `client/Screen.tsx`, `workflow/lib/engine/tick.mjs` and `client/Apm.tsx`.
- Shared docs and specs that many PRs edited: 35 of 123 turns conflicted only in docs or specs (section 2).

Fixes in this repository: #1117 split `client/Screen.tsx`. #1121 split `workflow/lib/engine/tick.mjs`. Refactors in progress: #1128, #1129 and #1130.

**Practices.**

1. **Set a file-size limit.** Keep each file small and split by responsibility. The APM repository enforces a limit with the `apm/max-lines` rule (`eslint/rules/max-lines.mjs`, configured in `eslint.config.mjs`). Reason: a small file has fewer changes that overlap.
2. **Avoid central lists that every change edits.** Examples are pin lists, registries and long switch tables. Use one file for each item. Or use a list that the code derives. Reason: each PR that adds an item edits the same lines.
3. **Keep each test file next to its module.** Reason: a change to one module then edits only that module's test file.
4. **Keep cyclomatic complexity low.** The kit does not enforce this. Add the ESLint [`complexity`](https://eslint.org/docs/latest/rules/complexity) rule to your own configuration. Run ponytail-review on each refactor.
5. **Isolate tests from physical resources.** Tests must not open real ports, sockets or network connections. Tests must not leave state in the working tree ([#1124](https://github.com/Frees0u1/apm/issues/1124)). Reason: parallel agents share one machine, and leaked state breaks other runs.

**Checks you can run.**

- List the files that changed most: `git log --since="30 days ago" --name-only --pretty=format: | sort | uniq -c | sort -rn | head -20`.
- List the longest files: `git ls-files | xargs wc -l | sort -rn | head -20`.
- Look for a list that many PRs edit. It is a file with a high change count whose diffs add one line each.
- Run `npx eslint --rule '{"complexity":["warn",15]}' .` to see functions that exceed a complexity of 15.

## 2. Docs and specs

**Evidence.** 35 of 123 `sync-main` turns conflicted only in docs or specs (2026-12-07 to 2026-12-19). Many PRs edited the same pages.

**Practices.**

1. **Split a long page that many PRs change into one page for each topic.** Reason: two PRs on different topics then edit different files.
2. **Avoid a section that every PR appends to.** Examples are a changelog, a list of recent changes and a table of all features. Reason: all appended lines meet at the same place. If you need such a list, let a maintainer update it at release time. The APM repository updates `CHANGELOG.md` only for a formal release ([workflow/spec/merge.md](../workflow/spec/merge.md#5-formal-releases)).
3. **Put each fact in one place.** Link to it from other pages. Reason: a fact that appears in five pages needs five edits, and each edit can conflict.

**Checks you can run.**

- List the docs that changed most: `git log --since="30 days ago" --name-only --pretty=format: -- docs | sort | uniq -c | sort -rn | head -10`.
- Count the PRs that touched your top doc: `git log --since="30 days ago" --oneline -- <file> | wc -l`.

## 3. Repository instructions and the shared prefix

Claude sessions cache the start of their context. The start holds the system prompt, the tools and the repository instructions (`AGENTS.md`, `CLAUDE.md`) and the skills. This part is the shared prefix. A change to the shared prefix makes every session miss the cache once. The session then writes the whole prefix again.

**Evidence.** A change to the shared prefix made every session miss the cache once on 2026-12-13.

**Practices.**

1. **Keep `AGENTS.md`, `CLAUDE.md` and the skills short and stable.** Put detail in `docs/` or `workflow/spec/`. An agent reads those pages only when it needs them.
2. **Batch changes to the shared prefix.** Make one larger change instead of many small ones. Reason: each change costs one cache write in each new session.
3. **Do not put values that change into the shared prefix.** Examples are dates, run numbers and lists of open issues.

**Check you can run.** Count the changes to your instruction files: `git log --since="30 days ago" --oneline -- AGENTS.md CLAUDE.md`. A high count means many cache writes.

## 4. Handover quality

An implementer hands a PR to the maintainer. The verifier then checks the handover. A handover that lacks evidence fails and costs another turn.

**Evidence.** 45 of 138 verifier runs after `sync-main` failed, mostly for handover paperwork (2026-12-07 to 2026-12-19). The fix is #1116: the `sync-main` turn now tells the implementer the merge-handover rules.

**Practices.**

1. **Configure `checks`.** Set the keys `typecheck`, `lint` and the like in `.github/apm.example.yml`. The implementer runs each one before each push and lists the result in the PR body. Run `apm-flow init --propose` to get a proposal for your stack ([setup.md](setup.md#manual-setup-and-stack-checks)). In a repository with more than one stack, give each folder its own checks with `paths`, for example `web-test: {command: npm --prefix demos/web test, paths: ["demos/web/**"]}`. The implementer runs such a check only when the change touches the folder, and `apm-flow artifacts <pr>` lists the check when the PR body does not name it.
2. **Set `commands.test`.** The implementer runs the full suite before each handover. CI runs it too. The kit has no default for this command. When it is empty, the implementer skips the full suite with a warning, and `apm-flow doctor` warns until you set it.
3. **Set `commands.setup`** (for example `npm ci`). A fresh worktree then installs its dependencies before the first test.
4. **Configure `verification` entries** for paths that need an artifact. Each entry names the paths, the artifact and the command that makes it. `apm-flow artifacts <pr>` lists the artifacts that a PR lacks.
5. **Know the merge-handover rules.** After a `sync-main` turn, the PR body needs three items. First, a Self-review entry whose range ends at the merge head, with the `git show --remerge-diff` result. Second, the full suite on the merge head. Third, Verification artifacts for that head ([workflow/spec/merge.md](../workflow/spec/merge.md#2-the-merge)).

**Checks you can run.**

- Run `apm-flow doctor`. The `checks.resolve` and `checks.ci` lines show checks that do not run locally or in CI.
- Run `apm-flow artifacts <pr>` and `apm-flow corrections <pr>` on a PR.
- Measure the handover failures: `apm-flow stats --quality` reads the verifier fail reasons from GitHub (section 5).

## 5. Operations

**Concurrency.** `dispatch.capacity` sets how many agents of each role run at once. `dispatch.maxOpenIssues` limits the issues that hold a bound implementer. More implementers raise the number of overlapping changes, and so the number of conflicts. Raise the limits in steps. Compare the `sync-main` count before and after each step. Run `apm-flow stats --flow --since <date>` to get that count.

**Manual and Backlog.** The `Manual` label stops automatic dispatch, verification and merge for an issue. Use it for work that you do by hand, or the engine can do the same work twice. The `Backlog` label marks work that the engine may schedule later. Use it for work that is not urgent ([workflow/spec/labels.md](../workflow/spec/labels.md)).

**Idle gaps and the cache.** Claude writes the cache with a 1-hour TTL. A resumed turn after a gap of less than 1 hour reads its prefix from the cache. After a gap of 1 hour or more, the session writes the whole context again. The median was about 157k tokens (2026-12-07 to 2026-12-19). A new session writes about 31k tokens. Reduce long gaps. For example, answer decision cards soon, and do not park a PR for hours between a handover and its approval.

**Measure your repository.** The script `scripts/context-experiment.mjs` reads the engine runs and the Claude Code transcripts on your machine. It keeps only derived counts. Run these commands:

```sh
node scripts/context-experiment.mjs init PROFILE FROM TO SINCE
node scripts/context-experiment.mjs report
```

The advisory handover preflight (`handoverPreflight`) is enabled by default after the #1373 study, while `promptLayoutExperiment` is retired (see [the experiment report](reports/context-experiment-handover-and-layout.md)). The `handover` report inspects historical experiment-tagged runs. For ongoing monitoring, use `apm-flow stats --quality` for verifier fail reasons and `apm-flow stats --flow` for turns by kind ([running-agents.md](running-agents.md#flow-metrics)).

For the options, see [development.md](development.md#measuring-claude-implementer-context-costs) and [workflow/spec/context-experiment.md](../workflow/spec/context-experiment.md).

**Find the hot spots.** A high share of PRs with a `sync-main` turn points to the hot spots in sections 1 and 2. Run `apm-flow stats --flow --since <date>`. It reports implementer turns by kind for each PR, including `sync-main`.

## 6. The host of the engine

The engine, its agents and their test runs share one computer. An overloaded host makes every run slow, and it can stop the engine. These practices come from the [incident report of 2026-12-23](reports/host-overload-2026-12-23.md).

**Practices.**

1. **Keep high-volume writes out of observed folders, and make fewer events.** Paseo observes each worktree for file changes. Tests, builds and caches that write many files must write outside the worktree, for example in the system temporary folder. A folder outside the worktree keeps the events from the Paseo observer and the IDE watchers only. `fseventsd` still processes every event on the volume. So also make fewer events, for example with an empty git template (`init.templateDir`) in test fixtures. The APM test setup does both (`test/setup.mjs`). Reason: one test run inside a worktree made about 345,000 file events, and the system file event service grew to 15.9 GB.
2. **Keep the host load guard on.** Leave `engine.hostLoad.enabled` on. The main limit is the CPU busy share (`maxCpuPercent`, default 85). The load average is only a coarse second limit. Do not set `maxLoadPerCore` low: a test run starts many short processes and raises the load average on a CPU that is not full. See [configuration.md](configuration.md).
3. **Make every guard recover by itself, and let it tell you.** A guard that stops work must lift when the cause is gone, and it must tell the maintainer when it holds for a long time. Test it with a realistic reading before you turn it on.
4. **Install the report job.** `schedule.jobs: [report]` checks the engine from outside the plugin. When the engine has not ticked for 10 minutes, it loads the plugin again and tells you.
5. **Rotate the logs of the agent host.** A daemon log that grows with repeated lines fills the disk and hides the useful lines.
6. **Check the engine after each upgrade of the agent host.** Run `apm-flow doctor` and look at the time of the last tick. A new version can change how clients connect.
7. **Measure before and after, under the same load.** On a loaded host, one process start can take ten times longer than on a quiet one. Compare two measurements only when the load is the same.
8. **In a worktree with linked dependencies, add files by name.** Do not use `git add -A`. The repository `.gitignore` must ignore a link named `node_modules` too: the form `node_modules/` ignores a folder only.

**Checks you can run.**

- `apm-flow doctor`: the `engine` check gives the time of the last tick. `host.dns` fails when the daemon has no name resolution.
- `apm-flow doctor`: `host.fseventsd` warns when the file event daemon `fseventsd` uses more than `engine.hostLoad.fseventsdMaxMB` (default 1024) of memory. The board shows the same warning as a chip. The daemon does not recover by itself. Run `sudo killall fseventsd`. It needs root, so you run it. macOS starts the daemon again at once.
- `apm-flow runtime ls`: a `host:` pause gives its reason and the measured values.
- `git ls-files node_modules`: the output must be empty.

## 7. Self-check list

| # | Question | Command or metric |
|---|---|---|
| 1 | Is any file longer than your limit? | `git ls-files \| xargs wc -l \| sort -rn \| head -20` |
| 2 | Does one file change in most PRs? | `git log --since="30 days ago" --name-only --pretty=format: \| sort \| uniq -c \| sort -rn \| head -20` |
| 3 | Which functions exceed a complexity of 15? | `npx eslint --rule '{"complexity":["warn",15]}' .` |
| 4 | Does one doc page change in many PRs? | `git log --since="30 days ago" --name-only --pretty=format: -- docs \| sort \| uniq -c \| sort -rn \| head -10` |
| 5 | How often do the instruction files change? | `git log --since="30 days ago" --oneline -- AGENTS.md CLAUDE.md` |
| 6 | Do the `checks` run locally and in CI? | `apm-flow doctor` (`checks.resolve`, `checks.ci`) |
| 7 | Does `commands.setup` have a value? | `apm-flow config` (look for `commands.setup`) |
| 8 | Does a PR lack artifacts or corrections rows? | `apm-flow artifacts <pr>` and `apm-flow corrections <pr>` |
| 9 | Why do verifier runs fail? | `apm-flow stats --quality` |
| 10 | Are the concurrency limits right for your conflict rate? | `dispatch.capacity` and `dispatch.maxOpenIssues` in `apm-flow config`, against the `sync-main` count from `apm-flow stats --flow --since <date>` |
| 11 | Does the engine tick, and is the host under its limits? | `apm-flow doctor` (`engine`), `apm-flow runtime ls` (a `host:` pause) |
| 12 | Is `node_modules` tracked? | `git ls-files node_modules` (must be empty) |
