# Figma for design review


Recommended, never required: set up the Figma MCP server in your agent's MCP client, not in `.github/apm.yml`, so design drafts come with a Figma link. The rules the design agent follows are in [design-review.md](../workflow/spec/design-review.md) section 3.

1. **Connect:** add Figma's remote server `https://mcp.figma.com/mcp` (HTTP) to your MCP client, or install Figma's plugin for it. Capture needs the remote server, not the desktop one. See [Figma's setup guide](https://help.figma.com/hc/en-us/articles/32132100833559-Get-started-with-the-Figma-MCP-server).
2. **Sign in:** sign in to Figma when the client first connects and choose **Allow access**; the `whoami` tool shows the account and plan.
3. **Destination file:** captures go to a new file in your drafts, to an existing Figma Design file you can edit (give the agent its URL), or to the clipboard. Editing outside your drafts needs a Full seat; for a team-shared review file, give the signed-in account edit access first.
4. **AI credits are not rate limits:** AI credits are spent only by generative tools (`generate_image`, and Figma Make's `send_prompt`), which design review never uses. Rate limits count calls to tools that read from Figma; Capture (`generate_figma_design`) writes, and is exempt. The Capture path is available when your Figma server lists `generate_figma_design` and your plan includes [Code to canvas](https://developers.figma.com/docs/figma-mcp-server/code-to-canvas/).
5. **Test capture:** run the app, open a view in the browser, and ask your agent to capture it into a new file in your drafts with `generate_figma_design`; check the layers in Figma.
6. **The link:** open the file (**Open file** in the agent's result), select the frame, **Copy link to selection**. That `https://www.figma.com/design/…?node-id=…` link is what goes into the draft PR. Captured layers are flat, not linked to your component libraries.
