// The host preferences store (server/preferences.mjs): validated, merging, atomic writes in a temporary config home.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { explain, getIn, resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { isLanguageTag, parsePreferences, readPreferences, writePreferences } from "../server/preferences.mjs";
import { preferencesPath } from "../server/apm-paths.mjs";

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

test("writePreferences creates the config home, writes the tag and leaves no temporary file", () => {
  const env = envOf();
  const { file } = writePreferences(env, { language: "zh-CN" });
  assert.equal(file, preferencesPath(env));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { language: "zh-CN" });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["preferences.json"]);
  assert.equal(readPreferences(env).language, "zh-CN");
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
  assert.deepEqual(fs.readdirSync(path.dirname(preferencesPath(env))), ["preferences.json"]);
});

test("writePreferences refuses a value that is not a language tag and writes nothing", () => {
  const env = envOf();
  for (const language of ["", "../x", "EN", undefined, 3]) assert.throws(() => writePreferences(env, { language }), /not a language tag/);
  assert.equal(fs.existsSync(preferencesPath(env)), false);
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
