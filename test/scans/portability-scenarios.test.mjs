// Portability scenarios (dev only): the kit runs for repositories that are not this one (Go, Java and Python), and an
// experiment key that the user did not select changes no prompt and no policy and starts no work.
// The fixtures hold files only: no toolchain runs, no port, socket or network call. The scan helpers are in
// portability-scan.mjs. Coverage and limits: docs/skill-kit-maintenance.md, section "Portability checks".

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before, mock } from "node:test";
import YAML from "yaml";
import { listFollowUps, scheduleStep } from "../../workflow/lib/engine/follow-ups.mjs";
import { nonBlockingStep } from "../../workflow/lib/engine/non-blocking.mjs";
import { filesState } from "../../workflow/lib/engine/state/index.mjs";
import { agyKitSpec, compile, COMPILED_PROVIDERS, exampleProfile, policyProblems, POLICY_ROLES } from "../../workflow/lib/policy.mjs";
import { ALLOW, renderCases, run, scanPrompts, tokens, withPromptDefaults } from "./portability-scan.mjs";
import { CASES, LABELS, REPO_FILE, cleanInit, fingerprint, fixture, init, load, loadVariant, machine, migrateApply, register, repo, snapshot, store, upgrade, vars } from "./scenario-helpers.mjs";

const STACKS = ["stack-go", "stack-java", "stack-python"];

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

// `machine`, `repo`, `init`, `store`, `load`, `loadVariant`, `fingerprint`, `snapshot`, `cleanInit` (a clean `apm-flow
// init`) and `upgrade` (the v0.7.3 template with migrate) come from scenario-helpers.mjs.

// ---- The three scenarios ---------------------------------------------------------------------------------------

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
  { key: "handoverRulesExperiment", repo: { handoverRulesExperiment: false }, expect: ["handoverRulesExperiment", false] },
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
