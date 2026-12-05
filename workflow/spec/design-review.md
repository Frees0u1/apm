# Design review: inline UI comparisons and Figma Capture

`Design` mode puts a design draft on a draft PR (`PendingDesign`, marker `<!-- apm:design-review -->`) before implementation ([states.md](states.md)). Every design draft must be reviewable directly from the rendered draft PR description and, when Figma is configured with a zero-credit Capture path, inspectable in Figma Design.

## 1. Acceptance requirements

These requirements apply to the **first design review and every revision** of a design draft PR:

1. **Inline Before and After screenshots in the draft PR description.** Embed labeled **Before** and **After** screenshots directly in the draft PR description, side by side or one after the other. The images must cover the same views and states at comparable viewport sizes and reflect the current proposal. On every revision, update the draft PR description itself rather than leaving updated screenshots only in a reply comment.
2. **GitHub-hosted attachments; no review-only screenshot files in the diff.** Upload the screenshots as GitHub-hosted attachments so they render inline in the PR description (for example with `gh pr create --attach` or `gh pr edit --attach` on GitHub CLI 2.99.0+, which also rewrites matching local Markdown image paths in place, or via GitHub's PR web editor; see the [GitHub attachment guide](https://docs.github.com/en/github-cli/github-cli/attaching-files-with-github-cli)). The PR diff must contain no screenshot files added solely for review; keep local capture files untracked and remove them during cleanup ([landing.md](landing.md) §2).
3. **Zero-AI-credit Figma Capture when available.** When the Figma MCP server is configured and a Capture path is available that uses no Figma AI credits ([Figma Code to canvas](https://developers.figma.com/docs/figma-mcp-server/code-to-canvas/)), capture the running UI into Figma Design and include the resulting file or frame link in the draft PR description alongside the comparison (updated on every revision). Never use a Capture or generation path that spends Figma AI credits.
4. **Explicit fallback when unavailable.** If Figma MCP is not configured or the zero-credit Capture path is unavailable, record that explicitly in the draft PR description alongside the comparison. The draft PR remains reviewable from the inline **Before** and **After** screenshots.
5. **Reviewer check before acceptance.** Before accepting the design (converting the draft PR to Ready for review), the reviewer checks the rendered PR description on GitHub: confirming that the inline **Before** and **After** images render, cover the same views and states at comparable viewport sizes for the current proposal, that the PR diff adds no screenshot files solely for review, and that either the Figma file/frame link or the recorded reason for omitting Figma Capture is present.

## 2. Draft PR description layout

Place the comparison and Figma status near the top of the draft PR description (side by side in a table, or stacked with clear **Before** and **After** headings):

```markdown
## Design comparison

| View / state | Before | After |
|---|---|---|
| Tasks board (wide, 1280x800) | ![Before: tasks board](https://github.com/user-attachments/assets/...) | ![After: tasks board](https://github.com/user-attachments/assets/...) |

## Figma

- Capture: https://www.figma.com/design/<file-key>/<file-name>?node-id=<node-id>
  <!-- Or, when unavailable: -->
- Capture: Unavailable (zero-AI-credit Figma Capture path not configured/available; review from inline screenshots above).
```

## 3. Figma MCP server setup and zero-credit Capture

Setting up the Figma MCP server is recommended (optional) for UI design reviews so reviewers can inspect captured designs as editable layers in Figma Design alongside the PR comparison. Configure it in your MCP client rather than in `.github/apm.yml`.

### Quick setup tutorial

1. **Connect the Figma MCP server.** Add Figma's remote MCP server (`https://mcp.figma.com/mcp`, recommended) or the Figma desktop MCP server in your agent CLI or editor following the [Figma MCP setup guide](https://help.figma.com/hc/en-us/articles/32132100833559-Get-started-with-the-Figma-MCP-server).
2. **Sign in.** Complete OAuth sign-in with your Figma account in your MCP client and confirm the connection is active (for example by running `whoami` or checking MCP server status in your client).
3. **Confirm destination-file access.** Make sure the signed-in Figma account has edit access to the destination Figma Design file (or permission to create a new file in the target team or project) on a seat/plan that supports Figma Design editing and MCP access.
4. **Check the available Capture path (AI credits vs. MCP rate limits).**
   - **MCP rate limits** are per-seat, per-plan tool-call caps (per minute and per day or month) that apply mainly to read tools such as `get_design_context`. Write and capture tools such as `generate_figma_design` and `whoami` are tracked separately from (and generally exempt from) those read limits.
   - **Figma AI credits** are a separate monthly credit pool consumed only by generative actions (such as `generate_image`, `generate_vector_illustration`, or Figma Make `send_prompt`).
   - **How to check:** Inspect the tools exposed by your connected Figma MCP server and check your account status (`whoami`). Confirm that the Code to canvas Capture tool (for example `generate_figma_design`, which captures the running browser UI into editable Figma Design layers) is available under the zero-credit path documented in [Figma Code to canvas](https://developers.figma.com/docs/figma-mcp-server/code-to-canvas/) for your plan and seat, without invoking generative AI-credit tools. If no zero-credit Capture path is available, do not spend AI credits; record that in the PR description instead.
5. **Run a test capture.** Start your app or open a running UI view in the browser, run a test Code to canvas capture into a scratch or test Figma Design file/page, and verify the frame appears in Figma Design.
6. **Find the resulting Figma link.** Copy the file or frame URL returned directly by the capture tool, or open the file in Figma Design, right-click the captured frame or section, and choose **Copy link to selection** (a `https://www.figma.com/design/<file-key>/...?node-id=...` link). Paste that link into the draft PR description alongside the **Before** and **After** comparison.
