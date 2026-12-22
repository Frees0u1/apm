# 6. Status panel: design exploration

> **Historical: superseded by [architecture-v3](../architecture-v3/README.md).** This page is a v2 design record. The current text is in [workflow/spec/](../../workflow/spec/).

Status: **implemented** (W7, 2026-12-06; what the board does is in [docs/design.md section 9](../design.md#9-the-apm-panel-architecture-v2)). This replaces the v1 Overseer sheet with an **APM status panel** that has two tabs, **Status** and **Settings**. It is the board side of [3. Lifecycle architecture](03-lifecycle-architecture.md) and [4. Config and runtime state](04-config-and-runtime-state.md). Figma: see the link in [README](README.md#status-panel-figma).

It keeps the board's existing visual system ([docs/design.md](../design.md) section 1): Paseo's 11 theme tokens, the host type scale (12/13/14/16/20, weights 500 and 600), the 4-point grid, radii 4/6/8/12/16, wide ≥ 600 and compact < 600, no shadows, no alpha tints, and status never told by color alone. No new visual direction is introduced.

## 6.1 Six lines

1. **User and task.** The maintainer, on the desktop Paseo app (wide is the main viewport; compact on the phone), checks one repository's delivery loop several times an hour. They answer five questions: *is it running, in what mode, what is it doing, what waits on me, what did I tell it*. Once in a while they change the mode.
2. **Lead element and main action per state.**
   - Status tab: the **Waits on you** inbox. Main action: answer the top item (approve a permission, pick a decision option, open the PR).
   - Settings tab: the **active profile**. Main action: switch profile.
   - Everything else is secondary: quiet buttons, rows that open a sheet, links out.
3. **Baseline and departures.**
   - Baseline: the board's own patterns. Lanes per repository, the overseer chip, `surface1` groups with 44-high rows (Stats 8.2, Settings 2.4.2), the host `Modal` and confirm-in-place.
   - Departure 1: the sheet becomes a **full view** with tabs. The content no longer fits a 560-wide read-only sheet, and the maintainer now acts on it.
   - Departure 2: **source badges** next to config values. This is a pattern the board does not have yet; it comes from the four config layers.
4. **Direction.** A calm operations panel. One short status line at the top, then "waits on you" as the only loud block. Everything else reads like the Stats tables: dense, aligned, tabular numbers, no charts.
5. **Type, color, visuals.**
   - Type: host `system-ui`, monospace only for run ids, SHAs, paths and commands.
   - Colors: Paseo tokens only. Status colors appear only as text, icons and 1px outlines: `statusDanger` for lost, failed and errors; `statusWarning` for paused, waiting and expiring soon; `statusSuccess` for healthy.
   - Run states reuse the state families of `client/tint.ts` (1.1.1) as tones on the state pill, so a run that is `waiting` on the maintainer reads in the same red family as a Blocked issue.
   - Nothing is decorative: no images and no illustrations. The visuals are the agent avatars (2.6) and the quota meters.
6. **Motion and states.** As the board today (section 3): a 150 ms fade when a row appears or leaves, and no motion for reduced-motion users. States covered: loading, healthy, engine error, overseer missing, quota paused, a lost run, a pending permission, empty inbox, saving and failed save.

## 6.2 Where it lives

- **Entry points.**
  - The **lane chip** (7.3) becomes the *engine chip*: `[icon] Running · codebuddy-only | 3 runs · 2 wait`. Pressing it opens the panel on that repository.
  - A fourth toolbar segment, **APM**, opens the panel on the first repository, with a repository picker as in Stats (8.2).
- **Panel layout.**
  - Wide: a full view, max width 1120, two columns on Status.
  - Compact: a full screen with the tab pills under the toolbar.
- **Tabs.** `Status | Settings`, as a segmented control in the toolbar style.
  - The board's own gear button stays as it is (repositories, gh). It is renamed **Board settings** in its title, so it cannot be confused with the **Settings** tab, which holds the repository's run configuration.
- **Scope.** One repository at a time, because each repository has its own engine instance (decision in 5.4), profile set and state.

## 6.3 Status tab

Order is by urgency, top to bottom (wide: left column 2/3, right column 1/3).

**Header (full width), one line:**

- the engine state word with its icon: Running, Paused, Stopped, Error or Not set up;
- the detail line: `tick 12 s ago · overseer idle · 0 need attention` (the Figma frame also shows the overseer's model, the Paseo version and an `Updated 12 s ago` stamp; the panel read has neither the model nor the Paseo version, so the board leaves them out);
- the **profile chip** (`codebuddy-only · 2 overrides`), which jumps to Settings;
- quiet actions: Pause all / Resume, and Open overseer.

A failed preflight adds a warning row under the header (`statusWarning` 1px outline): "Hook path missing in ~/.claude/settings.json · Fix: apm-flow hooks install …".

**Left column:**

1. **Waits on you** (the lead element). One row per item, newest-urgent first. Every row has an icon, one sentence and its action.
   - *Decision* (`HelpCircle`): a recovery question for a lost or failed run. Actions are **Resume** (reuse the prior session when recoverable), **Restart** (fresh agent), and **Open chat** when the run has an agent conversation. Recovery actions do not change issue or PR labels.
   - *Permission* (`ShieldQuestion`): "#98 implementer (codebuddy) asks to run `npm view puppeteer version`." Actions: Deny, Allow once, Always allow. Always allow writes a grant to the repository's `permissions.yml` (4.3), which applies under every profile; the button's confirmation says "Allowed for implementer in all profiles". The row leaves once the agent no longer lists the request (answered in Paseo itself, or its turn cancelled).
   - *Review* (`Eye`): "PR #166 Verdict:Pass at a3f9c1e · waits for your approval." Action: Open in Reviews.
   - *No verdict* (`CircleDashed`): "PR #144 has no verdict and no verifier. The engine starts one at the next free slot." Action: Start now (ticks the engine; disabled while every verifier slot is busy).
   - Empty: "Nothing waits on you." in 13 muted, and the block shrinks to one line.
2. **Runs**: a table like Stats By role.
   - Columns: agent avatar (2.6), role and target (`verifier · PR #144`), provider and model, a **state pill**, age, started by (`engine`, `overseer d-17`, `you`).
   - State pills, word plus icon: `running`, `waiting on you` (red family, as the Figma frame), `lost` (`statusDanger` outline), `no report` (`statusDanger`), `ended` and `published` (muted).
   - Filter pills: Active, Needs attention, All (24 h).
   - Row press opens the run sheet: timeline of states, delivery source, log or conversation link, and Retry / Cancel / Open conversation. Cancel is offered only while the run works (queued, starting, running, waiting); an ended run is left to deliver its report.

**Right column:**

3. **Providers.** One block per provider in the active profile, plus any provider with running agents.
   - Content: the name, `allowed`, `not in profile` (warning when agents still run on it), `paused` or `paused · quota` (the engine's quota pause, or usage from Paseo over the quota gate admission applies), quota windows as thin meters with the percentage and reset time (`5h 41% · resets 17:20`), and for a provider over its gate `Pause threshold 90% · resumes 17:20`.
   - Action: Pause provider / Resume. (Integration with W6: there is no Resume early; the engine lifts its own quota pause when usage from Paseo is under the threshold again.)
4. **Runtime.** Pauses, holds, deferrals and rules, each with reason, author and expiry (`until 18:00`, `until labelled Size:*`).
   - Actions: Release, Extend, Done (a rule; the same `runtime rm` as Release). Expired entries are shown for 10 minutes, struck through, then dropped.
5. **Capacity**: one row per role (`implementer 2/3`), a live override of the role's capacity marked as in the Figma frame (`override → 1 until 18:00`), and Change, linking to the setting.

**States of the header:**

| State | Icon, color | Line | Extra |
|---|---|---|---|
| Running | `Activity`, success | `tick 12 s ago · overseer idle` | — |
| Paused (maintainer) | `CirclePause`, warning | `paused by you until 18:00` | Resume |
| Paused (quota) | `CirclePause`, warning | `quota: claude 5h 92% · resumes 17:20`: every allowed provider is paused or out for quota (the engine's quota pause, or over its gate), at least one for quota | — |
| Stopped | `CircleStop`, muted | `dispatch stopped by you` | Resume |
| Engine error | `AlertCircle`, danger | `last tick failed 3 min ago: GitHub 502` | Retry now, Open log; the rest stays visible with a "stale since …" note |
| Overseer missing | `UserX`, warning | `no overseer agent · 2 decisions wait` | Start overseer (creates the Paseo agent on the profile's model) |
| Not set up | `CircleHelp`, muted | `no APM engine for this repository on this host` | Set up (runs `apm-flow setup` guidance) |

## 6.4 Settings tab

**Profile bar (top):**

- the active profile name, the template it was created from (`from balanced`) and a **switch** control listing local profiles and recommended templates (templates show "Create from template");
- buttons: New profile, Diff, Suggest as template (exports the profile and opens the PR flow).
- Switching shows a confirm card with the diff, then takes effect at the next tick. A toast says "Switched to frugal · takes effect within 30 s".

**Overrides strip:** active temporary overrides, each as a chip: `capacity.implementer = 1 · until 18:00 · by you · land one at a time ✕`.

**Effective config**, grouped `surface1` cards, one row per value:

- **Groups:** Providers and policy · Roles and models · Capacity · Quota · Review · Permissions · Engine and notify.
  - The Permissions group lists the grants (badge `grant · all profiles`), each with Revoke, under the role policies of the active profile.
- **Each row:** label, value (an editable control), a **source badge** and a row menu.
  - Badge forms: `kit`, `repo`, `profile: codebuddy-only`, `grant · all profiles`, `override · until 18:00`. Badges are 12/500 on `surface2`, radius 4; an override badge has a `statusWarning` 1px outline.
  - Row menu: *Change in profile*, *Override for a while…* (duration 1 h / 2 h / until tomorrow 09:00 / custom, plus a reason), *Reset to base*, *Explain* (shows the chain of values from `config explain`).
- **Repository facts** (labels, maintainers, commands) are shown read-only in a last group, *From the repository*, with "Change by PR" as the only action. Committed files are never written from the board.

**Saving:** edits collect in a sticky footer: `3 changes to codebuddy-only · Review and save`. Review opens the confirm dialog:

- one row per change, old → new, with the layer it writes to;
- validation errors inline, from the shared schema;
- Cancel and Save. Save is `accent` and disabled while errors exist.
- A successful save shows the toast "Saved to codebuddy-only". A failed save shows an inline error with Retry; nothing is half-written, because `ConfigStore` writes atomically.

## 6.5 Compact

- Toolbar segment `APM`, then the tab pills `Status | Settings` (32 high, 44 hit area).
- **Status:** the header becomes two lines, the inbox comes first, and Runs becomes two-line rows (`verifier · PR #144` + state pill / `codebuddy · 18 m · engine`). Providers and Runtime follow as collapsible sections.
- **Settings:** the profile bar becomes a picker row, groups are full-width cards, and the source badge moves under the value. The footer stays sticky above the home indicator.
- The confirm dialog is a bottom sheet.

## 6.6 Data and contracts

| UI | Source (after architecture v2) | Contract (new in `shared/contracts.ts`) |
|---|---|---|
| Header, health | `engine.json`, `overseer.json`, preflight cache | `apm.engine.status` subscription |
| Waits on you | `decisions/`, Paseo `pendingPermissions`, snapshot (PRs without verdict, approved PRs) | `apm.inbox` subscription; `apm.decide`, `apm.permission.respond` RPCs |
| Runs | `runs/*.json`, Paseo agent status | `apm.runs` subscription; `apm.run.retry`, `apm.run.cancel` |
| Providers | `usage.json` (usage from Paseo) and its gate, provider pauses (the engine's quota pauses among them), active profile | part of `apm.engine.status`; `apm.provider.pause` |
| Runtime | `runtime.json` | `apm.runtime` subscription; `apm.runtime.release` (also Done on a rule), `.extend` |
| Profile, effective config with sources | `ConfigStore.effective({sources: true})` | `apm.config.get`; `apm.profile.use`, `apm.profile.save`, `apm.override.add`, `apm.config.explain` |

Every write RPC checks the repository is selected in board settings (`checkRepo`, as today), validates with the shared schema, writes through `ConfigStore` or the engine, and appends an event with the maintainer's gh login.

The plugin bundle cannot import the engine or `ConfigStore` (`test/plugin-boundary.test.ts`), so the server reads and writes through the bundled `apm-flow` in the checkout (`engine panel --json`, `config --sources --json`, and the CLI's write commands), as [docs/design.md 9.5](../design.md#95-data) records. The cost: every lane's engine chip keeps `apm.engine.status` open, so while the board is open it runs `engine panel` about every 10 s per repository, not only while the panel is open. The read is files only (no GitHub call, no quota probe).

## 6.7 Decisions (maintainer, 2026-12-06)

1. **Entry.** Both: the engine chip on each lane and the fourth toolbar segment `APM` with a repository picker.
2. **Answering permissions from the board.** "Always allow" applies to every profile: it writes a grant to the repository's local `permissions.yml`, not into the active profile (4.3, 3.6).
3. **Overseer start button.** The board creates the overseer agent itself ("Start overseer" in the Overseer missing header). Since W6 the engine creates and briefs the overseer agent while a decision is open, so the button ticks the engine to do it now.
4. **Dark theme.** No dark frames. The implementation derives dark from the Paseo tokens and `client/tint.ts`, as the board does today.
