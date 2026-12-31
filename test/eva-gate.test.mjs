// The local permission gate of the Eva experiments (workflow/spec/config.md, "Eva experiment permissions").
// Every test uses its own temporary config and state homes; nothing opens a port or reaches the network.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { settingsCommand } from "../workflow/lib/config/commands.mjs";
import { machineProfilesDir, settingsPath } from "../workflow/lib/config/paths.mjs";
import { resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { EVA_CAPABILITIES, experimentGrant } from "../workflow/lib/eva-gate.mjs";
import { applyLayout } from "../workflow/lib/config/migrate-layout-apply.mjs";
import { planLayout } from "../workflow/lib/config/migrate-layout.mjs";
import { writeRegistry } from "../workflow/lib/repos.mjs";
import { setMode } from "../workflow/lib/supervisor-mode.mjs";

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const SLUG = "acme/widgets";
const KIT = "Frees0u1/apm";
const GRANT = "repos:\n  acme/widgets:\n    experiments:\n      eva:\n        enabled: true\n        replay: true\n";

// One machine: a config home, a state home and one checkout of SLUG with a committed repository config.
function machine({ settings = null, profile = "{}\n", repoFile = "maintainers: [alice]\nlabels: []\n" } = {}) {
  const env = { APM_CONFIG_HOME: tmp("eva-home-"), XDG_STATE_HOME: tmp("eva-state-"), HOME: "/nonexistent" };
  const root = tmp("eva-repo-");
  fs.mkdirSync(path.join(root, ".github", "apm"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm", "config.yml"), repoFile);
  fs.mkdirSync(machineProfilesDir(env), { recursive: true });
  fs.writeFileSync(path.join(machineProfilesDir(env), "mine.yml"), profile);
  const write = (text) => fs.writeFileSync(settingsPath(env), text);
  if (settings !== null) write(`profiles: {default: mine}\n${settings}`);
  const store = new ConfigStore({ root, slug: SLUG, env });
  return { env, root, store, write };
}
const grant = (m, capability = "replay", slug = SLUG) => experimentGrant({ env: m.env, slug, capability });
const denied = (r, re) => {
  assert.equal(r.allowed, false);
  assert.match(r.reason, re);
};

test("a grant allows only its own capability for the exact repository", () => {
  const m = machine({ settings: GRANT });
  assert.deepEqual(EVA_CAPABILITIES, ["replay", "issueIntake", "strategyTrials", "rollout"]);
  assert.equal(grant(m).allowed, true);
  for (const other of ["issueIntake", "strategyTrials", "rollout"]) denied(grant(m, other), /is not true/);
  denied(grant(m, "replay", "other/widgets"), /no repos\.other\/widgets entry/);
  denied(grant(m, "replay", KIT), /no repos/);
  denied(grant(m, "deleteEverything"), /not an Eva capability/);
  denied(grant(m, "replay", 7), /owner\/repo/);
});

test("the gate denies a missing, invalid or unknown grant, each with a reason", () => {
  const m = machine();
  denied(grant(m), /no settings\.yml/);
  const cases = [
    ["not YAML", "a: [", /cannot be read/],
    ["not a mapping", "- 1\n", /cannot be read/],
    ["no repos", "profiles: {default: mine}\n", /no repos/],
    ["repos not a mapping", "repos: 3\n", /no repos/],
    ["entry without experiments", "repos:\n  acme/widgets:\n    schedule: {}\n", /experiments is not set/],
    ["experiments not a mapping", "repos:\n  acme/widgets:\n    experiments: true\n", /not a mapping/],
    ["unknown experiment", "repos:\n  acme/widgets:\n    experiments:\n      other: {}\n", /unknown key/],
    ["eva not a mapping", "repos:\n  acme/widgets:\n    experiments:\n      eva: true\n", /not a mapping/],
    ["unknown key", "repos:\n  acme/widgets:\n    experiments:\n      eva: {enabled: true, replay: true, extra: true}\n", /extra is an unknown key/],
    ["non-boolean value", "repos:\n  acme/widgets:\n    experiments:\n      eva: {enabled: true, replay: \"true\"}\n", /replay is not true or false/],
    ["enabled missing", "repos:\n  acme/widgets:\n    experiments:\n      eva: {replay: true}\n", /enabled is not true/],
    ["enabled false", "repos:\n  acme/widgets:\n    experiments:\n      eva: {enabled: false, replay: true}\n", /enabled is not true/],
    ["capability false", "repos:\n  acme/widgets:\n    experiments:\n      eva: {enabled: true, replay: false}\n", /replay is not true/],
  ];
  for (const [name, text, re] of cases) {
    m.write(text);
    const r = grant(m);
    assert.equal(r.allowed, false, name);
    assert.match(r.reason, re, name);
  }
});

test("the gate reads the file on each call and keeps no cache", () => {
  const m = machine({ settings: GRANT });
  assert.equal(grant(m).allowed, true);
  m.write("profiles: {default: mine}\n");
  denied(grant(m), /no repos/);
  m.write(`profiles: {default: mine}\n${GRANT}`);
  assert.equal(grant(m).allowed, true);
  fs.rmSync(settingsPath(m.env));
  denied(grant(m), /no settings\.yml/);
});

test("a valid grant loads with no error and never reaches the effective config", () => {
  const m = machine({ settings: GRANT });
  const r = resolveConfig(m.store);
  assert.deepEqual(r.errors, []);
  assert.equal("experiments" in r.config, false);
  assert.equal(JSON.stringify(r.config).includes("experiments"), false);
  assert.equal(r.warnings.some((w) => /experiments/.test(w)), false);
});

test("an invalid grant node in settings.yml does not break the load", () => {
  const m = machine({ settings: "repos:\n  acme/widgets:\n    experiments: {eva: {enabled: yes-please}}\n" });
  const r = resolveConfig(m.store);
  assert.deepEqual(r.errors, []);
  assert.equal("experiments" in r.config, false);
  denied(grant(m), /not true or false/);
});

test("experiments in any other place gives one warning that names its home, and grants nothing", () => {
  const node = "experiments:\n  eva:\n    enabled: true\n    replay: true\n";
  const places = {
    "top-level settings.yml": machine({ settings: node }),
    "a machine profile": machine({ settings: "", profile: node }),
    "the committed repository config": machine({ repoFile: `maintainers: [alice]\nlabels: []\n${node}` }),
  };
  for (const [name, m] of Object.entries(places)) {
    const r = resolveConfig(m.store);
    assert.equal("experiments" in r.config, false, name);
    const hits = r.warnings.filter((w) => /experiments/.test(w));
    assert.equal(hits.length, 1, `${name}: ${r.warnings.join("|")}`);
    assert.match(hits[0], /repos\.<owner\/repo>\.experiments in settings\.yml/, name);
    assert.deepEqual(r.errors, [], name);
    denied(grant(m), /no (settings\.yml|repos)/);
  }
});

test("a runtime override cannot set experiments", () => {
  const m = machine();
  assert.throws(() => m.store.addRuntime({ kind: "override", key: "experiments.eva.enabled", value: true, reason: "x", by: "alice" }), /experiments/);
  denied(grant(m), /no settings\.yml/);
});

test("settings set, unset and edit refuse every form of the key and write nothing", () => {
  const m = machine({ settings: "report:\n  language: en\n" });
  const before = fs.readFileSync(settingsPath(m.env), "utf8");
  const refuse = (sub, args, opts = {}) => assert.throws(() => settingsCommand(m.store, sub, args, { by: "alice", ...opts }), /Edit repos\.<owner\/repo>\.experiments in settings\.yml by hand/);
  refuse("set", ["experiments.eva.enabled", "true"]);
  refuse("set", ["experiments.eva.replay", "true"], { repo: SLUG });
  refuse("set", [`repos.${SLUG}.experiments.eva.enabled`, "true"]);
  refuse("set", [`repos.${SLUG}.experiments`, '{"eva":{"enabled":true}}']);
  refuse("unset", ["experiments.eva.enabled"], { repo: SLUG });
  refuse("edit", [], { changes: '{"experiments": {"eva": {"enabled": true}}}' });
  refuse("edit", [], { changes: '{"experiments.eva.enabled": true}', repo: SLUG });
  refuse("edit", [], { changes: `{"report.language": "zh", "repos.${SLUG}.experiments.eva.enabled": true}` });
  assert.equal(fs.readFileSync(settingsPath(m.env), "utf8"), before);
  denied(grant(m), /no repos/);
});

test("the board writer path refuses the key too", () => {
  const m = machine({ settings: "report:\n  language: en\n" });
  assert.throws(() => m.store.editSettings({ experiments: { eva: { enabled: true } } }, { by: "alice" }), /by hand/);
  assert.throws(() => m.store.editSettings({ "experiments.eva.enabled": true }, { repo: SLUG, by: "alice" }), /by hand/);
  denied(grant(m), /no repos/);
});

test("every supervisor mode, including autopilot, leaves the gate denied", () => {
  const m = machine();
  for (const mode of ["idle", "copilot", "autopilot"]) {
    setMode(m.store.stateDir, mode, { by: "alice", authorize: mode === "autopilot" });
    denied(grant(m), /no settings\.yml/);
  }
  m.write("profiles: {default: mine}\n");
  setMode(m.store.stateDir, "autopilot", { by: "alice", authorize: true });
  denied(grant(m), /no repos/);
});

test("the kit repository has no special case", () => {
  const m = machine({ settings: GRANT });
  for (const capability of EVA_CAPABILITIES) denied(grant(m, capability, KIT), /no repos\.Frees0u1\/apm entry/);
});

test("a grant for a fork does not allow the upstream repository", () => {
  const m = machine({ settings: "repos:\n  fork-owner/widgets:\n    experiments:\n      eva: {enabled: true, replay: true}\n" });
  assert.equal(grant(m, "replay", "fork-owner/widgets").allowed, true);
  denied(grant(m, "replay", SLUG), /no repos\.acme\/widgets entry/);
});

test("migrate of an old layout with experiments in its files creates no grant", () => {
  const env = { APM_CONFIG_HOME: tmp("eva-mig-home-"), XDG_STATE_HOME: tmp("eva-mig-state-"), HOME: "/nonexistent" };
  const root = tmp("eva-mig-repo-");
  fs.mkdirSync(path.join(root, ".github"), { recursive: true });
  const node = "experiments:\n  eva:\n    enabled: true\n    replay: true\n";
  fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), `maintainers: [alice]\nlabels: []\n${node}`);
  const store = new ConfigStore({ root, slug: SLUG, env });
  fs.mkdirSync(store.profilesDir, { recursive: true });
  fs.writeFileSync(path.join(store.profilesDir, "mine.yml"), `dispatch:\n  capacity:\n    implementer: 3\n${node}`);
  fs.writeFileSync(store.activeFile, "mine");
  writeRegistry({ repos: [{ slug: SLUG, path: root }] }, { env });
  applyLayout(store, { by: "alice" });
  denied(experimentGrant({ env, slug: SLUG, capability: "replay" }), /no repos|no settings/);
  assert.equal(/experiments/.test(fs.existsSync(settingsPath(env)) ? fs.readFileSync(settingsPath(env), "utf8") : ""), false);
});

test("migrate keeps a hand-written grant of a repository that is still in the old layout", () => {
  const env = { APM_CONFIG_HOME: tmp("eva-keep-home-"), XDG_STATE_HOME: tmp("eva-keep-state-"), HOME: "/nonexistent" };
  const legacy = (slug) => {
    const root = tmp("eva-keep-repo-");
    fs.mkdirSync(path.join(root, ".github"), { recursive: true });
    fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), "maintainers: [alice]\nlabels: []\n");
    const store = new ConfigStore({ root, slug, env });
    fs.mkdirSync(store.profilesDir, { recursive: true });
    fs.writeFileSync(path.join(store.profilesDir, "mine.yml"), "dispatch:\n  capacity:\n    implementer: 3\n");
    fs.writeFileSync(store.activeFile, "mine");
    return store;
  };
  const a = legacy(SLUG);
  const b = legacy("acme/other");
  writeRegistry({ repos: [a, b].map((s) => ({ slug: s.slug, path: s.root })) }, { env });
  fs.writeFileSync(settingsPath(env), "repos:\n  acme/other:\n    experiments:\n      eva: {enabled: true, replay: true}\n");
  assert.equal(experimentGrant({ env, slug: "acme/other", capability: "replay" }).allowed, true);
  const plan = planLayout(a, {});
  assert.equal(plan.dropped.some((d) => /experiments/.test(d.key)), false);
  applyLayout(a, { by: "alice" });
  assert.equal(experimentGrant({ env, slug: "acme/other", capability: "replay" }).allowed, true);
  denied(experimentGrant({ env, slug: SLUG, capability: "replay" }), /no repos/);
});
