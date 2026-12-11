// CodeBuddy Code: the same tool-rule settings format as Claude Code, in .codebuddy/.
export default {
  id: "codebuddy",
  paseoId: "codebuddy-code",
  modes: { cli: { "accept-edits": "acceptEdits", auto: "auto", plan: "plan" }, flag: "--permission-mode", paseo: {}, bypass: ["bypassPermissions"] },
  localProfile: { init: true, binary: "codebuddy", worktreeFile: ".codebuddy/settings.local.json", settingsDir: ".codebuddy" },
  capabilities: { rules: "supported", paths: "supported", sandbox: "supported", askChannel: "supported", modes: "supported" },
};
