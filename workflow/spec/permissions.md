# Permissions, preflight

What an agent may do is decided in one place: a role policy, compiled per provider, with the permission broker answering what the compiled rules leave open. Code: `workflow/lib/policy.mjs` (policies, compiler), `workflow/lib/manifest.mjs` (command manifest), `workflow/lib/broker.mjs` (decision), `workflow/lib/engine/permissions.mjs` (engine hook), `workflow/lib/preflight.mjs` (preflight). Design: docs/architecture-v2/03 section 3.6.

## 1. Capabilities and role policies

A policy is a list of capabilities:

| Capability | Means |
| --- | --- |
| `read` | read files in the repository, its worktrees and the APM state; read-only git |
| `test` | run `commands.test` and `commands.setup`, and the repository's checks: `npm test`, `npm run` with `test`, `typecheck`, `lint`, `check` or `build` (with a `:suffix`, such as `lint:skills`); other scripts (release, deploy) are not tests. No kit policy includes it: GitHub CI runs tests and agents read the PR's check status |
| `write` | edit files in the run's own worktree |
| `git` | git commands that change the worktree's branch |
| `push` | push the run's branch |
| `gh-read` | read issues, PRs, checks and runs |
| `gh-write` | comments, labels, PRs, issues |
| `merge` | merge a pull request |
| `state` | change the APM state: locks, decisions, runtime entries |
| `primary` | edit files in the primary checkout |
| `install` | install packages globally |
| `paseo-plugin` | manage Paseo plugins |
| `admin` | change this machine's APM setup: profiles, grants, skills, schedules, identity |

The kit's policies, and the roles that use them:

| Policy | Capabilities | Roles |
| --- | --- | --- |
| `read` | read, gh-read | planner |
| `review` | read, gh-read | reviewer, verifier |
| `implement` | read, write, git, push, gh-read, gh-write | implementer, setup |
| `land` | implement + merge, state | lander |
| `overseer` | read, gh-read, gh-write, state | overseer |

`test`, `primary`, `install`, `paseo-plugin` and `admin` are in no kit policy. A local profile replaces a policy's list with `permissions.policies.<policy>: [capabilities]` ([config.md](config.md)); a grant (section 4) allows one kind of request.

## 2. The command manifest

Every `apm-flow` command declares the capabilities it needs and the roles that may call it (`MANIFEST`); a sub-command entry overrides its command's. `roles: []` means the maintainer only (profiles, grants, skills, schedules, identity setup, waiting on CI). Workers never post their own report: the engine publishes it. The compiler and the broker read the manifest, so no allowlist names an `apm-flow` command by hand. `test/workflow-manifest.test.mjs` fails when a command of `bin/apm-flow.mjs` has no entry, or when a role's policy lacks a capability one of its commands needs.

## 3. The compiler

`compile(config, role, provider, vars)` turns a role's policy into what one provider understands, with paths filled in per run (`{worktree}`, `{repo}`, `{state}`, `{skills}`, `{gitdir}`, `{gitcommon}`, `{test}`, `{setup}`):

- **claude, codebuddy:** `{ permissions: { allow, deny } }` tool rules. A policy without `write`, `push` or `merge` denies those tools outright; `apm-flow` commands the manifest withholds from the role are denied.
- **codex:** sandbox arguments: `--sandbox read-only` without `write`, else `workspace-write` with network and the repository's git directory writable.
- **muse:** sandbox arguments: `--disable-write` without `write` (the built-in `:read-only` profile rejects `--disable-approval`, so a headless run cannot use it), and `--sandbox-network enabled` when the policy carries a `gh` or `push` capability (`restricted` otherwise), because the default proxy-only network can stop for an approval a headless run with approvals off can never give. In-worktree git and `gh` work through the sandbox, but it keeps everything outside the worktree read-only, so APM state writes need the local profile's `disableSandbox` opt-in (`permissions init muse [--example]`, a `sandboxNetwork` mode and a `disableSandbox` boolean, applied by `permissions run muse` and checked by `doctor` as `headless.muse`); never a kit default.
- **agy:** `action(target)` rules; the kit's agy settings (`apm-<role>` groups) are generated from the same policies. A repository's `.github/apm/agy-settings.json` only adds to them: its own groups (its check commands) and the groups each role gets on top of the kit's. It may not redefine a kit group, and an `apm-flow` command it gives a role must be one the manifest gives that role (`apm-flow doctor` and every agy run refuse the file otherwise).

Writers run in mode `accept-edits`; read-only roles prefer `plan` / `read-only` / `safe` across all providers (never defaulting to `BYPASS_MODES`, which `paseoBackend.create()` refuses). `confineWorktree()` writes `.claude/settings.local.json` / `.codebuddy/settings.local.json` and `.git/info/exclude` **before** launching the agent's first turn: for a new worktree, the Paseo workspace is created first (`api.workspaces.create`), then the engine confines its directory, then the agent starts in it; a reused workspace is confined before the next turn. Compilation or write errors refuse the launch, and a post-create confinement failure archives the agent before the run is marked `failed`. Tier 0 looks through command wrappers (`env`, `command`, `nohup`, `time`, `exec`, `nice`, `stdbuf`, `timeout`, `eval`, `xargs`) and `sh -c` strings, so a wrapped control command, privilege escalation or provider spawn is classified as if unwrapped. Tier 0 invariants apply to **all** agent roles (including `overseer`): `paseo-control`, `~/.paseo/**`, privilege-escalation `apm-flow` subcommands, `maintainer-only-decision` self-approval, mutating admin `gh api` endpoints, and `implementer` `gh issue close`. In-session `sub_agent` tools and nested provider CLIs (`spawn-agent`) are `ask` for `implementer`/`setup` (exempt from `unattended-allow`) and `deny` for all other roles. `resume`, `engine retry`, `engine cancel`, and `override add/rm` in `MANIFEST` are maintainer-only (`NONE`). `dispatch.permissionMode` is not read here: engine runs take their mode from the role policy. An allow rule whose placeholder is empty is left out. Problems (an unknown capability, a provider without a compiler) are listed, never guessed around. `apm-flow permissions policy [<role>] [--provider <p>] [--json]` prints the compiled result; `apm-flow permissions init <provider>` prints an example generated from the policies.

## 4. The permission broker

For each Paseo permission request of an APM run, the engine calls the broker on every tick while it is listed (every tick's reconcile reads the requests each live run's agent lists; `agent.permission.before` runs the fast-path broker below, [engine.md](engine.md)). An approve or a deny is answered on the backend (`respondToPermission`). The broker is a pure function of the run's role and provider, its policy, the grants and the request. It reads the tool call from the request's `input` (Claude Code, Codex), or, when that is empty, from Paseo's `detail` (ACP providers such as CodeBuddy send tool `execute` with `detail.type` `shell` and `detail.command`, or `read`, `edit`, `write` with `detail.filePath`). When the request lists its own actions, the answer selects the one-time action of that behavior (`selectedActionId`), never an "always" one: standing permissions are APM grants. A request left pending is decided again on later ticks, so a grant added since (or a newer broker) settles it without the maintainer; only the first decision queues the `permission` signal. It answers:

- **approve:** a grant covers it, or the request is inside the policy;
- **deny (rule):** clearly forbidden for the role: a capability in `write`, `git`, `push`, `gh-write`, `merge`, `primary`, `test` that the policy lacks, or an `apm-flow` command the manifest withholds. The rule is named (`policy:review/no-write`, `manifest:merge-lock acquire`) in the deny message Paseo passes to the agent;
- **pending:** anything else: unclassified commands, a joined line with a part that is pending, hidden ones (`$(...)`, backticks, an unquoted `{a,b}` brace expansion, output redirected to a file, `(...)`), questions and plan approvals.

A request is judged in four tiers, top down, and the first that answers decides ([the design](../../docs/architecture-v2/07-permissions-design.md) section 7.1):

0. **Hard invariants** (`rules.mjs`, never overridden by a grant, a rule, `unattended-allow` or a mode): no `git push` to the default branch (`main`, `master`), nor `--mirror` or `--all`; `gh pr merge` (and the merge API) only for the lander; no access to credentials (`~/.config/apm`, `~/.paseo/local-credential`), `.git/hooks` or `.git/config`, and no `gh` output template that reads the environment; no worker call to Paseo's control tools (`respond_to_permission`, `cancel_agent`, `archive_agent`, `create_agent`). The rule is named `invariant:<name>`.
1. **Grants** (`permissions.yml`, for this repository and not past `until`), then the configured `permissions.rules.<role>`.
2. **The kit's rules** (`KIT_RULES` in `rules.mjs`): what each role is told to do, as ordered `{ match, decision: allow | ask | deny }` rules. A kit `allow` never exceeds the role's capability policy (a profile that narrows `permissions.policies` still narrows), except pinning the PR head for the verifier and the planner's GitHub writes.
3. **The manifest and the capabilities** (this section's first list).

A configured rule is `{ match, decision }` under `permissions.rules.<role>`; layers merge by putting a later layer's rules first, so adding one rule keeps the rest. `match` is a named predicate (`read-search`, `git-read`, `git-pin-head`, `git-worktree`, `git-push agent-branch`, `gh-read`, `gh-write`, `gh-merge`, `test`, `scratch-media`, `install`, `write worktree`, `write outside-worktree`, `subagent-review`), `mcp <server>/<tool glob>` or `command <words> *`. A rule never matches a command that hides something (substitution, brace expansion, a variable that changes how it runs, a file written). `apm-flow permissions explain` shows the tier and rule behind any decision; `permissions replay` runs `events.jsonl` through today's rules.

How requests are read:

- **`read`** is reading the run's worktree, the repository, the APM state directory and the kit the agent follows (its provider's user skills and agents directories, `~/.agents/skills` as well for agy, and the `apm-flow` package), nothing else. `~` and `~/x` are the home directory, as the shell expands them; `~user` is never inside. A `Read`, `Grep`, `Glob` or `LS` of another path (the App key under `~/.config/apm`, `~/.paseo`) is pending. A read command (`cat`, `head`, `tail`, `wc`, `ls`, `grep`, `rg`, `stat`, `file`, `diff`, read-only `git`) is a read only when every path argument (relative ones from the worktree, an option's attached value included) lies inside those directories and none uses `~`, `$` or a backtick. Also reads: `sort` (not with `-o`), `cut`, `tr`, `echo`, `basename`, `dirname`, `which`, `true`, `git symbolic-ref <ref>` (one argument), the read forms of `git remote` and `git config`. `find` is never a read (`-delete`, `-exec`), nor are `git --output`, `git diff --no-index` and `rg --pre`.
- **Joined lines.** `parse-cmd.mjs` reads the line as the shell would: single quotes are literal (markdown backticks, `|`, `;` and newlines in `gh pr comment --body '...'`), `\|` and `|` inside double quotes are text, a leading `NAME=value` that changes nothing (`GIT_EDITOR=true`, `CI=1`) is allowed while `NODE_OPTIONS`, `LD_*` and the like are not, and `git -C <dir>`, `--no-pager` are stripped (`-c` never). Each part of a line joined with `&&`, `||`, `;` or `|` is judged as its own command and the line is as strict as its strictest part (a deny beats a wait, a wait beats an approval): `git log --oneline -5 | head -3` and `apm-flow merge-lock acquire --pr 5; echo "exit=$?"` are approved when every part is; `git log | sh` stays pending and `git status && gh pr merge 5` is denied for anyone but the lander. Output goes only to `/dev/null` or a duplicated descriptor (`2>&1`).
- **`gh-read`** never carries `--web`/`-w`, nor a `--jq`/`-q` filter or `--template`/`-t` template that mentions the environment (`env`, `$ENV`): such a filter can print `GH_TOKEN`. `-q '.default_branch'` is a read. `gh api` is a read only as a GET without fields: `-X`/`--method` other than GET, `-f`, `-F` (also attached, `-fbody=x`), `--field`, `--raw-field` and `--input` make it `gh-write`.
- **A grant** is a command glob, and a glob's `*` would span `&&`, `;`, `|` and `$(`; so a joined or hidden command is covered only by a grant whose pattern is exactly that command line. A quoted operator is text, so `npm view "a|b"` is still one command a glob covers. A grant is for this repository (`scope.repo`) and may expire (`until`, `apm-flow permissions grant --for 7d`); expired grants stop applying at once and are pruned. Every kind of request is matched: commands, reads, edits, `mcp <server>/<tool>`, fetches and sub-agents.
- **The scratch directory and screenshots.** Each worktree has a git-excluded `.apm/` (scratch files in `.apm/tmp/`, the report outbox in `.apm/outbox/`) the agent may write freely (`mkdir`, `cp`, `mv`, `rm` inside it, from a readable source). Temporary files, screenshots and PR bodies go there, never in `/tmp`. `apm-flow pr-assets push <pr> <file...>` puts screenshots on the `pr-assets` branch and prints the inline URLs ([design-review.md](design-review.md) section 2); no script of the agent's own is needed.
- **Confinement.** On launch the engine writes the role's compiled allow and deny rules (the hard invariants included) to the worktree's git-excluded `.claude/settings.local.json` or `.codebuddy/settings.local.json` (merged over what is there), so Claude Code and CodeBuddy refuse what the role may not do before asking; exact `allow mcp <server>/<tool>` rules are passed to Paseo as `toolPolicy.preapproved`. Codex, Antigravity and Muse are confined by their sandboxes (compiled per role above) and the broker; OpenCode and Gemini CLI have no compiled profile and are confined by the broker alone.
- **The fast path.** `apm-flow engine broker --paseo [--agent <id>]` answers pending requests from local state alone (no GitHub call, no routing); the board's plugin runs it ~50 ms after `agent.permission.before`, and every tick brokers before it refreshes the snapshot. Requests of the engine's overseer are brokered the same way (the kit and home read paths, pending ones decided again each pass, events with `role: "overseer"`); the maintainer answers one with `apm-flow engine permission overseer <request> deny|once|always` or from the board.
- **`unattended-allow`.** `apm-flow runtime allow --run <id>|--role <role> --for <dur> --reason <text>` makes the broker approve what would wait for you, for that run or role, until it expires. A deny of any tier still wins, and the provider stays in its own mode: switching an agent to native `full-access` in Paseo stops it asking at all, so the engine records `bypass` on the run (event `permission.bypass_detected`), the board shows it and `doctor` (`provider.confine`) warns.
- **Measured asking.** A request that waited records `waitMs` and its `resolution` (`maintainer:once|always|deny`, `paseo`, `broker`, `timeout`) in `events.jsonl`. `permissions.askTimeout` (default `5m`, `null` = off) runs the profile's `notify` command once per request; `permissions.askTimeoutFatal` (default `60m`, `null` = never) archives the agent and marks the run `lost`, so routing retries it or asks the overseer. `apm-flow stats` ends with asks, merged PRs, asks per merged PR and wait time per profile.

A pending request marks the run `waiting` and queues a `permission` signal (`permission:<run>:<request id>`) for the maintainer. Their "Always allow" writes a grant `{ id, role, pattern, by, at, provider?, scope, until? }` to `permissions.yml` (applied under every profile; `apm-flow permissions ls|revoke`). The proposed pattern is the request's first two words and `*` (`npm view *`) only for a command the broker has no capability for whose second word is a sub-command; anything else (`rm -rf /tmp/x`, `git push origin x`, a joined command, an edit or read) is recorded exactly. The maintainer may record another pattern. Once the maintainer answers in Paseo, the agent lists no pending request and the next reconcile moves the run back from `waiting` to `running`. A request the run recorded as pending that its agent no longer lists (answered in Paseo, or the turn cancelled) is dropped from the run's `permissions` and `asks`, also when the agent lists none, so the board stops showing it. The broker and `answerPermission` merge into the run inside its mutex, each changing only the request ids it decided, so neither overwrites the other. The maintainer may also answer from the board's APM panel, which runs `apm-flow engine permission <run> <request> deny|once|always --by <login>` (`answerPermission`): it refuses a request that is no longer pending; `always` first writes the grant with the proposed pattern; then it answers on Paseo (a denial says the maintainer denied it), records the decision in the run's `permissions`, clears its `asks` entry and appends `permission.answer` to `events.jsonl`.

## 5. Preflight

The checks the engine runs before work starts and `apm-flow doctor` runs every time, cached for ten minutes in `preflight.json` in the repository's state directory:

| Check | Fails when |
| --- | --- |
| `preflight.identity` | the identity checks of doctor fail (offline); `apm-flow identity check` runs them alone |
| `paseo.version` | the Paseo CLI is older than `requirements.paseo` in `paseo-plugin.json` (a warning when it is not callable) |
| `hooks.paths` | a hook command in the Claude Code or CodeBuddy settings (user or repository) names a file that does not exist |
| `policies` | a role's policy does not compile for a participating provider |
| `engine` | `engine.json` is stale (Paseo does not restart a crashed plugin); a warning when the engine never ticked |

Doctor's command probes (provider CLIs, `gh`, review tools) run the real binary with `XDG_DATA_HOME` and `XDG_CACHE_HOME` pointed at a scratch directory that is removed afterwards. Some CLIs write a log or cache at startup even for `--version`; an agent sandbox that denies writes under the user's data or cache home must not make a working CLI read as "not callable". A binary that is missing or exits non-zero still fails its check.
