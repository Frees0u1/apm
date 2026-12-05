import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { apmAppIconSvg, apmLockupSvg, apmSidebarIcon, apmSidebarSvg, BRAND_TOKENS } from "../client/brand-svg.ts";
import { isDarkSurface } from "../client/tint.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const BRAND = path.join(ROOT, "docs", "assets", "brand");

function gradientIds(svg: string): string[] {
  return [...svg.matchAll(/<linearGradient\s+id="([^"]+)"/g)].map((m) => m[1]);
}

function pngDimensions(file: string): [number, number] {
  const buf = fs.readFileSync(file);
  assert.equal(buf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", `${path.relative(ROOT, file)} has PNG header`);
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}

test("brand: isDarkSurface classifies light, dark, and unparseable surfaces", () => {
  assert.equal(isDarkSurface("#ffffff"), false);
  assert.equal(isDarkSurface("#f4f4f5"), false);
  assert.equal(isDarkSurface("#181B1A"), true);
  assert.equal(isDarkSurface("#0B1427"), true);
  assert.equal(isDarkSurface("not-a-color"), false);
});

test("brand: runtime SVGs pass Paseo PluginSvgIcon validation with no external refs or gradient ID collisions", () => {
  const variants = [
    apmSidebarSvg(false),
    apmSidebarSvg(true),
    apmAppIconSvg(false),
    apmAppIconSvg(true),
    apmLockupSvg(false),
    apmLockupSvg(true),
  ];
  const seenIds = new Set<string>();
  for (const svg of variants) {
    assert.equal(findSvgIconProblem(svg), null, "SVG passes Paseo findSvgIconProblem");
    assert.ok(svg.includes('preserveAspectRatio="xMidYMid meet"'), "SVG preserves aspect ratio");
    assert.ok(!svg.includes("font-family"), "SVG uses outlined paths with no external fonts");
    for (const id of gradientIds(svg)) {
      assert.equal(seenIds.has(id), false, `gradient id ${id} is unique across placements`);
      seenIds.add(id);
    }
  }
  assert.ok(seenIds.size >= 18, "three gradients per placement");
});

test("brand: apmSidebarIcon picks dedicated light and dark Deep Space Blue palettes from host surface0", () => {
  const light = apmSidebarIcon("#ffffff");
  const dark = apmSidebarIcon("#181B1A");
  assert.notEqual(light.svg, dark.svg);
  assert.ok(light.svg.includes(BRAND_TOKENS.midnight));
  assert.ok(light.svg.includes(BRAND_TOKENS.blue));
  assert.ok(dark.svg.includes(BRAND_TOKENS.darkGradient[0]));
  assert.ok(dark.svg.includes(BRAND_TOKENS.darkGradient[2]));
});

test("brand: shipped vector SVGs in docs/assets pass Paseo SVG hygiene checks", () => {
  const svgFiles = [
    path.join(ROOT, "docs", "assets", "apm-icon-light.svg"),
    path.join(ROOT, "docs", "assets", "apm-icon-dark.svg"),
    ...fs.readdirSync(path.join(BRAND, "svg")).filter((f) => f.endsWith(".svg")).map((f) => path.join(BRAND, "svg", f)),
    ...fs.readdirSync(path.join(BRAND, "icons")).filter((f) => f.endsWith(".svg")).map((f) => path.join(BRAND, "icons", f)),
  ];
  assert.ok(svgFiles.length >= 18);
  for (const file of svgFiles) {
    const svg = fs.readFileSync(file, "utf8");
    assert.equal(findSvgIconProblem(svg), null, `${path.relative(ROOT, file)} is a self-contained SVG`);
    assert.ok(!svg.includes("font-family"), `${path.relative(ROOT, file)} uses no font dependencies`);
  }
});

test("brand: shipped multi-size PNGs exist with expected dimensions (16-1024 px)", () => {
  for (const size of [32, 64, 128, 256, 512, 1024]) {
    for (const style of ["color", "dark", "mono", "white"]) {
      const file = path.join(BRAND, "icons", `app-icon-${style}-${size}.png`);
      assert.deepEqual(pngDimensions(file), [size, size]);
    }
  }
  for (const size of [16, 32, 48]) {
    const file = path.join(BRAND, "icons", `favicon-${size}.png`);
    assert.deepEqual(pngDimensions(file), [size, size]);
  }
  for (const style of ["color", "dark", "mono", "white", "black"]) {
    assert.deepEqual(pngDimensions(path.join(BRAND, "png", `mark-${style}-704.png`)), [704, 304]);
    assert.deepEqual(pngDimensions(path.join(BRAND, "png", `logo-${style}-1276.png`)), [1276, 320]);
  }
});
