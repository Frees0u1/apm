// Optional `identity: app`: agents write to GitHub as a GitHub App. The wrappers in workflow/identity/bin put an
// installation token into GH_TOKEN for gh and for git's network commands. Attribution only, not isolation:
// an agent can still reach the person's own gh login.
import { spawnSync } from "node:child_process";
import { ignore } from "../../shared/ignore.mjs";
import { xdgConfigBase } from "../../server/apm-paths.mjs";
import { createSign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWrite } from "./atomic-write.mjs";
import { KIT_ROOT } from "./config.mjs";
import { PROVIDER_IDS, providerFor } from "./providers/index.mjs";
import { updateLocalSettings } from "./engine/confine.mjs";

export const WRAPPER_DIR = path.join(KIT_ROOT, "identity", "bin");
export const SHELL_MARKER = "# apm-flow identity wrapper";
export const isWrapperDir = (d) => /(?:^|[\\/])workflow[\\/]identity[\\/]bin$/.test(String(d || ""));

// Must match the agent-session check in workflow/identity/bin/{gh,git}.
export function isAgentSession(env = process.env) {
  if (env.APM_IDENTITY === "human") return false;
  if (env.APM_IDENTITY === "app") return true;
  return Boolean(
    env.APM_ROLE ||
      env.ANTIGRAVITY_AGENT ||
      env.CLAUDECODE ||
      env.CODEX_THREAD_ID ||
      env.CODEX_SANDBOX ||
      env.CODEX_CI ||
      env.PASEO_AGENT_ID,
  );
}

// The environment for a gh call that must run as the person's own login: the bot wrapper is bypassed and an
// inherited bot token is dropped.
export function humanGhEnv(env = process.env) {
  const { GH_TOKEN: _bot, GITHUB_TOKEN: _github, ...rest } = env;
  return { ...rest, APM_IDENTITY: "human" };
}

const GH_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
// `gh api user` output as a login, or null when it is no login (empty, a bot's "name[bot]", stub noise).
export const parseGhLogin = (out) => {
  const login = String(out ?? "").trim();
  return GH_LOGIN.test(login) ? login : null;
};

// The login of the person `gh` is signed in as, or null (not signed in, a bot, or output that is no login).
export function resolveGhLogin({ cwd, env = process.env, exec = (args, opts) => spawnSync("gh", args, { encoding: "utf8", timeout: 15_000, ...opts }) } = {}) {
  try {
    const r = exec(["api", "user", "--jq", ".login"], { cwd, env: humanGhEnv(env) });
    if (!r || r.status !== 0) return null;
    return parseGhLogin(r.stdout);
  } catch {
    return null;
  }
}

// Whether an agent started this process: APM_IDENTITY=app (`apm-flow identity run`) or any session marker, but never
// APM_IDENTITY=human, which an agent can set itself. Authorization (decide, say) uses this. It guards against
// accidents, not isolation: an agent can still unset its markers (attribution only, like the rest of this file).
export const hasAgentMarkers = (env = process.env) => env.APM_IDENTITY === "app" || isAgentSession({ ...env, APM_IDENTITY: undefined });

// An engine run is a process whose PASEO_AGENT_ID is the agent id of a run in engine state (any state).
export const isEngineRun = (env = process.env, runs = []) => Boolean(env.PASEO_AGENT_ID) && runs.some((r) => r.backend?.agentId === env.PASEO_AGENT_ID);

// Whether issue-state / pr-label treat the caller as a worker that may not set Blocked.
// The supervisor is exempt; runs are read only when PASEO_AGENT_ID is set; an unreadable state fails closed.
export function blockedWorker(env = process.env, readRuns = () => []) {
  if (env.APM_ROLE === "supervisor" || !env.PASEO_AGENT_ID) return false;
  try {
    return isEngineRun(env, readRuns());
  } catch {
    return true;
  }
}

export function defaultShellProfiles(env = process.env, h = home()) {
  const shell = path.basename(env.SHELL || "");
  const out = [];
  if (shell === "zsh" || (!shell && process.platform === "darwin")) {
    out.push(path.join(h, ".zprofile"));
    if (fs.existsSync(path.join(h, ".zshrc"))) out.push(path.join(h, ".zshrc"));
  } else if (shell === "bash") {
    out.push(path.join(h, fs.existsSync(path.join(h, ".bash_profile")) ? ".bash_profile" : ".bashrc"));
  } else {
    out.push(path.join(h, ".profile"));
  }
  const paseo = path.join(h, ".paseo", "bin", "paseo-launch.sh");
  if (fs.existsSync(paseo)) out.push(paseo);
  return [...new Set(out)];
}

export function upsertShellWrapper(file, wrapperDir = WRAPPER_DIR) {
  const line = `export PATH="${wrapperDir}:$PATH" ${SHELL_MARKER}`;
  const prev = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const rawLines = prev ? prev.replace(/\r?\n$/, "").split(/\r?\n/) : [];
  const filtered = rawLines.filter((l) => !l.includes(SHELL_MARKER));
  const execIdx = filtered.findIndex((l) => /^\s*exec\s+/.test(l));
  if (execIdx >= 0) filtered.splice(execIdx, 0, line);
  else {
    while (filtered.length && filtered[filtered.length - 1] === "") filtered.pop();
    filtered.push(line);
  }
  const next = `${filtered.join("\n")}\n`;
  atomicWrite(file, next);
  return { file, changed: next !== prev };
}

// Providers Paseo can start here: available and enabled ones from `paseo provider ls --json`.
export function paseoProviders(run = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8" })) {
  try {
    const r = run("paseo", ["provider", "ls", "--json"]);
    if (r.status !== 0) return [];
    return JSON.parse(r.stdout)
      .filter((pv) => pv.status === "available" && pv.enabled !== "Disabled")
      .map((pv) => pv.provider);
  } catch {
    return [];
  }
}

// The PATH paseo-launch.sh exports for the daemon, with $HOME expanded; null when there is none.
export function paseoLaunchPath(file = path.join(home(), ".paseo", "bin", "paseo-launch.sh"), h = home()) {
  try {
    const m = fs.readFileSync(file, "utf8").match(/^\s*export\s+PATH="([^"]*)"\s*$/m);
    if (!m || m[1].includes("$PATH")) return null;
    return m[1].replace(/\$\{?HOME\}?/g, h);
  } catch {
    return null;
  }
}

// Paseo passes agents.providers.<id>.env verbatim (no $PATH expansion) and it overrides the daemon's PATH, so
// write a full PATH with the wrapper first for every provider Paseo can start (claude, codex, opencode, antigravity…)
// and keep any existing env.PATH in sync.
export function updatePaseoConfigWrapper(file = path.join(home(), ".paseo", "config.json"), wrapperDir = WRAPPER_DIR, { providers: ids = paseoProviders(), basePath } = {}) {
  if (!fs.existsSync(file)) return { file, updated: [] };
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { file, updated: [] };
  }
  cfg.agents ??= {};
  cfg.agents.providers ??= {};
  const providers = cfg.agents.providers;
  const base = basePath ?? paseoLaunchPath() ?? process.env.PATH ?? "";
  const updated = [];
  for (const id of new Set([...ids, ...Object.keys(providers)])) {
    const pv = providers[id] ?? {};
    const known = typeof pv?.env?.PATH === "string";
    if (!known && !ids.includes(id)) continue;
    const from = known ? pv.env.PATH : base;
    const rest = from.split(path.delimiter).filter((d) => d && d !== wrapperDir && !isWrapperDir(d));
    const nextPath = [wrapperDir, ...rest].join(path.delimiter);
    if (pv?.env?.PATH !== nextPath) {
      providers[id] = { ...pv, env: { ...(pv.env || {}), PATH: nextPath } };
      updated.push(id);
    }
  }
  if (updated.length) atomicWrite(file, `${JSON.stringify(cfg, null, 2)}\n`);
  return { file, updated };
}

// The repository-relative local settings files (of the providers that take env.PATH there; the adapters name them)
// whose env.PATH starts with the wrapper directory.
export function localWrapperFiles(root, wrapperDir = WRAPPER_DIR) {
  const found = [];
  for (const rel of root ? PROVIDER_IDS.map(pathEnvFile).filter(Boolean) : []) {
    try {
      const p = JSON.parse(fs.readFileSync(path.join(root, rel), "utf8")).env?.PATH || "";
      if (p.split(path.delimiter)[0] === wrapperDir) found.push(rel);
    } catch (e) {
      ignore(`no readable ${rel}: it does not put the wrapper first`, e);
    }
  }
  return found;
}

export function configuredWrapperLocations(root, { env = process.env, h = home(), wrapperDir = WRAPPER_DIR } = {}) {
  const found = localWrapperFiles(root, wrapperDir);
  for (const f of defaultShellProfiles(env, h)) {
    try {
      if (fs.readFileSync(f, "utf8").includes(wrapperDir)) found.push(f);
    } catch (e) {
      ignore("a shell profile that cannot be read does not name the wrapper", e);
    }
  }
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(h, ".paseo", "config.json"), "utf8"));
    const providers = cfg?.agents?.providers || {};
    if (Object.values(providers).some((pv) => typeof pv?.env?.PATH === "string" && pv.env.PATH.split(path.delimiter)[0] === wrapperDir)) {
      found.push(path.join(h, ".paseo", "config.json"));
    }
  } catch (e) {
    ignore("no readable Paseo config: it does not put the wrapper first", e);
  }
  return found;
}

export function shellHasWrapper(files = defaultShellProfiles(), wrapperDir = WRAPPER_DIR) {
  return files.some((f) => {
    try {
      const text = fs.readFileSync(f, "utf8");
      return text.includes(wrapperDir);
    } catch {
      return false;
    }
  });
}
const home = () => process.env.HOME || os.homedir();
// Per repository: client-id and app.pem, written by the person who created the App.
export const appDir = (slug) => path.join(xdgConfigBase(), "apm", "app", slug.replace("/", "-"));

// Saves an App's Client ID and private key for `slug`, checked first in a scratch directory next to the key
// directory. A wrong key or an App other than `appSlug` returns `{ facts, rejected }` and changes nothing. The scratch
// copy holds the private key, so it is removed on every path; the working keys move aside before the swap and come
// back when the swap fails. `check` is appFacts, replaceable in tests.
export async function saveAppKeys(slug, { clientId, key, appSlug, check = appFacts }) {
  const dir = appDir(slug);
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  const scratch = fs.mkdtempSync(`${dir}.new-`);
  try {
    atomicWrite(path.join(scratch, "client-id"), `${clientId.trim()}\n`, { mode: 0o600 });
    atomicWrite(path.join(scratch, "app.pem"), key, { mode: 0o600 });
    const facts = await check(slug, { dir: scratch });
    if (facts.error === "keys") return { facts, rejected: facts.detail };
    if (facts.app && facts.app.slug !== appSlug) return { facts, rejected: `these keys belong to App ${facts.app.slug}, not ${appSlug}` };
    const old = `${dir}.old-${process.pid}`;
    const had = fs.existsSync(dir);
    if (had) fs.renameSync(dir, old);
    try {
      fs.renameSync(scratch, dir);
    } catch (e) {
      if (had) fs.renameSync(old, dir);
      throw e;
    }
    if (had) fs.rmSync(old, { recursive: true, force: true });
    fs.chmodSync(dir, 0o700);
    return { facts, rejected: null };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
const cacheDir = (env = process.env) => path.join(env.XDG_CACHE_HOME || path.join(home(), ".cache"), "apm", "app");
const cacheFile = (slug) => path.join(cacheDir(), `${slug.replace("/", "-")}.json`);

const b64url = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
export function appJwt(clientId, privateKey, now = Date.now()) {
  const iat = Math.floor(now / 1000) - 60; // GitHub allows 60 s of clock drift
  const body = `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url({ iat, exp: iat + 9 * 60, iss: clientId })}`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(privateKey, "base64url")}`;
}

export async function installationToken({ clientId, privateKey, repo }, fetchImpl = fetch) {
  const jwt = appJwt(clientId, privateKey);
  const call = async (p, method = "GET") => {
    const res = await fetchImpl(`https://api.github.com${p}`, {
      method,
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${jwt}`, "user-agent": "apm-flow", "x-github-api-version": "2022-11-28" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`${method} ${p}: ${res.status}`);
    return res.json();
  };
  const { id } = await call(`/repos/${repo}/installation`);
  const { token, expires_at } = await call(`/app/installations/${id}/access_tokens`, "POST");
  return { token, expires_at };
}

export const tokenIsFresh = (c, now = Date.now()) => Boolean(c?.token) && Date.parse(c.expires_at) - now > 5 * 60_000;

// Cached per repository because every gh/git call is a new process; cache and keys are private to the user.
// Returns { token, expires_at }.
export async function tokenInfo(slug) {
  const file = cacheFile(slug);
  let cached;
  try {
    cached = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    ignore("no readable token cache: a new token is minted", e);
  }
  if (!tokenIsFresh(cached)) {
    const dir = appDir(slug);
    cached = await installationToken({ clientId: fs.readFileSync(path.join(dir, "client-id"), "utf8").trim(), privateKey: fs.readFileSync(path.join(dir, "app.pem"), "utf8"), repo: slug });
    atomicWrite(file, JSON.stringify(cached), { mode: 0o600, dirMode: 0o700 });
  }
  return cached;
}
export const token = async (slug) => (await tokenInfo(slug)).token;

// The quick token file of one checkout, for the gh and git wrappers (workflow/identity/token.sh): two lines, the time
// until which the wrapper may use it (seconds since 1970) and the token. With it, a wrapper call starts no Node process.
// It holds the answer of `identity token --optional` for that checkout, so it is good for QUICK_TOKEN_MS only (a
// changed `identity` setting is seen after that time) and never past the token's own freshness. The name is the
// checkout path with each byte that is not a letter or a digit as `-`: the wrapper makes the same name with `tr`.
// Two paths can have one name, so line 3 of the file is the path, and the wrapper uses the file only for that path.
export const QUICK_TOKEN_MS = 10 * 60_000;
export const quickTokenFile = (root, env = process.env) => path.join(cacheDir(env), "quick", Buffer.from(root).toString("latin1").replace(/[^A-Za-z0-9]/g, "-"));
export function writeQuickToken(root, info, now = Date.now(), env = process.env) {
  const until = Math.min(now + QUICK_TOKEN_MS, Date.parse(info.expires_at) - 5 * 60_000);
  if (!(until > now)) return false;
  atomicWrite(quickTokenFile(root, env), `${Math.floor(until / 1000)}\n${info.token}\n${root}\n`, { mode: 0o600, dirMode: 0o700 });
  return true;
}

// ---- Setting up and checking a bot identity (apm-setup step 9, apm-flow doctor) ----

// What agents need on the App's installation. workflows only when the repository has GitHub Actions workflows:
// without it GitHub refuses a push that changes .github/workflows. checks and statuses let `apm-flow ci` read CI on
// a private repository (public ones are readable anyway).
export function requiredPermissions({ hasWorkflows = false } = {}) {
  return { contents: "write", issues: "write", pull_requests: "write", metadata: "read", checks: "read", statuses: "read", ...(hasWorkflows ? { workflows: "write" } : {}) };
}
export const LEVEL = { read: 1, write: 2, admin: 3 };
// Permissions in want that have misses at a lower level (or not at all): [{name, want, have}].
export const missingPermissions = (have = {}, want) =>
  Object.entries(want).filter(([k, v]) => (LEVEL[have[k]] || 0) < LEVEL[v]).map(([name, w]) => ({ name, want: w, have: have[name] || "none" }));

// A unique-enough default App name (GitHub App names are global, at most 34 characters).
// GitHub App names are unique and at most 34 characters: shorten the repository part, keep the owner.
export const defaultAppName = (slug) => {
  const clean = (v) => v.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  const [owner, repo] = slug.split("/").map(clean);
  const tail = `-agents-${owner}`.slice(0, 26);
  return `${repo.slice(0, 34 - tail.length).replace(/-+$/, "")}${tail}`.replace(/-+$/, "");
};

// The "register a GitHub App" page with everything filled in (GitHub's URL parameters for App creation): the
// maintainer only confirms the name and clicks Create. org: create it in an organization instead of the account.
export function newAppUrl(slug, { name = defaultAppName(slug), org = null, hasWorkflows = false } = {}) {
  const base = org ? `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new` : "https://github.com/settings/apps/new";
  const q = new URLSearchParams({
    name,
    description: `Agents of the APM workflow on ${slug} write to GitHub as this App.`,
    url: `https://github.com/${slug}`,
    public: "false",
    webhook_active: "false",
    ...requiredPermissions({ hasWorkflows }),
  });
  return `${base}?${q}`;
}

// Facts from GitHub for the App in appDir(slug): who it is, what it may do, and whether it is installed on the
// repository with which permissions. Never throws: problems come back as {error}.
export async function appFacts(slug, { fetchImpl = fetch, dir = appDir(slug) } = {}) {
  let clientId, privateKey;
  try {
    clientId = fs.readFileSync(path.join(dir, "client-id"), "utf8").trim();
    privateKey = fs.readFileSync(path.join(dir, "app.pem"), "utf8");
  } catch {
    return { error: "keys", detail: `missing ${dir}/{client-id,app.pem}` };
  }
  let jwt;
  try {
    jwt = appJwt(clientId, privateKey);
  } catch {
    return { error: "keys", detail: `${dir}/app.pem is not a private key` };
  }
  const get = async (p) => {
    const res = await fetchImpl(`https://api.github.com${p}`, { headers: { accept: "application/vnd.github+json", authorization: `Bearer ${jwt}`, "user-agent": "apm-flow", "x-github-api-version": "2022-11-28" }, signal: AbortSignal.timeout(15_000) });
    return { status: res.status, body: res.ok ? await res.json() : null };
  };
  try {
    const app = await get("/app");
    if (app.status === 401) return { error: "keys", detail: "GitHub rejected the App's token: client-id and app.pem do not belong together, the key was revoked, or this computer's clock is off by minutes" };
    if (!app.body) return { error: "http", detail: `GET /app: HTTP ${app.status}` };
    const facts = { app: { slug: app.body.slug, permissions: app.body.permissions || {}, url: app.body.html_url }, installUrl: `${app.body.html_url}/installations/new` };
    const inst = await get(`/repos/${slug}/installation`);
    // 404: not installed, or installed on the owner without this repository selected.
    if (inst.status === 404) return { ...facts, installed: false };
    if (!inst.body) return { ...facts, error: "http", detail: `GET /repos/${slug}/installation: HTTP ${inst.status}` };
    const settings = inst.body.account?.type === "Organization" ? `https://github.com/organizations/${inst.body.account.login}/settings/installations/${inst.body.id}` : `https://github.com/settings/installations/${inst.body.id}`;
    return { ...facts, installed: true, installation: { id: inst.body.id, permissions: inst.body.permissions || {}, settings } };
  } catch (e) {
    return { error: "network", detail: e.message };
  }
}

// GitHub saves a generated key as <slug>.<date>.private-key.pem in the browser's download folder: the newest one.
export const downloadsDir = () => process.env.XDG_DOWNLOAD_DIR || path.join(home(), "Downloads");
export function findDownloadedKey(appSlug, dir = downloadsDir()) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const keys = [];
  for (const n of names) {
    if (!n.toLowerCase().startsWith(`${appSlug.toLowerCase()}.`) || !n.endsWith(".private-key.pem")) continue;
    try {
      const st = fs.statSync(path.join(dir, n));
      if (st.isFile()) keys.push({ file: path.join(dir, n), mtime: st.mtimeMs });
    } catch (e) {
      ignore("a key file that cannot be stat'ed is not a candidate", e);
    }
  }
  return keys.sort((a, b) => b.mtime - a.mtime)[0]?.file || null;
}

// Whether git pushes to GitHub with gh's credentials (gh auth setup-git), in any credential.helper setting.
export const GH_HELPER_RE = /gh(\.exe)?['"]?\s+auth\s+git-credential/;
export function gitUsesGh(cwd) {
  const r = spawnSync("git", ["config", "--get-regexp", "^credential\\..*helper$"], { cwd, encoding: "utf8" });
  return GH_HELPER_RE.test(r.stdout || "");
}

// The local settings file (relative to the repository) that takes env.PATH for a provider, or null: the shell wrapper is the way.
export const pathEnvFile = (provider) => (providerFor(provider)?.localEnvPath ? providerFor(provider).localProfile.worktreeFile : null);

// Puts the wrapper directory first in env.PATH of a settings file. The provider does not expand variables in env, so
// without an env.PATH already there this is a copy of the current PATH: rerun after changing it. Strips any stale
// */workflow/identity/bin entries first. Returns whether the PATH is such a copy; fail(message) reports invalid JSON.
export function writePathEnv(file, wrapperDir, fail) {
  let snapshot = false;
  try {
    updateLocalSettings(file, (settings) => {
      snapshot = !settings.env?.PATH;
      const rest = (settings.env?.PATH || process.env.PATH || "").split(path.delimiter).filter((d) => d && d !== wrapperDir && !isWrapperDir(d));
      return { ...settings, env: { ...(settings.env || {}), PATH: [wrapperDir, ...rest].join(path.delimiter) } };
    });
  } catch (e) {
    fail(`${file} is not valid JSON or cannot be read (${e.message}); fix it, then run this again`);
  }
  return snapshot;
}

// The one thing to do now in the bot-identity setup, as a command or a link, so nobody has to work out the order.
export function nextIdentityStep({ slug, keys, facts, perms, config, ghFirst, gitViaGh, provider = "claude" }) {
  const appSlug = facts?.app?.slug || config.appSlug || "<the App's slug>";
  if (!keys) return `open the link in step 1 and click "Create GitHub App"; on the App's settings page copy its Client ID, click "Generate a private key", then click "Install App" and choose only ${slug}; then run: apm-flow identity keys --slug <the App's slug> --client-id <Client ID>`;
  if (facts.error === "keys") return `${facts.detail}. Generate a new private key on the App's settings page, then run: apm-flow identity keys --slug ${appSlug} --client-id <Client ID>`;
  if (!facts.app || (facts.error && facts.installed !== false)) return `GitHub could not be asked (${facts.detail}); check the network and run apm-flow identity guide again`;
  if (!facts.installed) return `install the App on ${slug} (choose "Only select repositories"): ${facts.installUrl}`;
  if (perms?.length) return `give the App the missing permissions (step 4): ${facts.app.url} → Permissions & events, then accept them on ${facts.installation.settings}`;
  if (config.identity !== "app" || config.appSlug !== facts.app.slug) return `apm-flow identity keys --slug ${facts.app.slug}`;
  if (!ghFirst) return providerFor(provider)?.localEnvPath ? `apm-flow identity session --shell (all providers) or apm-flow identity session --provider ${provider}` : `apm-flow identity session --shell`;
  if (!gitViaGh) return "gh auth setup-git";
  return "nothing: run apm-flow doctor, then start new agent sessions";
}

// The permissions as GitHub's App form shows them, under "Repository permissions": one line each.
const LABEL = { contents: "Contents", issues: "Issues", pull_requests: "Pull requests", metadata: "Metadata", checks: "Checks", statuses: "Commit statuses", workflows: "Workflows" };
const ACCESS = { read: "Read-only", write: "Read and write", admin: "Admin" };
export const permissionLines = (want) => Object.entries(want).map(([k, v]) => `${LABEL[k] || k}: ${ACCESS[v] || v}`);
export const PERMISSIONS_REST = 'everything else under Repository, Organization and Account permissions stays "No access"; under Webhook, "Active" stays unticked; "Where can this GitHub App be installed" is "Only on this account"';

// The prompt for an agent that can drive the maintainer's browser: it does the GitHub pages, the maintainer keeps
// the key, and apm-setup finishes on this machine.
export function browserPrompt(slug, { name = defaultAppName(slug), org = null, hasWorkflows = false } = {}) {
  const perms = permissionLines(requiredPermissions({ hasWorkflows })).map((l) => `     - ${l}`).join("\n");
  return `Set up a GitHub App so the coding agents of the repository ${slug} write to GitHub as a bot. You can use my browser; I am signed in to GitHub. Do only what is listed, and stop and ask me before anything else.

1. Open ${newAppUrl(slug, { name, org, hasWorkflows })}
   The form is filled in. Check it before creating: name "${name}" (if it is taken, add a short suffix), and under "Repository permissions":
${perms}
   and ${PERMISSIONS_REST}. Click "Create GitHub App".
2. On the new App's page, note two public fields: the App's slug (the last part of its public URL, github.com/apps/<slug>, shown as "Public link") and its "Client ID" (near the top of the settings page; private Apps cannot be looked up by slug alone).
3. Under "Private keys", click "Generate a private key". The browser downloads a .pem file. Never open it, print it, upload it or paste its content anywhere: only tell me the file's path in Downloads.
4. Click "Install App", choose ${org || slug.split("/")[0]}, select "Only select repositories", pick ${slug}, and install.
5. Report back: the App's slug, its Client ID, and the .pem file's path. Nothing else.

Then I run on my machine: apm-flow identity keys --slug <slug> --client-id <client-id> (add --pem <path> if the file is not in Downloads), and apm-flow identity guide for what is left.`;
}
