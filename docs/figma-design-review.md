# Figma for design review

Figma MCP setup is recommended, never required. Configure the Figma MCP server in your agent's MCP client, not in `.github/apm.example.yml` or your local profile, so design drafts include a Figma link. The design agent follows [workflow/spec/design-review.md](../workflow/spec/design-review.md) section 3.

## Setup steps

1. **Connect:** Add Figma's remote server `https://mcp.figma.com/mcp` (HTTP) to your MCP client, or install Figma's plugin for it. Capture requires the remote server, not the desktop server. See [Figma's setup guide](https://help.figma.com/hc/en-us/articles/32132100833559-Get-started-with-the-Figma-MCP-server).
2. **Sign in:** Sign in to Figma on first connection and select **Allow access**. The `whoami` tool shows your signed-in account and plan.
3. **Choose a destination file:** Captures go to a new file in your drafts, to an existing Figma Design file you can edit (give the agent its URL), or to the clipboard. Editing outside your drafts requires a Full seat. For a team-shared review file, give the signed-in account edit access first.
4. **Test the HTML import:** This path works even when your server does not list `generate_figma_design`.
   - Run `APM_KEEP_BUILD=1 npm run screenshots -- --out .apm/tmp/after` (requires Chrome).
   - Ask your agent to import the kept `.apm/tmp/shots-build-*/index.html` and `app.js` into a new file in your drafts with `send_code_to_figma` as a code layer (include "code layer" in the prompt).
   - Open the file in Figma and verify the layer.
   - When your server lists `generate_figma_design` and your plan includes [Code to canvas](https://developers.figma.com/docs/figma-mcp-server/code-to-canvas/), the agent captures the running UI with it first and uses HTML import only as a fallback.
5. **Copy the link:** Open the file (**Open file** in the agent's result), select the frame or layer, and click **Copy link to selection**. Put that `https://www.figma.com/design/…?node-id=…` link in the draft PR. Captured layers are flat and are not linked to your component libraries.

## Free tools and fallback rules

- Generative tools (`generate_image` and Figma Make's `send_prompt`) spend AI credits. Read tools (`get_design_context`, `get_screenshot`, `get_metadata`, and similar) count against rate limits. Design review uses none of them.
- Design review uses only write tools: `whoami`, `generate_figma_design`, `send_code_to_figma`, and `create_new_file`.
- Figma lists `whoami`, `generate_figma_design`, and `create_new_file` as exempt from rate limits. Figma does not confirm whether `send_code_to_figma` counts against rate limits (unverified), only that its first upload spends no AI credits.
- The draft PR says `Capture: none` with the reason only when Figma is not set up or when both capture paths were tried and failed.
