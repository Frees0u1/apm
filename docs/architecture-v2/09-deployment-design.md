# 9. Deployment in APM v2: Deploy view, `deployer` runs, and history

Status: **design draft, for maintainer review** (2026-12-08). Tracks issue [#189](https://github.com/Frees0u1/apm/issues/189) (replaces the v1 design phase of [#88](https://github.com/Frees0u1/apm/issues/88)). Builds on the separation of landing and deployment decided in [05 §5.4](05-delivery-plan.md#54-merge-and-deploy-decided-separate), the engine and delivery pipeline ([03](03-lifecycle-architecture.md), [`workflow/spec/engine.md`](../../workflow/spec/engine.md)), Config v2 ([04](04-config-and-runtime-state.md), [`workflow/spec/config.md`](../../workflow/spec/config.md)), Permissions v2 ([07](07-permissions-design.md), [`workflow/spec/permissions.md`](../../workflow/spec/permissions.md)), and the APM board visual system ([`docs/design.md`](../design.md), [06](06-status-panel-design.md)).

---

## 9.0 What this design changes, in one page

In APM v2, landing (`lander`) only rebases, tests, squash-merges an approved PR, cleans up its branch and worktree, and ends with `done`. The engine then records one `merged` event `{ repo, pr, issue, base, sha, files }` in `events.jsonl` and queues a `merged:pr-<n>` signal ([`workflow/spec/landing.md`](../../workflow/spec/landing.md) §3). Today **no deploy consumer exists for `merged` events** (the engine only queues a `merged` signal for the overseer and any other subscriber): upgrading this machine still relies on the maintainer running `.github/apm/post-merge.md` by hand, and the Paseo board has no view of which merged commits are deployed, what is currently deploying, or past deployment outcomes.

Meanwhile, two v1 slices landed on `main` right after `refactor/architecture-v2` forked — PR #164 (`deployments.jsonl` ledger and `apm-flow deploy record|list`) and PR #166 (`deployer` role plumbing) — and were intentionally dropped when `main` merged into `refactor/architecture-v2` (`dc2a7c7`) because their v1 post-merge hand-off and worker-written ledger contradicted v2's engine-owned delivery loop.

This design brings **Deploy** into APM v2 as a decoupled, engine-managed SDLC stage across the kit and Paseo board:

1. **A fifth board view, `Deploy`** (`Reviews | Tasks | Deploy | Stats | APM`): pick a repository, inspect its default branch (`main`) and current live commit at a glance, scan one card per merged commit (with its PR/issue, changed-file summary, and **Live** / **Undeployed** / **Deploying** / **Failed** status), trigger a commit-pinned deploy in two taps, watch the live Paseo `deployer` run, and browse the full deployment history (wide two-column layout ≥ 600 px, compact `Commits | History` pill view < 600 px).
2. **`deployer` as a first-class v2 engine run**: started through `admit()` and `launcher.mjs` like every other worker — queued in `queue.json`, admitted under role capacity (`dispatch.capacity.deployer`, default `1`), provider quota and runtime pauses/holds, reconciled per tick, recoverable through quota session recovery (`Resume` / `Restart`), and confined by a dedicated `deploy` role policy and manifest entry.
3. **Structured `deployer` report contract (`deployed` / `failed` / `needs-user`)**: extends the `apm-report` envelope with deployer-specific fields (`sha`, `target`, `links`, `failure`) collected by the engine from the agent's last message or `.apm/outbox/<run>/report.md`. Unlike PR workers, **deployment is host/environment state, not PR review state**: the publisher records the finished outcome into the local deployment ledger (never spamming closed PR threads on GitHub) and routes `failed` to retry/decision and `needs-user` to **Waits on you** + the overseer.
4. **Repository deploy instructions & `.github/apm/post-merge.md` retirement**: each repository declares shared facts under `deploy` in `.github/apm.example.yml` (`skill`, `checklist`, `targets`), while machine-specific upgrade steps live in a git-ignored local checklist `.github/apm/deploy.md` seeded from a committed template (`.github/apm/deploy.example.md` or kit `workflow/templates/deploy.md` — both new, created in slice 4, §9.9). For APM itself, `.github/apm/post-merge.md` becomes `.github/apm/deploy.example.md` (new, slice 4), executed automatically or on click by the built-in `apm-deploy` skill.
5. **Manual and rule-based triggers**: manual triggers from any commit card on the board or `apm-flow start deployer [<sha>] [--target <name>]`; optional deterministic `merged`-event triggers (`deploy.onMerge` with `paths` globs in local profile, e.g. `["bin/**", "workflow/**", "client/**", "server/**", "shared/**"]`) plus standing overseer rules (`apm-flow rules add`) for conditional judgment. Scheduled deploys remain the repository's own business.
6. **Unified state & history (registry + `deployments.jsonl`)**: live lifecycle belongs to `runs/<run>.json`; durable deployment history belongs to `deployments.jsonl` in the repository's state directory, **appended exclusively by the engine** — one `running` line on `deployer` launch and one terminal line (`deployed` / `failed` / `needs-user` / `cancelled`) per attempt on report delivery, with readers taking the newest line per deployment `id` (reworking #164's tolerant shared JSONL parser while retiring worker-invoked `deploy record --start|--end` mutations, and keeping manual `apm-flow deploy record` only for external/CI deployments).
7. **Safety without v1's pre-merge fleet hold**: per-`{repo, target}` mutual exclusion in `admit()` (`1` active deploy per target, superseding intermediate queued auto-deploys to the newest SHA), detached deploy worktrees for remote/artifact deploys so the developer's primary checkout is untouched, and optional **graceful engine drain** (`apm-flow pause --reason "deploying <sha>"`) only during the brief host-swap step when upgrading the machine running APM itself — never blocking PR merges.

---

## 9.1 Fate of v1 PRs #164 and #166

When `main` merged into `refactor/architecture-v2` at `dc2a7c7`, both #164 and #166 were omitted (`git merge -s ours` on conflicting v1 surfaces) so deploy could be redesigned cleanly here. Neither exists on `main` today (`0.7.1+`). Their fate under this design:

| v1 artifact | What it did in v1 | Fate in v2 (#189) | Why |
|---|---|---|---|
| `shared/deployments.mjs` & `.d.mts` (#164) | Shared `deployments.jsonl` line schema, `DEPLOY_STATUSES`, tolerant JSONL parser (`parseDeploymentLine`, `parseDeployments`) and newest-first sorter usable from both `workflow/` and `server/` | **Keep and adapt** (`status: "deployed"` instead of `"succeeded"`, add `target`, `pr`, `issue`, `trigger`) | Respects `test/plugin-boundary.test.ts` (`client/` + `server/` + `shared/` only) and tolerates partial/legacy lines cleanly. |
| `workflow/lib/deploy.mjs` `recordStart` / `recordEnd` (#164) | Worker-called CLI mutations (`apm-flow deploy record --start` / `--end`) rewriting JSONL lines under `overseer.mjs` `withMutex` | **Rework into engine-owned append-only ledger** (`engine/deploy.mjs`): append a `running` line on launch and a terminal line per attempt; readers take the newest line per `id` | In v2, workers never write state files directly — the engine owns state transitions on launch, cancel/lost, and report delivery, and reconciles a `running` line whose run went terminal without a report (§9.6), eliminating orphaned `"running"` ledger rows when an agent crashes mid-deploy. `apm-flow deploy list` stays; `apm-flow deploy record` is kept solely as an explicit maintainer/CI escape hatch for out-of-band deployments. |
| `server/deployments.ts` (#164) | Read-only board helper reading `deployments.jsonl` from v1 `server/overseer.ts` `stateRoot` | **Replace with `apm-flow deploy panel --json` RPC** (`server/deploy.ts` calling bundled CLI, like `server/apm.ts` calls `engine panel --json`) | Joins `deployments.jsonl`, `events.jsonl` (`merged` commits), `runs/*.json` (live `deployer` run state/timeline), and git commit log in one consistent read without duplicating engine state logic across the plugin boundary. |
| `shared/agents.ts` `deployer` avatar & colors (#166) | Added `deployer` (`Deployer`, `Rocket` Lucide icon) to `AGENT_ROLES` and `AGENT_COLORS` (for 3 providers) | **Keep and extend to all 8 `AgentProvider` values** (`claude`, `codex`, `agy`, `codebuddy`, `opencode`, `gemini`, `muse`, `other`) | v2 added `codebuddy`, `opencode`, `gemini` (#195) and `muse` (#254) avatars; `deployer` gets WCAG-checked shades across all 8 values. |
| `ROUTES.deployer` & `reportSchema()` (#166) | Added `deployer` with statuses `succeeded` / `failed` / `needs-user` and optional `deploy` ID key | **Rework to `deployed` / `failed` / `needs-user`** with required `sha` (40-hex or resolved ref) and optional `target`, `links[]`, `failure` | Matches issue #189's report contract (`deployed` / `failed` / `needs-user`, commit, summary, links, failure reason) and binds every deploy report to the exact commit SHA it deployed, mirroring verifier's `head`. |
| `.github/apm/agy-settings.json` & `permissions.mjs` `deploy` group (#166) | v1 regex/group plumbing (`AGY_LOCAL_ROLES`, `command({deploy})`) | **Replace with Permissions v2 (`policy.mjs`, `rules.mjs`, `manifest.mjs`)** | v2 replaced v1 `permissions.mjs` with the four-tier rules engine (`07-permissions-design.md`): `deployer` gets policy `deploy`, `KIT_RULES.deployer`, and manifest coverage checked by `doctor` (`rules.gaps`). |

---

## 9.2 Deploy view on the APM board

### Six lines (`oil-ui` light path)

1. **User and task.** The maintainer, in the desktop Paseo app (wide ≥ 600 px is the primary viewport; compact < 600 px on mobile), opens the board after one or more PRs merge to answer three questions: *which commit is live right now, what merged since then that has not been deployed yet, and did the latest deploy succeed*. When ready, they deploy a chosen commit in two taps and watch it finish.
2. **Lead element and main action per state.**
   - *Idle with undeployed merges (most common):* the **Undeployed merged-commit cards** at the top of the branch stream, anchored by the one-line **Current live** summary strip. Main action: **Deploy** on the chosen commit card (two-step inline commit-pinned confirmation `Deploy 995f28f`, matching Reviews' `Approve 3f9c1e2`).
   - *Deploy running:* the **Active deployment banner** pinned above the two columns showing the live `deployer` agent avatar, target commit SHA, elapsed time, and **Open agent** / **Cancel**.
   - *Deploy failed or waiting on maintainer:* the failed banner / card outline in `statusDanger` with failure reason, **Open agent**, and **Retry deploy** (or **Answer in APM** when `waiting` on a permission/question).
   - Secondary actions: switch repository, switch target (when >1 target exists), open commit/PR on GitHub, copy SHA, expand changed files, inspect past deployment rows in History.
3. **Baseline and departures.**
   - *Baseline:* the board's existing shell and visual system ([`docs/design.md`](../design.md) §1, §8, §9) — Paseo's 11 theme tokens (`surface0`/`1`/`2`, `border`, `foreground`, `foregroundMuted`, `accent`, `accentForeground`, `statusSuccess`/`Warning`/`Danger`), host `system-ui` scale (12/13/14/16/20, weights 500 & 600, `tabular-nums`, monospace only for SHAs/paths/run IDs), 4-pt spacing grid, radii 4/6/8/12/16, no shadows, no alpha tints, and status never told by color alone.
   - *Departure 1 (vs Kanban columns):* commits on `main` are an **ordered causal timeline**, not draggable Kanban cards. Instead of side-by-side state columns, wide layout uses a centered max-width `1120px` two-column workspace (matching APM Status §9.1): **Merged commits on `<defaultBranch>`** (`flex: 3`, left) and **Deployment history** (`flex: 2`, right), topped by a single compact branch bar.
   - *Departure 2 (ahead-of-live cue):* commits newer than the currently deployed commit sit above a subtle horizontal **`Live · <short sha> deployed <age>` divider line** in the commit stream (or carry an outlined **Undeployed** pill vs **Live** `statusSuccess` pill), so "3 commits ahead of live" is scannable in under two seconds without counting timestamps.
4. **Direction.** A calm, factual release desk: one compact header bar naming the repository, default branch, and currently live commit; an uncluttered commit stream on the left where undeployed merges and their changed areas stand out immediately; and an aligned audit log on the right — zero decorative charts, zero nested card-in-card boxes.
5. **Type, color, visuals.**
   - Type: `system-ui` 14/500 for commit/PR titles, 13/600 for section headings and buttons, 12/500 `foregroundMuted` for metadata, `Menlo`/`monospace` 12 for 7-char SHAs (`995f28f`), branch names (`main`), target names (`local`), and file paths (`server/engine-host.ts`).
   - Color: strictly Paseo's 11 tokens + `client/tint.ts` mixed pills where appropriate (`surface1` cards on `surface0` background, `1px border`, `statusSuccess` icon + text + 1px outline on the **Live** pill, `statusWarning` on **Deploying**, `statusDanger` on **Failed**; **Deploy** confirmation uses `accent` fill + `accentForeground`). The `deployer` agent avatar uses `Rocket` in the provider's identity shade (`shared/agents.ts`).
6. **Motion and states.** 150 ms opacity fade when an active deployment banner appears or transitions to History; instant swap when `reduceMotion` is on. Commit-pinned `Deploy <sha>` confirm button auto-cancels back to `Deploy` after 5 s (identical to Reviews `Approve <sha>`). States covered: loading skeleton, populated (undeployed + live + older deployed commits), active deploy in progress (`running` / `waiting`), failed deploy with inline failure reason, empty repository (no `merged` events yet, fallback to recent `origin/<defaultBranch>` git commits), deploy not configured (`deploy.md` uncustomized & `commands.deploy` empty), and no local checkout on host.

### Where it lives in the toolbar

```
[Brand] | [ Reviews 3 | Tasks | Deploy | Stats | APM ]          [New request]  2 repos  [Refresh] [Gear]
```

- **Third segment, `Deploy`**, right after `Tasks` and before `Stats` and `APM` (following the SDLC flow: plan/code in **Tasks** → verify/merge in **Reviews** → ship in **Deploy** → measure in **Stats** → operate in **APM**).
- **Badge on `Deploy`:** none for routine undeployed commits (undeployed merges are normal batching, not an urgent inbox interrupt like `Reviews 3`). Only when a `deployer` run is actively `waiting` on the maintainer or its latest attempt `failed` without a newer deploy does `Deploy` show count `1` in `statusDanger` text (accessible label `"Deploy, 1 deployment needs attention"`). On compact (390 px wide), the five segments (`Reviews`, `Tasks`, `Deploy`, `Stats`, `APM`) keep `13px` font size with tighter `7px` horizontal padding and `36px` height (`44px` hitSlop) so all five fit cleanly inside `390px` without dropping below the `13px` control scale (`docs/design.md` §1.2).

### Sub-header & Current Live strip

Directly below the main toolbar (max-width `1120px` + `24px` side padding, centered, matching `ApmView` §9.1):

- **Left:** Repository picker (`acme/widgets ⌄`, `PickRow` sheet when >1 repo is configured; static title when 1 repo), branch badge (`GitBranch` 14 + `main` in mono on `surface2` radius 4), and — **only when the repository configures more than one target** — a Target segmented pill (`local | production`, omitted when there is a single target).
- **Middle / Summary:** Current live status in one factual phrase:
  - When a deployment succeeded: `CircleCheck` (`statusSuccess`) `Live at 78d5795 · PR #232 · 2h ago · 2 newer merges` (while an active deployment banner is visible right below, the `· 2 newer merges` suffix is omitted so the banner is the sole active focus).
  - When never deployed: `CircleDashed` (`foregroundMuted`) `No deployment recorded · 4 merged commits`
  - When auto-deploy on merge is enabled in the active profile: a quiet `surface2` badge `Auto on merge` (links to APM Settings → Deploy; glob lists stay in Settings, never cluttering the sub-header).
- **Right:** `Updated 12s ago` (12 muted, tabular).

### Active deployment banner (shown only while a `deployer` run is live)

When a `deployer` run is `queued`, `starting`, `running`, or `waiting` for the selected repository (and target), a `surface2` strip (or `surface1` with `1px statusDanger` outline when `waiting` on a permission/question, radius 8, padding 12) sits full-width above the columns:

- **Left:** `AgentAvatar` (`client/Agents.tsx`, provider shape + face + `Rocket` role badge in `AGENT_COLORS[provider].deployer`), **`deployer · 995f28f`**, toned `StatePill` (`running · 42s` or `waiting on permission · 3m` via `client/tint.ts`), and subtitle (`PR #244 · <title> · agy · gemini-4-neon-medium · started by octocat`).
- **Right:** `Btn` (`client/kit.tsx`, `32px` desktop / `44px` compact, `13px` font) **Open agent** (opens the live Paseo agent conversation directly via `navigation.openAgent`) and **Cancel** (two-step `Cancel` → `Confirm cancel`, calling `apm-flow engine cancel <run>`). While a deploy run is active for that target, the active commit row shows `In progress` and other commit triggers for the same target are disabled.

### Left column (`flex: 3`): Merged commits

Lists merged commits on the repository's default branch, newest first, built by joining `events.jsonl` (`kind: "merged"`) with `git log --first-parent origin/<defaultBranch>` from the local checkout, grouped into two `surface1` containers (`1px border`, radius 12, `1px border` hairline row dividers — matching APM **Runs** and Stats **By role**, with zero nested card-in-card borders) separated by the `Live` divider:

1. **Row layout (`padding: 12px 14px`, `gap: 8`):**
   - **Row 1 (Header):** Toned status pill (`StatePill` / `client/tint.ts`, height 24, radius 4) + short SHA in mono (`995f28f`, pressable to copy) + PR/issue reference (`PR #244 · #241`) + age (`18m ago`, right-aligned, tabular).
     - Status pills (icon + word, never color alone):
       - **`Live`** (`CircleCheck` 12 + working/green `client/tint.ts` chip tone): the commit currently deployed on the selected target (newest `deployed` record's `sha`).
       - **`Undeployed`** (`CircleDot` 12 + `foreground` text on `surface2`): merged after the `Live` commit and never deployed.
       - **`Deploying`** (`RefreshCw` 12 + amber `client/tint.ts` chip tone): target of the currently active `deployer` run.
       - **`Failed`** (`CircleX` 12 + red/blocked `client/tint.ts` chip tone): the newest deployment attempt for this commit failed and no later attempt succeeded.
       - **`Deployed earlier`** (`Check` 12 + `foregroundMuted` text): a commit behind `Live` (either deployed directly in the past, or superseded by a newer `Live` commit).
   - **Row 2 (Title):** Commit / PR title in 14/500 `foreground` (max 2 lines; opens PR or commit on GitHub). When `Failed`, a concise `12px statusDanger` line with `AlertCircle` shows `failure` directly underneath.
   - **Row 3 (Changed scope & action row):**
     - Left: compact domain/path summary derived from `files[]`: e.g. `4 files · shared/, client/, server/` (pressing `4 files ⌄` expands the file list inline, max 12 lines + `… and N more`, just like Reviews PR summary).
     - Right: `Btn` controls (`client/kit.tsx`, `13px`, `32px` desktop / `44px` compact):
       - For **`Undeployed`** or **`Failed`** commits: secondary `Btn` **`Deploy`** (or **`Retry deploy`** on `Failed`). Pressing **`Deploy`** turns it into **`Deploy 995f28f`** (`kind="accent"`, 5 s auto-cancel) + quiet **`Cancel`**; confirming calls `apm.deploy.start({ repo, sha, target, pr, issue })` and immediately reveals the Active deployment strip.
       - For **`Live`**: quiet `Btn` **`Redeploy`** (same two-step confirm `Redeploy 78d5795`).
       - For **`Deployed earlier`**: quiet `Btn` **`Roll back…`** (opens a host `Sheet` confirmation warning: *"158a965 is behind current live 78d5795. Deploy 158a965?"* with **Cancel** and **Deploy 158a965**, preventing accidental rollbacks).
2. **Visual boundary between ahead-of-live and deployed commits:**
   - Between the ahead-of-live `surface1` group and the deployed `surface1` group sits a concise one-line divider: `─── Live · 78d5795 ───` (`CircleCheck` 14 + 12/600 `statusSuccess`; `Live on <target> · 78d5795` only when >1 target is configured). Every commit above the line is ahead of live; every commit below it is live or superseded.

### Right column (`flex: 2`): Deployment history

A single `surface1` group (`1px border`, radius 12, matching Stats **By role** and APM **Runs**) under heading **`Deployment history`** (`13/600 foreground` + count in `foregroundMuted`, with a standard toolbar-style segmented filter `All | Failed <n>` when failures exist):

- One row per recorded deployment from `deployments.jsonl` (joined with live `runs/<run>.json` when active), newest first, min-height 52, separated by `1px border` hairlines:
  - **Line 1:** Status icon (`CircleCheck` `statusSuccess`, `CircleX` `statusDanger`, `AlertCircle` `statusWarning` for `needs-user`, `Activity` for `running`), short SHA in mono (`78d5795`) + `PR #232`, `AgentAvatar` (`client/Agents.tsx`, 24 px with `Rocket` badge), and relative timestamp + duration on the right (`2h ago · 38s`, tabular, 12 muted).
  - **Line 2:** One-line `summary` (or `failure` in `statusDanger` text when failed), e.g. `Packed 0.7.27-78d5795, updated skills (agy, claude), reloaded board plugin`, plus inline external link text (`release ↗`, `health ↗`) when `links[]` is non-empty.
- **Row press** opens the **Deployment sheet** (`Sheet` in `client/kit.tsx`):
  - Full commit SHA (with Copy), PR & issue links, target, trigger (`manual by octocat`, `auto · merged:pr-232`, `overseer d-19`, or `external CLI`), start/end timestamps and duration, Paseo agent & model, full markdown report details from `delivery.text`, verification links, failure message (if any), and actions: **Open conversation** (when `agentId` exists), **Redeploy `<short sha>`**, or **Open run in APM**.
- Pagination: shows the 15 most recent deployments with `Show more` (loads 25 more in place).

### Compact layout (< 600 px, mobile)

Follows `docs/design.md` §1.4, §2.2.5, §8.3, and §9.1:

- Toolbar shows the 5 view segments (`Reviews | Tasks | Deploy | Stats | APM`) at `13px`, `36px` tall (`44px` touch target).
- Under the toolbar: row 1 holds the `44px`-tall Repository picker (`acme/widgets ⌄`) on the left and a two-pill `radiogroup` switcher **`Commits 2 | History`** (`32px` visual pill inside `44px` touch hit area) on the right.
- Row 2 is the compact **Current live** strip (`main` branch pill + `Live 78d5795 · 2h ago`), followed immediately by the commit group (omitting the redundant desktop `Merged commits` sub-heading so the first undeployed commit sits high in the viewport).
- **`Commits` pill selected:** renders the full-width merged-commit group with `44px`-tall `Btn` controls; **`Deploy`** sits at the bottom-right of each row and expands in-place to `Cancel` + `Deploy 995f28f`.
- **`History` pill selected:** renders the full-width two-line deployment history group; tapping any row opens the bottom-sheet **Deployment sheet**. Pull-to-refresh refreshes the view.

### Empty, unconfigured, and error states

| State | Visual treatment |
|---|---|
| **Loading** | Header bar + 3 `surface2` card-height placeholder blocks (`aria-busy`, label `"Loading deployments"`). |
| **Deploy not configured** (`commands.deploy` is `""` and local `.github/apm/deploy.md` is absent or unmodified template) | Merged-commit cards still render (from `events.jsonl` / `git log`) so the maintainer sees recent merges, topped by a calm `surface1` info banner (`1px border`): *"No deploy steps configured on this host. Customize `.github/apm/deploy.md` or set `commands.deploy` in `.github/apm.example.yml`."* **Deploy** buttons are disabled with that hint. |
| **No merged commits yet** | Centered 13 muted text in the Commits column: *"No merged commits recorded yet on main."* |
| **No local checkout on host** | Same pattern as Stats §8.7: *"No checkout of acme/widgets on this host"*, explanation, and **Open Board settings**. |

---

## 9.3 Deploy as an engine run (`deployer` role)

### Lifecycle in the v2 engine

A deployment is a standard v2 engine run (`role: "deployer"`, `phase: "deploy"` in `runs/<run>.json`). It shares the exact state machine (`queued` → `starting` → `running` / `waiting` → `ended` → `reported` → `published` → `recorded`, plus `suspended`, `failed`, `lost`, `no_report`, `cancelled`) and recovery machinery of [`workflow/spec/engine.md`](../../workflow/spec/engine.md):

1. **Run record extensions (`runs/<run>.json`).**
   A `deployer` run sets `ref: { issue: job.issue ?? null, pr: job.pr ?? null, sha: job.sha, target: job.target ?? "default" }`. `refOf(run)` formats as `deploy 995f28f` (or `deploy 995f28f (prod)` when `target !== "default"`), so `apm-flow status`, `engine runs`, and the APM Status **Runs** table display `deployer · 995f28f` instead of `PR #null`.
2. **Admission (`admit.mjs`).**
   - `RUN_ROLES`, `DISPATCH_ROLES`, `MODEL_ROLES`, `RULE_ROLES`, and `AGENT_ROLES` include `"deployer"`.
   - `jobProblems(job)` requires `job.sha` (a 7–40 hex SHA or resolvable ref; resolved to a full 40-char lowercase hex SHA before queueing) for `deployer`; `issue` and `pr` are optional (`null` when deploying an arbitrary commit or manual HEAD).
   - **Per-target mutual exclusion & capacity:**
     - `DEFAULT_CAPACITY.deployer = 1` (configurable via `dispatch.capacity.deployer`).
     - Duplicate gate (`ownsTarget`): two `deployer` runs conflict whenever they target the **same `target`** (`(r.ref?.target ?? "default") === (job.target ?? "default")`), regardless of `sha`! Only **one live or `suspended` deploy run per `{repo, target}`** is ever admitted at a time (§9.7). If a repository defines two independent targets (e.g. `staging` and `prod`) and sets `dispatch.capacity.deployer: 2`, one deploy to `staging` and one to `prod` may run concurrently, never two to `prod`.
   - **Model & provider defaults (`providers.mjs`):**
     - `roles.deployer` defaults to `"standard"` (`claude`: `sonnet`, `codebuddy`: `hy4std`, `agy`: `gemini-4-neon-medium` / `claude-sonnet-5-5-medium`, `gemini`: `gemini-3.8-flash`, `muse`: the provider's standard tier) rather than `light`: unlike mechanical git rebases in `lander`, deployment diagnoses build/service health checks and interprets host upgrade steps where `standard` avoids costly misfires; profiles (`frugal`, `agy-only`) can set `roles.deployer: light` freely.
   - **Quota, pauses, and session recovery:** governed identically to other workers. If a `deployer` hits a mid-run provider quota wall, it enters `suspended` (holding the `{repo, target}` deploy slot so a second deploy does not race a half-upgraded target) and surfaces **Resume** / **Restart** in **Waits on you**. `stopClosedWork` skips `deployer` runs (`x.role !== "deployer"`), because the PR being deployed is *already* merged/closed when the deployer starts!

### Worktree and checkout mode (`launcher.mjs`)

Deployments fall into two workspace modes, declared per target (`deploy.targets.<name>.checkout`, default `"detached"` when `commands.deploy` is used, or `"primary"` when upgrading the local machine checkout):

- **`"detached"` (default — safe for service, container, cloud, and package deploys):** Paseo creates/reuses a dedicated background worktree `deploy-<target>` (`apm.worktree: "deploy-<target>"`, workspace title `Deploy · <target>`) checked out `--detach` at the exact `<sha>`. Running `npm ci`, `npm run build`, or deploy scripts at `<sha>` never touches the maintainer's primary checkout or any in-flight issue worktree.
- **`"primary"` (opt-in — for self-hosting local machine upgrades like APM's own `.github/apm/deploy.md`):** the agent runs in the repository's primary checkout (`apm.worktree: "no-issue"`, workspace `No issue`), verifies `git status --porcelain` is clean on `<defaultBranch>`, fetches, and checks out / fast-forwards to `<sha>` (or packs `<sha>` directly via `scripts/pack-main.mjs`).

### Role policy, rules, and command manifest (`policy.mjs`, `rules.mjs`, `manifest.mjs`)

- **New policy `deploy` (`ROLE_POLICY.deployer = "deploy"`):**
  - Default capabilities: `["read", "test", "git", "gh-read", "state", "deploy"]` (adding `"deploy"` to `CAPABILITY_NAMES` for running `commands.deploy` and deploy tools, while keeping `write`, `push`, `gh-write`, and `merge` **denied**!).
  - When a local profile's `.github/apm/deploy.md` upgrades global packages or Paseo plugins on the host (like APM's own self-upgrade), the maintainer's local profile (or repository profile template) adds `install`, `paseo-plugin`, or `primary` to `permissions.policies.deploy`, or lists exact `command` allow rules under `permissions.rules.deployer` (e.g. `command node scripts/pack-main.mjs`, `command paseo plugin *`).
- **Worktree confinement (`confine.mjs`) in primary checkout:** When `checkout: "detached"` (the default), `confineWorktree` writes `.claude/settings.local.json` and `.codebuddy/settings.local.json` inside the isolated `deploy-<target>` worktree as usual. When `checkout: "primary"`, `confineWorktree` does **not** overwrite the developer's primary-checkout `.claude/settings.local.json`; instead, `paseoBackend.create()` passes Paseo `toolPolicy.preapproved` and relies on the `about 50 ms` fast-path broker (`engine broker --paseo`) so the developer's interactive Claude/CodeBuddy settings in the primary checkout are never clobbered.
- **Tier 0 hard invariants preserved (`07-permissions-design.md` §7.1):**
  - `deployer` can **never** run `gh pr merge`, **never** `git push` to `main` or any branch, **never** read credentials (`~/.config/apm` keys, `~/.paseo/local-credential`), and **never** call Paseo agent control tools.
- **Shipped `KIT_RULES.deployer` (`rules.mjs`):**
  - `allow`: `read-search`, `git-read`, `git-pin-head` (`git fetch origin` + detached checkout of `<sha>`), `gh-read` (including `gh release view`), `test`, and `deploy-command` (the repository's configured `commands.deploy` when it is a single plain command).
  - `deny`: `gh-merge`, `gh-write`, `git-push *`, `write outside-worktree` (unless overridden in Tier 1 profile rules for specific deploy artifacts).
- **Manifest (`manifest.mjs`):**
  - `deployer` is added to `WORKERS` (`config`, `state`, `version`, `doctor`, `repos`, `deploy list`, `report template`).
  - `pause` and `resume` (`["state"]`): allowed for `["overseer", "deployer"]` so a self-upgrade deploy checklist can gracefully drain new worker launches (`apm-flow pause --reason "deploying <sha>"`) during a binary/plugin swap and `apm-flow resume` right after (§9.7).
  - `skills update` and `labels sync`: allowed for `deployer` when the profile grants `admin` / `gh-write` (or via explicit Tier 1 profile rules on self-hosted APM instances).

### Report contract (`report.mjs`, `report.schema.json`, `workflow/spec/report.md`)

`ROUTES.deployer` defines three statuses:

| Role | Status | Next | Engine action |
|---|---|---|---|
| `deployer` | `deployed` | `none` | The engine finalizes the deployment record in `deployments.jsonl` as `deployed` (with `sha`, `target`, `summary`, `links`), emits a `deploy.done` event, and archives the deployer agent. |
| `deployer` | `needs-user` | `maintainer` | The engine finalizes the attempt in `deployments.jsonl` as `needs-user`, keeps the deployer agent unarchived for inspection, and queues a `run` signal so **Waits on you** and the overseer pass `needs` verbatim to the maintainer. |
| `deployer` | `failed` | `retry` | The engine finalizes the attempt in `deployments.jsonl` as `failed` (recording `failure`) and retries within the retry budget (default 1 retry) or opens a recovery decision request (`Resume` / `Restart`). |

**Envelope fields for `deployer`:**

```apm-report
{
  "v": 1,
  "run": "9f31c08a4b12",
  "role": "deployer",
  "issue": 241,
  "pr": 244,
  "status": "deployed",
  "next": "none",
  "needs": null,
  "sha": "995f28f4e2a1b08c3d7e6f5a4b3c2d1e0f9a8b7c",
  "target": "local",
  "summary": "Installed apm 0.7.27-995f28f, updated skills, and reloaded Paseo plugin",
  "links": ["http://127.0.0.1:6767"],
  "failure": null
}
```

- `sha` (40 lowercase hex chars): **required** on `deployer` `deployed` and `failed` reports (optional on `needs-user`, forbidden on non-`deployer` roles, just as `head` is verifier-only). Collection verifies `report.sha === run.ref.sha` so a confused agent cannot claim to have deployed a different commit.
- `target` (string, `1..64` of `[\w.-]`, optional, defaults to `run.ref.target ?? "default"`): deployer-only.
- `links` (array of up to 10 `http://` or `https://` URLs, optional, defaults to `[]`): deployer-only verification/release/service URLs rendered on the board.
- `failure` (string, max 280 chars, single line, or `null`, optional): deployer-only concise failure cause when `status` is `"failed"` or `"needs-user"`, shown directly on the failed commit card and History row without opening the full transcript.

**Delivery & publishing (`publisher.mjs`):**
- `collect()` reads the `deployer` report through the exact same two-source pipeline (last assistant message, then `<cwd>/.apm/outbox/<run>/report.md`, with up to 2 re-asks).
- **No GitHub comment spam on closed PRs:** `publisher.mjs` treats `deployer` like `setup` for GitHub comments — it **does not post an `<!-- apm:report -->` comment on the closed PR or closed issue** (and never moves a closed issue back to `Blocked` on `failed`/`needs-user`!). Instead, the publisher's "publish" step writes the validated deployment outcome + markdown details atomically into local `deployments.jsonl` and `<state>/deployments/<id>.md`, marks the run `published`, and archives the Paseo agent when `status === "deployed"`. Everything about deployments stays fast, local, and private to the host running the deploy.

---

## 9.4 The repository's deploy instructions (and retiring `.github/apm/post-merge.md`)

Different repositories deploy differently — and even for the *same* repository, two machines or environments (a developer's MacBook vs. a dedicated staging mini vs. a production cloud runner) often need different local steps. Config v2's repo-facts vs. local-machine split handles both cleanly:

### 1. Shared repository facts (`.github/apm.example.yml`)

```yaml
commands:
  test: npm test
  setup: npm ci
  deploy: ""   # single plain command when universal (e.g. "npm run deploy"), else ""

deploy:
  # Skill the deployer invokes (built-in "apm-deploy", or a repo/user skill such as "acme-k8s-deploy").
  skill: apm-deploy
  # Path to this instance's local git-ignored deploy checklist (seeded by `apm-flow init`).
  checklist: .github/apm/deploy.md
  # Optional committed example checklist that `apm-flow init` copies into `checklist` when absent.
  template: .github/apm/deploy.example.md
  # Named deployment targets (defaults to { local: { checkout: "detached" } } when omitted).
  targets:
    local:
      checkout: primary        # "detached" (default: dedicated worktree at <sha>) | "primary"
      description: Upgrade global apm-flow CLI, provider skills, and local Paseo board plugin
```

- `commands.deploy` stays supported for simple single-command repositories (`npm run deploy`, `./scripts/release.sh`).
- `deploy` (scope: `repo` for `skill`, `checklist`, `template`, `targets`; run-policy trigger keys live under `deploy.onMerge` in `profile`, §9.5) tells APM how deployments are instructed.

### 2. Built-in `apm-deploy` skill + local `.github/apm/deploy.md`

- The kit ships a new built-in skill **`skills/apm-deploy/SKILL.md`** (installed alongside the existing skills `apm-work-issue`, `apm-polish-pr`, `apm-overseer` and `apm-setup` by `apm-flow skills install|update`, linted by `apm-flow lint`; the verifier is an agent definition, `agents/apm-verifier.md`, not a skill).
- `apm-flow init` checks `config.deploy.checklist` (default `.github/apm/deploy.md`):
  1. Ensures `.github/apm/deploy.md` is git-ignored (like `.github/apm/verifier-memory.md`), so machine-specific paths, Paseo daemon ports, or local flags never dirty `git status` or leak in PRs.
  2. If `.github/apm/deploy.md` does not exist yet, copies `.github/apm/deploy.example.md` (when the repository commits one) or the kit's generic `workflow/templates/deploy.md` into `.github/apm/deploy.md`.
- When the engine launches a `deployer` run for `<sha>` and `<target>`, the launcher prompt instructs the agent to:
  1. Invoke the configured `deploy.skill` (`apm-deploy` by default).
  2. Inspect `<sha>` and its changed files (`git diff-tree --first-parent -m --no-commit-id --name-only -r <sha>`).
  3. Read `.github/apm/deploy.md` (and `commands.deploy` if set). If neither is customized, fail closed with `needs-user` when manually triggered (*"Customize `.github/apm/deploy.md` or set `commands.deploy` before deploying"*), or skip cleanly when auto-triggered.
  4. Execute each applicable step one command per shell call, run all health/smoke verification steps, and finish with the `deployer` `apm-report` block.

### 3. What replaces `.github/apm/post-merge.md` in this repository

- Today's `.github/apm/post-merge.md` (the 8-step manual checklist for packing `apm-flow` via `node scripts/pack-main.mjs`, updating installed skills across providers, syncing labels when `.github/apm.example.yml` changed, running `apm-flow doctor --offline`, and reloading/updating the `apm` Paseo plugin) is **moved and promoted to `.github/apm/deploy.example.md`**, updated for `apm-deploy`:
  - Adds path-filtered fast skips (e.g. a docs-only merge reports `deployed` with `"docs-only merge; host upgrade skipped"` in seconds).
  - Uses `<sha>` explicitly rather than assuming `main` HEAD hasn't moved since the merge.
  - Wraps the brief global binary + plugin reload step in `apm-flow pause --reason "upgrading apm to <short sha>"` / `apm-flow resume` when live workers could be affected (§9.7).
- `apm-flow migrate` (and `apm-flow init`) automatically seeds `.github/apm/deploy.md` from `.github/apm/deploy.example.md` (or migrates a customized `.github/apm/post-merge.md` if modified locally), and `workflow/spec/landing.md` §3 updates its pointer from `post-merge.md` to `.github/apm/deploy.example.md` and `apm-deploy`.

---

## 9.5 Triggers: manual, rule-based on `merged`, and overseer rules

1. **Manual triggers (board and CLI):**
   - **Board:** clicking **Deploy** → **Deploy `<short sha>`** on any commit card (or **Deploy HEAD** in the sub-header) calls RPC `apm.deploy.start({ repo, sha, target })`, which runs `apm-flow start deployer <sha> [--target <target>] --by <gh-login>` in the checkout and nudges an immediate engine tick (`engines.nudge(repo, 50)`).
   - **CLI:**
     ```sh
     apm-flow start deployer [<sha-or-ref>] [--target <name>] [--pr <n>] [--issue <n>] [--provider <p>] [--model <m>] [--force] [--json]
     ```
     When `<sha-or-ref>` is omitted, `start deployer` resolves `origin/<defaultBranch>` HEAD and prints the resolved 40-char SHA. Writes a job to `queue.json` with `cause: "start:<actor>"`.
2. **Deterministic rule-based triggers on `merged` (profile run policy):**
   In a local profile (`~/.config/apm/repos/<owner>/<repo>/profiles/<name>.yml`, editable in the board's **APM → Settings** tab or temporarily via `apm-flow override add`):
   ```yaml
   deploy:
     onMerge:
       enabled: true
       target: local
       # Deploy automatically only when at least one changed file in the `merged` event matches a glob (`[]` = every merge).
       paths:
         - "bin/**"
         - "workflow/**"
         - "shared/**"
         - "client/**"
         - "server/**"
         - "skills/**"
         - "agents/**"
         - "package*.json"
         - "paseo-plugin.json"
         - "index.*.ts*"
       # Optional exclusions evaluated before `paths` when `paths` is empty, or subtracted from `files`:
       ignorePaths:
         - "docs/**"
         - "test/**"
         - "**/*.md"
   ```
   - Evaluated deterministically in `tickOnce` (`engine/deploy.mjs` `deployJobsFor(result.merged, engine.config)`) right after `recordLandings()`:
     - For each newly recorded `merged` event (`m.fresh === true` and `m.base === snap.defaultBranch`), compute `effectiveFiles = m.files.filter(notMatching(ignorePaths))`. If `onMerge.enabled` is true and (`paths.length === 0 ? effectiveFiles.length > 0 : effectiveFiles.some(matching(paths))`), the engine queues a `deployer` job `{ role: "deployer", sha: m.sha, pr: m.pr, issue: m.issue, target: onMerge.target, files: m.files, cause: "merged:pr-" + m.pr }`.
     - **Coalescing rapid merges:** if two PRs merge while a `deployer` run is already running for `target`, `queue.json` replaces any *not-yet-started* `cause: "merged:*"` queued job for that `target` with the newer merge's `sha` (unioning `files[]` and noting superseded PRs), so the engine deploys the latest `main` state once rather than deploying every intermediate commit one by one. Explicitly user-queued deploys (`cause: "start:*"`) are never coalesced away.
3. **Overseer standing rules (`apm-flow rules`):**
   - Because `recordLandings()` already enqueues a `merged:pr-<n>` signal, a maintainer can also give natural-language standing instructions to the overseer (`apm-flow rules add "Deploy to staging after every merge except Friday afternoons"`), and when woken on decisions/signals — or if `deploy.onMerge.mode: "overseer"` is added later — the overseer queues deploys with `apm-flow start deployer <sha>`. Deterministic `deploy.onMerge.paths` handles 95% of cases with **zero LLM tokens and zero overseer wake-ups**.
4. **Scheduled / periodic deploys:**
   - Out of scope for APM's engine scheduler by design (#88, #189): a repository or host cron/GitHub Action that wants nightly deploys simply calls `apm-flow start deployer` on its own cadence.

---

## 9.6 State and history: run registry + `deployments.jsonl`

### Why both the run registry and `deployments.jsonl` are kept (with strict ownership)

We evaluated two storage models:
- *Ledger alone:* loses Paseo agent reconciliation, permission brokering, quota suspension, retry budgets, and run-sheet event timelines, or duplicates `runs/<run>.json` inside a second engine.
- *Run registry alone:* `runs/` holds short-lived execution attempts (pruned/rotated over time, keyed by `run`, including cancelled/re-asked turns) and cannot record external/CI deployments (`apm-flow deploy record`) or give an instant single-file scan of deployment history across months.

**Decision: Run registry owns live execution; `deployments.jsonl` owns durable deployment history — and the engine writes both.**

| Store | Path in `<stateDir>/` | Owns | Written by |
|---|---|---|---|
| **Run registry** | `runs/<run>.json` + `events.jsonl` | Active/recent `deployer` execution lifecycle (`queued` → `recorded` / `lost` / `suspended`), Paseo `agentId`, pending permissions, re-asks, retry count | Engine (`tick.mjs`, `broker.mjs`, `launcher.mjs`) |
| **Deployment ledger** | `deployments.jsonl` (+ `<stateDir>/deployments/<id>.md` for full report details) | Durable, host-local audit log of every deployment attempt and which commit is currently `Live` per target | Engine appends on `deployer` start (`running`) and terminal transition (`deployed` / `failed` / `needs-user` / `cancelled`); readers take the newest line per `id`. Plus `apm-flow deploy record` for external tools |

### `deployments.jsonl` v2 record format (adapted from #164)

One JSON object per line in `<stateDir>/deployments.jsonl`, appended under `<stateDir>/deployments.jsonl.lock` (a single `write` of the whole line, so a crash can only tear the last line, which the tolerant parser skips). Lines are never edited: an attempt is a `running` line followed by a terminal line with the same `id`, and every reader takes the newest line per `id`:

```json
{
  "v": 2,
  "id": "995f28f-20261208T001500Z",
  "repo": "acme/widgets",
  "target": "local",
  "sha": "995f28f4e2a1b08c3d7e6f5a4b3c2d1e0f9a8b7c",
  "ref": "main",
  "pr": 244,
  "issue": 241,
  "status": "deployed",
  "trigger": "merged:pr-244",
  "actor": "engine",
  "run": "9f31c08a4b12",
  "agentId": "ag_01JXYZ...",
  "provider": "agy",
  "model": "gemini-4-neon-medium",
  "startedAt": "2026-12-08T00:15:00.000Z",
  "endedAt": "2026-12-08T00:15:38.410Z",
  "summary": "Installed apm 0.7.27-995f28f, updated skills, and reloaded Paseo plugin",
  "links": ["http://127.0.0.1:6767"],
  "failure": null
}
```

- **Statuses (`DEPLOY_STATUSES`):** `"running"`, `"deployed"` (v1 #164's `"succeeded"` is accepted as an alias for `"deployed"` by `parseDeploymentLine` for backward tolerance), `"failed"`, `"needs-user"`, `"cancelled"`.
- **No orphaned `"running"` rows:** during every tick's reconcile/route pass, if the newest line per `id` in `deployments.jsonl` is `"running"` and its linked `run` in `runs/<run>.json` is now terminal (`lost`, `no_report`, `cancelled`, `failed`), the engine appends that attempt's terminal line (`status: "failed"` or `"cancelled"`, `endedAt`, `failure: run.note`) in the same pass.
- **Capturing non-engine merges as well:** `recordLandings()` emits `merged` events for engine-driven `lander` runs, while PRs merged manually on GitHub or via standalone `apm-polish-pr` have no `lander` run. Two mechanisms keep the **Deploy** view and triggers complete:
  1. `apm-flow deploy panel --json` always reads `git log --first-parent origin/<defaultBranch>` directly and joins matching `events.jsonl` `kind: "merged"` metadata when present, so *every* commit on `main` (manual, bot, or squash-merged outside APM) renders as a deployable card with its git subject, timestamp, and changed files (`git diff-tree`).
  2. When `deploy.onMerge.enabled` is true, `tickOnce` also tracks `lastSeenDefaultHead` in `deploy-state.json`: if `origin/<defaultBranch>` advances without a matching `lander` `merged` event (e.g. a maintainer clicked Merge on GitHub), the tick inspects the newly arrived first-parent commits and evaluates `deploy.onMerge.paths` on them too (initialized to current HEAD on first enable so historical commits never mass-trigger).
- **Deriving commit deployment status for the board (`apm-flow deploy panel --json`):**
  1. Build the ordered list of default-branch commits `[C_newest, …, C_oldest]` (up to `--limit`, default 30) from `git log --first-parent origin/<defaultBranch>` enriched by `events.jsonl` `kind: "merged"` records (`pr`, `issue`, `files`).
  2. Find `liveDeployment`: the newest record in `deployments.jsonl` for `target` with `status === "deployed"`. Its commit index in the first-parent history is `liveIdx`.
  3. Each commit `C_i` gets (first matching rule wins, in this order):
     - `Deploying` if an active `deployer` run targets `C_i.sha` on `target`;
     - else `Live` if `C_i.sha === liveDeployment.sha`;
     - else `Deployed earlier` if `liveIdx !== -1` and `i > liveIdx` (ancestor of `Live`; a later failed rollback attempt against it does not change this — the attempt still shows as `Failed` in History);
     - else `Failed` if the newest ledger entry for `C_i.sha` on `target` is `failed` or `needs-user`;
     - else `Undeployed` (no `Live` yet, or newer than `Live`).

### Board server contract (`shared/contracts.ts` & `server/deploy.ts`)

Respecting `test/plugin-boundary.test.ts`:
- `deployFeed` subscription (`apm.deploy.feed`, `{ repo, target? }`): polls `apm-flow deploy panel --json [--target <t>]` every 10 s while the `Deploy` view is open (3 s share cache, immediate push after `apm.deploy.start` or `runCancel`), plus a lightweight `deployAttention` field (`{ failed: boolean, waiting: boolean }`) inside `engine panel --json` so the toolbar `Deploy` badge costs **zero extra child processes** when on `Reviews` or `Tasks`.
- `deployStart` RPC (`apm.deploy.start`, `{ repo, sha, target?, pr?, issue? }`): validates `repo` via `checkRepo`, runs `apm-flow admit --role deployer --sha <sha>` + `apm-flow start deployer <sha> --by <login>`, nudges the engine host immediately, and returns `{ ok, queued, reasons }`.
- `deployDetail` RPC (`apm.deploy.detail`, `{ repo, id }`): returns the full markdown report (`<stateDir>/deployments/<id>.md` or `run.delivery.text`) when the maintainer opens a Deployment sheet.

---

## 9.7 Safety: single-flight per target, and upgrading the machine running workers

### 1. One deploy at a time per `{repo, target}`

Enforced in three places so races are impossible:
1. **`admit()` duplicate gate:** refuses any `deployer` job when a run with `role === "deployer"` and the same `target` is `queued`, `starting`, `running`, `waiting`, or `suspended`.
2. **State-directory target lock (`deploy-<target>.lock`):** acquired by the engine around `deployer` launch and finalized on terminal transition.
3. **UI commit-pinning & disablement:** while a target has a live `deployer` run, **Deploy** buttons for that target are disabled on the board (`"Deploy in progress"`), and confirming a deploy always pins the exact 40-char `<sha>`, never a moving branch ref.

### 2. What happens to running workers when a deploy upgrades *this* machine?

In v1, `.github/apm/pre-merge.md` solved self-upgrade safety with `apm-flow merge-lock acquire --fleet`, holding the merge before GitHub could merge the PR until every other agent finished. On 2026-12-06, one slow CI run on #98 blocked an approved PR (#163) from merging for over 30 minutes ([05 §5.4](05-delivery-plan.md#54-merge-and-deploy-decided-separate)).

In v2, PRs merge immediately without touching the machine. What happens when `deployer` upgrades the machine running APM itself?

First, inspect what running workers actually touch on disk and in memory:

| Component upgraded by `.github/apm/deploy.example.md` | Effect on already-running Paseo workers (`implementer`, `verifier`, `lander`) | Safe upgrade strategy |
|---|---|---|
| **1. Detached / primary checkout source files** | None on workers: every `implementer`, `verifier` and `lander` runs in its own isolated git worktree (`<worktreeDir>/issue-<n>` or Paseo worktree). | Never touch `<worktreeDir>/*`. Pack `apm-flow` in a scratch temp archive (`scripts/pack-main.mjs`). |
| **2. Installed skills (`~/.claude/skills`, `~/.gemini/config/skills`, …)** | Low risk: agents read `SKILL.md` once at the start of their phase; atomic per-file write during `skills update` prevents partial reads. | Write skill files atomically (temp + `renameSync`). Running workers finish with the prompt/skill they started with. |
| **3. Global `apm-flow` npm binary (`/opt/homebrew/bin/apm-flow`)** | Medium risk during the ~2 s `npm install -g <tgz>` window: a worker calling `apm-flow ci` or `apm-flow issue-state` mid-unpack could see `ENOENT`, or a schema-breaking CLI upgrade could reject an older state file. | Brief **graceful admission pause** (`apm-flow pause --reason "upgrading apm-flow to <sha>"`) during step 2–5 so no *new* worker launches mid-install, then `apm-flow resume`. Existing workers already running `npm test` or waiting on `apm-flow ci` (already loaded in Node's memory) continue uninterrupted! |
| **4. Paseo `apm` board plugin (`paseo plugin reload apm`)** | **Zero impact on Paseo agents!** Paseo agents are owned by the **Paseo daemon**, not by the `apm` plugin process (spike S1, `02-paseo-platform.md`). Reloading the `apm` plugin restarts `index.server.ts` (`engine-host.ts`), which simply reconnects on its next tick and reconciles every live agent from `runs/*.json` and Paseo `apm.run` labels! | **Reload last (step 8) — or let the engine post-hook reload after the deployer reports!** Wait — subtle self-kill hazard: if the `deployer` agent itself runs `paseo plugin reload apm`, does reloading the plugin kill the `deployer` agent? **No**, because the `deployer` is *also* a Paseo daemon agent, not a child process of `index.server.ts`! However, reloading `apm` mid-turn briefly restarts `engine broker --paseo` for ~1 s. Running `paseo plugin reload apm` as the **final command right before emitting the `apm-report` block** means zero subsequent tool calls need brokering, and the freshly reloaded `engine-host` collects the finished `deployer` report on its very first startup tick! |

**When a breaking change genuinely requires zero live workers (opt-in `--drain`):**
- By default, `apm-deploy` upgrades **live without waiting for in-flight workers** (only pausing *new* admissions for the ~15 s install window via `apm-flow pause` → `apm-flow resume`), because isolated worktrees, in-memory Node processes, and daemon-owned Paseo agents survive both `npm install -g` and `paseo plugin reload apm`.
- For rare breaking state-directory migrations, a target can set `deploy.targets.local.drainFirst: true` (or the maintainer clicks **Drain** first): the engine sets a graceful drain pause (`drain: true`), lets active runs finish naturally while PRs can still be reviewed, and admits the queued `deployer` run as soon as `activeNonDeployerRuns === 0` (exempting `deployer` from its own `drain-for-deploy` pause!). Neither merges nor reviews are ever held hostage by a fleet lock.

---

## 9.8 Visual mockups (Before and After)

Mockups follow `docs/design.md` §1 (Paseo light theme tokens, `system-ui` + `SFMono-Regular`/`Menlo`, 4-pt grid, 1px `border`, zero shadows, zero alpha tints) and are rendered at comparable desktop (`1280×800`) and mobile (`390×844`) viewports in `.apm/tmp/` and hosted on `pr-assets` in the draft PR description:

1. **Wide (`1280×800`) — Populated / Ready to deploy:**
   - *Before:* Current 4-segment toolbar (`Reviews | Tasks | Stats | APM`) on the APM Status panel — `merged` events exist only in raw `events.jsonl`, with no visibility into which commits are deployed and manual `.github/apm/post-merge.md` required.
   - *After:* 5-segment toolbar (`Reviews | Tasks | Deploy | Stats | APM`) with **Deploy** active: repository & `main` branch bar (`Live at 78d5795 · 2h ago · 2 newer merges`), two **Undeployed** commit cards above the `Live on local · 78d5795` divider (showing inline two-step `Deploy 995f28f` confirmation and changed-file summary), the **Live** card (`78d5795`) and older commits below, and the **History** audit table on the right.
2. **Wide (`1280×800`) — Active deployment & Failure recovery states:**
   - *Before:* APM Status **Runs** table has only `implementer`, `verifier`, `lander`, `planner`, `setup` — no deployment lifecycle, no commit-level live status, and no failure recovery tied to a commit.
   - *After:* **Deploy** view during an active `deployer` run (**Active deployment banner** with `Deployer` `Rocket` avatar, `Deploying 995f28f · running 42s`, **Open agent** / **Cancel**, commit card in **Deploying** state, other Deploy buttons disabled) alongside the **Failed** state (`statusDanger` outline, concise failure reason, and **Retry deploy**).
3. **Compact (`390×844`) — Mobile layout:**
   - *Before:* Mobile 4-segment toolbar with no deployment view or mobile trigger path.
   - *After:* Mobile 5-segment toolbar (`Reviews | Tasks | Deploy | Stats | APM`), `acme/widgets ⌄` picker + `Commits (2) | History` pills, compact `Live: 78d5795` strip, touch-sized (`44px`) commit cards with inline **Deploy** action.

---

## 9.9 Breakdown into S/M implementation slices

Once this design draft is accepted by the maintainer, the planner/implementer splits implementation into **seven `Size:S` / `Size:M` child issues** in dependency order (each independently testable and mergeable):

| # | Child issue title & scope | Area | Priority | Size | Depends on |
|---|---|---|---|---|---|
| **1** | **Config, role & report schema for `deployer` v2**: add `deployer` across `shared/agents.ts` (all 8 `AgentProvider` values incl. `muse`, + `Rocket` icon), `shared/config-schema.mjs` (`deploy.skill`, `deploy.checklist`, `deploy.template`, `deploy.targets`, `deploy.onMerge`), `providers.mjs` (`roles.deployer: "standard"`), `policy.mjs` (`deploy` policy & capability), `rules.mjs` (`KIT_RULES.deployer`), `manifest.mjs`, and `report.mjs` (`ROUTES.deployer`: `deployed` / `failed` / `needs-user` with `sha`, `target`, `links`, `failure`; regenerate `report.schema.json` & `workflow/spec/report.md`). | `Area:Kit` | `Priority:P1` | `Size:M` | — |
| **2** | **Deployment ledger (`deployments.jsonl`) and `apm-flow deploy list|record|panel`**: add `shared/deployments.mjs` (+ `.d.mts`) tolerant v2 JSONL parser/sorter, `workflow/lib/deploy.mjs` atomic writer and commit-status joiner (`events.jsonl` `merged` + `git log --first-parent` + `deployments.jsonl` + `runs/`), CLI commands `apm-flow deploy list [--target] [--json]`, `deploy record` (external escape hatch), and `deploy panel --json`, plus unit tests. | `Area:Kit` | `Priority:P1` | `Size:M` | #1 |
| **3** | **Engine `deployer` execution, `start deployer`, and `onMerge` triggers**: wire `deployer` into `admit.mjs` (per-`{repo, target}` single-flight duplicate gate, `DEFAULT_CAPACITY.deployer = 1`), `launcher.mjs` (`detached` `deploy-<target>` worktree vs `primary` checkout, `deployTask` prompt, `apm-flow start deployer [<sha>] [--target]`), `publisher.mjs` (finalize `deployments.jsonl` & `<state>/deployments/<id>.md` without posting comments on closed PRs), `tick.mjs` (`stopClosedWork` exemption, orphaned-running ledger reconciliation, and `deployJobsFor` path-glob matching + queued auto-deploy coalescing). | `Area:Kit` | `Priority:P1` | `Size:M` | #1, #2 |
| **4** | **`apm-deploy` skill, `init` checklist seeding, and `.github/apm/deploy.example.md`**: author `skills/apm-deploy/SKILL.md` and `workflow/templates/deploy.md`, teach `apm-flow init` and `migrate` to seed git-ignored `.github/apm/deploy.md`, and convert APM's own `.github/apm/post-merge.md` into `.github/apm/deploy.example.md` (with `<sha>` packing, path skips, brief `pause`/`resume` around global binary install, and final `paseo plugin reload apm`). | `Area:Kit` | `Priority:P1` | `Size:S` | #3 |
| **5** | **Board server contracts & RPCs for Deploy**: add `deployFeed`, `deployStart`, and `deployDetail` contracts in `shared/contracts.ts` (plus `deployAttention` in `EngineStatus`), implement `server/deploy.ts` calling bundled `apm-flow deploy panel --json` and `start deployer --by <login>` with 3 s caching and immediate engine nudge, and cover with fake-runner server tests (`test/deploy-server.test.ts`, `test/plugin-boundary.test.ts`). | `Area:Board` | `Priority:P1` | `Size:S` | #2, #3 |
| **6** | **Board `Deploy` view (wide & compact) and Deployment sheet**: add `client/Deploy.tsx` and the `Deploy` toolbar segment in `client/Screen.tsx` (repository/branch/target header, `Current live` strip, `Active deployment` banner with **Open agent** / **Cancel**, merged-commit cards with `Live` divider, changed-file expansion, 5 s commit-pinned `Deploy <sha>` confirmation and `Roll back…` modal, `History` table, `DeploymentSheet`, and compact `Commits | History` layout) + `client/Deploy` tests and `docs/design.md` §10. | `Area:Board` | `Priority:P1` | `Size:M` | #5 |
| **7** | **Specs, docs, stats & end-to-end acceptance test**: add `deployer` to `shared/stats-view.mjs` & `workflow/lib/stats.mjs`, add `deploy` settings group in `client/ApmSettings.tsx`, write `docs/deploy.md` and update `workflow/spec/{engine,landing,config,permissions}.md`, `CHANGELOG.md`, and an end-to-end acceptance test covering `lander done` → `merged` event → path-matched `deployer` run → `deployed` ledger & board panel state. | `Area:Kit`, `Area:Board` | `Priority:P2` | `Size:S` | #4, #6 |

---

## 9.10 What is not in scope

- **Built-in cron / periodic deploy scheduler:** repositories that deploy on a wall-clock schedule trigger `apm-flow start deployer` from their own cron or CI workflow (#88, #189).
- **Multi-stage release pipelines / canary traffic shifting / automatic rollback heuristics:** APM executes, tracks, and audits single commit-pinned deployments per target and lets the maintainer redeploy or roll back to an earlier commit explicitly.
- **Writing deployment statuses back to GitHub Deployments API or closed PR comments:** deployments are host- or environment-local (a single GitHub repository may be deployed independently on two developer machines); `deployments.jsonl` and the Paseo board are the source of truth.
