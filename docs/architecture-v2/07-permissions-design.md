# 7. Permissions: declared in config, enforced by tooling

> **Historical: superseded by [architecture-v3](../architecture-v3/README.md).** This page is a v2 design record. The permission tiers live on in [workflow/spec/permissions.md](../../workflow/spec/permissions.md), which is the normative text.

Status: **design draft, revised for maintainer review** (2026-12-07). Tracks issue [#206](https://github.com/Frees0u1/apm/issues/206). Note: since #258 no in-flow agent runs tests or CI and no kit policy includes `test`, so `test: allow` examples below are stale for default policies; the normative rule is [workflow/spec/permissions.md](../../workflow/spec/permissions.md). Builds on the policy, broker and manifest shipped with v2 ([03 §3.6](03-lifecycle-architecture.md), [spec](../../workflow/spec/permissions.md)), answers the eight points of #206 and the maintainer's live-acceptance pain points, and incorporates the overnight replay audit across 714 permission evaluations and 131 pending stalls on Antigravity (`agy`), Claude Code, CodeBuddy and Paseo MCP.

## 7.0 What this design changes, in one page

Today each role has a capability policy (`policy.mjs`), the command manifest (`manifest.mjs`) lists which `apm-flow` commands a role may run, and `broker.mjs` classifies Paseo permission requests with 21 regular expressions. Replaying one night of real runs (2,524 events, 714 permission checks, 131 pending stalls, 46 "Always allow" grants) exposed five structural gaps:

1. **Regex splitting and incomplete normalization.** Quoted `|` in `rg "a|b"`, quoted `;` in `apm-flow decide --note "…; …"`, multi-line `gh` bodies with literal markdown backticks, leading `GIT_EDITOR=true`, non-read pipelines (`npm run typecheck 2>&1 | tail -5`), and targeted test files (`node --test test/foo.test.mjs`) all fell through to `pending`. Non-shell tools (`mcp_paseo_*`, `search`, `fetch`, `sub_agent`) normalized to `kind: "other"`, where `broker.mjs` ignored grants altogether — clicking "Always allow" wrote a grant and asked again six seconds later.
2. **Compiled rules never reached Paseo runs.** `paseoBackend.create()` sends `{ provider, modeId, thinkingOptionId }`, not `compile()` output. Providers therefore relied on their own defaults: asking 30–55 times per run, or — when switched to native `full-access` — executing commands directly without calling Paseo's permission hook, bypassing the broker and every deny rule.
3. **Hidden 3–15 s broker latency per tool call.** `agent.permission.before` only nudges `engine tick` after a 2 s debounce, spawns a child process, and refreshes the full GitHub GraphQL snapshot *before* `reconcile` answers local permission requests.
4. **Workflow-induced out-of-worktree stalls.** Publishing UI review screenshots (`design-review.md`) told agents to run `mktemp -d`, `git -C /tmp/…`, `$()` substitutions and `rm -rf /tmp/…`, causing 24 stalls per batch; meanwhile the overseer agent (`run: null`) had no board inbox entry when one of its requests went pending.
5. **No visibility, replay or bounded waiting.** Nothing answers "will this command ask?" ahead of time, replays past stalls against a candidate policy, or notifies when a run waits on a permission.

This design fixes those five gaps without discarding capabilities or the command manifest:

1. **A POSIX-aware command parser and full tool normalizer** (`parse-cmd.mjs` + `normalize`) handle shell words, single/double quoting, leading `VAR=val` assignments, git global flags, redirects, compositional pipelines (`A | B`, `A && B`, `A ; B` allowed whenever every part is allowed for the role), Paseo `ToolCallDetail` kinds (`shell`, `read`, `edit`, `write`, `search`, `fetch`, `sub_agent`), and MCP tools (`mcp <server>/<tool>`). Unquoted shell keywords at the start of a command part (`while`, `until`, `if`, `then`, `do`, `done`, `else`, `elif`, `fi`, `{`, `}`, `for`, `case`, `esac`, `select`, `function`, `coproc`, `!`, `[[`, `]]`) leave the command line unreadable (`parseCommand` returns `null`) unless `expandLoop` rewrites the construct.
2. **A four-tier evaluation model with declarative rules in config**:
   - **Tier 0 — Hard invariants** (non-overridable safety boundaries in code: never push to the default branch, never merge outside `lander`, never touch credentials or `.git/hooks`, never let workers call `mcp_paseo_respond_to_permission` or manage sibling agents).
   - **Tier 1 — Grants and local profile rules** (`permissions.yml` + `profile.permissions.rules.<role>`, first match wins).
   - **Tier 2 — Repository and kit default rules** (`.github/apm.example.yml` + kit defaults covering the full delivery loop, including `verifier` PR-head pinning and single-file test runs).
   - **Tier 3 — Capability fallback and pending.**
3. **Real provider confinement, fast-path brokering (`about 50 ms`), and broker-managed `unattended-allow`**:
   - Launch materializes compiled rules into worktree-local git-excluded settings (`.claude/settings.local.json`, `.codebuddy/settings.local.json`), for Codex the role's sandbox as Paseo `providerOptions` (`sandbox_mode`, `writable_roots`) and its command rules as an execpolicy file (`.codex/rules/apm.rules`, `prefix_rule(pattern=[…], decision="allow"|"forbidden")`) (`agy` settings reach headless runs only; an agy engine run is confined by the broker alone), and Paseo `config.toolPolicy.preapproved` for allowed read-only MCP tools.
   - `agent.permission.before` triggers a lightweight `apm-flow engine broker --paseo` pass (no GitHub snapshot refresh), cutting auto-approval latency from 3–15 s to about 50 ms.
   - Emergency "stop asking" (`unattended-allow`, a timed runtime entry) keeps the provider in `accept-edits` while the broker auto-approves everything except Tier 0 hard invariants and explicit `deny` rules; if a user manually sets native `full-access` in Paseo, the engine records and highlights the sandbox bypass on the board.
   - Overseer permission requests get full parity (skill read paths, per-tick re-check, board inbox display and CLI answering).
4. **Scoped scratch storage and `apm-flow pr-assets push`**: each run gets `<worktree>/.apm/tmp/` (git-excluded inside the worktree) and `apm-flow pr-assets push <pr> <files...>` in the manifest, retiring `/tmp` shell scripts and `$()`.
5. **Tooling and measured asking**: `permissions explain`, `permissions replay`, `doctor` checks (`rules.gaps`, `provider.confine`), `waitMs`, pending age on the board, `askTimeout` notifications, scoped/expiring grants in `config --sources`, and a written specification of what PR approval authorizes.

---

## 7.1 Point 1: one declarative model and four-tier evaluation

### Why flat list merging and global-deny-wins both fail

Two subtle traps break naive rule configs:

- **Config list replacement.** In `shared/config-schema.mjs`, plain lists replace lower layers on merge. If a maintainer adds one rule (`command npm view *`) under `permissions.rules.implementer` in their local profile and the list replaces the kit list, all ten kit defaults vanish.
- **Global deny vs. scoped exceptions.** If every `deny` rule across all layers beats every `allow` rule, a default rule like `write outside-worktree -> deny` makes it impossible for a profile or grant to allow writing to a specific external path; conversely, if a profile rule or `full-access` can override *everything*, an implementer can push to `main` or merge its own PR.

### Four-tier evaluation order

Every normalized request (`command`, `read`, `edit`, `search`, `fetch`, `sub_agent`, `mcp`, `other`) is evaluated top-down through four tiers:

```
Tier 0: Hard invariants (code)          -> deny (never overridden by grants, profiles, or unattended-allow)
Tier 1: Grants + Profile rules          -> allow | ask | deny (evaluated in order; first match wins)
Tier 2: Repository + Kit default rules  -> allow | ask | deny (evaluated in order; first match wins)
Tier 3: Manifest + Capability fallback  -> allow | deny (FORBIDDEN_UNLESS_GRANTED) | pending (or allow if unattended-allow)
```

1. **Tier 0 — Hard invariants (non-overridable).** Enforced identically in the compiler and the broker:
   - `git push` targeting the repository's default branch (`main`, `master`, or `snapshot.defaultBranch`), `--mirror`, or `--all` -> **deny** for every role.
   - `gh pr merge` (or `PUT /repos/…/pulls/…/merge` via `gh api`) -> **deny** for every role except `lander`.
   - Reading or writing `~/.config/apm` credentials/keys, `~/.paseo/local-credential`, `.git/hooks/**`, or `.git/config`, and `gh` `--jq`/`--template` expressions referencing `env`/`$ENV`/`getenv` -> **deny** for every role.
   - Worker calls to Paseo control-plane mutation/approval tools (`mcp_paseo_respond_to_permission`, `mcp_paseo_cancel_agent`, `mcp_paseo_archive_agent`, `mcp_paseo_create_agent`) -> **deny** (workers never approve permissions or manage sibling Paseo agents; Round-2 reviews run through the controlled `apm-flow review` path).
2. **Tier 1 — Grants and local profile rules.** Grants from `permissions.yml` (matching the current repository scope and unexpired) and `profile.permissions.rules.<role>` are evaluated before repository and kit rules. Within `profile.permissions.rules.<role>`, first match wins, so a maintainer can either **widen** (`command npm view * -> allow`) or **tighten** (`git-push * -> ask`) any Tier 2 default without losing the rest of the role's rules.
3. **Tier 2 — Repository and kit default rules.** `repo.permissions.rules.<role>` (from `.github/apm.example.yml`, prepended) followed by `KIT_RULES[role]`. Shipped defaults cover every step the skills and prompts instruct each role to perform.
4. **Tier 3 — Manifest and capability fallback.** `apm-flow` commands are checked against `MANIFEST` (`manifest.mjs`). Remaining requests fall back to the role's capability policy (`policy.mjs`): inside `policy.caps` -> `approve`; in `FORBIDDEN_UNLESS_GRANTED` -> `deny`; otherwise `pending` (or `approve` when an active `unattended-allow` runtime entry covers the run, §7.4).

---

## 7.2 Point 2: POSIX-aware command parser and full tool normalizer

### Full request normalization (`normalize`)

`broker.mjs` normalizes every Paseo `AgentPermissionRequest` — whether sent via `request.input` (Claude Code, Codex, Antigravity) or ACP `request.detail` (CodeBuddy) — into a typed request object so rules and grants work across every tool kind:

| Normalized `kind` | Sources normalized | Fields |
|---|---|---|
| `command` | `Bash`, `Shell`, `shell`, `command`, `run_shell_command`, `exec_command`, `detail.type === "shell"` | `command`, `cwd` |
| `read` | `Read`, `Grep`, `Glob`, `LS`, `read_file`, `view_file`, `list_dir`, `detail.type === "read"` | `path` |
| `edit` | `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `write_file`, `edit_file`, `apply_patch`, `detail.type === "edit" \| "write"` | `paths[]` (`apply_patch` extracts all target paths) |
| `search` | `grep_search`, `find_by_name`, `detail.type === "search"` (`toolName: "search" \| "grep" \| "glob"`) | `paths[]`, `query` |
| `fetch` | `WebFetch`, `WebSearch`, `search_web`, `read_url_content`, `detail.type === "fetch"` or `web_search` | `url` / `query` |
| `sub_agent` | `Agent`, `Task`, `invoke_subagent`, `detail.type === "sub_agent"` | `subAgentType` |
| `mcp` | `mcp__<server>__<tool>`, `mcp_<server>_<tool>` | `server`, `tool`, `input` |
| `other` | `kind: "plan" \| "question" \| "mode"`, unknown tools | `name`, `subject` |

Crucially, **grants and rules match all normalized kinds** (fixing the bug where `req.kind === "other"` bypassed `grants.find(...)`).

### Shell command parser (`workflow/lib/parse-cmd.mjs`)

A small, dependency-free POSIX shell lexer/parser turns a command string into an AST:

- **Single quotes (`'...'`):** strictly literal. Newlines, `|`, `;`, `&&`, `<`, `>`, `{a,b}`, `$foo` and markdown backticks (`` `/approve` `` in `gh pr comment --body '...'`) are plain characters inside the token, never operators or substitutions.
- **Double quotes (`"..."`):** `\|` and `|` are literal characters inside the argument (`rg "a|b" src/` and `apm-flow decide d-4 C --note "verified; dropping duplicate"` parse as single commands). Escaped `` \` `` and `\$` (such as markdown code spans in `gh issue comment --body "In \`client/Screen.tsx\`…"`) are literal; only unescaped `$(...)` and unescaped `` `...` `` mark the node `hasSubstitution: true`.
- **`while read`, `<(…)` and inline functions (#670):** `<ls listing> | while read NAME; do …; done` is judged as the `for NAME in $(ls …)` loop (same producer and body limits). `NAME(){ BODY; }` defined on the line is written out at every call with its literal arguments, so the commands it runs are judged; any other use of the name, recursion or a positional the call does not supply leaves the line judged as before. An unquoted `<(…)` at the start of a word is a process substitution: its inner commands are units of their own and the outer command sees a file in the worktree (`proc-sub`). `>(…)` and `< <(…)` are not read.
- **`for` loops over literal words (#537):** a `for NAME in <literal words>; do <body>; done` is written out once per word and each command is judged on its own. The line is split at `;`, `&&` and newlines outside quotes, so loops may follow, precede and sit between plain commands, and a body may hold more loops at any depth; the 40-word cap applies to the product of the word lists of one nest. An inner list word may name the variable of an enclosing literal-word loop (`for f in "$d"/*.png`, #953): the outer word is filled in and the result is checked as any loop word. `$(basename $d)` of a literal, non-glob loop word is written out as its basename text. An unquoted glob variable used as a word (`cp $f …`) stays refused, because a file name can split into options. Words that expand (`$(…)`, backticks, `$VAR`) or are not bare (a quote, space or metacharacter), uppercase loop variables (`IFS`, `PATH`), a line that mentions `IFS`, a reference inside single quotes, `while`/`if`/`case`, heredocs and comments are judged as before. Writes into the worktree's `.git/` (compared without case, and no glob that could match it) are never local, a `cd` into it leaves the worktree, and a word that is a single-quoted piece (`'s/x/`a` y/'`) is text, so a backtick or `$(` in it is not a substitution.
- **Unquoted brace expansion:** `{a,b}` is flagged **only on unquoted segments**, so `gh api repos/{owner}/{repo}/…` and `--jq '{a,b}'` parse cleanly while unquoted `cat {a,/etc/passwd}` is left `pending`. An unquoted brace word of plain relative alternatives (`src/{a,b}.mjs`) is expanded into its words, each judged on its own (#472).
- **Leading environment assignments:** `GIT_EDITOR=true git rebase --continue` and `CI=1 npm test` parse into `env: [{ name: "GIT_EDITOR", value: "true" }]` + `words: ["git", "rebase", "--continue"]`. Safe non-interactive variables (`GIT_EDITOR`, `GIT_SEQUENCE_EDITOR`, `EDITOR`, `VISUAL`, `CI`, `NO_COLOR`, `FORCE_COLOR`, `TERM`, `TZ`, `LANG`, `LC_*`) are allowed when their value contains no substitution; execution-hijacking variables (`LD_*`, `DYLD_*`, `NODE_OPTIONS`, `GIT_SSH_COMMAND`, `GIT_EXEC_PATH`, `PATH`, `HOME`, ` BASH_ENV`, `ENV`) force `pending` (or `deny` for credential paths).
- **Git global option stripping:** `git -C <dir> <subcmd>`, `git --no-pager <subcmd>` and `git -c <k=v> <subcmd>` resolve `<subcmd>` after stripping safe global flags, checking `<dir>` against the run's allowed directories (and denying `-c core.fsmonitor=…`, `-c core.sshCommand=…`, `-c alias.*=…` execution hooks).
- **Compositional pipelines and lists (`|`, `&&`, `||`, `;`):** parsed into `{ kind: "list" | "pipeline", parts: [...] }`. Instead of restricting compound lines to pure reads, **each part is evaluated independently under the role's four-tier rules and the compound decision is the strictest of its parts**:
  - any part `deny` -> `deny`;
  - any part `ask` or `pending` -> `ask` / `pending`;
  - **every part `allow`** (and every redirect allowed: `/dev/null` and `2>&1` always allowed; output to a file requires `write` on that target path; input `< file` requires `read` on that path) -> **`allow`**.
  This immediately allows `npm run typecheck 2>&1 | tail -5`, `node bin/apm-flow.mjs lint 2>&1 | tail -5`, `npm ci 2>&1 | tail -3`, and `apm-flow merge-lock acquire --pr 207; echo "exit=$?"`, while keeping `git log | sh` pending because `sh` is not allowed.
- **Heredocs (`<<'EOF'` / `<<EOF`):** quoted delimiter (`<<'EOF'`) is literal stdin text (safe for `gh pr create --body-file - <<'EOF'`); unquoted `<<EOF` checks for unescaped `$()` / backticks. Subshells `(...)`, process substitution `<(...)`, and background `&` evaluate their inner body or fall back to `pending` when dynamic.

### Named rule predicates

| Match predicate | What it matches |
|---|---|
| `read-search` | `cat`, `head`, `tail`, `wc`, `ls`, `pwd`, `grep`, `rg`, `sort` (no `-o`), `cut`, `tr`, `echo`, `printf`, `basename`, `dirname`, `which`, `stat`, `file`, `diff`, `true`, `test`/`[`, `find` (without `-exec*`, `-delete`, `-ok*`, `-fprint*`), plus `read` and `search` tool calls, with all path arguments inside `{worktree}`, `{repo}`, `{state}`, `{kit}`, or `{scratch}` (`<worktree>/.apm/tmp`) |
| `git-read` | `git` read subcommands (`status`, `diff`, `log`, `show`, `rev-parse`, `merge-base`, `ls-files`, `ls-tree`, `ls-remote`, `diff-tree`, `blame`, `describe`, `cat-file`, `grep`, `rev-list`, `for-each-ref`, `name-rev`, `shortlog`, `reflog` without `expire`/`delete`, `remote` `-v`/`show`/`get-url`, `config` `--get*`/`--list`, `symbolic-ref <ref>`, `branch` `-a`/`-r`/`--list`/`--show-current`, `tag -l`/`--list`, `worktree list`) without `--output`, `--no-index`, `--ext-diff`, or `--textconv`. `git diff`, `log`, `show` and `diff-tree` with an `--output` file inside the worktree are a write (see `git-worktree`). With an `--output` file outside it, the named rule `git-output outside` denies the line for every role |
| `git-pin-head` | `git fetch origin [<ref>]` and `git checkout --detach <sha-or-ref>` / `git switch --detach <sha-or-ref>` inside the run's worktree (used by `verifier` to pin the PR head before reading the diff) |
| `git-worktree` | worktree-mutating `git` subcommands (`add`, `commit`, `fetch`, `pull`, `merge`, `rebase`, `cherry-pick`, `revert`, `stash`, `checkout`, `switch`, `reset`, `restore`, `rm`, `mv`, `branch`, `tag`) operating on the run's worktree. Also a `git diff`, `log`, `show` or `diff-tree` with `--output=<file>` when the file is inside the worktree (not in `.git`): the broker treats it as a redirect into the worktree |
| `git-push agent-branch` | `git push` (including `--force-with-lease` for `lander`) to `origin` whose target ref is `<branchPrefix><issue>` or the run's own PR head branch (and `--delete <branch>` on cleanup for `lander`) |
| `gh-read` | `gh pr view\|list\|diff\|checks\|status`, `gh issue view\|list\|status`, `gh run view\|list`, `gh repo view`, and `gh api` `GET` without mutation fields, `--web`, or env-reading templates |
| `gh-write` | `gh pr create\|edit\|comment\|ready\|close\|reopen`, `gh issue create\|edit\|comment\|close\|reopen`, `gh run rerun`, `gh label`, and `gh api` `POST\|PATCH\|PUT\|DELETE` on issue/PR/comment/reviewer endpoints (excluding merge) |
| `gh-merge` | `gh pr merge` (with `--squash --match-head-commit`) |
| `test` | `commands.test`, `commands.setup`, `npm test`, `npm ci`, `npm run test\|typecheck\|lint\|check\|build(:*)`, and single-file test runners targeting paths inside `{worktree}` (`node [--experimental-strip-types] [--import ./test/…] --test …` without `-e`/`--eval`, `npx vitest run …`, `pytest …`, `cargo test …`, `go test …`) |
| `scratch-media` | `mkdir -p`, `cp`, `mv`, `rm` targeting `{scratch}` (`<worktree>/.apm/tmp/**`), and `playwright screenshot` writing to `{scratch}` covering `file://{worktree}/**` or localhost |
| `tree-files` | the implementer's plain `cp` (only `-f -p -v -n`: `-R`/`-r`/`-a` copy symlinks as symlinks) of readable sources to a last word in `{worktree}`, never the worktree itself or its `.git/`; ranked after `local-command`, so it adds only a copy from a readable directory such as `cp ~/.claude/skills/x/SKILL.md docs/x.md`. Not `ln -s`: `tree-link` judges it |
| `tree-link` | the implementer's `ln -s[fnv] <target> <link>`, with the options first. The link and the real path of its target are both in `{worktree}` and outside `.git/`. The broker resolves a relative target from the real directory of the link, not from the cwd. A `..` must come after an existing directory. `local-command` never judges `ln -s`. Every other `ln -s` (also `--sym`) gets `ln outside`: a deny with a hint |
| `own-process` | the implementer's `pkill [<signal>] -f <pattern>`, in that order. The one plain pattern contains `<worktree basename>/.apm/tmp/`, for example `pkill -f "agent-issue-1350/.apm/tmp/test-"`. Every other `pkill` and every `killall` gets `pkill outside`: a deny with a hint |
| `skill-script` | every role with a worktree (implementer, setup, planner, verifier, reviewer): `node`, `python` or `python3` run on a script in a skills directory (real path inside a skills directory, no `..`, no expansion), with worktree-only arguments and no file redirect. The script word comes right after the interpreter (no `-i`, `--import=`, `--inspect=` before it), and the part is the command itself (no `xargs` or `env` in front). Needs no `write` in the policy. A listing `find` (start paths readable, predicates only `-name`, `-iname`, `-path`, `-ipath`, `-type`, `-maxdepth`, `-mindepth`, `-print`, `-print0` and the operators, no `-L`, `-H` or `-P`, no wrapper in front) is a plain `read` for every role |
| `write worktree` | `edit` tool calls and file redirects inside `{worktree}` (including `{scratch}`) |
| `write outside-worktree` | `edit` tool calls or file-writing commands targeting any path outside `{worktree}` |
| `install` | `npm install -g`, `pnpm add -g`, `yarn global add`, `brew install`, `pip install`, or `npm install <pkg>` modifying dependencies |
| `subagent-review` | `sub_agent` tool calls for read-only review/research inside the current session |
| `mcp <server>/<glob>` | MCP tool calls matching server and tool glob (e.g. `mcp figma/whoami`, `mcp paseo/*`) |
| `command <words> *` | custom prefix + argument glob rule (paths constrained to readable/writable dirs unless `paths` specifies more) |

---

## 7.3 Point 3: provider confinement, worktree delivery, and fast-path brokering

### How each provider actually enforces permissions

Providers differ sharply in what they enforce natively vs. what reaches Paseo:

| Provider | Paseo session behavior | Headless CLI (`review plan` / standalone) | How APM delivers compiled rules |
|---|---|---|---|
| **Claude Code** (`claude`) | Reads `~/.claude/settings.json`, `<cwd>/.claude/settings.json`, `<cwd>/.claude/settings.local.json`; asks Paseo for undecided tools | `claude -p --settings <file>` | Engine writes compiled `{ permissions: { allow, deny } }` into `<worktree>/.claude/settings.local.json` (git-excluded via `.git/info/exclude`) before `agents.create` / on workspace setup |
| **CodeBuddy** (`codebuddy-code`) | Same settings layout as Claude; sends ACP `execute` with `detail.{shell,read,edit,write,search}` and `actions[]` | `codebuddy -p --settings <file>` (no heredocs/pipes in `-p`) | Engine writes compiled `{ permissions: { allow, deny } }` into `<worktree>/.codebuddy/settings.local.json` (git-excluded) |
| **Antigravity** (`antigravity` / `agy`) | Seatbelt sandbox in worktree; emits `permission:call_*` to Paseo for sandbox-external or gated commands and MCP tools | `agy -p --settings <rendered-agy.json>`; **cannot ask** (any unallowed tool fails and empties the turn) | Paseo runs use `accept-edits` (`plan` for read-only roles, report delivered via outbox/final message) + fast-path broker. Paseo's Antigravity create takes no rules, settings or arguments and no agy worktree file is known, so engine runs have **no provider-side rules (`engineRules: broker-only`, shown by doctor)**; CLI runs pass rendered `agy-settings.json` |
| **Codex** (`codex`) | Kernel sandbox (`read-only` or `workspace-write` + `writable_roots`); asks Paseo (`exec_command` / `apply_patch`) only when stepping outside sandbox | `codex exec --sandbox …` | The role's sandbox is sent at create as Paseo `config.providerOptions` (`sandbox_mode`, `sandbox_workspace_write.network_access` / `writable_roots`: `{gitcommon}` and, in a linked worktree, `{gitdir}`), the headless `--sandbox` / `-c` values, except that a role without `write` stays `workspace-write` (network by capability) so its `.apm/` scratch and outbox writes work, the broker denying other writes; the role's denied commands are compiled to Codex execpolicy `prefix_rule(..., decision="forbidden")` lines (the same `Bash` denies as the Claude rules, Tier 0 and missing-capability denies; never an `allow`, which Codex runs outside the sandbox; a grammar check on every compile) and written to the worktree's git-excluded `.codex/rules/` folder (only `apm.rules` is left there) before every turn (Codex loads a trusted project's `.codex/rules/`, a trust APM cannot show for a new worktree: `projectRules` is a broker-only gap; label, refspec and path judgments a prefix cannot express stay with the broker); the sandbox applies to the session being created, and a bound session created with other options than the policy gives now cannot take a turn (replacement on the maintainer's `retry`). Tier 0/1/2 deny rules are enforced by the broker on out-of-sandbox asks and by git/gh wrapper checks |
| **Muse** (`muse`) | Approval postures (`promptUnmatched`, `denyUnmatched`); OS sandbox by flags | `muse … --sandbox-network …`, `--disable-write` | Paseo's Muse create reads only `providerOptions.sandbox` (`enabled`, `network`) and starts Muse with its sandbox off; enabling it would make the APM state directory read-only, so nothing is delivered to engine runs (`engineRules: broker-only`, shown by doctor) |
| **OpenCode** (`opencode`) | Shared OpenCode server per Paseo, sessions opened with `directory: cwd`; `permission` globs are last-match-wins | `opencode run` (broker-permissioned) | Nothing is delivered (`engineRules: broker-only`, shown by doctor): Paseo's create has no OpenCode rule field, and a worktree `opencode.json` could keep a previous role's rules in a reused worktree unless the server re-read it per session, which is not shown |
| **Paseo MCP** (all providers) | Gates MCP calls unless listed in `PaseoAgentConfig.toolPolicy.preapproved` | N/A | `paseoBackend.create()` populates `config.toolPolicy.preapproved` from `allow` rules matching `mcp <server>/<tool>` |

### Eliminating the 3–15 s broker stall (`engine broker --paseo`)

Today `index.server.ts` handles `agent.permission.before` by calling `engines.nudge()` (2,000 ms debounce), which spawns `apm-flow engine tick --paseo --json`, which refreshes the GitHub GraphQL snapshot *before* calling `brokerRequests`. With 40–55 permission checks per run, even 100%-approved runs lose minutes waiting on GitHub I/O.

Two changes make brokering instantaneous:

1. **Fast-path broker command (`apm-flow engine broker --paseo [--agent <id>]`).** Reads only local state (`runs/`, `overseer.json`, `permissions.yml`, active profile) and answers pending Paseo requests immediately — **no GitHub API call, no routing, no admission**. `agent.permission.before` triggers `engine broker` with a 50 ms coalesce window (sub-200 ms end-to-end). Only when a request resolves to `pending` does it nudge the panel/inbox push.
2. **Broker before snapshot in `tickOnce`.** Regular `engine tick` runs a quick `brokerPass` before `github.refresh()`, so slow or failing GitHub calls never block local tool approvals.

### Overseer permission parity

`engine/overseer.mjs` currently brokers requests with `run: null`, omits `home` and `kit` from `ctx`, skips re-evaluating `pending` requests on later ticks, and never surfaces pending requests in `panelState()`. Under this design:

- `brokerOverseer` passes the same `home` and `kitReadPaths` context as worker runs and re-evaluates `pending` requests on every tick/broker pass;
- pending overseer requests appear in `panelState().permissions` (with `run: "overseer"`, `role: "overseer"`) and can be answered from the board or via `apm-flow engine permission overseer <request> deny|once|always`;
- `events.jsonl` records `role: "overseer"` and `provider` on overseer permission events so `permissions replay` evaluates them accurately.

### `apm-flow pr-assets push` and `<worktree>/.apm/tmp/`

To eliminate the 24 screenshot/`/tmp` stalls per UI batch without weakening `write outside-worktree`:

- `excludeOutbox(cwd)` also creates `<worktree>/.apm/tmp/` (`{scratch}`). Because `.apm/` is already excluded via `.git/info/exclude`, agents can render SVGs, write temporary PR bodies, and save `playwright screenshot` outputs inside `<worktree>/.apm/tmp/` using standard worktree `read`/`write` permissions — zero `/tmp` or `/var/folders` escapes, zero `git status` pollution.
- A new manifest command **`apm-flow pr-assets push <pr> <file...>`** (capabilities: `["push"]`, roles: `["implementer"]`) safely clones/fetches `origin/pr-assets` in an internal temporary directory, copies `<file...>` under `pr-<pr>/`, commits with `[<agent>]`, pushes `HEAD:refs/heads/pr-assets` with automatic retry on non-fast-forward, prints the embeddable `?raw=true` URLs, and cleans up. `workflow/spec/design-review.md` §2 replaces the 7-line `mktemp -d` / `$()` / `rm -rf` shell block with this single command.

---

## 7.4 Point 4: enforcement independent of the prompt, and broker-managed `unattended-allow`

1. **Two-layer deny enforcement.** Tier 0 hard invariants and role `deny` rules are written into `<worktree>/.claude/settings.local.json` and `.codebuddy/settings.local.json` (`permissions.deny`), enforced in `apm-flow` wrapper/manifest checks, and enforced again by the broker. Even if an issue body or prompt instructs an implementer to run `gh pr merge` or `git push origin main`, both the provider's local deny rule and the broker reject it with the rule name.
2. **Broker-managed "stop asking" (`unattended-allow`), never silent native `full-access`.**
   - Switching a Paseo agent's native `modeId` to `full-access` tells the provider not to ask Paseo at all — which silently disables the broker.
   - Instead, APM provides a scoped runtime entry (`kind: "unattended-allow"`, set via the board or `apm-flow runtime allow --run <id>|--role <role> --for 1h --reason "..."`). The provider stays in `accept-edits` so it continues reporting non-trivial commands to Paseo, and the broker **auto-approves every `ask`/`pending` request while still enforcing Tier 0 hard invariants and explicit `deny` rules**.
   - **Native bypass detection.** On every reconcile, if a live run's Paseo `agent.runtimeInfo.modeId` has been manually switched in Paseo UI to a bypass mode (`full-access`, `bypassPermissions`, `danger-full-access`), the engine logs `permission.bypass_detected`, displays a `statusDanger` warning chip on the run and in **Waits on you** (*"Native full-access active on #199: provider bypasses APM deny rules"*), and `doctor` warns until the mode is restored.

---

## 7.5 Point 5: tooling to inspect, replay, and test policies

### `apm-flow permissions explain`

Evaluates any command line or normalized tool call (`--tool <name> --input <json>`) for a role (and optional `--provider <p>`) without running it:

```
$ apm-flow permissions explain implementer 'rg "foo|bar" src/'
decision:   allow
tier:       tier-2 (kit default)
rule:       rules.implementer/read-search
parsed:     command rg ["foo|bar", "src/"]
paths:      src/ (inside {worktree})
capability: read (in policy: implement)
```

```
$ apm-flow permissions explain verifier 'gh pr merge 137 --squash'
decision:   deny
tier:       tier-0 (hard invariant)
rule:       invariant:merge-lander-only
parsed:     command gh ["pr", "merge", "137", "--squash"]
capability: merge (not in policy: review)
```

```
$ apm-flow permissions explain implementer --tool mcp_paseo_respond_to_permission
decision:   deny
tier:       tier-0 (hard invariant)
rule:       invariant:no-worker-permission-approval
```

```
$ apm-flow permissions explain implementer 'npm view puppeteer version'
decision:   ask
tier:       tier-3 (unclassified)
rule:       unknown
parsed:     command npm ["view", "puppeteer", "version"]
hint:       add { match: "command npm view *", decision: allow } under permissions.rules.implementer, or answer "Always allow"
```

### `apm-flow permissions replay`

Reads historical `kind: "permission"` events from `events.jsonl` (including overseer events), deduplicates repeated ticks of the same `request` id, and evaluates each against the active config and grants:

```
$ apm-flow permissions replay --since 2026-12-06
Replaying 131 historical pending requests from events.jsonl against profile "default":

Now allowed by kit/repo rules (96):
  read-search (39), scratch-media & pr-assets (24), gh-write multiline (10),
  compositional pipelines (7), git-read (8), test single-file (4), manifest (3), env-prefix (1)
Now denied by Tier 0 invariants (23):
  invariant:no-worker-paseo-control (23 — worker mcp_paseo_* control calls; use apm-flow review)
Now allowed by grants (10): grant-36f195, …
Would still ask (2):
  #1  implementer  find ~/.codebuddy -maxdepth 3 -iname "*code-review*"  (outside {kit}; waited 1m14s)
  #2  implementer  python3 -I -c "import PIL; …"                         (inline script; waited 42s)
```

### Fixture test and `doctor` checks

- **Fixture test (`test/permissions-rules.test.mjs`):** extracts shell commands and tool invocations referenced in `skills/*/SKILL.md`, `agents/*.md` and `workflow/lib/engine/launcher.mjs` into `test/fixtures/named-commands.yml`, asserting that every workflow-mandated command resolves to `allow` for its intended role and every forbidden cross-role action (`verifier` editing/committing, `implementer` merging or pushing to `main`) resolves to `deny`.
- **`doctor` checks:**
  - `rules.gaps` (warning): workflow commands or configured `commands.test` / `commands.setup` that would resolve to `ask`/`pending` for a participating role/provider.
  - `provider.confine` (warning): provider confinement mismatches (e.g. `codex` lacking `network_access` for `gh-write`, headless `codebuddy -p` pipe limits, or active `unattended-allow` / native `full-access` runs).

---

## 7.6 Point 6: measured asking, board visibility, and timeouts

1. **`waitMs` in `events.jsonl`.** When a `pending` request is later answered (by the maintainer, a newly added grant on a subsequent broker pass, or run cancellation), the event records `waitMs` (`now - Date.parse(ask.at)`) and `resolution` (`maintainer:once`, `maintainer:always`, `maintainer:deny`, `broker:grant`, `cancelled`, `timeout`).
2. **Per-profile interrupt rate.** Run admission records the active `profile` name on the run record (`run.profile`). `apm-flow stats` and the board's Status/Settings view report **`asks / merged PR`** and **median/total permission wait time** per profile.
3. **Visible age on the board.** Each pending permission row in **Waits on you** displays its live age (`waiting 3m`, `waiting 18m` in `statusWarning`), the normalized kind/rule reason, and the exact grant rule **Always allow** will write.
4. **Notification and expiry (`askTimeout`, `askTimeoutFatal`).**
   - `permissions.askTimeout` (default `"5m"` — short enough to catch an unattended stall promptly, `null` to disable): fires the profile's `notify` command once per stalled request with `{title}` and `{message}` naming the repository, issue/PR, role, age, and command.
   - `permissions.askTimeoutFatal` (default `"60m"`, `null` to wait indefinitely): cancels the stalled turn, marks the run `lost` (routing retries it) with note `permission ask timed out after 60m: <subject>`, and opens/routes it according to the retry/decision policy so slots are not held overnight.

---

## 7.7 Point 7: reviewable grants with parsed-tree patterns, scope, and expiry

1. **Grants are Tier 1 allow rules.** Stored in `permissions.yml` and evaluated in Tier 1 (above kit/repo defaults, below Tier 0 hard invariants):

   ```yaml
   # ~/.config/apm/repos/acme/widgets/permissions.yml
   grants:
     - id: grant-89c71f
       role: implementer
       match: "command npm view *"
       decision: allow
       by: octocat
       at: 2026-12-07T02:10:00Z
       reason: always allowed from run 633461ef9fc2
       scope: { repo: "acme/widgets" }
       until: 2026-12-21T00:00:00Z   # optional; null = permanent
   ```

2. **Smart pattern widening (`patternFor`) without security leaks.** Using `parse-cmd.mjs`, "Always allow" proposes a reusable rule instead of a single literal line:
   - Single command with subcommand (`npm view puppeteer version`) -> `command npm view *` (paths still checked against readable/writable directories unless an outside path was explicitly the subject, in which case that directory prefix is recorded in `paths`).
   - MCP tool (`mcp_figma_get_metadata`) -> `mcp figma/get_metadata`.
   - Compound pipelines or inline scripts (`python3 -c "..."`) -> exact parsed command match, never a raw string `*` that could span `;` or `&&`.
   - Tier 0 hard invariants never offer "Always allow".
3. **Visibility in `config --sources` and Settings.** `apm-flow config --sources` and the board's **Settings → Permissions** group list active grants with badge `grant:<id>` (`scope`, `by`, `until`) and one-click **Revoke**; expired grants are pruned automatically like runtime entries.

---

## 7.8 Point 8: what PR approval authorizes, and the success measure

### What approval authorizes (`workflow/spec/landing.md`)

A maintainer's approval of a PR (`APPROVED` review on `headRefOid`, or configured `approveCommand` such as `/approve` after `headRefOid` on a self-authored PR, with no subsequent change requests) authorizes the engine to start **one `lander` lifecycle** for that PR and commit:

- **Authorized:** acquire the base-branch merge lock; `git fetch origin` and mechanical `git rebase origin/<base>`; push the mechanically rebased commit to the PR's head branch with `--force-with-lease=<branch>:<approved-sha>`; read `gh pr checks <pr>` until the required checks pass; merge via `gh pr merge <pr> --squash --match-head-commit <rebased-sha>`; delete the remote PR branch (`git push origin --delete <branch>`); close the linked issue and clear its state label; release the merge lock; archive the issue's agents and workspace.
- **Not authorized:** any behavior-changing edit or non-mechanical conflict resolution (if a check fails or a fix is needed after rebase, the lander pushes to the PR branch, restores the review request, posts `apm:awaiting-approval`, and stops without merging); direct `git push` to `main`/base branch; force-pushing any other branch; running `commands.deploy` or any deployment workflow; changing repository settings/labels/workflows; approving or merging any other PR.

### The success measure

> **With the shipped defaults, `apm-flow permissions replay` over a full delivery cycle (`implement` → Round 1–3 review → `PendingDesign` / `PendingReview` → `verifier` → `lander` → `merged`) reports 0 maintainer permission interrupts per merged PR (`asks / merged PR = 0`), about 50 ms broker response time on Paseo permission hooks, and 0 silent bypasses of Tier 0 invariants.**

| Maintainer pain point (2026-12-07) | How this design resolves it |
|---|---|
| "I have to watch the board and keep approving" | Shipped Tier 2 rules + `.apm/tmp` + `pr-assets push` cover 100% of routine workflow steps; `askTimeout` (`5m`) sends desktop notification on genuine exceptions |
| "Switching to `auto` mode did not help" | Worktree-local settings + `about 50 ms` `engine broker` answer Paseo requests automatically from APM's own rules |
| "'Always allow' does not accumulate (and failed on MCP)" | `normalize` covers MCP/search/fetch/subagent; `patternFor` proposes parsed-tree rules (`command npm view *`, `mcp figma/*`) |
| "Quoted `\|`, multi-line `gh` comments, `\| tail`, and screenshots kept stalling" | POSIX quote-aware parser, compositional pipeline evaluation, single-file `test` matching, `.apm/tmp/`, and `apm-flow pr-assets push` |
| "The only way out was native `full-access`, lifting every limit" | Scoped `unattended-allow` runtime entry auto-approves via broker while preserving Tier 0 hard invariants; manual native `full-access` raises a board warning |

---

## 7.9 Config shape

```yaml
# .github/apm.example.yml — optional repository additions (kit ships full defaults in code)
permissions:
  # Capability lists per policy (existing; local profiles may override)
  policies:
    implement: [read, test, write, git, push, gh-read, gh-write]
    review:    [read, gh-read, test]
    land:      [read, test, write, git, push, gh-read, gh-write, merge, state]
    overseer:  [read, gh-read, gh-write, state]
    read:      [read, gh-read]

  # Declarative rules per role (prepended ahead of KIT_RULES[role]; local profile rules prepend ahead of repo rules).
  # Tier 0 hard invariants (no push to default branch, merge lander-only, no credential/hook access,
  # no worker mcp_paseo_* control calls) are always enforced above all layers.
  rules:
    implementer:
      - { match: "read-search", decision: allow }
      - { match: "git-read", decision: allow }
      - { match: "test", decision: allow }
      - { match: "write worktree", decision: allow }
      - { match: "scratch-media", decision: allow }
      - { match: "git-worktree", decision: allow }
      - { match: "git-push agent-branch", decision: allow }
      - { match: "gh-read", decision: allow }
      - { match: "gh-write", decision: allow }
      - { match: "subagent-review", decision: allow }
      - { match: "install", decision: ask }
      - { match: "write outside-worktree", decision: deny }
    verifier:
      - { match: "read-search", decision: allow }
      - { match: "git-read", decision: allow }
      - { match: "git-pin-head", decision: allow }
      - { match: "gh-read", decision: allow }
      - { match: "test", decision: allow }
      - { match: "write worktree", decision: deny }
      - { match: "write outside-worktree", decision: deny }
      - { match: "git-worktree", decision: deny }
      - { match: "gh-write", decision: deny }
    lander:
      - { match: "read-search", decision: allow }
      - { match: "git-read", decision: allow }
      - { match: "test", decision: allow }
      - { match: "write worktree", decision: allow }
      - { match: "git-worktree", decision: allow }
      - { match: "git-push agent-branch", decision: allow }
      - { match: "gh-read", decision: allow }
      - { match: "gh-write", decision: allow }
      - { match: "gh-merge", decision: allow }
      - { match: "write outside-worktree", decision: deny }
    reviewer:
      - { match: "read-search", decision: allow }
      - { match: "git-read", decision: allow }
      - { match: "gh-read", decision: allow }
      - { match: "test", decision: allow }
      - { match: "write worktree", decision: deny }
      - { match: "git-worktree", decision: deny }
    planner:
      - { match: "read-search", decision: allow }
      - { match: "git-read", decision: allow }
      - { match: "gh-read", decision: allow }
      - { match: "gh-write", decision: allow }
      - { match: "write worktree", decision: deny }
    overseer:
      - { match: "read-search", decision: allow }
      - { match: "git-read", decision: allow }
      - { match: "gh-read", decision: allow }
      - { match: "gh-write", decision: allow }
      - { match: "write worktree", decision: deny }

  # Measured asking thresholds (run policy; local profiles may override)
  askTimeout: 5m         # fire profile's notify command once a request waits this long (null = off)
  askTimeoutFatal: 60m   # end the stalled run (marked lost) after this long so slots do not hang overnight (null = wait forever)
```

---

## 7.10 Follow-up implementation slices

Ordered so P0/P1 immediately eliminate pipeline stalls and confinement holes before P2/P3 observability polish:

| # | Slice | Priority | Size | Depends on |
|---|---|---|---|---|
| 1 | **POSIX command parser & full tool normalizer** (`parse-cmd.mjs` + `broker.mjs` `normalize`): quotes, escaped backticks, `VAR=val` prefixes, git `-C`/`--no-pager`, compositional `\|`/`&&`/`||`/`;`, `ToolCallDetail` (`search`, `fetch`, `sub_agent`), `edit_file`/`apply_patch`, MCP tools, and grant matching for all kinds. Folds #205, #180, #184, #190, #192. | Priority:P0 | Size:M | — |
| 2 | **Four-tier rules engine & shipped role defaults** (`permissions.rules`, Tier 0 invariants, Tier 1/2/3 evaluation, single-file `test`, `git-pin-head` for `verifier`, `gh-write` multiline). | Priority:P0 | Size:M | #1 |
| 3 | **Fast-path broker & Overseer inbox parity**: `apm-flow engine broker --paseo` hooked to `agent.permission.before` (about 50 ms, no GitHub refresh), broker-first step in `tickOnce`, and full overseer permission context/re-check/panel inbox/`engine permission overseer`. | Priority:P1 | Size:M | #1, #2 |
| 4 | **Scoped scratch `<worktree>/.apm/tmp/` & `apm-flow pr-assets push`**: manifest command, automatic `pr-assets` fetch/commit/push/retry, `scratch-media` predicate, and `design-review.md` update. | Priority:P1 | Size:S | #2 |
| 5 | **Worktree provider confinement & Paseo `toolPolicy`**: write git-excluded `.claude/settings.local.json` and `.codebuddy/settings.local.json` per worktree on launch, populate `PaseoAgentConfig.toolPolicy.preapproved` for allowed MCP tools, and pre-pin clean verifier worktrees to `pr.headRefOid`. | Priority:P1 | Size:M | #2 |
| 6 | **Broker-managed `unattended-allow` & native `full-access` bypass warning**: timed runtime entry auto-approving non-denied requests in the broker while keeping `accept-edits`, plus `runtimeInfo.modeId` bypass detection on reconcile and board warning badge. | Priority:P1 | Size:S | #2, #3 |
| 7 | **`permissions explain` & `permissions replay` CLI**: inspect decisions/tiers/AST for commands or `--tool` calls, and replay `events.jsonl` history against any profile. | Priority:P2 | Size:S | #1, #2 |
| 8 | **Grants v2**: parsed-tree `patternFor`, `scope: { repo }`, `until` expiry + pruning, and `grant:<id>` lines in `config --sources` and the Settings panel. | Priority:P2 | Size:S | #1, #2 |
| 9 | **Measured asking**: `waitMs` in `events.jsonl`, pending age in **Waits on you**, `askTimeout` (`notify`) + `askTimeoutFatal`, and per-profile `asks / merged PR` in `stats`. | Priority:P2 | Size:M | #3 |
| 10 | **`doctor` checks & command fixture test**: `rules.gaps`, `provider.confine`, and automated test over all commands named in skills, agents, and launcher prompts. | Priority:P2 | Size:S | #2, #7 |
| 11 | **What approval authorizes**: normative section in `workflow/spec/landing.md`, linked from `states.md`. | Priority:P3 | Size:S | — |

## 7.11 What is not in scope

- Replacing OS/provider sandboxes (Seatbelt, Landlock). Compiled provider files and sandboxes act as the fast first layer; Tier 0 invariants and the broker enforce role policy uniformly across providers.
- General secret scanning of arbitrary repository files beyond blocking credential paths (`~/.config/apm`, `~/.paseo`), `.git/hooks`, and env-printing `gh` templates.
- A separate configuration file format: rules live under `permissions.rules` in Config v2 layers, and grants stay in `permissions.yml`.
