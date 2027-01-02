// Stack detection for onboarding: from a repository's marker files, propose default `checks`, a CI workflow that
// runs the same commands and recommended lint presets. It only reads files and runs no toolchain; writing a proposal
// is the maintainer's explicit choice (`apm-flow init --checks`, `--ci`), and a preset is only ever printed.
// Marker files count in the root and in folders one or two levels down (`web/`, `demos/web/`). A folder stack that
// the root does not have gets path-scoped checks ({command, paths: ["<dir>/**"]}) that run from the root.
import fs from "node:fs";
import path from "node:path";
import { originHead } from "./default-branch.mjs";
import { pickRepoConfig, REPO_CONFIG_PATH } from "../../shared/repo-config.mjs";

export const CI_PATH = ".github/workflows/apm-checks.yml";

// Marker files in the order they are reported; the first one found names the stack.
const MARKERS = [
  { stack: "go", files: ["go.mod"] },
  { stack: "maven", files: ["pom.xml"] },
  { stack: "gradle", files: ["build.gradle", "build.gradle.kts"] },
  { stack: "npm", files: ["package.json"] },
  { stack: "rust", files: ["Cargo.toml"] },
  { stack: "python", files: ["pyproject.toml"] },
];

// Folders that never hold a project of their own: dependencies, build output and hidden folders.
const SKIP_DIRS = new Set(["node_modules", "vendor", "dist", "build", "target", "out", "coverage", "venv", "__pycache__"]);

function subdirs(root, rel) {
  try {
    return fs.readdirSync(path.join(root, rel), { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name)).map((e) => (rel ? `${rel}/${e.name}` : e.name)).sort();
  } catch {
    return [];
  }
}

const stacksIn = (root, dir) => {
  const found = [];
  for (const { stack, files } of MARKERS) {
    const marker = files.find((f) => fs.existsSync(path.join(root, dir, f)));
    if (marker) found.push({ stack, marker: dir ? `${dir}/${marker}` : marker, dir });
  }
  return found;
};

// The stacks of the root (dir "") and, for a stack the root does not have, of each folder one or two levels down. A
// folder inside a found folder is not searched: the found folder is one project.
export function detectStacks(root) {
  const top = stacksIn(root, "");
  const rootStacks = new Set(top.map((s) => s.stack));
  const sub = [];
  for (const one of subdirs(root, "")) {
    const here = stacksIn(root, one);
    if (here.length) {
      sub.push(...here);
      continue;
    }
    for (const two of subdirs(root, one)) sub.push(...stacksIn(root, two));
  }
  return [...top, ...sub.filter((s) => !rootStacks.has(s.stack))];
}

function npmScripts(root, dir = "") {
  try {
    const scripts = JSON.parse(fs.readFileSync(path.join(root, dir, "package.json"), "utf8")).scripts;
    return scripts && typeof scripts === "object" ? scripts : {};
  } catch {
    return {};
  }
}

function hasUv(root, dir) {
  const folder = path.join(root, dir);
  if (["uv.lock", "uv.toml"].some((file) => fs.existsSync(path.join(folder, file)))) return true;
  try {
    return /^[ \t]*\[tool\.uv(?:\.[^\]\r\n]+)?\][ \t]*(?:#.*)?$/m.test(fs.readFileSync(path.join(folder, "pyproject.toml"), "utf8"));
  } catch {
    return false;
  }
}

// Per stack: the proposed checks (name to one plain command; `dir` is "" for the root or the folder a command must run
// on from the root), the CI setup steps for a folder and the recommended presets.
const at = (dir, file) => (dir ? `${dir}/${file}` : file);
const STACKS = {
  go: {
    permissions: (root, dir) => dir ? [`go -C ${dir} test`, `go -C ${dir} vet`] : ["go test", "go vet", "golangci-lint run"],
    checks: (root, dir) => (dir ? { vet: `go -C ${dir} vet ./...`, test: `go -C ${dir} test ./...` } : { vet: "go vet ./...", lint: "golangci-lint run", test: "go test ./..." }),
    setup: (dir) => [{ uses: "actions/setup-go@v5", with: { "go-version-file": at(dir, "go.mod") } }, ...(dir ? [] : [{ run: "go install github.com/golangci/golangci-lint/cmd/golangci-lint@latest" }])],
    presets: [{ name: "golangci-lint with errcheck", text: "Add .golangci.yml with `linters: { enable: [errcheck] }`, so an ignored error is a failure instead of a silent one." }],
  },
  maven: {
    permissions: (root, dir) => {
      const mvn = dir ? `mvn -B -f ${dir}/pom.xml` : "mvn -B";
      return [`${mvn} test`, `${mvn} verify`];
    },
    checks: (root, dir) => ({ test: dir ? `mvn -B -f ${dir}/pom.xml verify` : "mvn -B verify" }),
    setup: () => [{ uses: "actions/setup-java@v4", with: { distribution: "temurin", "java-version": "21" } }],
    presets: [{ name: "ArchUnit", text: "Add the ArchUnit JUnit dependency and one test that states the module boundaries, so `mvn verify` enforces them." }],
  },
  gradle: {
    permissions: (root, dir) => {
      const gradle = dir ? `./${dir}/gradlew -p ${dir}` : "./gradlew";
      return [`${gradle} test`, `${gradle} check`];
    },
    checks: (root, dir) => ({ test: dir ? `./${dir}/gradlew -p ${dir} check` : "./gradlew check" }),
    setup: () => [{ uses: "actions/setup-java@v4", with: { distribution: "temurin", "java-version": "21" } }],
    presets: [{ name: "ArchUnit", text: "Add the ArchUnit JUnit dependency and one test that states the module boundaries, so `./gradlew check` enforces them." }],
  },
  npm: {
    permissions: (root, dir) => Object.values(STACKS.npm.checks(root, dir)),
    checks: (root, dir) => {
      const scripts = npmScripts(root, dir);
      const out = {};
      for (const name of ["typecheck", "lint", "test"]) if (typeof scripts[name] === "string") out[name] = dir ? `npm --prefix ${dir} run ${name}` : `npm run ${name}`;
      return out;
    },
    setup: (dir) => [{ uses: "actions/setup-node@v4", with: { "node-version": "lts/*" } }, { run: dir ? `npm ci --prefix ${dir}` : "npm ci" }],
    presets: [],
  },
  rust: {
    permissions: (root, dir) => {
      const manifest = dir ? ` --manifest-path ${dir}/Cargo.toml` : "";
      return [`cargo test${manifest}`, `cargo clippy${manifest}`, `cargo fmt${manifest} --check`];
    },
    checks: (root, dir) => {
      const m = dir ? ` --manifest-path ${dir}/Cargo.toml` : "";
      return { fmt: `cargo fmt${m} --check`, lint: `cargo clippy${m} -- -D warnings`, test: `cargo test${m}` };
    },
    setup: () => [{ uses: "dtolnay/rust-toolchain@stable", with: { components: "clippy, rustfmt" } }],
    presets: [{ name: "clippy at -D warnings", text: "Already the proposed `lint` check: every clippy warning fails the build." }],
  },
  python: {
    permissions: (root, dir) => {
      if (hasUv(root, dir)) {
        const uv = dir ? `uv run --directory ${dir}` : "uv run";
        return [`${uv} pytest`, `${uv} ruff check`];
      }
      const folder = dir ? ` ${dir}/` : "";
      return [`pytest${folder}`, `ruff check${folder}`];
    },
    checks: (root, dir) => ({ lint: `ruff check ${dir || "."}`, test: dir ? `pytest ${dir}` : "pytest" }),
    setup: () => [{ uses: "actions/setup-python@v5", with: { "python-version": "3.x" } }, { run: "python -m pip install ruff pytest" }],
    presets: [{ name: "ruff", text: "Add a [tool.ruff] section to pyproject.toml to choose the rule set (for example `select = [\"E\", \"F\", \"B\"]`)." }],
  },
};

// A check name for a folder: its last part, lower case, letters, digits and hyphens (`demos/Web_App` -> `web-app`).
const dirName = (dir) => {
  const n = dir.split("/").at(-1).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return /^[a-z]/.test(n) ? n : `dir-${n || "x"}`;
};

// Same name in two root stacks (Go plus npm both have `test`): every one of them gets its stack as a prefix. A folder
// check is named `<folder>-<name>` and gets {command, paths}; a name used twice gets the stack too, then a number.
function mergeChecks(parts) {
  const count = {};
  for (const { dir, checks } of parts) if (!dir) for (const name of Object.keys(checks)) count[name] = (count[name] ?? 0) + 1;
  const out = {};
  for (const { stack, dir, checks } of parts)
    for (const [name, cmd] of Object.entries(checks)) {
      if (!dir) {
        out[count[name] > 1 ? `${stack}-${name}` : name] = cmd;
        continue;
      }
      let key = `${dirName(dir)}-${name}`;
      if (out[key]) key = `${dirName(dir)}-${stack}-${name}`;
      for (let i = 2; out[key]; i++) key = `${dirName(dir)}-${stack}-${name}-${i}`;
      out[key] = { command: cmd, paths: [`${dir}/**`] };
    }
  return out;
}

export function ciTemplate(stacks, checks, repoConfig = REPO_CONFIG_PATH, branch = null) {
  // An unknown default branch is guessed as main; the comment tells the user to set the real one.
  const branchLines = branch ? [`    branches: [${branch}]`] : ["    # The default branch is unknown here: main is a guess. Set your default branch.", "    branches: [main]"];
  const lines = [`# Runs the same commands as \`checks\` in ${repoConfig}. Proposed by \`apm-flow init --ci\`; edit freely.`, "name: apm-checks", "on:", "  pull_request:", "  push:", ...branchLines, "jobs:", "  checks:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4"];
  const seen = new Set();
  for (const { stack, dir } of stacks)
    for (const step of STACKS[stack].setup(dir)) {
      const key = JSON.stringify(step);
      if (seen.has(key)) continue;
      seen.add(key);
      if (step.uses) {
        lines.push(`      - uses: ${step.uses}`);
        if (step.with) {
          lines.push("        with:");
          for (const [k, v] of Object.entries(step.with)) lines.push(`          ${k}: ${JSON.stringify(v)}`);
        }
      } else lines.push(`      - run: ${step.run}`);
    }
  // CI runs every check, also a path-scoped one: only the implementer's local run is limited to the matched paths.
  for (const [name, c] of Object.entries(checks)) lines.push(`      - name: ${name}`, `        run: ${typeof c === "string" ? c : c.command}`);
  return `${lines.join("\n")}\n`;
}

// Web UI detection: the paths of a repository's user interface, as globs, from files only. A folder named like a
// front end, HTML templates and a package.json with a front-end dependency count. Dependency and build folders are
// skipped and the search stays as deep as `detectStacks` (two folders down).
const UI_DIRS = ["client", "frontend", "web", "ui"];
const UI_DEPS = ["react", "vue", "svelte", "@angular/core", "next", "vite"];

function hasHtml(root, rel, depth = 3) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some((e) => (e.isFile() ? e.name.endsWith(".html") : depth > 1 && e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name) && hasHtml(root, `${rel}/${e.name}`, depth - 1)));
}

function hasUiDependency(root, dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, dir, "package.json"), "utf8"));
    return UI_DEPS.some((d) => pkg?.dependencies?.[d] || pkg?.devDependencies?.[d]);
  } catch {
    return false;
  }
}

export function detectWebUi(root) {
  const paths = [];
  const add = (glob) => paths.includes(glob) || paths.push(glob);
  const top = subdirs(root, "");
  for (const d of UI_DIRS) if (top.includes(d)) add(`${d}/**`);
  if (top.includes("templates") && hasHtml(root, "templates")) add("templates/**/*.html");
  for (const d of ["public", "static"]) if (top.includes(d) && hasHtml(root, d)) add(`${d}/**/*.html`);
  for (const one of top) {
    if (hasUiDependency(root, one)) add(`${one}/**`);
    else for (const two of subdirs(root, one)) if (hasUiDependency(root, two)) add(`${two}/**`);
  }
  // A front-end dependency in the root package.json names no folder: it counts only when nothing else was found.
  if (!paths.length && hasUiDependency(root, "")) add(top.includes("src") ? "src/**" : "**");
  return paths;
}

// A file path that a glob from `detectWebUi` matches, to test it against the `paths` of a verification entry.
export const uiSample = (glob) => glob.replace(/\*\*\//g, "").replace(/\*+/g, "x");

const SCREENSHOT_ARTIFACT = "labeled Before and After screenshots of the views the change affects, from the capture command";

function proposeVerification(root, stacks) {
  const paths = detectWebUi(root);
  if (!paths.length) return [];
  const npm = stacks.some((s) => s.stack === "npm" && !s.dir);
  const command = npm ? "npm run screenshots" : "./scripts/screenshots.sh";
  const sources = npm ? [...paths, "scripts/screenshots/**"] : ["scripts/screenshots.sh", ...paths];
  return [{ name: "screenshots", paths, artifact: SCREENSHOT_ARTIFACT, command, browser: true, capture: { command, sources, flags: [] } }];
}

function proposePermissions(root, stacks) {
  return stacks.flatMap(({ stack, dir }) => {
    // A folder must be a literal argument, never a flag, shell expression or glob.
    if (dir && (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)?$/.test(dir) || dir.includes(".."))) return [];
    return STACKS[stack].permissions(root, dir).map((command) => ({
      stack,
      role: "implementer",
      match: `command ${command}${command.endsWith("/") ? "" : " "}*`,
      decision: "allow",
      reason: `Run ${stack} checks with specific arguments in ${dir || "the repository root"}.`,
    }));
  });
}

export function proposeBaseline(root) {
  const stacks = detectStacks(root);
  const checks = mergeChecks(stacks.map(({ stack, dir }) => ({ stack, dir, checks: STACKS[stack].checks(root, dir) })));
  const seen = new Set();
  const presets = stacks.filter(({ stack }) => !seen.has(stack) && seen.add(stack)).flatMap(({ stack }) => STACKS[stack].presets.map((p) => ({ stack, ...p })));
  // The repository file the checkout has (new path, then old path), or the new path when it has none yet.
  const repoConfig = pickRepoConfig((rel) => fs.existsSync(path.join(root, rel))).path ?? REPO_CONFIG_PATH;
  return { stacks, checks, repoConfig, ci: { path: CI_PATH, text: stacks.length ? ciTemplate(stacks, checks, repoConfig, originHead(root)) : "" }, presets, verification: proposeVerification(root, stacks), permissions: proposePermissions(root, stacks) };
}

export const NO_STACK = "No stack detected (no go.mod, pom.xml, build.gradle, package.json, Cargo.toml or pyproject.toml): nothing to propose.";

function formatVerification(entries, repoConfig = REPO_CONFIG_PATH) {
  const out = [`Proposed verification entry (printed only; add it to ${repoConfig} by PR when you choose it):`];
  for (const v of entries) {
    out.push(`  name: ${v.name}`, `  paths: ${v.paths.join(", ")}`, `  command: ${v.command}`, `  artifact: ${v.artifact}`, `  browser: ${v.browser}`);
    out.push(`  capture:`, `    command: ${v.capture.command}`, `    sources: ${v.capture.sources.join(", ")}`, `    flags: [${v.capture.flags.join(", ")}]`);
    out.push(`  The \`capture\` block tells the Autopilot capture gate which files must equal the default branch. The gate reads it from the default branch only.`);
    out.push(`  The repository must add the capture script or command that \`${v.command}\` names. The command and the artifact text are placeholders.`);
  }
  return out;
}

export function formatProposal(p) {
  const repoConfig = p.repoConfig ?? REPO_CONFIG_PATH;
  if (!p.stacks.length) return p.verification.length ? formatVerification(p.verification, repoConfig).join("\n") : NO_STACK;
  const out = [`Detected: ${p.stacks.map((s) => `${s.stack} (${s.marker})`).join(", ")}`, "", `Proposed checks (apm-flow init --checks writes them to ${repoConfig}):`];
  const names = Object.keys(p.checks);
  if (!names.length) out.push("  none (no package.json defines a typecheck, lint or test script)");
  for (const name of names) {
    const c = p.checks[name];
    out.push(typeof c === "string" ? `  ${name}: ${c}` : `  ${name}: ${c.command} (only for ${c.paths.join(", ")})`);
  }
  out.push("", `Proposed CI workflow (apm-flow init --ci writes ${p.ci.path}):`, ...p.ci.text.trimEnd().split("\n").map((l) => `  ${l}`));
  if (p.presets.length) {
    out.push("", "Recommended lint presets (never written by init; enable them yourself):");
    for (const x of p.presets) out.push(`  ${x.stack}: ${x.name}: ${x.text}`);
  }
  if (p.verification.length) out.push("", ...formatVerification(p.verification, repoConfig));
  if (p.permissions?.length) {
    out.push("", "Proposed permission entries (print only):");
    for (const { stack, role, decision, match, reason } of p.permissions) {
      out.push(`  ${stack} | ${role} | ${decision} | ${match} | ${reason}`);
    }
    if (p.permissions.some(({ match }) => match.startsWith("command uv run "))) {
      out.push("  uv run can sync the environment. To prevent this, add --no-sync after uv run in the rule and the command.");
    }
    out.push('  To add one entry: apm-flow permissions entry add --scope repo --role <role> --match "<match>" --decision <decision>',
      `  Or add the rule to ${repoConfig} by PR.`);
  }
  return out.join("\n");
}
