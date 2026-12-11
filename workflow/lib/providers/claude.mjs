// Claude Code: tool rules in .claude/settings.local.json; Paseo asks and the broker answers.
export default {
  id: "claude",
  paseoId: "claude",
  modes: { cli: { "accept-edits": "acceptEdits", auto: "auto", plan: "plan" }, flag: "--permission-mode", paseo: {}, bypass: ["bypassPermissions"] },
  localProfile: { init: true, binary: "claude", worktreeFile: ".claude/settings.local.json", settingsDir: ".claude" },
  capabilities: { rules: "supported", paths: "supported", sandbox: "supported", askChannel: "supported", modes: "supported" },
};
