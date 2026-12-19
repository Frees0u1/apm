// The fuel-gauge dials the board's Providers block draws (shared/quota-gauge.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { GAUGE_MARKS, dialCentre, dialLabel, dialReset, dialRings, dialSvg, dialTitle, fableRow, quotaDials, resetIn, ringText, speedGaugeSvg, unknownDialSvg } from "../shared/quota-gauge.ts";
import { panelSchema, type ProviderBlock } from "../shared/panel.ts";

type W = { id: string | null; name: string; usedPercent: number | null; resetsAt: string | null; pool?: string | null; blocked?: boolean };
const win = (id: string, name: string, usedPercent: number | null, extra: Partial<W> = {}): W => ({ id, name, usedPercent, resetsAt: null, ...extra });
const block = (windows: W[] | null): ProviderBlock => ({ name: "p", allowed: true, running: [], pause: null, quota: windows ? { error: null, windows } : null, status: null });
const colors = { track: "#t", success: "#s", warning: "#w", danger: "#d", unknown: "#u" };
const FABLE = win("weekly_model_fable", "Weekly · Fable", 38);

test("a dial has a weekly ring, a session ring and a Fable row, whatever the report order; other windows get nothing", () => {
  const [d] = quotaDials(block([FABLE, win("monthly", "Credits", 5), win("seven_day", "Weekly", 10), win("five_hour", "Session", 20)]));
  assert.equal(d.weekly!.name, "Weekly", "Fable listed first is not the weekly ring");
  assert.equal(d.session!.name, "Session");
  assert.equal(d.fable!.name, "Weekly · Fable");
  assert.deepEqual(dialRings(d).map((r) => r.kind), ["weekly", "session"], "weekly outside, session inside");
});

test("a pool with one window draws that ring in its own place; the centre and reset fall back to the weekly window", () => {
  const [weekly] = quotaDials(block([win("seven_day", "Weekly", 30, { resetsAt: "2026-12-20T00:00:00Z" })]));
  assert.deepEqual(dialRings(weekly).map((r) => r.kind), ["weekly"]);
  assert.equal(dialCentre(weekly), 70);
  assert.equal(dialReset(weekly), "2026-12-20T00:00:00Z");
  const [session] = quotaDials(block([win("five_hour", "Session", 30)]));
  assert.deepEqual(dialRings(session).map((r) => r.kind), ["session"]);
  assert.equal(dialCentre(session), 70);
  const [none] = quotaDials(block([win("monthly", "Credits", 5), FABLE]));
  assert.deepEqual(dialRings(none), []);
  assert.equal(dialSvg(none, colors), unknownDialSvg(colors), "no weekly or session window: the grey unknown dial, not a blank one");
  assert.match(unknownDialSvg(colors), /<path /);
});

test("a provider gives one dial, an agy provider one per pool", () => {
  assert.equal(quotaDials(block([win("5h", "5h", 1), win("7d", "7d", 1)])).length, 1);
  const dials = quotaDials(block([
    win("a", "Gemini · Session", 1, { pool: "gemini" }), win("b", "Claude and GPT · Weekly", 1, { pool: "claude-gpt" }), win("c", "Gemini · Weekly", 1, { pool: "gemini" }),
  ]));
  assert.deepEqual(dials.map((d) => [d.key, d.label, dialRings(d).length]), [["gemini", "gemini", 2], ["claude-gpt", "claude-gpt", 1]]);
});

test("fill is the remaining percent; tone is green below 70% used, amber from 70%, red when blocked", () => {
  const [d] = quotaDials(block([win("5h", "5h", 69.9), win("7d", "7d", 70, { blocked: true })]));
  assert.equal(d.session!.tone, "success");
  assert.equal(d.weekly!.tone, "danger");
  const [amber] = quotaDials(block([win("5h", "5h", 70), win("7d", "7d", 30)]));
  assert.equal(amber.session!.tone, "warning");
  assert.equal(amber.session!.remainingPercent, 30);
  assert.equal(quotaDials(block([win("5h", "5h", 130)]))[0].session!.remainingPercent, 0);
});

test("unknown usage: no dial for no report, a grey ring for a window without a figure", () => {
  assert.deepEqual(quotaDials(block(null)), []);
  assert.deepEqual(quotaDials(block([])), []);
  const [d] = quotaDials(block([win("5h", "5h", null)]));
  assert.equal(d.session!.tone, "unknown");
  assert.equal(dialCentre(d), null);
  assert.match(ringText(d.session!), /usage unknown/);
  assert.doesNotMatch(unknownDialSvg(colors), /stroke="#s"|stroke="#w"|stroke="#d"/);
});

test("the centre figure is the session's remaining percent, not the lowest", () => {
  assert.equal(dialCentre(quotaDials(block([win("5h", "5h", 41), win("7d", "7d", 78)]))[0]), 59);
});

test("spent: the weekly window at 100% used, not Fable's", () => {
  assert.equal(quotaDials(block([win("5h", "5h", 10), win("7d", "7d", 100)]))[0].spent, true);
  assert.equal(quotaDials(block([win("5h", "5h", 100), win("7d", "7d", 99.9)]))[0].spent, false, "a used-up session is not a used-up weekly quota");
  assert.equal(quotaDials(block([win("5h", "5h", 10), win("7d", "7d", 10), win("weekly_model_fable", "Weekly · Fable", 100)]))[0].spent, false);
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

test("the reset is the session's; the weekly's while the weekly quota is used up, and with no session window", () => {
  const r1 = at(10 * MIN), r2 = at(90 * MIN);
  const [normal] = quotaDials(block([win("5h", "Session", 10, { resetsAt: r1 }), win("7d", "Weekly", 99, { resetsAt: r2 })]));
  assert.equal(dialReset(normal), r1);
  const [spent] = quotaDials(block([win("5h", "Session", 10, { resetsAt: r1 }), win("7d", "Weekly", 100, { resetsAt: r2 })]));
  assert.equal(dialReset(spent), r2);
  // recovered: the next report shows the weekly window below 100% again and the session's reset returns
  const [recovered] = quotaDials(block([win("5h", "Session", 10, { resetsAt: r1 }), win("7d", "Weekly", 4, { resetsAt: r2 })]));
  assert.equal(dialReset(recovered), r1);
  const [bare] = quotaDials(block([win("5h", "Session", 60, { resetsAt: null }), win("7d", "Weekly", 10, { resetsAt: r2 })]));
  assert.equal(dialReset(bare), null, "the session has no reset time: none is shown");
});

test("the Fable row says what is left, or a dash; no row without a Fable window", () => {
  assert.equal(fableRow(quotaDials(block([FABLE, win("5h", "Session", 1)]))[0]), "fable: 62% left");
  assert.equal(fableRow(quotaDials(block([win("weekly_model_fable", "Weekly · Fable", null)]))[0]), "fable: –");
  assert.equal(fableRow(quotaDials(block([win("5h", "Session", 1)]))[0]), null);
});

test("the label names Session and Weekly with percent and reset time, the used-up weekly state, unusable, and Fable", () => {
  const [d] = quotaDials(block([win("5h", "Session", 41, { resetsAt: at(90 * MIN) }), win("7d", "Weekly", 90, { blocked: true }), FABLE]));
  assert.equal(dialLabel("claude", d, NOW), "claude: Session 59% left, resets in 1h 30m; Weekly 10% left, unusable; Fable 62% left");
  // the engine marks a used-up weekly window blocked too: the label still says "used up", the word that explains the grey dial
  const [both] = quotaDials(block([win("5h", "Session", 41), win("7d", "Weekly", 100, { blocked: true, resetsAt: at(2 * 1440 * MIN) })]));
  assert.equal(dialLabel("claude", both, NOW), "claude: Session 59% left; Weekly 0% left, used up, resets in 2d 0h");
  // a Fable window the engine cannot use keeps its danger tone, which the tile draws in red
  assert.equal(quotaDials(block([win("weekly_model_fable", "Weekly · Fable", 100, { blocked: true })]))[0].fable!.tone, "danger");
  const [spent] = quotaDials(block([win("5h", "Session", 41, { resetsAt: at(90 * MIN) }), win("7d", "Weekly", 100, { resetsAt: at(2 * 1440 * MIN) })]));
  assert.equal(dialLabel("claude", spent, NOW), "claude: Session 59% left, resets in 1h 30m; Weekly 0% left, used up, resets in 2d 0h");
  const [g] = quotaDials(block([win("5h", "Session", 28, { pool: "gemini", resetsAt: at(90 * MIN) })]));
  assert.equal(dialLabel("agy", g, NOW), "agy gemini: Session 72% left, resets in 1h 30m");
});

test("the SVG draws the weekly ring outside the session ring, each a 270 degree track under its remaining arc", () => {
  const [d] = quotaDials(block([win("5h", "Session", 20), win("7d", "Weekly", 50)]));
  const svg = dialSvg(d, colors, 64);
  assert.match(svg, /^<svg [^>]*viewBox="0 0 64 64">/);
  assert.equal((svg.match(/<path /g) ?? []).length, 4, "a track and an arc for each of the two rings");
  assert.ok(svg.indexOf("A29.5 29.5") < svg.indexOf("A22.5 22.5"), "weekly (outer) first");
  assert.match(svg, /A29\.5 29\.5 0 1 1[^>]*stroke="#t"/, "the outer track is the full 270 degrees (large arc)");
  assert.match(svg, /A29\.5 29\.5 0 0 1[^>]*stroke="#s"|A29\.5 29\.5 0 0 1[^>]*stroke="#w"/, "50% left is 135 degrees (small arc)");
  assert.match(svg, /A22\.5 22\.5 0 1 1[^>]*stroke="#s"/, "20% used leaves 216 degrees on the session ring");
  assert.doesNotMatch(svg, /<circle|NaN/);
});

test("a ring with nothing left draws the track alone; a full ring draws no NaN", () => {
  const [d] = quotaDials(block([win("5h", "Session", 100), win("7d", "Weekly", 0)]));
  const svg = dialSvg(d, colors, 64);
  assert.equal((svg.match(/<path /g) ?? []).length, 3);
  assert.doesNotMatch(svg, /NaN|Infinity/);
});

test("a blocked ring keeps its red track", () => {
  const [d] = quotaDials(block([win("5h", "Session", 20), win("7d", "Weekly", 90, { blocked: true })]));
  assert.match(dialSvg(d, colors, 64), /stroke="#d" stroke-opacity="0.35"/);
});

test("a used-up weekly quota greys the whole dial, even when the weekly window is also blocked", () => {
  const [d] = quotaDials(block([win("5h", "Session", 20), win("7d", "Weekly", 100, { blocked: true })]));
  const svg = dialSvg(d, colors, 64);
  assert.doesNotMatch(svg, /stroke="#s"|stroke="#w"|stroke="#d"/);
  assert.match(svg, /stroke="#u"/);
});

test("the panel contract takes windows with and without pool and blocked", () => {
  const base = { name: "p", allowed: true, running: [], pause: null, status: null };
  const parse = (windows: unknown[]) => panelSchema.shape.providers.parse([{ ...base, quota: { error: null, windows } }]);
  assert.doesNotThrow(() => parse([{ id: "5h", name: "5h", usedPercent: 1, resetsAt: null }]));
  assert.doesNotThrow(() => parse([{ id: "5h", name: "5h", usedPercent: 1, resetsAt: null, pool: null, blocked: false }]));
  assert.doesNotThrow(() => parse([{ id: "5h", name: "5h", usedPercent: 1, resetsAt: null, pool: "gemini", blocked: true }]));
});

test("speed gauge: one fill colour on the track, two labelled marks in the mark colour; a bare track with no speed or heat 0; heat past the scale stays on the ring", () => {
  const paths = (svg: string) => (svg.replace(/<path [^>]*data-mark[^>]*>/g, "").match(/<path /g)?.length ?? 0);
  const some = speedGaugeSvg(1, "#h", "#t", "#m");
  assert.equal(paths(some), 2);
  assert.match(some, /#t/);
  assert.match(some, /#h/);
  assert.equal(some.includes("<circle"), false);
  for (const bare of [speedGaugeSvg(null, "#h", "#t", "#m"), speedGaugeSvg(0, "#h", "#t", "#m")]) {
    assert.equal(paths(bare), 1);
    assert.doesNotMatch(bare, /#h/);
  }
  // the marks: "5 h" at heat 0 (the left end of the ring) and "1 h" at heat 1 (the middle), always in the mark colour
  assert.deepEqual(GAUGE_MARKS.map((m) => [m.label, Math.round(m.heat * 1000) / 1000]), [["5 h", 0], ["1 h", 1]]);
  for (const svg of [some, speedGaugeSvg(null, "#h", "#t", "#m")]) {
    assert.equal(svg.match(/data-mark="/g)?.length, 2);
    assert.match(svg, /data-mark="5 h"/);
    assert.match(svg, /data-mark="1 h"/);
    assert.match(svg, />5 h<\/text>/);
    assert.match(svg, />1 h<\/text>/);
    assert.equal(svg.match(/stroke="#m"/g)?.length, 2);
    assert.equal(svg.match(/fill="#m"/g)?.length, 2);
  }
  // the marks do not change the fill: it is the same with or without a mark colour
  assert.equal(speedGaugeSvg(1, "#h", "#t", "#m").match(/stroke="#h"/g)?.length, 1);
  for (const heat of [Infinity, 99, -1, 0, 2]) assert.doesNotMatch(speedGaugeSvg(heat, "#h", "#t"), /NaN|Infinity/);
  assert.equal(speedGaugeSvg(Infinity, "#h", "#t"), speedGaugeSvg(2, "#h", "#t"));
});

test("a panel provider keeps the plan its quota reports", () => {
  const p = panelSchema.shape.providers.element.parse({ name: "claude", allowed: true, running: [], pause: null, quota: { error: null, plan: "Team 5x", windows: [] } });
  assert.equal(p.quota?.plan, "Team 5x");
});
