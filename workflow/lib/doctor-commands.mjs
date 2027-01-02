// Doctor checks of the repository's own commands and review paths: the full test command, the configured `checks` and
// the `review` globs. They run no configured command: they read the config, the workflow files and `git ls-files`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { check } from "./doctor.mjs";
import { ignore } from "../../shared/ignore.mjs";
import { DEFAULT_DOMAINS, checkEntries } from "../../shared/config-schema.mjs";
import { pathsOverlap } from "./plan.mjs";
import { detectWebUi, uiSample } from "./stack.mjs";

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
  return check("commands.test", Boolean(test), test ? `full test command: ${test}` : "commands.test is empty: the implementer skips the full test before each handover", "set commands.test in the repository config (.github/apm/config.yml), for example `npm test` or `go test ./...`", "warn");
}

// verification.ui: the repository has a web UI (files only) and no `verification` entry covers it, so the implementer
// has no allowed capture command for screenshots. A warning that names `apm-flow init --propose`. An entry covers a UI
// glob when one of its paths matches a sample file of the glob or starts inside the same folder (`client/**/*.tsx`
// covers `client/**`). A covering entry whose command is a `./` script that does not exist is a warning too: the
// proposal's placeholder `./scripts/screenshots.sh` is no capture command until the repository adds it.
export function verificationUiCheck(config, root) {
  const ui = detectWebUi(root);
  const entries = Array.isArray(config?.verification) ? config.verification : [];
  const covers = (e, g) => {
    const folder = g.slice(0, g.indexOf("*"));
    return (Array.isArray(e?.paths) ? e.paths : []).some((p) => path.matchesGlob(uiSample(g), p) || (folder && p.startsWith(folder)));
  };
  const uncovered = ui.filter((g) => !entries.some((e) => covers(e, g)));
  const missing = entries.filter((e) => ui.some((g) => covers(e, g)) && /^\.\//.test(checkProgram(String(e.command ?? ""))) && !fs.existsSync(path.resolve(root, checkProgram(e.command))));
  if (!uncovered.length && missing.length) return check("verification.ui", false, `verification entry ${missing.map((e) => `${e.name}: \`${checkProgram(e.command)}\` does not exist`).join(", ")}: the implementer has no capture command to run`, "add the capture script that the verification command names", "warn");
  if (!uncovered.length) return check("verification.ui", true, ui.length ? `a verification entry covers the web UI (${ui.join(", ")})` : "no web UI found", "", "warn");
  return check("verification.ui", false, `web UI at ${uncovered.join(", ")} has no verification entry: a change there has no allowed capture command for screenshots`, "run `apm-flow init --propose` and add the proposed verification entry to .github/apm/config.yml by PR", "warn");
}

// verification.capture: a `browser: true` entry with no `capture` block gets no Autopilot approval for its capture (the
// supervisor gate refuses it). A warning that names the key and the fix; no result when no entry sets `browser: true`.
export function verificationCaptureCheck(config) {
  const entries = Array.isArray(config?.verification) ? config.verification : [];
  const missing = entries.filter((e) => e?.browser === true && !e.capture).map((e) => e.name);
  if (!entries.some((e) => e?.browser === true)) return null;
  if (!missing.length) return check("verification.capture", true, "every browser verification entry declares capture", "", "warn");
  return check("verification.capture", false, `verification entry ${missing.join(", ")} has browser: true and no capture key: the Autopilot capture gate refuses its capture command`, "run `apm-flow init --propose` and add the capture block (command, sources, flags) to the entry in .github/apm/config.yml by PR", "warn");
}

// session-tmp: the temporary folders of ended provider sessions that `cleanup --session-tmp` can remove (session-tmp.mjs).
// A warning only. No result for a probe without `sessionTmp` and for a read that throws.
export function sessionTmpCheck(p) {
  let found;
  try {
    found = p.sessionTmp ? p.sessionTmp() : null;
  } catch {
    return null;
  }
  if (!found) return null;
  const rows = found.folders.filter((r) => r.removable);
  if (!rows.length) return check("session-tmp", true, `no removable provider session folder in ${found.base}${found.probeError ? ` (not checked: ${found.probeError})` : ""}`);
  return check("session-tmp", false, `${rows.length} ended provider session folder(s), ${(found.removableTotal / 1024 / 1024).toFixed(0)} MB, in ${found.base}`, "apm-flow cleanup --session-tmp removes them (--dry-run lists them first)", "warn", "apm-flow cleanup --session-tmp");
}

// tools.oxipng: `pr-assets push` compresses PNG files only when `oxipng` is on PATH, and otherwise pushes the original
// files with one line on stderr. A repository that uses screenshots (a `verification` entry, a primary design skill
// or a web UI) gets a warning with the install command. Any other repository gets no line (null). The tool stays optional.
export function toolsOxipngCheck(config, root, { which, platform = process.platform } = {}) {
  const verification = Array.isArray(config?.verification) && config.verification.length > 0;
  const design = Boolean(config?.designSkills?.primary);
  if (!verification && !design && !detectWebUi(root).length) return null;
  if (which("oxipng")) return check("tools.oxipng", true, "oxipng is on PATH: pr-assets push compresses PNG files", "", "warn");
  const install = platform === "darwin" ? "brew install oxipng" : "cargo install oxipng (or the oxipng package of your package manager)";
  return check("tools.oxipng", false, "oxipng is not on PATH: pr-assets push pushes the original PNG files, with no compression", `install it with \`${install}\`; the tool is optional`, "warn");
}

// checks.resolve and checks.ci: a configured `checks` command whose program does not resolve on this machine, and one
// no workflow `run:` step runs (as the command itself or with more arguments). Warnings: the implementer still runs
// the check and fails visibly. `workflows` is [{ file, text }]; nothing is executed.
export function checksCheck(checks, { root, which, exists, workflows = [] } = {}) {
  const entries = checkEntries(checks).map((c) => [c.name, c.command]);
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
    check("checks.resolve", !unresolved.length, unresolved.length ? `check program not found for ${names(unresolved)}: ${unresolved.map(([, c]) => `\`${checkProgram(c)}\``).join(", ")}` : `every configured check's program resolves (${names(entries)})`, "install the program, or fix the command under checks in .github/apm/config.yml", "warn"),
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
    "fix or remove the glob under review in .github/apm/config.yml",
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
