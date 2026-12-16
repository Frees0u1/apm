import assert from "node:assert/strict";
import { test } from "node:test";
import { bubbleColors, recAttribution, recKey, recOptionLabel, textContrast } from "../client/recommendation.ts";

const LIGHT = { surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "#e4e4e7", foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#2563eb", accentForeground: "#ffffff",
  statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b" };
const DARK = { surface0: "#181B1A", surface1: "#1E2120", surface2: "#272A29", border: "#252B2A", foreground: "#fafafa", foregroundMuted: "#A1A5A4", accent: "#60a5fa", accentForeground: "#0b0b0b",
  statusSuccess: "#6cb17b", statusWarning: "#c09664", statusDanger: "#d8847b" };

test("attribution names the supervisor, another role, or nobody", () => {
  assert.equal(recAttribution("supervisor"), "Supervisor recommends");
  assert.equal(recAttribution("overseer-1"), "Supervisor recommends");
  assert.equal(recAttribution("implementer"), "Implementer recommends");
  assert.equal(recAttribution(null), "Recommended");
});

test("the recommended option shows its label, or its id when the card has no such option", () => {
  const options = [{ id: "alias", label: "Keep an alias" }, { id: "drop", label: "Give up" }];
  assert.equal(recOptionLabel(options, "alias"), "Keep an alias");
  assert.equal(recOptionLabel(options, "gone"), "gone");
});

test("the key changes with the option, the reason or the time, and not otherwise", () => {
  const r = { option: "a", why: "w", by: "supervisor", at: "t" };
  assert.equal(recKey(r), recKey({ ...r, by: "overseer" }));
  assert.notEqual(recKey(r), recKey({ ...r, why: "x" }));
  assert.notEqual(recKey(r), recKey({ ...r, option: "b" }));
  assert.notEqual(recKey(r), recKey({ ...r, at: "u" }));
});

test("bubble text reads at 4.5:1 in light and dark", () => {
  for (const c of [LIGHT, DARK]) {
    const b = bubbleColors(c);
    assert.ok(textContrast(b.text, b.bg)! >= 4.5);
    assert.ok(textContrast(b.muted, b.bg)! >= 4.5);
    assert.ok(textContrast(b.chipText, b.chipBg)! >= 4.5);
  }
});

test("a theme whose tokens do not parse falls back to the host's own colors", () => {
  const b = bubbleColors({ ...LIGHT, surface0: "hsl(0 0% 100%)" });
  assert.deepEqual([b.bg, b.border, b.icon, b.chipBg, b.chipText], [LIGHT.surface2, LIGHT.border, LIGHT.accent, LIGHT.accent, LIGHT.accentForeground]);
  assert.equal(textContrast("hsl(0 0% 0%)", "#fff"), null);
});
