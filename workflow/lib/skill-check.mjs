// Skills evidence: which writing and design skills a change requires, and which of them a run loaded.
// skillCheck is pure; skillDirs and installedIn read the provider's skill folders for the callers that have a root.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_DOC_PATHS } from "../../shared/config-schema.mjs";
import { labelNames } from "../../shared/queue-order.mjs";
import { docSkillFor } from "./config.mjs";
import { selfReviewSkill } from "./skill-names.mjs";
import { issueFromBranch } from "./protocol.mjs";
import { resolveProvider } from "./providers.mjs";

export { DEFAULT_DOC_PATHS };

export function docPathsOf(config) {
  return Array.isArray(config?.docPaths) ? config.docPaths : DEFAULT_DOC_PATHS;
}

const REGEXP_SPECIAL = /[.+^$()|\\\]}]/;

// Host-independent, case-sensitive, dot-aware POSIX glob matcher: avoids Node's matchesGlob macOS nocase quirk on
// wildcard segments and matches hidden entries (such as docs/.vitepress/config.md) under `**` and `*`.
function matchDocGlob(rel, glob) {
  let out = "^";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:.+/)?";
          i += 2;
        } else if (i > 0 && glob[i - 1] === "/" && i + 2 === glob.length) {
          out += ".+";
          i += 1;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end > i + 1) {
        let body = glob.slice(i + 1, end);
        if (body.startsWith("!")) body = "^" + body.slice(1);
        out += `[${body.replace(/\\/g, "\\\\")}]`;
        i = end;
      } else {
        out += "\\[";
      }
    } else if (ch === "{") {
      const end = glob.indexOf("}", i + 1);
      if (end > i + 1) {
        const alts = glob.slice(i + 1, end).split(",").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        out += `(?:${alts.join("|")})`;
        i = end;
      } else {
        out += "\\{";
      }
    } else if (REGEXP_SPECIAL.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  try {
    return new RegExp(`${out}$`).test(rel);
  } catch {
    return false;
  }
}

// A repository document (the files matched by docPaths) and its language tag: README.zh-CN.md -> zh-CN.
export function isRepositoryDocument(file, docPaths = DEFAULT_DOC_PATHS) {
  if (typeof file !== "string" || !file) return false;
  const rel = file.replaceAll("\\", "/").replace(/^\.\//, "");
  return docPaths.some((glob) => typeof glob === "string" && glob && matchDocGlob(rel, glob));
}
export function languageOf(file, fallback) {
  const m = /\.([a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)\.(?:md|mdx|txt)$/.exec(path.posix.basename(file));
  return m ? m[1] : fallback;
}

// skillCheck({ config, files, skills, installed, design }) -> { required, loaded, missing, reasons }.
// files: changed file paths. skills: the names the runs loaded (strings or { name }); null when unknown.
// installed(name): true, false or null (unknown). A skill that is not installed (false) never counts as missing.
export function skillCheck({ config = {}, files = [], skills = [], installed = () => null, design = false } = {}) {
  const need = new Map(); // skill -> reason
  const add = (skill, reason) => {
    if (skill && !need.has(skill)) need.set(skill, reason);
  };
  if (design) add(config.designSkills?.primary, "Design work requires the design primary skill");
  const fallback = config.submit?.language || "en";
  const docPaths = docPathsOf(config);
  for (const file of files.filter((f) => isRepositoryDocument(f, docPaths))) {
    const language = languageOf(file, fallback);
    add(docSkillFor(config.docSkills, language), `${file} is a repository document (${language || "no language"})`);
  }
  if (config.selfReview?.enabled === true) {
    const skill = selfReviewSkill(config);
    add(skill, `selfReview.enabled requires ${skill} before handover`);
  }
  const have = new Set((skills ?? []).map((s) => (typeof s === "string" ? s : s?.name)).filter(Boolean));
  const required = [...need.keys()];
  const loaded = required.filter((s) => have.has(s));
  const reasons = {};
  const missing = [];
  for (const s of required) {
    if (have.has(s)) reasons[s] = `${need.get(s)}; loaded`;
    else if (installed(s) === false) reasons[s] = `${need.get(s)}; not installed, so not missing`;
    else if (skills === null) reasons[s] = `${need.get(s)}; no record of the loaded skills`;
    else {
      reasons[s] = need.get(s);
      missing.push(s);
    }
  }
  return { required, loaded, missing, reasons };
}

// skillsOf({ config, files, labels, runs }): the check for one issue, shared by the CLI and the engine's verifier prompt.
// runs: the issue's implementer runs (the caller filters them).
export function skillsOf({ config, files, labels = [], runs = [] }) {
  const known = runs.filter((r) => Array.isArray(r.skills?.skills));
  // No run, or no run with a record, is no evidence (null). A truncated record lost its oldest entries, where an early
  // load sits, so a required skill it does not list is not missing either.
  const skills = known.length ? known.flatMap((r) => r.skills.skills) : null;
  const dirs = [...new Set(runs.flatMap((r) => skillDirs(config, r.provider, config.root)))];
  const result = skillCheck({ config, files, skills, installed: installedIn(dirs), design: labels.includes("Design") });
  if (known.some((r) => r.skills.truncated)) {
    for (const s of result.missing) result.reasons[s] += "; the record of loaded skills is truncated, so not missing";
    result.missing = [];
  }
  return { ...result, runs: runs.map((r) => r.run) };
}

// `apm-flow skills check <pr>`: the text (or JSON) report. gh: the repository's gh adapter; runsOf(config): the engine's run
// records. Every implementer run of the issue counts, so a skill loaded in an earlier turn is still loaded; a run with no
// record adds nothing, and when no run has one the record is unknown (null).
export function skillsReport({ config, gh, pr, json = false, runsOf }) {
  if (!/^\d+$/.test(pr || "")) throw new Error("skills check <pr> [--json]");
  const head = gh.json("pr", "view", pr, "--json", "headRefName");
  const files = gh.list(`repos/{owner}/{repo}/pulls/${pr}/files?per_page=100`).map((f) => f.filename);
  const issue = issueFromBranch(config.branchPrefix, head.headRefName);
  const labels = issue ? labelNames(gh.json("issue", "view", String(issue), "--json", "labels")) : [];
  const runs = issue ? runsOf(config).filter((r) => r.role === "implementer" && r.ref?.issue === issue) : [];
  const result = skillsOf({ config, files, labels, runs });
  if (json) return JSON.stringify(result, null, 2);
  const list = (name, v) => `${name}: ${v.length ? v.join(", ") : "none"}`;
  return [list("required", result.required), list("loaded", result.loaded), list("missing", result.missing), ...Object.entries(result.reasons).map(([s, why]) => `  ${s}: ${why}`)].join("\n");
}

// The skills an implementer is told to load: the design primary skill (Design issues) and each configured doc skill,
// each only when it is configured and not known to be missing from the provider (installed true, or unknown for a plugin
// skill: skillCheck counts those as missing when not loaded, so the prompt must name them). { design, docs: { language: skill }, docPaths }.
export function skillHints({ config, provider, design = false, root = config.root }) {
  const installed = installedIn(skillDirs(config, provider, root));
  const keep = (name) => (name && installed(name) !== false ? name : null);
  const docPaths = docPathsOf(config);
  const docs = {};
  if (docPaths.length) {
    for (const [language, name] of Object.entries(config.docSkills ?? {})) if (keep(name)) docs[language] = name;
  }
  return { design: design ? keep(config.designSkills?.primary) : null, docs, docPaths };
}

const expandHome = (p) => {
  if (typeof p !== "string") return p;
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
    const home = process.env.HOME || os.homedir();
    return home ? path.join(home, p.slice(2)) : p;
  }
  return p;
};

// The skill folders of one dispatch target (`agy:gemini`, `claude`): user, project and extra, as doctor reads them.
export function skillDirs(config, target, root) {
  try {
    const prov = resolveProvider(config, target);
    const sd = prov.skillsDir;
    const extra = typeof prov.extraSkillsDirs === "function" ? prov.extraSkillsDirs() : Array.isArray(prov.extraSkillsDirs) ? prov.extraSkillsDirs : [];
    return [...(sd ? [typeof sd.user === "function" ? sd.user() : sd.user, sd.project && path.join(root, sd.project)] : []), ...extra]
      .filter(Boolean)
      .map(expandHome);
  } catch {
    return [];
  }
}

// installed(name) for skillCheck: null for a plugin skill (`a:b`) or when no folder is known, else whether a SKILL.md exists.
export const installedIn = (dirs) => (name) => (String(name).includes(":") || !dirs.length ? null : dirs.some((d) => fs.existsSync(path.join(d, name, "SKILL.md"))));
