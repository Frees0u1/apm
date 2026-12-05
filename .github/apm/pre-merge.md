# Pre-merge steps

Follow these steps after taking the merge lock and before the rebase (rules: `workflow/spec/landing.md`, sections 1 and 4). Run one command per shell call.

1. List the PR's changed files with `gh pr diff <pr> --name-only`. If it changes `package.json`, fetch the base, approved head and release tags with `git fetch --tags origin`, then run `node scripts/check-release.mjs pr origin/main <approved-head> <pr>` from the up-to-date primary checkout of `main`. A failure stops the landing.
2. If none of them is under `bin/`, `workflow/`, `skills/` or `agents/`, and none is `package.json`, `package-lock.json`, `.github/apm.example.yml` or `.github/apm/agy-settings.json`, record "no fleet hold: the merge does not change what running agents use" and stop here.
3. Otherwise the merge changes what running agents load: the `apm-flow` CLI, its config schema, the report envelope, skills or permission rules. An agent still running on the old version could be refused by the new one (or the other way round) mid-run. Hold the fleet: `apm-flow merge-lock acquire --pr <pr> --issue <n> --fleet` (no `--issue` for a stand-alone PR). It stops `apm-flow spawn` and `apm-flow dispatch` from starting agents and waits until no other agent in `agents.md` runs.
   - Exit 0: record "fleet held" and continue with the rebase. The post-merge steps upgrade this machine, and releasing the merge lock ends the hold.
   - Exit 3 (agents still running after the timeout): do not rebase. Release the lock (`apm-flow merge-lock release --pr <pr>`) and hand back `failed` with the agents it named; the overseer retries the landing later.
