# Post-merge steps

Follow these steps after a PR merges to `main` (rules: `workflow/spec/landing.md`). Run one command per shell call.

1. List the files changed by the merge reported by GitHub with `git diff-tree --first-parent -m --no-commit-id --name-only -r <merged-commit>`. If the commit is missing locally, run `git fetch origin` first.
2. Continue if the merge changed `paseo-plugin.json`, `package.json`, `package-lock.json`, `index.client.ts`, `index.client.tsx`, `index.server.ts`, `index.server.tsx`, or anything under `client/`, `server/`, `shared/`, or `workflow/templates/github/ISSUE_TEMPLATE/`. Otherwise record "no plugin files changed; update skipped".
3. Run `paseo plugin ls apm --json` to find the installation and its source. If APM is absent or disabled, record that the update was skipped.
   - For a Git installation from this repository, run `paseo plugin update apm --yes`.
   - For a directory installation, use the configured plugin path. Verify it is a checkout of this repository on `main` with no uncommitted changes. In that checkout, run `git pull --ff-only`, then `paseo plugin reload apm`.
   - For other sources, record that the installation points elsewhere and skip the update.
4. Run `paseo plugin ls apm --json` and verify that the plugin is `running`. If a required command or verification fails, follow "When a step fails" in `workflow/spec/landing.md`.
