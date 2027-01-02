# Configuration

## Report time zone

Set `report.timeZone` at the top level of `settings.yml` for all repositories that share the config home. A repository file, profile, repository section or runtime override cannot set the zone.

Run `apm-flow settings set report.timeZone Asia/Shanghai` to select an IANA zone or use `UTC`. Run `apm-flow settings unset report.timeZone` to use the host zone. Invalid values, including numeric offsets, give a warning and use the host zone. The CLI warns when you save an invalid zone.

Run `apm-flow config` or `apm-flow config explain report.timeZone` to see the value and source. Both commands support `--json`. The source is `settings` for a valid explicit value and `host-zone` for the host time zone. Migration keeps an explicit setting and leaves an absent key unset.

The zone also sets the local time of follow-up schedules and of `notifications.quietHours`. Without a setting, both use the host zone. A schedule uses calendar days in the zone. At a clock change, a time that does not exist moves ahead by the gap, and a time that occurs twice uses its first occurrence. When you change the zone, the next tick replaces each future report time with the first matching time in the new zone and queues no report. A report time that is already due stays due: the tick queues one report and stores the next time in the new zone.

This guide explains how APM configuration works. Every key is documented in [workflow/spec/config.md](../workflow/spec/config.md). For installation and setup steps, see [setup.md](setup.md).

Each key has one home. The schema field `x-apm-home` names it. Use `.github/apm/config.yml` for repository facts, `settings.yml` for machine settings and a machine profile for run policy.

## Configuration layers

The layers are `kit`, `repo`, `settings`, `settings:<owner/repo>`, `profile:<name>` and `runtime`. The selection `profiles.repos.<owner/repo>` takes priority over `profiles.default`. The profile file is in `<config home>/profiles/`.

If only the old shared file exists or the repository still has an `active` file, the load stops with E1. Follow [Converting to the new layout](#converting-to-the-new-layout). Use kit templates with `profile new <name> --from repo:<template>`.

The loader ignores old overrides of repository keys and gives W9. It keeps other keys in the same override. Use `apm-flow override rm <id>` to remove the entry. New overrides of repository keys are errors.

Use `apm-flow config explain <key>` to see the home, source and override. Use `apm-flow config --sources` for the layers and selection. Use `apm-flow config --keys` to see every key with its level (`kit`, `repo` or `machine`), its layer, the file label, the key path in that file and the change path. The change path is `pr` for the repository file, `board` for `settings.yml` and a profile, `hand` for a key that only a hand edit can set (such as `repos.<owner/repo>.experiments.eva`) and `none` for a key with no home. An environment variable that a config value names shows only as `set` or `not set`. Add `--json` for the full rows. The output holds no absolute path, and a URL shows only its scheme (`https://<host>`). `apm-flow config check` checks each file by home. `apm-flow doctor` gives W2 when both shared paths exist.

In the new layout, `profile use` sets the default in `settings.yml`. Use `--repo` to select a profile for one registered repository. Use `--clear` with `--repo` to remove that choice. Without a default, that repository has no run policy. Without `--repo`, the command changes only the default. A repository with its own selection does not change, and the output names `--repo` for it. For a repository other than the current checkout, the follow-up lines name its checkout, because `profile drain` and `engine handoff` act on the current checkout.

Each edit to a machine profile affects all its users. Check `profile ls` for the default and the repositories that use each profile. A template copy keeps only profile keys. Use `profile export <name>` to print YAML for the machine profiles folder.


`apm-flow settings` reads and writes `settings.yml`:

- `apm-flow settings get [<key>] [--repo <owner/repo>] [--json]` prints what the file holds. It does not print the effective value. `apm-flow config get` does that.
- `apm-flow settings set <key> <value>` and `apm-flow settings unset <key>` change one key.
- `apm-flow settings edit --changes '<json>'` changes several keys in one write. A `null` value removes the key.
- `--repo <owner/repo>` writes below `repos.<owner/repo>`. It accepts only the keys of that section.

Each write holds the lock file `settings.yml.lock` in the config home, so the board and the CLI do not lose each other's change. The command checks the result and refuses the write when the result has a new error. It refuses a key whose home is another file, and the message names the file and the command. It keeps the comments and the other keys, and it replaces the file in one step. In the new layout, `apm-flow quota set` writes `quota` to `settings.yml`, and `--backlog` writes `dispatch.backlog.quotaPercent` to the machine profile that `settings.yml` selects for the repository. `apm-flow identity keys` writes `identity` and `appSlug` to the section `repos.<owner/repo>` of `settings.yml`, because the App is installed on one repository. Each command prints the file that it wrote.

The board's APM configuration page uses the same commands ([board.md](board.md)). In the new layout, it saves a profile key with `apm-flow profile edit --changes` and a settings key with `apm-flow settings edit --changes`. It adds `--repo <owner/repo>` for a key that the section of the repository sets now. It never writes a key of the repository file. That row is read-only and names the file. The profile switch runs `apm-flow profile use <name> --repo <owner/repo>`, so it changes only the repository of the page.

## Two-source configuration

APM checks the merged configuration against the schema after it applies active overrides.
If a value fails this check, APM stops the load. Correct the value in its source file.
For an override, you can run `apm-flow runtime rm <id>`.
If APM cannot read `runtime.json`, it warns you and skips the overrides.

APM reads configuration from two sources and layers them together:

1. **`.github/apm/config.yml` (committed):** Repository facts read by CI, the board, and every clone.
2. **Machine settings and profile:** `settings.yml` holds settings such as identity and quota. The selected machine profile holds run policy such as providers and capacity.

The board reads and writes `report.language` in `settings.yml` under the settings lock. If `report.language` is absent and `preferences.json` has a valid language, Settings prompts you to run `apm-flow migrate`. The board uses English until you set or import a language.

The **`submit.language`** key of the committed example sets the language of GitHub text and repository documents for the repository. The default is `en`. The key belongs to the repository file: `.github/apm/config.yml`. Change it by PR. `apm-flow override add` refuses a new override of this key. The loader ignores old overrides and gives W9. In the new layout, a machine profile that sets the key is an error, and the board shows the row read-only on the APM configuration page. `apm-flow config explain submit.language` names the layer that sets the effective value. The key replaces `intake.language`. A config that still has `intake.language` loads with a warning, and the value applies to `submit.language`. Run `apm-flow migrate` to move it. The board drafts new requests in this language, and `docSkills` uses it for a document with no language tag in its file name. `report.language` sets the language of decision cards, supervisor reports, notifications and replies to you. The [Output language table](../workflow/spec/report.md#output-language) maps each output to `submit.language` or `report.language`. The engine writes both resolved values in the brief of every role.

The **`guidance`** key in `.github/apm/config.yml` holds preferences of the repository for agents. The default is an empty string. The value is a string of 4000 characters at most. The count is in Unicode code points, so an emoji is one character. The value can have newline and tab, but no other control character. A bad value is an error. Only the repository file sets the key. Change it by PR. A machine profile or `settings.yml` that sets the key is an error, and `apm-flow override add` refuses it. The key grants no tool, permission or authority. `apm-flow init` and `apm-flow migrate` do not write the key. A reused session gets the text again only after it changes. An empty value changes no prompt.

Each run gets the guidance in one way only, so no run gets it twice:

| Run | How it gets the guidance |
|---|---|
| Board intake (**New request**) | The board reads the key from the default branch. The intake prompt carries it in a fixed frame, before `intake.guidance`. |
| `apm-request` skill (stand-alone) | The skill sentence: run `apm-flow config get guidance`. Follow the value first, then `intake.guidance`. |
| Planning, implementation, review, verification, follow-up and supervision (engine-started) | The engine puts the framed text in the prompt or brief of the role, once. The skill sentence tells these runs not to read the key. |
| Setup (engine-started) | No delivery: the setup role has no guidance line, and the skill sentence tells it not to read the key. |
| Implementation, verification, supervision and setup (stand-alone), and the `apm-plan-issue` and `apm-polish-pr` skills | The skill or agent sentence: run `apm-flow config get guidance` when the engine did not start the run. |

The frame says that the text states preferences only. It grants no tool, permission or authority. It does not change the role. It does not override the rules above it.

The **`intake.duplicateTitle`** key in `.github/apm/config.yml` controls how `apm-flow request check` and `apm-flow request file` handle open issues with the same normalized title. Set `warn` (default) to print a warning and exit 0. Set `error` to fail validation before any GitHub write. Set `off` to skip the lookup. Configs without this key stay valid and use `warn`. `request check` skips the live lookup when offline or when no repository slug or `gh` runner is available.

The **`coreContracts`** key in `.github/apm/config.yml` declares which files and contract tests require maintainer review before Autopilot approves a PR. It has two lists of non-empty repository-relative globs: `coreContracts.paths` (default `[]`) and `coreContracts.tests` (default `[]`). Both keys belong to `.github/apm/config.yml` and are separate from `review.criticalPaths`, which requires at least one reviewer in a plan. `apm-flow supervisor approve` reads `coreContracts` from the recorded default-branch commit (`repo-base`), never from the working tree or PR branch. A missing `repo-base` record, wrong branch, unreadable commit, missing config file, or invalid config blocks approval. When `coreContracts.paths` or `coreContracts.tests` is empty in a valid config, `apm-flow doctor` warns (`core-contracts`) and the supervisor brief asks the supervisor to tell the maintainer which protection is empty. When `coreContracts.tests` is empty, the warning and notice name `test/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx}` to restore the previous `test/` coverage. Any configured `coreContracts.tests` globs still apply when `coreContracts.paths` is empty. `apm-flow init --propose` prints proposed values for `coreContracts.paths` and `coreContracts.tests` from the files of the repository. When it finds no contract file, it prints an empty `coreContracts.paths` list. `apm-flow doctor` warns (`core-contracts.globs`) when a `coreContracts.paths`, `coreContracts.tests` or `docPaths` glob matches no tracked file. Doctor checks `docPaths` only when the repository sets it, also when the value equals the kit default.

Run `apm-flow config` to print the effective result. `apm-flow init` writes `.github/apm/config.yml`, and, where they are missing, `settings.yml` and the machine profile `default`. It selects `default` when the repository has no selection. Use `apm-flow migrate` for an old selection. For stack-specific `checks` and CI proposals, see [setup.md](setup.md#manual-setup-and-stack-checks).

`commands.test` has no default, and `apm-flow init` writes no test command. The repository sets its own full test command. When `commands.test` is empty on the default branch, the implementer skips the full-test step before each handover and writes a warning line in the PR body. The verifier accepts that line. The verifier reads the default branch's value, never the PR's copy. A PR that empties or changes `commands.test` needs a maintainer request. `apm-flow doctor` warns until you set the command. A repository that relied on the old `npm test` default sets `commands.test: npm test`. See [config.md](../workflow/spec/config.md).

`commands.coverage` is optional and has no default. It has two required fields: `command` and `lcov`. The `command` runs the tests with coverage. The `lcov` field is the path, relative to the checkout, of the LCOV file that the command writes. Project Eva replay runs `commands.setup` and then `command` in a clone, and uses the `lcov` file to replay `coverage-gaps` cases. Without the key, replay skips those cases. Example: `coverage: {command: npm run coverage, lcov: coverage/lcov.info}`. See [config.md](../workflow/spec/config.md).

A repository with a web UI and no `verification` entry gets a proposal from `apm-flow init --propose` (printed only, with placeholder `artifact` and `command`: the repository must add the capture script). `apm-flow doctor` warns (`verification.ui`) until an entry's `paths` match the UI. The planner asks the maintainer before work starts when a screenshot criterion has no matching entry.

An entry can set `browser: true` (default `false`) when its command starts a browser. New implementer work whose plan touches the paths of such an entry does not start on a provider that cannot run a browser. A plan can also carry the mark itself. A plan whose acceptance criterion names the command of such an entry counts as browser work too. Codex runs a browser command outside its sandbox after the broker approves the request. A config without the key keeps working. It gets no routing by `paths` until it sets the key, but a plan marked `browser: true` is still routed. See [headless permissions](headless-permissions.md#browser-work-and-codex).

An entry with `browser: true` can declare `capture` with three keys. `command` is the script head (`npm run <script>`, `node <file>` or `./<file>`). `sources` lists the globs of the files that must equal the default branch byte for byte. `flags` lists the long options that the command can carry (default none). The Autopilot capture gate reads `capture` from the default branch only ([supervisor](supervisor.md)). Without `capture`, the gate refuses the capture command, and `apm-flow doctor` warns (`verification.capture`). `apm-flow init --propose` prints a `capture` block that matches the proposed command. `apm-flow doctor` warns (`verification.captureCommand`) when the `capture.command` names nothing in the checkout: a `./` script or `node` file that does not exist, or an `npm run` script that `package.json` does not define. Doctor also warns (`assetBranch`) when `assetBranch` is not a valid branch name.

This repository's `verification` list has five entries. `screenshots` and `motion` set `browser: true`:

- `screenshots` (`client/**`): before and after screenshots (`npm run screenshots`).
- `motion` (`client/**`, `docs/design/**`): motion check and frame screenshots (`npm run motion-check`).
- `engine-trace` (`workflow/lib/engine/**`, `workflow/lib/broker*.mjs`): engine run trace and diff (`npm run trace -- --ref origin/main --out .apm/tmp/trace`).
- `policy-diff` (`workflow/lib/permissions.mjs`, `workflow/lib/policy.mjs`, `workflow/lib/rules.mjs`, `workflow/lib/providers/**`): compiled permission policy diff across every role and provider (`npm run policy-diff -- --ref origin/main --out .apm/tmp/policy`, writing `policy.diff`). `--ref` extracts every folder that the compiler reads (`POLICY_PATHS` in `scripts/policy-paths.mjs`, `skills/` included). A tree and its ref with the same code give the same policy.
- `state-chart` (`workflow/spec/states.md`, `shared/contracts.ts`, `workflow/lib/lifecycle.mjs`): regenerated lifecycle chart (`npm run state-chart`).

```yaml
# .github/apm/config.yml (committed)
maintainers: ["@owner"]           # "@owner" is the repository owner. The file keeps it. Every config read prints the login; Settings adds a note
commands:
  test: npm test                  # no default: set your own full test command (go test ./..., mvn -B verify)
  setup: npm ci
checks:                           # your own check commands, one plain command each; pre-allowed for the implementer
  typecheck: npm run typecheck    # a Go repository: go vet ./...
  lint: npm run lint
verification:                     # paths that need an artifact in the PR body: [{name, paths, artifact, command, browser?}]
  - name: screenshots
    paths: ["client/**"]
    artifact: "labeled Before and After screenshots"
    command: npm run screenshots
labels:                           # apm-flow init writes the full default list
  - {name: Ready, group: state, color: "0E8A16", description: Ready for an agent}
  # ...
```

```yaml
# ~/.config/apm/repos/<owner>/<repo>/profiles/default.yml (yours, outside the checkout)
report: {language: zh-CN}
dispatch: {provider: codex, capacity: {implementer: 3}}
designSkills: {primary: oil-ui, secondary: [oil-motion-effect]}
docSkills: {en: asd-ste100, zh: stc}
```

### Which copy of the repository config is read

Every reader looks for `.github/apm/config.yml` first and `.github/apm.example.yml` second. It reads one commit or one working tree. It never merges the two files.

- An old shared file alone gives `.github/apm.example.yml: old config location, no longer read. Run apm-flow migrate.`
- When both files exist, the new file is used. The warning is: `.github/apm.example.yml: ignored, because .github/apm/config.yml exists. Remove the old file by PR.`
- An invalid `.github/apm/config.yml` is an error that names that file. The old file is not read as a fallback. A key in the new file must have its home in the repository config.
- The board in board-only mode reads `.github/apm.yml` only when both shared paths are absent.
- `apm-flow repos --scan` finds a checkout that has `.github/apm/config.yml`, `.github/apm.example.yml` or `.github/apm.yml`.

In the primary checkout the engine reads `.github/apm/config.yml` at the recorded default-branch commit. After the rename PR merges, use `apm-flow resume` to refresh the record.

This reference refreshes when those checkouts start, not on every tick. One exception exists. When the config at the recorded commit is invalid, the next `engine tick` records the newest default-branch commit one time and loads the config again. A merged fix then takes effect with no maintainer step. The error names the recorded commit (`origin/<default branch>@<sha12>`) and `apm-flow resume`. That command records the newest commit by hand. `apm-flow doctor` gives the same fix. Linked worktrees, and a primary checkout with no recorded base yet, read their own working-tree file. `apm-flow config check` validates the file in your working tree. `apm-flow doctor` instead checks the recorded copy in a linked worktree too, so a PR that renames a state does not fail it; it warns `config.tree` when the checkout's own file is invalid for the installed `apm-flow`. `apm-flow doctor` warns `repo.checkout` when the primary checkout is on the default branch and behind it; run `git merge --ff-only origin/<default branch>` there.

### Worktree seeding (`worktreeSeeds`)

To avoid duplicating large dependency directories across concurrent implementer worktrees, add `worktreeSeeds` to `.github/apm/config.yml`. Each entry is a repo-relative directory or `{path, lockfiles}`.

On macOS APFS and Linux reflink filesystems, the engine clones each directory with copy-on-write into new implementer worktrees and writes `.apm/seed.json`. The implementer skips `commands.setup` when every seed is `fresh`, and falls back to `commands.setup` when any seed is `stale`, `fallback`, or `seeded`.

### Migrating from v1

`.github/apm.yml` is no longer read. A repository without a selection cannot load its run policy.

Run `apm-flow migrate` to import v1 state once:

- `.github/apm.yml` becomes your active local profile.
- `PAUSED*`, provider cooldowns, `deferred.txt`, `holds/`, and quota overrides become runtime entries.
- Agents still running in `agents.md` become runs in state `lost` so the engine routes them. Retries for already-closed issues or PRs are dropped.
- It runs as a dry run until you pass `--apply`, keeps a backup, and never deletes the old files.
- It refuses to run if repository facts (`maintainers`, `labels`, and similar) exist only in `.github/apm.yml`. Move them to `.github/apm/config.yml` by PR first. Invalid values are named so you can fix them before rerunning.
- Retired keys are dropped with a note: `preMerge`, `postMerge`, `dispatch.timeoutMinutes`, `dispatch.cooldownMinutes`, and `dispatch` in `schedule.jobs`. If you have a v1 `dispatch` launchd or systemd unit, the note prints its name and removal commands.

### Migrating the state name

The state `PendingPick` is called `Ready` now. `apm-flow migrate` changes the repository once and does not need a valid config:

- It creates the label `Ready` and moves the open issues and PRs from `PendingPick` to `Ready`. The old label stays for closed items.
- It rewrites the live engine state, every local profile (with a backup) and `.github/apm.example.yml`. Finished runs, answered decisions and the event log stay as written.
- It runs as a dry run until you pass `--apply`. `--apply` needs a dispatch-wide pause (`apm-flow pause`) and refuses while the engine holds its lease. `--all` does every registered repository.
- Until you run it, the engine refuses an old state directory only when a live record still names `PendingPick`. An old state directory with no such record runs with a warning that names the command. Every config that lists `PendingPick` fails with a message that names the command. Merge the default branch into open branches after the config change lands.

The steps and the reasons are in [the config spec](../workflow/spec/config.md#migration-of-the-state-name). The rollout order is in `.github/apm/post-merge.md`.

### Migrating the implementer cap

The key `dispatch.maxImplementers` is renamed. Use `dispatch.capacity.implementer`; the default is 5. A config layer or a runtime override that still has the old key loads with a warning, and its value applies to the new key. If the same layer sets both keys, the new key wins and the warning names the conflict. A command that writes a key (`apm-flow profile set`, `apm-flow profile edit`, `apm-flow override add` and the board) refuses the old key and names the new key. `apm-flow config check`, `apm-flow doctor`, `apm-flow request`, the engine and the board show the warning and continue. Run `apm-flow migrate` to rewrite the files. The migration changes only the lines for the old and new keys. It keeps the format of other lines and comments. The dry run lists files that need a manual edit. The migration skips these files and continues with other files and runtime overrides. Run it as a dry run first, then with `--apply`:

- It moves the value to `dispatch.capacity.implementer` in every local profile and in `.github/apm.example.yml`. The v1 import does the same for a v1 `.github/apm.yml` when it copies the file into a profile, and never edits that file. The step drops the old key when the new key is set. Comments stay.
- It keeps a `.bak-<stamp>` copy of each changed file, except the tracked example file.
- It drops a runtime override on the old key. Add a new override on `dispatch.capacity.implementer` if you still need one.
- A second run changes nothing. `--apply` for this step needs no pause.

### Converting to the new layout

The kit ships eight templates (`agy-only`, `claude-only`, `codebuddy-only`, `codex-only`, `frugal`, `muse-only`, `opencode-only`, `top3`). Use `apm-flow profile new <name> --from repo:<template>` to copy a kit template.

- The dry run prints the plan. The plan lists the sources, each conflict, the planned `settings.yml`, the planned machine profiles, the profile selection, the `rules` that move to `permissions.yml`, each value that the step does not copy, the changes to the current checkout and the rollout order. It changes no file. When nothing is left to convert, it prints `layout: nothing to do`. `--json` adds the field `layout`.
- A conflict is a key with different values in two repositories. The step never picks a value for you. Answer each conflict with a flag. You can repeat each flag.
  - `--pick <key>=<source>` uses the value of one source that the plan names, or `kit` for the kit default.
  - `--per-repo <key>` keeps the kit default at the top level and puts the value of each repository into `repos.<owner/repo>`.
  - `identity` and `appSlug` are never a conflict. The step puts the value of each repository that uses the App into `repos.<owner/repo>`, and keeps the kit default at the top level. `--per-repo identity` stays accepted. `--pick identity=…` and `--pick appSlug=…` are refused.
  - `--rename <owner/repo>:<name>=<new name>` renames one of two profiles that have one name and different content.
  - `--default <profile>` sets `profiles.default`. A tie between profiles needs this flag.
- `--apply` with an open conflict or an error writes no file of this step. It lists each conflict and each error and exits with code 1.
- `--apply` checks that each repository loads from the planned files, and writes nothing if a check fails. Then it copies each file that it replaces into `backup/<time>/` next to the file. Then it writes `settings.yml`, the machine profiles and the `rules` of each `permissions.yml`. It loads each repository again. Then it moves the `active` file and the old `profiles/` folder of each repository into `backup/<time>/` in the folder of the repository. At the end it moves `preferences.json` into `backup/<time>/` of the config home.
- If you change a local profile, or run `profile use`, while the command runs, the command does not switch that repository and says so. Run it again. A changed profile can conflict with the machine profile that the first run wrote. The plan lists the conflict, and `--rename` answers it. The command writes the machine profiles before `settings.yml`, so a stop between two writes keeps every selection.
- `apm-flow doctor` warns `config.identityScope` when `identity: app` is at the top level of `settings.yml`, or in the profile that `profiles.default` selects. Every repository on the machine, also a scratch folder, reads such a value. The fix is `apm-flow settings edit --repo <owner/repo> --changes '{"identity":"app","appSlug":"<slug>"}'`, then `apm-flow settings unset identity` and `apm-flow settings unset appSlug`.
- A GitHub failure only removes the list of open PRs with the old path from the output.
- A second `--pick` for one key, or a second `--default`, is refused.
- The move of the `active` file is the switch. Until it moves, a repository reads its old files. If a run stops, every repository still has a complete config. Run the same command with the same answers to finish the conversion.
- At the end, the step renames `.github/apm.example.yml` to `.github/apm/config.yml` in the working tree of the current checkout. It removes the keys whose home is another file and keeps the comments. It does not commit the change, and it does not change the file of another repository. Commit the change by PR after the rollout order that the output prints.
- The command decides from the working tree of the current checkout whether the rename is pending. It does not read the recorded default-branch commit for this decision. In a primary checkout, that commit keeps the old path until the rename PR merges. So the rename is pending only when the old file exists and the new file does not.
- A second run changes nothing and prints `layout: nothing to do`. This holds before the rename PR merges.

#### Migration guide

Do these steps on each machine that runs the engine. Use one command for each step.

1. Use v0.7.5 for the rollout. If you already upgraded, E1 identifies the old location.
2. Do the dry run: `apm-flow migrate`. Read the plan. The plan changes no file.
3. Answer each conflict with `--pick`, `--per-repo`, `--rename` or `--default`. Run the dry run again with the same flags. Do the next step when the output shows no conflict and no error.
4. Run `apm-flow migrate --apply` with the same flags. Get the approval of the maintainer first.
5. Merge the rename PR. Run `apm-flow resume` to refresh the recorded base. Run `apm-flow doctor` and check the new homes with `apm-flow config explain <key>`.
6. Run `apm-flow migrate` again. It prints `layout: nothing to do`.

**Roll back.** The step copies or moves each old file into a `backup/<time>/` folder. These are the places:
- `settings.yml` and each replaced machine profile: `backup/<time>/` of the config home (the profiles are in `profiles/` there).
- `permissions.yml`, the `active` file and the old `profiles/` folder: `backup/<time>/` of the repository folder.
- `preferences.json`: `backup/<time>/` of the config home.

To roll back one repository, do these steps:
1. Move its `active` file and its `profiles/` folder back from the backup, and put back the changed files from the same backups.
2. In the checkout where `--apply` ran, restore the old repository file and remove the new one: `git checkout -- .github/apm.example.yml`, then delete `.github/apm/config.yml`. The rename removed the keys whose home is not `repo` from the new file, and a linked worktree reads the working tree.
3. Run `apm-flow doctor` to check the result.

**Order for a repository.** The rename PR (`.github/apm.example.yml` to `.github/apm/config.yml`) comes last. It removes the keys whose home is not `repo`. Merge it only when every machine and every CI job of the repository runs a kit that reads both paths, and every machine that runs the engine for it ran `--apply`. A machine that did not migrate loses the values of the removed keys. `--apply` leaves the rename uncommitted in the checkout where it ran. The rename PR commits the rename from one checkout. Before it pulls, each other checkout discards its uncommitted rename: `git checkout -- .github/apm.example.yml`, then delete `.github/apm/config.yml`. Without this step, `git pull --ff-only` stops with an "untracked working tree files would be overwritten" error. The rollout checklist is in `.github/apm/post-merge.md`.

The spec has the full order of the steps ([section P7](../workflow/spec/config.md#p7-migration-and-compatibility)).

### Migrating permission grants

Since 0.7.4, a grant in `permissions.yml` is an old permission format. `apm-flow migrate` moves each grant to an `allow` item in `entries` of the same file. Run it as a dry run first, then with `--apply`:

- The dry run lists each grant with its ID, role and pattern, and says if the grant moves or only goes away. It lists the total for each repository. It changes no file and records no event.
- A moved item keeps the ID, role, pattern, scope, provider, `until`, `reason`, `by` and `at` of the grant. The step also moves an expired grant and a grant for another repository.
- If an `allow` entry already has the same role, pattern, scope, provider and `until`, the step removes the grant and adds no second entry. A grant with another provider or `until` moves, because it limits the allow in another way. The step never changes an `ask` or `deny` entry. A grant that an entry cannot hold (no `by`, or an `until` that is no ISO time) stays a grant. Both modes list it as skipped with its ID and the reason, and the other grants still move.
- `--apply` reads the file again under the store lock, checks the result and replaces the file once. If the check fails, the file stays as it was. It records one `permission.grant.migrate` event for each grant that it removes.
- The broker decides in the same way as before for each moved pattern. After the move, list the items with `apm-flow permissions entry list` and remove one with `apm-flow permissions entry remove <id>`. `permissions ls` and `permissions revoke` manage only the grants that remain.
- A second run changes nothing. `--apply` for this step needs no pause. With `--all`, each repository reports its own result or failure.
- **Warning:** apm-flow versions before 0.7.4 read only `grants` and ignore `entries`. They lose the moved allows. The dry run and `--apply` warn about this. Update every machine that reads the file before you run `--apply`.

## Start retries (`engine.startRetry`)

A worker start can fail for a short time when the connection to the Paseo host drops. The engine retries the start itself before it opens a `stalled` decision card.

```yaml
engine:
  startRetry:
    count: 2                  # retries after the first failed start; 0 turns the retry off
    delaysSeconds: [30, 120]  # wait before each retry; the last delay repeats when count is larger
```

The engine retries only after the host answered a list request. After the last retry fails, the engine waits one more delay and checks that Paseo did not create the agent anyway. It adopts an agent it finds. The card opens only when none exists, and it lists every error. Set the keys in a local profile (policy scope).

## Host fault (`engine.transportFault`)

When many starts fail on a connection error, one `Paseo connection` card replaces the card of each run.

```yaml
engine:
  transportFault:
    failures: 3        # different runs that must fail to start
    windowMinutes: 10  # inside this many minutes
```

The card tells you to reload the plugin with `paseo plugin reload apm`. Do the reload only when no implementer is active, or after `apm-flow engine quiesce --wait` completes. The engine never reloads the plugin. Answer **Reloaded: retry the held starts** after the reload. Only you can give that answer. The first start that works again clears the fault by itself. Set the keys in a local profile (policy scope).

## MCP servers (`mcp.servers`)

You can give MCP servers to the agents that the engine starts. Declare them in `settings.yml`, for all repositories, or under `repos.<owner/repo>` for one repository. The repository config (`.github/apm/config.yml`), a profile and `apm-flow override add` refuse the key, because a server starts a program or names a secret on your machine.

```yaml
mcp:
  servers:
    docs:
      type: http
      url: https://mcp.example.com/mcp
      headers: { Authorization: DOCS_MCP_AUTHORIZATION }
      roles: [implementer, planner]
    tracker:
      type: stdio
      command: npx
      args: ["-y", "example-tracker-mcp"]
      env: [TRACKER_TOKEN]
```

- `type` is `stdio`, `http` or `sse`. A `stdio` entry needs `command`. An `http` or `sse` entry needs an `http` or `https` `url`.
- `env` and `headers` hold the **names** of environment variables of the engine process. For a header, the variable holds the full value, for example `Bearer <token>`. The engine reads the values when it starts an agent and stores them nowhere: not in the config, the run record, the events or the prompts. The values do reach the Paseo daemon, which can store them.
- `roles` defaults to `implementer`, `planner`, `verifier` and `reviewer`. `enabled: false` keeps an entry and passes it to no agent.
- If a variable has no value, the engine starts the agent without that server and adds a `run.mcp` event with the server name and the variable names.
- A change applies to agents that start after it. A running implementer session keeps its servers.
- Run `apm-flow config explain mcp.servers` to see which layer set each server.

Tell the agents when to use a server. Add a line to `guidance` in `.github/apm/config.yml`, for example: `Use the docs MCP server to look up the public API before you change it. Do not paste its output into GitHub text.`

The reference is [workflow/spec/config.md](../workflow/spec/config.md#mcp-servers-mcpservers).

## Host load guard (`engine.hostLoad`)

The engine starts no new work while the computer it runs on is overloaded. Work in progress, merges and cleanup go on.

The first live tick or manual prune at or after the last `until` of a stored host pause logs `engine.host_resume` once for that `pauseId`. The event includes the final `until` deadline. The event time shows when the tick or `apm-flow runtime prune` detected expiry. The optional field `reason` has the value `expired` in this case. The engine can omit it when the host recovers or you turn off the guard.

```yaml
engine:
  hostLoad:
    enabled: true          # false turns the guard off
    maxCpuPercent: 85      # busy share of the CPU in percent, a mean over the last 5 minutes
    maxLoadPerCore: 4      # 5 minute load average divided by the number of cores; a coarse second limit
    memoryPressure: warn   # macOS memory pressure level: warn, critical, or off
    holdMinutes: 10        # how long one pause lasts; the engine extends it while the overload stays
    fseventsdMaxMB: 1024   # fseventsd memory in MB above which doctor and the board warn; 0 = no warning
    testSlots: null        # how many `apm-flow test` runs go at one time on the host; 0 = no limit; null = 1 per 6 cores
```

`fseventsdMaxMB` does not affect the guard. On macOS the engine reads the memory of the file event daemon `fseventsd` each tick. That daemon can grow to many GB after a burst of file events, and it does not recover by itself. When the memory is above the limit, `apm-flow doctor` shows the warning `host.fseventsd`, and the board shows a chip such as `fseventsd 9.2 GB: run sudo killall fseventsd`. The command needs root, so you run it. The warning pauses nothing and never fails doctor. `0` turns the warning off. On another system, or when `ps` fails, there is no warning.

`testSlots` does not affect the guard. It limits the full test runs of the implementers: `apm-flow test` runs `commands.test` in the checkout root, and it first waits for a free slot that all checkouts of the host share. Use a whole number of 0 or more. `0` turns the slot off. `null` gives one slot for each 6 cores, and at least 1. `CI` set also turns the slot off. When `commands.test` is empty, `apm-flow test` prints a warning, takes no slot and exits 0. See [Test slots](development.md#test-slots).

The repository key `testContainer` in `.github/apm/config.yml` selects where `apm-flow test` runs `commands.test`. With the key, it runs the command in a Linux container, on a copy of the checkout that lives in the container. An empty mapping (`testContainer: {}`) uses the default image if the root has a `package.json`. Without the key, it runs the command on the host. The tests of some repositories cannot run in a Linux container, for example tests that need macOS or a host service. Such a repository sets no `testContainer`. The container runtime is a Docker-compatible CLI (`docker`). If no runtime answers, or the container does not start, `apm-flow test` prints one warning line that names the reason and runs the command on the host. The keys of `testContainer` tune the container:

```yaml
testContainer:
  image: node:22         # an image; or `dockerfile: path/in/repo/Dockerfile`, never both
  setup: npm ci          # the install command; default: commands.setup, else `npm ci` for a root package only
  outputs: [coverage]    # repository-relative paths that the kit copies back after the run
```

The machine key `engine.hostLoad.testRunner` is removed and has no effect. While a machine file still holds it, the config gives a warning. Add `testContainer` to the repository config by PR. Then remove `engine.hostLoad.testRunner` with `apm-flow settings unset engine.hostLoad.testRunner` or `apm-flow profile unset <profile> engine.hostLoad.testRunner`. `apm-flow migrate` does not copy the key.

With a root `package.json` and no `image` and no `dockerfile`, the kit builds `node:<major>` (from `engines.node` in `package.json`) with `git` and `python3`. See the container runner in [Test slots](development.md#test-slots).

Other roots, including those with only a nested package, need `testContainer.image` or `testContainer.dockerfile`. If you relied on Node, set the image explicitly. Set `testContainer.setup` or `commands.setup` if the image needs a dependency install. Otherwise the runner skips setup. Without an image or Dockerfile, doctor warns and the runner uses the host with a warning.

Over a limit, the engine writes a pause of its own. `apm-flow runtime ls` and the board show it with a reason such as `host: CPU 93% busy (limit 85%)`. The engine removes the pause when the CPU share and the load are back at 80% of their limits or less. The CPU share is the main limit: a test run starts many short processes, and they raise the load average far above the number of cores on a CPU that is not full. When the pause has held for 30 minutes, the engine tells you one time (`engine.host-overloaded`). A pause for memory pressure lasts its full `holdMinutes`. `apm-flow resume` removes it earlier, but the next tick writes it again while the overload stays: to work through an overload, raise the limits or set `enabled: false`. The engine leaves your own pause as it is. Set the keys in a local profile (policy scope).

Below the limit, the engine starts new work by CPU headroom. The budget applies to a new implementer on an issue and to a planner. It has no setting of its own:

- CPU share at 80% of `maxCpuPercent` or less, or unknown: new work starts up to the capacity, as before.
- CPU share above 80% of the limit: one new start in 5 minutes. A new run shows in the CPU share only minutes after it starts. So every new start of the last 5 minutes uses the budget at once, also a start made while the host had much headroom.

A Ready issue that waits for the budget shows the reason, for example `host: CPU 78% busy (limit 85%), one new start per 5 minutes`. `apm-flow status` lists it with the pauses, and the board shows a `CPU 78%: slow starts` chip. `apm-flow admit` shows the same refusal. Work in progress, its next turns, verifiers, reviewers, merges, your own `apm-flow start` and the board's **Start now** are not limited. An agent's `apm-flow start` and a re-plan after your reply are limited.

## Profiles, overrides and the runtime layer

Each machine profile is complete on its own. The kit ships eight built-in **templates** (`agy-only`, `claude-only`, `codebuddy-only`, `codex-only`, `frugal`, `muse-only`, `opencode-only`, `top3`) available in every repository without copying. Each `<provider>-only` template sends no work to another provider. `top3` is the Codex, Claude and Antigravity profile that the maintainers run. `frugal` runs one agent per role and stops early for quota. Use the kit templates. Templates are starting points you copy, never runtime layers.

```sh
apm-flow profile ls                         # profiles (* active), default, users and templates
apm-flow profile new claude-only --from repo:claude-only
apm-flow profile use claude-only            # set the default in the new layout
apm-flow profile use claude-only --repo owner/project
apm-flow profile use --repo owner/project --clear
apm-flow profile use claude-only --drain    # let dropped providers finish in each affected repository
                                            # both name the issues still pinned to a dropped provider
apm-flow engine handoff --from codex        # move the issues pinned to codex to another provider
apm-flow engine handoff --pr 30             # list the queued jobs of PR 30 that wait for a provider that cannot take work
                                            # (--job <queue key> and --issue <n> do the same; add --yes to move them)
apm-flow profile drain codex --yes          # later: let one finish (without --yes it only explains)
apm-flow profile drop-provider codex        # remove codex from the active profile everywhere, in one checked write
apm-flow profile set claude-only dispatch.capacity.implementer 3
apm-flow profile diff claude-only repo:frugal
apm-flow settings set 'notifications.events["pr.ready"].channel' inbox
apm-flow override add dispatch.capacity.implementer 1 --for 2h --reason "one issue at a time"
apm-flow config explain dispatch.capacity.implementer   # the home file, the selected profile and any override, then the chain of layers with the winner marked
apm-flow config --sources                   # every value with its layer (settings, settings:<owner/repo>, profile:<name>, host, override) and the profile selection
apm-flow config --keys [--json]             # one row for each key: value, level (kit, repo, machine), layer, file label, key path and change path (pr, board, hand, none)
apm-flow config --view --json               # the sources, the profiles and the permission grants as one JSON object
apm-flow pause --no-new --reason "wind down" # no new issues from Ready/Backlog; in-flight PRs finish revise and verify, and approved ones merge
apm-flow pause --reason "away" --for 3h     # graceful off (drain): live runs finish and report; nothing new starts
apm-flow pause --now --reason "release"     # hard off: cancel and archive live runs now, keeping worktrees and queue
apm-flow resume                             # turn back on; add --drop-stopped or --drop <run,...> to skip stopped runs (a dropped planner run is replaced on the next tick unless the issue is held, deferred or Manual)
apm-flow pause --provider codex --for 1h    # codex gets no work; admission falls back to the next provider
apm-flow resume --provider codex            # refresh codex usage and clear its pause when below threshold (keeps the pause if still over, warns if Paseo is unreachable)
apm-flow defer 135 --reason "size it first" --until-label 'Size:*'
apm-flow rules add "Size:S first, then M"
apm-flow runtime ls
apm-flow permissions ls                     # "always allow" grants, applied under every profile
apm-flow permissions entry list [--all]     # every permission entry, with stable IDs
apm-flow permissions entry add --role implementer --match "rm *" --decision deny --for 7d
apm-flow permissions entry edit <id> --decision ask
apm-flow permissions entry remove <id>
```

`permissions entry` is for the maintainer only. No agent role can run it. Use `--scope repo` on `add` to write a rule into `.github/apm/config.yml`. The default scope is `local` (`permissions.yml`). `--for` and `--until` work for a local entry only. A local entry matches the command text, so write `--match "rm *"`, not `--match "command rm *"`. `add --scope local`, `permissions grant` and an `edit` that sets `match` refuse the `command ` prefix on a local entry and name the bare glob. `command -v *` stays valid: it is the shell builtin with a flag. A rule keeps the `command <glob>` form. An old local entry with the prefix still loads and matches nothing. `permissions entry list` writes a stderr warning for it. Fix it with `permissions entry edit <id> --match <glob>`. The board Permissions panel gives the same error. `edit` cannot change the role or the scope. To move an entry, remove it and add another. `rm` is an alias of `remove`. When your files hold old formats (a grant, or a rule with no `id`), `permissions entry` and `permissions ls` write one migration warning to stderr. The old formats keep working and no file changes. To migrate the grants, run `apm-flow migrate --apply` (see "Migrating permission grants"). To migrate the rules, give each rule an `id:`. Add new ask and deny entries with `permissions entry add`. After `--apply`, the warning for grants stops.

Every write is validated before saving. A repository fact in a profile, or a role targeting a provider the profile does not allow, is refused with a reason. Writes happen atomically under a lock and are recorded in the state directory's event log.

To remove a provider from a profile, use `apm-flow profile drop-provider <provider> [<profile>]`. Without a profile name, it uses the active profile. The command removes the provider from `dispatch.provider`, `dispatch.providers`, every `dispatch.roles.*` entry and `review.providers` in one checked write. A model suffix does not matter: `agy` also removes `agy:gemini`. If `dispatch.provider` names the provider, it becomes the first remaining provider in `dispatch.providers`. If no provider remains, the command refuses and writes nothing. It also refuses when a role or review provider comes from the repository config and not from the profile. Change that value in the repository config by PR. The command keeps the `providers.<name>` and `quota.providers.<name>` blocks. It prints one `apm-flow profile edit` command that restores the old values. The command does not move issues that are pinned to the provider, and it does not move queued jobs with a fixed provider. A queued reviewer that the engine started with a preferred provider starts on another provider of the list by itself. `dispatch.roles.reviewer` outranks `review.providers`: while a role list for the reviewer is set, an override of `review.providers` has no effect. To move pinned issues, see the [rule for issues pinned to a provider that cannot take work](workflow.md#quota-waits-and-handoff) and run `apm-flow engine handoff --from <provider>`.

A damaged `runtime.json` is never overwritten: writes stop with the reason, read-only commands continue without runtime entries and warn, and the engine starts nothing until you fix or move the file aside. See [workflow/spec/config.md](../workflow/spec/config.md#layers-profiles-and-the-runtime-layer-config-v2).

## Single Claude subscription

If Claude is your only worker provider, start with two concurrent implementers and one independent reviewer per PR. Merge these settings into your local profile (`apm-flow profile show` prints it):

```yaml
dispatch:
  provider: claude
  providers: [claude]
  capacity: {implementer: 2}
review:
  providers: [claude]
  maxReviewers: 1
quota:
  enabled: true
  startWorkPercent: 75
providers:
  claude:
    models: {S: standard, M: standard, default: M}
    efforts: {S: low, M: medium}
    roles: {reviewer: standard, verifier: standard}
```

Under the built-in Claude tiers, `S` runs on Sonnet with low effort, and `M` and unsized work run on Sonnet with medium effort. Reviewer and verifier runs also use Sonnet. Check `apm-flow config` for inherited `dispatch.roles` entries that route to other providers, and run `apm-flow model <issue|role> --provider claude --json` to inspect the resolved model and effort.

How `startWorkPercent` works:

- At 75% in any session quota window, that provider stops taking new implementations, including `Ready` work. Existing work continues under normal quota rules.
- When a weekly window reaches `quota.weeklyAskPercent` (default `98`), the engine writes a quota pause for that provider until the weekly reset. The engine opens no Weekly quota decision card. The pause ends after the weekly reset, or when you raise `weeklyAskPercent` above the current weekly use. A past **Keep using it** (`continue`) answer on a legacy Weekly quota card no longer keeps the provider running after upgrade. Raise `weeklyAskPercent` above current weekly use instead. `apm-flow doctor` warns (`quota.weekly-threshold`) when any guarded provider has `weeklyAskPercent` below `pausePercent`.
- Check whether new work can start with `apm-flow admit --role implementer --issue <n>`. When resuming an implementation that stopped before opening a PR, `apm-flow admit --continue` shows that normal quota rules apply instead of `startWorkPercent`.
- Automatic Backlog promotion must also meet its own quota threshold. It counts only Ready issues that can start: issues that are held, deferred, or waiting on a maintainer answer to a planner question reserve no slot. Each tick lists skipped Ready issues with the reason (`readySkipped`), and answering a planner question triggers one re-plan.
- Omit `startWorkPercent` or set it to `null` to use the general quota threshold for new work.
- Set `startWorkPercent` and `weeklyAskPercent` for one provider under `quota.providers.<provider>`. Example: `quota: {providers: {codex: {startWorkPercent: 50, weeklyAskPercent: 90}}}`. A pool key (`agy:gemini`) overrides its provider. Each key uses the first value that is set: the pool, then the provider, then the global `quota.*` key. Admission, the balancer, Backlog promotion and the weekly quota pause all use that value for that provider. For `startWorkPercent`, `null` at the provider level means "use the general threshold" for that provider. The provider cards on the board's Machine page show `pausePercent` (**Session**) and `weeklyAskPercent` (**Week**) for each provider and pool, and can change them. The board writes `quota.providers.<key>` at the top level of `settings.yml`, never in a machine profile. See [Machine page](board.md).

The supervisor only advises or handles routine decisions. When you set no `supervisor.model` and no `supervisor.effort`, it runs on the middle tier of its provider (`tiers.standard` with `efforts.standard`) in every mode. For example, `claude` gives `sonnet` with `medium` effort. To change this, set `supervisor.provider`, `supervisor.model`, and `supervisor.effort` in your profile, or choose the model in your own Paseo session.

A long conversation makes the supervisor slow and costly. The engine therefore replaces its own supervisor agent with a fresh one. It does this when a brief is due and the agent is idle and over a limit. `supervisor.rotateAfterBriefs` (default `20`) counts the briefs the agent received. `supervisor.rotateAfterHours` (default `12`) is the age of the agent. Set a key to `0` to turn that limit off. The defaults apply when you set no `supervisor` key. The engine also replaces an agent that an older kit version created, so an upgrade gives you a supervisor with the new skills. The fresh agent starts with an empty conversation. Its first prompt holds the rules, all open decisions, and the current watch facts. The engine never replaces your claiming session.

The engine delivers an unacked supervisor event `supervisor.delivery.maxDeliveries` times (default `3`) within `supervisor.delivery.windowMinutes` (default `60`). After the window, the event becomes a dead letter in `supervisor-dead-letters.jsonl`. See [supervisor.md](supervisor.md).

## Balancing providers

With a mixed profile (a role lists more than one provider), admission takes the first available provider by default. Set `balancer.enabled: true` to spread the work instead (it only affects a role that lists more than one provider, so single-provider profiles such as `claude-only` behave the same with it on or off; set it back to `false` to roll back): among the providers that are not paused or over quota, the one with the most headroom (100 minus its highest session-window use) minus `loadWeight` (default `10`) per running agent wins, and ties keep the order of the list. A provider with no usage report counts as `unknownHeadroom` (default `50`). Reviewers first try a provider other than the implementer's, balanced among those; only when none of them is available do they balance over all. Every other role follows the balancer. Work already pinned to a provider, and a provider named explicitly, stay where they are. `apm-flow admit` prints the choice as a `balancer:` note. The same reason goes into the `why` field of the run's `run.created` event, and the board shows it in the run's timeline.

The balancer also picks the provider of a new supervisor agent, among the available planner providers (the other providers of the profile only when none of those is available), when `supervisor.provider` is not set and the supervisor has no provider to keep. A running supervisor never moves. A replacement supervisor keeps the provider of the agent it replaces while that provider is available and the profile lists it, so **Create new supervisor** on the board does the same. The pick and its reason are recorded in a `supervisor.created` event and shown in the **Engine** panel.

```yaml
balancer:
  enabled: true
  loadWeight: 10
```

## Other configuration

### Permissions

Configure role rules and timeouts in your local profile or in `.github/apm/config.yml` (see [headless-permissions.md](headless-permissions.md)):

- `permissions.rules.<role>`: adds allow, ask, or deny rules for a role. Use the key `*` for every role. A rule may also carry `id`, `until` (an ISO time), `reason`, `by` and `at`. A `command <words> *` rule matches word by word up to its first `*`. A quoted word that holds spaces is one word: it does not stand for several words of the pattern. A pattern with no `*` must have as many words as the command.
- Permission entries: the grants in `permissions.yml`, the rules in your profile and the rules in `.github/apm/config.yml` read as one list of entries. Each entry has a role (or `*`), a match, a decision (`allow`, `ask` or `deny`), a scope (`repo` or `local`), an optional `until`, `reason`, `by` and `at`, and a stable ID. Each source keeps its own match syntax. `grants` in `permissions.yml` stay allow-only. New ask and deny entries go to `entries` in the same file. An old rule with no `id` gets a derived ID. A change that matches two entries is refused. The broker applies your local entries first (the strictest item wins), then the rules of the role, then the rules for `*`. A rule or entry has no effect after its `until`. An `ask` from you always waits for you. An older apm-flow rejects `*` in `permissions.rules` as a config error and ignores `until`, so a shared file with them needs this apm-flow version on every machine. Use a local entry for a timed permission or one for every role (see [workflow/spec/config.md](../workflow/spec/config.md)). In the new config layout, `permissions.yml` can also hold a `rules` list (`rules.<role or *>: [{match, decision, ...}]`) in the syntax of `permissions.rules`. It holds the rules that an old profile held. The list shows in `permissions entry list` with source `local-rules`. You can edit and remove its items there. They come before the rules of the repository for the same role, so a decision does not change when a repository moves to the new layout. Normal reads of the old layout fail with E1.
- `permissions.readable`: lists extra directories every role may read. The skills directories of the built-in providers and of installed Claude plugins are always readable, with no entry.
- `permissions.askTimeout` (default `5m`): notifies you once about an unanswered permission request. In `autopilot` it sends no push while the supervisor can act, because the supervisor settles routine requests first.
- `permissions.askTimeoutFatal` (default `60m`): notifies you a second time while the run keeps waiting.
- `permissions.repeatedAllows` opens a rule-gap card after three once answers for the same role and shape in 24 hours. Set `threshold` to a positive integer. Set `window` to a duration or `null` to disable this count.
- `permissions.repeatedDenials` (`threshold`, default `2`; `window`, default `"24h"` or `null` to disable): opens one maintainer-only `rule-gap` decision card with **Allow** and **Ignore** when the same role hits the same rule-gap denial repeatedly. A rule-gap denial is a `needs:` denial (nothing classified the command) or a `policy:` denial of a capability that the role's policy does not forbid outright. Some denies open no card: a kit rule (for example `read-outside` or `heredoc-write outside`), your own rule, the `apm-flow` manifest, and a capability that the policy forbids outright (`write`, `git`, `push`, `gh-write`, `primary`, `test`). These denies are on purpose. **Allow** on such a card writes no grant. **Ignore** stops all new cards for that role and shape. To allow the shape later, run `apm-flow permissions grant`.

### Notifications (`notify`)

`notify` is a desktop notification command. The kit runs it for each event in the [notification catalog](../workflow/spec/notify.md). It accepts the placeholders `{title}` and `{message}`. Each title starts with `APM` and an emoji for the event, for example `APM ✅ Ready for approval`. The inbox log shows the same title. An older log entry keeps its old title. Pass each placeholder as its own argument, as `workflow/templates/settings.yml` shows for `osascript` (`on run argv`). Do not put a placeholder inside a script string. `apm-flow doctor` gives a `notify.args` warning when `osascript -e`, `sh -c` or `bash -c` gets a script argument that holds a placeholder. The check also covers `env` in front and flags such as `-lc`.

### Notification rules (`notifications`)

`notifications` sets where each event goes. The channel `push` runs the `notify` command. The channel `inbox` only records the notification. The channel `off` sends nothing. Put the key in your local profile. Without it, every event pushes.

```yaml
notifications:
  events:
    report.status:
      channel: inbox
    permission.waiting:
      modes:
        autopilot:
          channel: off
  quietHours: { from: "22:00", to: "07:00" }
  mergeWindow: 30m
  rateLimit: { max: 5, per: 1h }
```

- `events.<id>.channel`: the channel of one event. The ids are in the [catalog](../workflow/spec/notify.md). An unknown id is a validation error.
- `events.<id>.modes.<mode>.channel`: the channel while the supervisor is in `idle`, `copilot` or `autopilot`. It wins over `channel`.
- `quietHours`: between `from` and `to` (local time in `report.timeZone`, or the host zone when none is set), a push goes to the inbox. The window includes the `from` minute and excludes the `to` minute. It can cross midnight.
- `mergeWindow` (default `30m`): equal notifications inside this time collapse into one. `events.<id>.mergeWindow` sets it for one event.
- `rateLimit`: after `max` pushes in `per`, more pushes go to the inbox.

The [notification spec](../workflow/spec/notify.md) gives the rule order and the log. To read the log, run `apm-flow notify log`. Add `--json` for an array.

### Repository discovery (`apm-flow repos`)

`apm-flow init` and `apm-flow setup` record the repository slug, canonical primary checkout path, and last-seen timestamp in `${APM_CONFIG_HOME:-${XDG_CONFIG_HOME:-~/.config}/apm}/repositories.json` (no secrets). A relative `XDG_CONFIG_HOME` or `XDG_STATE_HOME` resolves against the current directory. APM does not ignore it. One exception applies: the location of the local permission profile ignores a relative `XDG_CONFIG_HOME`. Repo-scoped CLI commands refresh the entry on use, and linked worktrees normalize to their primary checkout path.

Run `apm-flow repos [list] [--json] [--scan <dir>]...` from any directory to list every APM repository on the machine. It combines the registry with an optional read-only scan of one or more root directories (repeat `--scan <dir>` for multiple roots) for checkouts containing `.github/apm/config.yml`, `.github/apm.example.yml` or `.github/apm.yml`, deduplicated by slug (registry wins over scan). Missing, moved, non-git, or unconfigured checkouts are reported as skipped. A checkout where git cannot run is also skipped, with the reason `git could not run (<code>)`. Git is tried again one time first when the host is out of processes or memory. The scan never modifies a discovered repository.

Run `apm-flow repos prune [--dry-run] [--json]` to remove stale registry entries. It removes only an entry whose checkout path does not exist on disk. It keeps an entry whose path exists, even when the path is not a git checkout or has no APM config, because the checkout can be mounted again. The command holds the registry lock while it reads and writes. With `--dry-run`, it lists the entries it would remove and writes nothing. With `--json`, it prints `{ removed, kept, dryRun }`, where `kept` is the count of entries that stay. No other command removes entries automatically.

### Design, writing, and self-review skills

Every configured skill must be installed for every participating provider. `apm-flow doctor` fails with an error (`design.skills.<provider>`, `doc.skills.<provider>`, `self-review.skill.<provider>`) if any configured skill is missing on any participating provider, and `apm-setup` installs accepted recommended skills across all participating providers. Every role loads a configured skill, and the kit's own `apm-*` skills, with no permission wait on Claude and CodeBuddy: the policy allows `Skill(<name>)` for each exact name, and no other skill. `apm-flow doctor` warns (`skills.permission.<provider>`) when an installed configured skill has no allow rule.

- **`designSkills`:** Names one primary skill for `Design` work and up to two secondary skills. The kit recommends `oil-ui`, and a repository puts its recommendation in `.github/apm/config.yml` (this repository uses `oil-ui`). The implementer loads the primary before design work. The turn prompt names it for a `Design` issue and for a plan that needs a browser or touches UI paths. The verifier fails a PR whose runs did not load an installed primary.
- **`docSkills`:** Maps a document language to a writing skill, for example `docSkills: {en: asd-ste100}`. Every role uses the matching skill when writing or revising repository documents (files matched by `docPaths`) and GitHub issue, PR, and comment text. A file without a language tag in its name uses `submit.language` (`en` by default). For repository documents an installed skill is required: the implementer loads it before the first edit, and the verifier fails a PR whose runs did not load it. For GitHub text it stays a recommendation. An exact language tag wins; otherwise the base language applies (`en-US` uses `en`). For English, the kit and this repository recommend `asd-ste100` (Simplified Technical English). For Chinese, both recommend `stc` (Simplified Technical Chinese). Developers can override it in a local profile or disable a language with an empty string (`docSkills: {en: ""}`).
- **`docPaths`:** Lists repository-relative globs for files that count as repository documents for `docSkills`. The kit default is `["docs/**", "README*", "CONTRIBUTING*"]`. Matching is case-sensitive on all hosts and includes hidden files and folders under `**` and `*` (for example `docs/.vitepress/config.md`). A configured list replaces the kit default. An empty list (`[]`) selects no repository documents. Set `docPaths` in `.github/apm/config.yml` by PR. When a repository config omits `docPaths`, `apm-flow doctor` warns (`config.warn`) that the kit default drops `workflow/spec/**`, `skills/*/SKILL.md`, `agents/*.md`, and lowercase `readme*`/`contributing*.md`, and adds all root `CONTRIBUTING*` files. To keep the former six rules, set:

  ```yaml
  docPaths:
    - "docs/**"
    - "workflow/spec/**"
    - "[Rr][Ee][Aa][Dd][Mm][Ee]*"
    - "[Cc][Oo][Nn][Tt][Rr][Ii][Bb][Uu][Tt][Ii][Nn][Gg]*.[Mm][Dd]"
    - "skills/*/SKILL.md"
    - "agents/*.md"
  ```
- **`selfReview`:** Set `selfReview.skill` to an exact name such as `team-review` or `team:review`. The default is `ponytail-review`. Set `selfReview.enabled: true` to run the skill before each handover. The verifier checks the **Self-review** entry and the skill trace. The kit disables handover review by default. Stand-alone polish uses the selected skill in both rounds regardless of this switch.

### Models, pools, reasoning effort, and multi-provider routing

The `top3` and `codex-only` templates use `standard` for codex `Explore`. The size label has no effect on this choice. Large audits can exceed the capacity of the light model. `apm-flow doctor` warns (`models.explore.<target>`) if the first model is `light` or the ID in `tiers.light`. To change an existing profile, run `apm-flow profile set <name> providers.codex.models.Explore standard`.

Each provider defines model tiers (`light`, `standard`, `deep`), optional reasoning `efforts` (`low`, `medium`, `high`, `xhigh`, `max`), and optional **quota pools** (`providers.<name>.pools.<pool>`) when one CLI tracks separate quota buckets (for example `agy:gemini` and `agy:claude-gpt`, each with its own `S`, `M`, and `L` candidate model lists).

- **Admission and inspection:** The engine picks the provider or pool for each run and falls back down the role's ordered list when a provider is paused or over quota. `apm-flow admit` prints its choice, and `apm-flow model <issue|role> --provider <target> --json` prints the candidate model list, default effort, and `sizeFrom` (label, mode label, or `models.default`). `apm-flow start --effort` overrides the effort.
- **Unsized issues:** The supervisor reads and labels issues without a `Size:` label (`S`, `M`, or `L`); `apm-flow pool` marks them `[no Size label]`. Unsized work runs as `M` (`models.default: M` — on Claude, `sonnet` then `opus` at `efforts.M: medium`; on `agy:gemini`, `gemini-4-neon-medium` then `gemini-4-neon-high`), never the deepest setting by accident. `apm-flow doctor` warns when an implementer's `models.default` starts deeper than its `M` entry.
- **Antigravity (`agy`) effort and settings:** Built-in `agy` commands do not pass `--effort` because `agy` model names already encode depth (for example `gemini-4-neon-medium`). `apm-flow model` reports the implied effort, and `apm-flow doctor` warns (`agy.effort.<target>`) if a configured `agy` command passes `--effort` with a depth-suffixed model. An `agy` review run gets its role permission rules plus `.github/apm/agy-settings.json` ([headless-permissions.md](headless-permissions.md)), so another machine needs no hand-edited `~/.gemini` file.

After an account change, run `apm-flow quota restored <provider>` to refresh usage and clear engine quota pauses and rejections for that provider.
A base name includes all its pools. A pool name limits the work to that pool.
The command checks each applicable window against `pausePercent`. See [Quota waits and handoff](workflow.md#quota-waits-and-handoff).

Set `dispatch.providers` and `dispatch.roles` in your profile (`apm-flow profile set`), and adjust quota thresholds with `apm-flow quota set`:

```yaml
dispatch:
  provider: agy:gemini
  providers: [agy:gemini, agy:claude-gpt, claude]
  roles:
    planner: [claude, agy:claude-gpt, agy:gemini]
    implementer: [agy:gemini, agy:claude-gpt, claude]
    reviewer: [claude]
quota:
  enabled: true
  pausePercent: 90
  providers: {"agy:gemini": {pausePercent: 90}, "agy:claude-gpt": {pausePercent: 90}, claude: {pausePercent: 90}}
providers:
  claude:
    tiers: {light: haiku, standard: sonnet, deep: opus}
    models: {S: [standard], M: [standard, deep], L: [deep], default: M}   # unsized work runs as M
    roles: {verifier: [standard], reviewer: [standard], planner: [deep], setup: [light]}
    efforts: {light: low, standard: medium, deep: high, M: medium, default: medium}
  agy:
    pools:
      gemini:
        quotaGroup: gemini
        models: {S: [gemini-4-neon-medium, gemini-4-carbon-high], M: [gemini-4-neon-medium, gemini-4-neon-high], L: [gemini-4-neon-xhigh, gemini-4-neon-high], default: M}
      claude-gpt:
        quotaGroup: claude-gpt
        models: {S: [claude-sonnet-5-5-medium, claude-sonnet-5-5-low], M: [claude-sonnet-5-5-medium, claude-sonnet-5-5-high], L: [claude-opus-5-5-high], default: M}
```

### Provider reference

| Provider | Headless run | Review tool | Skills | Verifier |
|---|---|---|---|---|
| Claude Code (`claude`) | `claude -p` | `code-review` skill | `~/.claude/skills` | `~/.claude/agents/apm-verifier.md` |
| CodeBuddy Code (`codebuddy`) | `codebuddy -p` | `code-review` skill | `~/.codebuddy/skills` | `~/.codebuddy/agents/apm-verifier.md` |
| Antigravity CLI (`agy`) | `agy -p --settings <rules>` | `agy -p --mode plan --settings <rules>` | `~/.gemini/config/skills` | installed as a skill |
| Codex (`codex`) | `codex exec` | `codex exec review` | `~/.agents/skills` | `~/.codex/agents/apm-verifier.toml` |
| OpenCode (`opencode`) | `opencode run` | `opencode run --agent plan` | `~/.config/opencode/skills` | installed as a skill |
| Muse (`muse`) | `muse exec --disable-approval --trust-workspace --disable-request-user-input` | `muse exec --disable-write --sandbox-network restricted` | `~/.config/muse/skills` | installed as a skill |
| other | `providers.<name>.command` | `providers.<name>.review` | `providers.<name>.skillsDir` | installed as a skill |

`providers.<name>.skillsDir` and `providers.<name>.agentsDir` set where a provider's skills and agents are installed. Each maps `user` (a directory path; `~` or `~/…` expands to the home directory) and `project` (relative to the repository checkout). `agentsDir` also takes `format`: `md` or `toml`. Without `agentsDir`, the verifier is installed as a skill and runs in a separate session.

```yaml
providers:
  acme-agent:
    command: [acme, run, --yes, "{prompt}"]
    skillsDir: {user: ~/.acme/skills, project: .acme/skills}
    agentsDir: {user: ~/.acme/agents, project: .acme/agents, format: md}
```

### Quota from Paseo, fallback, and recovery

Usage comes from Paseo (`paseo usage ls`); APM starts no provider CLI to read it. Every tick, the engine caches usage in `usage.json`.

- With the quota guard on, a provider (or pool, by `quotaGroup`) whose window reaches `pausePercent` gets a provider pause until the window resets.
- For each guarded pool with fresh usage, subtract the cost of one turn from session headroom for each pending turn and each start that the provider read does not cover. Only a read strictly after the start covers it, even if the turn ended. Admission and Backlog require more than the cost of one turn left. The engine learns that cost for each pool: the rise of the session windows in the last 3 hours of usage history, divided by the starts on the pool in the same time, times 1.5, from 0.5 to 5 points. With fewer than 10 starts or less than 30 minutes of history, the cost is 5 points. A wait names the cost and its source (`learned` or `default`). There is no setting for it. When counted starts refuse a job, or stop a Backlog issue that the engine could promote, the engine requests a fresh read of the held pool. It requests at most once per minute per pool. A start on another pool requests no read. Other providers can take the work.
- Backlog promotion checks the lowest of `dispatch.backlog.quotaPercent` (default `70`), `quota.pausePercent`, and `quota.startWorkPercent` (each can be set per provider under `quota.providers.<provider>`) against both weekly windows and estimated session windows, counting each earlier promotion in the same tick as `+1` planned turn.
- Admission falls back down the role's ordered list (`dispatch.roles.<role>`, else `dispatch.providers`, else `[dispatch.provider]`), switching model, effort, and permissions together and never launching an unlisted provider.
- Once usage drops under the threshold, the engine lifts its own pause. A manual pause (`apm-flow pause --provider <p>`) stays until you run `apm-flow resume --provider <p>`.
- `apm-flow resume --provider <p>` forces a fresh usage read for that provider before it clears the pause. A stale cached report then does not pause the provider again on the next tick. When refreshed usage is still at or above `pausePercent`, the command keeps the pause, exits non-zero, and prints the window, percent, and reset time. When Paseo cannot be reached or returns no usage report, the command prints a warning with the reason and clears the pause.
- Paseo reports no Muse usage. For Muse, the engine runs `muse usage --json` on the engine host (Muse 1.4.13 or later). It reads the session window and the weekly window, and caches the result for 5 minutes. Windows that Paseo measures win over the CLI.
- Usage that nobody can read counts as unknown: CodeBuddy, OpenCode, and Muse with no signed-in or no current CLI. A report older than one hour is also unknown. The provider stays available and `apm-flow doctor` warns. The Muse 429 banner stays as the fallback.
- APM never posts quota comments on GitHub. Inspect quota with `apm-flow quota`, `apm-flow status`, or `apm-flow supervisor start`.
- `apm-flow admit --force` ignores quota for one start, never a pause.
