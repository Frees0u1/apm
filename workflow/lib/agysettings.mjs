// Permission rules for headless Antigravity CLI (agy) runs.
// `agy -p` cannot prompt, so every tool that needs a permission is denied unless a rule allows it. The rules are the
// kit's, generated from the role policies and the command manifest (policy.mjs agyKitSpec); a repository's
// .github/apm/agy-settings.json only adds to them: its own groups (for example its test commands) and the groups each
// role gets on top of the kit's. It never names an apm-flow command (those come from the manifest) and never
// redefines a kit group. This module renders a role's rules with this machine's absolute paths and writes them where
// `agy --settings <file>` reads them.
// Tested with agy 1.5.24: `--settings` replaces the user's permissions.allow (lists are replaced, other keys merge),
// rule paths must be absolute real paths (no `~`, no variables, no `..`), and a path rule covers everything inside it.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// config.mjs imports review.mjs, which imports this module: take only functions from it, used after loading.
import { primaryRoot } from "./config.mjs";
import { AGY_LOCAL_ROLES, readPermissions } from "./permissions.mjs";
import { atomicWrite } from "./atomic-write.mjs";
import { apmFlowCommand } from "./broker.mjs";
import { allows, lookup } from "./manifest.mjs";
import { agyKitSpec, POLICY_ROLES } from "./policy.mjs";
import { PROVIDERS } from "./providers.mjs";
import agy from "./providers/agy.mjs";
import { stateDir } from "./state.mjs";

export const AGY_SETTINGS_PATH = ".github/apm/agy-settings.json";
const PLACEHOLDERS = ["repo", "worktree", "state", "skills", "gitdir", "gitcommon", "test", "setup", "deploy"];
// Every role an agy run can have: a file without one would stop that run only once it starts.
export const AGY_ROLES = POLICY_ROLES;

// The repository's additions when it has the file, else the kit's rules alone. { file, source: "repository" } or
// { file: null, source: "kit", text } (the kit's rules are generated, not a file).
export function settingsSource(root, config = {}) {
  const own = path.join(root, AGY_SETTINGS_PATH);
  return fs.existsSync(own) ? { file: own, source: "repository" } : { file: null, source: "kit", text: JSON.stringify(agyKitSpec(config), null, 2) };
}

// A rule that names an apm-flow command (also as `node bin/apm-flow.mjs`): the command manifest decides who runs those.
const APM_RULE = /^command\((regex:)?\s*(npx\s+)?(apm-flow|node\s+\S*bin\/apm-flow\.mjs)\b/;

// Problems of a repository's additions (own) to the kit's rules (kit); [] when usable.
export function additionProblems(own, kit) {
  if (!own || typeof own !== "object" || Array.isArray(own)) return ["the file must be a JSON object"];
  const problems = [];
  const groups = own.groups ?? {};
  if (typeof groups !== "object" || Array.isArray(groups)) problems.push("groups must be an object of named rule groups");
  else
    for (const [name, g] of Object.entries(groups)) {
      if (Object.hasOwn(kit.groups, name)) problems.push(`groups.${name} redefines the kit's group of that name: give yours another name`);
      for (const key of ["allow", "deny"]) if (g?.[key] !== undefined && (!Array.isArray(g[key]) || g[key].some((r) => typeof r !== "string"))) problems.push(`groups.${name}.${key} must be a list of rules`);
    }
  const roles = own.roles ?? {};
  if (typeof roles !== "object" || Array.isArray(roles)) problems.push("roles must map a role to the groups it gets on top of the kit's");
  else
    for (const [role, list] of Object.entries(roles)) {
      if (!AGY_ROLES.includes(role)) problems.push(`roles.${role} is not an agy role (${AGY_ROLES.join(", ")})`);
      if (!Array.isArray(list)) problems.push(`roles.${role} must be a list of group names`);
      else for (const g of list) if (!(groups && Object.hasOwn(groups, g)) && !Object.hasOwn(kit.groups, g)) problems.push(`roles.${role} names an unknown group "${g}"`);
    }
  const ownGroups = typeof groups === "object" && !Array.isArray(groups) ? groups : {};
  // An apm-flow command a role gets from this file must be one the command manifest gives that role.
  for (const [role, list] of Object.entries(typeof roles === "object" && !Array.isArray(roles) ? roles : {}))
    for (const g of Array.isArray(list) ? list : [])
      for (const r of Array.isArray(ownGroups[g]?.allow) ? ownGroups[g].allow : []) {
        if (typeof r !== "string" || !APM_RULE.test(r)) continue;
        const c = r.startsWith("command(regex:") ? null : apmFlowCommand(r.slice("command(".length, -1).trim());
        const entry = c && lookup(c[0], c[1]);
        if (!entry || !allows(entry, role)) problems.push(`roles.${role}: "${r}" is an apm-flow command the command manifest does not give the ${role}`);
      }
  problems.push(...ruleProblems(allRules({ groups: ownGroups })));
  return problems;
}

// The kit's rules with a repository's additions: its groups, and each role's extra groups after the kit's.
export function mergeSettings(kit, own) {
  const roles = {};
  for (const [role, list] of Object.entries(kit.roles)) roles[role] = [...new Set([...list, ...(own?.roles?.[role] || [])])];
  return { groups: { ...kit.groups, ...(own?.groups || {}) }, roles };
}

// The effective spec from a source's text: { spec, problems }. A repository file is read as additions to the kit's.
export function effectiveSpec(text, source, config = {}) {
  const parsed = JSON.parse(text);
  if (source === "kit") return { spec: parsed, problems: validateSettings(parsed) };
  const kit = agyKitSpec(config);
  const problems = additionProblems(parsed, kit);
  if (problems.length) return { spec: kit, problems };
  const spec = mergeSettings(kit, parsed);
  return { spec, problems: validateSettings(spec) };
}

// Validates the file's shape; returns the problems ([] when usable).
export function validateSettings(spec) {
  const problems = [];
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return ["the file must be a JSON object"];
  const groups = spec.groups;
  if (!groups || typeof groups !== "object" || Array.isArray(groups)) problems.push("groups must be an object of named rule groups");
  else
    for (const [name, g] of Object.entries(groups))
      for (const key of ["allow", "deny"]) if (g?.[key] !== undefined && (!Array.isArray(g[key]) || g[key].some((r) => typeof r !== "string"))) problems.push(`groups.${name}.${key} must be a list of rules`);
  const roles = spec.roles;
  if (!roles || typeof roles !== "object" || Array.isArray(roles)) problems.push("roles must map each role to a list of group names");
  else {
    const missing = AGY_ROLES.filter((r) => !(r in roles));
    if (missing.length) problems.push(`roles has no entry for ${missing.join(", ")}`);
    for (const [role, list] of Object.entries(roles)) {
      if (!Array.isArray(list)) problems.push(`roles.${role} must be a list of group names`);
      else for (const g of list) if (!groups || !Object.hasOwn(groups, g)) problems.push(`roles.${role} names an unknown group "${g}"`);
    }
  }
  problems.push(...ruleProblems(allRules(spec)));
  return problems;
}

function ruleProblems(rules) {
  const problems = [];
  for (const rule of rules) {
    if (!/^[a-z_]+\(.+\)$/.test(rule)) problems.push(`"${rule}" is not an action(target) rule`);
    for (const [, name] of rule.matchAll(/\{(\w+)\}/g)) if (!PLACEHOLDERS.includes(name)) problems.push(`"${rule}" uses an unknown placeholder {${name}}`);
    const target = /^(read_file|write_file)\((.*)\)$/.exec(rule)?.[2];
    if (target?.split("/").includes("..")) problems.push(`"${rule}" climbs out with ..: name the directory itself`);
  }
  return problems;
}

const allRules = (spec) => Object.values(spec?.groups || {}).flatMap((g) => [...(Array.isArray(g?.allow) ? g.allow : []), ...(Array.isArray(g?.deny) ? g.deny : [])]).filter((r) => typeof r === "string");

// Rules that match everything in their namespace: agy's guidance forbids them, and so does the kit.
// Only allow lists count: a deny rule of command(*) is a safe choice. A target made only of `*` and `/` matches everything.
export const wildcardRules = (spec) => [...new Set(Object.values(spec?.groups || {}).flatMap((g) => (Array.isArray(g?.allow) ? g.allow : [])).filter((r) => typeof r === "string" && /^[a-z_]+\(\s*[*/]+\s*\)$/.test(r)))];

export function loadSettings(root, config = {}) {
  const { file, source, text } = settingsSource(root, config);
  const { spec, problems } = effectiveSpec(text ?? fs.readFileSync(file, "utf8"), source, config);
  if (problems.length) throw new Error(`${source === "kit" ? "the kit's agy rules" : AGY_SETTINGS_PATH}: ${problems.join("; ")}`);
  return { spec, file, source };
}

// A path agy compares against: absolute and with symlinks resolved (/tmp is /private/tmp on macOS).
export function realPath(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

// The role's { allow, deny } with placeholders filled in. A rule whose placeholder has no value is left out.
export function renderRules(spec, role, vars) {
  const groups = spec.roles?.[role];
  if (!Array.isArray(groups)) throw new Error(`${AGY_SETTINGS_PATH}: no rules for role "${role}" (roles.${role})`);
  const fill = (rule) => {
    let empty = false;
    const out = rule.replace(/\{(\w+)\}/g, (_, k) => {
      const v = vars[k] ?? "";
      if (v === "") empty = true;
      return v;
    });
    return empty ? null : out;
  };
  // An allow rule without its value grants nothing and is left out; a deny rule must never vanish, so it is an error.
  const pick = (key) => [...new Set(groups.flatMap((g) => (spec.groups[g]?.[key] || []).map((rule) => {
    const out = fill(rule);
    if (out === null && key === "deny") throw new Error(`${AGY_SETTINGS_PATH}: deny rule "${rule}" has an empty placeholder on this machine`);
    return out;
  })).filter(Boolean))];
  return { allow: pick("allow"), deny: pick("deny") };
}

// Commands filled into command({test}), command({setup}) or command({deploy}) that agy cannot match as one plain
// command: a chain, a pipe, a redirect, a subshell or parentheses. Returns one line per such value.
export function commandValueWarnings(spec, commands = {}) {
  const used = new Set(allRules(spec).flatMap((r) => [...r.matchAll(/\{(test|setup|deploy)\}/g)].map((m) => m[1])));
  return [...used].filter((k) => /&&|\|\||[;|`<>()\n]|\$\(/.test(commands[k] || "")).map((k) => `commands.${k} "${commands[k]}" is not one plain command, so command({${k}}) may never match; list each command in ${AGY_SETTINGS_PATH}`);
}

// The git directories of a run in `cwd`: { gitdir, gitcommon } as real absolute paths. In a linked worktree gitdir is
// <primary>/.git/worktrees/<name> (index, HEAD, per-worktree state) and gitcommon is <primary>/.git (objects, refs).
// Both are "" outside a git checkout, and gitdir is "" in the primary checkout (see below): rules that use an empty value are left out.
export function gitDirs(cwd) {
  const none = { gitdir: "", gitcommon: "" };
  if (!fs.existsSync(cwd)) return none;
  try {
    // One call; relative answers (git before 2.31 has no --path-format) are resolved against cwd.
    const [dir, common] = execFileSync("git", ["rev-parse", "--git-dir", "--git-common-dir"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n");
    const gitdir = realPath(path.resolve(cwd, dir));
    const gitcommon = realPath(path.resolve(cwd, common));
    // In the primary checkout both are <repo>/.git: granting {gitdir} would open config and hooks, so only the
    // {gitcommon} subpaths (objects, refs, logs, packed-refs) apply there, and git's per-checkout files need a local rule.
    return { gitdir: gitdir === gitcommon ? "" : gitdir, gitcommon };
  } catch {
    return none;
  }
}

// Placeholder values on this machine for a run in `cwd`.
export function placeholderValues(config, cwd, env = process.env) {
  const root = primaryRoot(fs.existsSync(cwd) ? cwd : config.root || process.cwd());
  // The user skills directory, where agy's apm-verifier and the other skills are installed (as in skills.mjs).
  const own = config.providers?.[agy.id]?.skillsDir?.user;
  const home = env.HOME || os.homedir();
  const skills = typeof own === "string" && own ? (own === "~" || own.startsWith("~/") ? path.join(home, own.slice(2)) : path.resolve(root, own)) : PROVIDERS[agy.id].skillsDir.user();
  return {
    home,
    repo: realPath(root),
    worktree: realPath(cwd),
    state: realPath(stateDir(root, env)),
    skills: realPath(skills),
    ...gitDirs(cwd),
    test: config.commands?.test || "",
    setup: config.commands?.setup || "",
    deploy: config.commands?.deploy || "",
  };
}

const dirKey = (realDir) => crypto.createHash("sha1").update(realDir).digest("hex").slice(0, 8);

// Renders every role's rules with this machine's values: a file that parses can still fail here (a deny rule whose
// placeholder is empty). Returns the problems, [] when every role renders.
export function renderProblems(config, cwd = process.cwd()) {
  try {
    const root = primaryRoot(cwd);
    const { spec } = loadSettings(root, config);
    const vars = placeholderValues(config, cwd);
    const local = readPermissions(root, "agy");
    for (const role of Object.keys(spec.roles)) renderEffectiveRules(spec, role, vars, local);
    return [];
  } catch (e) {
    return [e.message];
  }
}

function renderEffectiveRules(spec, role, vars, profile) {
  let { allow, deny } = renderRules(spec, role, vars);
  const local = AGY_LOCAL_ROLES.includes(role) ? profile?.settings.roles[role] : null;
  if (local) {
    const problems = ruleProblems([...(local.allow || []), ...(local.deny || [])]);
    if (problems.length) throw new Error(`${profile.file}: ${problems.join("; ")}`);
    const extra = renderRules({ groups: { local }, roles: { [role]: ["local"] } }, role, vars);
    allow = [...new Set([...allow, ...extra.allow])];
    deny = [...new Set([...deny, ...extra.deny])];
  }
  // Refuse broad grants after substituting paths, including in local rules.
  const home = realPath(process.env.HOME || os.homedir());
  const wide = [...wildcardRules({ groups: { r: { allow } } }), ...allow.filter((r) => /^(read_file|write_file)\(/.test(r) && r.slice(r.indexOf("(") + 1, -1) === home)];
  if (wide.length) throw new Error(`${profile?.file || AGY_SETTINGS_PATH}: role "${role}" would allow everything on this machine: ${wide.join(", ")}`);
  return { allow, deny };
}

// Removes the settings files written for runs in `dir` (a worktree about to be removed).
export function removeDirSettings(root, dir) {
  const folder = path.join(stateDir(root), "agy-settings");
  const key = dirKey(realPath(dir));
  if (!fs.existsSync(folder)) return;
  for (const f of fs.readdirSync(folder)) if (f.endsWith(`-${key}.json`)) fs.rmSync(path.join(folder, f), { force: true });
}

// Writes the role's settings for a run in `cwd` into the state directory and returns the file's path.
export function writeRoleSettings(config, role, cwd = process.cwd(), env = process.env) {
  const root = primaryRoot(fs.existsSync(cwd) ? cwd : config.root || process.cwd());
  const { spec } = loadSettings(root, config);
  const vars = placeholderValues(config, cwd, env);
  const profile = AGY_LOCAL_ROLES.includes(role) ? readPermissions(root, "agy") : null;
  const { allow, deny } = renderEffectiveRules(spec, role, vars, profile);
  const dir = path.join(stateDir(root, env), "agy-settings");
  const file = path.join(dir, `${role}-${dirKey(vars.worktree)}.json`);
  atomicWrite(file, `${JSON.stringify({ permissions: { allow, ...(deny.length ? { deny } : {}) } }, null, 2)}\n`);
  return file;
}

// Adds `--settings <file>` to an agy command, unless the command already names its own settings.
export function withSettings(args, file) {
  const end = args.indexOf("--");
  const options = end < 0 ? args : args.slice(0, end);
  if (options.some((a) => a === "--settings" || a.startsWith("--settings="))) return [...args];
  if (typeof file === "function") file = file();
  if (!file) return [...args];
  // Before a `--`, after which agy would read it as part of the prompt.
  return end < 0 ? [...args, "--settings", file] : [...args.slice(0, end), "--settings", file, ...args.slice(end)];
}

// An agy run: the built-in provider, or another name whose command starts agy.
export const isAgy = (provider) => provider?.name === agy.id || (typeof provider?.command?.[0] === "string" && path.basename(provider.command[0]) === agy.settingsBinary);

// The agy settings file for a role's run, or null for another provider.
export const settingsFor = (config, provider, role, cwd) => (isAgy(provider) ? writeRoleSettings(config, role, cwd) : null);
