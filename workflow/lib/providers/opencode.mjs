// OpenCode: no compiled profile; the broker alone answers its requests. Its editing agent is `build`.
export default {
  id: "opencode",
  paseoId: "opencode",
  modes: { cli: undefined, flag: null, paseo: { "accept-edits": "build" }, bypass: [] },
  localProfile: { init: false, binary: null, worktreeFile: null, settingsDir: null },
  capabilities: { rules: "broker-only", paths: "broker-only", sandbox: "broker-only", askChannel: "supported", modes: "supported", engineRules: "broker-only" },
  protectedPaths: () => [],
};
