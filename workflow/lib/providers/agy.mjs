// Antigravity CLI: action(target) rules; it cannot ask, so only its rules apply.
export default {
  id: "agy",
  paseoId: "antigravity",
  modes: { cli: { "accept-edits": "accept-edits", auto: "auto", plan: "plan" }, flag: "--mode", paseo: {}, bypass: [] },
  localProfile: { init: true, binary: null, worktreeFile: null, settingsDir: null },
  capabilities: { rules: "supported", paths: "supported", sandbox: "supported", askChannel: "none", modes: "supported" },
};
