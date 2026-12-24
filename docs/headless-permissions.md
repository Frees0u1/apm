# Headless permissions

## Role-based access control

Every agent runs as one role (`implementer`, `verifier`, `planner`, `reviewer`, `setup`, or `supervisor`). Each role may do only what its job requires:

- An implementer edits its own worktree and opens a PR.
- A verifier, reviewer, or planner only reads.
- No agent merges; only the APM engine merges.

Routine workflow commands run without asking you. Hard invariants stay locked for every role regardless of prompts or grants:

- No pushing to the default branch.
- No merging.
- No reading credentials.
- No moving an issue to `Ready` or `Backlog` (agents file new issues in `Triage` for you to approve).

Anything outside a role's policy waits for you. You can allow it once, add a rule, or grant temporary unattended access.

### Confinement and invariants

Only the implementer uses and is confined to the issue worktree. A planner, reviewer, or verifier runs in a detached checkout under the engine's state directory so it never touches the implementer's settings or `HEAD`.

The engine pre-confines newly created agents (`confineWorktree`) **before** their first turn:

1. Paseo creates the worktree or workspace.
2. The engine writes the deny list (in the primary checkout, only the deny rules shared by all roles, because its settings reach every worker's worktree).
3. The agent starts.

If post-create confinement fails, the engine archives the agent instead of leaving it running. If archiving also fails, the run's note and a `run.archive-failed` event warn that the agent may still be running. A settings file with invalid JSON is never overwritten; the launch fails and names the file.

A deploy can change the compiled rules of a role while its session is still live. On each tick, the engine compares the settings file of each live run, and the file of the supervisor in the primary checkout, with the current compile. If a file differs, the engine writes it again. The `run.confine` or `supervisor.confine` event then has `refreshed: true`. The engine writes no file that is already current. It skips a folder that two live runs share. It never overwrites a file that is not valid JSON. It writes for the supervisor only when the engine created that agent: a maintainer's own session and a label-fallback agent are not rewritten. In the primary checkout, the engine judges only the deny and ask rules, and it keeps the allow list of the file. A session reads its settings file once, when it starts. So after a rewrite the engine records `rulesRefreshedAt` on the run or on the supervisor session, and `confine.stale` asks you to restart that session in Paseo until it is replaced. `apm-flow doctor` shows `confine.stale` for each live session whose file differs, or cannot be read, and names the session, the file and the fix.

Agents run in verified non-bypass modes (`BYPASS_MODES` are refused; read-only roles prefer `plan`, `read-only`, or `safe`) and enforce Tier 0 invariants across **all** roles including `supervisor`:

- No `PASEO_CONTROL` tools or `~/.paseo/**` access (other than Paseo worktrees under `~/.paseo/worktrees`).
- No privilege-escalation commands.
- No self-approval of `maintainerOnly` decisions.
- Command wrappers (`env`, `timeout`, `nice`, `stdbuf`, `eval`, `xargs`) and shell strings are inspected so they cannot hide a push, control command, or spawned provider.
- In-session `sub_agent` tools and nested provider CLIs require maintainer `ask` for `implementer` and `setup` (exempt from `unattended-allow`) and `deny` for all other roles. A provider name inside quoted text (such as a commit message) is not a spawn. A bare provider CLI with only `--version`, `-V`, `--help`, or `-h` is a read (allowed for all roles), whereas `./codex --version`, `npx codex --version`, redirects, or extra arguments stay spawns. Git and `gh` options that execute commands (`git rebase --exec`, `git bisect run`, `git -c alias.x='!…'`, `git -c core.editor|core.pager|core.sshCommand=…`, `gh alias set x '!…'`, `gh extension exec`, `git config <key> <value>`, `GIT_EDITOR=…`, `GIT_SSH_COMMAND=…`, including abbreviated options like `--exe`) count as spawns or wait for you.
- `apm-flow request file` waits for you in every role. An agent that finds a problem can write a draft and ask to file it, but only you decide. The card shows the repository, title, type, labels and body of the draft. The card has three actions: File, Edit and Decline. It has no "Always allow". File files the draft as it is. Edit lets you change the title, the labels and the body. Then File edited writes your change into the draft file of the run and allows the command. The issue that is filed matches your edit. Decline lets you add a note (`apm-flow engine permission <run> <request> deny --note "<text>"`). The agent receives the note, continues its work, and does not ask again for that draft. A decline does not fail the run. The command for an edit is `apm-flow engine permission <run> <request> once --draft '<json>'`. The JSON holds `title`, `type`, `labels` and `body`. The engine changes only these keys in the draft file and keeps all other keys.

  Edit is off when the engine cannot write your change into one file. The card then shows the reason. These cases turn Edit off:
  - The command has no `--file`, or it has `--file -`.
  - The command has `--title`, `--body`, `--type` or `--label`. These options override the file, so an edit of the file would not reach the issue.
  - The command has a shell expansion.
  - The command has `cd`, `pushd` or `popd` before `apm-flow request file`. Its `--file` then names a file in another directory. The card shows an error for the draft.
  - The draft file is missing, is not a JSON object, is larger than 256 KiB, or is outside the working directory of the run.
  - The run has no working directory. The card still shows the draft, read from the repository, and says why Edit is off.

  The engine checks the draft file again when you answer File or Edit. The board sends the draft that you saw with your answer. If the file holds something else, the engine refuses with `DRAFT_CHANGED`. It sends nothing to the agent and refreshes the draft on the card. Check the new draft and answer again. An answer that comes from a client with no draft (for example the CLI) is checked against the draft of the ask record.

  The engine writes the edit through a file descriptor of the file that it checked. It opens the file with no symlink follow and compares the inode. If a symlink replaced the file or a directory above it after the check, the engine writes nothing and refuses with `NO_EDIT`. After a write, the card shows the edited draft. If the answer then fails to reach the agent, you can send File again and the engine does not report a change.

  A `cd` in an earlier shell command of the same session is not visible to the engine. Use a `--file` path that does not depend on the current directory. `unattended-allow` and `supervisor answer` do not settle this wait, and "Always allow" answers once and writes no grant. A hard deny was removed because it stopped the workflow from recording what it found, and it also reached the primary checkout.
- Mutating `gh api` calls route through the broker.
- `resume`, `engine retry`, `engine cancel`, and `override add/rm` are maintainer-only.

### Role policies

Each role maps to a policy (a list of capabilities such as `read`, `test`, `write`, `git`, `push`, `gh-read`, `gh-write`, `merge`, `state`):

| Role | Policy |
|---|---|
| `planner` | `read` |
| `reviewer`, `verifier` | `review` |
| `implementer` | `implement` |
| `setup` | `setup` (implementer writes without `test`) |
| `supervisor` | `supervisor` |

Only `implement` includes `test`. The implementer runs typecheck and related tests before each push and the full suite before each handover; every other role reads GitHub CI.

APM compiles each policy per provider (Claude Code and CodeBuddy tool rules, Codex sandbox flags, `agy` rules) and takes each role's allowed `apm-flow` commands from the command manifest. Run `apm-flow permissions policy [<role>] --provider <name>` to inspect the result. Override a policy in your local profile with `permissions.policies.<policy>: [capabilities]`.

When an agent requests something its compiled rules leave open, the permission broker evaluates it:

- Approves actions inside the policy (including reading APM skills and, for `agy`, `~/.agents/skills`, plus pipelines whose every part is allowed, such as `git log | head`).
- Approves an implementer's local commands inside its worktree (`python3`/`node` scripts, a skill's own script from any built-in skills directory, whatever provider runs the agent, when its real path stays in one of them (a link that leaves them waits), `sed -i`, `cp`, `chmod +x`, `git revert`, redirects into worktree files, and `git diff|log|show|diff-tree --output=<file in the worktree>`; never network, installers, shells, or outside paths).
- Treats print-only `sed -n` and narrow `awk` (single program, single-quoted or double-quoted without shell expansion such as `awk "{print \$2}"`, only `-F`, no `system`, `getline`, `>`, `|`, `close`, `fflush`, `ENVIRON`, `ARGV`, or `@`) as reads.
- Settles `echo` words or variable assignments holding `$(gh pr checks … | grep … | awk … | tr …)` of reads and `gh` reads (each inner command is judged on its own; never a path word, and a `gh` write waits).
- Reads in the run's own directories (worktree, repository, state directory) follow symlinks: a read is approved only when the real path of the file stays inside a readable directory. A link in PR content that points outside waits or is denied. A link to another file in the worktree or repository still works. A `..` after a link is resolved physically. A glob word is expanded, and each match must pass the same check. Options that follow links inside a directory (`rg -L`, `grep -R`, `diff -r`) wait for approval.
- Denies forbidden forms with a hint (`bash -c`, `echo $?`, and—except for the implementer inside its worktree—`node -e` and heredoc writes). The supervisor has `apm-flow engine runs --state`, `engine asks`, and `decide show` for state-directory reads, and may also read the state directory by its real path and recorded run worktrees read-only.
- Denies actions outside the role (a verifier editing, an implementer merging, a reviewer running tests, a script reading credentials).
- Leaves everything else for you, under a rule that names what the request needs (`needs:command/npm`, `needs:fetch`, `needs:mcp/figma/whoami`). If you answer Deny, the agent is told that capability and to report it, not to send a similar request. Choosing "Always allow" adds a grant (`apm-flow permissions ls|revoke`).

See [workflow/spec/permissions.md](../workflow/spec/permissions.md) for the full specification.

## Local provider profiles

Run `apm-flow permissions init <provider>` to create a local profile outside Git. The command prints the file path; `apm-flow permissions path <provider>` prints it again. Each clone and its linked worktrees share one profile. Pass `--example` to generate a starting profile from the role policies. Existing profiles are preserved.

- **AGY**: Add local `allow` or `deny` lists under `roles.implementer`. APM merges them when rendering that role's repository settings; reviewer, verifier, and planner keep the repository's read-only rules. For manual shell launches, use `apm-flow agy-settings --role <role> --cwd <dir>`. To migrate a legacy local AGY settings file, move needed rules under their worker roles in the new profile and remove the explicit `--settings` argument.
- **Claude Code / CodeBuddy Code**: Add native `permissions.allow`, `deny`, or `ask` lists.
- **Codex**: Set `networkAccess` and `allowGitMetadata` for a workspace-write run.
- **Muse**: Set `sandboxNetwork` (`enabled`, `proxy-only`, or `restricted`) and `disableSandbox` when the sandbox would block git work.

APM applies these profiles to engine-started runs, or when you launch a provider with `apm-flow permissions run <claude|codebuddy|codex|muse> -- <native arguments>`.

## Provider defaults and setup

Unattended runs use each provider's safe default: Claude Code and CodeBuddy Code with `--permission-mode acceptEdits`, Codex with `--sandbox workspace-write`, and Antigravity CLI (`agy`) with the repository's rules.

- **Claude Code**: Add `"Bash(git push:*)"`, `"Bash(gh:*)"`, and your test commands (`"Bash(npm test:*)"`, `"Bash(npm run typecheck:*)"`) to `permissions.allow` in `~/.claude/settings.json` (or `.claude/settings.json`).
- **CodeBuddy Code**: Add `"Bash(git push:*)"` and `"Bash(gh:*)"` to `permissions.allow` in `~/.codebuddy/settings.json` (or `.codebuddy/settings.json`).
- **Claude Code and CodeBuddy Code, compiled read rules**: The compiled rules allow only four git reads: `git status`, `git rev-parse`, `git merge-base` and `git ls-files`. A prefix rule cannot see options such as `git diff --output=<file>`, `git ls-remote --upload-pack=<command>` or `gh pr view --jq`. So git and gh reads that can carry these options go to the broker, which approves the safe forms. A manual `apm-flow permissions run claude` session asks you for these commands.
- **OpenCode**: APM compiles no permission profile for OpenCode (`apm-flow permissions policy` emits no rules because Paseo's shared OpenCode server may not re-read worktree configs per session). Runs in Paseo rely on the broker, which approves policy actions, denies forbidden ones, and asks you for the rest (including unreadable tool calls). OpenCode edits in its default `build` agent and follows your OpenCode config; `--auto` for manual runs is opt-in and unsafe on untrusted issue text. Read-only reviews use OpenCode's `plan` agent.
- **Muse**: APM compiles the role policy to Muse sandbox flags (`apm-flow permissions policy <role> --provider muse`). Roles without `write` run with `--disable-write` (the built-in `:read-only` profile rejects `--disable-approval`). Network is `enabled` when the policy includes `gh` or `push`, and `restricted` otherwise (default `proxy-only` can block headless runs on new hosts). Because the sandbox keeps paths outside the worktree read-only, APM state writes (`~/.local/state/apm`) require the local profile opt-in (`apm-flow permissions init muse --example` writes `{ sandboxNetwork: "enabled", disableSandbox: true }`; review before use). The test suite needs no network; `enabled` is only for `gh` and `git push`. `apm-flow doctor` warns (`headless.muse`) while this gap remains; `--yolo` is never a default. Headless runs pass `--disable-request-user-input` (and the broker denies `request_user_input` in Paseo) so agents ask through their report.
- **Codex**: Grant network access and `.git` write access in `~/.codex/config.toml` (agent worktrees store git data in the primary checkout's `.git`):

  ```toml
  [sandbox_workspace_write]
  network_access = true
  writable_roots = ["/path/to/repo/.git"]
  ```

  Engine Codex runs also receive a generated execpolicy file at `.codex/rules/apm.rules` in the worktree (git-excluded, rewritten before every turn, never written to `~/.codex/rules`). It contains `prefix_rule(..., decision="forbidden")` lines for hard denies (`gh pr merge`, pushes to the default branch, etc.), `decision="prompt"` lines for commands that wait for you (`apm-flow request file`), and no `allow` rules (because Codex runs allowed commands outside its sandbox). APM validates the file's grammar before launch. Because Codex loads `.codex/rules/` only for trusted projects, `doctor` reports `projectRules` as broker-only. Checks a prefix cannot express stay with the sandbox and broker; run `apm-flow permissions policy <role> --provider codex` to inspect.
- **Antigravity CLI (`agy`)**: Shared role defaults work without a local profile. `agy -p` cannot ask and denies any tool not matched by a rule, leaving the answer empty on denial. Rules are generated from role policies and the command manifest (`apm-flow permissions policy <role> --provider agy`): one group per capability plus `apm-<role>` for every role (`planner`, `reviewer`, `verifier`, `implementer`, `setup`, `supervisor`; a repository file naming only the first four is still read as additions). Read roles read the repository, worktrees, state directory, and skills, and run `git diff|show|log` without `--output`, `gh api` GETs on `repos/` paths, `gh pr view`, and `gh issue view` without `--jq` or `--template`. Only implementers get the `test` group (`commands.test`, `commands.setup`, `npm test`, `npm run test|typecheck|lint|check|build` with optional `:suffix`, and `node --test <files>` with `--import`/`--experimental-*` flags). Implementers write only their worktree and required linked-worktree git directories (`{gitdir}`, `.git/worktrees/<name>`, and shared `.git/objects`, `refs`, `logs`, `packed-refs` of `{gitcommon}`; never `.git/config` or `.git/hooks`). A repository's `.github/apm/agy-settings.json` only **adds** to the kit's rules; it cannot redefine a kit group or grant an `apm-flow` command outside the manifest (`apm-flow doctor` and `agy` runs refuse it). This repository's file defines only the opt-in `review` group (assigned to no role because `agy -p`, `claude -p`, and `codex exec` prefixes also permit bypass flags; see [SECURITY.md](../SECURITY.md)). Paths use placeholders (`{repo}`, `{worktree}`, `{state}`, `{skills}`, `{gitdir}`, `{gitcommon}`, `{test}`, `{setup}`) resolved to absolute real paths per machine. `apm-flow review plan` writes the role's rules to the state directory and adds `--settings <file>` unless already set; for manual runs use `apm-flow agy-settings --role verifier --cwd <dir>`. Its allow list replaces `~/.gemini/antigravity-cli/settings.json` while keeping other keys (model, trusted folders). Plain rules match leading words and allow any trailing flag; read rules use `regex:` with plain characters where flags could write. Never add `read_file(*)`, `write_file(*)`, or `command(*)`; `apm-flow doctor` warns on wildcards and non-plain commands and fails on unparseable files.

Shell rules allow a call only when every command in it is allowed, so agents run one command per call. Chained calls go to the provider's approval check and may be refused. An agent never retries a refused command in another form; it reports the command (a refused push stops the run and asks you).

`apm-flow doctor` warns while push or `gh` is not allowed for a worker provider. Interactive sessions still prompt normally. Disabling all checks (`--dangerously-…` flags in `providers.<name>.command`) is unsafe; see [SECURITY.md](../SECURITY.md).

Agents act as your `gh` login by default. Configure `identity: app` so they act as your GitHub App ([Bot identity](bot-identity.md), [config.md](../workflow/spec/config.md)).

## Rules, invariants, and tooling

### Extra readable directories

`permissions.readable` (in shared config or your local profile; lists merge) lists absolute directories (`~/...` allowed) that every role may read like its worktree (`cat`, `grep`, `sed -n`, `ls`, `cd`, and Read/Grep/Glob tools), such as a sibling project. The skills directories of every built-in provider (`~/.claude/skills`, `~/.gemini/config/skills`, `~/.codebuddy/skills`, the opencode and muse skills under `~/.config`, the shared `~/.agents/skills`) and the `skills` directory of each installed Claude plugin version (`~/.claude/plugins/cache/<marketplace>/<plugin>/<version>/skills`) are already readable for every role, whatever provider runs it; the rest of the plugins directory stays closed. The global npm root (`npm root -g`) is already readable by real path (no `..` or symlinks out), but not writable or executable.

Writes, deletes, redirects, `mv`, and executing programs from readable directories are not approved; `git -C <dir>` or `cd` into one allows only git reads. The broker ignores entries that are relative, missing, `/`, the home directory or an ancestor, or that overlap a credential path (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.netrc`, `~/.config/gh`, `~/.config/apm`, `~/.paseo`, `~/.config/gcloud`, `~/.codex`, `~/.claude/.credentials.json`, `~/.docker/config.json`, `~/.kube`, checked by real path). `apm-flow doctor` (`permissions.readable`) lists ignored entries. Symlinked entries work by both written and real path. `apm-flow permissions explain` names the matching entry and its source (`built-in skills` or `permissions.readable`). Search patterns, sed scripts, git and gh messages, and the body of a `cat` or `tee` heredoc are read as text. This holds for the APM config and `.git/config` paths too. `grep -rn "\.ssh" src` is allowed, while `grep -rn key ~/.ssh` is denied. A sed script with a `w`, `r` or `e` command is not text. A heredoc body that a shell or an interpreter reads is not text.

### Shell parsing and rule precedence

The broker parses commands like a shell and judges each part of a pipeline (`git log --oneline -5 | head -3` is allowed; `git log | sh` waits). A leading `NAME=value` that sets data (`UPDATE_SNAPSHOT=1`, `CI=1`, `NODE_PATH=$PWD/node_modules`) keeps the command's decision; variables that alter code loading or execution (`PATH`, `NODE_OPTIONS`, `LD_*`, `GIT_*`, `npm_config_*`, `HOME`, `XDG_CONFIG_HOME`, non-harmless `EDITOR`), `NODE_PATH` outside readable dirs, expansions other than `$PWD`, or paths outside the worktree wait for you. `XDG_STATE_HOME`, `XDG_CACHE_HOME` and `XDG_DATA_HOME` set to a relative path in `.apm/tmp`, and `TMPDIR` set to a path in the worktree, are data. An `XDG_*` value outside `.apm/tmp` still waits. A profiling line such as `XDG_STATE_HOME=.apm/tmp/xdg /usr/bin/time -p node --cpu-prof --cpu-prof-dir=.apm/tmp/prof bin/apm-flow.mjs engine line > .apm/tmp/out.json` needs no answer. `time` is accepted with no option or with `-p` only. The two `--cpu-prof` options are accepted in front of `bin/apm-flow.mjs` when the directory is in `.apm/tmp`. An `apm-flow` command may write its output with a redirect or a profile into the worktree when its role can write. A line that first sets plain variables (`M=~/.claude/skills/<skill>/scripts/check.mjs; B="file://$PWD/.apm/tmp/x/index.html"; node $M "$B"`) is judged with the values written in, as long as it has no `cd`, `export` or `set`. A skill script gets a `file:` page inside the worktree only: an `http:`, `https:` or `data:` target, or a `file:` page outside the worktree, waits for you.

Above capability policies sit ordered **rules** per role (`permissions.rules.<role>` in your profile: `{ match, decision: allow | ask | deny }`, first match wins, yours before the kit's) and **hard invariants** that nothing overrides (no push to the default branch, no agent merges, no credentials or `.git/hooks`, no Paseo control tools). See [workflow/spec/permissions.md#4-the-permission-broker](../workflow/spec/permissions.md#4-the-permission-broker).

### Diagnostic and operational commands

- **Explain and replay**: `apm-flow permissions explain <role> '<command>'` (or `--tool <name> --input <json>`) shows the broker's decision, tier, rule, parse, and required capability. `apm-flow permissions replay [--since <time>]` replays past asks against current rules and grants.
- **Doctor checks**: `apm-flow doctor` warns with `provider.capabilities` (what the broker alone enforces per provider; facts live in `workflow/lib/providers/`, [spec](../workflow/spec/permissions.md) section 3a), `rules.gaps` (workflow-mandated commands that would wait or are missing from `MANDATED`), and `provider.confine` (native `full-access` or active `unattended-allow`).
- **Rules vs. grants**: A card with a `needs:<capability>` rule names the capability to grant: `needs:command/npm` is a command whose first word is `npm`. Add a rule under `permissions.rules.implementer` (for example `{ match: "command npm view *", decision: allow }`) for routine commands. "Always allow" records a repository-scoped grant, optionally expiring (`apm-flow permissions grant ... --for 7d`), shown in `apm-flow config --sources`.
- **Trusted `npm run` scripts**: An implementer's `npm run <name>` (or `npm run <name> -- --flag value`) is approved as a test when `<name>`, its `pre<name>`/`post<name>` hooks, and `.npmrc` match the default-branch commit recorded by the engine. Branch-modified scripts, npm options like `--script-shell`, `env`/`xargs` wrappers, `..` or absolute paths, a preceding `cd`, or a modified nested `package.json`/`.npmrc` wait for you. Other roles are denied.
- **Read-only `xargs sh -c`**: Writers (`implementer`, `setup`) may pipe worktree paths from `git ls-files`, `ls`, `grep -l`, `rg -l`, or `rg --files` into `xargs sh -c '<reads>'` when the script is single-quoted and every command inside is a read (`[` and `test` count as reads on readable paths). Other producers, writes, network calls, double-quoted scripts, or unquoted `$1` wait; read-only roles never get this form. A bare `sh -c '…'` stays denied.
- **Named commands with `--dry-run`**: These need no answer from you, for every role, and only when the flag is present. `git clean --dry-run` (with `-d`, `-x`, `-X`, `-f`, `-q`), `npm pack --dry-run --ignore-scripts [--json]` (`npm pack --dry-run` alone still runs `prepack` and `prepare`, so it waits; it also waits when the worktree's `.npmrc` differs from the default branch's), `apm-flow labels sync --dry-run [--prune]` and `apm-flow audit --dry-run`. Without the flag each keeps its decision. `--dry-run=false`, `--dry-run false`, `--no-dry-run`, `-- --dry-run`, another option, a wrapper (`env`, `xargs`, `npx`), a `NAME=value` prefix, a substitution or a redirect to a file leave the command as it was. No other command gets an allowance from `--dry-run` (`git push`, `npm publish`, `npm ci`, `apm-flow setup`). Details: [spec](../workflow/spec/permissions.md) section 4.
- **Help and version lookups**: These need no answer from you, for every role. The forms are `apm-flow [<cmd> [<sub>]] --help|-h`, `git help [<topic>]`, `git --help|-h`, `git <sub> --help` (one subcommand), `gh help [<topic>…]`, `gh --help|-h|--version`, `gh <built-in command> [<sub>…] --help|-h`, `npm help <topic>`, `npm --help|-h|-v|--version`, `npm <cmd> --help|-h`, `man <topic>`, `man <section> <topic>` and `node --help|-h|--version|-v`. `gh pr create --help` is a read, not a GitHub write. A tool that is not named here has no help form, because some tools load files of the branch before they read the flag. These stay as they were: `gh` extensions and aliases, `npm run|exec|start|test|init`, `man` with an option, a script, runner or path before the flag, a flag before the help flag (`gh pr create --title --help`), a wrapper, a `NAME=value` prefix, a substitution, a redirect to a file, and the `npm` forms while the worktree's `.npmrc` differs from the default branch's. A joined line keeps the decision of each unit. The hard denials still apply (`apm-flow merge --help` is denied). Only agy has compiled rules for the `git` and `man` forms. For the other providers the provider asks and the broker approves. Details: [spec](../workflow/spec/permissions.md) section 4.
- **Read-only `paseo` and `npm` queries and web search**: These need no answer from you, for every role. `paseo`: `--version`, `help [<cmd>]`, `<command> [<sub>] --help` (a known command only), `ls`, `status`, `inspect <id>`, `logs <id>`, `plugin ls|list [<id>]`, `plugin logs <id>`, and `ls` of `terminal`, `schedule`, `permit`, `project`, `provider`, `script` and `host`. They accept only `--json`, `-q`, `--no-headers`, `--no-color` and `-o|--format table|json|yaml`. A form with `--host`, `--home`, `logs -f` or any other option still waits. Other `paseo plugin` forms (`install`, `update`, `remove`, `reload`, `enable`, `disable`) and the state-changing commands still wait. `paseo agent|workspace|daemon` stays denied, `--help` included. `npm`: `view <pkg>[@<range>] [<field>…] [--json]`, `root [-g]`, `ls|list -g`. `npm view` with `--registry` or any other option, or when the worktree's `.npmrc` differs from the default branch's, and `npm install -g`, still wait. Behind `env NAME=value` or `xargs`, none of these queries is classified. A web search (`WebSearch`, `search_web`) is allowed; a page fetch with a URL waits. Details: [spec](../workflow/spec/permissions.md) section 4.
- **Git `--output` files**: A `git diff`, `log`, `show` or `diff-tree` with `--output=<file>` (or `--output <file>`) writes a file. When the file is inside the worktree, and not in `.git`, the broker treats the line as a write there, as it does a redirect. A role with `write` needs no answer from you. A role without `write` waits. When the file is outside the worktree, in `.git`, or has an expansion (`~`, `$VAR`), the rule `git-output outside` denies the line for every role. The hint tells the agent to write under `.apm/tmp`. After `git -C <dir>` or a `cd` out of the worktree, only an absolute, `~` or expanding file is denied. A relative file waits. These forms are not approved: a second `--output`, a space-form value that starts with `-`, and `--output` with `--no-index`, `--ext-diff` or `--textconv`. Details: [spec](../workflow/spec/permissions.md) section 4.
- **Figma free tools**: The implementer may call `whoami`, `generate_figma_design`, `send_code_to_figma` and `create_new_file` on any MCP server whose name contains `figma` or `Figma` (`figma`, `claude_ai_Figma`) without a question. Generative tools (`generate_image`, `send_prompt`) and read-metered tools (`get_design_context`, `get_screenshot`, `get_metadata`) keep their decision, as do other roles.
- **Paseo read tools**: The supervisor may call the Paseo MCP tools `list_*`, `get_*` and `inspect_*` without a question. `capture_terminal`, the Paseo control tools and the write tools keep their decision, as do other roles.
- **Figma upload**: The `figma-upload` rule approves the implementer's single `curl` POST to `https://blobs.figma.com/…` with `--form-string` literals, plain `-F name=value` fields (no `@` or `<` values), one `-F` checksum from `openssl dgst -sha256 -binary <file> | openssl base64 -A`, and one `-F file=@<file>` inside `.apm/tmp/`. Other hosts, flags (`-o`, `-K`, `-d`, `--upload-file`), or roles are not covered.
- **Temporary unattended access**: `apm-flow runtime allow --run <id> --for 2h --reason "overnight"` lets the broker answer for one run within its worktree. Writes or redirects outside the worktree (including primary checkout, kit, `$VAR`, or brace expansion), `cd` out of it, edits outside it, non-read-only substitutions, backticks (`git commit -m "$(cat <<EOF …)"` waits; use `git commit -F <file>`), unexpandable braces, or implicit-target programs (`sudo`, `crontab`, `defaults`, `npm -g`, `git config --global`) still wait. A heredoc substitution with a quoted delimiter, inside double quotes, is read as literal text, such as the body of `gh pr create`. The form with an unquoted delimiter (`<<EOF`) still waits. Read-only `$(<reads>)`, worktree globs (`for f in .apm/tmp/*.png`), `for f in $(ls -t | head -40)` with read-only bodies (`cat`, `head`, `tail`, `wc`, `grep`, `stat`, `echo`, `printf`, `tr`, `cut`), and `case … esac` arms are judged by their inner commands. Plain reads may read readable directories with `$VAR` paths. `--role supervisor` settles only plain reads (never other commands, edits, or spawns). Brace words with absolute or `..` alternatives are expanded and judged path by path (`cat {a,/etc/passwd}` is denied).
- **Ask timeouts**: `permissions.askTimeout` (default `5m`) notifies you once (not in `autopilot`); `permissions.askTimeoutFatal` (default `60m`) notifies you again. The run keeps waiting and is never killed for an unanswered ask. `apm-flow stats` reports asks per merged PR per profile.
- **Denied command forms**: `; echo exit=$?`, inline scripts (`python3 -`, `perl -pe`, `node -`), `bash -c`, and (for roles other than `implementer`) `node -e` and `cat <<EOF` writes are denied with a hint. Implementers may run `node -e '<code>'` and write heredocs inside their worktree (including `.apm/tmp`), except code naming a URL, network, `child_process`, `~`, absolute or `..` paths, or targets outside the worktree or in `.git`. Use the Edit and Write tools, and `gh pr edit --body-file` for PR bodies.
- **Screenshots**: Agents save screenshots under `<worktree>/.apm/tmp/` and publish them with `apm-flow pr-assets push <pr> <file...>`. The command accepts only png, jpg, gif, webp and svg files. The real path of each file must be inside the worktree.

Design record: [docs/architecture-v2/07-permissions-design.md](architecture-v2/07-permissions-design.md).

### Always allow is for patterns

A command that would only match one exact line is never recorded as a grant:

- Multi-line commands or commands longer than 160 characters (scripts, heredocs, long `node -e`).
- Joined commands.
- Literal lines of more than two words (`grep -n "x" a.ts`).

`apm-flow doctor` warns (`permissions.grants`) about grants that never match or no longer apply; remove them with `apm-flow permissions revoke <id>`. The board offers **Deny** and **Allow once** for one-off commands; agents must edit files with the Edit and Write tools and never with a script, and must run tests, checks and artifacts only with the commands `apm-flow config` names, one command per shell call, with no `cd`, loop or `$(...)` chain. Each other line waits for the maintainer, and the run holds its implementer slot until the maintainer answers.
