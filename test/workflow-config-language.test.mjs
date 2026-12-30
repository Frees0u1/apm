import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { explain, getIn, resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { applyLanguage, formatLanguage, languageIsEmpty, moveLanguageKey, planLanguage } from "../workflow/lib/config/migrate-language.mjs";
import { migrate } from "../workflow/lib/config/commands.mjs";
import { parseConfig } from "../workflow/lib/config.mjs";
import { preferencesPath } from "../server/apm-paths.mjs";
import YAML from "yaml";

const NOW = Date.parse("2026-12-25T10:00:00Z");
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const TEMPLATE = fs.readFileSync(new URL("../workflow/templates/apm.example.yml", import.meta.url), "utf8").replace("[octocat]", "[alice]");
const read = (file) => fs.readFileSync(file, "utf8");

test("language: preserve the exact text outside the move", () => {
  const fixture = (name) => read(new URL(`./fixtures/migrate-language/${name}.yml`, import.meta.url));
  for (const format of [s => s, s => s.trimEnd().replaceAll("\n", "\r\n")]) {
    const { root, store } = setup({ example: format(fixture("before")) });
    applyLanguage(store);
    assert.equal(read(path.join(root, ".github", "apm.example.yml")), format(fixture("after")));
  }
});

test("language: keep short comment indents and an empty intake mapping", () => {
  for (const comment of ["# Text language", "### Text language", " # Text language"]) {
    const { root, store } = setup({ example: `intake: # Input: text\n${comment}\n  language: en\n` });
    applyLanguage(store);
    assert.equal(read(path.join(root, ".github", "apm.example.yml")),
      `intake: {} # Input: text\nsubmit:\n  ${comment.trimStart()}\n  language: en\n`);
  }
  const { root, store } = setup({ example: 'intake:\n  language: ""' });
  applyLanguage(store);
  assert.equal(read(path.join(root, ".github", "apm.example.yml")), "intake: {}");
});

test("language: refuse unsafe mappings and references", () => {
  for (const example of [
    "intake: {language: en}\n",
    "intake:\n  language: en\nsubmit: {other: true}\n",
    "intake:\n  language: &lang en\n",
    "default: &lang en\nintake:\n  language: *lang\n",
  ]) {
    const { root, store } = setup({ example });
    const plan = planLanguage(store);
    assert.deepEqual(plan.files, []);
    assert.match(formatLanguage(plan), /blocked: .*edit it by hand/);
    assert.throws(() => applyLanguage(store), /edit it by hand/);
    assert.equal(read(path.join(root, ".github", "apm.example.yml")), example);
  }
});

// The template as a repository from before the change wrote it: `intake.language` and no `submit`.
const SUBMIT = /# The language of GitHub text[\s\S]*?\nsubmit:\n {2}language: en\n/;
const old = (language, extra = "") => TEMPLATE.replace(SUBMIT, "").replace(/(intake:\n {2}state: Triage[^\n]*\n)/, `$1  language: ${language}${extra}\n`);

function setup({ example = TEMPLATE } = {}) {
  const root = tmp("apm-lang-repo-");
  fs.mkdirSync(path.join(root, ".github"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), example);
  const env = { APM_CONFIG_HOME: tmp("apm-lang-home-"), XDG_STATE_HOME: tmp("apm-lang-state-"), HOME: "/nonexistent" };
  const store = new ConfigStore({ root, slug: "acme/widgets", env, now: () => NOW });
  fs.mkdirSync(store.profilesDir, { recursive: true });
  return { root, store, env };
}

test("language: the template sets submit.language and has no intake.language", () => {
  const doc = YAML.parse(TEMPLATE);
  assert.deepEqual(doc.submit, { language: "en" });
  assert.equal(doc.intake.language, undefined);
  assert.deepEqual(parseConfig(TEMPLATE).errors, []);
  assert.equal(parseConfig(TEMPLATE).config.submit.language, "en");
});

test("language: the old template has intake.language, and the config loads it with a warning that applies its value", () => {
  const text = old("zh-CN");
  assert.match(YAML.parse(text).intake.language, /zh-CN/);
  const r = parseConfig(text);
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some((e) => /^intake\.language: renamed to submit\.language; .*apm-flow migrate/.test(e)));
  assert.equal(r.config.submit.language, "zh-CN");
  // An empty old value keeps the default; a bad one is an error under the new name.
  assert.equal(parseConfig(old("")).config.submit.language, "en");
  assert.deepEqual(parseConfig(old("")).errors, []);
  assert.ok(parseConfig(old("English")).errors.some((e) => /^submit\.language: /.test(e)));
});

test("language: moveLanguageKey moves a value, drops an empty one and one that submit.language outranks", () => {
  const edit = (text) => {
    const doc = YAML.parseDocument(text);
    const action = moveLanguageKey(doc);
    return { action, text: String(doc) };
  };
  const moved = edit("intake:\n  state: Triage\n  # the issue language\n  language: zh-CN\n  guidance: x\nnativeStatus: false\n");
  assert.equal(moved.action, "move");
  assert.deepEqual(YAML.parse(moved.text), { intake: { state: "Triage", guidance: "x" }, submit: { language: "zh-CN" }, nativeStatus: false });
  assert.match(moved.text, /# the issue language\n\s+language: zh-CN/, "the comment moves with the key");
  assert.equal(edit("intake:\n  language: \"\"\n").action, "drop");
  assert.deepEqual(YAML.parse(edit("intake:\n  language: \"\"\n").text).submit, undefined);
  const set = edit("intake:\n  language: zh-CN\nsubmit:\n  language: en\n");
  assert.deepEqual([set.action, YAML.parse(set.text).submit], ["drop", { language: "en" }]);
  assert.equal(edit("intake:\n  state: Triage\n").action, null);
  assert.equal(edit("nativeStatus: false\n").action, null);
  assert.throws(() => moveLanguageKey(YAML.parseDocument("intake:\n  language: zh-CN\nsubmit: en\n")), /submit is not a mapping/);
});

test("language: an empty `submit:` key takes the moved value in place, with no second key", () => {
  const { root, store } = setup({ example: "intake:\n  state: Triage\n  language: zh-CN\nsubmit:\nnativeStatus: false\n" });
  assert.deepEqual(planLanguage(store).files.map((f) => f.action), ["move"]);
  assert.deepEqual(applyLanguage(store), { files: 1 });
  const text = read(path.join(root, ".github", "apm.example.yml"));
  assert.equal(text.match(/^submit:/gm).length, 1, text);
  assert.deepEqual(YAML.parse(text), { intake: { state: "Triage" }, submit: { language: "zh-CN" }, nativeStatus: false });
  assert.ok(languageIsEmpty(planLanguage(store)));
});

test("language: apm-flow migrate moves intake.language in the example file, and a second run changes nothing", () => {
  const { root, store } = setup({ example: old("zh-CN") });
  const file = path.join(root, ".github", "apm.example.yml");
  const plan = planLanguage(store);
  assert.deepEqual(plan.files.map((f) => f.action), ["move"]);
  assert.match(formatLanguage(plan), /would move intake\.language to submit\.language in \.github\/apm\.example\.yml/);
  const ghFor = () => null;
  const dry = migrate(store, { ghFor, by: "alice" });
  assert.match(dry.out, /acme\/widgets: would move intake\.language to submit\.language/);
  assert.match(read(file), /intake:[\s\S]*language: zh-CN/, "a dry run writes nothing");
  assert.deepEqual(applyLanguage(store), { files: 1 });
  const doc = YAML.parse(read(file));
  assert.equal(doc.submit.language, "zh-CN");
  assert.equal(doc.intake.language, undefined);
  assert.deepEqual(parseConfig(read(file)).errors, []);
  const again = planLanguage(store);
  assert.ok(languageIsEmpty(again));
  assert.match(formatLanguage(again), /nothing to migrate for the language key/);
  assert.deepEqual(applyLanguage(store), { files: 0 });
  assert.match(migrate(store, { ghFor, by: "alice" }).out, /nothing to migrate for the language key/);
});

test("language: an empty intake.language is dropped, and so is one that submit.language outranks", () => {
  const empty = setup({ example: old('""') });
  assert.deepEqual(planLanguage(empty.store).files.map((f) => f.action), ["drop"]);
  applyLanguage(empty.store);
  assert.equal(YAML.parse(read(path.join(empty.root, ".github", "apm.example.yml"))).intake.language, undefined);
  const both = setup({ example: TEMPLATE.replace(/(intake:\n {2}state: Triage[^\n]*\n)/, "$1  language: zh-CN\n") });
  assert.deepEqual(planLanguage(both.store).files.map((f) => f.action), ["drop"]);
  applyLanguage(both.store);
  assert.equal(YAML.parse(read(path.join(both.root, ".github", "apm.example.yml"))).submit.language, "en");
});

test("language: a submit that is not a mapping is an error to fix by hand, never a write", () => {
  const { root, store } = setup({ example: `${old("zh-CN")}`.replace(/\nnativeStatus/, "\nsubmit: en\nnativeStatus") });
  const plan = planLanguage(store);
  assert.equal(plan.files.length, 0);
  assert.match(plan.errors[0], /submit is not a mapping; edit it by hand/);
  assert.match(formatLanguage(plan), /blocked:/);
  assert.match(read(path.join(root, ".github", "apm.example.yml")), /language: zh-CN/);
});

test("migration host layer: preferences.json gives report.language between the repository and the profile", () => {
  const { store, env } = setup({ example: `${TEMPLATE}report:\n  language: fr\n` });
  // The host layer belongs to the old layout, which an `active` file selects.
  fs.writeFileSync(store.activeFile, "");
  const layerOf = (r) => r.layers.map((l) => l.layer);
  const without = resolveConfig(store, { local: true });
  assert.deepEqual(layerOf(without), ["kit", "repo"], "no file, no host layer");
  assert.equal(getIn(without.config, ["report", "language"]), "fr");
  fs.writeFileSync(preferencesPath(env), JSON.stringify({ language: "zh-CN" }));
  const withHost = resolveConfig(store, { local: true });
  assert.deepEqual(layerOf(withHost), ["kit", "repo", "host"]);
  assert.equal(getIn(withHost.config, ["report", "language"]), "zh-CN", "the host layer outranks the repository");
  const chain = explain(withHost, "report.language").chain.map((s) => [s.layer, s.value]);
  assert.deepEqual(chain, [["kit", "en"], ["repo", "fr"], ["host", "zh-CN"]]);
  // A profile outranks the host layer.
  fs.writeFileSync(store.profileFile("p"), "report:\n  language: de\n");
  store.use("p", "alice");
  const withProfile = resolveConfig(store, { local: true });
  assert.deepEqual(layerOf(withProfile), ["kit", "repo", "host", "profile"]);
  assert.equal(getIn(withProfile.config, ["report", "language"]), "de");
});

test("migration host layer: a change of preferences.json shows at once (the cache is stamped), and a bad file is ignored", () => {
  const { store, env } = setup();
  fs.writeFileSync(store.activeFile, "");
  const file = preferencesPath(env);
  assert.equal(getIn(resolveConfig(store, { local: true }).config, ["report", "language"]), "en");
  fs.writeFileSync(file, JSON.stringify({ language: "ja" }));
  assert.equal(getIn(resolveConfig(store, { local: true }).config, ["report", "language"]), "ja");
  fs.writeFileSync(file, JSON.stringify({ language: "zh-CN", other: 1 }));
  assert.equal(getIn(resolveConfig(store, { local: true }).config, ["report", "language"]), "zh-CN");
  // An invalid tag, a wrong type and corrupt JSON add no layer; only the corrupt file warns.
  for (const bad of [JSON.stringify({ language: "English" }), JSON.stringify({ language: 7 }), JSON.stringify([]), "{ not json"]) {
    fs.writeFileSync(file, bad);
    const r = resolveConfig(store, { local: true });
    assert.deepEqual(r.layers.map((l) => l.layer), ["kit", "repo"], bad);
    assert.equal(getIn(r.config, ["report", "language"]), "en");
    assert.equal(r.warnings.some((w) => /preferences\.json/.test(w)), bad === "{ not json", bad);
    assert.deepEqual(r.errors, [], bad);
  }
  fs.rmSync(file);
  assert.deepEqual(resolveConfig(store, { local: true }).layers.map((l) => l.layer), ["kit", "repo"]);
});

test("host layer: preferencesPath is preferences.json in the config home", () => {
  assert.equal(preferencesPath({ APM_CONFIG_HOME: "/tmp/apm-home" }), path.join("/tmp/apm-home", "preferences.json"));
  assert.equal(preferencesPath({ HOME: "/h" }), path.join("/h", ".config", "apm", "preferences.json"));
});
