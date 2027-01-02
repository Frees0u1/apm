# Design review: inline UI comparisons and Figma Capture

`Design` mode requires a design draft on a draft PR (`DesignReview`, marker `<!-- apm:design-review -->`) before implementation ([states.md](states.md)). The maintainer reviews the draft from the rendered PR description on GitHub without checking out the branch and inspects the prototype from the `Prototype:` line. With no prototype, the maintainer inspects the captured UI in Figma Design when Figma is configured.

## 1. Acceptance requirements

These rules apply to the **first design review and every revision** of a design draft. The design agent must satisfy them before handing back `design-review` (the engine publisher adds `<!-- apm:design-review -->`). The maintainer verifies them before accepting the draft.

**Order of the review link.** The design agent uses the first step that works and stops there:

1. **Prototype.** A valid `Prototype: <server> <slug>/r<N>` line from a prototype host. A prototype host is an MCP server in the setup of the agent that returns a `<slug>/r<N>` reference for a pushed static prototype. The kit names no server. Step 1 applies only when the setup has a prototype host. After a successful push, the agent makes no Figma file and writes no `Capture:` line.
2. **Figma.** A Figma link from the free HTML path (section 3), written as the `Capture:` line. Use this step when the setup has no prototype host, or when the tool is missing or the connection, the host or the push fails.
3. **Recorded fallback.** A `Capture: none. <paths tried> failed: <reason>` line (item 4).

A repository with no prototype host keeps the Figma and `Capture:` rules of steps 2 and 3 with no change.

1. **Inline Before and After screenshots.** Embed labeled **Before** (current UI) and **After** (proposal) screenshots in the draft PR description, side by side or stacked. When the repository keeps a UI feature map (in APM: `docs/board-feature-map.md`), caption each image with the map's `View › Name` labels for the views and controls shown. Cover the same views and states (for example, empty, loading, error, populated) at comparable viewport sizes. Name the commit in the description (`Screenshots at <short sha>`). Retake the After screenshots on every revision that changes the UI and update the PR description itself; screenshots posted only in a reply comment do not count.
2. **Host screenshots on the asset branch.** Commit review screenshots to `assetBranch` (default `pr-assets`) under `pr-<PR number>/` and embed them by URL (section 2). Never commit review-only screenshots to the PR branch. Prefix each filename with the commit SHA it shows (`<short sha>-after-tasks.png`) so revisions do not overwrite earlier reviews. Maintainer-uploaded GitHub attachments (`https://github.com/user-attachments/…`, or legacy `https://user-images.githubusercontent.com/` and `https://private-user-images.githubusercontent.com/`) are also valid. The PR diff must add no screenshot files solely for review (images shipped by the change itself, such as documentation figures, are exempt). Keep local captures untracked and delete them when the run ends.
3. **Figma file from the free HTML path.** Required only when step 1 of the order is not available. When the Figma MCP server is configured and no valid `Prototype:` line exists, build a Figma file from the After UI using the free path in section 3 (`generate_figma_design` when available, otherwise `send_code_to_figma` on the renderer's built page). Place the file or frame link next to the comparison in the PR description and refresh it on every revision. Do not use generative tools or read-metered tools.
4. **Recorded fallback.** This is step 3 of the order. A design draft with a valid `Prototype:` line needs no `Capture:` line. `Capture: none` is allowed only when no valid `Prototype:` line exists and Figma is not configured, or when the free HTML path was attempted and failed. State the path tried and the failure reason in one line: `Capture: none. <path tried> failed: <reason>` or `Capture: none. Figma not set up (<what is missing>)`. A missing `generate_figma_design` tool is not a valid reason; use the HTML import path instead (a static HTML prototype in the diff is an import source, section 3). Invalid example: `Capture: none. I did not make a Figma link` (no path tried, no failure). `apm-flow artifacts --design <pr|--body-file f>` requires a valid `Prototype: <server> <slug>/r<N>` line or a valid `Capture:` line. Only `apm-flow artifacts --design` checks `Prototype:` lines. Ordinary checks, `apm-flow work handback` included, ignore them and check only a supplied `Capture:` line. The draft remains reviewable from the inline screenshots.
5. **Design skill.** The design agent loads the configured, installed `designSkills.primary` before its first edit and names the skill it used in the `<!-- apm:design-review -->` comment, or the reason there was none ([config.md](config.md)). A configured, installed primary that the runs did not load is a blocking issue for the verifier.
6. **Reviewer check.** Before converting the draft to Ready for review, verify the rendered PR description on GitHub: all images render, Before and After match in views, states, and viewport size, After reflects the current proposal, the diff adds no screenshot files for review, and the review link is present: a valid `Prototype:` line, else the Figma link, else the recorded fallback reason. A design report routes directly to the maintainer ([report.md](report.md)); a verifier assigned to a design draft enforces these same checks and fails the PR if any item is missing.

7. **Only the maintainer accepts.** Converting the draft to Ready for review is the only acceptance ([states.md](states.md)). No agent or bot comment counts as acceptance and none reads like it: a comment by an agent or bot on a `DesignReview` draft never uses approval words (`LGTM`, `approved`, `no change requested`) and ends with the sentence "The design still waits for the maintainer: convert the draft to Ready for review to accept." A draft that waits more than 1 hour raises a `design-wait` fact in the watch ([supervisor.md](supervisor.md#3-the-watch)), and the supervisor tells the maintainer. The board shows the draft as a PR card in For you › Needs you.

8. **After the accept, no more `design-review`.** When the PR is no longer a draft, the design is accepted. The engine refuses a `design-review` report from the implementer for that PR and asks again. The implementer builds the accepted design on the same PR and then hands back `awaiting-approval`. Building on the same PR is the default. A turn that only merges the default branch or fixes a conflict is not the build. A design-only issue with no code left hands back `awaiting-approval` at once, and its PR body ends with `Closes #<n>`. When the accepted design still asks for implementation that this PR does not do, the PR body ends with `Refs #<n>`, names the design section that lists that work, and has a `Design-only reason:` line (for example, the build is too large for one PR and needs a split). The handover report gives the same reason. The verifier fails an accepted design PR that ends with `Refs #<n>` and has no such line. The engine then does not close the issue when it merges the PR: it moves the issue to `Ready` and a planner plans the work that is left ([states.md](states.md#13-a-merged-stage-outside-the-closing-path), [merge.md](merge.md)). This is the design case of a general rule that holds for every PR ([states.md](states.md#12-plans), "Deferred work stays tracked"). The publisher then moves a PR and issue that still carry `DesignReview` to `PendingReview` ([states.md](states.md)).

### Names for proposed controls

This section applies to a repository that keeps a feature map like the APM repository (`scripts/feature-map/map.mjs`). Other repositories use their own list of control names, or skip this section.

Use the live feature map names for existing controls. For a new control, add its `View › Name` to `PROPOSED` in `scripts/feature-map/map.mjs`, with the design issue and the implementation issue. Regenerate the map. The renderer puts each proposal in its own section, out of the live site counts and checks. When the client adds the control, move its name to the live map and remove it from `PROPOSED`. `test/board-feature-map.test.mjs` fails while a name is both live and proposed.

APM-only example: #2059 proposed Follow-up for #2063, whose controls now live in `docs/board-feature-map.md` (Follow-up). Only the maintainer can accept the design by converting the draft to Ready for review.

## 2. Hosting screenshots

GitHub's attachment upload (`gh pr edit --attach`, `gh pr create --attach`) rejects GitHub App installation tokens with HTTP 404, which `gh` reports as "attaching files requires write access to the repository" regardless of App permissions ([cli/cli issue #14309](https://github.com/cli/cli/issues/14309)). Agents operating under `identity: app` therefore host screenshots on the configured branch after opening the draft PR.

Write screenshots under `<worktree>/.apm/tmp/` (git-excluded, no extra permission required), then push them with:

```sh
apm-flow pr-assets push <n> .apm/tmp/<short sha>-before-tasks.png .apm/tmp/<short sha>-after-tasks.png
```

`apm-flow pr-assets push` (code: `pushPrAssets`, `slugOfUrl` in [`workflow/lib/prassets.mjs`](../lib/prassets.mjs)) uses a temporary clone, copies the files into `pr-<n>/`, commits them as `[<agent>] Screenshots for PR #<n>`, pushes to `assetBranch` (creating the branch on first use, and fetching and retrying on concurrent pushes), and prints the embeddable `?raw=true` URLs. The fetch and the push run in the worktree folder with `--git-dir` of the clone. Thus the gh and git identity wrappers use the identity of this repository (`docs/bot-identity.md`). A failed fetch or push shows all lines of the git error, so the cause from the wrapper is not lost. Do not write custom `mktemp`/`rm -rf` scripts.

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
- The asset branch stores screenshots only, shares no history with the default branch, is never merged, and needs no PR. Never force-push the asset branch, never modify another PR's folder, and keep folders after merge so closed PRs continue to render.
- Embed each file as `https://github.com/<owner>/<repo>/blob/<assetBranch>/pr-<n>/<file>?raw=true`. This URL renders in both public and private repositories (`raw.githubusercontent.com` does not render in private repositories). Update the PR body with `gh pr create --body-file <file>` or `gh api -X PATCH repos/<owner>/<repo>/pulls/<n> -F body=@<file>`.
- If the push fails (for example, missing write access), block with `needs-user` ("push access is needed for the asset branch") instead of committing images to the PR branch.

Example PR description layout:

```markdown
## Design comparison

| View and state | Before | After |
|---|---|---|
| Tasks board, populated, 1280x800 | ![Before: tasks board](https://github.com/<owner>/<repo>/blob/<assetBranch>/pr-<n>/<short sha>-before-tasks.png?raw=true) | ![After: tasks board](https://github.com/<owner>/<repo>/blob/<assetBranch>/pr-<n>/<short sha>-after-tasks.png?raw=true) |
| Tasks board, empty, 390x844 | ![Before: empty board, phone](https://github.com/<owner>/<repo>/blob/<assetBranch>/pr-<n>/<short sha>-before-empty.png?raw=true) | ![After: empty board, phone](https://github.com/<owner>/<repo>/blob/<assetBranch>/pr-<n>/<short sha>-after-empty.png?raw=true) |

Screenshots at <short sha>.

## Review link

Prototype: <server> <slug>/r<N>
<!-- or, with no prototype host or after a failed push: -->
Capture: https://www.figma.com/design/<file-key>/<name>?node-id=<node-id>
<!-- or, when there is none: -->
Capture: none. <path tried and why it failed, e.g. "HTML import (send_code_to_figma) of the kept build failed: <error>", or "Figma MCP server not set up on this machine">; review from the screenshots above.
```

## 3. Figma MCP server and the free HTML path

Figma MCP server setup is recommended, not required. Configure it in each user's MCP client (Claude Code, Codex, and others), not in `.github/apm.yml`. Setup instructions live in `docs/figma-design-review.md`. Figma's own documentation is authoritative; the details below were verified in December 2026 except where marked unverified. Sources: [Figma MCP setup guide](https://help.figma.com/hc/en-us/articles/32132100833559-Get-started-with-the-Figma-MCP-server), [Code to canvas](https://developers.figma.com/docs/figma-mcp-server/code-to-canvas/), [Figma MCP FAQs](https://help.figma.com/hc/en-us/articles/39252411778583).

- **Figma AI credits.** Only generative tools spend AI credits: `generate_image`, and `send_prompt` when the Figma Make agent creates or modifies code. Design review must not call them.
- **MCP rate limits.** Rate limits cap read-metered tool calls per seat and plan (`get_design_context` and similar read tools). Write tools are exempt (`add_code_connect_map`, `create_new_file`, `generate_figma_design`, `send_feedback`, `whoami`). View and Collab seats have up to 20 metered calls per month.
- **`send_code_to_figma`.** Imports a local project archive (`.zip`, `.tar.gz`, or `.tgz`) into Figma as a Make file or code layer (remote server only; in a Design file it creates a code layer). According to Figma's [rate limits page](https://developers.figma.com/docs/figma-mcp-server/rate-limits-access/) (checked December 2026), the first upload spends no AI credits, whereas later prompts and changes do. Therefore, every revision must perform a fresh import of the new build; never prompt Figma to edit an existing layer. **Unverified:** Figma's documentation does not state whether `send_code_to_figma` counts toward MCP rate limits or whether a prompt is required. Figma also lists `html_to_figma`, which this workflow does not use.
- **Allowed tools:** `whoami`, `generate_figma_design`, `send_code_to_figma`, and creating a file. **Forbidden tools:** generative tools (`generate_image`, `send_prompt`) and read-metered tools (`get_design_context`, `get_screenshot`, `get_metadata`, `get_variable_defs`, and similar). Always check the tool description in the MCP client; do not call any tool that spends AI credits or is read-metered.
- **Procedure (in order).** Requires the remote Figma server (`https://mcp.figma.com/mcp`; the desktop server does not provide Code to canvas), a signed-in account (`whoami`), an editable Design file (Full seat outside drafts) or a new file in drafts, and the browser that the screenshot command of the repository needs.
  1. **Capture.** If the server exposes `generate_figma_design` and `whoami` shows a plan with Code to canvas (Starter, Professional, Education, Organization, or Enterprise), capture the running After UI into Design frames.
  2. **HTML import.** Otherwise, import an HTML source with `send_code_to_figma` as a code layer into the Design file (specify "code layer" in the tool prompt). There are two sources:
     - **The built page of the screenshot command** (a change in the paths of a `verification` entry that has a screenshot `command`): read `command` and `artifact` of the entry from `apm-flow config`. If the command can keep the page that it builds, keep it under `.apm/tmp/` and archive the HTML file and the scripts and styles that it loads. The guide of the repository says how to keep the page. If the command keeps no page, or makes only images, use the static prototype below.
     - **A static HTML prototype in the diff** (a design draft, or a change whose screenshot command keeps no page): copy the file and the local assets it references under `.apm/tmp/`, archive that folder as `.tgz`, and import the archive.
  3. **Link.** Copy the frame or layer link (**Copy link to selection**, `https://www.figma.com/design/<file-key>/…?node-id=…`) into the PR description. Delete the kept page and local screenshots when the run ends. Captured layers are flat and unlinked from team libraries; they supplement but do not replace the inline screenshots.

This section is step 2 of the order in section 1: it applies when no valid `Prototype:` line exists. Use `Capture: none` only when both steps were attempted and failed, or Figma is not configured (section 1, item 4). Tool names are controlled by Figma; follow Figma's documentation if they change.

## 4. Screenshots of an implemented UI change

The screenshot hosting and embedding rules in sections 1 and 2 also apply to any PR that changes files in the `paths` of a screenshot `verification` entry, not only design drafts.

Agents cannot open the host application directly. Each repository names its own screenshot tool in the `verification` entry of `apm-flow config` whose `paths` match the change. Its `command` captures the screenshots. Its `artifact` says what the evidence must show. If no entry matches, use the broker procedure in the implementer skill. The guide of the repository says how to keep a built page and which options its command takes.

- The implementer captures Before and After screenshots, hosts them on `assetBranch` (section 2), and embeds them as **Before** and **After** in the PR body. The verifier fails a UI PR that lacks them.
- A motion requirement for a UI change comes from the matching `verification` entries of the repository config. The entry applies to a design draft in the same way as to a code PR. `apm-flow artifacts` checks it, and the verifier counts a missing part as blocking.
- Icons and the Paseo sheet frame are approximations; screenshots judge layout, spacing, color, and states rather than host chrome. Add fixtures in the same PR if a view lacks them.
- A capture view must show its own page. If the opener of a view does not open that page, the run fails for that size and theme and saves no image. A run never saves another view in its place. APM's `apm-config` view checks the page heading, or the selected APM tab of Settings for a ref that predates the page (`docs/figma-design-review.md`).
