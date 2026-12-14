// Installs the kit's skills and agents for a provider. One set of sources serves every provider: installing binds
// the `[<agent>]` placeholder, stamps `metadata.version` with the CLI version (doctor compares them), and translates
// agents into the provider's format (Markdown for Claude Code, TOML for Codex, a skill where there is none).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { ignore } from "../../shared/ignore.mjs";
import path from "node:path";
import YAML from "yaml";
import { KIT_ROOT } from "./config.mjs";
import { resolveProvider } from "./providers.mjs";
import { providerFor } from "./providers/index.mjs";

export const PACKAGE_ROOT = path.dirname(KIT_ROOT);
export const VERSION = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")).version;
export const SKILLS_SRC = path.join(PACKAGE_ROOT, "skills");
export const AGENTS_SRC = path.join(PACKAGE_ROOT, "agents");

export function splitFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { data: null, body: text };
  return { data: YAML.parse(m[1]) ?? {}, body: text.slice(m[0].length) };
}
const joinFrontmatter = (data, body) => `---\n${YAML.stringify(data, { lineWidth: 0 }).trimEnd()}\n---\n${body}`;
const binding = (provider) => `\n> Installed by apm-flow ${VERSION} for ${provider}. Every \`[<agent>]\` in this text means \`[${provider}]\`.\n`;

// The installed SKILL.md (or Markdown agent): version stamp, placeholder bound. keep: frontmatter keys to keep.
// omit: frontmatter keys to drop (e.g. the Claude-specific `model` when a Markdown agent is installed for another provider).
export function renderMarkdown(text, provider, keep, omit = []) {
  const { data, body } = splitFrontmatter(text);
  if (!data) throw new Error("needs YAML frontmatter");
  const out = keep ? Object.fromEntries(Object.entries(data).filter(([k]) => keep.includes(k))) : { ...data };
  for (const k of omit) delete out[k];
  out.metadata = { ...(data.metadata || {}), version: VERSION };
  return joinFrontmatter(out, binding(provider) + body);
}

// Codex custom agent: TOML with name, description, developer_instructions; the stamp is a comment.
const tomlString = (s) => JSON.stringify(s); // a JSON string is a valid TOML basic string
export function renderToml(text, provider) {
  const { data, body } = splitFrontmatter(text);
  return `# metadata.version = "${VERSION}" (installed by apm-flow)\nname = ${tomlString(data.name)}\ndescription = ${tomlString(data.description)}\ndeveloper_instructions = ${tomlString((binding(provider) + body).trim())}\n`;
}

export function stampOf(text) {
  const toml = /^# metadata\.version = "([^"]+)"/m.exec(text);
  if (toml) return toml[1];
  try {
    return splitFrontmatter(text).data?.metadata?.version ?? null;
  } catch {
    return null;
  }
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
const within = (file, dir) => {
  const rel = path.relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};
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
  if (mine.some((p) => forms(home).some((h) => within(h, p)))) return "the home directory or an ancestor";
  const worktrees = forms(path.join(home, ".paseo", "worktrees"));
  for (const c of CREDENTIAL_HOME_PATHS) {
    for (const cred of forms(path.join(home, c))) {
      if (mine.some((p) => within(cred, p))) return "contains credentials";
      if (mine.some((p) => within(p, cred)) && !(c === ".paseo" && mine.some((p) => worktrees.some((w) => within(p, w))))) return "inside a credential directory";
    }
  }
  return null;
}

// The maintainer's `permissions.readable` entries, each as { entry, dirs: [written, real] }: `~` expanded, symlinks
// resolved (both spellings stay, so either reads). Relative, missing and risky entries are skipped (readableProblem;
// doctor reports each).
export function readableDirs(config, home = process.env.HOME || "") {
  const out = [];
  for (const entry of config?.permissions?.readable || []) {
    const written = entry === "~" ? home : entry.startsWith("~/") ? path.join(home, entry.slice(2)) : entry;
    if (!path.isAbsolute(written) || !fs.existsSync(written) || readableProblem(written, home)) continue;
    out.push({ entry, dirs: forms(written) });
  }
  return out;
}

// Install units: { entry (file carrying the stamp), remove (path to delete on uninstall), files: [{path, text|copyFrom}] }.
export function plan(config, providerName, scope, root) {
  const d = dirs(config, providerName, scope, root);
  const units = sourceSkills().map((name) => {
    const src = path.join(SKILLS_SRC, name);
    const dest = path.join(d.skills, name);
    const files = walk(src).map((rel) =>
      rel === "SKILL.md" ? { path: path.join(dest, rel), text: renderMarkdown(fs.readFileSync(path.join(src, rel), "utf8"), providerName) } : { path: path.join(dest, rel), copyFrom: path.join(src, rel) },
    );
    return { entry: path.join(dest, "SKILL.md"), remove: dest, files };
  });
  for (const file of sourceAgents()) {
    const text = fs.readFileSync(path.join(AGENTS_SRC, file), "utf8");
    const base = file.replace(/\.md$/, "");
    if (d.agentFormat === "md") {
      const to = path.join(d.agents, file);
      // The agent source is written with Claude model aliases (e.g. `model: sonnet`); drop that key for providers
      // whose model namespace differs, so the installed agent does not name a model the CLI does not support.
      units.push({ entry: to, remove: to, files: [{ path: to, text: renderMarkdown(text, providerName, null, providerFor(providerName)?.keepsModelFrontmatter ? [] : ["model"]) }] });
    } else if (d.agentFormat === "toml") {
      const to = path.join(d.agents, `${base}.toml`);
      units.push({ entry: to, remove: to, files: [{ path: to, text: renderToml(text, providerName) }] });
    } else {
      // No agent format: the agent becomes a skill, run by the orchestrator in a separate session.
      const dest = path.join(d.skills, base);
      const to = path.join(dest, "SKILL.md");
      units.push({ entry: to, remove: dest, files: [{ path: to, text: renderMarkdown(text, providerName, ["name", "description", "license", "compatibility", "metadata"]) }] });
    }
  }
  return { ...d, units };
}

const ours = (file) => fs.existsSync(file) && stampOf(fs.readFileSync(file, "utf8")) !== null;

export function install(config, providerName, scope, root, { force = false } = {}) {
  const { units } = plan(config, providerName, scope, root);
  const conflicts = units.filter((u) => fs.existsSync(u.remove) && !ours(u.entry)).map((u) => u.remove);
  if (conflicts.length && !force) throw new Error(`Not installed by apm-flow, left alone (use --force to replace):\n- ${conflicts.join("\n- ")}`);
  for (const u of units) {
    fs.rmSync(u.remove, { recursive: true, force: true }); // drop files that were removed upstream
    for (const f of u.files) {
      fs.mkdirSync(path.dirname(f.path), { recursive: true });
      if (f.copyFrom) fs.copyFileSync(f.copyFrom, f.path);
      else fs.writeFileSync(f.path, f.text);
    }
  }
  return units.map((u) => u.entry);
}

export function uninstall(config, providerName, scope, root) {
  const { units } = plan(config, providerName, scope, root);
  return units.filter((u) => ours(u.entry)).map((u) => (fs.rmSync(u.remove, { recursive: true, force: true }), u.remove));
}

// [{ entry, version }]: version null when the unit is missing.
// An agent sandbox may deny reads of a skills directory (Muse denies its own ~/.config/muse/skills) while the
// install is fine. A denied read is unknown, never absent: callers that only count versions keep working.
const blocked = (e) => e?.code === "EPERM" || e?.code === "EACCES";

export function installed(config, providerName, scope, root) {
  return plan(config, providerName, scope, root).units.map((u) => {
    try {
      return { entry: u.entry, version: stampOf(fs.readFileSync(u.entry, "utf8")) };
    } catch (e) {
      return { entry: u.entry, version: null, unreadable: blocked(e) ? true : undefined };
    }
  });
}
