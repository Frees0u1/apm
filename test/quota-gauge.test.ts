// The fuel-gauge dials the board's Providers block draws (shared/quota-gauge.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { dialLabel, dialReset, dialSvg, dialTitle, lowestRemaining, quotaDials, resetIn, ringText, speedGaugeSvg, unknownDialSvg } from "../shared/quota-gauge.ts";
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

const NOW = Date.parse("2026-12-18T00:00:00Z");
const at = (ms: number) => new Date(NOW + ms).toISOString();
const MIN = 60_000;

test("resetIn gives Nd Nh, Nh Nm or Nmin, rounds up to a minute, and null without a time", () => {
  assert.equal(resetIn(at(2 * 1440 * MIN + 3 * 60 * MIN), NOW), "2d 3h");
  assert.equal(resetIn(at(4 * 60 * MIN + 20 * MIN), NOW), "4h 20m");
  assert.equal(resetIn(at(35 * MIN), NOW), "35min");
  assert.equal(resetIn(at(34 * MIN + 1), NOW), "35min");
  assert.equal(resetIn(at(60 * MIN), NOW), "1h 0m");
  assert.equal(resetIn(at(-5 * MIN), NOW), "1min");
  assert.equal(resetIn(null, NOW), null);
  assert.equal(resetIn("not a date", NOW), null);
});

test("the title is provider:pool, or the provider alone", () => {
  assert.equal(dialTitle("agy", quotaDials(block([win("a", "S", 1, { pool: "gemini" })]))[0]), "agy:gemini");
  assert.equal(dialTitle("claude", quotaDials(block([win("a", "S", 1)]))[0]), "claude");
});

test("the subtitle follows the blocked ring, else the lowest remaining, else null", () => {
  const r1 = at(10 * MIN), r2 = at(90 * MIN);
  const [blocked] = quotaDials(block([win("5h", "Session", 10, { resetsAt: r1 }), win("7d", "Weekly", 100, { blocked: true, resetsAt: r2 })]));
  assert.equal(dialReset(blocked), r2);
  const [low] = quotaDials(block([win("5h", "Session", 10, { resetsAt: r1 }), win("7d", "Weekly", 60, { resetsAt: r2 })]));
  assert.equal(dialReset(low), r2);
  const [none] = quotaDials(block([win("5h", "Session", 60), win("7d", "Weekly", 10, { resetsAt: r1 })]));
  assert.equal(dialReset(none), null, "the lowest ring (session) has no reset time");
  const [bare] = quotaDials(block([win("5h", "Session", 60, { resetsAt: null }), win("7d", "Weekly", 10, { resetsAt: null })]));
  assert.equal(dialReset(bare), null);
});

test("the label names every ring with percent, reset time, and unusable when blocked", () => {
  const [d] = quotaDials(block([win("5h", "Session", 41, { resetsAt: at(90 * MIN) }), win("7d", "Weekly", 100, { blocked: true })]));
  assert.equal(dialLabel("claude", d, NOW), "claude: Session 59% left, resets in 1h 30m; Weekly 0% left, unusable");
  const [g] = quotaDials(block([win("5h", "Session", 28, { pool: "gemini", resetsAt: at(90 * MIN) })]));
  assert.equal(dialLabel("agy", g, NOW), "agy gemini: Session 72% left, resets in 1h 30m");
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

test("speed gauge: three zones and a marker for a ratio; a bare track with no ratio; a ratio past the scale stays on the ring", () => {
  const colors = { track: "#t", success: "#s", warning: "#w", danger: "#d", unknown: "#u", marker: "#m" };
  const some = speedGaugeSvg(0.7, colors);
  for (const c of ["#s", "#w", "#d", "#m"]) assert.match(some, new RegExp(c));
  assert.equal(speedGaugeSvg(null, colors).includes("<circle"), false);
  assert.match(speedGaugeSvg(null, colors), /#t/);
  for (const ratio of [Infinity, 99, -1, 0]) assert.doesNotMatch(speedGaugeSvg(ratio, colors), /NaN|Infinity/);
  assert.equal(speedGaugeSvg(Infinity, colors), speedGaugeSvg(2, colors));
});

test("a panel provider keeps the plan its quota reports", () => {
  const p = panelSchema.shape.providers.element.parse({ name: "claude", allowed: true, running: [], pause: null, quota: { error: null, plan: "Team 5x", windows: [] } });
  assert.equal(p.quota?.plan, "Team 5x");
});
