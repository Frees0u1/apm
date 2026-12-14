# Design review: inline UI comparisons and Figma Capture

`Design` mode puts a design draft on a draft PR (`PendingDesign`, marker `<!-- apm:design-review -->`) before implementation ([states.md](states.md)). The maintainer reviews the design from the rendered draft PR description, without checking anything out, and, when Figma is set up, inspects the captured UI in Figma Design.

## 1. Acceptance requirements

These hold for the **first design review and every revision** of a design draft. The design agent meets them before posting `apm:design-review`; the maintainer checks them before accepting the design.

1. **Before and After, inline.** The draft PR description embeds labeled **Before** (the current UI) and **After** (the proposal) screenshots, side by side or one after the other. Where the repository keeps a feature map of its UI (APM: `docs/board-feature-map.md`), each image is captioned with the map's names (`View › Name`) of the views and controls it shows. Both cover the same views and states (for example empty, loading, error, populated) at comparable viewport sizes, and the After images show the current proposal: the description names the commit they were taken at (`Screenshots at <short sha>`), and a revision that changes the UI retakes them. A revision updates the description itself; new screenshots only in a reply comment do not count.
2. **Hosted on the `pr-assets` branch, not files in the diff.** The screenshots are committed to the repository's `pr-assets` branch (never the PR's own branch) under `pr-<PR number>/` and embedded by URL, so they render inline in the description (section 2). Each file name starts with the commit it shows (`<short sha>-after-tasks.png`), so a revision never overwrites what an earlier review saw. GitHub attachments a maintainer uploaded in the web editor (`https://github.com/user-attachments/…`; older: `https://user-images.githubusercontent.com/` or `https://private-user-images.githubusercontent.com/`) count too. The PR diff adds no screenshot files solely for review. Keep local captures untracked and delete them when the run ends. Images the change itself ships (documentation figures, for example) are not review-only.
3. **Figma file from the free HTML path.** When the Figma MCP server is set up, the design agent builds a Figma file from the After UI by the free path in section 3 (Capture when `generate_figma_design` is listed, otherwise the `send_code_to_figma` import of the renderer's page) and puts the file or frame link in the description, next to the comparison, refreshed on every revision. It never uses a generative tool or a read-metered tool for this.
4. **Recorded fallback.** `Capture: none` is allowed only when Figma is not set up, or when the free HTML path was tried and failed. The description says so in one line that names the path tried and why it failed. A missing `generate_figma_design` is not a reason: the HTML import is the path then. The draft stays reviewable from the inline screenshots.
5. **Reviewer check.** Before accepting (converting the draft to Ready for review), the reviewer reads the rendered description on GitHub: both images render, they match in views, states and viewport size, they show the current proposal, the diff adds no review-only screenshot files, and the Figma link or the recorded reason is there. A design report goes straight to the maintainer ([report.md](report.md)); a verifier sent to a design draft checks the same and fails it when one is missing.

## 2. Hosting the screenshots

GitHub's attachment upload (`gh pr edit --attach`, `gh pr create --attach`) refuses GitHub App installation tokens: it answers 404, which `gh` reports as "attaching files requires write access to the repository", however many permissions the App has ([cli/cli issue #14309](https://github.com/cli/cli/issues/14309)). Agents that write as a GitHub App (`identity: app`) therefore cannot attach, but every agent can push a branch. So agents put the screenshots on the `pr-assets` branch, after the draft PR exists (its number names the folder):

Write the images under `<worktree>/.apm/tmp/` (git-excluded, no permission asked), then push them with one command:

```sh
apm-flow pr-assets push <n> .apm/tmp/<short sha>-before-tasks.png .apm/tmp/<short sha>-after-tasks.png
```

It works in its own temporary clone, copies the files into `pr-<n>/`, commits as `[<agent>] Screenshots for PR #<n>`, pushes to `pr-assets` (creating it the first time, fetching again and retrying when another agent pushed first) and prints the embeddable `?raw=true` URLs. Never write a `mktemp`/`rm -rf` script of your own.

- `pr-assets` holds only screenshots, shares no history with the default branch, is never merged and needs no PR. Never force-push it or touch another PR's folder, and leave folders in place after a merge: closed PRs still show them.
- Embed each file as `https://github.com/<owner>/<repo>/blob/pr-assets/pr-<n>/<file>?raw=true`, which renders in public and private repositories alike (`raw.githubusercontent.com` links do not render in private ones). Set the body with `gh pr create --body-file <file>` or `gh api -X PATCH repos/<owner>/<repo>/pulls/<n> -F body=@<file>`.
- When the push fails (no write access, for example), block (`needs-user`: "push access is needed for the pr-assets branch") instead of committing the images to the PR's branch.

A description layout that meets section 1:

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

Setting up the Figma MCP server is recommended, never required. It is configured in each person's MCP client (Claude Code, Codex and others), not in `.github/apm.yml`; the setup tutorial (connection, sign-in, destination-file access, a test capture, finding the link) is in the [Figma guide](../../docs/figma-design-review.md). Figma's pages are authoritative, and the facts below were checked against them in December 2026, except where marked unverified; when they disagree, follow Figma. Sources: [Figma MCP setup guide](https://help.figma.com/hc/en-us/articles/32132100833559-Get-started-with-the-Figma-MCP-server), [Code to canvas](https://developers.figma.com/docs/figma-mcp-server/code-to-canvas/), [Figma MCP FAQs](https://help.figma.com/hc/en-us/articles/39252411778583).

- **Figma AI credits** are spent only by generative tools: `generate_image`, and `send_prompt` when the Figma Make agent creates or changes code. Design review never uses them.
- **MCP rate limits** are a separate cap on tool calls per seat and plan. They count tools that read from Figma (`get_design_context` and the like); tools that write to Figma are exempt, and Figma's rate-limit page lists `add_code_connect_map`, `create_new_file`, `generate_figma_design`, `send_feedback` and `whoami` as examples. View and Collab seats get up to 20 tool calls a month in total.
- **`send_code_to_figma`** "imports a local project into Figma as a Make file or code layer" (remote server only; in a Design file it becomes a code layer, from a `.zip`, `.tar.gz` or `.tgz` archive). Figma says the first upload spends no AI credits, while "prompting and later changes do" ([rate limits page](https://developers.figma.com/docs/figma-mcp-server/rate-limits-access/), checked December 2026). So every revision is a fresh import of the new build (a new layer or file); the agent never prompts Figma to change an earlier layer. **Unverified:** Figma's pages do not say whether it counts toward MCP rate limits (it is not on the exempt examples), or whether a prompt is needed. Figma also lists `html_to_figma` ("converts an HTML document into design layers"), which this path does not use.
- **Allowed tools** (they write to Figma and spend no AI credits; `send_code_to_figma` is unverified for rate limits, see above): `whoami`, `generate_figma_design`, `send_code_to_figma` and creating a file. **Forbidden:** generative tools (`generate_image`, `send_prompt`) and read-metered tools (`get_design_context`, `get_screenshot`, `get_metadata`, `get_variable_defs` and the like). The agent also reads a tool's own description in its MCP client: when that or Figma's pages say it spends AI credits or is metered, it does not use it.
- **The path, in this order.** It needs the remote Figma server (`https://mcp.figma.com/mcp`; the desktop server does not offer Code to canvas), a signed-in account (`whoami`), a Design file the account can edit (Full seat outside drafts) or a new file in its drafts, and Chrome for the renderer.
  1. **Capture.** When the server lists `generate_figma_design` and `whoami` shows a plan that includes Code to canvas (Starter, Professional, Education, Organization or Enterprise), capture the running After UI into Design frames.
  2. **HTML import.** Otherwise (the tool is not listed, or the plan lacks it), keep the renderer's built page: `APM_KEEP_BUILD=1 npm run screenshots -- --out .apm/tmp/after …` leaves `.apm/tmp/shots-build-*/index.html` (the `agents` view: `agents.html`) and its bundle (`app.js`, `agents.js`) there. Archive the HTML and its bundle and import them with `send_code_to_figma` as a code layer into the Design file (say "code layer" in the prompt to the tool).
  3. **Link.** Link the frame or layer (**Copy link to selection**, a `https://www.figma.com/design/<file-key>/…?node-id=…` URL) in the description. Delete the kept build with the screenshots when the run ends. Captured layers are flat, not linked to the team's libraries: they are for inspecting the proposal and do not replace the screenshots.
  Only when both steps were tried and failed, or Figma is not set up, is `Capture: none` allowed (section 1 item 4). The HTML import is the path #483 (issue #461) took on a Starter account without `generate_figma_design`; the tool names are Figma's and may change, so follow Figma's pages when they differ.

## 5. Screenshots of an implemented UI change

The same rule holds for a PR that implements UI (its diff touches `client/`), not only for a design draft. The Paseo plugin cannot be opened by an agent, so the repository carries its own renderer: `npm run screenshots [-- --out <dir> --views tasks,reviews,apm,stats,review-sheet,review-sheet-confirm,review-sheet-approved --sizes wide,phone --themes light,dark --scenarios loading,empty,error,onboarding,signedout --ref <git ref>]` (`--scenarios` renders those non-happy states instead of the happy path; the `review-sheet` views open the review sheet of a PR with a long summary, after one press of Approve, and right after confirming it) bundles the real `client/` with esbuild and react-native-web, replaces the parts Paseo injects (RPC data, UI components) with fixtures under `scripts/screenshots/`, and shoots it in the installed Chrome. `--ref origin/main` renders the client and shared code of that commit with this checkout's script and fixtures, which is how the Before images are made without a second checkout (`CHROME_PATH` overrides it). The implementer shoots before and after, hosts the files on `pr-assets` as in section 2, and embeds them as **Before** and **After**; the verifier fails a UI PR without them. Icons and the Paseo sheet frame are approximations, so the images judge layout, spacing, color and states, not the host's chrome. A view the fixtures cannot show gets fixtures added in the same PR. The `agents` view is the Agents tab prototype ([design.md](../../docs/design.md) section 10), rendered from its own page rather than a tab, one image per state: `--views agents --states live,engine,replay,crowded,many,empty,loading,error` (all by default), named `agents-<state>-<size>.png` (the tab has one theme of its own, so `--themes` does not apply); it is not rendered with `--ref`, which takes Before images of the existing tabs.
