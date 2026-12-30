# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.7.5] - 2026-12-30

0.7.5 collects 166 merged changes since 0.7.4.

> **Use 0.7.5. This release deprecates all earlier versions.** We do not support or fix 0.7.4 or any earlier release. Update the CLI and the Paseo plugin to `v0.7.5` (see [Upgrade](#upgrade-to-075)).

### Upgrade to 0.7.5

```sh
npm install -g github:Frees0u1/apm#v0.7.5
paseo plugin update apm --ref v0.7.5
```

Then run `apm-flow doctor` in each repository. A 0.7.4 config loads with no change. Old locations give a warning that names `apm-flow migrate`. Read [Migration](#migration) before you run `apm-flow migrate --apply`.

### Migration

- **One home for each config key.** Repository keys are in `.github/apm/config.yml`. Machine keys are in `settings.yml` in the config home. The run policy is in a machine profile in `profiles/` of the config home. The old layout (the `active` file, the local profiles of each repository and `preferences.json`) still loads, with a warning for each old location. To convert a machine, run `apm-flow migrate` as a dry run, answer each conflict, then run `apm-flow migrate --apply`. The step keeps a backup of each file that it replaces. Follow the [migration guide](docs/configuration.md#migration-guide). It gives the rollback and the order of the rename PR.
- **Old repository file.** `.github/apm.example.yml` still loads in 0.7.5, with a warning. The next formal release stops reading it (#2248). Rename it to `.github/apm/config.yml` before that release. `apm-flow migrate --apply` makes the rename in the working tree. Merge that rename PR last. First, every machine and CI job of the repository must run 0.7.5. Every machine that runs the engine for it must also run `--apply`. A machine that did not migrate loses the values of the keys that the rename removes.
- **Permission grants.** `apm-flow migrate` moves each grant in `permissions.yml` to an `allow` entry. The broker decides as before. apm-flow versions before 0.7.4 do not read entries, so update every machine first.
- **`profile use`.** In the new layout, `apm-flow profile use <name>` sets the default profile for all repositories that use the default. Add `--repo <owner/repo>` to select a profile for one repository.
- **`engine.hostLoad.testRunner` is removed.** The key has no effect and gives a warning. The repository key `testContainer` now selects the container test runner.
- **Time zone and language.** `report.timeZone` is one key at the top level of `settings.yml` for all repositories. The board language is saved in `settings.yml`. Migration keeps both values.
- **Shared settings rewrite.** The next engine tick removes 4 old deny rules (`profile set`, `profile unset`, `profile edit` and `engine handoff`) from the settings file of the primary checkout and adds `ask` rules. Other settings do not change.

### By the numbers

| Measure | 0.7.4 | 0.7.5 |
|---|---|---|
| Merged changes since the previous release | 131 | 166, in about 70 hours |
| Merged changes by agent | Claude 98, Antigravity 21, Codex 10, no agent tag 2 | Claude 105, Codex 31, Antigravity 24, Muse 5, no agent tag 1 |
| Issues closed in the release window | 155 | 184 |
| Change size | 579 files, +40,875 and −5,115 lines | 527 files, +39,105 and −5,009 lines |
| Files in `test/` | 389 | 423 |
| Full test suite (`apm-flow test`) | 5,048 pass, 0 fail | 5,850 pass, 0 fail |

### Highlight: container test runner

With the repository key `testContainer`, `apm-flow test` runs the tests in a Linux container instead of on the host. On a macOS host, many agents that run full tests at the same time overload the file-event daemon `fseventsd`. The container keeps those file events off the host.

We ran this repository on one 12-core macOS host with the same agent capacity. The container runner ran for 23.4 hours in a VM with 8 cores. Then the host runner ran for 18.2 hours. Values from the [host vs container report](docs/reports/host-vs-container-test-runner.md):

| Measure (while tests run) | Host | Container | Change |
|---|---|---|---|
| Full test run, median wall time | 306.5 s | 80.5 s | 3.8× faster |
| Full test run, p95 wall time | 413.1 s | 162.3 s | −61% |
| Host `load5`, mean | 17.18 | 4.44 | −74% |
| File-event probes that timed out (over 10 s) | 22.4% | 0.0% | none left |
| `fseventsd` CPU time for each full run | 47.7 s | 5.9 s | −88% |
| `fseventsd` CPU time for each hour | 206.5 s | 33.8 s | −84% |
| Local result agrees with CI for the same commit | 73.1% | 87.4% | +14.3 points |
| Container runs that fell back to the host | — | 0 of 183 | — |

To turn it on, add `testContainer: {}` to `.github/apm/config.yml`. The machine needs a Docker-compatible runtime. Without the key, the tests run on the host as before. If no runtime answers, a run goes to the host with a one-line warning. For a non-Node stack, set `testContainer.image` or `testContainer.dockerfile` and `testContainer.setup`. On macOS, give the container VM about two-thirds of the host cores. See [Container runner](docs/development.md) for the best practices.

The host runner also got lighter. A full `npm test` makes half of the file events that it made before (1,003,818 to 497,507). The test processes no longer grow the Node compile cache without a limit (about 450,000 files a day before). `apm-flow doctor` and the board warn when `fseventsd` uses more memory than `engine.hostLoad.fseventsdMaxMB` (default 1024 MB), and they name the fix.

### Other measured results

One host, values from the PR bodies:

| What | Before | After |
|---|---|---|
| APM configuration page, first read | 93.3 KB | 32.2 KB (−66%) |
| APM configuration page, warm open | 119 ms | 44 ms |
| APM tab, runs page | 53.9 KB | 41.6 KB (−23%) |
| PR summary, Agents section, with a `stats` read that takes 4 s | about 4,000 ms | under 2 ms (saved read) |
| For you feed, test with 5 follow-ups of 20 reports each | over 100 KB | under 10 KB |
| Engine activity step on a tick with no change (median) | 157 ms | 125 ms |
| `apm-flow stats` | 1 min 51 s | 14 s (warm cache), 68 s (cold cache) |
| GitHub calls of one merge | 8 or more | 2, plus issue reads |
| Quota cost charged for each new turn | fixed 5% | learned from usage history (about 0.4% on the measured plan) |

With the learned cost, quota admission no longer refuses work at 73% use under a 98% limit.

### Features

- **Machine settings and profiles.** One `settings.yml` and a set of machine profiles serve all repositories of a machine. You select a profile for each repository, on the CLI or on the board. `apm-flow settings get | set | unset | edit` changes machine keys under a shared lock. `apm-flow config explain <key>` and the board name the home file and the source of each value.
- **One report time zone.** `report.timeZone` sets the zone of the board clocks and dates, the follow-up schedules, the quiet hours and the role briefs. Board Settings shows the zone.
- **Duplicate guard.** `apm-flow request check` and `request file` warn when an open issue has the same title (`intake.duplicateTitle`, default `warn`). The engine does not start an issue whose title matches a completed issue or a merged PR. It asks the maintainer. Splits and epic requests reuse matching open child issues, and the engine files split children itself, so a plan no longer makes duplicates.
- **Follow-ups you can edit and try.** Edit a follow-up in place on the CLI or on the board. The board can rewrite the question and the hints with AI. `apm-flow follow-up try`, `add --try` and **Try now** run one trial report. The daily report has a defined format with a details part, and it reads well on a phone. When a run needs a permission, the card names the reads that it needs, and you answer each item in Needs you.
- **Answers that grant a command.** When a maintainer answer allows a command, the run that the answer starts can run it with no second card. The supervisor can propose a grant for one run, and only the maintainer's answer binds it. One answer settles the same request from the implementer and the verifier.
- **Safer maintainer commands.** Administrative commands and profile changes ask the maintainer. Before, some of them were denied with no way to approve.
- **Recovery cards.** A stalled implementer card can re-pin the implementer to the model that the profile selects now. A broken model key in a session stops at the first failure, with a card that offers a fresh session or another model.
- **Autopilot.** The supervisor holds a pending request and continues its other work. It allows a screenshot request with no private content, with no card. When a change touches a core contract, the planner asks the maintainer and the supervisor does not approve.
- **PR images.** The board shows PR images in a viewer. `apm-flow pr-assets push` compresses PNG files with `oxipng`, and `apm-flow doctor` warns when `oxipng` is missing in a repository with screenshot checks.
- **Verifier memory prune.** `apm-flow memory prune` proposes which lessons to remove and why. `--apply` applies the approved proposal.
- **Browser work on the right provider.** The engine sends browser work only to providers that can run a browser. Codex takes screenshots in the same way as the other providers.

### Improvements

- **For you and In flight.** Live issues show before their PR opens. Each row has two lines, and the stall reason stays complete on a phone, also for Conflict and Queued. Recently merged rows show diff facts and tags.
- **Decision cards.** All cards use one bubble layout, with A/B/C options, short letter buttons and one note entry. The supervisor recommendation shows one time. The PR card explains a skipped or failed approval. The Review sheet has one action row with Approve as the main action.
- **Board details.** The quota dial shows the window that runs out first. The Quiet row names the provider that ran out and how to clear it. Phone touch targets are at least 44 px. The attention chip opens Agents › Lite with the attention filter. An empty Tasks view has a **New request** button.
- **Board in Simplified Chinese.** Every view had a text review. Terms are the same in all views, and untranslated fragments are gone.
- **Faster engine and board.** The engine batches its GitHub reads, reads less of the event log on each tick, and skips work on a tick with no change. `apm-flow status` reads only live and recent runs. Board feeds wait longer after a failed delta and clear kept data when the account changes. See [Other measured results](#other-measured-results).
- **State size.** State retention also applies to signals, reviews and engine logs.
- **Model choice.** New Codex profiles use the standard model for Explore work. `apm-flow doctor` warns when a light model is the first choice of an implementer.

### Fixes

- **Engine.** A requeued revise turn no longer runs again after it pushed a new head. A stalled implementer gets a new card after its hold is released. An accepted design with work left no longer closes its issue with no follow-up. A same-head handover keeps its verifier proof. The provider of a queued reviewer is a preference, and an engine handoff moves queued jobs. The end of a host-load pause records one resume.
- **Supervisor.** The supervisor agent no longer starts in plan mode with no access to its own commands. Ordinary Autopilot approvals work again with the screenshot checks. An ack of a verified review needs an approval on its head.
- **Board.** Needs you does not count items that the supervisor still works on. The sidebar and the supervisor use the same midnight for their counts. A handled supervisor card shows its note one time. **Move** moves a Ready card. Dotted config keys no longer wrap inside a word. Stats labels no longer collide on a 390 px screen. The text "1 needs attention" is now good English.
- **Config.** The removal of a retired key works on every write path. Migration always puts `identity` and `appSlug` in the section of the repository.
- **Permissions.** A `gh` read with a `$(...)` argument that only reads is judged like the assignment form. Screen capture commands wait for the maintainer.
- **Stats.** Stats count engine runs in Paseo worktrees and archived Codex sessions, and read slow-RPC lines without access to the Paseo home.
- **Cleanup.** A not-planned close removes the unpushed branch and records its last commit. `pr-assets` uses the identity of the current repository. Upgrade advice checks no longer read the state folder of the machine.

## [0.7.4] - 2026-12-27

0.7.4 collects 131 merged changes since 0.7.3.

> **Use 0.7.4. This release deprecates all earlier versions.** We do not support or fix 0.7.3 or any earlier release. Update the CLI and the Paseo plugin to `v0.7.4` (see [Upgrade](#upgrade-to-074)).

### Upgrade to 0.7.4

```sh
npm install -g github:Frees0u1/apm#v0.7.4
paseo plugin update apm --ref v0.7.4
```

Then run `apm-flow doctor` in each repository. A 0.7.3 config loads with no change. These old items give a warning:

- `intake.language` is now `submit.language`. `dispatch.maxImplementers` is now `dispatch.capacity.implementer`. The engine uses the old value for the new key (#2099). Doctor, `apm-flow config check` and the board show the warning. `apm-flow migrate --apply` moves the keys and keeps the format and comments of the other YAML lines (#2111).
- A grant or a permission rule with no `id` is an old format. `permissions entry` and `permissions ls | list` write one warning to stderr and change no file. `permissions grant | ls | list | revoke` keep their output (#2171).
- An older state folder, older skills, an older engine or an older plugin give a warning that names the fix. This applies when the kit can read them safely. Before, they stopped the engine (#2103).

Two defaults change. The bound supervisor now rotates at 20 briefs or 12 hours with no `supervisor` key, and after a kit version change (#2134). The engine host keeps at least `engine.minTickGapSeconds` (default 10 s) between two ticks of one repository (#2027).

### By the numbers

| Measure | 0.7.3 | 0.7.4 |
|---|---|---|
| Merged changes since the previous release | 154 | 131, in about 43 hours |
| Merged changes by agent | — | Claude 98, Antigravity 21, Codex 10, no agent tag 2 |
| Issues closed in the release window | — | 155 |
| Change size | — | 579 files, +40,875 and −5,115 lines |
| Test files | 335 | 389 |
| Full test suite (`apm-flow test`) | 4,232 pass | 5,048 pass, 0 fail |
| Board messages in the text catalog | 0 | 2,027 (English), with a Simplified Chinese catalog |

Measured results from the PRs (one host, values from each PR body):

| What | Before | After | PR |
|---|---|---|---|
| First `apm.inbox` event | 31.9 KB | 499 B (−98%) | #2178 |
| First `apm.runs` event | 26.7 KB | 3.2 KB (−88%) | #2178 |
| First `apm.for-you` event | 11.4 KB | 10.4 KB (−9%) | #2178 |
| First `apm.engine.status` event | 40.6 KB | 8.1 KB (−80%) | #2170 |
| All first events of the board shell | 76.4 KB | 43.8 KB (−43%) | #2170 |
| Open time, APM tab | 7,714 ms | 6,710 ms (−13%) | #2163 |
| Open time, Agents tab | 3,905 ms | 3,477 ms (−11%) | #2163 |
| Open time, Tasks tab | 1,293 ms | 1,095 ms (−15%) | #2163 |
| Open time, For you tab | 2,338 ms | 2,909 ms (+24%) | #2163 |

After the first event, five board feeds send only the changed items and fields (#2189). The engine writes the activity history in day shards (#2029) and updates the hot projection from an index (#2046). On a generated history of 140,000 events (41 MB), the activity step of an unchanged tick takes a median of 89 ms.

### Highlights

- **Permission entries** (#2132, #2155, #2126, #2171, #2179, #2180, #2186, #2191, #2193, #2215). Repository rules, profile rules, grants and local entries are one list of entries. Each entry has a role, a match, a decision (`allow`, `ask` or `deny`), a scope and an optional expiry. Your entries apply before the kit rules, and the strictest match wins. Manage them with `apm-flow permissions entry add | list | edit | remove` or on the board (**Settings** > **Permissions**). `apm-flow permissions rules [<role>]` shows the effective list in broker order. When one role gets the same safe request answered `once` 3 times in 24 hours, the engine proposes an `allow` entry. You can edit the pattern on the card.
- **Follow-ups** (#2077, #2091, #2102, #2162, #2172, #2183, #2085). A follow-up is a question about a subject that a read-only agent answers on request or on a schedule. `apm-flow follow-up add | list | show | schedule | report | remove` manages them. The engine runs scheduled reports when quota allows and keeps the last 20 reports. The board has a follow-up list, a report view, **Report now**, pause and resume, and an add form.
- **Board in Simplified Chinese** (#1959, #1983, #2051 and 22 more). **Settings** > **Language** sets the board language with no reload. The same choice sets `report.language` for every repository on the host. Engine text, decision cards, notifications and server results use the board language. CI checks that each catalog is complete, and a lint rule stops new literal UI strings (#1978, #1980).
- **Board web page** (#2050, #2067, #2082). With `web.enabled` on, the plugin serves the real board to a browser on `web.host:web.port`. The server guards the address and the origin. The setting is off by default.
- **Park an epic** (#2210, #2213, #2217, #2211). `apm-flow epic park <n>` and `apm-flow epic release <n>` add or remove the `Epic:Parked` label. The engine starts no new work on the items of a parked epic. Each epic card on Tasks has a **Released / Parked** switch. Epics and split parents show in a separate **Trackers** section.
- **Smaller and faster board feeds** (#2154, #2163, #2169, #2170, #2178, #2189). See [By the numbers](#by-the-numbers). A tab shows its kept answer first, with an old-data mark, and allows no PR action from kept data.

### Added

- Config: `submit.language` sets the language of GitHub text and repository documents (default `en`). A profile or the board can replace the repository value (#1971, #2133).
- Config: `quota.providers.<p>.startWorkPercent` and `weeklyAskPercent` for each provider (#1987).
- Config: a `motion` verification entry for UI changes (#2194). `apm-flow init --propose` proposes a `screenshots` entry for a web UI, and doctor warns when it is missing (#2081).
- `apm-flow init --propose` prints suggested implementer rules for the detected stack. It writes no entries (#2177).
- `apm-flow quota restored <provider>` restarts waiting work with fresh agents after an account change (#2110).
- `apm-flow repos prune` removes old entries from the repository registry (#1989).
- Doctor: the `codex.userRules` check lists user-level Codex `allow` rules that the broker does not approve (#2185).
- Request: a draft and an epic item can set the Design or Explore mode (#2076).
- Board: a worker option on a decision card can carry a note (#2184). An approval card shows the supervisor status of a PR that the maintainer account wrote (#1951).
- Board: client open time of each tab, divided into RPC round trip, first push and render (#1988). `bench:tabs` reports the bytes of each read and first event (#2153). Each tick step records the number and the wall time of its `gh` calls (#2052).
- Docs: a roadmap for APM without Paseo (#2090) and an exploration of batched merges for slow CI (#1998).

### Changed

- Board: the view tabs are in the order For you, Agents, Tasks, Stats, Docs, APM (#1961). Decision cards show engine options in one row, with one filled button and the details at the bottom (#2221).
- Board: an In flight card always shows why it is stuck and what clears it. A `Working` label that no agent can clear is a Needs you card (#1954). The sidebar and the board title count Needs you and In flight over all repositories (#2065).
- Engine: every worker agent has the name `#<issue>/PR<pr>/<role> <task>` (#1956). Request agents start in the `APM/draft-request` workspace (#1955).
- Engine: an implementer run stays open during its own test, and gets one more turn when its commits are not pushed (#2008).
- Quota: the engine counts a started turn until a later usage read, and refreshes a blocked pool itself (#2165). A quota failure while fresh usage shows the provider available goes to a **stale credentials** state (#2152). `apm-flow resume --provider` refreshes usage before it clears the pause (#2087).
- Every brief and skill gets the resolved output languages (#1986). The profile and config templates have a profile for each provider and a `top3` profile (#1979).
- `apm-flow stats --flow` does not count a handover that planned reviewers took as unverified (#2219).
- Board notifier: no epic item reads and at least 10 s between live reads (#2026).

### Fixed

- Config: with no `permissions.trustedDomains` key, the broker trusts the kit list of documentation hosts. With the key, it trusts the kit list plus the entries (#2200). A schema error in the merged config stops the load before the broker uses it (#2208).
- Engine: the engine asks a planner with no plan again for the whole report (#2201). A handover with no PR in the report finds the open PR of the issue (#2139). The review step no longer skips the planned reviewer (#2057). The engine covers or stops a live bound implementer session with no run (#2054).
- Engine: a tick records the newest default-branch commit when the config at the recorded base is invalid (#2097). Hot update checks the config of every registered repository before any change (#2096).
- Codex: the worktree git folder is writable in the sandbox, so `git commit` works with no user-level allow rule (#2168).
- Board: feeds keep their errors during subscription start (#2086). The shell shares its engine feeds and opens no duplicate subscriptions (#2163).
- Privacy check: a generic temp path passes, and the engine checks a filing when it holds it (#2104). A decision note with a URL path segment named `home` no longer makes the engine retry without end (#1981).
- Supervisor: a `--file` filing inside the checkout needs no card (#1941). The supervisor reads `held` and `heldWhy` before it answers a permission wait (#2220).

### Security

- Permissions: `xargs`, busybox or toybox `xargs` and GNU `parallel` can add stdin operands that the broker cannot see. These commands no longer pass as reads or as unattended allows (#2149, #2196, #2209).
- Permissions: a read saved to a file outside every worktree gets `deny` with a pipe hint (#2136). The broker holds an unreadable line with its reason (#2056).
- Permissions: a network request in the supervisor skill goes to `ask`. A page fetch of a trusted domain runs with no question (#2049). The implementer may `curl` its own server on a loopback address (#2129).
- Permissions: `.apm/tmp` is the scratch folder of a run. The system temp area stays held (#2084).
- Permissions, smaller fixes:
  - A program word with a folder part (#2159, #2197, #2207).
  - `uv run python` (#2125).
  - npm with no root `package.json` (#2048), and registry queries for go, pip and npm (#2151).
  - `fold` filters and version queries (#2106).
  - `base64` decode is a read (#2095).

### Internal

- Engine: one factory opens the backend, and no code outside `backends/` imports Paseo (#2078). The backend contract is a set of types with a shared conformance suite (#2055).
- Engine: the activity history is in day shards with incremental writes (#2029), and the hot projection reads a per-shard index (#2046). The engine host combines nudges and keeps a minimum gap between ticks (#2027).
- Board: a kept-data store for tab feeds and reads (#2154). Delta pushes after the first event (#2189).
- Kit rule: the docs and each role state backward compatibility (#2098).
- Tests never write the real repository registry (#1989).
- Board i18n: a catalog format and a glossary of kept terms (#1959, #1982). The strings of every view moved into the English catalog (#1990, #1997, #1999, #2012, #2019 and more).

## [0.7.3] - 2026-12-25

0.7.3 collects 154 merged changes since 0.7.2.

> **Use 0.7.3. This release deprecates all earlier versions.** We do not support or fix 0.7.2 or any earlier release. Update the CLI and the Paseo plugin to `v0.7.3` (see [Upgrade](#upgrade-to-073)).
>
> We deleted the old CI prerelease packages: the GitHub releases and tags of the form `vX.Y.Z.<run>.<hash>`. CI stopped publishing prereleases in #1786. A prerelease is now a local build only ([local prereleases](workflow/spec/merge.md#6-local-prereleases)).

### Upgrade to 0.7.3

```sh
npm install -g github:Frees0u1/apm#v0.7.3
paseo plugin update apm --ref v0.7.3
```

Then run `apm-flow doctor` in each repository. If you use Paseo 0.22 or later, update now. Earlier APM versions cannot connect to a Paseo 0.22 daemon that has a password (see **Fixed**).

### Highlights

- **Host load guard** (#1750, #1756, #1768, #1839). The engine starts no new work while the load on the host is over its limit. It reads the busy share of the CPU (not only the load average) and macOS memory pressure. Below the limit, the engine starts new work by CPU headroom. Above 80% of the limit, it makes one new start in 5 minutes. Work in progress, merges and cleanup continue. Settings: `engine.hostLoad` ([Configuration](docs/configuration.md#host-load-guard-enginehostload)). The engine sends `engine.host-overloaded` one time after a pause of 30 minutes.
- **Shared test slots** (#1832, #1873). `apm-flow test` runs `commands.test` in the checkout root. It first waits for a free slot that all checkouts on the host share. `engine.hostLoad.testSlots` sets the number of slots (default: one for each 6 cores). `commands.test` has no default value. With no test command, the full-test step passes with a warning (#1856).
- **For you redesign** (#1794, #1819, #1854, #1888, #1911, #1916). The server makes the For you model, and `apm-flow status` uses the same classifier. **Needs you** has a category filter and a total badge. **In flight** is one pipeline of all other open PRs, closest to merge first, with a stage chip, the merge facts and the queue position. It replaces the Merge queue panel and the revise sections. **Recently merged** shows the newest merges, 2 rows for each page. In autopilot mode, supervisor cards show their status, and handled cards stay visible for 10 minutes.
- **Agents tab: live line** (#1707, #1820, #1872, #1877, #1885, #1905). Full flow shows the live line only. The engine keeps a hot line file (one day plus the open issues). Lanes are in order of how close they are to done, and one state model gives that order. A waiting-for-dispatch area, the merge state and the queue position are on the line. Ship and plan-done have exit motion. Idle plan-only lanes are hidden, and Tasks cards show a **Planned** chip. A footer link opens the history of an issue.
- **Shared robot avatar** (#1787, #1816, #1828, #1829, #1908, #1925). Every card, sheet and run row draws one robot in the style of the promo video, with idle, asking and paused motion. Same-brand providers have one icon, and the role badge or label identifies the role. The Paseo aliases `agy` and `codebuddy` keep their provider color.
- **Held intake filings** (#1798, #1917). The planner and the bound autopilot supervisor file intake issues on this repository without a maintainer card. For other roles, the engine keeps a copy of the draft and answers the run at once. After the maintainer approves, the engine files the issue with the bot identity. This also works after the run ended.

### Added

- CLI: `apm-flow request check | file --body-file <path>` reads a Markdown body from a file (#1892).
- CLI: an in-process entry point that takes the arguments, environment, working folder and output streams and returns the exit code (#1883).
- Handover preflight checks the ponytail-review run, the remerge-diff result and the required skills (#1811).
- Notifications: change the channel of an event on the **Notifications** page (#1608). `apm-flow profile edit` addresses a notification event by its dotted id (#1607).
- Board: the epic card shows the done state of each item and a progress bar in percent (#1785).
- Task brief sheet: engine rows, slot waits, fix and stale labels, readable titles and one-line times (#1865). Approval rows name the approver and show one row for each GitHub review (#1889). The rework entry shows its reason and count, the engine actor and the stale review head (#1853).
- Engine: a merge attempt on a PR that is already merged opens a **GitHub refused the merge** card (#1817).
- Eva report: a permission section by provider and role (#1823, #1830, #1837), and a comparison with the previous window of the same length (#1652).
- Eva records the origin, size and domain of each merged delivery (#1651). The snapshot reads packed runs from `runs/archive` and shows the quality cohort number (#1619). Each selected proposal gets a readable fix that a maintainer can do (#1650).
- SEO: a FAQ page, `llms.txt`, a social preview image and an early-stage note in the READMEs (#1808).
- Docs: the incident report of the 2026-12-23 host overload, and host best practices (#1796).

### Changed

- Quota admission: before a turn starts on a guarded pool, admission adds an estimate of the running turns to the session window. It starts at most one new turn on each usage refresh. Backlog promotion checks the weekly windows and the estimated session windows (#1930).
- Quota: the probe releases the other runs of a pool when its first reply succeeds, not when its turn ends (#1851). The quota hand-off opens its decision at once when the reset is far away (#1826), and offers only providers that are not paused (#1901). The engine reads the reset time of a Claude 5-hour limit banner and does not trust a stale backend error (#1849).
- Engine: the verifier timeout counts only working time, and a run that ends closes its asks (#1899). A planner, reviewer or verifier whose agent is gone at quota resume gets a fresh run, not a stalled card (#1898).
- Engine: an issue ask card does not show a worker's own close-issue option (#1918).
- Decision cards: the static help of engine options is behind an info icon, with a compact layout (#1919). On a phone, each option reads as its own choice (#1902). The PR card and the merge hold card do not repeat the hold facts (#1926).
- Board: one content width and left edge for every tab (#1782). Engine state shows as labels, not sentences (#1662). Merge queue rows have one line of meta (#1822). Merge purple is the GitHub merged purple `#8957e5` (#1848). The APM Engine panel and the Stats summary are smaller (#1649).
- Board: one loading rule with **Retry** for every view that waits on a subscription (#1791). One subscription hook subscribes again after a drop (#1778). The board server sends a heartbeat on every subscription (#1788). Tasks and About show content before the GitHub read ends (#1654).
- Board: an engine permission takes `--note`, and a usage error shows its first line (#1907).
- Report contract: a continued turn gets a short schema reminder instead of the full JSON Schema (#1852).
- Skills: the `apm-work-issue` skill text that every first implementer turn loads is shorter (#1857). Supervisor and motion rules moved into the role skills (#1928). New process rules for guard tests, measurement load and hotfix review findings (#1863).
- CI: tests run in four parallel shards, and the static scans run in the lint job (#1755). CI publishes no GitHub prerelease (#1786).
- Identity: the `gh` and `git` wrappers read the token from a quick file and start no Node process (#1764, #1769).
- `AGENTS.md` names the skills that this repository requires: `asd-ste100` for English text, `ponytail-review` for self-review and `oil-ui` for board design. The rule also applies to manual work outside the engine (#1932).

### Fixed

- Paseo: the engine and the board connect through the daemon's owner socket. Paseo 0.22 writes no local-credential file, so before this fix a daemon with a password refused APM with `Password required` (#1758).
- Report job: when the engine stopped ticking, the job reloads the APM plugin one time (#1752).
- Board: the Tasks view no longer renders in a loop in the read-only preview (#1740). The belt tread loop no longer blocks `runAfterInteractions` on web (#1871). Transient UI state resets when a dialog closes or an item changes (#1663).
- Paseo backend: an archived agent in error reads its timeline again on every list (#1825).
- Cleanup: a merged PR head that is not local no longer makes a merged branch look unpushed (#1927).
- CLI: `start` and `skills check` read their target from the parsed positional, so a flag before the target is not the target (#1896). The CLI closes the Paseo connection on every exit and keeps an allowed `--provider` (#1674). The CLI parses options one time and does not change `argv` (#1704).
- Repos scan: retry git one time under spawn pressure and report `git could not run` (#1895).
- Doctor: names a process that has no name resolution (#1759).
- Intake card: in a held `request file` line, backticks inside single quotes, an unquoted glob and a leading `~` count as shell expansions. The card then disables **File** (#1897, #1915).
- Memory and state: the server forgets per-repository maps when a repository goes away (#1724). Memo caches have a size limit (#1701). The engine backend evicts agent-keyed maps (#1745). The engine deletes per-run leftovers and expired entries (#1710), and it cleans queue, intent and run state on failure paths (#1657). Poll loops and listeners stop when a stream ends early (#1659). Scripts and test runs delete their temporary folders (#1676, #1753, #1861).

### Removed

- Agents tab: the replay console, the range sheet, the Log column and the Replay tag. Full flow shows the live line only (#1833).
- For you: the Merge queue panel and the **Approved · Waiting for engine** and **Agents revising** sections. **In flight** replaces them (#1854).
- CI prereleases: the CI prerelease job (#1786) and all old CI prerelease GitHub releases and tags (`vX.Y.Z.<run>.<hash>`).
- A tracked `node_modules` link (#1775).

### Security

- Permissions: the autopilot supervisor cannot deny an escapes-worktree request, so a broken command waits for the maintainer (#1815). `invariant:credentials` denies a `sed`, `grep` or heredoc that names a guarded path in its text only (#1736). An inline intake filing behind a wrapper, an `env` prefix or a `cd` out of the worktree needs a card (#1798).
- Permissions: every role may read the help and documentation of any tool (#1737), skill scripts and skill-folder finds (#1741). Inside the worktree: `git revert`, `git diff --output` (#1743), `pkill` of the run's own processes and `ln -s` (#1766), and the run's own Claude task folder (#1734). The implementer may read the notify log (#1774).
- Permissions: live sessions get refreshed compiled settings on each tick (#1620). Replay judges each event in the run's recorded worktree (#1894). A Monitor wait on the run's own task output still waits for the maintainer (#1812). A shell keyword used as an argument no longer makes a wait loop unreadable (#1913). Deliberate kit denies open no rule-gap card, and **Ignore** holds (#1767).

### Internal

- Code health: the CLI command table and command groups are in modules (#1746, #1772). The engine has separate functions for each job of the reconcile, route, admit and Paseo create steps (#1711, #1718).
- Shared code: common helpers (#1660, #1692, #1694, #1725) and one atomic file writer (#1658). One lock helper checks the owner before release (#1661). One TTL promise cache (#1691) and one two-step confirm helper (#1733) replace local copies. The board uses `useReducer` for groups of related flags (#1776). Lookup tables replace long branches (#1641, #1681, #1690, #1693).
- Lint: new rules against silent fallbacks, effects with no dependency array, missing cleanup of temporary state, and long functions (#1639, #1689, #1719).
- Tests: fewer CLI starts and smaller test files (#1867, #1876, #1878, #1879, #1890). A Node compile cache stays between runs (#1880). `test/setup.mjs` sets `APM_IDENTITY=human` (#1827). A slot for the whole host limits the full test runs (#1832).
- Tools: `npm run screenshots -- --ref` works for the Agents page (#1731), and Agents screenshots wait until the line settles (#1862). `bench:tabs` uses the person's own `gh` login and shows a read as `n/a` when the ref has no server method (#1655, #1656). `policy-diff` archives `skills/` through one path list (#1900).

## [0.7.2] - 2026-12-23

0.7.2 collects about 660 merged changes since 0.7.1. It replaces the earlier `[Unreleased]` notes, some of which described the lander role and the Gemini CLI provider that this release removes. APM still runs inside [Paseo](https://paseo.sh): the engine is a Paseo plugin. A standalone version is planned.

### Highlights

- **Architecture v3: one writer, a deterministic engine** (#277, #278). The engine is the only writer of workflow state. It plans, dispatches, routes reports and merges approved PRs itself; the lander role is gone. Planners, reviewers and verifiers run in their own detached checkouts. Engine state goes through one storage interface (files and in-memory backends), is written by UTC day, and is packed into daily archives.
- **Three-mode supervisor** replaces the overseer (#793): `idle`, `copilot` (advice on decision cards) and `autopilot` (routine permissions, stalls and qualified approvals under strict gates). Briefs have an event ledger with ids, `apm-flow supervisor ack`, bounded retry and a dead-letter log. **Bind this chat** gives autopilot rights to a claimed supervisor chat (#1540). The kit records supervisor process defects and prints a daily summary (#1552).
- **Agents tab**: a factory view of every work item on a lane through Plan, Implement, Review, Verify, Approval and Merge, with a ship belt in merge order, the supervisor in the control booth, live updates, full-screen mode and a replay console (Last day, week or month; 1–60× speed). A **Full flow / Lite** switch shows the run slots alone in Lite; the Runs panel moved there from the APM tab (#1603).
- **Notifications by event** (epic #1529): one event catalog and one emit path, per-event rules and templates in config (`push`, `inbox` or `off`), issue and PR references in the log, board notices as catalog events, an autopilot flood guard, and a read-only **Notifications** page with event channels and history (#1600).
- **Intake and epics**: `apm-flow request check | file | verify` validates an intake draft, files it once and reads it back (#1377, #1382). An epic and its items file in one call, and `apm-flow status` and the board show an epic with its items (#1576, #1586, #1587). `request file --upstream` replaces `apm-flow feedback` (#1579). Engine roles get a held ask for `request file`; the maintainer sees the draft on the card and may edit it before filing (#1590, #1596).
- **Board redesign**: new tokens, primitives and motion; **For you** (decision cards on top, then PRs by what they wait for), Tasks, APM, Agents, Stats and Docs tabs; a phone layout for every tab; optimistic updates on Approve, Move and decisions.

### Added

- Providers: Muse (`muse`) and OpenCode (`opencode`) are built-in providers next to Claude Code, Codex, CodeBuddy Code and Antigravity CLI. A provider can have quota pools (`provider:pool`). An opt-in provider balancer picks the supervisor provider and suggests a drafting agent, with visible reasons.
- Engine: a dependency-aware priority queue for `Ready` dispatch and `Backlog` promotion (GitHub's native blocked-by first). A merge queue (FIFO, one PR at a time) that merges only on CI that ran against the current `main`, and parks a PR whose CI is red only because `main` is red.
- Engine: pause, resume and close one piece of work (`apm-flow work pause | resume | close`, `--wait-for`); hand work back (`apm-flow work handback`); relay a maintainer instruction to the bound implementer (`apm-flow say`); hand off issues pinned to a provider that cannot take work (`apm-flow engine handoff --from <provider>`).
- Engine: Non-blocking mode suspends a run that waits on the maintainer and frees its slot, then resumes it cleanly. No-new-work drain, graceful off and hard off per repository.
- Engine: needs-user reports carry options and a recommendation and open an ask decision; answering resumes the work. Decision cards offer Reply, Block or Park, Close as not planned, and a temporary discussion session.
- Engine: a failed worker start is retried twice with backoff before a decision card opens. Paseo transport errors are classified and reconnected inside the tick. A slow tick or a stale heartbeat raises an alert in status, the board and doctor.
- Quota: 5-minute usage samples, a 12-hour history and a burn speed in %/h; only session windows pause a provider; the whole engine pauses while every provider is quota-paused; a pinned turn waiting on a paused provider opens a quota-handoff card.
- Profiles: `apm-flow profile drop-provider` removes a provider from a profile in one checked write; `profile use` names the issues still pinned to a dropped provider. Built-in profile templates are served from the kit.
- Board: Agents, Stats (KPI tiles, trend lines, permission-flow Sankey, cost and tokens), Docs (read the repository's Markdown) and Notifications views; a merge queue panel; a quota dial and speed gauge with a 12-hour curve; Holds; Supervisor today on For you; Live updates and GitHub connection flows; About with redacted diagnostics; a lite or rich sidebar.
- Board: a GitHub webhook listener (off by default) with signature checks, replay protection and targeted refetch; routine ticks reuse a cached snapshot while it is live.
- Kit: the `apm-request` skill, `docSkills` (a writing skill by language, `asd-ste100` for English), configurable self-review skill (`ponytail-review`), skills evidence per run, `apm-flow mcp list` and batch MCP authorization across repositories, `apm-flow cleanup --orphans`.
- Quality: ESLint with repository rules (no silent catch, no provider branches, no timers in the engine, no issue references in comments), file-size and unused-export ratchets, a docs link check, a lifecycle state chart and property test, a board feature map, and `npm run screenshots` and `npm run bench:tabs` without Paseo.

### Changed

- The state `PendingPick` is now `Ready` everywhere (one-time migration, no compatibility) (#930).
- Board: Reviews is now **For you**; Merging is removed; Stats is the last tab. Decision cards use plain words with internal details under Details.
- One config key for the implementer cap: `dispatch.capacity.implementer` replaces `dispatch.maxImplementers` (#1063).
- Engine agents are named by role and workspaces by issue; implementer agents are grouped under `<repo>/agents`, the supervisor under `APM/Supervisor`.
- Performance: a warm `apm-flow` read worker for board reads, lazy CLI subcommands, per-process caches of git facts and config, an activity projection for the Agents tab and Stats, and per-tab reads. The Agents and Stats tabs open in under 500 ms.

### Removed

- The lander role: the engine merges approved PRs itself.
- The overseer: replaced by the supervisor.
- The Gemini CLI (`gemini`) provider; use Antigravity CLI (`agy:gemini`).
- `apm-flow feedback`: use `apm-flow request file --upstream`.

### Security

- Permissions v2 and its follow-ups: a POSIX-aware command parser in the broker, joined lines judged part by part with the strictest result, credential paths denied, symlinks resolved before a read, a privacy check on every GitHub publication, and no agent role may run `apm-flow identity token` or set `Blocked`.

## [0.7.1] - 2026-12-06

### Fixed

- Engine: failing `gh` calls now preserve the exit code and the first lines of token-redacted `stderr` (without repeating the GraphQL query text) in `engine.json` `error` and `apm-flow engine status`, and the engine host logs repeated identical tick errors once with a repeat count on recovery or change (#209).

- A job queued before the current snapshot whose PR or issue has since closed no longer starts. It waits 2 minutes for a lagging snapshot, then leaves the queue. Before, only retries were checked, so a lander queued on the approval of a PR that merged meanwhile (the v0.7.0 release PR) still started and was stopped two minutes later.
- The board's engine host finds a repository's checkout in the machine's repository list (`apm-flow repos`) before looking at Paseo workspaces, so archiving a repository's last workspace no longer stops its engine ("no local checkout of … on this host"). The Settings path still wins, and the **Agent statistics** hint says where the checkout came from.

## [0.7.0] - 2026-12-06

### Added

- Architecture v2: an engine with a run registry, and config v2 (epic #169; specs `workflow/spec/engine.md` and `workflow/spec/config.md`). No v1 compatibility code: v1 state is imported once by `apm-flow migrate`.
  - **Run registry.** `runs/<run>.json` and `events.jsonl` in the state directory, keyed by run and owned by the repository (`overseer claim` does not move them), are the only record of runs. Each run has an explicit state machine: `queued`, `starting`, `running`, `waiting`, `ended`, `reported`, `published`, `recorded`, `failed`, `lost`, `no_report`, `cancelled`. Only the engine creates runs; `apm-flow status` and `engine runs` read the registry and nothing else (not `agents.md`). `report parse --record` (v1, until W6) no longer touches it.
  - **One admission gate.** `admit()`, shown by the new `apm-flow admit --role <r> --issue <n> [--pr <n>] [--json]`. It reads the registry, the runtime layer (pause, provider pause, hold, defer) and the effective config (capacity per role, providers, models), never a v1 file, and returns every reason it refuses, plus the provider, model, thinking (also in Paseo terms) and permission policy. A paused provider is skipped for the next one in the role's list.
  - **Backends.** One interface (create with `apm.*` labels, list by label, status, last turn, send, answer a permission request, archive). Paseo is the only backend v2 implements (W2); an in-memory one serves the tests. There is no plain CLI process backend and no backend that starts runs inside another agent.
  - **Paseo backend.** Workers are Paseo agents started over the engine's own daemon connection (`~/.paseo/local-credential`, read on every connect; without `@getpaseo/client` installed, `engine tick --paseo` says so). Each carries the labels `apm.repo`, `apm.issue`, `apm.pr`, `apm.role`, `apm.run` and `apm.worktree`, metadata `apm.run`, and the run id as its idempotency key; no agent is auto-archived. One worktree per issue: the first run makes it (`branch-off` a new `agent/issue-<n>`, `checkout-branch` an existing one, `checkout-pr` for a PR), later runs of the issue reuse its live workspace. Provider, model and thinking go through the Paseo mapping (`agy` is `antigravity`, `codebuddy` is `codebuddy-code`); an empty model is the catalog's default and the permission mode maps to the provider's own mode id. Every tick lists each live run's agent by its `apm.run` label, so a hook event lost during a plugin reload costs one tick; a run whose tick died before it recorded the agent adopts the listed agent's handle.
  - **Launcher.** One prompt per role with a report envelope (implementer through the apm-work-issue skill, verifier with the `apm-verifier` rules, planner, lander), with the report contract and JSON Schema in the prompt and the run id to put in the block; workers no longer post their own report. The lander's steps are in its prompt: it only merges and cleans up (no deploy, no `postMerge` or `preMerge`, no fleet hold), and the prompt names the maintainer whose approval authorizes the merge. Codex alone also gets the role's envelope as Paseo's `outputSchema`, and a bare JSON answer counts as its report. Titles read `[apm:<role> <target>] <issue or PR title>`. A re-asked agent that still shows the turn that failed is not asked again until a newer turn arrives.
  - **Engine host.** The board's server runs one engine per repository in its settings: every `engine.intervalSeconds` (default 30 s) it runs the bundled `apm-flow engine tick --paseo` in the repository's checkout, so a failing or slow repository never delays another. The `agent.turn.after`, `agent.close.after` and `agent.permission.before` hooks of an APM run only bring the next tick forward. `engine tick` without `--paseo` still starts nothing.
  - **`apm-flow start <role> <n>`** (replaces `spawn`) asks the engine for a run: it queues the job, which the engine admits and starts on its next tick. `<n>` is the issue for implementer and planner and the PR for verifier and lander; an implementer with `--pr` is a revise. A reviewer cannot be started until its report envelope exists.
  - **Signals and decisions.** A durable signal queue (`signals/`, keyed, deduplicated, `apm-flow engine ack`). Decision requests (`decisions/`) are answered with the new `apm-flow decide <id> <option> [--note <text>]` and listed with `apm-flow decide list`.
  - **Engine tick.** `apm-flow engine tick` runs snapshot, reconcile, collect, publish, quota, route, maintainer signals, fill, signals, overseer briefing and health (`engine.json`), one at a time (`engine.lease`). Lost, failed and reportless runs are retried within the budget or open a decision, never silently dropped. A report naming another run, issue or PR is not taken as this run's. `ready` signal keys name the PR or issue (`ready:verifier:pr-30`). `apm-flow engine status|runs|signals` show the result.
  - **Result delivery and publishing.** The engine collects every report itself, from two sources in order: the `apm-report` block in the agent's last message, then the outbox file `<worktree>/.apm/outbox/<run>/report.md` (for long reports and artifacts; a regular file inside the worktree only, never a symlink out of it; `apm-flow init` git-ignores `/.apm/` and every launch adds it to the repository's `info/exclude`). Without a valid report of the run, the agent is re-asked at most twice, then the run is `no_report` with the sources checked. Every worker prompt ends with the report contract (schema, run id, outbox). The publisher, inside the engine and with the bot identity (`identity: app` uses the App token), validates the report and posts it complete with the run id (a lenient block without `v` or `next` goes to GitHub filled in, so strict readers and verdict labels see it) as the `apm:report` comment on the PR or issue (never twice for one run, judged by trusted comments only), syncs the verdict label for a verifier, and archives the agent when the role's policy says so, removing its outbox folder; a run is routed once its report is published. A report that fails to publish three ticks in a row raises a `run` signal and keeps being retried. Workers never post reports themselves.
  - **Verifier rules.** A verifier still running after `verifier.timeoutMinutes` (default 20) is archived and marked `lost`, then retried or put to the overseer. Every `PendingReview` PR has a verdict for its head or a verifier: otherwise the engine queues one, subject to `admit()`.
  - **Snapshot.** One paged GraphQL query is cached in `snapshot.json`. `apm-flow status` reads it while it is under 2 minutes old, and lists live runs, runs needing attention, pauses, holds and open decisions.
  - **Config v2.** One schema in `shared/config-schema.mjs` for the CLI, the engine and the board, exported as `workflow/spec/config.schema.json` (`apm-flow config schema`). Layers: kit defaults -> `.github/apm.example.yml` -> the active local profile in `~/.config/apm/repos/<owner>/<repo>/` (`APM_CONFIG_HOME` overrides the base) -> runtime entries, with a source per value. A profile is complete on its own (no `extends`). Repository templates in `.github/apm/profiles/` (`balanced`, `claude-only`, `codebuddy-only`, `frugal`, written by `apm-flow init`) are not a layer: `apm-flow profile new <name> --from repo:<template>` copies one, `profile diff <name> repo:<template>` compares. Unknown keys are warnings with a suggestion; repository facts in a profile and roles outside the allowed providers are errors. `dispatch.capacity.<role>` sets concurrent runs per role.
  - **Runtime layer.** `runtime.json` holds `override`, `pause` (all, or one provider; a provider cooldown is a provider pause with an end), `hold`, `defer` and `rule` entries. A corrupt `runtime.json` is never overwritten: writes refuse, readers warn, and the engine starts nothing until it is fixed.
  - **Commands.** `apm-flow config get|explain|check|schema` and `config --sources`, `apm-flow profile ls|show|use|new|set|unset|diff|save|export`, `apm-flow override add|ls|rm`, `apm-flow pause`/`resume`, `apm-flow defer`/`undefer`, `apm-flow rules add|ls|rm`, `apm-flow runtime ls|prune`, `apm-flow permissions ls|grant|revoke` (grants apply under every profile). `apm-flow init` creates and activates the local profile `default`; `quota set` and `identity keys` write the active profile.
  - **Permissions.** Five role policies (`read`, `review`, `implement`, `land`, `overseer`), each a list of capabilities, replace the hand-written permission templates (`workflow/templates/permissions/`, `workflow/templates/agy-settings.json` are gone). A compiler turns a policy into Claude Code and CodeBuddy tool rules, Codex sandbox flags or agy rules; `apm-flow permissions policy [<role>] [--provider <p>] [--json]` prints it, and a local profile may replace a policy with `permissions.policies.<policy>`. A command manifest names the capabilities and roles of every `apm-flow` command (a test fails for a command without an entry). A permission broker answers a run's requests: approve inside the policy or a grant, deny what the role clearly may not do (with the rule), anything else pending for the maintainer (the run waits, a `permission` signal is queued, and runs again once the maintainer answers in Paseo); "Always allow" writes a grant. The engine decides each request an agent lists once, on its tick, and answers approve and deny on Paseo. `read` covers only the run's worktree, the repository and the APM state (a read of `~/.config/apm` or `~/.paseo` waits for the maintainer); `find`, `git --output`/`--no-index` and `rg --pre` are not reads; `gh` with `--jq`, `--template` or `--web` is not a GitHub read, and `gh api` with a field flag (also attached, `-fbody=x`) is a write. A grant never covers a joined or hidden command (`&&`, `;`, `|`, `$(...)`) unless it names exactly that line, and "Always allow" widens to `<two words> *` only for an unclassified command with a sub-command (`npm view *`), recording anything else exactly. The agy rules are generated from the policies and the manifest; a repository's `.github/apm/agy-settings.json` now only adds groups to them (this repository's: its typecheck and lint) and is refused when it redefines a kit group or gives a role an `apm-flow` command the manifest withholds. Spec: `workflow/spec/permissions.md`.
  - **Board: the APM panel** (replaces the overseer chip and sheet; `docs/design.md` section 9). The lane chip is the engine chip (state, profile, live runs, items waiting on you); it and a new toolbar segment **APM** open the panel, one repository at a time. **Status**: the engine header (Pause all / Resume, Retry now, Start overseer, which ticks the engine so it creates its overseer agent, Open overseer; **Paused (quota)** when every allowed provider is paused or out for quota: the engine's quota pause from Paseo's usage, or usage over the gate admission applies) with failed preflight checks; **Waits on you** (decisions, permission requests with Deny / Allow once / Always allow, dropped once the agent no longer lists them, PRs awaiting approval, PRs with no verdict); **Runs** with filters and a run sheet (timeline, delivery, Retry, Cancel while the run works, Open conversation); Providers (the usage Paseo reported, `paused · quota` with the threshold and when it resumes), Runtime and Capacity (per role, with a live override marked). **Settings**: profiles (switch with a diff, new, from template, diff, suggest as template), the overrides strip, the effective config grouped with a source badge per value (`kit`, `repo`, `profile`, `grant · all profiles`, `override · until …`), a save footer with a confirm dialog, and the override dialog. The gear is renamed **Board settings**. The panel reads `apm-flow engine panel --json` and `config --sources --json` in the checkout; every action runs an `apm-flow` command with `--by <gh login>`. New commands: `engine panel`, `engine run <id>`, `engine retry|cancel <run>`, `engine permission <run> <request> deny|once|always`, `profile edit <name> --changes <json>`, `runtime rm <id>`, `runtime extend <id>`; `decide --by`. Card avatars match the Paseo agents the engine labelled (`apm.repo` with `apm.issue` or `apm.pr`), and an agent whose conversation is gone opens the engine's overseer agent (`overseer.json` `agent`).
  - **Preflight.** `apm-flow doctor` also runs the engine's preflight, cached in `preflight.json`: identity, Paseo at least `requirements.paseo` (now `>=0.19.1`), hook commands that name files that exist, policies that compile, a fresh `engine.json`. `apm-flow identity check [--offline] [--json]` runs the identity checks alone.
  - **Breaking: landing only merges and cleans up.** The fleet hold, `merge-lock --fleet` and `--issue`, and the `preMerge` and `postMerge` config keys are removed (`migrate` drops them with a note), and so is `.github/apm/pre-merge.md`. The merge lock is per base branch (`apm-flow merge-lock acquire|release --pr <n> [--base <branch>]`, `--base` defaulting to the clone's default branch) and only orders landers on that base, taken and released under a mutex so concurrent landers on different bases keep each other's locks; `spawn`, `dispatch` and `watch` no longer wait on it. The lander locks, rebases, waits for checks, merges, deletes the branch and worktree, closes the issue and reports `done`; it runs no deploy and no post-merge steps. The engine then appends a `merged` event `{ repo, pr, issue, base, sha, files }` (every file, also past gh's 100) to `events.jsonl` once GitHub shows the merge (it looks again for a few ticks, for merge queues and auto-merge), queues a `merged` signal and archives the issue's ended agents. `.github/apm/post-merge.md` is now a maintainer's upgrade checklist. Run `apm-flow skills update --provider <name>` for the changed skills.
  - **Breaking: `.github/apm.yml` is no longer read.** Without an active local profile every command stops and says to run `apm-flow migrate`. `migrate` is a one-time import, a dry run unless `--apply`: `.github/apm.yml` becomes the active profile (repository facts left out, listed for a PR); `PAUSED_DISPATCH`, the quota guard's `PAUSED`, `dispatch.json` provider cooldowns, `deferred.txt`, `holds/` and quota `override*.json` become runtime entries; agents still `running` in `agents.md` (and `previous/*/agents.md`) become runs in state `lost`. It keeps a backup, never deletes the old files, is a no-op when run again, and refuses while the repository's facts live only in `.github/apm.yml`.
  - **Maintainer signals.** The engine acts on a maintainer's signals itself, from the snapshot: an approval with land starts a lander, a revise or an accepted design an implementer phase, and a reply on a `Blocked` issue resumes it. A signal is acted on once, without acks.
  - **The overseer is a decision agent.** The engine briefs one overseer Paseo agent per repository (`apm.role=overseer`, on the profile's `overseer.provider`/`overseer.model`, or the claiming session's own agent) with each open decision request, once per agent, so a decision briefed to an agent that is gone goes to its replacement; the overseer answers with `apm-flow decide`. The engine brokers its own overseer agent's permission requests under the `overseer` policy, so it can answer headless. `apm-flow overseer start` claims the repository (only `overseer.json` changes, nothing is archived) and prints profile, engine health, preflight, quota, rules, runtime entries, open decisions and runs in seconds, and resumes the claim when the same Paseo session starts again; `apm-flow overseer checkpoint` fails while a decision is unanswered. The maintainer's standing instructions become `apm-flow rules add` entries, listed in every brief. The apm-overseer skill is rewritten as judgment guidance only. Backlog promotion still needs a maintainer-led overseer session: the engine does not promote.
  - **Quota from Paseo.** Usage comes from Paseo's provider usage (`usage.json`, refreshed every tick); admission skips a provider over its threshold, and the engine writes a provider pause while usage is over `quota.pausePercent` and clears it when the window resets (a maintainer's pause is never touched; a failed or empty usage report, or a daemon without the usage RPC, is unknown and clears nothing). The provider CLI probes (`claude -p` stream, `agy usage`, Codex session logs) are gone.
  - **Breaking: the v1 loop is removed.** `apm-flow dispatch`, `watch`, `ack`, `report start`, `report post`, `report parse --record`, `quota resume` and the `dispatch` schedule job are gone, and with them `agents.md`, `handled.txt`, `acks/`, `holds/` (a `hold` is now a runtime entry), `watch.json`, `dispatch.json`, `PAUSED*`, `runs.jsonl`, `logs/dispatch.log`, the rate-limit cooldown parsing and the config keys `dispatch.timeoutMinutes` and `dispatch.cooldownMinutes`. `apm-flow schedule` installs only `report` and `audit`. The board's overseer chip shows the engine (Running or Off) from `engine.json`, `usage.json` and `runs/`. Workers hand their report back in their last message or the outbox and never post it; landing merges and cleans up only. `apm-flow migrate` still imports the v1 files once, dropping `dispatch` from `schedule.jobs` and the two retired keys with a note that names the v1 `dispatch` launchd or systemd unit to remove by hand.
- Machine-level APM repository discovery (`apm-flow repos [list] [--json] [--scan <dir>]...`): `apm-flow init`, `apm-flow setup` and repo-scoped CLI commands record and refresh each repository's slug, canonical primary checkout path and last-seen timestamp in `${APM_CONFIG_HOME:-${XDG_CONFIG_HOME:-~/.config}/apm}/repositories.json` (no secrets). `apm-flow repos` works from any working directory, supports read-only `--scan` fallback roots for checkouts containing `.github/apm.example.yml` or `.github/apm.yml`, de-duplicates by slug (registry over scan), and reports missing, moved or non-git checkouts as skipped without failing (issue #150).
- A first-class `codebuddy` dispatch provider for CodeBuddy Code (`codebuddy`/`cbc`): headless `codebuddy -p` runs with `--permission-mode acceptEdits`, model tiers (`light: hy4flash`, `standard: hy4std`, `deep: deepseek-v4-pro`), `models`/`roles`/`efforts`, a `code-review` review tool, `~/.codebuddy/skills`/`.codebuddy/skills` and `~/.codebuddy/agents`/`.codebuddy/agents`, plus a local permission profile (`apm-flow permissions init codebuddy`) and a doctor headless-access check mirroring Claude Code. It has no quota reader, so the quota guard never pauses on it (issue #142).
- The issue and label audit reports existing GitHub issue problems without blocking the CI result.
- Optional `quota.startWorkPercent` reserves provider quota for work already in flight by deferring new implementations and automatic Backlog promotions. The personal config template includes a single-Claude example with a 75% start threshold, two implementers, one independent reviewer per PR in round two, and Sonnet model settings by size and role. Update the overseer skill with `apm-flow skills update --provider <name>` for interactive dispatch.
- Board cards: the breathing ring on running agents is much stronger (wider opacity and scale swing, an outer ring and a soft halo), and pressing or tapping an avatar opens a profile sheet (name, role, provider, model, state, time) with an **Open conversation** button instead of jumping straight to Paseo. An agent with no conversation shows why in place of the button (issue #94).
- Board: the Reviews board says why an approved PR is not landing. A PR whose issue is Blocked (a lander stopped with `needs-user`) leaves Pending merge even when its own label was never moved: it shows in Working in the Blocked color with a **Waiting on maintainer** chip and the issue's "Needed" text. An approved PR queued behind another landing's merge lock or fleet hold shows **Queued: PR #N is landing…** (issue #100).
- A per-run `runId`: `apm-flow report start` gives each agent run a unique id (`run:<id>` in `agents.md`), `apm-flow report post --run <id>` embeds it in the `apm-report` block as the optional `run` key, and `report parse --run <id>` matches it, so concurrent or back-to-back runs of one role never collide. Reports without `run` still parse by time and role. `workflow/spec/report.md` and its JSON Schema changed; run `apm-flow skills update --provider <name>` (issue #115).

### Removed

- **Breaking: `apm-flow spawn` is gone**, with the detached CLI process it started. Ask the engine with `apm-flow start <role> <n>` instead. There is no plain CLI process backend and no way to start runs inside another agent (the overseer skill starts every worker with `apm-flow start`); the backend interface stays for one to be added later.
- A per-run `runId`: `apm-flow spawn` and `apm-flow report start` give each agent run a unique id (`run:<id>` in `agents.md`), `apm-flow report post --run <id>` embeds it in the `apm-report` block as the optional `run` key, and `report parse --run <id>` matches it, so concurrent or back-to-back runs of one role never collide. Reports without `run` still parse by time and role. `workflow/spec/report.md` and its JSON Schema changed; run `apm-flow skills update --provider <name>` (issue #115).
- CI and the Release workflow now verify the board installs from a Git source and reaches `running` in a throwaway daemon, failing before a release is tagged when that path breaks; OVERVIEW documents installing and upgrading from a release tag (issue #34).

### Fixed

- Engine: failing `gh` calls now preserve the exit code and the first lines of token-redacted `stderr` (without repeating the GraphQL query text) in `engine.json` `error` and `apm-flow engine status`, and the engine host logs repeated identical tick errors once with a repeat count on recovery or change (#209).

- Architecture v2: the engine stops a live run whose work closed under it (its PR merged or closed, its issue closed, for 2 minutes): the agent is archived and the run cancelled. No verifier starts on a PR a lander is merging. In the live acceptance run, the lander's rebase of PR #186 started a second verifier, which kept running after the merge.
- Architecture v2: a lander or implementer runs the repository's checks without asking (`npm run typecheck`, `npm run lint:skills`, `npm run build`: `npm test` and `npm run test|typecheck|lint|check|build[:x]` are the `test` capability; release, deploy and publish scripts are not). The broker expands `~/` to the home directory, and the kit an agent may read is its provider's whole skills and agents directories, so `ls ~/.codebuddy/skills` is a read. In the live acceptance run, a lander waited on `npm run typecheck`.
- Architecture v2: an agent may read the APM kit it follows without asking: the APM skills and agent files installed for its provider (`~/.codebuddy/skills/apm-polish-pr/SKILL.md`) and the `apm-flow` package. Other files outside the worktree, the repository and the APM state still wait for the maintainer. In the live acceptance run, a revising implementer waited on reading its own skill.
- Architecture v2: `@getpaseo/client` is a runtime dependency. A global `apm-flow` (installed from Git or a release) had it only as a development dependency, so `apm-flow engine permission` failed with "@getpaseo/client is not installed", and `apm-flow engine cancel` cancelled the run without stopping its agent. The board was not affected.
- Architecture v2: the permission broker no longer sends basic read-only lines to the maintainer. A line joined with `|`, `&&`, `||` or `;` is approved when every part is a read the role may do and output goes only to `/dev/null` (`git log | head -5`, `ls -la .apm/ 2>/dev/null`, `git show x | grep -c y`). A `gh` `-q`/`--jq` filter or template is a read unless it mentions the environment. `sort`, `cut`, `tr`, `echo`, `basename`, `dirname`, `which` and `git symbolic-ref <ref>` are reads. Command substitution, input redirection, output to a file and brace expansion (`{a,b}`) stay pending. In the live acceptance run, implementers waited on such lines for over half an hour.
- Architecture v2: the permission broker counts more read-only git commands as reads: `git remote` (`-v`, `show`, `get-url`), `describe`, `cat-file`, `grep`, `rev-list`, `for-each-ref`, `name-rev`, `shortlog`, and `git config --get`/`--list`. In the live acceptance run, implementers waited on `git remote -v`. `git remote add` and a `git config` that sets a value still wait for the maintainer.
- Architecture v2: an implementer's `needs-user` or `failed` always leaves its issue in `Blocked`. The publisher moves it there when the worker did not; a worker that stopped before claiming the issue had left it in `PendingPick`, and the engine started it again and again (#171–#173 in the live acceptance run). A permission request left pending is also decided again each tick, so a grant or a broker fix settles it without the maintainer.
- Architecture v2: the permission broker reads CodeBuddy's requests. ACP providers send the tool call in Paseo's `detail` (`execute` with a shell command, or a read, edit or write path), not in `input`, so every CodeBuddy request used to stay pending for the maintainer. In the live acceptance run, implementers waited on `apm-flow doctor --offline`. An approve or deny now selects the request's one-time action.
- Architecture v2: capacity counts the engine's live runs only. Before, `Working` issues left by v1 without an agent (#88, #98, #109 on this repository) filled every implementer slot, so the engine started nothing. Such an orphan is now adopted once as a `lost` implementer run and raises a decision request; it is never retried by itself.
- Architecture v2: the board plugin builds in Paseo again. The engine's daemon connection moved from `shared/` to `server/paseo-connect.mjs`, because Paseo bundles `shared/` for the client and refuses Node modules there. A boundary test now refuses a Node built-in in `shared/`.
- Architecture v2 acceptance (epic #169): `providers.<name>.skillsDir` and `agentsDir` are objects (`{user, project}`, plus `format` for `agentsDir`) in the config schema, as the adapters and the spec have them, so `apm-flow migrate` no longer refuses a v1 `.github/apm.yml` that sets them; its refusal names the values to fix instead of always asking to move repository facts. The engine no longer restarts closed work: a retry (of a lost, failed or no_report run, or a decision's retry, including runs migrated from the v1 ledger) whose issue or PR is not open is dropped once a snapshot 2 minutes after it was queued still does not show it, and a migrated v1 lander takes its issue's open PR. The overseer skill and the engine spec say how an ordering rule ("Size:S first") is applied: the overseer queues those issues with `apm-flow start`, which the engine fills before other ready work (scenario A11 revised).
- `apm-flow report parse` no longer reads a report left by an earlier run on the same issue or PR: it considers only trusted reports of the agent's role posted since its run started (`--since`, or the start time on its `agents.md` line), so a worker that exits without posting is recorded as missing (issue #115).
- Bot identity fails closed. With `identity: app` (or `APM_IDENTITY=app`), the `gh` wrapper and git's `push`, `fetch`, `pull`, `clone` and `ls-remote` stop with a clear error when the GitHub App token cannot be minted, instead of running as your own login (issue #114).
- `apm-flow identity token` reads only the `identity` setting, so an unknown config key or label group from a newer branch no longer blocks or silently empties it. An `identity` value other than `human` or `app` is an error.
- Local git commands and `gh --version` still work without a token. The wrappers resolve the kit through its physical path (renamed or symlinked checkouts, linked worktrees), and `apm-flow doctor` recognizes any wrapper directory.
- Headless `agy` implementers and landers now complete a run in a linked worktree (issue #117). The shipped `agy-settings.json` and kit template gain a `git-worktree` group of `write_file` rules for the run's own git directory (`<primary>/.git/worktrees/<name>`) and the shared `objects`, `refs`, `logs` and `packed-refs` of `<primary>/.git`, so `git add`, `commit`, `merge` and `rebase` work without turning the sandbox off; the command rules stay in `write`. Not granted: `.git/config`, `.git/hooks`, the App key and cache directories. New placeholders `{gitdir}` and `{gitcommon}`. Missing command rules are added: `apm-flow issue-state` (implementer, lander), `apm-flow merge-lock` (lander only) and `apm-flow identity check` (every role, read-only). `apm-flow doctor` warns when a repository file lets a role write the worktree but has no `{gitdir}` rule. Existing files keep working unchanged.

### Added

- Dispatch, worker exits and `quota resume` change `dispatch.json` under one mutex, so concurrent runs cannot lose a cooldown. Existing quota configuration is unchanged (issue #116). Docs and the overseer skill changed: run `apm-flow skills update --provider <name>`.
- A per-run `runId`: `apm-flow report start` gives each agent run a unique id (`run:<id>` in `agents.md`), `apm-flow report post --run <id>` embeds it in the `apm-report` block as the optional `run` key, and `report parse --run <id>` matches it, so concurrent or back-to-back runs of one role never collide. Reports without `run` still parse by time and role. `workflow/spec/report.md` and its JSON Schema changed; run `apm-flow skills update --provider <name>` (issue #115).
- Tasks cards on the Paseo board show chips under the title for priority (the repository's two highest in the danger and warning colors), size, issue type and mode, at most three with `+N` for the rest, read from the labels and issue type the board already loads (issue #104). Chips are not filters and cannot be switched off yet; linked PR and age are not chips.

### Changed

- `docs/configuration.md` now documents the object shape of `providers.<name>.skillsDir` (`user` and `project`) and `providers.<name>.agentsDir` (`user`, `project` and `format`, `md` or `toml`) next to the provider table, with a YAML example (issue #171).

- Formal releases start from `0.6.0` and default to the next patch in the latest released series. Only the GitHub repository owner can authorize the next minor with an Approve review whose body is exactly `/release-minor X.Y.0`. Tagged release builds use the plain version. Later main builds retain their commit hash.
- Rewrote both READMEs to present APM as the technical program manager for AI-driven development, with localized line drawings of the workflow, concise throughput figures and a feature highlights section. Kept one Paseo Tasks screenshot in each README and put the detailed board examples in its guide.

## [0.6.0] - 2026-12-05

### Changed

- The README is now short and aimed at new users: highlights, a quick start, screenshots, the workflow diagram and a documentation index. The detail moved, unchanged, into `docs/` (`setup.md`, `configuration.md`, `workflow.md`, `overseer.md`, `board.md`, `headless-permissions.md`, `bot-identity.md`, `figma-design-review.md`, `development.md`). A Simplified Chinese README, `README.zh-CN.md`, mirrors the English structure (the `docs/` pages stay English), and both READMEs start with a language switcher. Links from `workflow/spec/`, `OVERVIEW.md`, the config templates and `apm-flow doctor` hints to README sections now point at the docs pages (issue #97).

- Phase markers are read from a comment's leading marker lines (consecutive `<!-- tool:word -->` lines at the top, in any order; the last phase marker wins), not only its first line. A comment that starts with `<!-- apm:report -->` and then carries `<!-- apm:design-review -->` is now a design review: **Accept** on the board no longer refuses it and `apm-flow status` reports `design-ok`. The CLI and the board share one reader, `shared/markers.mjs`, so the phase list cannot drift. `apm:blocked` and `apm:report` are read the same way. A marker further down the text, or after a blank line, still does not count. `workflow/spec/states.md` and `report.md` changed (issue #122).

- Design review screenshots are pushed to the repository's `pr-assets` branch (`pr-<PR>/<short sha>-<name>.png`) and embedded as `https://github.com/<owner>/<repo>/blob/pr-assets/pr-<n>/<file>?raw=true`, instead of uploaded with `gh --attach`: GitHub's attachment upload refuses GitHub App installation tokens, so agents writing as the App could not meet the requirement. The verifier accepts both forms. `workflow/spec/design-review.md`, `README.md`, the work-issue and overseer skills and the verifier changed: run `apm-flow skills update --provider <name>` and restart overseer sessions.

- `apm-flow audit` and `apm-flow labels check` now report an open PR still labeled `Blocked` while its linked issue is not `Blocked`. `workflow/spec/states.md`, `README.md`, and the overseer skill document `Blocked` on PRs (board places them in Working, not Pending merge; overseer clears `Blocked` on unblock via `apm-flow pr-label <pr> <state>`) and the `apm-flow status` `No watch is running for overseer <id>` warning (issue #103). Skills changed: run `apm-flow skills update --provider <name>`.

- Built-in `agy` work and review commands no longer pass `--effort={effort}` (which `agy` rejects alongside depth-suffixed model names such as `gemini-4-neon-medium`). Built-in `agy` / `agy:gemini` `models.M` and `models.default` now start with `gemini-4-neon-medium` (fallback `gemini-4-neon-high`, keeping `L` starting with `gemini-4-neon-xhigh`), and `agy:claude-gpt` `models.M` starts with `claude-opus-5-5-medium`. `apm-flow model <issue|role> --json` reports the effort implied by the chosen model name for providers whose command does not pass `{effort}`, and `apm-flow doctor` warns (`agy.effort.<target>`) when a configured `agy` command passes `--effort` together with a depth-suffixed model (issue #82).

- New `apm-flow issue-state <issue> <state>` (one state label, the others dropped; the overseer and agent skills use it instead of `gh issue edit` for state changes), and `apm-flow pr-label` accepts `Blocked`. The board no longer shows a Blocked PR in Pending merge even when approved. `apm-flow status` warns when an overseer is online without a running watch, and the overseer skill now says a queued or handed-off signal is handled (ack it, restart the watch). Skills changed: run `apm-flow skills update --provider <name>`.

- `apm-flow watch` knows the fleet hold: while an upgrade lands it stays quiet about signals, the pool and ready issues (nothing can be dispatched), still reports ended agents, and returns `fleet hold released: …` once when the hold ends. The overseer skill changed: run `apm-flow skills update --provider <name>`.

### Upgrade notes

- The GitHub repository is now `Frees0u1/apm`. Install the CLI with `npm install -g github:Frees0u1/apm` and the Paseo board with `paseo plugin install git:Frees0u1/apm`. The npm package is also renamed to `apm`. Uninstall the old global package before installing the new one, then refresh any configured GitHub App wrapper paths. Existing checkouts can update `origin` with `git remote set-url origin https://github.com/Frees0u1/apm.git` and follow the [repository rename instructions](workflow/spec/config.md) to migrate local state, GitHub App keys and board settings.
- Verdict labels (issue #64): upgrade apm-flow first. An older apm-flow reports a config that lists the `verdict` group as invalid, so `doctor`, and every agent's preflight with it, fails until it is upgraded. Then run `apm-flow labels sync` so the repository has `Verdict:Pass` and `Verdict:Fail` (copy both from the template into `labels` in `.github/apm.example.yml` first, or leave them out to keep verdicts off the board). Run `apm-flow skills update --provider <name>` and restart overseer sessions: a verifier's `pass` and `fail` now need `head`, and `report post` refuses one without it.
- Landing now takes the merge lock and follows `preMerge` steps (apm-work-issue, apm-polish-pr, the overseer skill): run `apm-flow skills update --provider <name>` and restart overseer sessions. A lander on older skills does not take the lock, so upgrade every machine that lands.
- The apm-work-issue, apm-polish-pr and apm-overseer skills changed (the reviewer is set when a PR is created): run `apm-flow skills update --provider <name>` and restart agent sessions.
- The apm-work-issue, apm-overseer and verifier instructions changed for design review: run `apm-flow skills update --provider <name>` and restart overseer sessions. Design agents upload screenshots with `gh pr create --attach` / `gh pr edit --attach`, so their machine needs GitHub CLI 2.99.0 or newer.
- The overseer skill changed again (it checks every issue's model before dispatch and sizes unlabeled issues first): run `apm-flow skills update --provider <name>` and restart overseer sessions.
- The overseer skill changed for quota fallback and auto-recovery (`watch` recovery wakeup and `quota resume --dispatch` / `dispatch --force`): run `apm-flow skills update --provider <name>` and restart overseer sessions.
- Unsized work no longer runs on the deepest setting: the built-in `models.default` is now `M` (Claude: opus, then sonnet, at medium effort; agy and its pools likewise). A Size:M issue now also runs at medium effort (`efforts.M: medium`). To keep the old behavior, set `providers.<name>.models.default: deep` (and `efforts.M: high`) in your `.github/apm.yml` (doctor warns only when `models.default` starts with a deeper tier than the `M` entry).

### Added

- `apm-flow hold <number:signal|number:comment@time>... --reason <text> [--for <dur>] [--id <id>]`, `apm-flow hold release <key>... [--id <id>]`, and `apm-flow hold list [--json]`: first-class signal holds in `holds/` (separate from `acks/`) so the overseer can intentionally hold an unhandled signal (such as waiting on maintainer confirmation; a signal queued behind other work or handed to an agent is still acked) without spinning `apm-flow watch` or leaving it stopped (issue #81). Every watch skips active holds while still waking on unrelated signals, newer signals on the same PR/issue, ended workers, and timed hold expiry; `apm-flow status` (text and `--json`) surfaces held signals with their reason and optional expiry. Acking a held signal clears its hold, and a new overseer claim archives `holds/` to `previous/` alongside `acks/`. The overseer skill changed: run `apm-flow skills update --provider <name>`.
- Board, Tasks: show agent avatars on `Working` issue cards (including folded `PendingDesign`) and on issue cards in any other column with an active (running or needs-input) agent, using the same overseer ledger lookup (`#<issue>` across current `agents.md` and archived `previous/*/agents.md`), Paseo snapshot merge, tooltip, past-agent rule, and active pulsing ring as PR cards; cards with no recorded agent show none (issue #101).
- Brand: Deep Space Blue three-peak APM visual identity — canonical vector SVGs (marks, outlined horizontal lockups, app icons, favicon, and optical sidebar icons), multi-size PNG exports (16–1024 px), and brand tokens in `docs/assets/brand/`, applied to the Paseo sidebar icon (`index.client.tsx`), the board toolbar and onboarding screen (`client/brand.tsx`, `client/Screen.tsx`), and `README.md`, with dedicated light and dark variants and unchanged workflow state colors (issue #105).
- Versions of builds from `main`: `<major>.<minor>.<x>-<short hash>` (for example `0.5.13-0211f54`), the latest release tag's major and minor, `x` the commits since that tag, and the merged commit's hash. `scripts/pack-main.mjs` packs a stamped copy of the checked-out commit and prints the `.tgz`; this repository's post-merge steps install it instead of `npm install -g .`. Nothing is committed per merge, so concurrent PRs do not conflict on `package.json`, and the Release workflow still tags only a manual version bump, which moves the minor ([CONTRIBUTING.md](CONTRIBUTING.md#release)).
- `apm-flow merge-lock acquire --pr <n> [--issue <n>] [--fleet] [--timeout <minutes>] | release --pr <n> | status`: one landing at a time per repository. The lander acquires it before its rebase (a second lander waits its turn; exit 3 after the timeout, default 30 minutes, and the lander hands back `failed` so the overseer retries) and releases it after the post-merge flow or whenever it stops; a lock not refreshed for 2 hours is ignored. `--fleet` also stops `apm-flow spawn` (exit 3) and `apm-flow dispatch` from starting agents and waits until no other agent in `agents.md` runs, so a merge that changes what agents use never lands under running ones ([landing.md](workflow/spec/landing.md)).
- `preMerge` config key: a Markdown file of repository steps the lander follows after taking the merge lock and before the rebase; `apm-flow doctor` checks it like `postMerge`. This repository's `.github/apm/pre-merge.md` holds the fleet when a PR changes `bin/`, `workflow/`, `skills/`, `agents/`, the package or the shared config, and `.github/apm/post-merge.md` now reinstalls the global `apm-flow` from the merged `main` first, updates the installed skills, syncs labels and runs doctor before the board plugin update.
- Board: a **Stats** view, the toolbar's third segment, with what the agents spent per role and per issue (runs, active time, tokens, estimated cost at API list prices) for 24h, 7d, 30d or all time; an **Agents** section at the end of a PR's summary; and an **Agent statistics** section in Settings for a checkout path per repository. The board's server runs its bundled `apm-flow stats --json` in a checkout of the repository found among the Paseo workspaces on the host, cached for 2 minutes. `apm-flow stats` prints `<$0.01` for a cost that rounds to zero (issue #50).
- `models.default` may name another entry of `models` (`default: M`): unsized work then gets that entry's models and its `efforts` entry. `apm-flow model <issue> --json` reports where the size came from (`sizeFrom`: `label`, `mode` or `default`, with `label`, `entry` and a `note`), `apm-flow spawn` (dry run and real run) prints the resolved model, effort and size source, `apm-flow pool` marks issues with `[no Size label]`, and `apm-flow doctor` warns (`models.<target>`) when a worker's `models.default` starts deeper than its `M` entry (issue #75).
- Quota fallback, auto-recovery and manual re-dispatch in the workflow kit (issue #73):
  - Runtime rate-limit fallback in `apm-flow dispatch`: mid-run limits record per-provider cooldowns in `dispatch.json` (`providerCooldowns`, keeping pools such as `agy:gemini` and `agy:claude-gpt` isolated) and immediately retry the same worktree on the next available provider in the role's configured list (`dispatch.roles.<role>`, else `dispatch.providers`, else `[dispatch.provider]`), resolving each chosen provider's own model, effort and local permissions (fixing fallback runs that previously inherited the primary provider's model from `nextJob()`, and supporting `land` runtime fallback). Works even when `quota.enabled: false`.
  - Detailed exhaustion explanations on operator surfaces only (no GitHub comments): `PAUSED` (shown read-only in the board's `OverseerSheet`), `apm-flow quota`, read-only `apm-flow status` (text and `--json`, zero live probes), `logs/dispatch.log`, desktop notifications (`notify`), and `apm-flow watch` all name every provider tried, why each was skipped (quota threshold, probe error or runtime cooldown), and the earliest reset time (single-provider configs included). Narrow role exhaustion (e.g. `planner`) no longer clobbers `PAUSED` while `implementer` still has an available provider.
  - Automatic recovery and re-dispatch on reset: `evaluateQuotaGate()` / `quotaGate()` re-checks quotas and cooldowns even when `PAUSED` exists and clears `PAUSED` as soon as any provider's window or cooldown resets (also expiring cached probe errors once their stated retry time passes); scheduled `apm-flow dispatch` resumes blocked work automatically, and `apm-flow watch` wakes once on pause, sleeps quietly while paused, and wakes with `quota recovered: <provider> available…` on recovery.
  - Manual re-dispatch controls: `apm-flow quota resume [--hours <n>] [--provider <name>] [--dispatch] [--json]` now clears `PAUSED`, runtime cooldowns in `dispatch.json`, and cached probe errors in `quota-*.json` (with `--dispatch` starting `dispatch` immediately), and `apm-flow dispatch --force` bypasses quota pause and cooldowns for an immediate one-shot run.
  - `apm-flow spawn` preserves pool targets (`agy:gemini`, `agy:claude-gpt`), surfaces fallback selections, and exits 3 with the exhaustion explanation when every configured provider is unavailable instead of silently launching `dispatch.provider`. Also fixed `agy` role settings rendering during `spawn --dry-run` before a worktree exists.
- Verdict labels on PRs and a **Revise** column on the board's Reviews tab (issue #64).
  - **Labels.** New label group `verdict` with `Verdict:Pass` and `Verdict:Fail`, in both config templates. The verifier stays read-only: `apm-flow report post` labels the PR from the verifier report it posts. The other verdict label is removed.
  - **Pinned to a commit.** A verifier's `pass` and `fail` now carry `head`, the full SHA of the PR head it checked. The label holds only for that commit:
    - a late report for an older head never sets it;
    - `apm-flow pr-label` (after every push), the dispatcher after each run on a PR, and the new `apm-flow verdict <pr>` clear it once the head moves; a push made outside the workflow is caught at the start of the next dispatcher run, or by `apm-flow verdict` with no PR, which re-syncs every open PR that carries a verdict label;
    - a verifier `needs-user` on the head, or one without a `head`, leaves neither label;
    - a draft has neither, and a design draft's verdict no longer counts once the draft is Ready for review.

    `apm-flow report template --head <sha>` fills it in. `labels check` flags two verdict labels on a PR, or one on an issue.
  - **Board.** The Reviews tab places PRs by these labels. A PR labeled `PendingReview` or `Working`, or with no state label, goes to **Revise** (amber, Summary only) on `Verdict:Fail` and to **To review** on `Verdict:Pass`. Without either label it stays where it was before.
  - **Shield.** Code reviews in To review and Revise show a shield: green **Verification passed**, red **Verification failed**, gray **No verdict**. A repository that lists no verdict labels gets no shield.

  Pending merge, drafts and `Blocked` PRs are placed as before ([report.md](workflow/spec/report.md#verdict-labels), [docs/design.md](docs/design.md) 2.3).

### Changed

- Board, Reviews: a PR still labeled `Working` is in To review when it carries `Verdict:Pass`. Before, the board looked for a verifier report comment newer than the head commit's date. It no longer reads PR comments for the verdict (issue #64).
- Board, **New request** (issue #70): agent-drafted requests now stop in a **preview** step before anything is posted to GitHub. When the drafting agent finishes, the board shows the full draft (repository, type, start state, suggested labels, title, and Markdown body) in a **Preview request** sheet (and in the Requests indicator/list as `N to review`). Nothing is filed until the user explicitly taps **Confirm & file**. From the preview, the user can enter feedback and tap **Regenerate** to have the agent rewrite the draft and preview it again (repeating as needed; a failed regeneration preserves the previous draft), or **Discard** to drop the draft and archive the agent without touching GitHub.
- Board, Reviews: agent avatars moved from `Working` issue cards to every PR card (issue #72). PR cards show both current and past agents across the PR and its linked issues (from current `agents.md`, archived `previous/*/agents.md`, `PR #<n>` lines, and Paseo snapshots, without collapsing earlier agents of the same role). Active (running) agents have a slow breathing ring in their avatar's color scheme (static when Reduce Motion is enabled), while past (inactive) agents appear next to them with no ring.
- Board, **Requests** list (issue #71): shows pending (filing) and failed requests first, collapses submitted requests by default into a **Submitted** section that paginates when expanded (5 per page), and syncs each submitted request's linked GitHub issue type, GitHub status (`Open` / `Closed`) and current APM state label as chips (synced whenever the list reconciles: on open, after agent activity, and on refresh).
- Revamped `README.md` with light/dark adaptive APM header icons (`docs/assets/apm-icon-*.svg`), status and metadata badges, a search-friendly hero summary, an upfront **Highlights** section, and light/dark board screenshots (Tasks, PR Reviews, Agent avatars, and Stats) using anonymized placeholder data (issue #79).
- The overseer runs `apm-flow model <issue> --provider <p> --json` for every issue before it starts an implementer and compares the result with the task; an issue without a Size label is read and labeled S, M or L first, and the overseer's report names the issues it sized (issue #75).
- Agents name the first maintainer as reviewer when they create a PR, drafts included (`gh pr create --reviewer <login>`), and check GitHub recorded it, instead of requesting review only after CI. CI and the `apm:awaiting-approval` marker still gate the approval handoff. A request GitHub refuses (the PR's own author, under `identity: human`, or any other reason) is explained in the PR body. Whenever a PR waits on the maintainer again, the agent restores a review request their earlier review removed, and so does the dispatcher after a run that ends waiting on them (`apm:awaiting-approval`, `apm:design-review`, or a land run stopped after its rebase) (issue #62).
- Design review happens on the draft PR's description (issue #61). For the first review and every revision of a `Design` draft, the design agent embeds labeled **Before** and **After** screenshots of the same views and states at comparable viewport sizes and the commit they were taken at, uploaded as GitHub attachments that render inline (never committed for review only). When the Figma MCP server offers its zero-AI-credit Capture path (`generate_figma_design`), it also captures the running UI into Figma Design and links the file or frame; otherwise the description records why not. The verifier fails a design draft that lacks any of these, and the reviewer checks the rendered description before accepting. New spec: [design-review.md](workflow/spec/design-review.md); the README has a short Figma MCP setup tutorial (connection, sign-in, destination-file access, AI credits versus rate limits, a test capture and finding the link).

### Fixed

- Engine: failing `gh` calls now preserve the exit code and the first lines of token-redacted `stderr` (without repeating the GraphQL query text) in `engine.json` `error` and `apm-flow engine status`, and the engine host logs repeated identical tick errors once with a repeat count on recovery or change (#209).

- `agents.md` no longer keeps ghosts of agents that are not running (root cause of the stale `PR #86 verifier` and `#72 lander` lines): `report start --pr <n>` keyed an agent PR as `PR #<n>` while the report was recorded on the issue's `#<issue>` line, so a verifier's running line was never replaced, and a finished agent nobody recorded stayed `running` although its report was on GitHub. Now an agent PR is keyed by its issue; `status`, `watch` and the merge lock's fleet wait heal the ledger (a `PR #<n>` line moves to or is dropped for its issue's, a `running` line with no live process and no posted report closes when its issue or PR is closed or after `dispatch.timeoutMinutes`), and an agent whose report is posted but not recorded is named as due (`agent ended: … (report posted)`), so the overseer records and routes it. The fleet hold no longer waits for ghosts ([report.md](workflow/spec/report.md)).
- Board, Stats: the view failed with `Couldn't read agent statistics: The "path" argument must be of type string or an instance of URL. Received undefined` (issue #50). Paseo evaluates the bundled plugin server from memory, where `import.meta.url` is undefined, so the server could not locate its bundled `bin/apm-flow.mjs`. It now falls back to the installed plugin's directory from `paseo plugin ls apm --json` (through `PASEO_CLI`). `test/plugin-boundary.test.ts` also fails on any other path derived from `import.meta` in board code.
- Board: the plugin update after PR #63 failed (`Plugin modules belong in client/, server/, or shared/: workflow/lib/stats-view.mjs`), so the Stats view never loaded (issue #50). The shared stats formatters moved to `shared/stats-view.mjs`, which the CLI imports from there; `test/plugin-boundary.test.ts` fails on any board import outside `client/`, `server/` and `shared/`.

## [0.5.0] - 2026-12-05

### Upgrade notes

- The overseer skill now starts shell workers with `apm-flow spawn`: run `apm-flow skills update --provider <name>` and restart overseer sessions.
- Board agent avatars need the overseer to record each agent's provider: run `apm-flow skills update --provider <name>` so the overseer records agents with `report start` (with `--provider`), and re-claim inside Paseo so `overseer.json` gets `paseoAgentId`. Without them, avatars use the neutral face and subagents' avatars are not pressable.
- The overseer skill changed (it acks handled signals and keeps one watch, and passes agy permission rules to agy agents it starts), and so did the verifier (a read-only agy verifier judges tests from CI) and apm-polish-pr (an agy implementer without the `review` group marks its round-two slices not done): run `apm-flow skills update --provider <name>` and restart overseer sessions. `apm-flow watch <number:signal>...` still accepts its positional exclusions, for that watch only; prefer `apm-flow ack`.

### Added

- `apm-flow spawn --id <overseer id> --issue <n> [--pr <n>] --phase implement|revise|land [--provider <p>] [--model <m>] [--effort <level>] [--brief-file <path|->] [--dry-run]`: the overseer's way to start a worker from the shell. It builds the run `apm-flow dispatch` would make, starts it detached (so it survives the end of the overseer's shell call, which killed `nohup … &` workers), logs it in the state directory and records it in `agents.md` with ` · pid:<pid>`. `apm-flow watch` returns `agent ended: …` when such a worker's process exits, and `apm-flow status` lists ended workers (`ended` in `--json`), so a dead worker no longer shows as running. The overseer skill now forbids hand-written launcher scripts, `&`/`nohup`/`setsid` launches and searching the disk (`find /`) for kit files ([report.md](workflow/spec/report.md)).
- Board: one lane per repository on Tasks and Reviews (phones: one section per repository in the selected column), each headed by its **overseer chip**: the state of the overseer working in this host's checkout (Running, Scheduled, Paused, Stopped, Off, Not on this host), read only from the kit's state directory, and `N dispatched`, the issues and PRs its overseer or dispatcher dispatched, from the records they already keep (`handled.txt`, `agents.md`, `previous/`, `dispatch.json`, `logs/dispatch.log`). The chip opens a sheet with the watch, the dispatcher's last run, the cached quota and the dispatched items still open. Lanes collapse (kept on this host, apart from Settings), drags stay inside a card's own lane, a column a repository lacks shows `Not a state here`, and a repository's load error shows in its lane. Cards no longer repeat the repository name; the single repository's link moved from the toolbar to its lane (issue #43).
- Board, **New request** (issue #57): on web and in the desktop app, add up to 5 images (PNG, JPEG, WebP or GIF, 3 MB each) to a request with the image button, by pasting a screenshot into the field, or by dropping files on the composer. They show as thumbnails you can remove, stay with the draft like the words, and go only to the drafting agent (also on **Retry**), which describes what they show in the issue; nothing is uploaded to GitHub. The phone apps show no image control yet.
- `apm-flow permissions init|path|run` manages local worker permission profiles for Antigravity CLI, Claude Code and Codex. Each clone and its linked worktrees share a profile per provider outside Git. Headless dispatch uses the active provider's profile, including fallbacks. AGY profiles extend the shared implementer and lander rules. Doctor checks the resulting profiles. Use `permissions init <provider> --example` to start from the bundled APM workflow rules.
- Board, Tasks: agent avatars on `Working` cards (issue #28). Each agent the overseer's ledger records for the issue (and each Paseo agent labelled `apm.issue`/`apm.role`) shows as an avatar: the provider's own shape and face (Claude, Codex, agy, or neutral), a shade of that provider's color family and a badge per role, and a Docker-style name (`brave_turing`) computed from its id. A solid ring marks a running agent, a dashed `statusWarning` ring one that needs input. Pressing opens its conversation in Paseo, or the overseer's for a subagent; `+N` (and the row on touch) opens the agents list ([docs/design.md](docs/design.md) section 2.6).
- `apm-flow report start --issue <n> --role <role> --agent <id> [--provider <name>]` records a started agent as `running -> report` in `agents.md` (the overseer skill runs it at dispatch), and `apm-flow report parse --record --provider <name>` writes ` · provider:<name>`; later entries for the same agent keep it; `apm-flow overseer claim` records `PASEO_AGENT_ID` as `paseoAgentId` in `overseer.json` ([report.md](workflow/spec/report.md)).
- agy permission rules ship with the repository (issue #58). Headless `agy -p` denies every tool no rule allows, so an agy implementer, reviewer or verifier could not work without rules hand-added to one person's `~/.gemini/antigravity-cli/settings.json`. `.github/apm/agy-settings.json` (else the kit's `workflow/templates/agy-settings.json`) names rule groups (`read`, `tests`, `write`, `land`, and `review`, which no role has by default because its `agy -p`, `claude -p` and `codex exec` prefixes also allow their permission-bypass flags) and the groups each role gets; the verifier, reviewer and planner are read-only, with `regex:` rules that refuse `git diff --output`, any `gh api` write flag and every `gh` `--jq`/`--template` filter (they can print the App token), every word limited to plain characters because agy matches them before shell expansion, and only the lander may merge or deploy. Paths and commands are placeholders (`{repo}`, `{worktree}`, `{state}`, `{skills}`, `{test}`, `{setup}`, `{deploy}`), filled in on each machine, paths as real absolute paths since agy accepts no `~`, variables or `..`. `apm-flow dispatch` and `apm-flow review plan` pass the role's rules to agy with `--settings <file>`; the new `apm-flow agy-settings --role <role> [--cwd <dir>]` prints the file for agy runs started by hand. `apm-flow doctor` (`agy.settings`) checks the file (it parses, names every role and no `..` path, and renders on this machine; rules and values come from the primary checkout, so a PR cannot widen its own verifier's rules) and warns on an allow rule such as `read_file(*)`, `write_file(/**)` or `command(*)`, and on a filled-in command that is not one plain command. A read-only agy verifier does not run `commands.test` and judges the tests from CI; an agy implementer without `review` marks its round-two slices not done (apm-polish-pr). The limits are in SECURITY.md. Tested with real headless `agy -p --mode plan` runs: `--settings` replaces the user's `permissions.allow` and keeps their other settings.
- `apm-flow stats [--since <7d|12h|date|all>] [--by role|issue|provider|model|run] [--json]`: for each agent role (overseer, implementer, verifier, lander, reviewer, planner), the runs, active time, input/output/cache tokens and an API-equivalent cost estimate. It reads the Claude Code and Codex transcripts already on the machine for the primary checkout and its worktrees, and records nothing. `--since` counts only activity inside the window. An implementer called back to land counts as a lander run, and a reviewer gets its parent implementer's issue. New optional config key `stats.prices` prices models missing from the built-in Claude list. Antigravity runs are not counted yet. Research and plan: `docs/reports/agent-stats.md`.
- `apm-flow stats` counts Antigravity (`agy`) runs the dispatcher started. The dispatcher runs agy with `--output-format json` (when the configured command runs `agy` itself and sets no output format), judges the run by the `response` text, and appends `{provider, pool, model, role, phase, issue, pr, id, status, start, end, durationSeconds, turns, tokens, usage}` (a run that used no tokens is not recorded) to `runs.jsonl` in the state directory; `apm-flow stats` reads it for providers it has no transcripts for, so Claude Code and Codex runs never count twice. Gemini prices come from `stats.prices`. agy agents the overseer starts itself, and agy reviews, are not counted.
- One watch per repository, and handled signals acked on disk. `apm-flow watch` holds `watch.json` in the state directory. A second watch exits at once with `already watching: pid … since …` (exit code 4). A lock whose pid is gone, that was not refreshed for 30 minutes (or 3 intervals), or whose overseer no longer holds the claim is taken over. `watch --id` must hold the overseer claim and ends at its next pass when the claim is taken over or released (exit code 5); while an overseer is online, `watch` and `ack` need its `--id`. The new `apm-flow ack <number:signal|number:comment@time>... [--id <id>]` writes to `acks/`, which every watch rereads on each pass and skips, until GitHub no longer shows the signal; the watch prints each signal's key (`(ack 420:land)`). A new overseer claim moves `acks/` aside with the other records. The overseer skill acks after handling an event instead of restarting the watch with exclusions ([states.md](workflow/spec/states.md) section 3.2).
- Board, Reviews: **Accept** on a design review (a draft PR labeled `PendingDesign` or `PendingReview`) marks the draft Ready for review, in two steps and pinned to the head commit you saw, like Approve, and moves its state label to `Working`. It needs the draft's newest agent marker to be `apm:design-review`, since only then does the conversion start the implementation.
- `apm-flow setup --prune-labels`: passes `--prune` to `labels sync` to remove unused unlisted GitHub labels during setup; without it, `setup` lists kept unlisted labels in "What is left" with the exact prune command, and `apm-setup` prompts the maintainer to clean them up.
- Repository post-merge hook (`.github/apm/post-merge.md`, enabled via `postMerge` in `.github/apm.example.yml`): updates the installed Paseo board on the landing host when a merged PR changes its files.
- Built-in Antigravity CLI (`agy`) provider adapter in `workflow/lib/providers.mjs` with separate built-in quota pools (`agy:gemini` and `agy:claude-gpt`, parsed from one cached `agy usage` call), candidate model lists per size/mode (`S`/`M`/`L`), reasoning efforts, `--mode plan` read-only review, `~/.gemini/config/skills`, and auto-detection in `apm-flow setup`.
- Multi-provider & multi-pool participation and per-role fallback: `providers.<name>.pools.<pool>` and `models`/`roles` candidate lists; `dispatch.providers` and `dispatch.roles` (`implementer`, `planner`, `verifier`, `reviewer`, `lander`, `setup`) accept `<provider>` or `<provider>:<pool>` targets in priority/fallback order. `apm-flow doctor` checks every participating provider without requiring unused built-in providers.
- Reasoning effort configuration (`providers.<name>.efforts`, levels `low | medium | high | xhigh | max`, `{effort}` placeholder in commands) and `apm-flow model [<issue>|<role>] [--effort <level>] [--json]`, allowing the overseer to judge and override reasoning effort at dispatch time.
- Configurable permission mode (`dispatch.permissionMode`: `accept-edits` default, `auto`, `plan`) mapped cleanly per provider (`--permission-mode` on Claude Code, `--mode` on `agy`), with the overseer skill documenting that `auto` requires the overseer session itself to run in `auto` mode or higher.
- Multi-provider quota optimization and agent-modifiable quota: per-provider thresholds (`quota.providers.<name>`), automatic quota-wall failover across a role's provider list (`apm-flow quota --role <role>`), per-provider resume (`apm-flow quota resume --provider <name>`), and `apm-flow quota set [--enabled true|false] [--pause <1-100>] [--backlog <1-100>] [--provider <name>]` so agents or maintainers can update `.github/apm.yml` directly.

### Changed

- Board, New request: the form opens with no repository selected and a labeled **Repository** selector, shown even with one configured repository; Send stays disabled until you choose one, and the issue is filed there. Changing the repository keeps the words typed. **Edit** on a failed request keeps the repository it was sent to.
- Board, Tasks: columns in a fixed order, `PendingPick`, `Working`, `Blocked`, `PendingReview`, `Backlog`, `Triage`, then other state labels in config order, instead of the labels' order in the config (which put `Backlog` and `Triage` first). `PendingDesign` no longer has its own column when the repository has `Working`: those issues show in Working, chipped **Design**, and the others there **Coding**. Move and drag follow the state machine in [states.md](workflow/spec/states.md): steps it does not allow are disabled in Move, not accepted as drops, and refused by the server; `PendingReview` may also go back to `Triage`, as `/reject` does. A repository whose state labels lack some of the kit's moves freely (issue #29).
- Board: each column has its own soft color family, and every card in it takes that family's background, so a card's color tells its column (issue #39). The families are far apart on the wheel: `PendingPick` blue, `Working` green, `Blocked` red, `PendingReview` and To review purple, `PendingDesign` magenta, `Triage` amber, `Backlog` gray, Pending merge cyan. They are mixed from the Paseo theme's own colors, pastel on light themes and muted deep tones on dark ones: a faint lane behind the column, a dot before its title, and the family's card background and outline. On a phone the column pills carry the dot, and the selected one takes its family's tint with a colored outline. A repository's own state labels take spare families (lime, teal, indigo, violet); only "No state" stays neutral. Muted text, check results and errors on a colored card are adjusted to keep 4.5:1 contrast ([docs/design.md](docs/design.md) 1.1.1). On the Reviews board a PR in the repository's blocked label, whatever it is named, gets the Blocked color and no Coding chip.
- Board, Reviews: three columns instead of four. **To review** (code reviews: open PRs labeled `PendingReview` or with no state label; design reviews: drafts labeled `PendingDesign` or `PendingReview`), **Working** (everything else, chipped Designing or Coding) and **Pending merge** (approved at the head commit, not merged). A PR you requested changes on is no longer kept apart: once it waits on review again (its label, or without one new commits) it is in To review, noted "You requested changes". A repository whose state labels have no `PendingReview` is placed as if unlabeled. A PR still labeled `Working` whose latest verifier verdict passed after its newest commit is in To review, unless your change request is on that commit; a verdict counts only from a report comment by you or a `maintainers` entry.
- A revise moves the PR to `Working` while it runs (the dispatcher and the revise phase), so it leaves the review list. After a revise, the issue and the PR go back to `PendingReview`: the revise phase of apm-work-issue moves both, and as safety nets the dispatcher moves the PR too after a run that reports `awaiting-approval` or `design-review` (and after a revise that ends without a report and is retried), and the overseer moves both after a verifier `pass`. A revised PR used to keep its `Working` label and drop off the maintainer's review list. A revised design draft posts `apm:design-review` again and goes back to `PendingDesign`, so converting it still counts as accepting the design. The Reviews count includes design reviews.

### Fixed

- Engine: failing `gh` calls now preserve the exit code and the first lines of token-redacted `stderr` (without repeating the GraphQL query text) in `engine.json` `error` and `apm-flow engine status`, and the engine host logs repeated identical tick errors once with a repeat count on recovery or change (#209).

- Approved same-repository PRs without an issue branch enter the landing queue and rebase in a separate worktree. A scheduled dispatcher can take over after an overseer stops refreshing its claim, with exclusive ownership in both directions.

- Board, **New request** (issue #55): the request field no longer loses typing. Chinese (and other IME) input shows while composing and once committed, and the caret stays where you type. The field is now uncontrolled like the board's other fields and still opens with your saved draft, also when **Edit** reopens a request in a sheet that is already open. A test keeps controlled `TextInput`s out of the client.
- Board, Reviews (issue #40): **Accept** is refused on a PR that is already Ready for review ("already ready for review"), so a stale card or a direct call can no longer move an ordinary code review from `PendingReview` to `Working`. The one exception is an accepted design whose label move failed (newest agent marker still `apm:design-review`). That label move is now tried twice by the server; if both fail, the error says to move the label to `Working` on GitHub, instead of offering a Retry the refreshed card no longer has. A failed read of your own PR's comments no longer empties that repository's Reviews board: the card stays where its labels put it. A `maintainers` key set to anything but a non-empty list of logins is now reported in the board's Settings, with `apm-flow`'s message, instead of being read silently as an empty list (an unset key stays quiet on the board). Retry on an Approve or Accept error repeats the action and commit that were confirmed, so it never turns an Accept into an Approve once the card has refreshed.
- Use a valid command ID for **New request** so the Paseo desktop client loads the APM board.
- Use valid contribution IDs for **New request** and its issue cards so the Paseo desktop client loads the APM board.
- GitHub installs and updates of the Paseo board install locked dependencies before compilation. The repository's post-merge flow updates GitHub installs in place and uses the configured checkout for directory installs.
- Bot identity wrappers (`workflow/identity/bin/gh`, `git`) now work seamlessly across **any** provider (`claude`, `agy`, `codex`, Paseo): they activate only inside agent sessions (`ANTIGRAVITY_AGENT`, `CLAUDECODE`, `CODEX_*`, `PASEO_AGENT_ID`, `APM_ROLE`, or `APM_IDENTITY=app`) on `identity: app` repositories (via `apm-flow identity token --optional`), passing straight through in human shells (or `APM_IDENTITY=human`) and non-app repositories. Added `apm-flow identity session --shell [--profile <file>]` (idempotently configures shell profiles, `~/.paseo/bin/paseo-launch.sh`, and a full `env.PATH` for every available Paseo provider — `claude`, `codex`, `opencode`, `antigravity` — in `~/.paseo/config.json`), `apm-flow identity run -- <command...>`, stale `*/workflow/identity/bin` cleanup in `.claude/settings.local.json`, and context-aware `doctor` reporting for `identity.wrappers` (no longer misleadingly failing in a human shell when agent-session wrappers are configured). The wrappers skip every `*/workflow/identity/bin` directory when looking for the real `gh`/`git`, so two copies on PATH (a dev clone and a global install) no longer exec each other forever, and the token lookup runs with `APM_IDENTITY=human` so it never re-enters the wrapper.
- Bot identity setup for private GitHub Apps: `identity guide`, `identity prompt` and `apm-setup` now ask for the App's public Client ID alongside its slug (`--client-id`), since GitHub's `GET /apps/<slug>` returns 404 for private Apps; `identity keys` explains this on 404 and reuses already-saved keys for private Apps without requiring `--client-id` again.

## [0.4.0] - 2026-12-04

### Upgrade notes

- Reinstall the CLI (`npm install -g github:Frees0u1/paseo-apm#v0.4.0`), then run `apm-flow setup` in each repository: it updates the skills for your agent CLIs and runs doctor. Restart agent sessions afterwards.
- Skills changed (apm-setup, apm-overseer, apm-work-issue, apm-polish-pr): agents now run one command per shell call, and landers are told who approved which commit.
- With `identity: human`, doctor now warns `identity.bot`: a bot identity is strongly recommended. Run `apm-flow identity guide`.

### Added

- `apm-flow setup [--provider <a,b>] [--dry-run]`: sets up a machine and repository in one command. It checks Node.js, git, gh 2.48+, the `gh` sign-in and push access, then runs `init`, `labels sync`, `skills install` (for the given or installed agent CLIs) and `doctor`; when the configured `dispatch.provider` is not installed, it sets an installed one in `.github/apm.yml`. It checks every tool before writing anything, stops at anything that needs a person with the exact command, and ends with "What is left", in order: restart the agent sessions, run the apm-setup skill, commit the new `.github` files in a PR, set up the bot identity. It can be run again at any time. The README's install section is now three copyable commands, a fix for npm's EACCES, a prompt to paste into an agent, and a step-by-step Bot identity section, and the apm-setup skill starts with it.
- `identity keys` needs only `--slug`: the Client ID is looked up on GitHub (`gh api apps/<slug>`), and the key is the newest `<slug>.*.private-key.pem` in Downloads; `--client-id` and `--pem` remain for other cases. Without a downloaded key it reuses the key already saved for the repository (after a fresh clone, for example). `identity guide` checks git's credential helper too (step 7) and ends with a **Next** line naming the one command or link to do now. The browser-agent prompt asks only for the slug and the key's path.
- Bot identity is now strongly recommended and guided, for any maintainer's own GitHub App. `apm-flow identity guide [--name] [--org]` lists the steps with what is done and a link that opens GitHub's new-App form filled in with this repository's permissions; `identity prompt` prints the steps for a browser-capable agent (it reports the App's slug and the key's path, never the key); `identity keys` checks the key with GitHub, saves it (mode 600) and sets `identity: app` and `appSlug` in `.github/apm.yml`; `identity session --provider <name>` puts the gh wrapper first on PATH for that provider's sessions started in the primary checkout (as the overseer starts agents), and the headless dispatcher now puts it first on PATH for the agents it starts in worktrees. `apm-flow doctor` warns `identity.bot` under `identity: human`. Under `identity: app` it now also asks GitHub (`identity facts`): a rejected key or a key of another App (`identity.app`), an App that cannot see the repository (`identity.install`) and missing permissions (`identity.permissions`) fail, each with its fix; an unreadable answer from GitHub, a key file others can read (`identity.keys.mode`) and git not using gh's credentials (`identity.git`) warn. The apm-setup skill (step 9) guides the setup; the overseer recommends it once per session.
- `identity guide` and `identity prompt` list the App's permissions as GitHub's form labels them under "Repository permissions" (for example "Pull requests: Read and write", "Metadata: Read-only"), what stays "No access", and the webhook and install-scope settings, so they can be checked, or set by hand on a reused App.
- **New request** on the board (issue #6): tap **New request** (floating `+` button on compact, `+ New request` on wide, the command center, or `/request <words>` in an agent's composer), say it, Send. An agent on the Paseo host drafts the issue from the repository's issue forms in plan mode in an empty folder; the board files it with your `gh` login (no agent prefix, your original words attached, a hidden `apm:request` marker so nothing is filed twice), tells you with a toast or a push notification (**Open**, **Change**, **Undo**), and applies what you later tell the agent in Paseo's chat to the issue. The toolbar's Requests indicator and list show filing, filed (with similar open issues) and failed requests with **Retry**. Settings gains a Requests section (drafting agent, model) and the Workflow card shows Issue formats, New requests land in and Issue language.
- `intake` in the shared `.github/apm.example.yml`: `state` (`Triage` default, or `Backlog`), `language` (BCP 47, empty for the request's own) and `guidance`. `apm-flow` and the board validate it with the same rules; [states.md](workflow/spec/states.md) section 7 notes that requests filed from the board carry no agent prefix.
- One overseer per repository: `apm-flow overseer claim [--id <yours>] [--force] | release <id> | status`. A second overseer is refused while one is online (only the holder refreshes the claim, with `claim --id` and `watch --id`; an hour without a refresh counts as gone; simultaneous claims are serialized); a claim moves the previous overseer's `agents.md` and `handled.txt` to `previous/<time>/`; `apm-flow dispatch` does nothing while an overseer is online. The overseer skill claims right after preflight.
- Model tiers: `providers.<name>.tiers` names models (claude built-in: `light` haiku, `standard` sonnet, `deep` opus); `models` (by label) and the new `roles` (verifier, reviewer, planner, setup) take a tier or a model id. `apm-flow model <issue|role>` prints the model to start an agent with, and the overseer uses it before creating any agent. Reviewers get `roles.reviewer` (the claude review command now passes `--model`). A revise or land run the dispatcher starts uses the issue's model, as the implementer did, instead of the CLI's default. The example config carries a suggested set.
- `AGENTS.md` (and `CLAUDE.md`, which imports it): agents keep README.md in step with every user-visible change, in the same pull request. The README now covers the review rounds, the CI gate, design skills, one CLI on PATH, CI's labels check and releases.
- Release workflow: a version bump merged to main tags `v<version>` and publishes a GitHub Release with that version's CHANGELOG section.

### Fixed

- Engine: failing `gh` calls now preserve the exit code and the first lines of token-redacted `stderr` (without repeating the GraphQL query text) in `engine.json` `error` and `apm-flow engine status`, and the engine host logs repeated identical tick errors once with a repeat count on recovery or change (#209).

- README's workflow diagram: a semicolon in an edge label split it into stray states (`;`, `a`, `maintainer`, `must`). The diagram now follows states.md (resume after a block, review rounds and CI before review, landing), keeps both entry states on top, and colors states by who has the ball.

### Changed

- Agents run one `git`, `gh` or `apm-flow` command per shell call and never chain a merge, push or deletion: permission rules allow a call only when every command in it is allowed, and Claude Code's auto mode refused landers' chained merges. A refused command is never retried in another form: before the merge it stops the run (`awaiting-approval` when the rebase was already pushed, `needs-user` otherwise, naming the command); after the merge it is a failed post-merge step or a listed leftover. Lander briefs from the overseer and the headless dispatcher's land prompt now state who approved which commit and that this authorizes the merge. In apm-work-issue, apm-polish-pr, apm-overseer (which passes the rule to every brief) and `workflow/spec/landing.md`; README's Headless permissions explains it.

## [0.3.0] - 2026-12-04

### Upgrade notes

- Skills and the verifier changed: run `apm-flow skills update --provider <name>` and restart agent sessions.
- The config is split: the committed `.github/apm.example.yml` is shared, and each developer's `.github/apm.yml` is git-ignored and layered over it. A repository that commits `.github/apm.yml` keeps working; to convert it, `git mv .github/apm.yml .github/apm.example.yml` in a PR, then each developer runs `apm-flow init` and moves their own choices (provider, models, cap, schedule, notifications, report language, identity) into their `.github/apm.yml`.
- The verifier memory is now local by default. To switch an existing repository, add the file to `.gitignore` and `git rm --cached` it in a PR; keep a copy, because pulling that PR deletes it from the checkout.

### Added

- `designSkills` (one primary, up to two secondary): design skills recommended for `Design` work, never required. The design agent uses those installed, `apm-flow doctor` warns (`design.skills`) about missing ones, and the overseer asks the maintainer at its preflight whether to install them. The kit recommends only `oil-ui`; this repository sets it in `.github/apm.example.yml`.
- **Post-merge flow.** The merging agent runs one documented flow: remote branch deleted, deploy, the repository's own steps, verification, and cleanup of the worktree, local branch, temp and test files, then `apm:done` ([landing.md](workflow/spec/landing.md)).
- `postMerge` in the shared `.github/apm.example.yml`: a Markdown file with the repository's own post-merge steps (deploy, smoke tests, release notes), followed by the merging agent after `commands.deploy`. `apm-flow doctor` warns when the file is missing, and the apm-setup skill asks for it.
- `apm-flow feedback <bug|feature|feedback> --title <title> [<text>]`: files a public issue on the kit's own repository (package.json `repository`, or `APM_FEEDBACK_REPO`) through the signed-in `gh`, in `Triage` (typed `Bug` or `Feature` where the repository has issue types), with the apm-flow, Node and OS versions unless `--no-env`. Works outside a configured repository; `--dry-run` prints the issue instead.
- `apm-flow config [--json]`: the effective config and the files behind it. Skills and the verifier read settings from it.
- `apm-flow ci <pr> [--timeout <minutes>] [--json]`, the CI gate: waits for the check runs and commit statuses on the PR's current head commit and exits 0 (green, or no CI after a grace period), 1 (a check failed, with links to the failed runs) or 3 (still running at the timeout). A rerun replaces the failed run of the same name. Read only.

### Changed

- CI runs `apm-flow labels check` (live issues and labels) on main, daily and on demand, no longer on pull requests: an untyped issue turned every PR red and blocked the CI gate.
- **Every PR is rebased right before it merges.** The lander rebases onto the default branch, reruns the tests, pushes with `--force-with-lease` against the approved commit and merges with `--match-head-commit`. Everywhere else the rule stays: never rebase or force-push a pushed branch, merge to catch up ([landing.md](workflow/spec/landing.md)).
- **An approval covers the commit it was given on.** An Approve review on an older commit than the head no longer lands the PR (`apm-flow status`, `watch`, the dispatcher), and the board shows such a PR under To review again. Rebasing and conflict resolution that changes no behavior keep the approval; any other change after it, including a lander's fix, goes back for approval. New report route `lander awaiting-approval -> verify` ([states.md](workflow/spec/states.md) §3.1). When a headless land run stops after pushing its rebase, the dispatcher posts a note asking for approval of the new head.
- The lander merges without `--delete-branch` (its local cleanup fails inside a worktree) and deletes the remote branch in the post-merge flow. A failed deploy or post-merge step leaves the merged issue closed with a `needs-user` comment; the dispatcher no longer labels a closed issue.
- Implementers pass the CI gate before they ask for review: the PR opens labeled `Working` without a reviewer, and only a green `apm-flow ci` leads to the reviewer request, `apm:awaiting-approval` and `PendingReview`. The same gate runs after a revision and before a merge (apm-work-issue, apm-polish-pr). Failures outside the change are checked against the default branch, rerun once when flaky, and otherwise blocked.
- The verifier runs `apm-flow ci` and fails a PR whose head has a failed or unfinished check.
- `apm-flow status` (and `report`/`watch`) no longer lists a PR still labeled `Working` as waiting for the maintainer's review.
- Two config files: `.github/apm.example.yml` (committed, shared; what CI, the board and fresh clones read) and `.github/apm.yml` (each developer's own, git-ignored). The personal file is layered over the example: mappings merge key by key, a list or value replaces. Linked worktrees read the primary checkout's personal file. `init` writes both and ignores yours (never replacing it, even with `--force`); `doctor` warns when `.github/apm.yml` is committed next to an example. The board reads the example, then a legacy `.github/apm.yml`. Agents never commit `.github/apm.yml`, and the overseer answers requests to change a personal setting with the line to add instead of an issue.
- The verifier memory is git-ignored and local to the primary checkout: `apm-flow init` adds it to `.gitignore`, and the overseer no longer opens a PR for every collected lesson. In a linked worktree, `apm-flow memory`, `doctor` and the verifier (through `apm-flow memory path`) use the primary checkout's file. A repository that tracks the file keeps the old behavior, PRs included.

### Fixed

- Engine: failing `gh` calls now preserve the exit code and the first lines of token-redacted `stderr` (without repeating the GraphQL query text) in `engine.json` `error` and `apm-flow engine status`, and the engine host logs repeated identical tick errors once with a repeat count on recovery or change (#209).

- apm-polish-pr round two waits for every reviewer before going on and never ends a run while one is running; a headless implementer lost its reviewers' reports when its run ended (issue #6).
- `apm-flow ci <pr>` run right after a push could read the previous head's checks, because GitHub shows a push on the PR a few seconds late, and pass a commit CI never saw. Run in the PR branch's checkout, it now waits until the PR's head is the local HEAD (exit 3 if it still is not after 3 minutes: push or pull); `--head <sha>` names the commit explicitly.
- `apm-flow doctor` warns when more than one apm-flow is on PATH: agents with another PATH (a tool's own Node first) ran an older copy that misread the config. apm-setup now says to keep one copy.
- The macOS `notify` example in the `apm.yml` template passes title and message to `osascript` as arguments. The old form broke on double quotes in the text and could run it as a shell command. If you copied the old line into your own `.github/apm.yml`, replace it with the new one.

## [0.2.0] - never tagged; its changes first ship in 0.3.0

### Upgrade notes

- `identity: app` now requires `appSlug`, the App's slug from `github.com/apps/<slug>`. Without it the config is invalid, and only `<appSlug>[bot]` is trusted besides the maintainers; other bots no longer count.

### Added

- **Workflow kit.** The `apm-flow` CLI, installable with `npm i -g github:<owner>/paseo-apm`:
  - `init`, `doctor`, `skills install|update|uninstall|list`, `labels sync|check`, `status`, `pool`, `watch`, `audit`, `pr-label`, `dispatch`, `report`, `quota`, `review plan`, `schedule`, `identity`, `memory`, `hooks`, `lint`;
  - specs in `workflow/spec/` for states, labels, config, verifier memory, and the report envelope with its JSON Schema.
- Provider-neutral skills (`apm-setup`, `apm-overseer`, `apm-work-issue`, `apm-polish-pr`) and the `apm-verifier` agent:
  - installed per provider (Claude Code, Codex, or any provider configured in `.github/apm.yml`);
  - each install is stamped with the CLI version, and `doctor` reports drift.
- `.github/apm.yml`, one file per repository: maintainers, labels, commands, dispatch, schedule, quota, review domains, providers, approve command, board settings, and `report.language`.
- Every `apm-flow` command rejects flags it does not know (exit 2) before it runs, and `--help`/`-h` prints its usage and exits 0. After `--`, everything is positional (`memory add --section pitfalls -- "- rule"`).
- `apm-flow doctor`: every requirement with a fix per check. The skills and the dispatcher run it first.
- The headless dispatcher and the scheduler: launchd on macOS, systemd user timers on Linux, a crontab line elsewhere. The quota guard is off by default.
- Review planning: changed files are split into domains, and each slice is assigned to a provider's own review tool, round-robin.
- Verifier memory in `.github/apm/verifier-memory.md`:
  - `init` creates it, and `apm-setup` distills the repository's rules into it;
  - the verifier reads it first, the overseer collects the verifier's proposals with `memory collect`, and doctor checks its size.
- The report envelope: every agent role ends with one `apm-report` block.
  - `report parse` prints one routing line and keeps a one-line-per-agent ledger;
  - `report parse` fills in a missing `v` and `next` (a wrong `next` is still an error); `report post` accepts only complete blocks;
  - `report template --role <r> --status <s>` prints a valid block, and the skills point to it;
  - `report post` puts the report on GitHub as an `apm:report` comment;
  - the overseer routes by a fixed table and reports in a fixed template.
- Optional Claude Code PreToolUse hook (`hooks install`) that blocks edits, diffs and transcript reads in an `APM_ROLE=overseer` session.
- Repository-defined labels:
  - the kit finds labels by group, never by name, so a repository may rename its priorities, sizes and modes;
  - groups `area` and `custom` hold any number of the repository's own labels, which the kit never reads;
  - reusing a kit group's key there (for example `Priority:High`) or duplicating a name is a config error;
  - labels on GitHub that are not listed are left alone.
- Backlog pick: when `PendingPick` has nothing ready and there is capacity, the overseer (`apm-flow pool`) and the dispatcher promote `Backlog` issues.
  - Eligibility is mechanical (state, `handled.txt`/`deferred.txt`, open dependencies, native type, `dispatch.backlog.exclude`, no linked PR); the largest size goes to a planner instead.
  - Only trusted work: a maintainer or the App (`<appSlug>[bot]`) opened the issue, or made its latest `labeled: Backlog` event (all event pages are read, once per run). A stranger's self-labeled issue is never picked.
- `appSlug`, required with `identity: app`: only that App's bot is trusted besides the maintainers, for reports and for Backlog work; other bots are not.
  - The dispatcher counts `Working` issues against `dispatch.maxImplementers`, as `pool` does.
  - Ranked by priority, type, size, then age; only while quota use is under `dispatch.backlog.quotaPercent` (default 70), cap only when the quota is off or unreadable.
  - `apm-flow promote <n>` moves the issue to `PendingPick` with an `<!-- apm:promoted -->` comment.
- CI (typecheck, tests, skill lint, label check), issue forms, a PR template, CONTRIBUTING and SECURITY.

### Changed

- `Backlog` now means "acceptable to schedule" and `Triage` "a maintainer must decide". Agents file work with an open scope question in `Triage`, `/reject` returns the issue to `Triage` instead of `Backlog`, and the issue forms apply `Triage`.
- The board's defaults follow the kit: the states are `Backlog`, `Triage`, `PendingPick`, `Working`, `PendingDesign`, `PendingReview` and `Blocked`, markers are `<!-- apm:… -->`, and "Reply & unblock" moves to `PendingPick`.
- **Board configuration moved.** Workflow settings now come from each repository's `.github/apm.yml` on its default branch: state labels, blocked template, unblock target, approve command, verdict pattern. A missing file means the defaults. The board's own settings (repositories, gh account, gh path) are Paseo plugin settings.
  - On first start, the board imports `repos`, `ghUser` and `ghPath` once from `~/.config/apm/config.json` (or `APM_CONFIG`) and then stops reading that file.
  - The file is not deleted.
  - Its other keys (`stateLabels`, `verdictPattern`, `blocked.*`, `selfApprove`) are no longer used: move them into each repository's `.github/apm.yml`.
