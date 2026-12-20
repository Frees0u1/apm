import assert from "node:assert/strict";
import test from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { AGENT_COLORS } from "../shared/agents.ts";
import { ringColor, vendorIcon, vendorOf, VENDORS_WITH_ICON } from "../client/vendor-icons.ts";

const COVERED = ["claude", "codex", "agy", "codebuddy", "opencode", "github"] as const;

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

test("vendors without an official SVG return null so the caller draws the fallback", () => {
  for (const v of ["other", "muse"] as const) assert.equal(vendorIcon(v, false), null);
});

test("ringColor is the mark's primary color per theme, else the provider's family color", () => {
  assert.equal(ringColor("claude", false), "#D97757");
  assert.equal(ringColor("claude", true), "#D97757");
  assert.equal(ringColor("codebuddy", false), "#6C4DFF");
  assert.equal(ringColor("codebuddy", true), "#9C86FF");
  assert.equal(ringColor("codex", false), "#000000");
  assert.equal(ringColor("opencode", true), "#FFFFFF");
  for (const p of ["muse", "other"] as const) {
    assert.equal(ringColor(p, false), AGENT_COLORS[p].implementer);
    assert.equal(ringColor(p, true), AGENT_COLORS[p].implementer);
  }
});

test("vendorOf reads provider spellings from run rows", () => {
  assert.equal(vendorOf("claude"), "claude");
  assert.equal(vendorOf("codebuddy:glm"), "codebuddy");
  assert.equal(vendorOf("agy:gemini"), "agy");
  assert.equal(vendorOf(null), null);
  assert.equal(vendorOf("toString"), null);
});
