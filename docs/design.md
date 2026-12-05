# APM interface design

**Figma:** https://www.figma.com/design/7GM6ZAfmXbgZmrkoBbv5O6

The file has three pages, because the Starter plan allows no more:

- **Components & tokens:** Lucide icons and all components.
- **Screens:** one Section per surface (Tasks, Reviews, Settings, First run, States), holding the 13 frames below as editable layers, plus the New request (#6) Sections described in section 6.
- **Open decision:** Settings as a gear versus Settings as a third tab.

Colors are bound to the variable collections `Paseo theme / Light` and `Paseo theme / Dark`. Starter allows one mode per collection, so dark frames bind to the Dark collection instead of switching modes. On a Professional plan the two collections can be merged into one collection with Light/Dark modes.

APM (Agent Program Manager) is a Paseo screen for one GitHub repository worked on by a person and several agents. It has three views: **Tasks** (issues by state label), **Reviews** (pull requests by what they wait on), and **Settings**. Section 7 proposes a fourth, **Stats** (agent statistics; a design draft).

This document is the visual and interaction spec. A static prototype that renders every frame described here is at `docs/design/prototype.html`, using real Paseo token values. Open it with query params: `?theme=light|dark&view=tasks|reviews|settings|onboard|states&compact=1&drag=1&sheet=1`; the New request views and their params are listed in section 6, the agent statistics views in section 7. The screenshots in `docs/design/` were taken from it.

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
  - The number on Reviews is the count of **To review** PRs I can act on (all design reviews; code reviews except my own PRs in a repository with no approve comment). It is the one number worth carrying across views because it means "someone is waiting on me". It is 13/500 muted and hidden at 0.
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
- Columns follow the board order (issue #29; `shared/contracts.ts` `boardColumns`): `PendingPick`, `Working`, `Blocked`, `PendingReview`, `Backlog`, `Triage`, then any other state labels in config order (first appearance across repositories). `PendingDesign` has no column of its own: those issues show in `Working` (when their repository has it, judged per repository), chipped **Design**. A leading **No state** column appears only when such issues exist. It is not a drop target, because removing the state label is not a move.
- Cards stack with 8px gaps.

#### 2.2.2 Issue card

Top to bottom:

| Element | Spec |
| --- | --- |
| Container | `surface1`, 1px `border`, radius 8, padding 12, gap 8. No shadow. |
| Title | 14/500 `foreground`, line height 20, max 3 lines. Pressable as a link: opens the issue (`accessibilityRole="link"`, label "Open issue #N"). |
| Meta row (min height 24) | In the `Working` column only, a stage chip first: **Design** (labeled `PendingDesign`) or **Coding** (labeled `Working`), outlined like the Reviews stage chip (1px `border`, radius 4, padding 0×6, 12/600 `foreground`), 8px before the text. Then `#188` · `6d` in 12/500 `foregroundMuted`, tabular. Age is `updatedAt` relative (`12m`, `5h`, `6d`, `2w`). Then a flexible spacer. |
| Move control | Right end of the meta row: `Move` 12/500 `foregroundMuted` plus `ChevronDown` 14. Visual 24 high with 6px padding and radius 6, pressed/hovered `surface2`. hitSlop to 44 on compact. Label "Move #188". |

There is no state pill on issue cards because the column already says the state; the Working chip tells its two states apart.

#### 2.2.3 Move control

1. Press Move. A host `Modal` opens titled `Move #214`. On compact it presents as a bottom sheet (assumed; see section 5).
2. The body lists every column in board order as full-width rows, min height 44 (48 on compact), 14/500 `foreground`.
3. The row of the card's state is `foregroundMuted`, has a trailing `Check` icon, `accessibilityState={{ selected: true, disabled: true }}`, and does nothing on press. A row the state machine does not allow from the card's state (`canMoveTo`, [states.md](../workflow/spec/states.md) section 1) is `foregroundMuted` and disabled the same way, without the check. A `PendingDesign` card has no checked row: it can move to `Working`, the column it shows in (the design accepted, or feedback), though a drop on that column is no move.
4. Choosing a row closes the modal at once and runs the same optimistic move as a drop.
5. Escape, the scrim, and the host close button dismiss it. Focus returns to the Move control.

There is no "Cancel" row; the host close is enough.

#### 2.2.4 Drag and drop (web only)

| Phase | Visual |
| --- | --- |
| Pick up (`dragstart`) | The source card drops to opacity 0.4 and stays in place (keeps the gap). The browser draws the drag image; we add none. Cursor: `grab` at rest, `grabbing` while dragging. |
| Over a valid target (`dragover` on another state column the state machine allows from the card's state) | That column gets a `surface2` fill, a 1px `accent` outline, and radius 12 with 4px bleed. A 64px dashed 1px `accent` slot appears at the top of its list (where the card will land). The source column is never highlighted. |
| Over an invalid area, the source column, or a column the state machine does not allow | No highlight; `dropEffect` stays `none`. |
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

The columns are fixed: **To review / Working / Pending merge** (issue #27; `server/logic.ts` `prColumn`):

- **To review**: what waits on me. A code review is an open PR labeled `PendingReview`, or an open PR with no state label (a repository outside the workflow). A design review is a draft labeled `PendingDesign` or `PendingReview`. A PR I requested changes on is not kept apart: once it waits on review again, it is here. With a state label, the label says so; without one, new commits since my review do. A repository whose state labels have no `PendingReview` is placed as if its PRs had no state label. A PR still labeled `Working` (a revise that did not move its label) whose latest verifier verdict passed after its head commit is here too, unless my change request is on the head. The verdict is a comment starting with `<!-- apm:report -->` whose `apm-report` block has role `verifier`, by me or a `maintainers` entry; anyone else's is ignored. This is close to, not the same as, the kit's `trustedReport`: the board always trusts the signed-in user, reads `maintainers` only from the shared file on GitHub (a personal `.github/apm.yml` is invisible to it), and does not trust an App's bot (gh shows no bot flag, so a user account named like the App could forge it). With `identity: app` the overseer's and dispatcher's relabel to `PendingReview` brings the PR to To review instead.
- **Working**: every other open PR, i.e. an agent or the author is still on it.
- **Pending merge**: approved at the head commit (my Approve review, or my approve comment on my own PR) and not merged. Drafts never are. Closed PRs are not shown.

They are 304 wide; the extra width over Tasks is because the summary expands inline. Headers, gaps and the compact pill switcher work as in Tasks. PR cards are not draggable.

#### 2.3.1 PR card

| Element | Spec |
| --- | --- |
| Container | Same as the issue card. |
| Title | 14/500, max 3 lines, link to the PR. |
| Meta line 1 | `#231 · dev-bot · 2h`, 12/500 muted, tabular. |
| Meta line 2 | Stage chip, then "Your PR" and "You requested changes" (To review only) as 12/500 muted text, then the state-label pill, then checks. The stage chip says what the PR waits on or what is being done: **Code review** / **Design review** in To review, **Coding** / **Designing** (draft) in Working for a PR with a state label other than `Blocked` (whose pill says it), **Draft** for an unlabeled draft and no chip for an unlabeled open PR, none in Pending merge. It is outlined (1px `border`, no fill), radius 4, padding 0×6, 12/600 `foreground`, so it reads before the muted pill. The state-label pill shows in Working, and in To review when the label is not `PendingReview` or `PendingDesign` (a revised PR still labeled `Working`); elsewhere the column already says it; it is `surface2`, radius 4, padding 0×6, 12/500 muted. Checks are an icon at 14 plus a word at 12/500 in the status color: `CircleCheck` + "Checks passed" (`statusSuccess`), `CircleX` + "Checks failed" (`statusDanger`), `CircleDashed` + "Checks running" (`statusWarning`). With no checks the element is omitted, and the line too if both parts are absent. |
| Actions row | Right-aligned, gap 8. **Summary** is a quiet button: 13/500 muted, `ChevronDown`/`ChevronUp` 14, `aria-expanded`. **Approve** is secondary: `surface2` fill, 13/600 `foreground`, `Check` 14, height 32 (44 touch), radius 6. In To review the action is **Approve** on a code review and **Accept** on a design review, with the same style. Working and Pending merge cards show only Summary. |
| Summary | Inline below the actions (2.3.3). |

#### 2.3.2 Approve in two steps

1. **Approve** turns the same button into the confirm state: `accent` fill, `accentForeground` text, label `Approve 3f9c1e2`. The 7-character head SHA is in monospace and comes from `pr.headSha`, or `summary.headSha` when loaded. It is the commit the approval will be pinned to. Summary is replaced by a quiet **Cancel**.
   - Accessible label: "Approve PR #231 at commit 3f9c1e2".
   - Focus stays on the button, so keyboard users press Enter twice.
2. Within 5s, press again to submit. Cancel, or 5s without a second press, returns to step 0 with no message.
3. **Submitting**: label `Approving…`, disabled at opacity 0.5. Cancel is hidden.
4. **Success**: `toast.show("Approved #231", { variant: "success" })`. The card fades out and the refetch places it in Pending merge.
5. **Head changed** (server refuses a stale SHA): the button returns to Approve. An inline error appears under meta line 2 in `statusDanger` 12 with `AlertCircle`: "New commits since you looked. Not approved." The summary query is invalidated so the next look shows the new head.
6. **Other failure**: the same inline error with the server message, plus Retry in the same row.

**Accept** on a design review works the same way: confirm label `Accept 3f9c1e2`, submitting `Accepting…`, success toast "Accepted #231, now ready for review", then the refetch moves it to Working (Coding). It marks the draft Ready for review (`gh pr ready`), refused if the PR is not open, not labeled `PendingDesign` or `PendingReview`, its newest agent phase marker is not `apm:design-review` (only then does the conversion start the implementation), or its head moved ("New commits since you looked. Not accepted."). `gh pr ready` takes no commit, so the server reads the head again afterwards and puts the PR back to draft if a push slipped in. A PR that is already Ready for review is refused ("#231 is already ready for review."), so Accept never relabels a code review; the one exception is an accepted design whose label move failed (still labeled, newest marker still `apm:design-review`), where only the label moves. Then it moves the PR's state label to `Working`, since the accepted design is implemented next, trying twice: after the refetch the accepted PR is in Working and has no Accept to retry with. If both tries fail, the error says to move the label to `Working` on GitHub. Retry, where the card still shows it, repeats the action and commit that were confirmed (here Accept, a label-only move), never Approve. Accessible label: "Accept design PR #231 at commit 3f9c1e2". It is offered on my own drafts too.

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

Status: **accepted** (second version) and implemented in PR #14. Decisions 4 and 5 had no answer when the build started, so it takes the recommended options: `Triage` by default, and providers without a restricted mode are not offered.

**One step for the maintainer:** tap Request, say what you need in your own words, Send. That is all. An agent on the Paseo host turns the words into an issue in the repository's own format, the board files it, and Paseo tells you when it is there. To change the issue afterwards you talk to that same agent in Paseo's own agent chat ("make it P1", "it also happens in landscape"), and the board updates the issue. The first version had a type picker, a review screen with title, body, label and state controls, an edit mode and a redraft field before anything was filed. The maintainer asked for fewer manual steps (PR #14), so this version takes all of them out. Every part it uses already exists in Paseo 0.18.2 (6.2).

Figma, in the file linked at the top:

- [New request (#6) v2](https://www.figma.com/design/7GM6ZAfmXbgZmrkoBbv5O6?node-id=13-1395): a Section on the Screens page with 16 editable frames built from the file's components and variables, light (top row) and dark (bottom row): compact Compose, Filing, Filed, Notified (dark) and Change (Paseo's agent chat, approximated); wide Compose, Filing (light), Filed (dark), States, and Settings (dark). New component: `Icon/arrow-up` (Send). The first version's frames moved to the Section "New request (#6) v1 — superseded" below it. The flow board (four phones side by side) is in the prototype only.

Frames (`?view=request&step=compose|filing|filed|notified|change`, `&empty=1` for the just-opened composer, `?view=request-flow|request-states|request-settings` in `prototype.html`):

| Step | Compact | Wide |
| --- | --- | --- |
| The whole flow | `request-flow-light.png` | — |
| 1–2. Tap Request, type, Send | `request-compose-empty-compact-light.png` (just opened), `request-compose-compact-light.png` | `request-compose-wide-dark.png` |
| 3. Filing (the sheet is already closed) | `request-filing-compact-dark.png` | `request-filing-wide-light.png` |
| 4. Filed: toast | `request-filed-compact-light.png` | `request-filed-wide-dark.png` |
| 4. Filed: push notification, app in the background | `request-notified-compact-dark.png` | — |
| Change it: the agent's chat in Paseo | `request-change-compact-light.png`, `request-change-compact-dark.png` | — |
| States | — | `request-states-wide-light.png`, `request-states-wide-dark.png` |
| Settings | `request-settings-compact-light.png` | `request-settings-wide-dark.png` |

### 6.1 The flow

1. **Tap Request.** Compact: the floating button (decision B, accepted). Wide: `+ New request` in the toolbar. Two more ways in, given by Paseo for free: **New request** in Paseo's command center (`addCommandCenterItem`, global), and `/request <words>` typed in the composer of any agent whose workspace is a checkout of a board repository (`addSlashCommand`, workspace context). The slash command sends at once, without the sheet.
2. **Say it, Send.** One field and a Send button (6.3). No type, labels, state or title to choose. The text can be in any language and as rough as a chat message.
3. **Keep working.** The sheet closes the moment Send is pressed. A toast says `Filing your request…`, and the toolbar shows the Requests indicator. The maintainer can leave the app.
4. **Filed.** About a minute later, a toast `Filed #241 in Triage` with **Open**, **Change** and **Undo**, the new card outlined first in its column, or, with the app in the background, a Paseo push notification that opens the board on the issue when tapped.
5. **Change, if needed.** **Change** opens the request's agent in Paseo's own chat. Whatever the maintainer types there (a correction, an answer, "this is a duplicate of #209, close it") goes to the agent, whose new draft the board applies to the issue (6.6).

### 6.2 What Paseo already gives us (researched in `@getpaseo/plugin` and `@getpaseo/client` 0.18.2)

| Need | Paseo capability | Used for |
| --- | --- | --- |
| Start an agent with a prompt from the plugin, on the host | Server RPC handlers get `context.paseo` (`PluginHandlerContext`); `paseo.agents.create({ config: { provider, modeId }, cwd, prompt, outputSchema, background, title, labels, metadata, idempotencyKey })` | The drafting agent, started by the board's server, so it keeps going when the phone sleeps or the app closes |
| Wait for it and read its answer | `handle.waitForFinish(timeoutMs)` returning `status` and `lastMessage`; `handle.timeline.refetch(...)` | The draft JSON |
| A structured answer | `outputSchema` on `create` | `{ type, title, body, labels, action }` (6.5) |
| Tell the maintainer when it is done | `server.notifications.send({ title, body, key, open: { type: "screen", screenId: "apm", params } })`, and `client.onNotificationOpen` | `Filed #241 in Triage`, tap opens the board on the issue |
| Let the maintainer talk to the agent | `navigation.openAgent({ agentId })`; background agents stay out of the tabs until opened | **Change**: the follow-up happens in Paseo's chat, with its voice input, images and history |
| Show the issue inside that chat | `addTimelineTransformer` / `addTimelineRenderer` (a plugin item kind in the agent's timeline) | The agent's JSON answer renders as an issue card, `Filed #241` / `Updated #241` with what changed |
| More ways in | `addCommandCenterItem`, `addSlashCommand` | Command center **New request**, `/request <words>` |
| Follow the agent's later turns, from Paseo's chat | `server.addHook("agent.turn.after", …)` with `agent.metadata` and `turnId`; the turn read with `timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })` | Applying a change to the issue (6.6), and spotting tool calls (6.4 step 4) |
| Put the issue card into that chat | `handle.timeline.append(item)` from the server, drawn by `client.addTimelineRenderer` | `Filed #241` / `Updated #241` with what changed (6.6) |
| The provider's restricted mode | `paseo.providers.listModes(provider)` with `colorTier` | Plan Mode for Claude (6.4) |
| Live state on the board | Plugin subscriptions (`server.handle(subscription)`, `client.subscribe`) | The Requests indicator and list |

Not used, and why: Paseo's own composer cannot be opened as a "new agent draft" from a plugin with a preset (`useComposers` reaches only running agents), so the first step is the board's own sheet; and Paseo's own notification for a finished agent would not say what was filed or open the issue, so the board sends its own and keeps the agent in the background.

### 6.3 Compose

A host `Modal`: a bottom sheet on compact, a 560-wide dialog on wide.

- **Header:** `New request`, with the repository as the subtitle. With more than one repository on the board the subtitle has a `ChevronDown` and opens a `PickRow` list; default is the repository the board shows, else the last one used.
- **Composer box** (radius 12, 1px `border`, `foregroundMuted` border when focused), styled like Paseo's chat input so it reads as "send a message", not "fill in a form":
  - Host `TextInput`, multiline, autofocused, min height 120 (compact) / 132 (wide), 16px on compact (no iOS zoom), grows with the text. Placeholder "Say what you need, in your own words."
  - Bottom row: helper 12 muted "Filed as an issue in a minute. Change it later in the agent's chat." and **Send** (`accent`, `ArrowUp` 14, 44 high and pill-shaped on compact, 36 on wide), disabled until the text has a non-space character. Cmd/Ctrl+Enter sends on wide.
- Nothing else: the phone keyboard's own dictation works in the field, and screenshots are a follow-up (6.13).
- The typed text is kept per repository until it is sent, so closing the sheet by accident loses nothing.

### 6.4 Filing (no screen)

The server RPC `submitRequest({ repo, text, requestId })` returns as soon as the agent is started; the sheet closes. Everything below runs in the board's server, not on the phone.

1. **Context:** the repository's issue formats (6.8), its labels in the allowed groups with their descriptions, the start states, `intake.language`, `intake.guidance`. A pure, tested `draftPrompt()` in `shared/` builds the prompt.
2. **Where it runs:** an empty scratch directory per request, `~/.cache/apm/requests/<request id>`, never the repository's checkout. A planning mode still allows read-only tools (6.11); an empty directory leaves nothing to read.
3. **Start:** `context.paseo.agents.create({ idempotencyKey: `${requestId}:${attempt}`, config: { provider, modeId }, cwd, prompt, outputSchema, background: true, title: "Request: <first line>", labels: { "apm.request": "<owner/name>" }, metadata: { "apm.request": { id, repo, text, startedAt, attempt } } })`.
   - `provider` is one `"<provider>/<model>"` string (the SDK has no separate model field), from the plugin settings **Drafting agent** and **Model** (6.9).
   - `modeId`: the provider's most restricted mode from `listModes`: `colorTier: planning` (Claude's and OpenCode's `plan`), else `safe` (asks before every tool). Providers with neither are not offered (decision 5).
   - The request id is made by the client when Send is pressed, so a double tap or a retried RPC starts one agent. `attempt` starts at 1 and goes up on Retry, so a retry gets a new agent while the request id, and with it the issue marker, stays the same.
   - With a `safe` mode, a tool request stops the run as `permission`: the server denies it (`respondToPermission`), then archives the agent.
4. **Wait:** `handle.waitForFinish(5 min)`. `idle`: read the finished turn (`timeline.refetch`, whole turns). If it holds any tool call other than the planning mode's own exit request (Claude's `ExitPlanMode`, which the prompt asks it not to use and which, if it comes as a `permission` stop, the server denies before reading the turn's text), the run failed ("The agent used a tool; nothing was filed"), because the agent is meant to answer from the prompt alone; otherwise parse the answer with zod. `timeout`, `error`, an unusable answer, or a `permission` stop: interrupt the turn if it still runs (`handle.reload()`; the handle has no cancel method), record `failed` with the reason on its metadata, archive the agent, and notify (6.7). A failed agent is never filed later, not even by the reconcile (step 8).
5. **File:** in one GitHub request, `gh api -X POST repos/<owner/name>/issues` with the title, the body (6.10), the labels (start state plus the suggested labels that exist), and the native type when `issueTypes` is not empty: the agent's type if the list has it, else the matching issue form's `type:`, else the list's first entry, because a non-empty `issueTypes` means every issue has a type (`workflow/spec/config.md`). Before creating, the server looks for the hidden request marker among the maintainer's issues since `startedAt` (REST list `issues?creator=<login>&since=<startedAt>&state=all`, not the search index, closed issues included), so a retry after a lost response never files twice. Any `apm:request` marker in the agent's title or body is removed first, and the lookup matches the marker only as the body's last line, so a pasted or echoed marker cannot pass for another request. Before the create, the server stores the parsed `draft` on the agent's metadata (so a failed create can be retried without a new agent); after it, `filed: <number>` and `appliedTurnId: <the first turn's id>` in one `setMetadata`.
6. **Similar issues:** after filing, the server searches open issues by the title's words (`in:title`, top three, the new issue excluded). The result is shown only to the maintainer, in the Requests list ("similar: #209"); it is never put in a prompt or in the issue.
7. **Tell:** if the board is open, the subscription delivers the result and the board shows the toast and the outlined card (section 3's insert motion; the outline clears after 2s, at once with reduced motion). Otherwise `notifications.send({ title: "Filed #241 in Triage", body: "<title> · <owner/name>", key: `${requestId}:${turnId}`, open: { type: "screen", screenId: "apm", params: { repo, issue: "241" } } })`. A `rate_limited` or `deduplicated` result is dropped; the Requests list still shows the outcome.
8. **One worker per request, and reload safety:** the normal path, the `agent.turn.after` hook (6.6) and the reconcile share one in-flight map keyed by request id in the server process; the reconcile skips a request that holds an entry, so nothing is filed or applied twice; the marker guards only against restarts and lost responses. Nothing else is kept in memory. On start, and when the Requests list opens, the server lists `paseo.agents.list({ filter: { labels: { "apm.request": "<owner/name>" }, includeBackground: true } })`, one call per board repository (label values match exactly), and settles each agent from its metadata, skipping any with `failed`: without `filed` and still running more than 5 minutes after `startedAt`, a timeout (step 4); idle without `filed`, read its last turn and run steps 4 and 5 (the tool-call check, then filing, idempotent through the marker). Agents with `filed` and an idle last turn whose id is not `appliedTurnId` (a change turn that ended while the server was down) are applied as the hook would (6.6); the 5-minute rule does not apply to change turns. The list is read page by page (`pageInfo`) so older requests are not missed.

**Requests indicator.** While a request is filing or has failed, the toolbar shows a chip left of New request: `Filing 1` with a spinner, or `1 failed` with `AlertCircle` in `statusDanger` (icon and words, never color alone). It is a button whose accessible name contains its visible text ("Requests: Filing 1"). On compact it is a 40px `Inbox` icon button with the count, named "Requests, 1 filing". It opens a host Modal list: the first line of the request, then `Filing · 0:42`, `Filed #241 · Triage · similar: #209` with **Change** and **Close** (the same as Undo, for as long as the row stays), or the failure with **Retry**. Filed rows stay for a day.

### 6.5 The agent's answer

The output schema, built per repository so `type` and `labels` are enums of what the repository has:

```
{ type: <one of the repository's format names>, title: string, body: string,
  labels: <allowed label names>[], action: "file" | "update" | "close" }
```

- The agent never asks before filing. What it is unsure about goes into the body as an `### Open questions` section (and the issue lands in the start state, `Triage` by default, where a maintainer looks), not into a dialog.
- There is no state in the answer. Every request lands in `intake.state` (`Triage` by default), and only a maintainer moves it on, on the board or on GitHub; whatever the request says, the agent cannot make an issue eligible for automatic picking (`workflow/spec/states.md` section 1.1).
- Labels outside the allowed groups and types outside the repository's formats are dropped by the board.
- `action` is `file` on the first turn. On later turns (6.6) it is `update`, or `close` when the maintainer says to drop it or calls it a duplicate.

### 6.6 Changing it: the agent's chat in Paseo

**Change** (in the toast or the Requests list; Paseo notifications have no action buttons, so tapping one opens the board on the issue, where the Requests list offers Change) calls `navigation.openAgent({ agentId })`. That is Paseo's own agent screen; the board draws nothing there except the issue card (below).

- The maintainer types or dictates what to change, in any words. The agent answers with a new draft (the same schema), keeping its context from the first turn.
- The board's server follows the agent with the `agent.turn.after` hook, for agents whose metadata carries `apm.request`. It skips agents without `filed`: the first turn belongs to the filing worker (6.4), which records it as `appliedTurnId`. For each later finished turn whose `turnId` is not `appliedTurnId`, it first checks the issue: if it is closed or no longer in its start state (an agent picked it up, or a maintainer moved it), it applies nothing, appends a timeline item ("#241 is in Working now; change it on GitHub") and archives the agent. Otherwise it reads that turn, checks it for tool calls as in 6.4 step 4, and applies the answer with `PATCH repos/<owner/name>/issues/<n>` (title, body, labels, type), records the turn as `appliedTurnId`, or closes the issue as not planned for `close`. Then `Updated #241` / `Closed #241` as a notification when the app is in the background, keyed by request and turn. GitHub's PATCH replaces the whole label list, so the server sends the issue's current state label, its existing labels outside the allowed groups, and the answer's labels from the allowed groups; the state never changes here. Only turns whose `outcome` is completed are applied; a cancelled or failed turn, an answer that does not parse, or a `null` `turnId` appends "Not applied, please say it again" to the chat. A turn whose read comes back empty (a newer turn already started) is skipped without moving `appliedTurnId`, so the next completed turn, or the reconcile, applies the latest draft. Every body sent to GitHub, on create and on PATCH, goes through the same builder (6.10), so the original words and the hidden marker are always kept. Closing (`close`, Undo, Close) also removes the state label, as states.md section 1 requires of closed issues; **Reopen** puts `intake.state` back; the agent stays archived, so later changes are made on GitHub.
- **Issue card in the chat:** after filing or applying, the server appends a plugin item to the agent's timeline (`timeline.append`) with what it actually did, since only the server knows the issue's previous values; the client draws it with `addTimelineRenderer` as a card: a `CircleCheck` line `Filed #241 in acme/widgets` or `Updated #241`, the title (14/600), the type, state and label tags, and one muted line of what changed (`Priority:P2 → P1 · added "Also happens in landscape" to What happened`). The agent's own JSON answer stays in the timeline above it; a timeline transformer may fold it to one line (6.14).
- If the maintainer edits the issue on GitHub in between, the next applied answer overwrites the fields it sets; the card says what changed, so this is visible. Edits made on GitHub are not fed back to the agent (6.13).
- The agent is archived 24 hours after its last turn (checked on every reconcile, 6.4 step 8), or at its next turn once the issue left its start state (above). After that, Change and Close leave the Requests row; the issue is edited on GitHub.

### 6.7 States

| State | Treatment |
| --- | --- |
| Filing | Toast `Filing your request…` (`LoaderCircle`, "in acme/widgets · we'll notify you"); the indicator `Filing 1`. With reduced motion the spinner is static. |
| Filed | Toast `Filed #241 in Triage`, the title as a second line, actions **Open** (GitHub), **Change**, **Undo** as real buttons (44 high on compact, 32 on wide); 8 s, or until dismissed. Push notification when in the background. |
| Undo | Within the toast's life: closes the issue as not planned (`state_reason: not_planned`), removes its state label and archives the agent; toast `Closed #241 as not planned` with **Reopen**. Afterwards the same is **Close** on the request's row in the Requests list (for a day), a sentence to the agent, or GitHub, so nobody depends on catching an 8-second toast. |
| Agent stopped, timed out (5 min), used a tool, or answered unusably | Nothing is filed. Indicator `1 failed`; notification `Couldn't file your request` with the reason and "Your words are kept."; tapping it opens the Requests list. **Retry** archives the failed agent and starts a new one (next `attempt`) with the same words; **Edit** reopens the sheet with them. |
| Filing failed on GitHub | The same failure row, with GitHub's message (a missing label, for example). The agent is kept; Retry files the stored `draft` again without a new agent. |
| No provider with a restricted mode on the host | Banner in the sheet: "No agent on this host can draft without tools. Choose one under Settings, Requests." Send disabled. |
| gh not signed in | The existing gh banner (2.5); Send disabled, the words are kept. |
| The repository has no checkout on this host | Works the same: the agent never uses a checkout (6.4 step 2); not shown. |

### 6.8 Issue format: the issue forms, plus `intake` in the shared config

Unchanged from the first version, except that `intake.state` defaults to `Triage` now (decision 4).

**The format is the repository's own issue forms.** Each `.github/ISSUE_TEMPLATE/*.yml` or `*.yaml` form with a `type:` (or, without one, its `name:`) is one format; `config.yml` and `config.yaml` are skipped. Its `textarea`, `input`, `dropdown` and `checkboxes` fields become `### <label>` sections, as GitHub renders a submitted form, with their `description` as guidance and `required` kept; `markdown` elements are guidance only. Without forms, the kit's forms in `workflow/templates/github/ISSUE_TEMPLATE` apply (Bug, Feature, Task), bundled with the board. Read from the default branch and cached with the rest of the workflow (one minute).

**Where the settings live.** Everything this feature reads from the config is a convention of the repository, so it lives in the shared, committed `.github/apm.example.yml` (`workflow/spec/config.md`), which the board already reads (`WORKFLOW_FILES` in `server/workflow.ts`; a pre-split repository's committed `.github/apm.yml`). The board never sees a developer's git-ignored `.github/apm.yml`.

| Setting | Lives in | Read by |
| --- | --- | --- |
| `intake.state`, `intake.language`, `intake.guidance` (new) | `.github/apm.example.yml` | the board; `apm-flow` validates it |
| `issueTypes`, `labels` with their groups (existing) | `.github/apm.example.yml` | the board and `apm-flow` |
| Issue forms | `.github/ISSUE_TEMPLATE/` | the board |
| Drafting agent, Model (new) | Paseo's plugin settings on the host (6.9) | the board |

```yaml
# In .github/apm.example.yml (shared, committed).
intake:
  # Where new issues from the board start: Triage or Backlog. Default: Triage.
  state: Triage
  # Language of the issue, a BCP 47 tag. Default: empty, the language of the request.
  language: en
  # Extra instructions for the drafting agent.
  guidance: "Name the screen or command affected. Keep titles under 80 characters."
```

The agent may suggest labels from the `priority` and `area` groups of `labels:`. The board's resolver (`server/workflow.ts`) and the CLI's validator (`workflow/lib/config.mjs`) check the same rules: `state` is `Triage` or `Backlog` (the states an issue may be opened in, `workflow/spec/states.md` section 1) and a state label of the repository; `language` is empty or a BCP 47 tag; `guidance` is a string. A bad key falls back to its default with an error shown in Settings. `test/workflow-align.test.mjs` is extended to `intake`, `issueTypes` and the label groups (6.15).

### 6.9 Settings

- Plugin section **Requests** (host scope, stored by Paseo): **Drafting agent**, a `PickRow` list of the host's providers; providers without a `planning` or `safe` mode are listed disabled with "No restricted mode". Default: the first available. **Model** (provider default unless chosen). Hint: "Runs on this host in Plan Mode, in an empty folder. It sees only your request and the repository's forms and labels; the board files the issue as you."
- Each repository's read-only **Workflow** card adds **Issue formats** (with their source), **New requests land in** (with `Backlog`, the hint "Agents may pick these up without a review"), **Issue language** ("Same as the request" when unset). They change through a PR to the forms or `.github/apm.example.yml`.

### 6.10 What gets filed

- **Title and body** from the agent. The body ends with the original words in a fold, every line quoted and `<` escaped (so typed Markdown or `</details>` cannot break out):
  ```
  <details><summary>Original request</summary>

  > <the text as typed, every line prefixed with "> ">

  </details>
  ```
  then the hidden marker `<!-- apm:request <request id> -->` as the last line (not a comment marker; `states.md` section 2 reads markers only on comments' first lines).
- **Labels:** the start state (`intake.state`, default `Triage`) plus the suggested labels that exist. A state label preset by an issue form is replaced by it.
- **Native type**, in the same create request, only when `issueTypes` (default `[]`) lists the type.
- **Author:** the maintainer's gh login, through the board's gh identity rules (`GH_TOKEN` ignored). No `[<agent>]` prefix (decision 2, accepted): the words and the command to file are the maintainer's, the original words are attached, and the maintainer is told the moment it is filed. `workflow/spec/states.md` section 7 states that exception (added in PR #14).

### 6.11 Safety

- **The agent writes nothing, and what it reads never reaches the issue.** It runs in the provider's planning mode (or one that asks before every tool, where a tool request stops the run and is denied). A planning mode still allows read-only tools such as reading files or fetching a page, and the check after the turn cannot undo a read that already happened. So the agent works in an empty directory, the prompt holds only trusted text, and a finished turn that used any tool is discarded before anything is filed (6.4 step 4): a fetched page can only waste a run, never shape a filed issue. A mode with no tools at all would close this fully (6.14). The board's server does the one write, with the maintainer's own gh login, as every write on the board does.
- **Only trusted text reaches the prompt:** the maintainer's words and the repository's forms, labels and guidance, which only people with write or triage access change. Open issues (written by anyone) never go into a prompt; similar issues are found by the server and shown only to the maintainer.
- **Undo is one tap** in the toast, then **Close** in the Requests list for a day, or a sentence to the agent. Filing without a review is safe with the default start state `Triage`: nothing filed this way is picked by an agent until a maintainer moves it. A repository that sets `intake.state: Backlog` opts into agents picking unreviewed requests on their own (states.md section 1.1); Settings says so next to **New requests land in** (6.9), and the kit's default is `Triage` (decision 4).

### 6.12 Decisions

Decided on PR #14: 1. compact entry point **B**, floating button; 2. **no prefix** on filed issues; 3. issue language is **the request's own** by default, and this repository sets `intake.language: en`.

4. **Default start state (`intake.state` unset):** `Triage` (recommended now that nothing is reviewed before filing) or `Backlog` (states.md section 1.1 lets agents pick a maintainer's `Backlog` issue on their own once `PendingPick` is empty, so an unreviewed request could start an implementer).
5. **Providers without a restricted mode** (Codex today): not offered for drafting (recommended), or offered with a warning.

Decisions 4 and 5 had no answer when the implementation started; it takes the recommended option of each (`Triage`; not offered, listed disabled with "No restricted mode"). Either can still be changed on PR #14.

### 6.13 Follow-ups, not in this design

- Screenshots from the phone with the request (Paseo takes `images` on agent creation; GitHub needs an upload step).
- An `apm-flow request "…"` CLI counterpart using the same prompt and formats.
- Feeding edits made on GitHub back to the agent before it applies a change.
- A per-type `intake.formats` override and configurable label groups.
- Letting the agent read the code to add pointers, once a provider's read-only mode is verified.

### 6.14 Not verified

Checked during the implementation, against a separate Paseo 0.18.2 daemon on the build machine (Claude Code, `claude-opus-5-5`), with the real `draftPrompt()` and the kit's forms, filing nothing:

- `providers.listModes` reports `colorTier`: Claude `plan` is `planning` and `default` is `safe`; Codex has only `moderate` and `dangerous` modes, so it is not offered (decision 5).
- In plan mode, asked for JSON only, Claude answered with the fenced JSON and no tool call, and the run ended `idle` without an `ExitPlanMode` permission stop. Open questions went into the body as asked. A second message in the same chat ("make it P2, and it also happens in landscape") came back as the same JSON with `action: "update"` and `Priority:P2`.
- Timeline entries carry `turnId`, so the finished turn can be read and checked for tool calls.
- `agents.create` requires `provider/model`: the board always names a model (the chosen one, else the provider's default).
- The plugin loads in that daemon ("Plugin ready").

Still open:

- Whether `outputSchema` is enforced by each provider. The prompt asks for the fenced JSON block anyway, and the board parses that, which is what Claude's answers above contained, on both turns.
- Whether a timeline transformer can fold the agent's JSON answer in the chat, and whether `timeline.append` from the plugin server shows in the agent's chat on a phone.
- Whether Claude ever ends such a turn with an `ExitPlanMode` request after all (not seen above); the board denies that one request, then reads the text or the plan's own text (6.4 step 4).
- Whether `openAgent` shows a background agent on a phone (the SDK says background agents stay addressable by id), which **Change** depends on.
- Whether any provider has a mode with no tools at all; until one does, the design relies on the empty directory and the tool-call check (6.11). `toolPolicy` in the SDK only pre-approves MCP tools and cannot deny the rest, so it is not that mode.
- `colorTier` for providers other than Claude and Codex (fallback: a mode named `plan`).
- Whether a plugin's push notification reaches a phone connected to a remote daemon, and whether its `open: screen` target works there.
- The `type` field on GitHub's create-issue request: documented by GitHub, not run here.

### 6.15 Implementation checklist (done in PR #14)

1. `shared/contracts.ts`: `intake`, `issueTypes`, labels with groups in `workflowSchema`; RPC `submitRequest`, `retryRequest`, `undoRequest`; subscription `requests`; the answer schema; `draftPrompt()` and the original-words quoting, with tests (no open-issue text in the prompt).
2. `server/intake.ts`: format resolution with fixtures; the agent start (scratch directory, attempts), wait, file (marker lookup, one create), the tool-call check, the `agent.turn.after` follow-up (`PATCH`/close, `appliedTurnId`), the in-flight map and reconcile, timeline items, notifications; tests with a fake `PaseoApi` and a fake `gh`.
3. `workflow/lib/config.mjs`, `workflow/spec/config.md`, `workflow/templates/apm.example.yml`: the `intake` keys; extend `test/workflow-align.test.mjs`.
4. `client/`: Request button and sheet, the toast, the Requests indicator and list, command center item and `/request` slash command, the timeline renderer for the issue card, `onNotificationOpen`, Settings rows.
5. README, OVERVIEW and CHANGELOG: the feature, the setting, and what it touches (the agent sees only the prompt; the server files one issue and may update or close it on the maintainer's word).
6. `workflow/spec/states.md` section 7: the no-prefix exception for requests filed from the board.

## 7. Agent statistics (issue #50)

Status: **design draft**, waiting for the maintainer. Nothing below is implemented yet.

The maintainer wants to see what the agents spend: per role (overseer, implementer, verifier, lander, reviewer, planner, other) and per issue, the runs, active time, tokens and an estimated cost, for a chosen window. The numbers already exist: `apm-flow stats --json` (issue #44, `workflow/lib/stats.mjs`, research in `docs/reports/agent-stats.md`) reads the Claude Code and Codex transcripts on the machine that ran the agents. This section adds a **Stats** view to the board, an **Agents** section to the PR summary, and the path that gets the numbers from that machine to the board.

Frames (`?view=stats&since=24h|7d|30d|all`, `?view=stats-pr`, `?view=stats-states`, each with `&theme` and `&compact=1` in `prototype.html`). All figures in them are made up.

| Frame | File |
| --- | --- |
| Stats, wide | `stats-wide-light.png`, `stats-wide-dark.png` |
| Stats, compact | `stats-compact-light.png`, `stats-compact-dark.png` |
| States: loading, no checkout, no runs, error, partly priced, PR without runs | `stats-states-wide-light.png` |
| PR summary with the Agents section | `stats-pr-summary-wide-dark.png` |

The Figma file is not updated for this section; the prototype and its screenshots are the reference.

### 7.1 Where it lives

- **A third segment, `Stats`**, last in the toolbar's segmented control (decision 1). The app today orders the segments `Reviews | Tasks` (`client/Screen.tsx`); the prototype still draws section 2.1's `Tasks | Reviews`. Either way Stats comes last. Section 2.1 kept Settings out of the segments because it is visited once and would weigh as much as the boards. Stats is not like that: it is a board-level view of the same repository that a maintainer reads regularly ("what did the agents cost this week"), more often than Settings and less often than Reviews. It carries no count.
- The toolbar is otherwise unchanged: the repo link, Refresh (refetches the statistics, bypassing the server cache, 7.5) and Settings. On compact the three segments fit 390 wide at 36 high.
- From a PR: the **Agents** section in its expanded summary (7.4). From an issue: its row in **By issue** (decision 2).

### 7.2 Stats view (wide)

A single scrolling column, max width 960, centred, padding 16 top and 24 sides, 24 between blocks. Frames: `stats-wide-light.png`, `stats-wide-dark.png`.

1. **Filter row.** The window as a segmented control in the toolbar's style, but a radio group to assistive tech (`accessibilityRole="radiogroup"`, each option `radio` with `checked`), named "Window": `24h | 7d | 30d | All`, default `7d` (decision 3), remembered per host like the board's column choice. Then the repository, as a `pickf` field (`acme/widgets ⌄`, opens a `PickRow` list), shown only when the board has more than one repository; the first one is the default and the choice is remembered. There is no sum over all repositories: each has its own checkout, and issue numbers would collide. On the right, `Updated 2m ago` 12 muted, the age of the server's figures; while a refetch runs it reads `Updating…` (a polite live region), and the figures below stay as they are.
2. **Totals.** Four figures in one row, 40 apart, no boxes: `$221.83` **Est. cost**, `18h29m` **Active time**, `184` **Runs**, `483.5M` **Tokens** (all five token kinds summed). Value 20/600 tabular, label 12/500 muted below. The cost comes first: it is the one number that compares roles and issues.
3. **By role.** Heading 13/600 muted. A `surface1` group (1px `border`, radius 12, the Settings group style) with a header row (32 high, 12/500 muted) and one 44-high row per role that has runs, in the kit's order: Overseer, Implementer, Verifier, Lander, Reviewer, Planner, Other. The table is announced as one (header cells as column headers, so a screen reader reads "Output 1.2M", not a bare number); each row's accessible label reads the whole row, "Implementer: 25 runs, 5 hours 33 minutes, estimated cost $89.89". Columns: the role (13/500), then right-aligned, 72 wide, tabular: **Runs**, **Time**, **Input**, **Output**, **Cache read**, **Cache write** (5-minute and 1-hour writes summed), **Est. cost** (13/600). Rows are not pressable. Below 760 of content width (a narrow wide window, or a tablet in portrait) **Input** and **Cache write** are dropped, so the first column keeps at least 160; below 600 the compact layout applies (section 1.4).
4. **By issue.** Heading with the number of issues (`By issue 14 issues`). The same table, the first column `#203` (muted) plus the issue title (13/500, one line, ellipsis); the row is a link that opens the issue (`openExternalUrl`, label "Open issue #203, estimated cost $27.10"). Sorted by cost, highest first; the first 5 rows, then **No issue** (muted: the overseer, and runs whose prompt names no issue; the command's `-` key) last, then `Show 9 more`, which adds up to 25 rows in place (and loads their titles) each time it is pressed; the added rows go above **No issue**, which stays last.
5. **Note.** 12 muted, three short lines under the tables, not a banner:
   - "Est. cost is what these tokens would cost at API list prices. It is not a bill: a subscription is not charged per token."
   - "Time is active time, without pauses over 30 minutes. Read from the Claude Code and Codex transcripts on this Paseo host; Antigravity (agy) runs are not counted yet."
   - Only when a row is partly priced: "* Some tokens are for a model without a price. Add it under `stats.prices` in `.github/apm.yml`." The cost of such a row ends in `*`, and its accessible label says "$4.96, partly priced".

**Number formats** are the CLI's, so the board and `apm-flow stats` read the same: tokens `678`, `135.3k`, `1.2M`, `1.1B`; time `32m`, `5h33m`; cost `$3.87`, and `<$0.01` for a cost that rounds to zero. The formatters move from `workflow/lib/stats.mjs` into an exported helper both use.

No chart: the tables are sorted, the four totals carry the headline, and a chart would need a colour per role, which section 1.1 rules out (status colours are not categories).

### 7.3 Compact

Frames: `stats-compact-light.png`, `stats-compact-dark.png`.

- The window is the compact pill row under the toolbar (as the board's column pills): `24h`, `7d`, `30d`, `All`.
- The repository picker and `Updated …` share the first line; the totals are a 2×2 grid.
- Each table becomes a list in the same `surface1` group: a two-line row, at least 56 high. Line 1: the role, or `#203` muted plus the title, with the cost (14/600) on the right. Line 2, 12 muted: `25 runs · 5h33m · 1.2M out · 215.6M cache read` (input and cache writes are left out on compact; they are small next to cache reads). Pull to refresh, as on the boards. The window pills are 32 high with a 44 hit area, like the column pills (2.2.5).

### 7.4 The PR summary's Agents section

Frame: `stats-pr-summary-wide-dark.png`.

- Last in the expanded summary, after **Description** and before `Open on GitHub` (section 2.3.3), so that arriving late it moves nothing the maintainer is reading: heading **Agents**, then `$12.40 est. · 1h52m · 9 runs` 12 muted, then one line per role with runs: the role, `2 runs · 1h21m` muted, the cost right-aligned at 600, all 12.
- The runs counted are those with this PR's number, plus those of the issue it closes (GitHub's `closingIssuesReferences`, which the `agentStats` handler reads for that PR), all time: an issue's implementer, reviewers, verifier and lander are the PR's cost.
- Left out entirely when there are no such runs, when the repository has no checkout on this host, or when reading fails: the summary is about the PR, and the Stats view says why figures are missing. It is its own query (`agentStats` with `pr`, 7.5), started when the summary opens, so a slow read never holds back the verdict and checks.

### 7.5 Where the numbers come from

Only the machine that ran the agents has their transcripts, and the board's server runs on the Paseo host. So the server reads them there.

1. **Find the checkout.** For each board repository, the server looks for a Paseo workspace on this host whose directory is a checkout of it: `paseo.workspaces.list()`, then `git remote get-url origin` per directory (the `remoteOf` the `/request` command already uses). A workspace may be a linked worktree of an agent branch, whose tracked config can be old or missing; so the server resolves the primary checkout the way `primaryRoot` does (`git rev-parse --path-format=absolute --git-common-dir`, `workflow/lib/config.mjs`) and runs the command there. A path set in Settings wins (7.6). None found: the no-checkout state (7.7). The mapping is cached with the figures, so the workspaces are not walked on every request.
2. **Run the command.** The server runs the plugin's **own bundled** `bin/apm-flow.mjs stats --json --since <window>` with `node`, as a child process (`execFile`, no shell, `maxBuffer` 64 MiB because the JSON lists every run; the window is one of the four fixed values) with the checkout as its working directory (decision 4). It reads that checkout's `.github/apm.example.yml` and `.github/apm.yml` for `worktreeDir` and `stats.prices`, exactly as the CLI does. A child process keeps the daemon responsive while it reads hundreds of megabytes of transcripts, and the bundled copy is the same version as the board, so the JSON contract cannot drift and nothing depends on `apm-flow` being on the daemon's `PATH`.
3. **Group.** The command returns `{since, by, groups, runs}`. The server keeps only what the view needs: the role groups, the issue groups (`group(runs, "issue")`, imported from `workflow/lib/stats.mjs`, a pure function), and, for the PR summary, the runs per PR and issue number. Issue titles come from one GraphQL request for the issues shown (cached for an hour); an issue that cannot be read shows its number only.
4. **Cache.** Results are cached per repository and window for 2 minutes, and one read per key runs at a time (a second caller waits for it). Refresh bypasses the cache. A read is killed after 60 seconds (120 for `All`); the error then says "Try a shorter window". Measured on the machine that ran this repository's agents: `stats --since all --json` over 177 MB of transcripts (232 runs) took 0.6 s and printed 191 KB, so the limits are far from normal use.

New RPC in `shared/contracts.ts`:

```
agentStats({ repo, window: "24h" | "7d" | "30d" | "all", pr?: number, issues?: { offset, limit }, refresh?: boolean }) ->
  { status: "ok", checkout: string, computedAt: string,     // ISO time of the read
    since: string | null,                                    // the command's window start, null for all
    totals: Row, byRole: Row[],                              // key: a role name
    byIssue: { rows: (Row & { issue: number | null, title: string | null })[], total: number },
                                                             // issue null: the command's "-" key ("No issue")
    unpriced: boolean }                                      // any row partly priced: show the * note
| { status: "no-checkout" }
| { status: "error", message: string }
Row = { key: string, runs: number, activeMs: number, messages: number,
        tokens: { input, output, cacheRead, cacheWrite, cacheWrite1h }, costUsd: number, unpriced: boolean }
```

With `pr`, the result covers that PR's runs and those of the issue it closes, `window` is `all`, and `byIssue` is empty; it shares the `all` read's cache. `prSummary` is unchanged.

### 7.6 Settings

A new plugin section **Agent statistics** (host scope, stored by Paseo, beside **Requests**, 6.9), with one row per board repository, **acme/widgets**: an input with the placeholder `Found automatically`, and as its hint the checkout found ("From the Paseo workspace /path/to/checkout", mono) or "No checkout found on this host". The section is not part of the read-only Workflow cards, which show only what the repository's own files say. A path typed there is stored as `statsCheckouts: { "<owner/name>": "<path>" }` (not `stats`, the name of the repository config's `stats.prices`) and checked on Save by a new `checkCheckouts` RPC, like `checkRepos` for repositories: each path must be a git checkout whose origin is that repository, else the row's `error` says "Not a checkout of acme/widgets".

### 7.7 States

Frame: `stats-states-wide-light.png`.

| State | Treatment |
| --- | --- |
| Loading (first read for this repository and window) | Totals show `–`; the headings stay, with three placeholder rows per table (`surface2` bars, no shimmer). The content is marked busy and named "Loading agent statistics", so the dashes are not read out. |
| Refetching (window changed, Refresh) | The previous figures stay; `Updated …` reads `Updating…`. |
| No checkout on this host | In place of the figures: "No checkout of acme/widgets on this host" (16/600), "Agent statistics come from the agent transcripts on the machine that ran the agents. Open a checkout of acme/widgets as a Paseo workspace on this host, or set its path in Settings." (13 muted), and **Open Settings**. |
| No runs in the window | "No agent runs in the last 24 hours", "Runs show here once an agent has worked in acme/widgets on this host. Try a longer window.", and a button naming the next longer window, **Show 7 days**, **Show 30 days** or **Show all time** (none for `All`). |
| Reading failed (the command exited non-zero, timed out, or the checkout has no apm config) | The board's error banner (section 2.5) with the command's message ("Couldn't read agent statistics: apm-flow stats timed out after 60 s. Try a shorter window.") and **Retry**; earlier figures, if any, stay below it. |
| Partly priced | The cost ends in `*`; the note explains it (7.2). |
| PR without runs | The summary's Agents section is left out (7.4). |

### 7.8 Decisions

1. **Where the view lives:** A. a third segment `Stats` (recommended: it is a board view and fits compact) / B. an icon button next to Settings (`ChartColumn`), keeping two segments.
2. **Per issue:** A. the PR summary's Agents section plus the Stats view's By issue list (recommended: issue cards stay as they are) / B. also a muted cost (`$27.10`) in the meta row of every issue card that has runs.
3. **Default window:** A. `7d` (recommended: a week of work, a fast read) / B. `30d`, the CLI's default.
4. **How the server gets the numbers:** A. the plugin's bundled `bin/apm-flow.mjs stats --json` in a child process (recommended, 7.5) / B. import `workflow/lib/stats.mjs` into the plugin server (no process, but it reads the transcripts synchronously and would stall every other board request while it runs) / C. the `apm-flow` on the daemon's `PATH` (the version the maintainer installed, which may differ from the board's).
5. **Finding the checkout:** A. from Paseo workspaces, with a Settings override (recommended) / B. a Settings path only.

### 7.9 Not verified

- Whether `paseo.workspaces.list()` returns workspaces of every project on the host to a plugin server, and their directories (the SDK types say so; not run).
- Which `node` the child process should use: the daemon's `process.execPath` may be Paseo's bundled runtime rather than Node. The fallback is `node` from `PATH`, and the no-checkout or error state says which failed.
- Read time on a host with months of transcripts. Two days of this repository's runs (177 MB) read in 0.6 s, so months should stay within the limits, but that was not measured.
- Whether the daemon's `HOME` is the user's, so `~/.claude/projects` and `~/.codex/sessions` are the ones the agents wrote. It is for a daemon started by the user, which is the supported setup.

### 7.10 Implementation checklist (after acceptance)

1. `workflow/lib/stats.mjs`: export the number formatters; no change to the JSON contract.
2. `shared/contracts.ts`: `agentStats` and `checkCheckouts` RPCs, `statsCheckouts` in the plugin settings; a pure `statsView()` that turns the command's JSON into the RPC's rows, with tests.
3. `server/stats.ts`: checkout discovery (workspaces, override), the child process with timeout, the cache and in-flight map, issue titles; tests with a fake `PaseoApi`, a fake runner and a fixture JSON.
4. `client/`: the `Stats` segment and view (wide and compact), the PR summary section, the Settings section, the states in 7.7, the accessibility in 7.2.
5. README (the Stats view, what it reads, the estimate caveat), OVERVIEW, CHANGELOG; `docs/reports/agent-stats.md` slice 1 marked done.
