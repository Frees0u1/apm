# Security

Report vulnerabilities privately through GitHub's private vulnerability reporting (**Security** tab → **Report a vulnerability**), not in a public issue. You will receive a response within a week.

## Scope

The following areas are in scope:

- **Credential handling**: The board and `apm-flow` drop `GH_TOKEN` and `GITHUB_TOKEN` from the environment so the configured `gh` login acts. Optional GitHub App mode (`workflow/identity/`) mints installation tokens and stores them with mode `600`.
- **Maintainer authorization**: Anything that lets a non-maintainer's comment trigger agent work (`maintainers` in `.github/apm.example.yml` or your local profile; see [workflow/spec/states.md](workflow/spec/states.md) §3).
- **Hooks and scheduled jobs**: Guard hooks and scheduled jobs (`apm-flow schedule`).
- **Forged reports and dispatchable work**: `apm:report` comments count, and `Backlog` issues are auto-picked, only when a maintainer or (with `identity: app`) the configured App (`<appSlug>[bot]`) wrote them or placed them in `Backlog`. Other bots and users are not trusted; issue forms file into `Triage`.

## Trust model and provider sandboxes

Agents act on issue and PR text that anyone with comment access can influence. Default provider commands keep permission checks (Claude Code `--permission-mode acceptEdits`) and sandboxing (Codex `--sandbox workspace-write`) enabled.

Two flags disable those protections and must be set explicitly in your local profile: Claude Code's `--dangerously-skip-permissions` and Codex's `--dangerously-bypass-approvals-and-sandbox`. Use them only on a trusted machine and repository with no reachable secrets. The GitHub App identity provides attribution, not isolation.

## Antigravity CLI (`agy`) security boundaries

Antigravity CLI (`agy`) runs receive only their role's rules (never `--dangerously-skip-permissions`): the kit's rules generated from role policies and the command manifest, plus any groups added by `.github/apm/agy-settings.json` (which cannot redefine a kit group or grant an `apm-flow` command outside the manifest). A plain command rule matches leading words and allows any trailing flag.

- **Read set (verifier, reviewer, planner)**:
  - `git diff`, `show`, `log`, and `diff-tree` share one `regex:` rule refusing `--output` and its abbreviations.
  - Each `gh` command has its own `regex:` rule: `gh api` only for GETs on `repos/` paths (`--paginate`, `--slurp`; no `-X`, `--method`, `-f`, `-F`, `--input`, or `..`), `gh pr view` and `gh issue view` (`--json <fields>`, `--comments`), `gh pr diff`, `gh pr checks`, `gh run view <id>` (`--log`, `--log-failed`), and `gh run list` (`--branch`, `--limit`, `--workflow`, `--status`).
  - None accepts `--jq`, `-q`, `--template`, or `--web`: `gh`'s jq and templates can read process environment variables (`--jq env`, `$ENV`), which hold the App installation token in `GH_TOKEN`.
  - Because `agy` matches `regex:` rules before shell expansion (where quotes, braces, or globs could rebuild refused flags like `--o''utput=` or `--o{u,u}tput=`), every word is restricted to plain characters (`A-Za-z0-9_./:@~%=+-`), excluding quotes, braces, `*`, `?`, `[`, `^` (a glob under zsh `extended_glob`; use `HEAD~1`, not `HEAD^`), `\`, `;`, `&`, `|`, `<`, `>`, `$`, and backticks. The only exceptions are literal `{owner}` and `{repo}` in `gh api` paths (no comma, no `..`) and commas in `--json` field lists. Commands needing other characters (such as `git log --format='%h %s'`) are refused; use `--format=%h%x09%s`.
  - `git grep` is disallowed (`-O<cmd>` executes a command). Other read commands (`git status`, `rev-parse`, `merge-base`, `ls-files`, read-only `apm-flow` commands) are plain prefixes. Read-only is enforced by these rules, not by GitHub.
- **Read scope**: `read_file({repo})` covers the entire primary checkout, including untracked files such as `.env`. `read_file({state})` covers the `apm-flow` state directory, including agent logs.
- **App token access**: With `identity: app`, the token lives in `GH_TOKEN` of each real `gh` process started by the wrapper and in `~/.cache/apm/app/` (mode `600`); the private key lives in `~/.config/apm/app/`. No agent role can run `apm-flow identity token`. The wrappers run it in their own subprocess. Read roles (`verifier`, `reviewer`, `planner`) have no `gh` filter, no `gh auth token`, and no read rule for those directories, so in `--mode plan` (used by `review plan` and the engine) they cannot reach the token through these rules. In `agy`'s `auto` mode, reading outside the run's directory needs no rule, so read roles must never run in `auto`. Implementers can reach the token by design (accept-edits mode in their worktree, `test` runs editable repo code with the wrapper on `PATH`, and `write` allows `gh` with `--jq`/`--template`), because the token is what they push and comment with. No agent can merge with it: Tier 0 denies `gh pr merge`, the merge API, and `apm-flow merge` for every role; only the engine process merges. Because `{state}` holds agent logs, any token printed by an implementer would be readable there.
- **Git directories (implementers)**: In a linked worktree, git writes outside the worktree, so the `git` group allows `write_file` on `.git/worktrees/<name>` and shared `.git/objects`, `refs`, `logs`, and `packed-refs`. The `refs` rule also allows rewriting local branch refs such as `main` (the remote stays protected by GitHub), and the worktree directory holds its `commondir` pointer. Shared `.git/config` and `.git/hooks` are excluded so git cannot run arbitrary code; `git push -u`, `git branch --set-upstream-to`, and `git worktree remove` therefore require a local profile rule (after merge, the engine archives the implementer's Paseo workspace). Read roles receive no `write_file` rule.
- **Write set (implementers)**: As broad as skills require: `command(git push)` also allows `git push --force`, `command(git reset)` allows `git reset --hard`, and `command(gh api)` allows any GitHub API call. `test` runs repository code that the implementer can edit. No role receives `gh pr merge`.
- **The `review` group (unassigned by default)**: Assigning it would let implementers start round-two reviewers from `apm-flow review plan` (`command(agy -p)`, `command(claude -p)`, `command(codex exec)`). Because prefixes also permit bypass flags (`--dangerously-skip-permissions`, `--dangerously-bypass-approvals-and-sandbox`), a run with this group can escape all rules. Deny rules for those flags cannot close it because flags can be moved or abbreviated. Without this group, an `agy` implementer marks unrunnable review slices as not done; enabling it is your trade-off.
