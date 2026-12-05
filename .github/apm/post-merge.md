# Post-merge steps

Follow these steps after a PR merges to `main` (rules: `workflow/spec/landing.md`). Run one command per shell call. Steps 2 to 5 upgrade this machine to the merged kit, so the fleet the pre-merge steps held resumes on the new version when the lander releases the merge lock.

1. List the files changed by the merge reported by GitHub with `git diff-tree --first-parent -m --no-commit-id --name-only -r <merged-commit>`. If the commit is missing locally, run `git fetch origin` first.
2. **apm-flow first.** If the merge changed anything under `bin/`, `workflow/` or `shared/`, or `package.json` or `package-lock.json`, reinstall the global `apm-flow` from the merged `main` before any other `apm-flow` command: the installed one may reject the merged config. In the primary checkout, on `main`, with no uncommitted changes: `git pull --ff-only`, then `npm pack --pack-destination <a new temporary directory>`, then `npm install -g <the .tgz it printed>`, then delete that directory. Use the packed file, never `npm install -g .` (a link points into a checkout that moves). Check `apm-flow version` prints the merged `package.json` version. Otherwise record "apm-flow unchanged; reinstall skipped".
3. **Skills.** If the merge changed anything under `skills/` or `agents/`, or step 2 reinstalled, then for each provider that `apm-flow skills list --provider <name>` shows installed (`claude`, `codex`, `agy`), run `apm-flow skills update --provider <name> --scope user --force`. Running sessions keep the skills they started with: list "restart the overseer session" under follow-ups in the close-out.
4. **Labels.** If the merge changed `.github/apm.example.yml`, run `apm-flow labels sync` (it never deletes labels without `--prune`).
5. **Check.** If step 2, 3 or 4 ran, run `apm-flow doctor --offline`; it must pass.
6. **Board plugin.** Continue if the merge changed `paseo-plugin.json`, `package.json`, `package-lock.json`, `index.client.ts`, `index.client.tsx`, `index.server.ts`, `index.server.tsx`, or anything under `client/`, `server/`, `shared/`, or `workflow/templates/github/ISSUE_TEMPLATE/`. Otherwise record "no plugin files changed; update skipped" and stop.
7. Run `paseo plugin ls apm --json` to find the installation and its source. If APM is absent or disabled, record that the update was skipped.
   - For a Git installation from this repository, run `paseo plugin update apm --yes`.
   - For a directory installation, use the configured plugin path. Verify it is a checkout of this repository on `main` with no uncommitted changes. In that checkout, run `git pull --ff-only`, then `paseo plugin reload apm`.
   - For other sources, record that the installation points elsewhere and skip the update.
8. Run `paseo plugin ls apm --json` and verify that the plugin is `running`. If a required command or verification fails, follow "When a step fails" in `workflow/spec/landing.md`.
