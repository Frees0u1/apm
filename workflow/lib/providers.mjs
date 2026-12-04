// Provider adapters: how to run an agent headless, where its skills and agents live, how to read its quota.
// A provider missing here can still be used by defining `providers.<name>.command` in .github/apm.yml.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = () => process.env.HOME || os.homedir();
const codexHome = () => process.env.CODEX_HOME || path.join(home(), ".codex");

export const PROVIDERS = {
  claude: {
    // Edits are allowed; other tools follow the user's Claude Code permission settings. Skipping all permission
    // checks is an explicit opt-in in .github/apm.yml (see the template), never a default.
    command: ["claude", "-p", "{prompt}", "--model={model}", "--permission-mode", "acceptEdits"],
    // Tiers name models, so models and roles can say how much model a job needs; any value may also be a model id.
    tiers: { light: "haiku", standard: "sonnet", deep: "opus" },
    models: { S: "standard", default: "deep" },
    roles: { verifier: "standard" },
    // Read-only review: the code-review skill inside a session, or headless through the CLI.
    review: {
      skill: "code-review",
      command: ["claude", "-p", "--model={model}", "Run the code-review skill (/code-review) on the changes {base}...{head}, only these files: {files}. Focus: {focus}. Read only: no edits, commits or pushes. Start the report with the exact tool you invoked; if it is unavailable, say the review was not done."],
    },
    skillsDir: { user: () => path.join(home(), ".claude", "skills"), project: ".claude/skills" },
    agentsDir: { user: () => path.join(home(), ".claude", "agents"), project: ".claude/agents", format: "md" },
    quota: probeClaude,
    // Optional overseer guard (workflow/hooks/overseer-guard.mjs): the settings file that registers PreToolUse hooks.
    hookSettings: { user: () => path.join(home(), ".claude", "settings.json"), project: ".claude/settings.json" },
  },
  codex: {
    // Sandboxed workspace writes (Codex CLI 0.173.0: `exec --sandbox workspace-write`; exec never asks for approval).
    // Bypassing the sandbox is an explicit opt-in in .github/apm.yml.
    command: ["codex", "exec", "--sandbox", "workspace-write", "-C", "{cwd}", "--model={model}", "{prompt}"],
    models: {},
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
    quota: readCodexQuota,
  },
};

export const providerNames = (config = { providers: {} }) => [...new Set([...Object.keys(PROVIDERS), ...Object.keys(config.providers || {})])];

export function resolveProvider(config, name) {
  const base = PROVIDERS[name] || {};
  const over = config.providers?.[name] || {};
  const command = over.command || base.command;
  if (!command) throw new Error(`Unknown provider "${name}". Define providers.${name}.command in .github/apm.yml.`);
  return { name, ...base, ...over, command, models: { ...(base.models || {}), ...(over.models || {}) }, tiers: { ...(base.tiers || {}), ...(over.tiers || {}) }, roles: { ...(base.roles || {}), ...(over.roles || {}) }, review: { ...(base.review || {}), ...(over.review || {}) }, prefix: `[${name}]` };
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

// Quota: { windows: [{ name, usedPercent, resetsAt (epoch s) }], error } or null when unknown.
export const effectiveUsed = (w, now = Date.now()) => (w.resetsAt && w.resetsAt * 1000 <= now ? 0 : w.usedPercent ?? 0);
export const quotaExceeded = (q, pct, now = Date.now()) => Boolean(q?.error) || (q?.windows || []).some((w) => effectiveUsed(w, now) >= pct);

// One cheap headless call; its stream reports the subscription windows.
export function probeClaude() {
  const r = spawnSync("claude", ["-p", "ok", "--model", "haiku", "--output-format", "stream-json", "--verbose"], { cwd: os.tmpdir(), encoding: "utf8", timeout: 90_000 });
  const out = `${r.stdout || ""}\n${r.stderr || ""}`;
  return parseClaudeQuota(out) ?? { windows: [], error: (out.match(/hit your [a-z0-9 -]+limit[^"\n]*/i) || [r.error?.message || "probe failed"])[0] };
}
export function parseClaudeQuota(stream) {
  const line = stream.split("\n").filter((l) => l.includes('"rate_limit_event"')).at(-1);
  if (!line) return null;
  const w = JSON.parse(line).rate_limit_info?.unifiedWindows || {};
  const win = (name, x) => (x ? [{ name, usedPercent: Math.round((x.utilization ?? 0) * 100), resetsAt: x.resetsAt ?? null }] : []);
  return { windows: [...win("5h", w.five_hour), ...win("7d", w.seven_day)], error: null };
}

// Codex writes rate_limits into its session logs; read the newest sessions of today and yesterday.
export function readCodexQuota(now = Date.now(), root = codexHome()) {
  const files = [0, 1]
    .map((d) => path.join(root, "sessions", ...new Date(now - d * 86400_000).toISOString().slice(0, 10).split("-")))
    .filter((dir) => fs.existsSync(dir))
    .flatMap((dir) => fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(dir, f)))
    .map((file) => ({ file, mtime: fs.statSync(file).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 3);
  for (const { file } of files) {
    const q = parseCodexQuota(tail(file, 256 * 1024));
    if (q) return q;
  }
  return null;
}
export function parseCodexQuota(text) {
  let found = null;
  for (const line of text.split("\n")) {
    if (!line.includes('"rate_limits"')) continue;
    try {
      const rl = JSON.parse(line)?.payload?.rate_limits;
      if (rl && (rl.primary || rl.secondary)) found = rl; // an all-null record after hitting the limit does not count
    } catch {}
  }
  if (!found) return null;
  const win = (name, x) => (x && typeof x.used_percent === "number" ? [{ name, usedPercent: x.used_percent, resetsAt: x.resets_at ?? null }] : []);
  return { windows: [...win("primary", found.primary), ...win("secondary", found.secondary)], error: null };
}
function tail(file, bytes) {
  const size = fs.statSync(file).size;
  const start = Math.max(0, size - bytes);
  const buf = Buffer.alloc(size - start);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, buf, 0, buf.length, start);
  } finally {
    fs.closeSync(fd);
  }
  return buf.toString("utf8");
}

// Flags that turn off a provider's permission checks or sandbox. Agents run on issue and PR text, so these are opt-in.
export const UNSANDBOXED_FLAGS = ["--dangerously-skip-permissions", "--dangerously-bypass-approvals-and-sandbox"];
export const isUnsandboxed = (command = []) => command.some((a) => UNSANDBOXED_FLAGS.includes(a));

// What a headless run with the default (checked or sandboxed) command still cannot do, judged from the provider's own
// settings files. read(path) -> text | null. Returns the gaps to report; [] when allowed or when the check is unknown.
// shortcut: a text check of the settings files, not the provider's full permission evaluation; it can miss
// equivalent rules written differently (wildcards, managed settings), which is why doctor only warns.
export const HEADLESS_ACCESS = {
  claude(read, root) {
    const files = [path.join(home(), ".claude", "settings.json"), path.join(root, ".claude", "settings.json"), path.join(root, ".claude", "settings.local.json")];
    const allow = files.flatMap((f) => {
      try {
        return JSON.parse(read(f) || "{}").permissions?.allow || [];
      } catch {
        return [];
      }
    });
    const has = (re) => allow.some((rule) => re.test(rule));
    return [
      ...(has(/^Bash\(git push\b/) || has(/^Bash\(git\b[: ]?\*?\)$/) ? [] : ["`git push` is not allowed (permissions.allow: \"Bash(git push:*)\")"]),
      ...(has(/^Bash\(gh\b/) ? [] : ["`gh` is not allowed (permissions.allow: \"Bash(gh:*)\")"]),
    ];
  },
  codex(read) {
    const config = read(path.join(codexHome(), "config.toml")) || "";
    // The section runs up to the next header line; values such as `writable_roots = [...]` may contain brackets.
    const section = /^\[sandbox_workspace_write\][ \t]*(?:#.*)?$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(config)?.[1] ?? "";
    return /^\s*network_access\s*=\s*true\b/m.test(section) ? [] : ["the workspace-write sandbox has no network, so push and gh fail ([sandbox_workspace_write] network_access = true)"];
  },
};
