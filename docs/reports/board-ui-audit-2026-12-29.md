# Board UI Audit (2026-12-29)

## Conclusions

This audit inspects the shipped APM board across nine surfaces at wide (`1280 × 800`) and phone (`390 × 844`) viewports, in English (`en`) and Simplified Chinese (`zh-CN`). Visual judgement follows the `oil-ui` read-only review process, backed by DOM target measurements, source inspection, and comparison with `docs/design.md` and `docs/design/`.

The main problems that slow the maintainer down today are:

1. **Phone touch targets below 44 px across five surfaces.** Seven interactive control groups fail the 44 px minimum on `390 × 844` even with `hitSlop`. They include `Needs you` filter chips (`32 px`), `Task card` Move and primary actions (`36 px`), and `Switch` toggles (`36 px`). They also include `Follow-up` item title buttons (`20 px`), subject and ref links (`30–32 px`), `MoreLink` links (`15–17 px`), and one-character decision buttons (`24.6–33.2 px` wide).
2. **Broken phone readability on Stats and In flight.** On `390 × 844`, the `Stats` permission-flow Sankey diagram shifts its SVG bars away from its HTML labels, causing label/bar collisions and truncated labels in both `en` and `zh-CN`. On `For you › In flight`, single-line truncation (`numberOfLines={1}`) cuts off stall reasons and `clears when` conditions on four of five stalled rows.
3. **Unclear or dead-end states on APM, Tasks, and Settings.** The `APM` engine header shows `"1 need attention"` (ungrammatical, untranslated in `zh-CN`, and not linked to an action) and `"Quiet until ..."` + `"exhausted"` with no provider name or override action. The empty `Tasks` board renders bare `"No open issues"` with no action button. `Settings` shows two `"Save"` buttons at once when **Time zone** is visible, and clips the inline row on phone. `Settings › Notifications` lists raw monospace event IDs with no human labels.
4. **Locale, duplication, and copy friction.** `Follow-up` timestamps format in the host OS locale rather than the board language, rendering Chinese dates in the English UI. The phone report modal also repeats the sheet title. `Task card` Move buttons leave a ~25–30 px empty gap before the chevron because `StableLabel` reserves the width of `"Moving…"` / `"正在变更状态…"`. `Needs you` question cards repeat `asks` next to the `Question` tag (`提问 提问` in `zh-CN`). `APM configuration` wraps dotted keys mid-word (`impleme` / `nter`, `verifie` / `r`). Residual `zh-CN` strings outside `#2283`/`#2303` stay untranslated or read as literal translations.
5. **Screenshot harness gaps.** `--frames follow-up-report --lang zh-CN` times out on hardcoded English aria-labels, and `review-sheet-revise` leaves its modal open over later views in the same run.

The end of this report ranks nine P1/P2 follow-up slices and one P3 tooling slice. This issue changes no code under `client/`, `shared/`, or `workflow/`.

---

## Evidence

### 1. Capture Coverage and Commands

We captured all views in headless Chrome with `npm run screenshots` at `wide` (`1280 × 800`) and `phone` (`390 × 844`), light theme, in `en` and `zh-CN`. Outputs stayed under `.apm/tmp/` and were not committed.

| Views / States | `en` command | `zh-CN` command | Result |
| --- | --- | --- | --- |
| For you / Needs you (`reviews`), Tasks (`tasks`), In flight (`in-flight`), PR summary (`review-sheet`, `review-sheet-confirm`, `review-sheet-revise`), APM config (`apm-config`) | `npm run screenshots -- --views reviews,tasks,in-flight,review-sheet,review-sheet-confirm,review-sheet-revise,stats,settings,settings-notifications,apm-config --sizes wide,phone --themes light --out .apm/tmp/audit-en` | `npm run screenshots -- --views reviews,tasks,in-flight,review-sheet,review-sheet-confirm,review-sheet-revise,stats,settings,settings-notifications,apm-config --sizes wide,phone --themes light --lang zh-CN --out .apm/tmp/audit-zh-CN` | Captured `reviews`, `tasks`, `in-flight`, `review-sheet*`, and `apm-config`. Note: `review-sheet-revise` left its modal open over `stats`, `settings`, and `settings-notifications`, so we re-captured those three cleanly below. |
| Stats (`stats`), Settings (`settings`), Notifications (`settings-notifications`) | `npm run screenshots -- --views stats,settings,settings-notifications --sizes wide,phone --themes light --out .apm/tmp/audit-en-clean` | `npm run screenshots -- --views stats,settings,settings-notifications --sizes wide,phone --themes light --lang zh-CN --out .apm/tmp/audit-zh-CN-clean` | Clean captures for all 3 views at wide and phone in both languages. |
| APM (`apm`), PR summary approved (`review-sheet-approved`) | `npm run screenshots -- --views apm,review-sheet-approved --sizes wide,phone --themes light --out .apm/tmp/audit-en-extra` | `npm run screenshots -- --views apm,review-sheet-approved --sizes wide,phone --themes light --lang zh-CN --out .apm/tmp/audit-zh-CN-extra` | Clean captures at wide and phone in both languages. |
| Follow-up entry & layout check (`follow-ups` scenario) | `npm run screenshots -- --views reviews --scenarios follow-ups --check-layout reviews --sizes wide,phone --themes light --out .apm/tmp/audit-en-followups-scenario` | `npm run screenshots -- --views reviews --scenarios follow-ups --check-layout reviews --sizes wide,phone --themes light --lang zh-CN --out .apm/tmp/audit-zh-CN-followups-scenario` | `layout wide light: ok` and `layout phone light: ok` in both languages (fixed by `#2436`). |
| Follow-up list & report view (`--frames follow-up-report`) | `npm run screenshots -- --frames follow-up-report --sizes wide,phone --themes light --out .apm/tmp/audit-en-followup` | `npm run screenshots -- --frames follow-up-report --sizes wide,phone --themes light --lang zh-CN --out .apm/tmp/audit-zh-CN-followup` | `en`: 17 frames captured for wide and phone. `zh-CN`: **failed** with `Page errors: follow-up-report wide light: locator.click: Timeout 3000ms exceeded.` and `follow-up-report phone light: locator.click: Timeout 3000ms exceeded.` (hardcoded English aria-labels in `scripts/screenshots/run.mjs:294-301`). |
| Follow-up report view (`zh-CN` workaround via `--open`) | — | `npm run screenshots -- --views reviews --scenarios follow-ups --lang zh-CN --sizes wide,phone --themes light --open "打开长期追踪列表 > 打开“Do all queued PRs appear on the board?”的报告" --out .apm/tmp/audit-zh-CN-followup-open` | Captured `zh-CN` Follow-up report at wide and phone. |
| Empty, error, and loading states | `npm run screenshots -- --views reviews,tasks --scenarios empty,error,loading --sizes wide,phone --themes light --out .apm/tmp/audit-en-states` | `npm run screenshots -- --views reviews,tasks --scenarios empty,error,loading --sizes wide,phone --themes light --lang zh-CN --out .apm/tmp/audit-zh-CN-states` | Captured all 12 files per language. Note: `empty-reviews` still renders 16 items in the fixture rather than the empty state. |

We collected phone DOM measurements (`390 × 844`, `compact=1`) with a scratch Playwright script against the esbuild harness bundle (`scripts/screenshots/harness.tsx`) across all views in `en` and `zh-CN`. We then checked every `< 44 px` hit against `hitSlop` in `client/`.

---

### 2. Findings by Problem Class

#### Class 1: Text Cut, Overlapping, or Wrapping Badly

- **F-1.1 — `Stats › Permission requests` phone Sankey collides labels with bars and truncates text**
  - **Where:** `client/Stats.tsx:282-312`, `client/permission-flow.ts:55`.
  - **Case:** On `390 × 844` in both `en` and `zh-CN`, `<Icon icon={{ svg }} size={w} />` renders a `w × H` viewBox inside a `w × w` square centered vertically in `height: H`. Because `H < w`, `preserveAspectRatio="xMidYMid meet"` shrinks the SVG horizontally and offsets the rendered bars from `n.x`. The absolute-positioned labels (`left: n.x + FLOW_NODE_W + space[1]`) then overlap the vertical colored bars and flow ribbons. `"Whitelist 101"` / `"白名单 101"` starts on top of the green bar. `"Escalat... 18"` truncates and overlaps the orange bar, and `"No decisi... 3"` truncates and collides with its count and bar.
  - **Issue search:** `gh issue list --state all --search "Sankey OR PermissionFlow OR permissionFlow OR permission requests phone"` — `#928`, `#973`, `#1184` (all closed) covered ribbon ordering and percentages, not the phone SVG/label coordinate mismatch.

- **F-1.2 — `For you › In flight` truncates stall reasons and clearing conditions on phone**
  - **Where:** `client/InFlight.tsx:113`.
  - **Case:** `#2435` moved each `In flight` row to two lines, but line 2 still sets `numberOfLines={1}` on the metadata beside the stage chip. On `390 × 844`, four of five stalled rows clip before the clearing condition: `#63` (`retry in 3 m · the last merge attempt f...`), `#67` (`a runtime hold on the PR or its issue · clears ...`), `#66` (`checks are pending · clears when the ch...`), and `#681` (`CI failed on approved head · clears when...`). The maintainer on a phone cannot read why a PR stalls or what clears it.
  - **Issue search:** `gh issue list --state all --search "in-flight OR In flight truncate OR clears when"` — `#2435` (closed) split rows into two lines, and `#1938` (closed) added the clearing text, but line 2 still clips on phone.

- **F-1.3 — `Task card › Move` leaves a ~25–30 px empty gap before the chevron and wraps card footers onto 3 lines**
  - **Where:** `client/TaskBoard.tsx:453-485` (`StableLabel`).
  - **Case:** `StableLabel` reserves the width of `"Moving…"` (or `"正在变更状态…"`) behind `"Move"` (or `"变更状态"`). Because the idle label is much shorter than the busy label, every task card shows a detached chevron (`Move        v` / `变更状态        v`). On `#44` in `In progress`, the wasted footer width pushes `Open agent` onto a third orphan line.
  - **Issue search:** `gh issue list --state all --search "StableLabel OR Move button gap OR TaskBoard footer"` — `#1403` (closed) added `StableLabel` to prevent layout jump, with no follow-up for the detached chevron gap.

- **F-1.4 — `APM configuration` wraps dotted config keys mid-word**
  - **Where:** `client/kit.tsx:524` (`SettingRow` fixed `width: 200` label column on wide), `client/ApmSettings.tsx`.
  - **Case:** On `1280 × 800`, monospace keys break mid-word across two lines: `dispatch.capacity.impleme` / `nter` and `dispatch.capacity.verifie` / `r` (single orphan letter `r`).
  - **Issue search:** `gh issue list --state all --search "SettingRow wrap OR apm-config key wrap"` — no open or closed issue covers mid-word key breaks.

- **F-1.5 — `Settings` clips the inline Time zone action buttons behind the sticky footer on phone**
  - **Where:** `client/SettingsView.tsx:380-387`.
  - **Case:** On `390 × 844`, the inline `"Save"` and `"Use host default"` buttons inside the **Time zone** group are cut mid-button by the sticky bottom `"Discard"` / `"Save"` footer bar.
  - **Issue search:** `gh issue list --state all --search "timeZone Save OR two Save OR Time zone settings"` — `#2383` (closed) added the Time zone section. No issue covers the duplicate Save bar or phone clipping.

- **F-1.6 — `Settings › Notifications` wraps long event IDs mid-hyphen on phone**
  - **Where:** `client/NotificationsView.tsx:78` (`label={row.id} inline mono wrapLabel`).
  - **Case:** On `390 × 844`, `engine.host-overloaded`, `permission.still-waiting`, and `supervisor.reauth-needed` wrap onto two uneven lines beside the 168 px segmented control (`engine.host-` / `overloaded`).
  - **Issue search:** `gh issue list --state all --search "settings notifications OR modeRule OR report.needs-you"` — `#1543` and `#1976` (closed) built the page. No issue covers human-readable event labels or phone wrapping.

- **F-1.7 — `Review sheet` Revise mode clips the scrollable file list mid-line above the textarea**
  - **Where:** `client/ReviewBoard.tsx:383-387`.
  - **Case:** When `Revise` opens the sticky message input in the footer, the bottom line of the scrollable body clips mid-line at the footer divider. This cuts `"+6 more"` on wide, `"client/components/Section7.tsx"` on phone, and `"另有 6 个"` in `zh-CN`. The textarea also sets `hideLabel` and shows no visible heading.
  - **Issue search:** `gh issue list --state all --search "review sheet checks OR review-sheet OR stats-pr-summary"` — `#2307` and `#1414` (closed) covered footer button layout, not the Revise scroll clip.

*(Note: `Recently merged` phone title truncation in `follow-up-report-phone-light-01.png` is already covered by `#2484` [closed], so we do not list it as a new slice.)*

---

#### Class 2: Controls Smaller Than 44 px on Phone (`390 × 844`)

We measured each control below in the rendered `390 × 844` DOM and checked its `hitSlop` in `client/`. We exclude controls whose `hitSlop` reaches 44 px: `Toolbar › View tabs` (48 px), `IconButton` (44 px), `Segmented` (44 px), and `Tasks` phone column pills (44 px).

| View › Control | Source (`file:line`) | Rendered DOM size (`390 × 844`) | `hitSlop` | Effective touch target |
| --- | --- | --- | --- | --- |
| `For you › Filter chips` (`All`, `PRs`, `Questions`, `Approvals`, `Runs`) | `client/NeedsYou.tsx:825`, `client/kit.tsx:290` | `43.8–83.3 × 20 px` | `6` | `32 px` tall (< 44 px) |
| `Task card › Move` | `client/TaskBoard.tsx:453-455` | `84.3 × 32 px` (`en`), `114.3 × 32 px` (`zh-CN`) | `2` (`compact`) | `36 px` tall (< 44 px) |
| `Task card › Primary action` (`Start now`, etc.) | `client/TaskBoard.tsx:460-468` | `79.6 × 32 px` (`en`), `72 × 32 px` (`zh-CN`) | `2` (`compact`) | `36 px` tall (< 44 px) |
| `Switch` (`Settings`, `APM`, `APM configuration`, `Follow-up`) | `client/kit.tsx:547-550` | `36 × 20 px` | `8` | `52 × 36 px` (< 44 px tall) |
| `Follow-up › Open report` (item title button) | `client/FollowUps.tsx:99-101` | `199.2–239.2 × 20 px` (single-line title) | none | `20 px` tall (< 44 px) |
| `Follow-up › Open subject` (`#58`, `#207`, `#57`) | `client/FollowUps.tsx:94-96` | `25–33.2 × 20 px` | `6` | `37–45.2 × 32 px` (< 44 px) |
| `Report › Open issue or PR` (`RefLink`) | `client/FollowUps.tsx:117` | `23.2–32.1 × 18 px` | `6` | `35.2–44.1 × 30 px` (< 44 px) |
| `Report › History` row buttons | `client/FollowUps.tsx:273` | `274.8 × 36 px` | none | `36 px` tall (< 44 px) |
| `Needs you › Decision letter buttons` (`A`, `B`, `C`, `D`) | `client/kit.tsx:184`, `client/NeedsYou.tsx:533` | `24.6–33.2 × 44 px` | none (`touch`) | `24.6–33.2 px` wide (< 44 px) |
| `Review sheet › MoreLink` (`+6 more`, `Read the full description on GitHub`) | `client/kit.tsx:41-44` | `48.3 × 15 px`, `202.4 × 15 px` | none | `15–17 px` tall (< 44 px) |

- **Issue search:** `gh issue list --state all --search "44 px OR touch target OR hitSlop"` — `#1420` (closed) fixed `Tabs` and `Segmented`, `#1404` (closed) enlarged some task card targets, and `#1413` (closed) fixed `Docs` rows, but the ten controls above remain under 44 px.

---

#### Class 3: States Showing No Reason or No Action That Clears Them

- **F-3.1 — `APM › Engine` header shows `"1 need attention"` and `"Quiet until 15:31"` + `"exhausted"` with no reason or action**
  - **Where:** `shared/engine-chips.ts:66`, `shared/panel.ts:784`, `client/EnginePanel.tsx:152`.
  - **Case:** `"1 need attention"` is a static amber pill with no explanation of which run needs attention and no press target to jump to `Agents › Lite`. `"Quiet until 15:31"` shows an `"exhausted"` pill without naming the exhausted provider or offering a way to inspect or override quiet hours.
  - **Issue search:** `gh issue list --state all --search "need attention OR engine-chips"` — `#1615`, `#1993`, `#2016` (closed) changed engine header labels and slow-tick i18n, but did not link `need attention` or `Quiet until` to details or actions.

- **F-3.2 — Empty `Tasks` board shows bare `"No open issues"` with no action**
  - **Where:** `client/TaskBoard.tsx:218` (`empty={<Empty title={t("tasks.empty")} />}`).
  - **Case:** On both wide and phone, an empty `Tasks` board shows only centered text `"No open issues"` with no `+ New request` or `Refresh` button. The maintainer must hunt for the top-right inbox icon.
  - **Issue search:** `gh issue list --state all --search "No open issues OR empty tasks OR New request empty"` — `#300` and `#1118` (closed) moved `New request` into the inbox sheet, leaving the empty board without an action.

- **F-3.3 — `For you › In flight` shows bare `Conflict` and `Queued` chips with no reason or clearing action**
  - **Where:** `client/InFlight.tsx:100-130`, `client/in-flight.ts:61`.
  - **Case:** On wide and phone, `#55` (`Conflict`) and `#53`/`#687` (`Queued`) show only a stage chip with no clearing condition or queue position. By contrast, `#62` shows a queue position badge.
  - **Issue search:** `gh issue list --state all --search "in-flight OR In flight truncate OR clears when"` — `#1938` (closed) required stuck `In flight` cards to show reason and clearing condition, which is still missing on `Conflict` and `Queued` rows.

- **F-3.4 — `APM configuration` migration banner shows raw CLI backticks with no in-UI action**
  - **Where:** `client/ApmSettings.tsx`.
  - **Case:** The top amber banner prints `.github/apm.example.yml: intake.language: renamed to submit.language` and `run \`apm-flow migrate\` to rewrite the file` with literal backticks, no copy-command button, and no dismiss action.
  - **Issue search:** `gh issue list --state all --search "SettingRow wrap OR apm-config key wrap"` — no existing issue covers banner formatting or actions.

---

#### Class 4: Labels or Helper Text That Are Long, Repeat, or Are Not Clear

- **F-4.1 — `Needs you` question card repeats `asks` next to the `Question` tag (`提问 提问` in `zh-CN`)**
  - **Where:** `client/NeedsYou.tsx:168`, `client/i18n/catalogs/en.ts:718`, `client/i18n/zh-CN/for-you.ts:185`.
  - **Case:** Card `#73` renders `#73 ... · planner asks` followed immediately by the `Question` badge. In `zh-CN`, this reads `planner 提问 提问` on wide, violating `docs/design.md` ("Do not repeat what a title, badge or chip already says").
  - **Issue search:** `gh issue list --state all --search "need attention OR engine-chips"` (returned `#1173` closed sweep of repeated tags) — `#1173` predates the `Needs you` category badges.

- **F-4.2 — `In flight` row `#61` repeats `"Merging"` + `"3/3 merging"`**
  - **Where:** `client/in-flight.ts:61`, `client/i18n/catalogs/en.ts:852`, `client/i18n/zh-CN/for-you.ts:350`.
  - **Case:** Row `#61` renders the `Merging` (`合并中`) chip beside `3/3 merging`, repeating the stage word and leaving `merging` untranslated in `zh-CN`.
  - **Issue search:** `gh issue list --state all --search "in-flight OR In flight truncate OR clears when"` — no issue covers this repetition.

- **F-4.3 — `Settings` shows two `"Save"` buttons and repeats `"Time zone"`**
  - **Where:** `client/SettingsView.tsx:377-387`.
  - **Case:** The **Time zone** section repeats `"Time zone"` as both section heading and sole row label. It also places an inline `"Save"` button inside the card while the sticky footer shows `"Discard"` and `"Save"`, making save scope unclear.
  - **Issue search:** `gh issue list --state all --search "timeZone Save OR two Save OR Time zone settings"` — `#2383` (closed) added the card. No issue covers the duplicate Save control.

- **F-4.4 — `Settings › Notifications` shows raw event IDs and vague helper `"A mode rule can win over this"`**
  - **Where:** `client/NotificationsView.tsx:73,78`, `client/i18n/settings-messages.ts:344`.
  - **Case:** Every event row uses raw dotted IDs (`report.needs-you`, `engine.stalled`, `permission.still-waiting`) with no human-readable label. Under `engine.stalled`, `"A mode rule can win over this"` does not name the mode rule or where to change it.
  - **Issue search:** `gh issue list --state all --search "settings notifications OR modeRule OR report.needs-you"` — no issue covers replacing raw event IDs or clarifying `modeRule`.

- **F-4.5 — `Follow-up` phone Report sheet duplicates the title, and `APM configuration` phone header drops its page title**
  - **Where:** `client/FollowUps.tsx:326` (renders `f.title` inside `<Sheet title={selected.title}>`), `client/ApmSettings.tsx:104` (shows only `acme/widgets` on phone).
  - **Case:** On phone, opening a follow-up report shows the full question title twice in a row. Conversely, `APM configuration` on phone drops `"APM configuration ·"` and only repeats `acme/widgets` from the top bar.
  - **Issue search:** `gh issue list --state all --search "follow-up-report OR follow-up title OR follow-up modal"` — no issue covers either title issue.

- **F-4.6 — `APM › Engine` singular grammar bug (`"1 need attention"`)**
  - **Where:** `shared/engine-chips.ts:66`, `shared/i18n/catalogs/en.mjs:208`.
  - **Case:** Shows `"1 need attention"` instead of `"1 needs attention"`.
  - **Issue search:** `gh issue list --state all --search "need attention OR engine-chips"` — no issue covers this grammar error.

---

#### Class 5: `zh-CN` Locale and Translation Problems

*(We exclude intentional kept terms from `client/i18n/glossary.ts` — `AI`, `Agent`, `For you`, `PR`, `Rebase` — and workflow label names kept in English by `#2283` — `Ready`, `Working`, `Blocked`, `PendingReview`, `Manual`.)*

- **F-5.1 — English UI formats `Follow-up` dates in Chinese (`12月30日 11:30`)**
  - **Where:** `client/follow-ups.ts:163` (`new Date(iso).toLocaleString([], ...)`).
  - **Case:** Passing `[]` uses the host OS/browser locale instead of the board's selected language. On a Chinese macOS host, the English Follow-up list and report history render `"Last 12月30日 11:30"` and `"Next 12月31日 09:30"`.
  - **Issue search:** `gh issue list --state all --search "whenText OR toLocaleString OR follow-up date"` — `#2384` (closed) applied the report time zone, not the board language locale.

- **F-5.2 — Untranslated UI strings on `Review sheet`, `APM`, `APM configuration`, `Stats`, and `Notifications`**
  - **Where:** `client/ReviewBoard.tsx:336` (`+412 -96 in 14 files`, `build · pass`, `2w`), `shared/engine-chips.ts:66` (`1 need attention`, `Tick 13 s ago`), `client/EnginePanel.tsx:152` (`exhausted`), `client/NotificationsView.tsx:78` (all raw event IDs), `client/i18n/zh-CN/for-you.ts:238,275` (`worker`, `broker`).
  - **Case:** In `zh-CN`, PR summary shows `"变更 +412 -96 in 14 files"` and `"build · pass"` right below `"已通过"`. `APM` shows `"1 need attention"`, `"Tick 13 s ago"`, and `"静默至 15:31 · exhausted"`.
  - **Issue search:** `gh issue list --state all --search "review sheet checks OR review-sheet OR stats-pr-summary"` and `#2283`/`#2303` (closed) — those audits missed these strings or later PRs added them.

- **F-5.3 — Awkward punctuation, spacing, and literal translations in `zh-CN` catalogs**
  - **Where:**
    - `client/i18n/zh-CN/shell.ts:154` + `client/kit.tsx:266`: `"无法加载PR。 · GitHub returned 502"` (double punctuation `。 · ` and missing space before `PR`/`issue`).
    - `client/i18n/zh-CN/tasks.ts:14`: `"本地快照，4m前的数据"` mixes English `4m` with Chinese (elsewhere `"4 分钟前"`).
    - `client/i18n/zh-CN/for-you.ts:44`: `"没有活动配置档。“全部暂停”和“全部恢复”需要一个。"` (`需要一个` is literal machine translation of `"need one"`).
    - `client/i18n/zh-CN/for-you.ts:256`: `"允许：{pattern}，{scope}"` renders mixed ASCII comma in `"允许：npm run ..., 仅限此答复启动的那次运行"` (and `"此答复启动的那次运行"` reads as translationese).
    - `client/i18n/zh-CN/for-you.ts:292`: `"监督者 推荐"` has an extra space between Chinese words.
    - `client/i18n/zh-CN/for-you.ts:352`: `"{clears} 时解除"` concatenates English server clauses with Chinese (`"the back-off ends 时解除"`).
    - `client/i18n/zh-CN/settings.ts:99`: `"活动"` for active profile (reads as machine translation of `"Active"`, where `"当前"` is standard).
    - `client/i18n/zh-CN/settings.ts:402`: `"Agent 可以不经评审直接接手这些"` (dangling `"这些"` without a noun).
  - **Issue search:** `#2283` and `#2303` (closed) audited the initial catalogs. The strings above remain in `client/i18n/zh-CN/`.

---

#### Class 6: Layout Drift Between Views and Disagreements with `docs/design.md` / `docs/design/`

The table below records each place where the shipped board disagrees with `docs/design.md` or the prototypes in `docs/design/` (`redesign.html`, `docs/design/redesign/*.png`, `docs/design/stats-pr-summary-wide-dark.png`, `docs/design/follow-ups.html`, `prototype.html`).

| Surface | Design spec / prototype | Shipped board | Classification |
| --- | --- | --- | --- |
| `Tasks › Empty` | `docs/design/redesign/states-wide-light.png` and `states-phone.png` pair `"No open issues"` with a primary `+ New request` button. | `client/TaskBoard.tsx:218` renders bare `"No open issues"` with no action button. | Real UX gap (Slice 7). |
| `Tasks › Card footer` | `docs/design.md` 1.2 says `"Small visual controls such as Move get hitSlop up to 44 on compact."` Redesign PNGs show one action per card. | `client/TaskBoard.tsx:453-468` sets `hitSlop={2}` on 32 px buttons (36 px total), and `StableLabel` creates a ~25–30 px gap before the chevron that wraps `#44` onto 3 lines. | Real UX gap (Slices 1 & 7). |
| `Follow-up › Item row` | `docs/design/follow-ups.html:92` sets `button, .item button, summary { min-height: 44px }` on compact (`<= 900 px`). | `client/FollowUps.tsx:99` sets no `minHeight` and no `hitSlop` (`20 px` tall on single-line titles). | Real UX gap (Slice 1). |
| `PR summary / Review sheet` | `docs/design/stats-pr-summary-wide-dark.png` shows status icons on each check row and an **Agents** cost/duration breakdown (`$12.40 est. · 1h52m · 9 runs`). `docs/design/redesign/review-sheet-wide.png` shows a right slide-over drawer with `×`, `Reviewers` row, and inline `Comment` box. | `client/ReviewBoard.tsx` renders a centered modal, plain text check rows (`build · pass`) without icons, omits the `Reviewers` row, and places `Revise` behind a second step. (Note: missing `×` in screenshots is a `scripts/screenshots/shim-ui.tsx:88` shim artifact.) | Partial evolution (`#2307`, `#1414`). Check-row icons and `zh-CN` check/diff localization remain gaps (Slice 9). |
| `Stats` | `docs/design/redesign/stats-wide-light.png` and `stats-phone-light.png` show KPI tiles, window switcher, then the **By agent** table above the fold. | `client/Stats.tsx` adds a **Checkout** bar, **Est. cost / Tokens** pill, and the **Permission requests** Sankey diagram above **By agent**, pushing **By agent** below the fold on both wide and phone. | Intentional addition (`#928`), but phone Sankey overlaps (Slice 2). |
| `Board shell & Tabs` | `docs/design/redesign/reviews-wide-light.png` shows 4 tabs (`Reviews`, `Tasks`, `Stats`, `APM`), a `Running` pill, `+ New request`, and a `6 wait on you` sub-bar with Settings gear below tabs. | Shipped shell has 6 tabs (`For you`, `Agents`, `Tasks`, `Stats`, `Docs`, `APM`), top-right `Outbox`, `Requests`, and `Settings` gear, and no `wait on you` sub-bar. | Intentional post-`#921` evolution. `docs/design/redesign/*.png` lag behind the board. |
| `APM` & `APM configuration` | `docs/design/redesign/apm-wide-light.png` shows a 2-column dashboard (Merge queue + Runs on left, Engine + Capacity + Providers on right). `settings-apm-wide.png` embeds APM config inside Settings with human-readable labels (`Implementers`, `Reviewers`). | Live `APM` is a single column (`Engine`, `Holds`, `Runtime`) per `#921`. `APM configuration` is a subpage under `APM` using raw dotted keys that wrap mid-word on wide. | Layout change documented in `#921`. Mid-word key wrap and missing phone title are bugs (Slice 8). |
| `Settings` | `docs/design/redesign/settings-board-wide.png` has a `Board \| APM` switcher and one `"Save"` button in the footer. | Live `Settings` removes `Board \| APM` (per `#299`), adds `Permissions`, `Language`, `Time zone`, and `Live updates`, and adds a second inline `"Save"` inside `Time zone` that clips on phone. | Duplicate `"Save"` and phone clip are bugs (Slice 6). |
| `Tasks` column names (`en` vs `zh-CN`) | `docs/design.md` ("Accepted points from #305") states columns use plain names (`Ready`, `In progress`, `In review`). | `en` uses plain names (`In progress`, `In review`), while `zh-CN` uses raw label names (`Working`, `PendingReview`) per `#2283`. | Intentional policy from `#2283`. `docs/design.md` does not mention the `zh-CN` exception. |

*(Note on screenshot-shim artifacts excluded from real findings: the missing `×` close button on `Modal` and raw Markdown text in `Follow-up` Report `Details` come from `scripts/screenshots/shim-ui.tsx:25-38,88-103`, not the Paseo host. The hidden measurement copy in `client/ReviewBoard.tsx:407-413` uses `opacity: 0` and `height: 0` with `aria-hidden` and does not overflow visibly.)*

---

## Follow-up Slices

Ranked by value to the maintainer. We merge small findings of the same kind into one slice.

### 1. Phone touch targets: bring controls under 44 px up to 44 px across For you, Tasks, Follow-up, Settings and Review sheet
- **Priority:** P1
- **Size:** M
- **Files:** `client/kit.tsx`, `client/TaskBoard.tsx`, `client/NeedsYou.tsx`, `client/FollowUps.tsx`
- **Scope:** Raise effective `touch`/`compact` targets to at least `44 × 44 px` for `Needs you` filter chips (`32 px`), `Task card` Move and primary actions (`36 px`), and `Switch` (`36 px`). Also raise `Follow-up` title buttons (`20 px`), subject/ref links (`30–32 px`), history rows (`36 px`), `MoreLink` (`15–17 px`), and one-character decision buttons (`24.6–33.2 px` wide).

### 2. Stats phone Sankey: fix label/bar collisions and truncation on 390 px screens
- **Priority:** P1
- **Size:** S
- **Files:** `client/Stats.tsx`, `client/permission-flow.ts`
- **Scope:** Fix SVG sizing (`size={w}` vs `height: H`) and compact column widths in `PermissionFlowCard` so bars align with `n.x`. Ensure labels never collide with bars or ribbons and do not truncate to `"Escalat..."` / `"No decisi..."` on `390 × 844`.

### 3. In flight phone rows: stop truncating stall reasons and clearing conditions, and show reasons for Conflict and Queued rows
- **Priority:** P1
- **Size:** S
- **Files:** `client/InFlight.tsx`, `client/in-flight.ts`, `client/i18n/catalogs/en.ts`, `client/i18n/zh-CN/for-you.ts`
- **Scope:** Allow line 2 metadata on `For you › In flight` to wrap on phone instead of clipping `clears when...` with `numberOfLines={1}`. Show reason/clearing text for `Conflict` and `Queued` rows, drop repeated `"Merging"` + `"3/3 merging"`, and localize the step word in `zh-CN`.

### 4. APM Engine header: fix `"1 need attention"` grammar, localize engine chips, and link attention and quiet states to actions
- **Priority:** P2
- **Size:** S
- **Files:** `shared/engine-chips.ts`, `shared/panel.ts`, `shared/i18n/catalogs/en.mjs`, `shared/i18n/catalogs/zh-CN.mjs`, `client/EnginePanel.tsx`
- **Scope:** Fix singular/plural grammar (`"1 needs attention"`) and route `engine-chips` labels (`need attention`, `Tick ... ago`) and `exhausted` through the i18n catalog. Link the attention pill to `Agents › Lite` attention runs, and show the exhausted provider and an override path on `Quiet until`.

### 5. Follow-up view: format timestamps in the board language and remove the duplicated phone sheet title
- **Priority:** P2
- **Size:** S
- **Files:** `client/follow-ups.ts`, `client/FollowUps.tsx`
- **Scope:** Pass the active board language tag to `toLocaleString` in `whenText` instead of `[]` so English UI never renders Chinese dates. Hide the inner `ReportPane` heading when rendered inside the phone `Sheet` that already shows `selected.title`.

### 6. Settings: unify Time zone saving with the footer bar and give Notifications human-readable event labels
- **Priority:** P2
- **Size:** S
- **Files:** `client/SettingsView.tsx`, `client/NotificationsView.tsx`, `client/i18n/settings-messages.ts`, `client/i18n/zh-CN/settings.ts`
- **Scope:** Remove the duplicate `"Save"` button and repeated `"Time zone"` label in `SettingsView` to fix the phone footer clip. Replace raw monospace event IDs in `NotificationsView` with localized human-readable titles, and rewrite `"A mode rule can win over this"` to name where mode rules live.

### 7. Tasks and Needs you polish: remove the Move button chevron gap, stop repeating `asks` + `Question`, and add an action to empty Tasks
- **Priority:** P2
- **Size:** S
- **Files:** `client/TaskBoard.tsx`, `client/NeedsYou.tsx`
- **Scope:** Fix `StableLabel` on `Task card › Move` so the chevron sits beside the idle label without a ~25–30 px gap (preventing 3-line wrap on `#44`). Stop printing `asks` before the `Question` badge (`提问 提问` in `zh-CN`), and add an action to the empty `Tasks` state.

### 8. APM configuration: prevent mid-word wrapping of dotted config keys and restore the phone page title
- **Priority:** P2
- **Size:** S
- **Files:** `client/ApmSettings.tsx`, `client/kit.tsx`
- **Scope:** Allow config-key labels in `SettingRow` to wrap on `.` boundaries or widen the key column so `dispatch.capacity.implementer` and `dispatch.capacity.verifier` never split mid-word. Restore the `"APM configuration"` title on phone, and replace raw backticks in the migration banner with a copy action.

### 9. Board `zh-CN` residual gaps: fix untranslated Review sheet and snapshot fragments and literal machine-translated strings
- **Priority:** P2
- **Size:** S
- **Files:** `client/i18n/zh-CN/for-you.ts`, `client/i18n/zh-CN/settings.ts`, `client/i18n/zh-CN/tasks.ts`, `client/i18n/zh-CN/shell.ts`, `client/ReviewBoard.tsx`, `client/format.ts`
- **Scope:** Localize Review sheet diff stats (`in N files`), check results (`pass`), and relative ages (`2w`, `4m前`). Fix double punctuation `"无法加载PR。 · "` and CJK/Latin spacing. Rewrite literal translations (`需要一个`, `活动` for active profile, dangling `这些`, `监督者 推荐`, `worker`, `broker`, mixed comma, and `{clears} 时解除`).

### 10. Screenshot harness: localize `--frames follow-up-report` locators, reload after `review-sheet*`, and fix empty `reviews` fixture
- **Priority:** P3
- **Size:** S
- **Files:** `scripts/screenshots/run.mjs`, `scripts/screenshots/fixtures.ts`
- **Scope:** Replace hardcoded English aria-labels in `follow-up-report`, `follow-up-add`, and `follow-up-edit` with `tr(...)` so `--lang zh-CN` succeeds. Reload the page after `review-sheet*` views so the modal never covers later views, and make `--scenarios empty --views reviews` render the empty state.
