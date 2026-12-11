// Helpers the provider adapters share. Pure: no fs, no process, no imports from policy.mjs (policy.mjs imports the
// adapters, so a helper both need lives here).

export const bash = (...cmds) => cmds.map((c) => `Bash(${c}:*)`);
export const regexEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// One word of a command an agy regex rule accepts: plain characters, no shell operators, quotes or globs.
export const WORD = "[A-Za-z0-9_./:@~%=+][A-Za-z0-9_./:@~%=+-]*";

// The repository's own checks (config `checks`, name to command) are what the test capability runs besides commands.test
// and commands.setup; the broker classifies the same commands as test (broker.mjs). A check is one plain command
// (coherence() refuses a value that joins or hides commands).
export const checkCommands = (config) => [...new Set(Object.values(config?.checks && typeof config.checks === "object" && !Array.isArray(config.checks) ? config.checks : {}).filter((c) => typeof c === "string" && c.trim()).map((c) => c.trim()))];

export const writes = (caps) => caps.includes("write");
// Whether the role's policy reaches the network: push, gh-read or gh-write.
export const needsNetwork = (caps) => caps.some((c) => ["push", "gh-read", "gh-write"].includes(c));

// The placeholders a rule may name, filled per run.
export const PLACEHOLDERS = ["repo", "worktree", "state", "skills", "gitdir", "gitcommon", "test", "setup"];

// Fills {placeholders}; null when an allow rule's value is empty (the rule is left out).
export function fill(rule, vars) {
  let empty = false;
  const out = rule.replace(/\{(\w+)\}/g, (m, k) => {
    if (!PLACEHOLDERS.includes(k)) return m; // {owner} and {repo} inside a gh regex are literal for gh
    const v = vars[k] ?? "";
    if (v === "") empty = true;
    return v;
  });
  return empty ? null : out;
}
