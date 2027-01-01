// Claude Code: tool rules in .claude/settings.local.json; Paseo asks and the broker answers.
import path from "node:path";
import { compileToolRules, TOOL_NAMES, toolRuleFiles, toolRuleGaps, toolRuleProfile, validateToolRules } from "./tool-rules.mjs";

const localProfile = { init: true, binary: "claude", worktreeFile: ".claude/settings.local.json", settingsDir: ".claude", ...toolRuleProfile };

// Claude aliases Paseo does not list (it lists `opus`, but not `haiku` or `sonnet`): resolved to full ids.
const ALIASES = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5" };

export default {
  id: "claude",
  paseoId: "claude",
  modes: { cli: { "accept-edits": "acceptEdits", auto: "auto", plan: "plan" }, flag: "--permission-mode", paseo: {}, bypass: ["bypassPermissions"] },
  // A new supervisor agent starts in the prompting `default` mode: `acceptEdits` auto-accepts file edits, and the
  // primary checkout (where the supervisor runs) keeps only shared deny rules, so the broker would never see an edit.
  supervisorMode: "default",
  localProfile,
  paseoModel: (model, thinking) => ({ model: ALIASES[model] ?? model, thinking, notes: [] }),
  // `identity session --provider claude` can write env.PATH into localProfile.worktreeFile.
  localEnvPath: true,
  // An installed agent .md keeps its `model:` frontmatter (the kit writes Claude aliases there).
  keepsModelFrontmatter: true,
  observableSkills: true,
  // sessionMcp: Paseo 0.22.2 `providers/claude/agent.js` sets `supportsMcpServers: true`. For some Claude versions Paseo skips
  // the external servers after an MCP initialize error and gives only a warning (`skipExternalMcp`); no signal of it is read.
  capabilities: { sessionMcp: "supported", rules: "supported", paths: "supported", sandbox: "supported", askChannel: "supported", modes: "supported", engineRules: "supported", browser: "supported" },
  // The provider's auto-memory directory for a run whose working directory is `root`: the slug is the one of the run's project directory.
  memoryDir: (root, home) => (root && home ? path.join(home, ".claude", "projects", root.replace(/[/.]/g, "-"), "memory") : null),
  protectedPaths: () => [localProfile.worktreeFile],
  compile: compileToolRules,
  validateRules: (settings) => validateToolRules("claude", settings),
  tools: TOOL_NAMES,
  // The user, repository and local settings files a headless run reads, and what they still leave out.
  settingsFiles: (root, home) => toolRuleFiles(localProfile, root, home),
  headlessGaps: (read, root, local, env) => toolRuleGaps(localProfile, read, root, local, env),
  // Where `apm-flow mcp list` reads this provider's MCP servers and how it checks their login (pure facts, no IO).
  mcp: {
    format: "json",
    serversKey: "mcpServers",
    localProjects: true,
    userFiles: (env, home) => [path.join(env.CLAUDE_CONFIG_DIR || home, ".claude.json")],
    projectFiles: (repoPath) => [path.join(repoPath, ".mcp.json")],
    envAuth: null,
    credentialAuth: null,
    probe: { command: "claude", args: ["mcp", "list"], format: "text-list", stdoutOnError: true },
    unknownDetail: "live OAuth status unavailable from claude mcp list",
    login: { command: "claude", args: (name) => ["mcp", "login", name] },
  },
};
