// The host preferences store (server/preferences.mjs): validated, merging, atomic writes in a temporary config home.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { explain, getIn, resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { isLanguageTag, parsePreferences, readPreferences, readTimeZone, writePreferences } from "../server/preferences.mjs";
import { hostTimeZone } from "../shared/time-zone.mjs";
import YAML from "yaml";
import { editSettings } from "../server/settings.mjs";
import { preferencesPath, settingsPath } from "../server/apm-paths.mjs";

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const envOf = () => ({ APM_CONFIG_HOME: path.join(tmp("apm-pref-"), "home"), HOME: "/nonexistent" });

test("isLanguageTag accepts BCP 47 style tags and refuses the rest", () => {
  for (const ok of ["en", "zh-CN", "zh-Hans-CN", "fil"]) assert.equal(isLanguageTag(ok), true, ok);
  for (const bad of ["", "EN", "e", "../x", "en_US", "en-", "zh CN", 5, null, undefined]) assert.equal(isLanguageTag(bad), false, String(bad));
});

test("readPreferences: a missing file, bad JSON and a bad tag give null", () => {
  const env = envOf();
  assert.deepEqual(readPreferences(env), { language: null, file: preferencesPath(env), error: null });
  fs.mkdirSync(path.dirname(preferencesPath(env)), { recursive: true });
  fs.writeFileSync(preferencesPath(env), "{nope");
  const bad = readPreferences(env);
  assert.equal(bad.language, null);
  assert.match(bad.error, /JSON/);
  fs.writeFileSync(preferencesPath(env), JSON.stringify({ language: "../etc" }));
  assert.deepEqual(readPreferences(env).language, null);
  assert.equal(parsePreferences("[1]").data, null);
});

test("writePreferences creates settings.yml, not preferences.json, and leaves no temporary file", () => {
  const env = envOf();
  const { file } = writePreferences(env, { language: "zh-CN" });
  assert.equal(file, settingsPath(env));
  assert.equal(YAML.parse(fs.readFileSync(file, "utf8")).report.language, "zh-CN");
  assert.equal(fs.existsSync(preferencesPath(env)), false, "a missing preferences.json is not created");
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f !== "settings.yml.lock"), ["settings.yml"]);
  assert.equal(readPreferences(env).language, "zh-CN");
});

test("writePreferences keeps the comments and the other keys of settings.yml", () => {
  const env = envOf();
  fs.mkdirSync(path.dirname(settingsPath(env)), { recursive: true });
  const before = "# machine settings\nprofiles:\n  default: top3 # the default\nrepos:\n  acme/widgets:\n    review:\n      maxReviewers: 2\nreport:\n  language: en # the board\n";
  fs.writeFileSync(settingsPath(env), before);
  writePreferences(env, { language: "ja" });
  writePreferences(env, { language: "zh-CN" });
  assert.equal(fs.readFileSync(settingsPath(env), "utf8"), before.replace("language: en", "language: zh-CN"));
  assert.deepEqual(fs.readdirSync(path.dirname(settingsPath(env))).filter((f) => f.endsWith(".tmp")), []);
});

test("readPreferences: preferences.json alone while it exists (the order of the host layer), else report.language of settings.yml", () => {
  const env = envOf();
  fs.mkdirSync(path.dirname(settingsPath(env)), { recursive: true });
  assert.equal(readPreferences(env).language, null, "no file at all");
  fs.writeFileSync(settingsPath(env), "report:\n  language: de\n");
  assert.equal(readPreferences(env).language, "de", "no preferences.json: settings.yml");
  fs.writeFileSync(preferencesPath(env), JSON.stringify({ language: "fr" }));
  assert.equal(readPreferences(env).language, "fr", "preferences.json outranks settings.yml");
  fs.writeFileSync(preferencesPath(env), "{}");
  assert.equal(readPreferences(env).language, null, "a file with no valid tag still decides, as the host layer does");
  fs.writeFileSync(preferencesPath(env), "{nope");
  assert.equal(readPreferences(env).language, null);
  fs.rmSync(preferencesPath(env));
  fs.writeFileSync(settingsPath(env), "report:\n  language: ../x\n");
  assert.equal(readPreferences(env).language, null, "a bad tag in settings.yml");
  fs.writeFileSync(settingsPath(env), "report: [unclosed\n  - : :");
  assert.equal(readPreferences(env).language, null, "invalid YAML never throws");
});

test("old layout: after a CLI write of report.language the board and the resolver show the same language", () => {
  const env = envOf();
  fs.mkdirSync(path.dirname(preferencesPath(env)), { recursive: true });
  fs.writeFileSync(preferencesPath(env), JSON.stringify({ language: "fr" }));
  editSettings({ "report.language": "de" }, { env });
  const root = tmp("apm-pref-cli-");
  fs.mkdirSync(path.join(root, ".github"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), fs.readFileSync(new URL("../workflow/templates/apm.example.yml", import.meta.url), "utf8").replace("[octocat]", "[alice]"));
  const store = new ConfigStore({ root, slug: "acme/widgets", env: { ...env, XDG_STATE_HOME: tmp("apm-pref-state-") }, now: () => Date.parse("2026-12-25T10:00:00Z") });
  fs.mkdirSync(store.profilesDir, { recursive: true });
  fs.writeFileSync(store.activeFile, "");
  const resolved = getIn(resolveConfig(store).config, ["report", "language"]);
  assert.equal(readPreferences(env).language, resolved);
  assert.equal(resolved, "fr");
});

test("writePreferences also updates an existing preferences.json, so an old-layout repository follows the board", () => {
  const env = envOf();
  fs.mkdirSync(path.dirname(preferencesPath(env)), { recursive: true });
  fs.writeFileSync(preferencesPath(env), JSON.stringify({ language: "en", other: { a: 1 } }));
  writePreferences(env, { language: "ja" });
  assert.deepEqual(JSON.parse(fs.readFileSync(preferencesPath(env), "utf8")), { language: "ja", other: { a: 1 } });
  assert.equal(YAML.parse(fs.readFileSync(settingsPath(env), "utf8")).report.language, "ja");
  const root = tmp("apm-pref-old-");
  fs.mkdirSync(path.join(root, ".github"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), fs.readFileSync(new URL("../workflow/templates/apm.example.yml", import.meta.url), "utf8").replace("[octocat]", "[alice]"));
  const store = new ConfigStore({ root, slug: "acme/widgets", env: { ...env, XDG_STATE_HOME: tmp("apm-pref-state-") }, now: () => Date.parse("2026-12-25T10:00:00Z") });
  fs.mkdirSync(store.profilesDir, { recursive: true });
  fs.writeFileSync(store.activeFile, "");
  assert.equal(getIn(resolveConfig(store).config, ["report", "language"]), "ja");
});

test("writePreferences writes nothing when settings.yml is not valid YAML or the old file cannot be read", () => {
  const env = envOf();
  fs.mkdirSync(path.dirname(settingsPath(env)), { recursive: true });
  fs.writeFileSync(settingsPath(env), "report: [unclosed\n  - : :");
  fs.writeFileSync(preferencesPath(env), JSON.stringify({ language: "en" }));
  assert.throws(() => writePreferences(env, { language: "ja" }), /not valid YAML/);
  assert.equal(fs.readFileSync(settingsPath(env), "utf8"), "report: [unclosed\n  - : :");
  assert.deepEqual(JSON.parse(fs.readFileSync(preferencesPath(env), "utf8")), { language: "en" });
});

test("writePreferences keeps the other keys and replaces an unreadable file", () => {
  const env = envOf();
  fs.mkdirSync(path.dirname(preferencesPath(env)), { recursive: true });
  fs.writeFileSync(preferencesPath(env), JSON.stringify({ language: "en", other: { a: 1 } }));
  writePreferences(env, { language: "zh-CN" });
  assert.deepEqual(JSON.parse(fs.readFileSync(preferencesPath(env), "utf8")), { language: "zh-CN", other: { a: 1 } });
  fs.writeFileSync(preferencesPath(env), "{broken");
  writePreferences(env, { language: "en" });
  assert.deepEqual(JSON.parse(fs.readFileSync(preferencesPath(env), "utf8")), { language: "en" });
});

test("writePreferences fails when the file exists but cannot be read, and leaves it as it was", () => {
  const env = envOf();
  // A directory in place of the file: the read fails with EISDIR, not ENOENT.
  fs.mkdirSync(preferencesPath(env), { recursive: true });
  assert.throws(() => writePreferences(env, { language: "zh-CN" }), (e) => e.code === "EISDIR");
  assert.ok(fs.statSync(preferencesPath(env)).isDirectory());
  assert.equal(fs.existsSync(settingsPath(env)), false, "settings.yml is not written either");
});

test("writePreferences refuses a value that is not a language tag and writes nothing", () => {
  const env = envOf();
  for (const language of ["", "../x", "EN", undefined, 3]) assert.throws(() => writePreferences(env, { language }), /not a language tag/);
  assert.equal(fs.existsSync(preferencesPath(env)), false);
  assert.equal(fs.existsSync(settingsPath(env)), false);
});

test("a write shows as report.language from the host layer, and a profile still wins", () => {
  const root = tmp("apm-pref-repo-");
  fs.mkdirSync(path.join(root, ".github"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), fs.readFileSync(new URL("../workflow/templates/apm.example.yml", import.meta.url), "utf8").replace("[octocat]", "[alice]"));
  const env = { ...envOf(), XDG_STATE_HOME: tmp("apm-pref-state-") };
  const store = new ConfigStore({ root, slug: "acme/widgets", env, now: () => Date.parse("2026-12-25T10:00:00Z") });
  fs.mkdirSync(store.profilesDir, { recursive: true });
  // The host layer belongs to the old layout, which an `active` file selects.
  fs.writeFileSync(store.activeFile, "");
  writePreferences(env, { language: "ja" });
  const withHost = resolveConfig(store);
  assert.equal(getIn(withHost.config, ["report", "language"]), "ja");
  assert.equal(explain(withHost, "report.language").chain.at(-1).layer, "host");
  fs.writeFileSync(store.profileFile("p"), "report:\n  language: de\n");
  store.use("p", "alice");
  const withProfile = resolveConfig(store);
  assert.equal(getIn(withProfile.config, ["report", "language"]), "de");
  assert.equal(explain(withProfile, "report.language").chain.at(-1).layer, "profile");
});

test("readTimeZone: the host zone, a stored zone and an invalid stored zone, with the legacy language file present", () => {
  const env = envOf();
  const host = hostTimeZone();
  assert.deepEqual(readTimeZone(env), { timeZone: host, hostTimeZone: host, timeZoneSource: "host-zone" });
  fs.mkdirSync(path.dirname(settingsPath(env)), { recursive: true });
  fs.writeFileSync(settingsPath(env), "report:\n  timeZone: Pacific/Auckland\n");
  assert.deepEqual(readTimeZone(env), { timeZone: "Pacific/Auckland", hostTimeZone: host, timeZoneSource: "settings" });
  fs.writeFileSync(preferencesPath(env), JSON.stringify({ language: "fr" }));
  assert.equal(readPreferences(env).language, "fr", "the legacy file still supplies the language");
  assert.equal(readTimeZone(env).timeZone, "Pacific/Auckland", "and the zone still comes from settings.yml");
  fs.writeFileSync(settingsPath(env), "report:\n  timeZone: Mars/Base\n");
  assert.deepEqual(readTimeZone(env), { timeZone: host, hostTimeZone: host, timeZoneSource: "host-zone" });
  fs.writeFileSync(settingsPath(env), "report: [unclosed\n  - : :");
  assert.equal(readTimeZone(env).timeZoneSource, "host-zone", "invalid YAML never throws");
});

test("independent saves in either order keep the other preference, the comments and unrelated keys", () => {
  for (const order of [["language", "timeZone"], ["timeZone", "language"]]) {
    const env = envOf();
    fs.mkdirSync(path.dirname(settingsPath(env)), { recursive: true });
    fs.writeFileSync(settingsPath(env), "# machine\nprofiles:\n  default: top3 # keep\nreport:\n  language: en\n");
    fs.writeFileSync(preferencesPath(env), JSON.stringify({ language: "en", other: 1 }));
    for (const key of order) writePreferences(env, key === "language" ? { language: "de" } : { timeZone: "Asia/Tokyo" });
    const raw = YAML.parse(fs.readFileSync(settingsPath(env), "utf8"));
    assert.deepEqual(raw.report, { language: "de", timeZone: "Asia/Tokyo" }, order.join(","));
    assert.equal(raw.profiles.default, "top3");
    assert.match(fs.readFileSync(settingsPath(env), "utf8"), /# machine/);
    assert.deepEqual(JSON.parse(fs.readFileSync(preferencesPath(env), "utf8")), { language: "de", other: 1 });
  }
});

test("a zone save leaves preferences.json alone, and a language-only call works as before", () => {
  const env = envOf();
  fs.mkdirSync(path.dirname(preferencesPath(env)), { recursive: true });
  const old = JSON.stringify({ language: "fr" });
  fs.writeFileSync(preferencesPath(env), old);
  writePreferences(env, { timeZone: "UTC" });
  assert.equal(fs.readFileSync(preferencesPath(env), "utf8"), old);
  assert.equal(readTimeZone(env).timeZone, "UTC");
  assert.equal(writePreferences(env, { language: "ja" }).language, "ja");
});

test("writePreferences refuses an empty string, an unknown name and a numeric offset before any write", () => {
  const env = envOf();
  fs.mkdirSync(path.dirname(settingsPath(env)), { recursive: true });
  const before = "report:\n  language: en\n";
  fs.writeFileSync(settingsPath(env), before);
  for (const bad of ["", "Mars/Base", "+08:00", "-5", "UTC+8", 5, {}]) {
    assert.throws(() => writePreferences(env, { timeZone: bad }), /not a time zone/, JSON.stringify(bad));
  }
  assert.throws(() => writePreferences(env, {}), /not a language tag/);
  assert.equal(fs.readFileSync(settingsPath(env), "utf8"), before);
  writePreferences(env, { timeZone: "UTC" });
  assert.equal(readTimeZone(env).timeZone, "UTC");
});

test("a reset removes report.timeZone alone", () => {
  const env = envOf();
  fs.mkdirSync(path.dirname(settingsPath(env)), { recursive: true });
  fs.writeFileSync(settingsPath(env), "report:\n  language: de\n  timeZone: Asia/Tokyo\nprofiles:\n  default: top3\n");
  writePreferences(env, { timeZone: null });
  assert.deepEqual(YAML.parse(fs.readFileSync(settingsPath(env), "utf8")), { report: { language: "de" }, profiles: { default: "top3" } });
  assert.equal(readTimeZone(env).timeZoneSource, "host-zone");
  writePreferences(env, { timeZone: null });
});
