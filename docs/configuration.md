# Configuration

Settings for the workflow kit. Every key is documented in [workflow/spec/config.md](../workflow/spec/config.md). For setup steps see [setup.md](setup.md).

The config has two sources. **`.github/apm.example.yml` is committed**: the repository's facts and shared settings, which CI, the board and every clone read. **Your local profile** is yours and lives outside the checkout, under `~/.config/apm/repos/<owner>/<repo>/profiles/` (or `$APM_CONFIG_HOME/repos/…`), shared by every clone and worktree of the repository: only the run policy you choose differently (providers, models, capacity, schedule, quota, notifications, report language, identity), layered over the example. `apm-flow config` prints the result. `apm-flow init` creates the profile `default` and makes it active.

```yaml
# .github/apm.example.yml (committed)
maintainers: ["@owner"]           # "@owner" is the repository owner
commands:
  test: npm test
  setup: npm ci
labels:                           # apm-flow init writes the full default list
  - {name: PendingPick, group: state, color: "0E8A16", description: Ready for an agent}
  # ...
```

```yaml
# ~/.config/apm/repos/<owner>/<repo>/profiles/default.yml (yours, outside the checkout)
report: {language: zh-CN}
dispatch: {provider: codex, maxImplementers: 3}
designSkills: {primary: oil-ui, secondary: [oil-motion-effect]}
```

**Coming from v1.** `.github/apm.yml` is no longer read. Without an active local profile every command stops and says so. `apm-flow migrate` imports the v1 state once: `.github/apm.yml` becomes your active profile, `PAUSED*`, provider cooldowns, `deferred.txt`, `holds/` and quota overrides become runtime entries, and agents still running in `agents.md` become runs in state `lost`, so the engine routes them. It is a dry run until `--apply`, keeps a backup and never deletes the old files. It refuses when the repository's facts (`maintainers`, `labels`, ...) are only in `.github/apm.yml`: move them into `.github/apm.example.yml` by PR first.

## Profiles, overrides and the runtime layer

Exactly one local profile is active, and it is complete on its own (no `extends`). The repository may commit **templates** in `.github/apm/profiles/` (the kit ships `balanced`, `claude-only`, `codebuddy-only`, `frugal`): a template is never a layer, only a starting point you copy.

```sh
apm-flow profile ls                         # local profiles (* active) and the repository's templates
apm-flow profile new claude-only --from repo:claude-only   # copy a template into a local profile
apm-flow profile use claude-only            # switch in one step
apm-flow profile set claude-only dispatch.maxImplementers 3
apm-flow profile diff claude-only repo:frugal
apm-flow override add dispatch.maxImplementers 1 --for 2h --reason "land one at a time"
apm-flow config explain dispatch.maxImplementers   # kit -> repo -> profile -> runtime, the winner marked
apm-flow config --sources                   # every value with the layer it came from
apm-flow pause --reason "away" --for 3h     # nothing starts until it expires or apm-flow resume
apm-flow pause --provider codex --for 1h    # codex gets no work; admission falls back to the next provider
apm-flow defer 135 --reason "size it first" --until-label 'Size:*'
apm-flow rules add "Size:S first, then M"
apm-flow runtime ls
apm-flow permissions ls                     # "always allow" grants, applied under every profile
```

Every write is validated before it is written (a repository fact in a profile, or a role on a provider the profile does not allow, is refused with the reason), written atomically under a lock, and recorded in the state directory's `events.jsonl`. A damaged `runtime.json` is never overwritten: writes stop with the reason, commands that only read go on without the runtime entries and warn, and the engine starts nothing until it is fixed; fix the file or move it aside. Details: [workflow/spec/config.md](../workflow/spec/config.md#layers-profiles-and-the-runtime-layer-config-v2).

## Single Claude subscription

If Claude is your only worker provider, start with two concurrent implementers and one independent reviewer per PR in the second review round. Merge these settings into your local profile (`apm-flow profile show` prints it).

```yaml
dispatch:
  provider: claude
  providers: [claude]
  maxImplementers: 2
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

Under the built-in Claude tiers, S runs on Sonnet with low effort. M and unsized work run on Sonnet with medium effort. The reviewer and verifier also use Sonnet. Check `apm-flow config` for any inherited `dispatch.roles` entries that send work to other providers, and use `apm-flow model <issue|role> --provider claude --json` to check the model and effort.

At 75% in any quota window, that provider stops taking new implementations, including PendingPick work. Existing work can continue under the usual quota and cooldown rules. Run `apm-flow quota --start-work` to check whether a new implementation can start. Automatic Backlog promotion must also meet its own quota threshold. If you omit `startWorkPercent`, or set it to `null`, new work uses the general quota threshold.

Choose the interactive overseer's model in the launcher or Paseo session. Haiku with low effort is a starting point for routine coordination. Landing normally inherits the implementer's model.

When resuming an implementation that stopped before opening a PR, add `--continue` to `apm-flow spawn --phase implement`. This applies the ordinary quota and cooldown rules.

## Other configuration

**Design skills are recommended, never required.** `designSkills` names one primary skill that leads `Design` work and up to two secondary ones; the kit recommends only `oil-ui`, and a repository puts its recommendation in `.github/apm.example.yml` (this one: `oil-ui`). The design agent uses those that are installed and designs without them otherwise. `apm-flow doctor` warns (`design.skills`) when one is missing for the dispatch provider, and the overseer then asks you once whether to install it.

**Models, pools, reasoning effort, multi-provider routing and quota fallback.** Each provider names models as tiers (`light`, `standard`, `deep`), optional reasoning `efforts` (`low`, `medium`, `high`, `xhigh`, `max`), and optional **quota pools** (`providers.<name>.pools.<pool>`) when one CLI tracks separate quota buckets (for example `agy:gemini` and `agy:claude-gpt`, each with its own `S` / `M` / `L` candidate model lists). Before creating an agent, the overseer checks `apm-flow quota --role <role>` (to pick the active provider/pool or fall back down the role's configured list when a provider is over quota or in runtime cooldown) and `apm-flow model <issue|role> --provider <target> --json` (which returns the candidate model list, default effort and `sizeFrom`: whether the size came from a label, a mode label or `models.default`; the overseer may override `--effort` based on task complexity). It runs that check for **every** issue it dispatches, and reads and labels an issue without a `Size:` label (S, M or L) before starting it; `apm-flow pool` marks such issues `[no Size label]`. Size picks the model list, `efforts` picks the reasoning depth: unsized work runs as `M` (built-in `models.default: M`, which on Claude is opus then sonnet at `efforts.M: medium` and on `agy:gemini` is `gemini-4-neon-medium` then `gemini-4-neon-high` — the same model list and effort a `Size:M` issue gets), never the deepest setting by accident, and `apm-flow doctor` warns when a worker's `models.default` starts deeper than its `M` entry. Built-in `agy` commands do not pass `--effort` because `agy` model names already encode depth (e.g. `gemini-4-neon-medium`); `apm-flow model` reports the effort implied by the chosen model name, and `apm-flow doctor` warns (`agy.effort.<target>`) if a configured `agy` command passes `--effort` together with a depth-suffixed model. The lander calls back the PR's original implementer and keeps its provider, pool and model, unless that provider hits a runtime limit: then the lander falls back down the `lander` role's list. Every headless `agy` run gets its role's permission rules from the role policies, plus what the repository's `.github/apm/agy-settings.json` adds ([Headless permissions](headless-permissions.md)), so a second maintainer or a new machine needs no hand-edited `~/.gemini` file. Set `dispatch.providers` and `dispatch.roles` in your `.github/apm.yml`, and adjust quota thresholds directly with `apm-flow quota set`:

```yaml
dispatch:
  provider: agy:gemini
  providers: [agy:gemini, agy:claude-gpt, claude]
  roles:
    planner: [claude, agy:claude-gpt, agy:gemini]
    implementer: [agy:gemini, agy:claude-gpt, claude]
    reviewer: [claude]
  permissionMode: auto   # requires the overseer session to run in auto mode or higher
quota:
  enabled: true
  pausePercent: 90
  providers: {"agy:gemini": {pausePercent: 90}, "agy:claude-gpt": {pausePercent: 90}, claude: {pausePercent: 90}}
providers:
  claude:
    tiers: {light: haiku, standard: sonnet, deep: opus}
    models: {S: [standard], M: [deep, standard], L: [deep], default: M}   # unsized work runs as M
    roles: {verifier: [standard], reviewer: [standard], planner: [deep], setup: [light]}
    efforts: {light: low, standard: medium, deep: high, M: medium, default: medium}
  agy:
    pools:
      gemini:
        quotaGroup: gemini
        models: {S: [gemini-4-neon-medium, gemini-4-carbon-high], M: [gemini-4-neon-medium, gemini-4-neon-high], L: [gemini-4-neon-xhigh, gemini-4-neon-high], default: M}
      claude-gpt:
        quotaGroup: claude-gpt
        models: {S: [claude-sonnet-5-5-high, claude-sonnet-5-5-medium], M: [claude-opus-5-5-medium, claude-sonnet-5-5-high], L: [claude-opus-5-5-high], default: M}
```

| Provider | Headless run | Review tool | Skills | Verifier | Quota reader |
|---|---|---|---|---|---|
| Claude Code (`claude`) | `claude -p` | `code-review` skill | `~/.claude/skills` | `~/.claude/agents/apm-verifier.md` | `claude -p` stream |
| CodeBuddy Code (`codebuddy`) | `codebuddy -p` | `code-review` skill | `~/.codebuddy/skills` | `~/.codebuddy/agents/apm-verifier.md` | — |
| Antigravity CLI (`agy`) | `agy -p --settings <rules>` | `agy -p --mode plan --settings <rules>` | `~/.gemini/config/skills` | installed as a skill | `agy usage` |
| Codex (`codex`) | `codex exec` | `codex exec review` | `~/.agents/skills` | `~/.codex/agents/apm-verifier.toml` | session logs |
| other | `providers.<name>.command` | `providers.<name>.review` | `providers.<name>.skillsDir` | installed as a skill | — |

**Quota fallback, auto-recovery and manual re-dispatch.** Both pre-dispatch checks (`apm-flow quota`, `apm-flow spawn`, `apm-flow dispatch`) and mid-run rate limits in `apm-flow dispatch` fall back down the role's configured ordered list (`dispatch.roles.<role>`, else `dispatch.providers`, else `[dispatch.provider]`) without launching unlisted CLIs. Each fallback switches model, reasoning effort and local permissions to the chosen provider or pool. When a dispatched run hits a usage limit mid-run, the dispatcher records a per-provider cooldown in `dispatch.json` (`providerCooldowns`, isolating pools such as `agy:gemini` and `agy:claude-gpt`) and immediately retries the work in the same worktree on the next available configured provider (recorded cooldowns are honored even when `quota.enabled: false`; with no quota, no cooldown and no `PAUSED`, `apm-flow quota` and `watch` report that the guard is off). When every configured provider for the role is unavailable, no GitHub comment is posted; instead the explanation — every provider tried, why each was skipped (quota threshold, probe error, or runtime cooldown), and the earliest reset time — appears across operator surfaces: `PAUSED` (shown read-only in the board's `OverseerSheet`), `apm-flow quota`, `apm-flow status` (read-only, zero live probes), `logs/dispatch.log`, desktop notifications (`notify`), and `apm-flow watch`. The pause stops new work only (implement, revise, planning and the like); `land`, `reject` and `requeue` still run. Blocked work returns to `PendingPick` / `PendingReview` without being marked handled, and recovers automatically once any provider's quota window or cooldown resets: `evaluateQuotaGate` clears `PAUSED`, the next scheduled `apm-flow dispatch` resumes automatically, and `apm-flow watch` waits quietly while paused until recovery, then wakes the overseer with `quota recovered: <provider> available…`. `apm-flow spawn` shares this gate with `dispatch`. Without `--provider` it falls back automatically and exits 3 with the exhaustion explanation instead of launching an exhausted primary provider. With `--provider <p>` it checks only `<p>` (quota threshold, probe error, runtime cooldown; landing ignores just the soft threshold) and, when `<p>` is unavailable, exits 3 with the reason and the options (wait, `apm-flow quota resume --provider <p>`, another provider, or `--force`) and never switches provider by itself. `apm-flow spawn --force` ignores quota thresholds and cooldowns, as `dispatch --force` does. A spawned worker that ends on a rate limit (a log ending in "429 Too Many Requests", `RESOURCE_EXHAUSTED`, "usage limit reached" and the like) and posted no report, or a stuck or failed one, records the same per-provider cooldown a dispatched run does: the `report parse --issue <n> --record --role <role> --agent <id> --provider <p>` command the overseer runs when `watch` says `agent ended` reads the end of the worker's log (`logs/spawn-issue-…-<id>-…`) and writes the cooldown. Every write to `dispatch.json` (dispatch, worker exit, `quota resume`) is a read-modify-write under the `dispatch.json.lock` mutex, so concurrent writers never drop each other's cooldown. The provider-specific wording stays in the shared pattern list (`protocol.mjs`); the quota and cooldown logic does not know any one provider. To re-dispatch manually without waiting for reset, run `apm-flow quota resume [--provider <name>] [--hours <n>] [--dispatch]` (clears `PAUSED`, runtime cooldowns and cached probe errors, writes a temporary override for `--hours` hours, default 5, which makes the guard ignore usage while a provider that refused work stays in cooldown; with `--dispatch`, which cannot be combined with `--json`, runs `dispatch` immediately) or `apm-flow dispatch --force` (bypasses pause and cooldowns for one immediate run).
