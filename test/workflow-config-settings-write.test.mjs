// `apm-flow settings` and the writers that route to settings.yml (sections P3, P4 and P8 of workflow/spec/config.md).
// Every test uses the temporary config home of the helper; nothing here opens a port or reaches the network.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse as parseYaml } from "yaml";
import { BY, HOMES, cli, identitySettings, lib, loadConfig, ok, profile, legacyRepo, repo, storeFor } from "./config-v2-cli-helper.mjs";
import { CLI_COMMANDS } from "../workflow/lib/lint.mjs";
import { loadKit } from "../workflow/lib/cli-kit.mjs";
import { machineProfilesDir, settingsPath } from "../workflow/lib/config/paths.mjs";
import { editSettings, readSettings, repoSettings } from "../workflow/lib/config/settings.mjs";

const ENV = { APM_CONFIG_HOME: HOMES.APM_CONFIG_HOME };
const SETTINGS = settingsPath(ENV);
const read = (file) => fs.readFileSync(file, "utf8");
const settings = (root, sub, args = [], opts = {}) => lib(root, "settingsCommand", sub, args, { by: BY, ...opts });

// A clean machine: no settings.yml and no machine profile, so each test starts from its own files.
function fresh() {
  fs.rmSync(SETTINGS, { force: true });
  fs.rmSync(machineProfilesDir(ENV), { recursive: true, force: true });
}
function machineProfile(name, text) {
  fs.mkdirSync(machineProfilesDir(ENV), { recursive: true });
  fs.writeFileSync(path.join(machineProfilesDir(ENV), `${name}.yml`), text);
}

test("settings: set, unset and edit keep comments and the other keys, and a missing file is created", () => {
  fresh();
  const root = repo("sw-basic");
  assert.equal(fs.existsSync(SETTINGS), false);
  assert.match(ok(settings(root, "set", ["quota.pausePercent", "80"])), /quota\.pausePercent = 80\nwrote .*settings\.yml/);
  assert.match(read(SETTINGS), /^quota:\n {2}pausePercent: 80\n$/);
  fs.writeFileSync(SETTINGS, "# mine\n\nreport:\n  language: en # keep this\nquota:\n  pausePercent: 80\n");
  ok(settings(root, "set", ["quota.enabled", "true"]));
  const text = read(SETTINGS);
  assert.match(text, /^# mine\n/);
  assert.match(text, /language: en # keep this/);
  assert.match(text, /enabled: true/);
  ok(settings(root, "unset", ["quota.enabled"]));
  assert.doesNotMatch(read(SETTINGS), /enabled/);
  assert.match(read(SETTINGS), /pausePercent: 80/);
  // null removes a key in set and in edit; edit changes several keys in one write.
  ok(settings(root, "set", ["quota.pausePercent", "null"]));
  assert.doesNotMatch(read(SETTINGS), /pausePercent/);
  const out = ok(settings(root, "edit", [], { changes: '{"quota.pausePercent": 70, "schedule.intervalMinutes": 7, "report.language": null}' }));
  assert.match(out, /quota\.pausePercent = 70\nschedule\.intervalMinutes = 7\nreport\.language removed/);
  const raw = readSettings(ENV).raw;
  assert.deepEqual(raw, { quota: { pausePercent: 70 }, schedule: { intervalMinutes: 7 } });
  assert.match(read(SETTINGS), /^# mine\n/);
  // The same change again writes nothing.
  assert.match(ok(settings(root, "set", ["quota.pausePercent", "70"])), /unchanged .*settings\.yml/);
});

test("settings: get prints what the file holds, in the whole file, one key or one repository", () => {
  fresh();
  const root = repo("sw-get");
  assert.match(ok(settings(root, "get")), /^\(nothing in .*settings\.yml\)$/m);
  ok(settings(root, "set", ["quota.pausePercent", "80"]));
  ok(settings(root, "set", ["engine.intervalSeconds", "30"], { repo: "acme/sw-get" }));
  assert.equal(ok(settings(root, "get", ["quota.pausePercent"])).trim(), "80");
  assert.deepEqual(JSON.parse(ok(settings(root, "get", ["quota"], { json: true }))), { pausePercent: 80 });
  assert.deepEqual(JSON.parse(ok(settings(root, "get", ["engine.intervalSeconds"], { json: true, repo: "acme/sw-get" }))), 30);
  assert.deepEqual(JSON.parse(ok(settings(root, "get", [], { json: true }))), { quota: { pausePercent: 80 }, repos: { "acme/sw-get": { engine: { intervalSeconds: 30 } } } });
  // The file value, not the effective one: a key the file lacks is unset even though the kit has a default.
  assert.equal(JSON.parse(ok(settings(root, "get", ["quota.enabled"], { json: true }))), null);
  assert.match(settings(root, "get", ["nope.key"]).stderr, /not a config key/);
});

test("settings: a refused write changes nothing: unknown key, other home, off-list repo key, profiles and repos, wrong type, bad YAML", () => {
  fresh();
  const root = repo("sw-refuse");
  const start = "# keep\nquota:\n  pausePercent: 80\n";
  fs.writeFileSync(SETTINGS, start);
  const cases = [
    [["set", ["bogus.key", "1"]], {}, /bogus\.key/],
    [["set", ["docSkills.en", "x"]], {}, /docSkills\.en has its home in \.github\/apm\/config\.yml\. Change it there by PR\./],
    [["set", ["dispatch.backlog.quotaPercent", "50"]], {}, /has its home in a machine profile\. Use apm-flow profile set/],
    [["set", ["quota.pausePercent", "lots"]], {}, /pausePercent/],
    [["set", ["profiles.default", "top3"]], {}, /apm-flow profile use/],
    [["set", ["repos", "{}"]], {}, /--repo <owner\/repo>/],
    [["set", ["quota.pausePercent", "5"]], { repo: "acme/sw-refuse" }, /not a key that a repository can change/],
    [["set", ["engine.intervalSeconds", "30"]], { repo: "not-a-repo" }, /--repo: owner\/repo/],
    [["edit", []], { changes: '{"quota.enabled": true, "bogus": 1}' }, /bogus/],
    [["edit", []], { changes: "[1]" }, /JSON object/],
    [["edit", []], { changes: "{nope" }, /not JSON/],
  ];
  for (const [[sub, args], opts, message] of cases) {
    const r = settings(root, sub, args, opts);
    assert.notEqual(r.status, 0, `${sub} ${args.join(" ")} must be refused`);
    assert.match(r.stderr, message);
    assert.equal(read(SETTINGS), start, `${sub} ${args.join(" ")}: the file stays as it was`);
  }
  // A file that is not YAML is not replaced, and a missing file is not created by a refused write.
  fs.writeFileSync(SETTINGS, "a: [unclosed\n");
  assert.match(settings(root, "set", ["quota.enabled", "true"]).stderr, /not valid YAML/);
  assert.equal(read(SETTINGS), "a: [unclosed\n");
  fresh();
  assert.notEqual(settings(root, "set", ["docSkills.en", "x"]).status, 0);
  assert.equal(fs.existsSync(SETTINGS), false);
});

test("settings: a problem the file already had does not block an unrelated write; a new one does", () => {
  fresh();
  const root = repo("sw-old");
  fs.writeFileSync(SETTINGS, "quota:\n  pausePercent: lots\n");
  ok(settings(root, "set", ["quota.enabled", "true"]));
  assert.match(read(SETTINGS), /pausePercent: lots/);
  assert.match(read(SETTINGS), /enabled: true/);
  // The further check of the caller (the effective config of the repository) refuses before the write.
  const before = read(SETTINGS);
  assert.throws(() => editSettings({ "quota.enabled": false }, { env: ENV, check: () => ["effective: broken"] }), /not written:\n- effective: broken/);
  assert.equal(read(SETTINGS), before);
});

test("settings: --repo writes below repos.<owner/repo>, and the last removal drops the empty section", () => {
  fresh();
  const root = repo("sw-repo");
  fs.writeFileSync(SETTINGS, "# top\nreport:\n  language: en\n");
  ok(settings(root, "set", ["engine.intervalSeconds", "30"], { repo: "acme/sw-repo" }));
  ok(settings(root, "set", ["state.keepDays", "9"], { repo: "acme/sw-repo" }));
  assert.deepEqual(repoSettings(readSettings(ENV).raw, "acme/sw-repo"), { engine: { intervalSeconds: 30 }, state: { keepDays: 9 } });
  assert.match(read(SETTINGS), /^# top\n/);
  ok(settings(root, "unset", ["engine.intervalSeconds"], { repo: "acme/sw-repo" }));
  ok(settings(root, "unset", ["state.keepDays"], { repo: "acme/sw-repo" }));
  assert.equal(read(SETTINGS), "# top\nreport:\n  language: en\n");
});

test("settings: every write holds the settings lock, and the file is replaced atomically", () => {
  fresh();
  fs.writeFileSync(SETTINGS, "quota:\n  pausePercent: 80\n");
  const lock = path.join(HOMES.APM_CONFIG_HOME, "settings.yml.lock");
  let held = false;
  editSettings({ "quota.enabled": false }, { env: ENV, check: () => { held = fs.existsSync(lock); return []; } });
  assert.equal(held, true, "the lock is a settings.yml.lock file in the config home, held while the check runs");
  const entries = () => fs.readdirSync(HOMES.APM_CONFIG_HOME).filter((f) => f.startsWith("settings.yml")).sort();
  editSettings({ "quota.enabled": true }, { env: ENV });
  // No temporary file is left next to it, and a failed write leaves none either.
  assert.deepEqual(entries().filter((f) => f !== "settings.yml.lock"), ["settings.yml"]);
  assert.throws(() => editSettings({ "quota.enabled": "yes" }, { env: ENV }));
  assert.deepEqual(entries().filter((f) => f !== "settings.yml.lock"), ["settings.yml"]);
});

test("settings: writes from several processes at the same time all land", async () => {
  fresh();
  fs.writeFileSync(SETTINGS, "# mine\nreport:\n  language: en\n");
  const url = new URL("../workflow/lib/config/settings.mjs", import.meta.url).href;
  const edits = [["quota.pausePercent", 80], ["quota.enabled", true], ["schedule.intervalMinutes", 7], ["state.keepDays", 3], ["engine.intervalSeconds", 30], ["quota.weeklyAskPercent", 60]];
  const run = ([key, value]) =>
    new Promise((resolve, reject) => {
      const code = `const { editSettings } = await import(${JSON.stringify(url)}); editSettings({ ${JSON.stringify(key)}: ${JSON.stringify(value)} }, { env: { APM_CONFIG_HOME: ${JSON.stringify(HOMES.APM_CONFIG_HOME)} } });`;
      const p = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      p.stderr.on("data", (d) => (err += d));
      p.on("exit", (c) => (c === 0 ? resolve() : reject(new Error(err))));
    });
  const root = repo("sw-concurrent");
  ok(profile(root, "new", ["shared"]));
  const select = new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve("bin/apm-flow.mjs"), "profile", "use", "shared"], { cwd: root, env: { ...process.env, ...HOMES }, stdio: "ignore" });
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error("profile use failed")));
  });
  await Promise.all([...edits.map(run), select]);
  assert.equal(storeFor(root).selection().name, "shared");
  const text = read(SETTINGS);
  assert.match(text, /^# mine\n/);
  assert.match(text, /language: en/);
  for (const [key, value] of edits) {
    const leaf = key.split(".").at(-1);
    assert.match(text, new RegExp(`${leaf}: ${value}`), `${key} kept`);
  }
});

test("settings: the command is known to the linter, the help and the flag table", () => {
  assert.ok(CLI_COMMANDS.includes("settings"));
  assert.match(ok(cli(os.tmpdir(), "help")), /\n {2}settings get /);
  assert.equal(cli(os.tmpdir(), "settings", "get", "--nope").status, 2);
});

test("quota set: the new layout writes quota.* to settings.yml and the backlog share to the profile that settings.yml selects", () => {
  fresh();
  const root = repo("sw-quota");
  const other = repo("sw-quota-other");
  fs.writeFileSync(SETTINGS, "profiles:\n  default: top3\n  repos:\n    acme/sw-quota-other: frugal\n");
  machineProfile("top3", "dispatch:\n  capacity:\n    implementer: 2\n");
  machineProfile("frugal", "# frugal\ndispatch:\n  capacity:\n    implementer: 1\n");
  const out = ok(cli(root, "quota", "set", "--enabled", "true", "--pause", "80", "--backlog", "55"));
  assert.match(out, /settings\.yml and .*top3\.yml: quota\.enabled=true, pausePercent=80%, backlog=55%/);
  assert.match(read(SETTINGS), /quota:\n {2}enabled: true\n {2}pausePercent: 80/);
  const top3 = read(path.join(machineProfilesDir(ENV), "top3.yml"));
  assert.match(top3, /quotaPercent: 55/);
  assert.match(top3, /implementer: 2/);
  assert.doesNotMatch(top3, /quota:/);
  assert.equal(fs.existsSync(storeFor(root).activeFile), false, "the repository stays in the new layout");
  // The repository with its own selection writes its own profile; the quota keys go to the same settings.yml.
  ok(cli(other, "quota", "set", "--backlog", "40"));
  const frugal = read(path.join(machineProfilesDir(ENV), "frugal.yml"));
  assert.match(frugal, /^# frugal\n/);
  assert.match(frugal, /quotaPercent: 40/);
  assert.match(read(path.join(machineProfilesDir(ENV), "top3.yml")), /quotaPercent: 55/);
  // A per-provider pause is a settings value too.
  ok(cli(root, "quota", "set", "--provider", "codex", "--pause", "70"));
  assert.match(read(SETTINGS), /codex:\n {6}pausePercent: 70/);
  // loadConfig names the layer of each quota key that a file sets: the board's threshold source.
  const sources = loadConfig(root).v2.quotaSources;
  assert.equal(sources["quota.providers.codex.pausePercent"].layer, "settings");
  assert.equal(sources["quota.weeklyAskPercent"], undefined, "no file sets it: the kit default");
});

test("quota set refuses an old selection before writing", () => {
  fresh();
  const root = legacyRepo("sw-quota-old");
  assert.match(cli(root, "quota", "set", "--pause", "80", "--backlog", "40").stderr, /old config location/);
  assert.equal(fs.existsSync(SETTINGS), false);
});

test("identity and appSlug go below repos.<owner/repo> in the new layout and to the active profile in the old one", () => {
  fresh();
  const kitOf = (root) => loadKit({ option: () => undefined, fail: (m) => { throw new Error(m); }, env: process.env, cwd: root });
  const x = repo("sw-ident-x");
  const y = repo("sw-ident-y");
  fs.writeFileSync(SETTINGS, "profiles:\n  default: top3\nrepos:\n  acme/sw-ident-x:\n    appSlug: old-bot\n");
  machineProfile("top3", "dispatch:\n  capacity:\n    implementer: 2\n");
  // Repository Y gets its own App; repository X is left alone.
  const wrote = kitOf(y).setSettings(y, { identity: "app", appSlug: "y-bot" }, { perRepo: true });
  assert.equal(wrote.layout, "machine");
  assert.equal(wrote.file, SETTINGS);
  assert.equal(wrote.section, "repos.acme/sw-ident-y");
  assert.equal(readSettings(ENV).raw.identity, undefined, "no machine-wide identity");
  assert.deepEqual(identitySettings(y), { identity: "app" });
  assert.equal(loadConfig(y).appSlug, "y-bot");
  assert.deepEqual(identitySettings(x), { identity: "human" });
  assert.equal(loadConfig(x).appSlug, "old-bot");
  // An App that the repository section already names is replaced there, so the write has effect.
  kitOf(x).setSettings(x, { identity: "app", appSlug: "new-bot" }, { perRepo: true });
  assert.equal(loadConfig(x).appSlug, "new-bot");
  assert.equal(loadConfig(y).appSlug, "y-bot");
  assert.deepEqual(repoSettings(readSettings(ENV).raw, "acme/sw-ident-x"), { appSlug: "new-bot", identity: "app" });
  fresh();
  const old = legacyRepo("sw-ident-old");
  kitOf(old).setSettings(old, { identity: "app", appSlug: "my-bot" }, { perRepo: true });
  assert.equal(parseYaml(read(SETTINGS)).repos["acme/sw-ident-old"].identity, "app");
  assert.equal(fs.existsSync(storeFor(old).profilesDir), true);
  // A refused write in the new layout stops the command with the reason, and writes nothing.
  fs.writeFileSync(SETTINGS, "profiles:\n  default: top3\n");
  assert.throws(() => kitOf(x).setSettings(x, { identity: "robot" }, { perRepo: true }), /identity/);
  assert.equal(read(SETTINGS), "profiles:\n  default: top3\n");
});

test("settings set writes machine values", () => {
  fresh();
  const root = repo("sw-note");
  ok(profile(root, "new", ["mine"]));
  ok(profile(root, "use", ["mine"]));
  ok(settings(root, "set", ["quota.pausePercent", "80"]));
  assert.match(read(SETTINGS), /pausePercent: 80/);
  assert.doesNotMatch(ok(settings(root, "set", ["report.language", "zh-CN"])), /note:/);
  assert.doesNotMatch(ok(settings(root, "set", ["report.timeZone", "Asia/Shanghai"])), /note:/);
  const warning = ok(cli(root, "settings", "set", "report.timeZone", "Asia/Shangai"));
  assert.match(warning, /warning: .*report.timeZone.*host zone/);
  ok(settings(root, "set", ["report.timeZone", "Asia/Shanghai"]));
  const shown = JSON.parse(ok(cli(root, "config", "--json")));
  assert.equal(shown.sources["report.timeZone"].layer, "settings");
  assert.equal(shown.config.report.timeZone, "Asia/Shanghai");
  assert.match(ok(cli(root, "config")), /report.timeZone: settings/);
  assert.throws(() => storeFor(root).editSettings({ "report.timeZone": "UTC" }, { repo: "acme/sw-note" }), /report.timeZone/);
});

test("the selected profile of the new layout: a refused change leaves its file as it was, and no selection or no file is said plainly", () => {
  fresh();
  const root = repo("sw-sel");
  const store = storeFor(root);
  assert.throws(() => store.editSelectedProfile({ "dispatch.backlog.quotaPercent": 50 }), /no profile is selected for acme\/sw-sel: set profiles\.repos\.acme\/sw-sel or profiles\.default in settings\.yml/);
  fs.writeFileSync(SETTINGS, "profiles:\n  default: ghost\n");
  assert.throws(() => store.editSelectedProfile({ "dispatch.backlog.quotaPercent": 50 }), /profile "ghost" has no file/);
  fs.writeFileSync(SETTINGS, "profiles:\n  default: top3\n");
  const start = "# mine\ndispatch:\n  capacity:\n    implementer: 2\n";
  machineProfile("top3", start);
  const file = path.join(machineProfilesDir(ENV), "top3.yml");
  assert.throws(() => store.editSelectedProfile({ "docSkills.en": "x" }), /docSkills has its home in \.github\/apm\/config\.yml/);
  assert.throws(() => store.editSelectedProfile({ "quota.enabled": true }), /quota has its home in settings\.yml/);
  assert.throws(() => store.editSelectedProfile({ bogus: 1 }), /bogus/);
  assert.equal(read(file), start);
  store.editSelectedProfile({ "dispatch.backlog.quotaPercent": 50 });
  assert.match(read(file), /^# mine\n/);
  assert.match(read(file), /quotaPercent: 50/);
  store.editSelectedProfile({ "dispatch.backlog.quotaPercent": null });
  assert.doesNotMatch(read(file), /quotaPercent/);
});

test("quota set: a backlog share that cannot be written leaves settings.yml as it was", () => {
  fresh();
  const root = repo("sw-quota-half");
  machineProfile("top3", "dispatch:\n  capacity:\n    implementer: 2\n");
  fs.writeFileSync(SETTINGS, "profiles:\n  default: top3\n");
  fs.rmSync(path.join(machineProfilesDir(ENV), "top3.yml"));
  const r = cli(root, "quota", "set", "--pause", "70", "--backlog", "50");
  assert.notEqual(r.status, 0);
  assert.equal(read(SETTINGS), "profiles:\n  default: top3\n");
});

test("settings: unset removes a retired key and the mappings it leaves empty; set of a retired key stays refused (#2378)", () => {
  fresh();
  const root = repo("sw-retired");
  fs.writeFileSync(SETTINGS, "engine:\n  hostLoad:\n    testRunner: container\nquota:\n  pausePercent: 80 # keep\n");
  const set = settings(root, "set", ["engine.hostLoad.testRunner", "host"]);
  assert.notEqual(set.status, 0);
  assert.match(set.stderr, /engine\.hostLoad\.testRunner: removed/);
  assert.match(read(SETTINGS), /testRunner: container/, "a refused set changes nothing");
  ok(settings(root, "unset", ["engine.hostLoad.testRunner"]));
  assert.deepEqual(readSettings(ENV).raw, { quota: { pausePercent: 80 } });
  assert.match(read(SETTINGS), /pausePercent: 80 # keep/);
  const unknown = settings(root, "unset", ["engine.hostLoad.noSuchKey"]);
  assert.notEqual(unknown.status, 0, "an unknown key is still refused");
  assert.match(unknown.stderr, /not a config key/);
});

test("idle snapshot limits survive machine edits and repository overrides", () => {
  const first = "engine.snapshotIdleWebhookMaxSeconds";
  const second = "engine.snapshotIdleNoWebhookMaxSeconds";
  fresh();
  const root = repo("idle");
  ok(profile(root, "new", ["mine"]));
  ok(profile(root, "use", ["mine"]));
  const save = draft => {
    const options = { changes: JSON.stringify(draft) };
    return settings(root, "edit", [], options);
  };
  const limits = (dir = root) => {
    const engine = loadConfig(dir).engine;
    return [engine.snapshotIdleWebhookMaxSeconds, engine.snapshotIdleNoWebhookMaxSeconds];
  };
  assert.deepEqual(limits(), [3600, 600]);
  ok(save({ [first]: 1 }));
  assert.deepEqual(limits(), [1, 600]);
  ok(save({ [first]: null, [second]: 2 }));
  assert.deepEqual(limits(), [3600, 2]);
  ok(save({ [first]: 3, [second]: 4 }));
  for (const key of [first, second]) {
    assert.ok(save({ [key]: 0 }).stderr);
    assert.deepEqual(limits(), [3, 4]);
  }
  ok(settings(root, "set", [first, "5"], { repo: "acme/idle" }));
  assert.deepEqual(limits(), [5, 4]);
  assert.deepEqual(limits(repo("other")), [3, 4]);
});

test("legacy profiles require migration before snapshot edits", () => {
  fresh();
  const root = legacyRepo("idle-old");
  assert.throws(() => loadConfig(root), /apm-flow migrate/);
  assert.match(profile(root, "edit", ["mine"], {
    changes: '{"engine.snapshotIdleWebhookMaxSeconds":3,"engine.snapshotIdleNoWebhookMaxSeconds":4}',
  }).stderr, /apm-flow migrate/);
});
