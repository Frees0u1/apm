# Workflow kit plan

Status: proposal. Nothing here is implemented yet, and no labels or issues have been created.

## Goal

APM today is a board: issues as columns by state label, plus a PR review board. The agent workflow behind that board has been run privately in one project (the "origin project"). It has five parts: a label taxonomy, an issue state machine, a comment-marker protocol, three agent skills (overseer, work-issue, polish-pr), and the scripts that drive them. This plan moves that workflow into APM as a **workflow kit** that any GitHub repository can adopt. The board and the kit share one spec.

Out of scope: the origin project's own operations (daily health checks, its site registry, its deploy). Nothing in the origin project changes as part of this work. Its follow-up is listed in section 5.

## 1. Inventory

Classes: **(a)** generic, move as is (translate to English only). **(b)** generic after parameterizing, with the hardcoded parts listed. **(c)** project-specific, stays in the origin project.

### 1.1 Overseer skill (local, `~/.agents/skills/agent-overseer/`)

| File | Class | What it does / what is hardcoded |
|---|---|---|
| `SKILL.md` | b | The loop: discover → dispatch → follow up → verdict → report. Role table (implementer, verifier, lander), brief templates, parallelism cap, label and status upkeep, quota pause, token-saving rules. Hardcoded: repo path and `owner/name`, maintainer login (signal author, `--reviewer`, `--assignee`), bot app name, branch `codex/issue-<n>`, worktree `.worktrees/issue-<n>`, model per size (`S` → sonnet, else opus), cap of 5, deploy command, and Chinese copy with dated incident notes. Also mixes in project-only rules: a media-server feature rule, the UI design-skill routing, the screenshot branch `pr-assets`, the test login, and docker deploy. Those go to the adopter's own brief notes. Uses Claude Code primitives (Agent tool, SendMessage, ListAgents, `run_in_background`), so it is **Claude Code only**. |
| `ab-review.md` | c | A/B experiment log (self-review by the implementer vs. independent reviewers). It is data, not a rule. Not migrated. polish-pr keeps a single fixed mode (section 3.7). |
| `scripts/overseer-status.mjs` | b | Zero-token snapshot: PRs with a user signal, PRs awaiting review, stuck Blocked issues, unanswered user comments, the ready queue. Hardcoded: repo path, owner login, PR filter `^codex/`. **Coupling:** it imports `userSignal` from the origin repo's `scripts/codex-dispatch.mjs` by absolute path. **Inconsistency:** it treats any author other than the owner as a bot, while the dispatcher treats only `user.type == "Bot"` as a bot. On a public repo the dispatcher's rule lets any stranger's comment trigger work. |
| `scripts/watch-signals.sh` | b | Polls every 120 s and exits to wake the overseer on: a new user signal, a new PendingPick, a non-empty pool after 15 min, audit findings, or the quota guard. Hardcoded: `cd` into the repo, state dir paths. Needs `jq`, `node`, `gh`. |
| `scripts/pool.sh` | b | Lists PendingPick issues not in `handled.txt`/`deferred.txt`, plus agent-opened Backlog follow-ups. Hardcoded: repo `cd`, `[claude]`/`[codex]` title prefixes. |
| `scripts/audit-issues.mjs` | b | Ticks tracking-issue checklists from child issue state, reports trackers ready to close, runs the label check, syncs native Status. Hardcoded: repo path and `owner/name`, and the label-checker path in the origin repo. |
| `scripts/issue-status.sh` | b | Syncs GitHub's native issue Status from the state label plus linked PRs. Hardcoded: repo, owner, **Status option node IDs** (`IS_kg…`), branch `codex/issue-N`. Optional feature: native Status is not on every repo. |
| `scripts/pr-label.sh` | b | Sets exactly one state label on a PR. Hardcoded: repo `cd` and `owner/name`, and the list of PR states. |
| `scripts/quota-check.sh`, `quota-probe.sh` | b, optional | Pauses at 90% of the 5-hour or 7-day window, probing with a cheap `claude -p` and reading the `rate_limit_event`. Claude-subscription specific. Hardcoded: the time zone, state paths. Needs `jq`, `bc`, `timeout`. |
| `agents.md`, `handled.txt`, `deferred.txt`, `quota.json`, `PAUSED`, `PAUSED_DISPATCH`, `USER_OVERRIDE_UNTIL`, `.audit-last` | state, not migrated | Runtime state. A generic version keeps the same files per repo under `${XDG_STATE_HOME:-~/.local/state}/apm/<owner>/<repo>/`, outside any working tree so they never dirty a checkout. `agents.md` maps PR to implementer and verifier agent ids. `handled.txt` holds dispatched numbers. `deferred.txt` holds numbers with a reason. The quota and pause files are flags. |

### 1.2 Origin project repository

| File | Class | Notes |
|---|---|---|
| `.github/labels.yml` | b | The only label list, with a `group` field per label. Generic: the mode (`Explore`, `Design`), `Priority:P0–P3`, `Size:S/M/L`, and the seven state labels. Project-only: the `Area:*` values (domain words, not English) and `Source:Ops`. |
| `docs/labels.md` | b | Rules: naming, dimensions and exclusivity, exactly one state on every open issue and none on closed ones, required native issue type, the state diagram, the transition table, the Blocked comment format. About half the file is the one-time migration record (old → new table, decisions, rollout). That half stays in the origin project. |
| `scripts/labels-migrate.mjs` | b (check, sync) / c (migration) | The `check()` rules are generic. `--apply`/`--revert` use a hardcoded rename map and a per-issue decisions file from that migration. Generic replacement: `labels sync` with an `aliases` field per label (renames keep issue associations). Depends on the `yaml` npm package. |
| `scripts/labels-review.mjs` | c | One-time snapshot report for the migration. |
| `scripts/codex-dispatch.mjs` | b (pure functions) / c (runner) | Headless Codex dispatcher started by launchd. The pure functions are the protocol and are generic: `userSignal`, `resumeSignal`, `blockedReply`, `pickIssue` (priority, then number, skipping open dependencies), `stateAfter`, `branchFor`/`issueFromBranch`. The runner is Codex-specific: binary path, model names, service tier, quota from Codex session files, `osascript` notifications, `data/` paths. **Currently disabled** (the overseer dispatches Claude subagents instead). The dependency syntax is a Chinese phrase plus `#n`. |
| `scripts/codex-monitor.mjs` | c | Tails the dispatcher log and sends macOS notifications. |
| `scripts/overseer-status.mjs` (repo copy) | c | An older copy superseded by the skill's own script. Stays until the origin project adopts the kit. |
| `scripts/overseer-report.mjs` | c | Pushes status into one chat thread through a personal CLI and a thread id. A generic kit would offer a `notify` command hook at most, and nothing in the first release. |
| launchd plists for the dispatcher, monitor and report (`scripts/com.<project>.*.plist`) | c | launchd, absolute user paths, explicit PATH. |
| `.claude/skills/work-issue/SKILL.md` | b | Phases implement / revise / land, the Blocked protocol, plan comment, four review rounds, PR and JSON hand-back. Hardcoded: maintainer login, bot name, branch and worktree names, `npm test`, frontend asset-version bump, deploy (docker compose in the primary checkout), verification commands, the project's AGENTS.md rules, Chinese copy. It contains a Codex-specific self-review variant (`codex exec review`). |
| `.claude/skills/polish-pr/SKILL.md` | b | Four review rounds: ponytail-review → two parallel independent code-review subagents → ponytail-review, then merge and clean up. Hardcoded: the backend/frontend split by directory, the asset-version bump, the deploy step, the `gh pr edit` workaround. Depends on the public `ponytail` skill and Claude Code's `code-review`. |
| `.codex/skills/{work-issue,polish-pr}` | a (pattern) | Thin pointer files that bind `[<agent>]` to `[codex]` and point to the shared body. This pattern carries over as is. |
| `.codex/skills/ponytail-review` | c | A vendored copy of a third-party skill. The kit references the upstream skill instead. |
| `.codex/skills/{daily-ops,new-indexer}`, `.claude/skills/{daily-ops,new-indexer}` | c | Operations and site onboarding for that project. |
| `docs/research/agent-github-identity.md` | b (as docs) | Research on GitHub App vs. machine user vs. deploy key vs. token switching, and why authors cannot approve their own PRs. The findings are generic; the measurements are project-specific. Condense into the kit's identity guide. |
| `scripts/bot-bin/{gh,git}`, `scripts/bot-token.mjs`, `src/shared/github-app.js` | b, optional | Mint a GitHub App installation token and put it into `GH_TOKEN` for `gh` and for `git push`/`fetch`. Hardcoded: `/opt/homebrew/bin/gh`, `/usr/bin/git`, config dir name, `owner/name`. **Coupling:** activated by putting `scripts/bot-bin` first on `PATH` in the project's local agent settings, with an absolute path. |
| `AGENTS.md` | b / c | Generic: the label section, the `[<agent>]` prefix rule, the "agents write as the App" rule, "a bot comment is never a user signal", "use a worktree for side branches", and "only the user makes the other writes". Everything else is project-specific. |
| `docs/workflow/todo.md` | c | An old backlog. Its workflow section describes the retired `/approve` comment flow for that repo. |
| `.github/ISSUE_TEMPLATE/` | a (pattern) | Issue forms that preset the native type and the `Backlog` label. |

### 1.3 Review agent and rules

| Source | Class | Notes |
|---|---|---|
| `~/.claude/agents/<project>-verifier.md` | b | Read-only verdict agent: reads every maintainer comment first, lists them verbatim, marks each respected or not, lists all blocking issues and nits at once, runs the test suite, and returns one JSON line. Hardcoded: repo path and name, maintainer and bot logins, the overseer skill path, docker/curl rules, the design doc. |
| Workflow rules (from the maintainer's notes) | requirements | **Orchestrate only:** the overseer never reads diffs, edits code or judges findings, and sends a verifier for any judgment. **Keep parallelism filled:** count running agents and refill up to the cap before every report, and do not hold work back because of possible conflicts. **Reuse original agents:** one implementer and one separate verifier per PR, and call the same ones back for rework, landing and re-verification. **Fix small findings too:** "small scale" is never a reason to skip a valid finding. **Self-PR approve comment:** on a PR the maintainer authored, a maintainer comment that is exactly `/approve`, newer than the head commit, counts as approval. **Agent prefix:** everything written to GitHub starts with `[<agent>]`, and shared templates use the placeholder and never a literal. **Automation boundary:** opening issues is automatic, merging needs an approval signal, and confirmations are asynchronous through comments, never "wait in the terminal". **Revisit root constraints** before choosing a brute-force option. |

### 1.4 Hidden couplings to remove

1. Scripts `cd` into one absolute repo path and hardcode `owner/name` → resolve the repo from the current checkout (`gh repo view`) or from `--repo`.
2. A maintainer login is hardcoded as the only signal author → `maintainers` in config.
3. The overseer imports a function from the origin repo by absolute path → one shared `signals` module inside the kit.
4. Branch name `codex/issue-<n>` is how PRs map back to issues (status, native Status, pool) → `branchPrefix` in config. The origin project keeps `codex/issue-`.
5. Comment markers `<!-- work-issue:<state> -->`, `<!-- blocked -->`, `<!-- daily-ops:… -->`, plus `[claude]`/`[codex]` prefixes for older comments → one marker rule in the spec (section 3.3).
6. `PATH` with `bot-bin` first, set in local agent settings → an optional identity mode, documented, never on by default.
7. Native Status option ids hardcoded → looked up by name at runtime, and only when enabled.
8. Model names per size, the cap of 5, the time zone, and tool paths (`/opt/homebrew/bin/gh`, `/usr/local/bin/docker`, `~/.local/bin/codex`) → config or `PATH`.
9. The dependency syntax in issue bodies is a Chinese phrase → `Depends on #n` by default, with a configurable pattern (the origin project sets its own).
10. `gh issue view --comments` and `gh pr edit` fail with a Projects GraphQL error on some `gh` versions → the kit uses `gh api` REST everywhere, as the scripts already do.

## 2. Target layout

The Paseo board stays at the repository root, unchanged. The kit lives in `workflow/`, which is also the root of a Claude Code plugin, so skills, the agent and the scripts version together.

```
.claude-plugin/marketplace.json     # one entry, "apm-workflow", source ./workflow
workflow/
  .claude-plugin/plugin.json
  README.md                         # adopt in five steps
  spec/
    states.md                       # state machine, transitions, signals, markers, roles (normative)
    labels.md                       # taxonomy, naming, exclusivity, issue types
    config.md                       # .github/apm.json reference
  labels.json                       # default label set copied by `init`
  bin/apm-flow.mjs                  # one CLI, subcommands below
  lib/                              # pure, tested: config, labels (check/plan), signals, queue
  test/*.test.mjs
  skills/
    overseer/SKILL.md               # Claude Code only
    work-issue/SKILL.md
    polish-pr/SKILL.md
  agents/verifier.md
  templates/                        # copied into an adopting repo by `init`
    ISSUE_TEMPLATE/{bug,feature,task}.yml, config.yml
    pull_request_template.md
    codex/{work-issue,polish-pr}/SKILL.md   # pointer files binding [codex]
  identity/                         # optional GitHub App mode: gh/git wrappers + token minting
```

**An adopting repository gets two files:** `.github/apm.json` (config and its label list, the single source of truth for that repo) and the issue templates. Any project-specific rules stay in its own `AGENTS.md`, which the skills already read.

```jsonc
// .github/apm.json (sketch; spec/config.md is normative)
{
  "maintainers": ["octocat"],           // only these authors produce signals
  "identity": "human",                  // or "app": agents write as a GitHub App
  "agentPrefix": true,                  // titles, bodies and comments start with [<agent>]
  "branchPrefix": "agent/issue-",       // PR ↔ issue mapping
  "dependsPattern": "Depends on #(\\d+)",
  "test": "npm test",
  "land": { "deploy": "" },             // optional command run after merge
  "overseer": { "maxImplementers": 5, "models": { "S": "sonnet", "default": "opus" }, "quotaGuard": false, "nativeStatus": false },
  "labels": [ { "name": "PendingPick", "group": "state", "color": "0E8A16", "description": "…" } ]
}
```

**CLI** (`node <plugin>/bin/apm-flow.mjs <cmd>`, Node ≥ 22, needs only `gh`): `init` (writes `.github/apm.json` from `labels.json` and copies templates), `labels sync|check`, `status [--json]`, `pool`, `audit`, `pr-label <pr> <state|none>`, `watch "<n:signal …>"`, `quota` (optional). The short shell scripts become Node subcommands. That removes the `jq`/`bc`/`cd` couplings and makes them testable, and it is the same code ported, not new behavior.

**Install, one primary path: the Claude Code plugin marketplace from this repository.** Run `/plugin marketplace add <owner>/paseo-apm`, then `/plugin install apm-workflow`, then `apm-flow init` in the target repo. Reasons:

- The overseer is Claude Code only, so Claude Code is the host that matters. Plugins ship skills and agents together and version and update them (`/plugin update`), which no copy or symlink script does.
- A plugin is installed as a plain git checkout with no `npm install`, so the CLI must have **no runtime dependencies**. This is why the config is JSON and not YAML (decision 1).
- Codex: `init --codex` writes pointer skills into `.codex/skills/`, the pattern already proven. Codex runs work-issue and polish-pr only.
- Not chosen: an npm package (a second release channel, and it still needs the skills installed separately), a git submodule (vendors a whole repo into each adopter), and copying skills (they drift).
- The Paseo plugin keeps its own install (`paseo plugin install`). Later it can read `.github/apm.json` to fill in state labels and the Blocked marker automatically (PR 9).

## 3. Generalization decisions

### 3.1 Labels

| Dimension | Universal? | Default |
|---|---|---|
| State (exactly one on every open issue, none on closed) | yes | `Backlog`, `Triage`, `PendingPick`, `Working`, `PendingDesign`, `PendingReview`, `Blocked` |
| `Priority:P0–P3` (at most one) | yes | P0 broken or losing data, P1 clear pain, P2 nice to have, P3 low |
| `Size:S/M/L` (at most one) | yes | S about 1 h, M 1–3 h, L should be split |
| Mode `Explore` / `Design` (at most one) | yes | Explore delivers a report. Design means a design draft first, on a draft PR. |
| `Area:*` (many) | no | None by default. Each repo lists its own in `apm.json`. |
| `Source:*` | no | None by default. Marks issues opened by an automation, which deduplicates on it. |
| Native issue type Bug / Feature / Task | yes where GitHub offers it | `labels check` enforces it only when the repo has issue types. |

Label names stay English PascalCase, with `Key:Value` for dimensions. `labels sync` creates and updates labels, renames through `aliases`, and deletes only with `--prune`. github-label-sync was considered. It only syncs label definitions and cannot check the per-issue invariants, which are the valuable part, and the sync itself is about 40 lines on `gh api`.

### 3.2 State machine

These names and transitions stay exactly as the origin project runs them today (they are already English), including the Blocked rules:

- Entering `Blocked` requires a comment whose first line is a marker, with two sections, **Reason** and **Needed** (an answerable question or options).
- A reply does not unblock. It only re-triggers dispatch. The picked-up agent rereads every maintainer input and decides. If the question is still open it goes back to `Blocked` with a fresh marker comment.
- Two ways to unblock both count: a reply alone (the dispatcher moves a manually set Blocked issue to `PendingPick`), or a reply plus the maintainer moving it themselves.
- `Triage` is generic: "found by an automation, a human decides". It exits to `PendingPick`, `Backlog`, or closed.
- After a merge, `PendingReview` covers verification in progress. `Blocked` is only for "waiting on a human".
- PRs carry at most one of `Working`, `PendingDesign`, `PendingReview`.

`spec/states.md` holds the diagram and the transition table (who sets what, with which command) in English. It becomes the one document the board, the CLI and the skills all cite.

### 3.3 Comment markers

The protocol is: the first line of an agent comment is an HTML comment marker. The latest marker splits old from new, and only maintainer comments after it are signals.

- `<!-- work-issue:<state> -->` with the states `plan`, `design-review`, `awaiting-approval`, `needs-user`, `done`, `rejected` (the agent's phase state, used to resume).
- `<!-- blocked -->` for a manually set Blocked.
- Generic rule: **any first line `<!-- <tool>:… -->` marks an agent comment**, so an adopter's own automations (an ops inspector, for example) are covered without kit changes.
- An agent comment is any of: an author of type Bot, a marker, or a `[<agent>]` prefix (for agents writing as the human). A signal is a comment by a **maintainer** that is not an agent comment. This closes the stranger-comment hole from 1.1.
- The APM board's README example (`<!-- agent:needs-user`) changes to `<!-- work-issue:needs-user` so the board and the kit agree (decision 4).

### 3.4 Signals and approval

| Signal | Meaning |
|---|---|
| A maintainer's **Approve** review on the PR | land |
| On a PR **authored by a maintainer** (GitHub forbids self-approval): a maintainer comment that is exactly `/approve`, newer than the head commit | land; a new commit requires a fresh `/approve` |
| Converting a draft design PR to Ready for review | design accepted, implement on the same PR |
| `/reject` | close the PR and delete the branch; the issue goes back to `Backlog` |
| Any other maintainer text, Request changes, inline comment | revise |

The board already implements both approval paths (commit-pinned Approve, `selfApprove` comment). The origin project's dispatcher stopped reading `/approve` comments only because its PRs are opened by a bot. The rule above covers both setups without a mode switch.

### 3.5 Identity

- `identity: "human"` (default, zero setup): agents use the maintainer's `gh` login. Agent comments are told apart by marker and prefix, and approval uses `/approve` on those PRs.
- `identity: "app"` (optional): a GitHub App per repo or account. `identity/` ships the `gh`/`git` wrappers and token minting (tool paths from `PATH`, config dir `~/.config/apm/app/<owner>-<repo>/`). PRs become approvable in the web UI. The docs state plainly that this gives **attribution, not isolation**: an agent can still reach the human's `gh` credentials.
- The `[<agent>]` prefix stays on by default because several agents may share one App. Shared templates only ever contain the placeholder, and each entry point binds it (`.claude` → `[claude]`, `.codex` → `[codex]`).

### 3.6 Quota guard and scheduler

- The quota guard is Claude-subscription specific, **off by default** (`overseer.quotaGuard`). It moves as is, with the local time zone instead of a hardcoded one.
- The scheduler: the overseer's watcher is a foreground polling loop that the Claude Code session runs in the background, so it is already portable. launchd plists were only for the Codex dispatcher and the chat report, and neither is migrated. Docs give a cron line and a launchd example for anyone who wants `apm-flow audit` on a timer. CI runs only `labels check`.
- The Codex headless dispatcher is not migrated in this plan (decision 5). The kit exports the signal functions it needs, so it can be added later without protocol changes.

### 3.7 Skills

- **overseer:** English, rules without incident history (each rule keeps a one-line why). Project rules come from the adopter's `AGENTS.md` and `brief notes` instead of being hardcoded. The cap, models and maintainers come from config. Runtime state goes to the XDG state dir. It keeps: orchestrate only, refill to the cap, one implementer plus one separate verifier per PR and reuse both, read every maintainer comment before claiming "waiting on you", unanswered maintainer comments are signals, request the maintainer as reviewer and assignee, and keep the issue label, PR label and native Status in sync after every step.
- **work-issue:** the three phases unchanged. The deploy and verify steps become "run `land.deploy` if set, then verify as the repo's `AGENTS.md` says". The Codex review variant stays as its own section.
- **polish-pr:** four rounds unchanged. The split for the two parallel reviews is "by module", not by fixed directories. It depends on the public `ponytail` skill (documented as a prerequisite, not vendored).
- **verifier:** a generic read-only verdict agent. It reads every maintainer comment first and lists each one as respected or not, uses the test command from config, and returns `{"pr","verdict","blocking","nits","tests","user_comments"}`.

## 4. Open-source setup for this repository

- **README:** two parts under one name. *Board*: what exists today, shortened, with the setup kept in OVERVIEW.md. *Workflow kit*: what it is, the state diagram, a five-step adoption guide, and the install command. One example config, generic (`acme/widgets`).
- **CONTRIBUTING.md:** dev setup (`npm ci`, `npm run typecheck`, `npm test`), how issues flow through the states, maintainer signals (`/approve`, `/reject`), `[<agent>]` prefixes for agent contributions, the English-only rule.
- **SECURITY.md:** report through GitHub private vulnerability reporting. In scope: token handling (the board ignores `GH_TOKEN`, the App wrapper, key storage).
- **CODE_OF_CONDUCT:** skipped until there is a second contributor. Its only gain now is the community-profile checkbox.
- **Templates:** issue forms Bug / Feature / Task (preset type and `Backlog`, blank issues off), and a short PR template (what changes, how it was verified, `Closes #n`).
- **CI (GitHub Actions):** on PR and push to `main`: `npm ci`, `npm run typecheck`, `npm test` (which now includes `workflow/test`), and `node workflow/bin/apm-flow.mjs labels check` using the workflow's `GITHUB_TOKEN` (read-only).
- **Versioning:** SemVer, `CHANGELOG.md` in Keep a Changelog format, git tags. `package.json`, `paseo-plugin.json` and `workflow/.claude-plugin/plugin.json` share one version, and a test asserts they match. `package.json` stays `private` (not published to npm).
- **Dogfooding:** this repo adopts `.github/apm.json` with the default labels (Areas: `Board`, `Kit`), syncs the labels, labels its open issues, runs in `identity: "human"` with `/approve` for the maintainer's own PRs, and the board points at this repo.

## 5. The origin project keeps working

This plan changes nothing there. Its scripts, local skill copies and labels keep running as they are. Follow-up for that project, as its own issues once the kit is released:

1. Add `.github/apm.json`: convert its `labels.yml` (keep the Area values, `Source:Ops`, `branchPrefix: "codex/issue-"`, its own `dependsPattern`, `identity: "app"`), and point its own scripts that read `labels.yml` (dispatcher, migration checker) at the JSON file, or keep both until those scripts retire.
2. Install the plugin. Replace the local overseer skill and the private verifier agent with the kit's versions, and move project rules (design-skill routing, screenshots, the media-server rule, deploy) into `AGENTS.md` and `land.deploy`.
3. Make `.claude`/`.codex` work-issue and polish-pr pointers to the kit. Keep daily-ops and new-indexer local.
4. Retire the repo copies of `overseer-status.mjs`, `overseer-report.mjs` and `codex-monitor.mjs`. Keep or delete the disabled Codex dispatcher (decision 5).
5. Keep the bot wrappers until the kit's `identity/` is in use, then switch `PATH` to it.

It consumes the kit as an installed plugin plus one config file: no vendoring and no submodule.

## 6. Pull requests, in order

| # | PR | Depends on | Size | Acceptance |
|---|---|---|---|---|
| 1 | **Spec and CI.** `workflow/spec/{states,labels,config}.md`, `workflow/labels.json`, GitHub Actions running typecheck and tests. | — | S | States, transitions, markers, signals and the config schema are written in English, with no project-specific words. CI is green on the PR. |
| 2 | **CLI core.** `apm-flow init`, `labels sync` (with `aliases`, `--prune`, `--dry-run`), `labels check` (exactly-one state, closed without state, at most one priority/size/mode, Blocked has a marker comment, type when available), `lib/config` validation, `lib/signals` ported with the maintainer and `/approve` rules. | 1 | M | Zero runtime dependencies. Unit tests port the origin project's dispatcher signal cases and label-check cases, plus new ones for the stranger comment, `/approve` before or after the head commit, and bot authors. `--dry-run` writes nothing. |
| 3 | **Dogfood and contributor docs.** `.github/apm.json`, issue forms, PR template, labels synced, open issues labelled, CI step `labels check`, `CONTRIBUTING.md`, `SECURITY.md`. | 2 | S | `labels check` passes on this repo. Creating an issue from a form gives a type and `Backlog`. |
| 4 | **Status tooling.** `status [--json]`, `pool`, `audit` (tracker checklists, closeable trackers), `pr-label`, optional native Status by option name, `watch`; state under the XDG dir. | 2 | M | Same outputs as the private scripts on a fixture repo. Excluding a watch by `number:signal` still wakes on a new signal for the same number. No script `cd`s or hardcodes a repo. |
| 5 | **Plugin with work-issue, polish-pr, verifier.** `.claude-plugin/marketplace.json`, `workflow/.claude-plugin/plugin.json`, three English skills plus the agent, `init --codex` pointer files. | 1, 2 | M | `/plugin install` from a local path loads the skills. A dry run on a sandbox repo goes from PendingPick to PR to `/approve` to merge. The skills cite `spec/` instead of restating it. |
| 6 | **Overseer skill.** English skill using the PR 4 CLI, config-driven cap, models and maintainers, project rules read from the adopter's `AGENTS.md`. | 4, 5 | M | No hardcoded repo, login, path or model. On a sandbox repo it dispatches, verifies with a separate agent, waits for a signal, and lands. |
| 7 | **Optional pieces.** Quota guard (`overseer.quotaGuard`), and `identity/` App mode with the identity guide. | 4 | S | Off by default. With the flags off nothing changes. Token files are created with mode 600. |
| 8 | **README, changelog, release.** README restructure, `CHANGELOG.md`, version-sync test, tag `v0.2.0`. | 3, 5, 6 | S | README leads with both parts. A new user can adopt from the README alone. The versions match. |
| 9 | **Board reads repo config** (optional). The Paseo board takes `stateLabels` and the Blocked marker from `.github/apm.json` when present. | 2 | S | Board settings show "from repository" values. Falls back to the local config. |

PR 1 only adds documents and a CI workflow, so it can merge right away. PRs 2 to 9 build on its spec.

## 7. Decisions for you

1. **Config format.** A: `.github/apm.json`, labels included, zero runtime dependencies. B: YAML (`.github/labels.yml` + `apm.yml`), which needs the `yaml` package and therefore an npm-distributed CLI. **Recommend A**: the plugin installs as a plain checkout, and the board's config is JSON already. Cost: the origin project converts its `labels.yml` when it adopts.
2. **Primary install path.** A: Claude Code plugin marketplace from this repo (skills, agent and CLI in one versioned unit; Codex gets pointer files). B: npm package for the CLI plus a separate skill install. C: copy or symlink script. **Recommend A.**
3. **Default state label names.** A: the origin project's names (`Backlog`, `Triage`, `PendingPick`, `Working`, `PendingDesign`, `PendingReview`, `Blocked`), which say who holds the ball, and the board's default changes to match. B: GitHub-style (`Todo`, `In progress`, `In review`), the board's current default. **Recommend A**: the protocol needs the distinctions B lacks (ready vs. claimed, design vs. code review). The native Status sync already gives GitHub-style views.
4. **Marker namespace.** A: keep `<!-- work-issue:… -->` and `<!-- blocked -->`, plus the generic "any `<!-- tool: -->` first line is an agent comment" rule, and fix the board README example. B: rename to `<!-- apm:… -->`, which reads more cleanly but needs a dual-read window in the origin project. **Recommend A**: there are no users to migrate except the origin project, which already writes A.
5. **First-release scope.** A: spec, CLI, the three skills, the verifier and the overseer; the quota guard as an off-by-default option; the Codex headless dispatcher not migrated (it is disabled in the origin project today). B: also port the Codex dispatcher and a launchd/systemd scheduler. **Recommend A**: no one runs the dispatcher now, and the exported signal functions keep the door open.
