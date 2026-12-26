# The Paseo board in detail

The board shows the APM delivery pipeline. It comes with the APM plugin for [Paseo](https://paseo.sh), which also runs the engine: APM needs Paseo today, and a standalone version is planned. You can follow the work from the terminal and review changes directly in GitHub without opening the board. See [installation](../README.md#quick-start) and the [plugin overview](../OVERVIEW.md).

The plugin shows one repository at a time, chosen in the title, with its engine status, issues grouped by state label, a **For you** view (**Needs you**, **In flight** and **Recently merged**) with a facts-only review sheet, commit-pinned approve and design accept, an agent **Stats** view, a **Docs** view that reads the repository's Markdown files, and **New request**—all using your own `gh` login.

The text of the board comes from language catalogs ([Board i18n](development.md#board-i18n)).

## Screenshots

The screenshots use fixture data from `npm run screenshots` ([Development](development.md)). The tabs are in this order: For you, Agents, Tasks, Stats, Docs, APM.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/board-tasks-dark.png">
  <img alt="Tasks board showing issues grouped by state" src="assets/board-tasks-light.png">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/board-reviews-dark.png">
  <img alt="For you view with the Needs you list on top and pull requests grouped by what they wait for" src="assets/board-reviews-light.png">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/board-apm-dark.png">
  <img alt="APM view with the engine panel, supervisor mode, Non-blocking mode and holds" src="assets/board-apm-light.png">
</picture>

![Agents tab with each work item on a lane through the stations and the engine status](assets/board-agents-live.png)

![Agents tab in Lite mode with the run slots of each role](assets/board-agents-lite.png)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/board-stats-dark.png">
  <img alt="Stats view with delivery tiles, cost, tokens and the permission request flow" src="assets/board-stats-light.png">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/board-notifications-dark.png">
  <img alt="Notifications page with the channel of each event and the notification history" src="assets/board-notifications-light.png">
</picture>

## Feature map

Every view and control in the client has one shared name written `View › Name` (for example `Review sheet › Approve`). Skills, issues, PRs, and Before/After screenshots use these names so changes can name the exact feature touched. The full list is in [board-feature-map.md](board-feature-map.md), generated from `scripts/feature-map/map.mjs`.

Each entry maps one site found by `scripts/feature-map/scan.mjs`: the opening tag of a `Btn`, `IconButton`, `Press`, `Pressable`, `Switch`, `TextInput`, `SettingInput`, `PickRow`, `MoreLink`, `Tabs`, `Segmented`, `AnchoredMenu`, or `Sheet` in `client/*.tsx` (excluding `kit.tsx`), identified by file, component, and accessible name (`a11y`, `accessibilityLabel`, `label`, `title`, or `placeholder`; for template literals, the text before the first `${`). `test/board-feature-map.test.mjs` fails when a site is missing from the map, an entry matches no site, two entries share a name, or `docs/board-feature-map.md` is out of date.

To add a feature:

1. Give the new control an accessible name.
2. Add an entry to its component's group in `scripts/feature-map/map.mjs`.
3. Run `node scripts/feature-map/render.mjs` and commit the map and doc together.

## Using the board

### Content width

The board uses two content widths. Each width has one left edge rule. The values are `contentWidth` in `client/tokens.ts`.

| Width | Left edge | Tabs and pages |
|---|---|---|
| Full width | The toolbar edge: 16 px on wide screens, 12 px on a phone | For you, Tasks, Agents › Full flow (the title row, the control booth, the error banner and the Issue history footer), the Docs split view, and the Agents title row in both modes. On a phone the production line itself uses the full screen width, with the station column at the left side of the screen. |
| One centred column, at most 960 px | Centred. At 1280 px wide the column starts at 160 px | APM, Agents › Lite (the Runs panel), Stats, the Docs loading and empty states, Settings, About, Live updates, Notifications, and the APM configuration page |

The headers, the sticky save bars, and the loading and error states of the centred pages use the same 960 px column. In the Docs split view, the file text has a reading width of at most 760 px. Some small parts keep their own limits. The first-run card and the setting fields are at most 420 px wide. The error banner of a Tasks lane is at most 720 px wide.

The Agents title row is the same in **Full flow** and **Lite**. The row is full width. The **Agents** heading is at the toolbar edge, and the mode switch is immediately to its right. The row has the same padding and minimum height in the two modes, and the switch has one height. Thus a mode change does not move the heading or the switch. In Full flow the right end of the row shows the **Live** tag and the **Full screen** button. On a phone narrower than about 385 px, the tag label can become shorter, with an ellipsis. On a phone narrower than about 340 px, the tag and the **Full screen** button move to a second line below the heading and the switch. The heading and the switch stay where they are in Lite.

### Supervisor outbox and APM panel

The title names the repository the board shows. With several repositories it is a button: press it to pick another from the list. The list shows no counts and the title shows no dot: the board reads only the selected repository. For you (with **Needs you** and **In flight**), Tasks, APM, Stats, the Requests chip and list, and the APM configuration page all show that one repository. A switch of repository changes all of them together. Your choice is remembered, and each open board keeps its own. A link or notification that names a configured repository selects it first. The list of repositories stays in Settings.

**Reads by tab.** Every tab keeps three reads of the selected repository open: the engine status (the Supervisor outbox), the inbox (the engine chip, the Tasks cards and the answered cards) and the For you model (`apm.for-you`: Needs you and the For you badge). The For you model keeps the server's PR list fresh while the board is open: at most one PR list read per 60 s for each repository, shared with the board's PR list. For you and Tasks also open the live runs and the runtime holds of the selected repository. They close these reads when you open another tab. Agents opens its own engine reads: Full flow reads the line and the issues list (the state of each issue and the dispatch order of the planned lanes, the same read as Tasks), and Lite reads the live runs, the runtime holds and the Runs sections. Stats, Docs and Settings open no run or runtime read. The webhook status has one shared read with one 10-second interval. Live updates, Recent activity and the Agents live marker use it.

**Subscription heartbeat.** On every board subscription, the server sends a heartbeat (`heartbeatEvent()` of `shared/heartbeat.ts`) every `HEARTBEAT_MS` (15 s), also with no data change. The server starts the heartbeat only after the subscription opens. The server stops the heartbeat when the subscriber leaves. A heartbeat does not change the data events: the server still does not send an equal data event twice. The event schema of each subscription in `shared/contracts.ts` accepts the heartbeat (`withHeartbeat`). `test/board-heartbeat.test.ts` fails for a subscription whose event schema has no `withHeartbeat`.

**Subscription recovery.** Every board subscription goes through `useBoardSubscription` (`client/board-subscription.ts`). A lint rule refuses a direct `useSubscription` import outside that file. When a subscription closes or fails, the hook subscribes again with exponential backoff from 1 s up to a 30 s cap. The hook keeps the `closed` or `error` status until the new subscription opens or delivers, so error banners do not blink during retries. A real event resets the backoff. The hook drops each heartbeat before the caller's handler and does not reset the backoff on a heartbeat. Once a feed delivers a heartbeat, silence for 2 × `HEARTBEAT_MS` (30 s) starts a new subscription with no error. The hook never counts a feed with no heartbeat yet as dead. The hook also subscribes again at once when a host from `useHosts()` returns online or when the caller calls `retry()`. If no first real event arrives within 15 s (`STALL_MS`), `stalled` becomes `true`. For notification-only feeds such as `apm.line.changed`, opening the subscription clears `stalled` so a quiet live feed does not report a stall. A feed that cannot start, for example because the repository is not in the settings, closes with its error. The hook then subscribes again with backoff. The server handlers of all feeds share one helper, `feedHandler` in `server/apm.ts`. The helper keeps a started feed open until the subscriber leaves.

**Loading.** One rule applies to each view that waits on a subscription (`client/feed-gate.ts` and `client/FeedGate.tsx`). The rule has three states:

- **Loading.** The first event has not arrived. The view shows its skeleton.
- **Failed.** The feed has no data, and it failed, closed, or stalled (no first event in 15 s). The view shows an inline error and a **Retry** button in place of the skeleton. A stall says `No answer yet`. **Retry** starts a new subscription, and the view shows its skeleton again.
- **Data.** An event arrived. The view shows the data. An event that arrives after the stall also replaces the error. No **Retry** is necessary.

The views and their feeds:

| View | Feed |
|---|---|
| Needs you | `apm.for-you` |
| Providers | `apm.engine.status` and `apm.runtime` |
| APM Engine panel | `apm.engine.status` |
| Runtime | `apm.runtime` |
| Runs (Agents › Lite) | `apm.runs` and `apm.engine.status` |
| Tasks | `apm.runs` and `apm.runtime` |
| Agents line | `apm.line.changed` |
| Rich sidebar and title with multiple repositories | `apm.sidebar` |
| Requests list | `apm.requests` |

Tasks shows one error row with **Retry** above the columns, and the board stays usable. The Agents line shows `Live updates stopped` with **Retry** and keeps the line on screen. The rich sidebar shows **Unavailable** and a **Retry** row. Runs needs the engine panel in the status event. When the panel read failed, or this host has no checkout of the repository, Runs shows `Couldn't show the runs:` and the reason, with no skeleton. An error text shows only the reason, without the transport wrapper (`Request failed: … requestType=…`).

The toolbar shows the **Outbox** for that repository. It has no status for live updates, quota or the engine; the engine state is in the APM panel, and what waits on you is in the For you badge. Press **Outbox** (an icon on a phone) to open a sheet with the messages the supervisor sent you with `apm-flow supervisor say`, newest first. Each message shows its age, who sent it and its **Now**, **Stuck** and **Needs you** parts in full. The engine keeps the newest 50. With no message the sheet says `No messages from the supervisor`. The outbox has no unread count, and a message opens nothing.

In **Requests**, a failed request has **Clear**, **Edit** and **Retry**. **Clear** removes that one failed request from the list for good. It files nothing on GitHub and changes no issue. On a phone the Requests button shows `1 failed` in words when a request failed.

Press the toolbar's **APM** segment to open the APM panel ([design.md section 9](design.md#9-the-apm-panel-architecture-v2)). It shows one repository at a time with:

- **Engine:** State and last tick, then interactive controls ahead of secondary static facts. The panel shows each engine fact as one short chip, not as a sentence. A fact that needs action has the warning tone. Examples are `Maintainer`, `Until 08:39`, `claude 5h 92%`, `Resumes 17:20`, `2 need attention` and a slow tick. An error has the danger tone. A normal fact, for example the tick age, has the muted tone. The state word and the Supervisor mode switch show their own facts. No chip repeats them. The full sentence is the accessible label of the chip row. On a phone, the panel hides muted chips when a chip with another tone remains. The controls are the on/off menu (**No new work**, **Drain**, **Stop now** with live-agent confirmation, **Resume**), **Retry now**, **Start supervisor**, **Open supervisor**, **Supervisor** mode switch (`idle`, `copilot`, `autopilot`), and **Non-blocking** mode toggle and wait-threshold input (`1m` to `5h`, default `15m`). At wide size, the Non-blocking controls fit on one horizontal row. The Non-blocking row shows the mode, so the header has no Non-blocking chip. The **Quiet** row shows the end time and the reason as a chip. Compact one-line key-value rows below the controls show Host, GitHub rate limit, active Profile (opens the APM configuration page), and **Supervisor provider**. The balancer can pick the provider of the supervisor agent that the engine creates. The engine can also fall back to another provider (the balancer can be off). In both cases the **Supervisor provider** row shows the provider and a muted headroom chip, for example `62% headroom`. If the reason has another format, the row shows the reason text. On a phone, one **Details** row folds Host, GitHub, Profile and Supervisor provider. Press it to open or close them. A rate-limited GitHub row stays visible. The wide layout shows all rows. When the last tick took longer than `engine.slowTickSeconds`, a warning chip names it in English, for example `last tick took 41 s (limit 30 s)`. The accessible label of the chip row (the header line) uses the board language for that alert. When a panel from an older engine has no alert message, the header line also shows the English text. The engine state does not change. Engine errors and failed preflight checks appear as banners above the columns.
- **Outside-APM PRs handed back but blocked:** A PR on a non-agent branch in `PendingReview` with a merge conflict or red checks appears under **Needs you** with who acts (nobody syncs or fixes it for you) and a decision card: "I'll update the branch" or "Close the PR".
- **A merged stage waiting for acceptance:** An issue in `PendingReview` with no PR and nothing running, whose stage PR merged with `Refs #n`, gets a decision card: **Accept, start the next stage** (moves it to `Ready`; a planner plans the next stage), **Keep waiting** (asks again in 7 days) or **Close the issue**.
- **A handed-back PR with no agent:** When a PR that APM never started an implementer for (for example one you wrote in Manual mode and handed back) gets a verifier fail, red CI, conflict or feedback, no agent starts. A decision card lists the waiting events: **Start a new agent** (a new agent takes them on its next turn) or **I do it myself** (adds `Manual` and drops the events). `apm-flow start implementer` starts an agent without a card.
- **Runtime** lists active pauses, holds, deferrals and rules.
- **Supervisor, Recent activity:** The supervisor's plain-language status (**Now**, **Stuck**, **Needs you**, from `apm-flow supervisor say`) and watch facts. Each row opens on a press to show its full text and details. A second press closes the row. Recent activity shows the newest webhook deliveries when Live updates is on.

**Agents line RPCs.** The board server reads the Agents line through two typed RPCs and one subscription. The line is live only: the board has no replay. Each RPC reads an activity projection in the state directory of the repository, in the process of the server. The live line reads the self-contained `line/hot.json`, and the brief reads the v3 manifest `line/activity.json` and its shards under `line/shards/`. The server parses each file once for each manifest or hot-file identity and starts no CLI process. If the projection is missing, invalid, older or newer, if a shard is missing or invalid, if the state directory is of a newer layout than the plugin reads, or if the fold throws on the file, the RPC runs the read-only `apm-flow engine line` in the checkout for that read. The RPCs parse the result with the schemas in `shared/agents-line.ts`. The result shows the line as of the last tick. A repository that is not in the board settings is refused. A CLI error, for example a bad issue number, goes to the caller. The **Agents** tab reads them (see "Agents tab").
- `apm.line.changed` is a subscription that takes `repo`. The server sends `{ repo, at }` each time the projection file changes: when a tick ends, and in the `PUSH_MS` check for a rebuild between ticks. When the feed opens, it sends one event only if the last read served an older projection than the file now holds. The tab also reads again each time the feed becomes live again after a loss, and once more when a push arrives while a read is running.
- `apm.line.at` takes `repo`. It returns the line now, at the server's clock (`LineData`), with `at`, `range` and `truncated`.
- `apm.line.brief` takes `repo` and `issue`. It returns the brief of one item: `{ issue, entries, durations, range, truncated }`. The entries are the runs of the item and the events between them, oldest first. The call maps to `engine line --brief --issue <n>`. It also reads an issue with no crate on the live line, for example one that closed before the last day. Some entries tell why a step happened (spec: `workflow/spec/engine.md`, The brief, Why). All these fields are optional:
  - A `rework` entry has `reason` (`conflict` or `merge-refused`) and `count`. The brief shows one entry for each PR, head and reason. Its text adds ` ×<count>` when the count is more than 1.
  - `actor: "engine"` marks the steps of the engine: `rework`, `handover`, `merge.*` and `merged`.
  - A run entry has `slotWait` (`{ ms, busy }`) when the run was queued more than 1 min after the item was ready, while runs of the same role on the `busy` issues were live. A wait on the maintainer (a verifier pass, a `needs-user` report or a `design-review` report) is not a slot wait.
  - An implementer run after the first has `cause`: `rework`, `review-fix` or `verify-fix`.
  - A reviewer or verifier run has `stale: true` when it reported a head that the item had already replaced with a newer reported head when the run started. A head that no run reported, for example a push by a person, is never stale.

**Settings** (the gear) holds the preferences of this host: repositories, sidebar, language, notifications, web board, the default drafting agent, then `gh` account and live updates. The **Language** group has one row. Press it to pick the board language from the list. Each language shows by its own name (English, 简体中文). The choice saves at once, outside **Save** and **Discard**. The board changes language with no reload, and the choice stays after a reload. The default is English. The same choice sets `report.language` for every repository on this host. A language that you set in a profile or a runtime override still wins. What belongs to one repository is not in Settings. The checkout path is in **Stats** ([Agent statistics](#agent-statistics)). The run configuration is on the **APM configuration page**: press the **Profile** row of the Engine panel, or **Change** in a role of Runs (Agents › Lite). The page shows the active profile, overrides, effective values with layer provenance, Explain, and grants. The `submit.language` row is editable: a save writes the value to the active profile of the repository, and the example file keeps the repository default. It has a **Back** control. With unsaved profile edits, **Back**, a switch to another view, **Settings**, another repository, or a link or notification that moves the board first asks **Discard N changes?**. Supervisor mode is set only in the Engine header. The **About** button beside the Settings heading opens a read-only view of what is in effect on this host. It has four groups: **GitHub** (the account and the `gh` command), **Live updates** (on or off, the listener address, the delivery state, and whether a secret and a Payload URL are set), **Repository** (for each board repository, the checkout found and how, and the workflow file) and **APM** (the version of the board plugin and its bundled `apm-flow`, and the web board listener state). Each value has a badge for its source: **Default**, **Detected** or **Set by you**. A problem shows beside its value with one button that opens the flow that repairs it: **Fix in Settings** (GitHub or Web board), **Open Live updates** or **Set in Stats** (no checkout). Each group is read on its own, so a failed read shows its own error with **Retry** and the other groups still show. **Copy diagnostics** copies a text you can paste in public. The server builds it from an allowlist: a path shows as found or not found, a custom listener address as `custom`, the secret and the Payload URL as set or not set, and an error text has its home paths, hostnames, local addresses and tokens removed. The About read never returns the secret, only whether one is set. Below the groups About shows each repository's workflow (file, states, unblock target, self-approval, verdict pattern, issue formats, where new requests land, and the effective issue language: the `submit.language` of the profile or override when the board has a checkout, else the value in the example file) and, for the selected repository, the values its shared config sets (**From the repository**, each with a source badge; change them by PR). About reuses the workflow files and the issue formats that the server read in the last 60 seconds, so opening it again makes no GitHub call. **Refresh** in the About heading, and **Refresh** in the toolbar on Settings and About, read the workflow files, the issue formats, the diagnostics and the repository values again from GitHub. The last group, **Tab opens**, shows how long each recent tab open took (see [Tab opens](#tab-opens)). **Settings** returns from About; an unsaved draft in Settings stays. Every action runs bundled `apm-flow` with `--by <your gh login>`.

**Board-only mode.** Without an engine, the board reads each repository's `.github/apm.example.yml` (or a committed legacy `.github/apm.yml`) and uses defaults otherwise. On a PR already Ready for review, **Accept** is refused so it never relabels a code review (except an accepted design whose move to `Working` failed, which retries the label move).

**Installing and updating on Paseo.** GitHub installations require Node.js 22.6+ and `npm` on the Paseo daemon's `PATH`. After a merge, follow the **Hot-Update** or **Formal Release Deployment** checklist in [.github/apm/post-merge.md](../.github/apm/post-merge.md): run `paseo plugin update apm --yes` (or pass `--ref v<version>` for a formal release) and `paseo plugin reload apm`, update user-scope skills for every configured provider, reinstall hooks for hook-capable providers (such as `claude`), and verify with `apm-flow doctor` and `apm-flow engine status`.

### Sidebar

The board adds one entry to the Paseo sidebar. Settings → **Sidebar** sets its mode:

- **Lite (default):** One icon row that opens the board. It reads no data.
- **Rich:** The icon row and one panel below it, totalled over every repository in Settings. Each part opens its view.
  - **Engine** (chip icon) and **supervisor** (robot icon); open the APM page. The icon is green, gray or red. The engine is `On` when every repository's engine takes work, `n/m on` or `Off` when an all-provider pause is set, and `n errors` when a panel read or an engine fails. The supervisor shows its mode (`Idle`, `Copilot`, `Autopilot`), or `Offline` when the mode needs its agent now and none is online. When repositories differ, `n/m` counts those in the state shown.
  - **Needs you** counts all cards that need your attention. Press it to open Needs you. When you answer a card, the For you badge updates at once. The sidebar updates on the next push.
  - **In flight** counts the In flight rows. Press it to open For you.
  - **Running:** Live runs; opens Agents in Lite mode.
  - **New request** (plus icon): The left half of the last line. Opens the board with the New request sheet open (see [New request](#new-request)). It shows in every state.
  - **Today:** The right half of the last line, with no label. Issues opened (circle icon) and PRs merged (merge icon) today; opens Stats. Its tooltip and accessibility label name "today".

  A count of zero is gray. The panel shows `…` until the first read arrives. When the read fails or its connection closes, the engine shows `Unavailable` and the counts show `–`. On the desktop, the tooltip of an icon line names its parts.

With two or more repositories, the title shows the total Needs you count for the other repositories. Open the repository sheet to see each other repository's count. Both use neutral badges and hide zero counts. The badges disappear if the feed fails, closes or stalls.

"Today" starts at midnight on the device that shows the sidebar. The engine sends the raw issue-opened times of the last 26 h (`day.opened` in `apm-flow engine panel --live --json`), and the client counts from its own midnight. The live read sends no merged times, so the sidebar shows no PRs merged today.

Cost: the entry stays mounted, so rich mode reads the live panel for every board repository, also while the board is closed. The read happens after each engine tick and each write, and as a fallback every 60 s when the engine host serves every repository (every 10 s when one repository has no engine host). The read goes through one warm `apm-flow engine serve --stdio` worker for each checkout, so it starts no process. In both sidebar modes, the board server starts the workers when it starts and keeps them running until it stops. The workers have no idle stop. A board that opens after a pause therefore reads warm. If the worker fails, one `engine panel --live --json` process answers. The read is the one the open board shares (cached for 3 s). The panel read opens no run history. The server shares the GitHub PR list with For you and refreshes it about once a minute or on a PR change. The lite row opens no feed.

First content: the server keeps the last good panel read of each repository (a read without an error). A new subscription, on the open board or in the sidebar, gets it at once when it ended at most 10 minutes ago, and then gets the fresh read. An equal event is not pushed twice. A failed read is never kept, and a write to the repository drops the last read (also one that was still running), so an answered card does not come back. The rich sidebar pushes from the last reads only when every repository has a usable sidebar, inbox and runs read and a stored PR list; otherwise it waits for the fresh reads. After a plugin restart nothing is kept, so the first subscription waits as before.

### GitHub connection

The **GitHub** group in Settings shows `Signed in as <login> via gh`. The board acts as the account `gh` has active, so one account needs no choice. Its state decides what else shows:

- **Several accounts:** An **Account** row opens a list of the signed-in accounts (the active one is marked) with **Use the active gh account** first. That choice stores an empty account. The list comes from `gh auth status --hostname github.com --json hosts`. The board never asks for a token (no `--show-token`) and only the login and the active mark leave the server. With an account chosen, the board reads GitHub directly with that account's token and uses `gh` for writes and as the fallback.
- **Saved account signed out:** The saved account shows as selected with `<login> is not signed in to gh` beside it. Choose another account, or run `gh auth login` for it.
- **Signed out:** The `gh auth login` command with **Copy** and **Check again**.
- **`gh` missing:** An install hint, a **Path to gh** field and **Check again**. The path is tried with **Check again** before you save.
- **`gh` without JSON output** (an older `gh`): the list cannot be read, so **Account** is a typed login (empty uses the active account).
- **Offline:** When `gh` cannot reach github.com it marks the accounts `timeout`. The group then shows `gh could not reach github.com` and never the sign-in banner or the signed-out account error.
- **Advanced:** **gh path** is always here (`gh`, or the full path of a `gh` outside `PATH`). **Check** tries the path against the account list.

**Save** checks the account and path against every board repository, as for repositories. An account that cannot read one is refused, and the error shows beside **Account** (or **gh path** when only the path changed). The draft stays. Values saved before the GitHub flow (`ghUser`, `ghPath`) keep working.

### Live updates and notifications (webhook)

The board polls GitHub every minute by default. Turn on **Live updates** in Settings to listen on this host (default `127.0.0.1:8787`, path `/apm/webhook`) for signed GitHub deliveries (`X-Hub-Signature-256`; unsigned deliveries return `401`).

- **Refused and repeated deliveries:** The listener checks a request before it reads the body. A request that declares a body above 2 MiB gets `413` and its body is not read. A request that arrives while 16 requests are being read gets `503`. A request that does not finish in 10 seconds is closed, and its headers must arrive in 5 seconds. The server checks these limits once each second. A proxy or tunnel can show these responses. A signed delivery with the same signature as one received in the last 10 minutes gets `202` with "Duplicate delivery" and changes nothing. The signature covers the body, so a replay with a different or missing `X-GitHub-Delivery` header is caught too. This includes **Redeliver** on GitHub. The board then stays on polling for that change.
- **Polling and rate limits:** After a repository receives a verified delivery, routine engine ticks reuse the cached read for up to 10 minutes (2 minutes between deliveries for the engine snapshot). A delivery triggers a fresh read on the nudged tick and once more at least 10 seconds later, rate-limited to one fresh read per minute per repository (10 seconds for deliveries that can clear a recorded wait).
- **Selective list refresh:** Check/status and PR events refetch only the PR list. `issues` assignment, milestone, pin, and lock actions refetch only the issue list. Other `issues`, `issue_comment`, and `label` edit or delete events refetch both. `label` created refetches nothing. Bursts are coalesced into one refresh per list, and lists fetched within 30 seconds are reused on tab switch or window focus.
- **Supervisor and tick push updates:** When a repository's supervisor finishes a turn or closes, the board server pushes fresh panel state (`engineStatus`, `inbox`, `runsFeed`, `runtimeFeed`, and `sidebarSummary`) at once and nudges the engine (with a signal-rate-limited GitHub refresh on turn). After each engine tick, the server refreshes panel subscriptions and emits a `boardChanges` event when local board-visible state (`snapshot.json`, `card-facts.json`, `merge-queue.json`, or `dispatch-order.json`, ignoring `at` timestamps) changed since the previous tick.
- **List caches:** The Issues and PR lists answer from local data when the engine snapshot of the repository is fresh and complete. They make no `gh` call before they return. Three reads are kept for this. The `gh` login is kept for 60 s per `gh` path and account. Each repository's config is kept as its last good value. Run records are parsed again only when their file changes. After 60 s the list returns the kept login or config at once and refreshes it in the background. A failed refresh keeps the old value, except that a signed-out `gh` drops the login. The login and the configs are read together, and the plugin starts both when it starts. Approve, Request changes, self-approve, moves, replies and Settings always read the login and config fresh. After a config edit, the first list can still show the earlier config.
- **Opening and reopening:** With repositories configured, the board draws its toolbar, tabs and list area as soon as the settings are read, while the `gh` login is still loading (no banner and no "Not signed in" shows until the login is known, and **Send** and **Confirm & file** wait for it). The issue, PR and login reads keep their last data for 30 minutes after the board closes, so a reopen shows the last cards at once and refetches in the background. This needs the host to keep its query client across a close; the cache is not stored across an app restart.
- **Refresh indicator:** Spinners and Stats' `Updating…` show only during user-initiated refreshes, never during background polls or webhook updates.
- **Webhook setup:** Expose the listener through a reverse proxy or tunnel (for example `https://proxy.example.com/apm/webhook` → `http://<host>:8787/apm/webhook`). Configure webhooks by hand or with `apm-flow webhook` (requires repository admin and `gh auth refresh -s admin:repo_hook`):
  - `apm-flow webhook secret` prints a random secret.
  - `APM_WEBHOOK_SECRET=<secret> apm-flow webhook setup --url <url> [--repo owner/name]...` creates or updates hooks with `application/json` and the required events (`--secret-stdin` reads from stdin).
  - `apm-flow webhook status [--url <url>] [--repo owner/name]... [--json]` checks hook health and exits 1 on missing or misconfigured hooks.
- **Live updates flow:** Settings has one **Live updates** row. It shows the state in words (`Off`, `Set up`, `Waiting for first delivery`, `Receiving` or `Needs repair`; `Checking` while the status loads) and one button: **Set up**, **Repair** or **Manage**. The button opens a flow with a **Settings** button to go back. The flow has an on/off switch and four steps:
  1. **Reach this machine:** The **Payload URL**, the address that GitHub posts to. A bare host (`https://proxy.example.com`, no path) is refused, and **Add the path** adds the listener path (`https://proxy.example.com/apm/webhook`). An address with a path is accepted, also when the path differs from the local path: a proxy can rewrite it. An address that ends with `/` is accepted as a root path. Text that is not an `http://` or `https://` address is refused. The check runs in the flow only; the stored `publicUrl` (the last address used for setup) is not checked when settings load.
  2. **Secret:** **Generate** (**Replace** when a secret is saved), **Copy**. Replacing a saved secret asks once, because the GitHub webhook must get the new secret too.
  3. **GitHub webhook:** One **Copy command** per repository, with the full destination URL next to it. The command is `APM_WEBHOOK_SECRET=<secret> apm-flow webhook setup --url <url> --repo owner/name`. It creates the hook, or updates the hook that has this URL, so it also repairs a hook. It runs outside a git checkout. It does not delete an old hook that has a different URL: remove that hook on GitHub when you change the Payload URL.
  4. **First delivery:** `Waiting for the first delivery` or `Receiving`, with the age of the last delivery. Two repairs show here: `GitHub deliveries are refused with 401` (the hook signs with another secret) offers **Replace secret**, and a listener error such as a port in use offers **Change port**.

  **Advanced** (folded) holds **Listen address**, **Port** and **Path**, with the defaults above. **Save** in the flow writes only the webhook keys you changed (never **Notifications**) onto the stored settings, so a change made in another window meanwhile is kept; a save error shows beside it. A saved host-only Payload URL still loads: the flow warns about it, blocks **Copy command** until it is corrected, and refuses it only when you change it. A proxy can forward `https://proxy.example.com/hooks/apm` to the local path: the Payload URL path and the **Path** setting need not match.
- **Notifications:** Off by default; enable **Notifications** in Settings. The row says `Needs live updates` while Live updates is off. Each delivery burst triggers one fresh GitHub read. The board reads one repository at most once every 10 seconds, counted from the start of its previous read. Bursts that arrive inside that time, or during a read, share one read that starts when the 10 seconds end. A notice can come up to 10 seconds later. The read does not fetch the bodies of the items of an epic, because the board only needs to know that an issue is an epic. The board lists keep their own reads. The board sends a Paseo push notification for three transitions only: a PR becomes ready for approval, a PR is confirmed `MERGED`, or an issue enters `Blocked`. Each of the three is an event of the notification catalog: `pr.ready`, `pr.merged` and `issue.blocked` ([notify.md](../workflow/spec/notify.md)). The board records each notice in the repository checkout with `apm-flow notify emit`, so it goes into the notification log and obeys the rules in `notifications.events` (channel, quiet hours, rate limit, merge window). The board sends the Paseo notice only when the channel is `push`. With the channel `inbox`, the notice is in the log and no push goes out. With the channel `off`, nothing is logged and no push goes out. Quiet hours and `notifications.rateLimit` turn a board push into `inbox` for good: the board notices each change once, so it sends no push for that notice later. Board pushes count toward the rate limit, as kit pushes do. The push carries the title and message of the log entry. Notifications use `report.language`, which is the board language unless a profile or override sets `report.language` (default English). The merge key of a notice is its per-head key, so a repeated read of the same PR head sends no second notice. The notice opens the notifications page of the repository with the `notifications` parameter. If the record fails (no checkout found, or a `apm-flow` without `notify emit`), the board logs the error and sends the fallback push in the board language.
- **Notifications page:** The page belongs to the selected repository. **Open** in the **Notification events** row of Settings opens it, and so does a board notice. **Back** returns to Settings. The page has two parts. **Events** lists each event of the notification catalog with a channel control (`push`, `inbox` or `off`). The control shows the effective channel from the active configuration. An event with no entry shows `push`, the catalog default. An event with a per-mode rule shows a note, because the mode rule wins over the channel. When you pick a channel, the board writes only the `channel` key of that event to the active profile, for example `notifications.events["pr.ready"].channel`. A per-mode rule of the event stays as it is. While the write runs, the row shows the new channel and you cannot change that row. After the write, the page reads the configuration again and shows the channel it reads. If the profile refuses the write, the row shows the old channel again, with an error and **Retry**. **Retry** sends the same change again. If the write succeeds but the page cannot read the configuration again, the row keeps the saved channel and shows a note with a **Retry** that reads again. A pick of the channel that the row already shows sends nothing. With no active profile, the controls are disabled and a note says so. A runtime override can win over the profile, so the control shows the effective channel after each read. **History** lists the notification log, newest first, with title, age, event, channel and message. A log entry that has a PR or issue reference is a link: it opens the Tasks board and outlines the card with that number. A PR number outlines a card only when an issue has the same number. An older entry with no reference is plain text. The page reads the log with `apm-flow notify log --json` when it opens, and **Retry** reads it again. It shows a loading state, `No notifications yet.` for an empty log, and a read error with **Retry**.
### Web board

The plugin process can serve the board in a browser. Open **Settings → Web board**, enable **Web board**, and press **Save**. Copy **URL to open** and open it in a browser on this machine or on a trusted private network.

The **About → APM → Web board** row shows the listener state: `Off`, `Listening on <address>`, or `Not listening` with any refusal, bind error, or build error. In **Copy diagnostics**, a custom address appears as `custom` and never includes the configured address or port.

The `web` key of the board settings controls the server. These settings are board host settings stored by Paseo outside the APM config layers (`workflow/spec/config.md`):

| Key | Default | Meaning |
|---|---|---|
| `web.enabled` | `false` | Starts the server. With `false`, no listener starts. |
| `web.host` | `127.0.0.1` | The address to listen on. |
| `web.port` | `8790` | The port to listen on. Settings refuse the webhook port when both listeners are enabled on the same host. |
| `web.allowPublic` | `false` | Allows an address that is not private. |

A change to these settings starts, restarts, or stops the server at once.

- **Tailscale example:** To open the board from another device on your tailnet, set **Listen address** to your host's Tailscale IPv4 address (for example `100.64.x.y`) and keep **Port** at `8790`. Press **Save**, then open `http://100.64.x.y:8790` from a device on the same tailnet.
- **Private addresses only:** The server listens on a private address unless `web.allowPublic` is `true`. Private addresses are loopback addresses (and `localhost`), RFC 1918 ranges, the carrier-grade NAT range `100.64.0.0/10` (used by Tailscale), IPv6 unique local addresses, and IPv6 link-local addresses. The server refuses a public address, a wildcard address (`0.0.0.0` or `::`), and any other host name. A refusal starts no listener and shows as an error in **About → APM → Web board**. Enable **Allow public address** (`web.allowPublic`) only if you intentionally bind a non-private address.
- **Access risk:** Each board write runs as the `gh` login of this host. Each device that can open the page can write as you: approve PRs, comment, move work, and save board settings (including the `gh` command path). A save from the browser page cannot change the `web` keys and gets `400`. Only Paseo Settings change them. The server has no sign-in and no HTTPS. Use `127.0.0.1` or a private network that only trusted devices can reach.
- **Host and Origin:** A request to `/api/` must have a `Host` header that names the configured address and port. If it has an `Origin` header, the origin must be `http://` and the same address and port. Other requests get `403` before they reach a handler. This stops DNS rebinding and requests from other web pages.
- **Routes:** `POST /api/rpc/<name>` calls an RPC with a JSON body. `GET /api/sub/<name>?input=<json>` opens a subscription as Server-Sent Events. `GET` and `PUT /api/settings/<id>` read and write the `apm` and `apm-view` settings, and `GET /api/settings/<id>/stream` sends their changes. `GET /api/stream` opens one event stream for many subscriptions. Its first frame names the session. `POST /api/stream/<session>` with `{ "add": { "id", "name", "input" } }` adds a subscription, `{ "add": { "id", "settings" } }` adds a watch of a settings store (its first frame is the current state of the store, then each change), and `{ "remove": "<id>" }` removes one. A frame is `{ "id", "event" }`, `{ "id", "error" }` or `{ "id", "closed": true }`. One stream holds at most 64 subscriptions. Each input is checked with the schema of the RPC. A bad input gets `400` and the handler does not run. Closing an event stream stops its handler. At most 32 event streams are open at one time. Any other path gets a file of the browser build. A missing build gives `503`.
- **Browser page:** The page is the real board screen (`client/Screen.tsx`). A small adapter replaces the Paseo client APIs. It sends writes to `/api/rpc/`, opens every subscription and settings watch on the one event stream `/api/stream` (a browser opens at most 6 connections to one address, so one stream for each subscription would leave none for the writes), and reads and saves settings through `/api/settings/`. The theme follows the color scheme of the system. The compact (phone) layout starts below 700 px of width. The page shows one host, the machine that serves it. It shows no live Paseo agents.
- **Page build:** The first time `web.enabled` turns on in the plugin process, the plugin runs `web/build.mjs` in a child process. The script builds the page with esbuild into the folder `web` in the plugin cache (`~/.cache/apm/web`). The server does not wait for the build. A request for the page gets `503` while the build runs and after a build failure. The `503` text gives the build error, and **About → APM → Web board** shows the same error. A failed build starts again the next time the server turns on. A finished build is not repeated in the same process. The build needs the development dependencies of the plugin, which the plugin install adds.

### Optimistic writes and Revise

Moves, unblocks, Start, Manual toggles, Approve, Accept design, approve-as-comment, and Revise update the card immediately. The board overlays the pending write until GitHub reflects it, the item disappears, a PR gets new commits, 15 minutes pass, or GitHub refuses the write (which reverts the card and shows a toast or **Approve failed** / **Accept failed** / **Comment failed** chip with Retry). While the board overlays a PR action, the PR card is not in **Needs you** and the For you badge does not count it. After GitHub accepts the action, the server reads the PR list of the For you model again at once.

The board shows the result of these actions immediately (`client/answered.ts`).

- In **Needs you**, an answer removes its card and decreases the For you badge count.
- In **Providers**, the switch shows the requested pause state.
- In **Runtime**, **Release** hides the entry. **+1 h** shows the new expiry.

The board keeps the change until a successful snapshot confirms it or 15 minutes pass. After confirmation, the board keeps the change for 30 seconds to protect against late snapshots.

If the write fails, the board restores the previous state. Needs you cards show the error inline and retain typed notes across tabs. Providers and Runtime show the error in a toast.

Survey of button-click flows:

| Flow | Optimistic? | Why |
| --- | --- | --- |
| Decision, permission and question answers | Yes | The result is known: the card leaves. The engine snapshot can lag by seconds. |
| Provider Pause / Resume | Yes | A boolean toggle with a known result. |
| Runtime Release / +1 h | Yes | Release removes the entry; +1 h sets a known expiry. |
| Issue move, unblock, Start, Manual, PR Approve / Accept / comment / Revise | Already | `client/applied.ts`. |
| Supervisor mode | Already | A local pending value in the Engine header. |
| Task brief Retry / Cancel / Move to another model | No | The engine decides the next run state, and the sheet closes on success. |
| Engine on/off, Retry now, Start supervisor | No | A multi-step change with no single known result; a wrong "off" is worse than waiting. |
| Work Pause / Resume / Close | No | Close is destructive with a confirm; the engine decides the result of the others. |
| Requests Discard / Close / Retry / Confirm | No | They start agent or GitHub work whose result (an issue number, a failure) is not known ahead. |
| Open chat, Details, Show actions, Hide actions, Show more, Copy | Not applicable | No server write. |

In the review sheet, **Revise** (not shown on your own PRs) submits a GitHub **Request changes** review on the head you saw; the PR moves to **In flight** as **Changes requested** at once.

### New request

Open the **Requests** inbox icon in the top-right header (it shows on phone and wide screens, also with no requests) and tap **New request** in the sheet. Or use **New request** in the command center, `/request [words]` in an agent composer, or **New request** in the rich sidebar panel. In the compose form, check the **Repository** (it starts as the one the board shows; change it to file elsewhere), describe what you need, and tap **Draft**. On web and desktop you can attach up to 5 images (PNG, JPEG, WebP, or GIF, 3 MB each) for the drafting agent only (never uploaded to GitHub).

- **Drafting agent:** The sheet never reads the repository profile for this; it lists every provider on the host, ranks them by Paseo usage (90%+ goes last; unknown counts as neutral), and suggests the best one with its configured `light` tier model and low thinking. Tap the row to switch provider for that request (Settings → Default drafting agent still pins a provider/model for all requests, or **Automatic**, the default, keeps no pin). If an unpinned provider fails to start, the board tries the next one in the ranking.
- The drafting agent runs in plan mode in an empty folder using the repository's `.github/ISSUE_TEMPLATE` (or kit defaults) and `intake` settings in `.github/apm.example.yml`. Nothing is filed until you confirm.
- In **Preview request**, tap **Confirm & file**, enter feedback and tap **Regenerate**, or **Discard**.
- The toolbar's **Requests** button lists the last day's requests (drafting, ready to review, filing, and failed first; **Submitted** collapsed and paginated 5 per page), with **Open**, **Change**, and **Close** available while the issue stays in its start state.

```yaml
intake:
  state: Triage   # or Backlog, which lets agents pick unreviewed requests on their own
  guidance: "Name the screen or command affected."
submit:
  language: en    # the repository default; a profile or an override can replace it
```

The drafting agent writes in the effective `submit.language`. The board reads it from the config of the repository checkout. With no checkout, or when the read fails, it uses the value in the example file.

### For you rows, placement, and Manual mode

The For you tab opens with **Needs you**. Needs you shows the `needsYou` part of the server's For you model (`apm.for-you`, [merge.md §3b](../workflow/spec/merge.md#3b-the-for-you-model)). The client keeps the server's items, order and categories:

- **PR**: a PR to review (the former **To review** rows), or a held PR. A PR card shows `#n title`, a meta line with the server's reason and the issues of the PR (for example `Awaiting approval · #1914`), and **Review**, which opens the review sheet. The reason follows the board language. The text of a hold stays as the engine wrote it.
- **Question**: an `ask` card or a question of a worker.
- **Approval**: a permission request.
- **Run**: any other decision card, for example a **Quota wait** card. A Quota wait card appears when a run, or a queued implementer turn whose pinned provider is paused, has waited 2 hours for quota while another provider of its role has quota and is not paused. The card appears at once when the known quota reset is 60 minutes away or more. It has **Move to <provider>** and **Wait for <provider>**.

Each card shows its category as a short tag (PR, Question, Approval or Run). The heading shows the total. When two or more categories have items, a filter row shows under the heading: **All** first, then one chip with its count for each category that has items, in the order PRs, Questions, Approvals, Runs. **All** is the default. When the selected category has no item left, the filter goes back to **All**. The board keeps the selection for the session only, not in the settings. While the model loads, the heading and a skeleton show. A read error shows the heading and an inline error. When the model loaded with no error and nothing needs you, the group is one line: a check and `Nothing needs you`. The For you badge on the tab shows the same total as the heading. A card that you answered leaves the list, the counts and the total at once (`client/answered.ts`). The tab no longer shows a standalone **No pull requests** message. Below **Needs you** sits **In flight**.

**Supervisor status (autopilot only).** When the supervisor mode is `autopilot`, the server adds a `supervisorStatus` to each Needs you item (`shared/for-you.mjs`). The card shows it as one tag beside the category tag. The client does not derive a state. The tag has an icon and a label:

| State | Label | Icon | Color |
|---|---|---|---|
| `pending` | **Pending** | `Clock` | `foreground` |
| `out-of-scope` | **Out of scope** | `Minus` | `foregroundMuted` |
| `handled` | **Handled** | `CircleCheck` | `statusSuccess` |
| `escalated` | **Escalated** | `TriangleAlert` | `statusWarning` |
| `failed` | **Failed** | `CircleX` | `statusDanger` |

A PR that the maintainer account wrote shows its status in the same way. The supervisor cannot approve such a PR, so it escalates the PR to you, and the card shows **Escalated** with the note. Such a PR shows **Out of scope** only when the supervisor has no status for its current head. The merge queue also marks that PR as needing you.

The accessible label of the tag is `Supervisor: <label>`, followed by the note when the status has one. The note also shows as a muted line under the title. A held permission request or issue filing has an older `Supervisor: <note>` line. The card hides that line when the status shows the same note. On a decision card, the status note is hidden when a visible choice already shows the same reason in its recommendation mark. A recommendation of the close option, or of an option under **Show actions**, does not hide it. An **Escalated** or **Failed** card has a 3 px accent bar on its left edge and a tag with a border in the state color.

The supervisor also gives a list of cards that it handled in the last 10 minutes (`needsYou.handled`). Each one is a read-only row after the active cards, with the **Handled** tag, a muted title, its summary and its age. A handled row has no button. It follows the category filter. It does not count in the chips, the heading total or the For you badge. When no active card remains, the handled rows stay visible, and the group does not show `Nothing needs you`. In `idle` and `copilot` mode, the cards have no `supervisorStatus` and the list is empty, so the board shows no tag, accent bar or handled row.

**PR preview and Retry:** The PR list needs your `gh` login and the repository config. While one of them is slow or has failed, For you shows a local preview in its place. The preview comes from the engine snapshot of the selected repository. It is read from disk only. It shows the text `Local snapshot from <age> ago. Links open GitHub.` and one link for each open PR, with the number and title. A link opens GitHub. A preview row has no review sheet and no action button. No preview shows when the snapshot is missing or older than 15 minutes. A successful PR list for the selected repository replaces the preview. This also applies to an empty list. A failed login read does not hide a configured board: For you opens, shows the error and a **Retry** button beside the list. A config error of the repository gives the same error and **Retry**. A failure keeps the preview and hides the PR rows of an older read. **Retry** reads the login, the config, the PR list and the preview again. The PR rows and the review buttons return only after the login read, the config read and the retried PR list all succeed. A login read that fails again, or answers that you are signed out, also hides the rows of an older read. The preview leaves the screen when the snapshot is 15 minutes old. A PR list that was read before you added the repository does not count as an answer for it. If the retried config read fails, the next list read reports the failure until a config read succeeds. A late answer for a repository that you left changes nothing. Without a configured repository, a failed login still shows the full-page error.

**In flight:** One list of every open PR that moves toward merge and does not need you. The For you model gives the rows and their order: the stage closest to merge comes first. Merging, syncing, next, backing off and held PRs come first, in queue order. Then come approved PRs, then PRs in verification, CI or agent work, and last PRs with a conflict, a failure, requested changes, a design or a block. A row is one line: `#n title`, muted facts and a stage chip on the right. A **Next** row also shows its queue position in a small outlined box. The facts are the engine's merge step, the retry time, the reason of a hold or a wait and what clears it (`clears when …`), the attempt count and the queue's pause. A **Merging**, **Syncing** or **Next** row shows no reason. A `Working` label that no agent can clear (a `Manual` PR or issue, or a PR outside APM) is a card in **Needs you** with the action to take, not a silent row. Press a row to open its live agent, else its review sheet, else the PR on GitHub. Press the chevron on the right of the heading to fold the list. A PR that you approve, accept or send back leaves **Needs you** at once and shows in **In flight** with the stage of your action. This also applies while the PR list cannot be read. The group is left out when it has no rows. The APM tab does not show it.

**Recently merged:** A separate group below In flight, with the same heading style, the same left edge and a chevron that folds it. It shows the 2 newest merges, newest first. A row is one line: `#n title`, the merged commit and the age. Press a row to open the merged PR on GitHub. The two buttons under the rows go to **Older merges** and back to **Newer merges**, 2 rows for each page. **Older merges** reads GitHub only when you press it. It is disabled when no older merge exists. **Newer merges** is disabled on the first page. If the read fails, an error with **Retry** shows under the rows. A PR is never in In flight and in Recently merged together. The group is left out when no merge is known. The APM tab does not show it.

**Providers** sits below In flight. The heading shows the active profile name and the tile count. Select the name to open **Profile** in **APM configuration** for that repository. If the repository has no active profile, the heading shows **No active profile**. The tiles still show targets from the effective configuration.

Each selected dispatch target gets one tile, such as `claude` or `agy:gemini`. A selected pool shows the quota windows that the engine uses for that pool. This can include all measured provider windows if the quota group matches none. When a provider has both a bare target and named pools (for example a default `agy` next to `agy:gemini`), only the pool tiles show: the pools already track the base's quota, pauses and runs separately, and each tile shows its own pool's live runs. The panel also shows providers that still have live runs after the profile drops them.

Each tile shows the target name and the provider logo when available. If Paseo reports a subscription plan, the tile shows its name. Gauges show the quota and speed. A caption below the gauges gives the pause reason and recovery countdown when known. The tiles wrap on narrow screens.

**Pause** applies to the tile's provider or pool. **Resume** lifts the displayed pause. If a provider-wide pause holds a pool, the tile names the provider and **Resume** lifts that shared pause. An active pause on an unselected pool of a listed provider keeps a tile for **Resume**.

One shared rule (`shared/review-placement.mjs`), keyed by repository, PR number, and `headSha`, places every open PR across the board, live feeds, `toApprove`, and `apm-flow status`:

- The revise and working columns win whenever automated work is active or queued, CI failed, a merge conflict exists, verification failed, or a managed PR has pending CI or no verdict outside the merge queue. Such a PR is an **In flight** row.
- The merge column applies when the PR is in `mergeQueue.prs` for its current head (without engine queue data, an approved non-failing PR falls back to it). A queued merge shows in **In flight** with its queue stage. An unqueued merge shows in **In flight** as **Approved**.
- **To review** applies when maintainer approval or design acceptance is the next action (green checks, no conflict, passing verdict when enabled, no active/queued work). Such a PR is a PR item of **Needs you**.
- Drafts, `Blocked`, and accepted designs keep their columns. A design draft with active or queued agent work (a live run, a turn, a queued job or a queued item) shows in **In flight**, not in **To review**, whatever its state label is. A verifier alone does not move it. A PR whose branch or `Closes #n` links to a `Blocked` issue stays in **Working** with a **Waiting on maintainer** chip.

**Verifier chips and No-verdict confirmation.** Code reviews show **Verifier** (**Pass**, **Fail**, **None**) and checks (**Passed**, **Failed**, **Running**) with icon and word. Approving a code PR with **No verdict** shows a warning confirmation ("No verifier verdict for this commit", short SHA, **Cancel**, **Approve anyway**).

**Manual mode.** Tasks and For you cards show a purple **Manual** badge when the item (or a PR's linked issue) carries `Manual`, with **Take over** / **Hand back** controls. **Take over** is one click. Handing a PR back removes `Manual` from both the PR and its linked issue.

**Hand back.** When this host runs the repository's engine, **Hand back** runs `apm-flow work handback <n> --check --json` and opens a **Hand back** sheet. The sheet lists the agents the check suggests as chips and has an **Agent ID** field. The agent is optional: with no chip and an empty field, the board runs `work handback <n> --no-agent`; with an agent, `--agent <id>`. Evidence the PR body lacks (the `missing` list) shows in the sheet, and the button becomes **Hand back anyway** (`--anyway`). A state problem, such as a closed or Blocked issue, shows inline and keeps the button off. If the CLI refuses the agent, the sheet shows its reason, the item stays `Manual`, and the sheet reads the check again so its **Missing** list and button match the current facts. The CLI records the request and the engine removes `Manual` at its next tick, which can still refuse the agent; so an engine hand-back has no optimistic overlay and the card shows `Manual` until the server stops saying so. When this host runs no engine for the repository, **Hand back** removes the label with one click, as **Take over** adds it.

On the **Needs you** hand-back card (an `ask` with `context.role` `handback`), the title is `#<n> <title> · Hand back`, the **Use my session** note field is labeled **Agent ID**, and the reason the engine refused the last agent ID shows on its own line (the decision's `refused` field in `apm-flow engine panel --json`).

**Decision cards.** A decision card shows one question and a short set of comparable choices. Each choice shows its identifier and label (an A to F or number id reads as `C. label`), its effect, and its pros and cons beside its own control. The recommended choice carries the mark and the reason. The reason shows one time. **Show actions** opens a compact wrapping row of the fixed engine buttons (Reply, Park, Give up, Use my session, and Close issue as not planned). **Hide actions** closes it. Each engine button keeps its effect in its accessible label and omits the inline effect text. An info icon sits next to each engine button. Press the icon to toggle that button's effect line below the row. Only one effect line opens at a time. **Give up** and **Close issue as not planned** ask for a second confirmation press and use the danger button when armed. **Close issue as not planned** is never the primary choice. **Start discussion** (`apm.decision.discuss`) is separate from **Open chat**. It starts or reopens a temporary Paseo agent session in safe or planning mode with the question, choices, trade-offs, and linked issue and PR titles. The decision stays open, and the original worker stays untouched. A record without pros, cons, or a reason still renders and still answers.

### Tasks cards, progress, and avatars

**Issue preview and Retry.** The issue list needs the repository config and GitHub. While it has not answered, Tasks shows a local preview: the cards of the engine snapshot of the selected repository, in their columns. The server reads the snapshot from disk only and makes no `gh` call. The cards use the last config that the server read, or the default states before it read one. A muted line above the columns says `Local snapshot from <age> ago. Actions return when GitHub answers.` A preview card has no drag, no **Move** button and no primary button, and a blocked card shows no blocker text. Its title still opens GitHub. No preview shows when the snapshot is missing, older than 15 minutes or of another repository. A successful issue list for the selected repository replaces the preview. This also applies to an empty list. When the issue list fails, or the repository has a config error, the preview stays under the error banner and **Retry**, and any open **Move**, block or blocked sheet closes. **Retry** reads the config again from GitHub and reads the preview again. If the config read fails again, the next list read reports the failure until a config read succeeds.

**Order of Ready and Backlog.** The **Ready** and **Backlog** columns show the next issue to start at the top. The cards that the engine will take next come first, in the order of the engine. The other cards of the column follow in queue order: priority first, then the lowest issue number. The engine records its order every tick. When that record is missing or older than 15 minutes, the whole column is in queue order. The order can change from one tick to the next. The other columns keep their order.

- **Chips:** Up to three chips under the title (`priority`, `size`, native `type`, `mode`, in that order; `+N` for the rest), read from loaded labels and issue type.
- **Primary action button:** One filled button at the right end of the action row:
  - No state, `Triage`, `Backlog` → **Ready** (`Ready`).
  - `Ready` → **Start now** (or **Open agent** if already running; `apm.work.start` checks `apm-flow admit` and handles `alreadyRunning: true` with a dialog).
  - `Working` → **Open agent**; `PendingDesign` → **Review design**; `PendingReview` → **Review**; `Blocked` → **Answer** (or **Ready** if nothing waits).
  - A `Blocked` split parent (reason `task breakdown`, set by the engine after a planner's split) stays in the `Blocked` column with a **Task breakdown** chip and `done/total` child progress read from its tracker checklist, and has no primary button and no push notification. The engine closes it when the last child closes.
  - An epic (the `Epic` label) shows an **Epic** chip with `done/total` items closed, the percent of closed items (`round(100 × done / total)`) and a progress bar. Under the chip, each item has one row: a done or not-done mark, number, title, state, and for a split item `done/total` children with the percent of closed children. A closed item shows a check mark and the state `closed`. An open item shows an empty circle. The marks are icons, so color is not the only signal. The accessibility label of the chip row and of each item row gives the same counts, percents and done or not done. An epic with no tracker checklist shows the chip only, with no percent and no bar. The [feature map](board-feature-map.md) names this block `Epic line`. An epic has no primary button and no push notification. A `Blocked` epic with a blocker comment also shows the blocked preview, which opens the blocked sheet.
  - Paused work → **Resume** (ahead of other buttons). **Pause** and **Close** sit before the primary button and call `apm.work.pause|resume|close` (`apm-flow work pause|resume|close`, see [workflow.md](workflow.md#session-recovery)); closing shows `Closing, asked by …` with no action buttons.
- **Planned chip:** An issue that has a current plan and is not yet dispatched shows a **Planned** chip after its other tags. A plan is current when a maintainer, or the App of the repository, posted it, its plan block is valid, and nothing newer made it stale (a maintainer comment, an accepted stage, a body edit, or a different size label). The server reads this from the engine snapshot. It makes no GitHub call. A read without a fresh snapshot shows no chip. The chip goes away when the issue moves to `Working`, `PendingDesign` or `PendingReview`, also before the list reads again. A task-breakdown parent shows its progress line and no chip.
- **Queued jobs:** A PR shows where it stands as its In flight stage chip. Why nothing runs on an issue card is one chip, never a prose line: `Waiting for capacity`, `Waiting for quota`, `Held`, `Paused` (also for a bound implementer's waiting turn that admission refused), `Closing`, `Queued` and `Can't start`. Each has an icon and the status color, and its tooltip and accessibility label carry the full reasons (`shared/waiting.ts`; a paused or closing issue beats a queued job, which beats the Start now refusal). The chip springs in and fades out on `glide`, replays when the reason changes, and keeps only the fade under reduce motion.
- **Agent avatars:** PR cards, active or Working Tasks cards, the agents list, the agent profile and the run rows show each agent as the robot of the **Agents** tab. The robot has the color of its provider and role. On cards, in the agents list and in the profile, it also has a role badge. A run row shows no badge. Each agent has a Docker-style name. A running robot has a lit lamp and moves up and down. A robot that waits for input has amber eyes and a dashed ring. Tapping an avatar opens its profile and **Open conversation** (falling back to the supervisor if the conversation is gone).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="design/avatars-robot-wide-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="design/avatars-robot-wide-light.png">
  <img alt="Tasks board with the agents list of one card: four robot avatars of four providers, each with its role badge" src="design/avatars-robot-wide-light.png">
</picture>

### Agents tab

The **Agents** tab, after **APM**, shows the production line of the repository that the title selects. It does not have a repository picker. Each work item is a crate on a lane. The crate moves down through the six stations (plan, implement, review, verify, approval, merge). A robot on the crate is an agent that works on it. The tab always uses its own dark theme.

**Modes.** A switch in the title row, **Full flow** and **Lite**, picks what the tab shows. The switch is immediately to the right of the **Agents** heading, and a mode change does not move them ([Content width](#content-width)). **Full flow** is the production line below. **Lite** shows the Runs panel alone and has no line, no Issue history footer and no **Full screen** button. The tab opens in **Full flow**, and your choice stays while the board is open (a reload resets it). Lite reads only the engine status, the live runs and the runtime holds, plus the Runs sections on demand. It reads no line data. Full flow reads no run history. **Open run** from a Tasks card or from the already-running dialog opens Lite with that run's task brief. The sidebar **Running** tile opens Lite.

**Runs.** Lite shows one panel for runs and capacity. Each role has a header (`active of max`, a live override marked, **Change**, which opens the APM configuration page) and one cell for each allowed slot. A run that holds a slot fills a cell. A run over the allowed count sits after a divider and the header says `over capacity`. When Non-blocking mode releases a role slot for a run waiting on user judgment, that run appears in a **Suspended (waiting on you)** section below the role slots with its status pill (`suspended: waiting on you` or `queued: resume` after you answer) and reason. A press on a filled cell opens a card with the title, role, agent, start and the buttons **Open run** and **Open conversation**. Lite opens on **Active**, which shows the cells from the live feed alone. **Needs attention** reads its rows on the first selection (`apm.attention.page`). The label keeps the live panel count while rows past the one page stay unread. **All · 24 h** reads the first history page on the first selection, and older pages with **Show N more** (`apm.runs.page`). The cells stay on screen while a section loads or retries, and each section shows its own error with **Retry**. **Open run** shows the run's timeline (the start shows the provider, the model and why the engine picked that provider), a callout when the run is suspended or queued to resume, report source, **Retry**, **Cancel**, **Hand off** (when waiting for quota), and **Open conversation**.

**Lane order.** The lanes go from left to right with the item closest to done first. One state model decides the group, the step and the head word of each lane ([design 10.3](design.md)). The progress lanes come first (Implement and later stations). They go by the furthest station first. Merging and the merge queue count as one station. A paused crate keeps its station. A crate that a merge hand-back or a hand-back from Review, Verify or Merge sent back counts as Implement. Inside one station, a lane with a working robot goes first, then a lane that waits for a resource (a hold, a queue place, a quota pause), then a lane with nothing to do now. The lower issue number goes first when two lanes are equal. The Plan lanes follow, by tier and then by issue number, and the planned area is last. A crate that needs you does not go first. Its **You** tag and raised hand stay on the lane. A tracker (a split parent or an epic) has no lane. Its children carry the work, and the Tasks tab shows the tracker as a card. A live agent on an item always gives it a lane. Shipped crates have no lane.

**Planned area.** A crate waits for dispatch when it is at Implement with no implement stamp, no agent and no PR, and its issue is in the Ready or Backlog column of Tasks. A crate with those marks whose issue is in another column (for example a first run that ended with no stamp) stays a progress lane. On the live line, a crate that has only planner runs is in this area only while an implementer is queued for it, a hold or deferral names it, or a decision or permission of the issue waits on the maintainer. Without those, it has no lane (see Live line below). While the issues list has not answered, or does not list the issue, the marks alone decide. Its lane is in the planned area at the right end of the line. The area shows the planned lanes in the order of the Tasks columns (Ready, then Backlog, as Tasks shows them). Full flow reads the issues list for this order, and it is the same read that Tasks uses. A planned crate that Tasks does not list goes last, by issue number. While the issues list loads or fails, the planned lanes go by issue number. Collapsed, the area is one narrow toggle with a chevron and the count of planned crates. It takes no lane width. Press the toggle to open or close the area. The choice stays while the board is open. The accessible name of the toggle is **Planned, N, waiting for dispatch**, with the action.

When the plan names no reviewer, the lane shows **Skip** at the Review station. The mark shows from the time the engine recorded the plan. The task brief opened from the line shows one **Review skipped** entry with the plan's full reason. A pending review and an unknown review show no Skip.

A crate at Approval shows its approval state as an icon. A raised hand means the approval waits for you. A check means approved. A cross means rejected. A decision has the approver under the icon: the GitHub login, or **Supervisor** when the supervisor decided. The accessible label keeps the full words, for example **Supervisor approved by <login>**. An approved decision moves the crate to Merge. A crate at Merge shows no raised hand. Each crate in the merge queue shows a purple card with a loading icon at Merge. The card reads **Merging** when the crate merges now (an active merge attempt, or a queue entry that merges or syncs). It reads **Queued** when the crate waits for its turn. The first crate of the queue (merging now, or next to merge) shows the strong card, filled with purple. Each queued crate also shows its queue place in a small chip, for example `#2`, at the foot of the crate. Queue entries for PRs outside APM are ignored. With no queue data, a crate with an active merge attempt shows the plain **Merging** card. In each station row, the crate and its robots stand in the middle of the row. When a crate ships, it wraps and then drops into the **SHIP** belt. When the drop ends, the belt adds a purple crate and moves right. At the same time, the shipped lane moves left and fades out, and the lanes to its right move left to close the gap. A crate that only waits at Merge does not wrap. When a crate finishes Plan and joins the planned group, its lane fades out and moves into the planned area at the right. With reduced motion, each of these exits is a plain state change. The Merge station, the merging card and the shipped crates use one purple color: `#8957e5`, the GitHub merged purple. The label on a shipped crate is white. The shipped crates are small. A recorded merge hand-back shows a red loop from Merge to Implement with the text **Rework**. Vertical lane tracks stop at the yellow dashed hazard seam above the bottom **SHIP** row. The bottom **SHIP** row holds an independently scrollable horizontal conveyor belt of sealed kraft crates in newest-first merge order (windowed to the 20 most recent merges, with a `+M earlier` chip for older merges). Press a shipped crate with a linked issue to open its task brief.

The **Full screen** button, at the right end of the title row, hides the Board title and the tabs. The line then fills the Board window. The button then reads **Exit full screen**. Press it, or press Escape on the web, to bring the title and tabs back. Escape closes an open sheet first, and a second press leaves full screen. Live updates and an open task brief stay the same when you switch. Full screen also ends when you open another tab, Settings or the APM configuration page, or when the Board switches to another repository.

The tab reads `apm.line.at` for now. It reads it again each time the server sends `apm.line.changed` for the repository. It does not read on the 10 s engine status push. The tab reads nothing while another tab is shown. Each robot uses the drawing of the promo video: an antenna lamp, a rounded head in its agent's color, a dark visor with two eyes, and a body. A robot that waits on you has amber eyes, an amber lamp and a dashed amber ring. A robot that leaves a crate fades out. A robot that arrives fades in and drops onto the crate. Then the crate's chips scale in. A robot that runs moves up and down (it bobs). Each lane bobs in its own phase. The crate moves between stations on an ease-in-out curve. With reduce motion, only the fades stay.

On a phone the station column is narrow. Each plate shows a lamp, a short name, and a small monospace slot badge on line 2. Press the head of the column (**STN**, with a chevron) to expand the full plates. Each expanded plate shows the slot badge next to the station name and one state label below it. Press the head again to shorten the plates. Each lane head puts the issue number on line 1 and the title on line 2 on both wide and phone screens, so the title uses the full lane width. Press the head of a lane to open the task brief of its crate. The crate, the robots, the booth robots, and the head of the station column each have a press target at least 44 px tall. The lanes share the rest of the width, so at least three lanes show in full and the line has no sideways scroll for them. The rows and the lane head are shorter than on wide screens.

Each station cell shows at most two text lines: the station name with a small monospace slot badge (`2 of 3`) on line 1, and one state word on line 2, for example **Running**, **Quota wait**, or **Awaiting approval**. States that need the maintainer use stronger weight and color than routine states. The control booth above the line shows the engine state in the words of the Engine panel header, for example **Paused (quota)**. The booth then shows the engine facts as chips in a row that wraps. The chips give the tick age, the holds and, when they are off, live updates. For a quota pause, they also give the provider usage and the time that the engine resumes. A fact that needs action has the warning tone. The accessible label of the booth keeps the full text. The tab builds both from the same engine feeds as the **APM** tab. The history gives the words only until the first engine status arrives.

The tab shows these states:

- **Loading**: the first read is not finished. The booth shows **Loading**.
- **Error**: no line could be read. The banner gives the cause, and **Retry** reads again.
- **Failed refresh**: the line that was read last stays on screen, and the banner shows over it.
- **Empty**: the line shows **No work on the line**.
- **Engine paused**: the belts stop.
- **Live line**: no lane folds. The lanes scroll sideways. An item with no robot keeps its lane. Its head shows one single-line state label below the title (a hold reason, or the head word of its state: **Waiting for dispatch**, **Queued**, **Blocked**, **Waits on you** or **Idle**). A lane with a working robot, or a merge that runs now, has no label. Hover text and the accessible label keep the full dispatch text. An item that waits in the queue or under a hold and has no run yet also gets a lane, at its station (Plan for a hold). An item whose runs were all planner runs gets no lane after its planner ends. It gets a lane again when an implementer is queued or starts, when a hold or deferral names it, or when a decision or permission of the issue waits on the maintainer. While a planner runs, the lane shows at **Plan**. The **Agents** tab stays in the tab bar.

The line is live only. It has no replay, no range and no event log. The **Issue history** footer under the line opens the history of one issue:

- Type an issue number in the field and press **Open**, or press Enter. The task brief of that issue opens (`apm.line.brief`). It is the same sheet that a crate of the issue opens. The issue does not need a crate on the line. A closed issue also opens.
- A value that is not a positive whole number shows `Enter a positive issue number.` below the field. The footer then reads nothing.
- An issue with no recorded activity opens a brief that shows `No history yet`.

The task brief is one timeline of the issue, with the time of each step on one line. Each title is in words, for example **Implementer opened PR 1816**, **Reviewer: 1 finding** or **Verifier failed PR 1816**. A fix run says what it fixes, for example **Implementer fixed the conflict**. A review of an older head says **Older head** and the commit. A step of the engine has a cog icon, and its title gives the reason (a conflict that sent the PR back shows once, with the count, for example **×2**). Every step has an icon, and no step shows an empty circle. A wait is one short line. **Waited 31m for an implementer slot: #1678, #1697, #1730 +3** shows a wait for a free slot and the first items that held the slots. **Permission · 22m · you allowed once** shows a permission wait. The full command is in the accessible label, not on the line.

The tab has one factory color set (`FACTORY` in `client/agents-line.ts`) in the light and the dark host theme. Text and tones keep a contrast that a test checks. `npm run screenshots -- --frames agents` records the Issue history footer as it opens a task brief, as numbered frames.

The pictures for the live, empty and error states are `design/agents-live-wide.png`, `design/agents-empty-wide.png` and `design/agents-error-wide.png`, each also in `-phone`. `npm run screenshots -- --views agents` makes them.

### Agent statistics

The **Stats** segment shows delivery for one repository over **7 days** (default), **30 days** or **All time**: four KPI tiles (**Merged PRs**, **Median cycle time**, **First-pass verifier**, **Reviewer findings**) with a continuous trend line across null gaps (hidden when fewer than two points exist) and the change against the window before, a secondary framed summary strip for **Est. cost** and **Tokens**, a **Permission requests** flow chart (how many requests the rules allowed or denied, and how the escalated ones ended: autopilot, you, or a later rule), and a **By agent** table (PRs, merged, revise rounds, median time, cost, tokens per agent profile). Delivery figures need a time window, so **All time** shows only cost and tokens. Expanded PR summaries end with an **Agents** section for that PR and its linked issue.

The board server runs bundled `bin/apm-flow.mjs stats --json` ([running-agents.md](running-agents.md)) in a local checkout (the path you set with **Change** in Stats, else `apm-flow repos`, else a Paseo workspace), caches results for 2 minutes, saves each finished read on disk, and reads that checkout's `.github/apm.example.yml` and your active local profile (`worktreeDir`, `stats.prices`). After a board server starts, the first open of Stats shows the last saved read at once, with the time of that read in **Updated … ago**. The board then reads fresh figures in the background and replaces the saved ones when they arrive. **Refresh** always waits for fresh figures. The first open on a machine with no saved read waits for the read. Costs are API list-price estimates, not a bill, and Antigravity (`agy`) runs are not counted.

The Stats view shows the checkout in use on one line. A screen reader also hears how it was found: a path you set, the machine's repository list, or a Paseo workspace. **Change** (on that row) or **Choose checkout** (in the **No checkout** empty state) opens a path field with **Save**, **Use found** (clears your path) and **Cancel**. The path is checked first; an error such as `Not a checkout of owner/name` or `Use an absolute path` shows next to the field. A save changes only the checkout paths, so an open Settings form is not overwritten. The engine host uses the same lookup, so the saved path applies to it too.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="design/stats-wide-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="design/stats-wide-light.png">
  <img alt="APM Stats view showing four delivery KPI tiles with trend lines, estimated cost and tokens, and the By agent table" src="design/stats-wide-light.png">
</picture>

### Docs

The **Docs** tab, last in the tab bar, lets you read the repository's Markdown files in the board. It lists the `.md` files that Git tracks in the checkout, grouped by folder: the repository root, then `docs/`, then `workflow/spec/`, then each other folder. On a wide screen the list sits beside the file. The first file opens at once. On a phone the list fills the screen. Press a file to read it, and press **Files** to return to the list. **Files** sits in a fixed bar above the file, so it stays on the screen while you scroll. The list keeps its scroll position, and each file opens at its top.

The Docs tab keeps the open file when you switch to another tab and back. A switch to another repository clears it. A file that Git no longer tracks does not open again.

The file shows with the same `Markdown` component as the other views, in the light and dark themes. The view is read only. Relative links and relative images stay inert.

The board server reads the files on the host that runs the board. It finds the checkout the same way as Stats does. The view shows **No checkout** when the host has none, when the saved path was deleted, when it is a subdirectory, or when the checkout there is of another repository. The server reads a file only when all of these are true:

- The path ends in `.md`, is relative and has no `..` segment.
- Git tracks the file.
- The file is a regular file, and it is not a link. Its real path is the tracked name inside the checkout.
- The file is not larger than 1 MB.

The view adds no dependency.

### Tab opens

The board records the time of each tab open in the client. Use these times to find where a slow open spends its time. `npm run bench:tabs` times the server reads only. The recorded times also cover the Paseo transport and the render.

To read the times, press **Settings**, then **About**. The last group, **Tab opens**, lists the last 20 opens of this session, newest first. A row names the tab and the repository. Agents shows **Agents · Full flow** or **Agents · Lite**. A switch between the two modes starts a new open. A tab switch, a switch to another repository, a return from a page such as Settings and a return to the board screen also start a new open. The first open of the board is recorded too.

An open starts when the view or the repository changes. It ends when the first content of the tab is on the screen. The first content is the data the tab shows first, or the error that replaces it. Each row shows these values in milliseconds:

- **total**: the time from the open to the first drawn content.
- **RPC**: the round trip of each read that the open starts. A read answers once. The time runs from the call to the answer.
- **first push**: for each subscription that the open starts, the time from its start to its first event. A heartbeat does not count. The word `cached` replaces the time when the feed already held data when the tab opened. The word `error` or `stalled` replaces the word `ok` when the feed failed or gave no event in 15 seconds.
- **render**: the time from the last data that came before the content was ready to the first drawn content. When all data was cached, render is equal to total.

A row lists only the reads and subscriptions that the tab of the open waits for. A read that the shell starts for every tab, such as the poll of the pull request list while Docs is open, is not listed. A subscription that was already running before the open began is not listed either, because the open did not start it. The one exception is the For you feed: when it already held data at the open, the row shows `cached`. When it was still in flight or had failed, the row does not show `cached`, and the wait counts as render time. A read or a subscription that starts after the first drawn content, such as a background refresh, is not recorded. A read that answers late stays in the row of the open that started it. An open without drawn content shows `not drawn`, and its unfinished reads show `pending`.

To copy the times, press **Copy diagnostics** in About. The text ends with the same list. It holds tab names, repository names, numbers, read names and status words only. The times stay in memory. A reload of the board clears them. The recording adds no request to the server and changes no state in a tab.

### Kept data

The board keeps the last good answer of some feeds and reads on the device. A tab can show this answer at once while the live answer is on its way. The store is `client/kept-data.ts`. The tabs use it for the reads in [Kept reads](#kept-reads). The feeds do not use it yet.

The store keeps these contracts and no others:

- Feeds: `engineStatus`, `inbox`, `runsFeed`, `runtimeFeed` and `forYouFeed`.
- Reads: `boardIssues`, `boardPrs`, `boardIssuePreview`, `boardPrPreview`, `lineAt`, `attentionPage`, `runsPage`, `docsList`, `agentStats`, `supervisorSummary` and `whoami`.

The key of an entry is `apm.kept.v1:<repository>:<contract>`, so each repository has its own entry for each contract. A new answer replaces the old entry. The store gives an entry back only when its value matches the schema of the contract. The store deletes an entry that is older than 7 days, that does not match the schema, or that is not valid JSON.

The store has these limits:

- One entry is at most 256 KB. The store refuses a larger value.
- All entries together are at most 2 MB. When a new entry does not fit, the store deletes the oldest entries first.
- An entry is at most 7 days old.

The store keeps no secret or token. It refuses a value whose text holds a credential. It uses the same credential check as the publication guard (`shared/credential.mjs`): a GitHub token (`ghp_`, `ghs_`, `ghu_`, `gho_`, `ghr_`, `github_pat_`), a bearer token in any letter case, an `sk-` key, a private key header, and the AWS, Slack, Google, npm and GitLab key formats. A prefix alone is not a credential. Text that only names `ghp_` or `Bearer ` is kept. When the store refuses a value, it also deletes an older entry under the same key, so an old answer does not stay as the last good answer.

The store uses `localStorage` when the browser has it and it works. Without `localStorage`, the data stays in memory only and a reload of the board clears it. A write that fails, for example when the quota is full, is ignored.

A tab open can record a kept read as `cached`, as it does for a feed that already held data.

### Kept reads

These reads of the tabs start from the kept answer: `boardIssues`, `boardPrs`, `boardIssuePreview`, `boardPrPreview`, `lineAt`, the first page of `attentionPage` and of `runsPage`, `docsList`, `agentStats`, `supervisorSummary` and `whoami`. The code is `client/kept-read.ts`. Each read works in this order:

1. The tab shows the kept answer at once. The answer must match the schema of its contract. A miss uses the normal loading path.
2. The read starts at once, also when the kept answer is younger than the stale time of the read.
3. A good fresh answer replaces the kept answer and is stored. An answer that holds a repository error inside a successful call is not stored. The older entry stays the last good answer.
4. A failed fresh read keeps the kept answer on screen. The view shows the error with **Retry**. A successful **Retry** removes the error and the mark.

The kept state ends with the first fresh answer of that read. It also ends when the fresh answer equals the kept answer.

`agentStats` keeps one entry for each repository. The entry holds the window with the figures. Stats uses the entry only when the window is the one on screen. An entry with an unknown window is a miss. The store does not keep a saved read that the server marks `stale`. The first page of a Runs section is kept in the same way. A later page is never stored and never replaces the first page. Kept history rows show no **Show more** button, because their cursor comes from an earlier read.

**Old-data mark.** A view that draws kept data shows one muted line, `Old data from 3m ago` (`client/KeptMark.tsx`). It shows on For you, Tasks, Agents › Full flow, Agents › Lite (above the Runs panel), Stats (in place of the Updated time), Docs and the Supervisor today section of For you. The mark goes with the first fresh answer. It stays while a fresh read fails. The signed-in name (`whoami`) has no mark. It is a label only.

**PR actions.** The For you list can show kept PR rows. The review sheet opens on them to read. The sheet offers no **Approve**, **Approve own PR**, **Accept design** or **Request changes** from kept rows. The actions return after the first fresh read of the list for the repository in this session. The sheet checks this again when you press an action. This check also covers the **Retry** of a failed action and the **Send** of a revise message. Tasks shows kept issues as cards without actions, as it shows the local snapshot. What you did earlier is settled only against a fresh list.

**Tab opens.** A kept read that supplied the open is one `cached` entry. The fresh read that follows does not add a second entry for the same read.

Kept data of a feed (`engineStatus`, `inbox`, `runsFeed`, `runtimeFeed` and `forYouFeed`) is not used by a tab yet.

The screenshot scenario `kept` makes the Before and After pictures. It fills the kept store, and it holds the reads of the tabs open. Use `npm run screenshots -- --scenarios kept --views tasks,reviews,stats,docs`.
