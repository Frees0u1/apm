import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { coherence, validateValue } from "../shared/config-schema.mjs";
import { detectStacks, detectWebUi, formatProposal, NO_STACK, proposeBaseline } from "../workflow/lib/stack.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { useLocalProfile } from "./profile-helper.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { repoSlug } from "../workflow/lib/state.mjs";
import { validateEntry } from "../workflow/lib/config/permission-entries.mjs";
import { matches } from "../workflow/lib/rules.mjs";

// Fixture repositories are files only: no toolchain ever runs.
const fixture = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-stack-"));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
};
const NPM = JSON.stringify({ scripts: { lint: "eslint .", test: "node --test", build: "tsc" } });

test("stack: each stack gets the expected checks, CI workflow and presets", () => {
  const cases = [
    ["go", { "go.mod": "module x\n" }, { vet: "go vet ./...", lint: "golangci-lint run", test: "go test ./..." }, /actions\/setup-go@v5/, "golangci-lint with errcheck"],
    ["maven", { "pom.xml": "<project/>" }, { test: "mvn -B verify" }, /actions\/setup-java@v4/, "ArchUnit"],
    ["gradle", { "build.gradle.kts": "" }, { test: "./gradlew check" }, /actions\/setup-java@v4/, "ArchUnit"],
    ["npm", { "package.json": NPM }, { lint: "npm run lint", test: "npm run test" }, /actions\/setup-node@v4/, undefined],
    ["rust", { "Cargo.toml": "" }, { fmt: "cargo fmt --check", lint: "cargo clippy -- -D warnings", test: "cargo test" }, /dtolnay\/rust-toolchain@stable/, "clippy at -D warnings"],
    ["python", { "pyproject.toml": "" }, { lint: "ruff check .", test: "pytest" }, /actions\/setup-python@v5/, "ruff"],
  ];
  for (const [stack, files, checks, setup, preset] of cases) {
    const dir = fixture(files);
    try {
      const p = proposeBaseline(dir);
      assert.deepEqual(p.stacks.map((s) => s.stack), [stack]);
      assert.deepEqual(p.checks, checks, stack);
      const expected = {
        go: ["go test", "go vet", "golangci-lint run"],
        maven: ["mvn -B test", "mvn -B verify"],
        gradle: ["./gradlew test", "./gradlew check"],
        npm: ["npm run lint", "npm run test"],
        rust: ["cargo test", "cargo clippy", "cargo fmt --check"],
        python: ["pytest", "ruff check"],
      };
      assert.deepEqual(p.permissions.map(e => e.match), expected[stack].map(cmd => `command ${cmd} *`));
      for (const entry of p.permissions) {
        assert.equal(entry.stack, stack);
        assert.equal(entry.role, "implementer");
        assert.equal(entry.decision, "allow");
        assert.ok(entry.reason);
        assert.deepEqual(validateEntry(entry), []);
        const { match, decision, reason } = entry;
        assert.deepEqual(validateValue({ permissions: { rules: { implementer: [{ match, decision, reason }] } } }).errors, []);
        assert.ok(matches(match, { kind: "command", words: match.slice(8, -1).concat("src").split(" ") }));
      }
      assert.match(p.ci.text, setup, stack);
      assert.equal(p.ci.path, ".github/workflows/apm-checks.yml");
      assert.deepEqual(p.presets.map((x) => x.name), preset ? [preset] : [], stack);
      // AC-2: every check passes the schema and appears verbatim in the workflow.
      assert.deepEqual(coherence({ checks: p.checks }), [], stack);
      assert.deepEqual(validateValue({ checks: p.checks }).errors, [], stack);
      for (const cmd of Object.values(p.checks)) assert.ok(p.ci.text.includes(`run: ${cmd}\n`), `${stack}: ${cmd}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("stack: npm proposes only the scripts package.json defines", () => {
  const dir = fixture({ "package.json": JSON.stringify({ scripts: { build: "x" } }) });
  try {
    assert.deepEqual(proposeBaseline(dir).checks, {});
    assert.deepEqual(proposeBaseline(dir).permissions, []);
    fs.writeFileSync(path.join(dir, "package.json"), "not json");
    assert.deepEqual(proposeBaseline(dir).checks, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stack: several stacks merge and a shared name gets its stack as prefix", () => {
  const dir = fixture({ "go.mod": "module x\n", "package.json": NPM });
  try {
    const p = proposeBaseline(dir);
    assert.deepEqual(detectStacks(dir).map((s) => s.stack), ["go", "npm"]);
    assert.deepEqual(Object.keys(p.checks).sort(), ["go-lint", "go-test", "npm-lint", "npm-test", "vet"]);
    assert.deepEqual(coherence({ checks: p.checks }), []);
    for (const cmd of Object.values(p.checks)) assert.ok(p.ci.text.includes(`run: ${cmd}\n`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stack: no marker file is an empty proposal, not an error", () => {
  const dir = fixture({ "README.md": "x" });
  try {
    const p = proposeBaseline(dir);
    const { repoKeys, ...rest } = p;
    assert.deepEqual(rest, { stacks: [], checks: {}, repoConfig: ".github/apm/config.yml", ci: { path: ".github/workflows/apm-checks.yml", text: "" }, presets: [], verification: [], permissions: [] });
    assert.equal(repoKeys.length, 5, "the repository keys are proposed with no stack too");
    assert.match(formatProposal(p), /docPaths: README\*/, "a file-derived key is printed with no stack");
    assert.equal(formatProposal({ ...p, repoKeys: p.repoKeys.map((k) => ({ ...k, value: [] })) }), NO_STACK, "no stack, no UI and nothing from files: the plain message");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const tree = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-ui-"));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
};

test("detectWebUi: UI folders, HTML templates and a front-end dependency count; dependency folders and plain repositories do not (#2070 AC-1)", () => {
  const cases = [
    [{ "client/app.js": "" }, ["client/**"]],
    [{ "templates/a/index.html": "" }, ["templates/**/*.html"]],
    [{ "public/index.html": "" }, ["public/**/*.html"]],
    [{ "package.json": JSON.stringify({ dependencies: { react: "1" } }), "src/a.js": "" }, ["src/**"]],
    [{ "package.json": JSON.stringify({ dependencies: { react: "1" } }), "client/a.js": "" }, ["client/**"]],
    [{ "demos/app/package.json": JSON.stringify({ devDependencies: { vite: "1" } }) }, ["demos/app/**"]],
    [{ "node_modules/x/index.html": "", "README.md": "" }, []],
    [{ "templates/readme.txt": "" }, []],
  ];
  for (const [files, want] of cases) {
    const dir = tree(files);
    try {
      assert.deepEqual(detectWebUi(dir), want, Object.keys(files).join(","));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("stack: a web UI gets a screenshots verification entry that passes the schema, also with no stack marker (#2070 AC-1, AC-2)", () => {
  const dir = tree({ "templates/index.html": "" });
  try {
    const p = proposeBaseline(dir);
    assert.deepEqual(p.stacks, []);
    assert.deepEqual(p.verification.map((v) => [v.name, v.paths, v.command]), [["screenshots", ["templates/**/*.html"], "./scripts/screenshots.sh"]]);
    assert.deepEqual(validateValue({ verification: p.verification }).errors, []);
    assert.deepEqual(coherence({ verification: p.verification }), []);
    assert.match(formatProposal(p), /Proposed verification entry[\s\S]*repository must add the capture script/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const npm = tree({ "package.json": NPM, "client/a.js": "" });
  try {
    const p = proposeBaseline(npm);
    assert.equal(p.verification[0].command, "npm run screenshots");
    assert.match(formatProposal(p), /Proposed checks[\s\S]*Proposed verification entry/);
    assert.deepEqual(coherence({ verification: p.verification }), []);
  } finally {
    fs.rmSync(npm, { recursive: true, force: true });
  }
});

const repoWith = (files) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-stack-repo-"));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/gadgets.git"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), "# keep this comment\n" + fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]"));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), text);
  useLocalProfile(repo);
  return repo;
};
const cliIn = (cwd, ...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd, encoding: "utf8" });

test("stack: uv markers change permissions only", () => {
  for (const files of [{"uv.lock": ""}, {"uv.toml": ""}, {"pyproject.toml": "[tool.uv]"}, {"pyproject.toml": "[tool.uv.sources]"}]) {
    const dir = fixture({ "pyproject.toml": "", ...files });
    try {
      const p = proposeBaseline(dir);
      assert.deepEqual(p.checks, { lint: "ruff check .", test: "pytest" });
      assert.deepEqual(p.permissions.map(e => e.match), ["command uv run pytest *", "command uv run ruff check *"]);
      assert.match(formatProposal(p), /--no-sync/);
      assert.ok(!p.permissions.some(e => matches(e.match, { kind: "command", words: ["uv", "run", "--with", "pkg", "pytest", "src"] })));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("init: plain init and --propose write no checks, workflow or preset", () => {
  const repo = repoWith({ "go.mod": "module x\n" });
  try {
    const before = fs.readFileSync(path.join(repo, ".github", "apm", "config.yml"), "utf8");
    const store = new ConfigStore({ root: repo, slug: repoSlug(repo) });
    const profile = store.machineProfileFile("default");
    const local = fs.readFileSync(profile, "utf8");
    const plain = cliIn(repo, "init", "--maintainer", "alice");
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /detected go: `apm-flow init --propose`/);
    // The template writes no test command, and init names the found stack's one as a hint only.
    assert.match(plain.stdout, /commands\.test is empty in the example: .*`go test \.\/\.\.\.`/);
    const r = cliIn(repo, "init", "--propose");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /vet: go vet/);
    assert.match(r.stdout, /golangci-lint with errcheck/);
    const j = cliIn(repo, "init", "--propose", "--json");
    assert.equal(JSON.parse(j.stdout).checks.test, "go test ./...");
    assert.deepEqual(JSON.parse(j.stdout).permissions, proposeBaseline(repo).permissions);
    for (const e of JSON.parse(j.stdout).permissions) {
      assert.ok(r.stdout.includes([e.stack, e.role, e.decision, e.match, e.reason].join(" | ")));
    }
    assert.match(r.stdout, /permissions entry add --scope repo/);
    assert.equal(fs.readFileSync(path.join(repo, ".github", "apm", "config.yml"), "utf8"), before);
    assert.ok(!fs.existsSync(path.join(repo, ".github", "workflows")));
    assert.ok(!fs.existsSync(path.join(repo, ".golangci.yml")));
    for (const flag of ["--checks", "--ci"]) {
      const result = cliIn(repo, "init", flag);
      assert.equal(result.status, 0, result.stderr);
      const config = fs.readFileSync(path.join(repo, ".github", "apm", "config.yml"), "utf8");
      assert.ok(!config.includes("command go test *"));
    }
    assert.equal(fs.readFileSync(profile, "utf8"), local);
    assert.ok(!fs.existsSync(store.permissionsFile));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("init --propose (text and --json) proposes the verification entry for a UI with no stack; --checks and --ci write none (#2070 AC-1)", () => {
  const repo = repoWith({});
  try {
    fs.mkdirSync(path.join(repo, "web"));
    fs.writeFileSync(path.join(repo, "web", "index.html"), "");
    const before = fs.readFileSync(path.join(repo, ".github", "apm", "config.yml"), "utf8");
    const r = cliIn(repo, "init", "--propose");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Proposed verification entry/);
    assert.match(r.stdout, /paths: web\/\*\*/);
    const j = JSON.parse(cliIn(repo, "init", "--propose", "--json").stdout);
    assert.equal(j.verification[0].name, "screenshots");
    for (const flag of ["--checks", "--ci"]) {
      const w = cliIn(repo, "init", flag);
      assert.equal(w.status, 0, w.stderr);
      assert.match(w.stdout, /nothing to propose/);
    }
    assert.equal(fs.readFileSync(path.join(repo, ".github", "apm", "config.yml"), "utf8"), before);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("init --checks writes checks only when none exist and keeps comments", () => {
  const repo = repoWith({ "go.mod": "module x\n" });
  try {
    const file = path.join(repo, ".github", "apm", "config.yml");
    const r = cliIn(repo, "init", "--checks");
    assert.equal(r.status, 0, r.stderr);
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, /^# keep this comment/);
    assert.match(text, /checks:\n\s+vet: go vet \.\/\.\.\./);
    assert.ok(!fs.existsSync(path.join(repo, ".github", "workflows")));
    const again = cliIn(repo, "init", "--checks");
    assert.match(again.stdout, /already has checks, kept/);
    assert.equal(fs.readFileSync(file, "utf8"), text);
    fs.writeFileSync(file, text.replace("vet: go vet ./...", "vet: custom vet"));
    const kept = fs.readFileSync(file, "utf8");
    cliIn(repo, "init", "--checks");
    assert.equal(fs.readFileSync(file, "utf8"), kept);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("init --ci writes the workflow only when missing unless --force", () => {
  const repo = repoWith({ "Cargo.toml": "" });
  try {
    const ci = path.join(repo, ".github", "workflows", "apm-checks.yml");
    const example = fs.readFileSync(path.join(repo, ".github", "apm", "config.yml"), "utf8");
    assert.equal(cliIn(repo, "init", "--ci").status, 0);
    assert.match(fs.readFileSync(ci, "utf8"), /run: cargo test/);
    fs.writeFileSync(ci, "mine\n");
    assert.match(cliIn(repo, "init", "--ci").stdout, /exists, kept/);
    assert.equal(fs.readFileSync(ci, "utf8"), "mine\n");
    assert.equal(cliIn(repo, "init", "--ci", "--force").status, 0);
    assert.match(fs.readFileSync(ci, "utf8"), /run: cargo test/);
    assert.equal(fs.readFileSync(path.join(repo, ".github", "apm", "config.yml"), "utf8"), example);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// The proposals write into and name the repository file that the checkout has: the new path first, then the old.
test("init --checks, --propose and --ci use the repository file the checkout has (#2245 AC-5)", () => {
  const OLD = ".github/apm.example.yml";
  const NEW = ".github/apm/config.yml";
  const header = (repo) => fs.readFileSync(path.join(repo, ".github", "workflows", "apm-checks.yml"), "utf8").split("\n")[0];
  // New path only.
  const fresh = repoWith({ "go.mod": "module x\n" });
  try {
    fs.mkdirSync(path.join(fresh, ".github", "apm"), { recursive: true });
    assert.match(cliIn(fresh, "init", "--propose").stdout, /writes them to \.github\/apm\/config\.yml\)/);
    assert.equal(cliIn(fresh, "init", "--checks").status, 0);
    assert.match(fs.readFileSync(path.join(fresh, NEW), "utf8"), /^# keep this comment[\s\S]*checks:\n\s+vet: go vet/);
    assert.ok(!fs.existsSync(path.join(fresh, OLD)), "no second file");
    assert.equal(cliIn(fresh, "init", "--ci").status, 0);
    assert.match(header(fresh), /in \.github\/apm\/config\.yml\./);
    assert.ok(!header(fresh).includes("apm.example.yml"));
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true });
  }
  // Old path only: each command gives E1.
  const old = repoWith({ "go.mod": "module x\n" });
  try {
    fs.renameSync(path.join(old, NEW), path.join(old, OLD));
    for (const flag of ["--propose", "--checks", "--ci"]) {
      const result = cliIn(old, "init", flag);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /old config location/);
    }
    assert.ok(!fs.existsSync(path.join(old, NEW)));
    // Both files: the new one wins, and the old one stays as it is.
    fs.mkdirSync(path.join(old, ".github", "apm"), { recursive: true });
    fs.writeFileSync(path.join(old, NEW), "maintainers: [alice]\n");
    const oldText = fs.readFileSync(path.join(old, OLD), "utf8");
    assert.equal(cliIn(old, "init", "--checks").status, 0);
    assert.match(fs.readFileSync(path.join(old, NEW), "utf8"), /checks:/);
    assert.equal(fs.readFileSync(path.join(old, OLD), "utf8"), oldText);
  } finally {
    fs.rmSync(old, { recursive: true, force: true });
  }
  // Neither file: the proposals name the new path, and --checks asks for init first.
  const none = repoWith({ "go.mod": "module x\n" });
  try {
    fs.rmSync(path.join(none, NEW));
    assert.match(cliIn(none, "init", "--propose").stdout, /writes them to \.github\/apm\/config\.yml\)/);
    const r = cliIn(none, "init", "--checks");
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /\.github\/apm\/config\.yml is missing\. Run apm-flow init first/);
  } finally {
    fs.rmSync(none, { recursive: true, force: true });
  }
});

test("#2834 AC-6: the proposal prints browser: true and a capture block that matches the proposed command", () => {
  const dir = tree({ "templates/index.html": "" });
  try {
    const p = proposeBaseline(dir);
    assert.deepEqual(p.verification[0].capture, { command: "./scripts/screenshots.sh", sources: ["scripts/screenshots.sh", "templates/**/*.html"], flags: [] });
    assert.equal(p.verification[0].browser, true);
    assert.match(formatProposal(p), /browser: true\n\s+capture:\n\s+command: \.\/scripts\/screenshots\.sh\n\s+sources: scripts\/screenshots\.sh, templates\/\*\*\/\*\.html\n\s+flags: \[\]/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("#2834 AC-7: the schema accepts capture; validation refuses it without browser: true and refuses a bad glob or flag", async () => {
  const entry = (over = {}) => ({ name: "screenshots", paths: ["web/**"], artifact: "a", command: "npm run screenshots", browser: true, capture: { command: "npm run screenshots", sources: ["web/**"], flags: ["--views"] }, ...over });
  assert.deepEqual(validateValue({ verification: [entry()] }).errors, []);
  assert.deepEqual(validateValue({ verification: [entry({ capture: { command: "npm run screenshots", sources: ["web/**"] } })] }).errors, []);
  const errorsOf = (over) => coherence({ verification: [entry(over)] });
  assert.deepEqual(errorsOf({}), []);
  const refused = errorsOf({ browser: false });
  assert.ok(refused.some((e) => /verification\[0\]\.capture: only an entry with browser: true/.test(e)), refused.join("\n"));
  assert.ok(errorsOf({ browser: undefined }).some((e) => /browser: true/.test(e)));
  assert.ok(errorsOf({ capture: { command: "npm run x; id", sources: ["web/**"] } }).some((e) => /capture\.command/.test(e)));
  assert.ok(errorsOf({ capture: { command: "npm run x", sources: ["../x"] } }).some((e) => /capture\.sources\[0\]/.test(e)));
  for (const source of [".apm/tmp", ".apm"]) assert.ok(errorsOf({ capture: { command: "npm run x", sources: [source] } }).some((e) => /capture\.sources\[0\]/.test(e)), source);
  assert.ok(validateValue({ verification: [entry({ capture: { command: "npm run x", sources: [] } })] }).errors.length > 0);
  assert.ok(validateValue({ verification: [entry({ capture: { command: "npm run x", sources: ["a"], flags: ["views"] } })] }).errors.length > 0);
});

test("init --propose in a repository without a marker prints a plain message", () => {
  const repo = repoWith({});
  try {
    for (const flag of ["--propose", "--checks", "--ci"]) {
      const r = cliIn(repo, "init", flag);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /No stack detected/);
    }
    assert.ok(!fs.existsSync(path.join(repo, ".github", "workflows")));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

const keyOf = (p, key) => p.repoKeys.find((k) => k.key === key);

test("#2843 AC-1: a Go fixture proposes contract, test, doc, self-review and asset-branch keys from its files", () => {
  const dir = tree({ "go.mod": "module x\n", "api/service.proto": "", "openapi.yaml": "", "pkg/a_test.go": "", "docs/a.md": "", "README.md": "" });
  try {
    const p = proposeBaseline(dir);
    assert.deepEqual(keyOf(p, "coreContracts.paths").value, ["**/*.proto", "openapi.yaml"]);
    assert.deepEqual(keyOf(p, "coreContracts.tests").value, ["**/*_test.go"]);
    assert.deepEqual(keyOf(p, "docPaths").value, ["docs/**", "README*"]);
    assert.deepEqual(keyOf(p, "selfReview").value, { enabled: true, skill: "ponytail-review" });
    assert.equal(keyOf(p, "assetBranch").value, "pr-assets");
    assert.ok(p.repoKeys.every((k) => k.set === false));
    const text = formatProposal(p);
    assert.match(text, /Proposed repository keys/);
    assert.match(text, /coreContracts\.paths: \*\*\/\*\.proto, openapi\.yaml/);
    assert.match(text, /selfReview: enabled: true, skill: ponytail-review/);
    assert.doesNotMatch(JSON.stringify(p.repoKeys), /workflow\/|client\/|shared\//);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("#2843 AC-1: a Python fixture with no contract file proposes an empty list with a note", () => {
  const dir = tree({ "pyproject.toml": "", "tests/test_a.py": "", "src/a.py": "", "node_modules/x/openapi.json": "" });
  try {
    const p = proposeBaseline(dir);
    assert.deepEqual(keyOf(p, "coreContracts.paths").value, []);
    assert.match(keyOf(p, "coreContracts.paths").note, /protects nothing/);
    assert.deepEqual(keyOf(p, "coreContracts.tests").value, ["**/test_*.py", "tests/**"]);
    assert.deepEqual(keyOf(p, "docPaths").value, []);
    assert.match(formatProposal(p), /coreContracts\.paths: \[\] \(empty\)\n\s+note: no contract file found/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("#2843 AC-1: a UI-only fixture prints the keys with --propose and --json; a key the repository sets prints as already set", () => {
  const repo = repoWith({});
  try {
    fs.mkdirSync(path.join(repo, "web"));
    fs.writeFileSync(path.join(repo, "web", "index.html"), "");
    fs.mkdirSync(path.join(repo, "spec"));
    fs.writeFileSync(path.join(repo, "spec", "a.md"), "");
    const file = path.join(repo, ".github", "apm", "config.yml");
    assert.match(cliIn(repo, "init", "--propose").stdout, /docPaths: already set/, "the template sets the key");
    fs.writeFileSync(file, "maintainers: [alice]\n");
    const text = cliIn(repo, "init", "--propose").stdout;
    assert.match(text, /Proposed repository keys/);
    assert.match(text, /docPaths: spec\/\*\*/);
    const j = JSON.parse(cliIn(repo, "init", "--propose", "--json").stdout);
    assert.deepEqual(j.repoKeys.map((k) => k.key), ["coreContracts.paths", "coreContracts.tests", "docPaths", "selfReview", "assetBranch"]);
    fs.appendFileSync(file, "\nassetBranch: ci/assets\ncoreContracts:\n  paths: [api/**]\n");
    const again = cliIn(repo, "init", "--propose").stdout;
    assert.match(again, /assetBranch: already set in \.github\/apm\/config\.yml/);
    assert.match(again, /coreContracts\.paths: already set/);
    assert.match(again, /coreContracts\.tests: /);
    assert.doesNotMatch(again, /coreContracts\.tests: already set/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("#2843 AC-2: the proposed verification entry passes the capture gate parse (npm script and ./ script)", async () => {
  const { declaredCapture, parseCapture } = await import("../workflow/lib/supervisor-gates.mjs");
  const cases = [
    tree({ "package.json": JSON.stringify({ scripts: { screenshots: "node scripts/screenshots/run.mjs" }, dependencies: { react: "1" } }), "src/App.tsx": "" }),
    tree({ "templates/index.html": "" }),
  ];
  try {
    for (const dir of cases) {
      const [entry] = proposeBaseline(dir).verification;
      assert.ok(entry, "a UI fixture proposes an entry");
      const declared = declaredCapture(entry);
      assert.ok(declared, `well-formed declaration: ${entry.capture.command}`);
      assert.deepEqual(validateValue({ verification: [entry] }).errors, []);
      assert.deepEqual(coherence({ verification: [entry] }), []);
      const captures = [{ ...declared, heads: [declared.command] }];
      assert.ok(parseCapture(entry.command, captures), entry.command);
      const out = entry.command.startsWith("npm run ") ? `${entry.command} -- --out .apm/tmp/after` : `${entry.command} --out .apm/tmp/after`;
      assert.equal(parseCapture(out, captures)?.out, ".apm/tmp/after", out);
    }
  } finally {
    for (const dir of cases) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("#2843 review: a repository with only a contract file and a README prints the keys in text", () => {
  const repo = repoWith({ "openapi.yaml": "", "README.md": "" });
  try {
    fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), "maintainers: [alice]\n");
    const text = cliIn(repo, "init", "--propose").stdout;
    assert.doesNotMatch(text, /No stack detected/);
    assert.match(text, /coreContracts\.paths: openapi\.yaml/);
    assert.match(text, /docPaths: README\*/);
    const j = JSON.parse(cliIn(repo, "init", "--propose", "--json").stdout);
    assert.equal(j.repoKeys.length, 5);
    assert.match(cliIn(repo, "init", "--checks").stdout, /No stack detected/, "--checks prints no keys");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("#2843 review: a contract extension keeps its case in the proposed glob", () => {
  const dir = tree({ "api/Service.PROTO": "" });
  try {
    assert.deepEqual(keyOf(proposeBaseline(dir), "coreContracts.paths").value, ["**/*.PROTO"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
