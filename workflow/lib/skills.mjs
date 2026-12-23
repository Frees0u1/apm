// Installs the kit's skills and agents for a provider. One set of sources serves every provider: installing binds
// the `[<agent>]` placeholder, stamps `metadata.version` and `metadata.contract` (the kit contract), and translates
// agents into the provider's format (Markdown for Claude Code, TOML for Codex, a skill where there is none).
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { ignore } from "../../shared/ignore.mjs";
import path from "node:path";
import YAML from "yaml";
import { atomicWrite } from "./atomic-write.mjs";
import { KIT_ROOT } from "./config.mjs";
import { buildCommit } from "./devversion.mjs";
import { STATE_VERSION } from "./engine/state/version.mjs";
import { MANIFEST } from "./manifest.mjs";
import { isInside } from "./paths.mjs";
import { providerNames, resolveProvider } from "./providers.mjs";
import { providerFor } from "./providers/index.mjs";

export const PACKAGE_ROOT = path.dirname(KIT_ROOT);
export const VERSION = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")).version;

// The commit this code runs at: HEAD of a git checkout (a development checkout, or a plugin installed from Git), else
// the one named in a CI or dev version (the global CLI's tarball has no .git). null when neither is known.
function runningCommit() {
  if (fs.existsSync(path.join(PACKAGE_ROOT, ".git"))) {
    try {
      return execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { cwd: PACKAGE_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim() || null;
    } catch (e) {
      ignore("no readable git HEAD: fall back to the version's commit", e);
    }
  }
  return buildCommit(VERSION);
}
export const COMMIT = runningCommit();
export const SKILLS_SRC = path.join(PACKAGE_ROOT, "skills");
export const AGENTS_SRC = path.join(PACKAGE_ROOT, "agents");

// The shipped skill and agent sources as [{ name, text }], by path from the package root, sorted. Dotfiles are left out,
// as npm pack leaves them out (.DS_Store, editor swap files), so a checkout and its packed build hash the same files.
export function kitSources(root = PACKAGE_ROOT) {
  const walk = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => !n.startsWith(".")).flatMap((n) => {
    const f = path.join(dir, n);
    return fs.statSync(f).isDirectory() ? walk(f) : [f];
  }) : []);
  return [...walk(path.join(root, "skills")), ...walk(path.join(root, "agents"))]
    .map((f) => ({ name: path.relative(root, f).split(path.sep).join("/"), text: fs.readFileSync(f, "utf8") }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// The kit contract: a hash of what the engine, the CLI and the installed skills must agree on. That is the
// skill and agent texts, the CLI command table and the state layout version. Two builds with one contract work
// together whatever their commits, so a merge that changes none of these (a board change, say) holds no run.
export function kitContract({ sources = kitSources(), manifest = MANIFEST, stateVersion = STATE_VERSION } = {}) {
  const h = crypto.createHash("sha256");
  h.update(`state ${stateVersion}\0${JSON.stringify(manifest)}`);
  for (const { name, text } of sources) h.update(`\0${name}\0${text.replace(/\r\n/g, "\n")}`);
  return h.digest("hex").slice(0, 12);
}
export const CONTRACT = kitContract();

export function splitFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { data: null, body: text };
  return { data: YAML.parse(m[1]) ?? {}, body: text.slice(m[0].length) };
}
const joinFrontmatter = (data, body) => `---\n${YAML.stringify(data, { lineWidth: 0 }).trimEnd()}\n---\n${body}`;

export function normalizeProviders(providers) {
  const list = Array.isArray(providers) ? providers : typeof providers === "string" ? providers.split(",") : [];
  return [...new Set(list.map((p) => String(p || "").trim()).filter(Boolean))].sort();
}

const binding = (providers) => {
  const owners = normalizeProviders(providers);
  if (owners.length > 1) {
    return `\n> Installed by apm-flow ${VERSION} (shared by ${owners.join(", ")}). Replace \`[<agent>]\` with your session prompt's provider tag (for example \`[${owners[0]}]\` or \`[${owners[1]}]\`), or your own provider name if none is given.\n`;
  }
  const provider = owners[0] || "agent";
  return `\n> Installed by apm-flow ${VERSION} for ${provider}. Every \`[<agent>]\` in this text means \`[${provider}]\`.\n`;
};

// The installed SKILL.md (or Markdown agent): version stamp, provider ownership, placeholder bound. keep: frontmatter keys to keep.
// omit: frontmatter keys to drop (e.g. the Claude-specific `model` when a Markdown agent is installed for another provider).
export function renderMarkdown(text, providers, keep, omit = []) {
  const { data, body } = splitFrontmatter(text);
  if (!data) throw new Error("needs YAML frontmatter");
  const owners = normalizeProviders(providers);
  const out = keep ? Object.fromEntries(Object.entries(data).filter(([k]) => keep.includes(k))) : { ...data };
  for (const k of omit) delete out[k];
  out.metadata = { ...(data.metadata || {}), version: VERSION, contract: CONTRACT, ...(owners.length ? { providers: owners.join(",") } : {}) };
  return joinFrontmatter(out, binding(owners) + body);
}

// Codex custom agent: TOML with name, description, developer_instructions; the stamp is a comment.
const tomlString = (s) => JSON.stringify(s); // a JSON string is a valid TOML basic string
export function renderToml(text, providers) {
  const { data, body } = splitFrontmatter(text);
  const owners = normalizeProviders(providers);
  const providersLine = owners.length ? `# metadata.providers = "${owners.join(",")}"\n` : "";
  return `# metadata.version = "${VERSION}" (installed by apm-flow)\n# metadata.contract = "${CONTRACT}"\n${providersLine}name = ${tomlString(data.name)}\ndescription = ${tomlString(data.description)}\ndeveloper_instructions = ${tomlString((binding(owners) + body).trim())}\n`;
}

// One stamp field of an installed unit: a `# metadata.<key> = "..."` line (Codex TOML), else frontmatter metadata.
function stampField(text, key) {
  const toml = new RegExp(`^# metadata\\.${key} = "([^"]+)"`, "m").exec(text);
  if (toml) return toml[1];
  try {
    return splitFrontmatter(text).data?.metadata?.[key] ?? null;
  } catch {
    return null;
  }
}
export const stampOf = (text) => stampField(text, "version");
// The kit contract a unit was installed with; null for a unit stamped before the contract existed.
export const contractOf = (text) => stampField(text, "contract");

export function ownersOf(text) {
  const toml = /^# metadata\.providers = "([^"]*)"/m.exec(text);
  if (toml) return normalizeProviders(toml[1]);
  try {
    const meta = splitFrontmatter(text).data?.metadata?.providers;
    if (meta !== undefined && meta !== null && String(meta).trim() !== "") return normalizeProviders(meta);
  } catch (e) {
    ignore("invalid frontmatter when reading providers metadata; fall back to legacy binding line", e);
  }
  const legacy = /Installed by apm-flow [^\n"\\]+? for ([A-Za-z0-9_.:-]+)\./.exec(text);
  return legacy ? normalizeProviders([legacy[1]]) : [];
}

const listDirs = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((d) => fs.existsSync(path.join(dir, d, "SKILL.md"))).sort() : []);
export const sourceSkills = () => listDirs(SKILLS_SRC);
export const sourceAgents = () => (fs.existsSync(AGENTS_SRC) ? fs.readdirSync(AGENTS_SRC).filter((f) => f.endsWith(".md")).sort() : []);
const walk = (dir, rel = "") =>
  fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(dir, path.join(rel, e.name)) : [path.join(rel, e.name)]));

function dirs(config, providerName, scope, root) {
  const p = resolveProvider(config, providerName);
  const home = (p) => (typeof p === "string" && p.startsWith("~/") ? path.join(process.env.HOME || "", p.slice(2)) : p);
  const pick = (d) => (!d ? null : scope === "user" ? home(typeof d.user === "function" ? d.user() : d.user) : d.project ? path.join(root, d.project) : null);
  const skills = pick(p.skillsDir);
  if (!skills) throw new Error(`No skills directory is known for ${providerName}. Set providers.${providerName}.skillsDir in .github/apm.yml.`);
  return { skills, agents: pick(p.agentsDir), agentFormat: p.agentsDir?.format || null, provider: p };
}

// What an agent of this provider may read of the kit: its user skills and agents directories (instructions, no
// secrets; agents look for their skills there; for agy also the shared `~/.agents/skills`) and the apm-flow package itself (skills, specs, templates). Paths only;
// nothing is read. A provider without a known skills directory contributes only the package.
// The global npm root (`npm root -g`): globally installed packages (the paseo CLI, apm-flow) are code an agent reads to
// understand its tools. It is read-only (ctx.readOnly, not the kit: no script runs from it). Resolved once per process without a shell; null when npm fails or prints nothing.
// APM_GLOBAL_NPM_ROOT overrides it (empty: none); the test setup sets it empty so no test spawns npm.
let npmRootCache;
export function globalNpmRoot() {
  if (npmRootCache !== undefined) return npmRootCache;
  const fromEnv = process.env.APM_GLOBAL_NPM_ROOT;
  if (fromEnv !== undefined) return fromEnv ? path.resolve(fromEnv) : null;
  try {
    const out = execFileSync("npm", ["root", "-g"], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    npmRootCache = out && path.isAbsolute(out) ? out : null;
  } catch (e) {
    ignore("npm root -g failed: the global npm root is not readable", e);
    npmRootCache = null;
  }
  return npmRootCache;
}

export function kitReadPaths(config, providerName) {
  const out = [PACKAGE_ROOT];
  try {
    const d = dirs(config, providerName, "user", PACKAGE_ROOT);
    out.push(d.skills);
    if (d.agents) out.push(d.agents);
    // The shared `~/.agents/skills` (the directory Codex installs to; Antigravity looks there too) holds skills other
    // tools install, such as oil-motion-effect: any provider may read and run them.
    out.push(path.join(process.env.HOME || "", ".agents", "skills"));
  } catch (e) {
    ignore("unknown provider: the package only", e);
  }
  return out;
}


// Secrets under the home directory: a `permissions.readable` entry may not be, hold or lie inside one of them. Tier 0
// matches the text of a command; this list also guards a path that reaches one through a symlink or a recursive search.
const CREDENTIAL_HOME_PATHS = [".ssh", ".gnupg", ".aws", ".netrc", ".config/gh", ".config/apm", ".config/gcloud", ".paseo", ".codex", ".claude/.credentials.json", ".docker/config.json", ".kube"];
const realOr = (p) => {
  try {
    return fs.realpathSync(p);
  } catch (e) {
    ignore("path does not exist: compare as written", e);
    return path.resolve(p);
  }
};
const forms = (p) => [...new Set([path.resolve(p), realOr(p)])];

// Why an absolute, existing `permissions.readable` entry is refused, or null: the whole filesystem, the home directory
// or an ancestor of it, a directory that holds or lies inside a credential path (compared by real path too, so a
// symlink cannot hide one). Paseo's worktrees, under ~/.paseo, are fine.
export function readableProblem(abs, home) {
  const mine = forms(abs);
  if (mine.some((p) => p === path.parse(p).root)) return "the whole filesystem";
  if (mine.some((p) => forms(home).some((h) => isInside(h, p)))) return "the home directory or an ancestor";
  const worktrees = forms(path.join(home, ".paseo", "worktrees"));
  for (const c of CREDENTIAL_HOME_PATHS) {
    for (const cred of forms(path.join(home, c))) {
      if (mine.some((p) => isInside(cred, p))) return "contains credentials";
      if (mine.some((p) => isInside(p, cred)) && !(c === ".paseo" && mine.some((p) => worktrees.some((w) => isInside(p, w))))) return "inside a credential directory";
    }
  }
  return null;
}

export const SOURCE_BUILTIN = "built-in skills";
export const SOURCE_CONFIG = "permissions.readable";

// The skills directories every role may read whatever provider runs it (agents look up skills there; they are
// instructions, no secrets): each built-in provider's user skills directory, the shared `~/.agents/skills`, and the
// `skills` directory of each installed Claude plugin version (`~/.claude/plugins/cache/<marketplace>/<plugin>/<version>`,
// listed one by one: the rest of the plugins directory stays closed). Paths only; missing ones are dropped by the caller.
export function builtinSkillDirs(home = process.env.HOME || "") {
  const xdg = (home === process.env.HOME && process.env.XDG_CONFIG_HOME) || path.join(home, ".config");
  const out = [
    path.join(home, ".claude", "skills"),
    path.join(home, ".agents", "skills"),
    path.join(home, ".gemini", "config", "skills"),
    path.join(home, ".codebuddy", "skills"),
    path.join(xdg, "opencode", "skills"),
    path.join(xdg, "muse", "skills"),
  ];
  const subdirs = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
    } catch (e) {
      ignore("no plugin cache here", e);
      return [];
    }
  };
  const cache = path.join(home, ".claude", "plugins", "cache");
  for (const market of subdirs(cache)) for (const plugin of subdirs(market)) for (const version of subdirs(plugin)) out.push(path.join(version, "skills"));
  return out;
}

// The directories every role may read outside the worktree, each as { entry, source, dirs: [written, real] }: the
// built-in skills directories, then the maintainer's `permissions.readable` entries (`~` expanded, symlinks resolved;
// both spellings stay, so either reads). Relative, missing and risky entries are skipped (readableProblem; doctor
// reports each of the configured ones).
export function readableDirs(config, home = process.env.HOME || "") {
  const out = [];
  const add = (entry, written, source) => {
    if (!path.isAbsolute(written) || !fs.existsSync(written) || readableProblem(written, home)) return;
    out.push({ entry, source, dirs: forms(written) });
  };
  // A built-in skills directory is third-party content: a link that leaves a directory named `skills` (into a plugins
  // directory, a provider home) is dropped, and the broker reads it only by real path (`checked`).
  for (const dir of builtinSkillDirs(home)) {
    const before = out.length;
    add(dir, dir, SOURCE_BUILTIN);
    if (out.length === before) continue;
    const entry = out[before];
    const real = entry.dirs.at(-1);
    // A plugin's skills directory must stay inside its own version directory.
    const plugin = isInside(dir, path.join(home, ".claude", "plugins", "cache"));
    if (path.basename(real) !== "skills" || (plugin && !isInside(real, realOr(path.dirname(dir))))) out.pop();
    else entry.checked = true;
  }
  for (const entry of config?.permissions?.readable || []) add(entry, entry === "~" ? home : entry.startsWith("~/") ? path.join(home, entry.slice(2)) : entry, SOURCE_CONFIG);
  return out;
}

// Install units: { entry (file carrying the stamp), remove (path to delete on uninstall), files: [{path, text|copyFrom}], render(owners) }.
export function plan(config, providerName, scope, root, { owners = [providerName] } = {}) {
  const d = dirs(config, providerName, scope, root);
  const units = sourceSkills().map((name) => {
    const src = path.join(SKILLS_SRC, name);
    const dest = path.join(d.skills, name);
    const skillText = fs.readFileSync(path.join(src, "SKILL.md"), "utf8");
    const render = (list) => renderMarkdown(skillText, list);
    const files = walk(src).map((rel) =>
      rel === "SKILL.md" ? { path: path.join(dest, rel), text: render(owners) } : { path: path.join(dest, rel), copyFrom: path.join(src, rel) },
    );
    return { entry: path.join(dest, "SKILL.md"), remove: dest, files, render };
  });
  for (const file of sourceAgents()) {
    const text = fs.readFileSync(path.join(AGENTS_SRC, file), "utf8");
    const base = file.replace(/\.md$/, "");
    if (d.agentFormat === "md") {
      const to = path.join(d.agents, file);
      const omit = providerFor(providerName)?.keepsModelFrontmatter ? [] : ["model"];
      // The agent source is written with Claude model aliases (e.g. `model: sonnet`); drop that key for providers
      // whose model namespace differs, so the installed agent does not name a model the CLI does not support.
      const render = (list) => renderMarkdown(text, list, null, omit);
      units.push({ entry: to, remove: to, files: [{ path: to, text: render(owners) }], render });
    } else if (d.agentFormat === "toml") {
      const to = path.join(d.agents, `${base}.toml`);
      const render = (list) => renderToml(text, list);
      units.push({ entry: to, remove: to, files: [{ path: to, text: render(owners) }], render });
    } else {
      // No agent format: the agent becomes a skill, run by the orchestrator in a separate session.
      const dest = path.join(d.skills, base);
      const to = path.join(dest, "SKILL.md");
      const render = (list) => renderMarkdown(text, list, ["name", "description", "license", "compatibility", "metadata"]);
      units.push({ entry: to, remove: dest, files: [{ path: to, text: render(owners) }], render });
    }
  }
  return { ...d, units };
}

const ours = (file) => fs.existsSync(file) && stampOf(fs.readFileSync(file, "utf8")) !== null;

// Entry paths a provider maps to at `scope`. Unknown providers or providers without a skillsDir at `scope` map nowhere.
function providerEntrySet(config, providerName, scope, root, cache) {
  if (cache.has(providerName)) return cache.get(providerName);
  const set = new Set();
  if (providerNames(config).includes(providerName)) {
    try {
      const d = dirs(config, providerName, scope, root);
      for (const name of sourceSkills()) set.add(path.resolve(path.join(d.skills, name, "SKILL.md")));
      for (const file of sourceAgents()) {
        const base = file.replace(/\.md$/, "");
        if (d.agentFormat === "md") set.add(path.resolve(path.join(d.agents, file)));
        else if (d.agentFormat === "toml") set.add(path.resolve(path.join(d.agents, `${base}.toml`)));
        else set.add(path.resolve(path.join(d.skills, base, "SKILL.md")));
      }
    } catch (e) {
      ignore("provider cannot resolve skillsDir at this scope; treat as not mapping here", e);
    }
  }
  cache.set(providerName, set);
  return set;
}

export function install(config, providerName, scope, root, { force = false } = {}) {
  const { units } = plan(config, providerName, scope, root);
  const conflicts = units.filter((u) => fs.existsSync(u.remove) && !ours(u.entry)).map((u) => u.remove);
  if (conflicts.length && !force) throw new Error(`Not installed by apm-flow, left alone (use --force to replace):\n- ${conflicts.join("\n- ")}`);
  const entryCache = new Map();
  for (const u of units) {
    let owners = normalizeProviders([providerName]);
    if (ours(u.entry)) {
      const existingOwners = ownersOf(fs.readFileSync(u.entry, "utf8"));
      const resolvedEntry = path.resolve(u.entry);
      const retained = existingOwners.filter((p) => p !== providerName && providerEntrySet(config, p, scope, root, entryCache).has(resolvedEntry));
      owners = normalizeProviders([...retained, providerName]);
    }
    if (u.remove === u.entry) {
      atomicWrite(u.entry, u.render(owners));
      continue;
    }
    const parent = path.dirname(u.remove);
    const base = path.basename(u.remove);
    fs.mkdirSync(parent, { recursive: true });
    const token = `${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
    const stage = path.join(parent, `.${base}.stage.${token}`);
    const backup = path.join(parent, `.${base}.bak.${token}`);
    let backedUp = false;
    try {
      fs.mkdirSync(stage, { recursive: true });
      for (const f of u.files) {
        const staged = path.join(stage, path.relative(u.remove, f.path));
        fs.mkdirSync(path.dirname(staged), { recursive: true });
        if (f.copyFrom) fs.copyFileSync(f.copyFrom, staged);
        else atomicWrite(staged, f.path === u.entry ? u.render(owners) : f.text);
      }
      let hadExisting = false;
      try {
        fs.lstatSync(u.remove);
        hadExisting = true;
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
        ignore("no existing skill directory to back up before swap", e);
      }
      if (hadExisting) {
        fs.renameSync(u.remove, backup);
        backedUp = true;
      }
      fs.renameSync(stage, u.remove);
      if (backedUp) {
        try {
          fs.rmSync(backup, { recursive: true, force: true });
        } catch (cleanErr) {
          ignore("failed to remove backup directory after skill install swap", cleanErr);
        }
      }
    } catch (err) {
      if (backedUp) {
        try {
          if (!fs.existsSync(u.remove)) fs.renameSync(backup, u.remove);
        } catch (restoreErr) {
          ignore("failed to restore previous skill directory after install swap error", restoreErr);
        }
      }
      try {
        fs.rmSync(stage, { recursive: true, force: true });
      } catch (cleanErr) {
        ignore("failed to remove staging directory after skill install error", cleanErr);
      }
      throw err;
    }
  }
  return units.map((u) => u.entry);
}

export function uninstallDetailed(config, providerName, scope, root) {
  const { units } = plan(config, providerName, scope, root);
  const removed = [];
  const updated = [];
  for (const u of units) {
    if (!ours(u.entry)) continue;
    const existingOwners = ownersOf(fs.readFileSync(u.entry, "utf8"));
    if (existingOwners.length > 0 && !existingOwners.includes(providerName)) continue;
    const remaining = existingOwners.filter((p) => p !== providerName);
    if (remaining.length > 0) {
      atomicWrite(u.entry, u.render(remaining));
      updated.push(u.entry);
    } else {
      fs.rmSync(u.remove, { recursive: true, force: true });
      removed.push(u.remove);
    }
  }
  return { removed, updated };
}

export function uninstall(config, providerName, scope, root) {
  return uninstallDetailed(config, providerName, scope, root).removed;
}

export function formatInstalled(u) {
  const state = u.version ? (u.conflict ? `${u.version} (conflict: bound to ${u.providers.join(", ")})` : u.version) : u.unreadable ? "unreadable" : "missing";
  return `${state}\t${u.entry}`;
}

export function formatUninstall({ removed, updated }) {
  return [...removed.map((e) => `removed ${e}`), ...updated.map((e) => `updated ${e}`)];
}

// [{ entry, version, contract, providers, conflict?, unreadable? }]: version null when the unit is missing.
// An agent sandbox may deny reads of a skills directory (Muse denies its own ~/.config/muse/skills) while the
// install is fine. A denied read is unknown, never absent: callers that only count versions keep working.
const blocked = (e) => e?.code === "EPERM" || e?.code === "EACCES";

export function installed(config, providerName, scope, root) {
  return plan(config, providerName, scope, root).units.map((u) => {
    try {
      const text = fs.readFileSync(u.entry, "utf8");
      const version = stampOf(text);
      const providers = version ? ownersOf(text) : [];
      const conflict = Boolean(version && providers.length > 0 && !providers.includes(providerName));
      return { entry: u.entry, version, contract: version ? contractOf(text) : null, providers, ...(conflict ? { conflict: true } : {}) };
    } catch (e) {
      return { entry: u.entry, version: null, providers: [], unreadable: blocked(e) ? true : undefined };
    }
  });
}
