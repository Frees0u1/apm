// `config explain`, `config --sources`, `config check` and the doctor config checks name the home, the selection and
// the old locations (sections P5, P6 and P8 of workflow/spec/config.md). Temporary config homes only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { configCheck, configExplain, configSources } from "../workflow/lib/config/commands.mjs";
import { machineProfilesDir, settingsPath } from "../workflow/lib/config/paths.mjs";
import { clearResolvedConfig } from "../workflow/lib/config/resolve.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { runDoctor } from "../workflow/lib/doctor.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { homeOf } from "../shared/config-schema.mjs";
import YAML from "yaml";
import { useLocalProfile } from "./profile-helper.mjs";

test("zone source follows the setting even when it equals the host zone", () => {
  const m = setup();
  const key = "report.timeZone";
  const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
  for (const value of [undefined, "bad", host, "Asia/Shanghai"]) {
    if (value) m.settings(`report: {timeZone: "${value}"}\n`);
    const layer = value && value !== "bad" ? "settings" : "host-zone";
    const expected = layer === "host-zone" ? host : value;
    const sources = configSources(m.store, { json: true }).json;
    const explain = configExplain(m.store, key, { json: true }).json;
    assert.equal(sources.sources[key].layer, layer);
    assert.equal(sources.config.report.timeZone, expected);
    assert.equal(explain.chain.at(-1).layer, layer);
    assert.equal(explain.value, expected);
    if (layer === "host-zone") {
      assert.equal(explain.source.layer, layer);
      const output = configExplain(m.store, key).out;
      assert.match(output, /host time zone/);
      assert.doesNotMatch(output, /kit default|preferences.json/);
    }
    for (const out of [configSources(m.store).out, configExplain(m.store, key).out]) {
      assert.ok(out.includes(expected) && out.includes(layer));
      if (value === "bad") assert.match(out, /warning: .*report.timeZone/);
    }
  }
});

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const REPO_FILE = "maintainers: [alice]\nlabels: []\nsubmit:\n  language: en\n";
const SLUG = "acme/widgets";

function setup({ repoFile = REPO_FILE, repoPath = ".github/apm/config.yml" } = {}) {
  clearResolvedConfig();
  const env = { APM_CONFIG_HOME: tmp("apm-ex-home-"), XDG_STATE_HOME: tmp("apm-ex-state-"), HOME: "/nonexistent" };
  const root = tmp("apm-ex-repo-");
  fs.mkdirSync(path.join(root, path.dirname(repoPath)), { recursive: true });
  fs.writeFileSync(path.join(root, repoPath), repoFile);
  const store = new ConfigStore({ root, slug: SLUG, env });
  const settings = (text) => fs.writeFileSync(settingsPath(env), text);
  const profile = (name, text) => {
    fs.mkdirSync(machineProfilesDir(env), { recursive: true });
    fs.writeFileSync(path.join(machineProfilesDir(env), `${name}.yml`), text);
  };
  return { env, root, store, settings, profile };
}
const text = (r) => r.out;

test("explain: one key of each home in the machine layout, text and JSON", () => {
  const m = setup();
  m.settings("report:\n  language: zh-CN\nprofiles:\n  default: top3\n");
  m.profile("top3", "dispatch:\n  capacity:\n    implementer: 2\n");
  const profileKey = configExplain(m.store, "dispatch.capacity.implementer");
  assert.match(text(profileKey), /^dispatch\.capacity\.implementer = 2\n {2}home: {5}profile top3 \(.*top3\.yml\), selected by settings\.yml profiles\.default, set to 2\n {2}override: none/);
  const settingsKey = configExplain(m.store, "report.language");
  assert.match(text(settingsKey), /home: {5}settings\.yml \(.*settings\.yml\), set to "zh-CN"/);
  const repoKey = configExplain(m.store, "submit.language");
  assert.match(text(repoKey), /home: {5}\.github\/apm\/config\.yml, set to "en"/);
  const unset = configExplain(m.store, "dispatch.capacity.planner");
  assert.match(text(unset), /home: {5}profile top3 .*not set: kit default/);
  assert.match(text(unset), /layers: kit -> repo -> settings -> settings:<owner\/repo> -> profile:<name> -> override/);

  // JSON: every field, and the old fields stay.
  const { json } = configExplain(m.store, "dispatch.capacity.implementer", { json: true });
  assert.equal(json.key, "dispatch.capacity.implementer");
  assert.equal(json.value, 2);
  assert.equal(json.override, null);
  assert.equal(json.source, null);
  assert.deepEqual(json.home, { layer: "profile", set: true, value: 2, file: path.join(machineProfilesDir(m.env), "top3.yml"), profile: "top3", selectedBy: "profiles.default" });
  assert.deepEqual(json.chain.map((s) => s.layer), ["kit", "profile"]);
  assert.equal(json.chain.at(-1).selectedBy, "profiles.default");
  assert.equal(json.leaves, undefined);
});

test("explain: the repos section of settings.yml and a recorded runtime override", () => {
  const m = setup();
  m.settings("identity: human\nprofiles:\n  default: top3\nrepos:\n  acme/widgets:\n    identity: app\n");
  m.profile("top3", "{}\n");
  m.store.addRuntime({ kind: "override", key: "report.language", value: "en", reason: "demo", by: "alice" });
  const own = configExplain(m.store, "identity");
  assert.match(text(own), /home: {5}settings\.yml \(.*\), section repos\.acme\/widgets, set to "app"/);
  const over = configExplain(m.store, "report.language", { json: true }).json;
  assert.equal(over.value, "en");
  assert.equal(over.override.value, "en");
  assert.equal(over.override.by, "alice");
  assert.equal(over.override.reason, "demo");
  assert.match(over.override.id, /\S/);
  assert.equal(over.home.set, false);
  assert.match(text(configExplain(m.store, "report.language")), /override: \S+ = "en", by alice: "demo"/);
});

test("explain: a parent key lists the home of each leaf; chain and leaves stay", () => {
  const m = setup();
  m.settings("profiles:\n  default: top3\n");
  m.profile("top3", "dispatch:\n  capacity:\n    implementer: 2\n");
  const { json } = configExplain(m.store, "dispatch.capacity", { json: true });
  assert.equal(json.home, null);
  assert.ok(json.leaves["dispatch.capacity.implementer"]);
  assert.equal(json.homes["dispatch.capacity.implementer"].home.layer, "profile");
  const out = text(configExplain(m.store, "dispatch.capacity"));
  assert.match(out, / dispatch\.capacity\.implementer\n {3}home: {5}profile top3/);
});

test("explain: the old layout names the layer that applies, with a source line", () => {
  const m = setup({ repoFile: `${REPO_FILE}report:\n  language: ja\n`, repoPath: ".github/apm.example.yml" });
  fs.mkdirSync(m.store.profilesDir, { recursive: true });
  fs.writeFileSync(m.store.activeFile, "mine\n");
  fs.writeFileSync(path.join(m.store.profilesDir, "mine.yml"), "identity: app\ndispatch:\n  capacity:\n    implementer: 4\n");
  // W7: a key of the old repository file whose home is settings.yml. W5: a key of the old profile with another home.
  const lang = configExplain(m.store, "report.language", { json: true }).json;
  assert.equal(lang.home.layer, "settings");
  assert.equal(lang.home.read, undefined, "the old layout reads report.language from settings.yml");
  assert.equal(lang.home.set, false);
  assert.deepEqual(lang.source, { layer: "repo", file: ".github/apm.example.yml" });
  assert.match(text(configExplain(m.store, "report.language")), /source: {3}repo \(\.github\/apm\.example\.yml\), not the home of this key/);
  const id = configExplain(m.store, "identity", { json: true }).json;
  assert.equal(id.source.layer, "profile:mine");
  assert.equal(id.source.file, path.join(m.store.profilesDir, "mine.yml"));
  const cap = configExplain(m.store, "dispatch.capacity.implementer", { json: true }).json;
  assert.equal(cap.home.selectedBy, "active");
  assert.equal(cap.source, null);
  assert.match(text(configExplain(m.store, "dispatch.capacity.implementer")), /selected by the active file/);
  assert.match(text(configExplain(m.store, "dispatch.capacity.implementer")), /layers: kit -> repo -> host -> profile -> runtime/);
});

test("explain: the host layer is a source line, the old home of report.language", () => {
  const m = setup({ repoPath: ".github/apm.example.yml" });
  fs.mkdirSync(m.store.profilesDir, { recursive: true });
  fs.writeFileSync(m.store.activeFile, "mine\n");
  fs.writeFileSync(path.join(m.store.profilesDir, "mine.yml"), "{}\n");
  fs.writeFileSync(path.join(m.env.APM_CONFIG_HOME, "preferences.json"), JSON.stringify({ language: "ja" }));
  const lang = configExplain(m.store, "report.language", { json: true }).json;
  assert.equal(lang.value, "ja");
  assert.equal(lang.source.layer, "host");
});

test("explain: old layout, no preferences.json, report.language in settings.yml is the settings home", () => {
  const m = setup({ repoPath: ".github/apm.example.yml" });
  fs.mkdirSync(m.store.profilesDir, { recursive: true });
  fs.writeFileSync(m.store.activeFile, "mine\n");
  fs.writeFileSync(path.join(m.store.profilesDir, "mine.yml"), "{}\n");
  m.settings("report:\n  language: ja\n");
  const { json } = configExplain(m.store, "report.language", { json: true });
  assert.equal(json.value, "ja");
  assert.equal(json.home.set, true);
  assert.equal(json.home.value, "ja");
  assert.equal(json.home.read, undefined);
  assert.equal(json.source, null);
  const out = text(configExplain(m.store, "report.language"));
  assert.doesNotMatch(out, /not read in the old layout|not the home|not set/);
  // Another settings key is still not read in the old layout.
  assert.equal(configExplain(m.store, "identity", { json: true }).json.home.read, false);
});

test("sources: badges for settings, settings:<repo> and profile, and the selection", () => {
  const m = setup();
  m.settings("identity: human\nprofiles:\n  default: top3\nrepos:\n  acme/widgets:\n    appSlug: bot\n");
  m.profile("top3", "dispatch:\n  capacity:\n    implementer: 2\n");
  const r = configSources(m.store);
  assert.match(r.out, /^# profile: top3, selected by settings\.yml profiles\.default; layout machine; revision \w+/);
  const row = (k) => r.out.split("\n").find((l) => l.startsWith(`${k} `));
  assert.match(row("identity"), /\bsettings$/);
  assert.match(row("appSlug"), /settings:acme\/widgets$/);
  assert.match(row("dispatch.capacity.implementer"), /profile:top3$/);
  assert.match(row("submit.language"), /repo$/);
  const { json } = configSources(m.store, { json: true });
  assert.deepEqual(json.selection, { name: "top3", layout: "machine", selectedBy: "profiles.default" });
  assert.deepEqual(json.profile, { name: "top3" });
  assert.equal(json.sources.appSlug.layer, "settings");
  assert.equal(json.sources.appSlug.repo, "acme/widgets");
  assert.equal(json.sources["dispatch.capacity.implementer"].profile, "top3");
  assert.ok("revision" in json && "config" in json && "warnings" in json && "errors" in json);

  fs.mkdirSync(m.store.profilesDir, { recursive: true });
  fs.writeFileSync(m.store.activeFile, "top3\n");
  fs.writeFileSync(path.join(m.store.profilesDir, "top3.yml"), "{}\n");
  assert.match(configSources(m.store).out, /^# profile: top3, selected by the active file; layout legacy/);
});

test("check: a misplaced key in a machine profile, and a selected profile with no file", () => {
  const m = setup();
  m.settings("profiles:\n  default: gone\n");
  m.profile("other", "identity: app\n");
  const r = configCheck(m.store);
  assert.equal(r.exit, 1);
  assert.match(r.out, /error: profile other: identity has its home in settings\.yml/);
  assert.match(r.out, /error: profile "gone" has no file at .*profiles\/gone\.yml.*profile use.* profiles\.repos\.acme\/widgets or profiles\.default in settings\.yml/);
  // A bad settings.yml is an error too, and the profiles that this repository does not select are still checked.
  m.settings("identity: robot\nprofiles:\n  default: other\n");
  assert.match(configCheck(m.store).out, /error: settings\.yml: .*identity/);
  // Everything valid.
  m.settings("profiles:\n  default: fine\n");
  fs.rmSync(path.join(machineProfilesDir(m.env), "other.yml"));
  m.profile("fine", "dispatch:\n  capacity:\n    implementer: 2\n");
  assert.equal(configCheck(m.store).exit, 0);
});

test("explain: a selected name that is no profile name still explains, with no file", () => {
  const m = setup();
  m.settings("profiles:\n  default: bad name!\n");
  const { json } = configExplain(m.store, "dispatch.capacity.implementer", { json: true });
  assert.equal(json.home.file, null);
  assert.equal(json.home.profile, "bad name!");
  assert.match(text(configExplain(m.store, "dispatch.capacity.implementer")), /home: {5}a machine profile, and none is selected/);
});

test("check: the old layout keeps its checks", () => {
  const m = setup({ repoPath: ".github/apm.example.yml" });
  fs.mkdirSync(m.store.profilesDir, { recursive: true });
  fs.writeFileSync(m.store.activeFile, "missing\n");
  const r = configCheck(m.store);
  assert.equal(r.exit, 1);
  assert.match(r.out, /active profile "missing" does not exist/);
});

// --- doctor
// The doctor loads the whole config, which needs the state labels: the keys of the kit template that have the home `repo`.
const TEMPLATE = YAML.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]"));
const DOCTOR_FILE = YAML.stringify(Object.fromEntries(Object.entries(TEMPLATE).filter(([k]) => homeOf(k) === "repo")));
const probe = {
  run: (c) => (c === "git" ? { ok: true, out: "git version 2.45.0" } : c === "gh" ? { ok: true, out: "gh version 2.69.0" } : { ok: true, out: "1.0.0" }),
  which: () => "/usr/local/bin/x", whichAll: () => [], exists: () => false, read: () => null, listWorkflows: () => [],
};
function gitRepo(t, repoPath, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-ex-doctor-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/octo/doc.git"], { cwd: dir });
  fs.mkdirSync(path.join(dir, path.dirname(repoPath)), { recursive: true });
  fs.writeFileSync(path.join(dir, repoPath), text);
  return dir;
}

test("doctor: a machine-layout repository names settings.yml and the selected profile, and has no config.layout", (t) => {
  const home = process.env.APM_CONFIG_HOME;
  fs.mkdirSync(path.join(home, "profiles"), { recursive: true });
  fs.writeFileSync(path.join(home, "settings.yml"), "profiles:\n  repos:\n    octo/doc: top3\n");
  fs.writeFileSync(path.join(home, "profiles", "top3.yml"), "dispatch:\n  capacity:\n    implementer: 2\n");
  t.after(() => fs.rmSync(path.join(home, "settings.yml"), { force: true }));
  t.after(() => fs.rmSync(path.join(home, "profiles", "top3.yml"), { force: true }));
  const dir = gitRepo(t, ".github/apm/config.yml", DOCTOR_FILE);
  const r = runDoctor({ cwd: dir, offline: true, probe });
  const line = r.find((x) => x.id === "config");
  assert.equal(line.ok, true, line.detail);
  assert.match(line.detail, /^\.github\/apm\/config\.yml \(working tree\) \+ settings\.yml \(.*settings\.yml\) \+ profile top3 \(.*top3\.yml, selected by settings\.yml profiles\.repos\.octo\/doc\) valid$/);
  assert.equal(r.find((x) => x.id === "config.layout"), undefined);
});

test("doctor: an old-layout repository lists each old location once, in config.layout only", (t) => {
  const dir = gitRepo(t, ".github/apm.example.yml", DOCTOR_FILE);
  useLocalProfile(dir, { text: "dispatch:\n  provider: claude\n" });
  const r = runDoctor({ cwd: dir, offline: true, probe });
  const layout = r.find((x) => x.id === "config.layout");
  assert.ok(layout, "a config.layout check");
  assert.deepEqual([layout.ok, layout.level], [false, "warn"]);
  assert.match(layout.fix, /apm-flow migrate/);
  const count = (re) => (layout.detail.match(re) ?? []).length;
  assert.equal(count(/\.github\/apm\.example\.yml: old location of the repository config/g), 1);
  assert.equal(count(/old location of the profiles/g), 1);
  const warn = r.find((x) => x.id === "config.warn");
  assert.ok(!warn || !/old location|retired/.test(warn.detail), "no old location in config.warn");
  assert.match(r.find((x) => x.id === "config").detail, /selected by the active file\) valid$/);
});
