// Cross-repository MCP server inventory and auth-state classification (spec: workflow/spec/mcp.md).
// Reads user-scope, local-scope and project-scope MCP configs for claude, codex, codebuddy and agy
// across repositories discovered by workflow/lib/repos.mjs. Never authorizes servers or prints secrets.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverRepos, inspectCheckout } from "./repos.mjs";

export const MCP_PROVIDERS = ["claude", "codex", "codebuddy", "agy"];
export const AUTH_STATES = ["none", "missing", "valid", "expired", "unknown"];
export const INVENTORY_VERSION = 1;

const AUTH_STATE_PRIORITY = {
  expired: 5,
  missing: 4,
  unknown: 3,
  valid: 2,
  none: 1,
};

const AUTH_HEADER_RE = /^(authorization|x-api-key|api-key|x-auth-token)$/i;
const SENSITIVE_QUERY_RE = /(token|key|secret|auth|password|passwd|pwd|sig|code|jwt|session|cred)/i;
const PROBE_TIMEOUT_MS = 5_000;

const homeDir = (env = process.env) => env.HOME || os.homedir();

const isFile = (file) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

const realPath = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

const normPath = (p) => p.replace(/[\\/]+$/, "") || "/";

// Strip // and /* */ comments and trailing commas from JSONC while keeping string literals intact.
export function stripJsonc(text) {
  let out = "";
  let i = 0;
  const n = text.length;
  let inStr = false;
  let esc = false;

  while (i < n) {
    const ch = text[i];
    if (inStr) {
      out += ch;
      if (esc) {
        esc = false;
      } else if (ch === "\\") {
        esc = true;
      } else if (ch === '"') {
        inStr = false;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }

  // Remove trailing commas before } or ] outside strings.
  let clean = "";
  inStr = false;
  esc = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j];
    if (inStr) {
      clean += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      clean += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k++;
      if (out[k] === "}" || out[k] === "]") continue;
    }
    clean += ch;
  }
  return clean;
}

export function parseJsonc(text, file = "<json>") {
  try {
    return JSON.parse(stripJsonc(text));
  } catch (e) {
    // Never echo the parser's message: some Node versions quote the input.
    throw new Error(`${file}: invalid JSON`);
  }
}

// --- Minimal TOML parser for Codex config.toml ---

function stripTomlComment(line) {
  let inBasic = false;
  let inLiteral = false;
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inBasic) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inBasic = false;
    } else if (inLiteral) {
      if (ch === "'") inLiteral = false;
    } else if (ch === '"') {
      inBasic = true;
    } else if (ch === "'") {
      inLiteral = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function unescapeBasicString(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== "\\" || i + 1 >= raw.length) {
      out += raw[i];
      continue;
    }
    const next = raw[++i];
    if (next === '"') out += '"';
    else if (next === "\\") out += "\\";
    else if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === "b") out += "\b";
    else if (next === "f") out += "\f";
    else if (next === "u" && i + 4 < raw.length) {
      const hex = raw.slice(i + 1, i + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
      } else {
        out += "\\u";
      }
    } else {
      out += next;
    }
  }
  return out;
}

function parseTomlKeyPath(raw) {
  const parts = [];
  let i = 0;
  const s = raw.trim();
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    if (s[i] === '"') {
      let j = i + 1;
      let esc = false;
      while (j < s.length) {
        if (esc) esc = false;
        else if (s[j] === "\\") esc = true;
        else if (s[j] === '"') break;
        j++;
      }
      if (j >= s.length) throw new Error(`unterminated quoted key: ${raw}`);
      parts.push(unescapeBasicString(s.slice(i + 1, j)));
      i = j + 1;
    } else if (s[i] === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) throw new Error(`unterminated literal key: ${raw}`);
      parts.push(s.slice(i + 1, j));
      i = j + 1;
    } else {
      let j = i;
      while (j < s.length && s[j] !== "." && !/\s/.test(s[j])) j++;
      parts.push(s.slice(i, j));
      i = j;
    }
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i < s.length) {
      if (s[i] !== ".") throw new Error(`unexpected character in key: ${raw}`);
      i++;
    }
  }
  return parts;
}

function splitTopLevel(str, sep) {
  const parts = [];
  let cur = "";
  let depth = 0;
  let inBasic = false;
  let inLiteral = false;
  let esc = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inBasic) {
      cur += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inBasic = false;
      continue;
    }
    if (inLiteral) {
      cur += ch;
      if (ch === "'") inLiteral = false;
      continue;
    }
    if (ch === '"') {
      inBasic = true;
      cur += ch;
      continue;
    }
    if (ch === "'") {
      inLiteral = true;
      cur += ch;
      continue;
    }
    if (ch === "[" || ch === "{") {
      depth++;
      cur += ch;
      continue;
    }
    if (ch === "]" || ch === "}") {
      depth--;
      cur += ch;
      continue;
    }
    if (ch === sep && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function findEquals(line) {
  let inBasic = false;
  let inLiteral = false;
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inBasic) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inBasic = false;
    } else if (inLiteral) {
      if (ch === "'") inLiteral = false;
    } else if (ch === '"') {
      inBasic = true;
    } else if (ch === "'") {
      inLiteral = true;
    } else if (ch === "=") {
      return i;
    }
  }
  return -1;
}

function parseTomlValue(raw) {
  const s = raw.trim();
  if (!s) return "";
  if (s.startsWith('"""') && s.endsWith('"""') && s.length >= 6) {
    return unescapeBasicString(s.slice(3, -3).replace(/^\r?\n/, ""));
  }
  if (s.startsWith("'''") && s.endsWith("'''") && s.length >= 6) {
    return s.slice(3, -3).replace(/^\r?\n/, "");
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return unescapeBasicString(s.slice(1, -1));
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^[+-]?\d[\d_]*(\.\d[\d_]*)?([eE][+-]?\d[\d_]*)?$/.test(s)) {
    return Number(s.replaceAll("_", ""));
  }
  if (/^(0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+)$/.test(s)) {
    return Number(s.replaceAll("_", ""));
  }
  // ISO 8601 TOML dates/datetimes/times (kept as raw string).
  if (/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(s) || /^\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) {
    return s;
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ",").map((item) => parseTomlValue(item));
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    const obj = {};
    if (!inner) return obj;
    for (const entry of splitTopLevel(inner, ",")) {
      const eq = findEquals(entry);
      if (eq < 0) throw new Error("invalid inline table entry");
      const keys = parseTomlKeyPath(entry.slice(0, eq));
      const val = parseTomlValue(entry.slice(eq + 1));
      setNested(obj, keys, val);
    }
    return obj;
  }
  throw new Error("unsupported TOML value");
}

function setNested(root, keys, value) {
  let cur = root;
  for (let i = 0; i < keys.length - 1; i++) {
    const k = keys[i];
    if (!cur[k] || typeof cur[k] !== "object" || Array.isArray(cur[k])) cur[k] = {};
    cur = cur[k];
  }
  cur[keys[keys.length - 1]] = value;
}

function ensureTable(root, keys) {
  let cur = root;
  for (const k of keys) {
    if (!cur[k] || typeof cur[k] !== "object") cur[k] = {};
    if (Array.isArray(cur[k])) cur = cur[k][cur[k].length - 1];
    else cur = cur[k];
  }
  return cur;
}

function bracketBalance(str) {
  let depth = 0;
  let inBasic = false;
  let inLiteral = false;
  let esc = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inBasic) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inBasic = false;
    } else if (inLiteral) {
      if (ch === "'") inLiteral = false;
    } else if (ch === '"') {
      inBasic = true;
    } else if (ch === "'") {
      inLiteral = true;
    } else if (ch === "[" || ch === "{") {
      depth++;
    } else if (ch === "]" || ch === "}") {
      depth--;
    }
  }
  return depth;
}

export function parseToml(text, file = "<toml>") {
  const root = {};
  let current = root;
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const cleaned = stripTomlComment(lines[i]).trim();
    if (!cleaned) continue;

    if (cleaned.startsWith("[[") && cleaned.endsWith("]]")) {
      const keys = parseTomlKeyPath(cleaned.slice(2, -2));
      if (!keys.length) throw new Error(`${file}:${i + 1}: empty array table header`);
      const parent = ensureTable(root, keys.slice(0, -1));
      const last = keys[keys.length - 1];
      if (!Array.isArray(parent[last])) parent[last] = [];
      const item = {};
      parent[last].push(item);
      current = item;
      continue;
    }

    if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
      const keys = parseTomlKeyPath(cleaned.slice(1, -1));
      if (!keys.length) throw new Error(`${file}:${i + 1}: empty table header`);
      current = ensureTable(root, keys);
      continue;
    }

    const eq = findEquals(cleaned);
    if (eq < 0) throw new Error(`${file}:${i + 1}: expected key = value`);
    const keys = parseTomlKeyPath(cleaned.slice(0, eq));
    let valText = cleaned.slice(eq + 1).trim();

    // Support multi-line basic/literal strings ("""...""" and '''...''').
    if ((valText.startsWith('"""') && !(valText.length >= 6 && valText.endsWith('"""'))) ||
        (valText.startsWith("'''") && !(valText.length >= 6 && valText.endsWith("'''")))) {
      const delim = valText.slice(0, 3);
      const rawLine = lines[i];
      const rawEq = findEquals(rawLine);
      let acc = rawLine.slice(rawEq + 1).trimStart();
      while (i + 1 < lines.length) {
        i++;
        acc += "\n" + lines[i];
        const closeIdx = acc.indexOf(delim, 3);
        if (closeIdx >= 0) {
          valText = acc.slice(0, closeIdx + 3);
          break;
        }
      }
    } else {
      // Support multi-line arrays / inline tables.
      while (bracketBalance(valText) > 0 && i + 1 < lines.length) {
        i++;
        valText += " " + stripTomlComment(lines[i]).trim();
      }
    }

    try {
      setNested(current, keys, parseTomlValue(valText));
    } catch {
      // Fixed reason and line only: config text may hold secrets.
      throw new Error(`${file}:${i + 1}: unsupported or invalid TOML value`);
    }
  }

  return root;
}

// --- URL normalization & secret scrubbing ---

export function sanitizeUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    u.username = "";
    u.password = "";
    u.hash = "";
    for (const key of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_RE.test(key)) u.searchParams.delete(key);
    }
    const str = u.toString();
    return u.pathname.length > 1 && str.endsWith("/") && !u.search && !u.hash ? str.slice(0, -1) : str;
  } catch {
    // Unparseable: cannot be scrubbed reliably, so emit nothing.
    return null;
  }
}

function canonicalUrlKey(raw) {
  const safe = sanitizeUrl(raw);
  if (!safe) return "";
  try {
    const u = new URL(safe);
    u.hash = "";
    const pathname = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : u.pathname;
    const search = u.searchParams.toString();
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${pathname}${search ? `?${search}` : ""}`;
  } catch {
    return safe.toLowerCase();
  }
}

// --- Provider config file discovery & reading ---

function readJsonFile(file, { jsonc = false } = {}) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { missing: true };
    return { error: `unreadable file (${e.code || e.message})` };
  }
  try {
    const data = jsonc ? parseJsonc(text, file) : JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { error: "expected a JSON object at top level" };
    }
    return { data };
  } catch {
    // Never echo the parser's message: some Node versions quote the input.
    return { error: `${file}: invalid JSON` };
  }
}

function readTomlFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { missing: true };
    return { error: `unreadable file (${e.code || e.message})` };
  }
  try {
    const data = parseToml(text, file);
    return { data };
  } catch (e) {
    return { error: e.message };
  }
}

function lookupProjectEntry(projects, repoPath) {
  if (!projects || typeof projects !== "object") return null;
  if (Object.hasOwn(projects, repoPath)) return projects[repoPath];
  const target = normPath(repoPath);
  for (const [k, v] of Object.entries(projects)) {
    if (normPath(k) === target) return v;
  }
  return null;
}

function collectMapEntries(mapObj, meta) {
  const out = [];
  if (!mapObj || typeof mapObj !== "object" || Array.isArray(mapObj)) return out;
  for (const [name, raw] of Object.entries(mapObj)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    out.push({ ...meta, name, raw });
  }
  return out;
}

function firstExisting(candidates) {
  for (const file of candidates) {
    if (isFile(file)) return file;
  }
  return null;
}

function readClaudeConfigs(repos, env) {
  const entries = [];
  const warnings = [];
  const userFile = env.CLAUDE_CONFIG_DIR
    ? path.join(env.CLAUDE_CONFIG_DIR, ".claude.json")
    : path.join(homeDir(env), ".claude.json");

  const userRes = readJsonFile(userFile);
  if (userRes.error) {
    warnings.push({ provider: "claude", file: userFile, repo: null, reason: userRes.error });
  } else if (userRes.data) {
    entries.push(...collectMapEntries(userRes.data.mcpServers, { provider: "claude", scope: "user", repo: null, repoPath: null, file: userFile }));
    for (const repo of repos) {
      const proj = lookupProjectEntry(userRes.data.projects, repo.path);
      if (proj?.mcpServers) {
        entries.push(...collectMapEntries(proj.mcpServers, { provider: "claude", scope: "local", repo: repo.slug, repoPath: repo.path, file: userFile }));
      }
    }
  }

  for (const repo of repos) {
    const projFile = path.join(repo.path, ".mcp.json");
    const res = readJsonFile(projFile);
    if (res.error) {
      warnings.push({ provider: "claude", file: projFile, repo: repo.slug, reason: res.error });
    } else if (res.data) {
      entries.push(...collectMapEntries(res.data.mcpServers, { provider: "claude", scope: "project", repo: repo.slug, repoPath: repo.path, file: projFile }));
    }
  }
  return { entries, warnings };
}

function readCodexConfigs(repos, env) {
  const entries = [];
  const warnings = [];
  const codexHome = env.CODEX_HOME || path.join(homeDir(env), ".codex");
  const userFile = path.join(codexHome, "config.toml");

  const userRes = readTomlFile(userFile);
  if (userRes.error) {
    warnings.push({ provider: "codex", file: userFile, repo: null, reason: userRes.error });
  } else if (userRes.data) {
    entries.push(...collectMapEntries(userRes.data.mcp_servers, { provider: "codex", scope: "user", repo: null, repoPath: null, file: userFile }));
  }

  for (const repo of repos) {
    const projFile = path.join(repo.path, ".codex", "config.toml");
    const res = readTomlFile(projFile);
    if (res.error) {
      warnings.push({ provider: "codex", file: projFile, repo: repo.slug, reason: res.error });
    } else if (res.data) {
      entries.push(...collectMapEntries(res.data.mcp_servers, { provider: "codex", scope: "project", repo: repo.slug, repoPath: repo.path, file: projFile }));
    }
  }
  return { entries, warnings };
}

function readCodebuddyConfigs(repos, env) {
  const entries = [];
  const warnings = [];
  const home = homeDir(env);
  const userFile = firstExisting([
    path.join(home, ".codebuddy", ".mcp.json"),
    path.join(home, ".codebuddy", "mcp.json"),
    path.join(home, ".codebuddy.json"),
  ]);

  if (userFile) {
    const userRes = readJsonFile(userFile, { jsonc: true });
    if (userRes.error) {
      warnings.push({ provider: "codebuddy", file: userFile, repo: null, reason: userRes.error });
    } else if (userRes.data) {
      entries.push(...collectMapEntries(userRes.data.mcpServers, { provider: "codebuddy", scope: "user", repo: null, repoPath: null, file: userFile }));
      for (const repo of repos) {
        const proj = lookupProjectEntry(userRes.data.projects, repo.path);
        if (proj?.mcpServers) {
          entries.push(...collectMapEntries(proj.mcpServers, { provider: "codebuddy", scope: "local", repo: repo.slug, repoPath: repo.path, file: userFile }));
        }
      }
    }
  }

  for (const repo of repos) {
    const projFile = firstExisting([
      path.join(repo.path, ".mcp.json"),
      path.join(repo.path, "mcp.json"),
    ]);
    if (!projFile) continue;
    const res = readJsonFile(projFile, { jsonc: true });
    if (res.error) {
      warnings.push({ provider: "codebuddy", file: projFile, repo: repo.slug, reason: res.error });
    } else if (res.data) {
      entries.push(...collectMapEntries(res.data.mcpServers, { provider: "codebuddy", scope: "project", repo: repo.slug, repoPath: repo.path, file: projFile }));
    }
  }
  return { entries, warnings };
}

function readAgyConfigs(repos, env) {
  const entries = [];
  const warnings = [];
  const home = homeDir(env);
  const userFile = path.join(home, ".gemini", "config", "mcp_config.json");

  const userRes = readJsonFile(userFile);
  if (userRes.error) {
    warnings.push({ provider: "agy", file: userFile, repo: null, reason: userRes.error });
  } else if (userRes.data) {
    entries.push(...collectMapEntries(userRes.data.mcpServers, { provider: "agy", scope: "user", repo: null, repoPath: null, file: userFile }));
  }

  for (const repo of repos) {
    const projFile = path.join(repo.path, ".agents", "mcp_config.json");
    const res = readJsonFile(projFile);
    if (res.error) {
      warnings.push({ provider: "agy", file: projFile, repo: repo.slug, reason: res.error });
    } else if (res.data) {
      entries.push(...collectMapEntries(res.data.mcpServers, { provider: "agy", scope: "project", repo: repo.slug, repoPath: repo.path, file: projFile }));
    }
  }
  return { entries, warnings };
}

const PROVIDER_READERS = {
  claude: readClaudeConfigs,
  codex: readCodexConfigs,
  codebuddy: readCodebuddyConfigs,
  agy: readAgyConfigs,
};

// --- Live non-interactive probes (best-effort, injectable for tests) ---

export function parseClaudeMcpList(stdout) {
  const states = new Map();
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^checking mcp server/i.test(line)) continue;
    const m = /^([^:\s][^:]*):\s+(.+)$/.exec(line);
    if (!m) continue;
    const name = m[1].trim();
    const rest = m[2].trim();
    if (/expired|token expired|invalid_grant/i.test(rest)) {
      states.set(name, { authState: "expired", detail: "claude mcp list reports expired auth" });
    } else if (/needs authentication|not authenticated|unauthenticated|login required/i.test(rest)) {
      states.set(name, { authState: "missing", detail: "claude mcp list reports authentication required" });
    } else if (/\bconnected\b/i.test(rest) && !/\b(failed to connect|disconnected|not connected|connection error)\b/i.test(rest)) {
      states.set(name, { authState: "valid", detail: "claude mcp list reports connected" });
    } else if (/\b(failed to connect|connection error)\b/i.test(rest)) {
      states.set(name, { authState: "unknown", detail: "claude mcp list failed to connect" });
    }
  }
  return states;
}

function defaultClaudeProbe(cwd, env) {
  try {
    const out = execFileSync("claude", ["mcp", "list"], {
      cwd: cwd || process.cwd(),
      env,
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return parseClaudeMcpList(out);
  } catch (e) {
    // claude mcp list may exit non-zero while still printing statuses on stdout.
    if (e?.stdout) return parseClaudeMcpList(e.stdout);
    return new Map();
  }
}

export function parseCodexMcpListJson(stdout) {
  const states = new Map();
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || ""));
  } catch {
    return states;
  }
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.servers) ? parsed.servers : [];
  for (const item of list) {
    if (!item || typeof item !== "object" || typeof item.name !== "string") continue;
    const raw = String(item.auth_status ?? item.authStatus ?? "").toLowerCase();
    if (!raw) continue;
    if (raw === "valid" || raw === "authenticated" || raw === "connected" || raw === "ok") {
      states.set(item.name, { authState: "valid", detail: "codex mcp list reports authenticated" });
    } else if (raw === "expired") {
      states.set(item.name, { authState: "expired", detail: "codex mcp list reports expired auth" });
    } else if (raw === "missing" || raw === "unauthenticated" || raw === "needs_auth" || raw === "none_stored") {
      states.set(item.name, { authState: "missing", detail: "codex mcp list reports missing auth" });
    }
  }
  return states;
}

function defaultCodexProbe(cwd, env) {
  try {
    const out = execFileSync("codex", ["mcp", "list", "--json"], {
      cwd: cwd || process.cwd(),
      env,
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return parseCodexMcpListJson(out);
  } catch {
    return new Map();
  }
}

function defaultAdcProbe(env) {
  const adcFile = env.GOOGLE_APPLICATION_CREDENTIALS || path.join(homeDir(env), ".config", "gcloud", "application_default_credentials.json");
  if (!isFile(adcFile)) {
    return { authState: "missing", detail: "Google Application Default Credentials file not found" };
  }
  try {
    execFileSync("gcloud", ["auth", "application-default", "print-identity-token"], {
      env,
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      stdio: ["ignore", "ignore", "pipe"],
    });
    return { authState: "valid", detail: "Google Application Default Credentials valid" };
  } catch (e) {
    const stderr = String(e?.stderr || "");
    if (/expired|invalid_grant|reauth/i.test(stderr)) {
      return { authState: "expired", detail: "Google Application Default Credentials expired" };
    }
    if (/could not automatically determine credentials|not found/i.test(stderr)) {
      return { authState: "missing", detail: "Google Application Default Credentials missing" };
    }
    return { authState: "unknown", detail: "gcloud unavailable or ADC status unreadable" };
  }
}

// --- Server classification ---

function extractRequiredEnvVars(str) {
  if (typeof str !== "string") return [];
  const vars = [];
  for (const m of str.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-(.*?))?\}/g)) {
    if (m[2] === undefined) vars.push(m[1]);
  }
  return vars;
}

function extractTransport(raw) {
  const rawUrl = typeof raw.url === "string" ? raw.url : typeof raw.serverUrl === "string" ? raw.serverUrl : null;
  const command = typeof raw.command === "string" ? raw.command : null;
  const args = Array.isArray(raw.args) ? raw.args.map(String) : [];

  if (command && !rawUrl) {
    return { transport: "stdio", url: null, command, args };
  }
  if (rawUrl) {
    const type = typeof raw.type === "string" && raw.type.toLowerCase() === "sse" ? "sse" : "http";
    return { transport: type, url: sanitizeUrl(rawUrl), rawUrl, command: null, args: [] };
  }
  return { transport: typeof raw.type === "string" ? raw.type : "unknown", url: null, command: null, args: [] };
}

function collectEnvAuthInfo(provider, raw) {
  const requiredVars = new Set();
  let hasEnvAuth = false;
  let hasEmptyAuthHeader = false;

  if (provider === "codex") {
    if (typeof raw.bearer_token_env_var === "string" && raw.bearer_token_env_var.trim()) {
      hasEnvAuth = true;
      requiredVars.add(raw.bearer_token_env_var.trim());
    }
    if (raw.env_http_headers && typeof raw.env_http_headers === "object") {
      for (const varName of Object.values(raw.env_http_headers)) {
        if (typeof varName === "string" && varName.trim()) {
          hasEnvAuth = true;
          requiredVars.add(varName.trim());
        }
      }
    }
  }

  const headerMaps = [raw.headers, raw.http_headers].filter((h) => h && typeof h === "object" && !Array.isArray(h));
  for (const headers of headerMaps) {
    for (const [key, value] of Object.entries(headers)) {
      const strVal = typeof value === "string" ? value : "";
      const refs = extractRequiredEnvVars(strVal);
      for (const v of refs) requiredVars.add(v);
      if (AUTH_HEADER_RE.test(key) || refs.length > 0) {
        hasEnvAuth = true;
        if (AUTH_HEADER_RE.test(key) && !strVal.trim()) hasEmptyAuthHeader = true;
      }
    }
  }

  return { hasEnvAuth, requiredVars: [...requiredVars].sort(), hasEmptyAuthHeader };
}

function classifyEntry(entry, { env, probeEnabled, probes, probeCaches }) {
  const { provider, raw, name, repoPath } = entry;
  const info = extractTransport(raw);
  const disabled = raw.disabled === true || raw.enabled === false;

  if (info.transport === "stdio") {
    return {
      ...info,
      authType: "none",
      authState: "none",
      detail: "stdio server (no login needed)",
      missingEnv: [],
      disabled,
    };
  }

  if (provider === "agy" && raw.authProviderType === "google_credentials") {
    let result;
    if (!probeEnabled && !probes.adc) {
      result = { authState: "unknown", detail: "ADC probe skipped" };
    } else {
      if (!probeCaches.adc) {
        const fn = probes.adc || defaultAdcProbe;
        probeCaches.adc = fn(env) || { authState: "unknown", detail: "ADC status unavailable" };
      }
      result = probeCaches.adc;
    }
    return {
      ...info,
      authType: "adc",
      authState: AUTH_STATES.includes(result.authState) ? result.authState : "unknown",
      detail: result.detail || "Google Application Default Credentials",
      missingEnv: [],
      disabled,
    };
  }

  const envAuth = collectEnvAuthInfo(provider, raw);
  if (envAuth.hasEnvAuth) {
    const missingEnv = envAuth.requiredVars.filter((v) => !env[v]);
    if (missingEnv.length > 0) {
      return {
        ...info,
        authType: "env",
        authState: "missing",
        detail: `missing env: ${missingEnv.join(", ")}`,
        missingEnv,
        disabled,
      };
    }
    if (envAuth.hasEmptyAuthHeader) {
      return {
        ...info,
        authType: "env",
        authState: "missing",
        detail: "empty authorization header",
        missingEnv: [],
        disabled,
      };
    }
    return {
      ...info,
      authType: "env",
      authState: "unknown",
      detail: "static/env header configured; live validity cannot be checked without connecting",
      missingEnv: [],
      disabled,
    };
  }

  // Remote server with no static/env header: OAuth (interactive).
  if (provider === "claude") {
    if (probeEnabled || probes.claude) {
      const cwdKey = repoPath || "<default>";
      if (!probeCaches.claude.has(cwdKey)) {
        const fn = probes.claude || defaultClaudeProbe;
        const map = fn(repoPath || null, env);
        probeCaches.claude.set(cwdKey, map instanceof Map ? map : new Map(Object.entries(map || {})));
      }
      const hit = probeCaches.claude.get(cwdKey)?.get(name);
      if (hit && AUTH_STATES.includes(hit.authState)) {
        return {
          ...info,
          authType: "oauth",
          authState: hit.authState,
          detail: hit.detail || `claude reports ${hit.authState}`,
          missingEnv: [],
          disabled,
        };
      }
    }
    return {
      ...info,
      authType: "oauth",
      authState: "unknown",
      detail: "live OAuth status unavailable from claude mcp list",
      missingEnv: [],
      disabled,
    };
  }

  if (provider === "codex") {
    if (probeEnabled || probes.codex) {
      const cwdKey = repoPath || "<default>";
      if (!probeCaches.codex.has(cwdKey)) {
        const fn = probes.codex || defaultCodexProbe;
        const map = fn(repoPath || null, env);
        probeCaches.codex.set(cwdKey, map instanceof Map ? map : new Map(Object.entries(map || {})));
      }
      const hit = probeCaches.codex.get(cwdKey)?.get(name);
      if (hit && AUTH_STATES.includes(hit.authState)) {
        return {
          ...info,
          authType: "oauth",
          authState: hit.authState,
          detail: hit.detail || `codex reports ${hit.authState}`,
          missingEnv: [],
          disabled,
        };
      }
    }
    return {
      ...info,
      authType: "oauth",
      authState: "unknown",
      detail: "OAuth token lives in credential store; live status not exposed without connecting",
      missingEnv: [],
      disabled,
    };
  }

  if (provider === "codebuddy") {
    return {
      ...info,
      authType: "oauth",
      authState: "unknown",
      detail: "CodeBuddy keeps live OAuth state in-session; not readable without an agent",
      missingEnv: [],
      disabled,
    };
  }

  return {
    ...info,
    authType: "oauth",
    authState: "unknown",
    detail: "agy has no interactive OAuth token store for non-Google servers",
    missingEnv: [],
    disabled,
  };
}

function serverKey(name, classified) {
  if (classified.url) {
    return `remote:${canonicalUrlKey(classified.rawUrl || classified.url)}`;
  }
  if (classified.command) {
    // Args may carry passwords or tokens: hash them, never emit them.
    const argsHash = createHash("sha256").update(classified.args.join("\0")).digest("hex").slice(0, 12);
    return `stdio:${name.toLowerCase()}:${classified.command}:${argsHash}`;
  }
  return `other:${name.toLowerCase()}`;
}

function worstAuthState(states) {
  let best = "none";
  let bestScore = 0;
  for (const s of states) {
    const score = AUTH_STATE_PRIORITY[s] || 0;
    if (score > bestScore) {
      best = s;
      bestScore = score;
    }
  }
  return best;
}

// --- Public API ---

export function resolveProviderFilter(providers) {
  if (!providers || providers.length === 0) return [...MCP_PROVIDERS];
  const rawList = (Array.isArray(providers) ? providers : [providers])
    .flatMap((p) => String(p).split(","))
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (!rawList.length) return [...MCP_PROVIDERS];
  const unknown = rawList.filter((p) => !MCP_PROVIDERS.includes(p));
  if (unknown.length) {
    throw new Error(`unknown MCP provider: ${unknown.join(", ")} (supported: ${MCP_PROVIDERS.join(", ")})`);
  }
  return [...new Set(rawList)];
}

function filterRepositories(discovered, repoFilter, env) {
  if (!repoFilter) return discovered.repos;
  const raw = String(repoFilter).trim();
  const lower = raw.toLowerCase();
  const expanded = raw === "~" ? homeDir(env) : raw.startsWith("~/") ? path.join(homeDir(env), raw.slice(2)) : raw;
  const resolved = realPath(expanded);

  const matched = discovered.repos.filter(
    (r) => r.slug.toLowerCase() === lower || realPath(r.path) === resolved
  );
  if (matched.length) return matched;

  // Allow pointing --repo directly at a local checkout path even if not yet registered.
  if (fs.existsSync(expanded)) {
    const check = inspectCheckout(expanded, { allowWorktree: true });
    if (check.ok) {
      return [{ slug: check.slug, path: check.path, source: "explicit", lastSeen: null }];
    }
    throw new Error(`repository "${raw}" is not a valid APM checkout: ${check.reason}`);
  }
  throw new Error(`repository not found: ${raw}`);
}

export function inventoryMcpServers({
  providers,
  repo,
  scanDirs = [],
  registryFile,
  repos: explicitRepos,
  env = process.env,
  probe = true,
  probes = {},
} = {}) {
  const activeProviders = resolveProviderFilter(providers);
  let targetRepos;
  let skipped = [];

  if (Array.isArray(explicitRepos)) {
    targetRepos = filterRepositories({ repos: explicitRepos }, repo, env);
  } else {
    const discovered = discoverRepos({ scanDirs, file: registryFile, env });
    skipped = discovered.skipped;
    targetRepos = filterRepositories(discovered, repo, env);
  }

  const allEntries = [];
  const warnings = [];
  for (const p of activeProviders) {
    const res = PROVIDER_READERS[p](targetRepos, env);
    allEntries.push(...res.entries);
    warnings.push(...res.warnings);
  }

  const probeCaches = {
    claude: new Map(),
    codex: new Map(),
    adc: null,
  };

  const groups = new Map();
  for (const entry of allEntries) {
    const classified = classifyEntry(entry, { env, probeEnabled: probe, probes, probeCaches });
    const id = serverKey(entry.name, classified);
    let group = groups.get(id);
    if (!group) {
      group = {
        id,
        name: entry.name,
        aliases: new Set([entry.name]),
        transport: classified.transport,
        url: classified.url,
        command: classified.command,
        authTypes: new Set(),
        providers: new Set(),
        scopes: new Set(),
        repositories: new Set(),
        hasUserScope: false,
        providerStates: new Map(),
        locations: [],
      };
      groups.set(id, group);
    }

    group.aliases.add(entry.name);
    group.authTypes.add(classified.authType);
    group.providers.add(entry.provider);
    group.scopes.add(entry.scope);
    if (entry.scope === "user") {
      group.hasUserScope = true;
      for (const r of targetRepos) group.repositories.add(r.slug);
    } else if (entry.repo) {
      group.repositories.add(entry.repo);
    }

    const prevProv = group.providerStates.get(entry.provider);
    if (!prevProv) {
      group.providerStates.set(entry.provider, {
        authType: classified.authType,
        authState: classified.authState,
        scopes: new Set([entry.scope]),
        detail: classified.detail,
        missingEnv: new Set(classified.missingEnv),
        disabled: classified.disabled,
      });
    } else {
      prevProv.scopes.add(entry.scope);
      for (const v of classified.missingEnv) prevProv.missingEnv.add(v);
      // Keep the most actionable auth state for this provider across scopes/repos.
      if ((AUTH_STATE_PRIORITY[classified.authState] || 0) > (AUTH_STATE_PRIORITY[prevProv.authState] || 0)) {
        prevProv.authState = classified.authState;
        prevProv.detail = classified.detail;
      }
      prevProv.disabled = prevProv.disabled && classified.disabled;
    }

    group.locations.push({
      provider: entry.provider,
      scope: entry.scope,
      name: entry.name,
      repo: entry.repo,
      file: entry.file,
    });
  }

  const repoServerCounts = new Map(targetRepos.map((r) => [r.slug, 0]));
  const servers = [...groups.values()]
    .map((g) => {
      const sortedAliases = [...g.aliases].sort((a, b) => a.localeCompare(b));
      const sortedProviders = [...g.providers].sort((a, b) => a.localeCompare(b));
      const sortedRepos = [...g.repositories].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
      const sortedScopes = [...g.scopes].sort((a, b) => a.localeCompare(b));
      for (const slug of sortedRepos) {
        if (repoServerCounts.has(slug)) repoServerCounts.set(slug, repoServerCounts.get(slug) + 1);
      }

      const providerStates = {};
      const stateList = [];
      for (const p of sortedProviders) {
        const ps = g.providerStates.get(p);
        stateList.push(ps.authState);
        providerStates[p] = {
          authType: ps.authType,
          authState: ps.authState,
          scopes: [...ps.scopes].sort((a, b) => a.localeCompare(b)),
          detail: ps.detail,
          ...(ps.missingEnv.size ? { missingEnv: [...ps.missingEnv].sort() } : {}),
          ...(ps.disabled ? { disabled: true } : {}),
        };
      }

      // Prefer oauth > adc > env > none when summarizing authType across mixed definitions.
      const authTypeOrder = ["oauth", "adc", "env", "none"];
      const authType = authTypeOrder.find((t) => g.authTypes.has(t)) || "none";
      const locations = g.locations.sort((a, b) =>
        `${a.provider}:${a.scope}:${a.repo || ""}:${a.file}:${a.name}`.localeCompare(
          `${b.provider}:${b.scope}:${b.repo || ""}:${b.file}:${b.name}`
        )
      );

      return {
        id: g.id,
        name: sortedAliases[0],
        ...(sortedAliases.length > 1 ? { aliases: sortedAliases } : {}),
        transport: g.transport,
        url: g.url,
        command: g.command,
        authType,
        authState: worstAuthState(stateList),
        providers: sortedProviders,
        repositories: sortedRepos,
        scopes: sortedScopes,
        providerStates,
        locations,
      };
    })
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id));

  const repositories = targetRepos.map((r) => ({
    slug: r.slug,
    path: r.path,
    source: r.source || "registry",
    serverCount: repoServerCounts.get(r.slug) || 0,
  }));

  return {
    version: INVENTORY_VERSION,
    providers: activeProviders,
    repositories,
    servers,
    warnings,
    skipped,
  };
}

export function formatMcpInventory(result) {
  const lines = [];
  const { servers = [], repositories = [], warnings = [], skipped = [] } = result;

  if (servers.length) {
    const rows = servers.map((s) => ({
      name: s.name,
      auth: s.authState,
      providers: s.providers.join(", "),
      repos: s.repositories.length ? s.repositories.join(", ") : "(user scope)",
      scopes: s.scopes.join(", "),
      server: s,
    }));
    const wName = Math.max("SERVER".length, ...rows.map((r) => r.name.length));
    const wAuth = Math.max("AUTH".length, ...rows.map((r) => r.auth.length));
    const wProv = Math.max("PROVIDERS".length, ...rows.map((r) => r.providers.length));
    const wRepos = Math.max("REPOSITORIES".length, ...rows.map((r) => r.repos.length));

    lines.push(
      `${"SERVER".padEnd(wName)}  ${"AUTH".padEnd(wAuth)}  ${"PROVIDERS".padEnd(wProv)}  ${"REPOSITORIES".padEnd(wRepos)}  SCOPE`
    );
    for (const r of rows) {
      lines.push(
        `${r.name.padEnd(wName)}  ${r.auth.padEnd(wAuth)}  ${r.providers.padEnd(wProv)}  ${r.repos.padEnd(wRepos)}  ${r.scopes}`
      );
      const states = Object.entries(r.server.providerStates);
      const distinctStates = new Set(states.map(([, v]) => v.authState));
      const hasMissingEnv = states.some(([, v]) => v.missingEnv?.length);
      const hasDisabled = states.some(([, v]) => v.disabled);
      const needsDetail = distinctStates.size > 1 || hasMissingEnv || hasDisabled || r.server.authState === "expired" || r.server.authState === "missing";
      if (needsDetail) {
        for (const [prov, ps] of states) {
          const extra = ps.missingEnv?.length ? `missing env: ${ps.missingEnv.join(", ")}` : ps.detail;
          const disabledNote = ps.disabled ? ", disabled" : "";
          lines.push(`  ${prov}: ${ps.authState}${extra ? ` (${extra}${disabledNote})` : ps.disabled ? " (disabled)" : ""}`);
        }
      }
    }
  } else {
    const repoNote = repositories.length
      ? ` across ${repositories.length} ${repositories.length === 1 ? "repository" : "repositories"}`
      : "";
    lines.push(`no MCP servers found${repoNote}`);
  }

  const emptyRepos = repositories.filter((r) => r.serverCount === 0);
  if (emptyRepos.length) {
    lines.push("");
    lines.push("repositories with no MCP servers:");
    for (const r of emptyRepos) {
      lines.push(`  ${r.slug}  ${r.path}`);
    }
  }

  if (warnings.length) {
    lines.push("");
    lines.push("warnings:");
    for (const w of warnings) {
      const scope = w.repo ? `${w.provider}, ${w.repo}` : w.provider;
      lines.push(`  ${w.file} (${scope}: ${w.reason})`);
    }
  }

  if (skipped.length) {
    lines.push("");
    lines.push("skipped repositories:");
    for (const s of skipped) {
      const label = s.slug ? `${s.slug}  ${s.path}` : s.path;
      lines.push(`  ${label} (${s.source}: ${s.reason})`);
    }
  }

  return lines.join("\n");
}
