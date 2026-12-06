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
    command: ["claude", "-p", "{prompt}", "--model={model}", "--effort={effort}", "--permission-mode", "acceptEdits"],
    permissionModes: { "accept-edits": "acceptEdits", auto: "auto", plan: "plan" },
    // Tiers name models, so models and roles can say how much model a job needs; any value may also be a model id.
    tiers: { light: "haiku", standard: "sonnet", deep: "opus" },
    // Unsized work (no Size label) runs as M: medium effort, not the deepest setting. Size picks the model list,
    // efforts picks the reasoning depth.
    models: { S: "standard", M: ["deep", "standard"], L: "deep", Design: "deep", default: "M" },
    roles: { verifier: "standard", deployer: "standard" },
    efforts: { light: "low", standard: "medium", deep: "high", M: "medium", default: "medium" },
    // Read-only review: the code-review skill inside a session, or headless through the CLI.
    review: {
      skill: "code-review",
      command: ["claude", "-p", "--model={model}", "--effort={effort}", "Run the code-review skill (/code-review) on the changes {base}...{head}, only these files: {files}. Focus: {focus}. Read only: no edits, commits or pushes. Start the report with the exact tool you invoked; if it is unavailable, say the review was not done."],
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
    quota: readCodexQuota,
  },
  agy: {
    // Antigravity CLI: accept-edits by default (safe); set dispatch.permissionMode: auto in .github/apm.yml for auto mode.
    // Effort is encoded in the model name (e.g. gemini-4-neon-medium); agy rejects --effort alongside a depth-suffixed model.
    command: ["agy", "-p", "{prompt}", "--model={model}", "--mode", "accept-edits"],
    permissionModes: { "accept-edits": "accept-edits", auto: "auto", plan: "plan" },
    tiers: { light: "gemini-4-carbon-low", standard: "gemini-4-neon-medium", deep: "gemini-4-neon-high" },
    models: { S: ["standard"], M: ["standard", "deep"], L: ["gemini-4-neon-xhigh", "deep"], default: "M" },
    roles: { verifier: "standard", reviewer: "standard", planner: "deep", deployer: "standard", setup: "light" },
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
        roles: { verifier: ["gemini-4-neon-medium"], reviewer: ["gemini-4-neon-medium"], planner: ["gemini-4-neon-high"], deployer: ["gemini-4-neon-medium"], setup: ["gemini-4-carbon-low"] },
        efforts: { light: "low", standard: "medium", deep: "high", M: "medium", default: "medium" },
      },
      "claude-gpt": {
        quotaGroup: "claude-gpt",
        tiers: { light: "claude-sonnet-5-5-low", standard: "claude-sonnet-5-5-high", deep: "claude-opus-5-5-high" },
        models: {
          S: ["claude-sonnet-5-5-high", "claude-sonnet-5-5-medium"],
          M: ["claude-opus-5-5-medium", "claude-sonnet-5-5-high"],
          L: ["claude-opus-5-5-high"],
          Explore: ["claude-sonnet-5-5-high"],
          Design: ["claude-opus-5-5-high"],
          default: "M",
        },
        roles: { verifier: ["claude-sonnet-5-5-high"], reviewer: ["claude-sonnet-5-5-high"], planner: ["claude-opus-5-5-high"], deployer: ["claude-sonnet-5-5-high"], setup: ["claude-sonnet-5-5-low"] },
        efforts: { light: "low", standard: "medium", deep: "high", M: "medium", default: "medium" },
      },
    },
    review: {
      skill: null,
      command: ["agy", "-p", "Review the changes {base}...{head}, only these files: {files}. Focus: {focus}. Read only: no edits, commits or pushes. Start the report with the exact tool you invoked; if it is unavailable, say the review was not done.", "--model={model}", "--mode", "plan"],
    },
    // agy keeps no readable transcript, so the dispatcher asks for a JSON result and records its usage (stats.mjs).
    result: { args: ["--output-format", "json"], parse: parseAgyResult },
    skillsDir: { user: () => path.join(home(), ".gemini", "config", "skills"), project: ".agents/skills" },
    // Antigravity CLI also discovers shared skills under ~/.agents/skills (checked read-only for designSkills).
    extraSkillsDirs: () => [path.join(home(), ".agents", "skills")],
    quota: probeAgy,
  },
  codebuddy: {
    // CodeBuddy Code (codebuddy|cbc): edits are allowed, other tools follow the user's settings. Skipping all
    // permission checks is an explicit opt-in in .github/apm.yml (--dangerously-skip-permissions), never a default.
    command: ["codebuddy", "-p", "{prompt}", "--model={model}", "--effort={effort}", "--permission-mode", "acceptEdits"],
    permissionModes: { "accept-edits": "acceptEdits", auto: "auto", plan: "plan" },
    // Tiers name models, so models and roles can say how much model a job needs; any value may also be a model id.
    tiers: { light: "hy4flash", standard: "hy4std", deep: "deepseek-v4-pro" },
    // Unsized work (no Size label) runs as M: medium effort, not the deepest setting. Size picks the model list,
    // efforts picks the reasoning depth.
    models: { S: "standard", M: ["deep", "standard"], L: "deep", Design: "deep", default: "M" },
    roles: { verifier: "standard", deployer: "standard" },
    efforts: { light: "low", standard: "medium", deep: "high", M: "medium", default: "medium" },
    // Read-only review: the code-review skill inside a session, or headless through the CLI.
    review: {
      skill: "code-review",
      command: ["codebuddy", "-p", "--model={model}", "--effort={effort}", "Run the code-review skill (/code-review) on the changes {base}...{head}, only these files: {files}. Focus: {focus}. Read only: no edits, commits or pushes. Start the report with the exact tool you invoked; if it is unavailable, say the review was not done."],
    },
    skillsDir: { user: () => path.join(home(), ".codebuddy", "skills"), project: ".codebuddy/skills" },
    agentsDir: { user: () => path.join(home(), ".codebuddy", "agents"), project: ".codebuddy/agents", format: "md" },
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
  if (role === "lander") {
    const impl = config.dispatch?.roles?.implementer;
    if (Array.isArray(impl) && impl.length) return [...impl];
    if (typeof impl === "string" && impl) return [impl];
  }
  if (config.dispatch?.providers?.length) return [...config.dispatch.providers];
  return [config.dispatch?.provider || "claude"];
}

// Every provider target (preserving :pool) enabled across dispatch, per-role routing and review.
export function allParticipatingTargets(config) {
  const roles = Object.values(config.dispatch?.roles || {}).flatMap((v) => (Array.isArray(v) ? v : v ? [v] : []));
  return [...new Set([config.dispatch?.provider, ...(config.dispatch?.providers || []), ...roles, ...(config.review?.providers || [])].filter(Boolean))];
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
  for (const flagName of ["--permission-mode", "--mode"]) {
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

// The command with the provider's result-format flags added, when it runs the provider's own CLI (not a wrapper
// script) and does not set the format already (--output-format, -o). They go before a `--` that ends the options.
export function withResultFormat(args, provider) {
  const extra = provider.result?.args || [];
  const end = args.indexOf("--");
  const options = end < 0 ? args : args.slice(0, end);
  const setsFormat = options.some((a) => a === "--output-format" || a.startsWith("--output-format=") || (a.startsWith("-o") && !a.startsWith("--")));
  if (!extra.length || path.basename(args[0] || "").replace(/\.(exe|cmd|bat)$/i, "") !== provider.name || setsFormat) return [...args];
  return end < 0 ? [...args, ...extra] : [...args.slice(0, end), ...extra, ...args.slice(end)];
}

// Whether the command asks for the provider's structured result (the format named in its result args).
export function requestsResult(args, provider) {
  const want = provider.result?.args?.at(-1);
  if (!want) return false;
  return (args || []).some((a, i) => a === `--output-format=${want}` || a === `-o${want}` || a === `-o=${want}` || ((a === "--output-format" || a === "-o") && args[i + 1] === want));
}

const resultObject = (text) => {
  try {
    const r = JSON.parse(text);
    // agy's result carries its conversation id or status beside the response or usage; a stray JSON line does not.
    return r && typeof r === "object" && !Array.isArray(r) && ("response" in r || "usage" in r) && ("conversation_id" in r || "status" in r) ? r : null;
  } catch {
    return null;
  }
};

// The result object and the lines it spans, searched from the end: one line, which may follow other text on that line
// (a stderr message without a newline), or an object printed over several lines, from a line "{" to a line "}".
function findResult(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    // Every place an object with a key starts: text before the result may hold braces of its own.
    for (let at = lines[i].indexOf('{"'); at >= 0; at = lines[i].indexOf('{"', at + 1)) {
      const r = resultObject(lines[i].slice(at));
      if (r) return { r, from: i, to: i + 1, before: lines[i].slice(0, at).trim() };
    }
    if (lines[i].trim() !== "{") continue;
    const close = lines.findIndex((l, j) => j > i && l.trimEnd() === "}");
    const multi = close > i ? resultObject(lines.slice(i, close + 1).join("\n")) : null;
    if (multi) return { r: multi, from: i, to: close + 1, before: "" };
  }
  return null;
}

// `agy -p … --output-format json` ends with one line {conversation_id, status, response, duration_seconds, num_turns,
// usage: {input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens}}. input_tokens includes the
// cache reads (total = input + output). Returns { text, notes, run }. text is the other output (stderr), then the
// response (the agent's own text, which carries its report), then the status and error when the status is not
// SUCCESS. notes is the other output and that status alone, for a rate-limit check that a long response would push
// out of the tail. run is the usage in stats.mjs token keys (thinking tokens count as output). run is null when no
// result is found: a run killed by the timeout prints none.
export function parseAgyResult(raw) {
  const lines = String(raw || "").split("\n");
  const found = findResult(lines);
  if (!found) return { text: String(raw || ""), notes: "", run: null };
  const { r, from, to, before } = found;
  const u = r.usage && typeof r.usage === "object" ? r.usage : {};
  const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  const cacheRead = n(u.cache_read_tokens);
  const tokens = { input: Math.max(0, n(u.input_tokens) - cacheRead), output: n(u.output_tokens) + n(u.thinking_tokens), cacheRead, cacheWrite: 0, cacheWrite1h: 0 };
  const rest = [...lines.slice(0, from), before, ...lines.slice(to)].join("\n").trim();
  const response = typeof r.response === "string" ? r.response.trimEnd() : "";
  const error = [r.error?.message, r.error, r.message].find((x) => typeof x === "string" && x);
  const status = r.status && r.status !== "SUCCESS" ? `agy status ${r.status}${error ? `: ${error}` : ""}` : error || "";
  return {
    text: [rest, response, status].filter(Boolean).join("\n"),
    notes: [rest, status].filter(Boolean).join("\n"),
    run: { id: r.conversation_id || null, status: r.status || null, durationSeconds: Number.isFinite(r.duration_seconds) ? r.duration_seconds : null, turns: Number.isFinite(r.num_turns) ? r.num_turns : null, tokens, usage: r.usage || null },
  };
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

// Antigravity CLI (`agy usage`) prints remaining % per model family and window:
//   Gemini Models          Weekly Limit Remaining     98%   2026-12-11 23:02 +08
//   Gemini Models          Five Hour Limit Remaining  95%   2026-12-05 04:02 +08
//   Claude and GPT models  Weekly Limit Remaining     100%  1970-01-01 07:30 +0730
function parseAgyTimestamp(ts) {
  const s = String(ts || "").trim();
  if (!s) return null;
  // Piped mode outputs ISO-8601 (e.g. 2026-12-11T15:02:57Z); TTY mode outputs "YYYY-MM-DD HH:MM +08".
  let ms = Date.parse(s);
  if (!Number.isFinite(ms)) {
    const m = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s+([+-])(\d{2}):?(\d{2})?$/.exec(s);
    if (!m) return null;
    ms = Date.parse(`${m[1]}T${m[2]}:00${m[3]}${m[4]}:${m[5] || "00"}`);
  }
  if (!Number.isFinite(ms) || ms <= 86400_000) return null; // ignore 1970 placeholder dates
  return Math.floor(ms / 1000);
}

export function parseAgyQuota(text) {
  const windows = [];
  const clean = String(text || "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
  for (const raw of clean.split(/[\r\n]+/)) {
    const line = raw.trim();
    const m = /^(.+?)(?:\t|\s{2,})(Weekly|Five Hour)\s+Limit\s+Remaining(?:\t|\s+)(\d+)%(?:(?:\t|\s+)(.+))?$/i.exec(line);
    if (!m) continue;
    const rawGroup = m[1].trim().toLowerCase();
    const group = rawGroup.includes("gemini") ? "gemini" : /claude|gpt/.test(rawGroup) ? "claude-gpt" : rawGroup.replace(/[^a-z0-9]+/g, "-");
    const period = m[2].toLowerCase().startsWith("weekly") ? "7d" : "5h";
    const remaining = Number(m[3]);
    windows.push({ name: `${group}:${period}`, group, usedPercent: Math.max(0, Math.min(100, 100 - remaining)), resetsAt: parseAgyTimestamp(m[4]) });
  }
  return windows.length ? { windows, error: null } : null;
}

// Keep only the agy quota bucket(s) matching the pool's quotaGroup (or the models configured for agy).
export function filterAgyQuota(quota, provider) {
  if (!quota?.windows?.length || !provider) return quota;
  if (provider.quotaGroup) {
    const g = String(provider.quotaGroup).toLowerCase();
    const w = quota.windows.filter((x) => x.group === g || x.name.startsWith(`${g}:`));
    if (w.length) return { ...quota, windows: w };
  }
  const vals = (m) => Object.values(m || {}).flatMap((v) => (Array.isArray(v) ? v : [v]));
  const ids = [...vals(provider.tiers), ...vals(provider.models), ...vals(provider.roles)].map((v) => String(v || "").toLowerCase());
  const usesGemini = ids.some((id) => id.includes("gemini"));
  const usesClaudeGpt = ids.some((id) => id.includes("claude") || id.includes("gpt"));
  if (usesGemini && !usesClaudeGpt) {
    const w = quota.windows.filter((x) => x.group === "gemini" || x.name.startsWith("gemini:"));
    if (w.length) return { ...quota, windows: w };
  }
  if (usesClaudeGpt && !usesGemini) {
    const w = quota.windows.filter((x) => x.group === "claude-gpt" || x.name.startsWith("claude-gpt:"));
    if (w.length) return { ...quota, windows: w };
  }
  return quota;
}

export function probeAgy() {
  const r = spawnSync("agy", ["usage"], { cwd: os.tmpdir(), encoding: "utf8", timeout: 60_000 });
  const out = `${r.stdout || ""}\n${r.stderr || ""}`;
  return parseAgyQuota(out) ?? { windows: [], error: (out.match(/limit|quota|error[^\n]*/i) || [r.error?.message || "agy usage failed"])[0] };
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

const allowFrom = (read, file) => {
  try {
    const allow = JSON.parse(read(file) || "{}").permissions?.allow;
    return Array.isArray(allow) ? allow.filter((rule) => typeof rule === "string") : [];
  } catch {
    return [];
  }
};

// What a headless run with the default (checked or sandboxed) command still cannot do, judged from the provider's own
// settings files. read(path) -> text | null. Returns the gaps to report; [] when allowed or when the check is unknown.
// shortcut: a text check of the settings files, not the provider's full permission evaluation; it can miss
// equivalent rules written differently (wildcards, managed settings), which is why doctor only warns.
export const HEADLESS_ACCESS = {
  claude(read, root, local = {}) {
    const files = [path.join(home(), ".claude", "settings.json"), path.join(root, ".claude", "settings.json"), path.join(root, ".claude", "settings.local.json")];
    const allow = [...files.flatMap((file) => allowFrom(read, file)), ...(local.permissions?.allow || [])];
    const has = (re) => allow.some((rule) => re.test(rule));
    return [
      ...(has(/^Bash\(git push\b/) || has(/^Bash\(git\b[: ]?\*?\)$/) ? [] : ["`git push` is not allowed (permissions.allow: \"Bash(git push:*)\")"]),
      ...(has(/^Bash\(gh\b/) ? [] : ["`gh` is not allowed (permissions.allow: \"Bash(gh:*)\")"]),
    ];
  },
  codebuddy(read, root, local = {}) {
    const files = [path.join(home(), ".codebuddy", "settings.json"), path.join(root, ".codebuddy", "settings.json"), path.join(root, ".codebuddy", "settings.local.json")];
    const allow = [...files.flatMap((file) => allowFrom(read, file)), ...(local.permissions?.allow || [])];
    const has = (re) => allow.some((rule) => re.test(rule));
    return [
      ...(has(/^Bash\(git push\b/) || has(/^Bash\(git\b[: ]?\*?\)$/) ? [] : ["`git push` is not allowed (permissions.allow: \"Bash(git push:*)\")"]),
      ...(has(/^Bash\(gh\b/) ? [] : ["`gh` is not allowed (permissions.allow: \"Bash(gh:*)\")"]),
    ];
  },
  codex(read, root, local = {}) {
    const config = read(path.join(codexHome(), "config.toml")) || "";
    // The section runs up to the next header line; values such as `writable_roots = [...]` may contain brackets.
    const section = /^\[sandbox_workspace_write\][ \t]*(?:#.*)?$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(config)?.[1] ?? "";
    return (local.networkAccess ?? /^\s*network_access\s*=\s*true\b/m.test(section)) ? [] : ["the workspace-write sandbox has no network, so push and gh fail (networkAccess: true in the local profile, or [sandbox_workspace_write] network_access = true in Codex settings)"];
  },
};
