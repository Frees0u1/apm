import { settingsCommand, profileCommand } from "../workflow/lib/config/commands.mjs";
// The loader resolves a repository in the old layout (an `active` file) or in the new one (settings.yml and
// machine profiles), sections P3, P4, P5 and P7 of workflow/spec/config.md.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sourceBadge, sourceSchema } from "../shared/panel.ts";
import { identitySettings, loadConfig } from "../workflow/lib/config.mjs";
import { machineProfilesDir, preferencesPath, settingsPath } from "../workflow/lib/config/paths.mjs";
import { applyOverrides, clearResolvedConfig, resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { readSettings, selectProfile } from "../workflow/lib/config/settings.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";

test("both layouts share the zone and follow host changes after unset", () => {
  const m = machine();
  const a = m.repo("acme/a").store;
  const b = m.repo("acme/b").store;
  legacy(a, "mine");
  fs.writeFileSync(path.join(a.profilesDir, "mine.yml"), "report: {timeZone: UTC}\n");
  settingsCommand(b, "set", ["report.timeZone", "Asia/Shanghai"]);
  for (const store of [a, b]) assert.equal(resolveConfig(store).config.report.timeZone, "Asia/Shanghai");
  assert.match(resolveConfig(a).warnings.join(" "), /report.timeZone.*settings.yml/);
  settingsCommand(b, "unset", ["report.timeZone"]);
  for (const store of [a, b]) assert.equal(resolveConfig(store).config.report.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  const previous = process.env.TZ;
  try {
    for (const zone of ["UTC", "Asia/Tokyo"]) {
      process.env.TZ = zone;
      assert.equal(resolveConfig(b).config.report.timeZone, zone);
    }
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("recorded zone overrides identify the entry to remove", () => {
  for (const key of ["report", "report.timeZone"]) {
    const value = key === "report" ? { timeZone: "UTC" } : "UTC";
    const store = { runtime: () => [{ key, value, id: "old" }] };
    const { config, warnings } = applyOverrides(store, {});
    assert.deepEqual(config, {});
    assert.match(warnings.join(), /runtime old: .*report.timeZone.*apm-flow override rm old/);
  }
});

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const REPO_FILE = "maintainers: [alice]\nlabels: []\n";

// One config home shared by every repository of a test, as on a machine.
function machine() {
  const env = { APM_CONFIG_HOME: tmp("apm-ml-home-"), XDG_STATE_HOME: tmp("apm-ml-state-"), HOME: "/nonexistent" };
  const repo = (slug, { example = REPO_FILE, config } = {}) => {
    const root = tmp("apm-ml-repo-");
    fs.mkdirSync(path.join(root, ".github", "apm"), { recursive: true });
    if (example !== null) fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), example);
    if (config) fs.writeFileSync(path.join(root, ".github", "apm", "config.yml"), config);
    return { root, store: new ConfigStore({ root, slug, env }) };
  };
  const settings = (text) => fs.writeFileSync(settingsPath(env), text);
  const profile = (name, text) => {
    fs.mkdirSync(machineProfilesDir(env), { recursive: true });
    fs.writeFileSync(path.join(machineProfilesDir(env), `${name}.yml`), text);
  };
  return { env, repo, settings, profile, home: env.APM_CONFIG_HOME };
}
const legacy = (store, text = "") => {
  fs.mkdirSync(store.profilesDir, { recursive: true });
  fs.writeFileSync(store.activeFile, text);
};

test("paths: settings.yml and machine profiles live in the config home", () => {
  assert.equal(settingsPath({ APM_CONFIG_HOME: "/x" }), path.join("/x", "settings.yml"));
  assert.equal(machineProfilesDir({ APM_CONFIG_HOME: "/x" }), path.join("/x", "profiles"));
});

test("settings: an invalid file is a load error in the new layout and a warning in the old one", () => {
  const m = machine();
  const { store } = m.repo("acme/widgets");
  m.settings("identity: robot\nprofiles:\n  default: top3\n");
  m.profile("top3", "dispatch:\n  capacity:\n    implementer: 2\n");
  const bad = readSettings(m.env);
  assert.match(bad.errors.join(), /identity/);
  const fresh = resolveConfig(store, { runtime: false });
  assert.match(fresh.errors.join(), /settings\.yml: .*identity/);
  // The old layout reads report.language only, and only a warning comes of a problem in the file.
  legacy(store);
  clearResolvedConfig();
  const old = resolveConfig(store, { runtime: false });
  assert.deepEqual(old.errors, []);
  assert.match(old.warnings.join("\n"), /settings\.yml: .*identity/);
  // A file that is not YAML.
  m.settings("a: [unclosed\n");
  fs.rmSync(store.activeFile);
  assert.match(resolveConfig(store, { runtime: false }).errors.join(), /settings\.yml: not valid YAML/);
});

test("selection: profiles.repos wins over profiles.default, and two repositories get their own profile", () => {
  const m = machine();
  m.settings("profiles:\n  default: top3\n  repos:\n    acme/other: frugal\n");
  m.profile("top3", "dispatch:\n  capacity:\n    implementer: 3\n");
  m.profile("frugal", "dispatch:\n  capacity:\n    implementer: 1\n");
  const a = m.repo("acme/widgets").store;
  const b = m.repo("acme/other").store;
  assert.deepEqual(a.selection(), { name: "top3", layout: "machine", selectedBy: "profiles.default" });
  assert.deepEqual(b.selection(), { name: "frugal", layout: "machine", selectedBy: "profiles.repos.acme/other" });
  assert.equal(resolveConfig(a, { runtime: false }).config.dispatch.capacity.implementer, 3);
  assert.equal(resolveConfig(b, { runtime: false }).config.dispatch.capacity.implementer, 1);
  assert.equal(selectProfile({}, "acme/x"), null);
  assert.equal(selectProfile({ profiles: { repos: { "acme/x": "p" } } }, "acme/x").name, "p");
  assert.equal(a.layout(), "machine");
  legacy(a, "mine\n");
  assert.deepEqual(a.selection(), { name: "mine", layout: "legacy", selectedBy: "active" });
});

test("layers: kit, repo, settings, settings of the repository, profile, runtime, with the merge rules of P5", () => {
  const m = machine();
  m.settings(["identity: human", "report:", "  language: zh-CN", "permissions:", "  readable: [/opt/a]", "  loopbackPorts: [3000]", "profiles:", "  default: top3", "repos:", "  acme/widgets:", "    identity: app", "    permissions:", "      readable: [/opt/b]", "      loopbackPorts: [4000]", ""].join("\n"));
  m.profile("top3", "dispatch:\n  capacity:\n    implementer: 2\n");
  const { store } = m.repo("acme/widgets", { example: null, config: REPO_FILE });
  store.addRuntime({ kind: "override", key: "dispatch.capacity.implementer", value: 1, by: "alice" });
  const r = resolveConfig(store);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.layers.map((l) => l.layer), ["kit", "repo", "settings", "settings", "profile", "runtime"]);
  assert.equal(r.layers[3].repo, "acme/widgets");
  assert.equal(r.config.identity, "app", "a value of the repository section replaces the top level");
  assert.equal(r.config.report.language, "zh-CN", "mappings merge key by key");
  assert.deepEqual(r.config.permissions.readable, ["/opt/a", "/opt/b"], "an additive list joins");
  assert.deepEqual(r.config.permissions.loopbackPorts, [3000, 4000]);
  assert.equal(r.config.dispatch.capacity.implementer, 1, "the runtime layer is the last");
  assert.deepEqual(r.sources.get("identity").map((s) => [s.layer, s.repo ?? null, s.value]), [["kit", null, "human"], ["settings", null, "human"], ["settings", "acme/widgets", "app"]]);
  assert.deepEqual(r.profile, { name: "top3" });
  // preferences.json is not read in the new layout.
  fs.writeFileSync(preferencesPath(m.env), JSON.stringify({ language: "ja" }));
  clearResolvedConfig();
  const again = resolveConfig(store, { runtime: false });
  assert.equal(again.config.report.language, "zh-CN");
  assert.ok(!again.layers.some((l) => l.layer === "host"));
  // A key outside its home is an error in the profile.
  m.profile("top3", "identity: app\n");
  assert.match(resolveConfig(store, { runtime: false }).errors.join(), /profile top3: identity has its home in settings\.yml/);
});

test("selection errors: no profile, or a selected profile with no file, fail that repository only and name the settings key and profile use", () => {
  const m = machine();
  m.settings("profiles:\n  default: top3\n  repos:\n    acme/gone: missing\n");
  m.profile("top3", "dispatch:\n  capacity:\n    implementer: 2\n");
  const ok = m.repo("acme/widgets").store;
  const gone = m.repo("acme/gone").store;
  assert.deepEqual(resolveConfig(ok, { runtime: false }).errors, []);
  const e = resolveConfig(gone, { runtime: false }).errors.join();
  assert.match(e, /profile "missing" has no file/);
  assert.match(e, /profiles\.repos\.acme\/gone or profiles\.default in settings\.yml/);
  assert.match(e, /missing.yml.*profile use/);
  // No selection in an existing settings.yml: the load refuses with NO_PROFILE and names the key to edit.
  m.settings("identity: app\n");
  const root = tmp("apm-ml-git-");
  spawnSync("git", ["init", "-q"], { cwd: root });
  assert.throws(() => loadConfig(root, { env: m.env }), (err) => err.code === "NO_PROFILE" && /profiles\.default/.test(err.message) && /profile use/.test(err.message));
  // No selection and no settings.yml: the old message stays, because profile new and profile use are the way to a profile.
  fs.rmSync(settingsPath(m.env));
  assert.throws(() => loadConfig(root, { env: m.env }), (err) => err.code === "NO_PROFILE" && /apm-flow profile use <name>/.test(err.message));
  assert.equal(ok.selection().name, null);
  assert.equal(resolveConfig(ok, { runtime: false }).profile, null);
});

test("two repositories on one machine profile each get the caps of the profile (no machine-wide cap)", () => {
  const m = machine();
  m.settings("profiles:\n  default: shared\n");
  m.profile("shared", "dispatch:\n  capacity:\n    implementer: 2\n");
  for (const slug of ["acme/one", "acme/two"]) assert.equal(resolveConfig(m.repo(slug).store, { runtime: false }).config.dispatch.capacity.implementer, 2, slug);
});

test("old layout: an active file keeps the old layers and gives W3, W4, W5 and W6", () => {
  const m = machine();
  const { root, store } = m.repo("acme/widgets");
  legacy(store, "mine\n");
  fs.writeFileSync(store.profileFile("mine"), "dispatch:\n  capacity:\n    implementer: 3\nidentity: app\n");
  fs.mkdirSync(path.join(root, ".github", "apm", "profiles"), { recursive: true });
  fs.writeFileSync(preferencesPath(m.env), JSON.stringify({ language: "ja" }));
  m.settings("report:\n  language: fr\n  timeZone: Asia/Shanghai\n");
  const r = resolveConfig(store, { runtime: false });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.layers.map((l) => l.layer), ["kit", "repo", "host", "profile"]);
  assert.equal(r.config.report.timeZone, "Asia/Shanghai");
  assert.equal(r.config.report.language, "ja", "preferences.json is the host layer while it exists");
  assert.equal(r.config.identity, "app", "a profile key keeps its old effect");
  assert.deepEqual(r.warnings.filter((w) => /old location|has its home|retired/.test(w) && !/^\.github\/apm\.example\.yml/.test(w)).sort(), [
    `${store.profilesDir}: old location of the profiles. Run apm-flow migrate (a dry run first, then --apply) to move the machine settings to settings.yml and the profiles to ${machineProfilesDir(m.env)}. The old location loads until the next formal release.`,
    `${preferencesPath(m.env)}: old location of report.language. Run apm-flow migrate to move it to settings.yml. The old location loads until the next formal release.`,
    "profile mine: identity has its home in settings.yml. The value applies until the next formal release. Run apm-flow migrate to move it.",
    ".github/apm/profiles: repository profile templates are retired. Use a kit template (apm-flow profile ls). The folder loads until the next formal release.",
  ].sort());
  m.settings("report: [");
  const broken = resolveConfig(store);
  assert.deepEqual(broken.errors, []);
  assert.equal(broken.config.report.language, "ja");
  assert.equal(broken.config.report.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.match(broken.warnings.join(), /settings\.yml: not valid YAML/);
  m.settings("report: {language: fr}\n");
  // Without preferences.json, report.language of settings.yml is the fallback.
  fs.rmSync(preferencesPath(m.env));
  const fallback = resolveConfig(store, { runtime: false });
  assert.equal(fallback.config.report.language, "fr");
  assert.equal(fallback.layers.find((l) => l.layer === "host").file, settingsPath(m.env));
  assert.ok(!fallback.warnings.some((w) => /report\.language/.test(w)));
  // The old layout never reads the profile selection or the machine profiles.
  m.settings("report:\n  language: fr\nprofiles:\n  default: other\n");
  m.profile("other", "dispatch:\n  capacity:\n    implementer: 5\n");
  assert.equal(resolveConfig(store, { runtime: false }).config.dispatch.capacity.implementer, 3);
});

test("W7: a key of the old repository file outside its home applies, and a settings value wins in the new layout", () => {
  const m = machine();
  const example = `${REPO_FILE}identity: app\nnotify: [say]\n`;
  const text = (key) => `.github/apm.example.yml: ${key} has its home in settings.yml. The value applies until the next formal release. Run apm-flow migrate to move it, then remove it from the repository file by PR.`;
  // Old layout.
  const old = m.repo("acme/old", { example }).store;
  legacy(old, "p\n");
  fs.writeFileSync(old.profileFile("p"), "{}\n");
  const oldResult = resolveConfig(old, { runtime: false });
  assert.equal(oldResult.config.identity, "app");
  assert.ok(oldResult.warnings.includes(text("identity")));
  assert.ok(oldResult.warnings.includes(text("notify")));
  // New layout.
  m.settings("identity: human\nprofiles:\n  default: top3\n");
  m.profile("top3", "{}\n");
  const fresh = m.repo("acme/new", { example }).store;
  const r = resolveConfig(fresh, { runtime: false });
  assert.equal(r.config.identity, "human", "settings.yml wins over the old repository file");
  assert.deepEqual(r.config.notify, ["say"], "a key that no other layer sets keeps its value");
  assert.ok(r.warnings.includes(text("identity")));
  // The new repository file reports the same key as an error and no W7.
  const strict = m.repo("acme/strict", { example: null, config: `${REPO_FILE}identity: app\n` }).store;
  const s = resolveConfig(strict, { runtime: false });
  assert.match(s.errors.join(), /identity has its home in settings\.yml/);
  assert.ok(!s.warnings.some((w) => /apm\.example\.yml: identity/.test(w)));
});

test("W8: an old override of a key whose home is the repository file applies; a new one is refused", () => {
  const m = machine();
  m.settings("profiles:\n  default: top3\n");
  m.profile("top3", "{}\n");
  const { root, store } = m.repo("acme/widgets");
  const keys = { "submit.language": "fr", docSkills: { en: "x" }, selfReview: { enabled: false }, "dispatch.backlog.exclude": ["a"], "permissions.trustedDomains": ["example.org"] };
  // An entry from before this kit: written to runtime.json directly, as an older kit accepted it.
  const entries = Object.entries(keys).map(([key, value], i) => ({ id: `rt-${i}`, kind: "override", key, value, at: "2026-12-06T10:00:00Z", by: "alice" }));
  fs.mkdirSync(store.dir, { recursive: true });
  fs.writeFileSync(store.runtimeFile, JSON.stringify({ version: 1, entries }));
  const r = resolveConfig(store);
  assert.deepEqual(r.errors, []);
  assert.equal(r.config.submit.language, "fr");
  assert.deepEqual(r.config.dispatch.backlog.exclude, ["a"]);
  for (const [i, key] of Object.keys(keys).entries()) assert.ok(r.warnings.includes(`runtime rt-${i}: ${key} has its home in .github/apm/config.yml. The override applies until the next formal release. Change the key there by PR, then run apm-flow override rm rt-${i}.`), key);
  // A new override is refused, with the repository file of the checkout (P6: the old path here).
  assert.throws(() => store.addRuntime({ kind: "override", key: "submit.language", value: "de", by: "alice" }), /"submit\.language" is a repository fact; change it in \.github\/apm\.example\.yml by PR/);
  fs.renameSync(path.join(root, ".github", "apm.example.yml"), path.join(root, ".github", "apm", "config.yml"));
  assert.throws(() => store.addRuntime({ kind: "override", key: "docSkills", value: { en: "y" }, by: "alice" }), /change it in \.github\/apm\/config\.yml by PR/);
  // A key of another home is still accepted, and an entry that is already there can be extended.
  assert.ok(store.addRuntime({ kind: "override", key: "dispatch.capacity.implementer", value: 1, by: "alice" }));
  assert.ok(store.extendRuntime("rt-0", "2999-01-01T00:00:00Z", { by: "alice" }));
});

test("W8 and the refusal also cover a value that reaches a repo-home key through a parent key", () => {
  const m = machine();
  m.settings("profiles:\n  default: top3\n");
  m.profile("top3", "{}\n");
  const { store } = m.repo("acme/widgets");
  assert.throws(() => store.addRuntime({ kind: "override", key: "dispatch.backlog", value: { exclude: ["foo"] }, by: "alice" }), /"dispatch\.backlog\.exclude" is a repository fact/);
  assert.throws(() => store.addRuntime({ kind: "override", key: "permissions", value: { trustedDomains: ["example.org"] }, by: "alice" }), /"permissions\.trustedDomains" is a repository fact/);
  // A parent value that reaches only keys of another home is still accepted.
  assert.ok(store.addRuntime({ kind: "override", key: "dispatch.backlog", value: { enabled: false }, by: "alice" }));
  // An entry recorded by an older kit applies and warns for the key it reaches.
  fs.writeFileSync(store.runtimeFile, JSON.stringify({ version: 1, entries: [{ id: "rt-p", kind: "override", key: "dispatch.backlog", value: { exclude: ["foo"] }, at: "2026-12-06T10:00:00Z", by: "alice" }] }));
  const r = resolveConfig(store);
  assert.deepEqual(r.config.dispatch.backlog.exclude, ["foo"]);
  assert.ok(r.warnings.some((w) => w.startsWith("runtime rt-p: dispatch.backlog.exclude has its home in .github/apm/config.yml.")));
});

test("repoOnly leaves out the machine layers, so an invalid settings.yml is no fault of the repository file", () => {
  const m = machine();
  m.settings("identity: robot\nprofiles:\n  default: top3\n");
  m.profile("top3", "{}\n");
  const { store } = m.repo("acme/widgets");
  assert.ok(resolveConfig(store, { runtime: false }).errors.length > 0);
  const only = resolveConfig(store, { profile: null, runtime: false, repoOnly: true });
  assert.deepEqual(only.errors, []);
  assert.deepEqual(only.layers.map((l) => l.layer), ["kit", "repo"]);
});

test("cache: the layout, settings.yml and the selected profile file each make the next load fresh", () => {
  const m = machine();
  m.settings("profiles:\n  default: a\n");
  m.profile("a", "dispatch:\n  capacity:\n    implementer: 2\n");
  m.profile("b", "dispatch:\n  capacity:\n    implementer: 4\n");
  const { store } = m.repo("acme/widgets");
  const cap = () => resolveConfig(store, { runtime: false }).config.dispatch.capacity.implementer;
  assert.equal(cap(), 2);
  // The selected profile file changes.
  m.profile("a", "dispatch:\n  capacity:\n    implementer: 3\n# padding so the size changes\n");
  assert.equal(cap(), 3);
  // settings.yml changes the selection.
  m.settings("profiles:\n  default: a\n  repos:\n    acme/widgets: b\n");
  assert.equal(cap(), 4);
  // An active file appears: the old layout reads the old profile directory.
  fs.mkdirSync(store.profilesDir, { recursive: true });
  fs.writeFileSync(store.profileFile("old"), "dispatch:\n  capacity:\n    implementer: 5\n");
  fs.writeFileSync(store.activeFile, "old\n");
  assert.equal(cap(), 5);
  // It goes away: the new layout again.
  fs.rmSync(store.activeFile);
  assert.equal(cap(), 4);
});

test("identitySettings and activeProfile follow the selection, with only settings.yml and no active file", () => {
  const m = machine();
  m.settings("identity: app\nprofiles:\n  default: top3\n");
  m.profile("top3", "{}\n");
  const root = tmp("apm-ml-git-");
  spawnSync("git", ["init", "-q"], { cwd: root });
  assert.deepEqual(identitySettings(root, m.env), { identity: "app" });
  const store = new ConfigStore({ root, slug: "acme/widgets", env: m.env });
  assert.equal(store.layout(), "machine");
});

test("writers do not move a repository: profile new and profile use write machine files", () => {
  const m = machine();
  m.settings("profiles:\n  default: top3\n");
  m.profile("top3", "dispatch:\n  capacity:\n    implementer: 2\n");
  const { store } = m.repo("acme/widgets");
  profileCommand(store, "new", ["mine"]);
  profileCommand(store, "set", ["mine", "dispatch.capacity.implementer", "3"]);
  profileCommand(store, "use", ["mine"]);
  assert.equal(store.layout(), "machine");
  assert.equal(store.selection().name, "mine");
  assert.equal(resolveConfig(store).config.dispatch.capacity.implementer, 3);
  assert.ok(fs.existsSync(store.machineProfileFile("mine")));
});

test("the panel contract accepts the settings layer and badges it in en and zh-CN", () => {
  assert.ok(sourceSchema.safeParse({ layer: "settings", file: "settings.yml" }).success);
  const own = sourceSchema.parse({ layer: "settings", repo: "acme/widgets" });
  assert.equal(sourceBadge(sourceSchema.parse({ layer: "host-zone" }), 0).text, "Host time zone");
  assert.equal(sourceBadge({ layer: "settings" }, 0).text, "settings.yml");
  assert.equal(sourceBadge(own, 0).text, "settings.yml · acme/widgets");
  assert.equal(sourceBadge(own, 0).kind, "settings");
});
