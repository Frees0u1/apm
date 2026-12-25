// Doctor checks of the repository's own commands and review paths: the full test command, the configured `checks` and
// the `review` globs. They run no configured command: they read the config, the workflow files and `git ls-files`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { check } from "./doctor.mjs";
import { ignore } from "../../shared/ignore.mjs";
import { DEFAULT_DOMAINS } from "../../shared/config-schema.mjs";
import { pathsOverlap } from "./plan.mjs";

// The workflow files of the repository, [{ file, text }].
export function listWorkflows(root, read) {
  const dir = path.join(root, ".github", "workflows");
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();
  } catch (e) {
    ignore(`no workflow directory ${dir}: no workflow files`, e);
    return [];
  }
  return names.map((f) => ({ file: `.github/workflows/${f}`, text: read(path.join(dir, f)) || "" }));
}

// The program of a check command: its first word, after any leading NAME=value words.
const checkProgram = (command) => command.trim().split(/\s+/).find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) || "";

// The `run:` scripts of one parsed workflow.
const runScripts = (doc) =>
  Object.values(doc?.jobs && typeof doc.jobs === "object" ? doc.jobs : {})
    .flatMap((job) => (Array.isArray(job?.steps) ? job.steps : []))
    .map((step) => step?.run)
    .filter((run) => typeof run === "string");

// The commands of every `run:` step of the workflows, split on newlines, `&&`, `||` and `;`, whitespace normalised.
function workflowCommands(workflows) {
  const commands = [];
  const bad = [];
  for (const { file, text } of workflows) {
    let doc;
    try {
      doc = YAML.parse(text);
    } catch (e) {
      ignore(`workflow ${file} is not YAML: reported as unparseable`, e);
      bad.push(file);
      continue;
    }
    for (const run of runScripts(doc)) for (const c of run.split(/\n|&&|\|\||;/)) if (c.trim()) commands.push(c.trim().replace(/\s+/g, " "));
  }
  return { commands, bad };
}

// commands.test: the kit has no default test command, so a stack guess never runs in a repository of another stack.
// An empty one is a warning, not a failure: the implementer then skips the full-test step before a handover and
// records that in the PR body.
export function commandsTestCheck(config) {
  const test = typeof config?.commands?.test === "string" ? config.commands.test.trim() : "";
  return check("commands.test", Boolean(test), test ? `full test command: ${test}` : "commands.test is empty: the implementer skips the full test before each handover", "set commands.test in the repository config (.github/apm.example.yml), for example `npm test` or `go test ./...`", "warn");
}

// checks.resolve and checks.ci: a configured `checks` command whose program does not resolve on this machine, and one
// no workflow `run:` step runs (as the command itself or with more arguments). Warnings: the implementer still runs
// the check and fails visibly. `workflows` is [{ file, text }]; nothing is executed.
export function checksCheck(checks, { root, which, exists, workflows = [] } = {}) {
  const entries = Object.entries(checks && typeof checks === "object" && !Array.isArray(checks) ? checks : {}).filter(([, c]) => typeof c === "string" && c.trim());
  if (!entries.length) return [];
  const unresolved = entries.filter(([, c]) => {
    const program = checkProgram(c);
    return program.includes("/") ? !exists(path.resolve(root, program)) : !which(program);
  });
  const { commands, bad } = workflowCommands(workflows);
  const notRun = entries.filter(([, c]) => {
    const n = c.trim().replace(/\s+/g, " ");
    return !commands.some((x) => x === n || x.startsWith(`${n} `));
  });
  const names = (list) => list.map(([k]) => k).join(", ");
  const read = workflows.length ? `read ${workflows.map((w) => w.file).join(", ")}` : "no workflow file found in .github/workflows";
  return [
    check("checks.resolve", !unresolved.length, unresolved.length ? `check program not found for ${names(unresolved)}: ${unresolved.map(([, c]) => `\`${checkProgram(c)}\``).join(", ")}` : `every configured check's program resolves (${names(entries)})`, "install the program, or fix the command under checks in .github/apm.example.yml", "warn"),
    check("checks.ci", !notRun.length, notRun.length ? `no CI step runs ${names(notRun)} (${read}${bad.length ? `; could not parse ${bad.join(", ")}` : ""})` : `CI runs every configured check (${names(entries)})`, "run the same command in a `run:` step of a workflow under .github/workflows, or rename the check to the command CI runs", "warn"),
  ];
}

// review.paths: a `review.criticalPaths` glob, or a path glob of a repository's own `review.domains`, that matches no
// tracked file. Such a glob has no effect, often because it came from another repository. The built-in domains are
// not checked: they list globs for many layouts on purpose. A warning; `files` is the `git ls-files` list, or null
// when it could not be read (no check then).
export function reviewPathsCheck(review, files) {
  if (!Array.isArray(files)) return null;
  const critical = (Array.isArray(review?.criticalPaths) ? review.criticalPaths : []).map((g) => ({ where: "criticalPaths", g }));
  const domains = Array.isArray(review?.domains) && JSON.stringify(review.domains) !== JSON.stringify(DEFAULT_DOMAINS) ? review.domains : [];
  const domainGlobs = domains.flatMap((d) => (Array.isArray(d?.paths) ? d.paths : []).map((g) => ({ where: `domains.${d?.name}`, g })));
  const all = [...critical, ...domainGlobs].filter(({ g }) => typeof g === "string" && g.trim());
  if (!all.length) return null;
  const dead = all.filter(({ g }) => !files.some((f) => pathsOverlap(f, g)));
  return check(
    "review.paths",
    !dead.length,
    dead.length ? `no tracked file matches ${dead.map(({ where, g }) => `review.${where} \`${g}\``).join(", ")}` : `every review path glob matches a tracked file (${all.length})`,
    "fix or remove the glob under review in .github/apm.example.yml",
    "warn",
  );
}

// The tracked files of the checkout, or null when git cannot list them.
export function trackedFiles(root) {
  try {
    return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
  } catch (e) {
    ignore(`git ls-files failed in ${root}: review.paths not checked`, e);
    return null;
  }
}
