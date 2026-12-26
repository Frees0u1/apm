// Tests for scripts/screenshots/lang.mjs: --lang validation, old-ref i18n stub plugin,
// partial-catalog key fallback in trPage, and localized selector templates.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { i18nStubPlugin, parseLangArg, patternFromTemplate, tabKeyFor, trPage } from "../scripts/screenshots/lang.mjs";

test("parseLangArg accepts omitted or canonical BCP 47 tags and rejects non-canonical ones", () => {
  assert.deepEqual(parseLangArg({}), { ok: true, lang: null });
  assert.deepEqual(parseLangArg({ lang: "en" }), { ok: true, lang: "en" });
  assert.deepEqual(parseLangArg({ lang: "zh-CN" }), { ok: true, lang: "zh-CN" });
  for (const bad of [undefined, "", "zh_CN", "zh-cn", "123", "--views"]) {
    const res = parseLangArg({ lang: bad });
    assert.equal(res.ok, false, `expected rejection for ${String(bad)}`);
  }
});

test("i18nStubPlugin lets esbuild bundle a relative ../../client/i18n/index.ts import when hasI18n is false", async () => {
  assert.deepEqual(i18nStubPlugin(true, "/unused"), []);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-i18n-stub-"));
  try {
    const entryDir = path.join(dir, "scripts", "screenshots");
    fs.mkdirSync(entryDir, { recursive: true });
    const stub = path.join(dir, "i18n-stub.js");
    fs.writeFileSync(stub, "export const setLanguage = () => 'stubbed'; export const t = null;\n");
    const entry = path.join(entryDir, "entry.js");
    fs.writeFileSync(entry, 'import { setLanguage } from "../../client/i18n/index.ts"; console.log(setLanguage());\n');
    const out = path.join(dir, "out.js");
    await build({
      entryPoints: [entry],
      bundle: true,
      outfile: out,
      format: "iife",
      plugins: i18nStubPlugin(false, stub),
    });
    assert.match(fs.readFileSync(out, "utf8"), /stubbed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("trPage falls back when __t is missing or returns the key itself (partial catalog ref)", async () => {
  const fakePage = { evaluate: (fn, arg) => Promise.resolve(fn(arg)) };
  const prev = globalThis.__t;
  try {
    delete globalThis.__t;
    assert.equal(await trPage(fakePage, "settings.board.title", "Settings"), "Settings");

    // Partial catalog: returns key itself for unknown keys, translated value for known keys.
    globalThis.__t = (k, vars) => (k === "requests.previewA11y" ? "提交前预览草稿" : k === "tasks.card.moveA11y" ? `移动 #${vars.number}` : k);
    assert.equal(await trPage(fakePage, "settings.board.title", "Settings"), "Settings");
    assert.equal(await trPage(fakePage, "requests.previewA11y", "Preview draft before filing"), "提交前预览草稿");
    assert.equal(await trPage(fakePage, "tasks.card.moveA11y", "Move #__NUM__", { number: "__NUM__" }), "移动 #__NUM__");
  } finally {
    if (prev === undefined) delete globalThis.__t;
    else globalThis.__t = prev;
  }
});

test("patternFromTemplate and tabKeyFor match both English and zh-CN word orders", () => {
  assert.equal(tabKeyFor("Stats"), "shell.tab.stats");
  assert.equal(tabKeyFor("Tasks"), "shell.tab.tasks");
  assert.equal(tabKeyFor("Unknown"), null);

  const moveEn = patternFromTemplate("Move #__NUM__", { __NUM__: "\\d+" });
  const moveZh = patternFromTemplate("移动 #__NUM__", { __NUM__: "\\d+" });
  assert.match("Move #44", moveEn);
  assert.match("移动 #44", moveZh);

  const notifEn = patternFromTemplate("Open the notifications of __REPO__", { __REPO__: ".+" });
  const notifZh = patternFromTemplate("打开 __REPO__ 的通知", { __REPO__: ".+" });
  assert.match("Open the notifications of acme/widgets", notifEn);
  assert.match("打开 acme/widgets 的通知", notifZh);

  const profileZh = patternFromTemplate("__WHO__ 的档案", { __WHO__: ".+" }, false);
  assert.match("Claude 的档案，运行中", profileZh);

  const reviewZh = patternFromTemplate("评审 PR #__NUM__", { __NUM__: "\\d+" });
  assert.match("评审 PR #51", reviewZh);

  const apmCfgZh = patternFromTemplate("配置档案 __NAME__，__OV__。打开 APM 配置", { __NAME__: ".*", __OV__: ".*" });
  assert.match("配置档案 claude-only，1 项覆盖。打开 APM 配置", apmCfgZh);

  const crateZh = patternFromTemplate("__LABEL__。打开", { __LABEL__: "#219 .*" });
  assert.match("#219 Board: layout。打开", crateZh);
});
