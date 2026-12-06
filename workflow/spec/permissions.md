# Permissions, preflight

What an agent may do is decided in one place: a role policy, compiled per provider, with the permission broker answering what the compiled rules leave open. Code: `workflow/lib/policy.mjs` (policies, compiler), `workflow/lib/manifest.mjs` (command manifest), `workflow/lib/broker.mjs` (decision), `workflow/lib/engine/permissions.mjs` (engine hook), `workflow/lib/preflight.mjs` (preflight). Design: docs/architecture-v2/03 section 3.6.

## 1. Capabilities and role policies

A policy is a list of capabilities:

| Capability | Means |
| --- | --- |
| `read` | read files in the repository, its worktrees and the APM state; read-only git |
| `test` | run `commands.test` and `commands.setup`, and the repository's checks: `npm test`, `npm run` with `test`, `typecheck`, `lint`, `check` or `build` (with a `:suffix`, such as `lint:skills`); other scripts (release, deploy) are not tests |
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
| `review` | read, gh-read, test | reviewer, verifier |
| `implement` | read, test, write, git, push, gh-read, gh-write | implementer, setup |
| `land` | implement + merge, state | lander |
| `overseer` | read, gh-read, gh-write, state | overseer |

`primary`, `install`, `paseo-plugin` and `admin` are in no kit policy. A local profile replaces a policy's list with `permissions.policies.<policy>: [capabilities]` ([config.md](config.md)); a grant (section 4) allows one kind of request.

## 2. The command manifest

Every `apm-flow` command declares the capabilities it needs and the roles that may call it (`MANIFEST`); a sub-command entry overrides its command's. `roles: []` means the maintainer only (profiles, grants, skills, schedules, identity setup). Workers never post their own report: the engine publishes it. The compiler and the broker read the manifest, so no allowlist names an `apm-flow` command by hand. `test/workflow-manifest.test.mjs` fails when a command of `bin/apm-flow.mjs` has no entry, or when a role's policy lacks a capability one of its commands needs.

## 3. The compiler

`compile(config, role, provider, vars)` turns a role's policy into what one provider understands, with paths filled in per run (`{worktree}`, `{repo}`, `{state}`, `{skills}`, `{gitdir}`, `{gitcommon}`, `{test}`, `{setup}`):

- **claude, codebuddy:** `{ permissions: { allow, deny } }` tool rules. A policy without `write`, `push` or `merge` denies those tools outright; `apm-flow` commands the manifest withholds from the role are denied.
- **codex:** sandbox arguments: `--sandbox read-only` without `write`, else `workspace-write` with network and the repository's git directory writable.
- **agy:** `action(target)` rules; the kit's agy settings (`apm-<role>` groups) are generated from the same policies. A repository's `.github/apm/agy-settings.json` only adds to them: its own groups (its check commands) and the groups each role gets on top of the kit's. It may not redefine a kit group, and an `apm-flow` command it gives a role must be one the manifest gives that role (`apm-flow doctor` and every agy run refuse the file otherwise).

Writers run in mode `accept-edits`; read-only roles in `auto` (`plan` on agy). `auto` cannot widen a read-only role: its compiled settings deny `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `git push` and `gh pr merge`, and a deny rule wins in every mode. `dispatch.permissionMode` is not read here: engine runs take their mode from the role policy. An allow rule whose placeholder is empty is left out. Problems (an unknown capability, a provider without a compiler) are listed, never guessed around. `apm-flow permissions policy [<role>] [--provider <p>] [--json]` prints the compiled result; `apm-flow permissions init <provider>` prints an example generated from the policies.

## 4. The permission broker

For each Paseo permission request of an APM run, the engine calls the broker on every tick while it is listed (every tick's reconcile reads the requests each live run's agent lists; `agent.permission.before` only brings that tick forward, [engine.md](engine.md)). An approve or a deny is answered on the backend (`respondToPermission`). The broker is a pure function of the run's role and provider, its policy, the grants and the request. It reads the tool call from the request's `input` (Claude Code, Codex), or, when that is empty, from Paseo's `detail` (ACP providers such as CodeBuddy send tool `execute` with `detail.type` `shell` and `detail.command`, or `read`, `edit`, `write` with `detail.filePath`). When the request lists its own actions, the answer selects the one-time action of that behavior (`selectedActionId`), never an "always" one: standing permissions are APM grants. A request left pending is decided again on later ticks, so a grant added since (or a newer broker) settles it without the maintainer; only the first decision queues the `permission` signal. It answers:

- **approve:** a grant covers it, or the request is inside the policy;
- **deny (rule):** clearly forbidden for the role: a capability in `write`, `git`, `push`, `gh-write`, `merge`, `primary` that the policy lacks, or an `apm-flow` command the manifest withholds. The rule is named (`policy:review/no-write`, `manifest:merge-lock acquire`) in the deny message Paseo passes to the agent;
- **pending:** anything else: unclassified commands, joined shell commands with a part that is not a read, hidden ones (`$(...)`, backticks, `<`, a `{a,b}` brace expansion, output redirected to a file), questions and plan approvals.

How requests are read:

- **`read`** is reading the run's worktree, the repository, the APM state directory and the kit the agent follows (its provider's user skills and agents directories, and the `apm-flow` package), nothing else. `~` and `~/x` are the home directory, as the shell expands them; `~user` is never inside. A `Read`, `Grep`, `Glob` or `LS` of another path (the App key under `~/.config/apm`, `~/.paseo`) is pending. A read command (`cat`, `head`, `tail`, `wc`, `ls`, `grep`, `rg`, `stat`, `file`, `diff`, read-only `git`) is a read only when every path argument (relative ones from the worktree, an option's attached value included) lies inside those directories and none uses `~`, `$` or a backtick. Also reads: `sort` (not with `-o`), `cut`, `tr`, `echo`, `basename`, `dirname`, `which`, `true`, `git symbolic-ref <ref>` (one argument), the read forms of `git remote` and `git config`. `find` is never a read (`-delete`, `-exec`), nor are `git --output`, `git diff --no-index` and `rg --pre`.
- **Joined reads.** A line joined with `&&`, `||`, `;` or `|` is classified when every part is a `read` or `gh-read` the role's policy holds, and output goes only to `/dev/null` (`2>/dev/null`, `>/dev/null`, `&>/dev/null`, `2>&1`): `git log | head -5`, `ls -la .apm/ 2>/dev/null`, `git status && git log -1` are reads; `git log | sh`, `cat x > y` and `git status && gh pr merge 5` stay pending. Agents run such lines constantly while orienting, and asking for each one made basic work wait on the maintainer.
- **`gh-read`** never carries `--web`/`-w`, nor a `--jq`/`-q` filter or `--template`/`-t` template that mentions the environment (`env`, `$ENV`): such a filter can print `GH_TOKEN`. `-q '.default_branch'` is a read. `gh api` is a read only as a GET without fields: `-X`/`--method` other than GET, `-f`, `-F` (also attached, `-fbody=x`), `--field`, `--raw-field` and `--input` make it `gh-write`.
- **A grant** is a command glob, and a glob's `*` would span `&&`, `;`, `|` and `$(`; so a joined or hidden command is covered only by a grant whose pattern is exactly that command line.

A pending request marks the run `waiting` and queues a `permission` signal (`permission:<run>:<request id>`) for the maintainer. Their "Always allow" writes a grant `{ id, role, pattern, by, at, provider? }` to `permissions.yml` (applied under every profile; `apm-flow permissions ls|revoke`). The proposed pattern is the request's first two words and `*` (`npm view *`) only for a command the broker has no capability for whose second word is a sub-command; anything else (`rm -rf /tmp/x`, `git push origin x`, a joined command, an edit or read) is recorded exactly. The maintainer may record another pattern. Once the maintainer answers in Paseo, the agent lists no pending request and the next reconcile moves the run back from `waiting` to `running`. A request the run recorded as pending that its agent no longer lists (answered in Paseo, or the turn cancelled) is dropped from the run's `permissions` and `asks`, also when the agent lists none, so the board stops showing it. The broker and `answerPermission` merge into the run inside its mutex, each changing only the request ids it decided, so neither overwrites the other. The maintainer may also answer from the board's APM panel, which runs `apm-flow engine permission <run> <request> deny|once|always --by <login>` (`answerPermission`): it refuses a request that is no longer pending; `always` first writes the grant with the proposed pattern; then it answers on Paseo (a denial says the maintainer denied it), records the decision in the run's `permissions`, clears its `asks` entry and appends `permission.answer` to `events.jsonl`.

## 5. Preflight

The checks the engine runs before work starts and `apm-flow doctor` runs every time, cached for ten minutes in `preflight.json` in the repository's state directory:

| Check | Fails when |
| --- | --- |
| `preflight.identity` | the identity checks of doctor fail (offline); `apm-flow identity check` runs them alone |
| `paseo.version` | the Paseo CLI is older than `requirements.paseo` in `paseo-plugin.json` (a warning when it is not callable) |
| `hooks.paths` | a hook command in the Claude Code or CodeBuddy settings (user or repository) names a file that does not exist |
| `policies` | a role's policy does not compile for a participating provider |
| `engine` | `engine.json` is stale (Paseo does not restart a crashed plugin); a warning when the engine never ticked |
