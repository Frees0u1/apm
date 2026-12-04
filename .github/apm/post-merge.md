# Post-merge steps

Follow these steps after a PR merges to `main` (rules: `workflow/spec/landing.md`). Run one command per shell call.

1. Check which files the merged commit changed on `origin/main`:
   `git fetch origin`
   then:
   `git diff-tree --no-commit-id --name-only -r origin/main`
2. If none of the changed paths match the Paseo board plugin (`paseo-plugin.json`, `index.client.ts`, `index.client.tsx`, `index.server.ts`, `index.server.tsx`, or anything under `client/`, `server/`, `shared/`), stop here and record "no plugin files changed; reload skipped".
3. Otherwise, in the primary checkout on `main` with no uncommitted changes (`git status --porcelain` prints nothing):
   - Pull the merged commit: `git pull --ff-only`
   - Reload the Paseo plugin: `paseo plugin reload apm`
   It exits 0 on success. If the primary checkout is not on `main`, has local changes, or `paseo` fails, stop and follow `workflow/spec/landing.md` ("When a step fails").
