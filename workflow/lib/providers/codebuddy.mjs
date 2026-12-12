// CodeBuddy Code: the same tool-rule settings format as Claude Code, in .codebuddy/.
import { compileToolRules, TOOL_NAMES, toolRuleFiles, toolRuleGaps, toolRuleProfile, validateToolRules } from "./tool-rules.mjs";

const localProfile = { init: true, binary: "codebuddy", worktreeFile: ".codebuddy/settings.local.json", settingsDir: ".codebuddy", ...toolRuleProfile };

// CodeBuddy offers only `enabled` and `high` through Paseo.
function paseoModel(model, thinking) {
  if (!thinking) return { model, thinking, notes: [] };
  const mapped = ["high", "xhigh", "max"].includes(thinking) ? "high" : "enabled";
  return { model, thinking: mapped, notes: mapped !== thinking ? [`codebuddy effort ${thinking} runs as thinking ${mapped}`] : [] };
}

export default {
  id: "codebuddy",
  paseoId: "codebuddy-code",
  modes: { cli: { "accept-edits": "acceptEdits", auto: "auto", plan: "plan" }, flag: "--permission-mode", paseo: {}, bypass: ["bypassPermissions"] },
  localProfile,
  paseoModel,
  capabilities: { rules: "supported", paths: "supported", sandbox: "supported", askChannel: "supported", modes: "supported", engineRules: "supported" },
  protectedPaths: () => [localProfile.worktreeFile],
  compile: compileToolRules,
  validateRules: (settings) => validateToolRules("codebuddy", settings),
  tools: TOOL_NAMES,
  settingsFiles: (root, home) => toolRuleFiles(localProfile, root, home),
  headlessGaps: (read, root, local, env) => toolRuleGaps(localProfile, read, root, local, env),
};
