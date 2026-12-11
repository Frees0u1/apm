// Muse Code: compiled to sandbox flags. Its modes are approval postures: a writer asks when no rule covers the action
// (the broker answers), a read-only role denies what no rule covers; `allowAll` turns approvals off.
export default {
  id: "muse",
  paseoId: "muse",
  modes: { cli: undefined, flag: null, paseo: { "accept-edits": "promptUnmatched", plan: "denyUnmatched" }, bypass: ["allowAll"] },
  localProfile: { init: true, binary: "muse", worktreeFile: null, settingsDir: null },
  capabilities: { rules: "supported", paths: "broker-only", sandbox: "supported", askChannel: "supported", modes: "supported" },
};
