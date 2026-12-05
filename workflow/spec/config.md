# Configuration: `.github/apm.example.yml` and `.github/apm.yml`

Two files, one config:

| File | Committed | Holds | Read by |
|---|---|---|---|
| `.github/apm.example.yml` | yes | the repository's shared baseline: maintainers, labels, commands, branch and worktree rules, issue types, review domains, approve command, board keys | everyone; CI and the APM board in Paseo (from the default branch), and fresh clones as is |
| `.github/apm.yml` | **no**, git-ignored | one developer's own choices, only what differs: provider, models, cap, schedule, quota, notifications, report language, identity | `apm-flow` and the agents on that developer's machine |

The effective config is the personal file layered over the example: mappings merge key by key, and a list or a value in the personal file replaces the example's. Either file may be missing (then the other alone counts; with neither, the defaults below do not suffice and `apm-flow` asks for `init`). Agents work in linked worktrees, which have no copy of the git-ignored file, so `apm-flow` reads the primary checkout's. `apm-flow config` prints the effective config and the files behind it; agents read settings from it rather than from either file.

`apm-flow init` writes the example from [the template](../templates/apm.example.yml) and your own file from [this one](../templates/apm.personal.yml), and adds yours to `.gitignore`. It never replaces your file. `apm-flow doctor` validates both together and warns when `.github/apm.yml` is committed next to an example. Nothing stops a developer from overriding a shared key in their own file; it then holds only on their machine.

A repository from before the split commits `.github/apm.yml` and has no example. It keeps working; `git mv .github/apm.yml .github/apm.example.yml` in a PR converts it, after which `apm-flow init` writes each developer's own file.

Every key is optional except `maintainers` and `labels`.

| Key | Default | Meaning |
|---|---|---|
| `maintainers` | — | GitHub logins whose comments and reviews are signals ([states.md](states.md) §3). `"@owner"` means the repository owner, from the origin remote. The first entry is requested as reviewer on agent PRs and assigned to agent issues. The APM board reads it too, from the shared `.github/apm.example.yml` only: a verifier report comment by you or an entry here can move a PR labeled `Working` to To review. A value that is not a non-empty list of logins is shown as an error in the board's Settings, and the board then trusts only your own reports. |
| `identity` | `human` | `human`: agents use the maintainer's `gh` login; `apm-flow doctor` warns `identity.bot` (a bot identity is strongly recommended). `app`: agents write as the maintainer's own GitHub App through the wrappers in `apm-flow identity path`; `apm-flow identity guide` walks through creating it, `identity keys` saves its key and sets this. |
| `appSlug` | `""` | With `identity: app`, required: the App's slug (the part of `github.com/apps/<slug>`). Only its bot login `<appSlug>[bot]` and the maintainers are trusted: their `apm:report` comments count, and they may make `Backlog` work dispatchable. Other bots are not trusted. |
| `agentPrefix` | `true` | Agents start titles, bodies and comments with `[<agent>]`. |
| `report.language` | `en` | Language of the overseer's reports to the maintainer ([report.md](report.md)). |
| `approveCommand` | `/approve` | On a PR a maintainer opened (GitHub forbids approving your own PR), this exact comment after the newest commit approves it ([states.md](states.md) §3). |
| `verifierMemory` | `.github/apm/verifier-memory.md` | The verifier's repository memory, git-ignored by `init` so it stays local to the primary checkout; see [memory.md](memory.md). |
| `board.unblockTo` | `PendingPick` | The APM board: where "Reply & unblock" moves a blocked card. |
| `board.verdictPattern` | `verdict\|review` | The APM board: the newest PR comment whose first 80 characters match this regex (case-insensitive) is shown as the verdict. |
| `board.blockedTemplate` | the `<!-- apm:blocked -->` template | The APM board: the comment posted when a card is blocked; must contain `{reason}` and `{needed}`. |
| `branchPrefix` | `agent/issue-` | Agent branches are `<branchPrefix><issue>`. This is how PRs map to issues. |
| `worktreeDir` | `.worktrees` | Agent worktrees: `<worktreeDir>/issue-<n>` in the primary checkout. Add it to `.gitignore`. |
| `dependsPattern` | `Depends on #(\d+)` | Regex with one group capturing an issue number. Ready issues with an open dependency wait. |
| `issueTypes` | `[]` | Native issue types every issue must have; `[]` turns the check off. |
| `intake.state` | `Triage` | The APM board's **New request**: the state a filed issue starts in, `Triage` or `Backlog` (the states an issue may be opened in, [states.md](states.md) §1), and a state label of the repository. `Backlog` lets agents pick unreviewed requests on their own once `PendingPick` is empty (§1.1). Shared: set it in `.github/apm.example.yml`, since the board reads only that file; a value in a personal `.github/apm.yml` has no effect on the board. |
| `intake.language` | `""` | The language of filed issues, a BCP 47 tag such as `en` or `zh-CN`; empty means the language of the request. |
| `intake.guidance` | `""` | Extra instructions for the drafting agent, e.g. "Name the screen or command affected." |
| `nativeStatus` | `false` | `apm-flow audit` mirrors states into GitHub's native issue Status (Backlog, Todo, In progress, In review). |
| `commands.test` | `npm test` | The full test command agents must pass. |
| `commands.setup` | `""` | Run once in a new agent worktree (e.g. `npm ci`). |
| `commands.deploy` | `""` | Run in the primary checkout after a merge. Empty means no deploy step. |
| `postMerge` | `""` | A Markdown file in the repository with its own post-merge steps (deploy, smoke tests, release notes), which the merging agent follows after the common flow's deploy step ([landing.md](landing.md)). Set it in the shared `.github/apm.example.yml`, since it is the repository's flow, not a personal choice. Empty means none. Doctor warns when the file is missing. |
| `designSkills.primary` | `""` | The design skill that leads `Design` work, e.g. `oil-ui` (the kit's only recommendation). A recommendation, never a requirement: the design agent uses it when installed and works without it. Doctor warns (`design.skills`) when it is not installed for the dispatch provider, and the overseer then asks the maintainer whether to install it. A repository recommends one in `.github/apm.example.yml`; each developer may override it in their own `.github/apm.yml`. |
| `designSkills.secondary` | `[]` | Up to two more design skills for a second opinion or one aspect (motion, a platform); needs a primary. Same rules as the primary. To turn the recommendation off in your own `.github/apm.yml`, set both: `designSkills: {primary: "", secondary: []}` (mappings merge, so a shared secondary list would otherwise stay). |
| `dispatch.provider` | `claude` | Default provider for headless runs (`apm-flow dispatch`) and fallback when `dispatch.providers` / `dispatch.roles` are empty. |
| `dispatch.providers` | `[]` | Participating providers in priority order (e.g. `[agy, claude]`). `[]` means only `[dispatch.provider]`. When a provider hits its quota wall, the next provider in the list takes over. |
| `dispatch.roles` | `{}` | Optional per-role provider routing (`implementer`, `planner`, `verifier`, `reviewer`, `lander`, `setup`), each a provider or pool target (`claude`, `agy:gemini`, `agy:claude-gpt`) or ordered fallback list (e.g. `planner: [claude, agy:claude-gpt, agy:gemini]`, `implementer: [agy:gemini, agy:claude-gpt, claude]`, `reviewer: [claude]`). Landers still call back the PR's original implementer first. |
| `dispatch.permissionMode` | `accept-edits` | Permission mode for headless runs: `accept-edits` (safe default), `auto` (maps to `--permission-mode auto` on Claude Code and `--mode auto` on `agy`; requires the overseer session itself to run in `auto` mode or higher), or `plan`. |
| `dispatch.maxImplementers` | `5` | The overseer's cap on implementers running in parallel. `apm-flow dispatch` runs one job at a time and uses it only as the default `dispatch.backlog.maxPerRun`. |
| `dispatch.backlog.enabled` | `true` | Let the overseer and the dispatcher promote `Backlog` issues when `PendingPick` has nothing ready ([states.md](states.md) section 1.1). |
| `dispatch.backlog.quotaPercent` | `70` | Promote only while every quota window is below this (1–100); keep it under `quota.pausePercent` so work in flight keeps headroom. With `quota.enabled: false` or an unreadable quota, only the cap applies. |
| `dispatch.backlog.maxPerRun` | `null` | At most this many promotions per dispatcher run; `null` means `dispatch.maxImplementers`. |
| `dispatch.backlog.exclude` | `[]` | Label names (from `labels`) whose issues are never auto-picked, e.g. `[Area:Design]`. |
| `dispatch.timeoutMinutes` | `240` | A headless run is stopped after this long (a positive number). |
| `dispatch.cooldownMinutes` | `30` | Wait after a provider limit when its message has no reset time. |
| `schedule.jobs` | `[]` | Any of `dispatch`, `report`, `audit`. `apm-flow schedule install` sets them up, and doctor checks they are installed. |
| `schedule.intervalMinutes` | `10` | How often scheduled jobs run. With cron it must divide an hour (e.g. 10, 15) or be whole hours dividing a day. |
| `quota.enabled` | `false` | Pause new work (or fall back to the next participating provider) when usage reaches `quota.pausePercent`. May be updated directly via `apm-flow quota set`. |
| `quota.pausePercent` | `90` | Global threshold for any usage window (1–100). |
| `quota.providers` | `{}` | Optional per-provider overrides (`<name>: {enabled, pausePercent}`), allowing independent thresholds per provider. |
| `stats.prices` | `{}` | Prices for `apm-flow stats`, over its built-in Claude API list: `<model id>: {input, output, cacheRead, cacheWrite, cacheWrite1h}` in USD per million tokens. `input` and `output` are required; a missing cache price is 0.1x (read), 1.25x (write) or 2x (1-hour write) the input price. A model id matches exactly, without a `-YYYYMMDD` suffix, or by the longest listed prefix. |
| `review.providers` | `[]` | Reviewers for the parallel review round, assigned round-robin in this order. `[]` means `dispatch.roles.reviewer`, else `dispatch.providers`, else `dispatch.provider` then every provider under `providers`. |
| `review.maxReviewers` | `2` | At most this many parallel reviewers (slices). |
| `review.domains` | frontend, backend, docs | `[{name, paths: [globs], focus}]` in priority order. Tests follow the code they test, and unmatched files go to `other`. |
| `providers.<name>` | built-in adapters | Overrides or new providers: `command`, `tiers`, `models` (string or list of candidate models per size/mode), `roles` (string or list), `efforts`, `pools` (named quota pools such as `agy:gemini` and `agy:claude-gpt`, each with its own `quotaGroup`, `tiers`, `models`, `roles`, `efforts`), `review`, `skillsDir`, `agentsDir` (below). |
| `notify` | `[]` | Desktop notification command, with `{title}` and `{message}`. Pass them as separate arguments, never inside a script string (the text can contain quotes). The template has the macOS `osascript` form. An argument that expands to an empty value is dropped and the rest shift, so read the message as the last argument (`item -1`). |
| `labels` | — | The label list, see [labels.md](labels.md). Colors are quoted six-digit hex strings. The board's drafting agent may suggest labels of the `priority` and `area` groups. |

When installed on the overseer's host, scheduled `dispatch` skips a fresh overseer claim and can take over after it expires or is released. Dispatcher and overseer claims use the same lock arbitration. An overseer claim or refresh is refused while the dispatcher holds ownership.

The board checks `maintainers` (when set; unset is an `apm-flow` error but not a board one), `intake`, `issueTypes` and the label groups with the same rules as `apm-flow` (`server/workflow.ts` and `workflow/lib/config.mjs`, kept aligned by `test/workflow-align.test.mjs`); a bad key falls back to its default with the error shown in the board's Settings. The board's issue formats are the repository's own issue forms (`.github/ISSUE_TEMPLATE/*.yml`, `config.yml` excepted), else the kit's (`workflow/templates/github/ISSUE_TEMPLATE`).

## Providers

The adapter table in [`workflow/lib/providers.mjs`](../lib/providers.mjs) knows these providers:

| | Claude Code (`claude`) | Codex (`codex`) | Antigravity CLI (`agy`) |
|---|---|---|---|
| headless run | `claude -p {prompt} --model={model} --effort={effort} --permission-mode acceptEdits` | `codex exec --sandbox workspace-write -C {cwd} --model={model} {prompt}` (checked against Codex CLI 0.173.0) | `agy -p {prompt} --model={model} --effort={effort} --mode accept-edits`, plus `--settings <role's rules>` (below) |
| tiers (names for models) | `light: haiku`, `standard: sonnet`, `deep: opus` | none | `light: gemini-4-carbon-low`, `standard: gemini-4-neon-medium`, `deep: gemini-4-neon-high` |
| models: the implementer's model by label (a mode label decides alone, its model or `default`; otherwise the size label; by full name or the part after `Key:`); a tier or a model id | `S: standard`, `default: deep` | provider default | `S: standard`, `default: deep` |
| roles: the model for `verifier`, `reviewer`, `planner`, `setup`; a tier or a model id | `verifier: standard` | provider default | `verifier: standard`, `reviewer: standard`, `planner: deep`, `setup: light` |
| efforts (`low`, `medium`, `high`, `xhigh`, `max`): default reasoning effort per tier, label or role; overridable by the overseer at dispatch time (`--effort`) | `light: low`, `standard: medium`, `deep: high`, `default: medium` | none | `light: low`, `standard: medium`, `deep: high`, `default: medium` |
| review tool | skill `code-review`; headless `claude -p "Run the code-review skill …"` | `codex exec review --base {base} "Review only these files: {files}. Focus: {focus} …"` (read-only sandbox) | `agy -p "Review the changes {base}...{head} …" --model={model} --effort={effort} --mode plan`, plus `--settings <reviewer rules>` |
| skills (user / project) | `~/.claude/skills` / `.claude/skills` | `~/.agents/skills` / `.agents/skills` | `~/.gemini/config/skills` / `.agents/skills` |
| agents (user / project) | `~/.claude/agents/*.md` / `.claude/agents` | `~/.codex/agents/*.toml` / `.codex/agents` | installed as a skill (`apm-verifier`) |
| overseer guard hook (optional) | PreToolUse hook in `~/.claude/settings.json` / `.claude/settings.json` | none; the report envelope and routing table apply | none; the report envelope and routing table apply |
| quota reader | one cheap `claude -p` call, which reports its usage windows | the newest Codex session logs | `agy usage` (filtered to Gemini or Claude/GPT bucket based on configured models) |

**Choosing a model.** Before an agent is created, `apm-flow model <issue>` (an implementer, by the issue's labels) or `apm-flow model <role>` gives its model; `apm-flow model` alone lists the tiers and what uses them. The lander and a reviser are the implementer called back, so they keep its model; when the dispatcher has to start a fresh run for them, it uses the issue's model too. Reviewers get `roles.reviewer`, passed to a subagent and to a review command through `{model}`; a review command without `{model}` (Codex's built-in one, or your own) runs on its provider's default. A role without a model uses the provider's or the agent definition's own default. Tiers resolve one level: a tier's value is always a model id, never another tier's name. The `.github/apm.example.yml` template carries a suggested set; tiers are usually a personal choice, in `.github/apm.yml`.

Command templates are lists of arguments with the placeholders `{prompt}`, `{model}`, `{cwd}` for runs, and `{base}`, `{head}`, `{files}`, `{focus}`, `{model}` for reviews. An argument whose placeholder expands to an empty value is dropped, so `--model={model}` disappears when no model is set.

The defaults keep each provider's permission checks or sandbox on. Headless agents act on issue and PR text, which anyone who can comment can influence, so turning them off is an explicit opt-in: set `providers.claude.command` with `--dangerously-skip-permissions` or `providers.codex.command` with `--dangerously-bypass-approvals-and-sandbox` (commented examples in the template). `apm-flow schedule install dispatch` warns about unattended runs and says when the dispatch command is unsandboxed. With the defaults, headless runs cannot push or open PRs until those tools are allowed in the provider's own settings (README, "Headless permissions"); `apm-flow doctor` warns while they are missing. A run that needs a tool the provider does not allow reports `failed` or `needs-user`.

**agy permission rules.** `agy -p` cannot prompt: it denies every tool no rule allows. The rules come with the repository, not from one person's `~/.gemini/antigravity-cli/settings.json`:

- **File.** `.github/apm/agy-settings.json` (committed), else the kit's `workflow/templates/agy-settings.json`. It is JSON with `groups` (each a `description`, an `allow` list and an optional `deny` list of agy rules, `action(target)`) and `roles` (each role's list of group names). The defaults: `read` for `verifier`, `reviewer` and `planner`; `read`, `tests` and `write` for `implementer`; those and `land` for `lander`. A `review` group (the headless reviewers `apm-flow review plan` returns: `agy -p`, `claude -p`, `codex exec`) is defined but given to no role: as word prefixes these rules also allow each CLI's permission-bypass flag, so a run with it can leave the rules entirely, and deny rules for the flags do not cover a reordered or abbreviated flag. Without it, an agy implementer marks the round-two slices it cannot start as not done (apm-polish-pr); adding it to `roles.implementer` and `roles.lander` is the maintainer's trade-off (SECURITY.md). `tests` is its own group: whether the verifier runs code is the maintainer's choice. Without it, an agy verifier runs no command outside its read rules, `commands.test` and memory always-check commands included (a denied command empties its whole answer), and judges the tests from CI. `gh pr merge` and `{deploy}` are in a `land` group only the lander gets.
- **Placeholders.** agy matches only absolute paths with symlinks resolved (tested with agy 1.5.24: `~`, `$HOME` and `..` do not match), so a rule names paths through `{repo}` (the primary checkout), `{worktree}` (the run's directory), `{state}` (the apm-flow state directory), `{skills}` (agy's user skills directory), and the commands `{test}`, `{setup}` and `{deploy}` (`commands.test`, `commands.setup`, `commands.deploy`). An allow rule whose placeholder is empty is left out; a deny rule with an empty placeholder is an error, never dropped. A plain command rule matches word by word from the start and allows any flag after it; a `command(regex:…)` rule matches the whole command line (RE2). The `read` group uses regex rules for `git diff|show|log|diff-tree` (refusing `--output`) and for `gh api` (GET on `repos/` paths only, refusing `-X`, `--method`, `-f`, `-F`, `--input` anywhere), neither matching `;`, `&`, `|`, `<`, `>`, `$` or a backtick; `git grep` is left out (`-O<cmd>` runs a command). The `write` group has plain `command(gh api)`. `command({test})` covers a single test command; for a chain such as `npm test && npm run lint`, or any other command an agent must run (typecheck, lint, post-merge steps), list each in the repository's file. Runs start in `<worktreeDir>/issue-<n>`, which agy treats as their workspace (reads there need no rule), so `{repo}` is what lets them read the primary checkout (the config, the verifier memory); `{worktree}` covers a `worktreeDir` outside the repository.
- **Use.** For an `agy` provider (named `agy`, or any provider whose command starts with `agy`), `apm-flow dispatch` (role `implementer`, or `lander` for a land run) and `apm-flow review plan` (role `reviewer`) write `{"permissions":{"allow":[…],"deny":[…]}}` to `<state>/agy-settings/<role>-<hash of the directory>.json` and append `--settings <file>` to the command, unless it already has `--settings`. `apm-flow agy-settings --role <role> [--cwd <dir>]` writes and prints the file for runs started by hand or by the overseer. The dispatcher removes a worktree's files with the worktree. The rules file and the values filled in (`commands`, `providers.agy.skillsDir`) come from the primary checkout, never from the branch under review, so a PR cannot widen its own verifier's rules; a role whose filled-in rules would open everything (`/`, or the home directory as a path) is refused. `--settings` goes before a `--` in the command. agy merges `--settings` into the user's file key by key and replaces lists, so the role's `permissions.allow` replaces the user's; `model` and `trustedWorkspaces` stay.
- **Checks.** `apm-flow doctor` (`agy.settings`, when agy takes part) fails when the file does not parse, lacks one of the roles `implementer`, `lander`, `verifier`, `reviewer`, `planner`, names an unknown group or placeholder or a path with `..`, or cannot render a role on this machine, and warns on an allow rule that allows everything (`read_file(*)`, `write_file(*)`, `command(*)`, or a target of `/`, `/*` or `/**`) when a filled-in `commands.test`, `commands.setup` or `commands.deploy` used by a rule is not one plain command (a chain, pipe, redirect or parentheses), and when the kit's defaults are in use. `--dangerously-skip-permissions` is never added.

A future provider needs only config:

```yaml
providers:
  acme-agent:
    command: [acme, run, --yes, "{prompt}"]
    models: {default: acme-large}
    review: {command: [acme, review, --since, "{base}", "{files}"]}
    skillsDir: {user: ~/.acme/skills, project: .acme/skills}
```

Without `agentsDir`, the verifier agent is installed as a skill and run in a separate session.
