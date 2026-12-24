import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { coherence, validateValue } from "../shared/config-schema.mjs";
import { detectStacks, proposeBaseline } from "../workflow/lib/stack.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { useLocalProfile } from "./profile-helper.mjs";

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
    assert.deepEqual(p, { stacks: [], checks: {}, ci: { path: ".github/workflows/apm-checks.yml", text: "" }, presets: [] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const repoWith = (files) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-stack-repo-"));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/gadgets.git"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "apm.example.yml"), "# keep this comment\n" + fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]"));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), text);
  useLocalProfile(repo);
  return repo;
};
const cliIn = (cwd, ...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd, encoding: "utf8" });

test("init: plain init and --propose write no checks, workflow or preset", () => {
  const repo = repoWith({ "go.mod": "module x\n" });
  try {
    const before = fs.readFileSync(path.join(repo, ".github", "apm.example.yml"), "utf8");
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
    assert.equal(fs.readFileSync(path.join(repo, ".github", "apm.example.yml"), "utf8"), before);
    assert.ok(!fs.existsSync(path.join(repo, ".github", "workflows")));
    assert.ok(!fs.existsSync(path.join(repo, ".golangci.yml")));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("init --checks writes checks only when none exist and keeps comments", () => {
  const repo = repoWith({ "go.mod": "module x\n" });
  try {
    const file = path.join(repo, ".github", "apm.example.yml");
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
    const example = fs.readFileSync(path.join(repo, ".github", "apm.example.yml"), "utf8");
    assert.equal(cliIn(repo, "init", "--ci").status, 0);
    assert.match(fs.readFileSync(ci, "utf8"), /run: cargo test/);
    fs.writeFileSync(ci, "mine\n");
    assert.match(cliIn(repo, "init", "--ci").stdout, /exists, kept/);
    assert.equal(fs.readFileSync(ci, "utf8"), "mine\n");
    assert.equal(cliIn(repo, "init", "--ci", "--force").status, 0);
    assert.match(fs.readFileSync(ci, "utf8"), /run: cargo test/);
    assert.equal(fs.readFileSync(path.join(repo, ".github", "apm.example.yml"), "utf8"), example);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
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
