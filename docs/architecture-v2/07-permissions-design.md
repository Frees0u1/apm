# 7. Permissions: declared in config, enforced by tooling

Status: **design draft, for maintainer review** (2026-12-07). Tracks issue [#206](https://github.com/Frees0u1/apm/issues/206). Builds on the policy, broker and manifest shipped with v2 ([03 §3.6](03-lifecycle-architecture.md), [spec](../../workflow/spec/permissions.md)) and answers the eight points the issue names, plus the maintainer's live-acceptance pain points (issue comment 2026-12-07).

## 7.0 What this design changes, in one page

Today the permission system works: a role has a policy (a list of capabilities), the broker classifies each request by capability and decides approve / deny / pending, and the compiler turns the policy into provider settings. What it does not do is answer "which commands will the implementer be asked about?" before running one, or let the maintainer say "read-only searches are always fine" once instead of thirteen times. Every missing command was found when an agent stalled, and fixed by editing a regex in `broker.mjs`.

This design adds four things on top of the existing policy, without redesigning it:

1. **A command parser** replaces the regex classifier. It parses words, quotes, pipes, joins, redirects and substitutions the same way the shell would, so one code path handles `rg "a\|b" dir`, `git log | head -5 2>/dev/null` and `a && b && c`.
2. **Declarative rules in config** layer on top of capabilities. A rule is `allow`, `ask` or `deny` over a parsed command or path, scoped to a role. The shipped defaults cover every command each role needs in the delivery loop, so the common path never asks.
3. **Tooling**: `apm-flow permissions explain <role> "<command>"` answers for any command; `permissions replay` runs the recorded requests of past runs through the current policy and lists what would still ask; `doctor` warns when a role has commands that ask.
4. **Measured asking**: every request, its decision and how long the run waited are in `events.jsonl`; the board shows the count and the age of each pending request, and the profile's `notify` fires when a run has waited past a threshold.

Grants become reviewable rules with scope, expiry and a source line in `config --sources`. What the maintainer's approval of a PR authorizes the engine to do is written down once.

The follow-up implementation issues are filed from §7.9; #205 and the open broker patches fold into the parser slice.

## 7.1 Point 1: one declarative model in config

### What exists

Capabilities and policies are already declarative ([`policy.mjs`](../../workflow/lib/policy.mjs), [spec §1](../../workflow/spec/permissions.md)):

```yaml
# a policy is a list of capabilities; the kit ships these, a profile overrides
permissions:
  policies:
    implement: [read, test, write, git, push, gh-read, gh-write]
```

The command manifest ([`manifest.mjs`](../../workflow/lib/manifest.mjs)) declares which `apm-flow` command each role may run. The broker classifies shell commands into capabilities by regex.

### What is missing

- **No command-level rules.** The maintainer cannot say "the implementer may run any read-only search in its worktree" once. A capability is coarse (`read` covers `cat`, `grep`, `rg`, `git log`, …); a grant is a single exact line (`grep -rn "foo\|bar" server/`). Between "every read" and "this exact command" there is nothing.
- **The defaults are not written down.** The broker's `CLASSIFIERS` regex list is the real default, but it lives in code, not config, and the maintainer cannot see it without reading `broker.mjs`.

### The design

Add a **rules** layer to the permission config, on top of capabilities. A rule matches a parsed command (or a path for reads and edits) and decides `allow`, `ask` or `deny`:

```yaml
# .github/apm.example.yml — repository defaults (committed)
permissions:
  policies:
    implement: [read, test, write, git, push, gh-read, gh-write]
  # Rules layer on top of capabilities. Evaluated in order; first match wins.
  # The shipped defaults cover every command the delivery loop needs.
  rules:
    implementer:
      # Read-only commands anywhere in the worktree, joined or piped to /dev/null
      - { match: "read-search", decision: allow }
      # Test and setup commands
      - { match: "test", decision: allow }
      # Git read commands (status, diff, log, show, ...)
      - { match: "git-read", decision: allow }
      # gh read commands (pr view, issue list, run view, ...)
      - { match: "gh-read", decision: allow }
      # Pushing the agent branch
      - { match: "git-push agent-branch", decision: allow }
      # Installing packages globally — ask
      - { match: "install", decision: ask }
      # Anything that writes outside the worktree — deny
      - { match: "write outside-worktree", decision: deny }
    verifier:
      - { match: "read-search", decision: allow }
      - { match: "git-read", decision: allow }
      - { match: "gh-read", decision: allow }
      - { match: "test", decision: allow }
      - { match: "write", decision: deny }     # a verifier never writes
      - { match: "git", decision: deny }        # nor changes the branch
      - { match: "push", decision: deny }
      - { match: "merge", decision: deny }
    lander:
      - { match: "read-search", decision: allow }
      - { match: "git-read", decision: allow }
      - { match: "gh-read", decision: allow }
      - { match: "test", decision: allow }
      - { match: "git agent-branch", decision: allow }
      - { match: "git-push agent-branch", decision: allow }
      - { match: "gh pr merge", decision: allow }
      - { match: "git-push main", decision: deny }   # never to main
```

A **rule match** is a named pattern over the parsed command tree (§7.2). The kit ships these named patterns; a profile can add, narrow or widen one:

```yaml
# ~/.config/apm/repos/<owner>/<repo>/profiles/<name>.yml — personal profile
permissions:
  rules:
    implementer:
      # Add a wider read-search that includes the home directory's config
      - { match: "read-search", paths: ["{worktree}", "{repo}", "{state}", "{kit}", "{home}/.config/apm"], decision: allow }
      # Allow npm view (checking a package version) without asking
      - { match: "command npm view *", decision: allow }
```

### How it composes

A request is decided in this order (deny wins, then grants, then rules, then capability, then pending):

1. **Deny rules.** If a deny rule matches, the request is denied. Deny wins over everything, including the model's own instructions and the provider's mode. This is the "enforcement that does not depend on the prompt" (point 4).
2. **Grants.** A grant (§7.7) is a rule the maintainer added by answering "always allow". It overrides `ask` but not `deny`.
3. **Rules.** An `allow` rule approves; an `ask` rule leaves it pending.
4. **Capability.** If no rule matched, the capability decides as today: inside the policy → approve, `FORBIDDEN_UNLESS_GRANTED` → deny, else pending.
5. **Pending.** Anything the broker cannot classify, or that no rule or capability covers, stays pending for the maintainer.

This keeps the existing capability model and adds fine-grained rules on top. A rule can express what a capability cannot ("read-only searches with quoted alternation are fine", "push only to `agent/issue-*`"), and a deny rule can enforce what a prompt cannot ("never push to main, even in `full-access` mode").

## 7.2 Point 2: a real command parser

### What exists

`broker.mjs` classifies commands with `CLASSIFIERS` (a list of regexes) and `COMPOSED` (a regex that detects `&&`, `||`, `;`, `|`, `` ` ``, `$(`, `<`, `\n`). Joined commands are split by `PART_SPLIT` and each part classified. This works for the common cases but:

- A `|` inside quotes (`rg "a\|b" dir`, #205) is taken as a pipe.
- Brace expansion (`{a,b}`), tilde expansion (`~`), and option values that look like commands are handled by ad-hoc checks.
- Each new command pattern is a regex added to `CLASSIFIERS`, and the regexes grew to 21 entries with comments explaining their exceptions.

### The design

Replace the regex classifier with a **shell command parser** that produces a structured command tree. The parser is a small, dependency-free module (`workflow/lib/parse-cmd.mjs`) that handles:

- **Tokenization**: words, single-quoted strings (literal), double-quoted strings (interpolation allowed but not expanded), operators (`&&`, `||`, `;`, `|`, `>`, `>>`, `<`, `2>`, `2>&1`, `&>`).
- **Quoting**: a `|` inside quotes is part of an argument, not a pipe. `rg "a\|b" dir` parses as one command with three tokens, not two commands.
- **Joins**: `&&`, `||` and `;` produce a `pipeline` node with parts. Each part is classified independently.
- **Pipes**: `|` produces a `pipeline` node. A pipeline is a read only when every part is a read and the output is not redirected to a file.
- **Redirects**: output to `/dev/null` is allowed for reads; output to a file is a write; input from a file is a read of that file.
- **Substitutions**: `$()`, backticks and `<(...)` produce an `unknown` node — the command is pending, because the substituted text could be anything.
- **Brace expansion**: `{a,b}` is flagged; the command is pending because one brace can expand to a path outside the worktree.

The command tree is a JSON structure the broker and the rules engine both consume:

```json
{
  "kind": "pipeline",
  "op": "&&",
  "parts": [
    { "kind": "command", "words": ["git", "log", "--oneline", "-5"] },
    { "kind": "command", "words": ["head", "-3"] }
  ],
  "redirects": []
}
```

```json
{
  "kind": "command",
  "words": ["rg", "a|b", "src/"],
  "redirects": []
}
```

A **rule match** is a predicate over this tree. Named matches (`read-search`, `git-read`, `test`) are kit-defined predicates; a profile can also write a literal pattern (`command npm view *`) that matches the first words and a glob over the rest. The predicates:

| Match name | Matches |
|---|---|
| `read-search` | a read command (`cat`, `head`, `tail`, `wc`, `ls`, `pwd`, `grep`, `rg`, `sort`, `cut`, `tr`, `echo`, `basename`, `dirname`, `which`, `stat`, `file`, `diff`, `true`) or a joined pipeline of them, where every path argument is inside the allowed directories and no output goes to a file |
| `git-read` | `git status`, `git diff`, `git log`, `git show`, `git rev-parse`, `git merge-base`, `git ls-files`, `git ls-remote`, `git diff-tree`, `git blame`, `git describe`, `git cat-file`, `git grep`, `git rev-list`, `git for-each-ref`, `git name-rev`, `git shortlog`, `git remote -v`, `git config --get`, `git symbolic-ref <ref>` |
| `git` | git commands that change the worktree: `add`, `commit`, `fetch`, `merge`, `rebase`, … |
| `git-push agent-branch` | `git push` to `origin <branchPrefix><n>` |
| `git-push main` | `git push` to `origin main` (or any non-agent branch) |
| `gh-read` | `gh pr view`, `gh issue list`, `gh run view`, `gh api GET`, … |
| `gh-write` | `gh pr create`, `gh pr comment`, `gh issue edit`, `gh api -X POST`, … |
| `gh pr merge` | `gh pr merge` |
| `test` | the repository's `commands.test` and `commands.setup`, and `npm test`, `npm run test|typecheck|lint|check|build` |
| `install` | `npm install -g`, `brew install`, `pip install`, … |
| `write` | `Edit`, `Write`, `MultiEdit`, `NotebookEdit` tools, or a shell command that redirects output to a file inside the worktree |
| `write outside-worktree` | an edit or file-writing command whose target is outside the run's worktree |
| `command <words> *` | the first N words match exactly, the rest is a glob (paths inside the allowed directories) |

The parser replaces `CLASSIFIERS`, `COMPOSED`, `HIDDEN`, `PART_SPLIT`, `READ_CAPS`, `NULL_REDIRECT`, `GH_WEB`, `GH_TEMPLATE`, `GH_ENV`, `SORT_WRITE`, `READ_UNSAFE`, `pathWords` and the brace-expansion check in `broker.mjs`. The `classify` function becomes: parse → evaluate rules → evaluate capability → answer. The `apmFlowCommand` and `ghApiCap` helpers stay (they read the parsed words).

### What folds in

- #205 (`rg "a\|b" dir`: a `|` inside quotes was taken as a pipe) — the parser handles quoting.
- #180 (read-only git), #184 (joined reads, `gh -q`, `sort`, `cut`, `echo`, `which`), #190, #192 (skill directories, `~`, `npm test`) — the named predicates cover them in config, not code.

## 7.3 Point 3: compile the same policy for every provider

### What exists

`compile(config, role, provider, vars)` in `policy.mjs` already turns a policy into provider settings for Claude, CodeBuddy, Codex and agy. The manifest supplies the `apm-flow` commands. The compiler works; the gap is:

- The compiler translates **capabilities** into provider rules, but not the new **declarative rules** (§7.1). A deny rule in config is not compiled into the provider's deny list.
- `doctor` checks that every role's policy compiles (`policyProblems`), but it does not check that the compiled rules cover what the broker would decide. A provider's `auto` mode can still ask for a command the broker would allow, because the provider's own sandbox does not see the rules.
- agy's `plan` mode cannot post a report (point: "docs promise limits nothing enforces"). Today this is discovered at runtime.

### The design

1. **Rules are compiled too.** The compiler turns `allow` rules into the provider's allow list and `deny` rules into its deny list, the same way it turns capabilities into tool rules today. A rule whose path placeholders are empty (no worktree yet) is left out of the allow list; a deny rule is never left out. The compiled settings are what the provider enforces before the broker sees a request.
2. **The broker is the authority.** The compiled settings are a **fast path**: they let the provider's own sandbox approve or deny without a round trip. The broker is still called for every request the provider leaves pending, and the broker's decision is final. So a provider's `auto` mode asking anyway is answered by the broker from the same rules, not by the maintainer.
3. **`doctor` warns when a role has commands that ask.** `policyProblems` gains a sibling, `ruleGaps(config, role, provider)`, that lists commands the skills and prompts name for the role that would be `ask` or `pending` under the current policy and rules. `doctor` prints them as warnings (not errors): the maintainer sees "implementer on codebuddy: `npm view *` would ask" before a run stalls.
4. **Provider confinement gaps are reported.** When a provider cannot confine a capability the role needs (agy `plan` cannot `gh-write`; CodeBuddy non-interactive refuses heredocs), `doctor` reports it and the policy handles it by routing through the outbox or the engine. This replaces the runtime discovery. The existing `COMPILED_PROVIDERS` list and the `modeFor` function stay; a new `providerGaps(provider, caps)` lists what that provider's mode cannot do.

### Example: implementer on CodeBuddy

```
$ apm-flow doctor
…
ok   policies                every role compiles for every provider
warn rules.gaps              implementer on codebuddy: 1 command would ask
     - npm view * (checking a package version; add a rule or a grant to cover it)
ok   provider.confine        every role's capabilities are confinable on its provider
```

## 7.4 Point 4: enforcement that does not depend on the prompt

### What exists

Deny rules already win: the compiler emits deny rules for capabilities a role lacks (`TOOL_DENY`), and the broker denies `FORBIDDEN_UNLESS_GRANTED`. But:

- The provider's mode (`auto`, `acceptEdits`, `plan`) is what actually confines the agent at the tool level. `auto` on Claude Code can widen what the model tries, because the model's prompt says "you may run tests" and the provider asks the broker, who says yes — but only if the compiled rules cover it.
- A maintainer who switches an agent to `full-access` by hand (as happened on 2026-12-07) lifts every limit of the `implementer` role. Nothing records it, and nothing stops it from covering `merge` or `push to main`.

### The design

1. **Deny rules are compiled into every provider's deny list and also enforced by the broker.** A deny rule in config appears in the provider's `permissions.deny` (Claude, CodeBuddy, agy) or in the Codex sandbox's read-only mode, and the broker denies it again if the provider asks anyway. Two layers, same rule.
2. **`full-access` is a recorded runtime entry, not a silent mode switch.** When the maintainer sets `full-access` on an agent (through the board or `apm-flow`), the engine records a `full-access` runtime entry with `by`, `at`, `reason` and an `until` (default 1 hour). The board shows it, `events.jsonl` records it, and `doctor` warns while any is active. The entry lifts the provider's mode but **does not lift deny rules**: `git push origin main`, `gh pr merge` for a non-lander, and `Edit` outside the worktree are still denied, because deny rules win over the mode. This is the opposite of today's `full-access`, which lifts everything.
3. **The broker never trusts the prompt.** The broker reads the request (the tool call), not the agent's prompt or the provider's mode. A request the broker denies is denied with the rule name, whether or not the provider's mode would allow it.

## 7.5 Point 5: tooling to see and test it

### `apm-flow permissions explain`

```
$ apm-flow permissions explain implementer 'rg "foo|bar" src/'
decision: allow
rule:     rules.implementer/read-search
parsed:   command rg [foo|bar] src/
          paths: src/ (inside worktree)
capability: read (in policy: implement)
```

```
$ apm-flow permissions explain verifier 'gh pr merge 137'
decision: deny
rule:     rules.verifier/write-deny (gh pr merge is a merge)
parsed:   command gh pr merge [137]
capability: merge (not in policy: review)
```

```
$ apm-flow permissions explain implementer 'npm view puppeteer version'
decision: ask
rule:     rules.implementer/install (no rule covers npm view)
parsed:   command npm view puppeteer version
capability: none (unclassified)
hint:     add a rule { match: "command npm view *", decision: allow } or answer "always allow" once
```

The command takes a role and a command line, parses it, evaluates the rules and the capability, and prints the decision, the rule that decided it, the parsed tree, and a hint when the decision is `ask`. `--json` prints the same as a structured object. This is the "ask which commands will the implementer be asked about?" tool.

### `apm-flow permissions replay`

```
$ apm-flow permissions replay --since 2026-12-01
Replaying 47 recorded permission requests from events.jsonl against the current policy.

Would still ask (3):
  #1  implementer  npm view puppeteer version           (asked 2026-12-06, waited 4m12s)
  #2  implementer  rg "backlogBudget\|startWorkPercent" test/ workflow/   (asked 2026-12-06, waited 0s — grant since added)
  #3  lander       git merge-base --is-ancestor origin/main HEAD; echo "exit=$?"  (asked 2026-12-06, waited 2m03s)

Would still deny (0).
Now allowed by a grant (10): grant-89c71f, grant-e57b5f, …
Now allowed by a rule (34): read-search, git-read, gh-read, …
```

Replay reads `events.jsonl` for `kind: permission` events after `--since`, runs each request through the current policy, rules and grants, and lists what would still ask, what would still deny, what a grant now covers, and what a rule now covers. This is the success measure (§7.8): after the defaults ship, replay shows zero "would still ask" for the delivery loop.

### `apm-flow permissions test`

A test in `test/permissions-rules.test.mjs` that reads every command the skills and prompts name (from a fixture `test/fixtures/named-commands.yml`) and checks each has a decision for every role. The fixture is generated by scanning the skills and specs for shell command examples; the test fails when a named command is `ask` or `pending` for a role that should run it without asking. This replaces the manual "find the next missing regex" loop.

### `apm-flow doctor`

`doctor` already runs `policyProblems`. It gains two checks:

- `rules.gaps`: commands the skills name for a role that would `ask` under the current policy and rules (warnings).
- `provider.confine`: capabilities a provider's mode cannot confine (warnings, with the workaround).

## 7.6 Point 6: asking is the exception and is measured

### What exists

Every permission decision is already appended to `events.jsonl` (`kind: permission`, with `run`, `request`, `decision`, `rule`, `subject`). The run record carries `permissions` (request id → decision) and `asks` (the pending ones with their subject and pattern). The board shows pending requests in "Waits on you".

### What is missing

- **No wait duration.** The event records when the request was decided, not how long the run waited for the maintainer.
- **No count per profile.** There is no "this profile asked 13 times for 3 merged PRs".
- **No age on the board.** A pending request shows its subject but not how long it has been waiting.
- **No expiry.** A pending request waits forever; nothing fails the run or notifies.
- **No notification.** The profile has a `notify` command; the engine does not use it for permission waits.

### The design

1. **Wait duration.** When a request moves from `pending` to `approve` or `deny` (by the maintainer or by a later broker tick), the event records `waitMs` (the time from the first `pending` decision to the answer). The run's `asks[id].at` already records when it was first asked; the answer event subtracts it.
2. **Per-profile count.** `events.jsonl` already records `config.profile` on run events. `apm-flow stats` (and the board's Control page) shows `permission.asks / merged PRs` per profile, from the events log. This is the success measure (§7.8).
3. **Age on the board.** The board's "Waits on you" shows each pending request with its age (`2m`, `15m`, `1h`) and the run it blocks. The age comes from `asks[id].at` in the run record.
4. **Expiry.** A new config key `permissions.askTimeout` (default `30m`; a profile can set it). When a pending request has waited past the timeout, the engine:
   - notifies the maintainer with the profile's `notify` command (if set), with the run, the request and the age;
   - after a second timeout (`permissions.askTimeoutFatal`, default `60m`), fails the run (`failed` → retry or decision request).
   The maintainer can configure `askTimeout: null` to wait forever (today's behavior).
5. **Notification.** The engine calls the profile's `notify` command when a run has waited past `permissions.askTimeout`. The command is already configured (osascript in the example); the engine passes it the title and message. This is the "notify the maintainer when a run has waited for more than a few minutes" from the live-acceptance comment.
6. **Concurrency is a cost of asking.** The success measure (§7.8) is reported per profile, and the board's Control page shows the running count of pending requests alongside the running count of implementers. The maintainer sees that three implementers with 13 asks each is 39 interrupts, and can lower `dispatch.maxImplementers` or widen a rule.

## 7.7 Point 7: grants

### What exists

A grant is `{ id, role, pattern, by, at, reason?, provider? }` in `permissions.yml`. `pattern` is a glob over the whole command line. `grantCovers` matches it. "Always allow" writes one; `permissions ls` lists them; `permissions revoke` removes one.

### The problem

A grant is a single exact line (`grep -rn "foo\|bar" server/`). The next search with another word is a new command and asks again. There is no scope (role + repository), no expiry, and `config --sources` does not show them.

### The design

1. **A grant is a rule.** A grant becomes an entry in the rules layer with `decision: allow`, `source: grant`, `by`, `at` and optional `reason`, `until` and `scope`. The existing `permissions.yml` is the grant store; the rules engine reads it as an additional rules source. A grant rule has the same shape as a config rule:

   ```yaml
   # permissions.yml — grants ("always allow" answers)
   grants:
     - id: grant-89c71f
       role: implementer
       match: "command grep *"
       decision: allow
       by: Frees0u1
       at: 2026-12-06T17:02:46Z
       reason: always allowed from run 633461ef9fc2
       # new optional fields:
       scope: { repo: "Frees0u1/apm" }   # this grant is for this repo only
       until: 2026-12-20T00:00:00Z       # optional expiry
   ```

2. **The proposed pattern is wider.** Today `patternFor` proposes the exact command for most commands (because a glob's `*` would span `&&`). With the parser, the proposed grant is a rule over the parsed tree: `command grep *` (any `grep` invocation whose paths are inside the allowed directories). The maintainer's "always allow" covers every future search, not just the exact line. The proposed pattern is still conservative: a joined or hidden command records its exact tree, and a command with a path outside the worktree records the exact path.

3. **Scope and expiry.** A grant can be scoped to a repository (default: the current one) and given an expiry (`until`). `permissions ls` shows them; expired grants are pruned by the engine (like runtime entries). A grant without a scope applies to every repository the profile runs (today's behavior); a scoped grant only to its repo.

4. **`config --sources` shows grants.** `apm-flow config --sources` prints each effective permission value with its source. Grants appear as `grant:<id>` source lines, alongside `kit`, `repo` and `profile:<name>`. This makes grants reviewable in the same view as the rest of the config.

5. **Grants are reviewable on the board.** The board's Control page (§7.6 of [04](04-config-and-runtime-state.md)) lists grants with their role, pattern, by, age and scope, and can revoke one. This is the "grants become reviewable config" from the issue.

## 7.8 What approval authorizes (point 8) and the success measure

### What approval authorizes

The maintainer's approval of a PR (an Approve review or `/approve`) authorizes the engine to:

- start a lander for that PR;
- the lander may: rebase onto the default branch, resolve rebase conflicts without changing behavior, push the rebased branch with `--force-with-lease`, run `commands.test`, pass `apm-flow ci`, merge with `gh pr merge --squash --match-head-commit`, delete the branch, close the issue, remove labels, archive agents, release the merge lock.

It does **not** authorize:

- deploying (separate flow, outside v2);
- pushing to `main` directly (only the squashed merge);
- force-pushing a branch that is not the PR's own;
- changing the repository's config, labels or CI;
- approving other PRs;
- starting work on other issues.

The engine enforces this by the lander's policy (`land`: read, test, write, git, push, gh-read, gh-write, merge, state) and the deny rules (`git-push main` → deny, `gh pr merge` for a non-lander → deny). The lander's `git push` is allowed only to `agent/issue-*` or the PR's own branch; the merge is `gh pr merge --squash`, never `git push origin main`.

This list goes in `workflow/spec/landing.md` as a section "What approval authorizes", referenced from the states spec ([states.md §3.1](../../workflow/spec/states.md)).

### The success measure

> **For the delivery loop, the number of maintainer permission requests per merged PR, measured from the replay, is zero for the shipped defaults, and the count of "would still ask" is zero for every command the skills and prompts name.**

Measured by `apm-flow permissions replay --since <date>` against the current policy: the "would still ask" count should be zero for commands the defaults cover. The per-profile count (`permission.asks / merged PRs`) is shown on the board's Control page and in `apm-flow stats`.

The maintainer's live-acceptance pain points (comment 2026-12-07) are addressed:

| Pain point | Fix |
|---|---|
| "I have to watch the board and keep approving" | shipped defaults cover the loop; `permissions replay` proves it; `askTimeout` notifies |
| "auto mode did not help" | the broker decides from the same rules, not the provider's mode |
| "Always allow does not accumulate" | grants are rules over the parsed tree (`command grep *`), not exact lines |
| "The two kinds of line that keep asking are not the risky ones" | the parser handles quoted `|` and multi-line `gh` comments |
| "The only way out was full-access" | `full-access` is a recorded runtime entry that lifts the mode but not deny rules |

## 7.9 Config shape

### New config keys (in `.github/apm.example.yml`, committed)

```yaml
permissions:
  # existing
  policies:
    implement: [read, test, write, git, push, gh-read, gh-write]
    review: [read, gh-read, test]
    land: [read, test, write, git, push, gh-read, gh-write, merge, state]
    overseer: [read, gh-read, gh-write, state]
    read: [read, gh-read]

  # new: declarative rules per role
  rules:
    implementer:
      - { match: "read-search", decision: allow }
      - { match: "test", decision: allow }
      - { match: "git-read", decision: allow }
      - { match: "gh-read", decision: allow }
      - { match: "git agent-branch", decision: allow }
      - { match: "git-push agent-branch", decision: allow }
      - { match: "install", decision: ask }
      - { match: "write outside-worktree", decision: deny }
      - { match: "git-push main", decision: deny }
      - { match: "gh pr merge", decision: deny }
    verifier:
      - { match: "read-search", decision: allow }
      - { match: "git-read", decision: allow }
      - { match: "gh-read", decision: allow }
      - { match: "test", decision: allow }
      - { match: "write", decision: deny }
      - { match: "git", decision: deny }
      - { match: "push", decision: deny }
      - { match: "merge", decision: deny }
    lander:
      - { match: "read-search", decision: allow }
      - { match: "git-read", decision: allow }
      - { match: "gh-read", decision: allow }
      - { match: "test", decision: allow }
      - { match: "git agent-branch", decision: allow }
      - { match: "git-push agent-branch", decision: allow }
      - { match: "gh pr merge", decision: allow }
      - { match: "git-push main", decision: deny }
    reviewer:
      - { match: "read-search", decision: allow }
      - { match: "git-read", decision: allow }
      - { match: "gh-read", decision: allow }
      - { match: "test", decision: allow }
      - { match: "write", decision: deny }
    planner:
      - { match: "read-search", decision: allow }
      - { match: "git-read", decision: allow }
      - { match: "gh-read", decision: allow }
    setup:
      - { match: "read-search", decision: allow }
      - { match: "git-read", decision: allow }
      - { match: "gh-read", decision: allow }
      - { match: "test", decision: allow }
      - { match: "git agent-branch", decision: allow }
      - { match: "git-push agent-branch", decision: allow }
      - { match: "install", decision: allow }
      - { match: "write outside-worktree", decision: deny }
    overseer:
      - { match: "read-search", decision: allow }
      - { match: "git-read", decision: allow }
      - { match: "gh-read", decision: allow }
      - { match: "gh-write", decision: allow }
      - { match: "state", decision: allow }
      - { match: "write", decision: deny }

  # new: asking timeout and notification
  askTimeout: 30m        # notify the maintainer after this long
  askTimeoutFatal: 60m   # fail the run after this long (null to wait forever)
```

### Grant store (`permissions.yml`, personal, unchanged location)

```yaml
grants:
  - id: grant-89c71f
    role: implementer
    match: "command grep *"
    decision: allow
    by: Frees0u1
    at: 2026-12-06T17:02:46Z
    reason: always allowed from run 633461ef9fc2
    scope: { repo: "Frees0u1/apm" }
    until: null
```

### Full example: implementer, verifier, lander

**Implementer** — may read, test, write in the worktree, git and push the agent branch, gh-read and gh-write; may not merge, push to main, or write outside the worktree. The rules cover every command the delivery loop needs (the broker never asks for a read search, a test, a git read, a gh read, a git push to the agent branch). `npm view` (checking a package version) asks, because it is network and not in the loop; the maintainer can add a rule or a grant.

**Verifier** — may read, gh-read, test; may not write, git, push or merge. Deny rules enforce this regardless of the provider's mode. A verifier on agy (`plan` mode) cannot `gh-write`; the engine routes its report through the outbox (the publisher posts it), so the verifier never needs `gh-write`.

**Lander** — may read, test, write, git, push, gh-read, gh-write, merge, state. The rules allow `gh pr merge` and `git push` to the agent branch; deny `git push` to main. The lander's approval (point 8) covers exactly the merge and cleanup steps; deploying is separate.

## 7.10 Follow-up implementation issues

Each slice is small enough to build alone. #205 and the open broker patches fold into slice 1.

| # | Slice | Priority | Size | Depends on |
|---|---|---|---|---|
| 1 | **Command parser** (`workflow/lib/parse-cmd.mjs`): tokenize, quote, join, pipe, redirect, substitute. Replace `CLASSIFIERS` and friends in `broker.mjs`. Folds #205, #180, #184, #190, #192. | Priority:P1 | Size:M | — |
| 2 | **Rules layer in config** (`permissions.rules`): the schema, the rule evaluator, the kit defaults. `broker.mjs` evaluates rules before capability. | Priority:P1 | Size:M | #1 |
| 3 | **`permissions explain`** command: parse a command, evaluate rules and capability, print the decision. | Priority:P2 | Size:S | #1, #2 |
| 4 | **Grants as rules**: widen the proposed pattern to a parsed-tree rule; add `scope`, `until`; show in `config --sources`. | Priority:P2 | Size:S | #2 |
| 5 | **`permissions replay`**: read `events.jsonl`, replay each request, list what would still ask. | Priority:P2 | Size:S | #1, #2 |
| 6 | **`doctor` warnings**: `rules.gaps` (commands that ask), `provider.confine` (capabilities a provider cannot confine). | Priority:P2 | Size:S | #2 |
| 7 | **Measured asking**: `waitMs` in events, age on the board, `askTimeout` and notification, per-profile count in `stats`. | Priority:P2 | Size:M | — |
| 8 | **`full-access` as a runtime entry**: record, board display, deny rules still enforced. | Priority:P2 | Size:S | #2 |
| 9 | **Rules compiled into provider settings**: `allow` and `deny` rules in the compiled allow/deny lists. | Priority:P3 | Size:M | #2 |
| 10 | **What approval authorizes**: written into `workflow/spec/landing.md`, referenced from `states.md`. | Priority:P3 | Size:S | — |
| 11 | **`permissions test`**: fixture of named commands, test that each has a decision for every role. | Priority:P3 | Size:S | #1, #2 |

## 7.11 What is not in scope

- Replacing the providers' own sandboxes. The compiled settings are a fast path; the broker is the authority.
- Secrets handling beyond what the broker already refuses (`gh` templates that read the environment, `--web`).
- A new config file format. The rules layer goes in the existing `permissions` key in `.github/apm.example.yml` and local profiles.
- Changing the policy model. Capabilities and policies stay; rules layer on top.
