// Shared i18n catalogs (shared/i18n/catalogs) and Node render helper (shared/i18n/render.mjs). Pure, no network.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import ts from "typescript";
import sharedEn, { type Message } from "../shared/i18n/catalogs/en.mjs";
import sharedZhCN from "../shared/i18n/catalogs/zh-CN.mjs";
import { createLookup, renderMessage, SHARED_CATALOGS, type EngineMessage, type WireMessage } from "../shared/i18n/render.mjs";
import { checkSharedCatalog, mergeSharedCatalogs } from "../client/i18n/catalogs/index.ts";
import { keptTermsIn } from "../client/i18n/glossary.ts";
import { availableLanguages, createI18n, t, useT, type Catalog } from "../client/i18n/index.ts";

const PLURAL_FORMS = new Set(["zero", "one", "two", "few", "many", "other"]);

// Extract the literal property names declared on `type Messages = { ... }` in a `.d.mts` file.
function declaredCatalogKeys(source: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  for (const stmt of sf.statements) {
    if (!ts.isTypeAliasDeclaration(stmt) || stmt.name.text !== "Messages") continue;
    if (!ts.isTypeLiteralNode(stmt.type)) continue;
    return stmt.type.members
      .filter(ts.isPropertySignature)
      .map((m) => (ts.isStringLiteral(m.name) ? m.name.text : m.name.getText(sf)));
  }
  throw new Error(`No declared Messages type found in ${fileName}`);
}

test("every shared catalog file has a paired .d.mts and is in SHARED_CATALOGS", () => {
  const dir = new URL("../shared/i18n/catalogs/", import.meta.url);
  const entries = readdirSync(dir);
  const mjsFiles = entries.filter((f) => f.endsWith(".mjs")).sort();
  const dmtsFiles = entries.filter((f) => f.endsWith(".d.mts")).sort();
  assert.deepEqual(
    dmtsFiles.map((f) => f.replace(/\.d\.mts$/, "")),
    mjsFiles.map((f) => f.replace(/\.mjs$/, "")),
  );
  assert.deepEqual(
    mjsFiles.map((f) => f.replace(/\.mjs$/, "")),
    SHARED_CATALOGS.map((c) => c.meta.tag).sort(),
  );
});

test("every shared catalog holds only kit.* keys, valid values, and a canonical tag", () => {
  for (const catalog of SHARED_CATALOGS) {
    assert.equal(Intl.getCanonicalLocales(catalog.meta.tag)[0], catalog.meta.tag, `tag ${catalog.meta.tag}`);
    for (const [key, value] of Object.entries(catalog.messages)) {
      assert.ok(key.startsWith("kit."), `${catalog.meta.tag}: key ${key} must start with kit.`);
      if (typeof value === "string") continue;
      assert.ok(value && typeof value === "object", `${catalog.meta.tag}: ${key} must be string or plural object`);
      assert.equal(typeof value.other, "string", `${catalog.meta.tag}: ${key} plural must have string other`);
      for (const [form, text] of Object.entries(value)) {
        assert.ok(PLURAL_FORMS.has(form), `${catalog.meta.tag}: ${key} has unknown plural form ${form}`);
        assert.equal(typeof text, "string", `${catalog.meta.tag}: ${key}.${form} must be string`);
      }
    }
  }
});

test("each .d.mts key list matches its .mjs catalog keys, and non-English keys are a subset of en", () => {
  const enKeys = new Set(Object.keys(sharedEn.messages));
  for (const catalog of SHARED_CATALOGS) {
    const dmtsUrl = new URL(`../shared/i18n/catalogs/${catalog.meta.tag}.d.mts`, import.meta.url);
    const declared = declaredCatalogKeys(readFileSync(dmtsUrl, "utf8"), `${catalog.meta.tag}.d.mts`).sort();
    const runtime = Object.keys(catalog.messages).sort();
    assert.deepEqual(declared, runtime, `${catalog.meta.tag}.d.mts must match ${catalog.meta.tag}.mjs`);
    for (const key of runtime) {
      assert.ok(enKeys.has(key), `${catalog.meta.tag}: extra key ${key} is not in en.mjs`);
    }
  }
  // Confirm the parser catches both a missing key and an extra key.
  const driftSample = 'type Messages = { readonly "kit.sample.title": string; readonly "kit.extra": string; };';
  assert.deepEqual(declaredCatalogKeys(driftSample, "sample.d.mts"), ["kit.sample.title", "kit.extra"]);
});

test("renderMessage follows exact, base, regional and en fallback", () => {
  assert.equal(renderMessage("en", { key: "kit.sample.title" }, "fallback"), "Engine");
  assert.equal(renderMessage("zh-CN", { key: "kit.sample.title" }, "fallback"), "引擎");
  assert.equal(renderMessage("zh", { key: "kit.sample.title" }, "fallback"), "引擎");
  assert.equal(renderMessage("zh-TW", { key: "kit.sample.title" }, "fallback"), "引擎");
  assert.equal(renderMessage("ZH-hk", { key: "kit.sample.title" }, "fallback"), "引擎");
  assert.equal(renderMessage("fr", { key: "kit.sample.title" }, "fallback"), "Engine");
  assert.equal(renderMessage("", { key: "kit.sample.title" }, "fallback"), "Engine");

  // Full 4-step chain: exact tag -> base language -> regional -> en.
  const baseZh = { meta: { tag: "zh", name: "中文" }, messages: { "kit.only.base": "基础" } };
  const cn = { meta: { tag: "zh-CN", name: "简体中文" }, messages: { "kit.only.cn": "简体" } };
  const enCat = { meta: { tag: "en", name: "English" }, messages: { "kit.only.en": "English" } };
  const { lookup } = createLookup([enCat, cn, baseZh], enCat);
  assert.equal(lookup("zh-CN", "kit.only.cn"), "简体");
  assert.equal(lookup("zh-CN", "kit.only.base"), "基础");
  assert.equal(lookup("zh-CN", "kit.only.en"), "English");
  assert.equal(lookup("zh-TW", "kit.only.base"), "基础");
  assert.equal(lookup("zh-TW", "kit.only.cn"), "简体");
});

test("renderMessage fills values, keeps missing placeholders visible, and ignores inherited properties", () => {
  assert.equal(renderMessage("en", { key: "kit.sample.greeting", vars: { name: "Ada" } }, "fb"), "Hello, Ada");
  assert.equal(renderMessage("zh-CN", { key: "kit.sample.greeting", vars: { name: "Ada" } }, "fb"), "你好，Ada");
  assert.equal(renderMessage("en", { key: "kit.sample.greeting" }, "fb"), "Hello, {name}");
  assert.equal(renderMessage("en", { key: "kit.sample.greeting", vars: {} }, "fb"), "Hello, {name}");
  const { lookup } = createLookup([{ meta: sharedEn.meta, messages: { "kit.sample.greeting": "{constructor} {toString}" } }], sharedEn);
  assert.equal(lookup("en", "kit.sample.greeting", {}), "{constructor} {toString}");
});

test("renderMessage handles plurals in en and zh-CN", () => {
  assert.equal(renderMessage("en", { key: "kit.sample.items", vars: { count: 1 } }, "fb"), "1 task");
  assert.equal(renderMessage("en", { key: "kit.sample.items", vars: { count: 0 } }, "fb"), "0 tasks");
  assert.equal(renderMessage("en", { key: "kit.sample.items", vars: { count: 3 } }, "fb"), "3 tasks");
  assert.equal(renderMessage("en", { key: "kit.sample.items" }, "fb"), "{count} tasks");
  assert.equal(renderMessage("zh-CN", { key: "kit.sample.items", vars: { count: 1 } }, "fb"), "1 个任务");
  assert.equal(renderMessage("zh-CN", { key: "kit.sample.items", vars: { count: 3 } }, "fb"), "3 个任务");
});

test("renderMessage returns fallback for missing msg, invalid key, or unknown key", () => {
  assert.equal(renderMessage("en", null, "fallback text"), "fallback text");
  assert.equal(renderMessage("en", undefined, "fallback text"), "fallback text");
  assert.equal(renderMessage("en", { key: "" }, "fallback text"), "fallback text");
  assert.equal(renderMessage("en", { key: "kit.no.such.key" }, "fallback text"), "fallback text");
  assert.equal(renderMessage("en", { key: "toString" }, "fallback text"), "fallback text");
  assert.equal(renderMessage("en", { key: "constructor" }, "fallback text"), "fallback text");
  assert.equal(renderMessage("en", { key: 123 } as unknown as WireMessage, "fallback text"), "fallback text");
});

test("EngineMessage.key rejects unknown keys at typecheck time", () => {
  const valid: EngineMessage = { key: "kit.sample.title" };
  // @ts-expect-error "kit.decison.title" is not a key of KitMessageKey
  const typo: EngineMessage = { key: "kit.decison.title" };
  assert.equal(valid.key, "kit.sample.title");
  assert.equal(typo.key, "kit.decison.title");
});

test("client merge adds kit.* keys to t and useT without changing availableLanguages", () => {
  assert.deepEqual(availableLanguages(), [{ tag: "en", name: "English" }, { tag: "zh-CN", name: "简体中文" }]);
  assert.equal(t("kit.sample.title"), renderMessage("en", { key: "kit.sample.title" }, "fb"));
  assert.equal(t("kit.sample.greeting", { name: "Ada" }), renderMessage("en", { key: "kit.sample.greeting", vars: { name: "Ada" } }, "fb"));
  assert.equal(t("kit.sample.items", { count: 1 }), renderMessage("en", { key: "kit.sample.items", vars: { count: 1 } }, "fb"));
  assert.equal(t("kit.sample.items", { count: 4 }), renderMessage("en", { key: "kit.sample.items", vars: { count: 4 } }, "fb"));

  const View = () => createElement("p", null, useT()("kit.sample.title"));
  assert.match(renderToString(createElement(View)), />Engine</);

  // Client message helper renders known kit.* keys and returns fallback for missing or unknown keys.
  assert.equal(t.message({ key: "kit.sample.greeting", vars: { name: "Ada" } }, "fb"), "Hello, Ada");
  assert.equal(t.message({ key: "kit.decision.future" }, "English fallback"), "English fallback");
  assert.equal(t.message(null, "English fallback"), "English fallback");
  assert.equal(t.message(undefined, "English fallback"), "English fallback");

  const MsgView = ({ msg }: { msg: WireMessage | null }) => createElement("p", null, useT().message(msg, "English fallback"));
  assert.match(renderToString(createElement(MsgView, { msg: { key: "kit.sample.title" } })), />Engine</);
  assert.match(renderToString(createElement(MsgView, { msg: { key: "kit.decision.future" } })), />English fallback</);

  // Merging a client zh-CN catalog brings in shared zh-CN kit.* keys; unmatched shared tags are not added.
  const clientZh: Catalog = { meta: { tag: "zh-CN", name: "简体中文" }, messages: { "i18n.sample.title": "看板" } };
  const merged = mergeSharedCatalogs([clientZh], [sharedEn, sharedZhCN]);
  assert.equal(merged.length, 1);
  const i = createI18n(merged);
  i.setLanguage("zh-CN");
  assert.equal(i.t("kit.sample.title"), renderMessage("zh-CN", { key: "kit.sample.title" }, "fb"));
  assert.equal(i.t("kit.sample.items", { count: 2 }), renderMessage("zh-CN", { key: "kit.sample.items", vars: { count: 2 } }, "fb"));
  assert.equal(i.t("i18n.sample.title"), "看板");
  assert.equal(i.t.message({ key: "kit.sample.title" }, "fb"), "引擎");
  assert.equal(i.t.message({ key: "kit.decision.future" }, "English fallback"), "English fallback");
});

function keptTermProblems(catalog: { meta: { tag: string }; messages: Record<string, Message | undefined> }, english: { messages: Record<string, Message | undefined> }): string[] {
  const forms = (m: Message): Record<string, string> => (typeof m === "string" ? { other: m } : m);
  const problems: string[] = [];
  for (const [key, value] of Object.entries(catalog.messages)) {
    const source = english.messages[key];
    if (value === undefined || source === undefined) continue;
    const sourceForms = forms(source);
    for (const [form, text] of Object.entries(forms(value))) {
      for (const term of keptTermsIn(sourceForms[form] ?? sourceForms.other)) {
        if (!keptTermsIn(text).includes(term)) problems.push(`${catalog.meta.tag}: key ${key} lacks kept term ${term}`);
      }
    }
  }
  return problems;
}

test("every shared catalog keeps the glossary terms of English", () => {
  for (const catalog of SHARED_CATALOGS) {
    assert.deepEqual(keptTermProblems(catalog, sharedEn), [], catalog.meta.tag);
  }
  const english = { messages: { "kit.a": "Open a PR", "kit.b": { one: "{count} Agent", other: "{count} Agent tasks" } } };
  const bad = { meta: { tag: "zh-CN" }, messages: { "kit.a": "打开拉取请求", "kit.b": { other: "{count} 个代理任务" } } };
  assert.deepEqual(keptTermProblems(bad, english), ["zh-CN: key kit.a lacks kept term PR", "zh-CN: key kit.b lacks kept term Agent"]);
});

test("zh-CN defines a non-empty translation for every kit.decision.* key in en", () => {
  const decisionKeys = Object.keys(sharedEn.messages).filter((k) => k.startsWith("kit.decision."));
  assert.ok(decisionKeys.length > 0, "expected kit.decision.* keys");
  for (const key of decisionKeys) {
    const val = (sharedZhCN.messages as Record<string, Message | undefined>)[key];
    assert.ok(typeof val === "string" && val.trim().length > 0, `zh-CN missing or empty ${key}`);
  }
});

test("typecheck rejects a shared catalog with a key that English lacks", () => {
  const bad = {
    meta: { tag: "zh-CN", name: "简体中文" },
    messages: {
      "kit.sample.title": "引擎",
      "kit.unknown.extra": "多余",
    },
  };
  // @ts-expect-error "kit.unknown.extra" is not in KitMessageKey
  checkSharedCatalog(bad);
  assert.equal(bad.meta.tag, "zh-CN");
});
