// Doctor checks of the repository's own commands and review paths: the full test command, the configured `checks` and
// the `review` globs. They run no configured command: they read the config, the workflow files and `git ls-files`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { check } from "./doctor.mjs";
import { ignore } from "../../shared/ignore.mjs";
import { DEFAULT_DOMAINS, assetBranchErrors, checkEntries } from "../../shared/config-schema.mjs";
import { isContractTestFile, isCoreContractFile } from "./core-contracts.mjs";
import { isRepositoryDocument } from "./skill-check.mjs";
import { pathsOverlap } from "./plan.mjs";
import { detectWebUi, uiSample } from "./stack.mjs";

// The workflow files of the repository, [{ file, text }].
function listWorkflows(root, read) {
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

const LEGACY_CONTRACT_TESTS_GLOB = "test/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx}";

// core-contracts: with no coreContracts.paths or coreContracts.tests declared, Autopilot approves PRs without path or
// contract-test protection. A warning, not a failure; nonempty lists for both keys suppress the warning.
export function coreContractsCheck(config) {
  const paths = Array.isArray(config?.coreContracts?.paths)
    ? config.coreContracts.paths.filter((g) => typeof g === "string" && g.trim())
    : [];
  const tests = Array.isArray(config?.coreContracts?.tests)
    ? config.coreContracts.tests.filter((g) => typeof g === "string" && g.trim())
    : [];
  if (paths.length > 0 && tests.length > 0) {
    return check("core-contracts", true, `core-contract gate protects ${paths.length} path glob(s) and ${tests.length} contract-test glob(s)`, "", "warn");
  }
  if (paths.length === 0 && tests.length === 0) {
    return check(
      "core-contracts",
      false,
      "coreContracts.paths and coreContracts.tests are empty: the Autopilot core-contract gate has no protected paths and scans no contract tests",
      `set coreContracts.paths and coreContracts.tests in .github/apm/config.yml (to restore the previous test/ coverage, set coreContracts.tests to ["${LEGACY_CONTRACT_TESTS_GLOB}"])`,
      "warn",
    );
  }
  if (paths.length === 0) {
    return check(
      "core-contracts",
      false,
      "coreContracts.paths is empty: the Autopilot core-contract gate has no protected paths",
      "set coreContracts.paths in .github/apm/config.yml to list repository-relative globs that require maintainer review before Autopilot approves a PR",
      "warn",
    );
  }
  return check(
    "core-contracts",
    false,
    "coreContracts.tests is empty: the Autopilot core-contract gate scans no contract tests",
    `set coreContracts.tests in .github/apm/config.yml (to restore the previous test/ coverage, set ["${LEGACY_CONTRACT_TESTS_GLOB}"])`,
    "warn",
  );
}

// core-contracts.globs: a `coreContracts.paths`, `coreContracts.tests` or `docPaths` glob that matches no tracked file.
// Such a glob has no effect, often because it came from another repository. `docPaths` is checked only when the
// repository sets it (`docPathsSet`: the kit default lists globs for many layouts on purpose). Each glob is matched
// with the matcher that uses it (the core-contract gate, or the document check of `docSkills`), so a match here is a
// match there. A warning; `files` is the `git ls-files` list, or null when it could not be read (no check then). No
// result when no glob is left to check.
export function coreContractGlobsCheck(config, files, { docPathsSet = true } = {}) {
  if (!Array.isArray(files)) return null;
  const list = (v) => (Array.isArray(v) ? v.filter((g) => typeof g === "string" && g.trim()) : []);
  const all = [
    ...list(config?.coreContracts?.paths).map((g) => ({ key: "coreContracts.paths", g, match: (f) => isCoreContractFile(f, [g]) })),
    ...list(config?.coreContracts?.tests).map((g) => ({ key: "coreContracts.tests", g, match: (f) => isContractTestFile(f, [g]) })),
    ...(docPathsSet ? list(config?.docPaths) : []).map((g) => ({ key: "docPaths", g, match: (f) => isRepositoryDocument(f, [g]) })),
  ];
  if (!all.length) return null;
  const dead = all.filter(({ match }) => !files.some(match));
  return check(
    "core-contracts.globs",
    !dead.length,
    dead.length ? `no tracked file matches ${dead.map(({ key, g }) => `${key} \`${g}\``).join(", ")}` : `every coreContracts and docPaths glob matches a tracked file (${all.length})`,
    "fix or remove the glob in .github/apm/config.yml (`apm-flow init --propose` prints globs from the files of this repository)",
    "warn",
  );
}

// verification.captureCommand: a `verification[].capture.command` that names nothing in this checkout: a `./` script or a
// `node <file>` file that is missing, or an `npm run <script>` that package.json does not define. A warning; no result
// when no entry declares a capture command.
export function verificationCaptureCommandCheck(config, root) {
  const entries = (Array.isArray(config?.verification) ? config.verification : []).filter((e) => typeof e?.capture?.command === "string");
  if (!entries.length) return null;
  let scripts = null;
  try {
    scripts = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).scripts ?? {};
  } catch (e) {
    ignore(`no readable package.json in ${root}: npm capture commands cannot resolve`, e);
  }
  const unresolved = (command) => {
    const npm = /^npm run ([^\s]+)/.exec(command.trim());
    if (npm) return !(scripts && typeof scripts[npm[1]] === "string");
    const file = command.trim().replace(/^node\s+/, "").split(/\s+/)[0];
    return file ? !fs.existsSync(path.resolve(root, file)) : false;
  };
  const bad = entries.filter((e) => unresolved(e.capture.command));
  return check(
    "verification.captureCommand",
    !bad.length,
    bad.length ? `verification entry ${bad.map((e) => `${e.name}: capture command \`${e.capture.command}\` does not resolve`).join(", ")}: the implementer has no capture command to run` : `every verification capture command resolves (${entries.map((e) => e.name).join(", ")})`,
    "add the script, or the package.json script, that the capture command names, or fix capture.command in .github/apm/config.yml",
    "warn",
  );
}

// assetBranch: a value that is no valid branch name. The schema refuses it on load, so this names the fix. No result
// when the key is absent.
export function assetBranchCheck(config) {
  if (config?.assetBranch === undefined) return null;
  const errors = assetBranchErrors(config.assetBranch);
  return check("assetBranch", !errors.length, errors.length ? `assetBranch \`${String(config.assetBranch)}\`: ${errors[0]}` : `assetBranch is a valid branch name (${config.assetBranch})`, "set assetBranch in .github/apm/config.yml to a valid branch name (the default is pr-assets)", "warn");
}

// Grouped repository setup/command checks in doctor's fixed order.
export function repoCommandChecks(config, p, { root, read }) {
  return [
    commandsTestCheck(config),
    verificationUiCheck(config, root),
    verificationCaptureCheck(config),
    verificationCaptureCommandCheck(config, root),
    assetBranchCheck(config),
    toolsOxipngCheck(config, root, { which: p.which, platform: process.platform }),
    ...checksCheck(config.checks, { root, which: p.which, exists: p.exists, workflows: (p.listWorkflows || listWorkflows)(root, read) }),
  ];
}

// Grouped repository path-glob checks (review paths and core contracts) in doctor's fixed order.
export function repoPathChecks(config, p, root) {
  const files = (p.trackedFiles || trackedFiles)(root);
  return [
    reviewPathsCheck(config.review, files),
    coreContractsCheck(config),
    coreContractGlobsCheck(config, files, { docPathsSet: !(config.v2?.warnings ?? []).some((w) => /: docPaths is not set;/.test(w)) }),
  ];
}

// The tracked files of the checkout, or null when git cannot list them.
function trackedFiles(root) {
  try {
    return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
  } catch (e) {
    ignore(`git ls-files failed in ${root}: review.paths not checked`, e);
    return null;
  }
}
