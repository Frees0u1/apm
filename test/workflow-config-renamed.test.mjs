// A renamed config key (intake.language, dispatch.maxImplementers) loads with a warning and keeps its value; every
// surface shows the warning and goes on. The write paths still refuse the old key.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { panelSchema } from "../shared/panel.ts";
import { applyRenamedKeys, homeOf, kitDefaults, RENAMED_KEYS, validateValue } from "../shared/config-schema.mjs";
import { changeErrors } from "../shared/panel-settings.ts";
import { loadConfig, parseConfig } from "../workflow/lib/config.mjs";
import { configCheck, profileNew } from "../workflow/lib/config/commands.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { runDoctor } from "../workflow/lib/doctor.mjs";
import { buildHealth, configWarningsOf } from "../workflow/lib/engine/control.mjs";
import { panelState } from "../workflow/lib/engine/panel.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { loadRequestConfig, runRequestCli } from "../workflow/lib/request.mjs";
import { resolveWorkflow } from "../server/workflow.ts";
import { useLocalProfile } from "./profile-helper.mjs";

// The shared template of the previous release (v0.7.3), copied as it was: it still has intake.language.
const FIXTURE = fs.readFileSync(new URL("./fixtures/apm.example.v0.7.3.yml", import.meta.url), "utf8");
const TEMPLATE = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");

function repo(t, example = FIXTURE, profile = "dispatch:\n  provider: claude\n") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-renamed-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/octo/repo.git"], { cwd: dir });
  fs.mkdirSync(path.join(dir, ".github", "apm"), { recursive: true });
  const raw = YAML.parse(example);
  const shared = Object.fromEntries(Object.entries(raw).filter(([key]) => homeOf(key) === "repo"));
  fs.writeFileSync(path.join(dir, ".github", "apm", "config.yml"), YAML.stringify(shared));
  if (profile !== null) useLocalProfile(dir, { text: profile });
  return dir;
}

test("renamed keys: the table names both renames, and a config without them is returned as it is", () => {
  assert.deepEqual(RENAMED_KEYS, { "dispatch.maxImplementers": "dispatch.capacity.implementer", "intake.language": "submit.language" });
  const raw = { intake: { state: "Triage" } };
  const r = applyRenamedKeys(raw);
  assert.equal(r.raw, raw, "nothing to rename: the same object");
  assert.deepEqual([r.warnings, r.found], [[], []]);
});

test("renamed keys: a value moves to the new key, an empty intake.language is dropped, both set keeps the new key", () => {
  const moved = applyRenamedKeys({ intake: { state: "Triage", language: "zh-CN" }, dispatch: { maxImplementers: 2, provider: "claude" } });
  assert.deepEqual(moved.raw, { intake: { state: "Triage" }, submit: { language: "zh-CN" }, dispatch: { provider: "claude", capacity: { implementer: 2 } } });
  assert.deepEqual(moved.found, ["dispatch.maxImplementers", "intake.language"]);
  assert.equal(moved.warnings.length, 2);
  for (const w of moved.warnings) assert.match(w, /renamed to .*apm-flow migrate/);
  for (const empty of ["", null]) {
    const dropped = applyRenamedKeys({ intake: { language: empty } });
    assert.deepEqual(dropped.raw, {}, "the empty parent goes too");
    assert.match(dropped.warnings[0], /^intake\.language: renamed to submit\.language; its empty value is dropped and submit\.language keeps its default/);
  }
  const both = applyRenamedKeys({ intake: { language: "fr" }, submit: { language: "de" }, dispatch: { maxImplementers: 9, capacity: { implementer: 3 } } });
  assert.deepEqual([both.raw.submit.language, both.raw.dispatch.capacity.implementer], ["de", 3]);
  assert.equal(both.raw.intake, undefined);
  assert.equal(both.warnings.filter((w) => /is set too; .* wins .*apm-flow migrate/.test(w)).length, 2);
  assert.equal(applyRenamedKeys({ intake: { language: "fr" } }).raw.intake, undefined);
});

test("renamed keys: the v0.7.3 shared template loads with warnings only (AC-5)", () => {
  assert.equal(/^\s+language: ""/m.test(FIXTURE), true, "the fixture still has the old key");
  const r = parseConfig(FIXTURE.replace("[octocat]", "[alice]"));
  assert.deepEqual(r.errors, []);
  assert.equal(r.config.submit.language, "en", "the empty old value keeps the default");
  // The frozen template also names the state PendingDesign, which the kit now reads as DesignReview with a warning.
  assert.equal(r.warnings.length, 2);
  assert.match(r.warnings[0], /^intake\.language: renamed to submit\.language; .*apm-flow migrate/);
  assert.match(r.warnings[1], /^labels\[\d+\]: the state PendingDesign was renamed to DesignReview; .*apm-flow migrate/);
});

test("renamed keys: an unknown key is still a warning and a bad value on a renamed key is still an error (AC-6)", () => {
  const r = parseConfig(TEMPLATE.replace("submit:\n  language: en\n", "").replace("intake:\n", "intake:\n  language: English\n"));
  assert.deepEqual(r.errors, ["submit.language: a language tag such as en or zh-CN"]);
  const v = validateValue({ intake: { language: "en", colour: "red" }, dispatch: { maxImplementers: "two" } });
  assert.deepEqual(v.warnings.filter((w) => /unknown key/.test(w)), ["intake.colour: unknown key"]);
  assert.match(v.errors.join(), /^dispatch\.capacity\.implementer: a whole number/);
});

test("renamed keys: a bad value in the parent of the new key is not hidden by the rename (AC-6)", () => {
  for (const [input, parent, old] of [
    [{ dispatch: { maxImplementers: 3, capacity: 7 } }, "dispatch.capacity", "dispatch.maxImplementers"],
    [{ intake: { language: "zh-CN" }, submit: "en" }, "submit", "intake.language"],
  ]) {
    const r = applyRenamedKeys(input);
    assert.equal(r.raw, input, "nothing is moved");
    assert.deepEqual([r.warnings, r.found], [[], []]);
    const v = validateValue(input);
    assert.ok(v.errors.some((e) => e.startsWith(`${parent}:`)), `${parent} is reported: ${v.errors.join(" | ")}`);
    assert.ok(v.errors.some((e) => e.startsWith(`${old}: removed`)), `${old} is reported`);
  }
  assert.deepEqual(applyRenamedKeys({ dispatch: { maxImplementers: 3, capacity: null } }).raw, { dispatch: { capacity: { implementer: 3 } } }, "an empty capacity is no bad value");
});

test("renamed keys: profile new copies a template or profile that holds an old key (AC-3)", (t) => {
  const dir = repo(t, TEMPLATE);
  fs.mkdirSync(path.join(dir, ".github", "apm", "profiles"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".github", "apm", "profiles", "x.yml"), "dispatch:\n  provider: claude\n  maxImplementers: 2\n");
  const store = new ConfigStore({ root: dir, slug: "octo/repo", env: process.env });
  assert.throws(() => profileNew(store, "mine", { from: "repo:x", by: "alice" }), /kit template/);
  fs.writeFileSync(store.machineProfileFile("local"), "dispatch:\n  provider: claude\n  maxImplementers: 3\n");
  profileNew(store, "again", { from: "local", by: "alice" });
  assert.match(fs.readFileSync(store.machineProfileFile("again"), "utf8"), /maxImplementers: 3/);
  assert.throws(() => store.writeProfileText("fresh", "dispatch:\n  maxImplementers: 2\n", { by: "alice" }), /apm-flow migrate/, "a new text still cannot add the key");
});

test("renamed keys: loadConfig loads the fixture and a profile's old key, with the warnings on config.v2 (AC-1)", (t) => {
  const dir = repo(t, FIXTURE.replace("[octocat]", "[alice]"), "dispatch:\n  provider: claude\n  capacity:\n    verifier: 2\n");
  const c = loadConfig(dir);
  assert.equal(c.submit.language, "en");
  assert.ok(c.v2.warnings.some((w) => /^\.github\/apm\/config\.yml: intake\.language: renamed to submit\.language/.test(w)), "the file is named relative to the repository");
  assert.ok(c.v2.warnings.every((w) => !w.includes(dir)), "no local path in a warning");
  const store = new ConfigStore({ root: dir, slug: "octo/repo", env: process.env });
  // A profile written before the rename keeps its value over the repository's.
  fs.writeFileSync(store.machineProfileFile("default"), "dispatch:\n  provider: claude\n  maxImplementers: 2\n");
  const old = loadConfig(dir);
  assert.equal(old.dispatch.capacity.implementer, 2);
  assert.ok(old.v2.warnings.some((w) => /^profile default: dispatch\.maxImplementers: renamed to dispatch\.capacity\.implementer/.test(w)));
});

test("renamed keys: a profile write refuses a new old key and names the new one; a key the file has stays (AC-3)", (t) => {
  const dir = repo(t, TEMPLATE);
  const store = new ConfigStore({ root: dir, slug: "octo/repo", env: process.env });
  assert.throws(() => store.writeProfileText("q", "dispatch:\n  maxImplementers: 2\n", { by: "alice" }), /dispatch\.maxImplementers: removed; run `apm-flow migrate` to move it to dispatch\.capacity\.implementer/);
  assert.throws(() => store.editProfile("default", "intake.language", "en", { by: "alice" }), /submit\.language/);
  assert.throws(() => store.addRuntime({ kind: "override", key: "dispatch.maxImplementers", value: 1, reason: "x", by: "alice" }), /dispatch\.capacity\.implementer/);
  // The board's settings dialog refuses it too.
  assert.match(changeErrors("dispatch.maxImplementers", 2)[0], /apm-flow migrate.*dispatch\.capacity\.implementer/);
  assert.match(changeErrors("intake.language", "en")[0], /apm-flow migrate.*submit\.language/);
  // A profile that has the old key already can still change another key: the old key stays until apm-flow migrate.
  fs.writeFileSync(store.machineProfileFile("old"), "dispatch:\n  provider: claude\n  maxImplementers: 2\n");
  store.editMachineProfile("old", { "dispatch.provider": "codex" }, { by: "alice" });
  assert.match(fs.readFileSync(store.machineProfileFile("old"), "utf8"), /maxImplementers: 2/);
});

test("renamed keys: config check lists the warnings of the repository file and of every local profile, and exits 0 (AC-4)", (t) => {
  const dir = repo(t, FIXTURE.replace("[octocat]", "[alice]"));
  const store = new ConfigStore({ root: dir, slug: "octo/repo", env: process.env });
  fs.writeFileSync(store.machineProfileFile("default"), "dispatch:\n  provider: claude\n  maxImplementers: 2\n");
  const r = configCheck(store, { json: true, load: () => loadConfig(dir) });
  assert.equal(r.exit, 0, JSON.stringify(r.json.errors));
  assert.ok(r.json.warnings.some((w) => /^\.github\/apm\/config\.yml: intake\.language: renamed to submit\.language/.test(w)), r.json.warnings.join("\n"));
  assert.ok(r.json.warnings.some((w) => /^profile default: dispatch\.maxImplementers: renamed to dispatch\.capacity\.implementer/.test(w)), r.json.warnings.join("\n"));
  assert.match(configCheck(store, { load: () => loadConfig(dir) }).out, /^warning: .*intake\.language: renamed/m);
});

test("renamed keys: doctor shows the warning as a warn check and does not fail (AC-4)", (t) => {
  const dir = repo(t, FIXTURE.replace("[octocat]", "[alice]"));
  const probe = {
    run: (c) => (c === "git" ? { ok: true, out: "git version 2.45.0" } : c === "gh" ? { ok: true, out: "gh version 2.69.0" } : { ok: true, out: "1.0.0" }),
    which: () => "/usr/local/bin/x", whichAll: () => [], exists: () => false, read: () => null, listWorkflows: () => [],
  };
  const r = runDoctor({ cwd: dir, offline: true, probe });
  const warn = r.find((x) => x.id === "config.warn");
  assert.ok(warn, "a config.warn check");
  assert.deepEqual([warn.ok, warn.level], [false, "warn"]);
  assert.match(warn.detail, /intake\.language: renamed to submit\.language/);
  assert.equal(warn.fix, "run apm-flow migrate");
  assert.equal(r.find((x) => x.id === "config").ok, true, "the config check itself passes");
});

test("renamed keys: apm-flow request prints the warning on stderr and goes on (AC-4)", (t) => {
  const dir = repo(t, FIXTURE.replace("[octocat]", "[alice]"), null);
  const cfg = loadRequestConfig(dir, process.env);
  assert.ok(cfg.v2.warnings.some((w) => /intake\.language: renamed to submit\.language/.test(w)), "the parseConfig fallback keeps the warnings");
  const warned = [];
  const out = [];
  const none = () => [];
  const code = runRequestCli({
    sub: "check", rootFor: () => dir, kit: { packageRoot: PACKAGE_ROOT, version: "0" }, flag: (f) => f === "--json", option: (_n, d) => d, options: none, positional: none,
    fail: (m) => { throw new Error(m); }, makeGh: () => ({}), repoSlug: () => "octo/repo", log: (m) => out.push(m), warn: (m) => warned.push(m), cwd: dir, env: process.env,
  });
  assert.equal(typeof code, "number");
  assert.equal(warned.length, 2, "the renamed state PendingDesign adds a second warning");
  assert.match(warned[0], /^apm-flow request check: config warning: .*intake\.language: renamed to submit\.language/);
  assert.doesNotThrow(() => JSON.parse(out.join("\n")), "stdout stays one JSON document");
});

test("renamed keys: the engine health carries the warnings only when there are some (AC-4)", () => {
  const base = { host: "h", ended: 2000, started: 1000, errors: [], runs: {}, snapshotAt: null, intervalSeconds: 30 };
  assert.equal("configWarnings" in buildHealth(base), false, "a clean tick keeps its health as it was");
  const config = { v2: { warnings: ["intake.language: renamed to submit.language; run `apm-flow migrate`", "recorded commit abc cannot be read", "intake.language: renamed to submit.language; run `apm-flow migrate`"] } };
  assert.deepEqual(configWarningsOf(config), ["intake.language: renamed to submit.language; run `apm-flow migrate`"]);
  assert.deepEqual(configWarningsOf({}), []);
  assert.deepEqual(buildHealth({ ...base, configWarnings: configWarningsOf(config) }).configWarnings, configWarningsOf(config));
  assert.equal(buildHealth({ ...base, configWarnings: configWarningsOf(config) }).error, null, "a warning is no error");
});

test("renamed keys: the panel lists the config warning as a warn entry in preflight (AC-4)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-renamed-panel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = { ...kitDefaults(), root: dir };
  Object.defineProperty(config, "v2", { value: { warnings: ["dispatch.maxImplementers: renamed to dispatch.capacity.implementer; run `apm-flow migrate`"] }, enumerable: false });
  const p = panelState({ config, dir, now: Date.parse("2026-12-26T10:00:00Z") });
  const entry = p.preflight.failed.find((x) => x.id === "config.warn");
  assert.deepEqual([entry.level, entry.fix], ["warn", "run apm-flow migrate"]);
  assert.match(entry.detail, /dispatch\.maxImplementers: renamed/);
  assert.doesNotThrow(() => panelSchema.shape.preflight.parse(p.preflight));
  const clean = panelState({ config: { ...kitDefaults(), root: dir }, dir, now: Date.parse("2026-12-26T10:00:00Z") });
  assert.equal(clean.preflight, null, "no warning, no cached preflight: nothing to show");
});

test("renamed keys: the board reads the old key like the CLI and returns the warning (AC-4)", () => {
  const text = FIXTURE.replace("[octocat]", "[alice]").replace('language: ""', "language: zh-CN");
  const r = resolveWorkflow(text);
  assert.equal(r.error, null);
  assert.match(r.warning, /intake\.language: renamed to submit\.language; .*apm-flow migrate/);
  assert.equal(r.workflow.submit.language, "zh-CN");
  assert.equal(resolveWorkflow(FIXTURE).workflow.submit.language, "en", "an empty old value keeps the default");
  assert.equal(resolveWorkflow(TEMPLATE).warning, null);
  assert.equal(resolveWorkflow(null).warning, null);
  const cap = resolveWorkflow(TEMPLATE.replace("capacity:\n    implementer: 5\n", "maxImplementers: 3\n"));
  assert.equal(cap.error, null, "the board does not read the cap, and the old key does not make it an error");
});
