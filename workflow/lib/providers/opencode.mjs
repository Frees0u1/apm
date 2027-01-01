// OpenCode: no compiled profile; the broker alone answers its requests. Its editing agent is `build`.
// Engine runs are broker-only (`engineRules`), on purpose. OpenCode matches `permission` globs last-match-wins (the reverse
// of the other providers), so a compiler would have to emit `"*": "ask"`, the allows, then the denies. The open problem is
// delivery: Paseo's create has no OpenCode rule field, and its OpenCode sessions run on one shared OpenCode server with
// `directory: cwd`. A project `opencode.json` in the worktree would only be safe if that server re-read it for every new
// session; a server that caches config per directory would give the implementer the planner's read-only denies (or a
// later role a looser allow) in the shared issue worktree. That re-read is not shown, and APM may not add a channel to
// the server, so nothing is delivered. Revisit when Paseo's create takes OpenCode permissions.
export default {
  id: "opencode",
  paseoId: "opencode",
  modes: { cli: undefined, flag: null, paseo: { "accept-edits": "build" }, bypass: [] },
  localProfile: { init: false, binary: null, worktreeFile: null, settingsDir: null },
  // sessionMcp: Paseo 0.22.2 `providers/opencode-agent.js` and `providers/opencode/v2/capabilities.js` set `supportsMcpServers: true`.
  capabilities: { sessionMcp: "supported", rules: "broker-only", paths: "broker-only", sandbox: "broker-only", askChannel: "supported", modes: "supported", engineRules: "broker-only", browser: "supported" },
  protectedPaths: () => [],
};
