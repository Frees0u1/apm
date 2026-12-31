// Portability scenarios (dev only): the kit runs for repositories that are not this one (Go, Java and Python), and an
// experiment key that the user did not select changes no prompt and no policy and starts no work.
// The fixtures hold files only: no toolchain runs, no port, socket or network call. The scan helpers are in
// portability-scan.mjs. Coverage and limits: docs/skill-kit-maintenance.md, section "Portability checks".

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before, mock } from "node:test";
import YAML from "yaml";
import { migrate } from "../../workflow/lib/config/commands.mjs";
import { clearResolvedConfig, resolveConfig } from "../../workflow/lib/config/resolve.mjs";
import { ConfigStore } from "../../workflow/lib/config/store.mjs";
import { listFollowUps, scheduleStep } from "../../workflow/lib/engine/follow-ups.mjs";
import { nonBlockingStep } from "../../workflow/lib/engine/non-blocking.mjs";
import { filesState } from "../../workflow/lib/engine/state/index.mjs";
import { agyKitSpec, compile, COMPILED_PROVIDERS, exampleProfile, policyProblems, POLICY_ROLES } from "../../workflow/lib/policy.mjs";
import { writeRegistry } from "../../workflow/lib/repos.mjs";
import { ALLOW, EXTRA_CASES, REPO, ROLE_CASES, read, renderCases, run, scanPrompts, tokens, withPromptDefaults } from "./portability-scan.mjs";

const BIN = path.join(REPO, "bin", "apm-flow.mjs");
const SLUG = "acme/gadgets";
const STACKS = ["stack-go", "stack-java", "stack-python"];
const CASES = { ...ROLE_CASES, ...EXTRA_CASES };
const vars = { worktree: "/w/issue-1", repo: "/w", state: "/s", skills: "/k", gitdir: "/w/.git/worktrees/issue-1", gitcommon: "/w/.git" };
const fixture = (stack) => YAML.parse(read(`test/fixtures/${stack}/apm.example.yml`));
// The state labels that every repository file needs; the kit template has them.
const LABELS = YAML.parse(read("workflow/templates/apm.example.yml")).labels;

// A stack's own config that the kit never saw: one extra check, one verification entry and guidance.
const CUSTOM = {
  "stack-go": { checks: { contract: "make contract" }, verification: { name: "openapi", paths: ["api/**"], command: "make openapi", artifact: "the rendered OpenAPI diff" }, guidance: "Run go test with -race before each push." },
  "stack-java": { checks: { "api-diff": "./gradlew apiDiff" }, verification: { name: "api-docs", paths: ["src/main/resources/api/**"], command: "./gradlew asciidoctor", artifact: "the rendered API documentation" }, guidance: "Keep the public API of every module stable." },
  "stack-python": { checks: { "docs-test": "make doctest" }, verification: { name: "docs-build", paths: ["docs/api/**"], command: "make docs", artifact: "the rendered API reference" }, guidance: "Use type hints in every new function." },
};

// A guard for the in-process part of the tests: a fetch fails the test. The repository lint rule bans the network
// modules in tests, and the scenarios import none. The spawned `init` is another process; it gets a stub `gh` that
// logs every call, and the test checks that the log stays empty.
before(() => {
  mock.method(globalThis, "fetch", () => {
    throw new Error("the scenarios must open no network connection");
  });
});
after(() => mock.restoreAll());

// ---- Machine and repositories ----------------------------------------------------------------------------------

// One temporary base folder holds a config home, a state home, a stub `gh` and every repository of a scenario.
function machine() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-scn-")));
  const bin = path.join(base, "bin");
  const ghLog = path.join(base, "gh.log");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$@" >> "${ghLog}"\nexit 1\n`, { mode: 0o755 });
  const env = { APM_CONFIG_HOME: path.join(base, "home"), XDG_STATE_HOME: path.join(base, "state") };
  let n = 0;
  return {
    base,
    env,
    ghLog,
    spawnEnv: { ...process.env, ...env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
    dir: (name = "repo") => {
      const d = path.join(base, `${name}-${++n}`);
      fs.mkdirSync(d, { recursive: true });
      return d;
    },
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}
const repo = (m) => {
  const root = m.dir();
  spawnSync("git", ["init", "-q"], { cwd: root });
  spawnSync("git", ["remote", "add", "origin", `https://github.com/${SLUG}.git`], { cwd: root });
  return root;
};
const init = (m, cwd) => spawnSync(process.execPath, [BIN, "init", "--maintainer", "alice"], { cwd, env: m.spawnEnv, encoding: "utf8" });
const store = (m, root) => new ConfigStore({ root, slug: SLUG, env: m.env });
const load = (s) => {
  clearResolvedConfig();
  return resolveConfig(s, { runtime: false });
};
const REPO_FILE = path.join(".github", "apm", "config.yml");
const OLD_FILE = path.join(".github", "apm.example.yml");
const register = (m, s) => writeRegistry({ repos: [{ slug: s.slug, path: s.root }] }, { env: m.env });
const migrateApply = (m, s) => {
  clearResolvedConfig();
  return migrate(s, { apply: true, ghFor: () => null, stateDir: m.dir("migrate-state"), by: "alice" });
};

// ---- The three scenarios ---------------------------------------------------------------------------------------

// 1. A clean `apm-flow init`, then the stack's commands and checks in the new repository file.
function cleanInit(m, stack) {
  const fix = fixture(stack);
  const root = repo(m);
  const r = init(m, root);
  assert.equal(r.status, 0, r.stderr);
  const file = path.join(root, REPO_FILE);
  const cfg = YAML.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, YAML.stringify({ ...cfg, commands: fix.commands, checks: fix.checks }));
  const s = store(m, root);
  assert.equal(s.layout(), "machine");
  return s;
}

// 2. An upgrade: the shared template of release v0.7.3 with the stack's commands and checks, and an old-layout profile.
function upgrade(m, stack) {
  const fix = fixture(stack);
  const root = m.dir();
  fs.mkdirSync(path.join(root, ".github"), { recursive: true });
  const old = read("test/fixtures/apm.example.v0.7.3.yml")
    .replace("maintainers: [octocat]", "maintainers: [alice]")
    .replace(/^ {2}test: ""$/m, `  test: ${fix.commands.test}`)
    .replace(/^ {2}setup: ""$/m, `  setup: ${fix.commands.setup}`);
  const text = `${old}\nchecks:\n${Object.entries(fix.checks).map(([k, v]) => `  ${k}: ${v}`).join("\n")}\n`;
  assert.deepEqual(YAML.parse(text).checks, fix.checks, "the old file holds the stack's checks");
  fs.writeFileSync(path.join(root, OLD_FILE), text);
  const s = store(m, root);
  s.writeProfileText("default", "dispatch:\n  capacity:\n    implementer: 3\n", { by: "test", replace: true });
  s.use("default", "test");
  register(m, s);
  assert.equal(s.layout(), "legacy");
  const r = migrateApply(m, s);
  assert.match(r.out, /layout: wrote/);
  assert.equal(s.layout(), "machine");
  assert.ok(!fs.existsSync(path.join(root, OLD_FILE)) && fs.existsSync(path.join(root, REPO_FILE)));
  return s;
}

// 3. A repository config that already holds its own checks, verification and guidance: init and migrate keep the file.
function custom(m, stack) {
  const fix = fixture(stack);
  const c = CUSTOM[stack];
  const root = repo(m);
  const file = path.join(root, REPO_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, YAML.stringify({ maintainers: ["alice"], labels: LABELS, commands: fix.commands, checks: { ...fix.checks, ...c.checks }, verification: [c.verification], guidance: c.guidance }));
  const before = fs.readFileSync(file, "utf8");
  const r = init(m, root);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(`${REPO_FILE} exists, kept`), r.stdout);
  assert.equal(fs.readFileSync(file, "utf8"), before, "init keeps the file");
  const s = store(m, root);
  register(m, s);
  migrateApply(m, s);
  assert.equal(fs.readFileSync(file, "utf8"), before, "migrate keeps the file");
  return s;
}

// ---- What each scenario must show ------------------------------------------------------------------------------

// Every compiled policy: no `npm` token and no `client/` path, for every role on every compiled provider.
const policyText = (config, role, provider) => {
  const v = { ...vars, test: config.commands.test, setup: config.commands.setup };
  const c = compile(config, role, provider, v);
  return JSON.stringify([c.settings, c.args]);
};
// The text around the first denied token, so a failure names the rule that leaks; "" when there is none.
const leak = (text) => {
  const at = ["npm", "client/"].map((t) => text.indexOf(t)).filter((i) => i >= 0).sort((a, b) => a - b)[0];
  return at === undefined ? "" : text.slice(Math.max(0, at - 60), at + 60);
};

function showsPortable(stack, config) {
  const where = `${stack}`;
  const v = { ...vars, test: config.commands.test, setup: config.commands.setup };
  assert.deepEqual(policyProblems(config, COMPILED_PROVIDERS, v), [], where);
  for (const provider of COMPILED_PROVIDERS) {
    for (const role of POLICY_ROLES) {
      const text = policyText(config, role, provider);
      assert.ok(text.length > 2, `${where} ${provider} ${role}: a policy was compiled`);
      assert.equal(leak(text), "", `${where} ${provider} ${role}`);
    }
  }
  // The agy kit holds groups that no role uses (a global npm install is one): only the groups of a role count.
  const kit = agyKitSpec(config);
  assert.ok(Object.keys(kit.roles).length >= POLICY_ROLES.length - 1, `${where}: the agy kit has the roles`);
  for (const [role, groups] of Object.entries(kit.roles)) {
    assert.equal(leak(JSON.stringify(groups.flatMap((g) => [kit.groups[g].allow ?? [], kit.groups[g].deny ?? []]))), "", `${where} agy ${role}`);
  }
  assert.equal(leak(JSON.stringify(exampleProfile("claude", config))), "", `${where} example profile`);
  // The scan of this repository's tokens sees real prompt text: the cases render, and a planted leak is reported.
  const prompt = withPromptDefaults(config);
  const texts = renderCases(CASES, prompt);
  assert.ok(texts.length >= 15 && texts.every((t) => t.length > 200) && texts.join("\n").includes("CONFIG_GUIDANCE"), `${where}: the prompts render`);
  assert.deepEqual(scanPrompts(CASES, prompt, tokens, ALLOW).problems, [], where);
  const planted = { reviewer: [(c) => run({ role: "reviewer", issue: 12, pr: 30, review: { focus: "read client/App.tsx", paths: [], head: "a".repeat(40), slot: 0 } }, c)] };
  assert.equal(scanPrompts(planted, prompt, tokens, []).problems.length, 1, `${where}: a planted leak is reported`);
}

for (const stack of STACKS) {
  test(`scenario ${stack}: a clean init, then the stack's commands and checks`, () => {
    const m = machine();
    try {
      const s = cleanInit(m, stack);
      const { config, errors } = load(s);
      assert.deepEqual(errors, []);
      assert.deepEqual(config.checks, fixture(stack).checks);
      assert.equal(config.commands.test, fixture(stack).commands.test);
      showsPortable(stack, config);
      assert.ok(!fs.existsSync(m.ghLog), "init called no gh");
    } finally {
      m.cleanup();
    }
  });

  test(`scenario ${stack}: an upgrade from the v0.7.3 template with migrate`, () => {
    const m = machine();
    try {
      const s = upgrade(m, stack);
      const { config, errors } = load(s);
      assert.deepEqual(errors, []);
      assert.deepEqual(config.checks, fixture(stack).checks);
      assert.equal(config.commands.setup, fixture(stack).commands.setup);
      assert.equal(config.dispatch.capacity.implementer, 3, "the old profile became a machine profile");
      showsPortable(stack, config);
    } finally {
      m.cleanup();
    }
  });

  test(`scenario ${stack}: an existing config keeps its own checks, verification and guidance`, () => {
    const m = machine();
    try {
      const s = custom(m, stack);
      const { config, errors } = load(s);
      const c = CUSTOM[stack];
      assert.deepEqual(errors, []);
      assert.deepEqual(config.checks, { ...fixture(stack).checks, ...c.checks });
      assert.deepEqual(config.verification.map(({ name, paths, command, artifact }) => ({ name, paths, command, artifact })), [c.verification]);
      assert.equal(config.guidance, c.guidance);
      showsPortable(stack, config);
      assert.ok(!fs.existsSync(m.ghLog), "init called no gh");
    } finally {
      m.cleanup();
    }
  });
}

// ---- Experiments off -------------------------------------------------------------------------------------------

// Each experiment key with its off form, split by the file that holds the key. `expect` is the value that the resolved
// config must show. Most off values equal the schema default, so this check alone cannot tell a loaded variant from a
// dropped one: the load controls in the test (a non-default value for each file) do that. No prompt or policy reads
// these keys, so the byte-identical comparison records that they still have no effect. `testContainer` is off when it
// is absent: its base file is the variant, and the test checks that the key is absent there.
const OFF = [
  { key: "promptLayoutExperiment", repo: { promptLayoutExperiment: false }, expect: ["promptLayoutExperiment", false] },
  { key: "guidance", repo: { guidance: "" }, expect: ["guidance", ""] },
  { key: "testContainer", expect: ["testContainer", undefined] },
  { key: "schedule.jobs", settings: { schedule: { jobs: [] } }, expect: ["schedule.jobs", []] },
  { key: "followUps", settings: { followUps: { schedule: true } }, expect: ["followUps.schedule", true] },
  { key: "dispatch.backlog", profile: { dispatch: { backlog: { enabled: true, quotaPercent: 70, maxPerRun: null } } }, expect: ["dispatch.backlog.quotaPercent", 70] },
  { key: "dispatch.nonBlocking", settings: { dispatch: { nonBlocking: { enabled: false, waitMinutes: 15 } } }, expect: ["dispatch.nonBlocking.enabled", false] },
];
const merge = (a = {}, b = {}) => {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = v && typeof v === "object" && !Array.isArray(v) ? merge(a[k], v) : v;
  return out;
};
const dig = (o, p) => p.split(".").reduce((x, k) => x?.[k], o);

// The full load of one repository: a repository file, settings.yml and the selected machine profile.
function loadVariant(m, stack, { repo: repoPart, settings, profile } = {}) {
  const fix = fixture(stack);
  const root = m.dir();
  const file = path.join(root, REPO_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, YAML.stringify({ maintainers: ["alice"], commands: fix.commands, checks: fix.checks, labels: LABELS, ...repoPart }));
  fs.mkdirSync(path.join(m.env.APM_CONFIG_HOME, "profiles"), { recursive: true });
  fs.writeFileSync(path.join(m.env.APM_CONFIG_HOME, "settings.yml"), YAML.stringify({ profiles: { default: "default" }, ...settings }));
  fs.writeFileSync(path.join(m.env.APM_CONFIG_HOME, "profiles", "default.yml"), YAML.stringify(profile ?? {}));
  const { config, errors } = load(store(m, root));
  assert.deepEqual(errors, []);
  return config;
}

// The prompts (real text, every case) and the compiled policies (every role and provider) of a config, as one string.
function fingerprint(config) {
  const prompts = renderCases(CASES, withPromptDefaults(config), { neutral: false });
  const v = { ...vars, test: config.commands.test, setup: config.commands.setup };
  const policies = COMPILED_PROVIDERS.flatMap((p) => POLICY_ROLES.map((r) => compile(config, r, p, v)));
  return JSON.stringify({ prompts, policies, agy: agyKitSpec(config), profile: exampleProfile("claude", config) });
}

test("experiments off: each key, absent or off, gives the prompts and policies of the default config", () => {
  const m = machine();
  try {
    const stack = "stack-go";
    const base = loadVariant(m, stack);
    const want = fingerprint(base);
    assert.ok(want.length > 10_000, "the fingerprint holds real prompt and policy text");
    assert.equal(base.testContainer, undefined, "testContainer is off when it is absent");
    // Load controls: a non-default value in each file reaches the resolved config. The off values below equal the
    // defaults, so without these controls a wrong file or key in `loadVariant` would go unnoticed.
    const set = loadVariant(m, stack, {
      settings: { schedule: { jobs: ["report"] }, followUps: { schedule: false }, dispatch: { nonBlocking: { enabled: true } } },
      profile: { dispatch: { backlog: { quotaPercent: 50 } } },
    });
    assert.deepEqual(set.schedule.jobs, ["report"], "settings.yml is loaded: schedule.jobs");
    assert.equal(set.followUps.schedule, false, "settings.yml is loaded: followUps.schedule");
    assert.equal(set.dispatch.nonBlocking.enabled, true, "settings.yml is loaded: dispatch.nonBlocking.enabled");
    assert.equal(set.dispatch.backlog.quotaPercent, 50, "the machine profile is loaded: dispatch.backlog.quotaPercent");
    for (const { key, repo: r, settings, profile, expect } of OFF) {
      const unset = dig(set, expect[0]);
      if (r === undefined && (settings || profile)) assert.notDeepEqual(unset, expect[1], `${key}: the control differs from the off value`);
    }
    for (const { key, repo: r, settings, profile, expect } of OFF) {
      const config = loadVariant(m, stack, { repo: r, settings, profile });
      assert.deepEqual(dig(config, expect[0]), expect[1], `${key}: the explicit off value is loaded`);
      assert.equal(fingerprint(config), want, key);
    }
    // All keys off at once.
    const all = OFF.reduce((acc, o) => ({ repo: merge(acc.repo, o.repo), settings: merge(acc.settings, o.settings), profile: merge(acc.profile, o.profile) }), {});
    assert.equal(fingerprint(loadVariant(m, stack, all)), want, "all keys off");
    // The control: the comparison can fail. A non-empty guidance changes the prompts.
    const guided = loadVariant(m, stack, { repo: { guidance: "Keep answers short." } });
    assert.notEqual(fingerprint(guided), want, "a non-empty guidance changes the prompts");
    assert.ok(renderCases(CASES, withPromptDefaults(guided), { neutral: false }).some((t) => t.includes("Keep answers short.")));
  } finally {
    m.cleanup();
  }
});

// A file snapshot of a folder: every path with its content.
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, f.name);
      if (f.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = fs.readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
}

test("experiments off: the defaults schedule no job or follow-up, suspend nothing, call no gh and write no state file", async () => {
  const m = machine();
  try {
    const config = loadVariant(m, "stack-go");
    assert.deepEqual(config.schedule.jobs, []);
    assert.equal(config.followUps.schedule, true);
    assert.equal(config.dispatch.nonBlocking.enabled, false);
    const dir = m.dir("state");
    const state = filesState(dir);
    const calls = [];
    const gh = new Proxy({}, { get: (_, name) => () => { calls.push(String(name)); throw new Error(`gh.${String(name)} was called`); } });
    const engine = { dir, state, config, gh, github: gh, now: () => Date.parse("2026-12-31T09:00:00Z") };
    const before = snapshot(dir);
    assert.deepEqual(await scheduleStep(engine), []);
    assert.deepEqual(listFollowUps(state), []);
    const nb = await nonBlockingStep(engine);
    assert.deepEqual(nb, { suspendedRuns: [], suspendedBindings: [], resumedRuns: [], clearedRuns: [], clearedBindings: [] });
    assert.equal(state.doc("non-blocking").get(null), null, "no non-blocking document");
    assert.deepEqual(calls, []);
    assert.deepEqual(snapshot(dir), before, "the state folder holds the same files");
  } finally {
    m.cleanup();
  }
});
