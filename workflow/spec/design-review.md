# Design review: inline UI comparisons and Figma Capture

`Design` mode requires a design draft on a draft PR (`PendingDesign`, marker `<!-- apm:design-review -->`) before implementation ([states.md](states.md)). The maintainer reviews the draft from the rendered PR description on GitHub without checking out the branch and, when Figma is configured, inspects the captured UI in Figma Design.

## 1. Acceptance requirements

These rules apply to the **first design review and every revision** of a design draft. The design agent must satisfy them before handing back `design-review` (the engine publisher adds `<!-- apm:design-review -->`). The maintainer verifies them before accepting the draft.

1. **Inline Before and After screenshots.** Embed labeled **Before** (current UI) and **After** (proposal) screenshots in the draft PR description, side by side or stacked. When the repository keeps a UI feature map (in APM: `docs/board-feature-map.md`), caption each image with the map's `View › Name` labels for the views and controls shown. Cover the same views and states (for example, empty, loading, error, populated) at comparable viewport sizes. Name the commit in the description (`Screenshots at <short sha>`). Retake the After screenshots on every revision that changes the UI and update the PR description itself; screenshots posted only in a reply comment do not count.
2. **Hosted on `pr-assets`, not in the PR diff.** Commit review screenshots to the `pr-assets` branch under `pr-<PR number>/` and embed them by URL (section 2). Never commit review-only screenshots to the PR branch. Prefix each filename with the commit SHA it shows (`<short sha>-after-tasks.png`) so revisions do not overwrite earlier reviews. Maintainer-uploaded GitHub attachments (`https://github.com/user-attachments/…`, or legacy `https://user-images.githubusercontent.com/` and `https://private-user-images.githubusercontent.com/`) are also valid. The PR diff must add no screenshot files solely for review (images shipped by the change itself, such as documentation figures, are exempt). Keep local captures untracked and delete them when the run ends.
3. **Figma file from the free HTML path.** When the Figma MCP server is configured, build a Figma file from the After UI using the free path in section 3 (`generate_figma_design` when available, otherwise `send_code_to_figma` on the renderer's built page). Place the file or frame link next to the comparison in the PR description and refresh it on every revision. Do not use generative tools or read-metered tools.
4. **Recorded fallback.** `Capture: none` is allowed only when Figma is not configured, or when the free HTML path was attempted and failed. State the path tried and the failure reason in one line: `Capture: none. <path tried> failed: <reason>` or `Capture: none. Figma not set up (<what is missing>)`. A missing `generate_figma_design` tool is not a valid reason; use the HTML import path instead (a static HTML prototype in the diff is an import source, section 3). Invalid example: `Capture: none. I did not make a Figma link` (no path tried, no failure). `apm-flow artifacts --design <pr|--body-file f>` checks the line (a Figma URL, or `none` with a path tried or a "not set up" reason) and exits 1 on a missing or invalid one; `apm-flow work handback` runs the same check whenever the body has a `Capture:` line. The draft remains reviewable from the inline screenshots.
5. **Design skill.** The design agent loads the configured, installed `designSkills.primary` before its first edit and names the skill it used in the `<!-- apm:design-review -->` comment, or the reason there was none ([config.md](config.md)). A configured, installed primary that the runs did not load is a blocking issue for the verifier.
6. **Reviewer check.** Before converting the draft to Ready for review, verify the rendered PR description on GitHub: all images render, Before and After match in views, states, and viewport size, After reflects the current proposal, the diff adds no screenshot files for review, and the Figma link or recorded fallback reason is present. A design report routes directly to the maintainer ([report.md](report.md)); a verifier assigned to a design draft enforces these same checks and fails the PR if any item is missing.

7. **Only the maintainer accepts.** Converting the draft to Ready for review is the only acceptance ([states.md](states.md)). No agent or bot comment counts as acceptance and none reads like it: a comment by an agent or bot on a `PendingDesign` draft never uses approval words (`LGTM`, `approved`, `no change requested`) and ends with the sentence "The design still waits for the maintainer: convert the draft to Ready for review to accept." A draft that waits more than 1 hour raises a `design-wait` fact in the watch ([supervisor.md](supervisor.md#3-the-watch)), and the supervisor tells the maintainer. The board shows the draft as a PR card in For you › Needs you.

8. **After the accept, no more `design-review`.** When the PR is no longer a draft, the design is accepted. The engine refuses a `design-review` report from the implementer for that PR and asks again. The implementer implements the accepted design on the same PR and then hands back `awaiting-approval`. A design-only issue with no code left hands back `awaiting-approval` at once, and its PR body ends with `Closes #<n>`. When the accepted design still asks for implementation that this PR does not do, the PR body ends with `Refs #<n>` and names the design section that lists that work. The engine then does not close the issue when it merges the PR: it moves the issue to `Ready` and a planner plans the work that is left ([states.md](states.md#13-a-merged-stage-outside-the-closing-path), [merge.md](merge.md)). The publisher then moves a PR and issue that still carry `PendingDesign` to `PendingReview` ([states.md](states.md)).

### Names for proposed controls

Use the live feature map names for existing controls. For a new control, add its `View › Name` to `PROPOSED` in `scripts/feature-map/map.mjs`, with the design issue and the implementation issue. Regenerate the map. The renderer puts each proposal in its own section, out of the live site counts and checks. When the client adds the control, move its name to the live map and remove it from `PROPOSED`. `test/board-feature-map.test.mjs` fails while a name is both live and proposed.

For example, #2059 proposed Follow-up for #2063, whose controls now live in [board-feature-map.md](../../docs/board-feature-map.md#follow-up). Only the maintainer can accept the design by converting the draft to Ready for review.

## 2. Hosting screenshots

GitHub's attachment upload (`gh pr edit --attach`, `gh pr create --attach`) rejects GitHub App installation tokens with HTTP 404, which `gh` reports as "attaching files requires write access to the repository" regardless of App permissions ([cli/cli issue #14309](https://github.com/cli/cli/issues/14309)). Agents operating under `identity: app` therefore host screenshots on the `pr-assets` branch after opening the draft PR.

Write screenshots under `<worktree>/.apm/tmp/` (git-excluded, no extra permission required), then push them with:

```sh
apm-flow pr-assets push <n> .apm/tmp/<short sha>-before-tasks.png .apm/tmp/<short sha>-after-tasks.png
```

`apm-flow pr-assets push` (code: `pushPrAssets`, `slugOfUrl` in [`workflow/lib/prassets.mjs`](../lib/prassets.mjs)) uses a temporary clone, copies the files into `pr-<n>/`, commits them as `[<agent>] Screenshots for PR #<n>`, pushes to `pr-assets` (creating the branch on first use, and fetching and retrying on concurrent pushes), and prints the embeddable `?raw=true` URLs. The fetch and the push run in the worktree folder with `--git-dir` of the clone. Thus the gh and git identity wrappers use the identity of this repository ([bot identity](../../docs/bot-identity.md)). A failed fetch or push shows all lines of the git error, so the cause from the wrapper is not lost. Do not write custom `mktemp`/`rm -rf` scripts.

- `pr-assets push` accepts only image files: png, jpg, jpeg, gif, webp and svg. It checks the extension and the leading bytes of each file. It refuses a file whose real path is outside the current worktree (`.apm/tmp/` is inside it). It reads each file once and pushes the bytes it checked. It refuses a file that holds private information, such as a private-key header. An error names the category only, never the path.
- To compress PNG files, install `oxipng` and put it on the command search path
  (`PATH`). The tool is optional. Without it, the command pushes the original files.
  `apm-flow doctor` shows the warning `tools.oxipng` when the repository uses
  screenshots and `oxipng` is missing. The command checks all inputs first. It then runs lossless compression
  once per PNG before the first push. It prints the original and selected byte
  counts on stderr. Stdout contains the URLs.
- The command uses a smaller PNG only if it passes the image, dimension and
  privacy checks. It keeps the original if the tool fails, takes more than
  15 seconds, or returns an invalid, unsafe, interlaced or larger file. If the tool is
  missing, the command warns once and uploads the original PNG files.
  Check the visible text for private information before upload.
- `pr-assets` stores screenshots only, shares no history with the default branch, is never merged, and needs no PR. Never force-push `pr-assets`, never modify another PR's folder, and keep folders after merge so closed PRs continue to render.
- Embed each file as `https://github.com/<owner>/<repo>/blob/pr-assets/pr-<n>/<file>?raw=true`. This URL renders in both public and private repositories (`raw.githubusercontent.com` does not render in private repositories). Update the PR body with `gh pr create --body-file <file>` or `gh api -X PATCH repos/<owner>/<repo>/pulls/<n> -F body=@<file>`.
- If the push fails (for example, missing write access), block with `needs-user` ("push access is needed for the pr-assets branch") instead of committing images to the PR branch.

Example PR description layout:

```markdown
## Design comparison

| View and state | Before | After |
|---|---|---|
| Tasks board, populated, 1280x800 | ![Before: tasks board](https://github.com/<owner>/<repo>/blob/pr-assets/pr-<n>/<short sha>-before-tasks.png?raw=true) | ![After: tasks board](https://github.com/<owner>/<repo>/blob/pr-assets/pr-<n>/<short sha>-after-tasks.png?raw=true) |
| Tasks board, empty, 390x844 | ![Before: empty board, phone](https://github.com/<owner>/<repo>/blob/pr-assets/pr-<n>/<short sha>-before-empty.png?raw=true) | ![After: empty board, phone](https://github.com/<owner>/<repo>/blob/pr-assets/pr-<n>/<short sha>-after-empty.png?raw=true) |

Screenshots at <short sha>.

## Figma

Capture: https://www.figma.com/design/<file-key>/<name>?node-id=<node-id>
<!-- or, when there is none: -->
Capture: none. <path tried and why it failed, e.g. "HTML import (send_code_to_figma) of the kept build failed: <error>", or "Figma MCP server not set up on this machine">; review from the screenshots above.
```

## 3. Figma MCP server and the free HTML path

Figma MCP server setup is recommended, not required. Configure it in each user's MCP client (Claude Code, Codex, and others), not in `.github/apm.yml`. Setup instructions live in the [Figma guide](../../docs/figma-design-review.md). Figma's own documentation is authoritative; the details below were verified in December 2026 except where marked unverified. Sources: [Figma MCP setup guide](https://help.figma.com/hc/en-us/articles/32132100833559-Get-started-with-the-Figma-MCP-server), [Code to canvas](https://developers.figma.com/docs/figma-mcp-server/code-to-canvas/), [Figma MCP FAQs](https://help.figma.com/hc/en-us/articles/39252411778583).

- **Figma AI credits.** Only generative tools spend AI credits: `generate_image`, and `send_prompt` when the Figma Make agent creates or modifies code. Design review must not call them.
- **MCP rate limits.** Rate limits cap read-metered tool calls per seat and plan (`get_design_context` and similar read tools). Write tools are exempt (`add_code_connect_map`, `create_new_file`, `generate_figma_design`, `send_feedback`, `whoami`). View and Collab seats have up to 20 metered calls per month.
- **`send_code_to_figma`.** Imports a local project archive (`.zip`, `.tar.gz`, or `.tgz`) into Figma as a Make file or code layer (remote server only; in a Design file it creates a code layer). According to Figma's [rate limits page](https://developers.figma.com/docs/figma-mcp-server/rate-limits-access/) (checked December 2026), the first upload spends no AI credits, whereas later prompts and changes do. Therefore, every revision must perform a fresh import of the new build; never prompt Figma to edit an existing layer. **Unverified:** Figma's documentation does not state whether `send_code_to_figma` counts toward MCP rate limits or whether a prompt is required. Figma also lists `html_to_figma`, which this workflow does not use.
- **Allowed tools:** `whoami`, `generate_figma_design`, `send_code_to_figma`, and creating a file. **Forbidden tools:** generative tools (`generate_image`, `send_prompt`) and read-metered tools (`get_design_context`, `get_screenshot`, `get_metadata`, `get_variable_defs`, and similar). Always check the tool description in the MCP client; do not call any tool that spends AI credits or is read-metered.
- **Procedure (in order).** Requires the remote Figma server (`https://mcp.figma.com/mcp`; the desktop server does not provide Code to canvas), a signed-in account (`whoami`), an editable Design file (Full seat outside drafts) or a new file in drafts, and Chrome for the renderer.
  1. **Capture.** If the server exposes `generate_figma_design` and `whoami` shows a plan with Code to canvas (Starter, Professional, Education, Organization, or Enterprise), capture the running After UI into Design frames.
  2. **HTML import.** Otherwise, import an HTML source with `send_code_to_figma` as a code layer into the Design file (specify "code layer" in the tool prompt). There are two sources:
     - **The renderer's kept build** (a change to `client/`): `APM_KEEP_BUILD=1 npm run screenshots -- --out .apm/tmp/after …` writes `.apm/tmp/shots-build-*/index.html` (or `agents.html` for the `agents` view) and its bundle (`app.js`, `agents.js`). Archive the HTML and bundle.
     - **A static HTML prototype in the diff** (for example `docs/design/*.html`, a change with no `client/` code): copy the file and the local assets it references under `.apm/tmp/`, archive that folder as `.tgz`, and import the archive.
  3. **Link.** Copy the frame or layer link (**Copy link to selection**, `https://www.figma.com/design/<file-key>/…?node-id=…`) into the PR description. Delete the kept build and local screenshots when the run ends. Captured layers are flat and unlinked from team libraries; they supplement but do not replace the inline screenshots.

Use `Capture: none` only when both steps were attempted and failed, or Figma is not configured (section 1, item 4). Tool names are controlled by Figma; follow Figma's documentation if they change.

## 4. Screenshots of an implemented UI change

The screenshot hosting and embedding rules in sections 1 and 2 also apply to any PR that modifies `client/`, not only design drafts.

Because agents cannot open the Paseo plugin directly, the repository includes a headless renderer (`scripts/screenshots/`):

```sh
npm run screenshots [-- --out <dir> --views tasks,reviews,apm,stats,docs,stats-checkout,apm-config,settings,settings-about,settings-live,request,in-flight,recently-merged,review-sheet,review-sheet-confirm,review-sheet-approved --sizes wide,phone --themes light,dark --scenarios loading,empty,error,onboarding,signedout,docs-nocheckout,docs-empty --lang <tag> --motion reduce --frames press,view,sheet,move,count,settings --ref <git ref>]
```

- The renderer bundles `client/` with `esbuild` and `react-native-web`, substitutes Paseo-injected RPC data and UI components with fixtures under `scripts/screenshots/`, and captures screenshots in Chrome (`CHROME_PATH` overrides the browser path).
- `--scenarios` renders non-happy states instead of the default happy path. The `review-sheet*` views open the review sheet of a PR with a long summary, after pressing Approve once, and immediately after confirming.
- The sizes `sheet-300`, `sheet-375`, `sheet-600` and `sheet-720` are for the `review-sheet*` views. Each one opens a wide window that is not compact. It then sets the width of the dialog to 300, 375, 600 or 720 px, because the dialog stops at 560 px otherwise. The run prints the width that the dialog got. Use them with `--ref` for Before images and with the current tree for After images. A footer that follows its own width then shows one layout for each sheet width, with the same window settings.
- A `review-sheet*` view fails the run when no sheet opens, so a picture never shows the page behind a sheet that did not open. In a compact window the run first picks the `PRs` filter of Needs you, to bring the first PR card into reach.
- The `in-flight` and `recently-merged` views show `For you › In flight` and `For you › Recently merged`. Each one opens For you on a fresh page, expands the section if it is collapsed and scrolls the section header to the top. The run fails when the section, its collapse control or its first row is not on the page. The `--ref` run renders both views, because the base client has both sections. The `in-flight` shot shows the stage chip of each row. The `recently-merged` shot shows the Follow-up action and the pager. The `review-sheet` shot shows the sheet actions. The default `--views` list does not include these three views: name them in `--views`. In a compact window the `review-sheet*` views read the label of the `PRs` filter from the catalog, so `--lang` works on a phone.
- The `docs` view opens the Docs tab ([design.md](../../docs/design.md) section 11) on fixture file lists and texts. On a wide screen the first file is open. For a file on a phone, add `--open "Open README"`. The scenarios `docs-nocheckout` and `docs-empty` render its No checkout and No Markdown files states. `loading` and `error` also cover Docs. The renderer replaces the host `Markdown` with the source text, so a screenshot judges layout, not Markdown rendering.
- The `request` view opens the New request sheet. `settings` opens Settings, `settings-about` opens About and `settings-live` opens the Live updates flow, both from Settings. `apm-config` opens the APM configuration page from the APM view. `stats-checkout` opens the Stats view with the checkout editor open. Against a `--ref` that predates the two, each falls back to where the same thing was before (the APM pane of Settings, the Agent statistics group), so the Before and After images show one subject.
- `--lang <tag>` sets the board language before the first render in both the main harness (views, sidebar, frames and the `apm.preferences.get` fixture) and the Agents harness (`agents.html`). The tag must be a canonical BCP 47 tag (for example `zh-CN`); a non-canonical tag exits with code 1. Without `--lang`, the shots render in English.
- `--motion reduce` opens every page with the system reduce-motion setting on, the setting `useReduceMotion` reads. Translate and scale must land at once and only fades remain.
- `--frames <names>` records one interaction as numbered frames about 40 ms apart (`<name>-<size>-<theme>-<NN>.png` and a `-frames.json` with the time of each frame) instead of one picture per view: `press`, `view` (`--from` and `--to` name the tabs), `sheet` (open and Escape), `move` (the Move sheet), `count` (answering a decision changes the Reviews count, wide only) and `settings`. A move and an answered decision take a 600 ms round trip and then stay applied in the fixtures (new data objects, so only a refetch or a pushed event shows them). With `--motion reduce` the one-picture files get a `-reduce` suffix, as the frames do. An unknown `--motion` or `--frames` value exits 1. Combine `--motion reduce` with `--frames` for the reduce-motion evidence.
- The sheet in the screenshot build is a stand-in on the theme colors with a dialog role, Escape to close, and a short fade and rise (fade only under reduce motion). It shows what the plugin sends to the host, not how the Paseo host sheet moves; check that on a device.
- `--ref origin/main` renders the `client/` and `shared/` code from that ref using the current checkout's script and fixtures, producing Before screenshots without a second checkout. The `agents` view is the exception: it uses the ref's own `client/`, `shared/` and `scripts/screenshots/` (see the `agents` item below).
- The implementer captures Before and After screenshots, hosts them on `pr-assets` (section 2), and embeds them as **Before** and **After** in the PR body. The verifier fails a UI PR that lacks them.
- A motion requirement for a UI change comes from the matching `verification` entries of the repository config. The entry applies to a design draft in the same way as to a code PR. `apm-flow artifacts` checks it, and the verifier counts a missing part as blocking.
- Icons and the Paseo sheet frame are approximations; screenshots judge layout, spacing, color, and states rather than host chrome. Add fixtures in the same PR if a view lacks them.
- The `agents` view renders the Agents tab prototype ([design.md](../../docs/design.md) section 10) from its own page (`--views agents --states live,engine,crowded,many,empty,loading,error,history,history-invalid,lite`, all by default), producing `agents-<state>-<size>.png`. The state `lite` shows the Lite mode of the tab (the Runs panel alone). The states `history` and `history-invalid` show the Issue history footer: `history` opens the task brief of issue 219, and `history-invalid` shows the error for the value `0`. It uses a single built-in theme (`--themes` does not apply). Each shot waits until the line has settled (`scripts/screenshots/settle.mjs`: three equal readings of the labelled elements in a row), so two runs of the same tree give the same crate places. Only the bob of a robot can differ. With `--ref` (also for `--frames agents`), the page builds from the ref's own `client/`, `shared/` and `scripts/screenshots/` (harness, fixtures and shims), because the fixtures of this checkout follow this checkout's client types. A `--states` value that the ref does not know stops the run with exit code 1. The message names the unknown states and the states that the ref knows. The default list skips the states that the ref does not know and prints one line for them. A ref with no `agents-harness.tsx` stops the run with exit code 1.
