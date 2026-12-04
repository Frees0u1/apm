# APM interface design

**Figma:** https://www.figma.com/design/7GM6ZAfmXbgZmrkoBbv5O6

The file has three pages, because the Starter plan allows no more:

- **Components & tokens:** Lucide icons and all components.
- **Screens:** one Section per surface (Tasks, Reviews, Settings, First run, States), holding the 13 frames below as editable layers.
- **Open decision:** Settings as a gear versus Settings as a third tab.

Colors are bound to the variable collections `Paseo theme / Light` and `Paseo theme / Dark`. Starter allows one mode per collection, so dark frames bind to the Dark collection instead of switching modes. On a Professional plan the two collections can be merged into one collection with Light/Dark modes.

APM (Agent Program Manager) is a Paseo screen for one GitHub repository worked on by a person and several agents. It has three views: **Tasks** (issues by state label), **Reviews** (pull requests by my latest review), and **Settings**.

This document is the visual and interaction spec. A static prototype that renders every frame described here is at `docs/design/prototype.html`, using real Paseo token values. Open it with query params: `?theme=light|dark&view=tasks|reviews|settings|onboard|states&compact=1&drag=1&sheet=1`. The screenshots in `docs/design/` were taken from it.

The sidebar and screen header in the mockups approximate the host chrome; only the area under the header is ours.

## 1. Fitting into Paseo

### 1.1 Color tokens

The plugin gets exactly 11 colors from `props.theme.colors`. Below are the values Paseo 0.18.2 ships for its built-in light theme and default dark theme, used here only to draw the mockups. Code must read them from props, never hardcode them.

| Token | Light | Dark | APM uses it for |
| --- | --- | --- | --- |
| `surface0` | `#ffffff` | `#181B1A` | Screen background, active segment, input fields, sheet |
| `surface1` | `#fafafa` | `#1E2120` | Cards, settings groups, error banner fill |
| `surface2` | `#f4f4f5` | `#272A29` | Segmented-control track, state-label pill, secondary button, skeleton blocks, drop-target column fill |
| `border` | `#e4e4e7` | `#252B2A` | Card outline, toolbar divider, summary divider, empty-column dashed slot |
| `foreground` | `#1a1a1e` | `#fafafa` | Titles, primary text, active column pill fill (inverted) |
| `foregroundMuted` | `#71717a` | `#A1A5A4` | Metadata, counts, quiet buttons, section headings, icons |
| `accent` | `#20744A` | `#20744A` (other dark themes: `#e4e4e7`, `#3b6fcf`, `#d97757`) | Drop-target outline and slot, confirm-approve fill, Save/Connect |
| `accentForeground` | `#ffffff` | `#ffffff` (zinc dark: `#18181b`) | Text on accent fills only |
| `statusSuccess` | `#3e704a` | `#6cb17b` | Passing checks, signed-in dot |
| `statusWarning` | `#7b5d39` | `#c09664` | Running checks |
| `statusDanger` | `#9d433b` | `#d8847b` | Failing checks, error text, error banner outline |

Rules that follow from the real palettes:

- **Accent changes per theme.** It is green in the default themes, near-white in zinc dark, and blue or orange in others. Use it only as a fill under `accentForeground`, or as a 1px outline. Never use it as text on a surface.
- **In dark themes, `border` is almost the same as `surface2`** (`#252B2A` vs `#272A29`). Separate things by surface step (surface0 → surface1 → surface2), not by borders alone. The card is `surface1` on a `surface0` screen, so it reads in both themes even if the border disappears.
- **No alpha tints.** Do not build colors like `${c.statusDanger}1a`, as pr-views and the workbench do; the token format is not part of the contract. Status colors appear only as text, icons and 1px outlines. They are muted and text-safe in both palettes.
- **One shadow-free plane.** Cards have no shadow. The drag image on web is drawn by the browser.
- **State never relies on color alone.** Checks show a distinct icon shape plus a word. The drop target changes fill and outline and shows an insertion slot. Errors carry an `AlertCircle` icon and text. The selected column pill is inverted and bold.

### 1.2 Type, spacing, radius, touch (host scale)

Values come from the Paseo app bundle:

- **Font**: the host's `system-ui` stack, so do not set `fontFamily`. The one exception is monospace for commit SHAs, file paths and the gh path: `Platform.select({ ios: "Menlo", default: "monospace" })`, as pr-views does.
- **Sizes**: 12 (meta), 13 (controls, column titles, summary body), 14 (card titles), 16 (sheet title), 20 (onboarding heading). Nothing below 12; the skeleton uses 11 in `Block`.
- **Weights**: 500 and 600 only.
- **Numbers**: `fontVariant: ["tabular-nums"]` on counts and `#123`.
- **Spacing** uses a 4-point grid: 4, 8, 12, 16, 24.
- **Radii**: 4 (pills, tags), 6 (buttons, inputs), 8 (cards, segmented track, banners), 12 (settings groups), 16 (column pills, sheet top).
- **Touch targets**: 44 on touch and 36 with a pointer (host `TOUCH_TARGET`). Small visual controls such as Move get `hitSlop` up to 44 on compact.

### 1.3 Host components to reuse (`@getpaseo/plugin/client/ui` and `/client`)

| Need | Use | Instead of |
| --- | --- | --- |
| Icons | `Icon` with Lucide names: `Check`, `X`, `CircleCheck`, `CircleX`, `CircleDashed`, `ChevronDown`, `ChevronUp`, `RefreshCw`, `Settings`, `AlertCircle`, `ExternalLink`, `Copy` | Glyphs such as `●` |
| Move-to picker | `Modal` + `Modal.Content`. Host-styled, keyboard-dismissable, and pr-views uses it for dialogs | Inline chip expansion |
| Transient results | `useToast()`: `.error(...)` for a failed move, `.show(..., { variant: "success" })` for an approval | A persistent `ErrorLine` above the board |
| Settings form | `SettingsSection`, `SettingsCard`, `SettingsRow` (`error` prop for field errors), `SettingsInput` | Hand-made `TextInput` fields |
| Rich text | `Markdown` for the verdict comment and the PR description | Plain `Text` with `numberOfLines` |
| Links out | `openExternalUrl` from `@getpaseo/plugin/client`, or `ExternalLink` | `client/web.ts` (duplicates the SDK) |
| Copy | `copyText` for `gh auth login` | — |
| Text input | Host `TextInput` (integrates with modal keyboard positioning) | RN `TextInput` |
| Scroll | Host `ScrollView` / `FlatList` (sheet gestures) | RN `ScrollView` |
| First config load | `Loading` | `"Loading…"` text |

### 1.4 Layout modes

- `layout.compact` is true below 600px wide (host breakpoints xs/sm). Two modes are enough:
  - **Wide (≥600)**: the board scrolls horizontally, and columns sit side by side.
  - **Compact (<600)**: one column at a time, picked from a horizontally scrolling pill row. Cards are full width, refresh is pull-to-refresh (`RefreshControl`, as in pr-views), and the toolbar loses the repo link and the Refresh button.
- `layout.platform === "web"` is the only place drag and drop exists (HTML5 DnD). On iOS and Android the Move control is the only way to move a card. It is visible on every platform, so the two are equal entry points.
- Do not rely on hover. Hover may add a `surface2` background to quiet buttons on web (`({ hovered, pressed })` style function), but nothing is revealed only on hover.

### 1.5 Ecosystem conventions taken (and not taken)

- **Taken from paseo-kanban:**
  - The drop target is a `surface2` fill with an `accent` outline, plus a dashed accent insertion slot.
  - Failed moves report through `toast.error`.
  - Card radius 8, padding 12, gap 8 between cards.
  - The primary button is an accent fill.
- **Taken from pr-views:**
  - Host `Modal` for dialogs, host `Markdown` for bodies, monospace for code-like strings, and pull-to-refresh on compact.
  - pr-views kept (and later dropped) the same compact column-pill switcher I specify here.
- **Not taken:**
  - **Boxed columns** (kanban: `surface1` column with a 2px border holding `surface2` cards). That nests a box in a box; APM columns are unboxed and only the cards are surfaces.
  - **Long-press-to-drag on native.** Kanban's only native move path is long-press drag, which conflicts with scrolling. APM uses the visible Move control instead.
  - **The workbench's hardcoded palettes and box shadows.**
  - **A second in-screen title.** The host already draws the screen header ("APM" with the sidebar icon), and the toolbar sits directly under it.

### 1.6 Where the current skeleton departs from this

Line numbers refer to `client/Screen.tsx` as of this review (310 lines, English strings).

| Where | Issue | Fix |
| --- | --- | --- |
| L28–34 `ApmScreen` toolbar | Three equal chips make Settings a peer of the two boards. The inverted `foreground` chip fill is heavy. `repo · as user` text competes with the tabs. | Tasks/Reviews segmented control on the left. Right side: repo link (wide only), Refresh, and a Settings icon button (`aria-pressed` when open). See 2.1. |
| L36, L78, L132 | Bare "Loading…" text. | `Loading` for the first config read. Board skeleton (real column headers plus card-height blocks) for issues and PRs. |
| L37 | A config read error leaves the user stuck with no retry. | Error banner with Retry. "gh not signed in" gets its own state (2.5). |
| L82 | A failed move shows a persistent `ErrorLine` that pushes the board down until the next mutation. | `toast.error("Couldn't move #N. Moved back to <State>.")` |
| L105, L170, `client/web.ts` | Custom `openExternal`. | `openExternalUrl` from the SDK. Delete `client/web.ts`. |
| L108–118 `IssueCard` | "Move to…" expands chips inside the card, so the card grows and the column reflows. | `Move` quiet control opens a host `Modal` list (2.2.3). |
| L126 | — | Keep these column titles. They are the spec's titles. |
| L127, L174 | `●` glyph plus color. "No checks" is noise. State label, author and checks are crammed onto one text line. | `CircleCheck` / `CircleX` / `CircleDashed` icon plus word. Omit when `none`. Two meta lines (2.3.1). |
| L162 | The 4s auto-cancel is fine, but the confirm label doesn't show what is being approved. | Confirm reads `Approve 3f9c1e2` (short head SHA, mono) and auto-cancels after 5s (2.3.2). |
| L175–186 | Summary and Approve sit left-aligned and compete with the title. | Actions right-aligned: Summary (quiet) then Approve (secondary). |
| L193–198 `Block` | `fontSize: 11`. `numberOfLines={12}` cuts Markdown into raw text. | 12/600 muted headings and host `Markdown` (2.3.3). |
| L213–231 `Settings` | Hand-made fields. Instructions are packed into labels ("comma-separated, in order", "empty = active account"). The paragraph explains GH_TOKEN. | Host `Settings*` components, two sections, a field-level `error`. The GH_TOKEN explanation belongs in `OVERVIEW.md`, not the UI (2.4). |
| L242–245 `Board` | Padding 12, gap 12, and the horizontal board is also used on compact. | Wide: padding 16, gap 16. Compact: the pill switcher plus one list. |
| L250–252 `Column` | Boxed `surface1` column with `surface0` cards inside: a box in a box, and in dark the card is darker than its column. A highlight that only recolors the border is invisible in dark (border ≈ surface2). | Unboxed column; target = `surface2` fill + `accent` outline + slot. |
| L261–268 `CardList` | Empty text "Drop here" / "Empty". | Wide: a dashed `border` slot with no text. Compact: "No issues in <State>" (the only text in an otherwise blank screen). |
| L270–271 `Card` | Radius 10, padding 10, `surface0`. | Radius 8, padding 12, `surface1`. |
| L274–292 `Chip`, `SmallButton` | `minHeight: 32` on touch. | 36 pointer / 44 touch (hitSlop is fine). Pressed opacity 0.85. Disabled 0.5. |
| `client/dnd.tsx` | The source card is not dimmed. There is no `dragend`, so the hover highlight can stick after a cancelled drag. `dragleave` fires when the pointer enters a child card, so the highlight flickers. | Dim the source in `dragstart` and restore it in `dragend`. Count `dragenter`/`dragleave`, or check `relatedTarget` containment. Clear on `drop` and `dragend`. |
| Everywhere | No reduced-motion handling. | `AccessibilityInfo.isReduceMotionEnabled()` plus `reduceMotionChanged`. With it on, skip translate and keep instant swaps (section 3). |

## 2. Screens

### 2.1 Shell

Below the host header there is one toolbar row and then content. The toolbar is 48px tall on wide and 52px on compact, has 16/12 horizontal padding, and a 1px `border` bottom divider.

- **Left: segmented control `Tasks | Reviews 3`.**
  - Track is `surface2`, radius 8, padding 2.
  - Segments are 28px tall (36 on compact), 13/500 `foregroundMuted`.
  - Active segment: `surface0` fill, 1px `border`, 13/600 `foreground`.
  - The number on Reviews is the count of **To review** PRs. It is the one number worth carrying across views because it means "someone is waiting on me". It is 13/500 muted and hidden at 0.
- **Right:**
  - `owner/name ↗`, 12 muted, wide only. It opens the repo and shows which repo this is.
  - **Refresh** (`RefreshCw` 16, icon button 32/40). While a refetch runs, the icon is replaced by a small `ActivityIndicator` in `foregroundMuted`.
  - **Settings** (`Settings` 16). When Settings is open, this button shows `surface2` fill with `foreground` color and `aria-pressed`, and no segment is selected.
- **Why Settings is a button, not a third segment:** the coordinator asked for tabs "Tasks, Reviews, Settings", and all three are still reachable with those labels. Settings is visited once and the boards daily, so a peer segment would give a rare action the same weight as the two boards. If a third segment is preferred, the rest of this spec still holds.
- **Not configured:** the toolbar is hidden and onboarding fills the screen (2.4.1).

### 2.2 Tasks

Frames: `tasks-wide-light-drag.png`, `tasks-wide-dark.png`, `tasks-compact-light-move.png`, `tasks-compact-dark.png`.

#### 2.2.1 Columns (wide)

- Width 272, gap 16, board padding 16, scrolling horizontally.
- Each column scrolls vertically on its own, and the header stays visible.
- Header: 28px tall. Label name 13/600 `foreground`, then count 12/500 `foregroundMuted` 8px to the right, tabular. No background, no box.
- Columns follow config order. A leading **No state** column appears only when such issues exist. It is not a drop target, because removing the state label is not a move.
- Cards stack with 8px gaps.

#### 2.2.2 Issue card

Top to bottom:

| Element | Spec |
| --- | --- |
| Container | `surface1`, 1px `border`, radius 8, padding 12, gap 8. No shadow. |
| Title | 14/500 `foreground`, line height 20, max 3 lines. Pressable as a link: opens the issue (`accessibilityRole="link"`, label "Open issue #N"). |
| Meta row (min height 24) | `#188` · `6d` in 12/500 `foregroundMuted`, tabular. Age is `updatedAt` relative (`12m`, `5h`, `6d`, `2w`). Then a flexible spacer. |
| Move control | Right end of the meta row: `Move` 12/500 `foregroundMuted` plus `ChevronDown` 14. Visual 24 high with 6px padding and radius 6, pressed/hovered `surface2`. hitSlop to 44 on compact. Label "Move #188". |

There is no state pill on issue cards because the column already says the state.

#### 2.2.3 Move control

1. Press Move. A host `Modal` opens titled `Move #214`. On compact it presents as a bottom sheet (assumed; see section 5).
2. The body lists every configured state in column order as full-width rows, min height 44 (48 on compact), 14/500 `foreground`.
3. The current state row is `foregroundMuted`, has a trailing `Check` icon, `accessibilityState={{ selected: true, disabled: true }}`, and does nothing on press.
4. Choosing a row closes the modal at once and runs the same optimistic move as a drop.
5. Escape, the scrim, and the host close button dismiss it. Focus returns to the Move control.

There is no "Cancel" row; the host close is enough.

#### 2.2.4 Drag and drop (web only)

| Phase | Visual |
| --- | --- |
| Pick up (`dragstart`) | The source card drops to opacity 0.4 and stays in place (keeps the gap). The browser draws the drag image; we add none. Cursor: `grab` at rest, `grabbing` while dragging. |
| Over a valid target (`dragover` on another state column) | That column gets a `surface2` fill, a 1px `accent` outline, and radius 12 with 4px bleed. A 64px dashed 1px `accent` slot appears at the top of its list (where the card will land). The source column is never highlighted. |
| Over an invalid area or the source column | No highlight; `dropEffect` stays `none`. |
| Drop | Optimistic: the card leaves the source and appears first in the target, fading in (3). Its meta row shows `Moving…` (12 muted) in place of the Move control until the server answers. The rest of the card is unchanged. |
| Success | Nothing extra; the card's new place is the confirmation. A background refetch reconciles order. |
| Failure | The card returns to its original column (same insert motion). Then `toast.error("Couldn't move #203. Moved back to Working.")`. The toast carries the reason when the server gives one. |
| Cancel (Esc or drop outside) | `dragend` restores opacity and clears the highlight. |

During a move, that card's Move control is disabled, so a second move cannot race the first.

#### 2.2.5 Compact

1. The column pill row sits under the toolbar: a horizontal ScrollView with 12px padding, 8px gaps and a bottom divider.
2. Each pill is 32 high (44 hit), radius 16, `surface2`, 13/500 `foreground`, with the count 12 muted.
3. The selected pill is a `foreground` fill with `surface0` text at 600, and the count at 0.7 opacity.
4. The selected pill is scrolled into view on mount and on change. The selection persists per view across visits.
5. Below the row is the full-width list of the selected column: padding 12, gap 8, and pull-to-refresh.
6. An empty column shows `No issues in Triage`, 13 muted, centred 48px from the top.

### 2.3 Reviews

Frames: `reviews-wide-light.png`, `reviews-wide-dark.png`, `reviews-compact-dark.png`.

The columns are fixed: **To review / Changes requested / Approved / Draft**. They are 304 wide; the extra width over Tasks is because the summary expands inline. Headers, gaps and the compact pill switcher work as in Tasks. PR cards are not draggable.

#### 2.3.1 PR card

| Element | Spec |
| --- | --- |
| Container | Same as the issue card. |
| Title | 14/500, max 3 lines, link to the PR. |
| Meta line 1 | `#231 · dev-bot · 2h`, 12/500 muted, tabular. |
| Meta line 2 | State-label pill, then checks. The pill (only when the PR carries a configured state label) is `surface2`, radius 4, padding 0×6, 12/500 muted. Checks are an icon at 14 plus a word at 12/500 in the status color: `CircleCheck` + "Checks passed" (`statusSuccess`), `CircleX` + "Checks failed" (`statusDanger`), `CircleDashed` + "Checks running" (`statusWarning`). With no checks the element is omitted, and the line too if both parts are absent. |
| Actions row | Right-aligned, gap 8. **Summary** is a quiet button: 13/500 muted, `ChevronDown`/`ChevronUp` 14, `aria-expanded`. **Approve** is secondary: `surface2` fill, 13/600 `foreground`, `Check` 14, height 32 (44 touch), radius 6. Approve appears only in To review and Changes requested; Approved and Draft cards show only Summary. |
| Summary | Inline below the actions (2.3.3). |

#### 2.3.2 Approve in two steps

1. **Approve** turns the same button into the confirm state: `accent` fill, `accentForeground` text, label `Approve 3f9c1e2`. The 7-character head SHA is in monospace and comes from `pr.headSha`, or `summary.headSha` when loaded. It is the commit the approval will be pinned to. Summary is replaced by a quiet **Cancel**.
   - Accessible label: "Approve PR #231 at commit 3f9c1e2".
   - Focus stays on the button, so keyboard users press Enter twice.
2. Within 5s, press again to submit. Cancel, or 5s without a second press, returns to step 0 with no message.
3. **Submitting**: label `Approving…`, disabled at opacity 0.5. Cancel is hidden.
4. **Success**: `toast.show("Approved #231", { variant: "success" })`. The card fades out and the refetch places it in Approved.
5. **Head changed** (server refuses a stale SHA): the button returns to Approve. An inline error appears under meta line 2 in `statusDanger` 12 with `AlertCircle`: "New commits since you looked. Not approved." The summary query is invalidated so the next look shows the new head.
6. **Other failure**: the same inline error with the server message, plus Retry in the same row.

#### 2.3.3 Summary, expanded in place

- The expanded summary is part of the card: a 1px `border` divider and 12px top padding, with 12px between sections.
- Section headings are 12/600 muted. Order is by decision value:
  1. **Latest verdict** (only if a comment matches the pattern). Host `Markdown` at 13, indented 10 with a 2px `border` rule on the left.
  2. **Checks**: one line each, icon + name at 12 in status color, failing first, then running, then passing. More than 6 shows `+N more`, a link to the checks page.
  3. **Changes** `+86 −12 · 4 files`: stats in mono 12 inline with the heading. File paths below in mono 12 `foreground`, at most 8, then `+N more`, a link to the files tab.
  4. **Description**: host `Markdown` at 13, clipped to 240px. Full text is one tap away via the link below.
  5. `Open on GitHub ↗`: 12 muted, underlined.
- **Loading**: two `surface2` bars (12 high, 60% and 85% wide).
- **Error**: inline `AlertCircle` + "Couldn't load summary" + Retry.
- A refetch keeps the open state. It is keyed by number and `headSha`, so a new commit reloads automatically.

### 2.4 Settings and onboarding

Frames: `settings-wide-dark.png`, `settings-compact-light.png`, `onboard-compact-light.png`, `onboard-wide-dark.png`.

#### 2.4.1 Onboarding (no repository configured)

A single column, max width 420, centred horizontally, with 96px top padding (48 on compact so the keyboard doesn't cover it). No toolbar.

1. `Choose a repository`, 20/600.
2. One input with placeholder `owner/name`, accessible label "Repository". Host `TextInput`, 16px on compact so iOS doesn't zoom, `autoCapitalize="none"`, `autoCorrect={false}`.
3. **Connect**: full width, 44 high, `accent` fill.
4. An identity line, 13 muted: an 8px dot plus `Acting as mira via gh`.
   - With gh signed in, the dot is `statusSuccess`.
   - With gh not signed in, the identity line is replaced by the gh banner (2.5) and Connect is disabled.

Validation errors (bad format, repo not found or no access) appear under the input in `statusDanger` 12 with `AlertCircle`. Everything else keeps its default and lives in Settings.

#### 2.4.2 Settings

Use the host `SettingsSection` and `SettingsCard` with one `SettingsRow` per field, max width 600, centred, scrolling.

- **GitHub**
  - Repository
  - Signed in as (read-only, dot plus login)
  - Account (placeholder "Active gh account")
  - gh path (mono)
- **Board**
  - **State labels.** P0 is a `SettingsInput`, comma-separated, with the host `hint`: "Comma-separated, in column order". P2 is the tag editor in the mockup: removable tags and an "Add label" input, which drops the hint.
  - Verdict pattern (mono).
- **Footer**: the config file path in mono 12 muted on the left (useful for an open-source user editing JSON by hand), then **Cancel** (secondary) and **Save** (`accent`). Cancel is hidden on onboarding.
- **Errors**: zod issues go to the matching row's `error`. Unknown errors show under the footer.
- **After Save**: a success toast `Settings saved`, then return to the last board.

No paragraph about GH_TOKEN or identity mechanics; that goes in `OVERVIEW.md`.

### 2.5 States

Frames: `states-wide-light.png`, `states-wide-dark.png`.

| State | Treatment |
| --- | --- |
| First config load | Host `Loading`. |
| Board loading | Real column headers with count `–`, plus 2 `surface2` blocks per column, 76 and 96 high (card shapes). No shimmer, so nothing to disable for reduced motion. |
| Board error | Banner at the top of the content: `surface1`, 1px `statusDanger` outline, radius 8, padding 10×12. `AlertCircle` in `statusDanger`, message 13 `foreground` ("Couldn't load issues: GitHub returned 502"), secondary **Retry**. Stale data, if any, stays visible below. |
| gh not signed in | The same banner with "gh is not signed in" and a mono row `gh auth login` on `surface2` with a Copy icon button (`copyText`, label "Copy command"). Shown on boards, onboarding and Settings. |
| Empty column | Wide: dashed 1px `border` slot, 64 high, no text. Compact: `No issues in <State>` / `No pull requests in <Column>`. |
| Everything empty | The same per column. No special hero. |
| Moving / approving / summary | See 2.2.4, 2.3.2, 2.3.3. |

## 3. Motion

Motion here is feedback only. Use RN `Animated` with `useNativeDriver: true`, animate only opacity and transform, and add no new library.

When `AccessibilityInfo.isReduceMotionEnabled()` is true (react-native-web maps it to `prefers-reduced-motion`), every translate is dropped. Opacity changes become instant, except the drag dim, which is state rather than motion.

| Trigger | Element | Purpose | Spec |
| --- | --- | --- | --- |
| `dragstart` | Source card | Feedback | Opacity 1 → 0.4, 120ms ease-out. Back on `dragend`. |
| `dragover` target | Column fill, outline, slot | Feedback | Instant (≤100ms). It follows the pointer and must not lag. |
| Drop, move, or rollback | The card at its new place | Origin | Opacity 0 → 1 and translateY 4 → 0, 160ms ease-out. Reduced: instant. |
| Press any button | Button | Feedback | Pressed opacity 0.85. No scale, to match host controls. |
| Approve → confirm | Same button | Feedback | Fill and label swap instantly; the color change is the signal. |
| Approve success | Card | Origin | Opacity 1 → 0 over 120ms ease-in before the refetch moves it. Reduced: instant. |
| Summary open | Summary block | Origin | Content opacity 0 → 1, 140ms. No height animation; the chevron icon swaps. |
| Modal | Move picker | — | Host-owned. |

## 4. Implementation checklist

Everything stays inside `client/`; `shared/contracts.ts` changes are marked as such.

### P0 (correctness, native fit)

1. Replace `Column` and `Card`:
   - Unboxed column: width 272 (304 on Reviews), header 13/600 plus count 12/500 muted.
   - Card: `surface1`, 1px `border`, radius 8, padding 12, gap 8.
   - Board: padding 16, gap 16.
2. Drop target: `surface2` fill plus 1px `accent` outline on the hovered column, plus the 64px dashed accent slot at the top of its list.
3. `dnd.tsx`:
   - Dim the source on `dragstart` and restore on `dragend`.
   - Add `onDragEnd`.
   - Make `dragleave` ignore moves into child elements (enter/leave counter or `relatedTarget` check).
   - Clear the highlight on `drop` and `dragend`.
4. Move control: a quiet `Move ⌄` in the issue meta row opens a host `Modal` list (current state checked and disabled). Delete the inline chip expansion.
5. Move failure: rollback (already there) plus `useToast().error(...)`. Remove the persistent `ErrorLine` at L82. Show `Moving…` and disable Move while pending.
6. Approve: confirm label `Approve <sha7>` in an accent fill with Cancel, 5s auto-cancel, `Approving…`. Success toast. Inline "New commits since you looked. Not approved." on a stale head.
7. Checks: `Icon` (`CircleCheck` / `CircleX` / `CircleDashed`) plus word in status color. Omit `none`. PR card meta as two lines plus a right-aligned actions row.
8. Touch: controls are 36 tall with a pointer and 44 on touch (`layout.platform !== "web"` or `layout.compact`). Use hitSlop for Move. No text below 12 (fix `Block`).
9. Links: `openExternalUrl` from `@getpaseo/plugin/client`. Delete `client/web.ts`.
10. Reduced motion: read `AccessibilityInfo` once and subscribe to `reduceMotionChanged`. Gate every translate.

### P1 (layout and states)

11. Toolbar:
    - Tasks/Reviews segmented control, with the To review count on Reviews.
    - Repo link (wide only), Refresh with an in-flight spinner, and a Settings icon button that toggles the Settings view.
    - Remove the `repo · as user` text.
12. Compact (`layout.compact`): a column-pill switcher with the selected pill scrolled into view, a full-width `FlatList` for the selected column, `RefreshControl`, and per-column empty text.
13. Loading: host `Loading` for config. Skeleton columns for both boards.
14. Error banner with `AlertCircle` and Retry. A dedicated "gh is not signed in" banner with a copyable `gh auth login` (`copyText`). This needs the server to report the not-signed-in case distinctly: an `error` code or `user: null` already works for config.
15. Onboarding: a single-field Choose a repository screen with Connect and the identity line, replacing the forced Settings tab.
16. Settings:
    - Host `SettingsSection` / `SettingsCard` / `SettingsRow` / `SettingsInput`, in two sections (GitHub, Board).
    - Field errors via `error`.
    - Footer with the config path, Cancel and Save.
    - Remove the explanatory paragraph; move the GH_TOKEN note to `OVERVIEW.md`.
17. Summary:
    - Order: Latest verdict, Checks, Changes, Description.
    - Host `Markdown` for the verdict and description (description clipped to 240).
    - Mono file list capped at 8 plus a `+N more` link.
    - Skeleton while loading, inline Retry on error.

### P2 (polish, small contract additions)

18. `shared/contracts.ts`: make `prSummary.checks` `{ name, state }[]` so the summary can sort and color per check. Then sort failing → running → passing.
19. Motion from section 3: card insert after a move or rollback, fade-out on approve, summary fade.
20. Tag editor for state labels in Settings.
21. Register the same Settings component with `client.addSettingsScreen({ id: "apm", title: "APM", icon: "SquareKanban", ... })` so APM also appears in Paseo's settings.

### P3 (optional)

22. Sidebar: `SidebarRow` `trailing` showing the To review count (12/500 muted, hidden at 0).
23. Settings validation that each state label exists in the repo. Needs a server RPC listing labels; the mockup shows the error copy.

## 5. Not verified

- **No screenshots of the real Paseo app.** macOS screen capture was not permitted for this session, and driving the web client would have meant pairing with the local daemon's credentials. The sidebar and header in the mockups are approximations.
- **Token values come from the app bundle, not from runtime.** Which dark theme is the default is inferred (the green-accent dark theme pairs with the default light theme). The design rules in 1.1 hold for all six bundled palettes.
- **Host `Modal` behaviour on compact** (bottom sheet versus centred dialog) and the exact host header height were not observed.
- **Whether `Icon name="KanbanSquare"` still resolves.** Lucide renamed it `SquareKanban`; check that the sidebar icon renders and prefer `SquareKanban`.
- **The prototype is static HTML.** Motion timings, real HTML5 drag behaviour in react-native-web, and screen-reader output were not run.

## 6. New request (issue #6)

Status: **design draft**, not implemented.

Figma, in the file linked at the top:

- [New request (#6)](https://www.figma.com/design/7GM6ZAfmXbgZmrkoBbv5O6?node-id=13-1395): a Section on the Screens page, with compact and wide frames for compose, drafting, review, filed, states and settings, in light (top row) and dark (bottom row).
- [Open decision: entry on compact](https://www.figma.com/design/7GM6ZAfmXbgZmrkoBbv5O6?node-id=15-3789), on the Open decision page.
- New components (Components & tokens page, "New request (#6) components"): the icons `plus`, `loader-circle`, `pencil`, `chevron-right`, `inbox`, `circle-help`, `rotate-ccw`, `square-check`, and Floating button, Key chip, Label tag, Text area.

The Figma frames and the prototype show the same screens; the prototype also has a few extra frames (wide drafting, compact and wide edit, compact settings). The Figma frames were drawn before the second review round; where they differ, the prototype and the PNGs below are current: the compact Requests icon button while drafting, Stop as a secondary button on wide, no Type control in the wide review's left pane, similar issues as their own block found by the board, and the kit's state names (`Blocked`) on the board.

A maintainer, usually on a phone, types a rough request in their own words and language. A Paseo agent turns it into an issue in the repository's own format. The maintainer reviews the draft and files it. Nothing reaches GitHub before **Create issue**, and the issue is filed through the maintainer's own `gh` login, like every other write on the board.

Frames (`?view=request&step=…`, `?view=request-entry|request-states|request-settings` in `prototype.html`):

| Step | Compact | Wide |
| --- | --- | --- |
| Entry points (exploration) | `request-entry-options-light.png` | — |
| Compose | `request-compose-compact-light.png` | `request-compose-wide-dark.png` |
| Drafting | `request-drafting-compact-dark.png` | `request-drafting-wide-light.png` |
| Review draft | `request-preview-compact-light.png`, `request-preview-compact-dark.png` | `request-preview-wide-light.png`, `request-preview-wide-dark.png` |
| Edit body (Markdown) | `request-edit-compact-dark.png` | `request-edit-wide-dark.png` (the same field in the right pane) |
| Filed | `request-created-compact-light.png` | `request-created-wide-dark.png` |
| States | — | `request-states-wide-light.png`, `request-states-wide-dark.png` |
| Settings | `request-settings-compact-light.png` | `request-settings-wide-dark.png` |

### 6.1 Entry point

- **Wide:** a secondary button `+ New request` (`Plus` 14, 13/600, height 32) at the right end of the toolbar, after Settings. It is the toolbar's only labelled button, so it reads as the primary action without an accent fill.
- **Compact, recommended (B):** a floating button, bottom right, 16 from the edge and 24 plus the safe area from the bottom. 48 high, radius 24, `accent` fill with `accentForeground` text, `Plus` 16 + "Request" 14/600, a 1px `accent` outline and no shadow (1.1). Board lists get bottom padding of 24 + 48 + 16 plus the bottom safe-area inset (88 without an inset), so the last card's Move control stays clear of the button on a phone with a home indicator too. It shows on Tasks and Reviews and is hidden in Settings and onboarding.
- **Alternatives drawn in `request-entry-options-light.png`:**
  - **A.** `Plus` icon button in the compact toolbar. Costs no space, but sits at the top edge, out of thumb reach, and reads like "add a column".
  - **C.** A composer bar pinned to the bottom, like Paseo's chat input. Familiar, but it takes 68px of every board screen and invites one-liners.
- Accessible label "New request" on every variant.

### 6.2 Compose

A host `Modal` (`Sheet`), presented as a bottom sheet on compact and a 560-wide dialog on wide. Title `New request`; on compact the repository is the sheet's subtitle.

1. **Repository** picker row (`PickRow` list in a nested Modal), only when the board has more than one repository. Default: the last one used.
2. **Type**: a full-width segmented control `Auto | Bug | Feature | Task`, the same component as the toolbar's. The options are the repository's issue formats (6.8); `Auto` lets the agent choose.
3. **What do you need?**: host `TextInput`, multiline, min height 160, 16px on compact (no iOS zoom), autofocused. Placeholder "Describe it in your own words. Rough is fine." It is uncontrolled, like the Block dialog's fields (`Multiline`).
4. Helper, 12 muted: "An agent turns this into a Bug, Feature or Task issue in the format acme/widgets uses. Nothing is filed until you press Create issue."
5. **Draft issue**: `accent`, full width and 44 high on compact. On wide: Cancel (secondary) and Draft issue in the footer, with "Drafting uses claude on this host" on the left.

Draft issue is disabled until the text has a non-space character. The typed text is kept per repository until the request is filed or discarded, so closing the sheet by accident loses nothing.

### 6.3 Drafting

The same sheet switches in place (no second modal):

- **Your request**: the text, 13 muted, with the 2px left rule the verdict quote uses.
- **Progress box** (`surface1`, 1px `border`, radius 8): `LoaderCircle` + "Drafting an issue" 14/500 with the elapsed time on the right (12 muted, tabular). Below it, only what the board knows: `CircleCheck` "Started claude on this host", then `CircleDashed` "Writing the draft" in muted. The agent uses no tools (6.9), so there is no activity to stream.
- Helper: "Usually under a minute. You can close this: the draft keeps going and waits under Requests in the toolbar."
- **Stop** (secondary, archives the agent) and **Hide** (secondary, closes the sheet).

With reduced motion on, the spinner is replaced by a static `LoaderCircle` and the elapsed time keeps counting.

**Background drafts.** While any request is drafting or waiting for review, the toolbar shows a `Requests` chip left of New request: `surface2`, radius 6, 12/500 muted. It reads `Drafting 1` with a spinner, or `● 2 drafts ready` with a 6px `foreground` dot (the dot and the words, never color alone). On compact it collapses to a 40px icon button (`Inbox`) with the count. It opens a host Modal list of requests: first line of the request (14/500, one line), then `Ready · Bug · acme/widgets`, `Drafting · 0:42` or `Agent stopped · Retry` (`statusDanger` with `AlertCircle`). Pressing a row reopens its sheet at the right step.

### 6.4 Review draft

Compact: a tall sheet (max 92% of the height) whose body scrolls and whose footer stays visible. Wide: a 960-wide dialog with two panes, the request on the left (340) and the draft on the right; the type is set only with the draft's Type chip. In a window too narrow for 960 plus margins, the dialog fits the window and the panes stack, the request above the draft.

| Element | Spec |
| --- | --- |
| Header | `Review draft`, subtitle `Bug form · acme/widgets · drafted in 38s` (12 muted). |
| Title | Multiline host `TextInput`, wraps instead of scrolling, 16 on compact. |
| Chips row | `Type Bug ⌄` and `Lands in Backlog ⌄`: 28 high (32 compact), 1px `border`, radius 6, key in muted. Each opens a `PickRow` list. Lands in offers only the states an issue may be opened in (`workflow/spec/states.md` section 1): `Backlog`, `Triage` and `PendingPick`, those of them the repository has as state labels, each with one muted line: Backlog "Agents may pick it up on their own", Triage "Waits for you to decide", PendingPick "Next for an agent". Then the suggested labels as removable tags (the Settings tag style), then a dashed `+ Label` chip that opens a list of the repository's labels in the allowed groups. |
| Body | Rendered with host `Markdown` in a `surface1` box (radius 8, padding 12). `Edit` (quiet, `Pencil`) swaps it for a mono multiline `TextInput` holding the Markdown; `Done` swaps back. The fold "Original request" at the end previews what 6.7 appends. |
| Agent questions | At most three, under "The agent is unsure about" (12/600 muted, `CircleHelp`), with the 2px left rule. Omitted when there are none. |
| Similar open issues | Up to three, found by the board (not the agent) from the draft's title (6.9 step 5): "Similar open issue: #209 Show agent run link…", each a link. Omitted when there are none. |
| Change something | Optional multiline field "Answer a question or say what to change", then **Redraft** (secondary, `RotateCcw`). Redraft sends the note to the same agent, which keeps its context, and returns to the drafting step. Manual edits to the title or body are overwritten by a redraft, so Redraft asks once more if you edited them. |
| Attach my original words | Checkbox row, on by default (6.7). |
| Footer | **Discard** (secondary; second press within 5s confirms, as Approve does) and **Create issue** (`accent`). Wide adds "Drafted by claude in 41s. Files as you (mira) through gh." on the left. |

### 6.5 Filed

The sheet closes. The new card appears first in its column with the insert motion (section 3) and a 1px `accent` outline that clears after 2s (instantly with reduced motion). On compact the column pills switch to that column. `toast.show("Filed #241 in Backlog", { variant: "success" })` with an **Open** action. The agent is archived.

### 6.6 States

| State | Treatment |
| --- | --- |
| No drafting agent on this host | Banner in the sheet: "No agent provider with a restricted mode is available on this host. Choose one under Settings, Requests." Draft issue is disabled. |
| Agent stopped, timed out (5 min) or asked for a permission | Inline `statusDanger` error under the request with the reason; **Retry** (secondary) and **Edit request** (quiet). The text is kept. Retry archives the stopped agent and starts a new one with the same request (6.9 step 8). On a timeout the board stops the turn and records the failure on the agent, so the Requests list shows `Timed out · Retry` even if the sheet was closed (6.9 step 6). A permission request is never shown to the user here: the drafting agent needs no tools, so asking for one means it went off task; the run is stopped and reported as "The agent tried to use a tool; stopped." |
| Agent returned something unusable | The same error: "The agent's answer was not a valid draft." The raw last message is available behind "Show answer". |
| Filing failed | The draft stays; inline error with GitHub's message, e.g. a missing label or issue type. Create issue stays enabled. The issue, its labels and its native type are created in one request (6.9 step 9), so a failure leaves nothing behind, and a retry after a lost response finds the issue already filed instead of filing it twice. |
| Creating | `Creating…`, disabled at 0.5, Discard hidden. |
| gh not signed in | The existing gh banner (2.5); Create issue disabled. Drafting still works. |

### 6.7 What gets filed

- **Title and body** as reviewed. With "Attach my original words" on, the body ends with:
  ```
  <details><summary>Original request</summary>

  > <the text as typed, every line prefixed with "> ">

  </details>
  ```
  Every line of the typed text is quoted, and `<` is written as `&lt;`, so a typed `### Steps` stays inside the quote and a typed `</details>` cannot close the fold early.
- **A hidden marker** as the body's last line: `<!-- apm:request <request id> -->`. GitHub does not render it. The duplicate guard looks for it (6.9 step 9). It is not a comment marker: `workflow/spec/states.md` section 2 reads markers only on the first line of comments.
- **Labels:** the start state (`Lands in`, default `intake.state`) plus the labels left in the chips row. The start state is one of `Backlog`, `Triage` and `PendingPick`, the states an issue may be opened in (states.md section 1); a state label preset by an issue form (the kit's forms preset `Triage` for strangers) is replaced by it, because a maintainer filing from the board has already looked at it. A maintainer's `Backlog` issue counts as trusted for automatic picking (states.md section 1.1): with backlog promotion on, an agent may start it on a dispatcher run once `PendingPick` has nothing ready. That is what `Backlog` means; a request that still needs thought goes to `Triage`, as the chip's hint says (6.4). Open decision 4 asks which default the board uses.
- **Native type**, sent with the create request, only when the repository's `issueTypes` is not empty and contains the format's type. `issueTypes` defaults to `[]` (`workflow/lib/config.mjs`, `workflow/spec/config.md`); the kit's template and this repository set `[Bug, Feature, Task]` in `.github/apm.example.yml`. With `[]` no type is sent; the format still shapes the body.
- **Author** is the maintainer's gh login. No `[<agent>]` prefix by default, because the maintainer reviewed and filed it; see open decision 2. `workflow/spec/states.md` section 7 asks for the prefix on everything an agent writes, so if decision 2 stays "no prefix", the implementation adds that exception (a request the maintainer reviewed and filed from the board is the maintainer's own writing) to section 7 in the same PR.

### 6.8 Issue format: the issue forms, plus `intake` in the shared config

**The format is the repository's own issue forms.** Each `.github/ISSUE_TEMPLATE/*.yml` or `*.yaml` form with a `type:` (or, without one, its `name:`) is one format; `config.yml` and `config.yaml` (the template chooser's settings) are skipped. Its `textarea`, `input`, `dropdown` and `checkboxes` fields become `### <label>` sections, which is how GitHub renders a submitted form (a dropdown as the chosen option, checkboxes as a `- [ ]` list), with their `description` as guidance and `required` kept; `markdown` elements are passed as guidance only. A repository changes its format by editing its forms, the same files people use on GitHub. Without forms, the kit's forms in `workflow/templates/github/ISSUE_TEMPLATE` apply (Bug, Feature, Task), bundled with the board. Read from the default branch and cached with the rest of the workflow (one minute).

**Where the settings live.** The kit's config is two files (`workflow/spec/config.md`): the committed `.github/apm.example.yml` holds what the repository shares, and each developer's git-ignored `.github/apm.yml` holds only their own choices, layered over it (`apm-flow config` prints the result). Everything this feature reads from the config is a convention of the repository, so it is shared:

| Setting | Lives in | Read by |
| --- | --- | --- |
| `intake.state`, `intake.language`, `intake.guidance` (new) | `.github/apm.example.yml`, shared and committed | the board, from the default branch; `apm-flow` validates it |
| `issueTypes`, `labels` with their groups (existing) | `.github/apm.example.yml` | the board and `apm-flow` |
| Issue forms | `.github/ISSUE_TEMPLATE/`, committed | the board |
| Drafting agent, Model (new) | Paseo's plugin settings on the host (6.10), in no file | the board |

The board reads the shared file as it already does for its other workflow values: `WORKFLOW_FILES` in `server/workflow.ts`, `.github/apm.example.yml`, else the committed `.github/apm.yml` of a repository from before the split. It never sees a developer's git-ignored file, so an `intake` key in a personal `.github/apm.yml` would change only what `apm-flow config` prints on that machine. `workflow/spec/config.md` will say to set `intake` in the shared file, as it says for `postMerge`. The board writes no config file: changing the format or the start state is a PR that edits the forms or `.github/apm.example.yml`, and the Settings Workflow card links to that file (6.10).

The rest is an optional `intake` block. A repository without it, or without a config file, gets the defaults.

```yaml
# In .github/apm.example.yml (shared, committed).
intake:
  # Where new issues from the board start: Backlog, Triage or PendingPick.
  # Default: Backlog, or Triage when the repository has no Backlog label.
  state: Backlog
  # Language of the drafted issue, a BCP 47 tag. Default: empty, the language of the request.
  language: en
  # Extra instructions for the drafting agent.
  guidance: "Name the screen or command affected. Keep titles under 80 characters."
```

The agent may suggest labels from the `priority` and `area` groups of `labels:` (the kit's groups; a repository without them gets no suggestions). The board's resolver (`server/workflow.ts`) and the CLI's validator (`workflow/lib/config.mjs`) check the same rules: `state` is one of `Backlog`, `Triage` and `PendingPick` and a state label of the repository; `language` is empty or a BCP 47 tag (both validators accept empty and omitted); `guidance` is a string. A bad key falls back to its default with an error shown in Settings, as the other keys do. Today `test/workflow-align.test.mjs` covers only `approveCommand` and the `board.*` keys; the implementation extends it to `intake`, `issueTypes` and the label groups (6.14).

Not in this version: a per-type `formats` override (a path or inline Markdown in `intake`) and configurable label groups. The forms already give every repository its own format; add the override when a repository needs a format it cannot express as a form.

### 6.9 Dispatching the drafting agent

The board starts a Paseo agent directly. No daemon-side process or `apm-flow` command is involved. **The agent needs no tools and sees only trusted text:** the maintainer's request and the repository's own forms, labels and guidance, which only people with push or triage access can change. Nothing a stranger can write, such as an open issue's title or body, goes into the prompt; the board looks for similar issues itself (step 5). So the prompt carries nothing that could talk an agent into running a command, and the board still runs the agent in the provider's most restricted mode (step 2).

1. **Prepare (server RPC `requestContext({ repo, type, input })`):** resolves the formats, the allowed labels with their descriptions, the start states, language and guidance. It builds the prompt with a pure, tested `draftPrompt()` in `shared/` and returns the prompt, the JSON schema of the draft, and an empty scratch working directory (`~/.cache/apm/requests/<request id>`).
2. **Start (client):** `usePaseo().agents.create({ idempotencyKey: <request id>, config: { provider, modeId }, cwd, prompt, outputSchema, background: true, title: "Request: <first line>", labels: { "apm.request": "<owner/name>" }, metadata: { "apm.request": { id, repo, type, input, startedAt, turn: 1, turnStartedAt } } })`.
   - `provider` (`provider/model`) comes from the plugin setting **Drafting agent** (6.10).
   - `modeId` is the provider's most restricted mode, from `paseo.providers.listModes(provider)`: the mode whose `colorTier` is `planning` (Claude's `plan`, "without executing tools or edits"; OpenCode's `plan`), else one whose `colorTier` is `safe` (asks before every tool, such as Claude's `default`), so any tool call stops as `permission`. A provider with neither is not offered for drafting (6.10; Codex today has only `auto`, `auto-review` and `full-access`). Open decision 5 asks whether to keep that rule.
   - The request id is made by the client when Draft issue is pressed; as `idempotencyKey` it keeps a double tap from starting two agents.
   - As a background agent it stays out of the user's agent tabs and notifications, and can still be opened by id.
3. **Prompt contents:** the request text; the repository; the chosen type or "choose one of"; each format's sections and guidance; the allowed labels; the language; `guidance`. It tells the agent to answer only from what it is given, without tools; to keep the maintainer's intent rather than invent scope; and to ask instead of guessing.
4. **Output schema:** `{ type, title, body, labels: string[], questions: string[] (max 3) }`. The board validates it with zod. Labels outside the allowed set are dropped.
5. **Wait while the sheet is open:** `handle.waitForFinish(<what is left of 5 min since turnStartedAt>)`.
   - `idle`: parse `lastMessage` and store the draft with its turn, `setMetadata({ "apm.request": { …, draft: { …, turn } } })`. Then the server RPC `similarIssues({ repo, title })` searches the open issues by the words of the draft's title (`repo:<owner/name> is:issue is:open in:title …`, top three). Their titles are shown to the maintainer as links (6.4) and never sent to an agent.
   - `timeout`: stop the turn with `handle.reload()` (which interrupts a running turn) and store `failed: "timeout"` in the metadata.
   - `permission`: archive the agent (it stops) and show the error.
   - `error`: store `failed` with the message.
6. **Reconcile when the sheet was closed or the app reloaded:** the Requests list is `paseo.agents.list({ filter: { labels: { "apm.request": repo }, includeBackground: true } })` (background agents are hidden from default lists). For each agent:
   - `failed` in its metadata: the row shows `Agent stopped · Retry` or `Timed out · Retry`.
   - still running more than 5 minutes after `turnStartedAt`: handled as a timeout (step 5), so a closed sheet never shows `Drafting · 47:12`.
   - idle with no stored draft for its current `turn`: the board reads its last message (`handle.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })`), parses and stores it. So a draft finishes even if the phone slept the whole time.
7. **Redraft:** first `setMetadata` with `turn` + 1, a new `turnStartedAt` and `draft: null`, then `handle.run(note)` on the same agent, then the same parsing. Because the old draft is cleared and every draft carries its turn, a reconcile after the phone slept never offers the draft the maintainer asked to change.
8. **Retry:** archive the failed agent and start a new one with the same request (step 2), so nothing from the stopped run can arrive later.
9. **File (server RPC `fileIssue({ repo, requestId, startedAt, title, body, type, labels })`):** the body ends with the hidden marker `<!-- apm:request <requestId> -->` (6.7).
   - First, list the maintainer's own issues updated since the request started, `gh api "repos/<owner/name>/issues?creator=<login>&since=<startedAt>&state=all&per_page=100"`. This is the REST list, not the search index, so it does not lag, and the marker matches exactly. If an issue carries the marker, it was already filed (a lost response, a retry): return it, adding any reviewed label or the type it lacks.
   - Otherwise create the title, body, labels and type in one request: `gh api -X POST repos/<owner/name>/issues -f title=… -F body=@- -f type=… -f "labels[]=…"`. Nothing is half-filed.
   - The client then stores `filed: <number>` on the agent before archiving it.
   - Uses the board's gh identity rules (`GH_TOKEN` ignored, the chosen account).
10. **Clean up:** archive the agent after filing or discarding. Agents left unarchived (for example after a crash) show in the Requests list and can be discarded there.

Why not alternatives:

- Running `claude -p` from the plugin server (the kit's dispatch adapters) would work without Paseo's agent API, but it hides the run from Paseo, cannot be opened or stopped from the app, and duplicates the provider configuration Paseo already has.
- Giving the agent the open issue titles so it names duplicates itself (an earlier draft of this design): anyone can write an issue title, so that puts a stranger's text into the prompt of an agent on the maintainer's host. The board's own search after drafting finds the same candidates.
- Letting the agent read the repository itself (gh, files) could add code pointers to the issue, but needs a provider mode that allows read-only commands and nothing else, which is not verified for any provider (6.13), and would expose the agent to text strangers wrote. The request comes from the maintainer, who knows the code; the issue's job is to state the need well.
- Letting the agent file the issue would skip the review step and write as whatever identity the agent has.

### 6.10 Settings

- New plugin section **Requests** (host scope, stored by Paseo with the other plugin settings, in neither config file): **Drafting agent**, a `PickRow` list of the host's providers. Providers without a `planning` or `safe` mode are listed disabled with "No restricted mode". Default: the first available. And **Model** (provider default unless chosen). Hint: "Runs on this host in Plan Mode, with no tools. It sees only your request and the repository's forms and labels; the board files the issue." The mode name is the chosen provider's mode label.
- In each repository's read-only **Workflow** card, which already names the file the board reads (`.github/apm.example.yml`, or a pre-split repository's `.github/apm.yml`) with an Open button: **Issue formats** (`Bug, Feature, Task`, with the source as the hint: "From the issue forms in .github/ISSUE_TEMPLATE" or "The kit's default forms"), **New requests land in**, **Issue language** ("Same as the request" when unset). The board does not edit them; they change through a PR to those files.

### 6.11 Open decisions

1. **Compact entry point:** B (floating button, recommended), A (toolbar icon) or C (composer bar).
2. **Prefix on filed issues:** none (recommended; the maintainer reviewed and files it as themselves, and states.md section 7 gets that exception) or `[<agent>]` on the title, as agent-written issues carry.
3. **Default issue language when `intake.language` is unset:** the request's own language (recommended as the kit default) or English. `report.language` is not an option any more: it is a personal setting in each developer's git-ignored file, which the board cannot read. This repository would set `intake.language: en` in `.github/apm.example.yml` to keep issues in English (CONTRIBUTING.md).
4. **Default start state (`intake.state` unset):** `Backlog` (recommended; the maintainer reviewed the draft, and states.md lets maintainers file into Backlog) or `Triage` (nothing filed from a phone is picked by an agent until the maintainer moves it).
5. **Providers without a restricted mode** (Codex today): not offered for drafting (recommended), or offered with a warning, since the prompt holds only trusted text.

### 6.12 Not decided here, follow-ups

- Attaching screenshots from the phone to the request (Paseo supports `images` on agent creation; GitHub needs an upload step).
- A CLI counterpart (`apm-flow request "…"`) using the same prompt and formats.
- A per-type `intake.formats` override and configurable label groups (6.8).
- Letting the agent read the code to add pointers to the issue, once a provider's read-only mode is verified.
- Filing straight to `PendingPick` with one tap ("Ready for agents") instead of choosing it under Lands in.

### 6.13 Not verified

- `outputSchema` support per provider, and whether `lastMessage` is the JSON when it is set. If a provider ignores it, the prompt asks for a fenced JSON block and the board parses that.
- How each provider behaves when told to use no tools, and whether a stray tool call reaches the board as `permission` (the design stops the run then).
- Whether `providers.listModes` reports `colorTier` for every provider. The protocol's provider manifest has it; if the list drops it, the board falls back to a small table (Claude and OpenCode `plan`).
- Whether `handle.reload()` interrupts a running turn as its typings say, on every provider.
- The `type` field on GitHub's create-issue request: documented by GitHub, not run here.
- Host `Modal` width on wide: the two-pane review needs about 960px. If the host caps the dialog, the panes stack (request above the draft), as the prototype does below 1008px.
- Whether background agents may be created from a plugin screen on a phone that is connected to a remote daemon (the screen runs on the phone, the agent on the daemon host).

### 6.14 Implementation checklist (after the design is accepted)

1. `shared/contracts.ts`: `intake`, `issueTypes` and the labels with their groups in `workflowSchema` (today `server/workflow.ts` keeps only the state labels); RPCs `requestContext`, `similarIssues` and `fileIssue`; the draft schema; `draftPrompt()` and the original-words quoting, with tests (including that no open-issue text reaches the prompt).
2. `server/intake.ts`: format resolution (issue forms, then kit forms; `.yml` and `.yaml`, `dropdown` and `checkboxes`, `config.yml` skipped) with tests over fixtures; `fileIssue` with the marker lookup, the one-request create and the repair of a missing label or type.
3. `workflow/lib/config.mjs`, `workflow/spec/config.md` (the `intake` rows, marked as shared) and `workflow/templates/apm.example.yml` (a commented `intake` block): the keys and their validation. Extend `test/workflow-align.test.mjs` to `intake`, `issueTypes` and the label groups.
4. `client/`: extract the toolbar's `segment` closure into a `Segmented` component (the Type picker reuses it); entry point, `RequestSheet` (compose, drafting, review), Requests chip and list with the reconcile step (turns, timeouts), Settings rows with the mode filter. Reuse `Sheet`, `Multiline`, `PickRow`, `Btn`, `InlineError`, `Banner`.
5. README and OVERVIEW: the feature, the setting, and the data it touches (the server reads the forms, labels and config; the agent sees only the prompt; the board searches open issues for similar ones; filing writes one issue).
6. If open decision 2 stays "no prefix": the exception in `workflow/spec/states.md` section 7.
