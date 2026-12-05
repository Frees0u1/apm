# Design review: inline UI comparisons and Figma Capture

`Design` mode puts a design draft on a draft PR (`PendingDesign`, marker `<!-- apm:design-review -->`) before implementation ([states.md](states.md)). The maintainer reviews the design from the rendered draft PR description, without checking anything out, and, when Figma is set up, inspects the captured UI in Figma Design.

## 1. Acceptance requirements

These hold for the **first design review and every revision** of a design draft. The design agent meets them before posting `apm:design-review`; the verifier and the maintainer check them before the design is accepted.

1. **Before and After, inline.** The draft PR description embeds labeled **Before** (the current UI) and **After** (the proposal) screenshots, side by side or one after the other. Both cover the same views and states (for example empty, loading, error, populated) at comparable viewport sizes, and the After images show the current proposal. A revision updates the description itself; new screenshots only in a reply comment do not count.
2. **GitHub-hosted attachments, not files in the diff.** The screenshots are uploaded as GitHub attachments, so they render inline in the description. The PR diff adds no screenshot files solely for review. Keep local captures untracked and delete them when the run ends. Images the change itself ships (documentation figures, for example) are not review-only.
3. **Figma Capture when it costs no AI credits.** When the Figma MCP server is set up and offers a Capture path that uses no Figma AI credits (section 3), the design agent captures the running After UI into Figma Design and puts the file or frame link in the description, next to the comparison, refreshed on every revision. It never uses a tool that spends Figma AI credits for this.
4. **Recorded fallback.** When Figma is not set up, the zero-credit Capture path is unavailable, or the capture fails, the description says so in one line with the reason. The draft stays reviewable from the inline screenshots.
5. **Reviewer check.** Before accepting (converting the draft to Ready for review), the reviewer reads the rendered description on GitHub: both images render, they match in views, states and viewport size, they show the current proposal, the diff adds no review-only screenshot files, and the Figma link or the recorded reason is there. The verifier checks the same on a design draft and fails it when one is missing.

## 2. Attaching the screenshots

GitHub CLI can upload attachments with `--attach` on `gh pr create`, `gh pr edit` and `gh pr comment` ([GitHub attachment guide](https://docs.github.com/en/github-cli/github-cli/attaching-files-with-github-cli)). Older releases lack the flag: check that `gh pr edit --help` lists `--attach`. Uploading needs push access to the repository.

- Write the body with local image paths, e.g. `![Before: tasks board, 1280x800](shots/before-tasks.png)`, and pass each file with `--attach shots/before-tasks.png`. GitHub CLI uploads the file and rewrites the matching path in place to the hosted URL; attached files the body does not reference are appended at the end. Repeat `--attach` per file; the same file cannot be attached twice in one call.
- Only image and media files are accepted.
- A design agent whose `gh` has no `--attach` cannot meet requirement 2 headless. It blocks (`needs-user`: "upgrade GitHub CLI to a release with `--attach`, or attach the screenshots in the PR's web editor") instead of committing the images.

A description layout that meets section 1:

```markdown
## Design comparison

| View and state | Before | After |
|---|---|---|
| Tasks board, populated, 1280x800 | ![Before: tasks board](shots/before-tasks.png) | ![After: tasks board](shots/after-tasks.png) |
| Tasks board, empty, 390x844 | ![Before: empty board, phone](shots/before-empty.png) | ![After: empty board, phone](shots/after-empty.png) |

## Figma

Capture: https://www.figma.com/design/<file-key>/<name>?node-id=<node-id>
<!-- or, when there is none: -->
Capture: none. <reason, e.g. "Figma MCP server not set up on this machine">; review from the screenshots above.
```

## 3. Figma MCP server and zero-credit Capture

Setting up the Figma MCP server is recommended, never required. It is configured in each person's MCP client (Claude Code, Codex and others), not in `.github/apm.yml`. Sources: [Figma MCP setup guide](https://help.figma.com/hc/en-us/articles/32132100833559-Get-started-with-the-Figma-MCP-server), [Code to canvas](https://developers.figma.com/docs/figma-mcp-server/code-to-canvas/), [Figma MCP FAQs](https://help.figma.com/hc/en-us/articles/39252411778583).

1. **Connect.** Add Figma's remote server, `https://mcp.figma.com/mcp` (HTTP transport, recommended), to your MCP client, or install Figma's plugin for that client. Code to canvas needs the remote server; the desktop server (`http://127.0.0.1:3845/mcp`, running while the Figma app is open) does not offer it.
2. **Sign in.** The first time the client connects, sign in to Figma when prompted and choose **Allow access**. A `whoami` tool call shows the signed-in account and its plan.
3. **Destination-file access.** Capture writes to a new Figma Design file in your drafts, to an existing Figma Design file you can edit (give the agent its URL), or to the clipboard. Editing files outside your drafts needs a Full seat. For a team-shared review file, give the signed-in account edit access to it first.
4. **AI credits and rate limits are different limits.**
   - **Figma AI credits** are spent only by generative tools: `generate_image`, and `send_prompt` when the Figma Make agent creates or changes code. Never use them for design review.
   - **MCP rate limits** cap tool calls per seat and plan, and apply to tools that read from Figma (`get_design_context` and the like). Tools that write to Figma, including `generate_figma_design` (Code to canvas) and `whoami`, are exempt. View and Collab seats get up to 20 tool calls a month in total.
   - **Check the Capture path:** list the tools your connected Figma server exposes. Zero-credit Capture is available when `generate_figma_design` is listed and `whoami` shows a plan that includes Code to canvas (Starter, Professional, Education, Organization or Enterprise). Figma may change these terms; when its pages say a tool now spends credits, treat the path as unavailable.
5. **Test capture.** Start the app, open one view in the browser, and ask the agent to capture it with `generate_figma_design` into a new file in your drafts. Open the file and check that the layers are there.
6. **Find the link.** Open the captured file in Figma Design (the agent's result offers **Open file**), select the captured frame, and choose **Copy link to selection**. The `https://www.figma.com/design/<file-key>/…?node-id=…` link goes into the draft PR description.

Captured layers are flat: they are not linked to the team's component libraries. They are for inspecting the proposal, not a replacement for the screenshots.
