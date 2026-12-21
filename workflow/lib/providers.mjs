// Provider adapters: how to run an agent headless, where its skills and agents live, and the quota pool (quotaGroup) an agy model bills to.
// A provider missing here can still be used by defining `providers.<name>.command` in .github/apm.yml.
import os from "node:os";
import path from "node:path";
import { PROVIDER_IDS, providerFor } from "./providers/index.mjs";

const home = () => process.env.HOME || os.homedir();
const codexHome = () => process.env.CODEX_HOME || path.join(home(), ".codex");

export const PROVIDERS = {
  claude: {
    // Edits are allowed; other tools follow the user's Claude Code permission settings. Skipping all permission
    // checks is an explicit opt-in in .github/apm.yml (see the template), never a default.
    command: ["claude", "-p", "{prompt}", "--model={model}", "--effort={effort}", "--permission-mode", "acceptEdits"],
    permissionModes: providerFor("claude").modes.cli,
    modeFlag: providerFor("claude").modes.flag,
    // Tiers name models, so models and roles can say how much model a job needs; any value may also be a model id.
    tiers: { light: "haiku", standard: "sonnet", deep: "opus" },
    // Unsized work (no Size label) runs as M: medium effort, not the deepest setting. Size picks the model list,
    // efforts picks the reasoning depth.
    models: { S: "standard", M: ["standard", "deep"], L: "deep", Design: "deep", default: "M" },
    roles: { verifier: "standard" },
    efforts: { light: "low", standard: "medium", deep: "high", M: "medium", default: "medium" },
    // Read-only review: the code-review skill inside a session, or headless through the CLI.
    review: {
      skill: "code-review",
      command: ["claude", "-p", "--model={model}", "--effort={effort}", "Run the code-review skill (/code-review) on the changes {base}...{head}, only these files: {files}. Focus: {focus}. Read only: no edits, commits or pushes. Start the report with the exact tool you invoked; if it is unavailable, say the review was not done."],
    },
    skillsDir: { user: () => path.join(home(), ".claude", "skills"), project: ".claude/skills" },
    agentsDir: { user: () => path.join(home(), ".claude", "agents"), project: ".claude/agents", format: "md" },
    // Optional supervisor guard (workflow/hooks/supervisor-guard.mjs): the settings file that registers PreToolUse hooks.
    hookSettings: { user: () => path.join(home(), ".claude", "settings.json"), project: ".claude/settings.json" },
  },
  codex: {
    // Sandboxed workspace writes (Codex CLI 0.173.0: `exec --sandbox workspace-write`; exec never asks for approval).
    // Bypassing the sandbox is an explicit opt-in in .github/apm.yml.
    command: ["codex", "exec", "--sandbox", "workspace-write", "-C", "{cwd}", "--model={model}", "{prompt}"],
    models: {},
    efforts: {},
    // Codex's built-in reviewer, in its default read-only sandbox.
    review: {
      skill: null,
      command: ["codex", "exec", "review", "--base", "{base}", "Review only these files: {files}. Focus: {focus}. Read only. Start the report with the exact tool you invoked."],
    },
    // Codex reads skills from .agents/skills (repository) and ~/.agents/skills (user); ~/.codex/skills is legacy.
    skillsDir: { user: () => path.join(home(), ".agents", "skills"), project: ".agents/skills" },
    legacySkillsDir: () => path.join(codexHome(), "skills"),
    // Custom agents are TOML files: name, description, developer_instructions.
    agentsDir: { user: () => path.join(codexHome(), "agents"), project: ".codex/agents", format: "toml" },
  },
  agy: {
    // Antigravity CLI: accept-edits by default (safe); set dispatch.permissionMode: auto in .github/apm.yml for auto mode.
    // Effort is encoded in the model name (e.g. gemini-4-neon-medium); agy rejects --effort alongside a depth-suffixed model.
    command: ["agy", "-p", "{prompt}", "--model={model}", "--mode", "accept-edits"],
    permissionModes: providerFor("agy").modes.cli,
    modeFlag: providerFor("agy").modes.flag,
    tiers: { light: "gemini-4-carbon-low", standard: "gemini-4-neon-medium", deep: "gemini-4-neon-high" },
    models: { S: ["standard"], M: ["standard", "deep"], L: ["gemini-4-neon-xhigh", "deep"], default: "M" },
    roles: { verifier: "standard", reviewer: "standard", planner: "deep", setup: "light" },
    efforts: { light: "low", standard: "medium", deep: "high", M: "medium", default: "medium" },
    // agy tracks Gemini and Claude/GPT quotas in separate buckets; address them as agy:gemini and agy:claude-gpt.
    pools: {
      gemini: {
        quotaGroup: "gemini",
        tiers: { light: "gemini-4-carbon-low", standard: "gemini-4-neon-medium", deep: "gemini-4-neon-high" },
        models: {
          S: ["gemini-4-neon-medium", "gemini-4-carbon-high"],
          M: ["gemini-4-neon-medium", "gemini-4-neon-high"],
          L: ["gemini-4-neon-xhigh", "gemini-4-neon-high"],
          Explore: ["gemini-4-neon-medium"],
          Design: ["gemini-4-neon-high"],
          default: "M",
        },
        roles: { verifier: ["gemini-4-neon-medium"], reviewer: ["gemini-4-neon-medium"], planner: ["gemini-4-neon-high"], setup: ["gemini-4-carbon-low"] },
        efforts: { light: "low", standard: "medium", deep: "high", M: "medium", default: "medium" },
      },
      "claude-gpt": {
        quotaGroup: "claude-gpt",
        tiers: { light: "claude-sonnet-5-5-low", standard: "claude-sonnet-5-5-high", deep: "claude-opus-5-5-high" },
        models: {
          S: ["claude-sonnet-5-5-medium", "claude-sonnet-5-5-low"],
          M: ["claude-sonnet-5-5-medium", "claude-sonnet-5-5-high"],
          L: ["claude-opus-5-5-high"],
          Explore: ["claude-sonnet-5-5-high"],
          Design: ["claude-opus-5-5-high"],
          default: "M",
        },
        roles: { verifier: ["claude-sonnet-5-5-high"], reviewer: ["claude-sonnet-5-5-high"], planner: ["claude-opus-5-5-high"], setup: ["claude-sonnet-5-5-low"] },
        efforts: { light: "low", standard: "medium", deep: "high", M: "medium", default: "medium" },
      },
    },
    review: {
      skill: null,
      command: ["agy", "-p", "Review the changes {base}...{head}, only these files: {files}. Focus: {focus}. Read only: no edits, commits or pushes. Start the report with the exact tool you invoked; if it is unavailable, say the review was not done.", "--model={model}", "--mode", "plan"],
    },
    skillsDir: { user: () => path.join(home(), ".gemini", "config", "skills"), project: ".agents/skills" },
    // Antigravity CLI also discovers skills under ~/.gemini/skills (user) and ~/.agents/skills (shared).
    extraSkillsDirs: () => [path.join(home(), ".gemini", "skills"), path.join(home(), ".agents", "skills")],
  },
  codebuddy: {
    // CodeBuddy Code (codebuddy|cbc): edits are allowed, other tools follow the user's settings. Skipping all
    // permission checks is an explicit opt-in in .github/apm.yml (--dangerously-skip-permissions), never a default.
    command: ["codebuddy", "-p", "{prompt}", "--model={model}", "--effort={effort}", "--permission-mode", "acceptEdits"],
    permissionModes: providerFor("codebuddy").modes.cli,
    modeFlag: providerFor("codebuddy").modes.flag,
    // Tiers name models, so models and roles can say how much model a job needs; any value may also be a model id.
    tiers: { light: "hy4flash", standard: "hy4std", deep: "deepseek-v4-pro" },
    // Unsized work (no Size label) runs as M: medium effort, not the deepest setting. Size picks the model list,
    // efforts picks the reasoning depth.
    models: { S: "standard", M: ["standard", "deep"], L: "deep", Design: "deep", default: "M" },
    roles: { verifier: "standard" },
    efforts: { light: "low", standard: "medium", deep: "high", M: "medium", default: "medium" },
    // Read-only review: the code-review skill inside a session, or headless through the CLI.
    review: {
      skill: "code-review",
      command: ["codebuddy", "-p", "--model={model}", "--effort={effort}", "Run the code-review skill (/code-review) on the changes {base}...{head}, only these files: {files}. Focus: {focus}. Read only: no edits, commits or pushes. Start the report with the exact tool you invoked; if it is unavailable, say the review was not done."],
    },
    skillsDir: { user: () => path.join(home(), ".codebuddy", "skills"), project: ".codebuddy/skills" },
    agentsDir: { user: () => path.join(home(), ".codebuddy", "agents"), project: ".codebuddy/agents", format: "md" },
  },
  opencode: {
    // OpenCode (`opencode run`): the run uses the user's configured model unless a tier or model is set
    // (providers.opencode.tiers / models, in OpenCode's `provider/model` form). It has no effort flag and no
    // accept-edits mode: its default agent edits inside the worktree, other tools follow the user's OpenCode
    // permission settings. `--auto` (approve whatever is not denied) is an explicit opt-in in the profile.
    command: ["opencode", "run", "--model={model}", "{prompt}"],
    models: {},
    efforts: {},
    // Read-only review: OpenCode's built-in `plan` agent.
    review: {
      skill: null,
      command: ["opencode", "run", "--agent", "plan", "--model={model}", "Review the changes {base}...{head}, only these files: {files}. Focus: {focus}. Read only: no edits, commits or pushes. Start the report with the exact tool you invoked; if it is unavailable, say the review was not done."],
    },
    // OpenCode reads skills from ~/.config/opencode/skills and .opencode/skills (it also reads .agents/skills).
    skillsDir: { user: () => path.join(process.env.XDG_CONFIG_HOME || path.join(home(), ".config"), "opencode", "skills"), project: ".opencode/skills" },
  },
  muse: {
    // Muse Code (`muse exec`): Meta's automation posture — approvals off with the OS sandbox on — the
    // workspace trusted, without which project skills are skipped, and `request_user_input` withheld, since a
    // headless run answers the maintainer through its report, never through that tool. The role's compiled sandbox flags
    // (policy.mjs) and the local profile (`apm-flow permissions init muse`) set the sandbox per role; the
    // sandbox refuses writes outside the worktree, so APM state writes need the profile's disableSandbox
    // opt-in, and `--yolo` (approval and sandbox off) stays an explicit opt-in, never a default. Tiers mirror Claude's: Ember is priced like Haiku 5.5,
    // Spark 1.3 is the coding workhorse like Sonnet, Wonder is the flagship like Opus.
    command: ["muse", "exec", "--model={model}", "--effort={effort}", "--disable-approval", "--trust-workspace", "--disable-request-user-input", "{prompt}"],
    tiers: { light: "muse-ember-1.0", standard: "muse-spark-1.3", deep: "muse-wonder-1.0" },
    // Unsized work (no Size label) runs as M: medium effort, not the deepest setting. Size picks the model list,
    // efforts picks the reasoning depth.
    models: { S: "standard", M: ["standard", "deep"], L: "deep", Design: "deep", default: "M" },
    roles: { verifier: "standard" },
    efforts: { light: "low", standard: "medium", deep: "high", M: "medium", default: "medium" },
    review: {
      skill: null,
      command: ["muse", "exec", "--model={model}", "--effort={effort}", "--disable-approval", "--trust-workspace", "--disable-request-user-input", "--disable-write", "--sandbox-network", "restricted", "Review the changes {base}...{head}, only these files: {files}. Focus: {focus}. Read only: no edits, commits or pushes. Start the report with the exact tool you invoked; if it is unavailable, say the review was not done."],
    },
    // Muse reads its own user skills from ${XDG_CONFIG_HOME:-~/.config}/muse/skills and project skills from
    // .agents/skills; it also reads ~/.agents/skills as foreign personal skills, where its own copy wins. The kit
    // installs to Muse's own directory: ~/.agents/skills is Codex's user directory, and installing there would
    // overwrite Codex's copies (the installed binding names the provider it was installed for).
    skillsDir: { user: () => path.join(process.env.XDG_CONFIG_HOME || path.join(home(), ".config"), "muse", "skills"), project: ".agents/skills" },
    extraSkillsDirs: () => [path.join(home(), ".agents", "skills")],
  },
};

export const providerNames = (config = { providers: {} }) => [...new Set([...Object.keys(PROVIDERS), ...Object.keys(config.providers || {})])];

// The CLI names `apm-flow setup` probes when `--provider` is omitted: every built-in adapter, in adapter order.
export const discoverableProviders = () => Object.keys(PROVIDERS);

// Parse "<provider>" or "<provider>:<pool>" into { provider, pool, id }.
export function parseTarget(target = "") {
  const s = String(target || "");
  const i = s.indexOf(":");
  if (i < 0) return { provider: s, pool: null, id: s };
  return { provider: s.slice(0, i), pool: s.slice(i + 1) || null, id: s };
}

// Ordered list of provider targets ("claude", "agy:gemini", ...) participating in a role (first is primary, rest are fallbacks).
export function roleProviders(config, role = "implementer") {
  const fromRoles = config.dispatch?.roles?.[role];
  if (Array.isArray(fromRoles) && fromRoles.length) return [...fromRoles];
  if (typeof fromRoles === "string" && fromRoles) return [fromRoles];
  if (role === "reviewer" && config.review?.providers?.length) return [...config.review.providers];
  if (config.dispatch?.providers?.length) return [...config.dispatch.providers];
  return [config.dispatch?.provider || "claude"];
}

// A bare base target ("agy") is redundant when the same base also has pooled targets ("agy:gemini"): per-pool
// targets already track that base's quota, pauses and runs separately, while the bare entry would add a second tile
// with no windows of its own. Drop it so every union over enabled targets tracks per pool. Per-role fallback order
// (`roleProviders`) is left untouched: an explicit list there is the author's dispatch order.
export function normalizeTargets(targets) {
  const list = [...new Set((targets || []).filter(Boolean))];
  const pooledBases = new Set(list.filter((t) => parseTarget(t).pool).map((t) => parseTarget(t).provider));
  return list.filter((t) => {
    const { provider, pool } = parseTarget(t);
    return pool || !pooledBases.has(provider);
  });
}

// Every provider target (preserving :pool) enabled across dispatch, per-role routing and review.
export function allParticipatingTargets(config) {
  const roles = Object.values(config.dispatch?.roles || {}).flatMap((v) => (Array.isArray(v) ? v : v ? [v] : []));
  return normalizeTargets([config.dispatch?.provider, ...(config.dispatch?.providers || []), ...roles, ...(config.review?.providers || [])]);
}

// Every unique base provider CLI enabled across dispatch, per-role routing and review.
export const allParticipatingProviders = (config) => [...new Set(allParticipatingTargets(config).map((t) => parseTarget(t).provider))];

export function resolveProvider(config, target) {
  const { provider: name, pool, id } = parseTarget(target);
  const base = PROVIDERS[name] || {};
  const over = config.providers?.[name] || {};
  const basePool = pool ? base.pools?.[pool] : null;
  const overPool = pool ? over.pools?.[pool] : null;
  if (pool && !basePool && !overPool) throw new Error(`Unknown pool "${pool}" on provider "${name}". Define providers.${name}.pools.${pool} in .github/apm.yml.`);
  const command = overPool?.command || over.command || basePool?.command || base.command;
  if (!command) throw new Error(`Unknown provider "${name}". Define providers.${name}.command in .github/apm.yml.`);
  const poolObj = { ...(basePool || {}), ...(overPool || {}) };
  return {
    name,
    pool,
    target: id,
    ...base,
    ...over,
    ...poolObj,
    command,
    quotaGroup: poolObj.quotaGroup ?? over.quotaGroup ?? base.quotaGroup ?? null,
    models: { ...(base.models || {}), ...(over.models || {}), ...(basePool?.models || {}), ...(overPool?.models || {}) },
    tiers: { ...(base.tiers || {}), ...(over.tiers ?? {}), ...(basePool?.tiers || {}), ...(overPool?.tiers ?? {}) },
    roles: { ...(base.roles || {}), ...(over.roles ?? {}), ...(basePool?.roles || {}), ...(overPool?.roles ?? {}) },
    efforts: { ...(base.efforts || {}), ...(over.efforts ?? {}), ...(basePool?.efforts || {}), ...(overPool?.efforts ?? {}) },
    review: { ...(base.review || {}), ...(over.review || {}), ...(basePool?.review || {}), ...(overPool?.review || {}) },
    prefix: `[${name}]`,
  };
}

// Rewrites the provider's mode flag (--permission-mode for claude, --mode for agy) to match dispatch.permissionMode.
export function applyPermissionMode(command, provider, mode) {
  if (!mode || !provider.permissionModes?.[mode]) return [...command];
  const mapped = provider.permissionModes[mode];
  const out = [...command];
  for (const flagName of provider.modeFlag ? [provider.modeFlag] : ["--permission-mode", "--mode"]) {
    const i = out.indexOf(flagName);
    if (i >= 0 && i + 1 < out.length) {
      out[i + 1] = mapped;
      return out;
    }
    const eq = out.findIndex((a) => a.startsWith(`${flagName}=`));
    if (eq >= 0) {
      out[eq] = `${flagName}=${mapped}`;
      return out;
    }
  }
  return out;
}

// Fills {placeholders}; an argument whose placeholder expands to an empty value is dropped (e.g. "--model={model}").
export function expandCommand(template, vars) {
  const out = [];
  for (const arg of template) {
    let empty = false;
    const value = arg.replace(/\{(\w+)\}/g, (_, k) => {
      const v = vars[k] ?? "";
      if (v === "") empty = true;
      return v;
    });
    if (!empty) out.push(value);
  }
  return out;
}

// Flags that turn off a provider's permission checks or sandbox. Agents run on issue and PR text, so these are opt-in.
export const UNSANDBOXED_FLAGS = ["--dangerously-skip-permissions", "--dangerously-bypass-approvals-and-sandbox", "--yolo", "--auto"];
export const isUnsandboxed = (command = []) => command.some((a) => UNSANDBOXED_FLAGS.includes(a));

// A provider's settings files, user then repository then the compiled local file, from its registry adapter. `home`
// defaults to the user's home directory.
export const settingsFiles = (id, root, userHome = home()) => providerFor(id).settingsFiles(root, userHome);

// What a headless run with the default (checked or sandboxed) command still cannot do, judged from the provider's own
// settings files, by each adapter's `headlessGaps`. read(path) -> text | null. Returns the gaps to report; [] when
// allowed. Only the providers whose adapter has one are here. It can miss equivalent rules written differently
// (wildcards, managed settings), which is why doctor only warns.
export const HEADLESS_ACCESS = Object.fromEntries(
  PROVIDER_IDS.filter((id) => providerFor(id).headlessGaps).map((id) => [id, (read, root, local) => providerFor(id).headlessGaps(read, root, local, { home: home(), codexHome: codexHome() })]),
);

