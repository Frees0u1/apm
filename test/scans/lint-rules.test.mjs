// The repository's own lint rules (eslint.config.mjs), pinned with the ESLint Node API (lintText: no files, no
// sockets) and, for the suppression ratchet, the repository's eslint CLI on a throwaway fixture under .apm/tmp.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { ignore } from "../../shared/ignore.mjs";
import { MAX_LINES, MAX_LINES_PINS } from "../../eslint.config.mjs";
import { countLines } from "../../eslint/rules/max-lines.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const eslint = new ESLint({ cwd: repo });

async function messages(code, filePath) {
  const [result] = await eslint.lintText(code, { filePath: path.join(repo, filePath) });
  return result.messages;
}
const silent = (ms) => ms.filter((m) => m.ruleId === "apm/no-silent-catch");

// One file per linted directory; the TypeScript ones avoid syntax the type-aware rules would need a project for.
const DIRS = [
  ["workflow/lib/x.mjs", "mjs"],
  ["workflow/hooks/x.mjs", "mjs"],
  ["bin/x.mjs", "mjs"],
  ["scripts/x.mjs", "mjs"],
  ["scripts/screenshots/fixtures.ts", "ts"],
  ["scripts/screenshots/harness.tsx", "ts"],
  ["shared/x.mjs", "mjs"],
  ["server/x.mjs", "mjs"],
  ["client/Agents.tsx", "ts"],
  ["test/x.mjs", "mjs"],
  ["x.mjs", "mjs"],
];

for (const [file] of DIRS) {
  test(`empty catch is an error in ${file}`, async () => {
    const empty = silent(await messages("try { f(); } catch (e) {}\n", file));
    assert.ok(empty.length >= 1, "an empty catch is reported");
    assert.match(empty[0].message, /root cause/);
    assert.equal(empty[0].severity, 2);
    const commentOnly = silent(await messages("try { f(); } catch {\n  // nothing\n}\n", file));
    assert.equal(commentOnly.length, 1, "a comment-only catch is reported");
  });

  test(`handled catch passes in ${file}`, async () => {
    assert.deepEqual(silent(await messages('try { f(); } catch (e) { ignore("why", e); }\n', file)), []);
    assert.deepEqual(silent(await messages("try { f(); } catch (e) { throw e; }\n", file)), []);
  });
}

test("an empty .catch callback is an error; a callback with a body or a .then handler is not", async () => {
  const bad = ["p.catch(() => {});", "p.catch((e) => {});", "p.catch(function () {});", "p.then(a).catch(() => {\n  // nothing\n});"];
  for (const code of bad) assert.equal(silent(await messages(`${code}\n`, "server/x.mjs")).length, 1, code);
  const ok = [
    "p.catch(() => null);",
    'p.catch((e) => ignore("why", e));',
    'p.catch((e) => { ignore("why", e); });',
    "p.then(a, () => {});",
    "p.catch(handler);",
  ];
  for (const code of ok) assert.deepEqual(silent(await messages(`${code}\n`, "server/x.mjs")), [], code);
});

test("a recorded catch cannot absorb another violation: console.log still fails next to suppressed catches", () => {
  const base = path.join(repo, ".apm", "tmp");
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, "absorb-"));
  try {
    // The fixture reuses the repository's own config, with today's kind of suppression for the catch.
    fs.writeFileSync(
      path.join(dir, "eslint.config.mjs"),
      `export { default } from ${JSON.stringify(path.join(repo, "eslint.config.mjs"))};\n`,
    );
    fs.mkdirSync(path.join(dir, "workflow", "lib"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "workflow", "lib", "a.mjs"),
      "console.log(1);\ntry { globalThis.f(); } catch {}\n",
    );
    fs.writeFileSync(
      path.join(dir, "eslint-suppressions.json"),
      JSON.stringify({
        "workflow/lib/a.mjs": { "apm/no-silent-catch": { count: 1 }, "no-empty": { count: 1 } },
      }),
    );
    const out = spawnSync(process.execPath, [path.join(repo, "node_modules", "eslint", "bin", "eslint.js"), "."], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.notEqual(out.status, 0, "console.log is not absorbed by the catch suppression");
    assert.match(out.stdout, /console\.log/);
    assert.doesNotMatch(out.stdout, /Empty catch/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the catch rule did not replace the other restrictions of its block", async () => {
  const ms = await messages("console.log(1);\ntry { f(); } catch {}\n", "workflow/lib/x.mjs");
  assert.ok(ms.some((m) => m.ruleId === "no-restricted-syntax" && /console\.log/.test(m.message)));
  assert.ok(silent(ms).length >= 1);
  const shared = await messages("const u = import.meta.url;\ntry { f(); } catch {}\n", "shared/x.mjs");
  assert.ok(shared.some((m) => /import\.meta/.test(m.message)));
  assert.ok(silent(shared).length >= 1);
});

const ENGINE_FILE = "workflow/lib/engine/x.mjs";
const waits = (ms) => ms.filter((m) => /engine never waits/.test(m.message));

test("engine files fail lint on timers, Atomics.wait and timers imports; the message names the owners", async () => {
  const cases = [
    "setTimeout(f, 1);\n",
    "setInterval(f, 1);\n",
    "setImmediate(f);\n",
    "globalThis.setTimeout(f, 1);\n",
    "Atomics.wait(a, 0, 0, 5);\n",
    "await new Promise((r) => setTimeout(r, 10));\n",
    'import { setTimeout as sleep } from "node:timers/promises";\nsleep(1);\n',
  ];
  for (const code of cases) {
    const ms = waits(await messages(code, ENGINE_FILE));
    assert.ok(ms.length >= 1, code);
    assert.match(ms[0].message, /server\/engine-host\.ts/);
    assert.match(ms[0].message, /locked\(\) from workflow\/lib\/engine\/store\.mjs/);
  }
});

test("Atomics.wait is allowed only inside locked() of the engine store", async () => {
  const inLocked = "function locked(p, fn) {\n  Atomics.wait(a, 0, 0, 5);\n  return fn();\n}\n";
  assert.deepEqual(waits(await messages(inLocked, "workflow/lib/engine/store.mjs")), []);
  const elsewhere = "function other() {\n  Atomics.wait(a, 0, 0, 5);\n}\n";
  assert.ok(waits(await messages(elsewhere, "workflow/lib/engine/store.mjs")).length >= 1);
});

test("the timer rule is limited to the engine and keeps the other engine restrictions", async () => {
  assert.deepEqual(waits(await messages("setTimeout(f, 1);\n", "workflow/lib/x.mjs")), []);
  const ms = await messages('console.log(1);\nimport fs from "fs";\nfs.x;\n', ENGINE_FILE);
  assert.ok(ms.some((m) => /console\.log/.test(m.message)));
  assert.ok(ms.some((m) => /node: prefix/.test(m.message)));
});

test("ignore() needs a reason, is silent by default and writes to stderr under APM_DEBUG", () => {
  for (const bad of ["", "  ", undefined, 3]) assert.throws(() => ignore(bad, new Error("x")), TypeError);
  const lines = [];
  const original = console.error;
  const saved = process.env.APM_DEBUG;
  console.error = (line) => lines.push(line);
  try {
    delete process.env.APM_DEBUG;
    ignore("best effort", new Error("boom"));
    assert.deepEqual(lines, []);
    process.env.APM_DEBUG = "1";
    ignore("best effort", new Error("boom"));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /best effort/);
    assert.match(lines[0], /boom/);
  } finally {
    console.error = original;
    if (saved === undefined) delete process.env.APM_DEBUG;
    else process.env.APM_DEBUG = saved;
  }
});

// The ratchet: eslint-suppressions.json records today's sites; a new one and a stale entry both fail `eslint`.
test("suppressions ratchet: recorded site passes, a new one and a stale entry fail", () => {
  const base = path.join(repo, ".apm", "tmp");
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, "ratchet-"));
  try {
    fs.writeFileSync(
      path.join(dir, "eslint.config.mjs"),
      `export default [{ files: ["**/*.js"], rules: { "no-restricted-syntax": ["error", { selector: "CatchClause > BlockStatement[body.length=0]", message: "empty catch" }] } }];\n`,
    );
    const run = () =>
      spawnSync(process.execPath, [path.join(repo, "node_modules", "eslint", "bin", "eslint.js"), "."], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, TMPDIR: os.tmpdir() },
      });
    const site = (n) => `try { f(); } catch (e) {}\n`.repeat(n);
    const record = (n) =>
      fs.writeFileSync(
        path.join(dir, "eslint-suppressions.json"),
        JSON.stringify({ "a.js": { "no-restricted-syntax": { count: n } } }),
      );

    fs.writeFileSync(path.join(dir, "a.js"), site(1));
    record(1);
    assert.equal(run().status, 0, "the recorded site passes");

    fs.writeFileSync(path.join(dir, "a.js"), site(2));
    const added = run();
    assert.notEqual(added.status, 0, "a new empty catch fails");
    assert.match(added.stdout, /empty catch/);

    fs.writeFileSync(path.join(dir, "a.js"), "export const a = 1;\n");
    const stale = run();
    assert.notEqual(stale.status, 0, "a stale suppression fails");
    assert.match(stale.stderr + stale.stdout, /suppress/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// File-size ratchet (apm/max-lines): a limit for every source file, a pin for each file that was over it.
const sizeMessages = async (code, file) => (await messages(code, file)).filter((m) => m.ruleId === "apm/max-lines");
const lines = (n) => "// filler\n".repeat(n);

test("max-lines: a new source file over the limit fails and says to split it; at the limit it passes", async () => {
  const over = await sizeMessages(lines(MAX_LINES + 1), "workflow/lib/x.mjs");
  assert.equal(over.length, 1);
  assert.match(over[0].message, /Split it by responsibility/);
  assert.deepEqual(await sizeMessages(lines(MAX_LINES), "workflow/lib/x.mjs"), []);
});

test("max-lines: a pinned file may not grow past its pin", async () => {
  // A fixture pin, set the way eslint.config.mjs sets each MAX_LINES_PINS entry: a later block for the one file.
  const pin = MAX_LINES + 200;
  const file = "workflow/lib/pinned-fixture.mjs";
  const pinned = new ESLint({ cwd: repo, overrideConfig: { files: [file], rules: { "apm/max-lines": ["error", { max: pin }] } } });
  const sizes = async (code) => (await pinned.lintText(code, { filePath: path.join(repo, file) }))[0].messages.filter((m) => m.ruleId === "apm/max-lines");
  assert.equal((await sizes(lines(pin + 1))).length, 1);
  assert.deepEqual(await sizes(lines(pin)), []);
});

test("max-lines: test files have no limit", async () => {
  assert.deepEqual(await sizeMessages(lines(1500), "test/x.test.mjs"), []);
});

test("max-lines: countLines equals wc -l", () => {
  assert.equal(countLines(""), 0);
  assert.equal(countLines("a"), 1);
  assert.equal(countLines("a\n"), 1);
  assert.equal(countLines("a\nb\n"), 2);
});

for (const [file, pin] of Object.entries(MAX_LINES_PINS)) {
  test(`max-lines: the pin for ${file} is not above its length`, () => {
    const full = path.join(repo, file);
    assert.ok(fs.existsSync(full), `${file} is pinned but missing: remove its pin in eslint.config.mjs`);
    const actual = countLines(fs.readFileSync(full, "utf8"));
    assert.ok(pin <= actual, `${file} has ${actual} lines, its pin is ${pin}: lower its pin in eslint.config.mjs`);
    assert.ok(pin > MAX_LINES, `${file} is under ${MAX_LINES} lines: delete its pin in eslint.config.mjs`);
  });
}

const restricted = (ms) => ms.filter((m) => m.ruleId === "@typescript-eslint/no-restricted-imports" || m.ruleId === "no-restricted-syntax");

test("engine backends import only models.mjs from workflow/lib/engine", async () => {
  const file = "workflow/lib/engine/backends/x.mjs";
  for (const spec of ["../runs.mjs", "../backend.mjs", "../store.mjs"]) {
    const ms = restricted(await messages(`import { a } from "${spec}";\nexport { a };\n`, file));
    assert.ok(ms.some((m) => /only \.\.\/models\.mjs/.test(m.message)), spec);
  }
  assert.deepEqual(restricted(await messages('import { a } from "../models.mjs";\nexport { a };\n', file)), []);
  assert.deepEqual(restricted(await messages('import { a } from "../../../../server/paseo-connect.mjs";\nexport { a };\n', file)), []);
  assert.deepEqual(restricted(await messages('import { a } from "./runs.mjs";\nexport { a };\n', "workflow/lib/engine/x.mjs")), []);
});

test("the broker modules, policy.mjs and the provider adapters do no IO: no fs, child_process, os or process, and console.log still fails", async () => {
  for (const file of ["workflow/lib/broker.mjs", "workflow/lib/broker-paths.mjs", "workflow/lib/broker-request.mjs", "workflow/lib/broker-classify.mjs", "workflow/lib/broker-local.mjs", "workflow/lib/policy.mjs", "workflow/lib/providers/claude.mjs", "workflow/lib/providers/tool-rules.mjs"]) {
    for (const spec of ["node:fs", "node:child_process", "node:os"]) {
      const ms = restricted(await messages(`import x from "${spec}";\nexport { x };\n`, file));
      assert.ok(ms.some((m) => /do no IO/.test(m.message) && /hostContext/.test(m.message)), `${file} ${spec}`);
    }
    assert.ok(restricted(await messages('import x from "fs";\nexport { x };\n', file)).length >= 1);
    assert.ok(restricted(await messages("export const h = process.env.HOME;\n", file)).some((m) => /do no IO/.test(m.message)));
    assert.ok(restricted(await messages("console.log(1);\n", file)).some((m) => /console\.log/.test(m.message)));
    assert.deepEqual(restricted(await messages('import path from "node:path";\nexport const p = path.join("a", "b");\n', file)), []);
  }
  assert.deepEqual(restricted(await messages('import os from "node:os";\nexport const h = os.homedir();\n', "workflow/lib/engine/permissions.mjs")), []);
});

const branch = (ms) => ms.filter((m) => m.ruleId === "apm/no-provider-branch");
const BRANCH_SHAPES = {
  "strict, literal right": 'export const f = (p) => p === "codex";\n',
  "strict, literal left": 'export const f = (p) => "codex" === p;\n',
  "negated strict": 'export const f = (p) => p !== "claude";\n',
  loose: 'export const f = (p) => p == "agy";\n',
  "loose negated": 'export const f = (p) => p != "agy";\n',
  case: 'export const f = (p) => { switch (p) { case "codex": return 1; default: return 0; } };\n',
  "computed member": 'export const f = (t) => t["claude"];\n',
  includes: 'export const f = (l) => l.includes("codex");\n',
  has: 'export const f = (s) => s.has("codex");\n',
  indexOf: 'export const f = (l) => l.indexOf("codex");\n',
  "table of two ids": "export const t = { claude: 1, codex: 2 };\n",
  "dot access": "export const f = (c) => c.agy;\n",
  "optional dot access": "export const f = (c) => c.providers?.agy?.dir;\n",
  "in operator": 'export const f = (t) => "codex" in t;\n',
  "array of two ids": 'export const l = ["claude", "codex"];\n',
  "map of id pairs": 'export const m = new Map([["claude", 1], ["codex", 2]]);\n',
};

test("apm/no-provider-branch fires on every shape in workflow/lib and bin, and names the adapter", async () => {
  for (const file of ["workflow/lib/x.mjs", "bin/x.mjs"]) {
    for (const [name, code] of Object.entries(BRANCH_SHAPES)) {
      const ms = branch(await messages(code, file));
      assert.ok(ms.length >= 1, `${file}: ${name}`);
      assert.match(ms[0].message, /workflow\/lib\/providers\/.*providerFor\(id\)/);
    }
  }
});

test("apm/no-provider-branch is silent in the adapters, the registry table, client and test", async () => {
  for (const file of ["workflow/lib/providers/x.mjs", "workflow/lib/providers.mjs", "client/x.mjs", "test/x.mjs"]) {
    for (const [name, code] of Object.entries(BRANCH_SHAPES)) {
      assert.deepEqual(branch(await messages(code, file)), [], `${file}: ${name}`);
    }
  }
});

test("apm/no-provider-branch is silent on a non-provider literal and a single provider-id key", async () => {
  const file = "workflow/lib/x.mjs";
  assert.deepEqual(branch(await messages('export const f = (p) => p === "other";\n', file)), []);
  assert.deepEqual(branch(await messages("export const t = { claude: 1, other: 2 };\n", file)), []);
  assert.deepEqual(branch(await messages('export const f = (l) => l.includes("other");\n', file)), []);
  assert.deepEqual(branch(await messages("export const f = (c) => c.other;\n", file)), []);
  assert.deepEqual(branch(await messages('export const l = ["claude", "other"];\n', file)), []);
  assert.deepEqual(branch(await messages('export const f = (t) => "other" in t;\n', file)), []);
});

// The function-size rules (test/scans/lint-quality-rules.test.mjs) landed with the sites that were over their limits recorded.
const SIZE_RULES = new Set(["complexity", "max-depth", "no-nested-ternary", "max-params"]);
const recordedRules = () =>
  new Set(Object.values(JSON.parse(fs.readFileSync(path.join(repo, "eslint-suppressions.json"), "utf8"))).flatMap((r) => Object.keys(r)));

const RECORDED = new Set(["apm/no-provider-branch"]);
test("eslint-suppressions.json suppresses only apm/no-provider-branch and the function-size rules", () => {
  // Empty once every site is fixed; the file stays so the ratchet is still configured.
  assert.deepEqual([...recordedRules()].filter((rule) => !RECORDED.has(rule) && !SIZE_RULES.has(rule)), []);
});

// The ui-literal ratchet is closed: a new literal is fixed, never recorded.
test("eslint-suppressions.json records no apm/no-ui-literal site", () => {
  assert.equal(recordedRules().has("apm/no-ui-literal"), false);
});

const settingsPath = (ms) => ms.filter((m) => m.ruleId === "apm/no-settings-path");
const SETTINGS_SHAPES = {
  "string literal": 'export const f = (p) => p.join(".claude/settings.local.json");\n',
  "bare name": 'export const f = (p) => p.join(dir, "settings.json");\n',
  "template part": "export const f = (d) => `${d}/.codebuddy/settings.local.json`;\n",
};

test("apm/no-settings-path fires on a settings-file path literal and names both owners", async () => {
  for (const file of ["workflow/lib/x.mjs", "bin/x.mjs", "server/x.mjs", "index.server.ts", "shared/x.mjs", "scripts/x.mjs"]) {
    for (const [name, code] of Object.entries(SETTINGS_SHAPES)) {
      const ms = settingsPath(await messages(code, file));
      assert.ok(ms.length >= 1, `${file}: ${name}`);
      assert.match(ms[0].message, /confine\.mjs.*hooks\.mjs/);
    }
  }
});

test("apm/no-settings-path is silent in the owners, the adapters and test, and on agy-settings.json and prose", async () => {
  for (const file of ["workflow/lib/engine/confine.mjs", "workflow/lib/hooks.mjs", "workflow/lib/providers/x.mjs", "workflow/lib/providers.mjs", "test/x.mjs"]) {
    for (const [name, code] of Object.entries(SETTINGS_SHAPES)) {
      assert.deepEqual(settingsPath(await messages(code, file)), [], `${file}: ${name}`);
    }
  }
  const file = "workflow/lib/x.mjs";
  assert.deepEqual(settingsPath(await messages('export const p = ".github/apm/agy-settings.json";\n', file)), []);
  assert.deepEqual(settingsPath(await messages('export const t = "the settings are kept";\n', file)), []);
});

test("eslint-suppressions.json holds no apm/no-settings-path entry", () => {
  assert.equal(recordedRules().has("apm/no-settings-path"), false);
});

const stateFs = (ms) => ms.filter((m) => m.ruleId === "apm/no-state-fs");
const STATE_FS_BAD = {
  "stateDir join": 'import fs from "node:fs";\nexport const f = (root) => fs.readFileSync(path.join(stateDir(root), "x"), "utf8");\n',
  "stateDir binding": 'import fs from "node:fs";\nexport const f = (stateDir) => fs.existsSync(stateDir);\n',
  "state file name": 'import fs from "node:fs";\nexport const f = (d) => fs.readFileSync(path.join(d, "quota-rejections.json"), "utf8");\n',
  "readJson": 'export const f = (stateDir) => readJson(path.join(stateDir, "usage.json"), {});\n',
  "atomicWrite": 'export const f = (stateDir) => atomicWrite(path.join(stateDir, "usage.json"), "{}");\n',
  "named import": 'import { readFileSync } from "node:fs";\nexport const f = (root) => readFileSync(path.join(stateDir(root), "x"), "utf8");\n',
  "events log under dir": 'import fs from "node:fs";\nexport const f = (d) => fs.readFileSync(path.join(d, "events.jsonl"), "utf8");\n',
  "layout dir under dir": 'import fs from "node:fs";\nexport const f = (dir) => fs.readdirSync(path.join(dir, "runs"));\n',
  "layout file under dir": 'import fs from "node:fs";\nexport const f = (dir) => fs.readFileSync(path.join(dir, "watch.json"), "utf8");\n',
};
const STATE_FS_OK = {
  "worktree": 'import fs from "node:fs";\nexport const f = (wt) => fs.readFileSync(path.join(wt, "package.json"), "utf8");\n',
  "outbox": 'import fs from "node:fs";\nexport const f = (cwd, run) => fs.readFileSync(path.join(cwd, ".apm", "outbox", run, "report.md"), "utf8");\n',
  "generic name in a worktree": 'import fs from "node:fs";\nexport const f = (wt) => fs.readFileSync(path.join(wt, "queue.json"), "utf8");\n',
  "generic name, other root": 'import fs from "node:fs";\nexport const f = (fixture) => fs.readFileSync(path.join(fixture, "usage.json"), "utf8");\n',
  "git dir":'import fs from "node:fs";\nexport const f = (g) => fs.existsSync(path.join(g, ".git", "HEAD"));\n',
};

test("apm/no-state-fs fires on an fs call that builds a path from the state directory", async () => {
  for (const file of ["workflow/lib/x.mjs", "bin/x.mjs"]) {
    for (const [name, code] of Object.entries(STATE_FS_BAD)) assert.ok(stateFs(await messages(code, file)).length >= 1, `${file}: ${name}`);
  }
});

test("apm/no-state-fs is silent on worktree, outbox and .git paths and inside the files backend", async () => {
  for (const [name, code] of Object.entries(STATE_FS_OK)) assert.deepEqual(stateFs(await messages(code, "workflow/lib/x.mjs")), [], name);
  for (const file of ["workflow/lib/engine/state/files.mjs", "workflow/lib/engine/store.mjs", "workflow/lib/state.mjs"]) {
    for (const [name, code] of Object.entries(STATE_FS_BAD)) assert.deepEqual(stateFs(await messages(code, file)), [], `${file}: ${name}`);
  }
});

test("eslint-suppressions.json holds no apm/no-state-fs entry", () => {
  assert.equal(recordedRules().has("apm/no-state-fs"), false);
});

const directWrite = (ms) => ms.filter((m) => m.ruleId === "apm/no-direct-write");
const DIRECT_WRITE_SHAPES = {
  "fs.writeFileSync": 'import fs from "node:fs";\nexport const f = (p, t) => fs.writeFileSync(p, t);\n',
  "computed fs['writeFileSync']": 'import fs from "node:fs";\nexport const f = (p, t) => fs["writeFileSync"](p, t);\n',
  "named writeFileSync": 'import { writeFileSync } from "node:fs";\nexport const f = (p, t) => writeFileSync(p, t);\n',
  "aliased writeFileSync": 'import { writeFileSync as w } from "node:fs";\nexport const f = (p, t) => w(p, t);\n',
};

test("apm/no-direct-write fires on writeFileSync in workflow/ and bin/", async () => {
  for (const file of ["workflow/lib/x.mjs", "bin/x.mjs"]) {
    for (const [name, code] of Object.entries(DIRECT_WRITE_SHAPES)) {
      const ms = directWrite(await messages(code, file));
      assert.ok(ms.length >= 1, `${file}: ${name}`);
      assert.match(ms[0].message, /atomicWrite/);
    }
  }
});

test("apm/no-direct-write is silent in atomic-write.mjs, the allowlist, and outside workflow/ and bin/", async () => {
  const exempt = [
    "workflow/lib/atomic-write.mjs",
    "workflow/lib/mutex.mjs",
    "workflow/lib/permissions.mjs",
    "workflow/lib/github.mjs",
    "workflow/lib/prassets.mjs",
    "workflow/lib/engine/state/activity.mjs",
    "workflow/lib/engine/state/files.mjs",
    "server/x.mjs",
    "scripts/x.mjs",
    "test/x.mjs",
  ];
  for (const file of exempt) {
    for (const [name, code] of Object.entries(DIRECT_WRITE_SHAPES)) {
      assert.deepEqual(directWrite(await messages(code, file)), [], `${file}: ${name}`);
    }
  }
});

test("eslint-suppressions.json holds no apm/no-direct-write entry", () => {
  assert.doesNotMatch(fs.readFileSync(path.join(repo, "eslint-suppressions.json"), "utf8"), /no-direct-write/);
});

test("eslint-suppressions.json holds no apm/no-style-literal entry", () => {
  assert.equal(recordedRules().has("apm/no-style-literal"), false);
});

// apm/no-style-literal: client/ takes radius, font size, line height, gap, padding and margin from client/tokens.ts.
const styleLiteral = async (code, file = "client/Agents.tsx") =>
  (await messages(code, file)).filter((m) => m.ruleId === "apm/no-style-literal");

test("no-style-literal reports a plain, negative, conditional, added and JSX-prop literal", async () => {
  assert.equal((await styleLiteral("export const a = { borderRadius: 6 };\n")).length, 1, "plain");
  assert.equal((await styleLiteral("export const a = { marginTop: -4 };\n")).length, 1, "negative");
  assert.equal((await styleLiteral("export const a = (c: boolean) => ({ gap: c ? 12 : 8 });\n")).length, 2, "both branches");
  assert.equal((await styleLiteral("export const a = (c: boolean) => ({ padding: c && 8 });\n")).length, 1, "logical");
  assert.equal((await styleLiteral("export const a = (s: number[]) => ({ paddingLeft: s[2] + 2 });\n")).length, 1, "added to a token");
  assert.equal((await styleLiteral("export const a = <Row gap={8} fontSize={13} />;\n", "client/Agents.tsx")).length, 2, "JSX props");
  assert.equal((await styleLiteral("export const a = { paddingHorizontal: 10, rowGap: 4, lineHeight: 18 };\n")).length, 3, "variants");
});

test("no-style-literal lets 0, tokens, ratios, other keys and the exempt file pass", async () => {
  assert.deepEqual(await styleLiteral("export const a = { padding: 0, gap: space[2], borderRadius: size / 2 };\n"), []);
  assert.deepEqual(await styleLiteral("export const a = { width: 36, height: 44, borderWidth: 1, fontWeight: 600 };\n"), []);
  assert.deepEqual(await styleLiteral("export const a = (c: boolean) => ({ gap: space[c ? 2 : 3] });\n"), []);
  assert.deepEqual(await styleLiteral("export const a = { borderRadius: 6 };\n", "client/tokens.ts"), []);
  assert.deepEqual(await styleLiteral("export const a = { borderRadius: 6 };\n", "server/x.mjs"), []);
});

test("no-style-literal accepts a disable comment with a reason", async () => {
  const ok = "export const a = { fontSize: 16 }; // eslint-disable-line apm/no-style-literal -- stops iOS zoom on focus\n";
  assert.deepEqual(await styleLiteral(ok), []);
  const bare = "export const a = { fontSize: 16 }; // eslint-disable-line apm/no-style-literal\n";
  assert.ok((await messages(bare, "client/Agents.tsx")).some((m) => m.ruleId === "apm/disable-needs-reason"), "a disable with no reason fails");
});

test("no-style-literal reports a number times a token and two numbers, and lets a ratio of a variable pass", async () => {
  assert.equal((await styleLiteral("export const a = { padding: space[2] * 1.25 };\n")).length, 1, "token times number");
  assert.equal((await styleLiteral("export const a = { gap: 2 * space[2] };\n")).length, 1, "number times token");
  assert.equal((await styleLiteral("export const a = { gap: 5 * 2 };\n")).length, 2, "two numbers");
  assert.deepEqual(await styleLiteral("export const a = (size: number) => ({ borderRadius: size * 0.5, gap: size / 2 });\n"), []);
});

test("no-style-literal covers the logical corners and the block and inline variants", async () => {
  for (const key of ["borderStartStartRadius", "borderStartEndRadius", "borderEndStartRadius", "borderEndEndRadius"]) {
    assert.equal((await styleLiteral(`export const a = { ${key}: 5 };\n`)).length, 1, key);
  }
  for (const key of ["paddingBlock", "paddingInline", "paddingBlockStart", "paddingInlineEnd", "marginBlock", "marginInlineStart"]) {
    assert.equal((await styleLiteral(`export const a = { ${key}: 10 };\n`)).length, 1, key);
  }
  assert.deepEqual(await styleLiteral("export const a = { width: 10, paddingInline: 0 };\n"), []);
});

// apm/no-ui-literal: user-visible text in client/ comes from the catalog (client/i18n/), not from a literal.
const uiLiteral = async (code, file = "client/Agents.tsx") =>
  (await messages(code, file)).filter((m) => m.ruleId === "apm/no-ui-literal");

test("no-ui-literal reports JSX text, UI-text props and properties, and a multi-word return", async () => {
  assert.equal((await uiLiteral("export const a = <p>Save changes</p>;\n")).length, 1, "JSX text");
  assert.equal((await uiLiteral('export const a = <Button title="Retry" />;\n')).length, 1, "string prop");
  assert.equal((await uiLiteral("export const a = <Button label={'Retry'} />;\n")).length, 1, "string in an expression");
  assert.equal((await uiLiteral("export const a = <Input placeholder={`Search ${x}`} />;\n")).length, 1, "template prop");
  assert.equal((await uiLiteral('export const a = { title: "Nothing here" };\n')).length, 1, "property");
  assert.equal((await uiLiteral('export const a = (c: boolean) => ({ message: c ? "Saved" : "Failed" });\n')).length, 2, "both branches");
  assert.equal((await uiLiteral('export function f() { return "No agents running"; }\n')).length, 1, "return");
  assert.equal((await uiLiteral('export const f = () => "No agents running";\n')).length, 1, "arrow body");
  assert.equal((await uiLiteral("export const f = (n: number) => `Waiting for ${n} agents`;\n")).length, 1, "template return");
  for (const key of ["hint", "text", "summary", "detail", "description", "body", "subtitle", "caption", "confirmLabel", "cancelLabel", "emptyText", "tooltip", "accessibilityLabel"]) {
    assert.equal((await uiLiteral(`export const a = { ${key}: "Word" };\n`)).length, 1, key);
  }
});

test("no-ui-literal reports the a11y, what, retryLabel, refText and action names, and a default value of such a name", async () => {
  for (const name of ["a11y", "what", "retryLabel", "refText", "action"]) {
    assert.equal((await uiLiteral(`export const a = <Btn ${name}="Check again" />;\n`)).length, 1, `${name} prop`);
    assert.equal((await uiLiteral(`export const a = { ${name}: "Check again" };\n`)).length, 1, `${name} property`);
  }
  assert.equal((await uiLiteral('export const f = ({ retryLabel = "Retry" }: { retryLabel?: string }) => retryLabel;\n')).length, 1, "destructured default");
  assert.equal((await uiLiteral('export function f(text = "Nothing here") { return text; }\n')).length, 1, "parameter default");
  assert.deepEqual(await uiLiteral('export const f = ({ id = "agent-1" }: { id?: string }) => id;\n'), []);
});

test("no-ui-literal reports a literal in a JSX child expression, and not one in a call or a plain variable", async () => {
  assert.equal((await uiLiteral('export const a = <p>{c ? "Saved" : "Failed"}</p>;\n')).length, 2, "both branches");
  assert.equal((await uiLiteral('export const a = <p>{ok && "Updating…"}</p>;\n')).length, 1, "logical");
  assert.equal((await uiLiteral("export const a = <>{`Waiting for ${n}`}</>;\n")).length, 1, "fragment child");
  assert.deepEqual(await uiLiteral('export const a = <p>{t("saved")}{x}{n} · {y}</p>;\n'), []);
  assert.deepEqual(await uiLiteral('export const a = <p id={c ? "one" : "two"} />;\n'), []);
});

test("no-ui-literal counts a ${} part set apart from the letters as a word, and not one glued to a letter", async () => {
  assert.equal((await uiLiteral("export const f = (who: string) => `${who} recommends`;\n")).length, 1, "part then word");
  assert.equal((await uiLiteral("export const f = (n: number) => `Approved #${n}`;\n")).length, 1, "word then #part");
  assert.deepEqual(await uiLiteral("export const f = (m: number) => `${m}m`;\n"), []);
  assert.deepEqual(await uiLiteral("export const f = (id: string) => `d:${id}`;\n"), []);
  assert.deepEqual(await uiLiteral("export const f = (a: string, b: string) => `p:${a}:${b}`;\n"), []);
  assert.deepEqual(await uiLiteral("export const f = (a: number, b: number) => `${a} - ${b}`;\n"), []);
});

test("no-ui-literal reads a literal inside a template part", async () => {
  assert.equal((await uiLiteral('export const f = (n: number) => `${n}${n ? " of the PR" : ""}`;\n')).length, 1, "conditional in a part");
  assert.equal((await uiLiteral('export const f = () => `Done${"; the engine will stop soon"}`;\n')).length, 1, "string in a part");
  assert.deepEqual(await uiLiteral("export const f = (n: number) => `${n}${n ? 1 : 2}`;\n"), []);
});

test("no-ui-literal lets a hex colour and SVG path data pass", async () => {
  assert.deepEqual(await uiLiteral('export const a = { text: "#eef0f3", label: "#fff" };\n'), []);
  assert.deepEqual(await uiLiteral("export const f = (x: number, y: number) => `M${x} ${y}C${x} ${y} ${x} ${y} ${x} ${y}L${x} ${y}Z`;\n"), []);
  assert.deepEqual(await uiLiteral('export const f = () => "M0 0 L10 10 Z";\n'), []);
  assert.equal((await uiLiteral('export const a = { text: "Move" };\n')).length, 1, "a word that starts with a path letter is text");
  assert.equal((await uiLiteral('export const a = { label: "M", text: "S" };\n')).length, 2, "a size label is text");
});

test("no-ui-literal lets keys, t(), comparisons, imports, literal types and other names pass", async () => {
  assert.deepEqual(await uiLiteral('export const a = <Button title={t("save.title")} />;\n'), []);
  assert.deepEqual(await uiLiteral('export const f = () => t("no.agents");\n'), []);
  assert.deepEqual(await uiLiteral('export const a = { "No agents": 1, title: t("x") };\n'), []);
  assert.deepEqual(await uiLiteral('import x from "some package";\nexport { y } from "other package";\nexport const z = x;\n'), []);
  assert.deepEqual(await uiLiteral('export const f = (s: string) => s === "no agents running" || s !== "still waiting";\n'), []);
  assert.deepEqual(await uiLiteral('export function f(s: string) { switch (s) { case "no agents": return 1; default: return 2; } }\n'), []);
  assert.deepEqual(await uiLiteral('export type A = "no agents" | "still waiting";\n'), []);
  assert.deepEqual(await uiLiteral('export const a = { id: "agent-1", kind: "run", title: "" };\n'), []);
  assert.deepEqual(await uiLiteral('export const f = () => "done";\nexport function g() { return "ready"; }\n'), []);
  assert.deepEqual(await uiLiteral("export const a = <p>{x} · {y}</p>;\n"), []);
  assert.deepEqual(await uiLiteral('export const a = <Row data-id="a b" className="row title" />;\n'), []);
  assert.deepEqual(await uiLiteral('export const f = (n: number) => `${n} - ${n}`;\n'), []);
  assert.deepEqual(await uiLiteral('export const f = () => "<svg viewBox=\\"0 0 8 8\\"><path d=\\"M1 1\\"/></svg>";\n'), []);
});

test("no-ui-literal exempts client/i18n/ and files outside client/", async () => {
  const code = 'export const a = { title: "Nothing here" };\n';
  assert.deepEqual(await uiLiteral(code, "client/i18n/catalogs/en.ts"), []);
  assert.equal((await uiLiteral(code, "index.client.tsx")).length, 1, "the plugin entry is checked");
  assert.deepEqual(await uiLiteral(code, "server/x.mjs"), []);
  assert.deepEqual(await uiLiteral(code, "shared/x.mjs"), []);
});

test("no-ui-literal accepts a disable comment with a reason", async () => {
  const ok = 'export const a = { title: "Nothing here" }; // eslint-disable-line apm/no-ui-literal -- a product name\n';
  assert.deepEqual(await uiLiteral(ok), []);
  const bare = 'export const a = { title: "Nothing here" }; // eslint-disable-line apm/no-ui-literal\n';
  assert.ok((await messages(bare, "client/Agents.tsx")).some((m) => m.ruleId === "apm/disable-needs-reason"), "a disable with no reason fails");
});

test("client refuses direct useSubscription imports outside client/board-subscription.ts", async () => {
  const restricted = (ms) => ms.filter((m) => m.ruleId === "@typescript-eslint/no-restricted-imports");
  const bad = 'import { useSubscription } from "@getpaseo/plugin/client";\nexport const x = useSubscription;\n';
  const hit = restricted(await messages(bad, "client/Agents.tsx"));
  assert.equal(hit.length, 1);
  assert.match(hit[0].message, /useBoardSubscription/);
  assert.deepEqual(restricted(await messages(bad, "client/board-subscription.ts")), []);
  const ok = 'import { useRpc } from "@getpaseo/plugin/client";\nexport const x = useRpc;\n';
  assert.deepEqual(restricted(await messages(ok, "client/Agents.tsx")), []);
});
