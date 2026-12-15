# Configuration

Settings for the workflow kit. Every key is documented in [workflow/spec/config.md](../workflow/spec/config.md). For setup steps see [setup.md](setup.md).

The config has two sources. **`.github/apm.example.yml` is committed**: the repository's facts and shared settings, which CI, the board and every clone read. **Your local profile** is yours and lives outside the checkout, under `~/.config/apm/repos/<owner>/<repo>/profiles/` (or `$APM_CONFIG_HOME/repos/…`), shared by every clone and worktree of the repository: only the run policy you choose differently (providers, models, capacity, schedule, quota, notifications, report language, identity), layered over the example. `apm-flow config` prints the result. This repository's `verification` has two entries: `client/**` needs before and after screenshots (`npm run screenshots`), and the permission code (`workflow/lib/permissions.mjs`, `policy.mjs`, `rules.mjs`, `providers/**`) needs the diff of the compiled policy, every role and provider, base against tree (`npm run policy-diff -- --ref origin/main --out .apm/tmp/policy`, which writes `policy.diff`). `apm-flow init` creates the profile `default` and makes it active. `apm-flow init --propose` suggests `checks`, a CI workflow and lint presets for the detected stack; `--checks` and `--ci` write them only when you ask.

```yaml
# .github/apm.example.yml (committed)
maintainers: ["@owner"]           # "@owner" is the repository owner
commands:
  test: npm test
  setup: npm ci
checks:                           # your own check commands, one plain command each; pre-allowed for the implementer
verification:                     # paths that need an artifact in the PR body: [{name, paths, artifact, command}]
  typecheck: npm run typecheck    # a Go repository: go vet ./...
  lint: npm run lint
labels:                           # apm-flow init writes the full default list
  - {name: PendingPick, group: state, color: "0E8A16", description: Ready for an agent}
  # ...
```

```yaml
# ~/.config/apm/repos/<owner>/<repo>/profiles/default.yml (yours, outside the checkout)
report: {language: zh-CN}
dispatch: {provider: codex, maxImplementers: 3}
designSkills: {primary: oil-ui, secondary: [oil-motion-effect]}
docSkills: {en: asd-ste100, zh-CN: my-zh-writing-skill}
```

**Which copy of the example is read.** In the primary checkout, the engine and the broker read `.github/apm.example.yml` at the default-branch commit the engine last fetched (recorded in `repo-base.json` in the state directory whenever a planner, reviewer or verifier checkout is made), not from the checkout's files, so a checkout that fell behind still runs the current repository config; `apm-flow config explain` shows `origin/main@<sha>:.github/apm.example.yml` as the source. It is refreshed at those starts, not on every tick. A linked worktree, and a primary checkout where nothing is recorded yet, read their own file. `apm-flow config check` validates the file in your working tree. `apm-flow doctor` warns `repo.checkout` when the primary checkout is on the default branch and behind it: run `git merge --ff-only origin/main` there.

**Worktree seeding (`worktreeSeeds`).** To avoid duplicating large dependency directories across concurrent implementer worktrees, a repository can opt in via `worktreeSeeds` in `.github/apm.example.yml` (each entry is a repo-relative directory or `{path, lockfiles}`). On macOS APFS and Linux reflink filesystems, the engine clones each directory with copy-on-write into new implementer worktrees and writes `.apm/seed.json` so the implementer skips `commands.setup` when every seed is `fresh`, and falls back to `commands.setup` when any seed is `stale`, `fallback`, or `seeded`.

**Coming from v1.** `.github/apm.yml` is no longer read. Without an active local profile every command stops and says so. `apm-flow migrate` imports the v1 state once: `.github/apm.yml` becomes your active profile, `PAUSED*`, provider cooldowns, `deferred.txt`, `holds/` and quota overrides become runtime entries, and agents still running in `agents.md` become runs in state `lost`, so the engine routes them; a retry of one whose issue or PR has since closed is dropped, so closed work never starts again. It is a dry run until `--apply`, keeps a backup and never deletes the old files. It refuses when the repository's facts (`maintainers`, `labels`, ...) are only in `.github/apm.yml`: move them into `.github/apm.example.yml` by PR first. Any other invalid value is named, to fix in `.github/apm.yml` before running it again. Retired keys are dropped with a note: `preMerge`, `postMerge`, `dispatch.timeoutMinutes`, `dispatch.cooldownMinutes` and `dispatch` in `schedule.jobs`. A v1 `dispatch` launchd or systemd unit keeps calling the removed command until you remove it; the note gives its name and the commands.

## Profiles, overrides and the runtime layer

Exactly one local profile is active, and it is complete on its own (no `extends`). The kit ships six built-in **templates** (`agy-only`, `balanced`, `claude-only`, `codebuddy-only`, `frugal`, `muse-only`) available in every repository without copying them; a repository may optionally override or add its own under `.github/apm/profiles/`. A template is never a layer, only a starting point you copy.

```sh
apm-flow profile ls                         # local profiles (* active) and the repository's templates
apm-flow profile new claude-only --from repo:claude-only   # copy a template into a local profile
apm-flow profile use claude-only            # switch in one step; providers it drops are turned off
apm-flow profile use claude-only --drain    # ... or let them finish their remaining work (no new work)
apm-flow profile drain codex --yes          # later: let one finish (without --yes it only explains)
apm-flow profile set claude-only dispatch.maxImplementers 3
apm-flow profile diff claude-only repo:frugal
apm-flow override add dispatch.maxImplementers 1 --for 2h --reason "one issue at a time"
apm-flow config explain dispatch.maxImplementers   # kit -> repo -> profile -> runtime, the winner marked
apm-flow config --sources                   # every value with the layer it came from
apm-flow pause --no-new --reason "wind down" # no new issues from PendingPick/Backlog; in-flight PRs finish revise and verify, and approved ones merge
apm-flow pause --reason "away" --for 3h     # graceful off (drain): live runs finish and report; nothing new starts
apm-flow pause --now --reason "release"     # hard off: cancel and archive live runs now, keeping worktrees and queue
apm-flow resume                             # turn back on; add --drop-stopped or --drop <run,...> to skip stopped runs
apm-flow pause --provider codex --for 1h    # codex gets no work; admission falls back to the next provider
apm-flow defer 135 --reason "size it first" --until-label 'Size:*'
apm-flow rules add "Size:S first, then M"
apm-flow runtime ls
apm-flow permissions ls                     # "always allow" grants, applied under every profile
```

Every write is validated before it is written (a repository fact in a profile, or a role on a provider the profile does not allow, is refused with the reason), written atomically under a lock, and recorded in the state directory's event log. A damaged `runtime.json` is never overwritten: writes stop with the reason, commands that only read go on without the runtime entries and warn, and the engine starts nothing until it is fixed; fix the file or move it aside. Details: [workflow/spec/config.md](../workflow/spec/config.md#layers-profiles-and-the-runtime-layer-config-v2).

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

At 75% in any session quota window, that provider stops taking new implementations, including PendingPick work. Weekly windows do not stop work: when one reaches `quota.weeklyAskPercent` (default 98), the board shows a **Weekly quota** decision that pauses the provider until the weekly reset or keeps it running. Existing work can continue under the usual quota rules. `apm-flow admit --role implementer --issue <n>` shows whether a new implementation can start. Automatic Backlog promotion must also meet its own quota threshold. Backlog promotion counts only Ready issues that can start: an issue that is held, deferred, or whose planner asked a question and waits for the maintainer reserves no slot. Each tick result lists those skipped Ready issues with the reason (`readySkipped`), and a maintainer's answer to a planner's question makes the engine plan the issue again once. If you omit `startWorkPercent`, or set it to `null`, new work uses the general quota threshold.

The overseer only answers the engine's decisions, so a small model is enough: set `overseer.provider`, `overseer.model` and `overseer.effort` in the profile for the agent the engine starts, or choose it in your own Paseo session. Haiku with low effort is a starting point.

When resuming an implementation that stopped before opening a PR, `apm-flow admit --continue` shows that the ordinary quota rules apply, not the start-work threshold.

## Other configuration

**Permissions.** `permissions.rules.<role>` adds allow, ask or deny rules for a role, `permissions.readable` lists extra directories every role may read ([headless-permissions.md](headless-permissions.md)), `permissions.askTimeout` (default `5m`) notifies you once about a request nobody has answered, `permissions.askTimeoutFatal` (default `60m`) notifies you a second time (the run keeps waiting), and `permissions.repeatedDenials` (`threshold`, default `2`; `window`, default `"24h"` or `null` to disable) opens one maintainer-only `rule-gap` decision card with **Allow** and **Ignore** when the same role hits the same non-Tier-0 denial repeatedly. Put them in your profile or in the repository's `.github/apm.yml`. How the rules are judged: [Headless permissions](headless-permissions.md).

**Repository discovery (`apm-flow repos`).** `apm-flow init` and `apm-flow setup` record the repository's slug, canonical primary checkout path and last-seen timestamp in `${APM_CONFIG_HOME:-${XDG_CONFIG_HOME:-~/.config}/apm}/repositories.json` (storing no secrets), and repo-scoped CLI commands refresh the entry on use. Linked worktrees normalize to their primary checkout path. Run `apm-flow repos [list] [--json] [--scan <dir>]...` from any directory to enumerate every APM repository on the machine: it combines the registry with an optional read-only scan of one or more root directories (repeat `--scan <dir>` for multiple roots) for checkouts containing `.github/apm.example.yml` or `.github/apm.yml`, de-duplicated by slug (registry wins over scan). Missing, moved, non-git, or unconfigured checkouts are reported as skipped rather than failing the command, and discovered repositories are never modified.

**Design skills are recommended, never required.** `designSkills` names one primary skill that leads `Design` work and up to two secondary ones; the kit recommends only `oil-ui`, and a repository puts its recommendation in `.github/apm.example.yml` (this one: `oil-ui`). The design agent uses those that are installed and designs without them otherwise. `apm-flow doctor` warns (`design.skills`) when one is missing for the dispatch provider, and the overseer then asks you once whether to install it.

**Writing skills are recommended, never required.** `docSkills` maps a document language to a writing skill, for example `docSkills: {en: asd-ste100}`. Every role writes and revises repository documents, the kit's skill and agent files, contribution documents, and GitHub issue, PR and comment text with the skill for that text's language. An exact tag wins. Then its base language applies, so `en-US` uses `en`. For English, the kit recommends `asd-ste100`. It gives Simplified Technical English, and you install it as a user or repository skill for your provider. A repository puts its recommendation in `.github/apm.example.yml`. This one uses `en: asd-ste100`. Each developer may choose another skill in a local profile, and an empty value turns a language off, as in `docSkills: {en: ""}`. Agents use a skill only when it is installed and write without it otherwise. `apm-flow doctor` warns as `doc.skills` when a configured skill is missing for the dispatch provider, and the setup skill offers to install it.

**Models, pools, reasoning effort, multi-provider routing and quota fallback.** Each provider names models as tiers (`light`, `standard`, `deep`), optional reasoning `efforts` (`low`, `medium`, `high`, `xhigh`, `max`), and optional **quota pools** (`providers.<name>.pools.<pool>`) when one CLI tracks separate quota buckets (for example `agy:gemini` and `agy:claude-gpt`, each with its own `S` / `M` / `L` candidate model lists). The engine's admission picks the provider or pool for each run, falling back down the role's configured list when a provider is paused or over quota; `apm-flow admit` prints its choice and `apm-flow model <issue|role> --provider <target> --json` the model (it returns the candidate model list, default effort and `sizeFrom`: whether the size came from a label, a mode label or `models.default`; `apm-flow start --effort` overrides the effort). The overseer reads and labels an issue without a `Size:` label (S, M or L); `apm-flow pool` marks such issues `[no Size label]`. Size picks the model list, `efforts` picks the reasoning depth: unsized work runs as `M` (built-in `models.default: M`, which on Claude is sonnet then opus at `efforts.M: medium` and on `agy:gemini` is `gemini-4-neon-medium` then `gemini-4-neon-high` — the same model list and effort a `Size:M` issue gets), never the deepest setting by accident, and `apm-flow doctor` warns when an implementer's `models.default` starts deeper than its `M` entry. Built-in `agy` commands do not pass `--effort` because `agy` model names already encode depth (e.g. `gemini-4-neon-medium`); `apm-flow model` reports the effort implied by the chosen model name, and `apm-flow doctor` warns (`agy.effort.<target>`) if a configured `agy` command passes `--effort` together with a depth-suffixed model. An `agy` review run gets its role's permission rules from the role policies, plus what the repository's `.github/apm/agy-settings.json` adds ([Headless permissions](headless-permissions.md)), so a second maintainer or a new machine needs no hand-edited `~/.gemini` file. Set `dispatch.providers` and `dispatch.roles` in your profile (`apm-flow profile set`), and adjust quota thresholds directly with `apm-flow quota set`:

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

| Provider | Headless run | Review tool | Skills | Verifier |
|---|---|---|---|---|
| Claude Code (`claude`) | `claude -p` | `code-review` skill | `~/.claude/skills` | `~/.claude/agents/apm-verifier.md` |
| CodeBuddy Code (`codebuddy`) | `codebuddy -p` | `code-review` skill | `~/.codebuddy/skills` | `~/.codebuddy/agents/apm-verifier.md` |
| Antigravity CLI (`agy`) | `agy -p --settings <rules>` | `agy -p --mode plan --settings <rules>` | `~/.gemini/config/skills` | installed as a skill |
| Codex (`codex`) | `codex exec` | `codex exec review` | `~/.agents/skills` | `~/.codex/agents/apm-verifier.toml` |
| OpenCode (`opencode`) | `opencode run` | `opencode run --agent plan` | `~/.config/opencode/skills` | installed as a skill |
| Muse (`muse`) | `muse exec --disable-approval --trust-workspace --disable-request-user-input` | `muse exec --disable-write --sandbox-network restricted` | `~/.config/muse/skills` | installed as a skill |
| other | `providers.<name>.command` | `providers.<name>.review` | `providers.<name>.skillsDir` | installed as a skill |

`providers.<name>.skillsDir` and `providers.<name>.agentsDir` name where a provider's skills and agents are installed. Each is a mapping with `user` (a directory path; `~` or a `~/…` path stands for the home directory) and `project` (a path relative to the repository checkout). `agentsDir` also takes `format`, `md` or `toml`. Without `agentsDir`, the verifier agent is installed as a skill and run in a separate session.

```yaml
providers:
  acme-agent:
    command: [acme, run, --yes, "{prompt}"]
    skillsDir: {user: ~/.acme/skills, project: .acme/skills}
    agentsDir: {user: ~/.acme/agents, project: .acme/agents, format: md}
```

**Quota from Paseo, fallback and recovery.** Usage comes from Paseo (`paseo usage ls`); APM starts no provider CLI to read it. Every tick the engine caches it in `usage.json`; with the guard on, a provider (or pool, by its `quotaGroup`) whose window reaches its `pausePercent` gets a provider pause until the window resets, and admission falls back down the role's ordered list (`dispatch.roles.<role>`, else `dispatch.providers`, else `[dispatch.provider]`), switching model, effort and permissions with it and never launching an unlisted provider. Once usage is under the threshold the engine lifts its own pause; a pause you wrote (`apm-flow pause --provider <p>`) stays until you lift it (`apm-flow resume --provider <p>`). Usage Paseo cannot read (CodeBuddy, OpenCode, Muse), or a report older than an hour, counts as unknown: the provider stays available and `apm-flow doctor` warns. No GitHub comment is posted about quota; `apm-flow quota`, `apm-flow status` and `apm-flow overseer start` show it. `apm-flow admit --force` ignores quota for one start, never a pause.
