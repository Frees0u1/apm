// Cross-repository MCP server inventory and auth-state classification (spec: workflow/spec/mcp.md).
// Reads user-scope, local-scope and project-scope MCP configs for claude, codex, codebuddy, agy and muse
// across repositories discovered by workflow/lib/repos.mjs. Never authorizes servers or prints secrets.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseJsonc, parseToml } from "./config-formats.mjs";
import { PROVIDER_IDS, providerFor } from "./providers/index.mjs";
import { MCP_SERVER_TYPES } from "../../shared/mcp-config.mjs";
import { readSettings, repoSettings } from "./config/settings.mjs";
import { discoverRepos, inspectCheckout } from "./repos.mjs";

export const MCP_PROVIDERS = PROVIDER_IDS.filter((id) => providerFor(id).mcp);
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

// One candidate is read as is (a missing file is no entry, an unreadable one a warning); several: the first existing file.
const pickFile = (candidates) => (candidates.length === 1 ? candidates[0] : firstExisting(candidates));

function readConfigFile(file, format) {
  if (format === "toml") return readTomlFile(file);
  return readJsonFile(file, { jsonc: format === "jsonc" });
}

// Reads one provider's user, local and project MCP configs, as its adapter's `mcp` facts describe them.
function readProviderConfigs(provider, repos, env) {
  const facts = providerFor(provider).mcp;
  const entries = [];
  const warnings = [];
  const home = homeDir(env);

  const userFile = pickFile(facts.userFiles(env, home));
  if (userFile) {
    const userRes = readConfigFile(userFile, facts.format);
    if (userRes.error) {
      warnings.push({ provider, file: userFile, repo: null, reason: userRes.error });
    } else if (userRes.data) {
      entries.push(...collectMapEntries(userRes.data[facts.serversKey], { provider, scope: "user", repo: null, repoPath: null, file: userFile }));
      if (facts.localProjects) {
        for (const repo of repos) {
          const proj = lookupProjectEntry(userRes.data.projects, repo.path);
          if (proj?.[facts.serversKey]) {
            entries.push(...collectMapEntries(proj[facts.serversKey], { provider, scope: "local", repo: repo.slug, repoPath: repo.path, file: userFile }));
          }
        }
      }
    }
  }

  for (const repo of repos) {
    const projFile = pickFile(facts.projectFiles(repo.path));
    if (!projFile) continue;
    const res = readConfigFile(projFile, facts.format);
    if (res.error) {
      warnings.push({ provider, file: projFile, repo: repo.slug, reason: res.error });
    } else if (res.data) {
      entries.push(...collectMapEntries(res.data[facts.serversKey], { provider, scope: "project", repo: repo.slug, repoPath: repo.path, file: projFile }));
    }
  }
  return { entries, warnings };
}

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
    const raw = String(item.auth_status ?? item.authStatus ?? item.auth ?? "").toLowerCase();
    if (!raw) continue;
    if (raw === "valid" || raw === "authenticated" || raw === "connected" || raw === "ok" || raw === "logged-in") {
      states.set(item.name, { authState: "valid", detail: "mcp list reports authenticated" });
    } else if (raw === "expired" || raw === "invalid_grant") {
      states.set(item.name, { authState: "expired", detail: "mcp list reports expired auth" });
    } else if (raw === "missing" || raw === "unauthenticated" || raw === "needs_auth" || raw === "none_stored" || raw === "logged-out") {
      states.set(item.name, { authState: "missing", detail: "mcp list reports missing auth" });
    }
  }
  return states;
}

const PROBE_PARSERS = { "text-list": parseClaudeMcpList, "json-list": parseCodexMcpListJson };

// Runs a provider's list command (its adapter's `mcp.probe`) and parses the output into a Map of server name -> state.
function runListProbe(probe, cwd, env) {
  try {
    const out = execFileSync(probe.command, probe.args, {
      cwd: cwd || process.cwd(),
      env,
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return PROBE_PARSERS[probe.format](out);
  } catch (e) {
    // The list command may exit non-zero while still printing statuses on stdout.
    if (probe.stdoutOnError && e?.stdout) return PROBE_PARSERS[probe.format](e.stdout);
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

function collectEnvAuthInfo(facts, raw) {
  const requiredVars = new Set();
  let hasEnvAuth = false;
  let hasEmptyAuthHeader = false;

  if (facts.envAuth) {
    const token = raw[facts.envAuth.tokenVar];
    if (typeof token === "string" && token.trim()) {
      hasEnvAuth = true;
      requiredVars.add(token.trim());
    }
    const headerVars = raw[facts.envAuth.headerVars];
    if (headerVars && typeof headerVars === "object") {
      for (const varName of Object.values(headerVars)) {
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
  const facts = providerFor(provider).mcp;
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

  if (facts.credentialAuth && raw.authProviderType === facts.credentialAuth.authProviderType) {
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

  const envAuth = collectEnvAuthInfo(facts, raw);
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
  const oauth = (authState, detail) => ({ ...info, authType: "oauth", authState, detail, missingEnv: [], disabled });
  const listProbe = facts.probe;
  if (listProbe && (probeEnabled || probes[provider])) {
    const cwdKey = repoPath || "<default>";
    let byDir = probeCaches.lists.get(provider);
    if (!byDir) probeCaches.lists.set(provider, (byDir = new Map()));
    if (!byDir.has(cwdKey)) {
      const map = probes[provider] ? probes[provider](repoPath || null, env) : runListProbe(listProbe, repoPath, env);
      byDir.set(cwdKey, map instanceof Map ? map : new Map(Object.entries(map || {})));
    }
    const hit = byDir.get(cwdKey)?.get(name);
    if (hit && AUTH_STATES.includes(hit.authState)) {
      return oauth(hit.authState, hit.detail || `${provider} reports ${hit.authState}`);
    }
  }
  return oauth("unknown", facts.unknownDetail);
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

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// The mcp.servers entries of one settings mapping with a valid `type`, disabled ones too: a disabled entry of a
// repository still replaces the top-level entry of the same name. readSettings returns the mapping also when the schema
// reports errors, so an entry with another type is not read as a server.
const declaredServers = (section) => (isObj(section?.mcp?.servers) ? Object.entries(section.mcp.servers).filter(([, e]) => isObj(e) && MCP_SERVER_TYPES.includes(e.type)) : []);
const enabled = (entries) => entries.filter(([, e]) => e.enabled !== false);

// One machine server as the list shows it: an allowlist of name, scope, repo, transport and sanitized URL.
// A command, args, env names, header names and variable names never leave settings.yml.
const machineEntry = (name, e, repo) => ({ name, scope: "machine", repo, transport: e.type, url: e.type === "stdio" ? null : sanitizeUrl(e.url) });

// The mcp.servers of settings.yml (spec: workflow/spec/mcp.md, Machine servers). With `slugs` (the repositories of --repo)
// the merged view of each: an entry of repos.<slug> replaces the top-level entry of the same name. Without: the
// top-level entries and each repos.<slug> entry. A read or parse error is a warning with a fixed reason.
function machineServers({ settings, env, slugs }) {
  const st = settings ?? readSettings(env);
  const warnings = [];
  if (st.errors?.length) warnings.push({ provider: "settings", file: "settings.yml", repo: null, reason: "unreadable settings.yml" });
  const raw = st.raw;
  if (!isObj(raw)) return { servers: [], warnings };
  const top = declaredServers(raw);
  const repoSection = (slug) => declaredServers(repoSettings(raw, slug));
  const out = [];
  if (slugs) {
    const owns = slugs.map((slug) => [slug, repoSection(slug)]);
    // A top-level entry stays in the view while one selected repository does not replace it.
    for (const [n, e] of enabled(top)) if (owns.some(([, own]) => !own.some(([m]) => m === n))) out.push(machineEntry(n, e, null));
    for (const [slug, own] of owns) for (const [n, e] of enabled(own)) out.push(machineEntry(n, e, slug));
  } else {
    for (const [n, e] of enabled(top)) out.push(machineEntry(n, e, null));
    if (isObj(raw.repos)) for (const slug of Object.keys(raw.repos)) for (const [n, e] of enabled(repoSection(slug))) out.push(machineEntry(n, e, slug));
  }
  out.sort((a, b) => a.name.localeCompare(b.name) || String(a.repo).localeCompare(String(b.repo)));
  return { servers: out, warnings };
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
  settings,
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
    const res = readProviderConfigs(p, targetRepos, env);
    allEntries.push(...res.entries);
    warnings.push(...res.warnings);
  }

  // Per-provider list-probe results by working directory, and the one ADC result.
  const probeCaches = { lists: new Map(), adc: null };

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
        authType: classified.authType, authState: classified.authState,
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
          authType: ps.authType, authState: ps.authState,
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

  const machine = machineServers({ settings, env, slugs: repo ? targetRepos.map((r) => r.slug) : null });
  warnings.push(...machine.warnings);

  return {
    version: INVENTORY_VERSION,
    providers: activeProviders,
    repositories,
    servers,
    machineServers: machine.servers,
    warnings,
    skipped,
  };
}

export function formatMcpInventory(result) {
  const lines = [];
  const { servers = [], machineServers = [], repositories = [], warnings = [], skipped = [] } = result;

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

  if (machineServers.length) {
    const rows = machineServers.map((s) => [s.name, s.transport, s.url ?? "-", s.repo ?? "(all repositories)"]);
    const head = ["SERVER", "TRANSPORT", "URL", "REPOSITORY"];
    const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
    const fmt = (r) => r.map((c, i) => c.padEnd(w[i])).join("  ").trimEnd();
    lines.push("", "machine servers (settings.yml):", fmt(head), ...rows.map(fmt));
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
