// CodeBuddy Code: the same tool-rule settings format as Claude Code, in .codebuddy/.
import path from "node:path";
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
  // A new supervisor agent starts in the prompting `default` mode: `acceptEdits` auto-accepts file edits, and the
  // primary checkout (where the supervisor runs) keeps only shared deny rules, so the broker would never see an edit.
  supervisorMode: "default",
  localProfile,
  paseoModel,
  observableSkills: true,
  // sessionMcp stays "unknown": no Paseo source shows how Paseo starts codebuddy (Paseo 0.22.2 was not readable for it).
  capabilities: { sessionMcp: "unknown", rules: "supported", paths: "supported", sandbox: "supported", askChannel: "supported", modes: "supported", engineRules: "supported", browser: "supported" },
  protectedPaths: () => [localProfile.worktreeFile],
  compile: compileToolRules,
  validateRules: (settings) => validateToolRules("codebuddy", settings),
  tools: TOOL_NAMES,
  settingsFiles: (root, home) => toolRuleFiles(localProfile, root, home),
  headlessGaps: (read, root, local, env) => toolRuleGaps(localProfile, read, root, local, env),
  mcp: {
    format: "jsonc",
    serversKey: "mcpServers",
    localProjects: true,
    userFiles: (env, home) => [path.join(home, ".codebuddy", ".mcp.json"), path.join(home, ".codebuddy", "mcp.json"), path.join(home, ".codebuddy.json")],
    projectFiles: (repoPath) => [path.join(repoPath, ".mcp.json"), path.join(repoPath, "mcp.json")],
    envAuth: null,
    credentialAuth: null,
    probe: null,
    unknownDetail: "CodeBuddy keeps live OAuth state in-session; not readable without an agent",
    login: null,
    loginHint: (name) => `open CodeBuddy and click Connect on "${name}" (no headless login)`,
  },
};
