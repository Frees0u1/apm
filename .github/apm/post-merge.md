# Upgrading this machine after a merge

Maintainer checklists for upgrading this machine after a PR merges to `main`. The engine does not run these steps: its merge only merges, cleans up, and records a `merged` event (`workflow/spec/merge.md`). Choose the checklist that matches your deployment track and run one command per shell call.

On the maintainer's own machine, `node scripts/hot-update.mjs [--pr <number>] [--dry-run]` automates the local hot-update flow from a checkout with no changes to tracked files. Untracked files do not stop the script. It lists them. The script does these steps in order:

1. Switch to `main` and fast-forward to `origin/main`.
2. Record that commit as the repository config base, so label sync and `doctor` read the new `main`.
3. Pack `main` locally and build the stamped plugin copy. The engine keeps ticking during these slow steps.
4. Check the config with the staged copy. First, record the current default branch of each other registered repository as its config base. The check then reads the current config instead of a stale record. A refresh error prints a warning that names the repository, and the check uses the previous record. Next, run `config check --json` from the staged copy in the primary checkout of each registered repository. The engine ticks all of them with the new CLI. The script skips a repository whose checkout is missing and prints a note. If `main` made a config key invalid in any repository, the script names each repository, each error and the `apm-flow migrate` fix. It then stops here, before any install, skill or plugin change. Next, run `labels sync` from the staged copy. The sync only adds or updates labels. The message names `apm-flow migrate` when a migration is due.
5. Run `apm-flow engine quiesce --for 15m --reason hot-update --wait`. No tick of any repository on this machine runs a step. The script waits for the running ticks to end. If they do not end in 10 minutes, the script stops and changes nothing.
6. Inside that quiet window, reinstall the global `apm-flow` CLI and update user-scope skills for every installed provider. Without the plugin, sync labels here.
7. Replace the Paseo directory plugin at `~/.cache/apm/plugin` with the staged copy, then reload it.
8. Run `apm-flow engine quiesce --off`. The script also runs this command after a failure or a SIGINT or SIGTERM signal.
9. Run `doctor`.

Running agent sessions keep the version they started with until you restart them. The update does not interrupt them. A rule change still reaches them: on its first tick after the quiet window, the engine writes again the settings file of each live run and of the supervisor when the file differs from the new compile. If a file stays old, `doctor` shows `confine.stale` and names the session and the file. A file with invalid JSON is never overwritten: repair it, and the next tick writes it. A running session read its rules at start. After a rewrite, `doctor` asks you to restart that session in Paseo so it takes the new rules. The restarted engine continues their runs from the state on disk. If the script dies, the marker expires after 15 minutes. You can also run `apm-flow engine quiesce --off`.

## 1. Hot-Update (Paseo git-checkout plugin)

Use this checklist after a routine merge to `main` when running APM from the Paseo plugin checkout.

1. **Pull `main` locally.** In the primary checkout on `main` with no uncommitted changes, run:

   ```sh
   git pull --ff-only origin main
   ```

2. **Update and reload the Paseo `apm` plugin.**
   - Inspect the plugin installation and note its `path` (`<plugin-dir>`):

     ```sh
     paseo plugin ls apm --json
     ```

   - If APM is absent or disabled, skip the plugin update and run `apm-flow` from your checkout instead.
   - For a Git installation from this repository, update the plugin:

     ```sh
     paseo plugin update apm --yes
     ```

   - For a directory installation (a local checkout or `~/.cache/apm/plugin`), verify `<plugin-dir>` is clean on `main` and pull it (or run `node scripts/hot-update.mjs` if using `~/.cache/apm/plugin` so the stamped build stays aligned with the global CLI):

     ```sh
     git pull --ff-only origin main
     ```

   - Reload the plugin:

     ```sh
     paseo plugin reload apm
     ```

   - Confirm the plugin state is `running`:

     ```sh
     paseo plugin ls apm --json
     ```

3. **Update user-scope skills for every configured provider.**
   - List configured providers (and check installed skills per provider with `--provider <p> --scope user` if needed):

     ```sh
     apm-flow config
     ```

   - For each configured provider `<p>` with user-scope skills installed, update skills using the reloaded plugin's `bin/apm-flow.mjs` so skill version stamps match the running engine:

     ```sh
     node <plugin-dir>/bin/apm-flow.mjs skills update --provider <p> --scope user --force
     ```

4. **Reinstall or update provider hooks where supported.**
   - Only providers with hook support (`hookSettings` in `workflow/lib/providers.mjs`, currently `claude`) accept `hooks install`. For each hook-capable provider `<p>` in use, run:

     ```sh
     node <plugin-dir>/bin/apm-flow.mjs hooks install --provider <p>
     ```

5. **Verify and finish.**
   - Run `doctor` (or `doctor --offline` when offline) and `engine status` using the reloaded plugin's CLI:

     ```sh
     node <plugin-dir>/bin/apm-flow.mjs doctor
     ```

     ```sh
     node <plugin-dir>/bin/apm-flow.mjs engine status
     ```

   - If `.github/apm/config.yml` changed, sync repository labels (it never deletes labels without `--prune`):

     ```sh
     node <plugin-dir>/bin/apm-flow.mjs labels sync
     ```

   - Restart running agent and supervisor sessions so they load the updated skills and hooks.

## 2. Formal Release Deployment (npm package)

Use this checklist when deploying a tagged formal release (`v<version>`).

1. **Publish and tag the formal release.**
   - Complete the release PR so the Release workflow verifies the Git install and tags the merged version-bump commit as `v<version>` (see [docs/development.md](../../docs/development.md#release) and [workflow/spec/merge.md](../../workflow/spec/merge.md#5-formal-releases)).

2. **Upgrade the global `apm-flow` CLI.**
   - Wait for `gh release view v<version>` to succeed, then download the release archive `apm-<version>.tgz` into a temporary directory:

     ```sh
     gh release download v<version> --pattern 'apm-*.tgz' --dir <temp-dir>
     ```

   - If the older `paseo-apm` package is still installed globally, remove it first so the two packages do not compete for `apm-flow`:

     ```sh
     npm uninstall -g paseo-apm
     ```

   - Install the downloaded archive globally (never use `npm install -g .`), then delete `<temp-dir>` by its literal path:

     ```sh
     npm install -g <archive-path>
     ```

   - If you removed `paseo-apm` on a machine configured for GitHub App wrappers, refresh the wrapper paths (and use `apm-flow identity run -- <command>` for bot commands in the current shell):

     ```sh
     apm-flow identity session --shell
     ```

     For the repository-local Claude Code wrapper, also run:

     ```sh
     apm-flow identity session --provider claude
     ```

   - Confirm the installed CLI prints `<version>`:

     ```sh
     apm-flow version
     ```

3. **Update and reload the Paseo `apm` plugin.**
   - Pin the Paseo plugin to the release tag:

     ```sh
     paseo plugin update apm --ref v<version> --yes
     ```

   - Reload the plugin:

     ```sh
     paseo plugin reload apm
     ```

   - Confirm the plugin state is `running`:

     ```sh
     paseo plugin ls apm --json
     ```

4. **Update user-scope skills for every configured provider.**
   - List configured providers with `apm-flow config` (and inspect per-provider installations with `apm-flow skills list --provider <p> --scope user` if needed). Do not rely on a remembered list, because a missed provider keeps the old stamp and fails `doctor`.
   - For each configured provider `<p>` with user-scope skills installed, run:

     ```sh
     apm-flow skills update --provider <p> --scope user --force
     ```

5. **Reinstall or update provider hooks where supported.**
   - Only providers with hook support (`hookSettings` in `workflow/lib/providers.mjs`, currently `claude`) accept `hooks install`. For each hook-capable provider `<p>` in use, run:

     ```sh
     apm-flow hooks install --provider <p>
     ```

6. **Verify and finish.**
   - Run `doctor` and `engine status`:

     ```sh
     apm-flow doctor
     ```

     ```sh
     apm-flow engine status
     ```

   - If `.github/apm/config.yml` changed, sync repository labels:

     ```sh
     apm-flow labels sync
     ```

   - Restart running agent and supervisor sessions so they load the new CLI, skills, and hooks.

## 3. One-time rollout: the state `PendingPick` is `Ready` (#408)

Use this checklist once, for the PR that renames the state. The new engine refuses the old state directory, and the new config check refuses the old label list, so the order matters. Run one command per shell call.

1. **Pause dispatch before you approve, in each registered repository.** A pause is stored for one repository (in its own config directory), and `migrate --apply` needs it in every repository it migrates. The old engine reads the new `main` after the merge and rejects the new label list. In each repository, pause new work, and let running work end if you can:

   ```sh
   apm-flow pause --reason "state rename"
   ```

   The pause also works when the repository config no longer loads (the old engine rejects the new label list): it is then recorded without quota auto-resume, and prints a warning.

2. **Approve and merge the PR.** Deploy at once (section 1 for the Paseo plugin, section 2 for the npm package), including the user-scope skills for every provider (`apm-flow skills update --provider <p> --scope user --force`). The new engine stops with `STATE_NEEDS_MIGRATION` until step 4 is done. This is expected.

3. **Dry run.** In each repository, or once for all with `--all`, list what would change. Open branches may still have the old `.github/apm.example.yml` (that was the repository path before #2247): each needs the default branch merged in.

   ```sh
   apm-flow migrate --all
   ```

4. **Apply.** The command needs the pause of step 1 in each repository and refuses a repository while a tick holds its engine lease. It exits non-zero, and prints `failed:` lines instead of the next steps, when any repository failed:

   ```sh
   apm-flow migrate --all --apply
   ```

   If it reports a failure, fix the cause and run it again: each step is safe to repeat, and the state directory is stamped version 5 only at the end. Merge the changed `.github/apm.example.yml` of each other repository by PR, because the engine reads the config from the default branch. `migrate --apply` ends by fetching the default branch of each repository it applied and recording its commit (`origin/<branch>@<sha12>` in the output), so the engine reads the config from the new tip. A repository whose example-file PR merges later gets the same refresh from step 7.

5. **Check.** Run `apm-flow doctor` and `apm-flow engine status`. Do not run `apm-flow labels sync --prune`: it can delete the old label that closed issues and PRs keep as history.

6. **Restart sessions.** Running agent and supervisor sessions hold the old skills and compiled deny rules. Restart them.

7. **Resume dispatch** in each repository you paused, only when step 4 reported no failure:

   ```sh
   apm-flow resume
   ```

   A dispatch-wide `resume` first fetches the default branch again and records its commit, so the example-file PRs merged since step 4 are read. A failed fetch prints a warning and the resume goes on; `resume --provider <p>` does not refresh.

**Rollback.** An older engine refuses state version 5. To go back, restore the state directory from a copy made before step 4 and the old config files from the backups under the repository's config directory (`backup/`), then deploy the old version.

## 4. One-time rollout: the one-home layout (#2188)

Complete this checklist on v0.7.5 before you install the release that includes #2248. Check each default branch for `.github/apm/config.yml`. Run `apm-flow resume` after the rename PR merges. Check `apm-flow doctor` for E1 and remove old repository overrides that give W9.

Use this checklist once for each repository that APM runs. The rename PR of a repository removes the keys whose home is not `repo`, so it comes last. Run one command per shell call. The guide is in [docs/configuration.md](../../docs/configuration.md#migration-guide). The steps of `migrate` are in [section P7 of the spec](../../workflow/spec/config.md#p7-migration-and-compatibility).

1. **Upgrade every machine and every CI job** of the repository to a kit that reads both `.github/apm/config.yml` and `.github/apm.example.yml`. Use section 1 or section 2 for each machine. Check each machine:

   ```sh
   apm-flow doctor
   ```

2. **Dry run on each machine.** Read the plan. It changes no file. Record the `layout` part for each registered repository without private paths:

   ```sh
   apm-flow migrate
   ```

3. **Answer each conflict.** Run the dry run again with `--pick`, `--per-repo`, `--rename` or `--default`, until the output shows no conflict and no error:

   ```sh
   apm-flow migrate --pick <key>=<source>
   ```

4. **Apply on each machine** with the same flags, after the approval of the maintainer:

   ```sh
   apm-flow migrate --apply
   ```

5. **Check each machine.** `doctor` must show no W3, W4 or W5 for a converted repository. A second run prints `layout: nothing to do`:

   ```sh
   apm-flow doctor
   ```

   ```sh
   apm-flow migrate
   ```

6. **Send the other repositories to their migration issues.** Frees0u1/apm-community#79 and Frees0u1/job-manager#505 each ask for steps 1 to 5 and for their own rename PR. Do not rename their repository file before their issue is done.

7. **Record the machines and the effective config before the merge.** Write down the list of every machine that runs the engine for this repository and every CI job. For each machine, write down the kit version (`apm-flow doctor`, line `engine.version`) and the result of step 4. Stop if one machine is missing from the list or did not run `--apply`. Then, in the primary checkout of each machine, save the effective config:

   ```sh
   apm-flow config --json
   ```

   Save the output as `config-before.json`. Do not publish this file: the field `files` holds local paths. Only the field `config` is compared. The fields `files` and `revision` change by design.

8. **Merge the rename PR of this repository last** (#2247). Merge it only when steps 1 to 7 are done on every machine of the repository. `--apply` leaves the rename uncommitted in the checkout where it ran. The rename PR commits it from one checkout. Before it pulls, each other checkout discards its uncommitted rename (`git checkout -- .github/apm.example.yml`, then delete `.github/apm/config.yml`). Without this, `git pull --ff-only` stops with an "untracked working tree files would be overwritten" error. Then check the machines again:

   ```sh
   apm-flow doctor
   ```

9. **Check the base refresh on each machine.** The engine reads the config from the recorded commit. Wait for the normal base refresh (or run `apm-flow resume`). Then check that the source is the new file at the merge commit:

   ```sh
   apm-flow config explain maintainers
   ```

   The last line of the chain names `origin/<branch>@<sha12>:.github/apm/config.yml`. Run `apm-flow doctor` and read its line `config`. It names the same path. Then save the effective config again as `config-after.json`:

   ```sh
   apm-flow config --json
   ```

   Compare the field `config` of both files. For example, `jq -S .config config-before.json` and `jq -S .config config-after.json` give two texts that `diff` compares. The result must be empty. A difference, such as `quota.pausePercent` back at its default, means that a machine value was not in `settings.yml` or the profile. Put it there with `apm-flow settings edit` or `apm-flow profile edit`. Do not restore the old file.

10. **Update each open PR branch that still has the old path.** The text output of `apm-flow migrate` can say `layout: nothing to do` and still omit them. Read the JSON of the dry run instead:

    ```sh
    apm-flow migrate --json
    ```

    The field `layout.checkout.staleBranches` lists the branches. If `layout.checkout.notes` says that a branch lookup failed, list the open PRs with `gh pr list` and check each branch by hand. In the worktree of each branch, run the two commands one after the other. Do not restore the old file:

    ```sh
    git fetch origin
    ```

    ```sh
    git merge origin/main
    ```

    If the branch edited `.github/apm.example.yml`, resolve the conflict by applying the same edit to `.github/apm/config.yml`, then delete the old file.

**Rollback.** `migrate --apply` copies or moves each old file into a `backup/<time>/` folder. `settings.yml`, the replaced machine profiles (under `profiles/`) and `preferences.json` are in `backup/<time>/` of the config home. `permissions.yml`, `active` and `profiles/` are in `backup/<time>/` of the repository folder. To go back for one repository, do these steps:

1. Move `active` and `profiles/` back from the backup, and put back the changed files from the same backups.
2. In the checkout where `--apply` ran, restore the old repository file and remove the new one (`git checkout -- .github/apm.example.yml`, then delete `.github/apm/config.yml`). The rename removed the keys whose home is not `repo` from the new file.
3. Run `apm-flow doctor`.

If the rename PR was merged, revert that PR.
