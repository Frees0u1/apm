// The fuel-gauge dials the board's Providers block draws (shared/quota-gauge.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { isWeeklyWindow } from "../shared/burn-rate.ts";
import { DIAL_SIZE, GAUGE_MARKS, gaugePosition, dialCentre, dialCentreRing, dialLabel, dialReset, dialRings, dialSvg, dialTitle, fableRow, quotaDials, resetIn, ringText, speedChartSvg, speedGaugeSvg, unknownDialSvg } from "../shared/quota-gauge.ts";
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

test("the centre figure is the remaining percent of the window that runs out first; a tie keeps the session", () => {
  assert.equal(dialCentre(quotaDials(block([win("5h", "5h", 13), win("7d", "7d", 98)]))[0]), 2, "weekly is lower");
  assert.equal(dialCentre(quotaDials(block([win("5h", "5h", 60), win("7d", "7d", 30)]))[0]), 40, "session is lower");
  const [tie] = quotaDials(block([win("5h", "5h", 40, { resetsAt: "2026-12-18T01:00:00Z" }), win("7d", "7d", 40, { resetsAt: "2026-12-20T00:00:00Z" })]));
  assert.equal(dialCentreRing(tie)!.kind, "session");
  const [spent] = quotaDials(block([win("5h", "5h", 100), win("7d", "7d", 100)]));
  assert.equal(dialCentreRing(spent)!.kind, "weekly", "spent: the weekly ring, also when the session is used up too");
  const [unknown] = quotaDials(block([win("5h", "5h", null), win("7d", "7d", 90)]));
  assert.equal(dialCentreRing(unknown)!.kind, "weekly", "a known figure beats an unknown one");
  assert.equal(dialCentre(unknown), 10);
  const [unknownWeekly] = quotaDials(block([win("5h", "5h", 90), win("7d", "7d", null)]));
  assert.equal(dialCentreRing(unknownWeekly)!.kind, "session");
  assert.equal(dialCentreRing(quotaDials(block([win("5h", "5h", null), win("7d", "7d", null)]))[0])!.kind, "session");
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

test("the reset is the centre ring's: the session's, the weekly's when it runs out first or is used up, and with no session window", () => {
  const r1 = at(10 * MIN), r2 = at(90 * MIN);
  const [normal] = quotaDials(block([win("5h", "Session", 10, { resetsAt: r1 }), win("7d", "Weekly", 5, { resetsAt: r2 })]));
  assert.equal(dialReset(normal), r1);
  const [weeklyLow] = quotaDials(block([win("5h", "Session", 10, { resetsAt: r1 }), win("7d", "Weekly", 99, { resetsAt: r2 })]));
  assert.equal(dialReset(weeklyLow), r2);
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
  assert.equal(dialLabel("claude", d, NOW), "claude: Weekly 10% left, unusable; Session 59% left, resets in 1h 30m; Fable 62% left", "the centre ring (weekly, lower) comes first");
  const [sessionLow] = quotaDials(block([win("5h", "Session", 70, { resetsAt: at(90 * MIN) }), win("7d", "Weekly", 65, { resetsAt: at(1440 * 4 * MIN) }), FABLE]));
  assert.equal(dialLabel("claude", sessionLow, NOW), "claude: Session 30% left, resets in 1h 30m; Weekly 35% left, resets in 4d 0h; Fable 62% left");
  // the engine marks a used-up weekly window blocked too: the label still says "used up", the word that explains the grey dial
  const [both] = quotaDials(block([win("5h", "Session", 41), win("7d", "Weekly", 100, { blocked: true, resetsAt: at(2 * 1440 * MIN) })]));
  assert.equal(dialLabel("claude", both, NOW), "claude: Weekly 0% left, used up, resets in 2d 0h; Session 59% left");
  // a Fable window the engine cannot use keeps its danger tone, which the tile draws in red
  assert.equal(quotaDials(block([win("weekly_model_fable", "Weekly · Fable", 100, { blocked: true })]))[0].fable!.tone, "danger");
  const [spent] = quotaDials(block([win("5h", "Session", 41, { resetsAt: at(90 * MIN) }), win("7d", "Weekly", 100, { resetsAt: at(2 * 1440 * MIN) })]));
  assert.equal(dialLabel("claude", spent, NOW), "claude: Weekly 0% left, used up, resets in 2d 0h; Session 59% left, resets in 1h 30m");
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
  assert.equal((svg.match(/<circle /g) ?? []).length, 2, "a fill-end dot on each partial ring");
  assert.doesNotMatch(svg, /NaN/);
});

test("a partial fill ends in a dot of the fill colour; full, empty and unknown rings draw none", () => {
  const dots = (svg: string) => svg.match(/<circle [^>]*>/g) ?? [];
  for (const used of [95, 96, 97, 98, 99]) {
    const [d] = quotaDials(block([win("5h", "Session", used)]));
    const dot = dots(dialSvg(d, colors, 64)).join("");
    assert.match(dot, /r="2\.5" fill="#w"/, `${100 - used}% left`);
    assert.doesNotMatch(dot, /NaN/);
  }
  // the dot sits on the arc end point of the outer ring (radius 29.5)
  const [d1] = quotaDials(block([win("7d", "Weekly", 99)]));
  const [, cx, cy] = dots(dialSvg(d1, colors, 64)).join("").match(/cx="([\d.]+)" cy="([\d.]+)"/)!;
  assert.ok(Math.abs(Math.hypot(Number(cx) - 32, Number(cy) - 32) - 29.5) < 0.01);
  for (const used of [0, 100, null]) {
    const [d] = quotaDials(block([win("5h", "Session", used)]));
    assert.deepEqual(dots(dialSvg(d, colors, 64)), [], `used ${used}`);
  }
  const [spent] = quotaDials(block([win("5h", "Session", 20), win("7d", "Weekly", 100)]));
  assert.match(dots(dialSvg(spent, colors, 64)).join(""), /fill="#u"/, "a spent dial keeps its dots grey");
  assert.doesNotMatch(dots(dialSvg(spent, colors, 64)).join(""), /fill="#[swd]"/);
  assert.doesNotMatch(dialSvg(d1, colors, 64), /stroke-linecap="round"/);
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

test("the outer ring names the weekly window on a two-ring dial only", () => {
  const [two] = quotaDials(block([win("5h", "Session", 20), win("7d", "Weekly", 50)]));
  const labeled = dialSvg(two, colors, 64, "week");
  assert.equal((labeled.match(/<text /g) ?? []).length, 1, "exactly one label");
  assert.match(labeled, />week<\/text>/);
  assert.match(labeled, /<text [^>]*font-size="7" text-anchor="middle" dominant-baseline="middle" fill="#u">week<\/text>/, "the style of the speed gauge mark labels");
  const text = labeled.match(/<text x="([\d.]+)" y="([\d.]+)"[^>]*>week<\/text>/)!;
  const [tx, ty] = [Number(text[1]), Number(text[2])];
  assert.ok(tx >= 0 && tx <= 64 && ty >= 0 && ty <= 64, "inside the viewBox");
  assert.ok(Math.abs(Math.hypot(tx - 32, ty - 32) - 29.5) < 0.01, "at the outer radius");
  assert.ok(ty > 32, "below the centre, in the bottom gap");
  const [spent] = quotaDials(block([win("5h", "Session", 20), win("7d", "Weekly", 100)]));
  assert.match(dialSvg(spent, colors, 64, "week"), />week<\/text>/, "a used-up dial keeps the label");
  const [weeklyOnly] = quotaDials(block([win("7d", "Weekly", 50)]));
  const [sessionOnly] = quotaDials(block([win("5h", "Session", 20)]));
  assert.doesNotMatch(dialSvg(weeklyOnly, colors, 64, "week"), /<text /);
  assert.doesNotMatch(dialSvg(sessionOnly, colors, 64, "week"), /<text /);
  assert.doesNotMatch(unknownDialSvg(colors), /<text /, "the unknown dial draws no label");
  assert.doesNotMatch(dialSvg(two, colors, 64), /<text /, "no label without the parameter");
  const [fable] = quotaDials(block([win("5h", "Session", 20), win("7d", "Weekly", 50), FABLE]));
  assert.match(dialSvg(fable, colors, 64, "week"), />week<\/text>/);
  assert.equal(fableRow(fable), "fable: 62% left", "the Fable row is unchanged");
  assert.equal(dialCentre(fable), dialCentre(two), "the centre figure is unchanged");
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

test("gaugePosition: log scale, 5x per third of the ring; 4 %/h or less is 0, 500 %/h or more is 1", () => {
  const p = (perHour: number) => Math.round(gaugePosition(perHour / 60) * 1e6) / 1e6;
  assert.equal(p(0), 0);
  assert.equal(p(4), 0);
  assert.equal(p(20), Math.round((1 / 3) * 1e6) / 1e6);
  assert.equal(p(100), Math.round((2 / 3) * 1e6) / 1e6);
  assert.equal(p(500), 1);
  assert.equal(p(5000), 1);
  assert.equal(gaugePosition(Infinity), 1);
});

test("speed gauge marks: 5 h at 1/3 of the ring (225 degrees), 1 h at 2/3 (315), the fill of 20 and 100 %/h ends on them; labels outside the ring and inside the viewBox", () => {
  const near = (x: number) => Math.round(x * 1e3) / 1e3;
  assert.deepEqual(GAUGE_MARKS.map((m) => [m.label, near(m.position)]), [["5 h", 0.333], ["1 h", 0.667]]);
  const c = DIAL_SIZE / 2;
  const r = c - 2.5;
  const mark = speedGaugeSvg(null, "#h", "#t", "#m");
  for (const [label, deg] of [["5 h", 225], ["1 h", 315]] as const) {
    // the tick crosses the ring on the mark's angle
    const tick = mark.match(new RegExp(`<path d="M([\\d.]+) ([\\d.]+) L([\\d.]+) ([\\d.]+)"[^>]*data-mark="${label}"`))!;
    const [x1, y1, x2, y2] = tick.slice(1).map(Number);
    const dist = (x: number, y: number) => Math.hypot(x - c, y - c);
    assert.ok(dist(x1, y1) < r - 2.5 && dist(x2, y2) > r + 2.5, `tick ${label} crosses the ring`);
    assert.equal(near((Math.atan2(y2 - c, x2 - c) * 180) / Math.PI + 360), deg);
    // the label sits beyond the ring's outer edge, and its box (about 10 px wide, 7 px high) stays in the viewBox
    const text = mark.match(new RegExp(`<text x="([\\d.]+)" y="([\\d.]+)"[^>]*>${label}</text>`))!;
    const [tx, ty] = [Number(text[1]), Number(text[2])];
    assert.ok(dist(tx, ty) > r + 2.5, `label ${label} outside the ring`);
    assert.ok(tx - 5 >= 0 && tx + 5 <= DIAL_SIZE && ty - 3.5 >= 0 && ty + 3.5 <= DIAL_SIZE, `label ${label} inside the viewBox`);
    // the box's corner nearest to the centre stays off the ring too
    assert.ok(dist(tx + (tx < c ? 5 : -5), ty + 3.5) > r + 2.5 - 0.5, `label ${label} clear of the ring`);
  }
  // the fill of 20 and 100 %/h ends at the marks: the arc's end point is the tick's angle
  for (const [perHour, label] of [[20, "5 h"], [100, "1 h"]] as const) {
    const svg = speedGaugeSvg(gaugePosition(perHour / 60), "#h", "#t", "#m");
    const end = svg.match(/<path d="M[\d. ]+ A[\d. ]+ 0 \d 1 ([\d.]+) ([\d.]+)"[^>]*stroke="#h"/)!;
    const tick = svg.match(new RegExp(`<path d="M[\\d. ]+ L([\\d.]+) ([\\d.]+)"[^>]*data-mark="${label}"`))!;
    const angle = (x: number, y: number) => near(Math.atan2(y - c, x - c) * 180 / Math.PI);
    assert.equal(angle(Number(end[1]), Number(end[2])), angle(Number(tick[1]), Number(tick[2])), `fill of ${perHour} %/h ends at ${label}`);
  }
});

test("speed gauge: one fill colour on the track, two labelled marks in the mark colour; a bare track with no speed or position 0; a position past the scale stays on the ring", () => {
  const paths = (svg: string) => (svg.replace(/<path [^>]*data-mark[^>]*>/g, "").match(/<path /g)?.length ?? 0);
  const some = speedGaugeSvg(0.5, "#h", "#t", "#m");
  assert.equal(paths(some), 2);
  assert.match(some, /#t/);
  assert.match(some, /#h/);
  assert.equal(some.includes("<circle"), false);
  for (const bare of [speedGaugeSvg(null, "#h", "#t", "#m"), speedGaugeSvg(0, "#h", "#t", "#m")]) {
    assert.equal(paths(bare), 1);
    assert.doesNotMatch(bare, /#h/);
  }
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
  assert.equal(speedGaugeSvg(0.5, "#h", "#t", "#m").match(/stroke="#h"/g)?.length, 1);
  for (const position of [Infinity, 99, -1, 0, 1]) assert.doesNotMatch(speedGaugeSvg(position, "#h", "#t"), /NaN|Infinity/);
  assert.equal(speedGaugeSvg(Infinity, "#h", "#t"), speedGaugeSvg(1, "#h", "#t"));
});

test("speedChartSvg: segments stay separate, points stay in the viewBox, and the scale uses perHour", () => {
  const segments = [
    [{ at: NOW - 55 * MIN, perMinute: 0.5 }, { at: NOW - 30 * MIN, perMinute: 1 }],
    [{ at: NOW - 10 * MIN, perMinute: 0.25 }, { at: NOW, perMinute: 0.5 }],
  ];
  const svg = speedChartSvg(segments, NOW, "#h", "#t", { size: 64, labelColor: "#l" });
  assert.match(svg, /viewBox="0 0 64 64"/);
  assert.equal(svg.match(/data-segment="/g)?.length, 2, "one line per segment");
  assert.doesNotMatch(svg, /NaN|Infinity/);
  const coords = [...svg.matchAll(/(?:M|L)([\d.]+) ([\d.]+)/g)];
  assert.ok(coords.length > 0);
  for (const [, x, y] of coords) {
    assert.ok(Number(x) >= 23 && Number(x) <= 61, "x coordinate inside the plot");
    assert.ok(Number(y) >= 0 && Number(y) <= 64, "y coordinate inside the viewBox");
  }
  // the highest point is 60 %/h (1 %/min through perHour): it sits at the top of the plot
  assert.match(svg, /data-segment="0"/);
  const topY = Math.min(...coords.map((m) => Number(m[2])));
  assert.equal(topY, 3);
  // the top label shows the same bound the points scale to
  assert.match(svg, />60<\/text>/);
  assert.match(svg, />0<\/text>/);
  assert.ok(svg.includes('fill="#l"'), "labels use the readable label colour");
});

test("speedChartSvg: the hour maps start, midpoint and end to the left, centre and right of the plot", () => {
  const H = 3600_000;
  const cxOf = (at: number): number => {
    const svg = speedChartSvg([[{ at, perMinute: 0.5 }]], NOW, "#h", "#t");
    return Number(svg.match(/<circle cx="([\d.]+)"/)![1]);
  };
  assert.equal(cxOf(NOW - H), 23);
  assert.equal(cxOf(NOW - H / 2), 42);
  assert.equal(cxOf(NOW), 61);
});

test("speedChartSvg: a long top value gives a number-only label that fits the label column", () => {
  // 0.0728 %/min is 4.368 %/h, so the top is 4.37. The label shows the number only: the face caption
  // already names %/h, and a unit in the SVG would push long values past the left viewBox edge.
  const svg = speedChartSvg([[{ at: NOW - 30 * MIN, perMinute: 0.05 }, { at: NOW, perMinute: 0.0728 }]], NOW, "#h", "#t");
  const label = svg.match(/<text[^>]*>([^<]*)<\/text>/)![1];
  assert.equal(label, "4.37");
  assert.doesNotMatch(svg, /%\/h/);
  assert.ok(label.length <= 5, "four characters at font-size 6 fit the 20-unit label column");
});

test("speedChartSvg: empty, zero-only and one-point inputs give valid SVG with no NaN", () => {
  for (const svg of [speedChartSvg([], NOW, "#h", "#t"), speedChartSvg([[{ at: NOW, perMinute: 0.5 }]], NOW, "#h", "#t"), speedChartSvg([[{ at: NOW, perMinute: 0 }]], NOW, "#h", "#t")]) {
    assert.match(svg, /^<svg /);
    assert.doesNotMatch(svg, /NaN|Infinity/);
    assert.match(svg, />0<\/text>/, "zero label stays readable");
  }
  assert.match(speedChartSvg([[{ at: NOW, perMinute: 0.5 }]], NOW, "#h", "#t"), /<circle /);
  // zero-only input falls back to a positive bound, so the point stays finite at the bottom
  assert.match(speedChartSvg([[{ at: NOW, perMinute: 0 }]], NOW, "#h", "#t"), />1<\/text>/);
  assert.match(speedChartSvg([], NOW, "#h", "#t"), />1<\/text>/);
  assert.equal(speedChartSvg([], NOW, "#h", "#t").match(/data-segment="/g), null, "empty input draws the axis only");
});

test("the weekly predicate is shared with the exhaustion estimate: Fable never counts", () => {
  assert.equal(isWeeklyWindow({ id: "seven_day", name: "Weekly" }), true);
  assert.equal(isWeeklyWindow({ id: "weekly_model_fable", name: "Weekly · Fable" }), false);
  assert.equal(isWeeklyWindow({ id: "five_hour", name: "Session" }), false);
});

test("a panel provider keeps the plan its quota reports", () => {
  const p = panelSchema.shape.providers.element.parse({ name: "claude", allowed: true, running: [], pause: null, quota: { error: null, plan: "Team 5x", windows: [] } });
  assert.equal(p.quota?.plan, "Team 5x");
});
