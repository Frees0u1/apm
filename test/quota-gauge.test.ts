// The fuel-gauge dials the board's Providers block draws (shared/quota-gauge.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { dialLabel, dialSvg, lowestRemaining, quotaDials, ringText, unknownDialSvg } from "../shared/quota-gauge.ts";
import { panelSchema, type ProviderBlock } from "../shared/panel.ts";

type W = { id: string | null; name: string; usedPercent: number | null; resetsAt: string | null; pool?: string | null; blocked?: boolean };
const win = (id: string, name: string, usedPercent: number | null, extra: Partial<W> = {}): W => ({ id, name, usedPercent, resetsAt: null, ...extra });
const block = (windows: W[] | null): ProviderBlock => ({ name: "p", allowed: true, running: [], pause: null, quota: windows ? { error: null, windows } : null, status: null });
const colors = { track: "#t", success: "#s", warning: "#w", danger: "#d", unknown: "#u" };

test("rings are ordered session, weekly, other, whatever the report order", () => {
  const [d] = quotaDials(block([win("seven_day", "Weekly", 10), win("monthly", "Credits", 5), win("five_hour", "Session", 20)]));
  assert.deepEqual(d.rings.map((r) => r.kind), ["session", "weekly", "other"]);
  assert.deepEqual(d.rings.map((r) => r.name), ["Session", "Weekly", "Credits"]);
});

test("a provider gives one dial, an agy provider one per pool", () => {
  assert.equal(quotaDials(block([win("5h", "5h", 1), win("7d", "7d", 1)])).length, 1);
  const dials = quotaDials(block([
    win("a", "Gemini · Session", 1, { pool: "gemini" }), win("b", "Claude and GPT · Weekly", 1, { pool: "claude-gpt" }), win("c", "Gemini · Weekly", 1, { pool: "gemini" }),
  ]));
  assert.deepEqual(dials.map((d) => [d.key, d.label, d.rings.length]), [["gemini", "gemini", 2], ["claude-gpt", "claude-gpt", 1]]);
});

test("fill is the remaining percent; tone is green below 70% used, amber from 70%, red when blocked", () => {
  const rings = quotaDials(block([win("5h", "5h", 69.9), win("7d", "7d", 70), win("x", "other", 30, { blocked: true })]))[0].rings;
  const byName = Object.fromEntries(rings.map((r) => [r.name, r]));
  assert.equal(byName["5h"].tone, "success");
  assert.equal(byName["7d"].tone, "warning");
  assert.equal(byName["other"].tone, "danger");
  assert.equal(byName["7d"].remainingPercent, 30);
  assert.equal(quotaDials(block([win("5h", "5h", 130)]))[0].rings[0].remainingPercent, 0);
});

test("unknown usage: no dial for no report, a grey ring for a window without a figure", () => {
  assert.deepEqual(quotaDials(block(null)), []);
  assert.deepEqual(quotaDials(block([])), []);
  const [d] = quotaDials(block([win("5h", "5h", null)]));
  assert.equal(d.rings[0].tone, "unknown");
  assert.equal(lowestRemaining(d), null);
  assert.match(ringText(d.rings[0]), /usage unknown/);
  assert.doesNotMatch(unknownDialSvg(colors), /stroke="#s"|stroke="#w"|stroke="#d"/);
});

test("the centre figure is the lowest remaining percent", () => {
  assert.equal(lowestRemaining(quotaDials(block([win("5h", "5h", 41), win("7d", "7d", 78)]))[0]), 22);
});

test("the label names every ring, and a blocked ring says it is unusable", () => {
  const [d] = quotaDials(block([win("5h", "Session", 41), win("7d", "Weekly", 100, { blocked: true })]));
  assert.equal(dialLabel("claude", d), "claude: Session 59% left, Weekly 0% left, unusable");
});

test("the SVG draws outer ring first, in the ring's tone, with a red track when blocked", () => {
  const [d] = quotaDials(block([win("5h", "Session", 20), win("7d", "Weekly", 100, { blocked: true })]));
  const svg = dialSvg(d, colors, 64);
  assert.match(svg, /^<svg [^>]*viewBox="0 0 64 64">/);
  assert.ok(svg.indexOf('r="29.5"') < svg.indexOf('r="22.5"'));
  assert.match(svg, /stroke="#s"[^>]*stroke-dasharray="80\.00 100"/);
  assert.match(svg, /stroke="#d" stroke-opacity="0.35"/);
  assert.doesNotMatch(svg, /stroke-dasharray="0/);
});

test("the panel contract takes windows with and without pool and blocked", () => {
  const base = { name: "p", allowed: true, running: [], pause: null, status: null };
  const parse = (windows: unknown[]) => panelSchema.shape.providers.parse([{ ...base, quota: { error: null, windows } }]);
  assert.doesNotThrow(() => parse([{ id: "5h", name: "5h", usedPercent: 1, resetsAt: null }]));
  assert.doesNotThrow(() => parse([{ id: "5h", name: "5h", usedPercent: 1, resetsAt: null, pool: null, blocked: false }]));
  assert.doesNotThrow(() => parse([{ id: "5h", name: "5h", usedPercent: 1, resetsAt: null, pool: "gemini", blocked: true }]));
});
