// Path-scoped checks: a `checks` entry may be {command, paths}. The implementer runs it only when the diff
// touches its paths, the PR body must then name it, and every reader of `checks` takes both shapes.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkEntries, coherence, validateValue } from "../shared/config-schema.mjs";
import { missingArtifacts, missingChecks } from "../workflow/lib/artifacts.mjs";
import { classify, decide } from "../workflow/lib/broker.mjs";
import { checksCheck, depsState } from "../workflow/lib/doctor.mjs";
import { readPrInputs } from "../workflow/lib/prbody.mjs";
import { agyKitSpec, compile, rolePolicy } from "../workflow/lib/policy.mjs";
import { detectStacks, proposeBaseline } from "../workflow/lib/stack.mjs";
import { matches } from "../workflow/lib/rules.mjs";

const CHECKS = {
  lint: "uv run ruff check .",
  "web-test": { command: "npm --prefix demos/web test", paths: ["demos/web/**"] },
};
const vars = { worktree: "/w/issue-1", repo: "/w", state: "/s", skills: "/k", gitdir: "/w/.git/worktrees/issue-1", gitcommon: "/w/.git" };

test("scoped checks: the schema and coherence take {command, paths} beside a plain command", () => {
  assert.deepEqual(validateValue({ checks: CHECKS }).errors, []);
  assert.deepEqual(coherence({ checks: CHECKS }), []);
  assert.ok(validateValue({ checks: { x: { command: "make" } } }).errors.some((e) => /paths: required/.test(e)));
  assert.ok(validateValue({ checks: { x: { command: "make", paths: [] } } }).errors.length > 0);
  assert.ok(validateValue({ checks: { x: { paths: ["a/**"] } } }).errors.some((e) => /command: required/.test(e)));
  assert.deepEqual(coherence({ checks: { x: { command: "make a && make b", paths: ["a/**"] } } }).map((e) => e.split(":")[0]), ["checks.x.command"]);
  assert.equal(coherence({ checks: { x: { command: "", paths: ["a/**"] } } }).length, 1);
});

test("scoped checks: checkEntries gives name, command and paths (null for a plain check), and drops no-command entries", () => {
  assert.deepEqual(checkEntries(CHECKS), [
    { name: "lint", command: "uv run ruff check .", paths: null },
    { name: "web-test", command: "npm --prefix demos/web test", paths: ["demos/web/**"] },
  ]);
  assert.deepEqual(checkEntries({ a: "", b: { paths: ["x"] }, c: 3 }), []);
  assert.deepEqual(checkEntries(null), []);
  assert.deepEqual(checkEntries(["x"]), []);
});

test("scoped checks: the command is an implementer test rule on every provider and a test for the broker", () => {
  const config = { checks: CHECKS };
  for (const p of ["claude", "codebuddy"]) {
    const allow = compile(config, "implementer", p, vars).settings.permissions.allow;
    assert.ok(allow.includes("Bash(npm --prefix demos/web test:*)"), p);
    assert.ok(!compile(config, "verifier", p, vars).settings.permissions.allow.includes("Bash(npm --prefix demos/web test:*)"), p);
  }
  assert.ok(agyKitSpec(config).groups.test.allow.some((r) => r.includes("demos/web")));
  const ctx = { worktree: "/w/issue-1", repo: "/w", checks: CHECKS, commands: {} };
  assert.equal(classify({ kind: "command", command: "npm --prefix demos/web test" }, ctx)?.cap, "test");
  assert.equal(classify({ kind: "command", command: "npm --prefix demos/web test" }, { ...ctx, checks: {} }), null, "only because it is configured");
});

test("scoped checks: a matched check the body does not name is missing; an unmatched or a plain check is not", () => {
  const files = ["demos/web/src/app.ts", "README.md"];
  const missing = missingChecks(CHECKS, files, "## Verification\n\n| `uv run ruff check .` | pass |\n");
  assert.equal(missing.length, 1);
  assert.match(missing[0], /^Check: web-test is missing \(the PR changes demos\/web\/src\/app\.ts, which matches demos\/web\/\*\*\): run `npm --prefix demos\/web test`/);
  assert.deepEqual(missingChecks(CHECKS, files, "| `npm  --prefix demos/web\ntest` | pass on abc123 |"), [], "white space in the body does not count");
  assert.deepEqual(missingChecks(CHECKS, ["docs/a.md"], ""), [], "no file matches the paths");
  assert.deepEqual(missingChecks({ lint: "make lint" }, files, ""), [], "a plain check is not listed");
  assert.deepEqual(missingArtifacts([], files, "", { checks: CHECKS }), missing);
  assert.deepEqual(missingArtifacts([], files, ""), [], "no checks given: nothing about checks");
});

test("scoped checks: readPrInputs reads the base branch's checks with the verification entries", () => {
  const yaml = "checks:\n  web-test:\n    command: npm --prefix demos/web test\n    paths: [demos/web/**]\nverification: []\n";
  const gh = {
    json: (...args) => (args[0] === "pr" ? { body: "", baseRefName: "main" } : { content: Buffer.from(yaml).toString("base64") }),
    list: () => [{ filename: "demos/web/a.ts" }],
  };
  const got = readPrInputs({ root: "/nonexistent", gh, sub: "7", bodyFile: "", base: "", usage: "u", withEntries: true });
  assert.deepEqual(got.checks, { "web-test": { command: "npm --prefix demos/web test", paths: ["demos/web/**"] } });
  assert.equal(missingArtifacts(got.verification, got.files, got.body, { checks: got.checks }).length, 1);
});

test("scoped checks: doctor resolves the command and finds it in a CI step that a path filter guards", () => {
  const wf = { file: ".github/workflows/ci.yml", text: "jobs:\n  web:\n    if: needs.changes.outputs.web == 'true'\n    steps:\n      - run: npm --prefix demos/web test\n  py:\n    steps:\n      - run: uv run ruff check .\n" };
  const r = checksCheck(CHECKS, { root: "/r", which: () => true, exists: () => true, workflows: [wf] });
  assert.deepEqual(r.map((x) => [x.id, x.ok]), [["checks.resolve", true], ["checks.ci", true]]);
  const none = checksCheck(CHECKS, { root: "/r", which: () => true, exists: () => true, workflows: [] });
  assert.match(none.find((x) => x.id === "checks.ci").detail, /lint, web-test/);
});

test("scoped checks: the deps check reads scoped commands and says nothing without a root package.json", () => {
  const npm = { checks: { "web-test": { command: "npm --prefix demos/web test", paths: ["demos/web/**"] } } };
  assert.equal(depsState(npm, { root: "/r", exists: (p) => p.endsWith("/demos/web/package.json"), mtime: () => 0 }), null);
  assert.deepEqual(depsState(npm, { root: "/r", exists: (p) => p === path.join("/r", "package.json"), mtime: () => 0 }), { stale: true, reason: "node_modules is missing" });
});

const fixture = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-scoped-"));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
};

test("folder permission rules pin literal paths", () => {
  const dir = fixture({
    "a/go.mod": "", "b/pom.xml": "", "c/build.gradle": "",
    "d/package.json": '{"scripts":{"typecheck":"tsc","build":"build"}}',
    "e/Cargo.toml": "", "f/pyproject.toml": "",
    "apps/g/pyproject.toml": "[tool.uv]", "bad*/go.mod": "", "-flag/go.mod": "",
  });
  try {
    const { permissions } = proposeBaseline(dir);
    assert.deepEqual(permissions.map(e => e.match), [
      "command go -C a test *", "command go -C a vet *",
      "command uv run --directory apps/g pytest *", "command uv run --directory apps/g ruff check *",
      "command mvn -B -f b/pom.xml test *", "command mvn -B -f b/pom.xml verify *",
      "command ./c/gradlew -p c test *", "command ./c/gradlew -p c check *",
      "command npm --prefix d run typecheck *",
      "command cargo test --manifest-path e/Cargo.toml *", "command cargo clippy --manifest-path e/Cargo.toml *",
      "command cargo fmt --manifest-path e/Cargo.toml --check *",
      "command pytest f/*", "command ruff check f/*",
    ]);
    for (const { match } of permissions) {
      const words = match.slice(8, -1).concat("src").split(" ");
      assert.ok(matches(match, { kind: "command", words }));
      assert.ok(!matches(match, { kind: "command", words: words.map(word => "other/" + word) }));
    }
    const role = "implementer";
    const result = decide({
      run: { role, provider: "claude" },
      policy: rolePolicy({}, role),
      request: { id: "p1", provider: "claude", name: "Bash", kind: "tool", input: { command: "go -C a test ./pkg" } },
      ctx: { ...vars, rules: permissions },
    });
    assert.equal(result.decision, "approve");
    assert.equal(result.tier, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scoped checks: init --propose finds folder stacks one or two levels down and proposes scoped checks", () => {
  const dir = fixture({
    "pyproject.toml": "",
    "demos/web/package.json": JSON.stringify({ scripts: { lint: "eslint .", test: "node --test" } }),
    "demos/web/node_modules/x/package.json": "{}",
    "demos/api/pyproject.toml": "",
    "svc/go.mod": "module x\n",
    "svc/inner/Cargo.toml": "",
    ".hidden/Cargo.toml": "",
  });
  try {
    assert.deepEqual(detectStacks(dir).map((s) => `${s.stack}@${s.dir}`), ["python@", "npm@demos/web", "go@svc"], "the root's stack and found folders' insides are not repeated");
    const p = proposeBaseline(dir);
    assert.deepEqual(p.checks, {
      lint: "ruff check .",
      test: "pytest",
      "web-lint": { command: "npm --prefix demos/web run lint", paths: ["demos/web/**"] },
      "web-test": { command: "npm --prefix demos/web run test", paths: ["demos/web/**"] },
      "svc-vet": { command: "go -C svc vet ./...", paths: ["svc/**"] },
      "svc-test": { command: "go -C svc test ./...", paths: ["svc/**"] },
    });
    assert.deepEqual(validateValue({ checks: p.checks }).errors, []);
    assert.deepEqual(coherence({ checks: p.checks }), []);
    for (const c of checkEntries(p.checks)) assert.ok(p.ci.text.includes(`run: ${c.command}\n`), c.command);
    assert.match(p.ci.text, /run: npm ci --prefix demos\/web\n/);
    assert.match(p.ci.text, /go-version-file: "svc\/go.mod"/);
    assert.deepEqual(p.presets.map((x) => x.stack), ["python", "go"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scoped checks: two folders of one name get distinct check names", () => {
  const dir = fixture({ "a/web/Cargo.toml": "", "b/web/Cargo.toml": "" });
  try {
    const names = Object.keys(proposeBaseline(dir).checks);
    assert.equal(new Set(names).size, names.length);
    assert.ok(names.includes("web-test") && names.includes("web-rust-test"), names.join(", "));
    assert.deepEqual(coherence({ checks: proposeBaseline(dir).checks }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
