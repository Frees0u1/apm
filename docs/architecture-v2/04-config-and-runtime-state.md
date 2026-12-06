# 4. Config and runtime state

## 4.1 Research: how it works today

**Sources and merge** (`workflow/lib/config.mjs:13-14,67-72,270-331`):

- `.github/apm.example.yml` (committed) is overlaid by `.github/apm.yml` (personal, git-ignored). Mappings merge key by key; lists and scalars replace. Then `validateConfig` fills `DEFAULTS` one level deep.
- In a linked worktree the personal file is read from the primary checkout. Identity is read by a second, unvalidated overlay.
- No environment variable overrides a key. CLI flags (`--provider`, `--effort`, `--force`) last one run.

**Runtime overrides live as loose files in the state directory** `${XDG_STATE_HOME:-~/.local/state}/apm/<owner>-<repo>/`:

| File | Written by | Gap |
|---|---|---|
| `override*.json` | `quota resume` | keyed by base provider or target inconsistently; expired files stay |
| `PAUSED` | quota guard | reset time parsed back out of the text with a regex |
| `PAUSED_DISPATCH` | **by hand only** | no command |
| `deferred.txt`, `handled.txt` | **by hand** (agent edits) | free text, no expiry, no owner |
| `holds/`, `acks/` | `hold`, `ack` | archived by a claim |
| `quota-*.json`, legacy `quota.json` | probes | the board ignores holds, overrides and cooldowns, so its Quota row can disagree with `apm-flow quota` |
| `dispatch.json` | dispatch, spawn exit | handled map, cooldowns, notify state in one file |

**Other per-machine files:**

- permission profiles at `~/.config/apm/repositories/<sha256(git common dir)>/permissions/`;
- App keys at `~/.config/apm/app/<owner>-<repo>/`;
- agy rules at `.github/apm/agy-settings.json`.

**Validation and output.**

- Validation is hand-written. Unknown keys are not reported; several keys are never type-checked.
- The board has a second validator (`server/workflow.ts` + zod in `shared/contracts.ts`) with different rules.
- `config --json` prints `{files, config}` without saying where each value came from.

**Commands that write YAML.**

- `quota set`, `setup` and `identity` edit the personal file through `setPersonal`, which keeps comments. From a worktree it writes to the wrong file (`bin/apm-flow.mjs:601`).
- Nothing writes the example.

**The board.**

- It reads only the committed example, from GitHub (`server/workflow.ts:147-161`, cached 60 s), never the personal file or the effective dispatch, quota and provider settings.
- It reads state files directly without locks, and recomputes the state directory and several constants itself (`STALE_MS`, `SCHEDULED_MS`).
- Its writes are GitHub actions only (move, approve, accept design, reply), each confirmed in the UI.

**Traps found:**

- **Providers:**
  - `dispatch.providers` beats `dispatch.provider`, but `dispatch.provider` still decides the legacy quota file and the agent prefix.
  - Two reviewer resolvers with different orders.
- **Values only in comments:** provider tiers live only in commented YAML, and the example's own macOS `notify` sample uses the form the spec forbids.
- **Practice on this machine:** run modes are switched by editing YAML and keeping `*.pre-*.backup` copies.

## 4.2 What a value is

Config mixes two kinds of value that need different homes:

| Kind | Examples | Who decides | Shared? |
|---|---|---|---|
| **Repository facts** | labels and states, `maintainers`, `branchPrefix`, `dependsPattern`, `commands.test`, `issueTypes`, `approveCommand`, `verdictPattern`, intake language, `postMerge.pipelines` | the team | must be the same for everyone, so committed |
| **Run policy** | providers and fallbacks, models and effort per role, capacity, quota thresholds, permission policies, review providers, overseer model, engine interval, notify, machine-specific post-merge steps (`postMerge.skip`, `overrides`) | each maintainer per machine and per repository | personal, never committed; the repository only recommends |

The repository keeps facts plus **templates**. Every run-policy value a machine uses lives outside the checkout, so it does not depend on which worktree a command runs in.

## 4.3 Layers and locations

| # | Layer | Location | Committed | Changed by |
|---|---|---|---|---|
| 0 | Kit defaults and schema | `shared/config-schema.ts` (one schema for CLI, engine and board; JSON Schema exported for editors and docs) | yes (kit) | kit releases |
| 1 | Repository facts | `.github/apm.example.yml` (renamed in docs to "repository config"; file name kept for compatibility) | yes | PR |
| 2 | Recommended profiles (templates) | `.github/apm/profiles/<name>.yml`, e.g. `balanced`, `claude-only`, `frugal`, `codebuddy-only` | yes | PR |
| 3 | Local profiles | `~/.config/apm/repos/<owner>/<repo>/profiles/<name>.yml`, plus `active` naming the selected one | no | `apm-flow profile …`, board |
| 4 | Runtime overrides | `~/.config/apm/repos/<owner>/<repo>/runtime.json`: entries with `until`, `reason`, `by` | no | `apm-flow mode/hold/defer/pause/rules`, board, engine |

**Notes on the locations:**

- The machine directory is keyed by `owner/repo` from `origin`. Every clone and worktree of a repository therefore shares one profile set. A repository without a remote uses `local/<name>`, as the state directory already does.
- Permission profiles and App keys move under the same directory, so one folder holds everything personal for a repository.
- **Permission grants** live in `~/.config/apm/repos/<owner>/<repo>/permissions.yml`, next to the profiles and outside any of them. A grant (role, command pattern, `by`, `at`, optional reason) is added when the maintainer answers a permission request with "Always allow" and applies under **every** profile, on top of the role policy that profile selects. Switching profile therefore never revokes it. Source badge: `grant`. Commands: `apm-flow permissions ls|revoke`.

**Profiles:**

- A local profile can `extends:` a recommended profile (`extends: repo:claude-only`), another local profile, or nothing. It contains only run-policy keys; a repository-fact key in a profile is a validation error with a pointer to layer 1.
- Many profiles can exist. Exactly one is active per repository and machine. Switching is one command or one click, and the switch is recorded in `events.jsonl`.
- Every run records `config.profile` and `config.revision` (a hash of the effective config).

**Effective config.** Merge 0 → 1 → (2 via `extends`) → 3 → 4. Every leaf keeps its **source**: layer, file, profile name, and for runtime entries the expiry and author. Lists replace unless the schema marks a list as additive.

**Validation.**

- One schema, used by the CLI, the engine and the board.
- Unknown keys are warnings, with a suggestion when the key is close to a known one. Type errors are errors.
- Run-policy coherence is checked by the schema's refinements. Examples: a role's provider must be in the allowed providers; `review.providers` defaults to the allowed providers, never to "every provider block"; a provider block kept only to parse old reports is marked `parseOnly: true` and never receives work.
- `apm-flow config check` and the engine's start-up both run it.

## 4.4 Runtime layer

`runtime.json` replaces the loose files with typed, expiring entries. Each entry has `id`, `kind`, `at`, `by` (maintainer login, `engine`, or `overseer:<id>`), `reason`, optional `until` and optional `scope`.

| Kind | Replaces | Example |
|---|---|---|
| `override` | parts of a profile for a while | `dispatch.capacity.implementer = 1` until 18:00, "land one at a time" |
| `pause` | `PAUSED_DISPATCH`, `PAUSED` | pause dispatch (all, or one provider) until quota resets |
| `providerCooldown` | `dispatch.json.providerCooldowns`, `override*.json` | agy cooling down until 16:30, rate limited |
| `hold` / `fleetHold` | `holds/`, merge-lock fleet flag | hold PR #110, waiting on provider decision |
| `defer` | `deferred.txt` | defer #135, "no Size label; size before dispatching", until labelled |
| `rule` | spoken instructions (#134) | "Size:S first, then M", scope until no Size:S left |

**Lifecycle of an entry:**

- The engine drops expired entries and records the expiry.
- A `defer` with a condition (`until: labelled Size:*`) is re-checked every tick, so stale deferrals clear themselves (#139).
- `pool` shows deferred and held items with their reasons, and `promote <n>` names the blocking entry.

The **state directory** keeps operational data only, not config:

```
~/.local/state/apm/<owner>-<repo>/
  engine.json        engine health: host, last tick, duration, error
  overseer.json      claim: id, Paseo agent id, since, seen
  snapshot.json      GitHub snapshot + cursor
  runs/<run>.json    run registry (3.2)
  events.jsonl       append-only transitions, config switches, decisions
  signals/           durable signal queue with acks
  decisions/         open and answered decision requests
  merge-lock.json    merge lock
  agents.md          rendered view
  logs/              process-backend logs
```

A one-time `apm-flow migrate` moves the old files into the new layout. It writes a backup and is safe to run twice.

## 4.5 Commands

| Command | Purpose |
|---|---|
| `apm-flow config [--json] [--sources]` | effective config; `--sources` adds layer, file and expiry per leaf |
| `apm-flow config explain <key>` | the chain of values for one key and which one wins |
| `apm-flow config check` | schema and coherence check of all layers |
| `apm-flow profile list` | local and recommended profiles, the active one marked |
| `apm-flow profile use <name>` | switch the active profile (one step; recorded) |
| `apm-flow profile new <name> [--from repo:<p>\|<local>]` | create a local profile from a template |
| `apm-flow profile set <name> <key> <value>` / `unset` | edit a local profile, validated before writing |
| `apm-flow profile diff <a> [<b>]` | compare two profiles or a profile with the effective config |
| `apm-flow profile export <name>` | print a profile as a recommended-profile file, for a PR |
| `apm-flow override <key> <value> --for 2h --reason …` | temporary change in the runtime layer |
| `apm-flow pause [--provider p] [--until …]`, `resume` | pause and resume (replaces hand-made `PAUSED_DISPATCH`) |
| `apm-flow defer <n> --reason … [--until …]`, `undefer` | deferrals with reasons |
| `apm-flow rules add\|list\|done` | standing maintainer instructions |
| `apm-flow runtime list [--json]` | all runtime entries with expiry |

Every write goes through one `ConfigStore` module that validates the result before it writes, writes atomically, keeps comments in YAML, and appends an event.

## 4.6 Board: Control page

A new **Control** page (a redesign of the Overseer sheet, done as a design draft with before and after screenshots per the design rules).

The page shows each repository lane, with what a maintainer needs to answer: *is it running, in what mode, what is it doing, what waits on me, what did I tell it*.

| Section | Content | Actions |
|---|---|---|
| Health | engine (last tick, errors), overseer agent (state, model, open decisions), Paseo version, preflight warnings | open overseer conversation, restart engine |
| Profile | active profile, its base template, a selector of local profiles, a diff against the base | **switch profile**, edit a value, create from template |
| Effective config | grouped table (providers, roles and models, capacity, quota, review, permissions) with a source badge per value: `kit`, `repo`, `profile:<name>`, `override until 18:00` | edit in profile, override for a while, clear override |
| Providers and quota | per provider: allowed or not, windows from Paseo usage, cooldowns, running agents on it | pause or resume a provider |
| Runtime | pauses, holds, deferrals and rules with reason, author and expiry | release, extend, mark rule done |
| Runs | every run with role, provider, state (including `lost`, `no_report`, `waiting`), age and who started it | open agent, retry, cancel |
| Decisions and permissions | pending decision requests and pending permission requests | answer a decision, approve a permission once or always (always = a grant for every profile) |

**Where a change from the board goes.** There are three kinds of change:

1. **Switch profile**: changes `active`. Takes effect at the next tick.
2. **Edit a profile**: writes that local profile file (layer 3). Lasting, for this repository on this machine.
3. **Override for a while**: writes a runtime entry (layer 4) with an expiry and a reason. Use it for "claude only for the next 2 hours" without touching any profile.

Every write:

- shows a diff and asks for confirmation;
- is validated by the same schema;
- is recorded with the maintainer's login.

The board never writes committed files. "Suggest as template" runs `profile export` and opens the PR flow the board already has for requests.

The board talks to the engine in the same plugin process: reads come from engine subscriptions, writes from `ConfigStore` calls. It no longer re-implements state paths or constants.

Also on the board:

- `Lost` and `No agent` avatars on cards (#162);
- the warning before approving a PR with no verdict (#135);
- why an approved PR waits: blocked on the maintainer, queued behind the merge lock or fleet hold, or post-merge pending (#100, #161).

## 4.7 Migration of existing setups

`apm-flow migrate` (also offered by `apm-flow setup` and the board):

- `.github/apm.yml` → local profile `default`, made active. Repository-fact keys found in it are listed for the maintainer to move into the repository config by PR. The old file is left in place with a header comment and ignored after migration (a warning while it exists).
- `override*.json`, `PAUSED*`, `deferred.txt`, `holds/` → runtime entries.
- `agents.md` running lines and `previous/*/agents.md` open lines → run records with `backend.kind: legacy` and state `lost` unless a live pid or Paseo agent is found. This recovers today's orphans.
- Permission profiles and App keys move to `~/.config/apm/repos/<owner>/<repo>/` (symlink left behind for one release).
