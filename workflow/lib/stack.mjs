// Stack detection for onboarding: from a repository's marker files, propose default `checks`, a CI workflow that
// runs the same commands and recommended lint presets. It only reads files and runs no toolchain; writing a proposal
// is the maintainer's explicit choice (`apm-flow init --checks`, `--ci`), and a preset is only ever printed.
import fs from "node:fs";
import path from "node:path";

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

export function detectStacks(root) {
  const found = [];
  for (const { stack, files } of MARKERS) {
    const marker = files.find((f) => fs.existsSync(path.join(root, f)));
    if (marker) found.push({ stack, marker });
  }
  return found;
}

function npmScripts(root) {
  try {
    const scripts = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).scripts;
    return scripts && typeof scripts === "object" ? scripts : {};
  } catch {
    return {};
  }
}

// Per stack: the proposed checks (name to one plain command), the CI setup steps and the recommended presets.
const STACKS = {
  go: {
    checks: () => ({ vet: "go vet ./...", lint: "golangci-lint run", test: "go test ./..." }),
    setup: [{ uses: "actions/setup-go@v5", with: { "go-version-file": "go.mod" } }, { run: "go install github.com/golangci/golangci-lint/cmd/golangci-lint@latest" }],
    presets: [{ name: "golangci-lint with errcheck", text: "Add .golangci.yml with `linters: { enable: [errcheck] }`, so an ignored error is a failure instead of a silent one." }],
  },
  maven: {
    checks: () => ({ test: "mvn -B verify" }),
    setup: [{ uses: "actions/setup-java@v4", with: { distribution: "temurin", "java-version": "21" } }],
    presets: [{ name: "ArchUnit", text: "Add the ArchUnit JUnit dependency and one test that states the module boundaries, so `mvn verify` enforces them." }],
  },
  gradle: {
    checks: () => ({ test: "./gradlew check" }),
    setup: [{ uses: "actions/setup-java@v4", with: { distribution: "temurin", "java-version": "21" } }],
    presets: [{ name: "ArchUnit", text: "Add the ArchUnit JUnit dependency and one test that states the module boundaries, so `./gradlew check` enforces them." }],
  },
  npm: {
    checks: (root) => {
      const scripts = npmScripts(root);
      const out = {};
      for (const name of ["typecheck", "lint", "test"]) if (typeof scripts[name] === "string") out[name] = `npm run ${name}`;
      return out;
    },
    setup: [{ uses: "actions/setup-node@v4", with: { "node-version": "lts/*" } }, { run: "npm ci" }],
    presets: [],
  },
  rust: {
    checks: () => ({ fmt: "cargo fmt --check", lint: "cargo clippy -- -D warnings", test: "cargo test" }),
    setup: [{ uses: "dtolnay/rust-toolchain@stable", with: { components: "clippy, rustfmt" } }],
    presets: [{ name: "clippy at -D warnings", text: "Already the proposed `lint` check: every clippy warning fails the build." }],
  },
  python: {
    checks: () => ({ lint: "ruff check .", test: "pytest" }),
    setup: [{ uses: "actions/setup-python@v5", with: { "python-version": "3.x" } }, { run: "python -m pip install ruff pytest" }],
    presets: [{ name: "ruff", text: "Add a [tool.ruff] section to pyproject.toml to choose the rule set (for example `select = [\"E\", \"F\", \"B\"]`)." }],
  },
};

// Same name in two stacks (Go plus npm both have `test`): every one of them gets its stack as a prefix.
function mergeChecks(parts) {
  const count = {};
  for (const { checks } of parts) for (const name of Object.keys(checks)) count[name] = (count[name] ?? 0) + 1;
  const out = {};
  for (const { stack, checks } of parts) for (const [name, cmd] of Object.entries(checks)) out[count[name] > 1 ? `${stack}-${name}` : name] = cmd;
  return out;
}

export function ciTemplate(stacks, checks) {
  const lines = ["# Runs the same commands as `checks` in .github/apm.example.yml. Proposed by `apm-flow init --ci`; edit freely.", "name: apm-checks", "on:", "  pull_request:", "  push:", "    branches: [main]", "jobs:", "  checks:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4"];
  const seen = new Set();
  for (const { stack } of stacks)
    for (const step of STACKS[stack].setup) {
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
  for (const [name, cmd] of Object.entries(checks)) lines.push(`      - name: ${name}`, `        run: ${cmd}`);
  return `${lines.join("\n")}\n`;
}

export function proposeBaseline(root) {
  const stacks = detectStacks(root);
  const checks = mergeChecks(stacks.map(({ stack }) => ({ stack, checks: STACKS[stack].checks(root) })));
  const presets = stacks.flatMap(({ stack }) => STACKS[stack].presets.map((p) => ({ stack, ...p })));
  return { stacks, checks, ci: { path: CI_PATH, text: stacks.length ? ciTemplate(stacks, checks) : "" }, presets };
}

export function formatProposal(p) {
  if (!p.stacks.length) return "No stack detected (no go.mod, pom.xml, build.gradle, package.json, Cargo.toml or pyproject.toml): nothing to propose.";
  const out = [`Detected: ${p.stacks.map((s) => `${s.stack} (${s.marker})`).join(", ")}`, "", "Proposed checks (apm-flow init --checks writes them to .github/apm.example.yml):"];
  const names = Object.keys(p.checks);
  if (!names.length) out.push("  none (package.json defines no typecheck, lint or test script)");
  for (const name of names) out.push(`  ${name}: ${p.checks[name]}`);
  out.push("", `Proposed CI workflow (apm-flow init --ci writes ${p.ci.path}):`, ...p.ci.text.trimEnd().split("\n").map((l) => `  ${l}`));
  if (p.presets.length) {
    out.push("", "Recommended lint presets (never written by init; enable them yourself):");
    for (const x of p.presets) out.push(`  ${x.stack}: ${x.name}: ${x.text}`);
  }
  return out.join("\n");
}
