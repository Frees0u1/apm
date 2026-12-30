import assert from "node:assert/strict";
import test from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { vendorIcon, vendorMark, vendorOf, VENDORS_WITH_ICON } from "../client/vendor-icons.ts";

const COVERED = ["claude", "codex", "agy", "codebuddy", "opencode", "muse", "github"] as const;

test("every covered vendor has a self-contained SVG in both themes", () => {
  assert.deepEqual([...VENDORS_WITH_ICON].sort(), [...COVERED].sort());
  for (const v of COVERED) {
    for (const dark of [false, true]) {
      const icon = vendorIcon(v, dark);
      assert.ok(icon, `${v} has an icon`);
      assert.equal(findSvgIconProblem(icon.svg), null, `${v} passes findSvgIconProblem`);
      assert.doesNotMatch(icon.svg, /https?:\/\/(?!www\.w3\.org\/2000\/svg)|xlink:href|<image|<style|@import/, `${v} has no external refs`);
    }
  }
});

test("dark-on-dark marks get a light variant", () => {
  for (const v of ["codex", "agy", "opencode", "github"] as const) {
    assert.notEqual(vendorIcon(v, false)!.svg, vendorIcon(v, true)!.svg, `${v} differs by theme`);
  }
});

test("the Muse mark fills its path with its own gradient", () => {
  const svg = vendorIcon("muse", false)!.svg;
  assert.match(svg, /<linearGradient id="apm-mark-muse"/);
  assert.match(svg, /fill="url\(#apm-mark-muse\)"/);
});

test("a vendor without a mark returns null so the caller draws the fallback", () => {
  assert.equal(vendorIcon("other", false), null);
});

test("the one-color mark uses the same path and viewBox, drops the Muse gradient and returns null for other", () => {
  for (const v of COVERED) {
    if (v === "github") continue;
    const one = vendorMark(v, "#ffffff");
    assert.ok(one, `${v} has a one-color mark`);
    assert.equal(findSvgIconProblem(one.svg), null, `${v} passes findSvgIconProblem`);
    assert.doesNotMatch(one.svg, /linearGradient|url\(#/, `${v} drops the gradient on the bulb`);
    assert.match(one.svg, /fill="#ffffff"/, `${v} fills the mark in one color`);
  }
  const muse = vendorMark("muse", "#ffffff")!.svg;
  assert.doesNotMatch(muse, /apm-mark-muse/, "the bulb mark shares no gradient id with the rows");
  assert.equal(vendorMark("other", "#ffffff"), null);
  assert.match(vendorMark("agy", "#ffffff")!.svg, /viewBox="0 0 180 180"/, "the bulb mark keeps the vendor viewBox");
});

test("vendorOf reads provider spellings from run rows", () => {
  assert.equal(vendorOf("claude"), "claude");
  assert.equal(vendorOf("codebuddy:glm"), "codebuddy");
  assert.equal(vendorOf("agy:gemini"), "agy");
  assert.equal(vendorOf("antigravity"), "agy");
  assert.equal(vendorOf("agy:claude-gpt"), "agy");
  assert.equal(vendorOf("codebuddy-code"), "codebuddy");
  assert.equal(vendorOf("github"), "github");
  assert.equal(vendorOf("muse"), "muse");
  assert.equal(vendorOf("cursor"), null);
  assert.equal(vendorOf(null), null);
  assert.equal(vendorOf("toString"), null);
});
