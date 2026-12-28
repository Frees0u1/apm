// The board i18n module (client/i18n): catalogs, fallback, values, plurals, hook and glossary. Pure, no network.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { CATALOGS } from "../client/i18n/catalogs/index.ts";
import en from "../client/i18n/catalogs/en.ts";
import { availableLanguages, createI18n, getLanguage, setLanguage, t, useT, type Catalog, type MessageKey } from "../client/i18n/index.ts";
import { KEPT_TERMS, keptTermsIn } from "../client/i18n/glossary.ts";
import { catalogProblems } from "./i18n-catalog-check.ts";

const zhCN: Catalog = { meta: { tag: "zh-CN", name: "简体中文" }, messages: { "i18n.sample.title": "看板" } };
const zh: Catalog = { meta: { tag: "zh", name: "中文" }, messages: { "i18n.sample.greeting": "你好，{name}" } };
const ru: Catalog = {
  meta: { tag: "ru", name: "Русский" },
  messages: { "i18n.sample.items": { one: "{count} задача", few: "{count} задачи", other: "{count} задач" } },
};

test("every catalog file in the folder is in the list", () => {
  const files = readdirSync(new URL("../client/i18n/catalogs/", import.meta.url)).filter((f) => f.endsWith(".ts") && f !== "index.ts");
  const tags = CATALOGS.map((c) => c.meta.tag).sort();
  assert.deepEqual(files.map((f) => f.replace(/\.ts$/, "")).sort(), tags);
});

test("every catalog has a canonical tag", () => {
  for (const c of CATALOGS) assert.equal(Intl.getCanonicalLocales(c.meta.tag)[0], c.meta.tag, `tag ${c.meta.tag}`);
});

test("every catalog is complete: all English keys, no extra key, every kept term", () => {
  for (const c of CATALOGS) assert.deepEqual(catalogProblems(c, en), [], c.meta.tag);
});

test("the catalog check reports a dropped placeholder and an added placeholder", () => {
  const english = { messages: { a: "Hello, {name}", b: { one: "{count} item", other: "{count} items of {owner}" } } };
  const tag = { tag: "xx" };
  assert.deepEqual(catalogProblems({ meta: tag, messages: { a: "你好", b: { other: "{count} 项，{owner}" } } }, english), ["xx: key a lacks placeholder {name}"]);
  assert.deepEqual(catalogProblems({ meta: tag, messages: { a: "你好，{name}，{user}", b: { one: "一项", other: "{count} 项，{owner}" } } }, english), [
    "xx: key a adds placeholder {user}",
    "xx: key b lacks placeholder {count}",
  ]);
});

test("the catalog check reports a missing key, an extra key and a dropped kept term", () => {
  const english = { messages: { a: "Open a PR", b: { one: "{count} Agent", other: "{count} Agent tasks" }, c: "Plain" } };
  const tag = { tag: "xx" };
  assert.deepEqual(catalogProblems({ meta: tag, messages: { a: "打开PR", b: "{count}" } }, english), ["xx: missing key c", "xx: key b lacks kept term Agent"]);
  assert.deepEqual(catalogProblems({ meta: tag, messages: { a: "打开PR", b: { one: "{count} Agent", other: "{count} Agent" }, c: "x", d: "y" } }, english), ["xx: extra key d"]);
  assert.deepEqual(catalogProblems({ meta: tag, messages: { a: "打开拉取请求", b: { few: "{count} 个", other: "{count} Agent" }, c: "x" } }, english), [
    "xx: key a lacks kept term PR",
    "xx: key b lacks kept term Agent",
  ]);
});

test("a regional catalog serves its base language and its sibling regions", () => {
  const i = createI18n([en, zhCN]);
  for (const tag of ["zh", "zh-TW", "ZH-hk"]) {
    i.setLanguage(tag);
    assert.equal(i.getLanguage(), "zh-CN", tag);
  }
});

test("an extra catalog resolves with no change to the lookup", () => {
  const i = createI18n([en, zhCN]);
  assert.deepEqual(i.availableLanguages(), [{ tag: "en", name: "English" }, { tag: "zh-CN", name: "简体中文" }]);
  i.setLanguage("zh-CN");
  assert.equal(i.t("i18n.sample.title"), "看板");
});

test("the default language is en, and the module store lists it", () => {
  assert.equal(getLanguage(), "en");
  assert.equal(t("i18n.sample.title"), "Board");
  assert.deepEqual(availableLanguages(), [{ tag: "en", name: "English" }, { tag: "zh-CN", name: "简体中文" }]);
});

test("a missing key gives the English text; zh-CN goes through zh to en", () => {
  const i = createI18n([en, zhCN, zh]);
  i.setLanguage("zh-CN");
  assert.equal(i.t("i18n.sample.title"), "看板"); // exact tag
  assert.equal(i.t("i18n.sample.greeting", { name: "A" }), "你好，A"); // base language
  assert.equal(i.t("i18n.sample.items", { count: 2 }), "2 items"); // English
  assert.equal(i.t("no.such.key" as MessageKey), "no.such.key"); // no catalog has it
});

test("an unknown tag resolves to en; a regional tag resolves to its base language", () => {
  const i = createI18n([en, zh]);
  i.setLanguage("xx");
  assert.equal(i.getLanguage(), "en");
  i.setLanguage("zh-TW");
  assert.equal(i.getLanguage(), "zh");
});

test("named values go into the text and a missing value stays visible", () => {
  assert.equal(t("i18n.sample.greeting", { name: "Ada" }), "Hello, Ada");
  assert.equal(t("i18n.sample.greeting"), "Hello, {name}");
  assert.equal(t("i18n.sample.greeting", {}), "Hello, {name}");
  const i = createI18n([{ meta: en.meta, messages: { "i18n.sample.greeting": "{constructor} {toString}" } }]);
  assert.equal(i.t("i18n.sample.greeting", {}), "{constructor} {toString}"); // no inherited property fills a name
});

test("subscribe tells a listener once per language change, not for the same language, not after unsubscribe", () => {
  const i = createI18n([en, zhCN]);
  let calls = 0;
  const off = i.subscribe(() => calls++);
  i.setLanguage("zh-CN");
  assert.equal(calls, 1);
  i.setLanguage("zh-CN");
  assert.equal(calls, 1);
  off();
  i.setLanguage("en");
  assert.equal(calls, 1);
});

test("count chooses the plural form, and a missing category falls back to other", () => {
  assert.equal(t("i18n.sample.items", { count: 1 }), "1 item");
  assert.equal(t("i18n.sample.items", { count: 0 }), "0 items");
  assert.equal(t("i18n.sample.items", { count: 5 }), "5 items");
  const i = createI18n([en, ru]);
  i.setLanguage("ru");
  assert.equal(i.t("i18n.sample.items", { count: 3 }), "3 задачи");
  assert.equal(i.t("i18n.sample.items", { count: 5 }), "5 задач");
  assert.equal(i.t("i18n.sample.items", { count: 21 }), "21 задача"); // `one` in ru
  assert.equal(i.t("i18n.sample.items"), "{count} задач"); // no count: other
});

test("without Intl.PluralRules the plural is one or other", () => {
  const saved = Intl.PluralRules;
  Object.defineProperty(Intl, "PluralRules", { value: undefined, configurable: true, writable: true });
  try {
    assert.equal(t("i18n.sample.items", { count: 1 }), "1 item");
    assert.equal(t("i18n.sample.items", { count: 2 }), "2 items");
  } finally {
    Object.defineProperty(Intl, "PluralRules", { value: saved, configurable: true, writable: true });
  }
});

test("useT gives the text of the new language after setLanguage, with no reload", () => {
  const i = createI18n([en, zhCN]);
  const View = () => createElement("p", null, i.useT()("i18n.sample.title"));
  assert.match(renderToString(createElement(View)), />Board</);
  i.setLanguage("zh-CN");
  assert.match(renderToString(createElement(View)), />看板</);
  assert.equal(typeof useT, "function");
});

test("a non-English catalog key that English lacks is a type error", () => {
  const bad: Catalog = {
    meta: { tag: "xx", name: "X" },
    // @ts-expect-error "no.such.key" is not a key of the English catalog
    messages: { "no.such.key": "x" },
  };
  assert.equal(bad.meta.tag, "xx");
});

test("the glossary keeps AI, Agent, For you, PR and Rebase and finds them as whole words", () => {
  for (const term of ["AI", "Agent", "For you", "PR", "Rebase"]) assert.ok(KEPT_TERMS.includes(term), term);
  assert.deepEqual(keptTermsIn("The Agent opens a PR after an AI review For you"), ["AI", "Agent", "For you", "PR"]);
  assert.deepEqual(keptTermsIn("Said, PRAISE the AGENTS; no rebase here"), []);
  assert.deepEqual(keptTermsIn("Rebase."), ["Rebase"]);
  assert.deepEqual(keptTermsIn("打开PR"), ["PR"]);
  assert.deepEqual(keptTermsIn("PRAISE"), []);
});

test("setLanguage on the module store is a no-op for the active language", () => {
  setLanguage("en");
  assert.equal(getLanguage(), "en");
});

test("the Settings language list shows each catalog by its own name, and a pick switches the language at once", () => {
  const i18n = createI18n([en, zhCN]);
  assert.deepEqual(i18n.availableLanguages().map((l) => l.name), ["English", "简体中文"]);
  assert.equal(i18n.getLanguage(), "en");
  let renders = 0;
  i18n.subscribe(() => renders++);
  i18n.setLanguage("zh-CN");
  assert.equal(i18n.t("i18n.sample.title"), "看板");
  assert.equal(renders, 1);
  i18n.setLanguage("fr");
  assert.equal(i18n.getLanguage(), "en", "a tag with no catalog falls back to English");
});

test("every Settings language key is in English", () => {
  for (const key of ["settings.language.title", "settings.language.row", "settings.language.choose", "settings.language.saved", "settings.language.failed"]) {
    assert.ok(key in en.messages, key);
  }
});
