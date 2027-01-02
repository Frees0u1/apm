// Unit tests for InfoTip, IssueLink, linkColor, and their shared kit contracts.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import en from "../client/i18n/catalogs/en.ts";
import zhCN from "../client/i18n/catalogs/zh-CN.ts";
import { createI18n } from "../client/i18n/index.ts";
import { createTipStore, infoTipRows, issueLinkLabel, issueUrl, tipPanelWidth, tipStore, type InfoTipContent, type InfoTipData } from "../client/info-tip.ts";
import type { InfoTip, IssueLink } from "../client/kit.tsx";
import { contrast, linkColor, parse } from "../client/tint.ts";
import { menuPlacement } from "../client/tokens.ts";

// Keep exported kit types referenced for the typechecker and unused-export scan.
type _KitContract = { tip: typeof InfoTip; link: typeof IssueLink; content: InfoTipContent };
const _keepType: _KitContract | null = null;
assert.equal(_keepType, null);

test("createTipStore opens, closes on second press, and keeps only one tip open at a time", () => {
  const store = createTipStore();
  const seen: Array<string | null> = [];
  const unsubscribe = store.subscribe(() => seen.push(store.current()));

  assert.equal(store.current(), null);
  store.open("merged");
  assert.equal(store.current(), "merged");

  // Opening a second tip replaces the first.
  store.open("quality");
  assert.equal(store.current(), "quality");

  // A second press on the active tip closes it.
  store.toggle("quality");
  assert.equal(store.current(), null);

  // Toggling opens it again; closing a non-active ID leaves the active tip open.
  store.toggle("cost");
  assert.equal(store.current(), "cost");
  store.close("merged");
  assert.equal(store.current(), "cost");

  // Closing the active ID (unmount) or closing with no ID (Escape / outside press) clears it.
  store.close("cost");
  assert.equal(store.current(), null);

  store.open("reviews");
  store.close();
  assert.equal(store.current(), null);

  unsubscribe();
  store.open("after");
  assert.deepEqual(seen, ["merged", "quality", null, "cost", null, "reviews", null]);
  assert.equal(tipStore.current(), null);
});

test("tipPanelWidth caps at 280 px and stays 12 px inside narrow viewports", () => {
  assert.equal(tipPanelWidth(1280), 280);
  assert.equal(tipPanelWidth(304), 280);
  assert.equal(tipPanelWidth(300), 276);
  assert.equal(tipPanelWidth(20), 0);
});

test("menuPlacement places InfoTip below when room exists and flips above near the bottom edge", () => {
  const win = { width: 390, height: 640 };
  const panel = { width: 280, height: 180 };
  const top = menuPlacement({ x: 300, y: 120, width: 24, height: 24 }, panel, win, 4, 12);
  assert.equal(top.from, "top");
  assert.equal(top.top, 148);

  const bottom = menuPlacement({ x: 300, y: 560, width: 24, height: 24 }, panel, win, 4, 12);
  assert.equal(bottom.from, "bottom");
  assert.equal(bottom.top, 376);
});

test("linkColor meets WCAG 4.5:1 contrast on light and dark surface1 and falls back on unparseable tokens", () => {
  const themes = [
    { surface1: "#fafafa", foreground: "#1a1a1e" },
    { surface1: "#1E2120", foreground: "#fafafa" },
    { surface1: "#f4f4f5", foreground: "#18181b" },
    { surface1: "#202024", foreground: "#fafafa" },
  ];
  for (const theme of themes) {
    const color = linkColor(theme);
    const ratio = contrast(parse(color)!, parse(theme.surface1)!);
    assert.ok(ratio >= 4.5, `${color} on ${theme.surface1} has contrast ${ratio}`);
  }
  assert.equal(linkColor({ surface1: "var(--surface1)", foreground: "#1a1a1e" }), "#1a1a1e");
  assert.equal(linkColor({ surface1: "#fafafa", foreground: "hsl(0 0% 10%)" }), "hsl(0 0% 10%)");
});

test("issueUrl and issueLinkLabel format GitHub issue links and missing-title fallbacks in en and zh-CN", () => {
  assert.equal(issueUrl("Frees0u1/apm", 2563), "https://github.com/Frees0u1/apm/issues/2563");

  const i18n = createI18n([en, zhCN]);
  assert.equal(issueLinkLabel(2563, "Board: keep the kept read", i18n.t), "#2563 Board: keep the kept read");
  assert.equal(issueLinkLabel(2563, null, i18n.t), "#2563 Title not loaded");
  assert.equal(issueLinkLabel(2563, "   ", i18n.t), "#2563 Title not loaded");
  assert.equal(i18n.t("kit.opensOnGithub"), "Opens on GitHub");
  assert.equal(i18n.t("kit.definitionA11y", { title: "Merged PRs" }), "Definition: Merged PRs");

  i18n.setLanguage("zh-CN");
  assert.equal(issueLinkLabel(2563, undefined, i18n.t), "#2563 标题未加载");
  assert.equal(i18n.t("kit.opensOnGithub"), "在 GitHub 上打开");
  assert.equal(i18n.t("kit.definitionA11y", { title: "已合并 PR" }), "定义：已合并 PR");
});

test("infoTipRows supports both the four-field Stats shape and generic rows", () => {
  const i18n = createI18n([en, zhCN]);
  const statsContent: InfoTipContent = {
    title: "Merged PRs",
    counts: "Merged PRs",
    source: "GitHub",
    window: "30d",
    denominator: "None",
  };
  assert.deepEqual(infoTipRows(statsContent, i18n.t), [
    ["Counts", "Merged PRs"],
    ["Source", "GitHub"],
    ["Window", "30d"],
    ["Denominator", "None"],
  ]);
  const genericContent: InfoTipData = {
    title: "Contracts",
    rows: [
      ["Controls", "Protected paths"],
      ["Where to change", "Change by PR"],
    ],
  };
  assert.deepEqual(infoTipRows(genericContent, i18n.t), [
    ["Controls", "Protected paths"],
    ["Where to change", "Change by PR"],
  ]);
});

test("client/kit.tsx exports InfoTip and IssueLink with the required accessibility and motion contracts", () => {
  const src = fs.readFileSync(new URL("../client/kit.tsx", import.meta.url), "utf8");
  const tipIdx = src.indexOf("export function InfoTip(");
  const linkIdx = src.indexOf("export function IssueLink(");
  assert.ok(tipIdx >= 0 && linkIdx > tipIdx, "InfoTip and IssueLink are exported");

  const tipSrc = src.slice(tipIdx, linkIdx);
  assert.match(tipSrc, /name="Info" size=\{16\}/);
  assert.match(tipSrc, /width: 24, height: 24/);
  assert.match(tipSrc, /width: 44, height: 44, margin: -tipTouchReach/);
  assert.doesNotMatch(tipSrc, /\bhitSlop\s*=/, "react-native-web ignores hitSlop on Pressable");
  assert.match(tipSrc, /accessibilityRole="button"/);
  assert.match(tipSrc, /aria-expanded=\{isOpen\}/);
  assert.match(tipSrc, /accessibilityState=\{\{ expanded: isOpen \}\}/);
  assert.match(tipSrc, /reduced\("scale", ui\.reduceMotion\)/);
  assert.match(tipSrc, /springTo\(k, 1, "snap"\)/);
  assert.match(tipSrc, /e\.key === "Escape"/);
  assert.match(tipSrc, /removeEventListener\("keydown", onKeyDown\)/);
  assert.match(tipSrc, /menuPlacement\(anchor, size, win, 4, TIP_MARGIN\)/);
  assert.match(tipSrc, /backgroundColor: panelC\.surface2/);
  assert.match(tipSrc, /kit\.tipCounts/);
  assert.match(tipSrc, /kit\.tipSource/);
  assert.match(tipSrc, /kit\.tipWindow/);
  assert.match(tipSrc, /kit\.tipDenominator/);
  assert.match(tipSrc, /"rows" in content/);

  const groupIdx = src.indexOf("export function SettingGroup(");
  const rowIdx = src.indexOf("export function SettingRow(");
  assert.ok(groupIdx >= 0 && rowIdx > groupIdx, "SettingGroup is exported");
  assert.match(src.slice(groupIdx, rowIdx), /\btip\?: ReactNode\b/);

  const linkSrc = src.slice(linkIdx);
  assert.match(linkSrc, /accessibilityRole="link"/);
  assert.match(linkSrc, /accessibilityLabel=\{issueLinkLabel\(number, title, t\)\}/);
  assert.match(linkSrc, /accessibilityHint=\{hint\}/);
  assert.match(linkSrc, /open\(issueUrl\(repo, number\)\)/);
  assert.match(linkSrc, /linkColor\(c\)/);
  assert.match(linkSrc, /numberOfLines=\{1\}/);
  assert.match(linkSrc, /textDecorationLine: s\.hovered \? "underline" : "none"/);
});
