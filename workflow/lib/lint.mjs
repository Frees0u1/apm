// Skill linter (CI): the Agent Skills format rules (https://agentskills.io/specification) plus this kit's own:
// relative links resolve, and every `apm-flow <command>` a skill mentions exists.
import fs from "node:fs";
import path from "node:path";
import { COMMANDS } from "./manifest.mjs";
import { firstLine } from "../../shared/helpers.mjs";
import { splitFrontmatter } from "./skills.mjs";

// Top-level apm-flow commands; skills may only mention these. The command manifest is their one list.
export const CLI_COMMANDS = COMMANDS;
const PORTABLE_KEYS = ["name", "description", "license", "compatibility", "metadata", "allowed-tools"];
const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_LINES = 500;
// Ratchet: lines of every SKILL.md plus every agent file. A new line needs a reason no check can do its job; lower the pin in the change that shrinks the text, never raise it.
export const TOTAL_LINES_LIMIT = 579;
// Shipped skills and agents run in every repository: they must not name this repository's own paths or commands.
export const REPO_ONLY = [
  { re: /(?<![\w./-])client\/[\w.-]*/g, label: "path" },
  { re: /\bnpm run screenshots\b/g, label: "command" },
];

// A citation of a kit file: the `<kit>/` prefix (group 1) is what makes it readable from any worktree. A `../` or `$VAR/`
// prefix counts as a citation too, and is refused; a path of the repository of the user (`docs/workflow/...`) is no citation.
const KIT_CITE = /(?<![\w.$<>{}/-])((?:\.{1,2}\/)+|\$\{?\w+\}?\/|<kit>\/)?workflow\/(?:spec|lib)\/[\w./-]*[\w-]/g;
// The file says what <kit> is in one sentence that names the command.
const KIT_DEFINITION = /`<kit>`[^.\n]*`apm-flow version --root`/;
const KIT_DEFINITION_HINT = "`<kit>` is the package root of the installed kit: `apm-flow version --root` prints it";

// kind: "skill" (SKILL.md in a folder named like the skill) or "agent" (agents/<name>.md).
// kind "reference" (skills/<name>/references/*.md) has no frontmatter and no line limit: it loads on demand.
// exists(rel) and contains(rel) take a relative link; contains says it stays inside the installed unit (default: yes).
export function lintText(text, { kind, dirName, exists = () => true, contains = () => true, commands = [] }) {
  const problems = [];
  let body = text;
  if (kind !== "reference") {
    if (!/^---\r?\n/.test(text)) return ["frontmatter must start on line 1 with ---"];
    let data;
    try {
      ({ data, body } = splitFrontmatter(text));
    } catch (e) {
      return [`frontmatter is not valid YAML: ${firstLine(e)}`];
    }
    if (!data) return ["frontmatter is not closed with ---"];
    const { name, description, compatibility, metadata } = data;
    if (typeof name !== "string" || !NAME_RE.test(name) || name.length > 64) problems.push("name: 1-64 characters of a-z, 0-9 and single hyphens");
    if (kind === "skill" && name !== dirName) problems.push(`name "${name}" must match the folder name "${dirName}"`);
    if (kind === "agent" && name !== dirName) problems.push(`name "${name}" must match the file name "${dirName}"`);
    if (typeof description !== "string" || !description.trim() || description.length > 1024) problems.push("description: 1-1024 characters saying what it does and when to use it");
    if (compatibility !== undefined && (typeof compatibility !== "string" || compatibility.length > 500)) problems.push("compatibility: a string of at most 500 characters");
    if (metadata !== undefined && (typeof metadata !== "object" || Object.values(metadata).some((v) => typeof v !== "string"))) problems.push("metadata: a map of string values");
    if (metadata?.version) problems.push("metadata.version is stamped at install time; do not set it in the source");
    const allowed = kind === "agent" ? [...PORTABLE_KEYS, "tools", "model"] : PORTABLE_KEYS;
    const extra = Object.keys(data).filter((k) => !allowed.includes(k));
    if (extra.length) problems.push(`keys outside the portable set: ${extra.join(", ")}`);
    const lines = text.split("\n").length;
    if (lines > MAX_LINES) problems.push(`${lines} lines; keep it under ${MAX_LINES} and move detail into references/`);
  }
  // Inline links and reference-style definitions (`[name]: target`).
  for (const [, target] of [...body.matchAll(/\]\(([^)\s]+)\)/g), ...body.matchAll(/^[ \t]*\[[^\]\n]+\]:[ \t]*(\S+)/gm)]) {
    if (/^(https?:|mailto:|#)/.test(target)) continue;
    const file = target.split("#")[0];
    // Containment first: a link that leaves the installed unit can exist in the source tree and break after install.
    if (!contains(file)) problems.push(`link leaves the installed skill folder: ${target}; cite a kit file as <kit>/<path> instead`);
    else if (!exists(file)) problems.push(`broken link: ${target}`);
  }
  // Shipped text runs in a repository with no workflow/ folder: a kit file is cited as <kit>/workflow/..., where <kit> is the package root.
  const kitCites = [...body.matchAll(KIT_CITE)];
  for (const m of kitCites) if (m[1] !== "<kit>/") problems.push(`cites a kit file as a worktree path: ${m[0]}; write <kit>/${m[0].slice((m[1] ?? "").length)}`);
  if (kitCites.some((m) => m[1] === "<kit>/") && !KIT_DEFINITION.test(body)) problems.push(`cites <kit>/ without saying where it is: say in one sentence ${KIT_DEFINITION_HINT}`);
  const used = new Set([...body.matchAll(/\bapm-flow ([a-z][a-z-]*)/g)].map((m) => m[1]));
  for (const c of used) if (commands.length && !commands.includes(c)) problems.push(`mentions unknown command: apm-flow ${c}`);
  for (const { re, label } of REPO_ONLY) for (const m of body.matchAll(re)) problems.push(`names an APM-repository ${label}: ${m[0].trim()}; repository rules belong in the config (checks, verification)`);
  // The engine owns the Blocked label (it sets it from a needs-user report and opens an ask card): the implementer's skill never sets it.
  if ((kind === "skill" || kind === "reference") && dirName === "apm-work-issue" && /issue-state\s+\S+\s+Blocked/.test(body)) problems.push("sets Blocked itself (apm-flow issue-state <n> Blocked): the engine owns the label; hand back needs-user");
  // Double-quoted supervisor say values expand $(...) and backticks in the shell and hold on the broker: keep examples single-quoted.
  if ((kind === "skill" || kind === "reference") && dirName === "apm-supervisor" && /\bapm-flow\s+supervisor\s+say\b[^\n]*--(?:now|stuck|needs)(?:=|\s+)"/.test(body)) {
    problems.push("shows apm-flow supervisor say with a double-quoted --now, --stuck or --needs value: use single quotes so the shell runs no substitution");
  }
  return problems;
}

// Lints every skill folder and agent file; returns ["path: problem"].
export function lintAll(skillsDir, agentsDir, commands, limit = TOTAL_LINES_LIMIT) {
  const out = [];
  let total = 0;
  // The installed unit of a skill is its folder; an agent installs as one file (or as a skill of its own), so it owns no sibling path.
  const inside = (root, base, rel) => {
    if (root === null) return false;
    const r = path.relative(root, path.resolve(base, rel));
    return !r.split(path.sep).includes("..") && !path.isAbsolute(r);
  };
  const lintFile = (file, kind, dirName) => {
    const base = path.dirname(file);
    const exists = (rel) => fs.existsSync(path.resolve(base, rel));
    const contains = (rel) => inside(kind === "skill" ? base : null, base, rel);
    const text = fs.readFileSync(file, "utf8");
    total += text.split("\n").length;
    for (const p of lintText(text, { kind, dirName, exists, contains, commands })) out.push(`${path.relative(path.dirname(skillsDir), file)}: ${p}`);
  };
  for (const d of fs.readdirSync(skillsDir)) {
    const file = path.join(skillsDir, d, "SKILL.md");
    if (!fs.existsSync(file)) {
      out.push(`skills/${d}: missing SKILL.md`);
      continue;
    }
    lintFile(file, "skill", d);
    // References are not counted in the line pin: they load only when their case occurs.
    const refs = path.join(skillsDir, d, "references");
    if (fs.existsSync(refs)) {
      for (const r of fs.readdirSync(refs).filter((f) => f.endsWith(".md"))) {
        const refFile = path.join(refs, r);
        const text = fs.readFileSync(refFile, "utf8");
        const exists = (rel) => fs.existsSync(path.resolve(refs, rel));
        const contains = (rel) => inside(path.join(skillsDir, d), refs, rel);
        for (const p of lintText(text, { kind: "reference", dirName: d, exists, contains, commands })) out.push(`${path.relative(path.dirname(skillsDir), refFile)}: ${p}`);
      }
    }
    const scripts = path.join(skillsDir, d, "scripts");
    if (fs.existsSync(scripts)) for (const s of fs.readdirSync(scripts)) if (!(fs.statSync(path.join(scripts, s)).mode & 0o111)) out.push(`skills/${d}/scripts/${s}: not executable`);
  }
  if (fs.existsSync(agentsDir)) for (const f of fs.readdirSync(agentsDir).filter((f) => f.endsWith(".md"))) lintFile(path.join(agentsDir, f), "agent", f.replace(/\.md$/, ""));
  if (total > limit) out.push(`skills and agents total ${total} lines; the pinned limit is ${limit} (TOTAL_LINES_LIMIT in workflow/lib/lint.mjs). Cut lines instead of raising it: a rule a check enforces, or one already said elsewhere, does not belong in a skill`);
  return out;
}
