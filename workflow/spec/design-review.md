# Design review: inline UI comparisons and Figma Capture

`Design` mode puts a design draft on a draft PR (`PendingDesign`, marker `<!-- apm:design-review -->`) before implementation ([states.md](states.md)). The maintainer reviews the design from the rendered draft PR description, without checking anything out, and, when Figma is set up, inspects the captured UI in Figma Design.

## 1. Acceptance requirements

These hold for the **first design review and every revision** of a design draft. The design agent meets them before posting `apm:design-review`; the maintainer checks them before accepting the design.

1. **Before and After, inline.** The draft PR description embeds labeled **Before** (the current UI) and **After** (the proposal) screenshots, side by side or one after the other. Both cover the same views and states (for example empty, loading, error, populated) at comparable viewport sizes, and the After images show the current proposal: the description names the commit they were taken at (`Screenshots at <short sha>`), and a revision that changes the UI retakes them. A revision updates the description itself; new screenshots only in a reply comment do not count.
2. **GitHub-hosted attachments, not files in the diff.** The screenshots are uploaded as GitHub attachments, so they render inline in the description; their URLs start with `https://github.com/user-attachments/` (older uploads: `https://user-images.githubusercontent.com/` or `https://private-user-images.githubusercontent.com/`). The PR diff adds no screenshot files solely for review. Keep local captures untracked and delete them when the run ends. Images the change itself ships (documentation figures, for example) are not review-only.
3. **Figma Capture when it costs no AI credits.** When the Figma MCP server is set up and offers a Capture path that uses no Figma AI credits (section 3), the design agent captures the running After UI into Figma Design and puts the file or frame link in the description, next to the comparison, refreshed on every revision. It never uses a tool that spends Figma AI credits for this.
4. **Recorded fallback.** When Figma is not set up, the zero-credit Capture path is unavailable, or the capture fails, the description says so in one line with the reason. The draft stays reviewable from the inline screenshots.
5. **Reviewer check.** Before accepting (converting the draft to Ready for review), the reviewer reads the rendered description on GitHub: both images render, they match in views, states and viewport size, they show the current proposal, the diff adds no review-only screenshot files, and the Figma link or the recorded reason is there. A design report goes straight to the maintainer ([report.md](report.md)); a verifier sent to a design draft checks the same and fails it when one is missing.

## 2. Attaching the screenshots

GitHub CLI can upload attachments with `--attach` on `gh pr create`, `gh pr edit` and `gh pr comment` ([GitHub attachment guide](https://docs.github.com/en/github-cli/github-cli/attaching-files-with-github-cli)). It arrived in GitHub CLI 2.99.0; check that `gh pr edit --help` lists `--attach`. Uploading needs push access to the repository.

- Write the body with local image paths, e.g. `![Before: tasks board, 1280x800](shots/before-tasks.png)`, and pass each file with `--attach shots/before-tasks.png`. GitHub CLI uploads the file and rewrites the matching path in place to the hosted URL; attached files the body does not reference are appended at the end. Repeat `--attach` per file; the same file cannot be attached twice in one call. Use the same relative path in the body and in `--attach`, and run `gh` from the directory the paths are relative to (since 2.103.0, paths in a `--body-file` resolve against that file's directory, so keep the body file there too).
- Only image and media files are accepted.
- A design agent whose `gh` has no `--attach`, or whose upload fails (for example because its token may not upload attachments), cannot meet requirement 2 headless. It blocks (`needs-user`: "upgrade GitHub CLI to a release with `--attach`, or attach the screenshots in the PR's web editor") instead of committing the images.

A description layout that meets section 1:

```markdown
## Design comparison

| View and state | Before | After |
|---|---|---|
| Tasks board, populated, 1280x800 | ![Before: tasks board](shots/before-tasks.png) | ![After: tasks board](shots/after-tasks.png) |
| Tasks board, empty, 390x844 | ![Before: empty board, phone](shots/before-empty.png) | ![After: empty board, phone](shots/after-empty.png) |

Screenshots at <short sha>.

## Figma

Capture: https://www.figma.com/design/<file-key>/<name>?node-id=<node-id>
<!-- or, when there is none: -->
Capture: none. <reason, e.g. "Figma MCP server not set up on this machine">; review from the screenshots above.
```

## 3. Figma MCP server and zero-credit Capture

Setting up the Figma MCP server is recommended, never required. It is configured in each person's MCP client (Claude Code, Codex and others), not in `.github/apm.yml`; the setup tutorial (connection, sign-in, destination-file access, a test capture, finding the link) is in the [README](../../README.md#figma-for-design-review). Figma's pages are authoritative, and the facts below were checked against them in December 2026; when they disagree, follow Figma. Sources: [Figma MCP setup guide](https://help.figma.com/hc/en-us/articles/32132100833559-Get-started-with-the-Figma-MCP-server), [Code to canvas](https://developers.figma.com/docs/figma-mcp-server/code-to-canvas/), [Figma MCP FAQs](https://help.figma.com/hc/en-us/articles/39252411778583).

- **Figma AI credits** are spent only by generative tools: `generate_image`, and `send_prompt` when the Figma Make agent creates or changes code. Design review never uses them.
- **MCP rate limits** are a separate cap on tool calls per seat and plan. They count tools that read from Figma (`get_design_context` and the like); tools that write to Figma, including `generate_figma_design` (Code to canvas) and `whoami`, are exempt. View and Collab seats get up to 20 tool calls a month in total.
- **The zero-credit Capture path is available** when the connected Figma server (the remote one, `https://mcp.figma.com/mcp`; the desktop server does not offer Code to canvas) lists `generate_figma_design` and `whoami` shows a plan that includes Code to canvas (Starter, Professional, Education, Organization or Enterprise). The design agent checks this before capturing, and reads the tool's own description in its MCP client: when that or Figma's pages say the tool spends AI credits, the path is unavailable.
- **Capture** the running After UI into an existing Figma Design file the account can edit (Full seat outside drafts) or a new file in its drafts. Link the captured frame (**Copy link to selection**, a `https://www.figma.com/design/<file-key>/…?node-id=…` URL) in the description. Captured layers are flat, not linked to the team's libraries: they are for inspecting the proposal and do not replace the screenshots.
