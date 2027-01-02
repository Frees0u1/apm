# APM interface design

**Figma:** https://www.figma.com/design/7GM6ZAfmXbgZmrkoBbv5O6

The file has three pages, because the Starter plan allows no more:

- **Components & tokens:** Lucide icons and all components.
- **Screens:** one Section per surface (Tasks, Reviews, Settings, First run, States), holding the 13 frames below as editable layers, plus the New request (#6) Sections described in section 6.
- **Open decision:** Settings as a gear versus Settings as a third tab. Decided on #286: a gear (see "Design direction" below). The page is kept as a record.

Colors are bound to the variable collections `Paseo theme / Light` and `Paseo theme / Dark`. Starter allows one mode per collection, so dark frames bind to the Dark collection instead of switching modes. On a Professional plan the two collections can be merged into one collection with Light/Dark modes.

APM (Agent Program Manager) is a Paseo screen for one GitHub repository worked on by a person and several agents. It has three views: **Tasks** (issues by state label), **For you** (pull requests by what they wait on, in Needs you and In flight; the view id is still `reviews`), and **Settings**. Section 8 adds a fourth, **Stats** (agent statistics), and section 9 a fifth, **APM** (the engine's status panel); the gear is **Settings**. Section 10 proposes a sixth, **Agents** (the live agent production line).

**Redesign (epic #285):** the direction is chosen. It is the interactive prototype `docs/design/redesign.html`, benchmarked against Asana, recorded in "Design direction" below. That section is the target for every redesign child issue. Sections 1 to 9 remain the spec of the shipped board, and each child issue updates its own section when it lands. Where they disagree, the shipped board follows sections 1 to 9 and new work follows "Design direction".

This document is the visual and interaction spec. A static prototype that renders every frame described here is at `docs/design/prototype.html`, using real Paseo token values. Open it with query params: `?theme=light|dark&view=tasks|reviews|settings|onboard|states|avatars&compact=1&drag=1&sheet=1&col=<state>&agents=1`; the New request views and their params are listed in section 6, the repository lanes views in section 7, the agent statistics views in section 8. The screenshots in `docs/design/` were taken from it.

The sidebar and screen header in the mockups approximate the host chrome; only the area under the header is ours.

## Design direction

Chosen on #286 by the maintainer: the prototype in `docs/design/redesign.html` (PR #305), not the Figma directions A–C. Every redesign child issue of #285 (#287–#300) builds toward this section. The prototype is the reference for exact values. Open it locally with `?view=tasks|reviews|stats|apm|settings`, `&pane=apm` (Settings), `&theme=dark`, `&size=compact` (390 px), `&motion=reduce`, `&sheet=1` (New request), `&page=spec` (Tokens & motion) or `&page=states` (empty, loading and error states).

**North star.** Asana's project-board language applied to an agent workflow: quiet cards on a neutral canvas, a state icon that carries the state, and one next action per card. The board starts with what waits on the maintainer.

**Density.** Comfortable on the board and compact in lists. Board cards have 12×14 padding with 10 between their parts, and columns are at least 244 wide with 16 between them. List rows (Reviews, Settings, tables) are 44 to 52 high with hairline dividers. The spacing scale is 4, 8, 12, 16, 20, 24 and 32. The type scale has seven roles in the system font:

| Role | Size/line · weight | Used for |
| --- | --- | --- |
| display | 28/32 · 600 | KPI values |
| heading | 20/26 · 600 | Repository name, page titles |
| section | 15/20 · 600 | Column and section headers |
| title | 14/20 · 500 | Card and row titles |
| body | 13/18 · 400 | Body text, table cells |
| meta | 12/16 · 400 | Footers, column labels |
| caption | 11/14 · 500 | Tags, badges |

**Hierarchy, the one element that leads per surface:**

| Surface | Leads | Then |
| --- | --- | --- |
| Tasks | The filled next action (a `foreground` fill) on the cards that wait on you (Review, Answer); Triage gets an outline button, routine actions a quiet one | Inside every card: state icon and title, then the priority, size and Design tags, then the footer (#, agent, checks) and its one action. The header has a refresh control, and a repository group header (name, link, total) sits above the columns; there is no Filter or Sort |
| For you | Needs you cards, the PRs to review included, with their Review buttons | In flight, then Recently merged and Supervisor today. Each In flight row shows the PR, its facts and one stage chip. |
| APM | Engine (with the Supervisor mode switch) | Holds, Runtime, Supervisor says and Recent activity below it. The Runs panel is in Agents › Lite (10.1). |
| Stats | The four KPI tiles, values in the display role | The window switch (Last day, 7 days, 30 days), then the by-agent table |
| Settings | A single page of sections | Sections with one row per setting (GitHub with an Account choice only when there is one and gh path under Advanced, Sidebar, Requests, Webhook, Workflow; the checkout path is in Stats, the repository's run configuration is the APM configuration page; the prototype draws the first three); **Discard** and **Save** stay disabled until something changes |
| New request | The one text field ("Say what you need, in your own words."), focused when the sheet opens | Repository, drafting agent, images; **Draft** is the sheet's only accent button. The preview sheet that follows holds **Confirm & file** (chosen on #294, option A; the prototype skips the preview and files at once) |

**Corners and elevation.** There are four radii: control 6 (buttons, inputs), card 8 (cards, slots, alerts), panel 12 (panels, KPI tiles, settings groups, the wide sheet) and pill (full: tags, chips, the engine badge). On compact the sheet rises from the bottom with a 16 top radius. Columns have no fill and sit on the canvas. The canvas is `surface2` in light themes and `surface0` in dark ones, and cards sit one step up (`surface0` in light, `surface1` in dark). One lift shadow marks hover, drag, sheets and toasts (1.1). A pressed button scales to .97, hover moves one surface step, and focus draws a 2 px ring.

**Color.** Only the host tokens, plus hue mixes in the manner of `client/tint.ts`. Hue appears only in state icons, tags and agent tiles, never in a column or card fill. The icon's shape tells the state on its own: a dashed ring for Triage, an empty ring for Ready, a half-filled ring for In progress, a three-quarter ring for In review, and a filled disc with a bar for Blocked. The Tasks board follows this since #291: the color families of 1.1.1 color the state icon only.

**Motion personality.** Calm and quick. Only small things overshoot (counts, the filed check mark), and the running ring is the only idle loop. There are four springs from `oil-motion-effect`, with React Native `Animated.spring` values:

| Spring | Stiffness / damping | Duration · overshoot | Used for |
| --- | --- | --- | --- |
| `snap` | 503.6 / 39.5 | 229 ms · 0% | Press, toggles, tab ink, segmented thumb, chips |
| `glide` | 223.8 / 29.9 | 497 ms · 0% | Sheets, toasts, a card moving between columns, sections that expand |
| `flow` | 157.9 / 25.1 | 592 ms · 0% | View switches (For you, Agents, Tasks, Stats, APM), large moves |
| `pop` | 385.5 / 26.7 | 351 ms · 5.4% | Count changes, the filed check mark; small things only |

Exits use `cubic-bezier(0.55, 0, 1, 0.45)` and take 60–70% of the entry time. With reduced motion, translate and scale land at once and only fades remain.

**Settings.** Settings opens from a gear in the sub-bar. It is not a main tab. It is one page of this host's board configuration (GitHub, Sidebar, Requests, Live updates, Web board, About). The repository's run configuration and profile live on the APM configuration page, opened from the APM view. This replaced the Status | Settings tabs and the earlier gear of 9.1 (#299): the gear is labeled **Settings**, and the APM view is the Status page only.

**Accepted points from #305:**

- The project tile is the repository's brand mark (`docs/assets/apm-icon-light.svg` / `-dark.svg`, as `client/brand.tsx` draws it).
- Columns use plain names for kit states in English (Ready, In progress, In review), and the label name stays in the tooltip. In `zh-CN`, kit columns keep the exact GitHub state label names (`workflow/spec/labels.md`).
- One lift shadow covers hover, drag and sheets (1.1).
- Cards sit on `surface0` in light themes, so muted text keeps its contrast. On the light canvas (`surface2`) it reads at only 4.4:1.

**Copy and metadata.** The UI states intent; it does not explain itself.

- A card shows the state icon, the title, every priority (P0–P3), the size and Design (no issue type or other tags), and a footer with #, the agent, checks and one action. It shows no area bars, age, comment counts or per-column menus.
- There are no helper sentences under fields, no keyboard hints and no "this will…" toast tails. Labels are one or two words ("Details", "Comment"), and toasts name the result ("Approved #276").
- Numbers carry the meaning: `4/4`, not `4/4 passing`.
- Each fact shows once: the engine appears once ("Running"), and the sub-bar's only summary is the actionable "N wait on you", which filters the board. Show one signal for each fact: a tag or a sentence, not both. Do not repeat what a title, badge or chip already says. Example: an In flight row with the **Next** chip has no "next in line" line.

**Prototype follows the shipped board (#921).** The prototype had fallen behind the board on four surfaces. For each, the prototype now follows the board; the board does not take the prototype's version.

| Surface | Decision |
| --- | --- |
| For you | **Needs you** leads (the PRs to review included), followed by In flight, Recently merged and Supervisor today. |
| APM | One column shows Engine, Runtime, Supervisor says and Recent activity. Runs is in Agents › Lite (10.1). |
| Tasks header | Follows the board: a refresh control and a repository group header. The Filter and Sort buttons go out. New request is not in the header (it is in the Requests sheet, 6.1, and in the empty Tasks state). |
| Settings | Follows the board: GitHub (Account only with a choice, gh path under Advanced) and Sidebar, and a **Discard** and **Save** footer. The prototype's Webhook and Workflow sections go out; the board's Webhook and Workflow groups are not drawn, and the checkout path is in Stats (8.6). |

Filter, Sort and an accent New request would be new product work; each needs its own issue.

**Reference views** (screenshots in `docs/design/redesign/`, taken from the prototype):

| Surface | Wide | Phone |
| --- | --- | --- |
| Tasks | [light](design/redesign/tasks-wide-light.png), [dark](design/redesign/tasks-wide-dark.png), ["wait on you" filter](design/redesign/waits-filter-wide.png), [Answer](design/redesign/answer-wide.png) | [light](design/redesign/tasks-phone-light.png), [dark](design/redesign/tasks-phone-dark.png), [Answer](design/redesign/answer-phone.png) |
| Reviews | [light](design/redesign/reviews-wide-light.png), [dark](design/redesign/reviews-wide-dark.png), [review sheet](design/redesign/review-sheet-wide.png) | [light](design/redesign/reviews-phone-light.png) |
| APM | [light](design/redesign/apm-wide-light.png), [dark](design/redesign/apm-wide-dark.png) | [light](design/redesign/apm-phone-light.png) |
| Stats | [light](design/redesign/stats-wide-light.png) | [light](design/redesign/stats-phone-light.png) |
| Settings | [Board](design/redesign/settings-board-wide.png), [Board dark](design/redesign/settings-board-wide-dark.png), [APM](design/redesign/settings-apm-wide.png) | [Board](design/redesign/settings-board-phone.png), [APM](design/redesign/settings-apm-phone.png) |
| New request | [sheet](design/redesign/request-wide.png), [filed](design/redesign/request-filed-wide.png) | [sheet](design/redesign/request-phone.png) |
| States | [light](design/redesign/states-wide-light.png), [dark](design/redesign/states-wide-dark.png) | [phone](design/redesign/states-phone.png) |
| Tokens & motion | [page](design/redesign/tokens-and-motion.png) | |

## 1. Fitting into Paseo

### 1.1 Color tokens

The plugin gets exactly 11 colors from `props.theme.colors`. Below are the values Paseo 0.18.2 ships for its built-in light theme and default dark theme, used here only to draw the mockups. Code must read them from props, never hardcode them.

| Token | Light | Dark | APM uses it for |
| --- | --- | --- | --- |
| `surface0` | `#ffffff` | `#181B1A` | Screen background, active segment, input fields, sheet |
| `surface1` | `#fafafa` | `#1E2120` | Cards, settings groups, error banner fill |
| `surface2` | `#f4f4f5` | `#272A29` | Segmented-control track, state-label pill, secondary button, skeleton blocks, drop-target column fill |
| `border` | `#e4e4e7` | `#252B2A` | Card outline and empty-column dashed slot (in a neutral column; a toned one uses its border tone, 1.1.1), toolbar divider, summary divider |
| `foreground` | `#1a1a1e` | `#fafafa` | Titles, primary text, the selected pill of a neutral column (inverted fill) |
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
- **State hues (issue #39, reduced by #291) are mixed, not alpha.** Each state has a color family (1.1.1), mixed in `client/tint.ts` from the host's own tokens. On Tasks it colors only the state icon (`iconColor`); columns and cards are neutral. Reviews still tints a blocked PR's card and its pill (#293 will follow). It reads `surface0`, `surface1`, `surface2`, `border`, `foreground` and `foregroundMuted`; when any of them is not a plain `#rgb`, `#rrggbb` or `rgb(r, g, b)` color (8-digit hex, `rgba()` and `hsl()` are not read), the icon is a neutral gray.
- **One lift shadow.** Surfaces are flat at rest. A single shadow, the lift, marks what floats above the board: a hovered or dragged card, a sheet, a toast. Nothing else has a shadow and there is no second elevation. The lift is drawn in black at low opacity (the prototype's `--lift`, one value per theme), never a token with an alpha suffix. This replaces the earlier "one shadow-free plane" rule (decided on #286). The token is `lift(surface0)` in `client/tokens.ts` (1.2); the shipped cards in section 2 take it as their surface issues land.
- **State never relies on color alone.** Checks show a distinct icon shape plus a word. The drop target changes fill and outline and shows an insertion slot. Errors carry an `AlertCircle` icon and text. The selected column pill is inverted and bold, and every pill and column title names its state next to its icon, whose shape alone tells the state.

#### 1.1.1 State color families

Each state has its own color family (since #291 it colors the state icon and the column header mark, not a column or card background; before, every card took the family's background, PR #48). The kit's families sit far apart on the color wheel, at least 40° between any two on the same board, so neighboring columns never look alike; `Backlog` is the one gray. A repository's own state labels take spare families from the gaps between them, 25–35° from their kit neighbors. They stay soft: pastel on a light theme, a muted deep tone on a dark one, never a saturated label color. The hues are fixed; how much of each goes into a surface depends on the theme, so they fit every Paseo palette.

| Column | Family |
| --- | --- |
| `Ready` | 205 blue |
| `Working` (Tasks and Reviews; also `DesignReview` cards, which show there) | 140 green |
| `Blocked` (each repository's blocked label, whatever its name) | 2 red |
| `PendingReview`, **To review** | 270 purple |
| `DesignReview` (its own column only where a repository has no `Working`; also a PR's pill) | 322 magenta |
| `Backlog` | gray (no hue) |
| `Triage`; **Revise** (Reviews, where `Triage` never shows) | 46 amber |
| **Pending merge** | 188 cyan |
| A repository's own state labels (Tasks) | the spare families in column order: 93 lime, 172 teal, 238 indigo, 296 violet, then again from lime (`boardFamilies`) |
| **No state**; on a PR pill, a label the kit does not define | none: neutral, as before |

From the family, `hsl(h, 60%, 50%)` on a light theme or `hsl(h, 50%, 60%)` on a dark one (saturation 0 for the gray; dark: `surface0` luminance below 0.4), each token is mixed towards it in sRGB:

| Tone | Mixed from | Light | Dark | Used for |
| --- | --- | --- | --- | --- |
| lane | `surface0` | 6% | 7% | The column's background (wide), the list's background (compact) |
| card | `surface1` | 16% | 20% | Every card in the column |
| border | `border` | 38% | 45% | Card outlines and the empty-column slot |
| chip | `surface2` | 26% | 28% | Pills, secondary buttons, hovers and skeletons inside a card |
| strong | `surface1` | 32% | 36% | The selected compact pill |
| dot | `hsl(h, 55%, 48%)` / `hsl(h, 45%, 62%)` | | | An 8px dot before the column title and in its pill |
| muted | `foregroundMuted` moved towards `foreground` | | | Muted text in the column, until it reads at 4.5:1 on lane, card, chip and strong |
| success, warning, danger | the status tokens moved towards `foreground` | | | Check results and errors on a card, until they read at 4.5:1 on card and chip |

Inside a column the tone replaces `surface1`, `surface2`, `border`, `foregroundMuted` and the three status colors, so everything in a card follows it (`ToneScope` in `client/Board.tsx`); a sheet always draws on the host theme (`Sheet` in `client/kit.tsx`). Text stays `foreground`; `accent`, the drop target (neutral `surface2` with the `accent` outline) and the outline of a just-filed card keep the host's tokens. The state is never told by color alone: the column title and pill name it.

The prototype (`docs/design/prototype.html`) applies the same math to its tokens, and the Tasks, Reviews, Settings and States PNGs were shot from it; the Figma frames and the New request frames of section 6 (`request-*.png`) predate the colors and are not updated.

### 1.2 Tokens: type, spacing, radius, lift, touch

`client/tokens.ts` holds these values, typed, and `client/kit.tsx` builds from it; the names below are the code's names, and the Figma file has variables and text styles under the same names (collections `Space` and `Radius`: `space/1`…`space/7`, `radius/control`…; text styles `type/display`…`type/caption`). Colors are not here: they stay the host tokens (1.1) and `client/tint.ts`. Compact and touch variants come from `Ui` (`compact`, `touch`), not from new flags.

- **Font**: the host's `system-ui` stack, so do not set `fontFamily`. The one exception is monospace for commit SHAs, file paths and the gh path: `MONO` in `client/kit.tsx`, `Platform.select({ ios: "Menlo", default: "monospace" })`.
- **Numbers**: `TABULAR` (`fontVariant: ["tabular-nums"]`) on counts and `#123`.
- **Touch targets**: 44 on touch and 36 with a pointer (host `TOUCH_TARGET`). On touch, Move, the primary action, filter chips, report links, report titles and history rows have a layout box of at least 44 × 44 px.

`space`, a 4-point scale:

| Token | `space[1]` | `[2]` | `[3]` | `[4]` | `[5]` | `[6]` | `[7]` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Value | 4 | 8 | 12 | 16 | 20 | 24 | 32 |

`radius`:

| Token | Value | Used for |
| --- | --- | --- |
| `control` | 6 | Buttons, inputs |
| `card` | 8 | Cards, slots, alerts |
| `panel` | 12 | Panels, KPI tiles, settings groups, the wide sheet |
| `pill` | 999 (full) | Tags, chips, the engine badge |
| `sheetTop` | 16 | The top corners of the compact sheet |

`type`, seven roles (`fontSize`, `lineHeight`, `fontWeight`):

| Role | Size/line · weight | Used for |
| --- | --- | --- |
| `display` | 28/32 · 600 | KPI values |
| `heading` | 20/26 · 600 | Repository name, page titles |
| `section` | 15/20 · 600 | Column and section headers |
| `title` | 14/20 · 500 | Card and row titles |
| `body` | 13/18 · 400 | Body text, table cells |
| `meta` | 12/16 · 400 | Footers, column labels |
| `caption` | 11/14 · 500 | Tags, badges |

`lift(surface0)` returns the one shadow as a React Native `boxShadow` (0.81), the prototype's `--lift` verbatim, so web, iOS and Android draw the same two layers: light `0 1px 2px rgba(16,18,20,.06), 0 6px 16px rgba(16,18,20,.08)`, dark `0 1px 2px rgba(0,0,0,.4), 0 8px 20px rgba(0,0,0,.35)`. It is the dark one when `surface0` is dark (`isDarkSurface`) and also when `surface0` cannot be read (`hsl()`, `rgba()`, 8-digit hex), because the dark lift still shows on a light canvas and the light one vanishes on a dark canvas.

The kit components use these tokens at the values they rendered before. Values off the scale stay literal where a control's own size is the spec (`Btn` height 32/44, `IconButton` 32/40, the 20 px `Chip`).

**No style literals.** In `client/`, every `borderRadius` (and its corner variants), `fontSize`, `lineHeight`, `gap`, `rowGap`, `columnGap`, `padding*` and `margin*` comes from `client/tokens.ts`. The lint rule `apm/no-style-literal` fails on any other number than 0, in an object property or a JSX prop. It also looks inside a branch of a conditional, a logical expression, a leading minus, `+` or `-` arithmetic (`space[2] + 2`) and a number times a token (`space[2] * 1.25`). The logical corners (`borderStartStartRadius`) and the `Block` and `Inline` variants of padding and margin are covered. A ratio such as `size / 2` or `size * ratio` passes, and so does a value inside a call such as `Math.max(10, x)`: the rule reads only what is written in the property. `client/tokens.ts` is the one exempt file. A value that is off the scale for a reason keeps its literal with `// eslint-disable-line apm/no-style-literal -- <reason>` (or a disable and enable pair around a drawn part).

The design prototype and the code before the rule use 6, 10 and 14 px for gaps and paddings, so these values are kept as sums of tokens (`space[1] + optical` is 6, `space[2] + optical` is 10, `space[3] + optical` is 14), and nothing moves on screen. A value with no such source moved to the nearest token, the smaller one on a tie. The one extra token is `optical` (2 px), a separate export so that `space` keeps its seven steps. The kinds of exception:

- A size the platform fixes: the 16 px input font on compact (`INPUT_FONT_COMPACT` in `client/kit.tsx`; a smaller one makes iOS Safari zoom on focus). `HAIRLINE` (1 px) in the same file is the border width that insets add to or take from (switch track, card edge, cell bleed).
- The drawn scene of the Agents tab (`client/AgentsLine.tsx`): floor, lanes, crates and robots. Its booth and Issue history footer use tokens.
- Shapes cut from a ratio, such as the robot drawing and a circle (`radius.pill`).

The states every control shares (press, hover, focus, disabled) are in section 1.7.

### 1.3 Host components to reuse (`@getpaseo/plugin/client/ui` and `/client`)

| Need | Use | Instead of |
| --- | --- | --- |
| Icons | `Icon` with Lucide names: `Check`, `X`, `CircleCheck`, `CircleX`, `CircleDashed`, `ChevronDown`, `ChevronUp`, `RefreshCw`, `Settings`, `AlertCircle`, `ExternalLink`, `Copy` | Glyphs such as `●` |
| Move-to picker | `Modal` + `Modal.Content`. Host-styled, keyboard-dismissable, and pr-views uses it for dialogs | Inline chip expansion |
| Transient results | `useToast()`: `.error(...)` for a failed move, `.show(..., { variant: "success" })` for an approval | A persistent `ErrorLine` above the board |
| Settings form | kit `SettingGroup`, `SettingRow` (`error` for field errors), `SettingInput`, `Switch` (1.7) | Hand-made `TextInput` fields |
| Rich text | `Markdown` for the verdict comment and the PR description | Plain `Text` with `numberOfLines` |
| Links out | `openExternalUrl` from `@getpaseo/plugin/client`, or `ExternalLink` | `client/web.ts` (duplicates the SDK) |
| Copy | `copyText` for `gh auth login` | — |
| Text input | Host `TextInput` (integrates with modal keyboard positioning) | RN `TextInput` |
| Scroll | Host `ScrollView` / `FlatList` (sheet gestures) | RN `ScrollView` |
| First config load | `Loading` (with no repository configured, until the login is known too; with one, the board draws as soon as the settings are read) | `"Loading…"` text |

### 1.4 Layout modes

- `layout.compact` is true below 600px wide (host breakpoints xs/sm). Two modes are enough:
  - **Wide (≥600)**: the board scrolls horizontally, and columns sit side by side.
  - **Compact (<600)**: one column at a time, picked from a horizontally scrolling pill row. Cards are full width, refresh is pull-to-refresh (`RefreshControl`, as in pr-views), and the toolbar loses the Refresh button. New request is in the Requests sheet (6.1). Every view has pull-to-refresh on a phone: Tasks, For you, Stats, APM (9.3) and Docs (11.1). A pull reads the same data as the toolbar Refresh on wide. The spinner shows only for the user's own pull.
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
  - **Boxed columns** (kanban: `surface1` column with a 2px border holding `surface2` cards). That nests a box in a box; APM columns are unboxed and only the cards are surfaces. The state lane (1.1.1) is a borderless wash a few percent off the screen, not a box.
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
| Everywhere | No reduced-motion handling (now `useReduceMotion` in `client/motion.ts`, section 3). | `AccessibilityInfo.isReduceMotionEnabled()` plus `reduceMotionChanged`. With it on, skip translate and keep instant swaps (section 3). |

### 1.7 Kit components (`client/kit.tsx`, issue #289)

`kit.tsx` is the one place that sets how a control looks and responds. A surface puts these together and adds no press, hover or disabled styling of its own. The linter fails a `client/` style whose `opacity` depends on `pressed`.

**`Press`** is the one pressable. The outer `Pressable` carries the handlers, accessibility props, `hitSlop` and placement (`width`, `height`, `min*`, `max*`, `flex*`, `alignSelf`, `margin*`, `position` and its offsets, `zIndex`); an `Animated.View` inside carries everything else of `style` and the press scale. `style` is one `ViewStyle`, or a function of `{ pressed, hovered, focused, disabled }` when the look depends on them. Props `title` (web tooltip), `dim={false}` (an inert control stays at full opacity: `PickRow`'s current choice) and `hover={false}` (no hover step: a link). On web, a control with `accessibilityRole="link"` and no `href` opens its target when it has focus and the user presses Enter. react-native-web renders such a control as a `div`, and a `div` has no native Enter activation. `Press` handles the key itself (`linkKeyActivates`, `client/link-key.ts`). A key repeat, a disabled control, a key from a focused child of the link and other keys do nothing, and Space does not activate a link. A caller's own `onKeyDown` runs first. When it calls `preventDefault()`, the link does not open a second time (`linkKeyHandler`, `client/link-key.ts`). A raw `Pressable` with the link role (`MoreLink`, the Tasks **Open on GitHub** link) spreads `linkKeyDown` from `client/kit.tsx` for the same behavior. Do not add an Enter handler at a call site. `npm run screenshots -- --views reviews --check links` focuses the first **Recently merged** title link, presses Enter and clicks it. Each action must make exactly one `openExternalUrl` call with the PR URL. The run fails with a named problem when a count differs. It also saves `recently-merged-link-focus-<size>-<theme>.png` in the output folder: the link with keyboard focus, before the Enter press, to show the focus ring.

| State | Look |
| --- | --- |
| Pressed | Scale 0.97 on `snap` and back. Under reduce motion, no scale. Opacity never changes. |
| Hover (web) | A control with no background (or `transparent`) takes `surface2`. A filled control with a fixed look steps its fill 12% towards the foreground (towards `surface0` for a foreground-colored fill; `hoverStep` in `client/tint.ts`). A control whose `style` is a function decides its own hover. |
| Focus (web, after a key press) | A 2 px `accent` ring (`boxShadow` on the inner view; the outer Pressable has no outline, so it is the only indicator). A mouse click that focuses shows no ring: a module flag is set by `keydown` and cleared by `pointerdown`. Native has no ring. |
| Disabled | Opacity 0.5, no hover, `accessibilityState.disabled`; it never starts a press. |

On native the animated view animates only `transform`; hover and focus are plain style values.

| Component | Props | Use |
| --- | --- | --- |
| `Btn` | `kind` (`quiet`, `secondary`, `accent`, `primary`, `warning`), `label`, `a11y`, `onPress`, `icon`, `iconRight`, `disabled`, `full`, `expanded` | Every labelled action. On touch, the target is at least 44 × 44 px unless the button can shrink. |
| `MoreLink` | `url`, `n` or `label` | Link to the full content. On touch, the target is at least 44 × 44 px. |
| `IconButton` | `icon`, `label`, `onPress`, `busy`, `pressed` (a toggle: filled and `aria-pressed`) | Icon-only actions |
| `PickRow` | `label`, `current`, `onPress`, `detail`, `disabled`, `leading`, `sub`, `a11y` | One choice in a Sheet list; the current one is checked and inert. `leading` is a node before the label, `sub` a muted second line, `a11y` the accessible name when it differs from `label` |
| `Banner`, `InlineError` | `text`, `onRetry` (`Banner` also takes `detail`, `retryLabel` and children) | Errors. `detail` is the cause, muted after the short message. They come in with `glide` (`useEnter` with `appear`); under reduce motion they only fade. A warning banner with children leaves the container role unset and keeps the text role on the message, so assistive tech still finds the controls inside. |
| `GhBanner` | `toast`, `onRetry` | The gh-not-signed-in banner with the copyable `gh auth login` row; `onRetry` adds **Check again** |
| `Chip` / `Pill` | `label`, `dot` (state color), `check`, `count` (tabular), `selected` | A tag, filter or status; `radius.pill`, `caption` type |
| `Segmented` | `options`, `value`, `onChange`, `a11y` | One of a few. Equal-width `tab`s in a `tablist`, selected state, an indicator that slides on `snap`. On touch each segment adds 8 px of vertical `hitSlop`, so the press target is 44 px tall; the look is the same |
| `Tabs` | `options` (`value`, `label`, `count`), `value` (or null), `onChange`, `a11y` | The board's views as underline tabs: variable-width `tab`s in a `tablist`, a 2px ink that slides on `snap`, a `CountBadge` for a count above 0. On compact the row scrolls sideways, and the chosen tab is centered in view |
| `CountBadge` | `count` | A filled caption badge that pops on `pop` when the number changes while shown |
| `Card` | `outlined` | The card surface: `surface1`, `radius.card`, a `space[3]` padding |
| `SettingGroup` | `title`, `aside`, children (rows) | A titled card (`surface1`, `radius.panel`, 1px `border`) of setting rows with hairline dividers. `type.section` title. |
| `SettingRow` | `label`, `children` (the control), `badge`, `trailing`, `error`, `note`, `inline`, `mono` | One setting: wide has a 200 px label column (280 px for every monospace row) and the control beside it, at least 52 high. Compact stacks the label above the control, except `inline` (a switch) keeps it on the label's line. A dotted label on a row with `wrapLabel` wraps only after a dot. `error` and `note` (a status line, never advice) sit under the control. |
| `Switch` | `value`, `onValueChange`, `label` | `role="switch"`. The touch target is at least 44 × 44 px. The track is 36 × 20 px and the thumb is 16 × 16 px. The track (`statusSuccess` when on) and the callback update first; the thumb moves by `translateX` on `snap` from where it is, so a second tap mid-way reverses it. Under reduce motion it lands at once. |
| `SettingInput` | `value`, `onChangeText`, `label`, `invalid`, `secure`, `mono`, `resetKey` | The text field of a row. Uncontrolled: typing never resets the cursor; a new `resetKey` shows another value. |
| `AnchoredMenu` | `anchor` (the trigger's window box), `onClose`, `label` | A menu that opens from its trigger (`menuPlacement`: below, flipped above, clamped), grows from the trigger's corner on `snap`, closes on an outside press or Escape. The close backdrop sits behind the menu, not around it. |
| `InfoTip` | `id`, `content` (`title`, `counts`, `source`, `window`, `denominator`) | A 16 px circled `i` trigger in a 24 × 24 circle (44 × 44 press target on touch via negative-margin reach, keeping the 24 × 24 layout) that opens one `surface2` definition panel anchored by `menuPlacement`. Uses the `snap` spring (instant under reduce motion) and closes on an outside press, Escape, a second press or unmount. |
| `IssueLink` | `repo`, `number`, `title`, `size` | Links `#<n>` in `linkColor` (contrast 4.5:1 or more on `surface1`) and the single-line ellipsized title (or muted `Title not loaded`) to the issue on GitHub via `open()`. Role `link`, label `#<n> <title>`, hint `Opens on GitHub`. |
| `Skeleton` | `h` (76, or 56 for a short one), `r` | The one loading block: card surface and border, static, no shimmer |
| `Empty` | `title`, `text`, `icon`, `iconColor`, children (the action) | The one empty form: optional icon, title 16/600, optional muted line, optional action |
| `Slot` | `color`, `height` | The empty column slot and the drop slot: a dashed outline, no text |
| `Sheet` | `title`, `open`, `onOpenChange` | The one way to open a host Modal; it re-provides `useUi()` |

`Chip`, `Segmented` and the other new pieces are available now; each surface issue of #285 adopts them where it rebuilds a surface.

## 2. Screens

### 2.1 Shell

Below the host header there is one toolbar and then content. The toolbar has 16/12 horizontal padding and a 1px `border` bottom divider. It has two rows: the title row (56px tall on wide, 52 on compact) and the view tabs under it.

- **Title row, left:** the brand tile, then the name of the repository the board shows in the `heading` role (20/600). With several repositories the title is a button (`Repository: owner/name. Change`, `ChevronDown` 16 muted after the name) that opens a `Sheet` titled `Repository` with a `PickRow` per configured repository, in Settings order. One sidebar summary feed supplies a neutral `CountBadge` after the name for the total Needs you count of the other repositories. Each other row shows its own count. Zero counts and counts from a failed, closed or stalled feed stay hidden. With one repository the title is plain text. The selection is the board's only repository state (7.1); the saved choice is read once when the board opens and later switches in another window do not move this one.
- **Title row, right:** the **Supervisor outbox** (9.2a) for the selected repository (wide: an outlined `Outbox` button, 32 high, with a `MessageSquare` icon and a chevron; compact: a 40px `MessageSquare` icon button), the Requests indicator (always shown, also with no requests; wide: a chip, 32 high, like the Outbox button), **Refresh** (wide, `RefreshCw` 16, icon button 32/40; while its own refresh runs, from the press until that fetch settles, the icon becomes a small `ActivityIndicator` (a still `LoaderCircle` under reduce motion); polls, deliveries and other background refetches never show it) **Machine** (`Server` 16, icon button 32/40, hit area at least 44 by 44 on touch; a `CountBadge` at its corner shows the open machine items and stays hidden at 0; its accessible name holds the count, for example `Machine, 2 open items`; when the Machine page is open it shows `surface2` fill and `aria-pressed`, and no tab is selected; 2.1.1) and **Settings** (`Settings` 16; when open it shows `surface2` fill with `foreground` color and `aria-pressed`, and no tab is selected). #299 moves the gear to the sub-bar.
- **Outbox placement:** the outbox is always here, for the selected repository; lane headers carry no chip. The toolbar shows no engine state, quota or Live updates status; the engine state is the APM view's Engine panel (9.3).
- **View tabs** (`Tabs`, 1.7): `For you 3 | Agents | Tasks | Stats | Docs | APM`, 14/500, `foregroundMuted`, the chosen one `foreground`. Each tab is 36 tall (40 on compact) and as wide as its text plus 12 padding (8 on compact). On compact the row is a horizontal scroll view with no scroll bar, so every tab, Docs included, can be reached on a 360 px phone. A switch scrolls the chosen tab to the center of the view (no animation under reduce motion), and the ink is part of the scrolled content, so it stays under its tab. A 2px `foreground` ink under the chosen tab slides to the next on `snap` (transforms only; the first placement and reduce motion land at once). The row is a `tablist`, each tab a `tab` with its selected state, and keyboard focus shows the `Press` ring. On web the chosen tab (the first when none is chosen) is the row's one Tab stop, and Left, Right, Home and End move focus and choose the tab (`tabStep`, wrapping at the ends).
- **For you count:** the Needs you total of the selected repository's For you model, less the cards you answered (the PRs to review included). It is a `CountBadge` (caption 11/600, `foreground` fill, `surface0` text, radius pill) that pops on `pop` only when the number changes while it is shown (not on mount, not when it appears from or drops to 0, never under reduce motion). Hidden at 0.
- **View switch:** the view state changes on press; the incoming view then enters with opacity and a 16px `translateX` on `flow` from the side of the chosen tab (`viewDirection`: from the right when the new tab is to the right of the old one). The settings page, which is not a tab, only fades in. Enter-only: the old view is gone at once, so a heavy board never renders twice. Under reduce motion the view lands at once.
- **Why Settings is a button, not a tab:** Settings is visited once and the boards daily, so a peer tab would give a rare action the same weight as the boards.
- **Not configured:** onboarding fills the screen (2.4.1). One reduced toolbar row stays above it. The row holds the brand mark and the Machine button only. The tabs and the repository controls stay hidden.

#### 2.1.1 Machine page

The Machine page belongs to the machine, not to a repository. It replaces the view like Settings does, in the centered `contentWidth.panel` column. It has no Back button or back header row. The title `Machine` sits at the top in the `heading` role. On the full board, press any view tab to leave the page and open that view. Press the Machine button again to return to the previous view. On the reduced toolbar with no repository, press the Machine button again to leave the page. Below the heading, the feed gate shows a skeleton while the first event is on its way, and an error with Retry when the feed failed or stalled. Three section slots follow, in this order: Decisions, Providers and Host. The Providers slot draws its own heading row: the `section` title, the tile count and, on the right, the **Profile** menu. The trigger is an outlined pill, 32 high (hit area 44), in the style of the Outbox button: the muted word **Profile**, the active profile name in `foreground` 600 and a `ChevronDown`. It opens an `AnchoredMenu` on wide and compact: one `PickRow` per profile (the active one checked), then a divider and **Run settings** with a `Settings` icon when a repository is selected. Below the heading row are the machine provider tiles from `apm.machine`. The Host slot holds `MachineHostPanel`. A repository switch keeps the page open.

The Decisions section lists the machine decisions of the feed (`feed.decisions`), each one time, in a `Group` of rows. Each row is the decision card of Needs you (9.3.1, `DecisionCard`): the same choices, recommendation mark, Details disclosure and confirm step. The row meta names the repositories that hold the card before its age. The card has the same **Start discussion** button as every Needs you card (9.3.1, `BotMessageSquare`), shown when the board can open an agent. A press calls `apm.machine.discuss` with the machine decision key and opens the agent that it returns. The session runs in an empty folder (`<state base>/discussions/machine`), not in a repository checkout. Its first message holds the question, the choices, the recommendation and the repositories that hold the decision. A second press reopens the same session (idempotency key `apm:discussion:machine:<key>:<holders>`, with the sorted `repo:id` pairs that hold the decision, so a new occurrence of the same fault opens a new session). A failure shows as an `InlineError` on the card, and the card stays open. With no decision, the section shows one muted line. An answer goes to `apm.machine.decide` with the machine decision key. It hides the card and lowers the Machine badge by one at once (`answered.answerMachine`). The card stays hidden until a feed push lists it no more, plus a 30 second grace time. If a repository refuses the answer, or none takes it, the card comes back with the reason on a line under its question (`InlineError`), as for a repository card. A machine decision shows on no repository view: For you, the repository counts and the sidebar count leave it out.

The Host slot holds `MachineHostPanel` (`testID="machine-host"`): host name, plugin version (running and on-disk when drifted), CLI version, machine engine tick summary with per-repository health, GitHub rate limit in the board time zone when present, and deduplicated host health warnings once per machine with copyable fix commands where available (`shell.machine.host.*` catalog keys, `touchBox` 44 by 44 px targets).

### 2.2 Tasks

Frames (the redesign, #291): `redesign/tasks-wide-light.png`, `redesign/tasks-wide-dark.png`, `redesign/tasks-phone-light.png`, `redesign/tasks-phone-dark.png`, and `redesign/answer-wide.png` and `redesign/answer-phone.png` for Answer.

#### 2.2.1 Columns (wide)

- Width 272, gap 16, board padding 16, scrolling horizontally. The cell keeps 4px of bleed around its cards, for the drop highlight.
- Columns have no fill. They sit on the board canvas, `surface2` in a light theme and `surface0` in a dark one, and the cards are one step up (`surface0` light, `surface1` dark; `boardSurfaces` in `client/tokens.ts`). Text on the canvas (counts, notes) is the muted color moved until it reads 4.5:1 on canvas and card (`mutedOn`).
- Each column scrolls vertically on its own, and the header stays visible.
- Header: the state icon (16, 2.2.6), the column name in the `section` role, then the count in `meta` muted, tabular. No box. In English, kit states show plain names, **Ready** (`Ready`), **In progress** (`Working`) and **In review** (`PendingReview`), and every other state keeps its label name. In `zh-CN`, kit columns keep the exact GitHub state label names (`workflow/spec/labels.md`). The label name is the tooltip and the accessibility label.
- Columns follow the board order (issue #29; `shared/contracts.ts` `boardColumns`): `Ready`, `Working`, `Blocked`, `PendingReview`, `Backlog`, `Triage`, then any other state labels in config order (first appearance across repositories). `DesignReview` has no column of its own: those issues show in `Working` (when their repository has it, judged per repository), chipped **Design**. A leading **No state** column appears only when such issues exist. It is not a drop target, because removing the state label is not a move.
- Cards stack with 8px gaps. An empty column shows a dashed `radius.card` slot with no text; loading shows two card-shaped skeletons (card surface, border, grey bars).

#### 2.2.2 Issue card

Top to bottom:

| Element | Spec |
| --- | --- |
| Container | `Card` with `board`: card surface, 1px `border`, `radius.card`, padding 12×14, gap 10. At rest flat; on web, hovered, it takes the lift shadow (1.1) and rises 1px. The container is not a control: the title link and the buttons are. |
| Title row | The state icon (16, with its state name as the accessibility label), then the title: `title` role (14/500), max 3 lines, a link (`accessibilityRole="link"`, label "Open issue #N"). |
| Tags | Only when there are any. A wrapping row, gap 6, of kit `Chip`s: **Manual** (purple family), every priority, its size (`Size M`), **Design**, **Planned** (an open issue with a current plan that no agent has taken yet, `Issue.planned`, cleared by `showPlannedTag` in `shared/chips.ts` in `Working`, `DesignReview`, `PendingReview` and on a task-breakdown parent), the stage chip (**Coding** on `Working`, **Design** on `DesignReview`, deduplicated against any `Design` mode tag), and `WaitingChip` (keeping its own tooltip, accessibility label and exit fade). The accessibility label of the static tags group also says `Planned`. No issue type, age or other labels on the card. |
| Blocked ask | On a `Blocked` card, the quoted ask under the tags (opens the Answer sheet). On wide web, the Answer sheet puts focus on the Reply field when it opens. On compact, it does not, so the phone keyboard stays closed until the user taps the field. |
| Footer row (min height 24) | One non-wrapping row at both 244 px and 272 px column widths in `en` and `zh-CN`. Shows `#188` in `meta` muted, tabular, then a right-aligned group with optional agent avatars, the quiet `Move` control (`meta`, `foregroundMuted`, 24 high, 44 × 44 px minimum target on touch, radius 6, hitSlop 4 with a pointer and at least an 8 px gap to the primary action so hit areas do not overlap, label "Move #188", switching to `Moving…` during a move), and the primary action. Overflow rule (`client/footer-fit.ts` `footerFitsAgents`): when the estimated width of `#n`, `AgentRow`, `Move`, and the primary action exceeds the card's inner width, `AgentRow` moves to its own left-aligned row above the footer so the footer stays one row. The estimate uses the wider of the `Move` and `Moving…` labels, so the placement does not change while a move runs. If the fixed controls still exceed the width, the `Move` text shrinks. The `#n` number never shrinks. Pause, Close and Take over/Hand back are rows in the Move sheet (2.2.3). `Hand back to APM` opens the Hand back sheet below when the host runs the engine. |
| Primary action (issue #191, #228) | The one emphasised control, 24 high (32 on compact within a target of at least 44 × 44 px on touch), radius 6, 12/600. **Review**, **Review design** and **Answer** (what waits on the maintainer) are filled (`foreground` fill, `surface0` text). **Ready** (Triage's) is outlined (1px `foregroundMuted`, `foreground` text). **Start now** and **Open agent** are quiet (no fill, `foreground` text at 500). Per kit state: `Ready` (no state, `Triage`, `Backlog`, or `Blocked` with nothing waiting), `Start now` (`Ready` when no live implementer run is known, via `apm.work.start`, disabled with the refusal reason in the card's waiting chip (2.2.2) and the button tooltip, from panel state and re-checked via `apm-flow admit` on press; when `admit` refuses solely because an implementer is already running, returns `alreadyRunning: true` with the live run's metadata and shows a confirmation dialog offering **Open agent** / **Cancel** — waiting with a loading state until `agentId` is ready if still `queued`/`starting`, or falling back to **Open in APM**), `Open agent` (`Working`, or `Ready` when the engine snapshot already lists an active implementer run, opening the live Paseo agent or the run in the APM panel), `Review design` (`DesignReview`), `Review` (`PendingReview`), `Answer` (`Blocked` when a blocker comment, decision, or permission waits). Custom states/workflows show no primary button. |

The state icon on the card repeats the column's, so a card still tells its state when it is read alone (a phone shows one column at a time); the stage chip tells the `Working` column's two states apart.

#### 2.2.6 State icon

`client/state-icon.ts` draws it as an inline SVG (`stateIcon`), in the family's hue (`iconColor`, at least 3:1 against canvas and card in both default themes, tested). The shape alone tells the state: **Triage** a dashed ring, **Ready** an empty ring, **In progress** a ring with a filled half (`DesignReview` too, in its magenta), **In review** a ring with three quarters filled, **Blocked** a filled disc with a bar, **Backlog** a dotted gray ring. A repository's own state, and no state, is an empty ring. On For you the columns use the same shapes: To review three quarters, Revise dashed, Working half, and the transitional approval row a dashed ring.

#### 2.2.3 Move control

1. Press Move. A host `Modal` opens titled `#214`. On compact it presents as a bottom sheet (assumed; see section 5).
2. The body lists every column in board order as full-width rows, min height 44 (48 on compact), 14/500 `foreground`.
3. The row of the card's state is `foregroundMuted`, has a trailing `Check` icon, `accessibilityState={{ selected: true, disabled: true }}`, and does nothing on press. A row the state machine does not allow from the card's state (`canMoveTo`, [states.md](../workflow/spec/states.md) section 1) is `foregroundMuted` and disabled the same way, without the check. A `DesignReview` card has no checked row: it can move to `Working`, the column it shows in (the design accepted, or feedback), though a drop on that column is no move.
4. Choosing a row closes the modal at once and runs the same optimistic move as a drop. The card lands at the tail of the target column until the server list settles the move. The card travels to its new place on `glide` (3), and the wide board scrolls sideways to the column on `flow` when it is off screen.
5. Escape, the scrim, and the host close button dismiss it. Focus returns to the Move control.

6. Below the columns, the sheet lists the work actions as labeled rows of the same size: **Pause** or **Resume**, **Close work**, and **Take over manually** or **Hand back to APM**. Each row shows only when it applies (`workControls`, and `Manual` for the last). A row does what the card control did: Pause and Resume send the request and show its toast, Close work opens the Close dialog, **Take over manually** sets `Manual`, and **Hand back to APM** opens the Hand back sheet. Choosing a row closes the modal. Pause and Resume are disabled while the request is in flight.

There is no "Cancel" row; the host close is enough.

#### 2.2.4 Drag and drop (web only)

| Phase | Visual |
| --- | --- |
| Pick up (`dragstart`) | The drag image is taken lifted: the card at scale 1.02 with the lift shadow, set synchronously in the handler (reduce motion: no scale). In the next tick the card goes back to scale 1 and drops to opacity 0.4, and stays in place (keeps the gap). We draw no image of our own. Cursor: `grab` at rest, `grabbing` while dragging. |
| Over a valid target (`dragover` on another state column the state machine allows from the card's state) | That column's cell (4px around its cards, radius 12) gets a neutral fill one step off the canvas (the canvas moved 7% towards `foreground`; `surface2` is the canvas itself in a light theme) and a 1px `accent` outline; the outline is always there, transparent, so nothing shifts. A 40px dashed 1px `accent` slot opens at the top of its list (where the card will land) on `glide`, and the cards below slide down on `glide`. The fill and outline are one layer behind the cards whose opacity springs on `snap`. The source column is never highlighted. |
| Over an invalid area, the source column, or a column the state machine does not allow | No highlight; `dropEffect` stays `none`. |
| Drop | Optimistic: the card leaves the source and appears in the target, travelling from where it was (3). The Move control stays, disabled, and its label reads `Moving…` (12 muted) in the same width until the server answers. The rest of the card is unchanged. |
| Success | Nothing extra; the card's new place is the confirmation. A background refetch reconciles order. |
| Failure | The card returns to its original column (same insert motion). Then `toast.error("Couldn't move #203. Moved back to Working.")`. The toast carries the reason when the server gives one. |
| Cancel (Esc or drop outside) | `dragend` restores opacity and clears the highlight. |

During a move, that card's Move control is disabled, so a second move cannot race the first.

#### 2.2.5 Compact

1. The column pill row sits under the toolbar: a horizontal ScrollView with 12px padding, 8px gaps and a bottom divider.
2. Each pill is 32 high (44 hit), pill radius, a card surface with a 1px `border` (so it keeps a shape on the canvas), the state icon (14), the plain column name in `body`, with the count in `meta` muted.
3. The selected pill is a `foreground` fill with `surface0` text at 600, the icon in `surface0`, and the count at 0.7 opacity.
4. The selected pill is scrolled into view on mount and on change. The selection persists per view across visits.
5. Below the row is the full-width list of the selected column on the canvas (2.2.1): padding 12, gap 8, and pull-to-refresh.
6. An empty column shows `No issues in Triage`, 13 muted, centred 48px from the top.

### 2.3 For you (formerly Reviews)

Frames: `redesign/reviews-wide-light.png`, `redesign/reviews-wide-dark.png`, `redesign/reviews-phone-light.png`, `redesign/review-sheet-wide.png`.

The columns are fixed: **To review / Revise / Working / Pending merge** (`shared/review-placement.mjs` `placePrReview`, used by `server/logic.ts`, `client/format.ts`, `workflow/lib/engine/panel.mjs`, and `workflow/lib/status.mjs`):

| Priority | Condition (keyed by repo, PR, and `headSha`) | For you group | Column |
|---|---|---|---|
| 1 | Head-SHA staleness guard: `mergeQueue` entries apply only when `entry.head === headSha` (and `stage !== "unknown"`) | — | — |
| 2 | Draft PR awaiting design acceptance (`DesignReview` / `PendingReview` / `design-review` phase); other drafts | **Needs you** / **In flight** | `review` / `working` |
| 3 | Blocked PR or blocked linked issue | **In flight** | `working` |
| 4 | Managed non-manual PR with active/queued implementer or reviewer run, binding turn/inbox, open reviewer gate (also a PR whose planned reviewers the engine has not recorded yet), red CI, merge conflict, or `Verdict:Fail` (wins over `PendingReview` and over a current approval) | **In flight** | `revise` |
| 5 | Active/queued verifier or `noVerdict` (when current head is not `Verdict:Pass`) | **In flight** | `working` |
| 6 | Accepted in `mergeQueue.prs` for current head (`merging`, `syncing` including pending CI after sync, `next`, `backing-off`, queue-eligible `held`); `holds`-only records never establish membership | **In flight** (a hold with `needsYou: true` goes to **Needs you**) | `merge` |
| 7 | Fallback without engine queue/hold data: approved on current head with non-failing checks/verdict and non-pending CI | **In flight** (**Approved**) | `merge` |
| 8 | Managed PR with pending CI or missing verdict outside the merge queue | **In flight** | `working` |
| 9 | Green checks, no conflict, passing verdict (or verdicts off), no active/queued work (`Manual` and standalone PRs preserve their review paths) | **Needs you** (To review) | `review` |

- **Needs you** renders the `needsYou` part of the server's For you model (`apm.for-you`, `shared/for-you.mjs`, [merge.md §3b](../workflow/spec/merge.md#3b-the-for-you-model)): decisions, permission requests, the PRs to review (the **To review** placement above) and `needsYou: true` holds. The client has no category rule of its own. Red CI, routine verification and automatic rework add no card and no badge count.

The verdict is the PR's `Verdict:Pass` or `Verdict:Fail` label (both at once count as fail). The workflow sets it from the verifier's trusted report and keeps it to the head commit the report names, clearing it when the head moves (`workflow/lib/verdict.mjs`), so the board reads labels only and makes no extra request. Drafts, `Blocked` and an accepted design (`DesignReview` on a ready PR) are not moved by a verdict.

The columns above decide where a PR sits. The For you view has two PR groups, and both come from the server's For you model (`apm.for-you`, `shared/for-you.mjs`). **Needs you** shows the PRs to review as PR cards (9.3.1). **In flight** shows every other open PR as one list (issue #1680, decision d-405). A PR is in one group only, so no PR shows two times. The tab shows no standalone "No pull requests" message.

**In flight** sits below Needs you. Its header has the title, the count and a chevron button on the right. The header uses the same left edge as the other headers of the view. The title is a heading (the shared `Title`), so a screen reader can go to it by heading. The chevron is a 44 × 44 button with the label "Collapse In flight" or "Expand In flight" and an expanded state. Pressing it folds the rows on `glide`, and the chevron turns on `snap`. The group is left out when it has no rows. The rows keep the server's order (`IN_FLIGHT_STAGES`): the stage closest to merge comes first. In the merge-queue stages the queue order applies, and in the other stages the PR list order applies. The order is `merging`, `syncing`, `next`, `backing-off`, `held`, `approved`, `verifying`, `pending-ci`, `queued`, `reviewing`, `coding`, `conflict`, `ci-failed`, `verify-failed`, `changes-requested`, `designing` and `blocked`. The merge-queue stages come from the merge-queue record for the current head. A merge-queue hold with `needsYou: true` is a Needs you card, not an In flight row. A code review whose verifier is queued or running shows **Verifying** until it has a verdict. An approved PR that the engine did not queue yet shows **Approved**. Examples are a PR one tick behind GitHub, an approved Manual or unmanaged PR, and every approved PR when the engine sends no queue record (rows 6 and 7).

The client adds only the maintainer's own actions to the server's list (`client/in-flight.ts` `inFlightShown`). After **Approve**, **Accept** or **Revise**, Needs you drops the PR card at once. The PR then shows in In flight with the stage of the action until the next read of the model arrives. The stand-in row comes from the dropped card (`actedCards`), not from the PR list, so it also shows while the PR list read fails. The stages are **Approved** after Approve, **Coding** after Accept and **Changes requested** after Revise. While For you shows the PR preview (below), In flight and Recently merged are not shown. For you shows no snapshot age and no Live updates line.

**Recently merged** sits below In flight, as a separate group at the same level. Its header has the same left edge, the shared `Title` as a heading, and a 44 × 44 chevron button with the label "Collapse Recently merged" or "Expand Recently merged" and an expanded state. The chevron folds the rows like the In flight chevron. The group shows 2 merged PRs, newest first. The 2 rows come from the For you model (`recentlyMerged`). The model takes them from the `merged` list of the merge-queue record.

On wide screens, the first line shows `#n` and the title at 14/600 across the row. It ends with an ellipsis if necessary. The second line shows the diff facts, the task board chips, the age and the quiet **Follow-up** button.

On compact screens, [the title](design/recently-merged.md) gets two lines at 14/20 and weight 600. It ends with an ellipsis on the second line if necessary. The facts link starts with the PR number, any recognized agent prefix and the age in muted 12/16 text. The title keeps other bracketed text. The diff facts and borderless tags follow on a new line. The **Follow-up** button has a 1 px `border` outline and a `surface0` fill. Leave 8 px between the facts link and the button. Each row has 4 px of vertical padding on each side. The title and facts have a 6 px gap. Leave 4 px between fact lines and a 1 px divider between rows.

The merge commit does not show. The diff facts are a commit icon with the commit count, a plus icon with the additions in `statusSuccess` and a minus icon with the deletions in `statusDanger`. The tags show the priority (for example `P1`), `Epic` when the closed issue is an item of an epic, and a rework mark with the count (for example `↺ 2`) when the PR had one or more rework rounds. A fact that does not exist does not show. A row with no diff data (an older engine record) shows no diff facts and no error. The title link and the metadata link share one accessible label. The label includes the full original title and names the PR, the age, the commit count, the additions, the deletions and each tag. The **Follow-up** button keeps its own PR-specific label. Press the title or the metadata to open the merged PR on GitHub. Press **Follow-up** to open **Add follow-up**. Pressing **Follow-up** does not open GitHub. The two links and the button keep keyboard focus. On touch devices each target is at least 44 by 44. The targets do not overlap. The facts link wraps on narrow screens without overlap or horizontal overflow. Below the rows, a pager has two 44 × 44 buttons: **Newer merges** and **Older merges**. **Older merges** is disabled when no older row is loaded and GitHub has no older page. **Newer merges** is disabled on the first page. **Older merges** reads the next 2 merges from GitHub (`apm.merged.page`) only when you press it. The read for the first page and the model push start no GitHub read. A failed read shows an inline error with **Retry** under the rows. The client removes duplicates by PR number, keeps the loaded pages and the current page while For you stays open, and does not reset them on a model push. When a read arrives, the view moves to the page of the first new row. A row that leaves the model stays in the list. While a read runs, both pager buttons are disabled. A PR is in In flight or in Recently merged, never in both. The group is left out when no merge is known. GitHub cannot sort by merge time. The order across the edge of two pages is therefore approximate when a PR was updated after it merged.

After the PR rows, In flight shows one row per issue with a live planner or implementer. Each repository lists **Coding** before **Planning**, then sorts by issue number, lowest first. Coding takes priority if both agents work on one issue. An open PR in either group replaces the issue row. This also applies to a temporary PR row after an action.

Each issue row shows `#n title` on line 1 and one stage chip on line 2. Press the row to open the agent. If the agent is unavailable, the row opens the issue on GitHub. The header and sidebar count both kinds of row.

An In flight PR row (`InFlightRowView`) has two lines at every width, at least 44 high, with a hairline divider. Line 1 holds the title. Line 2 holds the tag line. A row whose details add text has the expand control at its right edge. 2.3.0a gives the tag groups, the primary rule, the short terms and the details:

| Line | Element | Spec |
| --- | --- | --- |
| 1 | Title | `#231` in muted tabular text, then the title, 14/600, truncated to a single line. |
| 2 | Stage chip | The one bordered element of the line. Outlined in the stage tone, a 12 icon and the stage word at 12/600. Success: **Merging**, **Syncing**, **Next**, **Approved**. Warning: **Backing off**, **Held**, **Conflict**, **Changes requested**. Danger: **CI failed**, **Verify failed**, **Blocked**. Muted: **Verifying**, **CI running**, **Queued**, **Reviewing**, **Coding**, **Designing**. The stage word keeps its size. |
| 2 | Meta text | After the chip, one line with no wrap: the primary term first (12/600 `foreground`), then each other fact with a term as plain text (12/500 muted, tabular), in group order, joined by ` · `. The primary term truncates, and at least 48 px of it stays. Facts that do not fit collapse into a muted `+N` count. A row without facts shows the stage chip only. |
| 1–2 | Expand control | A 44 wide column at the right edge, the full height of lines 1 and 2, with a chevron. It shows when the row has a fact. It opens the details under line 2, outside the row press target, and line 2 then wraps to show every tag. |

Pressing a row opens the live agent of the PR. Without a live agent, it opens the review sheet (2.3.2). When the PR list does not have the PR, it opens the PR on GitHub. The expand control is a sibling of the row press target, so a press on it never opens the agent. The accessible label names the action, the PR, the stage word, the position and the full joined text. Rows are not draggable. Each fact shows once: the copy follows the rule in Design direction (no repeated stage word).

#### 2.3.0 In flight fact inventory

The wire row carries structured facts beside the current text. The board reads each fact without parsing English text. The board shows each fact as a tag or a short field (issue #2624). The text stays unchanged.

Card 1 is `#2610 [claude] Transfer the supervisor claim`. Card 2 is `#2609 [codex] Have the Autopilot supervisor diagnose`. The table lists each long text part, its fact class, its source line and the fact that the card keeps.

| Long text part | Fact class | Source | Card keeps |
| --- | --- | --- | --- |
| waiting for 1 of 1 reviewer (running) | reviewer wait | `workflow/lib/engine/reviews.mjs:220` `recordedHold`, `workflow/lib/engine/reviews.mjs:192` `reviewSummary` | `merge.reviewers` as `{open: 1, planned: 1, statuses: ["running"]}` |
| a maintainer approval of the current head skips them | approval hint | `workflow/lib/engine/reviews.mjs:198` `SKIP_HINT` | No fact. The hint is copy only. |
| the reviewers report and the implementer addresses their findings | clears condition | `workflow/lib/engine/merge-queue.mjs:28` `HOLDS` reviewers | `merge.clears` |
| 同步主分支 | wait kind sync | `shared/for-you.mjs:153` `waitForQueued`, `shared/for-you.mjs:137` `waitKindForInboxItem` | `wait.kind` as `sync` |
| 队列第 4 位 | queue place | `shared/for-you.mjs:153` `waitForQueued` position, `workflow/lib/engine/queue.mjs:260` admit refusal | `wait.position` as 4 |
| capacity: 5 of 5 implementer slots busy | capacity admission | `workflow/lib/engine/admit.mjs:147` `capacityGates`, `workflow/lib/engine/quota.mjs:256` is not the source | `wait.fact` as `{kind: capacity, role, busy: 5, cap: 5}`. Other fields are null. |
| the implementer has 2 event(s) waiting (review-fix, sync-main) | inbox count and kinds | `workflow/lib/engine/merge.mjs:796` `implementerHoldOf`, `workflow/lib/engine/implementers.mjs:93` `setRefusal` | `merge.inbox` as `{count: 2, kinds: ["review-fix", "sync-main"]}` |
| not sent: capacity: 5 of 5 implementer slots busy | binding refusal repeat of capacity | `workflow/lib/engine/implementers.mjs:111` `refusalText`, `workflow/lib/engine/implementers.mjs:116` `refusedEntries` | No new fact. The card keeps the capacity fact from the admission reason. This repeat adds no tag. |
| paused: codex (quota: 5-hour 91% >= 90%, resets 2026-12-30T16:50:44Z until 2026-12-30T16:50:44.000Z, by engine) | paused admission with nested quota detail | `workflow/lib/engine/admit.mjs:180` `namedProvider`, `workflow/lib/engine/admit.mjs:412` `runtimeGates` | `merge.inbox.refusal` or `wait.fact` as `{kind: paused, provider: codex, by: engine}`. Window, percent and threshold are null here. |
| quota: codex unavailable (5-hour 100% >= 90%, resets 2026-12-30T16:50:44Z) | quota admission | `workflow/lib/engine/admit.mjs:180` `namedProvider`, `workflow/lib/engine/quota.mjs:256` `quotaCheck` | `{kind: quota, provider: codex, window: 5-hour, percent, threshold, resetsAt}`. Role is set. By is null. |
| resets 2026-12-30T16:50:44Z and until 2026-12-30T16:50:44.000Z | reset time in two formats for one reset | `workflow/lib/engine/quota.mjs:256` `quotaCheck`, `workflow/lib/engine/admit.mjs:412` `runtimeGates` why | The card keeps the short `resetsAt` fact from `quotaCheck`. The long `until` text adds no second tag. |
| the implementer handles its waiting events | clears condition | `workflow/lib/engine/merge-queue.mjs:28` `HOLDS` implementer-inbox | `merge.clears` |
| 1/3, 2/3 waiting for CI, 3/3 | merge step | `workflow/lib/engine/merge-queue.mjs:290` `entryOf` step | `merge.step` and `merge.position`. The step never repeats the stage word. |
| paused: <reason> when the queue is paused | queue pause | `workflow/lib/engine/merge-queue.mjs` merge queue paused | `merge.paused` |

Repeats in card 2:

- Capacity shows two times. The admission reason shows it first. The `not sent` text repeats it. The card keeps one capacity tag from the first fact.
- Quota shows as a pause and as an unavailable reason. The pause fact keeps provider and by. The quota fact keeps provider, window, percent, threshold and resetsAt. The nested quota detail inside the pause text adds no second quota tag.
- One reset time shows in two formats. The short `resets ...Z` form is the fact. The long `until ...000Z` form adds no second time tag.

The wire keeps `why`, `clears`, `paused` and each `reasons` string unchanged. Each new field is optional. A compact row leaves out each null fact. A row from an older engine still parses.

#### 2.3.0a Grouped tags in two lines (#2796)

Status: built. The maintainer accepted the design, and `client/InFlight.tsx` and `client/in-flight.ts` build it. 2.3 describes the row. Prototype: [in-flight-tags.html](design/in-flight-tags.html).

**Problem.** Line 2 of a row wraps. It holds tags and long engine sentences (the reason, `clears when …`, the attempt and the queue pause). Each reason kind has its own sentence length. On a 390 px phone, a queued row with a capacity fact takes 3 lines, and a backing-off row takes 4 lines (the Before screenshots of the design PR). Rows of the same stage have different heights, and the maintainer must read the sentences to find the state.

**Direction.** Each row reads in one look: the stage, then the one fact that the row waits on, then quiet context. The sentences move into an expanded view of the row. Nothing leaves the row: the collapsed row shows each fact as a short term, a count or the stage chip itself, and the expanded row and the accessible label keep the full texts.

##### Text inventory

This inventory lists each explanation text that line 2 showed, now or in the past. The stage words of the chip (2.3, row table) are not explanation texts. The **Group** column names the tag group of the next section. Engine reasons come with a hold code (`merge.code`, the `HOLDS` key). The blocker table below lists each code with its reason text and its clears text.

| Text (en) | zh-CN | Source | Group |
| --- | --- | --- | --- |
| `{n}/{of}`, `{n}/{of} waiting for CI` (merge step) | `{n}/{of}`, `{n}/{of} 等待 CI` | `client/i18n/in-flight-messages.ts` `inFlight.fact.step1`–`step3`, `workflow/lib/engine/merge-queue.mjs:148`, `:164` | Merge |
| `1/3 syncing with main`, `2/3 waiting for CI on <sha>`, `3/3 merging` (step with the engine's `doing` word) | none (English only) | #1854 `client/in-flight.ts` `inFlightFacts`, removed by #2435 (no repeated stage word) | Merge |
| `retry in {minutes} m` | `{minutes} 分钟后重试` | `inFlight.fact.retryIn`, `merge.until` | Merge |
| `attempt {n} of {max}` | `第 {n} 次，共 {max} 次` | `inFlight.fact.attempt`, `merge.attempts` | Merge |
| Queue position box `2` and its label `position {n}` | `第 {n} 位` | `client/InFlight.tsx` `Position`, `inFlight.row.position` | Merge |
| Reason of a hold or a wait (free engine text, `merge.why`) | the same English text | `workflow/lib/engine/merge.mjs:130`–`164` `mergeGate`, `workflow/lib/engine/merge-queue.mjs:96`–`223`, `workflow/lib/engine/reviews.mjs:217`–`236`; each code in the blocker table | Blocker |
| Reason of a queued job (`wait.why`): `held: PR #n (<reason>)`, `capacity: B of C <role> slots busy`, `paused: <provider> (…)`, `quota: <provider> unavailable (…)`, `paused: <all>` | the same English text | `workflow/lib/engine/admit.mjs:126`, `:180`, `:224`, `:229`, `:382`; `shared/for-you.mjs:175` | Blocker when no tag covers it (`held:`), else the group of the tag that covers it |
| `clears when {clears}` | `解除条件：{clears}` | `inFlight.fact.clearsWhen`, `merge.clears` (`HOLDS` in `workflow/lib/engine/merge-queue.mjs:28`–`57`, `OUTSIDE_HOLDS` `:60`–`66`) | Blocker |
| `clears when the branch merges main without conflicts` | `合并无冲突的主分支时解除` | `inFlight.fact.conflictClears` (#2550) | Blocker |
| `paused: {reason}` (the merge queue is paused) | `已暂停：{reason}` | `inFlight.fact.paused`, `merge.paused` | Limits |
| `CI fix`, `Sync with main`, `Review`, `Review fix`, `Fix` (wait kind) | `CI 修复`, `同步主分支`, `评审`, `评审返工`, `修复` | `inFlight.fact.wait.*`, `shared/for-you.mjs` `waitForQueued`, `waitKindForInboxItem` (#2550) | Agent |
| `#{n} in queue`, `waits for the agent's next turn` | `队列第 {n} 位`, `等待 Agent 下一轮处理` | `inFlight.fact.wait.position`, `inFlight.fact.wait.inbox` (#2550) | Agent |
| `{count} waiting: {kinds}` and the engine text `the implementer has N event(s) waiting (…)` | `等待中 {count} 项：{kinds}` | `inFlight.fact.tag.inbox`, `workflow/lib/engine/merge.mjs:805` (#2638) | Agent |
| `Review {open}/{planned} · {statuses}` and `waiting for N of M reviewer(s) (…); a maintainer approval of the current head skips them` | `评审 {open}/{planned} · {statuses}` | `inFlight.fact.tag.reviewers`, `workflow/lib/engine/reviews.mjs:229` (#2638) | Review |
| `capacity {busy}/{cap} {role}` | `容量 {busy}/{cap} {role}` | `inFlight.fact.tag.capacity`, `admit.mjs:180` (#2638) | Limits |
| `{provider} {window} {percent}% · resets {time}` and the form without a time | `{provider} {window} {percent}% · {time} 恢复` | `inFlight.fact.tag.quota`, `quotaNoTime`, `workflow/lib/engine/quota.mjs:256` (#2638) | Limits |
| `paused {provider} by {by}`, `paused {provider}` | `已暂停 {provider}，操作者 {by}`, `已暂停 {provider}` | `inFlight.fact.tag.paused`, `pausedNoBy` (#2638) | Limits |
| `{provider} {window} {percent}% · resets {time} · paused by {by}` and its 3 shorter forms | `… · {time} 恢复 · {by} 暂停` and its 3 shorter forms | `inFlight.fact.tag.pausedQuota*` (#2638) | Limits |
| `{provider} recovery check`, `… · #{issue}`, `waiting for permission` | `{provider} 恢复检查`, `… · #{issue}`, `等待授权` | `inFlight.fact.tag.probe*` (#2707) | Limits |
| One joined line `a · b · c` for a row with no structured fact (`legacy`) | the same parts | `client/in-flight.ts` `inFlightFullText` (#1854, #1954, #2638) | Each part takes the group of the wire field it comes from (see Older engines) |
| Fixture texts: `the last merge attempt failed: base branch moved`, `a runtime hold on the PR or its issue`, `checks are pending`, `clears when the back-off ends` | English only | `scripts/screenshots/fixtures.ts:375`–`387` | Blocker |

The history: #1854 put the stage chip, the step and the merge facts on one truncated line. #1954 added the reason and the clears text to each stuck row. #2435 split the row into two lines. #2550 let line 2 wrap and added the Conflict and Queued reasons. #2638 turned the repeated facts into tags and the rest into short fields. #2707 added the recovery check tag. #2900 made the stage chip the one bordered element: the primary term and the facts became plain meta text, and the expand control shows only when the details add text.

##### Tag groups

Five groups cover every text. The group label shows in the expanded details.

| Group | Label (en) | Label (zh-CN) | Fact classes |
| --- | --- | --- | --- |
| Blocker | Blocker | 阻塞 | `reason`, `clears` |
| Merge | Merge | 合并 | `step`, `retry`, `attempt`, the queue position of a **Next** row |
| Review | Review | 评审 | `reviewers` |
| Agent | Agent | Agent | `waitKind`, `queuePosition`, `inbox` |
| Limits | Limits | 限额 | `capacity`, `quota`, `paused`, `probe`, `queuePause` |

Each fact class is in exactly one group. The `legacy` class leaves the client (see Older engines). The approval hint (`a maintainer approval of the current head skips them`) has no fact of its own. It stays a part of the Review detail text, as in 2.3.0.

**Short terms.** A collapsed tag shows a short term. The full text goes to the details.

| Fact | Short term (en) | Short term (zh-CN) | The details add |
| --- | --- | --- | --- |
| `step` | `1/3`, `2/3 CI`, `3/3` | `1/3`, `2/3 CI`, `3/3` | `2/3 waiting for CI` |
| `retry` | `retry 4 m` | `4 分钟后重试` | the full back-off time |
| `attempt` | `try 2/5` | `第 2/5 次` | `attempt 2 of 5` |
| queue position (**Next**) | `#2` | `#2` | `position 2` |
| `waitKind` | `CI fix`, `Sync`, `Review`, `Review fix`, `Fix` | `CI 修复`, `同步`, `评审`, `评审返工`, `修复` | `Sync with main` |
| `queuePosition` | `#3 in queue`, `next turn` | `队列第 3 位`, `下一轮` | `waits for the agent's next turn` |
| `inbox` | `2 events` | `2 项待办` | the kinds and the refusal text |
| `reviewers` | `review 1/1` | `评审 1/1` | the statuses and the engine text with the approval hint |
| `capacity` | `slots 5/5` | `名额 5/5` | `capacity: 5 of 5 implementer slots busy` |
| `quota` | `codex 91%` | `codex 91%` | the window, the threshold and the reset time in the report time zone |
| `paused` | `codex paused` | `codex 已暂停` | who paused it and the nested quota text |
| `paused` with `quota` (one provider) | `codex paused 91%` | `codex 已暂停 91%` | the window, the reset time and who paused it |
| `probe` | `codex check`, `codex permission` | `codex 检查`, `codex 待授权` | the probe issue and the engine text |
| `queuePause` | `queue paused` | `队列已暂停` | the pause reason |
| `reason` | the blocker term of its code (table below), or `reason` | the blocker term, or `原因` | the reason text |
| `clears` | no tag | no tag | `clears when …` under the reason |

**Blocker terms.** The term comes from the hold code, not from the English text, so the client parses no text. A code whose term repeats the stage word shows no term (the stage chip already says it). Such codes are marked *stage*.

| Code | Reason text (source) | Clears text (`HOLDS`) | Term (en) | Term (zh-CN) |
| --- | --- | --- | --- | --- |
| `no-head` | `no head` (`merge.mjs:130`) | a head commit on the PR | `no head` | `无提交` |
| `draft` | `draft` (`merge.mjs:131`) | the maintainer marks the PR ready for review | `draft` | `草稿` |
| `fork` | `a fork's PR` (`merge.mjs:132`) | nothing: a fork's PR is merged by hand | `fork` | `复刻` |
| `base` | `targets X, not Y` (`merge.mjs:133`) | the PR targets the default branch | `other base` | `目标分支不同` |
| `blocked` | `Blocked` (`merge.mjs:136`) | the maintainer answers the blocker | *stage* | *stage* |
| `working` | `still Working` (`merge.mjs:137`), outside and Manual texts (`merge-queue.mjs:65`–`66`) | the implementer hands over | `agent working` | `Agent 工作中` |
| `conflicting` | `conflicting`, `conflicting: sync-main sent`, `conflicting: sync-main waiting; …` (`merge-queue.mjs:96`–`99`) | the implementer merges the default branch in and pushes | *stage* | *stage* |
| `no-approval` | `no maintainer approval of head X`, `approved older commit X; needs approval on head Y` (`merge.mjs:141`, `merge-queue.mjs:210`) | a maintainer approves this head | `needs approval` | `待批准` |
| `reviewers` | the reviewer texts (`reviews.mjs:217`–`236`) | the reviewers report and the implementer addresses their findings | the `reviewers` tag, else `reviewers` | the `reviewers` tag, else `评审者` |
| `no-verdict` | `no verifier verdict on head X yet …` (`merge.mjs:158`, `merge-queue.mjs:134`) | the verifier is started and reports on this head | `no verdict` | `无验证结论` |
| `later-words` | `<login> wrote after approving head X: …` (`merge.mjs:146`) | the implementer answers the maintainer's words | `new comment` | `新评论` |
| `verifier-fail` | `the verifier failed head X` (`merge.mjs:150`) | the implementer pushes a fix | *stage* | *stage* |
| `verifier-mismatch` | the mismatch reason (`merge-queue.mjs:127`) | the verifier mismatch stall is resolved and the current head is verified | `verdict mismatch` | `结论不符` |
| `verifier-needs-user` | `the verifier asked the maintainer` (`merge.mjs:153`) | the maintainer answers the verifier | `verifier asks` | `验证者提问` |
| `checks-red` | `checks failed on head X` (`merge.mjs:160`) | the implementer fixes the checks | *stage* | *stage* |
| `checks-pending` | `checks pending` (`merge.mjs:161`) | the checks finish | `checks running` (*stage* on **CI running**) | `检查运行中` |
| `no-checks` | `no checks yet on head X` (`merge.mjs:164`) | the checks register (or the grace period ends) | `no checks yet` | `暂无检查` |
| `runtime-hold` | `a runtime hold on the PR or its issue` (`merge-queue.mjs:221`) | the maintainer lifts the hold | `hold` | `人工挂起` |
| `paused` | the pause text (`merge-queue.mjs:222`) | dispatch resumes | `dispatch paused` | `派发已暂停` |
| `implementer-turn` | `the implementer is in a <kind> turn` (`merge.mjs:800`) | the implementer's turn ends | `agent turn` | `Agent 处理中` |
| `implementer-inbox` | `the implementer has N event(s) waiting (…)` (`merge.mjs:805`) | the implementer handles its waiting events | the `inbox` tag, else `agent inbox` | the `inbox` tag, else `Agent 待办` |
| `implementer-needs-user` | `waiting on maintainer decision d-N for issue #n` (`merge.mjs:802`) | the maintainer answers the implementer's question | `needs answer` | `待答复` |
| `implementer-waiting` | the wait text | the implementer's wait condition is met or lifted | `agent waits` | `Agent 等待中` |
| `implementer-paused` | the pause text | the maintainer resumes the implementer | `agent paused` | `Agent 已暂停` |
| `verifier-running` | `the verifier is still checking head X` (`merge-queue.mjs:125`, `:220`) | the verifier reports | *stage* (**Verifying**) | *stage* |
| `backoff` | `the merge failed: <error>` (`merge-queue.mjs:169`) | the back-off ends and the merge is tried again | *stage* (the `retry` tag is the term) | *stage* |
| `refused` | `GitHub refused …` (`merge-queue.mjs:197`–`200`) | the branch is updated and the new head approved | `refused` | `被拒` |
| `freshness-unknown` | `cannot tell whether head X is behind …` (`merge-queue.mjs:172`) | GitHub answers the compare of the head with the default branch | `freshness unknown` | `新旧未知` |
| `syncing` | the syncing texts (`merge-queue.mjs:153`–`157`) | GitHub merges the default branch into the branch and the checks pass on the new head | *stage* (the `step` tag is the term) | *stage* |
| none (older engine, or a queued job) | any reason text | any clears text | `reason` | `原因` |

##### Primary and secondary

- **Primary.** The one fact that the row waits on now. A row shows at most one primary tag, and some rows show none.
- **Secondary.** Every other fact: context that the maintainer reads only when the primary is not enough.

**The rule.** The first match in this list is the primary:

1. A moving stage (**Merging**, **Syncing**) takes its `step`. **Next** takes its queue position. **Backing off** takes its `retry`.
2. A `paused` fact (a provider pause, or a pause with quota), then a `queuePause`.
3. A `probe` fact, then a `quota` fact.
4. A `capacity` fact.
5. The blocker term of `merge.code`, when the code is not *stage* and has a term. For `reviewers` and `implementer-inbox`, the `reviewers` or `inbox` tag is the term.
6. On **Queued**, the `queuePosition` fact.
7. Else no primary.

A `reason` without a code (an older engine, or a queued job whose reason no tag covers) is never primary. It shows as the secondary tag `reason`.

**The stage chip and the primary term.** The stage chip is the only bordered element of line 2. It keeps its outline in the stage tone, its icon and its stage word. It is 24 high, radius `radius.control - space[1]`, padding `space[2]`, gap `space[1]`. The primary term is plain meta text after the chip: the first meta item, 12/600 in `foreground`, so it reads before the muted facts. Thus the tone says how the row is, and the term says why. The stage word and the term never repeat each other (the *stage* codes above). The chip and the primary term are one unit for the fit (see Measure).

**Secondary facts.** Each other fact with a term is plain meta text with no border, no tone and no icon: 12/500 in `foregroundMuted`, tabular. The meta items follow the chip in order and are joined by ` · `. The `reason` term is plain meta text too. It is not a control, because the row press target already holds it. The expand control and the row label give its full text. The `+N` count is muted meta text of the same kind.

**Order.** Line 2 shows the stage chip, the primary term, then the secondary facts in group order: Merge, Review, Agent, Limits, Blocker. Inside a group the order is the order of the fact builder.

##### Collapsed row

The row has two lines at every width, like the Recently merged row:

| Line | Element | Spec |
| --- | --- | --- |
| 1 | Title | Unchanged: `#231` muted tabular, then the title, 14/600, one line. |
| 2 | Tag line | One line, no wrap, 24 high. The stage chip, the primary term, then the secondary facts as meta text with a `space[1]` gap. |
| 1–2 | Expand control | A 44 wide column at the right edge of the row, the full height of lines 1 and 2 (below). |

The row is 64 high on a phone: `space[2]` padding, 20, `space[1]`, 24, `space[2]`. The text column has `space[4]` on the left and ends at the expand control.

**Overflow.** The secondary facts fill the line in order. When a fact does not fit, it and every fact after it collapse into a count `+N`, with the look of a secondary fact (muted meta text). The count takes the last place. When the chip with its primary term is wider than the line, the primary term truncates with an ellipsis (at least 48 px of term stays), and the count still shows. The count is not a control. It has no accessible name of its own, because the row label holds every fact.

**Measure.** The build measures the tags one time on hidden copies, as `client/footer-fit.ts` measures the review sheet footer. A hidden row (absolute, `opacity: 0`, `pointerEvents: "none"`, hidden from screen readers) draws the stage chip with its primary term as one unit, every secondary fact as meta text and a `+9` count on one line without wrap. `onLayout` gives each width. The visible line gives its width with `onLayout`. A pure function in `client/in-flight.ts` (`fitTags({ line, chip, floor, tags, more, gap })`) returns how many tags show and the width of the chip. `chip` is the width of the unit (chip, gap and primary term). `floor` is the unit width with 48 px of primary term. The visible layout never changes the hidden copies, so no measure loop can occur. The hidden copies have a key made of the board language, the stage and the terms. They measure again only when that key changes. A width from an older key does not count. Until the first measure, the line shows the stage chip and the tags on one line and clips the rest, so the row never wraps for one frame.

##### Expand control

- **Name.** `In flight row › Show or hide details`. It is a `Press` with `accessibilityRole="button"`, `aria-expanded` and `accessibilityState={{ expanded }}`. Its label stays the same in both states: `Details of PR #231` (zh-CN `PR #231 的详情`). The expanded state alone tells a screen reader whether the details are open, as in the WAI-ARIA disclosure pattern. When the row is open, `aria-controls` names the details (their `nativeID`).
- **Look.** `ChevronDown` at 16 in `foregroundMuted`, centered in a 44 × 44 box. The box is centered on the height of lines 1 and 2.
- **Target.** The control is a sibling of the row press target (`In flight row › Open agent, review or GitHub`), not a child. The top of the row is a horizontal container: the press target takes the rest of the width, and the control takes the 44 px column at the right, the full height of lines 1 and 2. The two targets touch but do not overlap. A press on the control never opens the agent.
- **When.** The control shows only when the details add text that the collapsed row does not show (`inFlightHasMore` in `client/in-flight.ts`). That is the case when a fact has no term (`clears`), when the full text of a fact (`detail ?? label`) is not its term, or when the line hides facts behind `+N`. The hidden count comes from the fit of the closed line at its real width, so an open row keeps its control. While the hidden copies measure again (a term or the language changed), the row keeps the last measured count. A capacity fact always has a longer full text than its term (`slots 2/2`), so its row has the control. In all other cases, such as a Queued row with a wait kind and a queue place, or a merging row with its step, the row has no control, and its text column ends `space[4]` from the right edge. A row whose width sits between the fit with and without the control keeps the state that it had.
- **Focus and reading order.** The row press target comes first, then the control, then the details of an open row, then the next row. The details hold no control.
- **State.** Each row starts collapsed. The In flight group keeps the open rows by key while the view is mounted. A new model push keeps the state. A row that leaves the list forgets it.

##### Expanded row

- Line 2 wraps. Every tag shows, and the count tag leaves.
- The details are a region below the horizontal container, outside the row press target. They have `space[4]` on the left and the right and `space[2]` at the bottom. The press target keeps its `space[2]` bottom padding, so a `space[2]` gap stays between line 2 and the details. A screen reader reads the details after the control, and a tap on them opens nothing. The details show one line for each group that has a fact, in the order Blocker, Merge, Review, Agent, Limits. Each line is the group label (12/600 `foregroundMuted`, in a column 56 wide) and the full texts of the group (12/400 `foreground`, tabular, wrapping, joined by ` · `). The Blocker line shows the reason text when no tag covers it. Under it, a second line shows `clears when …` in `foregroundMuted`. When a tag covers the reason (for example `review 1/1`), the Blocker line shows only the clears text.
- The times in the details use the report time zone (`whenText`), as the tags do today.
- A second press on the same control collapses the row. A press on the title or the tag line still opens the agent, the review sheet or GitHub.
- The accessible label of the row press target is unchanged: the action, the PR, the stage word, the position and the full joined text.

**Motion.** `oil-motion-effect` springs from `client/motion-tokens.ts`:

| Trigger | Motion | Reduced motion |
| --- | --- | --- |
| Show details | The chevron turns 0° to 180° on `snap`. The details enter with `useEnter` on `glide`: opacity 0 to 1 and a 4 px move down. | The chevron flips at once. The details fade in on `glide`, with no move. |
| Hide details | The chevron turns back on `snap`. The details leave on the exit curve in 60–70% of the entry time. | The chevron flips at once. The details fade out. |
| Tag line wraps or returns to one line | At once, in the same frame as the details. | The same. |
| Press the control | The kit press scale to .97 on `snap`. | No scale. |

The rows below the open row move at once. React Native has no cheap height spring, and the group fold (2.3) uses the same rule.

##### Wide layout

The wide row uses the same layout. This changes the wide row in 3 ways:

1. The reason, `clears when …`, the attempt and the queue pause leave line 2. The blocker term, the attempt tag and the `queue paused` tag replace them. The texts move into the details.
2. Line 2 does not wrap. More tags fit on a wide row, so the count tag shows less often.
3. The row gets the expand control at its right edge.

The title line, the stage chip, the press target, the divider and the order of the rows stay the same.

##### Other rows

- **Issue row** (**Coding**, **Planning**). Collapsed: the stage chip only, with no primary and no expand control. Expanded: not available. The row is the same as today.
- **Stand-in row** after Approve, Accept or Revise. It has no facts, so it looks like an issue row.
- **Older engines.** A row without `merge.code` and without structured facts still renders. The build drops the `legacy` fact class: the builder reads each part from its wire field (`merge.step`, `merge.until`, `merge.why`, `merge.clears`, `merge.attempts`, `merge.paused`, `wait.kind`, `wait.position`, `wait.why`). It parses no English text, because the field tells the class. Collapsed: the stage chip, the Merge tags, and the `reason` tag when a reason is present. A moving stage keeps its `step` or `retry` as the primary. Expanded: the Blocker line holds the reason and its clears text, as for a new engine.

##### Build

- `client/in-flight.ts`: the `IN_FLIGHT_GROUP` map from class to group. `inFlightFacts` gives each fact its class, its full text and its short term. `primaryOf(stage, facts, code)` applies the rule above. `inFlightTags` returns the primary fact and the secondary facts in group order. `inFlightDetails` returns one detail line for each group. `blockerTerm(code, stage, t)` gives the blocker term. `fitTags` gives the overflow.
- `client/InFlight.tsx`: `Row` holds a horizontal container with the press target and `ExpandControl`, then `DetailLines` below it, outside the press target. `TagLine` measures and fits the meta items and reports the closed hidden count to `Row`. `ChipUnit` holds the stage chip and the primary term. `StageChip` is the one bordered element. `useOpenRows` keeps the open rows by key.
- The catalogs `client/i18n/in-flight-messages.ts` and `client/i18n/zh-CN/for-you.ts` have the group labels (`inFlight.group.*`), the short terms (`inFlight.term.*`), the blocker terms (`inFlight.blocker.*`), the count tag (`inFlight.more`) and the control label (`inFlight.row.details`).
- `test/in-flight.test.ts` checks that each fact class maps to one group, that a row has at most one primary tag, the primary rule for each stage, the short terms of card 2 in en and zh-CN, the blocker terms, the details and the overflow of `fitTags`.
- The feature map lists `In flight row › Show or hide details` in the live map.

Above In flight sits **Needs you**: its heading with the total, the filter row and the cards. When the model loaded with no error and nothing needs you, Needs you is one line: a check and `Nothing needs you`.

**PR preview.** The full PR list waits for the `gh` login and the repository config. Until it answers, and while a read of it has failed, For you shows the engine's local snapshot in the list area (`PrPreviewList` in `client/ReviewBoard.tsx`, `apm.prs.preview`). A muted caption names the snapshot age (`Local snapshot from 3m ago. Links open GitHub.`). Each PR is one link row (44 tall, `#n  title`, a `link` role) that opens GitHub. The rows have no agent, checks, verifier or action columns, and they never open the review sheet. An empty snapshot says "No open pull requests in the snapshot". `prsView` in `client/repo-scope.ts` decides what shows: the full list when it read without error, else the preview of the selected repository, else a skeleton while loading. A failed list read, a failed login read or an error entry of the repository puts the preview in place of the PR rows, and the error banner with **Retry** stays above them. A successful read of the selected repository replaces the preview, also when it is empty. **Retry** reads the login, the list (with a fresh config read), and the preview again. A configured board opens when the login read fails (`boardGate`), so For you is reachable. **Kept PR list.** Before the preview, For you shows the last good PR list of an earlier session (docs/board.md "Kept reads"). `prsView` then returns the kind `kept`: the rows show, and a muted line says `Old data from 3m ago` (`client/KeptMark.tsx`). The review sheet opens on a kept row to read, with no **Approve**, **Accept**, **Request changes** or approve comment. A failed read keeps the rows and shows the error banner with **Retry**. The first fresh answer for the repository removes the line and brings the actions back. Tasks, Agents, Stats, Docs and Supervisor today use the same line over their own kept data.

**Issue preview (Tasks).** Tasks follows the same rule with `issuesView` in `client/repo-scope.ts` and `apm.issues.preview`. Until `apm.issues` answers, and while a read of it has failed or reports an error of the repository, `TaskBoard` draws the snapshot cards in their columns. A muted caption above the columns names the age (`Local snapshot from 3m ago. Actions return when GitHub answers.`). The cards are read-only (`readOnly` on `IssueCard`): the card is not draggable, and **Move**, the primary button and the blocked preview are not drawn. The title link opens GitHub. Drag and drop, the Move sheet, the block dialog and the blocked sheet wait for the full list, and a sheet that is open closes when the board goes back to the preview. The error banner and **Retry** stay above the cards. **Retry** sends `fresh: true` (the config is read again, and a failed config read is forgotten) and reads the preview again. The preview leaves the screen after 15 minutes.

**About cache and Refresh.** Opening About does not clear the server caches: the workflow files and the issue formats answer from their 60-second caches. **Refresh** (`About › Refresh`, and the toolbar Refresh on Settings and About) sends `fresh: true`. It reads the workflow files first. The diagnostics, the issue formats and the repository values follow, so GitHub is asked once for the workflow files.

#### 2.3.0b Tag tiers on Needs you cards (#2894)

Each fact shows one time on a Needs you card. The title line holds the title and up to two tags. The tags follow three tiers. Every Needs you card type uses them: the PR, merge-hold, question, decision, intake, permission, follow-up, missing-permission and handled cards.

1. **Status** (needs a look): an icon and a colored label, in weight 600. It is the only tier with color. Today it is the supervisor status of the card (9.3.1). It comes first in the title line (`RowText` draws `statusTag` before `tag`).
2. **Category**: plain muted text in weight 400, with no pill. It shows only when the row icon does not already name the category. The PR icon names a PR, so a PR row and a merge-hold row show no category tag (`showsCategoryTag` in `client/needs-you.ts`). The **PRs** filter chip still says "PR".
3. **Facts** (reason, issue, age): the meta line, in plain muted text.

A PR row and a merge-hold row start the title with `#<n> <title>`, or `#<n>` when the PR has no title. The title has no `PR` word and no state prefix. The held reason, the approval of the current head (or a stale approval) and the linked issue show in the meta line of a merge-hold row (`holdTitle` and `holdMeta` in `shared/panel.ts`).

A PR row whose supervisor status is **Handled** (the supervisor approved the PR) shows the tier 1 label **Approved** in place of **Handled**. It shows no **Review** button and no `Awaiting approval` reason. A quiet **Open** button opens the review sheet (2.3.2). The Escalated and Failed rows keep the 1 px border of the tag and the 3 px left bar (9.3).

#### 2.3.1 PR row

The In flight row (2.3) replaced the PR list row and its header row (Pull request, Agent, Checks, Verifier, Updated). The agent, the checks and the verifier show in the review sheet (2.3.2).

Each block of For you (Needs you, In flight, Recently merged and Supervisor today) starts `space[3]` below the block above it.

The state-label pill shows in the sheet for a PR in In flight, and for a PR in To review when the label is not `PendingReview` or `DesignReview`.

#### 2.3.1a Former PR card

| Element | Spec |
| --- | --- |
| Container | Same as the issue card. |
| Title | 14/500, max 3 lines, link to the PR. |
| Meta line 1 | `#231 · dev-bot · 2h`, 12/500 muted, tabular. |
| Meta line 2 | Stage chip, then "Your PR" and "You requested changes" (To review only) as 12/500 muted text, then the state-label pill, then checks. The stage chip says what the PR waits on or what is being done: **Code review** / **Design review** in To review, **Coding** / **Designing** (draft) in Working for a PR with a state label other than the repository's blocked label (`Blocked` by default, whose pill says it), **Draft** for an unlabeled draft and no chip for an unlabeled open PR, **Waiting on maintainer** for a blocked PR, none in Pending merge (the engine merges an approved head). It is outlined (1px `border`, no fill), radius 4, padding 0×6, 12/600 `foreground`, so it reads before the muted pill. After the stage chip, a code review (not a draft) in To review or Revise shows its verdict as a shield icon at 16, `ShieldCheck` in `statusSuccess` ("Verification passed"), `ShieldX` in `statusDanger` ("Verification failed") or `Shield` in `foregroundMuted` ("No verdict"), and no shield in a repository that lists no verdict labels; the quoted words are its accessible label (role image) and hover text, so the verdict never relies on color alone. The state-label pill shows in Working and Revise (still `PendingReview`, or `Working` once an agent revises it), and in To review when the label is not `PendingReview` or `DesignReview` (a revised PR still labeled `Working`); elsewhere the column already says it; it takes the chip and muted tones of its own state, not the column's (a revised PR in To review still reads as Working), else `surface2`, radius 4, padding 0×6, 12/500 muted. Checks are an icon at 14 plus a word at 12/500 in the status color: `CircleCheck` + "Checks passed" (`statusSuccess`), `CircleX` + "Checks failed" (`statusDanger`), `CircleDashed` + "Checks running" (`statusWarning`). With no checks the element is omitted, and the line too if both parts are absent. |
| Actions row | (Replaced by the row action and the review sheet.) Right-aligned, gap 8. **Summary** is a quiet button: 13/500 muted, `ChevronDown`/`ChevronUp` 14, `aria-expanded`. **Approve** is secondary: `surface2` fill, 13/600 `foreground`, `Check` 14, height 32 (44 touch), radius 6. In To review the action is **Approve** on a code review and **Accept** on a design review, with the same style. Revise, Working and Pending merge cards show only Summary. |
| Summary | Inline below the actions (2.3.3). |

#### 2.3.2 Review sheet and approve in two steps

The review sheet (the kit `Sheet`) holds everything the old card did. Its title is the PR title and reference. Top to bottom: the agents, author and age, the Manual badge, stage chip, "Your PR", "You requested changes" and the state pill; a facts box (**Checks**, **Verifier** and **Changes**, each with its icon and word; **Checks** and **Verifier** are left out when the PR has no checks or no verdict); the summary (2.3.3). Below them, outside the scroll area, is a footer pinned to the bottom of the sheet at every width and in both themes: the failure error with Retry, the no-verdict notice, and the actions. The actions are two groups in one row. The left group is **Take over manually** / **Hand back to APM** and **Open on GitHub**, both `quiet` with their icons (`Hand`, `ExternalLink`). The decision group is at the right edge: **Revise** (`secondary`, `MessageSquare`) then **Approve** or **Accept** (`accent`, `Check`), the only filled button and always last, on your own PRs and on other PRs. During a confirm or a pending action the same button takes `confirmKind` (`accent` or `warning`) and the fill family does not change at the press. The decision group is **Cancel** and the confirm button, the pending label, or **Cancel** and **Send** while the Revise box is open. It never wraps. The measured width of the footer (`onLayout`, `client/footer-fit.ts`) picks the layout, never the window `compact` flag. Both groups are measured on hidden copies, so the layout that is drawn does not change the measures and the footer does not switch back and forth. When the row does not fit, the footer changes in this order: (1) the left buttons show their icon only, each with its accessible name and a web tooltip (`title`) that holds its label; (2) if the icon-only row does not fit either, the left group moves to its own line above the decision group, and **Revise** and **Approve** share the full width equally. The left group is hidden while a confirm, a pending action or the Revise box shows. **Hand back to APM**, like the task card's **Hand back**, opens the **Hand back** sheet (a kit `Sheet`, built like the Close dialog): a **Missing** list when the check found evidence missing, an `Agent ID` field with the suggested agents as selectable chips above it, an inline error line for a refusal, and **Cancel** with **Hand back** (**Hand back anyway** while evidence is missing). With no engine on the host it removes `Manual` at once. The **Needs you** hand-back card has the title `#<n> <title> · Hand back` and, under its question, the last refused agent ID's reason as an inline error line. The content scrolls above it and the footer's top divider keeps it from covering the last lines, so confirming and retrying never need a scroll. The kit `Sheet` takes this as its optional `footer` (`Modal.Content scrollable={false}` with its own `ScrollView`); a sheet without one scrolls as before. The host gives a bounded body a fixed height (85% of the window on wide), so a short summary leaves empty space above the footer; that is accepted, the footer stays where the eye expects it. The body pads itself, since the footer divider runs edge to edge. It reads from the live list, so it follows the PR while open. Retry, the stale-head errors and the 5s auto-cancel below work as they did on the card; the confirm notice and button label grow from the pressed button on `glide`. On success the toast is the one message naming the result and the sheet closes at once; the lists refetch immediately.

1. **Approve** pins the 7-character head SHA (from `pr.headSha`, or `summary.headSha` when loaded) and enters the confirm state without sending a GitHub write. Summary is replaced by a quiet **Cancel**:
   - **Verification passed**, repositories with verdicts disabled (`pr.verdict === null`), and draft design **Accept**: the same button takes `accent` fill and `accentForeground` text, with label `Approve 3f9c1e2` (or `Comment /approve` on your own PRs). Accessible label: "Approve PR #231 at commit 3f9c1e2" (or "Comment /approve on your PR #231 at commit 3f9c1e2").
   - **No verdict** on a code PR (`!pr.draft && pr.verdict === "none"`): a warning callout (`surface2`, 1px `statusWarning` outline, `TriangleAlert` 14 in `statusWarning`, `accessibilityRole="alert"`) appears above the actions row with "No verifier verdict for this commit" and the pinned short commit SHA (`Commit 3f9c1e2`, or `Comments /approve on commit 3f9c1e2` on your own PRs). The confirm button takes the warning style (`surface2` fill, 1px `statusWarning` outline, `statusWarning` text) with label **Approve anyway** and accessible label "Approve anyway: PR #231 at commit 3f9c1e2 (no verifier verdict)" (or "Approve anyway: comment /approve on your PR #231 at commit 3f9c1e2 (no verifier verdict)").
   - Focus stays on the button, so keyboard users press Enter twice.
2. Press again to submit. On the standard accent confirmation, Cancel or 5s without a second press returns to step 0 with no message; the missing-verdict warning confirmation stays open until you press Cancel or Approve anyway so it does not disappear while reading.
3. **Submitting**: label `Approving…`, disabled at opacity 0.5. Cancel is hidden.
4. **Success**: `toast.show("Approved #231", { variant: "success" })`. The sheet stays open and shows the Approved stamp (2.3.2a) in place of **Approve** and **Revise**, until you close it. A design **Accept** keeps its old behavior: the sheet closes. In flight lists the PR with the **Approved** chip at once. After the engine queues the head, the chip shows the merge-queue stage (**Next**, **Syncing**, **Merging** and so on).
5. **Head changed** (server refuses a stale SHA): the button returns to Approve. An inline error appears under meta line 2 in `statusDanger` 12 with `AlertCircle`: "New commits since you looked. Not approved." The summary query is invalidated so the next look shows the new head.
6. **Other failure**: the same inline error with the server message, plus Retry in the same row.

**Accept** on a design review works the same way: confirm label `Accept 3f9c1e2`, submitting `Accepting…`, success toast "Accepted #231, now ready for review", then the refetch moves it to Working (Coding). It marks the draft Ready for review (`gh pr ready`), refused if the PR is not open, not labeled `DesignReview` or `PendingReview`, its newest agent phase marker is not `apm:design-review` (only then does the conversion start the implementation), or its head moved ("New commits since you looked. Not accepted."). `gh pr ready` takes no commit, so the server reads the head again afterwards and puts the PR back to draft if a push slipped in. A PR that is already Ready for review is refused ("#231 is already ready for review."), so Accept never relabels a code review. When such a PR still carries `DesignReview`, the refusal says the design was accepted already and waits for the agent's handover or for your approval; the one exception is an accepted design whose label move failed (still labeled, newest marker still `apm:design-review`), where only the label moves. Then it moves the PR's state label to `Working`, since the accepted design is implemented next, trying twice: after the refetch the accepted PR is in Working and has no Accept to retry with. If both tries fail, the error says to move the label to `Working` on GitHub. Retry, where the card still shows it, repeats the action and commit that were confirmed (here Accept, a label-only move), never Approve. Accessible label: "Accept design PR #231 at commit 3f9c1e2". It is offered on my own drafts too.

**Revise** sends a PR back. It sits in the footer next to Approve or Accept on a PR in To review that is not yours (`secondary`, `MessageSquare`). Pressing it replaces the actions row with a multi-line message box (the kit `Multiline`, no label or helper text) and **Cancel** (quiet, writes nothing) and **Send** (`primary`, disabled while the text is blank). Send posts a GitHub **Request changes** review with the text, pinned to the head the sheet showed (the same stale-head refusal as Approve), through your own `gh` login; the engine reads it as feedback and starts a revise turn, so the board never messages an agent. The PR moves to In flight with the **Changes requested** chip at once and the sheet stays open: the button reads `Sending…`, and the footer shows the sent message once, with no toast. A refusal (new commits, a merged or closed PR with GitHub's own message) puts the PR back in To review, and the footer keeps the error with Retry, which resends the same message as a Request changes review, never an Approve. Not offered on your own PRs, on a PR already approved at its head (Pending merge) or outside To review.

#### 2.3.2a Approved stamp (#2896)

An approved PR shows a stamp: a large, tilted seal with the word **Approved** and, under it, a small line **by `<login>`**. It sits behind the content of a Needs you PR row, an In flight row and the review sheet. It replaces no text: the **Review** button, the stage chip and the sheet content stay.

**Surfaces.**

- **Needs you PR row** with supervisor status **Handled**. The line reads **by supervisor** until the snapshot has the approver login from the merge-queue record. The quiet **Open** button (2.3.0b) stays.
- **In flight row** approved at the current head. The stages are `approved`, `next`, `syncing`, `merging` and `backing-off`, and a `held` row whose record has `approvedHead` equal to the head. The stages `ci-failed`, `conflict`, `verify-failed`, `changes-requested` and `blocked` show no stamp.
- **Review sheet** of a PR approved at its head. After a confirmed **Approve** or own-PR approve comment, the sheet stays open. While the request runs, the footer keeps the disabled **Approving…** button. When the server accepts the approve, the stamp replaces the **Approve** and **Revise** buttons. Focus moves to the stamp box, which is a polite live region with the label **Approved by `<login>`**. A refusal shows its error with **Retry** and no stamp. A second press cannot send a second approve. A design **Accept** keeps its behavior and closes the sheet. When the sheet opens on a PR that is already approved, the stamp shows at rest. A stamp that comes only from the server fact (a supervisor approval) does not hide **Approve** and **Revise**: the buttons follow the normal rules for the PR.

**Stale rule.** The server sets the fact `approval: { by, via, head }` on a row only while the approval holds at the current head (`approvedHead` equals `headSha`, `shared/for-you.mjs`). The stage rule comes first: a head-matched record on a `ci-failed`, `conflict` or `blocked` row gives no fact. A Needs you PR item has the fact only when the supervisor handled it. The review sheet uses the fact only when `head` equals the head it shows. A new commit removes the stamp. The field is optional, so a feed of an older engine parses and shows no stamp.

**Who approved.** `by` is the login and `via` is `maintainer` or `supervisor`, from the merge-queue record. After an optimistic **Approve**, the signed-in login stands in until the server catches up.

**Look.** The stamp has one color: `statusSuccess` mixed into `surface1` (`stampColor`, `client/approved-stamp.ts`), with no alpha. The share steps down from 20% to 3% until `foreground` keeps 4.5:1 contrast over it and `foregroundMuted` keeps 4.5:1, in light and dark themes. When the theme's own `foregroundMuted` is already under 4.5:1 on `surface1` (the bundled light theme gives 4.4:1), the stamp may lower it by at most 0.25:1. When no share passes, the stamp draws nothing. The seal is a 3 px outline with `radius.control` corners, at −8°, at the `heading` role (20/800, uppercase, 3 px letter spacing). It is `position: absolute`, ignores pointer events and is hidden from screen readers. The row or sheet carries the accessible label **Approved by `<login>`** (or **Approved by supervisor**).

**Motion.** When the stamp first shows after a confirmed **Approve** sent from the open sheet, it lands on `pop`: scale from 1.4 to 1 and a turn from −18° to −8°. With reduced motion it fades in with no scale or rotate. A stamp on a row, or on a sheet opened on an approved PR, shows at rest with no animation.

#### 2.3.3 Summary, expanded in place

- The summary is the body of the review sheet, with 16px between sections.
- Section headings are 12/600 muted. Order is by decision value:
  1. **Latest verdict**. It shows only when it adds a fact that the facts box does not show (`verdictSummaryDisplay`, `client/review-summary.ts`). A failing or `needs-user` verifier report, a passing report with `### Blocking` or `### Nits` items, and a custom comment show as host `Markdown` at 13, indented 10 with a 2px `border` rule on the left (the `apm-report` block is removed). A passing report with no findings, and a bare `pass`, `fail` or `none`, add nothing: the Verifier chip already shows the verdict in `report.language`. When the facts box has no Verifier chip, the section shows the translated word at 12 in `foreground`. The raw English word never shows.
  2. **Checks**. The facts box shows the result one time. When every check passed, the list is hidden and a `quiet` **Details** button (`ChevronRight` or `ChevronDown`, `expanded`) opens and closes it. When a check failed or runs, or the PR rollup is `fail` or `pending`, the list shows with no press. One line each, icon + name at 12 in status color, failing first, then running, then passing. The list shows 6 lines. More than 6 shows `+N more`, a link to the checks page. Failing and running checks come first, so the 6 lines name them.
  3. **Changes**: file paths in mono 12 `foreground`, at most 8, then `+N more`, a link to the files tab. The stats (`+86 −12 · 4 files`) show once, in the facts box, not in this heading.
  4. **Description**: host `Markdown` at 13, clipped to 240px. When the text is taller than 240px, the link **Read the full description on GitHub** shows under it (muted 12/500, underlined, like `+N more`) and opens the PR page. A description that fits shows no link.
  5. **Images** (`client/PrImages.tsx`, [design](design/pr-images-grouping.md)): the images of the full body in the groups of the body, 16px between groups. A group label is 13/18 w600 `foreground`, 8px above its content. A loose group is a wrap of 112 × 84 thumbnails (cover fit, gap 8). A table group shows one block per row: the row label (12/16 w500 `foreground`, one line), 4px, then the cells. A cell is the column label (11/14 w600 muted, one line), 4px, then an image box (contain fit, 1px `border`, `surface1`, radius `card`). The box is 176 high on compact and 200 on wide. The cells of a row share the width equally, with a gap of 8 on compact and 12 on wide, at most 320 each on wide. A cell narrower than 140 makes the whole table scroll sideways. An empty cell is a dashed box with a muted **No image**. The viewer top bar shows the column in bold and the row for a table image, and the group label with the position on its second line.
  6. The agents on the PR.
- **Loading**: two `surface2` bars (12 high, 60% and 85% wide).
- **Error**: inline `AlertCircle` + "Couldn't load summary" + Retry.
- A refetch keeps the open state. It is keyed by number and `headSha`, so a new commit reloads automatically.

### 2.4 Settings and onboarding

Frames: `redesign/settings-board-wide.png`, `redesign/settings-board-wide-dark.png`, `redesign/settings-board-phone.png`, `redesign/settings-apm-wide.png`, `redesign/settings-apm-phone.png`; `onboard-compact-light.png`, `onboard-wide-dark.png` (before the redesign, onboarding is unchanged).

#### 2.4.1 Onboarding (no repository configured)

A single column, max width 420, centred horizontally, with 96px top padding (48 on compact so the keyboard doesn't cover it). No toolbar.

1. `Choose a repository`, 20/600.
2. One input with placeholder `owner/name`, accessible label "Repository". Host `TextInput`, 16px on compact so iOS doesn't zoom, `autoCapitalize="none"`, `autoCorrect={false}`.
3. **Connect**: full width, 44 high, `accent` fill.
4. An identity line, 13 muted: an 8px dot plus `Acting as mira via gh`.
   - With gh signed in, the dot is `statusSuccess`.
   - With gh not signed in, the identity line is replaced by the gh banner (2.5), with its **Check again** button that re-reads the login, and Connect is disabled.

The ApmLockup and the column enter once per app session with opacity and a short rise (`useEnter` with `appear`, `glide`, under 800 ms; a module flag skips it on later visits). Under reduce motion it only fades. Nothing waits on it.

Validation errors (bad format, repo not found or no access) appear under the input in `statusDanger` 12 with `AlertCircle`. Everything else keeps its default and lives in Settings.

#### 2.4.2 Settings

Settings is one view opened by the gear (labeled **Settings**), with a `Settings` heading and an **About** button at the top, in the centred panel column (`contentWidth.panel`, max width 960, docs/board.md "Content width"). Settings holds the host's preferences only (this section). What belongs to one repository is with that repository: the checkout path in Stats (8.6) and the run configuration on the APM configuration page (9.4). Every setting is a `SettingRow` (label, control, optional source badge) in a titled `SettingGroup` card (1.7): no helper sentences, only the label and the control. Errors, the webhook status and the delivery lines stay. The host `Settings*` components are not used.

The form is one quiet column, in this order. The prototype is `docs/design/redesign.html` (page **Settings flows**, and the Settings view with its **About** button).

1. **Repositories**: the list of repositories (add, remove).
2. **Sidebar**: Rich sidebar `Switch`.
2a. **Language** (#1948, `LanguageSettings` in `client/SettingsView.tsx`): one `SettingRow`, **Board language**. Its `secondary` button shows the active language by its own name (`meta.name`, for example `English`) and opens a `Sheet` of `PickRow`s, one for each entry of `availableLanguages()`. A pick closes the sheet and saves at once with `apm.preferences.set`. It is not part of the Save and Discard draft, because it writes a different file (`settings.yml`, key `report.language`). On success the board changes language with no reload and a **Language saved** toast shows. On failure the row shows the error under it, and the language does not change. A pick of the active language sends nothing. While the write runs, the button is disabled. The same key sets `report.language` for every repository on the host (`workflow/spec/config.md`, the `host` layer). While the old `preferences.json` exists, the write also updates its `language`.
2b. **Time zone** (#2383, #2530, `TimeZoneSettings` in `client/SettingsView.tsx`): one `SettingGroup` after **Language**, with one `SettingRow`, **Report time zone**. It holds a mono `SettingInput` that shows the effective zone and a `quiet` **Use host default** button in the row `trailing` slot. A muted note under the input gives the host zone. Edits and host-default resets save or discard through the `BoardSettings` sticky footer (**Discard** and **Save**). **Use host default** is disabled while the host zone is in effect (`timeZoneSource` is `host-zone`) with no edit, or when a reset is already staged. Saving validates both board settings and `resolveTimeZone(typed)` before writing either store. Saving only Time zone calls `apm.preferences.set` and `applyPreferenceWrite` without running `checkRepos` or `data.save`. If `data.save` succeeds and `apm.preferences.set` fails, the form reloads the saved board settings and keeps the Time zone draft and inline error. On success a toast shows and the shared preference query updates at once. A text that the user types or a staged reset stays while the query polls every 60 seconds, and an untouched field follows polled changes. The group is hidden when the server gives no host zone. A language save and a zone save each keep the other field in the cache. A read that started before a write is cancelled, so it cannot restore the old value.
3. **Live updates**: one row with the state in words (`Off`, `Set up`, `Waiting for first delivery`, `Receiving`, `Needs repair`) and one button (**Set up**, **Repair** or **Manage**) that opens the Live updates flow. Below it, a **Notifications** row with one `Switch` (stored as `webhook.notify`; the same form state as before). The row says `Needs live updates` while the flow's switch is off.
3a. **Web board** (#2045, `BoardSettings` in `client/SettingsView.tsx`): five rows saved with the Board form. **Enable** (`Switch`), **Listen address** (`SettingInput`, mono, default `127.0.0.1`), **Port** (`SettingInput`, mono, numeric, default `8790`), **Allow public address** (`Switch`), and **URL to open** (selectable mono `webBoardUrl(web)` with a **Copy** button). Validation errors for `web.host` and `web.port` (including webhook port clashes) show under their rows.
4. **Default drafting agent**: Agent and Model. **Automatic** is the first choice in the sheet; it stores an empty provider and an empty model, and the server then ranks the usable providers and tries each (`server/intake-agent.ts`). While Automatic is selected the row reads "Automatic" and the Model row reads "Chosen with the agent"; no model choice can pin a provider. The choice shows without waiting for the provider list; a failed list leaves Automatic usable.
5. **GitHub** (#935, `client/GitHubFlow.tsx`): `Signed in as <login> via gh` and, only when there is a choice, an **Account** row; **Advanced** folds the gh path. See the GitHub flow below.

**Repository and Kit tabs** (#2897, `LevelKeys` in `client/SettingsLevels.tsx`, pure helpers in `client/settings-keys.ts`): both tabs display read-only summaries grouped by purpose (People, Review, Docs, Contracts, Verification, Test container, Assets, Board and issues, Permissions, Dispatch and capacity, Quota, Engine, Supervisor and schedule, Notifications, General, and an **Other** fallback group for any unmapped key). Each tab shows its read-only header once at the top: **Read-only · Change by PR** with the repository config file path on **Repository**, and **Built-in kit defaults · Read-only** on **Kit**. Each group heading carries a circled `i` `InfoTip` (`Settings › Group info tip`) beside the title whose panel explains what the group controls and where to change it. Each row shows a plain localized label with the raw config key on a muted selectable monospace line below it, a formatted non-JSON value with no input-like field borders or write controls (chips for short lists, one item per line for long lists or objects preserving every non-empty field, localized **None** for empty or unset values, and localized **Set** or **Not set** for secrets), any non-redundant engine note (and on **Kit**, the row's change path such as **Change in settings.yml**, **Change in the profile**, or **No change path**), and a single-language source badge matching `report.language`.

**Live updates flow** (#934, `client/LiveUpdates.tsx`) opens from the Live updates row and returns with **Settings** (Back), like About; the Board form stays mounted, so its draft survives. It has an on/off switch and four steps in `SettingGroup` cards: **1 · Reach this machine** (Payload URL; a bare host shows the error and **Add the path**; `checkPayloadUrl`, `shared/contracts.ts`), **2 · Secret** (Generate or Replace with one confirmation, Copy), **3 · GitHub webhook** (one **Copy command** per repository with the destination URL beside it, off until the saved URL and secret exist and nothing is unsaved) and **4 · First delivery** (the state and the age of the last delivery; the 401 repair repeats the secret buttons, a listener error offers **Change port**). **Advanced** folds Listen address, Port and Path (the Public URL is step 1 only; the prototype lists it in Advanced, the issue puts it in step 1). Its own **Discard** and **Save** sit in a footer; Save writes only the webhook keys other than `notify` onto the stored settings (`withLiveUpdates`), and a save error shows beside it. Phone: the same single column.

**About** opens from the `About` button beside the heading, one step, and returns with **Settings** (Back). The Settings form stays mounted while About or the Live updates flow is open, so unsaved changes survive; Back returns keyboard focus to the control that opened the page (web). The same holds for **Back** on the APM configuration page (the Profile row or Capacity **Change**) and for the Stats checkout editor (it focuses the path field on open and returns to **Change** on the checkout row, or to **Choose checkout** in the empty state, on Cancel or Save); an opener that was unmounted meanwhile is found again by its accessible name. A host with no `CSS` global has no `CSS.escape`. On such a host, a fallback escapes the name (`cssEscaper`, `client/focus-opener.ts`), and Back still returns to the parent page. About is read-only. It starts with the diagnostics (#937): four `SettingGroup` cards in this order, **GitHub** (Account, gh command), **Live updates** (Live updates, Listener address, Delivery, Secret, Payload URL), **Repository** (per repository: checkout, workflow file) and **APM** (the version of the board plugin and its bundled `apm-flow`, and **Web board** showing the live listener state: off, listening with address, or not listening with any refusal, bind error, or build error), from one read, `apm.about` (`server/about.ts`). Each row shows its value in mono and a pill for its source (**Default**, **Detected** or **Set by you**); a row with a problem shows the error under it and one `secondary` button that opens the repair: **Fix in Settings** (back to Settings, with the GitHub or Web board group scrolled into view and keyboard focus on it on the web; the unsaved draft stays, and focus does not return to the About button on this path), **Open Live updates** (the flow, 2.4.2) or **Set in Stats** (the checkout override, 8.6; it asks about unsaved Settings edits first). A group the server could not read arrives with `error` and no rows and shows a `LoadError` with Retry in its place; the other groups still show. The header has **Copy diagnostics** (`secondary`, `Copy` icon; on a phone the visible label is **Copy** and the accessible name stays **Copy diagnostics**, so the heading fits at 320 px), disabled until the read arrives: it copies `text` of the read, which the server built from each row's allowlisted `copy`, with errors redacted (home paths, hostnames, local addresses, tokens and the configured secret, listener address, web board address and port, Payload URL and paths) and checked with `privateContent`. The read has `secretSet` and never the secret. After the groups, About shows, per repository, the eight Workflow rows: File (with Open), States, Unblock to, Approve own PRs with, Verdict pattern, Issue formats, New requests land in, Submit language. It has its own loading (one bar), error (inline alert with Retry) and empty (no repository) states. Below them, for the repository the title selects, it shows one group titled **owner/name · change by PR** (#936, #1419): the values that repository's shared config sets, one `SettingRow` each with its key, the value in mono and a `SourceBadge` (9.4.1), read from `configGet` and `configRows` (the group the APM page leaves out). It has its own loading (one bar) and error (inline alert with Retry) states, apart from the Workflow rows'. The last group is **Tab opens** (#1962): a read-only `SettingGroup` with one `SettingRow` per recorded tab open, newest first, at most 20. The label is the tab and the repository. The value in mono is the total and render time, the round trip of each read and the first push of each subscription (`client/tab-timings.ts`). The empty state is one row, **Opens**, with the value **None yet**. It has no control, no loading state and no error state, because it reads memory only. The shell also sends each finished open to the board server (`apm.tab-opens.record`, `client/tab-open-log.ts`). The send is silent: it shows no state and no error. **Copy diagnostics** appends the same list as text. docs/board.md "Tab opens" tells how to read the times.

**GitHub flow** (#935, `client/GitHubFlow.tsx`, state in `client/github-flow.ts`): the accounts come from the read-only `apm.gh.accounts` RPC (login and active only, never a token). One account shows only "Signed in as"; two or more accounts, or a saved account that is no longer signed in, add an **Account** row that opens a sheet (`PickRow`, the active account marked, **Use the active gh account** first, a signed-out saved account kept as the selected row with an error beside it). Signed out shows `gh auth login` with Copy and Check again. `gh` missing shows the install hint, **Path to gh** and Check again. A `gh` without JSON output shows a typed login. **Advanced** always holds **gh path**. Save checks the account and path against the repositories; a refusal shows beside the choice.

Designed here, built in the child issues (frames on the Settings flows page; all with loading, error and empty states where they have them):

- **Stats checkout override** (#936, built): found (path, Change), override with an error ("Not a checkout of owner/name"), not found (No checkout, Change; Choose checkout in the empty state). Details in 8.6.
- **APM configuration page** (#936, built): opened from the APM view with a Back control; Profile, Values and Overrides as in 9.4, with loading, load-failed and no-profile states.

**Row inventory.** Every editable row, with its user task, and where it goes:

| Row | User task | Now | Destination |
|---|---|---|---|
| Repositories | Choose which repositories the board shows | Settings | stays |
| Rich sidebar | Pick the sidebar mode | Settings | stays |
| Notifications | Get a notification on a live update | Settings, Live updates group | stays (#934) |
| Live updates | See the state; set up, repair or manage | Live updates row | stays as one row that opens the flow (#934) |
| Web board (Enable, Listen address, Port, Allow public address, URL to open) | Serve the board in a browser on this host | Settings, Web board group | stays (#2045) |
| Drafting agent, Model | Pick who drafts requests, or Automatic | Requests group | Settings, "Default drafting agent" (this issue) |
| Account | Use a second `gh` login | GitHub group | Account choice, only with a choice (#935, done) |
| gh path | Point at a `gh` outside PATH | GitHub group | Advanced, and the `gh` missing repair step (#935, done) |
| Live updates switch, Listen address, Port, Path, Payload URL | Receive GitHub events on this host | moved from Settings (#934) | Live updates flow |
| Secret, Generate or replace, Keep, Copy, Copy command | Sign and register the webhook | moved from Settings (#934) | Live updates flow |
| Checkout path | Say where the repository is checked out for statistics | Agent statistics | Stats, Change (#936, built) |
| Workflow rows (read-only) | Read the workflow of a repository | Settings | About (this issue) |
| Effective settings, sources, repairs, Copy diagnostics | See what is in effect on this host, fix a problem, share it | new | About, four groups (#937) |
| Profiles, Values, Overrides (APM configuration) | Change the engine configuration | APM configuration page | APM configuration page (#936, built) |
| Supervisor mode (second switch) | Set how the supervisor acts | APM configuration, Supervisor group | removed (#936); the Engine header keeps the switch |
| From the repository (read-only) | Read what the repository's config sets | APM configuration | About (#936, built) |

- **Footer**, sticky: **Discard** and **Save** (`accent`). Save is disabled until the form differs from what is saved (`boardSettingsDirty`); it shows "Saving…", then "Saved" with a check.
- **Errors**: zod issues go to the matching row's `error`. Unknown errors show under the footer.
- **After Save**: a success toast `Settings saved`; Settings stays open.

No paragraph about GH_TOKEN or identity mechanics; that goes in `OVERVIEW.md`.

### 2.5 States

Frames: `redesign/states-wide-light.png`, `redesign/states-wide-dark.png`, `redesign/states-phone.png`.

| State | Treatment |
| --- | --- |
| First config load | Host `Loading`. With repositories configured it lasts only until the settings are read: the toolbar, tabs and list area (skeleton or cached cards) draw while the gh login read is pending. Onboarding still waits for the login. |
| gh login pending | Not signed out and not signed in: no gh banner anywhere (New request, Preview request, Settings), Settings shows `…` for Signed in as, and **Send** and **Confirm & file** are disabled. Typed text stays. A login read that fails with no answer replaces the board with the load error and **Retry**. |
| Loading | Real column headers with count `–`, plus 2 kit `Skeleton` blocks per column (76 and 56 high, card surface and border). The For you list, the APM panels, ApmSettings, the Summary and the repository list use the same block. No shimmer, so nothing to disable for reduced motion. |
| Saved feed | Muted text above the data shows its age, for example `Saved 5 min ago`. A failed or stalled feed adds an error with **Retry**. The first live event clears both. Needs you disables answers and discussion while either the inbox or For you shows saved data. |
| Board error | Banner at the top of the content: `surface1`, 1px `statusDanger` outline, radius 8, padding 10×12. `AlertCircle` in `statusDanger`, message 13 `foreground` ("Couldn't load issues") with the cause muted after it (`· GitHub returned 502`), secondary **Retry** in place. Stale data, if any, stays visible below. |
| gh not signed in | The same banner with "gh is not signed in", a mono row `gh auth login` on `surface2` with a Copy icon button (`copyText`, label "Copy command") and a secondary **Check again**. Shown on boards, onboarding and Settings. |
| Empty column | Wide: dashed 1px `border` slot, 64 high, no text. Compact: `No issues in <State>` / `No pull requests in <Column>`. |
| Everything empty | Tasks, read without error and with no issue in any repository: kit `Empty` "No open issues" with one accent **New request** button (it opens the New request sheet, 6.1, and is absent without a Requests context), instead of the columns. The Move control on a card has no reserved width: the chevron sits beside the label, and **Moving…** may widen it. Errors and loading take precedence. For you: **Needs you** is one line, a check and `Nothing needs you`, when its model loaded with no error and has no item (In flight still shows below it when it has rows). |
| Moving / approving / summary | See 2.2.4, 2.3.2, 2.3.3. |

### 2.6 Agent avatars on PR and issue cards

Frames: `avatars-wide-light.png`, `avatars-wide-dark.png` (1440×1000), `avatars-compact-dark-sheet.png`. Prototype: `?view=avatars`, and `?view=tasks&compact=1&col=Working&agents=1` for the sheet. Issues #28, #72, #101. These frames show the provider faces that the shared robot replaced (#1806).

Every PR card on the For you list shows who is working on or worked on it: one small avatar per current or past agent recorded for the PR and its linked issues. On the Tasks board, every issue card in `Working` (including folded `DesignReview`) shows the same avatars for `#<issue>` (current and past agents, so a stuck or ended agent stays visible), and issue cards in any other column show them while at least one agent is active (running or needs input); an issue with no recorded agent shows none. Each agent has a Docker-style name (`brave_turing`) and the shared robot (10.3) as its avatar, in its provider's color, the same for every role. A running robot has a lit lamp and bobs. A past (idle) robot has a dark lamp and blinks. Pressing an avatar opens that agent's profile, whose button opens its conversation in Paseo (on touch, a row with several agents opens the list, whose rows open the profiles).

Revised after the maintainer's comment on PR #30: agents get generated names like Docker's, the three providers get their own avatars, and the roles of one provider use different colors from one family. This replaces the first draft's random robot faces and per-role color families.

Status: **accepted** (the draft was converted to Ready for review with no further comments, so the open decisions in 2.6.6 take their recommended options) and implemented in PR #30: `shared/agents.ts` (names, palette, ledger parsing, merge), `server/agents.ts` (the state directory), `client/Agents.tsx` (avatar, row, list). Three departures from the spec, found in review: `apm-flow report start` (new) writes the running line at dispatch, since nothing in the kit wrote one before; the host `Icon` takes no stroke width, so the badge icon uses the host's default stroke; ledger lines keyed by a PR (`PR #30 verifier …`, written when a report names no issue) are skipped, since the board cannot map a PR to its issue without another GitHub read.

#### 2.6.1 Which agents, and what a press opens

> **Architecture v2.** The engine starts every agent as a Paseo agent, so the sources below are now its live run index (`runs/active.json`) and its card facts (`card-facts.json`, written each tick with the compact rows for open work), plus the Paseo agents it labelled `apm.repo=<owner>/<name>`, `apm.issue=<n>` (or `apm.pr=<n>`) and `apm.role=<role>`, matched on the repository and the number. An agent whose conversation is gone opens the engine's supervisor agent (`supervisor-session.json` `agent`, the one the engine briefs with its decisions), not the supervisor session's. The v1 ledger, archives and claim-based rules below are history.

The board merges two sources, keyed by agent id:

1. **The supervisor's ledger**, `agents.md` in the repository's state directory (`${XDG_STATE_HOME:-~/.local/state}/apm/<owner>-<repo>/`, what `apm-flow state` prints), plus the newest 50 archived ledgers in `previous/*/agents.md`. One line per agent: issue number, role, status, id, and (2.6.2) the provider. The plugin server reads it for each configured repository and returns `agents: { role, id, status, since, provider }[]` on open issues and PRs (`shared/contracts.ts`; `provider` may be null) along with fresh `supervisors`. It accepts both line shapes found today (`#28 implementer awaiting-approval -> verify · since <iso> · id:<id>` and `28 implementer implement running <iso> <id>`), each with an optional `· provider:<name>` field. Only the supervisor writes this file, for agents it starts. The headless `apm-flow dispatch` never writes it, so its runs do not appear on cards. Archived ledgers supply past agents as idle. Roles outside the five below are ignored.
2. **Paseo agents labelled for APM**: `useAgents()` filtered on the labels `apm.issue=<owner>/<repo>#<n>` and `apm.role=<role>`. These labels are what `paseo run --label` sets. Nothing sets them yet; see 2.6.6.

**Merge:** first, a ledger line without an id takes the id of the newest earlier line for the same issue and role. `recordLine` keys on `#28 implementer `, so it neither replaces a hand-written `28 implementer …` line nor inherits its id. Then dedupe by id only (distinct ids of the same role stay visible so past agents appear alongside current ones). Where both sources have the same id, the Paseo snapshot supplies status, provider and model.

Each avatar resolves its press target on the client:

| The agent is | Press opens | How it is found |
| --- | --- | --- |
| A Paseo agent | Its own conversation: `navigation.openAgent({ agentId })` | `useAgent(id)` returns a snapshot, or it came from the labels |
| A subagent inside the supervisor's Paseo conversation (how the supervisor runs implementers today) | The supervisor's conversation, where the subagent's work shows as a sub-agent item | The supervisor's Paseo agent id, which `apm-flow supervisor claim` records in `supervisor-session.json` as `paseoAgentId` (from `PASEO_AGENT_ID`). Used only while the claim is fresh (refreshed within the last hour, the claim's own rule) and `useAgent(paseoAgentId)` resolves |
| A ledger agent with neither (the supervisor ran in a terminal, its claim is stale or released, or `paseoAgentId` is missing) | Nothing: the profile shows a "no Paseo conversation" line instead of the button | Neither of the above |

When `navigation` is undefined (an older host), the profile still opens but has no button, and a note says Paseo navigation is not available. The avatars still show who is on the card.

#### 2.6.2 The avatar

Three things identify an agent, each with its own cue: the **provider** by the robot's color, its mark and the accessible label, the **role** by the badge icon at 32 px and more, and the **agent itself** by its name. Nobody uploads or picks a picture. The color is the same for every role of one provider. The role is never in the color. The run rows (9.3) show the provider in a badge, and the cell and row labels do not name the provider. There the color and the badge show the provider, the row title names the role, and the run card names the provider in words in its Agent fact.

**One component.** `ProviderAvatar` (`client/Agents.tsx`) is the only avatar. It draws the shared `Robot` (`client/Robot.tsx`, 10.3), centred in a `size` × `size` box, so a row keeps the spacing of a square avatar. The robot draws the state (bulb, eyes and ring, 2.6.3). At 32 px and more it draws the role badge when `badge` is set. Below 32 px it draws the provider badge and no role badge. The board cards, the agents row, the profile and the agents list reach it through `AgentAvatar`, with the role badge and the agent id as the bob phase. The run rows reach it through `RunAvatar`, with the provider badge, the provider's color and the state from `runAvatarState`. Nothing else draws an avatar border or ring.

**The robot.** Every provider and every role has the same robot: an antenna with a bulb that carries the provider mark, a rounded head in the fill, a dark visor with two light eyes, and a body at 75% opacity. The fill is `PROVIDER_COLOR[provider]` (the table below). The role does not change it. The robot shows no face. At 32 px and more the bulb shows the official mark in one color. The mark is white on a lit bulb and `#c9ced6` on an off bulb. Provider `other` has no mark and keeps the round lamp at every size.

**One provider, many spellings.** The color and the vendor mark depend only on the provider, never on the pool. `providerOf` (`shared/provider-of.mjs`) turns every spelling into one kit provider. It cuts the name at the colon, so `agy:gemini` and `agy:claude-gpt` are `agy`. It maps a Paseo provider id to its kit name with `PROVIDER_ALIASES`: `antigravity` is `agy` and `codebuddy-code` is `codebuddy`. A name the kit does not know is `other`. `vendorOf` uses `providerOf` and keeps `github`. A test checks `PROVIDER_ALIASES` against the `paseoId` of each provider adapter.

**Vendor marks are for provider rows and robot avatars.** The official marks are inline SVGs in `client/vendor-icons.ts` (`vendorIcon(vendor, dark)`), never fetched at run time. A mark that is black on light (OpenAI, OpenCode, Google Antigravity, GitHub) has a white variant for dark themes. `VendorMark` draws them in the provider rows of the Machine page (`client/ProvidersPanel.tsx`, `client/panel-kit.tsx`) and as the `Github` icon in the Engine rate-limit row. The robot draws them too: `vendorMark(vendor, color)` draws the same path in one color on the bulb, and `vendorIcon(vendor, false)` draws the official mark on the white small badge. The Muse mark is a blue gradient in the rows. It is the same in both themes, because the blue stays readable on a dark tile. The bulb never uses the gradient. Every other mark has one color. The GitHub mark has one color, so in the rate-limit row the rate-limited cue is the meta text in `statusDanger` only. Each mark is the vendor's own, unchanged. The vendor owns its trademark.

| Vendor | Source of the path data | License or brand guideline |
| --- | --- | --- |
| `claude` | Claude mark, `simple-icons` `claude.svg` (brand color `#D97757`) | `simple-icons` CC0 1.0; trademark of Anthropic |
| `codex` | OpenAI mark, `simple-icons` `openai.svg` | `simple-icons` CC0 1.0; trademark of OpenAI |
| `codebuddy` | CodeBuddy mark, `simple-icons` `codebuddy.svg` (`#6C4DFF`) | `simple-icons` CC0 1.0; trademark of its owner |
| `opencode` | OpenCode mark, `simple-icons` `opencode.svg` | `simple-icons` CC0 1.0; trademark of its owner |
| GitHub | Invertocat, `simple-icons` `github.svg` | `simple-icons` CC0 1.0; trademark of GitHub |
| `agy` | One-color and white icons from [Google Antigravity press assets](https://antigravity.google/press/) | Trademark of Google |
| `muse` | Muse Code mark, LobeHub icon set (`@lobehub/icons`), path and blue gradient unchanged | LobeHub icons MIT; trademark of Meta |

The provider comes from the Paseo snapshot (`provider`) or the ledger's `provider:` field (2.6.1). A pool name is cut at the colon, so `agy:gemini` and `agy:claude-gpt` are both `agy`: the model is in the list's second line, not in the avatar. A ledger line without a provider (lines written before the kit change, checklist item 25) draws the robot in the neutral gray family.

**Names, like Docker's.** Every agent gets a name `<adjective>_<surname>`, such as `brave_turing` or `quirky_hopper`, picked from two fixed word lists in `shared/agents.ts`: 64 friendly adjectives (Docker's list without its negative words: no `angry`, `sad`, `boring`) and 64 surnames of notable scientists and engineers (from Docker's list). That gives 4,096 names. The name is computed, not stored: `ADJECTIVES[h % 64] + "_" + SURNAMES[(h >>> 8) % 64]`, where `h` is 32-bit FNV-1a over the agent id's UTF-16 code units (`charCodeAt(i)`; ids are ASCII today). So the same agent has the same name on every device and in every refetch, and nothing needs a new file. If two agents on one card get the same name, the later one in the order below gets `_2` (Docker does the same on a clash). The name shows in the accessible label, the tooltip and the agents list (2.6.4); the card itself has no room for it.

| Part | Spec |
| --- | --- |
| Size | 24 with a pointer (hitSlop 6, a 36 target), 28 on touch. 28 in the agents list and the run rows, 40 in the profile (`avatar` in `client/tokens.ts`). The robot is centred in a box of that size. |
| Fill | The provider's color, from the table below. It is the same for every role. |
| Badge | At 32 px and more a disk centred on the bottom-right corner of the robot drawing (`robotBadge` in `client/robot-geometry.ts`): 16 with an 11 icon at 40. It is in the same color as the fill, with a 2px `surface1` ring (`surface0` in the list and the profile) that cuts it out of the robot, and holds the role's Lucide icon in white. Below 32 px a white disk at the same corner with the same size rule (14 with a 10 icon at 24 and 28): it holds the official mark in its official color and replaces the role badge. The badge moves with the bob and never covers the visor. At 32 px and more the badge icon is the role cue. The label and the list name the role in words. |
| Order | Needs input first, then running, then by lifecycle: planner, implementer, reviewer, verifier, setup. So when the row truncates, the agents that ask or run stay visible. |
| Overflow | Up to 3 avatars, 12px apart with a pointer, so the 36 targets and the badge overhang never touch the neighbour. At 24 px the badge reaches about 5.4 px to the right of the box and about 7 px below it (about 7.8 px at the low point of the bob). The robot's ring stays inside the box. From 4 agents up: the first 2 in the order above, then a `+N` chip (24/28 high, radius 12/14, `surface2`, 12/500 `foreground`, tabular) that opens the agents list. If a hidden agent needs input, the chip gets the same dashed `statusWarning` ring. |
| Touch | On touch, the whole avatar row is one press target, at least 44 high, with hitSlop to 44. With one agent, it opens that agent. With several, it opens the agents list, where each row is 56 high. Avatars sit 10px apart (rings never touch) and are not separate targets, so small targets never crowd. |
| Place | In the meta row, after the flexible spacer and 8px before Move, so Move stays at the same spot on every card. The meta text gives way (`numberOfLines={1}`, `flexShrink: 1`) before the avatars do, which matters for long `owner/name#n` tags on multi-repo boards. The avatars are their own press targets; the card itself has none (the title is the link). |
| None recorded | Nothing is drawn: no placeholder, and the row looks as it does today. |

Colors: one color per provider (its hue). Every role of a provider has that color. The role is shown by the badge icon on the cards, the agents row, the agents list and the profile. In the run rows the row title names the role. On the Agents tab floor the robot stands in a station row (plan, implement, review, verify). In the booth the label names the role or `Supervisor`. Every color is at least 3.1:1 against `surface1` in both bundled themes (`#fafafa` and `#1E2120`), and the white badge icon is at least 3.5:1 on it (WCAG 1.4.11 for graphics: they are shapes, never text). So one palette serves both themes and there is no theme detection.

| Provider | Color |
| --- | --- |
| `claude` | `#C0592D` |
| `codex` | `#188766` |
| `agy` | `#4A73D4` |
| `codebuddy` | `#9453CC` |
| `opencode` | `#C4457F` |
| `muse` | `#A86E00` |
| other | `#777777` |

| Role | Badge icon |
| --- | --- |
| Planner | `ListTree` |
| Implementer | `Hammer` |
| Reviewer | `ScanSearch` |
| Verifier | `ShieldCheck` |
| Setup | `Wrench` |

Lowest ratios: 3.38:1 for `codebuddy` on `#1E2120`, 4.11:1 for `muse` on `#fafafa`, 4.29:1 for white on `muse`.

**This is a deliberate exception to 1.1 ("never hardcode").** The theme gives 11 colors and none of them can name seven providers. These colors are identity data, like GitHub label colors, not theme surfaces. They are never text and never a surface the theme owns. On the cards, the agents list and the profile they always come with the badge icon and the accessible label, so color is never the only cue there. In the run rows the row title names the role and the run card names the provider (2.6.2). Implement them as one `PROVIDER_COLOR[provider]` table (`shared/agents.ts`), not scattered literals.

#### 2.6.3 States

The robot of `ProviderAvatar` (2.6.2) draws the states below everywhere an agent or a run shows an avatar. In the run rows, a running run is Running, a run that needs attention (`waiting`, or `lost`, `no_report` or `failed` and not routed) is Needs attention, and every other run is Idle.

| State | Source | Treatment |
| --- | --- | --- |
| Idle | Paseo `status` idle, `initializing` or `closed`; or a ledger line without `running` | A dark lamp (`ROBOT_INK.off`) and no ring. Both eyes blink once per 4 s (2.6.5). Under Reduce Motion the eyes stay open. |
| Running | Paseo `status === "running"`. For an agent with no Paseo snapshot: a ledger line that says `running`, and only while the supervisor's claim is fresh, so a crashed run does not keep its lit lamp and bob. The supervisor writes it with `apm-flow report start` when it starts the agent (`#28 implementer running -> report · …`; a hand-written `28 implementer implement running …` counts too), and the agent's report replaces it on the same line | The lamp is lit in `statusSuccess` with a glow, and the robot bobs (2.6.5). No ring. Under Reduce Motion the robot does not bob, and the lit lamp alone says running. |
| Needs input | Paseo `requiresAttention` with reason `permission` or `error`, or Paseo `status === "error"` (so only agents with a Paseo snapshot) | The lamp and the eyes are `statusWarning`, and a dashed `statusWarning` ring surrounds the robot inside its box. Dashed, so it differs from Running by shape, not only color. The robot does not bob. The lamp pulses and the ring turns slowly (2.6.5). Under Reduce Motion the lamp stays lit and the ring stays still. |
| No conversation | 2.6.1, third row | Drawn as idle or running (it has no Paseo status, so never Needs input), the profile opens but has no button, and a muted line says there is no Paseo conversation; its list row is inert. |

The robot's lamp, eyes and ring are the one status signal on the card. Words are in the accessible label and in the agents list.

The shared robot (10.3) has four states: running, idle, asking (`attention`) and paused (a quota wait). Each state has its own still look and its own motion (10.3, Robot states). Every site that draws the robot shows them. The cards, sheets and run rows have no quota pause, so they show running, idle and asking.

#### 2.6.4 Press, label, list

- **Press** (every avatar on a card, issue #94): opens the agent's **profile** (below), not the conversation. Press feedback is the `snap` scale of `Press` (section 1.7). On web, hover adds no fill, because the avatar is already a filled shape, and shows the tooltip; hover does not open the profile, so mouse and touch behave the same. On touch, a row with one agent opens its profile; with several, it opens the list, whose rows open the profiles.
- **Profile**: a host `Modal` (`Sheet`, a bottom sheet on compact) titled `Agent profile`: the robot at 40 with its role badge, the name at 16/600 and the role under it, then rows for Role, Provider, Model (when the snapshot has one), State, Since (`6m ago`) and Working on (`#198`), at 13. Under them one full-width primary button, **Open conversation**, which closes the sheet and opens the agent. A subagent's button reads **Open supervisor conversation** with a 12/400 muted note saying why. With a conversation but no `navigation` (an older host) there is no button and the note reads "Paseo navigation is not available here." The no-conversation line reads "No Paseo conversation: the agent is archived or gone, or was never a Paseo agent." Provider shows "Unknown" only for the provider `other`. For every other provider it shows the provider name, for example `codebuddy` or `opencode`. An agent with no conversation (archived or gone, or never a Paseo agent) has no button, and a muted line says so. The conversation opens in Paseo's own navigation, as before. Choosing a row in the agents list closes the list and opens that agent's profile, so on touch every agent's profile is reachable.
- **Accessible label**: the avatar is a button labeled "Profile of brave_turing, claude implementer for #28, running" (the same for an agent without a conversation). The profile's button is labeled "Open brave_turing, claude implementer for #28, running"; for a subagent "Open the supervisor's conversation for brave_turing, …". An agent without a conversation is described as "brave_turing, claude implementer for #28, no Paseo conversation" in the tooltip and the list. An agent of unknown provider drops the provider word ("brave_turing, implementer …"). On touch, the row's label lists them: "Agents on #28: brave_turing implementer running, quirky_hopper verifier idle. Open". On web, the tooltip (`title`) is the plain description ("brave_turing, claude implementer for #28, running"). Nothing depends on hover.
- **Agents list** (the `+N` chip, or the row on touch): a host `Modal` titled `Agents on #198`, the same component as the Move picker, so it is a bottom sheet on compact. One row per agent, built on `PickRow` (its `leading` avatar and `sub` line): min height 48 on compact, 44 otherwise, avatar `avatar.md` (28), then the name at 14/500 `foreground` with the role after it at 14/400 muted (`brave_turing · Implementer`), under it `claude · opus · Running · 6m` at 12 muted (the provider, from the snapshot or the ledger, omitted when unknown; the model from the Paseo snapshot when there is one; then the state word, always; then the time since the status changed), and a trailing `ChevronRight`. A long name truncates at the end, never the role. A row for an agent without a conversation keeps the name, role and avatar at full color, ends its second line with `· no Paseo conversation`, and its profile has no button. Every row has the chevron. Choosing a row closes the modal and opens that agent's profile (issue #94; it used to open the conversation).

#### 2.6.5 Motion

The shared robot (10.3) moves by its state (10.3, Robot states): running bobs up and down by 4% of its height, idle blinks, asking pulses its lamp and turns its dashed ring, and paused has no motion. Each avatar has its own phase (`phaseKey`: `bobPhase` of the agent id, or of the run id in the run rows), so the robots on one card do not move in step. The motion moves the drawing only. The box and its press target stay still. All robots share one clock per motion, and no robot clock runs while the board is hidden (`useRobotClock`, 10.7). Under Reduce Motion the robot runs no loop and shows the still look of its state. The list modal is host-owned.

#### 2.6.6 Decisions (resolved: the draft was accepted without comments, so each takes its recommended option)

1. **Where a subagent's avatar leads.** Today the supervisor runs implementers as subagents of its own Paseo conversation, so only the supervisor's conversation exists in Paseo. Recommended: **A.** Ship as specified: a subagent avatar opens the supervisor's conversation, and per-agent conversations follow as soon as agents are launched as Paseo agents. **B.** In a separate kit issue, have the supervisor and `apm-flow dispatch` launch every agent with `paseo run --label apm.issue=… --label apm.role=…`, so every avatar opens its own conversation. A is useful on its own and B changes nothing in this design, so they can land in either order.
2. **The ledger format.** `agents.md` holds two line shapes today: the specified `recordLine` shape and hand-written supervisor lines. The board parses both. They use different keys (`28 implementer ` and `#28 implementer `), so a report never replaces the dispatch line, and the report line carries no id. The board copes (2.6.1, Merge). A small kit fix could make the supervisor always write through `apm-flow report parse --record`, with the id, which leaves a single shape.
3. **How the colors are read.** The comment asks that one provider's roles use different colors from one family. This draft reads it as: the hue says the provider, the shade says the role. Issue #1844 replaced this: 2.6.2 now gives one color per provider, and the badge icon says the role. The other reading, one hue per role shared across providers with the shape alone telling providers apart, is a swap of the table's rows and columns and changes nothing else; say so if that is what you meant.
4. **Names outside the board.** The name is computed from the id in `shared/`, so the kit could print the same names (`apm-flow status`, the supervisor's report, a Paseo agent's title once agents are launched as Paseo agents, decision 1B) by importing the same lists. Recommended: board only in this PR, the kit as a follow-up issue, so the board ships without a kit release.

### 2.7 Sidebar entry (issue #911)

`client/Sidebar.tsx` draws the plugin's entry in the host sidebar; `client/sidebarView.ts` decides its words. Lite is the host's `SidebarRow` alone. Rich keeps that row, so the host's active state and the lite look stay, and adds one panel. The layout follows the Tasks overview of the Better Paseo plugin.

- **Leads:** the three counts (heading role, 12 px state icon before the number, meta label under it): Needs you (`blocked`), In flight (`pendingreview`), Running (`working`). The icon and the number take color only above zero; a zero is muted, so color in the sidebar means something is there.
- **Then:** the header: `Cpu` for the engine and `Bot` for the supervisor, 14 px, with the state word alone. The icon carries the tone (the `working` green, muted, `statusDanger`). The header is 32 px high; on touch its tap area is 44 px through `hitSlop`. The counts are 48 px high on touch. Last: one line of two separate presses, each 44 px high on touch. On the left is **New request**: a `Plus` icon (12 px, muted) and the words, in the muted tone. A press opens the APM screen with a fresh `compose` value, so the request sheet opens (6.1), also on a repeated press. It does not depend on the summary, so it shows in every state. On the right are the Today figures, with no visible "Today" word: `CircleDot` (issues opened) and `GitMerge` (PRs merged) before their numbers. The tooltip and the accessibility label spell the names out, and a press opens Stats. The figures keep their width; the New request label shrinks first.
- **Panel:** radius `panel`, 1 px `border`, `surface0` in light themes and `surface1` in dark ones, one step off the sidebar. Space separates the parts; there are no inner boxes or lines.
- **Width:** the host sidebar is 320 by default and 200 at its narrowest. Everything stays on one line at 200; there the New request label shortens first (`New r…`) and the figures keep their width.
- **Press:** every part is a kit `Press`: the header is 32 visible and 44 on touch through `hitSlop`, the two halves of the last line 44 on touch, counts 48 on touch.
- **States:** loading `…`, failed `Engine unavailable` and `–`. No idle motion.
- **Today:** the two counts start at the report day, the same instant as **Supervisor today** (section 9). `useSidebarSummary` takes the start from `useReportDay` (`client/useReportDay.ts`): the effective zone of the preference query (the host zone by default) and a clock of 60 s. A new day or a zone change opens a new `apm.sidebar` subscription with the new `dayStart`. An event that names another `dayStart` is dropped. Until the first preference answer, the counts show `…`.

`npm run screenshots -- --views sidebar [--scenarios quiet,loading,error]` renders it at all three widths.

## 3. Motion

Motion here is feedback only. Use RN `Animated` with `useNativeDriver: true`, animate only opacity and transform, and add no new library.

When `AccessibilityInfo.isReduceMotionEnabled()` is true (react-native-web maps it to `prefers-reduced-motion`), every translate and scale is dropped and lands at once. Opacity still fades, because a fade moves nothing (`reduced` in `client/motion-tokens.ts`); the drag dim is state rather than motion.

| Trigger | Element | Purpose | Spec |
| --- | --- | --- | --- |
| `dragstart` | Dragged card | Feedback | The drag image is lifted (scale 1.02, lift shadow); the card left in place goes to scale 1 and opacity 0.4, 120ms ease-out. Back on `dragend`. Reduced: no scale. |
| `dragover` target | Column fill and outline | Feedback | One layer behind the cards, opacity on `snap`. |
| `dragover` target | Drop slot, cards below it | Origin | The slot opens on `glide` (`useEnter`); the cards below slide down on `glide` (`useCardMotion`). |
| Drop, Move sheet, Ready, Start now, or rollback | The card | Origin | Wide board: the card is drawn at its old place and springs to the new one on `glide`; the old copy is gone at once. Compact, or the old place off screen: it exits on the exit curve 24px towards the target column's side and enters from the other side. A rollback is the same motion back. Reduced: no translate, opacity still fades. |
| Cards that stay | Neighbours | Origin | A card whose position changes is drawn where it was and springs to the new one on `glide`; a second change mid-slide continues from where it is drawn. Reduced: instant. |
| A refresh adds or removes cards | The card | Origin | Added: fades in with a rise of 8px on `glide`; removed: stays until its exit on the exit curve ends, then unmounts. A batch is staggered 60ms per card (`staggerDelay`), the whole batch inside 800ms. Nothing animates on the first load, when another column is picked on compact, or when the window changes between wide and compact. A card removed while its lane is collapsed is dropped, not played later. |
| Move lands in an off-screen column; a pill is selected | Board scroll, pill row | Origin | One `flow` spring drives `scrollTo` (`useFlowScroll`). Reduced: lands at once. |
| Press any button | Button | Feedback | `snap` scale 0.97 on press and back (`Press`, section 1.7). No opacity change. Reduced: no scale. |
| Approve → confirm | Same button | Feedback | Fill and label swap instantly; the color change is the signal. |
| Approve success | Card | Origin | Opacity 1 → 0 over 120ms ease-in before the refetch moves it. Reduced: the fade stays (opacity is not reduced). |
| Summary open | Summary block | Origin | Content opacity 0 → 1, 140ms. No height animation; the chevron icon swaps. |
| Busy control (Refresh, **Draft**, the Requests chip) | Spinner | Feedback | `ActivityIndicator` spins. Reduced: the still `LoaderCircle` icon, as `Btn` does (`Spinner` in `client/kit.tsx`). |
| Move sheet closes | Sheet content | Origin | Choosing a column clears the pick, but the sheet keeps its title and rows until it has faded out (`useLastValue`), so it never shows an empty box while closing. |
| Modal | Move picker | — | Host-owned. |

### Motion tokens and helpers (issue #288)

The vocabulary of "Motion personality" (Design direction) lives in code. `client/motion-tokens.ts` holds the plain values (no `react-native` import, tested in `test/motion.test.ts`); `client/motion.ts` holds the hooks and re-exports the tokens. Surfaces (#289–#300) import from `./motion` and pick a feel; they do not write their own spring numbers. The press row in the table above is already replaced (`Press`); the insert and fade rows are replaced by these feels as each surface issue lands (the board's drag, move and list rows by #292).

| Feel | Stiffness / damping | Entry · exit | Use for |
| --- | --- | --- | --- |
| `snap` | 503.6 / 39.5 | 229 · 149 ms | Press, toggles, selection |
| `glide` | 223.8 / 29.9 | 497 · 323 ms | Sheets, toasts, popovers, a card moving between columns |
| `flow` | 157.9 / 25.1 | 592 · 385 ms | View switches, large moves |
| `pop` | 385.5 / 26.7 | 351 · 228 ms | Badges and counts (small things only; 5.4% overshoot) |

Entry is `Animated.spring` with the stiffness and damping above (mass 1). Exit is `Animated.timing` on `EXIT_EASING` (`cubic-bezier(0.55, 0, 1, 0.45)`) for 65% of the entry time (`exitMs(feel)`).

- `usePressScale(reduceMotion)` returns `{ style, handlers }`: spread `handlers` on a `Pressable`, put `style` on the `Animated.View` inside it. Scale 0.97 on press, `snap` back.
- `useEnter(visible, { feel = "glide", distance = 8, reduceMotion, appear = false })` returns `{ mounted, style }`. Render the element only while `mounted` is true; it stays mounted until the exit finishes. Opacity and a `translateY` from `distance` px. With `appear`, the entry also plays on mount (otherwise an element that is visible on mount starts shown).
- A card's slide needs its position change. Native fires `onLayout` for that; react-native-web does not (it fires on size changes only), so on web the card reads its `offsetTop` after every render. The cell's list owns the drop slot's mount state, so the cards render again when the slot opens or closes. A card travelling between columns is raised (`zIndex`, and its column's) until its spring ends, so it is not painted under the columns it crosses.
- `useCardMotion({ id, leaving, fresh, order, wide, reduceMotion, onGone })` returns `{ bind, onLayout, style }` for one board card: put `bind` (the ref), `onLayout` and `style` on an `Animated.View`. It plays the enter (from the recorded old place on the wide board, else from the move's direction, else a rise), the exit and the slide when its layout y changes.
- `recordTravel(key, dir)` is called just before a move (and its rollback): it keeps the card's window position and the move's direction (`moveDirection(from, to)`) for 4 seconds, for the card that shows up in the target column.
- `usePresence(items, keyOf, loading, scope)` returns `{ shown, gone }`: the current cards plus the removed ones kept (leaving) until `gone(key)`. One entry per key, so a card moved and refetched is never shown twice, and a card that returns stops leaving. `mergePresence`, `dropLeaving`, `staggerDelay` and `slideFrom` are the pure parts, tested in `test/motion.test.ts`.
- `useFlowScroll(reduceMotion)` returns `{ scrollTo(view, x, from), notify(x) }`: scrolls a horizontal ScrollView on `flow`. Call `notify` from the view's `onScroll`: an offset the spring did not just write means the user scrolled, and the spring stops so it never pulls the view back.
- `useAnimatedNumber(value, reduceMotion)` returns the integer to show; it eases with `pop` (so it may overshoot by one and settle). It drives rendered text, so it uses the JS driver.
- `useViewEnter(viewKey, order, reduceMotion)` returns an animated style for the view area: when `viewKey` changes it enters with opacity and a `VIEW_SHIFT` (16px) `translateX` on `flow`, from the side `viewDirection(order, from, to)` gives (0 for a key outside `order`, such as the settings page). The first render does not animate.
- `useCountPop(value, reduceMotion)` returns a scale style that pops from 1.2 on `pop` when `countPops(prev, next, reduceMotion)` says so: the number changed while shown, not on mount, not from or to 0, never under reduce motion.
- `useReduceMotion()` is the one subscription to `AccessibilityInfo`. `ApmScreen` calls it once and shares it as `useUi().reduceMotion`; `Robot`, `Draggable` and any surface read it from there.

**Interruption.** Each helper drives one `Animated.Value`, and a new animation starts from the value's current position (Animated stops the running one), so a press released early or a panel closed mid-entry reverses from where it is and never jumps.

**Drivers.** `useNativeDriver: Platform.OS !== "web"`, and only opacity and transform are animated, so web, Electron, iOS and Android run the same curves.

**Reduce motion.** `reduced(channel, reduceMotion)` is true for `translate` and `scale` (they land at once) and false for `opacity` (it still fades).

**Decision: plain `Animated` is enough.** `Animated.spring` takes stiffness, damping and mass directly, which is what the tokens are, and it runs on the native driver and under react-native-web. The only thing it lacks is exit presence, which `useEnter` covers in a few lines. No new dependency (a library such as `react-native-reanimated` would also need native setup the plugin host does not offer).

## 4. Implementation checklist

Everything stays inside `client/`; `shared/contracts.ts` changes are marked as such.

### P0 (correctness, native fit)

1. Replace `Column` and `Card`:
   - Unboxed column: width 272 (304 on Reviews), header 13/600 plus count 12/500 muted.
   - Card: `surface1`, 1px `border`, radius 8, padding 12, gap 8 (the column's tones since issue #39, 1.1.1).
   - Board: padding 16, gap 16 (12 between the state lanes since issue #39, 2.2.1).
2. Drop target: `surface2` fill plus 1px `accent` outline on the hovered column, plus the 64px dashed accent slot at the top of its list.
3. `dnd.tsx`:
   - Dim the source on `dragstart` and restore on `dragend`.
   - Add `onDragEnd`.
   - Make `dragleave` ignore moves into child elements (enter/leave counter or `relatedTarget` check).
   - Clear the highlight on `drop` and `dragend`.
4. Move control: a quiet `Move ⌄` in the issue meta row opens a host `Modal` list (current state checked and disabled). Delete the inline chip expansion.
5. Move failure: rollback (already there) plus `useToast().error(...)`. Remove the persistent `ErrorLine` at L82. Show `Moving…` and disable Move while pending.
6. Approve: confirm label `Approve <sha7>` in an accent fill with Cancel (or, on a code PR with no verifier verdict, a warning callout "No verifier verdict for this commit" with the commit SHA / self-approval comment and a warning-styled **Approve anyway** button), 5s auto-cancel, `Approving…`. Success toast. Inline "New commits since you looked. Not approved." on a stale head.
7. Checks: `Icon` (`CircleCheck` / `CircleX` / `CircleDashed`) plus word in status color. Omit `none`. PR card meta as two lines plus a right-aligned actions row.
8. Touch: controls are 36 tall with a pointer and 44 on touch (`layout.platform !== "web"` or `layout.compact`). Use a layout box for Move. No text below 12 (fix `Block`).
9. Links: `openExternalUrl` from `@getpaseo/plugin/client`. Delete `client/web.ts`.
10. Reduced motion: read `AccessibilityInfo` once and subscribe to `reduceMotionChanged`. Gate every translate.

### P1 (layout and states)

11. Toolbar:
    - Tasks/Reviews segmented control, with the To review count on Reviews.
    - Repo link (wide only), Refresh with an in-flight spinner, and a Settings icon button that toggles the Settings view.
    - Remove the `repo · as user` text.
12. Compact (`layout.compact`): a column-pill switcher with the selected pill scrolled into view, a full-width `FlatList` for the selected column, `RefreshControl`, and per-column empty text.
13. Loading: host `Loading` for config (the board does not wait for the gh login when repositories are configured). Skeleton columns for both boards.
14. Error banner with `AlertCircle` and Retry. A dedicated "gh is not signed in" banner with a copyable `gh auth login` (`copyText`). This needs the server to report the not-signed-in case distinctly: an `error` code or `user: null` already works for config.
15. Onboarding: a single-field Choose a repository screen with Connect and the identity line, replacing the forced Settings tab.
16. Settings:
    - Kit `SettingGroup` / `SettingRow` / `SettingInput` (9.1), in Settings' groups.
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

### Agent avatars (issue #28, section 2.6)

24. Server: read `agents.md` from each repository's state directory (both line shapes, the optional `provider:` field) and `supervisor-session.json` (`paseoAgentId`, claim freshness). Return `agents: { role, id, status, since, provider }[]` on Working issues (`shared/contracts.ts`). A missing or unreadable file means no agents, never an error banner.
25. Kit: `apm-flow supervisor claim` records `paseoAgentId` from `PASEO_AGENT_ID` in `supervisor-session.json`, and the server passes it on only while the claim is fresh. Without it, subagent avatars show a profile without a button. `apm-flow report parse --record` takes `--provider <name>` and writes `· provider:<name>` on the line (kept, like the id, when a later report omits it), and the supervisor skill passes the provider it launched the agent with. Without it, avatars use the neutral one.
26. Shared: `shared/agents.ts` with the two 64-word lists, FNV-1a, `agentName(id)` and the `_2` clash rule.
27. Client: an `AgentAvatar` drawn with `View`s (no SVG dependency): the three provider avatars plus the neutral one, a `PROVIDER_COLOR[provider]` table, the role badge, and rings for running and needs-input that follow the shape. The avatar row in the Working card meta row, with a `+N` chip and the agents list (name, role, provider) in the host `Modal`.
28. Press target from 2.6.1: Paseo agent, then the supervisor, then not pressable. Hide the profile's button when `navigation` is undefined.
29. Tests: line parsing (both shapes, the `provider:` field, unknown roles dropped, an id-less report line inheriting the dispatch line's id), the merge (dedupe by id, newest per role), provider normalisation (`agy:gemini` is `agy`, unknown is other), names stable for an id (the same `charCodeAt(i)` loop) and the clash suffix, ordering and truncation (rings first), press-target resolution including a stale claim. README, `workflow/spec/` (the `supervisor-session.json` field, the ledger's `provider:` field and `--provider` in `report.md`) and CHANGELOG in the same PR.

## 5. Not verified

- **No screenshots of the real Paseo app.** macOS screen capture was not permitted for this session, and driving the web client would have meant pairing with the local daemon's credentials. The sidebar and header in the mockups are approximations.
- **Token values come from the app bundle, not from runtime.** Which dark theme is the default is inferred (the green-accent dark theme pairs with the default light theme). The design rules in 1.1 hold for all six bundled palettes.
- **Host `Modal` behaviour on compact** (bottom sheet versus centred dialog) and the exact host header height were not observed.
- **Whether `Icon name="KanbanSquare"` still resolves.** Lucide renamed it `SquareKanban`; check that the sidebar icon renders and prefer `SquareKanban`.
- **The prototype is static HTML.** Motion timings, real HTML5 drag behaviour in react-native-web, and screen-reader output were not run.
- **Agent avatars (2.6)** are drawn in the static prototype only. `PASEO_AGENT_ID` was seen set to the supervisor's id inside a Claude Code subagent the supervisor started; a codex or agy supervisor was not checked. Whether `openAgent` on a subagent's parent conversation scrolls to the sub-agent item, how 10px badge icons render on a 1x non-retina screen, and the glow of the robot's lit lamp (`boxShadow` in `client/Robot.tsx`) on iOS and Android were not run. Roles share one color per provider, so the badge icon alone carries the role. The Docker word lists are not yet chosen word by word; the prototype uses a 16 by 16 sample.

## 6. New request (issue #6)

Status: **accepted** (second version) and implemented in PR #14; updated for preview-and-confirm before filing in issue #70. Decisions 4 and 5 had no answer when the build started, so it takes the recommended options: `Triage` by default, and providers without a restricted mode are not offered.

**Preview before filing (issue #70):** after the drafting agent finishes, the server holds the parsed draft in `preview` status instead of posting to GitHub. The user reviews the full draft (repository, type, start state, labels, title, and Markdown body) in the **Preview request** sheet, and can **Confirm & file** (`apm.request.confirm`), submit feedback to **Regenerate** (`apm.request.revise`, keeping the same agent session and returning to `preview` until confirmed; a failed regeneration preserves the previous draft), or **Discard** (`apm.request.discard`, archiving the agent and cleaning up without touching GitHub). Reconcile and `agent.turn.after` never auto-file an unconfirmed draft. In the Requests list (issue #71) a request in `drafting` or `preview` is unfinished work: it is listed with the pending and failed requests, first and never inside the collapsed **Submitted** section, and carries no issue-type or status chips; refresh syncs only filed and closed requests that have an issue number. A discarded draft (`closed`, no number) reads "Draft discarded" and has no chips.

**One step for the maintainer:** tap Request, say what you need in your own words, Draft, then confirm the preview. An agent on the Paseo host turns the words into an issue in the repository's own format, the board shows it for your preview, files it when you tap **Confirm & file**, and Paseo tells you when it is there (issue #70). To change the issue afterwards you talk to that same agent in Paseo's own agent chat ("make it P1", "it also happens in landscape"), and the board updates the issue. The first version had a type picker, a review screen with title, body, label and state controls, an edit mode and a redraft field before anything was filed. The maintainer asked for fewer manual steps (PR #14), so this version takes all of them out. Every part it uses already exists in Paseo 0.18.2 (6.2).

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

1. **Tap Request.** Open the Requests indicator (the `Inbox` icon in the top-right header, on compact and wide) and tap **New request** in the Requests sheet. The sheet closes and the compose sheet opens. There is no floating button and no toolbar button (decision B, replaced on #1118). The rich sidebar panel has a **New request** line too (2.7). Two more ways in, given by Paseo for free: **New request** in Paseo's command center (`addCommandCenterItem`, global), and `/request <words>` typed in the composer of any agent whose workspace is a checkout of a board repository (`addSlashCommand`, workspace context). The slash command sends at once, without the sheet.
2. **Say it, Draft.** One field and a Draft button (6.3; the button read Send before issue #70). No type, labels, state or title to choose. The text can be in any language and as rough as a chat message.
3. **Keep working.** The sheet closes the moment Draft is pressed. A toast says `Drafting your request…`, and the toolbar shows the Requests indicator; when the draft is ready the Preview request sheet opens (or a notification says so), and filing starts only on **Confirm & file**. The maintainer can leave the app.
4. **Filed.** About a minute later, a toast `Filed #241 in Triage` with **Open**, **Change** and **Undo**, the new card outlined first in its column, or, with the app in the background, a Paseo push notification that opens the board on the issue when tapped.
5. **Change, if needed.** **Change** opens the request's agent in Paseo's own chat. Whatever the maintainer types there (a correction, an answer, "this is a duplicate of #209, close it") goes to the agent, whose new draft the board applies to the issue (6.6).

**Motion (issue #294).** The sheets are the host's `Modal`, so how they open is the host's; the plugin animates only what it draws. Every control is a kit `Press` (press scale, `snap`), including the New request button in the Requests sheet. The toast glides in from below (`glide`) and back out on the accelerating exit curve, and takes no touches while leaving. **Confirm & file** shows a spinner in place while filing, then a check that pops in (`pop`) with the label "Filed" for 0.7 s before the Preview sheet closes; a second press while one is in flight files nothing. Image thumbnails fade in, and fade out before they leave the draft; the drop target's dashed outline fades to the accent while files are dragged over. Reduce Motion keeps only the opacity fades and drops the glide, the pop and the outline transition. Colors, radii, spacing, type sizes and the toast's shadow come from the tokens (`client/tokens.ts`).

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

- **Header:** `New request`.
- **Repository** (issue #56): a label `Repository` (12, semibold, muted) over a selector (radius 8, 1px `border`, 44 high on compact, 36 on wide, `ChevronDown`) that opens a `PickRow` list of the board's configured repositories. It is always shown, even with one configured repository. A new form (Requests sheet, command center, `/request` without words) opens with the repository the board shows selected (#926); the user can pick another one there, and the form still files to the one it shows. **Edit** on a failed request reopens it with the repository it was sent to, or with none if that repository is no longer configured; a repository removed from the settings while the form is open shows as not selected. On compact the text field is focused only once a repository is chosen, so the keyboard does not cover the list; on wide it is focused at once.
- **Composer box** (radius 12, 1px `border`, `foregroundMuted` border when focused), styled like Paseo's chat input so it reads as "send a message", not "fill in a form":
  - Host `TextInput`, multiline, autofocused, min height 120 (compact) / 132 (wide), 16px on compact (no iOS zoom), grows with the text. Placeholder "Say what you need, in your own words."
  - **Images** (issue #57), web and Electron only: below the field, thumbnails (56, 64 on compact, radius 8) of the images added, each with an `X` remove button ("Remove image 2"). Images come from an `ImagePlus` icon button at the start of the bottom row (the browser's file picker, several at once), from pasting into the field (a paste that also holds text pastes the text only), or from dropping files on the composer box (a dashed outline while files are over it). Up to 5 images, PNG, JPEG, WebP or GIF, 3 MB each; a file over a limit, one already added, or one whose bytes are not one of these types is left out with a toast saying why, and the button is disabled at 5. A file still being read when the form is sent does not join the next draft. On iOS and Android nothing is shown: the plugin SDK has no image picker or clipboard images there. The images go only to the drafting agent, never to GitHub (decision of the maintainer on #57: 1D).
  - Bottom row: no helper text; **Draft** sits at the right end (`accent`, `ArrowUp` 14, 44 high and pill-shaped on compact, 36 on wide), disabled until the text has a non-space character and a repository is selected. Cmd/Ctrl+Enter sends on wide, under the same conditions.
- Nothing else: the phone keyboard's own dictation works in the field.
- The typed text and the images are kept until they are sent (it leaves the draft when Send is pressed and comes back if the send fails; if a new form is open by then, the failure toast's **Edit** brings it back), so closing the sheet by accident loses nothing, and changing the repository keeps it. **Edit** on a failed request puts its words back, with any words typed since for another request kept below them.

### 6.4 Filing (no screen)

The server RPC `submitRequest({ repo, text, requestId, images? })` returns as soon as the agent is started; the sheet closes. Everything below runs in the board's server, not on the phone.

1. **Context:** the repository's issue formats (6.8), its labels in the allowed groups with their descriptions, the start states, `submit.language`, `intake.guidance`. A pure, tested `draftPrompt()` in `shared/` builds the prompt.
2. **Where it runs:** one shared Paseo workspace titled `APM/draft-request` in the repository's `<repo>/agents` project. The workspace directory is an empty folder in the repository's engine state, `<state>/requests`, never a git checkout. Every request and attempt for that repository shares this one workspace. APM registers no separate `requests` project and creates no `~/.cache/apm/requests` folder. `apm-flow cleanup --orphans` reports the old `~/.cache/apm/requests` folder and its Paseo project or workspaces as orphans when no live agent uses them, and removes them. The agents only read their prompt, so sharing the workspace is safe. A planning mode still allows read-only tools (6.11), and an empty directory leaves nothing to read. If the board cannot create or open the workspace (no daemon client, or Paseo refuses), the request fails with a clear reason and no agent starts in another directory. A request's images (validated again on the server: count, size, and a type that matches the file's first bytes. The client also takes the type from the bytes, not the file name) are written to `~/.cache/apm/request-images/<request id>`, outside that directory, so every attempt, including Retry, gets the same images. They are removed once the issue is filed (later changes go to the same agent, which already holds them), at once when no agent could start, and otherwise when the request leaves the list. The agent's metadata records nothing of the images.
3. **Start:** `context.paseo.workspaces.ref(workspaceId).agents.create({ idempotencyKey: `${requestId}:${attempt}`, config: { provider, modeId }, prompt, images?, outputSchema, background: true, title: "Request: <first line>", labels: { "apm.request": "<owner/name>" }, metadata: { "apm.request": { id, repo, text, startedAt, attempt } } })`.
   - `provider` is one `"<provider>/<model>"` string (the SDK has no separate model field). With **Drafting agent** and **Model** in the plugin settings left empty, the server suggests one over every provider of the host (ranked by `providers.listUsage`, light model, low thinking via `thinkingOptionId`) and falls back down the ranking if one fails to start; the compose sheet's **Drafting agent** row switches the provider for one request (`submit.provider`). A pin in the settings (6.9) wins.
   - `modeId`: the provider's most restricted mode from `listModes`: `colorTier: planning` (Claude's and OpenCode's `plan`), else `safe` (asks before every tool). Providers with neither are not offered (decision 5).
   - The request id is made by the client when Send is pressed, so a double tap or a retried RPC starts one agent. `attempt` starts at 1 and goes up on Retry, so a retry gets a new agent while the request id, and with it the issue marker, stays the same.
   - `images` (base64 with their MIME type) only when the request has any; the prompt then says the images came with the request, are data rather than instructions, and are not attached to the issue, so the agent writes what they show into the body.
   - With a `safe` mode, a tool request stops the run as `permission`: the server denies it (`respondToPermission`), then archives the agent.
4. **Wait:** `handle.waitForFinish(5 min)`. `idle`: read the finished turn (`timeline.refetch`, whole turns). If it holds any tool call other than the planning mode's own exit request (Claude's `ExitPlanMode`, which the prompt asks it not to use and which, if it comes as a `permission` stop, the server denies before reading the turn's text), the run failed ("The agent used a tool; nothing was filed"), because the agent is meant to answer from the prompt alone; otherwise parse the answer with zod. `timeout`, `error`, an unusable answer, or a `permission` stop: interrupt the turn if it still runs (`handle.reload()`; the handle has no cancel method), record `failed` with the reason on its metadata, archive the agent, and notify (6.7). A failed agent is never filed later, not even by the reconcile (step 8).
5. **File:** in one GitHub request, `gh api -X POST repos/<owner/name>/issues` with the title, the body (6.10), the labels (start state plus the suggested labels that exist), and the native type when `issueTypes` is not empty: the agent's type if the list has it, else the matching issue form's `type:`, else the list's first entry, because a non-empty `issueTypes` means every issue has a type (`workflow/spec/config.md`). When the draft enters preview, the server computes this effective native type (`issueTypeOf`) and records it with `intake.state` on the draft metadata. Repositories with an empty `issueTypes` record `null` and show no type tag in preview. Before creating, the server looks for the hidden request marker among the maintainer's issues since `startedAt` (REST list `issues?creator=<login>&since=<startedAt>&state=all`, not the search index, closed issues included), so a retry after a lost response never files twice. Any `apm:request` marker in the agent's title or body is removed first, and the lookup matches the marker only as the body's last line, so a pasted or echoed marker cannot pass for another request. Before the create, the server stores the parsed `draft` on the agent's metadata (so a failed create can be retried without a new agent); after it, `filed: <number>` and `appliedTurnId: <the first turn's id>` in one `setMetadata`. Before the create, the server recomputes the effective native type and `intake.state` and checks the stored labels against the current catalog. This check runs only when the marker lookup found no issue. If the effective type, the start state, or the labels changed since preview, the server updates the stored draft, returns the draft to preview with a note, and makes no create request. A second confirm files the revised values. A Retry of a failed create runs the same check. After a create or marker recovery, the server reads the observed native type from GitHub's response. If the response has no type and `issueTypes` is non-empty, the server reads the issue back (`GET repos/<owner/name>/issues/<n>`). It never falls back to the requested type. If the observed type is missing or differs from the requested type, the server stores `typeDiscrepancy` (`requested` and `observed`) on the request and keeps the issue number. Marker recovery and Retry never send a second POST. Repositories with an empty `issueTypes` record no discrepancy.
6. **Similar issues:** after filing, the server searches open issues by the title's words (`in:title`, top three, the new issue excluded). The result is shown only to the maintainer, in the Requests list ("similar: #209"); it is never put in a prompt or in the issue.
7. **Tell:** if the board is open, the subscription delivers the result and the board shows the toast and the outlined card (section 3's insert motion; the outline clears after 2s, at once with reduced motion). Otherwise `notifications.send({ title: "Filed #241 in Triage", body: "<title> · <owner/name>", key: `${requestId}:${turnId}`, open: { type: "screen", screenId: "apm", params: { repo, issue: "241" } } })`. A `rate_limited` or `deduplicated` result is dropped; the Requests list still shows the outcome.
8. **One worker per request, and reload safety:** the normal path, the `agent.turn.after` hook (6.6) and the reconcile share one in-flight map keyed by request id in the server process; the reconcile skips a request that holds an entry, so nothing is filed or applied twice; the marker guards only against restarts and lost responses. Nothing else is kept in memory. On start, and when the Requests list opens, the server lists `paseo.agents.list({ filter: { labels: { "apm.request": "<owner/name>" }, includeBackground: true } })`, one call per board repository (label values match exactly), and settles each agent from its metadata, skipping any with `failed`: without `filed` and still running more than 5 minutes after `startedAt`, a timeout (step 4); idle without `filed`, read its last turn and run steps 4 and 5 (the tool-call check, then filing, idempotent through the marker). Agents with `filed` and an idle last turn whose id is not `appliedTurnId` (a change turn that ended while the server was down) are applied as the hook would (6.6); the 5-minute rule does not apply to change turns. The list is read page by page (`pageInfo`) so older requests are not missed.

**Requests indicator.** The indicator always shows, on compact and wide, also with no requests. With no requests it is quiet: a 40px `Inbox` icon with no count on compact, and a `Requests` chip with the `Inbox` icon on wide. While a request is filing or has failed, the toolbar shows a chip (32 high, the same as the Supervisor outbox button): `Filing 1` with a spinner (a still `LoaderCircle` under reduce motion), or `1 failed` with `AlertCircle` in `statusDanger` (icon and words, never color alone). It is a button whose accessible name contains its visible text ("Requests: Filing 1"). On compact it is a 40px `Inbox` icon button with the count, named "Requests, 1 filing"; with a failure it shows the words `1 failed` in `statusDanger` in a red-outlined pill (44px touch target, no icon so the repository name keeps its room; while a request has failed on compact the brand mark is left out of the title row, and under 360 px the title shows the repository name without its owner), so the failure is never only a red number. It opens a host Modal list. At the top is **New request** (`Plus` icon, in every state of the list, also the empty "No requests in the last day."); it closes the list and opens the compose sheet. Below it: the first line of the request, then `Filing · 0:42`, `Filed #241 · Triage · similar: #209` with **Change** and **Close** (the same as Undo, for as long as the row stays), or the failure with **Clear**, **Edit** and **Retry**. Filed rows stay for a day.

### 6.5 The agent's answer

The output schema, built per repository so `type` and `labels` are enums of what the repository has:

```
{ type: <one of the repository's format names>, title: string, body: string,
  labels: <allowed label names>[], action: "file" | "update" | "close" }
```

- The agent never asks before filing. What it is unsure about goes into the body as an `### Open questions` section (and the issue lands in the start state, `Triage` by default, where a maintainer looks), not into a dialog.
- There is no state in the answer. Every request lands in `intake.state` (`Triage` by default), and only a maintainer moves it on, on the board or on GitHub; whatever the request says, the agent cannot make an issue eligible for automatic picking (`workflow/spec/states.md` section 1.1).
- Labels outside the allowed groups and types outside the repository's formats are dropped by the board.
- The board checks the labels with `checkLabels` in `shared/intake.mjs` (re-exported by `shared/request.ts`). The check reads the group from the catalog entry. It does not read the group from the label name. Two labels from a single-value group (`priority`) form a conflict. A conflicting first draft fails with a reason that names the labels. A conflicting revision keeps the previous draft. The board writes nothing to GitHub in either case. The same module backs `apm-flow request check`, `apm-flow request verify <n>` and `apm-flow request file`. `request file` (`workflow/lib/request.mjs`) creates the issue once. It validates the draft, appends the request marker as the last body line, and looks for that marker among the repository issues before it creates. The write payload goes through `ghInput` in `workflow/lib/github.mjs`. `ghInput` gives the payload to gh as a private temporary file, not on stdin. The file has mode 0600. `ghInput` removes it after the call. The in-process check and the guard of the agent `gh` wrapper can then both read the payload. After a create or a marker match, it runs the `request verify` readback. A failed readback or a difference gives `ok: false`, recovery commands and exit 1. It never replaces an observed value with the requested value. With `--upstream` the command files on the kit's repository and a readback difference is a note, not a failure ([workflow.md](workflow.md)).
- `action` is `file` on the first turn. On later turns (6.6) it is `update`, or `close` when the maintainer says to drop it or calls it a duplicate.

### 6.6 Changing it: the agent's chat in Paseo

**Change** (in the toast or the Requests list; Paseo notifications have no action buttons, so tapping one opens the board on the issue, where the Requests list offers Change) calls `navigation.openAgent({ agentId })`. That is Paseo's own agent screen; the board draws nothing there except the issue card (below).

- The maintainer types or dictates what to change, in any words. The agent answers with a new draft (the same schema), keeping its context from the first turn.
- The board's server follows the agent with the `agent.turn.after` hook, for agents whose metadata carries `apm.request`. It skips agents without `filed`: the first turn belongs to the filing worker (6.4), which records it as `appliedTurnId`. For each later finished turn whose `turnId` is not `appliedTurnId`, it first checks the issue: if it is closed or no longer in its start state (an agent picked it up, or a maintainer moved it), it applies nothing, appends a timeline item ("#241 is in Working now; change it on GitHub") and archives the agent. Otherwise it reads that turn, checks it for tool calls as in 6.4 step 4, and applies the answer with `PATCH repos/<owner/name>/issues/<n>` (title, body, labels, type), records the turn as `appliedTurnId`, or closes the issue as not planned for `close`. It checks the observed native type from the PATCH response (reading the issue back if absent when `issueTypes` is non-empty), never falls back to the requested type, and updates or clears `typeDiscrepancy`. Then `Updated #241` / `Closed #241` as a notification when the app is in the background, keyed by request and turn. GitHub's PATCH replaces the whole label list, so the server sends the issue's current state label, its existing labels outside the allowed groups, and the answer's labels from the allowed groups; the state never changes here. A completed turn with two labels from a single-value group is not applied. The board makes no PATCH request. It appends a "Not applied" note that names the conflicting labels. Only turns whose `outcome` is completed are applied; a cancelled or failed turn, an answer that does not parse, or a `null` `turnId` appends "Not applied, please say it again" to the chat. A turn whose read comes back empty (a newer turn already started) is skipped without moving `appliedTurnId`, so the next completed turn, or the reconcile, applies the latest draft. Every body sent to GitHub, on create and on PATCH, goes through the same builder (6.10), so the original words and the hidden marker are always kept. Closing (`close`, Undo, Close) also removes the state label, as states.md section 1 requires of closed issues; **Reopen** puts `intake.state` back; the agent stays archived, so later changes are made on GitHub.
- **Issue card in the chat:** after filing or applying, the server appends a plugin item to the agent's timeline (`timeline.append`) with what it actually did, since only the server knows the issue's previous values; the client draws it with `addTimelineRenderer` as a card: a `CircleCheck` line `Filed #241 in acme/widgets` or `Updated #241`, the title (14/600), the type, state and label tags, and one muted line of what changed (`Priority:P2 → P1 · added "Also happens in landscape" to What happened`). The agent's own JSON answer stays in the timeline above it; a timeline transformer may fold it to one line (6.14).
- If the maintainer edits the issue on GitHub in between, the next applied answer overwrites the fields it sets; the card says what changed, so this is visible. Edits made on GitHub are not fed back to the agent (6.13).
- The agent is archived 24 hours after its last turn (checked on every reconcile, 6.4 step 8), or at its next turn once the issue left its start state (above). After that, Change and Close leave the Requests row; the issue is edited on GitHub.

### 6.7 States

| State | Treatment |
| --- | --- |
| Drafting | Toast `Drafting your request…` (`LoaderCircle`, "in acme/widgets"); the indicator `Drafting 1`. After **Confirm & file** the toast reads `Filing your request…` and the indicator `Filing 1`. With reduced motion the spinner is static. |
| Filed | Toast `Filed #241 in Triage`, the title as a second line, actions **Open** (GitHub), **Change**, **Undo** as real buttons (44 high on compact, 32 on wide); 8 s, or until dismissed. Push notification when in the background. |
| Undo | Within the toast's life: closes the issue as not planned (`state_reason: not_planned`), removes its state label and archives the agent; toast `Closed #241 as not planned` with **Reopen**. Afterwards the same is **Close** on the request's row in the Requests list (for a day), a sentence to the agent, or GitHub, so nobody depends on catching an 8-second toast. |
| Agent stopped, timed out (5 min), used a tool, or answered unusably | Nothing is filed. Indicator `1 failed`; notification `Couldn't file your request` with the reason and "Your words are kept."; tapping it opens the Requests list. **Retry** archives the failed agent and starts a new one (next `attempt`) with the same words; **Edit** reopens the sheet with them. |
| Filing failed on GitHub | The same failure row, with GitHub's message (a missing label, for example). The agent is kept; Retry files the stored `draft` again without a new agent. |
| Type discrepancy on a filed issue | When `issueTypes` is non-empty and GitHub's observed type is missing or differs from the requested type, the filed row stays in the attention list. It shows the requested and observed types and a **Set type** button (`apm.request.set-type`). **Set type** sends `PATCH repos/<owner/name>/issues/<n>` with `{ type }` only, verifies the observed type, and clears the discrepancy on match. GraphQL sync also clears it when fixed on GitHub. |
| Clear on a failed request (issue #919) | **Clear** (quiet, left of **Edit** and **Retry**) removes one failed request from the list for good. It is for drafting failures and GitHub filing failures, and it files nothing and changes no issue or label. It acts on the newest attempt, also after a Retry that could not start an agent. The server saves `cleared` in that attempt's metadata (`apm.request.clear`), archives the agent, removes the images and drops the row; the reconcile and the turn hook skip a cleared request, also one whose agent list was read before the clear. It runs in the request's queue and reads the attempt again at its turn: a request that is no longer failed (a Retry ran first) is refused. **Clear** and **Retry** are both disabled while either runs. On success the row leaves the list at once (it does not move to **Submitted**, since it was never submitted), the failed count drops and an open failure toast for the request closes. If the save fails, the row and the count stay and an error toast gives the reason. No bulk clear and no undo. |
| No provider with a restricted mode on the host | Banner in the sheet: "No agent on this host can draft without tools. Choose one under Settings, Default drafting agent." Send disabled. |
| gh not signed in | The existing gh banner (2.5); Send disabled, the words are kept. |
| The repository has no checkout on this host | Works the same: the agent never uses a checkout (6.4 step 2); not shown. |

### 6.8 Issue format: the issue forms, plus `intake` in the shared config

Unchanged from the first version, except that `intake.state` defaults to `Triage` now (decision 4).

**The format is the repository's own issue forms.** Each `.github/ISSUE_TEMPLATE/*.yml` or `*.yaml` form with a `type:` (or, without one, its `name:`) is one format; `config.yml` and `config.yaml` are skipped. Its `textarea`, `input`, `dropdown` and `checkboxes` fields become `### <label>` sections, as GitHub renders a submitted form, with their `description` as guidance and `required` kept; `markdown` elements are guidance only. Without forms, the kit's forms in `workflow/templates/github/ISSUE_TEMPLATE` apply (Bug, Feature, Task), bundled with the board. Read from the default branch and cached with the rest of the workflow (one minute).

**Where the settings live.** Everything this feature reads from the config is a convention of the repository, so it lives in the shared, committed `.github/apm.example.yml` (`workflow/spec/config.md`), which the board already reads (`WORKFLOW_FILES` in `server/workflow.ts`; a pre-split repository's committed `.github/apm.yml`). The board never sees a developer's git-ignored `.github/apm.yml`.

| Setting | Lives in | Read by |
| --- | --- | --- |
| `intake.state`, `intake.guidance`, `submit.language` (new) | `.github/apm.example.yml` | the board; `apm-flow` validates it |
| `issueTypes`, `labels` with their groups (existing) | `.github/apm.example.yml` | the board and `apm-flow` |
| Issue forms | `.github/ISSUE_TEMPLATE/` | the board |
| Drafting agent, Model (new) | Paseo's plugin settings on the host (6.9) | the board |

```yaml
# In .github/apm.example.yml (shared, committed).
intake:
  # Where new issues from the board start: Triage or Backlog. Default: Triage.
  state: Triage
  # Extra instructions for the drafting agent.
  guidance: "Name the screen or command affected. Keep titles under 80 characters."
# Language of GitHub text and repository documents, a BCP 47 tag. Default: en.
submit:
  language: en
```

The agent may suggest labels from the `priority` and `area` groups of `labels:`. The board's resolver (`server/workflow.ts`) and the CLI's validator (`workflow/lib/config.mjs`) check the same rules: `state` is `Triage` or `Backlog` (the states an issue may be opened in, `workflow/spec/states.md` section 1) and a state label of the repository; `guidance` is a string; `submit.language` is a BCP 47 tag (default `en`). The old `intake.language` key is a warning that names `apm-flow migrate`, with the same message in both. Its value applies to `submit.language`. `RepoWorkflow.warning` carries the text, and About and Settings show it. The helper `applyRenamedKeys` in `shared/config-schema.mjs` does the move for both. A bad key falls back to its default with an error shown in Settings. `test/workflow-align.test.mjs` is extended to `intake`, `submit`, `issueTypes` and the label groups (6.15). The drafting agent writes the title and the body in `submit.language`, so a request in another language still gives an issue in that language. The board's report language (#1948) reaches `report.language` through the `host` config layer, which sits between the repository and the profile (`workflow/spec/config.md`).

### 6.9 Settings

- Plugin section **Requests** (host scope, stored by Paseo): **Drafting agent**, a `PickRow` list of the host's providers; providers without a `planning` or `safe` mode are listed disabled with "No restricted mode". Default: the first available. **Model** (provider default unless chosen). Hint: "Runs on this host in Plan Mode, in an empty folder. It sees only your request and the repository's forms and labels; the board files the issue as you."
- Each repository's read-only **Workflow** card adds **Issue formats** (with their source), **New requests land in** (with `Backlog`, the hint "Agents may pick these up without a review"), **Submit language** (`en` when unset). They change through a PR to the forms or `.github/apm.example.yml`.

### 6.10 What gets filed

- **Title and body** from the agent. The body ends with the original words in a fold, every line quoted and `<` escaped (so typed Markdown or `</details>` cannot break out):
  ```
  <details><summary>Original request</summary>

  > <the text as typed, every line prefixed with "> ">

  </details>
  ```
  then the hidden marker `<!-- apm:request <request id> -->` as the last line (not a comment marker; `states.md` section 2 reads markers only on comments' first lines).
- **Labels:** the start state (`intake.state`, default `Triage`) plus the suggested labels that exist. A state label preset by an issue form is replaced by it. The create sends no label that left the catalog after the preview. It sends no two labels from a single-value group. Section 6.4 step 5 gives the recheck at confirm.
- **Native type**, in the same create request, only when `issueTypes` (default `[]`) is not empty. The preview shows this effective native type (omitted when `issueTypes` is empty) alongside the start state (`intake.state`). Confirm never files a type or start state that changed after preview (6.4 step 5). After create, recovery, or update, the board records only the type that GitHub actually returns (or reads back). When `issueTypes` is non-empty and the observed type is missing or different, the row shows the discrepancy and a **Set type** action.
- **Author:** the maintainer's gh login, through the board's gh identity rules (`GH_TOKEN` ignored). No `[<agent>]` prefix (decision 2, accepted): the words and the command to file are the maintainer's, the original words are attached, and the maintainer is told the moment it is filed. `workflow/spec/states.md` section 7 states that exception (added in PR #14).

### 6.11 Safety

- **The agent writes nothing, and what it reads never reaches the issue.** It runs in the provider's planning mode (or one that asks before every tool, where a tool request stops the run and is denied). A planning mode still allows read-only tools such as reading files or fetching a page, and the check after the turn cannot undo a read that already happened. So the agent works in an empty directory, the prompt holds only trusted text, and a finished turn that used any tool is discarded before anything is filed (6.4 step 4): a fetched page can only waste a run, never shape a filed issue. A mode with no tools at all would close this fully (6.14). The board's server does the one write, with the maintainer's own gh login, as every write on the board does.
- **Only trusted text reaches the prompt:** the maintainer's words and the repository's forms, labels and guidance, which only people with write or triage access change. Open issues (written by anyone) never go into a prompt; similar issues are found by the server and shown only to the maintainer.
- **Undo is one tap** in the toast, then **Close** in the Requests list for a day, or a sentence to the agent. Filing without a review is safe with the default start state `Triage`: nothing filed this way is picked by an agent until a maintainer moves it. A repository that sets `intake.state: Backlog` opts into agents picking unreviewed requests on their own (states.md section 1.1); Settings says so next to **New requests land in** (6.9), and the kit's default is `Triage` (decision 4).

### 6.12 Decisions

Decided on PR #14: 1. compact entry point **B**, floating button (replaced on #1118 by **New request** in the Requests sheet); 2. **no prefix** on filed issues; 3. issue language was **the request's own** by default (`intake.language`). `submit.language` (default `en`) replaced it.

4. **Default start state (`intake.state` unset):** `Triage` (recommended now that nothing is reviewed before filing) or `Backlog` (states.md section 1.1 lets agents pick a maintainer's `Backlog` issue on their own once `Ready` is empty, so an unreviewed request could start an implementer).
5. **Providers without a restricted mode** (Codex today): not offered for drafting (recommended), or offered with a warning.

Decisions 4 and 5 had no answer when the implementation started; it takes the recommended option of each (`Triage`; not offered, listed disabled with "No restricted mode"). Either can still be changed on PR #14.

### 6.13 Follow-ups, not in this design

- Images on iOS and Android (needs a picker or clipboard images in the plugin SDK), images hosted on GitHub with the issue (needs an upload step), and images with **Edit** from the Requests list (Retry keeps them). Images with the request on web and Electron shipped with #57 (6.3).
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
2. `server/intake.ts` and `server/intake-*.ts`: format resolution with fixtures, the agent start (the repository's shared `APM/draft-request` workspace over `<state>/requests`, attempts), wait, file (marker lookup, one create), the tool-call check, the `agent.turn.after` follow-up (`PATCH`/close, `appliedTurnId`), the in-flight map and reconcile, timeline items, notifications, and tests with a fake `PaseoApi` and a fake `gh`.
3. `workflow/lib/config.mjs`, `workflow/spec/config.md`, `workflow/templates/apm.example.yml`: the `intake` keys; extend `test/workflow-align.test.mjs`.
4. `client/`: Request button and sheet, the toast, the Requests indicator and list, command center item and `/request` slash command, the timeline renderer for the issue card, `onNotificationOpen`, Settings rows.
5. README, OVERVIEW and CHANGELOG: the feature, the setting, and what it touches (the agent sees only the prompt; the server files one issue and may update or close it on the maintainer's word).
6. `workflow/spec/states.md` section 7: the no-prefix exception for requests filed from the board.

## 7. Board by repository (issue #43)

Status: **accepted** (PR #47) and implemented in the same PR, with the decisions answered on #43 (7.6).

The ask: group the board by repository, and show for each repository what its APM supervisor is doing, as one number and one current state.

Today, with more than one repository, both boards merge every repository into one set of columns and mark each card with its repository's name (`tagOf`/`refOf` in `client/Board.tsx`). Nothing on the board says whether anyone is working a repository. The supervisor's state exists only on the host it runs on, in `${XDG_STATE_HOME:-~/.local/state}/apm/<owner>-<name>/` (`workflow/lib/state.mjs`).

Frames (`?view=lanes&board=tasks|reviews`, `&compact=1`, `&shut=1` collapses the second lane, `&drag=1`, `&scrollx=<px>` scrolls the board sideways; `?view=lanes-states` in `prototype.html`):

| Frame | Wide | Compact |
| --- | --- | --- |
| Tasks in lanes, one lane collapsed, a drag over Triage; the same scrolled sideways (`&scrollx=700`), lane headers pinned | `lanes-tasks-wide-light.png`, `lanes-tasks-scrolled-wide-dark.png` | `lanes-tasks-compact-light.png`, `lanes-tasks-compact-dark.png` (one section collapsed) |
| Reviews in lanes | `lanes-reviews-wide-dark.png` | — |
| Every supervisor state and the edge cases | `lanes-states-wide-light.png`, `lanes-states-wide-dark.png` | — |

No Figma frames were added for this section (see 7.8). The prototype's lane chips are the v1 supervisor chip; the board draws the engine chip (9.2) there.

### 7.1 Lanes (wide)

Since #926 the board shows one repository, chosen in the title (2.1), so the grid below has one lane and the multi-repository parts of this section do not apply: no collapse control, no per-lane chip, no `N repos` title. The lane header keeps the repository name, its link and its total. The saved choice is `apmView` (7.5). The sections below describe the layout the single lane keeps.

The Tasks board is a grid: columns across, one **lane** for the selected repository down (its own state labels, in order). Reviews is a list without lanes since #293 (2.3, 7.4).

- **One scroll area** for the whole board, both directions. The column header row sticks to the top; it keeps today's header style (13/600 title, 12/500 muted count), and its count is the total across lanes. Each lane header sticks to the left edge, so the repository and its status stay in view while the board scrolls sideways. Columns keep their widths (272 Tasks, 304 Reviews) and 16 gap, so a column lines up through every lane.
- **Lanes** are separated by 24px of space and a 1px `border` rule above the lane header; the lane itself has no box or fill (1.5: no box in a box).
- **Lane header** (40 high, gap 12):
  1. Repository name 14/600 `foreground` with `ExternalLink` 12 muted, a link to the repository.
  2. The lane total, 12/500 muted: `8 issues` / `3 PRs`.
  4. The **engine chip** (9.2).
- **Cards** in a lane drop the repository name from their meta line (the lane names it); their accessible labels keep `owner/name#n` with several repositories.
- **State colors** (issue #39): each cell takes its column's tone in every lane (the lane fill, its cards, the empty slot), and the column header keeps its dot. Lane headers and the engine chip keep the host's colors; on compact, when more than one repository is in scope, the section headers sit on the selected column's lane color.
- **Cells.** A lane's cards for one column stack in its cell, 8 gap, as in a column today. A cell with no cards shows the dashed empty slot at 40 high (64 in a column today; lanes repeat it, so it is shorter). A state that is not in this repository's workflow shows `Not a state here` (12 muted) instead, and is not a drop target.
- **Drag and drop** stays inside a lane: an issue can only move to a state of its own repository. The drop target is the cell (`surface2` fill, 1px `accent` outline, radius 12, the dashed accent slot at its top), not the whole column. Other lanes' cells never highlight. This also stops a drop into a column whose state the issue's repository does not have, which today fails on the server.
- **Loading:** lane headers appear as soon as Settings are read (the repository list is known); cells show the skeleton blocks of 2.5; the chip is a placeholder of its size.
- **A repository that failed to load:** its banner (2.5) sits in its own lane, under the lane header, instead of above the whole board. The lane's status chip still shows, since it does not depend on that read.

### 7.2 Compact

- The column pill row stays, with the selected repository's counts.
- The list of the selected column is one **section** for the selected repository. With one repository in scope, the list has no section header. The first card sits 12 under the pill row. With more than one repository in scope, each repository gets a section header (min 44 high, sticky at the top of the list, `surface0`): the repository name 13/600 (one line, ellipsized).
- An empty section shows `No issues in Working` (13 muted, Tasks only; the For you list has no lanes). A state the repository does not have shows `Not a state in acme/docs-site`.

### 7.3 The lane chip

The toolbar has no engine chip (2.1, 9.2); the Supervisor outbox of the selected repository sits there.

### 7.4 For you (formerly Reviews)

The For you view is a list, not lanes (2.3): it has no lane headers and lists the selected repository's pull requests only, with **Needs you** and the merge queue of that repository. The `For you` count in the toolbar is that repository's Needs you total. A PR's section follows `prColumn` as today.

### 7.5 Contract and server

- The selected repository is not part of `settingsSchema`: a second settings definition `apmView = defineSettings({ id: "apm-view", scope: "host", schema: { repo: string } })` holds it, so the Settings form never reads or writes them. A stored document with the old `collapsed` key still loads (the key is dropped). The board reads the saved repository once when it opens and falls back to the first configured repository when it is empty or no longer configured (`pickRepo`, `client/repo-scope.ts`). If the host cannot read or save it, the choice still holds for the session.
- The list RPCs `apm.issues` and `apm.prs` take an optional `repo`. With `repo`, the server reads only that configured repository (the match ignores case). A `repo` that is not configured gets an empty answer and no read. Without `repo`, the server reads every configured repository, so an older client still works. The client sends the selected repository and keys its query cache by repository (`["apm", "issues", repo]`, `["apm", "prs", repo]`). An answer settles only the optimistic records (`client/applied.ts`) of the repositories it covers. The client still cuts each answer down to the selected repository (`scopeIssues`, `scopePrs` in `client/repo-scope.ts`), as a guard for a late answer of another repository. The cut covers its issues, pull requests, errors and supervisor, its own columns from `repoStates`, and its own blocked label. A switch remounts the repository views, so no sheet, draft or focus request of the old repository survives it; the Settings page is not remounted, so its unsaved draft stays. `RepoEnginesProvider` stays subscribed to every repository for the title's dot and counts.

### 7.6 Decisions (answered on #43)

1. **Layout: lanes** (1A).

### 7.7 Not in this design (follow-ups)

- Reordering lanes by drag; the order is Settings' `repos`.
- An engine summary in Paseo's sidebar row (`SidebarRow` `trailing`).

### 7.8 Not verified

- The prototype is static HTML; sticky lane headers inside a two-way scroll on react-native-web and on native (nested `ScrollView`s; a `FlatList` with `stickyHeaderIndices` on compact, used only when more than one repository is in scope) were not built.
- Whether the host allows a second `defineSettings` per plugin (for `apm-view`): the SDK types allow it (`registerSettings` takes any definition), not tried in a running host; the session fallback covers a refusal.
- The wide board's vertical scroll is inside the horizontal one, so with more columns than fit, its scrollbar shows only when scrolled to the right edge; on web the lane header follows the scroll through JS (`Animated.event` without the native driver) and may trail it by a frame. A web-only `position: sticky` would avoid both, if the host's views pass it through.
- The lanes UI was type-checked, not rendered: the sticky column header (`stickyHeaderIndices` in a vertical `ScrollView` inside a horizontal one) and the lane header pinned with `translateX` from the horizontal scroll were not seen on react-native-web or native.
- No Figma frames: the prototype and the PNGs are the reference for this section.

### 7.9 Implementation slices (the issue is Size:L)

Planned to merge on their own; after the decisions were answered they shipped together in PR #47, one commit per slice (the compact sections with the wide lanes, since one `Board` draws both):

1. **Per-repository status chip** above today's board (since replaced by the engine chip, 9.2). README, CHANGELOG.
2. **Lanes on wide:** the grid with sticky headers, lane headers with the chip, per-lane drop targets, collapse (the `apm-view` store), per-lane banners. README, CHANGELOG.
3. **Sections on compact:** the per-repository sections in the selected column, collapse, empty and not-a-state lines. README, CHANGELOG.

## 8. Agent statistics (issue #50)

Status: **implemented** (PR #63). The maintainer took every recommendation in 8.8 (1A 2A 3A 4A 5A). The section was 7 in the draft; the supervisor lanes (issue #43) took that number first.

The maintainer wants to see what the agents spend: per role (supervisor, implementer, verifier, reviewer, planner, other) and per issue, the runs, active time, tokens and an estimated cost, for a chosen window. The numbers already exist: `apm-flow stats --json` (issue #44, `workflow/lib/stats.mjs`, research in `docs/reports/agent-stats.md`) reads the Claude Code and Codex transcripts on the machine that ran the agents, plus the agy runs the dispatcher recorded in the state directory (issue #51). This section adds a **Stats** view to the board, an **Agents** section to the PR summary, and the path that gets the numbers from that machine to the board.

Frames (`?view=stats&since=24h|7d|30d|all`, `?view=stats-pr`, `?view=stats-states`, each with `&theme` and `&compact=1` in `prototype.html`). All figures in them are made up.

| Frame | File |
| --- | --- |
| Stats, wide | `stats-wide-light.png`, `stats-wide-dark.png` |
| Stats, compact | `stats-compact-light.png`, `stats-compact-dark.png` |
| States: loading, no checkout, no runs, error, partly priced, PR without runs | `stats-states-wide-light.png` |
| PR summary with the Agents section | `stats-pr-summary-wide-dark.png` |

The two Stats frames (wide, compact) show the view of issue #725: they are renders of the real client on fixture data (`npm run screenshots -- --views stats`). The states frame and the PR summary frame come from the prototype and still show the earlier view; 8.7 and 8.2 are the reference where they differ. The Figma file is not updated for this section; the prototype and its screenshots are the reference.

### 8.1 Where it lives

- **A third segment, `Stats`**, last in the toolbar's segmented control (decision 1). The app now orders the segments `For you | Agents | Tasks | Stats | Docs | APM` (`client/Screen.tsx`, formerly `Reviews | Tasks`); the prototype still draws section 2.1's `Tasks | Reviews`. Section 2.1 kept Settings out of the segments because it is visited once and would weigh as much as the boards. Stats is not like that: it is a board-level view of the same repository that a maintainer reads regularly ("what did the agents cost this week"), more often than Settings and less often than Reviews. It carries no count.
- The toolbar is otherwise unchanged: the repo link, Refresh (refetches the statistics, bypassing the server cache, 8.5) and Settings. On compact the three segments fit 390 wide at 36 high.
- From a PR: the **Agents** section in its expanded summary (8.4). From an issue: its row in **By issue** (decision 2).

**Eva group (built).** The Stats view has a group "Quality and recovery" under Delivery by day. It reads `apm.eva` beside `apm.stats` with the same bounds object, and ignores a reply that echoes other bounds. The group has five sections: Quality, Review outcomes, CI recovery, Person work and Failure ranking. Section 13.5 gives their figures. Section 13.7 gives the states. The group has its own loading, empty, stale, failed, partial and unavailable states. A failed Eva read does not change the other sections. A failed stats read does not hide Eva figures that the board already has. The code is `client/StatsEva.tsx` (view) and `client/stats-eva.ts` (figures and states).

### 8.2 Stats view (wide)

A single scrolling column, max width 960 (`contentWidth.panel`), centred, padding 16 top and 24 sides, 24 between blocks. Frames: `stats-wide-light.png`, `stats-wide-dark.png`.

Section 13 (#2600) is the reference for the view that issue #2652 built: hero numbers first, then the stats sections. Section 13 replaces these parts of this section:

- Item 1: the window choice has no **All time**. A window state of `all` opens on 7 days. Each open or refresh captures one instant and resolves one bounds object (13.6).
- Item 2: the fourth tile is **Est. cost**, and each tile has a denominator line and an info tip. **Reviewer findings** moves into **Delivery by day**. The trend comes from `delivery.days`.
- Item 3: the totals strip is gone. The cost, the tokens and the active time are in the fourth tile.
- Item 5: **By role** and **By issue** return in **Where the cost went**, with an issue link on each issue.
- Item 6: the note lines are gone. Their text is in the **Est. cost** info tip.
- Items 3a and 4 stay. Each heading has an info tip, and **By agent** shows an empty line when it has no rows.

The Eva group and **Supervisor today** are not in the view yet (#2650, #2653).

1. **Filter row.** The window is the kit `Segmented` (a tablist named "Window"): `Last day | 7 days | 30 days`, default `7d` (decision 3; All time is removed, see the note above), kept while the screen is open, like the board's column choice. **Last day** (`yesterday`, issue #2588) is the previous full calendar day in the report time zone. Its query key holds the zone and the start of that day (`useReportDay`), so a new day or a new zone is a new query. A kept entry seeds the view only when its `since` equals that start. The view does not offer 24h; the RPC and the CLI keep it. Then the repository, as a `pickf` field (`acme/widgets ⌄`, opens a `PickRow` list), shown only when the board has more than one repository; the first one is the default and the choice is kept while the screen is open. There is no sum over all repositories: each has its own checkout, and issue numbers would collide. On the right, `Updated 2m ago` 12 muted, the age of the server's figures (`Updated just now` under one minute); while the user's own pull refresh runs it reads `Updating…` (a polite live region), and the figures below stay as they are.
2. **KPI tiles.** Four tiles in one row (2×2 on compact), each a `surface1` panel (1px `border`, radius 12, padding 16): the label (12/500 muted), the value in the `display` role with tabular numerals, then the change figure (12/500) and an 80×28 trend line. The tiles are **Merged PRs**, **Median cycle time**, **First-pass verifier** and **Reviewer findings** (findings per PR, `1.5 / PR`), from the `delivery` figures of `apm-flow stats --json`. The change figure is against the window before and always shows its sign (`+2`, `−1h`, `+25 pts`, `±0`); an improvement is `statusSuccess` (more merged PRs and a higher first-pass rate, less time and fewer findings), any other change is muted. A change too small for the tile to show (under a minute, a point or a tenth) reads `±0` and is muted. It is hidden when the window before has no merged PR (its runs may be pruned, so every merge would read as growth) and when either side is `–`. The trend line is inline SVG through the host `Icon`, clipped like `ApmLockup`. Non-null observations connect at their day x-positions into one continuous line across null gaps without dipping to 0. Fewer than two non-null points render empty so no isolated dot shows. A window change interpolates the values (`useAnimatedNumber` on a scaled integer: PRs, minutes, tenths, percent; instant under reduce motion). The eased integer is held between 0 and its limit (100 for the first-pass rate), because the spring overshoots. A figure that becomes or stops being `–` shows at once. A tile with no figure is named "<label>: no data" to assistive tech. Pure helpers: `client/stats-kpis.ts`.
3. **Totals.** One **Est. cost** and one **Tokens** figure for the window (all five token kinds summed) sit in a secondary `surface1` summary container with a 1px `border` and `radius.panel` corners that match the KPI tiles. Each item shows its muted 12/500 label beside a 15/600 tabular figure, smaller than the `display` tile figures. The values ease on a window change like the tiles (cents and tokens as integers). They come from the transcripts, so they cover every run of the window, not only merged PRs.
3a. **Permission requests** (issue #928). Heading 13/600 muted, then a `surface1` panel (1px `border`, radius 12, padding 16) with one Sankey chart of every permission request of the window: where the rules, the autopilot and you settled it. Columns: **Requests**; **Whitelist** (a rule approved it), **Blacklist** (a rule denied it) and **Escalated** (it waited for a person or an unattended allowance); the escalated stage (**Autopilot**, **Human**, **Later rule**, **No decision**); the end nodes (**Allowed**, **Allowed once**, **Always allowed**, **Allowed in advance**, **Answered**, **Denied**, **Closed in Paseo**, **Open or ended**). Each node shows its count and its share of all requests (`87%`, `<1%` under one percent), and a node with no request is not drawn. Within a column the nodes are grouped by category. The rule stage reads Whitelist, Escalated, Blacklist from the top. The end nodes read the allow nodes first (Allowed, Allowed once, Always allowed, Allowed in advance), then Denied, then the other nodes (Answered, Closed in Paseo, Open or ended). Later rule sits above Human. Ribbons are inline SVG through the host `Icon`, clipped like the trend line, in `statusSuccess` (allowed), `statusDanger` (denied) and `statusWarning` (escalated) at 28% opacity; neutral flows are muted. A node is at least 4 high, so a flow of one request stays visible, and its label gives the true count; nodes of a column are stacked with a 12 gap, so they never overlap. The chart is static. It reads `permissions.flow` of the CLI (8.5) for the selected window. The panel has one accessible label that reads every count ("Permission requests 120. Whitelist 101, …"). With no request in the window the panel says "No permission requests in this window."; without `flow` (an older CLI) the block is left out. Pure layout: `client/permission-flow.ts`. **Autopilot limit:** the supervisor's autopilot does not answer single requests: it opens a time-limited allowance for a worker role, and the broker then approves with `unattended-allow`. The only autopilot result is therefore **Allowed**, and the log does not say which requests autopilot read and left to you.
4. **By agent.** Heading 13/600 muted. A `surface1` group (1px `border`, radius 12) with a header row (32 high, 12/500 muted) and one 44-high row per agent profile in `delivery.byAgent`, merged PRs first. Columns: the profile (13/500), then right-aligned, 72 wide, tabular: **PRs**, **Merged** (13/600), **Revise** (revise rounds), **Median** (time to merge), **Cost**, **Tokens**. React Native has no column-header role, so the header row is visual only and each row is one accessible element whose label reads the whole row ("claude: 5 PRs, 4 merged, 2 revise rounds, median time 1 hour 12 minutes, estimated cost $12.40, 48.1M tokens"). A row is a profile name, with no provider avatar, because one profile can use several providers. The server credits each transcript run to the profile that owns its issue or PR (`deliveryStats` in `workflow/lib/delivery-stats.mjs`); a run with no owner is left out, so the rows can add up to less than the total. A row with no transcript run shows `–` for cost and tokens, never `$0.00`. Rows are not pressable.
4a. **By role · model.** It comes directly after **By agent** and has the same panel, heading and info tip. It reads `delivery.byRoleModel` of the CLI. The rows are in one `surface1` group, grouped by role in this order: Planner, Implementer, Reviewer, Verifier, and Unknown when the CLI sends it. A role with no row is left out. Each role starts with a header row (32 high): the role name (12/600) and the column heads (12/500 muted, 72 wide, right-aligned). Under it is one 44-high row for each provider and model, in the order that the CLI sends. Figures are tabular. The columns depend on the role:
    - Planner: **Plans**, **Cost**, **Per plan**, **First pass**, **Rework**.
    - Implementer: **PRs**, **Merged**, **Cost**, **Per merged**, **First pass**, **Rework**, **Revise**. There is no regression rate.
    - Reviewer: **Reviews**, **Cost**, **Per finding**, **Findings**, **Per review**.
    - Verifier: **Checks**, **Cost**, **Per block**, **Blocking**, **Fail rate** (first-verdict Fail).
    - Unknown: **Runs**, **Cost**.

    A rate shows its sample count: `80% · 10`. A rate over fewer than 5 samples (`SMALL_SAMPLE` in `client/stats-kpis.ts`) shows the count it stands for, `2/3`. A rate with no sample shows `–`. Cost cells follow By agent: `–` for a missing cost, never `$0.00`, and a `*` for a partly priced row. The CLI counts Blocking items only over the verdicts that report a number (`blockingN`). With `blockingN` 0, **Blocking** and **Per block** show `–`, because the figure is unknown, not 0. With `blockingN` under the number of verifications, **Blocking** shows its coverage, `3 (2/8)`, and the label says "counted over 2 of 8 verifications". A row with a partly priced cost says "partly priced" in its label for each cost figure, as By agent does. The label column has a minimum width of 160, and of 96 for the seven-column Implementer group, so that the group fits the 652 px of content at the 700 px viewport where the wide layout starts. A row whose PRs are shared with another row shows `· 2 shared` after the model. Each row is one accessible element. Its label reads the role, the provider and model, every figure (each rate with its sample count) and the shared PRs: "Implementer, codex gpt-5: PRs 2, merged 2, estimated cost $31.20, first pass 100% from 2 samples, 2 PRs shared with another row". The label also holds the definition of the tip. Rows are not pressable. With no `byRoleModel` field (an older CLI) the section is left out. With an empty array it shows the empty line "No role or model runs in this window."
5. **Removed.** The Active time and Runs totals, **By role**, **By issue** and the **Permission reviews** tables are no longer in the view (the maintainer's decision on #725: one cost and one token figure, and the space goes to delivery data). `apm-flow stats` still prints the role, issue and permission figures, and the PR summary's Agents section (8.4) is unchanged. The view asks for no issue rows, so the server reads no issue titles for it.
6. **Note.** 12 muted, short lines under the table, not a banner:
   - "Est. cost at API list prices; agy runs not counted."
   - Only when a row is partly priced: "* Partly priced: add the model under `stats.prices`." The cost of such a row ends in `*`, and its accessible label says "$4.96, partly priced".

**Number formats** are the CLI's, so the board and `apm-flow stats` read the same: tokens `678`, `135.3k`, `1.2M`, `1.1B`; time `32m`, `5h33m`; cost `$3.87`, and `<$0.01` for a cost that rounds to zero. The formatters move from `workflow/lib/stats.mjs` into `shared/stats-view.mjs`, which both use: the Paseo plugin build accepts modules only from `client/`, `server/` and `shared/`, and `test/plugin-boundary.test.ts` keeps the board's imports inside them.

The charts are the tile trend lines, one muted line each, and the permission flow (3a), whose colour carries the result (allowed, denied, escalated) and is never the only cue: every node is labelled with its count.

### 8.3 Compact

Frames: `stats-compact-light.png`, `stats-compact-dark.png`.

- The window `Segmented` fills the first line and `Updated …` follows. The repository is the one the title selects (2.1), so Stats has no picker. The tiles form a 2×2 grid above the secondary `surface1` totals container, which wraps its items when narrow.
- The permission flow panel keeps the heading (`Permission requests · 120`, the total) and drops the label of the first column, so the other labels fit 390 wide without a horizontal scroll: the chart leaves 132 for the last column's labels, which sit right of it, and the columns are placed at 0, 6, 50 and 100% of the chart width. A label shows its name and count, with no share. Each label sits on a plate of the card colour, so no ribbon runs behind its text. The count goes on a second line when it does not fit beside the name and the node has room for two lines. Otherwise the name is cut and the count stays. The chart SVG has a square viewBox that holds the chart at its top left corner, so each bar is drawn at the x of its label. Labels use 11/500.
- By agent becomes a list in the same `surface1` group: a two-line row, at least 56 high. Line 1: the profile, with the median time (14/600) on the right. Line 2, 12 muted: `5 PRs · 4 merged · 2 revise · $12.40 · 48.1M`; a row with no cost or tokens leaves them out, so there is no `–`. Pull to refresh, as on the boards.
- By role · model keeps the role header rows, without the column heads. Each row has two lines, at least 56 high. Line 1: `provider · model`, with `· 2 shared` when PRs are shared. Line 2, 12 muted: each figure with its head, joined with ` · `, for example `Plans 10 · Cost $14.20 · Per plan $1.42 · First pass 80% (10)`. A sample count is in brackets on this line, because ` · ` joins the figures. Line 2 wraps.

### 8.4 The PR summary's Agents section

Frame: `stats-pr-summary-wide-dark.png`.

- Last in the expanded summary, after **Description** and before `Open on GitHub` (section 2.3.3), so that arriving late it moves nothing the maintainer is reading: heading **Agents**, then `$12.40 est. · 1h52m · 9 runs` 12 muted, then one line per role with runs: the role, `2 runs · 1h21m` muted, the cost right-aligned at 600, all 12.
- The runs counted are those with this PR's number, plus those of the issue it closes (GitHub's `closingIssuesReferences`, which the `agentStats` handler reads for that PR), all time: an issue's implementer, reviewers and verifier are the PR's cost.
- Left out entirely when there are no such runs, when the repository has no checkout on this host, or when reading fails: the summary is about the PR, and the Stats view says why figures are missing. It is its own query (`agentStats` with `pr`, 8.5), started when the summary opens, so a slow read never holds back the verdict and checks.
- **Saved figures (issue #2409).** When the server holds a saved "all" read, the section shows it at once and does not wait for `apm-flow stats`. While the figures can be old, the old-data mark (`KeptMark`, `Old data from 3m ago`, from the `computedAt` of the saved read) shows under the heading. The query asks again every 2 s, with no spinner, while `stale` is set. When the fresh read arrives, the figures replace the saved ones and the mark goes away. The section keeps its place, so nothing above it moves. A failed fresh read leaves the section out, as for any other failure.

### 8.5 Where the numbers come from

Only the machine that ran the agents has their transcripts, and the board's server runs on the Paseo host. So the server reads them there.

1. **Find the checkout.** For each board repository, the server looks for a Paseo workspace on this host whose directory is a checkout of it: `paseo.workspaces.list()`, then `git remote get-url origin` per directory (the `remoteOf` the `/request` command already uses). A workspace may be a linked worktree of an agent branch, whose tracked config can be old or missing; so the server resolves the primary checkout the way `primaryRoot` does (`git rev-parse --path-format=absolute --git-common-dir`, `workflow/lib/config.mjs`) and runs the command there. A path set in Settings wins (8.6). None found: the no-checkout state (8.7). The mapping is cached with the figures, so the workspaces are not walked on every request.
2. **Run the command.** The server runs the plugin's **own bundled** `bin/apm-flow.mjs stats --json --since <window>`. It finds that file next to its own module when it runs unbundled; Paseo evaluates the bundled server from memory, where `import.meta.url` is undefined, so there it asks Paseo for the installed plugin's directory (`$PASEO_CLI plugin ls apm --json`, which every plugin process can run) and keeps the path it found. It runs it with the daemon's own runtime (`process.execPath` with `ELECTRON_RUN_AS_NODE=1`, so an Electron helper acts as Node), else `node` from `PATH` when that runtime cannot start, as a child process (`execFile`, no shell, `maxBuffer` 64 MiB because the JSON lists every run; the window is one of the five fixed values: `24h`, `yesterday`, `7d`, `30d` or `all`) with the checkout as its working directory (decision 4). It reads that checkout's `.github/apm/config.yml` and the machine config (settings and the selected machine profile) for `worktreeDir` and `stats.prices`, exactly as the CLI does. A child process keeps the daemon responsive while it reads hundreds of megabytes of transcripts, and the bundled copy is the same version as the board, so the JSON contract cannot drift and nothing depends on `apm-flow` being on the daemon's `PATH`.
3. **Group.** The command returns `{since, by, groups, runs}`. The server keeps only what the view needs: the role groups, the issue groups (`group(runs, "issue")`, imported from `shared/stats-view.mjs`, a pure function), and, for the PR summary, the runs per PR and issue number. Issue titles come from one GraphQL request for the issues shown (cached for an hour); an issue that cannot be read shows its number only.
4. **Cache.** Results are cached per repository and window for 2 minutes. For **Last day**, the memory key and the saved-read key also hold the start of yesterday in the report time zone (`deps.timeZone()`, read on each call; the host zone when absent). The first read after midnight or after a zone change is therefore a new read. The server also refuses a saved read whose `since` is not that start. One read per key runs at a time (a second caller waits for it). Refresh bypasses the cache. A read is killed after 60 seconds (120 for `All`); the error then says "Try a shorter window". Measured on the machine that ran this repository's agents: `stats --since all --json` over 177 MB of transcripts (232 runs) took 0.6 s and printed 191 KB, so the limits are far from normal use.

   **Saved read (issue #1584).** A new `apm-flow stats` process takes about 1.8 s on a cold board server. It reads the event log four times, parses the transcripts again, and pays fixed costs for config, `git` and imports. The server therefore saves each finished read to `board-stats/<hash of checkout and window>.json` in the state base. The server writes a temporary file and renames it. A request that is not a refresh and finds no fresh read in memory gets the saved read at once. The result has `stale: true` and the `computedAt` of the saved read. The fresh read starts in the background. While it runs, other requests that are not a refresh also get the saved read. When it finishes, it replaces the saved file and the memory cache. A PR's view (`pr`) gets the saved "all" read in the same way, and shows the old-data mark and asks again (8.4). It shares the background read with the All window. The server asks for the issues that the PR closes at the same time as the stats read, not after it. A refresh never gets the saved read. It waits for the fresh read, or joins one that is running. A failed fresh read keeps the saved file. The next request gets the error once, so the client stops asking and shows the error over its figures (8.7). The request after that tries again. The error goes to the first request of either kind (a PR's view or the All window). If a request of the other kind comes next, for example from a second client, it starts one new read and shows the saved read again. The server serves a saved read only if it holds the same checkout and window, `runs` is an array, and `permissions` and `delivery` pass their schemas. Otherwise the request waits for the fresh read. The first open on a machine with no saved read stays slow. The client asks again every 2 s, with no spinner, while `stale` is set.

**Eva read (issue #2649).** `apm-flow eva --json --since <ISO> --until <ISO> --previous-since <ISO>` prints the Eva count datasets (13.4). It reads the state directory only and writes no file. Measured on the machine that ran this repository's agents (2026-12-31). The figures come from one run, not from an average. The run read one 30-day window (2026-12-01 to 2026-12-31) with the 30 days before it. It took 1.74 s and printed 45 KB (pretty-printed JSON). The host was busy with other agent runs: the load averages (1, 5 and 15 minutes) were 2.46, 3.36 and 3.30 just before the run and 1.74, 3.06 and 3.20 just after it. The current window held 7,501 run records, 7,242 events and 533 decisions, and no limit cut a record. The previous window held no run record on that machine.

**Eva RPC (issue #2650).** `apm.eva({ repo, window, bounds, refresh? })` is in `shared/stats.ts` (`agentEva`, re-exported by `shared/contracts.ts`) and in `createStats` (`eva` in `server/stats.ts`). The input takes the windows `yesterday`, `7d` and `30d` and always takes `bounds`. The server runs the command with `runEva`: bundled `bin/apm-flow.mjs eva --json --since <since> --until <until> --previous-since <previousSince> --max-elapsed-ms 50000`, with `execFile`, no shell, a 60 s timeout and the same runtime choice as the stats read. The server checks these things in this order, and each failure is a fixed message:
- The repository is one of the configured repositories.
- The window is `yesterday`, `7d` or `30d`.
- The bounds pass the checks of `apm.stats` (time zone, span and calendar boundaries).

No checkout gives `{ status: "unavailable", reason: "checkout" }`. A CLI that prints `Unknown command "eva"`, or a board with no Eva runner, gives `{ status: "unavailable", reason: "cli" }`. Every other failure gives `{ status: "error", message }` with a fixed text (`EVA_TEXT` in `server/stats.ts`). A spawn error, a timeout, a full buffer, a non-zero exit, text that is not JSON, a schema mismatch and a reply for other bounds each map to a fixed text. An exception, command output, a path or an input value never reaches the board.

The server parses the JSON with zod (`v` is 1, `kind` is `eva.counts`). Each schema names the fields that may pass, and it drops all others. The server also compares `windows.current` and `windows.previous` with the requested bounds. It renames `reviewOutcomes` to `reviews`, `ciRecovery` to `ci`, `intervention` to `person` and `comparison` to `change`. `person` also accepts the optional count buckets `decisionCards` and `permissionAsks` (13.5). A read that is not complete (`complete: false`) has a `reason` and null datasets, and it asks for no titles. For a complete read, the server collects the issue numbers of the first 5 Failure ranking classes (at most 3 for each class, at most 15 in all). It resolves them with the shared title cache of the By issue titles (one hour, one GraphQL request for the missing ones) and returns them as `titles`. An issue with no title is not in `titles`.

Freshness follows 13.4 item 5. The memory key holds the checkout, window, time zone, `previousSince`, `since` and `until`. A new key for the same checkout and window removes the earlier entry when that entry is finished, so one entry stays for each checkout and window. A read that still runs stays, so two callers with different bounds start no new process on each request. A failure of a background read counts only while its bounds are still the latest of the checkout and window. A read stays in memory for `STATS_TTL` (2 minutes). A failed read is not kept, so the next request starts a new read. The server saves a complete read only, in `board-stats/` under the key `eva\0<checkout>\0<window>`. A cold start with no fresh read in memory serves a saved read as `stale: true` when its checkout, window and bounds match. The fresh read runs in the background and replaces it. A background failure goes to the next request once, as in the Saved read above. A refresh waits for the fresh read. The server starts no timer poll for Eva.

New RPC in `shared/contracts.ts`:

```
agentStats({ repo, window: "24h" | "yesterday" | "7d" | "30d" | "all", pr?: number, issues?: { offset, limit }, refresh?: boolean }) ->
  { status: "ok", checkout: string, computedAt: string,     // ISO time of the read
    since: string | null,                                    // the command's window start, null for all
    totals: Row, byRole: Row[],                              // key: a role name
    byIssue: { rows: (Row & { issue: number | null, title: string | null })[], total: number },
                                                             // issue null: the command's "-" key ("No issue")
    unpriced: boolean,                                       // any row partly priced: show the * note
    permissions: PermissionStats | null,                     // the manual review figures; null for an older CLI and a PR's view
    delivery: DeliveryStats | null }                         // the delivery figures (window vs the window before, series, byAgent); null when the CLI printed none (an older one, --since all) and for a PR's view
    stale?: true }                                           // the last saved read, shown while a fresh read runs (8.5 step 4); computedAt is its time
| { status: "no-checkout" }
| { status: "error", message: string }
Row = { key: string, runs: number, activeMs: number, messages: number,
        tokens: { input, output, cacheRead, cacheWrite, cacheWrite1h }, costUsd: number, unpriced: boolean }
```

With `pr`, the result covers that PR's runs and those of the issue it closes, `window` is `all`, and `byIssue` is empty; it shares the `all` read's cache. `prSummary` is unchanged.

### 8.6 The checkout in Stats

The checkout is a property of the repository the title selects, so it lives in the Stats view and not in Settings (#936). Under the window toggle, one row, one line at phone and wide width, shows **Checkout** (meta, muted), the checkout in use (mono, truncated at the head so the folder name stays visible) and **Change** (`quiet`); with none, "No checkout". How the checkout was found (`Path you set`, `From this machine's repository list` or `From the Paseo workspace`, `checkoutSourceText`) is not a visible line. It is only in the row's accessible label: "Checkout of acme/widgets: <path>. <source>". **Change** on that row, and **Choose checkout** (secondary) in the **No checkout** empty state (8.7), opens an inline field in place of the button: a mono `SettingInput` ("Checkout path of acme/widgets", placeholder `Found automatically`, prefilled with the saved override), **Save** (`accent`, off while the field is empty or a save runs), **Use found** (secondary, only when an override is saved; it clears the override) and **Cancel**.

A path is stored as `statsCheckouts: { "<owner/name>": "<path>" }` (not `stats`, the name of the repository config's `stats.prices`). Save checks it first with the `checkCheckouts` RPC: the path must be a git checkout whose origin is that repository, else an `InlineError` under the field says "Not a checkout of acme/widgets" (or "Use an absolute path" for a relative one) and nothing is saved. A good path is saved with `store.save({ ...values, statsCheckouts }, revision)`, where `checkoutPatch` changes only this repository's key (matched without regard to case, like the server lookup, and stored trimmed); the settings revision check refuses the save when another window changed the settings, and the message says to try again. Because the Settings form no longer holds checkout paths, a Settings save writes back the live `statsCheckouts` (minus repositories it removed), so neither save overwrites the other. After a save the checkout list and the statistics are read again. The server lookup, the `statsCheckouts` shape and the CLI do not change; the engine host reads the same lookup (`checkout()` in `server/stats.ts`), so a saved path applies to both.

### 8.7 States

Frame: `stats-states-wide-light.png`.

These states stay in section 13. Section 13.7 adds the loading, empty, stale and failed state of each new section.

| State | Treatment |
| --- | --- |
| Loading (first read for this repository and window) | Four tile skeletons and one table skeleton (`Skeleton`, no shimmer). The content is marked busy and named "Loading agent statistics". |
| Refetching (window changed, Refresh) | The previous figures and rows stay and the values ease to the new ones (a previous window's empty or no-figures state does not stay: it gives way to the loading skeletons); `Updated …` reads `Updating…` on a refresh. |
| No checkout on this host | In place of the figures: "No checkout of acme/widgets on this host" (16/600), "Open it as a Paseo workspace, or choose its path." (13 muted), and **Choose checkout** (8.6). The checkout row above it shows the same editor. |
| No runs in the window | Shown only when there are no transcript runs and no delivery activity (agy runs have no transcripts, so merges alone still show the tiles). "No agent runs in the last 7 days" (for Last day: "No agent runs yesterday"), "Try a longer window." (only when a longer window exists), and a button naming the next longer window: **Show 7 days** (for Last day) or **Show 30 days** (for 7 days). The 30-day state shows the title only. |
| No time window | The view has no All time window, so it does not ask for this state. It stays for a read of another caller or an older host: the state is chosen before "No runs", and a repository whose agents leave no transcript (agy) has merges but no runs. `delivery` is `null` by contract: "Delivery figures need a time window" (no sentence) with **Show 30 days** in place of the tiles and the table; the cost and token totals stay. |
| Older CLI | `delivery` is `null` for a window: "Delivery figures are not available" and "Update apm-flow on this host.", with the totals below. |
| Reading failed (the command exited non-zero, timed out, or the checkout has no apm config) | The board's error banner (section 2.5) with the command's message ("Couldn't read agent statistics: apm-flow stats timed out after 60 s. Try a shorter window.") and **Retry**; earlier figures, if any, stay below it. |
| Partly priced | The cost ends in `*`; the note explains it (8.2). |
| No permission requests / older CLI | The permission flow panel says "No permission requests in this window."; with an older CLI that prints no `flow` the panel is left out (8.2 item 3a). |
| PR without runs | The summary's Agents section is left out (8.4). |

### 8.8 Decisions (answered on #50: all A)

1. **Where the view lives:** A. a third segment `Stats` (recommended: it is a board view and fits compact) / B. an icon button next to Settings (`ChartColumn`), keeping two segments.
2. **Per issue:** A. the PR summary's Agents section plus the Stats view's By issue list (recommended: issue cards stay as they are) / B. also a muted cost (`$27.10`) in the meta row of every issue card that has runs.
3. **Default window:** A. `7d` (recommended: a week of work, a fast read) / B. `30d`, the CLI's default.
4. **How the server gets the numbers:** A. the plugin's bundled `bin/apm-flow.mjs stats --json` in a child process (recommended, 8.5) / B. import `workflow/lib/stats.mjs` into the plugin server (no process, but it reads the transcripts synchronously and would stall every other board request while it runs) / C. the `apm-flow` on the daemon's `PATH` (the version the maintainer installed, which may differ from the board's).
5. **Finding the checkout:** A. from Paseo workspaces, with a Settings override (recommended) / B. a Settings path only.

### 8.9 Not verified

- Whether `paseo.workspaces.list()` returns workspaces of every project on the host to a plugin server, and their directories (the SDK types say so; not run).
- Which `node` the child process should use: the daemon's `process.execPath` may be Paseo's bundled runtime rather than Node. The server tries it first with `ELECTRON_RUN_AS_NODE=1`, then `node` from `PATH` when it cannot start; the error state shows what failed.
- Read time on a host with months of transcripts. Two days of this repository's runs (177 MB) read in 0.6 s, so months should stay within the limits, but that was not measured.
- Whether the daemon's `HOME` is the user's, so `~/.claude/projects` and `~/.codex/sessions` are the ones the agents wrote. It is for a daemon started by the user, which is the supported setup.

### 8.10 Implementation checklist (done in PR #63)

1. `workflow/lib/stats.mjs`: export the number formatters; no change to the JSON contract.
2. `shared/contracts.ts`: `agentStats` and `checkCheckouts` RPCs, `statsCheckouts` in the plugin settings; a pure `statsView()` that turns the command's JSON into the RPC's rows, with tests.
3. `server/stats.ts`: checkout discovery (workspaces, override), the child process with timeout, the cache and in-flight map, issue titles; tests with a fake `PaseoApi`, a fake runner and a fixture JSON.
4. `client/`: the `Stats` segment and view (wide and compact), the PR summary section, the Settings section, the states in 8.7, the accessibility in 8.2.
5. README (the Stats view, what it reads, the estimate caveat), OVERVIEW, CHANGELOG; `docs/reports/agent-stats.md` slice 1 marked done.

## 9. The APM panel (architecture v2)

The engine's status panel, specified in [architecture-v2/06](architecture-v2/06-status-panel-design.md) with its Figma file ([architecture-v2 README](architecture-v2/README.md#status-panel-figma)). It replaces the v1 supervisor chip and sheet. This section records what the board implements; 06 holds the reasoning and the decisions.

### 9.1 Where it lives

- A fourth toolbar tab, **APM**, after Stats. It opens the panel on the repository the title selects; it has no repository picker of its own (#926). A link that names a configured repository selects it first.
- The toolbar's **APM** tab opens the panel (the toolbar has no engine chip, 9.2).
- The APM view is the Status page; it has no tabs. The gear in the toolbar, labeled **Settings**, opens the Settings view (2.4.2), which holds host preferences only and has no pane switch. The engine's **Profile** row and Capacity **Change** open the **APM configuration page** (9.4) of the selected repository; the page replaces the view, the toolbar keeps **APM** selected, and its **Back** control returns to the Status page. The page has no repository picker: it follows the title. The page is a screen state (`panel: "apm-config"`), not a toolbar tab.
- **Leave guard** (#936): while the page holds unsaved profile edits, every way off it asks first with a dialog **Discard N changes?** (**Keep editing**, **Discard**): **Back**, a toolbar view tab, the gear, the repository switch in the title and any other `openApm`, and the navigations that arrive from outside (a notification or link: `showIssue`, `openReview`, Needs you, screen params). They all go through one `guard` in `ApmScreen`, which reads the edit count the page reports (`onDirty`); with no edits it runs at once. Leaving Paseo's board altogether is not intercepted.
- Wide and compact: max width 960 (`contentWidth.panel`), centred, one column. The engine error and failed preflight checks are banners above it. Engine comes first, then Holds, Runtime, Supervisor says and Recent activity. The Runs panel moved to Agents › Lite (10.1, issue #1599). The Engine panel still counts the live runs from the `apm.runs` feed. The confirm and override dialogs are bottom sheets.
- **Supervisor rows expand** (#1023): each row of the Supervisor list (**Now**, **Stuck**, **Needs you** and every watch fact) is a button. Pressing it shows the full title, which is cut at 2 lines when closed, and one line of detail. A message row shows its time and sender. A fact row shows its kind, its issue or PR and its age. A second press closes it. The row reports `expanded` to accessibility (`Row`'s `expanded` prop, `client/panel-kit.tsx`).

### 9.2 No engine chip

The toolbar has no engine chip (#1023). The engine state, its runs and what waits on you are in the APM view's Engine panel (9.3) and the For you badge.

#### 9.2a The Supervisor outbox and the burn rate

The toolbar's title row has no status cluster (#1023; it held Live updates, the quota burn rate and the engine chip, issue #919). The **Supervisor outbox** (`client/SupervisorOutbox.tsx`) takes its place, for the selected repository. It lists the messages the supervisor sent with `apm-flow supervisor say`. The engine keeps the newest 50 in the state doc `supervisor-outbox` (`workflow/lib/engine/watch.mjs`), and `engine panel --json` gives them as `outbox`, newest first. A panel without the key (an older engine) parses as an empty list.

- **Wide.** An outlined button (32 high, `radius.pill`, `surface0`): `MessageSquare` (14, `foregroundMuted`), `Outbox`, the age of the newest message and `ChevronDown`. The Requests chip has the same height.
- **Compact.** A `MessageSquare` icon button: the icon is 16 in `foregroundMuted`, in a 40px box with a 44 touch target (`hitSlop`), so the title row keeps room for the repository title. The icon is not the `Inbox` icon of the Requests indicator, so the two buttons look different. Both use one icon size, one color and one box size.
- **Sheet.** A `Sheet` titled **Outbox**. One entry per message, newest first: its age, who sent it (`by`) and its **Now**, **Stuck** and **Needs you** parts in full. With no message it says `No messages from the supervisor`.
- **No read state.** The outbox has no unread count, and a message opens nothing.
- Accessible label: "Supervisor outbox, 3 messages, newest 4 min ago".

The speed is the main quota reading. It is the **percent of the session window used each minute** (`%/min`). The speed always comes from the session window (the 5 h window). It never comes from the weekly window or the Fable window. A pool with no session window has no speed and no row. The speed does not fall back to the weekly window. The speed gauges of the Providers tiles draw from `providerSpeeds()` in `shared/burn-rate.ts`: for each allowed provider and each of its pools the session window (`windowSpeed()` does it for one pool), named as the engine names it (`agy:gemini`, `agy:claude-gpt`, `claude` with no pool; `poolName()` also titles the Providers tiles). A provider with no speed shows `–`.

**Exhaustion estimate.** Under the speed gauge, a caption shows how long the pool quota lasts at its current rate. `exhaustionEstimate()` in `shared/burn-rate.ts` builds one candidate per pool for the same first weekly and session windows the dial draws (`isWeeklyWindow`, shared with `shared/quota-gauge.ts`, and `isSessionWindow`). Each candidate divides the remaining percent (`100` minus `usedPercent`) by the window unrounded speed in `%/h`. The speed comes from inline history through `currentSpeed`, or from a fresh scalar only when the history is absent. A candidate drops out when the usage is unknown, when no quota is left, when the speed is zero or unknown, when the window is Fable or some other window, or when the reset comes before the estimated end. A reset at the end stays. The reset comparison uses the full duration before rounding. Each window uses the same 20-minute freshness rule on its own, so a valid weekly estimate can appear when the session speed is unknown. The shortest valid candidate wins. The gauge speed still comes from the session window only.

- A positive speed under 0.01 reads `<0.01`, never `0.00`. A speed of 0 reads `0`.
- The board shows the speed in `%/h` (`speedHourText` in `shared/burn-rate.ts`, the same rules for `<0.01` and `0`). Sampling, `currentSpeed`, `speedHeat` and the panel data use `%/min` only.
- Accessible label: "claude Session: 31 percent per hour; 41% used" (`speedLabel` in `shared/burn-rate.ts`). It holds the visible speed. The used percent stays in the label and out of the visible text. A provider with no speed keeps its percent (`codex Session: no speed yet; 22% used`). An unknown used percent reads `usage unknown`, never `0% used`. With a valid estimate, the label ends with the estimate (`; about 20min left`).

**Current speed.** The engine keeps a 12-hour usage history for each provider window (`usage-history.json`, `workflow/spec/engine.md`) and the panel gives it as `history: [{ at, usedPercent }]` on each `quota.windows[]` entry. A sample is added when a new report arrives (its `fetchedAt` changed) and the last sample is at least 5 minutes old. Samples older than 12 hours are removed. A drop in `usedPercent` (a reset) removes the earlier samples. When a new report names a plan different from the stored plan, the engine drops all of that provider's samples first. This holds only when both sides name a plan. `currentSpeed(window, now)` in `shared/burn-rate.ts` turns the history into `{ perMinute }`, or `null`:
- The newest sample must be at most 20 minutes old. The base reading is the oldest sample in the 15 minutes before the newest one. With none there (Antigravity reports at most every 15 minutes), it is the latest earlier sample up to 35 minutes before it. With none, the result is `null`. Only samples after the last drop count, so `perMinute` is never negative.
- `perMinute` is the rise in percent per minute between the base and the newest sample (0 for an idle window). Example: 17% to 23% in 11.6 minutes is 0.52 `%/min`.
- `speedSeries(window, now)` in `shared/burn-rate.ts` returns `{ at, perMinute }` for each sample in the last hour. It uses the same base rule as `currentSpeed`. A sample before the cutoff can serve as the base of the first visible point. A drop in `usedPercent` starts a new segment. A sample with no base reading gives no point and starts a new segment. The series reads the session window only and never gives a negative speed. The engine keeps 12 hours of history. The chart draws one hour from it.
**Speed colour.** The colour depends only on the speed. `speedHeat(perMinute)` gives a position from 0 to 2. It uses the time a full 100% window would last at that speed (`100 / speed`). It never reads the used percent or the reset time.

| Full window lasts | Speed (`%/min`) | Speed (`%/h`) | Heat | Colour |
|---|---|---|---|---|
| 5 h or more | 0.33 or less | 20 or less | 0 | `statusSuccess` |
| 1 h | 1.67 | 100 | 1 | `statusWarning` |
| 15 min or less | 6.7 or more | 400 or more | 2 | `statusDanger` |

Between the stops, the heat moves on the log of the speed, so equal steps in time read as equal steps in colour. The colour is a gradient: `statusSuccess` to `statusWarning` for heat 0 to 1, and `statusWarning` to `statusDanger` for heat 1 to 2 (`heatColor` in `client/tint.ts`). A token that does not parse gives the nearer stop. Speed 0 is green.

### 9.3 Status tab

Reviews and For you use the same rule. The board manages a PR when the workflow includes `PendingReview` and the PR has a state label or a linked issue. The `Manual` label on the PR or its issue overrides this rule. With verdicts enabled, a managed PR with green CI and no verdict waits for verification. A standalone PR with green CI and no conflict can appear in **To review** and **Needs you**. When you select **Approve**, the sheet warns you if the current commit has no verdict. You can then select **Approve anyway**.

- **Refresh on a phone:** the scroll view has pull-to-refresh (`RefreshControl`, driven by `useUserRefresh`). A pull invalidates `['apm','config']` (the toolbar's key) and `['apm','webhook-status']` (Recent activity). The panels are live subscriptions that the server pushes, so a pull does not re-push them. Wide has no pull.
- **Engine panel** (top of the column): the title `Engine` with the state pill (icon at 14 and word at 13/600 in the state's color), then one subtitle and a chip row, not a prose line (`engineChips` in `shared/engine-chips.ts` returns `{ title, subtitle, chips, tick }`). The title is the state word. The subtitle is body text. It wraps and is never cut, so a long reason cannot hide what clears the pause. For an engine pause (`no-new`, `draining`, `paused`, `stopped`, a provider pause or a quota pause) it gives the reason in plain words, then who paused it (only when `by` is not `engine`), then what clears it: `Host CPU 87% (limit 85%) · Resumes 17:20`, `Provider quota used up (claude, codex) · Resumes 17:20`, `Maintainer paused · Resume by hand`. The reason comes from `cause` (`host`: CPU, load and memory; `quota`: the providers). An entry from an older engine has only `reason`: the text that the engine wrote with the prefix `host:` or `quota:` is parsed (`pauseReasonText`), and any other text shows as written. With no reason the text is `Paused by hand`. With an end time the clear text is `Resumes HH:MM` in the report time zone. With no end time it is `Resume by hand`. The subtitle never drops. The chips after it are secondary: run counts (`1 run left`, `3 runs active`), `Hard off`, stopped runs and provider usage are muted. Holds, need-attention and `Live updates off` keep the warning tone. Each chip is a kit `Chip` with an icon and a tone. The row wraps. Free text ends in an ellipsis on one line (`oneLine`). No chip repeats the mode, the person, the start time or the end time of a pause. The tick age is not a chip: it is part of the accessible label. When a pressable chip (need attention) turns the group label off, the tick age shows as a small muted line, so screen readers still reach it. On compact, the row drops muted chips when a chip with another tone remains. Interactive controls appear ahead of secondary static facts: first the state's actions, then **Supervisor** mode, then **Non-blocking**. At wide size, **Non-blocking** places its switch, status word (`Active` or `Off`), wait-threshold input and **Apply** button on one horizontal row. The wait shows one time, in the input. The `1m–5h` range shows only with an invalid value, next to the error. At other times it is part of the accessible label of the input. On compact widths the controls wrap without horizontal overflow, and validation errors appear below the row. Secondary static facts follow as compact one-line key-value rows (`dense` `Row`): Supervisor provider. Host, GitHub, and Profile rows live on the Machine page now (#2634). On compact, one **Details** row (`Row` with `onPress` and `expanded`, closed at first, label `Details, Supervisor provider`) holds Supervisor provider only, and stays hidden when there is no provider. When the row is open, the provider row shows under it. The Supervisor mode row, the Non-blocking row, the dead letters row and the Quiet row stay outside the Details row. With no row to fold, there is no Details row. The wide layout shows all rows (`foldedRows` in `client/engine-text.ts` narrows to `provider`). The actions are: the on/off menu (Turn off engine, Resume), Retry now (error), Start supervisor (supervisor missing: in autopilot mode it authorizes and creates a fresh supervisor agent; in copilot mode it ticks the engine, which creates the agent while a decision is open; provider choice: `workflow/spec/supervisor.md` section 6), Open supervisor (the claiming session while its claim is fresh, else the engine's supervisor agent), Set up (not set up: a sheet with the commands). **Paused (quota)** shows when every allowed provider is paused or out for quota and at least one for quota: the engine's quota pause (by `engine`, reason `quota: …`, written from Paseo's usage), or usage in `usage.json` over the gate admission applies. The header line reads `quota: claude 5h 92% · resumes 17:20`. The subtitle reads `Provider quota used up (claude) · Resumes 17:20`, and `claude 5h 92%` is a muted chip. It lifts when the engine clears its pause at the window's reset. **Checking quota** (state `recovering`) shows instead when every allowed provider is paused, out for quota or held by a quota recovery probe, and at least one is held by a probe (`status.kind: "probe"`, or for an older engine the detail `waiting for the quota recovery probe` with no kind). Such a provider is not out for quota (`quotaOut` is false). The line reads `quota recovery check: claude #98 · waiting for permission · quota restored, verifying · 3 runs active`. It says `check in progress` when usage is unknown, and it names the permission wait only when `awaiting` is `permission`. A quota pause and a manual pause keep their states. A stale panel (the last tick failed) keeps its data. A `Stale since 12:00` chip in the warning tone says since when. The chip row keeps `engineHeader().line` as its accessible label. The attention chip carries `action: "attention"`. In the Engine panel and the Agents booth, pressing it opens Agents in Lite with the Needs attention filter selected. When a chip in the row is pressable, the chip renders as a `Press` button with a localized accessible name (`engine.chips.attentionA11y`). The row omits `accessible` grouping so screen readers can reach the button. Every chip label comes from the board language (`kit.panel.chips.*`; `engineChips` takes the board translator in its last parameter, `{ timeZone, tr }`, and English is the default). The attention count agrees with its verb: `1 needs attention`, `2 need attention`. The header line and the chip use the same rule. A slow-tick chip renders the alert's `msg` in the board language, and an alert from an older engine shows its English `text`. These facts have the warning tone: holds, need attention, live updates off, slow tick, and stale tick. A pause has no warning chip: its facts are in the subtitle. The host start budget chip and the fseventsd chip live on the Machine page now (#2634); the APM tab keeps `panelSchema` fields but shows no `host` or `fseventsd` chip. An engine error has the danger tone. A normal fact, such as the tick age or the headroom, is muted. A chip never repeats the state word or the supervisor mode. For this reason, the title row has no Non-blocking chip. **Supervisor says** shows each narrative part (`Now`, `Stuck`, `Needs you`) as a row with the label first and the value below it. The accessible label reads `label: value`. A part with no content has no row. A part has no content when its value is blank, is a short `nothing` phrase with no other words (for example `nothing`, `nothing is stuck`, `nothing needs you`, `nothing to report`, `nothing right now`; the list is `NOTHING_PHRASE` in `client/engine-text.ts`), or is exactly `none`, `-`, `无`, `没有` or `暂无` (`saysNothing` in `client/engine-text.ts`). All such parts fold into one **Nothing** row that lists their labels, for example `Nothing · Stuck, Needs you`. A value such as `no autopilot rights` keeps its row. The Supervisor provider row shows the provider and a muted `62% headroom` chip. The `parseProviderReason` function reads the format of `workflow/lib/engine/balancer.mjs`. If the format does not match, the row shows the raw reason. The Quiet row shows `Quiet until 09:59` and the clearing path. It names the provider when the engine knows one target, shows the localized reason, and never shows the raw `exhausted` word. It names the reset time when the engine knows it and states that no end time is known when it does not. The engine's error is a `Banner`, and a failed preflight a `statusWarning` 1px outline banner above the columns: prose `fix` text wraps as normal muted text, and a monospace copy box with a Copy button (`Copy the fix`) renders only when the check provides a runnable `command` (copying `command`). When `panel.supervisor.needsAuthorization` is true (autopilot with no bound agent and no pending authorization), a second `statusWarning` banner reads "Supervisor has no autopilot rights" with the accent button **Create new supervisor**, which calls `apm.supervisor.start`; it shows also while the supervisor is `online`.
- **One row anatomy** for every panel (Needs you, Engine, Holds, Runtime, Supervisor, Recent activity): icon at 16, then the title (`type.title`, 600) with an optional tag and the meta (`type.meta`, muted) on the left, and the actions on the right (on compact they wrap under the text). Rows sit in a `radius.panel` group on `surface1` with `space[3]`/`space[4]` padding; panel titles are `type.section`, and their counts ease to a new value (`useAnimatedNumber`) without animating on mount. A destructive confirmation is a `Btn` of kind `danger` (1px `statusDanger` border and text on `surface2`).
- **Needs you** (the lead block of the For you tab, above In flight; `NeedsYou` in `client/NeedsYou.tsx`, fed by the For you feed (`apm.for-you`) of `RepoEnginesProvider` in `client/RepoEngines.tsx` through `ForYouContext`, for the selected repository only; the APM tab no longer shows it): one list for the selected repository, the server's `needsYou` items in the server's order. For you and Tasks add the runs and runtime feeds of that repository through `TabEnginesProvider`, which closes them when the tab closes. The heading shows the total. In `autopilot` mode the total counts only cards whose supervisor state is `escalated`, `failed` or `out-of-scope`. A `pending` card stays in the list with its tag and adds no count (`countNeedsYou` in `shared/for-you.mjs`; `dropNeeds` uses it after a local answer). Each card shows its server category as a short muted tag in the title line: Question, Approval or Run. A PR row and a merge-hold row show none, because their icon names the category (tag tiers, 2.3.0b). When two or more categories have items, a filter row of chips sits under the heading: **All** (the total) first, then one chip with its count for each category with items, in the order PRs, Questions, Approvals, Runs (`needsFilter` in `client/needs-you.ts`). **All** is the default. A selected category with no item left goes back to **All**. The selection lives in `useKept("needs:filter")` for the session only. Nothing to show (the model loaded with no error) is one line: a `Check` icon in `statusSuccess` and `Nothing needs you`, with no heading. Loading with no data yet is the heading and a skeleton, and a failed read the heading and one inline error line. On compact it shows 2 cards and an "N more" row. The For you tab badge shows the same total. Cards: decisions (titled by kind, Stalled or Model change, with their facts: original model, proposed model, quota now, shown under Details only when the proposed model differs) show one question and a short set of comparable choices. Every decision card with choices (`usesChoiceBubbles`) shows one pressable bubble for each choice (`ChoiceBubbles` in `client/ChoiceBubbles.tsx`): the letter and label as a heading (`C. label`), the recommendation mark on the recommended bubble only, the effect, and the pros and cons. The bubble is the only selector for a choice, and there is no separate letter button row. `choiceLetters` gives the letters. A record whose ids are all unique A to F ids keeps them. Any other record (number ids, named ids, more than six choices) gets letters in display order, and a number after Z. Pressing a bubble sends the original option id, never the letter. On a rule-gap card, the pattern field sits above the bubbles, and the **Allow** bubble stays off while the pattern is empty (`ruleGapDecideInput`). **Add note** opens one shared field for the card. Pressing a bubble sends its choice with the trimmed text as the note (`choiceDecideInput`). **Reply other** uses the same field as a required reply with **Send** and **Cancel**. A refused answer keeps the text. A choice has no icon of its own. Each bubble announces its option and its effect together (`answerA11y`) and shows the effect as its web tooltip. The recommendation marks the choice itself (helpers in `client/recommendation.ts`): a `Sparkles` icon with the attribution (`Supervisor recommends`, `<Role> recommends`, or `Recommended` when nobody is named), and the reason as body text under the choice. The reason shows one time. A decision record without pros, cons, or a reason still renders and still answers. On a maintainer-only card, "Maintainer only" shows one time as the accessible label and web tooltip of the `ShieldAlert` row icon (`iconLabel` on `Row`), not in the meta line.

  **One aligned action row (all Needs you cards).** Every Needs you card uses one action row (`CardActions` in `client/NeedsYou.tsx` for question, intake, permission, decision and follow-up missing cards, and the `right` slot of `Row` for merge hold, PR and follow-up report cards). Primary actions sit on the left in a fixed order with the danger action last:
  - Permission cards: **Allow once**, **Always allow** (and **Edit**), **Deny**.
  - Intake cards: **File**, **Edit**, **Decline**.
  - Decision cards: **Reply other** (when present), **Add note** (on worker asks only), then fixed engine options ordered by `orderEngineOptions` with **Give up** (`drop`) and **Close issue as not planned** (`close`) last. Each engine button is a `quiet` text button with no inline effect text, keeping its effect as its accessible description (`answerA11y`) and web tooltip. A recommended workflow option keeps its recommendation mark above the row. **Give up** and **Close issue as not planned** use the danger text color (`tone="danger"` of `Btn`) and ask for a second confirmation press. A tap on either one shows a confirm block above the row (one sentence with the effect, a filled `danger` **Confirm** button and a quiet **Cancel**) while hiding the engine buttons. **Close issue as not planned** is never the primary choice. A visible label has no `(yours only)` suffix. The accessible label of a maintainer-only option on a card that is not maintainer-only says that only the maintainer can choose it.
  - Question cards (`#690` layout): option bubbles (`ChoiceBubbles`) with descriptions inside each bubble, single select and multi select with check state, the free-text field under the bubbles, and **Send answer** as the primary action of the one action row.
  - Follow-up missing cards: **Allow** (when any item is grantable) and **Change question**.
  - Trailing controls sit at the right end of the same row (`marginLeft: auto`) in this fixed order: **Details**, **Open chat**, **Start discussion**. **Start discussion** is always the rightmost control so its right edge lines up at the same x across every card. On merge hold, PR and follow-up report cards, the `right` slot places the primary action (**Open review**, **Review**, **Report**) first and **Start discussion** last (pushed right on compact widths too).
  - **Details** is the only disclosure: a `quiet` button with a chevron (`ChevronRight` closed, `ChevronDown` open, `aria-expanded`) in the trailing group of the action row (no separate line of its own). Its content opens below the card: the decision ID, the run ID one time with a `Copy` icon button, and the failure reason on its own line. The original model, proposed model and quota show only when the proposed model differs from the original model (`decisionFactLines` in `client/recommendation.ts`). A value shows when it is a model id (or a list of model ids), or when the board language is `en`. A line with untranslated engine text is left out on another language. `Start discussion` (`apm.decision.discuss`) is separate from `Open chat` and opens a temporary Paseo agent session seeded with the question, choices, trade-offs, and linked issue and PR titles. Pressing it again reopens the same session, keeps the decision open, and does not wake the original worker. `apm.card.discuss` does the same for every kind of Needs you card, and every card shows its `Start discussion` button (`CardDiscussButton` in `client/CardDiscussButton.tsx`): a `quiet` button with the `BotMessageSquare` icon, one glyph for all eight kinds, different from the supervisor robot (`client/Robot.tsx`) and from the `Bot` icon of the agents line and the Engine panel. Placement follows the one action-row rule above: rightmost in `CardActions` (after **Details** and **Open chat**) for permission, question, intake, decision and follow-up missing cards, and rightmost in the `right` slot after **Open review**, **Review** or **Report** for merge hold, PR and follow-up report cards. The decision card keeps its `apm.decision.discuss` call. The button does not render without `openAgent`. A machine decision card on the Machine page shows it too, and calls `apm.machine.discuss` (see the Machine page). It is off only while the card is locked or busy. A press sends the For you item key (`CardEnv.itemKey`, not the card key with its repository prefix) and the kind from `cardKindOf` in `shared/card-kind.ts`, which the server uses too. A failure shows `needsYou.decision.discussFailed` as an `InlineError` on that card (`discussErrors`, separate from an answer error) and the card stays open. Its input is `{repo, kind, key}`. Its output is `{ok: true, agentId}`. `key` is the `key` of the Needs you item: `p:<run>:<request>` for `permission`, `question` and `intake`, `d:<id>` for `decision` and `followUpMissing`, `pr:<n>` for `pr` and `mergeHold`, and `f:<id>:<reportAt>` for `followUpReport`. The server looks the card up in the live For you model. It refuses a key that the model does not list, or that has another kind, with "no longer open". The first message of the session holds the facts of the card. `permission`: role, command, rule, held reason, and the output of `apm-flow permissions explain` (or a line that says the output is not available). `question`: the question and its choices. `intake`: the held draft and the held reason. `followUpMissing`: the follow-up, its question and its missing items. `mergeHold`: the hold reason, the approved head and the current head. `pr`: the reason code and the reason. `followUpReport`: the follow-up, the report status and the report text. Every message also lists the linked issue and PR numbers with titles. The idempotency key is `apm:discussion:<repo>:<kind>:<key>`, so a second call reopens the same session. The key of a `pr` or `mergeHold` card lasts as long as the PR, but its facts change. Thus these two kinds add a version to the key: the reason code for `pr`, and the stage, the head, the approved head and the reason for `mergeHold`. A new reason or head opens a new session with the new facts. Before that, a second call reopens the same session. A permission card explains its command only when the request is a shell command. For a request on a tool (`Edit`, `Read`, `Skill`, `mcp` and others), the prompt says that the explain output is not available. For a decision card the key is the key of `apm.decision.discuss`, so both RPCs reopen one session. The session is a safe or planning session. It has only the `apm.discussion` label and metadata, and it never sets `apm.run`, `apm.role` or `apm.request`. It writes no engine state and answers no card. A card without a recommendation shows no mark and no extra space; permission requests with **Allow once**, **Always allow** (which asks once more in place, "Allow for implementer in all profiles", before it writes a grant) and **Deny** (danger outline, last); native Claude `AskUserQuestion` cards with the prompt, pressable choice bubbles with descriptions, single-select or multi-select check state, free-text input, **Send answer**, and a retryable error banner on delivery failure (never rendering generic permission buttons); and one `mergeHold` card for each merge queue entry with `needsYou` (an approved head held by a verifier `needs-user`, a Blocked issue or a refused stand-alone PR): `GitMerge` in `statusWarning`, the title `#n title` (`#n` with no title; `holdTitle` in `shared/panel.ts`), the meta with the held reason ("approved, held: <why>" when the approval covers the current head, "held: <why>" otherwise), the approved head marked stale (`approved <sha> (stale)`, only when the approval differs from the head) and the issue, and **Open review**. The meta has no "clears when" text and no head (`holdMeta` in `shared/panel.ts`). Hold cards link to the PR and can appear alongside independent decision cards. A PR that waits on your review (a passed PR on its head, a design draft that waits for acceptance) is a PR card: `GitPullRequest` in `statusSuccess`, the title `#n title`, the meta with the server's reason and the issues of the PR (for example `Awaiting approval · #1914`; the reason already covers a hold, so the meta shows no hold facts, `prCardMeta` in `shared/panel.ts`), and **Review**, which opens the review sheet. When the supervisor approved the PR (status **Handled**), the row shows the label **Approved**, no **Review** button, no `Awaiting approval` reason and a quiet **Open** button for the review sheet (2.3.0b). A pending permission request leaves the block once the agent no longer lists it (answered in Paseo, or its turn cancelled). A button answer on a decision, permission or question card is optimistic (`client/answered.ts`): the card leaves Needs you, and its category count, the total and the For you badge drop before the RPC returns (`overlayNeedsYou`). A model or an engine snapshot that still lists the card keeps it hidden. A PR act in the review sheet (Approve, Request changes, the own approval, Accept) takes the PR card out of Needs you and out of its counts in the same way (`applied.actedPrs` in `client/applied.ts`), until the board's PR list shows the act or the act is refused. A refused answer brings the card back with an inline error holding the server's message (and the toast); a note typed for an option stays filled in. **Open review** opens that PR's review sheet on the same tab.
- **Needs you supervisor status** (autopilot only; `SUPERVISOR_STATUS_TAG` in `client/needs-you.ts`, `SupervisorStatusTag` in `client/NeedsYou.tsx`): every card of the six types shows the `supervisorStatus` of its item (the server derives it in `shared/for-you.mjs`) as one tag before the category tag (tier 1 of 2.3.0b). The tag is an icon at 12 and a `type.meta` label (600) in one color: **Pending** `Clock` in `foreground`, **Out of scope** `Minus` in `foregroundMuted`, **Handled** `CircleCheck` in `statusSuccess`, **Escalated** `TriangleAlert` in `statusWarning`, **Failed** `CircleX` in `statusDanger`. The tag never relies on color alone: the label and the icon say the state, and the accessible label is `Supervisor: <label>` with the note appended. The status note is a `Meta` line under the title line. The older `Supervisor: <note>` line of a permission or intake card shows only when it differs from the status note (`showLegacySupervisorNote`). On a decision card, the status note is hidden when a visible choice already shows the same reason in its recommendation mark. The accessible label of the tag then names the state only, so the reason is read one time. A distinct note, such as a failure note, stays. A recommendation of the close option does not hide it. **Escalated** and **Failed** are emphasised: the tag has a 1 px border in its color, and `Row` takes `accentColor` for a 3 px left bar (`borderLeftWidth` 3, `borderLeftColor`, with `borderTopColor` set to `border` so the top divider keeps its color, and `paddingLeft` reduced by 3 so the content stays aligned with the other rows). `Row` also takes `statusTag`, a node that `RowText` draws before `tag`. A handled PR row shows the label **Approved** (`supervisor.status.approved`) in place of **Handled** (2.3.0b). The other states have no border and no bar. Rows that the supervisor handled in the last 10 minutes (`needsYou.handled`, kept by `dropNeeds`) draw as read-only `HandledCard` rows after the active cards: `CircleCheck` in `statusSuccess`, the **Handled** tag, the category tag, a muted title and a meta line with the summary, the note and the age. The engine builds the summary as `<option label>: <note>`, so `handledMeta` in `client/needs-you.ts` leaves out the note when the summary is equal to it or ends with `: <note>`. The note then shows one time. A different note shows after the summary. They have no control. They follow the category filter, and they do not count in `counts`, `total` or the For you badge, and a **Pending** active card does not count there either. With no active card and at least one handled row, the group shows the rows and not `Nothing needs you`. On compact the group shows 2 rows, active cards first, and an "N more" row that names each handled row as `handled: <title>`. In `idle` and `copilot` mode no item has a status and `handled` is empty, so none of this draws. The screenshot scenario is `?scenario=autopilot` (`scripts/screenshots/fixtures.ts`).
- **In flight** (on the For you tab, below Needs you; `InFlight` in `client/InFlight.tsx`; the APM tab does not show it): the server's `inFlight` rows of the For you model (`apm.for-you`) for the selected repository, in the server's order. The model reads the `mergeQueue` record for the merge-queue stages, the queue positions and the merge facts, and for the held-PR cards of Needs you. In flight has no query of its own. Section 2.3 gives the order, the row and the stage chips. A `next` row shows its queue position as its primary term. A merge-queue row shows the engine's step, the retry time, the reason, the attempt count and the queue's pause as meta text after the stage chip (the primary term first, then muted facts joined by ` · `). The stage chip is the only bordered element of the line. The stage chip already says the stage, so the facts never repeat the stage word. The expand control shows only when the details add text.
- **Runs** (one panel for runs and capacity, shown in Agents › Lite since #1599; the slot grid, the card and the filters are in 9.3.1): the kit `Segmented` filter Active, Needs attention, All (24 h; "Attention" and "All" on compact). Each capacity role is a group of cells, one cell for each allowed slot. The card shows the avatar, state pill, title, Role, Agent and Started (`engine`, `supervisor …`, or `you` for the signed-in gh login). Only running work moves: the avatar is the shared `ProviderAvatar` (2.6.2), the robot in the run's provider color, with no outline and no role badge. It has a lit lamp and bobs while the run is running, it has amber eyes, a pulsing lamp and the turning dashed attention ring when the run needs you, and it blinks otherwise (no loop under reduce motion, 2.6.5); the state pill carries the rest. A run the feed adds glides in and a run it drops fades out on the exit curve (65% of the entry time) and stays in place, not pressable, until the exit ends; a refresh with the same runs, the first data and a filter switch animate nothing, and reduce motion keeps only the opacity (`usePresence` with `useRowMotion`, section 3). State pills use the tint families (1.1.1); on a state change the pill's frame stays put, its tone eases and the old word and icon cross-fade into the new (instant under reduce motion), and its accessible label ("State: …") changes at once: `running` working, `waiting` blocked, `lost` and `no report` a `statusDanger` outline, the rest muted. **Open run** in the card (or a row of the attention list) opens the task brief (10.11): the whole timeline of the run's item with this run selected, the delivery sources the engine checked, Retry (failed, lost, no report, cancelled), Cancel (queued, starting, running, waiting; in two steps; an ended run is left to deliver its report) and Open conversation.
- **Supervisor today** (the last section on the For you tab, below Recently merged, `SupervisorDay` in `client/SupervisorDay.tsx`) shows what the supervisor did on the report day: the calendar day of the report time zone (the host zone by default), the same day that the rich sidebar counts (see "Report day" in `docs/board.md`). One pressable card holds six tabular counts: **Swaps**, **Permissions approved**, **Permissions escalated**, **Code approved**, **Code escalated** and **Defects**. The defect count uses the warning color when it is above 0. The server (`apm.supervisor.summary`, `supervisorSummary` in `server/stats.ts`) finds the checkout of the repository as Stats does. It runs the bundled `apm-flow supervisor summary --json --since <report midnight ISO>` there. The server reads the zone on each call and computes the midnight from the calendar date in that zone. The result stays in the cache for 60 s. The cache key holds that instant, so the first read after midnight and the first read after a zone change never show the old counts. The client query key holds the repository, the zone and the start. The kept answer seeds the view only when its `day.since` equals the start. A fresh answer with another `since` causes one more read without the cache. The zod schema `supervisorDaySchema` (`shared/stats.ts`) can refuse the output. The server then returns `error` with a message. A repository with no checkout on this host gives `no-checkout`, and the section is left out. The panel reads with its own query, keyed by repository. The query runs every 60 s and on the For you refresh controls. While the read loads, the section shows a skeleton. A failed first read shows the kit `InlineError` with **Retry** (accessible name `Retry Supervisor today`). A later failed read keeps the last counts and shows the error under them. A press on the card opens the popup **Supervisor defects today** (a host Modal through `Sheet`). The popup lists each process-defect issue as `#n <title>`. A press on a row opens `https://github.com/<repo>/issues/<n>`. With no defect, the popup shows "No process defects today". When the last read failed, the popup shows the same error as the section.
- **Recently merged** (on the For you tab, below In flight; `RecentlyMerged` in `client/RecentlyMerged.tsx` with the pure helper `client/recently-merged.ts`; the APM tab does not show it): the 2 newest merges. The rows come from `recentlyMerged` of the For you model, which `classifyForYou` builds from `mergeQueue.merged`. Older pages come from the RPC `apm.merged.page` (`{ repo, before, exclude }`; the repository must be selected in Settings; `exclude` lists the PR numbers the client shows already, and the server drops them before it cuts the 2 rows, because the model's times come from the engine's merge event and are a little later than GitHub's `mergedAt`). It runs `gh pr list --state merged --search "merged:<before"` once for each press of **Older merges**, reads one batch of 30 (last updated first) merged before `before`, sorts it by merge time and returns 2 rows with a `more` flag. Each row has the commit count, the additions and the deletions from the same read. The list gives at most 100 commits, so for a row with 100 listed commits the server reads the true count from the pull request (`gh api`). The priority, `Epic` and rework facts come from the engine's `merged` events of the days of the 2 rows, read from the state directory. For a row that has no priority or no `Epic` there, the server reads the closing issue (`closingIssuesReferences`) from GitHub. The priority is the highest label of the repository's priority group. `Epic` is set when the issue or one of its two nearest `Part of #n` parents has the Epic label. A merge from before the engine wrote the rework fact has no rework mark. A failed read leaves the page with the facts it has. Section 2.3 gives the header, the row and the pager.
- **Providers** is the section on the Machine page. It renders `ProvidersPanel` from the `apm.machine` feed. Section 14 proposes editable quota thresholds on each card and one **Auto** switch in place of the two segments below (#2681). The header shows the provider logo when available, then the provider name or full pool key and a compact subscription tag from `quota.plan` when present. The two-state **Auto** / **Off** control sits on the right (`radiogroup`, two `radio` segments). Each segment is a pill with a 44 × 44 px touch target. The selected segment is filled: `accent` for Auto, `foregroundMuted` for Off, both with `surface1` text. The other segment is a `surface2` pill with `foregroundMuted` text. A press on the selected segment does nothing. **Off** pauses the tile's own key. **Auto** removes the pause of the key that holds it, so a pool tile that inherits a base pause lifts the base pause. When a pool holds its own pause and its base holds one too, one press of Auto lifts both, and the pools of that base that inherit it follow their quota too. A pool with its own pause stays Off. The label of the segment names this. A person's pause makes the control read Off. That includes a pause with an expiry. The engine's automatic quota pause leaves it on Auto. The segments carry `checked` and a label that names the current mode, or the result of a press. They carry no `selected`, which a `radio` role does not allow. Each tile shows a state indicator at the bottom right. Its tooltip names the pause key when it differs from the tile's key (15.2, 15.3).
  - **Quota dials (oil-ui direction).** The 52 px dial and speed gauge sit side by side below the header. The tiles use the host panel surface and wrap two across at the reference phone width. The captions share the available width on compact tiles.
    - **Rings.** A dial has at most two rings. Each ring is an open ring of 270 degrees with the gap at the bottom, the shape of the speed gauge. The **weekly ring is outside** and the **session ring is inside**. A ring in a given position always shows the same window. A pool with only one window draws that ring in its own position and leaves the other out. Other windows get no ring. Weekly is the first weekly window that is not Fable. Session is the first 5 h window (`quotaDials` in `shared/quota-gauge.ts`). The 64-unit SVG uses a 5-unit stroke, a 2-unit gap between rings and butt caps. A ring with more than 0% and less than 100% left ends its arc in a dot: a circle of radius 2.5 in the fill colour, centred on the arc end. A fill of 1% to 5% then reads as a marker. A full ring, an empty ring and an unknown ring have no dot. The track and the fill start keep butt caps. A used-up weekly dial draws its dots grey. The rings have no label. The bottom gap is empty. The caption under the dial names the window of the centre figure (see **Centre and captions**).
    - **Track and arc.** **Every ring has a full 270 degree track** (`surface2`). The **arc on top shows what is left** (100% minus used). The arc starts at the left end of the track. A window with 100% left fills the track. A window that is partly used shows its used part as empty track.
    - **Colour.** The colour follows usage. `statusSuccess` shows below 70% used (the ring's warning limit). `statusWarning` shows from 70%. `statusDanger` shows when the engine cannot use the window (`blocked`). A blocked ring also shows its track in `statusDanger` at 35% opacity, so it is red when nothing is left to fill.
    - **Used-up weekly quota.** When the weekly window is at 100% used, the whole dial is grey. The two rings, their tracks and the centre figure use `foregroundMuted`. This is true even when the session has quota left and even when the window is blocked. The reset time is then the weekly reset. When the weekly window is below 100% again, the normal colours return and the reset is the reset of the centre ring (see **Centre and captions**).
    - **Centre and lines.** The centre is the remaining percent of the session window, followed by a `%` unit in a smaller size (`72%`: the figure in `type.meta`, 600, tabular; the unit at 9 px, 500). A dial with no session window shows `–`. The centre uses `statusDanger` when the session ring is blocked. When its tone is warning, the centre uses `statusWarning` moved towards `foreground` until it reads at 4.5:1 on `surface1` (`mutedOn` in `client/tint.ts`). A used-up weekly quota and an unknown figure use `foregroundMuted`. In all other cases the centre uses `foreground`. A dial has no frame. It is a column at least 64 px wide with the ring above two lines of weekly facts: `Week 45%` and the weekly reset `↻ 5d 18h` (15.4).
    - **Claude Fable.** **Claude Fable is not a ring.** Paseo's usage report names its window `weekly_model_fable` ("Weekly · Fable"). The board finds it with `fable` in the window's id or name. It gets a third line under the dial: `fable: 62%`. The line uses `foregroundMuted`. It uses `statusDanger` when the engine cannot use the Fable window, because that stops all of claude. It reads `fable: –` when the usage is unknown. The dial column grows so that the line fits on one row. A provider with no Fable window has no such line.
    - **No text on the tile.** The tile shows no `left` or `unusable` text. The figures and the ring colour carry that information.
    - **No usage report.** The tile shows one grey empty ring with `–` and `Unknown` (zh-CN `用量未知`), and a speed gauge with `–` and `No speed`.
  - **Speed gauge.** The gauge sits right of each dial. It has the same size, stroke and type as the dial. It is also an open ring of 270 degrees. Two differences keep the dial and the gauge apart:
    - The dial centre ends in the unit `%`. Its lines give the weekly facts. Its rings sit on a dim track and use the usage colours. It can have a second ring inside.
    - The gauge centre is a speed followed by its unit `%/h` in the smaller size (`18%/h`). The unit is the literal `%/h` in both languages. Under the gauge, line 1 is the estimate (see **Estimate line**), and line 2 is the session reset. It has one ring in one colour, with no zones. Two short marks cross the ring (see below).

    The ring has its own position scale (`gaugePosition` in `shared/quota-gauge.ts`). The scale is not the colour scale. It is logarithmic: each third of the ring is a factor of 5 in speed. A speed of 4 `%/h` or less is at the left end (position 0, no fill). 20 `%/h` is at 1/3, 100 `%/h` is at 2/3, and 500 `%/h` or more fills the ring. The ring fills from its left end up to that position (`speedGaugeSvg`), all in the one speed colour (see **Speed colour** above). The two marks cross the ring at 20 `%/h` and 100 `%/h` (a full window lasts 5 h and 1 h). They sit at 225° and 315° of the ring, the two upper diagonals. Their labels `5 h` and `1 h` sit outside the ring, in the corners of the SVG, so they never touch the centre number. The marks and labels use `foregroundMuted`, never the fill colour. The centre is the speed in `%/h`. Its colour is the ring colour moved towards `foreground` until it reads at 4.5:1 on `surface1` (`mutedOn` in `client/tint.ts`), so it stays readable on every theme. The unit `%/h` sits in the centre, after the figure. The data stays in `%/min`. Only the display converts to `%/h`, through `perHour()` in `shared/burn-rate.ts`. The speed is the **session window's** speed (`windowSpeed`). A pool with no session window shows a bare gauge. With no speed, the gauge is a bare `surface2` ring with `–` and `No speed`. A pair (dial and gauge) wraps as one unit. Each face is at least 64 px wide and can shrink within the tile. The label names the speed and the used percent.
    - **9.3.4 One-hour speed chart.** Pressing a pool's speed gauge switches that pool to its one-hour `%/h` curve (`speedChartSvg` in `shared/quota-gauge.ts`). Pressing again returns to the gauge. The toggle state stays per pool, so other pools do not change. The pressable control keeps the speed label from `speedLabel` and sets `aria-pressed`. The chart matches the gauge size. Its x-axis runs from one hour before `now` to `now`, and its y-axis uses `%/h` through `perHour()`. The y-axis shows zero and the top scale number. Both numbers read in `%/h`, the unit the face caption names. One shared positive upper bound sets the top label and all y positions, also when every value is zero or missing. The labels use a readable theme colour and sit left of the plot, clear of the curve. Each segment from `speedSeries` draws as its own line, with no line across a reset or a gap. A reset or a reading with no valid base breaks the line. The break holds no point. Each later segment starts separately. A one-point segment draws as a dot. With no points, the chart shows `no speed`. The engine keeps 12 hours of history. The chart draws one hour from it.

    **Estimate line.** Line 1 under the gauge is the exhaustion estimate: the shortest valid candidate from `exhaustionEstimate()`, in one unit (`speedLine` and `estimateText` in `client/engine-text.ts`): `Empty in 2d`, `Empty in 3h` or `Empty in 11m` (zh-CN `预计 3h 用完`). Section 15.4 gives the text when no candidate qualifies and the text with no speed. In chart mode, line 1 is the unit `%/h`, or `No speed` when the chart has no points. A new quota report updates the line on render. The toggle keeps working on wide and compact tiles. The accessible label carries the estimate (see 9.2a).
  - **State indicator.** The tile has no status line and no separate running indicator. The state indicator at the bottom right and its tooltip show the state of the provider and its facts (15.2, 15.3).
  - **Drawing and labels.** The ring colours are theme tokens, so light and dark need no other values. The dial is a static SVG through the host `Icon` (like the Stats trend): it never animates, so reduce motion needs no branch. The tile's `accessibilityLabel` names Session and Weekly with the percent left and the reset time. The centre ring comes first. It also names the Fable line. Example: `claude: Session 59% left, resets in 1h 30m; Weekly 65% left, resets in 4d 0h; Fable 62% left`. When the weekly ring is the centre ring, the label names Weekly first: `claude: Weekly 2% left, resets in 1d 2h; Session 87% left, resets in 3h 0m; Fable 62% left`. A blocked ring says `unusable`. A used-up weekly quota says `used up`, even when the engine also marks it blocked. The tile's `accessibilityLabel` already names the weekly window, and assistive technology does not read the drawing.
- **Holds:** the first section of the Runtime area, left out when no hold is active. A row names the PR or issue with its title, the reason and who set the hold (with the decision id when one is recorded), and a release suggestion built from what the hold records: its release signal, its expiry or the issues it waits for; without one it reads "No release condition recorded". Release and Extend (+1 h, when the hold has an expiry) work as in the Runtime list. A hold that has not expired is not shown again in that list.
- **Runtime:** pauses, deferrals and rules (and expired holds) with reason, author and expiry; Release, Extend (+1 h), Done (a rule; both remove the entry). Expired entries stay 10 minutes, struck through.

#### 9.3.1 Runs with slots (direction #1058, built by #1059)

Status: **implemented** (`client/RunSlots.tsx`, with `runSlots` in `shared/panel.ts`). The Runs panel is the one panel for runs and capacity. Since #1599 it is shown in Agents › Lite (10.1), not in the APM tab. The engine sends `title` and `slot` on each run row (`workflow/spec/engine.md`). A cell is filled by a run with `slot: true`, so the cells match the engine's `active` count. A row without `slot` (an older engine) counts when the Active filter shows it. The text below is the direction that the build follows. Where the build differs, the list at the end of this section says so. Sources: `oil-ui` (visual) and `oil-motion-effect` (motion). Mockup: [`capacity-slots.html`](design/capacity-slots.html) (`?size=wide|compact&theme=light|dark&motion=reduce&state=normal|over|override|attention|loading|empty|stale|many&filter=active|attention|all&open=<role>:<n>`; `open` shows the card of the *n*th run of a role, and a press on a slot opens it too).

**Chosen: collapsed slots, with a card under the slot you press.** One panel, **Runs**, replaces the separate **Runs** and **Capacity** panels. The side column loses Capacity. The Lite view of the Agents tab shows this panel alone (the merge queue moved to the For you tab in #1175, and into In flight in #1680). The panel shows no run list by default. It shows slots only. Detail comes from a press on one slot.

- **Anatomy.** The panel header has the title **Runs**, the `Segmented` filter (Active, Needs attention, All (24 h). "Attention" and "All" on compact) and the refresh age. Below it is one group for each role, in the order of the profile. A group has:
  - a header: the role (`type.title`), `active of max` (`2 of 3`, the active count in 600, eased by `useAnimatedNumber`), the `capacityOverride` marker as before (`override → 1 until 18:00`, `statusWarning`, 1px outline) and **Change** at the right (opens the configuration page, 9.4);
  - a grid of slot cells, one cell for each allowed slot. The grid wraps to more rows when the role has many slots, so there is no meter and no hidden slot. A cell is a 44 px square (`radius.card`) with a caption under it (`type.caption`, `foregroundMuted`, tabular). A free cell is a 1px dashed `border` outline with no caption. A filled cell holds the shared agent avatar, `RunAvatar` (it draws `ProviderAvatar`, 2.6.2: the robot, which shows its own state), at 28 px (`avatar.md`) on `surface0` (`surface2` in dark themes). Its caption is the run identifier (`#1058`). The card uses the same component. The mockup's `C` and `G` letters stand in for the avatar.
- **The number is only an identifier.** The card says which issue or PR the run works on, in words. The label of every cell holds the title too.
- **The card.** A press on a filled cell opens one card under that cell, with a caret that points at the cell. The selected cell gets a 2px `foreground` outline. The card has:
  - a top line: the avatar at 20 px, the identifier and the state pill (9.3 Runs);
  - the title of the issue or PR, in words (`type.title`, 600, at most 2 lines);
  - three key-value rows (`type.meta`): **Role** (`implementer, slot 1 of 3`), **Agent** (provider and model) and **Started** (`4 m ago by engine`);
  - two outlined buttons: **Open run** (the task brief of 10.11, with its timeline, Retry and Cancel) and **Open conversation**.

  Only one card is open. A press on the same cell, a press outside the card, or Escape closes it. On wide the card is 320 px wide, overlays the cells under it and moves no layout. **On a phone the card fills the whole screen:** a sheet titled `Run <ref>` with a **Close** button (44 px), the issue or PR title once in the body at `type.heading`, and the two buttons stacked at the bottom, 44 px high.
- **Filter.** **Active** shows every role with its cells and no list. **Needs attention** keeps the cells, so capacity stays visible, and adds a short list of the runs that need attention: avatar, title in words, identifier, role, age and the state pill. This is the only filter that lists runs, because attention needs a reading. **All (24 h)** adds a block, **Ended in the last 24 h**, with one muted cell for each ended run. These cells hold no slot. A press on one opens the same card, with "ended, holds no slot" in the **Role** row. A role with no run shows its free cells.
- **Slot states.** Colour never tells a state alone. Each state has a shape or a word.

| State | Cell | Token |
| --- | --- | --- |
| Free | dashed outline, empty | `border` (a lighter mix of `border` towards `foregroundMuted` in dark themes, where `border` is almost `surface2`, 1.1) |
| Filled, running | the robot with its lit lamp, bobbing (still under reduce motion) | `statusSuccess` lamp |
| Filled, needs attention (`waiting`, `lost`, `no report`) | avatar with the dashed attention ring and a dashed cell outline; the card's pill names the state | `statusWarning` outline |
| Over capacity (active > max, for example after an override lowers the cap) | the cells past `max` sit after a 1px divider, with a `statusDanger` outline and ring; the header adds the tag `over capacity`; the card says `slot 3 of 1` | `statusDanger` |
| Loading | three skeleton bars in place of the groups | `surface2` |
| Empty (no run) | every cell free, and one line "Nothing is running. Every slot is free." | `foregroundMuted` |
| Stale panel (the last tick failed) | the data stays; a `statusWarning` line at the foot reads `Last read failed` | `statusWarning` |

- **Many slots.** The grid wraps. A role with 12 slots uses two rows on wide and two or three on compact (6 cells fit a 390 px phone row). A role with many runs and many slots shows all of them. The card of a cell in an upper row overlays the row under it.
- **Kept (AC-3).** Per-role `active of max`, the override marker, **Change**, the `Segmented` filter, the state pills, the avatars and their rings, and the run sheet with Retry, Cancel and Open conversation all stay. The run sheet is one press away (**Open run** in the card). The default view shows less than today. This is the intent: detail is on demand.
- **Motion.** The motion uses only the existing feels and helpers of section 3. A cell gets its avatar when a run starts: the avatar enters with `glide` (6 px rise and opacity) and the count eases with `pop` (`useAnimatedNumber`, `useCountPop`). The avatar leaves on the exit curve (65% of the entry time) when the run ends (`usePresence`, `useRowMotion`). The wide card opens with `useEnter` on `glide` (6 px rise and opacity) and closes on the exit curve. The phone card is opaque and slides up from the bottom edge on `glide`, and leaves on the exit curve. It never fades in, so the page does not show through it. A press on a cell scales it with `snap` (`Press`). Frames were checked at 0, 60, 120, 250 and 500 ms ([wide open](design/capacity/motion-wide-open.png), [wide close](design/capacity/motion-wide-close.png), [phone open](design/capacity/motion-compact-open.png), [wide, reduced motion](design/capacity/motion-wide-reduced.png)). Nothing animates on mount, on a refresh with the same data, on a filter switch or on a window change between wide and compact. A state change of one run does not move its cell: the robot and the pill follow 9.3 Runs. Under reduce motion, translate and scale land at once and only opacity fades. The robot does not bob. The change adds no library, feel or token.
- **Accessibility.** The label of a group is `implementer: 2 of 3 slots busy`, then `, 1 over capacity` when it applies, `, 1 needs attention` and `, override set to 1 until 18:00`. A filled cell is a button with the label `Run #1058, Design direction for the combined Runs/Capacity component, running`, and it reports `expanded`. The card is a dialog labelled `Run #1058: <title>`. Focus moves to the card on open and returns to the cell on close. A free cell is hidden from assistive tech.
- **Rejected.**
  - *Run list open under every role* (the first draft of this direction): it fills the screen when runs are many, and the slots lose their meaning. The maintainer asked for slots first and detail on demand.
  - *Segmented bar per role* (one bar split into allowed slots): it says "how many", not "which run".
  - *A meter above 12 slots*: it hides which slot holds which run. A wrapped grid shows every slot.
  - *Run avatars as the slots, no empty cells*: a free slot would be invisible, and capacity is the point of the change.
  - *Tooltip on hover instead of a card*: touch has no hover, and a tooltip cannot hold the two buttons.
  - *A table with slot columns*: too wide for the 340 px column and for compact.
  - *Keep Capacity as a panel and add a slot strip to Runs*: the same numbers twice, which the issue asks to remove.
- **Where the build differs from the direction.**
  - The wide card is the host's anchored menu (`AnchoredMenu`, 240 px wide, opens on `snap`). It closes on an outside press or Escape. A press on the selected cell lands on the backdrop, so it closes the card as well.
  - The phone card is the host's `Sheet` with a footer for the two buttons. The sheet opens with the host's own motion.
  - The card is a labelled menu on wide and a labelled sheet on compact. Focus handling is the host's.
  - The cell caption is `#<issue>` for an implementer and `#<PR>` for the other roles. The card shows the number and the title.
  - **Active** counts the runs that fill a cell. A run that waits on you shows under **Needs attention**. A run that waits for quota (`suspended`) holds no slot and shows in no list of this panel. The **Ended in the last 24 h** block holds only finished runs.

#### 9.3.2 Mockups

[Status, wide, default (all closed)](design/capacity/status-wide-closed.png) · [wide, light, card open](design/capacity/status-wide-light.png) · [wide, dark, over capacity](design/capacity/status-wide-dark-over.png) · [wide, override](design/capacity/status-wide-override.png) · [wide, Needs attention](design/capacity/status-wide-attention.png) · [wide, All (24 h), ended run](design/capacity/status-wide-all.png) · [wide, many slots](design/capacity/status-wide-many.png) · [compact, default](design/capacity/status-compact-closed.png) · [compact, card open](design/capacity/status-compact-light.png) · [compact, dark, over capacity](design/capacity/status-compact-dark-over.png) · [compact, many slots](design/capacity/status-compact-many.png) · Configuration: [wide, override](design/capacity/config-wide-light.png) · [wide, dark, edited](design/capacity/config-wide-dark-edited.png) · [wide, override dialog](design/capacity/config-wide-override-dialog.png) · [compact, edited](design/capacity/config-compact-light.png) · [compact, dark, override](design/capacity/config-compact-dark.png).

### 9.4 The APM configuration page

The page shows the repository's run configuration on this host. It uses the rows in 1.7 (`SettingGroup`, `SettingRow`, `Switch`). Fields have no helper text below them. The header, the groups, the sticky save bar and the loading and error states share one centred column with a maximum width of 960 (`contentWidth.panel`). It has a quiet **Back** button with a `ChevronLeft` icon and a heading such as `APM configuration · acme/widgets`. On compact, the heading shows the short page title (`APM configuration`, `APM 配置` in `zh-CN`). Its accessible name stays `APM configuration · acme/widgets`.

A renamed-key warning shows as a warning `Banner` with the backticks removed and a copyable monospace command row (`CommandRow` in `client/kit.tsx`, as the gh banner shows it) with a **Copy command** button. The button copies the command and shows a toast. A warning with no backticked command shows plain banner text.

The Back button shows **APM** with the accessible name **Back to the APM view** when the user opens the page from APM.

The page shows the repository that the board title selects (2.1). A repository switch in the title asks about unsaved edits (9.1) before it reloads the page. Three bars indicate loading. A `Banner` with **Retry** indicates a load failure. If there is no active profile, the **Active** row shows **None** and a note. The user can save edits only when a profile is active.

The page read (`apm.config.get`) carries no permission lists. The **Permissions** group reads them with `apm.permissions.get` when the permission panel opens. The panel opens at once when the user opens the page from Settings › Permissions. From the APM view, the group shows one row with a **Show** button, and the press opens the panel. While the read runs, the group shows a skeleton. If the read fails, the group shows the error with **Retry**. If the reply has no rules (an older `apm-flow`), the group shows the grants list. Each write reads the page and the lists again.

The supervisor mode switch is in the Engine header (9.2). **About** shows the repository's read-only values (2.4.2).

- **Profile:** a group with an **Active** row (a picker button) and **Diff** and **New** in the group header. The picker sheet lists the local profiles (with unsaved edits, choosing one first opens the Discard edits dialog: **Discard** clears the edits and then shows the diff, **Keep editing** leaves the profile and the edits as they are; with no edits it shows the diff at once. The diff is followed by the toast "Switched to X · takes effect within 30 s"), "Create from template" for each repository template, and Suggest as template (exports the profile and opens a New request with it; copies it when requests are unavailable).
- **Overrides:** a group with one row per active override (the key, then `capacity.implementer = 1 · until 18:00 · by alice · land one at a time`) and a **Remove** button. While the write runs, the button is disabled and shows a spinner. A second press sends no second write.
- **Effective config:** groups Providers and policy, Roles and models, Capacity, Quota, Review, Permissions, Engine and notify (the groups with values, and Permissions). **From the repository** is left out: About shows it (2.4.2). The Capacity group opens with quick controls, a stepper and **Override for a while…** per `dispatch.capacity.<role>` and for `dispatch.maxOpenIssues` (9.4.2). Each group is one card (there is no group filter). Each row: the key, the value (a `Switch` for booleans, a text field otherwise, an `edited` marker and inline schema errors), the source badge (9.4.1) and a ⋯ row menu. On wide the menu opens anchored to its trigger (below it, flipped above near the window's bottom, clamped inside the window, growing from the trigger's corner on `snap`; an outside press or Escape closes it); on compact it is a bottom sheet. Its items: Change in profile (closes the menu and moves focus to the row's field or switch on the web), Override for a while…, Reset to base (or Remove the override; disabled while its write runs), Explain (the chain from `config explain`).
- **Permissions** shows one role at a time. A role switch (one chip for each role) sits on top. Under it are three lists in the order of the broker: **Allow**, **Ask** and **Deny**, each with its count. A row that comes from a user entry shows the pattern, the layer (**Entry**, **Grant**, **Repo rule** or **Profile rule**), the reason, the expiry and the author, with **Edit** and **Remove**. **Remove** works in two steps, as **Revoke** does. The Tier 0, kit, capability and runtime rows are read-only and stay hidden until **Show N built-in rules**. **Add entry** and **Edit** open a sheet with the decision, the role, the place where the entry is saved (**This machine** or **Repository**), the pattern, the expiry and the reason. On an edit, the role and the place stay fixed, and an old grant stays an allow. A repository entry has no **All roles**, and no rule (also a profile rule) has an expiry. A list with only built-in rows shows **N built-in rules hidden**, and **None** only when it has no row at all. While a remove runs, no other row can start a remove. While the maintainer types a new pattern, the sheet waits 400 ms, then shows how many requests of the last 7 days the entry matches. It shows a loading line and an error line, and a count of zero does not block **Save entry**. An error of the store shows in the sheet, and the sheet stays open. If `apm-flow` is too old to send the lists, the group shows the grants only.
- **Grants** (the fallback) lists the grants as rows (`<role> may run`, the pattern, who and when) with the badge `grant · all profiles` and Revoke in two steps. **Confirm revoke** goes back to **Revoke** when the user presses another grant row or after 4 s. While the write runs, the button is disabled and shows a spinner.
- **Saving:** the footer is always shown. With edits it reads `3 changes to frugal`, or `No active profile` when no profile is active; **Discard** and **Review and save** are disabled until something is edited. The confirm dialog lists each change old → new with the layer it writes to and its errors; Save (`accent`) is disabled while any exists. It shows "Saving" while the write runs, then a confirmed state (a check per change, **Done**) and the toast "Saved to X"; failure: an inline error with Retry. The dialog has one line, `Applies within 30 s`, and the file path. Writes go to the local profile (`profile edit`), never to a committed file.
- **Override dialog:** new value, For (1 h, 2 h, Until 09:00 on the next day in the report zone, Custom: `45m`, `3h`, `1d` or a time), a reason (required); it writes a runtime entry. One line, `Expires back to <value>`, names the value that returns. The header has no arrow.

On compact, the buttons of the Save, Override, New profile and Switch profile sheets sit in the `Sheet` footer (1.7), so they stay in reach and above the keyboard. The body scrolls. The submit error shows in the footer.

#### 9.4.1 The source badge

Caption (11/500) text on `surface2`, a pill (radius 999), 20 high, padding 8: `kit` and `repo` muted, `profile: <name>` and `grant · all profiles` in `foreground`, `override · until 18:00` in `statusWarning` with a 1px `statusWarning` outline. In a `SettingRow` it sits at the right of the row (beside the label on compact). It names the layer that set the value, so a value is never shown without where it came from. On the read-only **Repository** and **Kit** tabs in Settings (2.4.2), the source badge uses a single localized label matching `report.language` (for example **Repository** or **Kit default** in English, **仓库** or **套件默认** in `zh-CN`) rather than mixing two languages.

#### 9.4.2 Capacity quick controls: as built (#1060), direction from #1058

The Capacity group shows these controls. The component is `CapacityRow` in `client/ApmSettings.tsx`. The order, bounds and steps are in `shared/panel.ts` (`capacityRows`, `stepValue`). A role has a row only when the config reports a value for it. Sources: `oil-ui` and `oil-motion-effect`. Mockups: [wide](design/capacity/config-wide-light.png), [wide dark, edited](design/capacity/config-wide-dark-edited.png), [override dialog](design/capacity/config-wide-override-dialog.png), [compact](design/capacity/config-compact-light.png), [compact dark](design/capacity/config-compact-dark.png).

**Chosen: a stepper and a direct override on the first rows of the group.**

- **Order.** The Capacity group lists `dispatch.capacity.<role>` for each role, then `dispatch.maxOpenIssues`, then the other Capacity keys as generic `ValueRow`s with the ⋯ menu as today.
- **Row.** The key (monospace, 13) on the left, the `edited` marker, the source badge (9.4.1), a number stepper and **Override for a while…** at the right. The stepper is `−`, the value (14/600, tabular) and `+` in a `surface0` control with a 1px `border` (`surface2` in dark themes), 36 high (44 on touch); `−` and `+` are 36 wide (44 on touch).
- **Bounds.** They come from the config schema (`shared/config-schema.mjs`): `dispatch.capacity.<role>` is a whole number from 0 with no maximum, and `dispatch.maxOpenIssues` is a whole number from 1 or `null` (twice the implementer cap). At a minimum the `−` button is disabled and reads as such (`foregroundMuted`, 50% opacity); a key with no maximum never disables `+`. `maxOpenIssues` at `null` shows `auto`; `+` sets 1 and `−` on 1 sets `null` again. A press adds or removes 1. There is no hold-to-repeat: the ranges are small, and repeat would write many edits.
- **Writes.** A press edits the draft only. The row shows `edited`, and the **Review and save** footer counts it (`1 change to frugal`); the confirm dialog lists old → new with its layer, as for any key (9.4). The stepper never writes a file by itself.
- **Override.** **Override for a while…** opens the existing Override dialog (9.4) with the key set and the new value taken from the stepper when it was changed, else the current value. A live override of the key shows the badge `override · until 18:00` (`statusWarning`, outlined) in place of the layer badge, and the stepper shows the override value.
- **Compact.** The key takes its own line, the badges the next, then the stepper (44 touch targets) and **Override for a while…** at full width on the line under it.
- **Motion.** The press scale of `Press` (`snap`, 0.97, section 1.7); the value changes without animation (a draft edit is feedback in itself). Under reduce motion the scale is dropped. Nothing animates on mount.
- **Accessibility.** The stepper is a group labelled `dispatch.capacity.implementer, min 0`; its buttons are `Decrease …` and `Increase …`, and the value is announced as a live number.
- **Rejected.**
  - *Slider*: a poor fit for small whole numbers on touch, and no precise reading.
  - *Inline text field only*: it is what the generic row already gives; no quick change.
  - *Stepper that writes at once*: it bypasses the one review step the page promises (Writes go to the local profile only after review).
  - *Override only in the ⋯ menu*: that hides the most used action behind two presses.

### 9.5 Data

The board's server (`server/apm.ts`) cannot import the engine (the plugin boundary), so it runs the engine's `apm-flow` (the global install, else the bundled copy) in the repository's checkout, as the engine host does. The poll reads go through one warm worker for each checkout: `apm-flow engine serve --stdio` (`server/apm-worker.ts`). When the board server starts, it starts one worker for each configured repository that has a checkout on this host, and it does the same again after each change of the Settings repositories. A poll starts no new process. The live panel is read in parts, one worker op for each part (`panel-status`, `panel-inbox`, `panel-runs`, `panel-runtime` and `panel-sidebar`), and each op computes only its part. The four subscriptions `apm.engine.status`, `apm.inbox`, `apm.runs` and `apm.runtime` read their own part. The rich sidebar reads `panel-sidebar` for engine status, supervisor status, live runs and today. It uses the For you model for Needs you and In flight. The server caches each (repository, part) pair on its own, and it reads a part at most once per 3 s per repository. `panel-live` stays for the CLI (`engine panel --live --json`). The subscriptions are pushed right after a write and right after each engine tick of a repository that the engine host serves; each subscription also reads again after a fallback delay of 60 s for such a repository, or 10 s for a repository with no engine host on this machine, so the board still sees a change that no tick or write announced). `apm.config.get` is one `config-page` read (an older worker answers `unknown op config-page`, and the board then reads its `config-view`), which replaces `config --sources --json`, `profile ls --json` and `permissions ls --json`. It carries no permission lists. `apm.permissions.get` is one `permission-view` read (the effective rules of each role and the permission entries). The board starts it when the permission panel opens. An older `engine serve` answers `unknown op permission-view`. The board then runs `config --view --json` once and takes the two keys from its output. The run pages and `apm.supervisor.summary` use the worker too. `apm.supervisor.summary` sends `supervisor-summary` with `{ since }`. If an older worker replies `unknown op supervisor-summary`, the board runs one-shot `supervisor summary --json --since <iso>`. After its first request, the worker starts no `git` process for these reads. It keeps the git answers for each checkout and the resolved config, and it reads the config again only when a source file, the recorded base commit or an override end time changed. The same cache serves every other `apm-flow` process, for its own lifetime. Each request has an id and a 60 s timeout. A timeout kills the worker and rejects the requests that wait on it. The next read starts a new worker. The worker restarts when it exits (also with the install-in-progress exit), when the located CLI path changes, or when the installed version differs from the version that `hello` reported. A request that meets a dead worker restarts it once, then runs once as a one-shot `runCli` process with the matching CLI arguments (`engine panel --live --part <name> --json`, `engine runs --rows --json …`, `config --view --json`). A worker has no idle stop, so a board that opens after a pause reads from a worker that is already running. The board ends a worker only when the worker fails, when the CLI changes, when its repository leaves Settings, or when the board server stops (it then ends all workers). This costs one idle `engine serve` process for each configured repository. A repository with no checkout has no worker. A failed start is logged, and the next read starts the worker again. Writes and the other reads (`explain`, `run`, `diff`, the Agents line) keep one CLI process for each call. The live panel carries the live run set only, with no run history read. `runsTotal` is the live count, `runsMore` is 0, and `runsCursor` is null, so the output stays compact. APM opens on **Active** and shows the live slots from that read. The server keeps the last good read per repository and part (no error); a new subscription gets it first when it is at most 10 minutes old, then the fresh read, and an equal event is not pushed twice. A failed read is never kept, and a write drops the last read of every part of the repository, including a read that started before the write and ended after it. The sidebar summary does the same only when every repository has usable sidebar, inbox and runs parts and a stored PR list. A read whose output equals the last one of the same part, apart from its `at` time, reuses the parsed part instead of parsing it again. `apm.runs.page` reads history on demand (the `runs` read with `all`, `since: "24h"`, `recentDays: true`, optional `before`, `limit: 50`; the CLI form is `engine runs --rows --json --all --since 24h --recent-days [--before <cursor>] --limit 50`) for the Runs list's **All · 24 h**. With `--recent-days` and `--since`, the engine scans only the index and day folders from the UTC day of the lower bound onward, and widens to the full registry only when `--before` names an older run. If an older worker replies `runs: unknown arg recentDays`, the board retries the `runs` op without `recentDays` on the same worker. The server checks `checkRepo` before cache lookup, compacts `runsPage` rows with `compactRun` (dropping null fields and diagnostics that `TaskBrief` loads on demand via `apm.run.get`), caches `runsPage` and `attentionPage` in a bounded map for 3 s (`READ_TTL_MS`), and clears those entries on `changed` and `forgetRepo`. The first page reads with no `before`. Later pages read older than the last cursor. A `before` that names no stored run restarts at the first page with `restarted: true`, and the client replaces its old pages with it. The client drops its history pages and reads the first page again when the attention set in the live feed changes. `apm.attention.page` reads the attention rows on demand (the `runs` read with `attention` and `limit: 50`; the CLI form is `engine runs --rows --json --attention --limit 50`), newest first, from the live run set with no history read, on the first selection of **Needs attention**. A late answer writes no row when the repository, the filter, or the page base moved on while the request ran. A deep link to a run outside the lists opens it through `apm.run.get`. The live panel populates `day.merged` from `merge-queue.json`'s `dayMerged` cache and leaves `promotions` and `relays` empty. The board does not show the `promotions` and `relays` fields. The merge queue (`mergeQueue` of the live panel, [merge.md](../workflow/spec/merge.md) section 3a) arrives on `apm.inbox` as the queue view: the record with the 2 newest merges as `merged`, without the PRs that merged in the last 15 minutes, and without `dayMerged` and `recentMerged`. A panel without the key (an older bundled CLI) parses as `null`. In flight then shows no merge-queue stage. Every write checks that the repository is selected in Settings, validates config values with the shared schema, and runs the CLI command with `--by <gh login>`, so the event in the event log names the maintainer: `decide`, `engine permission`, `engine retry|cancel`, `pause`/`resume`, `runtime rm|extend`, `profile use [--drain]|new|edit`, `override add`, `permissions revoke`. The toolbar's Supervisor outbox keeps an `apm.engine.status` subscription open, so while the board is open it reads the live panel after each tick and write, and on the fallback delay above, not only while the panel is open; the read is files only (no GitHub call, no probe), which keeps that cheap.

The `apm.for-you` subscription sends the For you model of one repository: `{ repo, forYou, error }` ([merge.md](../workflow/spec/merge.md) section 3b). `server/for-you.ts` joins the board's PR list (`board.listPrs` for that repository) with the `inbox` and `runs` parts and with the implementer and review records on this host. The shared classifier `classifyForYou` builds the model, and `forYouSchema` checks it before each push. `apm-flow status` uses the same classifier for "Your review". The two parts come through the part cache above. The server keeps the last PR list of each repository. A write or an engine tick (`changed`) classifies again from the kept list, with no PR list read, so a new decision card shows without a wait for the PR list. All subscriptions of one repository share one kept list and one read in progress. The subscription timer reads the list again only when the kept list is older than `PR_LIST_MS` (60 s, the board's `REFRESH_MS`), also with no engine host. A board change (`prsChanged`, from the same notice that tells open boards to read their lists again) starts one read for all subscriptions of the repository. A PR act (Approve, Request changes, the own approval, Accept) calls `prsChanged` too, when GitHub accepted it. A read that started earlier never replaces the list of a read that started later. The subscription pushes only a changed model. `error` names the first source that failed. The model then holds what the other sources gave. A failed PR list read keeps the last good list and counts as a read, so an engine change does not read again before the next timer read. An aborted subscription leaves no listener, and a repository that leaves Settings drops its kept list.

## 10. Agents tab (issue #460)

One screen for the whole agent production line: who works on what, who is idle, what the engine waits for, and how an item got from plan to merge. Today that answer is spread over Tasks (avatars on cards), For you (with In flight) and the APM tab (Runs, now in Agents › Lite).

Status: **implemented** (design in #461, built by #913 to #917; PRs #1071, #1078, #1079 and #1083). Third direction: a factory floor seen from above, one conveyor lane per item running down through a row per role. The first draft (a roles-by-items matrix) showed each item's way down through the roles; the second (a zig-zag line) made it a factory but lost that way and the hand-offs between roles, so the lanes bring it back with the factory's materials. The prototype is the real client on fixtures: `client/AgentsLine.tsx` (the view and its theme), `client/agents-line.ts` (the floor's geometry, lane order, a crate's stamps and hand-backs, what is new; tested in `test/agents-line.test.ts`) and `scripts/screenshots/agents-fixtures.ts`. `npm run screenshots -- --views agents [--states live,engine,crowded,many,empty,loading,error,stale]` renders it through its own page (`scripts/screenshots/agents-harness.tsx`), one picture per state and size (`agents-<state>-<size>.png`). The board's tab bar shows the tab. The reference pictures `docs/design/agents-<state>-<size>.png` (states live, empty and error, sizes phone and wide) come from that command and are embedded in [board.md](board.md#agents-tab).

Direction, in the six lines of oil-ui:

| | |
| --- | --- |
| User and task | The maintainer, at a glance on the phone: is the line running, where is each item, which robot is stuck or waiting on me, which role handed it to which, and where it was sent back |
| Hero and main action | The lanes: each item's crate going down through the roles, with a stamp at every station it passed; the main action is reading them, then pressing a crate for its robots |
| Baseline and deviation | The board's kit and motion tokens; deviation: a theme of its own instead of the host's tokens (10.1) |
| Direction | Skeuomorphic factory floor from above: a steel station plate per role down the left, a conveyor lane per item down the floor, kraft crates, robots riding them, inspection stamps, a hazard-striped shipping row and lamps |
| Fonts, colors, visual | System sans for labels, monospace for numbers and stencils; dark steel, hazard yellow, lamp green, amber and red; the provider colors stay on the robots |
| Motion and states | Crates go down their lane to the next role, a stamp is set at the station they left, a failed verdict draws a loop back up, shipped lanes fade out, the belts run while the engine runs (10.7); empty, loading, error, crowded and 30+ items (10.6) |

### 10.1 Where it lives

- A toolbar tab, **Agents**, after APM. It shows the repository chosen in the title (9.1), like Stats and APM: the view has no picker of its own. Built in slice 2 (10.10): `client/AgentsTab.tsx` reads `apm.line.at` and reads again on each `apm.line.changed` event. Read-only: it reads the engine's records on this host and changes nothing.
- **Live only (issue #1707).** The line shows now. It has no replay, no range, no event log and no scrubber. The **Issue history** footer under the line opens the task brief of one issue (10.5).
- **Two modes (issue #1599).** A `Segmented` switch in the title row, **Full flow** and **Lite**, picks the body of the tab. The two modes draw one title row (`AgentsTitleRow`, issue #1617). The row is full width, with 16/12 horizontal padding (the toolbar edge), 4 vertical padding and a minimum height of 52 on wide and 48 on compact. The `Agents` heading comes first, and the switch (176 wide, 128 compact) is immediately to its right. Neither one shrinks. The mode's controls are at the right end: the Live tag and the Full screen button in Full flow, and none in Lite. The controls take at least 100 on the first line (the tag frame, the gap and the 40 touch button). With less room, on a phone narrower than about 340, they wrap to a second line. The heading and the switch are one group with the inner height of the row (44 on wide, 40 on compact). The first line starts at the top padding (`alignContent: flex-start`). Thus the first line has the same height and position with one line or two, and the heading and the switch do not move when only Full flow wraps. In Full flow the control booth, the error banner and the Issue history footer use the same 16/12 edge as the title row. In Lite the row is above the scroll view, so the centred 960 Runs column does not move it. `Segmented` keeps its labels on one line with a fixed line height, so the switch has one height. The choice is kept in session memory (`useKept`, key `agents.mode`): a tab switch keeps it, a reload resets it, and a first visit shows **Full flow**. **Full flow** is the production line of this section, unchanged. **Lite** shows the Runs panel alone (9.3.1: slots, the Active, Needs attention and All · 24 h filters) and the task brief (10.11) that a row opens. It has no booth, no stations, no lanes, no Issue history footer, no Live tag and no Full screen button. The shell (`AgentsTab`) mounts one body only. Full flow holds every line hook: the `apm.line.at` query and the `apm.line.changed` subscription. Lite holds the `apm.engine.status`, `apm.runs` and `apm.runtime` feeds and the on-demand `apm.attention.page`, `apm.runs.page` and `apm.run.get` reads. Lite therefore opens no line read, and Full flow opens no run-history read (`modeReads` in `client/agents-line.ts`). "Open run" from a Tasks card or the Already running dialog opens Agents in Lite with that run's brief. The sidebar **Running** tile opens Agents in Lite. In Lite the toolbar Refresh and a phone pull read the open Runs section again (the line query is not mounted). A request to show Lite (the sidebar tile, or an open-run link with no run) switches a tab that is already open. Pressing the attention chip in the Engine panel or the Agents booth opens Agents in Lite with a one-shot `runsFilter` request (`"attention"`). `AgentsLite` applies the filter once and consumes the request. A caller that passes no filter clears any pending filter request, and a repository switch drops it. Choosing Full flow in the switch drops any pending open-run or filter request.
- **One theme.** The tab draws the factory floor whatever the host's theme: `FACTORY` in `client/agents-line.ts`, handed to the kit through `UiContext` (surface0 floor `#13151a`, surface1 panel `#1d2127`, surface2 plate `#282d35`, border `#3b414b`, foreground `#eef0f3`, muted `#a3aab4`, accent hazard `#f2b705`, success `#3ddc84`, warning `#ffb020`, danger `#ff6a5f`; and for the line only the alternate floor `#171a20`, belt `#0a0b0d`, tread `#343a42`, roller `#4c525c`, steel `#6e7580`, merge `#8957e5` (the GitHub merged purple), merge edge `#4c2889`, merge ink `#ffffff`, crate `#b8854e`, crate edge `#7a5330`, crate ink and sticker). The robot's visor, eyes and unlit lamp are not in `FACTORY`. They come from `ROBOT_INK` in `client/robot-geometry.ts` (10.3). Every other color of the tab comes from `FACTORY`: `client/AgentsLine.tsx` and `client/ShipBelt.tsx` hold no color value. `test/agents-line.test.ts` checks the contrast. Text and muted read at 4.5:1 or better on the floor, the alternate floor, the panel, the plate and the belt. Crate ink reads at 4.5:1 or better on the crate and the sticker. Merge ink reads at 4.5:1 or better on the merge purple. The hazard, success, warning, danger and merge tones read at 3:1 or better on the same five surfaces. The merge hue is a purple at least 40° from warning, hazard, danger and success. It is the one place the board leaves the host's tokens (1.2): the maintainer asked for a single theme, and the line's materials (kraft, steel, a hazard stripe) do not survive a light remap. Sheets opened from it (a robot's profile) take the same theme.

### 10.2 Layout, phone first

| Part | Phone (390x844) | Wide (1280x800) |
| --- | --- | --- |
| Title row | `Agents` with the mode switch beside it (the shared `AgentsTitleRow`), and on the right the `● Live` tag (green lamp), then the **Full screen** icon button (`Maximize2`; `Minimize2` and "Exit full screen" while on). While it is on, the Board toolbar (title and tabs) is not drawn and the line fills the Board window. Decision: the tab expands inside the Board window and does not use the browser Fullscreen API. Native has no such API, and the host frame of the plugin panel can refuse it. `AgentsTab` keeps its place in the tree, so it does not remount and its reads and an open sheet stay. Escape leaves full screen on the web, but not while a sheet of the tab is open (the sheet takes the key). Full screen ends when the view or the repository changes or a page (Settings, APM configuration) opens. The Requests sheets (form, list, preview) also count as open sheets for Escape. Below about 385 px the tag label can become shorter, with an ellipsis. Below about 340 px the tag and the Full screen button move to a second line under the heading and the switch | The same |
| Control booth | A riveted steel panel: the engine's lamp, `ENGINE` and its word in its tone, then the facts as chips in a row that wraps; on the right the supervisor's robot and the robots that work for the repository (setup) | The same on one row |
| The floor | Six station rows top to bottom (plan, implement, review, verify, approval, merge, 96 px each: a row is as tall as its tallest cell group, see 10.3) and the Shipped row (50 px) under a yellow dashed hazard edge. Vertical lane tracks stop at the hazard edge with a roller end-cap. The station plates stay in a pinned column on the left (60 px, with `SHIP` stacked above its count). Pressing the head cell (`STN`, with a chevron that points right while the plates are short and left while they are full) opens the full plates over the lanes, and each plate keeps its own accessible label. Each press target on the phone floor (crate, robot, booth robot, `STN` head cell) is at least 44 px tall. The drawn sizes stay the same. The floor shows at least three lanes in view. The lanes share the width left of the column (80 px or more each, so 4 on a 390 px phone), so no lane is cut off at the edge, and the rest scrolls sideways. The Shipped row below has its own horizontal scroll belt. | The same rows (121 px each, 56 px Shipped row), 152 px plates, 100 px lanes. The lanes use the full width (about ten in view at 1280 px). There is no Log column |
| Lane head | `#212` in monospace on line 1 (with a hazard lamp when the item needs you) and the title on line 2. A waiting lane adds one single-line state label below the title. All heads in a row share one height (`g.headH`) | The same |
| Lane | A conveyor down the middle of the lane, its slats running while the engine runs; the part the item has travelled lit green | The same |
| Station plate | Lamp, short name (`IMPL`, 9/800), and a small monospace slot badge (`2 of 3`) on line 2. Pressing `STN` expands the column (140 px) to show the full station name with the slot badge on line 1 and one single-line state word on line 2. `SHIP` and its count sit in the bottom row. The accessible label keeps the station word | Lamp, `IMPLEMENT` (11/800) with a small monospace slot badge (`2 of 3`) on line 1, and one single-line state word on line 2. Maintainer-attention states (`warn`, `danger`) use stronger weight and tone color than routine states. No decorative chevron. `SHIPPED` and its count sit in the bottom row |
| Crate | 48×29, kraft with a frame, `#212` stencilled (monospace), a sticker with the latest PR (`236 +1` for two), sitting at the bottom of its station row | 64×36 |
| Console | Pinned at the bottom, in thumb reach: the range button and the event at the knob, then Play, the track, Next event, speed | The same, plus **Now** |

The roles are rows and the items are lanes because the maintainer reads two things: across a row, who is at this role now; down a lane, how one item came through the roles. A lane is the first draft's matrix column made into a conveyor, so an item's life reads top to bottom with its hand-offs on it. Lanes scroll sideways rather than the rows down, so every role and the Shipped row stay on one phone screen.

### 10.3 Crates and robots

- **One lane and one crate per work item** (an issue and its PRs); the crate sits in its station's row. Lanes run left to right, the item closest to done first, in three groups (`laneGroups`): **Progress**, then **Plan**, then **Planned**. One state model decides the group, the step, the tier and the head word of every lane (`laneState` in `client/agents-line.ts`). `laneGroups` and the head word of a lane with no agent (`idleCrates`, `client/agents-plates.ts`) both use it. The planned lanes stand in a collapsible area at the right end: collapsed, it is a 40 px toggle with a double chevron and the count, and it takes no lane width (`laneSlots`). A crate that needs you does not go first: the `You` tag and the raised hand stay on the lane. A closed issue is shipped and has no lane, with or without a merge.
- **The lane state model.** Five facts decide a lane. When two facts disagree, the first of this list wins.
  1. **Shipped.** A shipped crate has no lane.
  2. **A live agent on the crate.** The item is work now. It wins over the issue state for the group and the tier. A live planner on a tracker keeps the tracker in Plan.
  3. **The issue state and the tracker mark.** They come from the issues list (the same read as Tasks: `state`, `breakdown`, `epic`) and decide the group. A tracker is a split parent (`breakdown`) or an epic: its children carry the work, so it has no lane and the Tasks tab shows it as a card. While the list has not answered, or the issue is not in it, the crate marks decide: an item at Implement with no implement stamp, no agent and no PR is planned.
  4. **The crate station** decides the step. Rework with no merge attempt and no queue place counts as Implement, and so does a hand-back from Review, Verify or Merge. Merging and the merge queue are one step (Merge). A paused crate keeps its step.
  5. **The runtime facts** decide the tier: agents, `paused`, the merge, the queue place, queued jobs, holds, pauses, deferrals and the pause of the plate.

  | # | Issue state and runtime | Group | Step | Tier | Head word (lane with no agent) |
  |---|---|---|---|---|---|
  | R1 | Crate shipped | none | none | none | none |
  | R2 | Tracker, no live agent | none | none | none | none |
  | R3 | Crate at Plan, or a live planner | Plan | Plan | the tier rule | the tier word |
  | R4 | `Ready` or `Backlog`, no agent, no PR, no implement stamp | Planned | Implement | none (the dispatch order sorts it) | `Waiting for dispatch`, with the reason (Held, Admitted, …) |
  | R5 | `Ready` or `Backlog` with a PR, an implement stamp or an agent | Progress | the station | the tier rule | the tier word |
  | R6 | `Working`, `PendingReview`, `DesignReview` or `Blocked` (not a tracker) | Progress | the station | the tier rule | the tier word |
  | R7 | Issue state unknown | the crate marks | the station | the tier rule | the tier word |

  **Tiers.** Inside one step the lanes sort by tier, then by the lower issue number. **Tier 1, working:** an agent that is not paused, or a merge that runs now. The head has no word, because the robot shows the state. **Tier 2, waiting for a resource:** a run that waits for quota (`paused`), a queued job (admitted or refused), a hold, pause or deferral, a pause, quota wait or back-off of the plate, or a queue place that does not merge now. These facts count also when a wait on the maintainer shows as the reason: a crate with a queued job and a wait on you is tier 2. The head word is `Queued`, with the reason. **Tier 3, nothing to do now:** none of these. The head word is `Blocked` for a Blocked issue, `Waits on you` for a wait on the maintainer (`waitsOnYou`, or an open decision or permission of the issue), else `Idle`.

  **Order.** Progress: the furthest step first, then the tier, then the issue number. Plan: the tier, then the issue number. Planned: the Tasks dispatch order (Ready, then Backlog, as the issues list gives them), then the issue number. A planned crate with no place goes last.
- **Stamps are the hand-offs.** Every station the item passed keeps an inspection stamp in its lane: a green ring with a check when the role handed it on, a red ring with a cross when the verifier failed it, a yellow ring with a warning triangle when the reviewers found problems (the accessible label is `Review findings`), with the PR it handled under it. A `×2` chip stands on the ring's right edge when the item came through that station twice. It is the same chip as the crate's `×N` chip (see Chips below). The crate's own `×2` chip says it is on its second visit to its current station. The lit belt above the crate is the way it has come.
- **Skipped review.** When the plan names no reviewer, the lane shows a `SKIP` pill at the Review station instead of a stamp. The pill shows from the time the engine recorded the plan. It shows while the crate waits at Review. The task brief shows one `Review skipped` entry with the plan's full reason. A pending review and an unknown review show no Skip.
- **Hand-backs.** A failed stamp sends the item back to an earlier station: a loop on the lane's left from the failed stamp up to the station it went back to, with a chevron up. The loop is red after a verifier fail and yellow after review findings. The verifier failing PR 230 draws a red loop from Verify up to Implement; the next pass stamps Implement `236 ×2`.
- **A robot per agent** (issue #1702). Each agent has a robot, and the robot stands on the crate that the agent works on. The robot uses the drawing of the promo video, which is 40 x 46 units (`ROBOT` in `client/robot-geometry.ts`). The robot has these parts:
  - An antenna with a bulb that shows the state and the provider: a stem at x 19, y 5, width 2, height 4, and a bulb with centre (20, 0.2) and radius 6.2. The bulb fill is lit in the theme's success color while the agent runs, in the warning color when it needs input, dark (`ROBOT_INK.off`) when it is idle. The bulb carries the official provider mark in one color in a square of 8 units. The mark is white on a lit bulb and `#c9ced6` on an off bulb. Provider `other` has no mark and keeps the round lamp.
  - A rounded head in the agent's provider color (`PROVIDER_COLOR`). The role does not change the color.
  - A dark visor (`ROBOT_INK.visor`) with two light eyes (`ROBOT_INK.eye`).
  - A body in the same color at 75 % opacity.

  When the agent needs input, the eyes take the warning color and a dashed ring in the warning color surrounds the robot. On the line the robot shows no bolts and no role icon. The role is in the accessible label and in the task brief.
- **One shared robot** (issue #1805). The Agents tab and every other avatar site draw the robot with one component. `client/Robot.tsx` holds the component. `client/robot-geometry.ts` holds its pure parts: `ROBOT`, `BULB`, `BULB_MIN_H`, `robotBox`, `bobPhase`, `ROBOT_INK` and `robotBadge`. Neither file reads `FACTORY`. The two file names differ by more than letter case, so an import without an extension finds the correct file also on a case-insensitive file system. The component takes these props:
  - `provider`: it selects the fill from `PROVIDER_COLOR`. At 32 px and more it selects the bulb mark from `vendorMark`. Below 32 px it selects the small badge mark from `vendorIcon`. `role` selects the role badge icon only at 32 px and more.
  - `state`: `running`, `attention` or `idle`. The lit bulb, the warning eyes and the ring take `statusSuccess` and `statusWarning` from the kit theme (`useUi().c`). On the Agents tab the theme is the factory theme (10.1), so the robot keeps its factory colors. On a host card or sheet it takes the host's colors in light and dark.
  - `paused`: a quota wait. The robot dims to 55 %, its eyes are half closed and its bulb is dark. It has no motion. A robot that needs input does not dim.
  - `h`: the height of its box in px. `robotBox(h)` scales the drawing. The robot, its bulb, its ring (`ringW` wide) and its bob range fit inside the box at every board size: the riders rows, the booth, `avatar.sm`, `avatar.md`, `avatar.lg` and the 28 px run avatar.
  - `phase`: a number from 0 to 1 that shifts the cycle of each loop (`bobPhase`). The default is 0. Every robot gets the motion of its state, with or without a phase.
  - `badge` and `cut`: at 32 px and more the role badge, a disc in the robot's fill with the role icon (`ROLE_ICON`). Below 32 px the provider badge, a white disc with the official mark in its official color, which replaces the role badge. A 2 px ring in the `cut` color (default the theme's `surface0`) cuts it out of the surface behind it. `robotBadge(h)` is one rule for every size. The badge centre is the bottom-right corner of the drawing, so the badge moves with the bob and never covers the visor. The disc is 0.4 of `h` and at least 14 px. The icon is 0.7 of the disc and at least 10 px. So the badge never shrinks as the robot grows.

  **Robot states** (issue #1807). `robotMode(state, paused)` gives one of four states. Asking wins over paused. Paused wins over running and idle. `ROBOT_MOTION` in `client/motion-tokens.ts` gives each state its loops and its still look. Each pair of states differs in the still look, so reduce motion keeps the states apart.

  | State | Still look | Motion |
  | --- | --- | --- |
  | Running | Bulb `statusSuccess` with a glow, white mark, light eyes, no ring | The drawing bobs by 4 % of its height, one cycle per 1.1 s (`BOB_MS`) |
  | Idle | Dark bulb, `#c9ced6` mark, light eyes, no ring | Both eyes blink once per 4 s (`BLINK_MS`). They close to 0.1 of their height for 150 ms |
  | Asking (`attention`) | Bulb `statusWarning` with a glow, white mark, warning eyes, a dashed ring in `statusWarning` | The bulb with its mark pulses from 0.4 to full opacity, one cycle per 1.2 s (`ASK_PULSE_MS`). The ring turns once per 12 s (`ASK_RING_MS`). The head does not tilt, so the badge and the press target stay still |
  | Paused (quota wait) | Dark bulb, `#c9ced6` mark, light eyes half closed (`PAUSED_EYE`, the lid comes down from the top), no ring, the robot at 55 % (`PAUSED_OPACITY`) | None |

  A state change crosses the bulb color in about 200 ms and changes no shape. Reduce motion shows the new color at once. The mark has no loop of its own.

  `test/robot.test.ts` checks the map from state to motion, that the still looks differ, and the box, the bulb, the badge rule and the ink contrast at every board size. `robotBox` scales the drawing so that the robot, its bulb, its ring and its bob range fit in the riders row (`riderH`). The ring is wider than the robot. At the sides, the ring can go across the next robot. Two robots on a crate stand with their heads side by side. A crate shows up to three robots. From four agents, it shows two robots and a `+N` chip.
- **Waits on you:** a hazard-yellow `✋ You` tag on the crate (an approval or a decision is the maintainer's).
- **Approval state:** a crate at Approval shows where its approval stands. `Awaiting approval` means a verifier pass with no decision yet. Else the newest decision on the current head shows with its actor: `Human approved`, `Human rejected`, `Supervisor approved` or `Supervisor rejected`. The lane shows the state as an icon in a ring, with no sentence. `Awaiting approval` is a raised hand (hazard yellow). An approved decision is a check (green). A rejected decision is a cross (red). A decision has one line under the icon: `Supervisor` when the actor is the supervisor, else the approver's login. The accessible label keeps the full words (`Supervisor approved by <login>`, `Awaiting approval`). Only a crate at Approval shows the `You` hold tag with the raised hand. A crate at Merge shows none, with or without a merge attempt. An approved decision moves the crate to Merge. A rejected decision keeps the crate at Approval. The actor is the GitHub login and `human` or `supervisor`. An approved decision shows `supervisor` when a `supervisor.approve` event has the same PR and head. The match uses the review id first. Without a review id on both events, it uses the same login and a `supervisor.approve` event at or before the decision. Otherwise the actor is the `role` of the decision. A new head or a new implement round clears the state. The task brief shows each decision as one `approval` entry with the same state.
- **Merge progress:** a crate at Merge with an active merge attempt (`Crate.merge`) or a place in the live merge queue (`Crate.queue`) shows a small purple card with a loading icon at the Merge station. The card says `Merging` when an attempt runs or the queue entry is in stage `merging` or `syncing`. Otherwise it says `Queued`. The accessible label is `Merge in progress` or `Queued to merge`, with `, place N` when the entry has a place. The first crate of the queue (merging now, or next to merge) shows the strong card, filled with `FACTORY.merge` with `FACTORY.mergeInk` text. Every other queued crate shows the outlined card. Each queued crate also shows a `#N` chip on the crate's left edge at its foot (`chip-queue`, the mirror of the `×N` chip). It is the same chip size and anchor rule (`chipBox`). The client joins the queue: `liveLine` matches each crate by its `prs` with `snap.inbox.mergeQueue`, skips entries with `outside`, and sets the optional `queue` field of the crate (`position`, `first`, `merging`). The engine never writes that field. With no queue data, the lane uses `Crate.merge` only and draws the plain `Merging` card. A crate at Merge that is in no queue and has no attempt waits with no card and does not wrap. The loading icon does not spin when reduce motion is on. When a crate ships, it first wraps (two purple straps fade in on `snap`). Then it drops into the Ship belt on `glide`, and the belt crate enters after the drop. With reduce motion, the crate only fades (`shipAnimates`). Merge has one purple token (`FACTORY.merge`). It colors the Merge station name and lamp, the merging card, the Ship belt crates and their seal. The purple differs from the green, amber, red and yellow tones. The label on a Ship belt crate uses merge ink (`FACTORY.mergeInk`).
- **Rework:** a recorded merge hand-back shows a Rework pill in the Merge cell and a red loop from that pill to Implement. The pill has a counter-clockwise arrow icon (`RotateCcw`) and the word `Rework`. It has the height, border and radius of the `SKIP` pill, in the danger tone, with 4 px side padding. It is 60 px wide on a phone and 66 px wide on wide, so it fits an 80 px lane with room for the loop arm. Its accessible label is `Rework`. A later implement run or a later merge attempt clears the mark. The engine records the merge failure before the hand-back, so the `Merging` card and the Rework pill never show together. While a merge runs, the Merge cell shows the card.
- **Ship belt:** the bottom `SHIP` row renders an independently scrollable horizontal conveyor belt with small purple crates (62 x 32 px, 52 x 28 px on the phone). The belt lists confirmed merges in newest-first merge time order (Slot 0 on the left, older merges flowing right), decoupled from the vertical lane order above. Each crate shows `#issue` (or `PR <n>` when the PR closed no linked issue), a cream `PR` sticker, and a purple check seal badge. The belt windows to the 20 most recent merges and shows a trailing `+M earlier` chip when more merges exist. Pressing a shipped crate with a linked issue opens the task brief. A close with no confirmed merge adds no crate. First load and reduced motion place all belt crates at their target slots without translation.
- **Quota wait:** the robot dims to 55 %, its eyes are half closed and it has no motion. An amber hourglass chip stands on the crate's left edge.
- **Repository agents** (setup) stand in the control booth, not on a crate.
- **Press a crate, a robot or a lane head:** all three open the task brief (10.11), the same sheet that a Runs row and the Issue history footer (10.5) open. A lane head (number, title and idle lines) opens the brief of its crate, as the crate does. A robot opens the brief on its own run, inside the timeline of its item. A robot in the control booth has no item (setup): the brief shows that run alone. A crate opens the brief on its item. The run of its newest robot is selected. A crate with no robot selects the newest run of the item. Every crate is a button, also a crate with no robot. A robot name shows its phase or role and the issue (`verify · #212 Webhook retries back off`). The brief of a run in the runs feed shows the actions of that run (**Retry**, **Hand off**, **Cancel**, **Open conversation**). A run that the runs feed does not hold has no action. The supervisor robot opens its conversation.
- **Live line, no agent (issue #1339, #1616):** No lane folds (the queue lane of the old replay went with it, #1707). The strip scrolls sideways, and `liveLine` (`client/agents-plates.ts`) reads the feeds that the tab holds. A crate with no robot that has not shipped gets `idle` (`shared/agents-line.ts`). Its head adds one single-line state label below the title (`IDLE_HEAD`, 16 px, on wide and phone). `idleLabel` (`client/agents-line.ts`) shows the reason when present and the head word of the lane state model (10.3: **Waiting for dispatch**, **Queued**, **Blocked**, **Waits on you** or **Idle**) when there is no reason. A crate with a tracker mark, or whose merge runs now, gets no `idle`. The reason is the first match of: a runtime hold, pause, closing or deferral on the issue or on a PR of the crate, the refusal of admission on its queued job, a pause, quota wait or back-off at its station (the plate's word), `Waits on you` (the crate's wait, or an open decision or permission of the issue in the inbox), or a queued job with no refusal yet (`Admitted, starts at the next tick`). Maintainer-attention states (`warn`, `danger`) use stronger weight and tone color. Routine states (`ok`, `muted`) use muted text. `idleText` keeps the full status and reason in the accessible label and the hover title of the head. An issue that waits in `queued` or under a non-expired hold or deferral and has no crate yet gets one at its station (Plan for a hold), with no stamps and the title from the runs feed or the hold. A crate whose runs up to the frame time were all planner runs carries `planOnly` (`shared/line-history.mjs`; the schema field is optional, so older output parses). `liveLine` leaves such a crate out when it has no robot, has not shipped, has no queued job on its issue, has no non-expired hold or deferral on its issue or on one of its PRs, and has no open decision or permission of the issue in the inbox (`withoutPlanOnly`). It applies the rule also before the status feed speaks, so no idle lane shows for a moment. A live planner run, a queued job, a hold, a wait on the maintainer or an implementer run brings the lane back. Replay does not use `liveLine`, so it keeps every crate. All lane heads and the station header grow together when a lane in view has no robot. A crate with a robot keeps its head aligned with the same top baseline.
- **No text is hidden on a lane (issues #1459, #1801).** `laneBoxes` (`client/agents-line.ts`) gives the rectangle of each mark and label in a lane, and the cell that each one belongs to. The view draws with the same sizes and positions: it reads every top from `laneTops` and every loop from `handBackLoop`. A test checks that no two rectangles overlap, that each stays inside its own cell, and that the group of each cell is centered in it within 1 px. The test runs on a phone (360, 380, 390 and 460 px) and on wide (1280 px), with and without the idle head, with and without robots. Fonts keep their size. These rules apply:
  - **The cell rule.** A cell is one lane crossed with one station row. Every mark of a lane stands inside its own cell. The marks of one cell are one group, with 1 px between two marks. The middle of the group is the middle of the cell, vertically and horizontally (`rowGroupTop`, `cellStack`). No mark uses room in the row of another station. The hand-back loop is the one exception: it connects two cells.
  - A crate and its robots are one group. The crate moves inside its row when the first robot joins or when the last robot is gone (a robot that leaves stays drawn until its fade ends, and the crate stays with it).
  - At the crate's own station, the marks of that station stand in a stack directly above the crate and its robots, and the stack, the robots and the crate are one group. The marks are the Approval mark and its line or the `You` hold tag at Approval, the `SKIP` pill at Review, and the Rework pill or the `Merging` card at Merge. These marks show when the crate has settled at its station. While the crate glides to a new station, they stay where they were, so a robot never passes over them.
  - In a cell where the crate does not stand, the group is one of these: the stamp block (the ring, and the PR label when the stamp has a PR), the `SKIP` pill (it replaces the Review stamp), or the Approval mark and its line. At Merge, the group is the Rework pill, under the stamp block when there is one.
  - **Row height.** All station rows have one height, `bandH` (`bandHeight`). It is the tallest cell group plus 2 px above and below it (so the `×N` chip of a crate stays in its row). The tallest group is a crate with robots and the Approval mark with its line above them: 96 px rows on a phone and 121 px on wide. A test checks that the tallest group fills the row and that no group is taller.
  - **Stamps.** The lane draws no stamp at the station where the crate is (`laneDraw`). This also applies while the crate glides to that station. The view and the loops use this one set of stamps.
  - **Hand-back loop** (`handBackLoop`). The loop runs on the lane's left, 4 px from the edge, as a 2 px line. It starts at the left edge of the failed stamp ring. The Rework loop starts at the left edge of the Rework pill, or at the failed Merge stamp when there is one. When the crate stands again at the station that sent it back, the loop starts at the crate. The loop ends at the crate in the target cell, or at the middle of that cell's group when the crate is not there. An empty cell gives the middle of its row on the conveyor. Each arm stops at the left edge of the box it reaches. The chevron is a 10 px disc on the line, halfway up (`loopChevron`), and it stays inside the lane. No arm, no part of the line and no chevron crosses a mark. The quota hourglass is the one exception: it stands out of the crate's left edge and covers the line. The approver line under the Approval mark keeps 7 px from each lane edge, clear of the loop line.
  - **Chips.** The `+N` chip, the `×N` chip (on a crate and on a stamp) and the quota hourglass are one component: an 18 px round chip with a 1 px border. Only the border and icon tone can differ (the hourglass is amber). One anchor rule places every chip, `chipBox` in `client/agents-line.ts`, which the view and the `laneBoxes` test both use. 3 px of the chip stand on the edge of its anchor (a crate or a stamp ring) and the rest stands outside it. The `+N` chip and the `×N` chip stand on the right edge. The `×N` chip of a crate ends 2 px below the crate. The `×N` chip of a stamp is level with the top of the ring. The hourglass stands on the left edge of the crate, at its middle, so it never covers a robot (a crate with three agents draws three robots). All chips stay inside the narrowest lane (80 px). A count above 9 shows `9+`. The chips cover no robot and no sticker text.
  - **Lane head.** The `#N` row of every lane head starts 5 px from the top on a phone and 7 px on wide. All heads in one row share one top and one baseline, also when some lanes show an idle label and others do not.
  - The attention ring of a robot stays inside the robot's own height (`robotBox`), also at the top and the bottom of the bob. Thus the ring never reaches a mark above or the crate below.
  - The `You` hold tag stands in the Approval cell's group, above the robots, not on the crate or on a robot.
- **Shipped:** a merged item's crate wraps and goes down into the Shipped row. When the drop ends, three things start together: the belt adds a purple crate, the shipped lane moves left and fades out, and the lanes to its right move left to close the gap. The Shipped count pops. With reduced motion, the lane is removed at once and the crate lands on the belt with no wrap.
- **Planned (plan done):** when an item finishes Plan and joins the planned group, its lane fades out and moves into the waiting-for-dispatch area at the right. With the area collapsed, the lane moves to the toggle and fades out. With the area open, the lane glides to its slot in the area. With reduced motion, the lane changes place at once.

### 10.4 Station plates and the booth

Per station, two or three words in the station's tone, and the slots (`2 of 3`):

| Word | Tone | When |
| --- | --- | --- |
| Admitted | success | The engine starts runs here as slots free up |
| Running | success | A run here is working |
| Idle | muted | No run here and nothing queued |
| Queued | muted | Items wait here with no run |
| Quota wait | warning | A run here waits for its provider's quota |
| Paused | warning | The role or the engine is paused (a runtime pause) |
| Backing off 3m | warning | The last start failed; the engine retries after the back-off |
| Permission ask | warning | A run here waits on a permission request |
| Awaiting approval | warning | Approval: an item waits on the maintainer |
| Next: PR 240 | success | The PR that is next (its next start, or next in the merge queue) |

On the live line (built, #916) the plates come from the engine feeds the board already keeps open (status, inbox, runs, runtime), in `client/agents-plates.ts`. The first rule that matches sets the word, in this order: Paused, Permission ask, Awaiting approval (at Approval only), Backing off, Quota wait, Running, Next, Admitted, Queued, Idle. Merge never claims an approval wait.

The booth is the engine's own state, with the words of the Engine panel header (9.2, the `ENGINE` table): Running, Not taking work, Draining, Paused, Paused (quota), Checking quota, Off, Engine error, Supervisor missing, Not set up (`Not taking work` replaces `No new work`: the engine takes no new issue and running work continues). Under the word, the booth shows the subtitle of the engine head (`subtitle`, the reason then what clears it, 9.3) and never cuts or drops it on a phone. Then come the secondary facts as chips in a row that wraps (`engineChips`, 9.3): holds, live updates when off, run counts, and for a quota pause the provider usage (`claude 5h 92%`). The tick age is in the accessible label only. A fact that needs action has the warning tone. A replayed line from an older record has no `subtitle` field: it draws its facts as chips. The booth chips and the accessible facts use the board language, as the Engine panel does (9.3). The booth keeps the full text as its accessible label. On compact, muted chips are left out when a chip with another tone remains. The supervisor has its own robot in the booth, next to the setup robots. There is one supervisor for each repository and it is never on an item, so it never stands on a crate. It is the same robot as on a crate (10.3), with no badge. It stands first in the booth. Its lamp shows the state: green when the supervisor is online, amber when it waits for you (it needs authorization or an answer), and off when it is not online. Its accessible label gives the mode and the state (`Supervisor, autopilot mode, running`). Pressing the robot opens the supervisor's Paseo conversation. Without Paseo navigation, pressing the robot opens its profile. The lamp is off when the mode is idle. The booth draws no robot when there is no supervisor agent, and the facts still say Supervisor missing when it matters. The task brief of an item shows the supervisor's acts on it: approve and escalate (`workflow/spec/engine.md`, Line history).

### 10.5 Issue history (issue #1707)

The line is live only. Issue #1707 removed the replay: the range sheet, the track, Play, the speeds, the Log column and the Log sheet. Their questions have other answers. "What happened to this item" is its task brief. "What did each role run" is Lite. One footer under the line replaces the replay console:

- **Footer** (`HistoryFooter` in `client/AgentsLine.tsx`): a `panel` strip with a top `edge` border and the 16/12 edge of the title row. It shows a `History` icon, the label `ISSUE HISTORY`, a monospace number field (placeholder `Issue number`, 160 wide, the rest of the row on a phone) and a secondary **Open** button. Enter in the field also opens.
- **Open:** `parseIssueInput` (`client/agents-line.ts`) takes a positive safe integer in digits only (no `#`). A valid number opens the task brief (10.11) of that issue (`issueBrief` in `client/task-brief.ts`, title `#N`). The brief reads `apm.line.brief`, the same read as a crate of that issue. The issue does not need a crate on the line. A closed issue also opens, because the brief folds the full projection.
- **Invalid input:** any other value shows `Enter a positive issue number.` in the danger tone below the row (a polite live region) and reads nothing.
- **Width.** Without the Log column the lanes take the full width on wide screens, and the phone keeps room for the Ship belt.

Direction A of three (oil-ui). B put the field in a sheet behind a title-row icon, which hides the one entry point. C kept a wide Log panel of recent events next to the footer, which keeps a second view of the brief and the `apm.line.events` read.

### 10.6 States

| State | Treatment |
| --- | --- |
| Empty | The rows and plates stand with no lane; `No work on the line` across the plan row; the Shipped count stays |
| Loading | The rows and plates with a blank bar for each word, no lanes, the booth `Loading` |
| Error | The booth's lamp red, `No records`; the kit `Banner` under it: "Couldn't read the engine's records" with the cause and **Retry**. The floor stands empty with `—` on its plates; the Issue history footer stays |
| Engine paused | The booth `Paused (quota)` in amber with a subtitle (`Provider quota used up (claude) · Resumes 17:20`) and the provider's usage as a chip. An engine pause with no new work reads `Not taking work` with its reason and resume time as the subtitle. The belts stop. The paused robots dim to 55 %, half close their eyes, stop all motion and get an hourglass. A paused robot that asks keeps the asking look and motion |
| Several robots on a crate | Two, then `+N` (10.3); setup robots in the booth |
| Supervisor | A robot in the booth when a supervisor agent exists (lamp: green online, amber waiting for you, off not online); none otherwise. It opens the conversation, or the profile without Paseo navigation |
| 30+ items | No lane folds. The lanes scroll sideways (10.3) |

### 10.7 Motion

The motion comes from an oil-motion-effect design. It uses transform and opacity only. Its springs and durations come from the board's feels and tokens (`client/motion-tokens.ts`). A new motion can interrupt a running one: a move to a new place starts from where the crate is now.

| Trigger | Object | Purpose | Motion |
| --- | --- | --- | --- |
| The engine runs | Lane slats and Ship belt slats | State (the one loop) | Vertical lane slats slide down one pitch (10 px) and horizontal Ship belt slats slide right one pitch every 600 ms, linear. Both stop when the engine pauses, the floor loads, or reduce motion is on |
| An item is handed on (Play, Next event, live) | Its crate and robots, the lit belt | Origin | The crate goes down its lane to the next row on an ease-in-out curve (`Easing.inOut`). The move takes the time of `glide` for one row and of `flow` for more rows (`FEELS[feel].ms`). The robots ride on the crate. The lit part of the belt follows the crate (`scaleY` from the lane's top) |
| A station hands off or fails | The stamp left behind | Feedback | The new stamp pops in at the row the crate left (scale 0.4 to 1 on `pop`, fade on `snap`); a verifier fail stamp is red, a review-findings stamp is yellow, and the hand-back loop is drawn with it in the same color |
| Sent back (a failed verdict) | Its crate | Origin | The crate moves up its lane to the station it returns to, on the same curve |
| The lane order changes | The lanes | Origin | Slide sideways to their new place, `glide`; the order is the three groups of 10.3 (progress, Plan, planned), so a crate that overtakes another moves left. Opening or closing the planned area moves only the planned lanes |
| A new item | Its lane | Origin | The lane fades in (`glide`). At the same time, its crate drops 24 px into its row on the ease-in-out curve |
| An item ships | Its crate, its lane, the Ship belt, the Shipped count | Origin, feedback | The crate wraps (`snap`) and goes down its vertical lane to the hazard seam (`flow`, whatever the distance). When that drop ends (`SHIP_DROP_MS`), the lane moves left by a short shift and fades on the exit curve (65 % of the entry), and the lanes to its right start to close the gap (`glide`). At the same time, existing Ship belt crates shift right one slot (`glide`), the new sealed crate enters Slot 0 from the left intake edge (`glide`) with its purple check seal popping (`pop`), and the Shipped count pops (`useCountPop`). An item that ships from the queue has no lane and skips the lane exit. With reduce motion, the lane has no wrap, translate or fade: it is removed at once, and the belt crate lands at its slot |
| An item finishes Plan | Its lane | Origin | The lane fades on the exit curve and moves to the planned toggle at once (collapsed area), or glides to its slot in the area (open area). With reduce motion, it changes place at once |
| A robot steps on | The robot, the crate's chips | Origin | The robot fades in and drops 16 px onto the crate in 250 ms, ease out (`useRiderMotion`). Then the crate's chips (`+N`, `×N`, the hourglass) scale in from 0, from 250 ms to 600 ms after the arrival. This motion plays only for a robot that is new on that crate (`arrivals`). It never plays on the first render |
| A robot works, waits or asks | The robot's drawing, eyes, lamp and ring | State | The loop of its state (10.3, Robot states). A running robot bobs up and down by 4 % of its height, one cycle per 1.1 s (`BOB_MS`). An idle robot blinks once per 4 s (`BLINK_MS`). An asking robot pulses its lamp once per 1.2 s (`ASK_PULSE_MS`) and turns its dashed ring once per 12 s (`ASK_RING_MS`). A paused robot has no loop. Each lane has its own phase from the issue number, and each booth robot from its agent id (`bobPhase`), so the robots do not move in step. Only the drawing moves, not the press target |
| Press a crate, a robot or a control | It | Feedback | The kit's press scale (0.97, `snap`) |
| Reduce motion | All | | Crates, lanes and robots land at once. Robots do not drop and run no loop: no bob, blink, pulse or ring turn (`robotLoops`). Each robot shows the still look of its state. Stamps and chips appear without growing. Fades stay (`reduced`) |

A robot that leaves a crate now stays on it while it fades out on the exit curve (`usePresence` and `useRowMotion`), and is then removed. Nothing leaves on the first render. With reduce motion, only the fade stays. The exits of a shipped lane and of a lane that finished Plan are the exception: they are plain state changes.

Before #1707 removed the replay, the motion was checked again on the shipped tab container (the `agents.html` page of `npm run screenshots -- --views agents`, on fake RPCs), with `motion_check.mjs`, phone (390x844), replay state, Next event, Play and a 3 s real-time film (#917): ✗ 0; ! no press change on Next event (the press scale runs on `Animated`, which the checker does not see) and ! 59 long frames (the headless Chrome of that page runs at about 18 fps). The film shows 8 distinct pictures in 14 frames, so the line moves while Play runs. The first check, on the prototype page (same size, state and actions, a 2.4–3.6 s film), gave the same result. The checker counts CSS and Web Animations only, and react-native-web runs `Animated` on the JS driver, so the motion was judged in the frame-by-frame images: #212 goes down from Implement to Verify with its lit belt, the lanes of #212 and #215 trade places as #212 overtakes, #212 then goes on to Review, and #214's lane fades in when the planner starts on it; an item shipping from the queue only pops the count.

Motion check as one set (#1502, with oil-motion-effect). `npm run screenshots -- --frames agents` recorded the replay at the failed verdict of PR 230, then Next event. Since #1707 it records the Issue history footer as it opens the task brief of issue 219, as numbered frames with `frames.json` (`agents-<size>-NN.png`; `--motion reduce` adds `-reduce`). The line has one theme, so the names have no theme. The `motion_check.mjs` script printed nothing for the page on this machine, so the review is the code and the frames:

- Every `Animated.loop` in `client/` passes `isInteraction: false`. On web, a timing is an interaction by default. A looped timing then holds its `InteractionManager` handle for good, and `runAfterInteractions` never runs, for example the next batch of a `FlatList`. `test/ambient-loops.test.ts` checks each loop call.
- The tread (`Animated.loop`, `AgentsLine.tsx`) is the only ambient loop. The robot's loops (bob #1702, blink, pulse and ring turn #1807) show a state: the agent runs, is idle or asks. A loop stops when the state changes. The Merging spinner shows progress of a merge attempt, not ambience.
- The robot loops run on shared clocks (`useRobotClock` in `client/motion.ts`, `createClockRegistry` in `client/motion-tokens.ts`). Each motion has one `Animated.Value` and one linear loop for all robots on the board. Each robot interpolates the shared value with its phase. Off web the loops use the native driver. A clock is not an interaction (`isInteraction: false`), so on web it does not block `InteractionManager.runAfterInteractions`, for example the next batch of a `FlatList`. The first robot that needs a clock starts it, and the last robot that leaves stops it. While the board is hidden, no clock runs: the web page is hidden (`visibilitychange`), or the app is not active (`AppState`). The clocks start again when the board shows. `client/Robot.tsx` starts no loop of its own.
- Every spring comes from `spring(feel)` or `springTo(…, feel)` with a feel from `motion-tokens.ts`. The timing animations are the tread, the robot clocks, the crate's ride (in the time of a feel), the robot's drop and the chips' scale (#1702).
- With reduce motion the frames show lanes and crates landing at once, with fades only. The screenshot page took reduce motion only from `?motion=reduce`, so `--motion reduce` had no effect on it. The page now also reads the `prefers-reduced-motion` media query. This was a deviation, and it is fixed.
- Open: when a lane leaves and another takes its place, the fading lane head overlaps the new head for about 300 ms (frames 03 and 12). This is the row layout of #1501, a non-goal here.

### 10.8 Decisions (the open questions of #460)

1. **What gets a station, what gets a robot:** the six stations are the item's path (plan, implement, review, verify, approval, merge), and every agent on an item is a robot on its crate. No run role maps to Approval, and Approval leaves no stamp. Setup and the supervisor work for the repository, so their robots stand in the booth. The supervisor never stands on a crate (one per repository, never on an item), and its acts show in the task brief of the item.
2. **Order of the lanes:** needs you first, then the furthest along, then the longest waiting. Splits show as separate lanes, each with its own PRs.
3. **The station words:** the table in 10.4, two or three words each, colored by tone and never by color alone (the words and lamps carry it too).
4. **History on a phone (replaced by #1707):** the replay console is gone. The Issue history footer is at the bottom in thumb reach, and it opens the task brief of one issue (10.5).
5. **The item's life and the hand-offs (the maintainer's review of the second draft):** a lane per item crossing a row per role, so the way down through the roles is on screen, every hand-off leaves a stamp with its PR, and a role that sends the item back draws a loop up the lane. The station plates keep the per-role view the second draft made clear.

### 10.9 Not verified

- Smoothness on a device: the checks above run `Animated` on the JS driver in a headless browser; on iOS and Android the native driver moves the crates. A maintainer does this pass in [#1088](https://github.com/Frees0u1/apm/issues/1088).
- Icons and the sheet frame are the screenshot shims' approximations (section 5 of the design-review spec).

### 10.10 Implementation slices (children of #460, filed once this design is accepted)

1. **History read model (built, #913):** a time-indexed record of the run lifecycle (runs with start and end, bindings, handovers and verdicts per station, which make the stamps, merges, holds, quota waits) from the engine's state directory, its retention, and an RPC that returns the line at t (`LineData` of `client/agents-line.ts`) and the events of a range.
2. **Live line (built, #914):** the Agents tab in the tab bar, `AgentsLine` on the live reads, the robot exit of 10.7. The console's controls were disabled until slice 3. `npm run screenshots -- --views agents` renders the tab container on fake RPCs in the states live, engine, crowded, many, empty, loading, error and stale.
3. **Replay console (built, #915; ranges replaced by #1153):** the range sheet (Last day, Last week, Last month, Task life), the pan gesture, tick merging, and Play, Next event and the speeds over the fetched events, with a frame pace of one read at a time. Removed by #1707 (10.5).
4. **Plates and booth (built, #916):** the 10.4 words from the engine feeds that `engine panel --json` fills (`client/agents-plates.ts`, tested in `test/agents-plates.test.ts`); the booth uses the `ENGINE` words of the Engine panel header. The screenshot states `warnings` and `backoff` show the warning words.
5. **Docs and screenshots (built, #917):** the README lines, the reference pictures and the headless motion check of the real tab. The motion pass on a device is not part of this slice (see 10.9).
6. **Merge progress, rework, and shipment (issue #1316):** the line records a dated merge attempt per PR and head (`merge.start` to `merge.failed`, `merge.unknown`, `merge.done`, or `merged`), one `rework` event per accepted merge-related `sync-main` hand-back, and one `shipItems` entry per confirmed PR merge at GitHub's merge time. A close adds no shipment. The crate carries its active attempt in `merge`. The task brief shows the attempt and the hand-back.

### 10.11 Task brief (issue #1133)

The task brief is one sheet that shows the whole life of one item. A press on a row in Agents › Lite (the Runs panel) opens it. The sheet replaces the old run sheet. The oil-ui direction has six lines:

1. **North star.** The brief reads as one vertical timeline. The maintainer sees what each agent did, in order, in one look.
2. **Lane.** Each role has one mark. The mark uses the provider color for that role and the role icon. These are the same badges as the robots on the Agents tab (2.6).
3. **Node.** Each entry has its time in the report zone on the left, on one line. The layout is the same single column on a phone. The title is in words, for example `Implementer opened PR 1816`, `Reviewer: 1 finding` or `Verifier passed PR 1816`. A status that the sheet does not know shows the role and the status. A run that fixes something says what it fixes (`Implementer fixed the conflict`, `… the refused merge`, `… the review findings`, `… the verify fail`). A fix run that has no status and has not ended reads `is fixing …`. A fix run that asks you or failed says that and not what it fixes. A reviewer or verifier run that read an older head shows `Older head <sha>` in its detail line. Its accessible label says it read an older head and gives the commit. Every node has a badge with an icon, and no row shows an empty circle. An engine row (a hand-over, a merge step, a rework entry) has the engine badge: a cog in the neutral engine color (`FACTORY.steel`). Its title gives the reason (`PR 241 conflicts with the default branch: sent back ×2`). A merged PR has the merge purple (`FACTORY.merge`). An approval has a check, and a rejection has a cross. Each GitHub review gives one approval row. The engine can write a second approval event for the same PR and review id after a head sync. The fold drops that repeat and keeps its time as the end of the maintainer wait. An event with no review id is never dropped. The title of an approval row names who decided: `You approved PR 9` for the signed-in maintainer, `<login> approved PR 9` for another login, and `Supervisor approved PR 9` for the supervisor. A rejection reads `rejected` in the same way. The actor of the event decides before the login, because the supervisor can use the maintainer's login. The row of another login shows the GitHub avatar of that login (20 px, round) in place of the badge disc. If the image does not load, the badge disc shows. An approval with no login reads `Someone approved PR 9`. A person, the supervisor, a hold, a close and a skipped review each have their own icon in a gray from the event-badge table in `client/task-brief.ts` (`#6E6E6E` to `#888888`). A run row has the badge of its role icon in the provider color. An event of an unknown kind has an info icon.
4. **Fail and loop.** A failed verdict or a review with findings shows a red cross. A hand-back to implement shows a round header (`Round 2`).
5. **Wait.** A wait is a dashed segment on one short line. It is never a node. A slot wait comes before the run it delayed: `Waited 31m for an implementer slot: #1678, #1697, #1730 +3`. It names the first three busy items and then `+N`. The accessible label lists all of them. A gap of 5 minutes or more that no wait explains shows `Waited 18m`. A gap that a maintainer wait covers shows no second segment. A maintainer wait reads `Waited for your approval · 1h` or `Waited for your answer · 34m`. A permission wait reads `Permission · 22m · you allowed once`. A person who answered as the maintainer reads `you`. Any other login shows as itself. The full command is only in the accessible label. A quota wait reads `Quota · 30m · claude`.
6. **Focus.** The run that the maintainer pressed has a ring and a bold title. Only that run has actions (Retry, Hand off, Open conversation, Cancel).

States: loading shows a skeleton. A read error shows an inline error. `truncated` shows "Earlier history is cut off". An empty history shows "No history yet". A run with no issue (setup) has no item. For that run the sheet shows the events of the single run. A recorded zero-reviewer plan adds one entry: `Review skipped` with the plan's full reason. It adds no run time.

The headline of the selected run has two lines. Line 1 gives who and when: `Started by you · 12m ago`. Line 2 is muted meta: run id, provider, model and attempt (`run 3983cb65 · claude · opus · attempt 2`). The run id comes first, so a long line cuts the attempt and not the id. When the run has no start time, line 1 has no time. Each line is one line long, so the headline never wraps to more than two lines on a phone. It uses no monospace font. The run id stays selectable.

A run that waits for quota shows one line: `Waiting for <pool> quota · resets <time>`. The reset part is left out when the time is unknown. The Hand off buttons follow this line.

A queued implementer turn whose pinned provider cannot take work (out of quota, paused, or dropped from the active profile) shows its wait reason and **Hand off** buttons in the task brief even when no run row exists or the selected run has ended, as long as no active or suspended implementer run owns the issue. Quota waits show the reset time in the report zone. Paused targets are labeled `(paused)`. Selecting a target calls `apm.work.handoff` to move only that issue, disables buttons while busy, and closes the sheet on completion or refresh when the turn has already started. Existing `quota-handoff` decision card timing and suspended-run **Hand off** controls stay unchanged.

Cancel asks once. The first press shows **Yes, cancel** and a quiet **Keep**. **Yes, cancel** cancels the run and archives its agent. **Keep** goes back to **Cancel run** and does not close the sheet.

A payload from an older engine has none of the fold fields (`slotWait`, `cause`, `stale`, `actor`, `reason`, `count`). The sheet draws it with the words and icons above, and without the rows that need those fields.

The screenshot harness draws the sheet on a light or a dark host theme (`?theme=light|dark`). Its brief has the shape of issue 1805. Reference screenshots: [wide](design/brief-wide.png) and [phone](design/brief-phone.png).

### 10.12 Activity projection (issue #1167)

PR #1178 built the linear fold (a). Section 10.12.2 specifies a single writer for the projection (b). Issue #1272 built the writer.

Issue #1273 built the line readers. The line readers use `activitySource` through `readOnlyState`. If the projection is unavailable or invalid, they read the source files. `test/workflow-engine-line-projection.test.mjs` compares both paths.

Issue #1274 built the read-only delivery source for `apm-flow stats`.

Issue #1169 built the board side of the contract in 10.12.2. The fold moved from `workflow/lib/engine/history.mjs` to `shared/line-history.mjs`, and `history.mjs` re-exports it. The board server (`server/line.ts`) reads `line/activity.json` in its own process. It checks the format version and the checksum. It parses the file once for each file identity (inode, size, modification time) and folds it with the same fold as the CLI. It starts no CLI process for a refresh. It builds the unfiltered events and runs once for each file identity. It also builds the fold once for each file identity: the run facts, the issue of each PR, the line events in time order and the indexes of `lineAt`. The projection source declares `immutable`, and the fold is kept on that source until the next tick writes a new file. `lineAt`, `lineEvents` and `lineBrief` share the kept fold. A reader never changes the kept fold. `lineAt` reads each crate from indexes (events by kind and PR, run facts by issue, a binary search for the state of a run at a time), so it makes no pass over all events for each crate and its cost is linear in events plus runs. The CLI and other sources do not declare `immutable`, and they fold again at each read. If the file is missing, invalid or newer, if `state.json` is of a newer version, or if the fold throws on the file, the server makes one `apm-flow engine line` call for each read. The server serves the projection as of the last tick. It does not compare the source files, because that comparison folds the whole source on the event loop of the plugin. When a tick ends, and every `PUSH_MS`, the server compares the identity of the file. If the identity changed, it sends `apm.line.changed { repo, at }`. The Agents tab reads on that event, not on each `apm.engine.status`. `apm.stats` keeps the CLI, which reads the projection since #1289.

Issue #1706 added the hot projection, `line/hot.json`. The same writer makes it from the body of `line/activity.json`, in the same tick step and under the same lock. It has the same format and keeps only the rows that the live line reads: the events of the last day, the runs that were active in the last day or are not final, the runs and events of each issue that the snapshot lists as open or that had work in the last day, and the newest supervisor start or stop and mode (workflow/spec/engine.md, Line history). The writer replaces the file only when its text changes, also on a tick that leaves `line/activity.json` unchanged. Issue #2025 made the writer read less: it takes the hot body from the shard index in the manifest and reads only the shards of the last day, the shards with a run that is not final, the shards of the newest supervisor rows, and the shards that name a hot run, issue or PR. An open issue with work in every day makes the writer read all shards. The writer checks the text of each shard against its manifest checksum at the first tick of the process and then once a day, and it rebuilds all shards when a shard is missing or damaged. Issue #2451 runs unchanged-path directory syncs once per manifest identity and skips `line/hot.json` rebuilds until the manifest, open issues, `line/hot.json`, or expiry changes. The board server folds the hot file for `apm.line.at`, and `apm.line.changed` follows the identity of the hot file. Since #1707 the board has no replay: `apm.line.at` takes only the repository and folds at the server's clock, and `apm.line.events` is gone. `apm.line.brief` folds `line/activity.json`, which the server parses only when a brief is read. The live line therefore shows the crates of the open issues and of the issues with work in the last day. The Shipped belt and the Shipped count cover the merges of the last day, plus the older merges of those issues. Issue history, Stats and the CLI still read the full projection.

**Problem.** Each read of the line folds all of `runs/` and `events/` again. The engine writes more of both every day, so each read gets slower. On 2026-12-19 after 02:30Z, `apm.line.*` took 10 to 30 s and often timed out.

#### 10.12.1 Baseline (measured)

A copy of the state directory at 2026-12-19 06:30Z, read with `XDG_STATE_HOME=<copy> apm-flow engine line` on the engine host:

| Source | Size |
| --- | --- |
| `events/` | 14 day files, 77,213 lines, 15.4 MB. 22,310 lines are `run` transitions. The other kinds that the line reads are about 1 % of the lines. |
| `runs/` | 3,104 run records, 26 MB |

| Read | Wall time | CPU (user) |
| --- | --- | --- |
| `engine line --at 2026-12-19T06:00:00Z`, first run (cold file cache) | 28.0 s | 8.5 s |
| the same, again (warm cache) | 3.9 s | 3.7 s |
| `engine line --events --since 2026-12-18T16:00:00Z` (warm) | 5.3 s | 5.1 s |

A CPU profile of the warm `--at` read (`node --cpu-prof`) gives the cost:

| Part | Self time |
| --- | --- |
| `timelineOf` in `history.mjs` (the filter over the whole event log, once for each run) | 3.2 s of 3.7 s |
| reading and parsing the files (`readFileUtf8`, `readEvents`, `readJson`) | 0.3 s |
| the rest (module load, `spawnSync`, the other folds) | 0.2 s |

The `--events` profile has the same shape (2.9 s of 3.3 s in `timelineOf`). So most of today's cost is a fold that is quadratic (runs × events), not the storage. The cold run also shows that reading 41 MB from disk on a busy host can cost many seconds.

Two costs must go:

1. **The quadratic fold (built, slice (a)).** `foldRuns` groups the `run` events by run in one pass (a `Map`), and `lineEvents` finds the run before each run of an issue in one sorted pass. On the same copy, the output of `--at`, `--events --since` and `--events` is byte for byte the same as before, and the CPU time fell:

   | Read | CPU (user) before | CPU (user) after |
   | --- | --- | --- |
   | `engine line --at 2026-12-19T06:00:00Z` | 8.0 s | 0.9 s |
   | `engine line --events --since 2026-12-18T16:00:00Z` | 8.2 s | 0.9 s |

   These runs were on a host under heavy load, so the wall times (5 to 38 s) say more about the host than about the code. CPU time does not depend on the load. The fold does not stop the growth: the read stays linear in all of `runs/` and `events/`, which grow with throughput up to `state.keepDays`.
2. **The source read (slice (b), #1206).** The line reads a small projection that holds only what the line needs (about 1 % of the event lines and a few fields of each run record), not the 41 MB source.

#### 10.12.2 The projection (slice (b), #1206)

**One writer at a time.** At the end of a tick under `engine.lease`, the engine updates the projection from the files that exist. It checks run records independently of events. A process can stop between the record and the event, and some patches produce no event. Source writers need no projection hooks. The cache can lag until the next successful tick, indefinitely if ticks stop. During that interval a mismatch sends the reader to the source.

**Contracts**

- **Stats.** A projection holds run facts, not totals for each day, because a PR's delivery numbers need all of its runs, which can span days.
- **Reads stay read-only.** A reader never writes. Without a valid projection it folds the source with the linear fold above.
- **The board (contract for #1169).** `apm.line.at` keeps its output schema (`shared/agents-line.ts`). Since #1707 it takes only the repository, and `apm.line.events` is gone. The board server folds the projection in its own process, and after each tick that changed it, it sends `apm.line.changed { repo, at }`. The Agents tab reads on that push and does not poll.

##### Files and update

Use a small v4 manifest file, `line/activity.json`, and immutable content-addressed shard files under `line/shards/`. The manifest holds `{meta: {v: 4, shards: [{key, files, name, checksum, index}]}, checksum}`. The manifest checksum is the SHA-256 hex of the UTF-8 JSON of `{meta}`.

The optional `index` of an entry (issue #2025) tells the writer which shards can hold a hot row, so a tick does not parse the full history. The writer computes it when it builds the shard, and the manifest checksum covers it. It holds the issues, PRs and run ids that the rows of the shard name, the run ids that are not final, the newest event or run time, the PR to issue links in fold order and the newest supervisor rows. The format stays at version 4. `checkManifest` checks the index when it is present. A reader that does not use it ignores it. An entry without an index reads as not indexed.

Each shard file lives at `line/shards/<key>.<sha>.json`, where `<sha>` is the SHA-256 hex of the shard file's UTF-8 text. Each shard holds a self-contained body `{meta: {v: 4, files}, runs, events, checksum}`. The shard checksum is the SHA-256 hex of the UTF-8 JSON of `{meta, runs, events}`. Each manifest entry stores `name: "<key>.<sha>.json"` and `checksum: <sha>`.

Shard keys group source files by UTC day:
- `<YYYY-MM-DD>` holds `events/<day>.jsonl`, `runs/<day>/*.json` and `runs/archive/<day>.json`.
- `current` holds flat `runs/*.json` (not `runs/active.json`), `runs/_migrating/*.json`, `events.1.jsonl` and `events.jsonl`.

Each reader validates the manifest (`checkManifest`) and each referenced shard (`checkShard` and the text SHA-256), then assembles `{meta: {v: 4, files}, runs, events}` with `groupOrder`. `groupOrder` restores the inventory order: dated run folders newest day first, run archives newest day first, flat legacy runs, `_migrating` runs, event day files oldest day first, `events.1.jsonl`, then `events.jsonl`. A stable sort keeps the file order inside each shard. `line/hot.json` keeps a self-contained v4 body `{meta: {v: 4, files}, runs, events, checksum}` with no shards.

A v2 or v3 `line/activity.json` reads as `old`. Readers fall back to the source or CLI, and the next writer rebuilds it once into v4. A manifest with `meta.v > 4` reads as `newer` and stays unchanged.

- `files` is the ordered source inventory. Each entry holds a relative path and decimal strings for device, inode, size in bytes, mtime and ctime in nanoseconds. Include every event day, even an empty one, and every record path in `runsStore.peek` order. Include the two legacy event paths when present, and top-level and claimed legacy run files. Exclude the active index. Use this check on local filesystems with reliable file identities, atomic record replacement and append-only event files. If identity or change detection is unreliable, use the source.
- `runs` holds one compact row per record path before deduplication. Keep the version, run ID, role, phase, profile, ref, provider, model, attempt, state, times, note, backend agent ID, provider session key (`providerSessionKey`), working folder (`cwd`), result status, head, finding count, the verifier `blocking` count and the outcome counts (`outcomes`: `fixed`, `rejected` and `open`, only for a record that has `findingOutcomes`). `apm-flow stats` reads the last two to match local transcripts to engine runs. Preserve missing values. Apply the same duplicate rule as `state/files.mjs:90–102` before filtering for version 2. Keep source order for history and use `byAdmitted` for stats (`state/common.mjs:168`).
- `events` groups rows by source path in file order. Keep the fields used by all three history functions, including move notes, quota reconciliation, permissions, holds, supervisor actions, merge steps and issue closure or cleanup. Keep a digest of each original line before field selection. As in `store.mjs:292–321`, skip invalid lines, remove exact duplicates across the ordered input and sort stably by parsed time. Do this at read time so removal of one file can expose a duplicate in another. Keep distinct lines with identical projected fields.

Compare the entire inventory on each tick and group it by shard key. Keep the manifest entry of each shard whose `files` identities did not change, without rewriting that shard file. For each changed shard, reuse rows for unchanged files and replace all rows of each new or changed file, even for yesterday or an incomplete last line. Drop absent paths. Repeat the inventory after reading and before manifest publication. Discard the candidate on a race or I/O error and retry on the next tick. Never treat a failed listing as an empty directory.

##### Rebuild, prune and recovery

The proposed `apm-flow engine rebuild-line` command ignores the cache and reads all sources. The tick does the same for a missing file, invalid structure, checksum error, unsupported older version or unusable watermark. Leave a newer version intact for its writer. A normal inventory difference needs only the replacements above.

Serialize CLI rebuild, tick update and daily prune with an exclusive OS advisory lock on the permanent file `line/writer.lock`. Hold it from before source enumeration or source prune through publication. Acquire it before any source lock and release source locks before the projection scan. A busy writer defers the operation or returns BUSY to the CLI. Use a process-owned lock that the OS releases on exit. The 30-second takeover in `workflow/lib/mutex.mjs:7–12` could admit a second writer during a slow rebuild. Ordinary source writes can continue throughout.

Daily prune first runs the source rules in `state/common.mjs:252–281` and `state/files.mjs:359–368`. The first kept UTC day is today minus (`state.keepDays` − 1) days. Keep older indexed runs and both binding references (`agent.run` and `turn.run`). Other dated records expire by admission day. Event files expire by file day. Reconcile against what actually survives, including a late append that recreates a source day. Never restore a day from cached data alone.

**Crash tests for #1272 and #2024.** Stop the writer at each step. Compare the recovered update with a clean rebuild on the same sources. In every step a reader uses the published projection only if the manifest and every referenced shard pass the checks below.

1. Create `line/`, open the lock file and acquire the lock. A crash leaves the old projection or none. The next writer acquires the lock and removes abandoned temporary files in `line/` and `line/shards/`.
2. During prune, stop after each source deletion. A missing record or event file invalidates the old inventory. Readers fold the remaining source. The next writer reconciles what remains. The next scheduled prune completes any outstanding deletions.
3. For each changed shard, create a unique `line/shards/<key>.<nonce>.tmp` exclusively. Write the shard body, fsync it, close it and rename it to `line/shards/<key>.<sha>.json`. Then sync `line/shards/`. Readers ignore unreferenced shards and temporary files.
4. Create a unique `line/activity.<nonce>.tmp` exclusively. Write the manifest, fsync it and close it. Repeat the source inventory check while holding the writer lock. Rename the temporary file over `line/activity.json` atomically. Readers see the old or new manifest as a unit.
5. Sync `line/`, then sync its parent state directory to persist the entry for `line/`.
6. Remove shard files in `line/shards/` that the manifest does not reference, and remove stale shard temporary files. Release the lock. Test power loss before and after each fsync, rename, directory sync and removal step, including first publication and replacement. On an unchanged inventory, the next writer still syncs the directories and removes any unreferenced shards left by an earlier crash.

##### Readers and retention tests

Keep the state version guard in `readOnlyState` (`state/files.mjs:260–271`). For one request, read the manifest and its referenced shards through `loadProjection` between two source inventories. Require version 4, valid manifest and shard schemas, checksums, matching row groups and the same ordered watermark in both inventories. On any failure (including a missing shard or an older v2 file), discard the entire projection. Use the linear source fold for history and the sorted version 2 records from `peek` for delivery. Readers create no files, take no locks and perform no repairs or migrations.

**Delivery merges (#1274).** `deliveryFrom` reads merge events from the source files even when the projection supplies run facts. The read-only query preserves repeated events and leaves the source files in place.

1. Reproduce the input to `readEvents` after successful migration in memory. When `hasLegacy` applies, group archives and legacy lines as in `foldLegacy` (`store.mjs:159–222`). For each day, consume one matching legacy occurrence per identical raw line already present there. Keep the remaining lines in source order as `add`. Retry if the input inventory changes, including archive changes. Never acquire `events.lock` or modify a file.
2. If `add` is empty, keep the day bytes unchanged. Otherwise append the UTF-8 bytes of `add.join("\n") + "\n"` directly to the day bytes in memory. Insert no leading newline, even after a torn final line (`store.mjs:217–220`). Decode the combined bytes as UTF-8. Split on `\n` and skip lines that fail JSON parsing, as in `readEvents` (`store.mjs:302–314`).
3. Use the lower bound that `deliveryFrom` supplies. Read virtual days from that UTC day onward. Keep each valid `merged` occurrence at or after the bound in stable time order. Keep the previous window `[since − (until − since), since)` and current window `[since, until)` (`workflow/lib/delivery-stats.mjs:57–68,130–131`).
4. Compare delivery results with the original query on a separate migrated copy. Include a legacy-only merge and two identical legacy lines with one copy already in the day file. Expect two occurrences of that repeated line. Test repeated day-only lines and all three window boundaries. Check that the reader leaves the original tree unchanged.
5. Repeat the comparison with a day file that ends in `{"at":` without a newline. Supply two distinct legacy merges for that day inside the window. The torn fragment and first merge form one invalid line. Only the second merge counts. With a newline after the fragment, both merges count.

Read snapshot titles and open issues directly as before. Adapt the stored finding count for callers that read `result.findings.length`. For example, expose a sparse array of that length so the array checks in `history.mjs:47,278` still work.

Use the earliest valid event filename day or deduplicated record day from `peek` before the version filter for `range.from`. Return null if neither exists. Compute `to` from the current UTC date on each read. The general state range at `state/common.mjs:285` also counts decisions, which the line excludes. Keep the existing comparisons for `truncated` in `history.mjs:184,349,467`, including the brief's missing moves and partial history tests.

For #1273 compare all three results against the source before and after prune, then after rebuild. Check equal timestamps, bind and handover order, range and truncation on both sides of the cutoff. Use the same runs for delivery comparisons in #1274.

- Keep an older bound implementer and an older indexed run after their move files expire. Check the timeline from record times. Remove the binding and index eligibility and prune again.
- Admit a run just before the first kept day. Give it a terminal state, a truthy `routed` value and no binding. After prune, assert that the record is absent but its in-window move and quota event remain. The move cannot create a run. Check the quota event against the source output for a missing run.
- Keep a record exactly on the boundary and an empty event day. Include an older decision. Also test an empty history.

##### Answers to the [14 findings on #1206](https://github.com/Frees0u1/apm/issues/1206#issuecomment-7868579652)

Paths below start at `workflow/lib/engine/` unless specified.

1. **Record before event.** A crash in `runs.mjs:115–132` changes the record watermark independently. Read that record and only the moves that exist. Preserve `timelineOf` precedence even if the last move differs from the record.
2. **Stale header.** There is no header. A concurrent replacement invalidates the inventory at step 4 or on read.
3. **Partial header.** Step 3 hides incomplete output. A file must pass checksum and inventory checks before use.
4. **Late append.** Step 4 and reader validation check every day's size. Reparse the changed day even when the tick captured time before midnight (`tick.mjs:248`).
5. **Mixed versions.** Rebuild all groups together at step 4. Never append to an older format.
6. **Concurrent rebuild.** Step 1 excludes both other writers through step 5, including the source deletions at step 2.
7. **Different prune keys.** Step 2 follows surviving record paths, including both binding references outside the active index.
8. **Failed writes.** Only persisted events supply quota and hold history. The config store sends `runtime.add` and `runtime.remove` through `appendEventLine` (`workflow/lib/config/store.mjs:124–131,320–335`). An ignored append error adds nothing. A failed index update leaves only the facts actually present.
9. **Orphan moves.** Drive `foldRuns` from retained records (`history.mjs:64–78`). The first two retention cases cover both directions of the mismatch.
10. **Old writers.** Inventory legacy files in place. Migration changes paths or day sizes (`store.mjs:145–159`). Reconcile both sides and repeat duplicate removal.
11. **Range.** Use the complete day inventory and record days above, even when a day contributes no visible event.
12. **Failed create.** No record path means no run row. A successful record write alone counts exactly as in `createRun` (`runs.mjs:103–110`) interrupted before append.
13. **Continuation.** Replace all times from the changed record, including `started` (`recovery.mjs:406–412`), even for a same-state patch without a move. Test cycle time, median and first profile against `workflow/lib/delivery-stats.mjs:19–29`.
14. **Ordering.** Step 4 replaces rows by source identity. Only the source duplicate rule compares record update times. Stable event order resolves ties without choosing a record by event time.

#### 10.12.3 Decisions on PR #1178

1. **Split.** The work is split. (a) The linear fold of 10.12.1 (Size S) is built in PR #1178 and adds no file to the state directory. (b) The projection is [#1206](https://github.com/Frees0u1/apm/issues/1206).
2. **Stats.** A projection holds run facts, not totals for each day (10.12.2). This departs from the issue's words "summaries for each day".
3. **The write model.** Decision C deferred the choice to #1206. Section 10.12.2 now specifies one writer that reconciles the projection with source files at the end of each tick.

## 11. Docs view (issue #1185)

Status: **implemented**.

The maintainer wants to read the repository's Markdown (`README.md`, `docs/`, `workflow/spec/`) without leaving the board.

### 11.1 Where it lives

A sixth tab, **Docs**, in the tab bar: `For you | Agents | Tasks | Stats | Docs | APM`. It shows the repository chosen in the title. Refresh in the toolbar reads the file list and the open file again. On a phone, a pull on the file list or on the open file does the same (it invalidates `['apm','docs']`). The wide panes have no pull.

### 11.2 Layout

- **Wide:** a 280 px list on the left, the file on the right in a column at most 760 px wide (`contentWidth.reader`). The first file opens at once.
- **Compact:** the list fills the screen. A file replaces it. A bar above the file holds the **Files** button, which returns to the list. The bar does not scroll, so **Files** stays in reach at every scroll position.
- **List:** files grouped by folder in this order: the repository root, `docs/`, `workflow/spec/`, then all other folders by name. The group title is the folder (`Repository root` for the root). Each row shows the file name, and the open file is highlighted. A row is 32 px high with a pointer and 44 px high on touch.
- **File:** the path in monospace, then the text rendered by `Markdown` from `@getpaseo/plugin/client/ui`. Relative links and images stay inert.
- **Kept place:** each file opens at its top, also when the text comes from the cache. On a phone, the list and the file use separate scroll views. **Files** returns to the list at the scroll position it had when the file opened. `Screen` keeps the open file with its repository, so a switch to another tab and back shows the same file. A repository switch clears it. A file that Git no longer tracks does not open again. The list position does not survive a tab switch.

### 11.3 States

- Loading: skeleton rows for the list, two skeleton blocks for a file.
- No checkout on this host: the same empty state as Stats, without the path field.
- No tracked Markdown file: an empty state.
- A failed read of the list or of a file: a banner with **Retry**. The banner for a file does not repeat the path. The path shows on the line above it. The banner gives the reason only (`Couldn't read this file: <reason>`).

### 11.4 Data and trust boundary

Two read-only RPCs: `apm.docs.list` returns `{ status: "ok", files }` or `{ status: "no-checkout" }`. `apm.docs.read` returns `{ path, text }`. Both take a repository that is in the settings. The saved path must still be the top directory of a work tree whose `origin` is that repository. When the path was deleted, is a subdirectory, or its `origin` names another repository, the view shows **No checkout**. The server (`server/docs.ts`) lists with `git ls-files -z -- '*.md'`. It reads the output as bytes and decodes each name exactly (a leading U+FEFF stays in the name). It leaves out a name that is not valid UTF-8. Every call after the checkout check uses the real path of the checkout. The list and the read use one name test. A read is refused unless all of these are true:

1. The path ends in `.md`, is relative, has no NUL, no drive prefix and no `..` segment.
2. The path is in the `ls-files` list.
3. The server opens the file without blocking, and the open file is a regular file.
4. The real path of the file is the tracked name inside the real path of the checkout. A link is refused, also one that stays inside the checkout, because it could name an untracked or ignored file. The open file must be the file at that real path (same device and inode, compared as 64-bit numbers), so a link that is swapped in during the request is refused.
5. The file is not larger than 1 MB. The limit holds while reading, so a file that grows is cut off.

A file system error never reaches the view with a host path: the error names only the path in the repository.

The dependencies of `server/docs.ts` (`git`, `realpath`, open, file identity) are injected, so `test/docs.test.ts` runs with no disk, port or network.

### 11.5 Not in this design

Relative links between docs, relative images, editing, a `.md` panel in the file tree of Paseo and any new dependency.

## 12. Follow-up design (#2059)

The maintainer accepted this design on 2026-12-26 in PR #2069. Issue #2063 implements it on the board. All follow-up views and controls are live in [board-feature-map.md](board-feature-map.md#follow-up).

Open the [prototype](design/follow-ups.html) at 1280 × 800 or 390 × 844. Append `?view=inbox` for **For you**. Other views are `list` (default), `empty`, `add`, `report`, `history`, `running`, `queued`, `skip`, `done`, `edit`, `paused`, `resumed` and `confirm`. Add `&lang=zh` for 简体中文 and `&theme=dark` for dark mode. The prototype uses sample data and the screenshot palette. Changes last until reload. **Report now** stops at the running or queued state.

### 12.1 Entry and reports

**For you › Follow-up** (长期追踪) opens the list for the selected repository. It is the first section of **For you**, above **Needs you**. It uses the section title style and the shared count. It is one button, full width, at least 44 px high. A chevron is centered in its rightmost 44 px. Its label starts at the left edge of the **Needs you** heading. `npm run screenshots -- --views reviews --scenarios follow-ups --check-layout reviews` checks this layout. **Add** asks for a title, an optional issue or PR number, a question and a schedule. Enter a closed issue by number. This keeps the action available when the issue leaves Tasks. **Recently merged row › Follow-up** fills the PR number and title. The separate title link still opens GitHub.

Each new report replaces the latest result in its row. **Needs attention** and **Done** also appear in **Needs you** with the action and a **Report** button. A card leaves **Needs you** when the maintainer opens its report, from the card or from the list. A later **Needs attention** or **Done** report shows the card again. #2063 stores the time of the last opened report for each item. **On track** and **Unknown** appear in the list. Select the title to read the summary, changes and action. Select a date in **History** for an earlier report. Keep up to 20 reports per item. The compact For you feed carries only the latest report of each item, so its first event stays small. The report view loads the history with `apm.follow-up.reports` when it opens. Show the report beside the list on wide screens and in a sheet on phones. The wide report shows the title as its heading. The phone sheet shows the title one time, in the sheet header, and the report inside it has no second title. Each time in the list and the report (last, next, skip line, **History**, earlier-report heading) uses the board language for month names and digits, and the report zone for the clock.

A report of format v4 has a long `details` part in Markdown. The report shows it in a **Details** group below **Action**. The group is closed by default. The compact feed carries no `details` text. It carries `hasDetails: true`, and the history read brings the text. Each `#<n>` outside code becomes a link to the issue in the selected repository. A wide table scrolls in its own box, so the page never scrolls sideways on a phone. A report of format v3 uses the same layout as v2.

### 12.2 Schedule and removal

Use days and time in the report zone (`report.timeZone`). **Days** has one toggle for each day, with **Daily** and **Weekdays** as shortcuts. The toggles show any set that the engine stores, for example `mon,thu`. A save keeps that set. A new item without a schedule is **Manual**. **Edit schedule** sets the days and a time. The switch keeps the schedule when it is off. The list and the report use the same words: **Manual** when there is no schedule, **On** or **Off** when there is one.

**Report now** stays available during a schedule pause and when the schedule is off. One report runs at a time. While a report runs, **Report now** on a different item queues its report and shows **Queued**. On the item that runs or waits, the button shows **Running…** or **Queued** and is disabled. The engine refuses a second job for the same item.

**Pause all** sets `followUps.schedule: false`, and each active next time shows **Paused**. The engine keeps each stored next time during the pause. After **Resume all**, an enabled item whose next time passed during the pause shows **Due now**. At the next tick, it gets one catch-up report and then moves to its next time. The catch-up reports run one at a time. An edit or a change of the switch clears the stored time, so the item waits for its next time.

Keep the last report and its time during a run or a skip. Show the skip time, the skip label and the next due time separately. The label comes from the category of `lastSkip.reason`. When the reason joins several targets with `; `, use its first part.

| `lastSkip.reason` | Label | 中文 |
|---|---|---|
| `no quota: …` | No quota | 配额不足 |
| `paused: …` or `<target> paused: …` | Paused | 已暂停 |
| `a job for <id> is already queued` or `a run for <id> is already live …` | Already queued | 已在队列中 |
| `no provider` | No provider | 无可用模型 |

**Done** suggests removal. A **Done** report does not change the schedule. Only **Remove** followed by **Yes, remove** stops reports. **Keep** cancels removal. The event log keeps the history. Reports stay local.

| Trigger | Feedback | Reduced motion |
|---|---|---|
| Press a button | Scale to 0.97 | No scale |
| Open a form or report sheet | Rise 12 px and fade in | Fade only |
| Select Remove | Show confirmation in place | Fade only |

## 13. Stats tab with hero numbers (issue #2600)

Status: **accepted** (revision 3, PR #2621), part of epic #2598. Issue #2601 builds the design. This section uses the inventory of [stats-data-inventory.md](reports/stats-data-inventory.md) (#2599). Where it differs from section 8, this section is the reference for #2601.

The design has one read path for Eva figures with a privacy pass (13.4), five Eva sections (13.5), one window rule for each figure (13.6), and one definition for each hero tile and section behind an info tip (13.8). Every day boundary uses `report.timeZone` (13.6). Every issue number shows its title and opens the issue on GitHub (13.8).

Open the [prototype](design/stats.html) at 1280 × 800 or 390 × 844. The query selects the frame:

- `window`: `yesterday` (Last day), `7d` (default) or `30d`.
- `state`: `ready` (default), `loading`, `stale`, `failed`, `failed-first`, `empty`, `none` or `older`. It sets the state of the `apm.stats` read.
- `eva`: `ready` (default), `loading`, `stale`, `failed`, `partial`, `empty`, `sections` (individual empty panels), `recovery` (one episode only) or `older`. It sets the state of the `apm.eva` read only.
- `tip`: the id of one open info tip, for example `merged` or `quality` (13.8).
- `cost=0` hides **Where the cost went** (decision 1, option B). `supervisor=1` shows **Supervisor today** (decision 3, option A).
- `theme=dark` and `lang=zh` (简体中文).
- `frame=<size>-<en|zh>-<name>` sets one whole frame of the screenshot set (`FRAMES` in the prototype). The size part names the file only.

All figures and issue titles in the prototype are fixture data. The prototype draws a stand-in bar for the permission flow. The board keeps the Sankey chart of 8.2 item 3a.

### 13.1 Direction

- **Reader and task.** The maintainer opens Stats on the wide board (1280 wide, the main viewport) or on a phone. The questions are: what did the agents deliver in this window, how fast, how clean, how much work it needed from a person, what failed most, and at what cost?
- **Lead and action.** The hero row is the lead. The only main action is the window choice (`Last day | 7 days | 30 days`). The figures are read-only. The other controls are small: an info tip at each hero label and section heading, an issue link on each issue number, **Show more** in By issue and **Retry** in a failed section.
- **Labels on the page, definitions in the tip.** The page shows labels, values and one short denominator line. What a figure counts, its source, its window and its denominator are in the info tip and in the accessible label of the figure (13.8). The page has no explanatory sentence.
- **Baseline.** A dashboard puts a row of headline numbers first and the detail below. The view keeps that order. One change: the cost moves from the separate totals strip into the hero row. The inventory names cost as a hero candidate, and the strip was a second row of headline numbers with less weight.
- **Repository data.** Under the delivery figures, the **Eva group** shows the quality and recovery figures that Eva collects from the engine records (13.5). These are the repository data of epic #2598. They follow the selected window like the other figures.
- **Order of the sections.** Each section answers the next question that a hero number raises, in the order the maintainer asks it (13.3).
- **Look.** The view uses the existing tokens and kit parts of section 1 and section 8: `surface1` panels, the `display` role for hero values, `statusSuccess` for an improvement, `statusWarning` and `statusDanger` for outcomes that need work. It adds no colour. Day bars and neutral outcome bars use the muted foreground. A colour never carries a meaning alone: each bar segment and each mark has a word or a count next to it.
- **Motion.** No new motion. Hero values ease on a window change as in 8.2 item 2 (instant under reduce motion). Bars and lines are static.

### 13.2 Hero numbers

Four tiles in one row on wide screens, a 2 × 2 grid on a phone. Each tile is a `surface1` panel (1px `border`, radius 12, padding 16) with these lines, from the top: the label (12/500 muted) with its info tip (13.8), the value (`display`, tabular), the denominator line (12 muted), then the change figure and the 80 × 28 trend line. The tile layout, the change rule and the trend rule are those of 8.2 item 2. The denominator line is new.

| Tile | Label | Value rule | Source field | Window | Denominator line | Comparison |
|---|---|---|---|---|---|---|
| 1 | **Merged PRs** | Count of `merged` events with a time in [`since`, `until`) | `delivery.merged` | Selected window | "in the last 7 days", or "yesterday" for Last day (the window itself. A count has no other denominator) | `delivery.change.merged` against `delivery.previous` (the preceding window in 13.6). Trend: `delivery.days.rows[].merged` |
| 2 | **Median cycle time** | Median time from the earliest implementer start to merge. Use admission if the start is missing. Exclude PRs with neither time | `delivery.cycleMedianMs`, `delivery.cycleN` | Selected window | "of 9 merged PRs", or "of 8 PRs with a start time" when `cycleN` < `merged` | `delivery.change.cycleMedianMs` (lower is better). Trend: `days.rows[].cycleMedianMs` |
| 3 | **First-pass verifier** | Share of merged PRs with no verifier run whose result is `fail` | `delivery.firstPassRate` | Selected window | "of 9 merged PRs" (`delivery.merged`) | `delivery.change.firstPassRate`, in points. Trend: `days.rows[].firstPassRate` |
| 4 | **Est. cost** | Sum of the list-price estimates of every transcript run with activity in the window. The value ends in `*` when a run is partly priced | `totals.costUsd`, `totals.unpriced` | Selected window | "142 runs" (`totals.runs`) | None: the stats read has no previous window for transcript totals. In place of the change figure, one muted line: "97.9M tokens · 31h12m active" |

- **Tokens and active time** are the two other hero candidates of the inventory. They sit in tile 4 as its secondary line: the sum of all five token kinds (`tokenTotal(totals)`) and `totals.activeMs` (the sum of the gaps between transcript entries, without gaps over 30 minutes, `IDLE_MS`). They come from the same read and the same window as the cost, and they have no comparison either. One tile for the three keeps the row at four tiles, so the phone grid stays 2 × 2.
- **The first-pass rule is the board rule.** A PR with revise rounds but no verifier fail counts as first pass. Eva's quality measure (`isFirstPass` in `workflow/lib/delivery-stats.mjs`) also needs zero revise rounds. The label stays "First-pass verifier" so that it names the board rule.
- **A missing figure is `–`, never 0.** Tile 2 and tile 3 show `–` with "No merged PR" when `merged` is 0. Tile 4 shows `–` with "No transcript runs" when `totals.runs` is 0. Agy runs have no transcripts, so merges can show while the cost is `–`.
- **The change figure follows 8.2 item 2.** It is hidden when `previous.merged` is 0 or when either side is null. A change that is too small to show reads `±0` and is muted.
- **Reviewer findings** (`delivery.findingsPerPr`) is no longer a tile. It moves to **Delivery by day** (13.3), with its value and change. Decision 2 asks whether that is right.
- **No Eva figure in the hero row.** Eva figures come from a second read (`apm.eva`, 13.4). That read can take longer than the stats read, and it can fail alone. A hero tile that waits for it would hold back the row, so the Eva figures start under Delivery by day.

### 13.3 Sections, in order

| # | Section | Read and source | Why it is here |
|---|---|---|---|
| 1 | **Delivery by day** | `apm.stats`: `delivery.days`, plus `findingsPerPr` and the `change` figures | It explains the change figures of tiles 1 to 3: which days moved them. It comes first because it uses the same figures as the hero row. |
| 2 | **Quality** | `apm.eva`: quality | It answers "how clean" for the issues that started in the window: first pass, rework, blocked and abandoned. |
| 3 | **Review outcomes** | `apm.eva`: review-outcomes | It shows the reviewer and verifier verdicts behind the quality outcomes. |
| 4 | **CI recovery** | `apm.eva`: ci-recovery | It shows how the agents repaired CI failures, and how long that took. |
| 5 | **Person work** | `apm.eva`: intervention | It shows how many decisions needed a person, and how often agents recovered from stalls and failed runs. |
| 6 | **Failure ranking** | `apm.eva`: failures | It ranks the failure classes by the issues they affected. It is last in the Eva group because it ranks the classes of sections 2 to 5. |
| 7 | **By agent** | `apm.stats`: `delivery.byAgent` | It splits the delivery by agent profile. After "what got delivered, and how well" the next question is "who delivered it". |
| 7a | **By role · model** | `apm.stats`: `delivery.byRoleModel` | It splits the delivery by role, provider and model. It follows By agent: after "who delivered it" the next question is "which model did which job". |
| 8 | **Permission requests** | `apm.stats`: `permissions.flow` | It shows how often a person had to answer a permission request. That is the cost in maintainer time, after the delivery. |
| 9 | **Where the cost went** (decision 1) | `apm.stats`: `byRole`, `byIssue` | It explains tile 4. It comes after the delivery sections because cost is the second question of the tab. |
| 10 | **Supervisor today** (decision 3) | `apm.supervisor.summary` | The only figure with a fixed window, so it comes last, under its own window label. |

Each section heading (13/600 muted) has its info tip (13.8) right after the heading text.

Sections 2 to 6 are the **Eva group**. The group has one heading row: "Quality and recovery" (15/600, foreground) with its info tip and, on the right, "Eva · updated just now" (12 muted). The group heading is larger than the section headings under it, so the five sections read as one group. The five sections come from one read, so the group has one loading, stale and failed state (13.7). The coverage of the read (runs, events and decisions read, records cut) is in the group tip, not on the page.

**1. Delivery by day.** One `surface1` panel with a grid of four rows. Each row has the label (150 wide), the day chart, the window value (13/600, right-aligned) and the change figure (12/500). The day chart of each row shares one column, so a point of a line sits over the bar of its day.

- Row 1, **Merged PRs**: one bar per calendar day of `report.timeZone` (`days.rows[].merged`), 72 high, muted foreground. A day with no merge has no bar. Under the bars: the first day and the last day (11 muted). The bars have one accessible label that reads every day, then the definition ("Merged PRs per day: Dec 23 1, Dec 24 0, …").
- Rows 2 to 4, **Median cycle time**, **First-pass verifier**, **Reviewer findings**: a 28-high line of `days.rows[].cycleMedianMs`, `firstPassRate` and `findingsPerPr`. The line joins the non-null days across the null days, like the trend line of 8.2 item 2. It is `statusSuccess` when the window change is an improvement, else muted. The value is `cycleMedianMs`, `firstPassRate` and `findingsPerPr` (`1.1 / PR`), with the change of 8.2 item 2.
- The rows are the calendar days of `report.timeZone` (13.6). The first row starts at the start of the day that contains `since`, so a 7-day window usually has 8 rows (the first and the last day are partial) and a 30-day window usually has 31. The tip says that the first and the last day can be partial. The page has no label for the zone.
- On a phone each row has two lines: the label, the value and the change on line 1, and the chart over the full width on line 2.
- With **Last day**, hide the charts and the first three rows. The tiles already show those totals. Keep **Reviewer findings** with findings per merged PR and the change from the preceding calendar day.

**2 to 6. The Eva group.** 13.5 gives the layout of each Eva section with its dataset.

**7. By agent.** As 8.2 item 4 and 8.3, with one change: with no rows, the section shows an empty line (13.7) where today it is left out.

**7a. By role · model.** As 8.2 item 4a and 8.3. With an empty array the section shows an empty line (13.7). With no field it is left out.

**8. Permission requests.** As 8.2 item 3a and 8.3, with no change. The section does not show `permissionStats.top` (13.9).

**9. Where the cost went.** Two `surface1` lists side by side on wide screens, one above the other on a phone.

- **By role**: one row per role in `byRole`, in the kit's role order. Line 1: the role and the cost (13/600, right-aligned). Line 2 (12 muted): "61 runs · 18h40m" (`runs`, `activeMs`).
- **By issue**: the header gives the count ("5 of 23 issues", `byIssue.total`). One row per issue in `byIssue.rows`, as an issue link (13.8): `#2563` in the link colour, the title cut with an ellipsis, the cost on the right. A press on the row opens the issue on GitHub. "No issue" is the last row when it has runs (the command's `-` key). **Show more** adds `STATS_PAGE` (25) rows. It is not shown when every issue is on the list.
- The list order and the paging are those of the removed By issue list of section 8 (`STATS_FIRST` 5, `STATS_PAGE` 25).

**10. Supervisor today.** Only with decision 3, option A. Heading "Supervisor today" with a muted right-hand label "Today · Asia/Singapore" (the `report.timeZone` zone). The tip says that the section does not follow the window. One `surface1` panel with the six counts of For you › Supervisor today (`client/SupervisorDay.tsx`): swaps, permissions approved, permissions escalated, code approved, code escalated, defects. Defects use `statusWarning` when the count is above 0. The panel is not pressable. The defect list stays in For you.

**No note line.** The cost note of 8.2 item 6 ("at API list prices", agy runs not counted) moves into the tip of **Est. cost**. The view ends with the last section.

### 13.4 Eva read path

The board reads Eva figures through one new RPC, `apm.eva`. The RPC runs one new CLI command, `apm-flow eva --json`. The board does not read the offline `report.json`. That file holds one fixed window, it can be days old, and it holds file paths and symbols.

1. **Command.** `apm-flow eva --json --since <ISO> --until <ISO> --previous-since <ISO>` runs in the checkout, as `apm-flow stats` does (8.5 step 2). It reads the engine state directory with `readSnapshot` (`scripts/eva/snapshot.mjs`) two times: for [`since`, `until`) and for the preceding window (13.6). The previous window ends at `since`. On the current snapshot it runs the five count collectors (review-outcomes, ci-recovery, quality, intervention and failures) through `runCollectors` with `write: false`. On the previous snapshot it runs the four collectors that `compareWindows` (`scripts/eva/compare.mjs`) compares: ci-recovery, quality, intervention and failures. The offline report also compares permissions, which the board reads separately. Then it compares the two windows with `compareWindows`. Then it applies the privacy pass (item 4) and prints the JSON.
   - It writes no `report.json`, no `summary.md`, no sample history and no checkpoint. A board read does not change the result of a later `npm run eva:report`.
   - It does not run the tree scans (eslint-suppressions, doc-links and coverage-gaps), the proposals or the Eva permissions collector. 13.5 gives the reasons.
   - It reads no regression evidence file. Quality regressions therefore stay `missing`, and the tab shows no regression rate.
2. **RPC.** `apm.eva({ repo, window, bounds, refresh? })` finds the checkout as `apm.stats` does (8.5 step 1). It validates the shared bounds (13.6) and runs the command as a child process (`execFile`, no shell). It returns one of these results:
   - `{ status: "ok", computedAt, bounds, complete, coverage, quality, reviews, ci, person, failures, change, titles }`. `titles` maps each displayed issue number of `failures` to its title (13.8). The server adds it after the command returns. It is not output of the command.
   - `{ status: "error", message }`. The server maps failures to fixed messages. Raw exceptions and command output stay on the host.
   - `{ status: "unavailable", reason }`, with the reason `checkout` (no checkout) or `cli` (an older CLI with no `eva` command).

   The RPC takes the windows `yesterday`, `7d` and `30d`. It refuses any other window with an error. The view offers no other window.
3. **Read cost.** Each read reads the state directory two times, under one shared Eva budget. The board keeps the default byte and record limits of `scripts/eva/budget.mjs` (`maxBytes` 256 MiB and `maxRecords` 500,000) and passes `--max-elapsed-ms 50000`. The child process has the timeout of the stats read (60 s). The budget is 10 s shorter than the timeout, so a slow read stops at the budget and returns a partial result before the server stops the process. The five collectors are pure functions over the snapshot, and they open no network connection. A read that reaches a limit returns `complete: false` and names the limit. The board shows that read as partial (13.7) and never shows its figures as whole figures. #2601 measures one 30-day read on the host that ran this repository's agents and records the time and the output size in 8.5.
4. **Privacy pass.** The command builds its output from an allowlist. A field that is not on the list does not pass. The list has three kinds of value:
   - Counts, rates, numerators, denominators, and medians and p90 values in milliseconds.
   - Class, tier, outcome and cause names from the fixed lists of the collectors.
   - Issue numbers and PR numbers. A target `issues/<n>` or `prs/<n>` passes as the number only.

   All other fields stay on the host. Examples: file paths (`merged[].files` and sample targets), function and rule symbols, run IDs and evidence IDs, heads and revisions, CI failure hashes, rule keys, command shapes and command examples, and `subCauses`. #2601 adds a test that gives the command a snapshot with a path, a symbol, a run ID and a command example, and checks that the output holds none of them.
5. **Freshness.** Match each result to the checkout, window, resolved zone, `previousSince`, `since` and `until`. This applies to memory, saved reads and replies still in flight for both RPCs. Keep only the latest pair per checkout and window. Reuse bounds for up to 2 minutes (`STATS_TTL`). Keep them for issue pagination. A new read after expiry or a pull refresh starts both requests with fresh bounds. A retry skips the failed cache entry and keeps the current bounds. On a cold start, show saved figures together only for the same bounds, marked stale. Replace them as a group when the first new reply arrives. Show a skeleton for any missing result. Discard stale Last day data at local midnight. The shorter reuse period can increase Eva reads. Do not poll Eva on a timer.

### 13.5 Eva datasets in the tab

Five Eva datasets enter the tab. Each one is one section of the Eva group. Use the previous window in 13.6 for `compareWindows`. Quality, CI recovery and Person work have change figures. Review outcomes has none, because `compareWindows` does not compare review-outcomes. Failure ranking shows none: it ranks the classes of one window, and a rank has no change figure. A change figure follows the change rule of 8.2 item 2: it is hidden when the previous denominator is 0 or when either side is unknown.

| Dataset | Source | Shown | Window rule | Denominator |
|---|---|---|---|---|
| quality | `measureQuality` (`scripts/eva/quality.mjs`) | Section 2: the cohort, the six outcome counts (`firstPass`, `rework`, `blocked`, `abandoned`, `open`, `unknown`) and four rates | Take the first visible implementer admission per issue. Include it only if its phase is `implement` and its admission falls in [`since`, `until`). Ignore earlier planner runs. A first visible `revise` excludes the issue. Each outcome is the state of the issue at `until` | Merged first pass and rework: the merged cohort issues. Blocked and abandoned: the cohort issues |
| review-outcomes | `extractReviewOutcomes` (`scripts/eva/review-outcomes.mjs`) | Section 3: the count of each of the 8 classes, reviewer and verifier apart | A verdict counts when its report time is in [`since`, `until`). One verdict counts once per target, role, class and head | Distinct outcomes by target, role, class and head (`counts.samples`). The excluded and unclassifiable runs show as one muted count |
| ci-recovery | `traceCiRecovery` (`scripts/eva/ci-recovery.mjs`) | Section 4: the failure chains, the affected PRs, the outcomes (`subsequent-success`, `unresolved`), the repairs, the reruns, the repeated chains, and the median and p90 time from the first failure to the merge | A chain counts when its first CI failure is in [`since`, `until`), or when it started up to one window earlier and merged in the window | Outcome counts use all chains. Median and p90 use only chains with a merge time (`summary.elapsedMs.count`) |
| intervention | `measureIntervention` (`scripts/eva/intervention.mjs`) | Section 5: the decisions that needed a person per admitted issue, the decision cards and permission asks by outcome (person, automatic, dismissed, open), and the recovery and recurrence of failures, with the median recovery time | All cards, permission asks and failure episodes (stalls, retries and failed runs) in [`since`, `until`). An admitted issue has at least one run admitted in the window, in any role. Recovery waits 24 hours (`DEFAULT_HORIZON_MS`) | Only the ratio restricts decisions to the distinct admitted issues. Recovered and not recovered: episodes with a known, mature outcome. Failed again: the recoveries with a full 24-hour check |
| failures | `failuresCollector` (`scripts/eva/failures.mjs`) | Section 6: the five top classes with their tier, affected issues, exposed issues, rate, recurring mark (3 issues or more), and up to 5 issue numbers | The same window. The collector ranks the results of the four datasets above | The exposed issues of each class (`rate.denominator`) |

**Not in the tab.** These Eva datasets stay out of the tab:

- **Eva permissions.** Permission requests (section 8) already counts the broker requests of the window from the stats read. A second permission figure from another read would differ at the window edges. The tab keeps one.
- **coverage-gaps, eslint-suppressions, doc-links and proposals.** These are scans of the source tree at one revision, with no window. Each sample is a file path or a symbol. After the privacy pass only a count with no target is left, and that count does not follow the window.
- **The snapshot inputs.** They are the input of the five collectors, not figures. The group tip shows their coverage only.

**2. Quality.** One `surface1` panel.

- Line 1: "23 issues started" (13/600). The tip says which issues the cohort holds.
- Line 2: one stacked bar, 12 high, of the six outcomes in this order: first pass (`statusSuccess`), rework (`statusWarning`), blocked and abandoned (`statusDanger`), open and unknown (muted). Under the bar, each outcome with a count above 0 shows its label and its count. The bar has one accessible label that reads every outcome.
- Line 3: four figures in a row (two per line on a phone): **Merged first pass** "78%" "of 9 merged", **Rework** "22%" "of 9 merged", **Blocked** "4%" "of 23", **Abandoned** "0%" "of 23". Each figure has its change in points.
- **Merged first pass** is the Eva rule: a merged issue with no verifier fail and no revise round. It is stricter than tile 3, and it uses the first implementer admission rule in the table above. The two labels differ so that the maintainer does not read the two figures as one.

**3. Review outcomes.** One `surface1` panel with two rows. Row **Reviewer**: findings, clean, failed. Row **Verifier**: pass, fail, needs a person, failed. Each cell has the count (13/600) over its label (12 muted). Fail and findings use `statusWarning` when the count is above 0. A third line shows **Report missing** when its count is above 0. The denominator line is "41 distinct outcomes · 3 excluded". Two clean reviewer reports for the same target and head count once. A verifier pass on that head adds a separate outcome.

**4. CI recovery.** One `surface1` panel. Four figures in a row (two per line on a phone): **Failure chains** "6" "on 5 PRs", **Merged after the failure** "5" "of 6", **Unresolved** "1" "of 6" (`statusWarning` above 0), **Time to merge** "38m" "median of 5 · p90 2h10m". Under them, one muted line of counts: "7 repairs · 1 rerun · 1 repeated chain". The tip says that a repeated chain needed more than one repair. When the previous window has chains, show changes in the first three counts and the median time. For outcomes subtract the two `numerator` values in `compareWindows`. Its `change` field compares rates. For example, 3 of 4 to 5 of 6 gives +2 merges. Use `summary.elapsedMs.count` for both times. Hide the median change if either time sample is empty.

**5. Person work.** One `surface1` panel.

- Line 1: **Person decisions per issue** "0.43" (`display` role at 22) and "10 decisions · 23 admitted issues", with the change.
- Line 2: a small table with the rows **Decision cards** and **Permission asks** and the columns person, automatic, dismissed and open. Use `decisionCards` and `permissionAsks` for these counts. Only the ratio on line 1 restricts person decisions to admitted issues. Include cards and asks even for issues with no admission in the window.
- Line 3: four figures in a row, as in Quality (two per line on a phone): **Failure episodes** "9" "1 in the 24-hour check", **Recovered** "7" "of 8 with an outcome", **Median recovery** "12m", **Failed again** "1" "of 6 checked" (`statusWarning` above 0). Count stalls, retries and failed runs. Show a dash for recovery with no mature outcomes, for median time with no recoveries and for recurrence with no eligible recoveries. Omit the denominator line in each such case.

**6. Failure ranking.** One `surface1` list. The header gives the count ("5 of 9 classes"). One row per class, in the collector order (tier, then recurring, then affected issues): the class label (13/500), the tier (12 muted: quality, person or delay, for the collector tiers `quality`, `intervention` and `delay`), "7 of 20 issues" with a 4-high rate bar, and the mark **Recurring** in `statusWarning` text when the class affects 3 issues or more. Under the label: up to 3 of the issues of the class, one issue link per line (13.8), then the affected count minus the number of links actually shown ("+4 more", 12 muted). The command takes up to 5 issue numbers from the collector's sorted `issues` list. 3 lines keep a row short on a phone. A class with an unknown cause shows "cause unknown" (12 muted). The row itself is not pressable. Its issue links are. The board maps each class name to a label in the i18n catalogs (`rework` → "Rework", `verify-fail` → "Verifier fail", `ci-unresolved` → "CI unresolved"). An unknown class shows its name.

### 13.6 Windows

The view offers three windows: `Last day | 7 days | 30 days`.

| Figure | Window | Last day | 7 days, 30 days |
|---|---|---|---|
| Tiles 1 to 3, Delivery by day, By agent | Selected | The previous calendar day of `report.timeZone`, [day start, next day start). Keep the Reviewer findings value and change without a chart | [`since`, `until`) with `since` = `until` − 7 or 30 days. Delivery by day has one row per calendar day of `report.timeZone` |
| Tile 4, Permission requests, Where the cost went | Selected | The same day | Activity inside the window only |
| Eva group (sections 2 to 6) | Selected | The same `since` and `until` as the stats read | The same `since` and `until` as the stats read |
| Supervisor today | **Fixed** | The calendar day of `report.timeZone`, from its first instant (`day.since`). The window toggle does not change it | The same |

**One cutoff per selection.** When the board opens a window or refreshes it, capture one instant before starting either RPC. Resolve `bounds = { timeZone, previousSince, since, until }` once from that instant and the checkout’s report zone. Use ISO instants with a zone. Pass the same bounds to `apm.stats` and `apm.eva` in parallel. Validate the zone, window length and calendar boundaries on the host. Both replies echo the bounds. Ignore a late reply for any other selection. The timestamps of the two reads measure freshness only.

For rolling reads set `until` to the captured instant. Today the Stats CLI leaves it open until the delivery step. Add optional explicit bounds to `apm.stats` and pass `--since <ISO> --until <ISO> --previous-since <ISO>` to both commands. Use [`since`, `until`) for transcript activity in `collect`, permission requests and asks in `readStatsState`, and merges in `deliveryFrom`. Keep earlier run history for start times and [`previousSince`, `since`) for comparison. Never substitute a later clock reading. Callers without bounds keep the current Stats behavior. Test a merge, transcript entry and permission request exactly at `until`, a delayed Eva reply and a cached result for different bounds.

**One day boundary for every day.** Every day in the tab is a calendar day of `report.timeZone`: the Last day window, the rows of Delivery by day, and Supervisor today. The Eva group shows no figure per day. With Last day it reads the same zone day as the stats read, because the RPC passes the same `since` and `until`. An invalid zone name falls back to the host zone, as `parseStatsWindow` does (`resolveTimeZone`).

**The server change for zone days.** Today `delivery.series` has one row per UTC day (`series` and `prFacts` in `workflow/lib/delivery-stats.mjs` use `utcDay`). The build changes the stats read:

1. `deliveryFrom` and `deliveryStats` take the resolved zone. `apm-flow stats` passes the zone of `report.timeZone`, as it does for `parseStatsWindow`.
2. A new field `delivery.days` = `{ timeZone, rows }` has one row per calendar day of the zone, from the start of the day that contains `since` to `until`. Each row has the shape of a `series` row: `day` (`YYYY-MM-DD` in the zone), `merged`, `cycleMedianMs`, `firstPassRate` and `findingsPerPr`. `prFacts` adds the zone day of each merge. The day steps use `dayStart`, `localParts`, `addCalendarDays` and `localToInstant` of `shared/time-zone.mjs`, so a day with a clock change has its true length.
3. `delivery.series` stays as it is, with UTC days, for the scripts that read it. The spec of `apm-flow stats --json` marks it as replaced by `days`. The view reads only `days`.
4. With an older CLI (no `days`), the view does not show Delivery by day and the hero tiles show no trend line. It does not show UTC days as zone days.

Cost: one zone conversion per merge and per day row, with one `Intl.DateTimeFormat` per zone. The read opens no extra file and makes no extra request. The JSON grows by one array of day rows. Include the resolved zone in the stats cache key. Ignore saved day rows from a different zone.

**Comparison windows.** For Last day, use `parseStatsWindow("yesterday", now, zone)` for both reads, including its `previous` bounds. The two days can differ in length. For example, in America/New_York, 8 March 2026 has 23 hours and 7 March has 24. Test both clock changes and a request at local midnight. For 7 and 30 days, compare with the preceding interval of equal duration. Use the same `previousSince` for delivery and Eva, even when the preceding calendar day is longer or shorter.

Two Eva rules depend on the end of the window. The tips and the figure labels state both:

- The quality cohort is the issues whose first visible implementer admission is in the window with phase `implement`. Its outcomes are the state at `until`, so an issue can still be **open**. The section shows the open count and does not count it as a failure.
- Recovery waits 24 hours. A failure in the last 24 hours of the window shows as **in the 24-hour check**, not as recovered or not recovered.

**No All time window.** The view does not offer All time. `delivery` and the Eva figures need a bounded window, so an All time view could not show most of its figures. The window choice keeps one key per window (`yesterday`, `7d`, `30d`). A window state of `all` (for example a kept read of an earlier board build) opens on `7d`. `apm-flow stats --since all`, the `all` window of `apm.stats` and `24h` keep working for other callers. The view does not use them.

### 13.7 Layouts and states

**Wide (1280 × 800).** One column, max width 960 (`contentWidth.panel`), centred, 24 between blocks: the filter row, the checkout row (8.6), the hero row, then the sections of 13.3. The Eva group has 12 between its sections. Where the cost went has two columns.

**Compact (390 × 844).** Padding 12. The window `Segmented` fills the first line. The hero row is 2 × 2. Delivery by day uses two lines per row. The figure rows of Quality and CI recovery have two figures per line. By agent uses the list rows of 8.3. Permission requests uses the compact chart of 8.3. Where the cost went has one column. Supervisor today has three counts per line. Pull to refresh, as today. It refreshes all reads.

The view has three reads, and each read has its own states:

- `apm.stats` gives the hero row, Delivery by day, By agent, Permission requests and Where the cost went. These share the loading, stale and failed states of the view.
- `apm.eva` gives the Eva group. The rest of the view shows as soon as `apm.stats` returns. A failed Eva read does not change the other sections, and a failed stats read does not hide Eva figures that the board has.
- `apm.supervisor.summary` gives Supervisor today.

| Section | Loading | Empty | Stale | Failed |
|---|---|---|---|---|
| Stats sections | Four tile skeletons and one skeleton per section (`Skeleton`, no shimmer). The content is marked busy, "Loading agent statistics" | No transcript runs and no delivery activity: "No agent runs in the last 7 days", "Try a longer window." and **Show 30 days** (**Show 7 days** for Last day). For 30 days: the title only, with no button | A kept read (`keptSince`): `KeptMark` "Old data from 3m ago" in the filter row in place of "Updated …". A saved server read (`stale: true`): "Updated 3m ago" from its `computedAt`, and a silent read again every 2 s (8.5). The figures show as normal | The error banner with **Retry** above the earlier figures. With no earlier figures: the banner replaces only the Stats sections (8.7) |
| Hero row | Tile skeletons | Per tile, 13.2: `0` for Merged PRs, `–` for the others | As the view | As the view |
| Delivery by day | Skeleton | `merged` is 0: "No merged PRs in this window." in the panel. Older CLI (no `delivery.days`): not shown | As the view | As the view |
| Eva group | One skeleton per Eva section under the group heading, and "Reading Eva figures" for assistive technology | All five sections have no data: one line, "No Eva records in this window." Check Eva independently of Stats. Check the cohort, review outcomes, CI chains, admissions, cards, asks, recovery episodes and failure classes. Even one episode keeps Person work visible | A saved read (`stale: true`): "Eva · updated 3h ago" from its `computedAt`, and a silent read again. A kept read: `KeptMark` "Eva · old data from 3h ago" in the group heading. The figures show as normal | `InlineError` in the group only, "Couldn't read Eva figures: <error>", with **Retry**. Earlier figures stay under it. **Partial** (`complete: false`): no figures, and "The Eva read stopped at its limit (maxRecords). Try a shorter window." with **Retry** |
| Each Eva section | In the group skeleton | Quality: "No issue started in this window." Review outcomes: "No reviewer or verifier verdict in this window." CI recovery: "No CI failure in this window." Person work: "No decision or failure in this window." Failure ranking: "No failure class in this window." | As the group | As the group |
| By agent | Skeleton | `byAgent` is empty (no PR started or merged in the window): "No agent PRs in this window." in the panel. Older CLI: not shown | As the view | As the view |
| By role · model | Skeleton | `byRoleModel` is an empty array (no role or model run in the window): "No role or model runs in this window." in the panel. Older CLI (no field): not shown | As the view | As the view |
| Permission requests | Skeleton | "No permission requests in this window." An older CLI with no `flow`: not shown | As the view | As the view |
| Where the cost went | Skeleton | `totals.runs` is 0: "No transcript runs in this window." | As the view | As the view |
| Supervisor today | Skeleton, 72 high | All counts 0 and no defects: "No supervisor activity today." No checkout: not shown | Its own `KeptMark` under the heading | `InlineError` with **Retry** in the section only, "Couldn't read the supervisor summary: <error>". The other sections are not affected |

**Older CLI.** `delivery` is `null` for a bounded window: tiles 1 to 3 show "Delivery figures are not available" and "Update apm-flow on this host." Tile 4 and the sections that do not need `delivery` stay. `apm.eva` returns `unavailable` with the reason `cli`: the group shows "Eva figures are not available" and "Update apm-flow on this host." With no checkout the group is not shown, as the rest of the view.

The `empty` frame combines `state=empty` with `eva=sections` to show each empty panel. The `none` frame combines `state=none` with `eva=recovery`. One failure episode on a returning issue keeps Person work visible even with no Stats activity.

### 13.8 Info tips and issue links

**Info tip.** A new kit part, `InfoTip` (`client/kit.tsx`). The kit has no tooltip or popover part. `InfoTip` uses the placement and the closing rules of `AnchoredMenu`.

- **Trigger.** A 16 px circled `i` icon in the muted foreground, right after the label of each hero tile, the Eva group heading and each section heading. The press target is 24 × 24 on wide screens. On touch the press area grows to 44 × 44 with a negative margin of 10 px, so the layout stays 24 × 24. `hitSlop` does not work here, because react-native-web ignores it. Hover and the open state show the foreground colour on a `surface2` circle. Role button, label "Definition: Merged PRs", with the expanded state.
- **Panel.** A press opens one panel, anchored under the icon by `menuPlacement`, or above it when there is no room under it. Width 280, at most the window width − 24. A `surface2` background, a 1px `border`, radius 8, padding 12, the shadow of `AnchoredMenu`. Content: the title (13/600), then four rows of a term (12 muted, 84 wide) and its text (12, line height 18): **Counts**, **Source**, **Window** and **Denominator**.
- **Closing.** A press outside the panel, Escape, or a second press on the icon closes it. One tip is open at a time.
- **Motion.** The `snap` spring of `AnchoredMenu` (scale and opacity). Instant under reduce motion.
- **Accessible label.** The accessible label of each figure holds the definition of its tile or section: label, value, denominator line and change, then the four lines of the tip in one text. For a hero tile it is the label of the tile. For a figure in a section (an Eva figure, a By agent row, the day bars, the permission flow) it is the label of that figure. The section itself has the definition as its accessible description. A screen reader therefore gets the definition without the tip.
- **Window text.** The Window line names the selected window ("The 7 days up to the read cutoff. Change: against the 7 days before.") and changes with the window.

**Definitions.** The tip text of each tip, for the 7-day window. The i18n catalogs hold the English and `zh-CN` text. The prototype holds both.

| Tip | Counts | Source | Window | Denominator |
|---|---|---|---|---|
| **Merged PRs** | PRs that merged in the window. | Engine merge events | Selected. Change against the window before | None. It is a count. |
| **Median cycle time** | Median time from the first implementer run of a PR to its merge. | Engine run records | Selected. Change against the window before | Merged PRs with a start time. |
| **First-pass verifier** | Merged PRs with no verifier fail. A revise round does not count against it. | Engine run records | Selected. Change against the window before | Merged PRs in the window. |
| **Est. cost** | Cost at API list prices of the agent runs, with their tokens and active time. A value with `*` is partly priced. agy runs have no transcript and are not counted. | Agent transcripts | Activity in the window. No change figure | Transcript runs with activity in the window. |
| **Delivery by day** | Daily delivery and reviewer findings per merged PR. | Engine run records and merge events | Calendar days of `report.timeZone`. The first and the last day can be partial | Each day: the PRs that merged that day. |
| **Quality and recovery** | Eva figures from the engine records of this checkout. Regressions are not measured here. | Eva, with the coverage: "1,204 runs, 311 events, 88 decisions. 0 truncated." | Selected. Change against the window before | Each section has its own. |
| **Quality** | Issue outcomes at the end of the window. The first visible implementer admission must occur in this window during the `implement` phase. Merged first pass: no verifier fail and no revise round. | Eva quality | Selected. Change against the window before | Merged first pass and rework: the merged issues. Blocked and abandoned: all started issues. |
| **Review outcomes** | Count each verdict once per target, role, class and head. | Eva review outcomes | Verdicts reported in the window. No change figure | Distinct outcomes, excluding unclassified and excluded runs. |
| **CI recovery** | CI failure chains: from the first failed check to a merge, or to the end of the window. Repeated chains need multiple repairs. | Eva CI recovery | Chains that started in the window, or merged in it | All chains. Time to merge uses merged chains only. |
| **Person work** | All cards and permission asks. Failure episodes include stalls, retries and failed runs. | Eva intervention | Selected. Recovery waits 24 hours | Only the ratio uses decisions for issues with any admission in the window. Count each issue once. Recovery uses failures with a known outcome. Check for repeats for 24 hours after recovery. |
| **Failure ranking** | Failure classes by the issues they affected. Recurring: 3 issues or more. | Eva failures | Selected. No change figure | The issues exposed to each class. |
| **By agent** | PRs per agent profile: started, merged, revise rounds, median cycle time, cost and tokens. | Engine run records and agent transcripts | Selected | A PR counts for the profile of its first implementer run. |
| **By role · model** | Runs per role, provider and model. Each role shows its own figures. A rate shows its sample count. A rate over fewer than 5 samples shows the count. | Engine run records and agent transcripts | Selected | A PR that several rows worked on counts in each row and shows as shared. |
| **Permission requests** | Every permission request, and the rule or person that settled it. | Permission broker log | Selected | All permission requests in the window. |
| **Where the cost went** | Estimated cost by role and by issue. | Agent transcripts | Activity in the window | Transcript runs with activity in the window. |
| **Supervisor today** | What the supervisor did today. | Supervisor summary | Today in `report.timeZone`. It does not follow the window | None. They are counts. |

**Issue link.** Every issue or PR number in the view shows its title and opens it on GitHub. This covers the By issue rows and the issues of the Failure ranking. No other section of the tab shows an issue or PR number: Review outcomes, CI recovery and Person work show counts only, and the defect list of Supervisor today stays in For you.

- **Look.** `#2563` (12 or 13/500, in the link colour), then the title in the foreground, cut with an ellipsis. Hover underlines the title. The link colour has a contrast of 4.5:1 or more on `surface1`.
- **Press.** `open()` of `client/kit.tsx` with `https://github.com/<owner>/<repo>/issues/<n>` (GitHub sends an issue URL of a PR to the PR), as In flight does. Role link, label "#2563 Board: keep the kept read when the window changes", hint "Opens on GitHub".
- **Titles.** The By issue titles come from `apm.stats` (rule 2). The Failure ranking titles come from `apm.eva` (`titles`, 13.4 item 2). For both, the server uses the same title cache (`deps.titles`, one GraphQL request for the missing titles, cached for one hour). The Failure ranking shows at most 15 issues (5 classes × 3), so one read asks for at most 15 titles, and most are in the cache. A title that GitHub does not return shows "Title not loaded" (muted). The number stays a link.

### 13.9 Rules

1. **Every figure comes from one of three reads.** These reads are `apm.stats` (`totals`, `byRole`, `byIssue`, `permissions.flow`, `delivery`), `apm.eva` (13.4) and `apm.supervisor.summary`. `apm.eva` is the only new RPC. It adds one CLI command that runs existing Eva collectors. It adds no Eva collector.
2. **The issue titles are a new request cost.** Where the cost went asks `apm.stats` for 5 issue rows (`issues: { offset: 0, limit: 5 }`) in place of 0. The server then reads the issue titles in one GraphQL request for the issues shown, cached for one hour (8.5 step 3). **Show more** asks for the next 25. With decision 1, option B, the view keeps `limit: 0` and this cost goes away. The Failure ranking uses the same cache for at most 15 titles per Eva read (13.8).
3. **No figure has an invented denominator.** A count names its window. A rate names its count of merged PRs. A median names the PRs it uses (`cycleN`). A share in the permission flow uses `flow.requests`. Each Eva figure uses the denominator of its collector (13.5). The view never divides two figures that the read does not relate.
4. **One window per figure, and the tip says which.** Every figure follows the selected window, the Eva figures too (13.6). Supervisor today is the only fixed window. Its heading label says "Today", and its tip says that it does not follow the window. Every day is a calendar day of `report.timeZone`. Two figures with different rules have different labels: **First-pass verifier** (tile 3: PRs merged in the window, no verifier fail) and **Merged first pass** (Eva: issues started in the window, no verifier fail and no revise round).
5. **No private text.** The tab does not show `permissionStats.top` (each entry holds a raw command example). Eva figures pass the privacy pass of 13.4 item 4 on the host, before they reach the board. Only counts, rates, class names, and issue and PR numbers pass. Issue titles come from the same repository on GitHub and stay in the board.
6. **The cost is an estimate.** The label is "Est. cost" and its tip says "at API list prices". A partly priced value ends in `*`.
7. **No explanatory text on the page.** A figure has a label, a value and at most one short denominator line. A definition goes into the tip (13.8). A state message (empty, failed, partial, older CLI) stays on the page, because it tells the maintainer what to do.

### 13.10 Design options and recommendations

The accepted frames use 1A, 2B and 3B. Decision 4 describes two ways to schedule the build. Acceptance alone does not create a separate issue.

1. **By role and By issue.** The maintainer removed both from the view on #725 (8.2 item 5) to give the space to delivery figures.
   - A. Show them again as one section, **Where the cost went**, after the delivery, Eva and permission sections (13.3). **Recommended**: tile 4 shows the cost of the window, and this section is the only place in the board that splits the cost of a whole window (the PR summary's Agents section, 8.4, splits the cost of one PR). The delivery figures keep the top of the view.
   - B. Keep them out. The view then asks for no issue rows, as today.
2. **Reviewer findings.** The current tile is not in the inventory's hero candidates.
   - A. Keep it as a fifth tile (or in place of Est. cost).
   - B. Move it to **Delivery by day**, with its value, change and day line. **Recommended**: the inventory puts cost in the hero row, and findings per PR reads best next to first-pass rate and cycle time over the same days.
   - C. Remove it from the view.
3. **Supervisor today in Stats.** It already shows in For you.
   - A. Show it last in Stats, under its fixed-window label (13.3 item 10).
   - B. Keep it in For you only. **Recommended**: every other figure in Stats follows the window, and one fixed-window block in that list is easy to misread. For you is one tab away, and it has the defect list too.
4. **Who builds the Eva read path.**
   - A. #2601 builds the command, the RPC, the privacy test, shared bounds, zone days and the view in one PR.
   - B. A new issue builds `apm-flow eva --json`, `apm.eva` with its titles, the privacy test of 13.4, shared bounds and `delivery.days` of 13.6 first. #2601 depends on it and builds the view. **Recommended**: the read path is CLI and server work with its own privacy test (follow-up slice 2 of the inventory, size M). Two PRs keep each review on one subject, and the view work of #2601 keeps its size.

### 13.11 Controls and build

New controls. **Stats › Definition** (the info tip of each hero tile and section), **Stats › Open issue** (each issue link) and **Stats › Show more issues** (decision 1, option A) are live in `GROUPS` (`scripts/feature-map/map.mjs`) since #2652. The others have proposed names in `PROPOSED`: **Stats › Retry Eva figures** (the failed and partial Eva group) and **Stats › Retry supervisor day** (decision 3, option A). The window toggle, **Show 30 days**, the checkout row and the error banner keep their live names. The window toggle loses its All time segment.

Issue #2601 depends on #2600 and builds the accepted design: `client/Stats.tsx` and `client/stats-kpis.ts` (hero row, Delivery by day, the Eva group, Where the cost went), `InfoTip` in `client/kit.tsx`, the i18n catalogs (English and `zh-CN`, with the definitions of 13.8), the screenshot fixtures, and section 8 of this document. With decision 4, option A, it also builds 13.4, shared bounds and `delivery.days` of 13.6. With option B, a new issue builds them first. Apart from these, the build changes no server read, except the issue page of rule 2. The screenshot scenarios `loading`, `empty` and `error` render the normal Stats view today, so #2601 also adds Stats fixtures for the states of 13.7 (`scripts/screenshots/`).

## 14. Quota thresholds on the provider card (issue #2681)

Status: **built** (#2681, PR #2700, which holds the design and the build, 14.10). Each provider card on the Machine page (9.3, **Providers**) shows two quota thresholds in its lower-left corner: **Session** and **Week**. A press on either value flips that card. The back has the same size as the front. It has one slider for each threshold and the actions, and no other text. **Done** saves the changed values for the card's own key. The card also replaces the **Auto** / **Off** segmented control with one **Auto** switch (14.2). Sources: `oil-ui` (visual) and `oil-motion-effect` (motion). Prototype: [`provider-thresholds.html`](design/provider-thresholds.html) (`?theme=dark&lang=zh&compact=1&motion=reduce`, `flip=<card key>&state=back|edited|saving|failed|legacy|override`, `saved=<card key>`, `sheet=1` for every state of one card, `at=<ms>` with `flip` to stop the flip at one time for frame captures, `fail=1` to make a save in the prototype fail). All figures in the prototype are fixture data.

### 14.1 The two values

The labels name the APM quota window of each value. The front and the back use the same word.

| Value | Config key | Engine use | Front label | Back label |
|---|---|---|---|---|
| Session threshold | `pausePercent` | The engine pauses the provider when a session window reaches this percent used (`syncQuotaPauses` and `quotaCheck` in `workflow/lib/engine/quota.mjs`). | `Session 90%` (zh `会话 90%`) | `Session` (zh `会话`) |
| Week threshold | `weeklyAskPercent` | The engine pauses the provider until the weekly reset when a weekly window reaches this percent used (`syncQuotaPauses` and `quotaCheck` in `workflow/lib/engine/quota.mjs`). | `Week 98%` (zh `周 98%`) | `Week` (zh `周`) |

Each value is the effective value for the card's key, from `quotaSettingsFor`: the pool key, then the base provider key, then the global key, then the kit default (90 and 98). The design does not change this order, the quota rules or the quota gate.

### 14.2 Front

- **Place.** The threshold row is the last row of the card, at the left. The state indicator (15.2) stays at the right of the same row. When the row is too narrow for both, the state indicator moves to its own line and stays right-aligned. The title and the two chips share one row while they fit. On a narrow card the row wraps between chips (a 4 px gap between lines), never inside a chip. A centre figure of 4 or more characters (`0.52`, `<0.01`) uses a smaller size, so figure and unit stay inside the ring (44 px wide at most).
- **Look.** The row starts with the title `Thresholds:` (zh-CN `门限：`, `engine.thresholds.title`) in `foregroundMuted`, `type.caption`. The title cannot be pressed and a screen reader skips it, because each chip label already carries the meaning. Each value is one chip: a `surface2` pill, 20 px high, that holds the word in `foregroundMuted` and the figure in `foreground` at weight 600 (`Session 90%`, `Week 30%`), both at `type.caption` (11 px), tabular. The row is 28 px high. The press target of each chip is 44 px high (`hitSlop`, 12 px above and below the 20 px chip).
- **Distinct from usage.** The dials show what is **left** (`59% left`). The thresholds show a percent **used** that triggers an action. Three things keep them apart: the window word in front of each figure (`Session`, `Week`), the place (the bottom row, away from the dials) and the size (caption, not the 12 px figure of a dial). The accessible label says the full rule: `claude: pauses at 98% session use (this provider). Press to change` and `claude: pauses at 98% weekly use (global). Press to change`. The text in parentheses is the source (14.3).
- **Auto switch.** One switch replaces the two-segment **Auto** / **Off** control at the top right (9.3). Section 15.1 gives its size, its word and its look. The off colour has a contrast of at least 3:1 against the card (`surface1`) (WCAG 1.4.11): `edgeOn(border, foreground, [surface1])` from `client/tint.ts`, with a test. The switch has `accessibilityRole="switch"`, `checked` (on is Auto), the name `<key> Auto`, and as its hint the label of the result of a press (`control.offLabel` when on, `control.autoLabel` when off). It is disabled while a pause request runs, as the segments are now. The behavior does not change: on runs **Auto** (it lifts the pauses of 9.3), off runs **Off** (it pauses the tile's own key). The switch redraws at once on a press (15.5).
- **Quota guard off** (`enabled: false` for the key). The figures use `foregroundMuted`, and the tooltip of the state indicator adds `No auto-pause` (15.3). The values stay editable.
- **Older engine.** A panel without `thresholds` (14.6) shows no threshold row. The card works as before.
- **No entry for the tile key.** A panel with `thresholds` but with no entry for the key of a tile (for example a tile that `providerTiles` shows for a pool outside the map) shows no threshold row on that tile, as for an older engine. The card does not open a back with no values or no source.

### 14.3 Back

The back has only the two sliders with their values and the actions. It has no header, no helper text and no message line. Marks show the source and the save state (14.5). The name of a mark is its tooltip (web) and its accessible name.

- **Size.** The back has the size of the front. It lies on the same box as the front (absolute, inset 0), so the flipped card keeps the width and the height of the front and never stretches its row. The back content fits in the smallest front that can flip (one dial row, a one-line status and the threshold row, about 188 px high): 152 px on wide and 164 px on compact. **Done** and **Cancel** stay at the bottom edge.
- **Two rows**, Session first. Each row has the label (`Session` or `Week`, 12/500), the source mark beside the label, and the value at the right (15/600, tabular). The value uses `accent` when it differs from the saved value. Under the row is the slider.
- **Source mark** (12 px glyph, `foregroundMuted`). The mark says that the value comes from another layer than the card key. Own value (the card key): no mark. Inherited (`from <base>`, a pool that uses its base key, or `global`: `quota.pausePercent` or `quota.weeklyAskPercent`, or the kit default): a dotted ring. Runtime override (`override · until 18:00`): a lock in `statusWarning`, and the slider is read-only.
- **Slider** (a new kit part, `PercentSlider`). Range 1 to 100, step 1. A 4 px track in `surface2`, filled up to the value in `accent`. A 20 px thumb on `surface0` with a 2 px `accent` ring. The slider is 28 px high on wide and 32 px high on compact, with a 44 px press target (`hitSlop`). A drag moves only its own value and its own figure. Keyboard (web): arrows ±1, PageUp and PageDown ±10, Home 1, End 100. Screen reader: the increment and decrement actions move ±5 (14.7). A disabled slider uses `foregroundMuted` for the fill and the ring.
- **Actions.** **Cancel** (quiet) and **Done** (accent) at the bottom right, 32 px high on wide and 36 px high on compact, with a 44 px press target. A state flag (14.5) can sit at the left of the same row. **Cancel** and Escape flip the card back and drop the edits. While a save runs, Escape does nothing, as **Cancel** does nothing (14.5). **Done** with no change flips the card back. **Done** with a change saves (14.5).
- **Independent cards.** Each card flips by itself. More than one card can show its back. A flip changes no other card.

### 14.4 Motion

| Trigger | Object | Purpose | Feel |
|---|---|---|---|
| Press on a threshold | The card turns 180° around its vertical axis to the back | Origin: the back comes from the value the user pressed | 480 ms, `Easing.bezier(0.3, 0.6, 0.2, 1)` |
| Cancel, Escape, Done | The card turns back to the front | Origin | 320 ms, `Easing.bezier(0.4, 0, 0.2, 1)` |
| Press on any button | Scale to `PRESS_SCALE` (0.97) | Feedback | `snap` (`Press`) |
| Press on the Auto switch | The thumb slides 16 px, the track color changes | Feedback | `snap` (229 ms), color 200 ms |
| Saved | A check mark (`statusSuccess`) shows after the changed figure for 1.6 s, then fades out in 200 ms | Feedback | opacity only |

- **Flip.** The card has a perspective of 900 px. Both faces use `backfaceVisibility: hidden`, and the back starts at `rotateY(180deg)`. The turn uses a timing animation and not the `glide` spring. A critically damped spring turns most of the 180° in the first 60 ms, so the card is edge-on almost at once and the turn does not read as a turn. With the curve above, the card is at about 60° after 60 ms, past edge-on after 120 ms, almost flat after 250 ms and at rest after 480 ms. The turn back is shorter (about 65% of the turn in) and eases in and out, because a flip that ends on the accelerating exit curve stops hard. Frames at 0, 60, 120, 250 and 480 ms are in the PR of #2681. These are new timing constants in `client/motion-tokens.ts` (`FLIP_IN`, `FLIP_OUT`). No new library.
- **Size.** The flip changes no size. The front sets the size of the card, and the back fills the same box (14.3). There is no height animation, and the other cards in the row do not move.
- **Interrupt.** A press during a turn starts the opposite turn from the current angle.
- **Reduced motion.** No turn. The front fades out and the back fades in over 150 ms in the same place. While a save runs, **Done** shows the word `Saving` (zh `保存中`) in place of the spinner, because a still spinner does not show that work runs.
- **Nothing else moves.** The other cards, the dials and the page do not animate. Nothing animates on mount or on a feed refresh.

### 14.5 Save states

Each state is a mark, not a sentence. The full text is the tooltip (web) and the accessible name of the mark.

| State | Back | Front |
|---|---|---|
| Edited | Changed figures in `accent`. | — |
| Saving | Both sliders and **Cancel** disabled. Escape does nothing. **Done** keeps its width and its focus: it is marked busy (`accessibilityState { disabled: true, busy: true }`, `aria-disabled` and `aria-busy` on web), not disabled, so focus stays on it. A press on it does nothing. **Done** shows only a 14 px spinner (accessible name `Saving`). Reduced motion: the word `Saving` in place of the spinner (14.4). | — |
| Saved | The card turns to the front. | The new figure, with the check mark of 14.4. The figure stays as a local overlay with the rules of `client/answered.ts`: it stays until a feed reports the saved value, and then for `SETTLED_GRACE_MS` more, or until `APPLIED_TTL_MS` ends. A feed with another value does not drop it, because a feed that started before the write still carries the old value. |
| Failed | The back stays open. The sliders keep their values. A 20 px red flag `!` (`statusDanger`) sits at the left of the actions, with the name `Not saved: <server message>`. **Done** turns red and reads **Retry**, and focus stays on it. The build announces the message itself: `AccessibilityInfo.announceForAccessibility` on native, and on web a live region (`role="alert"`) whose visually hidden text is the message. The `!` glyph is hidden from screen readers. | — |
| Legacy layout | Both sliders and **Done** disabled. An amber flag `!` (`statusWarning`) sits at the left of the actions, with the name `Run apm-flow migrate to change these here`. | Values show and can open the back. |
| Override on a key | That slider is disabled. Its source mark is the lock (14.3), with the name `override · until 18:00`. The other slider works. | The figure shows the override value. |

### 14.6 Data and write path

- **Read.** Each provider block of the engine panel gets an optional `thresholds` map. It has one entry for the base provider and one for each participating target (pool): `{ enabled, pausePercent, weeklyAskPercent, source: { pausePercent, weeklyAskPercent } }`, from `quotaSettingsFor` (`workflow/lib/engine/panel.mjs`, schema in `shared/panel.ts`). `source` is one of `own`, `base`, `global`, `kit` or `override`, with the name or the end time where it applies. A machine profile cannot set `quota` (its home is `settings`, `HOME_OF_TOP` in `shared/config-schema.mjs`), so `profile` is not a source. `quotaSettingsFor` reads only the merged config, so the engine takes the layer from the `sources` map of `resolveConfig` (`workflow/lib/config/resolve.mjs`), the map that `apm-flow config explain` reads. `providerTiles` passes the entry of the tile key to the card.
- **Write.** A new machine RPC `apm.machine.quota.set { provider, pausePercent?, weeklyAskPercent? }` (`shared/machine-rpc.ts`, `server/machine.ts`). It sends only the changed values. It writes `quota.providers.<card key>.<field>` at the top level of `settings.yml` with `editSettings` (`server/settings.mjs`), which holds the settings lock, checks the schema and replaces the file in one step. Then it nudges every repository engine and pushes the machine feed. A pool card writes only its pool key. A base card writes the base key. Pools without a value of their own continue to inherit it (the existing order).
- **Write layer.** The RPC writes only the top level of `settings.yml`, the home of `quota`. `apm-flow quota set` writes `quota.*` to the same file in the machine layout (`quotaSet` in `workflow/lib/cli/config.mjs`).
- **Known provider.** `settings.yml` is machine-wide, but each repository has its own effective config. The RPC accepts the provider when it is a known target (`resolveProvider`) in the effective config of at least one registered repository with a checkout (the list of `deps.repos()` in `server/machine.ts`). A pool that only one repository sets is therefore accepted.
- **Refusals.** The RPC refuses a provider that no registered repository knows, a name with `.`, a value that is not a whole number from 1 to 100, and the legacy per-repository layout (with a message that names `apm-flow migrate`). It writes nothing when it refuses.

### 14.7 Accessibility

- A threshold button has `accessibilityRole="button"`, the label of 14.2 and `aria-expanded` (true while its card shows the back).
- On the turn to the back, focus moves to the slider of the value that the user pressed. The card keeps which threshold button opened the back. On the turn back, focus returns to that button (`Week` when the user opened the back from `Week`). The hidden face is out of the accessibility tree (`importantForAccessibility="no-hide-descendants"` on native, `inert` on web).
- The slider has `accessibilityRole="adjustable"`, the label (`Session pause threshold` or `Week pause threshold`: the visible word plus a hidden part), `accessibilityValue` `{ min: 1, max: 100, now, text: "92%" }`, the increment and decrement actions (±5, so a change from 90 to 50 takes 8 swipes, not 40; the arrow keys stay ±1), and the name of the source mark as its hint (`this provider` when there is no mark).
- The back is a group labelled `<key> thresholds`. A failed save announces its message (14.5). **Done** keeps focus while it saves and after a failure (14.5).
- The Auto switch has `accessibilityRole="switch"` and `checked` (14.2).
- The check mark of a saved value has the label `Saved`.

### 14.8 Write layer

The card writes only the top level of `settings.yml`, as the plan says (14.6). The draft had a decision about a value that the active profile sets. That case cannot happen in the machine layout: the home of `quota` is `settings`, and the loader checks a machine profile with `validateHomeFile(…, { home: "profile" })` (`workflow/lib/config/resolve.mjs`), so `quota.*` in a machine profile is a config error. Only the legacy layout keeps `quota` in a profile, and the RPC refuses that layout.

### 14.9 Rejected

- *Threshold marks on the dial rings.* The rings show what is left, and a threshold is a percent used. A mark at 10% left for a 90% pause is correct but hard to read. It also adds a second meaning to a dense drawing.
- *A sheet or a popover for the sliders.* The issue asks for a flip of the card. A flip also keeps the user on the card that the values belong to.
- *A stepper* (as in 9.4.2). A range of 1 to 100 needs many presses. Arrows and PageUp or PageDown on the slider give the exact steps.
- *Save on release of the slider.* A drag would write the machine settings many times, with no way to cancel.
- *A combined chip `98 · 98%`.* Two numbers in one control do not say which is which.
- *Action words on the front (`Pause 90%`, `Alert 98%`).* They do not say which quota window a value is for. The window words `Session` and `Week` do.
- *A back that grows taller than the front.* The card stretched its row while it showed the back. The back now has only the sliders and the actions, so it fits the front.
- *A source line and a message line on the back.* Sentences made the back taller and slower to read. Marks with tooltips carry the same facts.
- *A write to the active profile.* A machine profile cannot hold `quota` (14.8). A write there would give every engine a config error.

### 14.10 Controls and build

New controls in the live map (`scripts/feature-map/map.mjs`): **Machine page › Threshold (Session or Week)**, **Machine page › Threshold slider (Session or Week)**, **Machine page › Save thresholds**, **Machine page › Cancel threshold edit** and **Machine page › Auto switch**. One component draws each Session and Week pair, so each pair has one name. **Auto switch** replaces the name **Machine page › Provider mode (Auto or Off)**. The other card parts keep their live names.

The build under #2681 (PR #2700) adds: the panel field and the RPC of 14.6 with tests (`test/machine.test.ts` with a pool that only one repository knows, `test/provider-tiles.test.ts` with a tile key that has no `thresholds` entry, the engine panel test), the front with the Auto switch and the back (`client/ProvidersPanel.tsx`, a new `client/QuotaThresholds.tsx`, `PercentSlider` in `client/kit.tsx`), the motion constants, the i18n strings (English and `zh-CN`), thresholds in `scripts/screenshots/machine-fixture.ts`, and the documents (`docs/board.md`, this section, `docs/configuration.md`, `workflow/spec/engine.md`, `workflow/spec/config.md`).

## 15. Provider card state indicator (issue #2876)

Status: **built** (#2876). The provider card on the Machine page (9.3, 14) shows its state with one indicator at the bottom right. The indicator has a state colour and a state shape. The long status line under the dials moves into a tooltip on that indicator. The Auto switch is smaller and shows its word. The dial centre always shows the session percent. This design replaces the status line and the running indicator of 9.3 and 14.2. Sources: `oil-ui` (visual) and `oil-motion-effect` (motion, 15.5). Prototype: [`provider-state.html`](design/provider-state.html) (`?lang=zh|en|both&theme=light|dark|both&tips=1&motion=reduce`). Each of the 12 states in 15.2 shows three times: wide (208 px), compact (168 px), and wide with an open tooltip. All figures in the prototype are fixture data.

### 15.1 Auto switch

- **Size.** The track is 18 px high (20 px today), with a 12 px thumb (16 px today). The width follows the word. The press target stays 44 px high (`hitSlop`).
- **Auto.** A filled green track (`autoSwitchColors(c).on`, 4.5:1 to the card). The word `Auto` (zh-CN `自动`) is on the left, at 11/600 in `onInk`. The thumb is on the right, also in `onInk`.
- **Off.** An outlined track: a 1 px edge in `autoSwitchColors(c).off` (3:1 to the card, as in 14.2) on the card colour. The thumb is on the left, in the same grey. The word `Off` (zh-CN `关闭`) is on the right, in `foregroundMuted`. Filled against outlined tells the two states apart also for a reader who cannot see green.
- **Behaviour and accessibility.** No change from 14.2: `accessibilityRole="switch"`, `checked` for Auto, the name `<key> Auto` and the result of a press as the hint. The word on the track is not a second label. A screen reader reads only the switch name and its checked state.
- **No slide.** The width of the track follows the word, so the two states have different widths. A press redraws the switch at once. The thumb does not slide (15.5).

### 15.2 State indicator

The indicator is one button at the right of the bottom row. Its feature map name is **Machine page › Provider state indicator** (`StateIndicator` in `client/ProvidersPanel.tsx`). It takes the place of the running mark of 14.2. `providerIndicator` in `client/engine-text.ts` gives its colour, count, tooltip text and label. It is a mark of about 8 px in a state colour and a state shape inside a 16 px box. An optional count (11/500, tabular, `foreground`) follows the mark. The bottom row keeps the indicator at the right of the last line of threshold chips. On a narrow card the chips wrap inside their own box, and the indicator stays on the same line as the last chip.

| Colour | Shape | Count | State |
|---|---|---|---|
| Green (`statusSuccess`) | Circle, 8 px | Runs on the provider, when more than 0 | Auto, quota available |
| Yellow (`statusWarning`) | Diamond: a 7 px square turned 45° | Runs that wait for quota, when more than 0 | Auto, quota pause: the session threshold, the weekly threshold, or a recovery check |
| Red (`statusDanger`) | Square, 8 px, 2 px corners | Runs that wait for quota, when more than 0 | Auto, quota wall: the provider refused work (`status.available` is false and no pause holds) |
| Grey (`autoSwitchColors(c).off`) | Bar, 8 × 3 px | Runs on the provider, when more than 0 | The provider takes no new work: Off, or not in the active profile |
| The colour of the state | The outline of the same shape (2 px edge, 1 px for the bar) | as above | The usage of the provider is unknown, or the quota read failed |

- **Shape.** Each state has its own shape, so the state does not depend on colour alone (WCAG 1.4.1). A reader who cannot tell green from red still tells the circle from the square.
- **Precedence.** More than one case can hold at the same time. The first case in this order wins: Off, not in the active profile, recovery check, quota pause, quota wall, green. The winning case gives the colour, the shape, the state line and the count. Hollow adds to any case. The fact lines show every fact that holds, except a reset time, which comes from the winning case only. Example: a provider is not in the active profile and has a quota pause. It shows the grey bar and `Auto · Not in profile`, because the engine gives it no work in this repository.
- **Arc.** A turning 3/4 arc in the state colour goes around the mark while one or more runs run on the provider, in every colour. A pause stops only new work, so runs can still run on a yellow, red or grey provider (for example Off with drain).
- **Count.** Green and grey count the runs on the provider. Yellow and red count the runs that wait for quota, because that is the number the reader needs while quota is short. The tooltip gives both numbers when both are more than 0.

The colours are graphics, not text, so each colour has at least 3:1 to the card (WCAG 1.4.11). The board moves each colour towards `foreground` until it reads at 3:1 on `surface1` (`edgeOn` in `client/tint.ts`). In light, the prototype moves the yellow to `#c26a05` for this reason.

The 12 rows of the issue map as follows. Rows 6, 9, 10, 11 and 12 are design decisions.

| # | Case | Indicator | Reason |
|---|---|---|---|
| 1 | Auto, quota OK, runs | Green, turning arc, run count | |
| 2 | Auto, quota OK, no run | Green dot | |
| 3 | Auto, session window at `pausePercent` | Yellow, waiting count | |
| 4 | Auto, weekly window at the weekly threshold | Yellow, waiting count | |
| 5 | Auto, provider reports no quota | Red, waiting count | |
| 6 | Auto, recovery probe | Yellow | The engine holds the provider and tests it. This is a wait, not a refusal. Red stays for the one state where the provider said no. |
| 7 | Off, no expiry | Grey | |
| 8 | Off, with an expiry | Grey | |
| 9 | Pool tile that inherits the base pause | The colour of the base state (grey when the base is Off) | The pool takes work only when its base does. The tooltip names the base. |
| 10 | Usage unknown or quota read error | The colour and shape of the state, hollow | The engine state is known. Only the quota figures are not known. A hollow mark says "figures missing" and keeps the state colour and shape. |
| 11 | Provider not in the active profile | Grey | Grey means "takes no new work". The switch still shows Auto, and the tooltip says why the provider takes no work. |
| 12 | Quota guard off | The colour of the state | The guard changes no state. The tooltip adds `No auto-pause`, and the threshold figures use `foregroundMuted` (14.2). |

**Count of runs that wait for quota.** The count uses a new optional field `waiting` on each provider block: a list of `{ run, provider }` entries. The engine panel fills it (`providers` in `workflow/lib/engine/panel.mjs`). It lists the runs in state `suspended` for that provider, and each refused bound implementer whose pinned provider cannot take work (`queue:#<issue>`). The field is read-only: it changes no admission. `shared/machine.mjs` merges the lists of all repositories. It removes an entry that the same repository reports twice, in the same way as `running`. A pool tile counts only the entries for its own key or for its base (`providerTiles`). A panel from an older engine has no `waiting` field. Then yellow and red show no count.

### 15.3 Tooltip

- **Press.** A press on the indicator opens the tooltip and pins it. A press also pins a tooltip that a hover opened. A press on a pinned tooltip, a press outside the indicator and the tooltip, or Escape closes it. Focus stays on the indicator. After Escape, focus returns to the indicator.
- **Hover.** A mouse hover also opens the tooltip. A touch tap sends no hover, so a tap opens the tooltip only through the press. A hover tooltip stays open while the mouse is on the indicator or on the tooltip. Then the reader can move the mouse onto a long reason (WCAG 1.4.13). It closes 150 ms after the mouse leaves both. A pinned tooltip does not close on a mouse leave.
- **One at a time.** Only one tooltip on the page is open at a time.
- **Place and look.** The tooltip sits inside the card, right above the indicator, aligned to the right edge of the indicator, with an arrow to the indicator. It can cover the threshold chips while it is open. Its maximum width is the width of the bottom row. Light theme: background `#27272a`, text `#fafafa`. Dark theme: background `#3f3f46`, text `#fafafa`. Text `type.meta` (12/16), padding 6 px by 8 px, corner 6 px.
- **Text.** The first line is the state in bold. Each fact after it has its own line. The tooltip has no line that repeats a figure of the dials. The engine writes the pause reason. The tooltip shows it as it is, in the language of the engine. Times use the board time zone (`whenText`).

| State line | en | zh-CN |
|---|---|---|
| Auto, no pause | `Auto · Normal` | `自动 · 正常` |
| Session threshold pause | `Auto · Quota pause` | `自动 · 额度暂停` |
| Weekly threshold pause | `Auto · Weekly threshold pause` | `自动 · 周门限暂停` |
| Quota wall | `Auto · Quota wall` | `自动 · 撞额度墙` |
| Recovery probe | `Auto · Recovery check` | `自动 · 恢复检查` |
| Usage unknown or read error | `Auto · Quota unknown` | `自动 · 额度未知` |
| Not in the active profile | `Auto · Not in profile` | `自动 · 不在配置中` |
| Off, no expiry | `Off` | `关闭` |
| Off, with an expiry | `Off until 21:00` | `关闭至 21:00` |

| Fact line, in this order when present | en | zh-CN |
|---|---|---|
| Base of a pool tile that inherits a pause | `From agy` | `来自 agy` |
| Pause reason | `Reason: <reason>` | `原因：<reason>` |
| Reset of a quota pause or a quota wall | `Resets 18:00` | `18:00 重置` |
| Runs on the provider | `2 runs` | `2 个运行` |
| Runs that wait for quota | `1 run waits for quota` | `1 个运行等待额度` |
| Probe run | `Probe run #2841` | `检查运行 #2841` |
| Quota read error | `Quota read failed: <error>` | `额度读取失败：<error>` |
| Quota guard off | `No auto-pause` | `不自动暂停` |

- **Weekly or session pause.** A quota pause is a weekly threshold pause when its reset is the same instant as the reset of the weekly window (`sameInstant`). Otherwise it is a session pause.

### 15.4 Dial and speed gauge

Each gauge has two lines under it, so the two faces have the same height. The dial lines give weekly facts. The speed gauge lines give session facts. The maintainer set this layout on the issue.

| Face | Centre | Line 1 | Line 2 |
|---|---|---|---|
| Dial (left) | Session percent left | `Week 45%` (zh-CN `周 45%`) | Weekly reset countdown: `↻ 5d 18h` |
| Speed gauge (right) | Session speed (`18%/h`) | Exhaustion estimate: `Empty in 3h` (zh-CN `预计 3h 用完`) | Session reset countdown: `↻ 2h 10m` |

- **Dial centre.** The centre always shows the percent left of the session window, with no word. A dial with no session window shows `–` in the centre.
- **Dial line 1.** The weekly percent left with its word. A bare `Week` or `周` never shows. The colour follows the weekly ring: `foreground`, amber text when the ring is amber, `statusDanger` when it is red.
- **Dial line 2.** The time to the reset of the weekly window, in `foregroundMuted`. The line does not show when the weekly window has no reset time.
- **Speed line 1.** The exhaustion estimate (`exhaustionEstimate`, the same source as today), in `foreground`. The estimate uses one unit, rounded down: whole days from 1 day, whole hours from 1 h, else whole minutes (at least 1 min). When the speed is above zero and the window resets before it runs out, the estimate is null. Then the line reads `Lasts to reset` (zh-CN `撑到重置`). This text is a design decision. When the speed is zero or unknown, the line reads `No speed` (zh-CN `暂无速度`) in `foregroundMuted`, and the gauge shows `–`. The gauge never shows `0%/h`.
- **Speed line 2.** The time to the reset of the session window, in `foregroundMuted`. The line does not show when the session window has no reset time. Today the dial shows the reset of its centre ring. With this design, the dial shows only the weekly reset.
- **No absolute speed.** The card shows no token/h figure. The quota data has no token counts.
- **Fable row.** On a Claude card, the Fable row (`fable: 62%`) stays as a third line under the dial. It is the only face with three lines.
- **No word "left".** The card shows no `left` and no `剩余`: not under the dial, not in the Fable row and not in the status text. The dial keeps its accessible label (`dialLabel`), which still says `left`, because that label is not visible text.
- **Unknown usage.** The grey dial shows `–` and one line `Unknown` (zh-CN `用量未知`). The speed gauge shows `–` and `No speed`. Neither face has a reset line.
- **Width.** Each face is at least 64 px wide and grows with its longest line. On a 168 px compact card, the two faces stay side by side for every row of 15.2.

### 15.5 Motion

| Trigger | Object | Purpose | Feel |
|---|---|---|---|
| One or more runs on the provider | The arc around the mark, in every colour | Shows work in progress | One turn in 1200 ms, linear, no end (the `RunningMark` loop of 14.2) |
| Tooltip opens | The tooltip | Connects the text to the indicator | Opacity and a 2 px rise from the indicator side, 120 ms, ease-out |
| Tooltip closes | The tooltip | Clears the card | The reverse, 80 ms, ease-in |
| Switch press | The switch | Confirms the new mode | None: the switch redraws at once, because its width follows the word (15.1) |

Reduced motion: the arc stops and stays still, and the tooltip shows and hides at once. Only a card with running runs has a turning arc, so a page shows one loop for each busy provider.

### 15.6 Accessibility

- The indicator has `accessibilityRole="button"`, `aria-expanded` and a label that says the state and its facts in words: `codex state: Auto, Quota pause, Resets 18:00, 1 run waits for quota` (zh-CN `codex 状态：自动，额度暂停，18:00 重置，1 个运行等待额度`). The label is the one accessible source of the facts. A screen reader user gets the full text without an open tooltip, and hears each fact once.
- The tooltip repeats the label for the eye only. It is always hidden from assistive technology (`aria-hidden`), and the indicator has no `aria-describedby`. The closed tooltip stays in the tree and takes no press, so its close can fade out.
- The press target of the indicator is 44 px high (`hitSlop`).
- The switch and the threshold chips keep their labels and hints (14.2, 14.7).

### 15.7 Rejected

- *Keep the status line and add the indicator.* The status line wraps on a 208 px card (`Off · paused codex from machine decision` takes 2 lines). The issue asks to remove it.
- *A red indicator for the recovery probe.* Red then means two things: the provider refused work, and the engine tests the provider.
- *A warning mark on the dial for a quota read error.* The dial already shows `–`. The state indicator is the one place the reader looks for state.
- *A count of waiting runs on green.* A green provider takes work, so no run waits for its quota.
