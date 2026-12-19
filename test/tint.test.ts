import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_STATES } from "../shared/contracts.ts";
import { boardFamilies, cachedTone, columnFamily, contrast, edgeOn, heatColor, hoverStep, mixColor, mutedOn, parse, stateFamily, tone } from "../client/tint.ts";

test("the speed number: every heat colour moves to 4.5:1 on a light and a dark tile, and the ring colour itself is left as mixed", () => {
  const themes = [
    { c: { statusSuccess: "#16a34a", statusWarning: "#f59e0b", statusDanger: "#dc2626" }, surface: "#ffffff", fg: "#111111" },
    { c: { statusSuccess: "#22c55e", statusWarning: "#fbbf24", statusDanger: "#ef4444" }, surface: "#1a1a1a", fg: "#f5f5f5" },
  ];
  for (const { c, surface, fg } of themes) {
    for (const heat of [0, 0.5, 1, 1.5, 2]) {
      const ring = heatColor(heat, c);
      const text = mutedOn(ring, fg, [surface]);
      assert.ok(contrast(parse(text)!, parse(surface)!) >= 4.5, `${heat} on ${surface}: ${text}`);
    }
  }
  assert.equal(mutedOn("not a colour", "#111111", ["#ffffff"]), "not a colour");
});

test("edgeOn: a border reads at 3:1 on the row and the raised row of both bundled themes; an unreadable color is returned as given", () => {
  const themes = [
    { border: "#e4e4e7", muted: "#71717a", fg: "#18181b", bgs: ["#fafafa", "#ffffff", "#f4f4f5"] },
    { border: "#2a2e2c", muted: "#a1a1aa", fg: "#fafafa", bgs: ["#1E2120", "#262a28", "#2e3230"] },
  ];
  for (const { border, muted, bgs } of themes) {
    const edge = edgeOn(border, muted, bgs);
    for (const bg of bgs) assert.ok(contrast(parse(edge)!, parse(bg)!) >= 3, `${edge} on ${bg}`);
  }
  assert.equal(edgeOn("hsl(0 0% 50%)", "#ffffff", ["#000000"]), "hsl(0 0% 50%)");
  assert.equal(edgeOn("#444444", "#ffffff", ["not a colour"]), "#444444");
});

test("heatColor: the stops are the status tokens, the gradient runs between them, and an unreadable token gives the nearer stop", () => {
  const c = { statusSuccess: "#000000", statusWarning: "#646464", statusDanger: "#c8c8c8" };
  assert.equal(heatColor(0, c), "#000000");
  assert.equal(heatColor(1, c), "#646464");
  assert.equal(heatColor(2, c), "#c8c8c8");
  assert.equal(heatColor(0.5, c), "#323232");
  assert.equal(heatColor(1.5, c), "#969696");
  assert.equal(mixColor("hsl(1 2% 3%)", "#ffffff", 0.2), "hsl(1 2% 3%)");
  assert.equal(mixColor("hsl(1 2% 3%)", "#ffffff", 0.8), "#ffffff");
});

// Paseo 0.18.2's built-in light theme and default dark theme (docs/design.md 1.1).
const LIGHT = { surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "#e4e4e7", foreground: "#1a1a1e", foregroundMuted: "#71717a",
  statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b" };
const DARK = { surface0: "#181B1A", surface1: "#1E2120", surface2: "#272A29", border: "#252B2A", foreground: "#fafafa", foregroundMuted: "#A1A5A4",
  statusSuccess: "#6cb17b", statusWarning: "#c09664", statusDanger: "#d8847b" };

const hueGap = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
const channelGap = (a: string, b: string) => Math.max(...parse(a)!.map((x, i) => Math.abs(x - parse(b)![i])));

test("every kit state has its own color family, far apart on the wheel; unknown labels and no state stay neutral", () => {
  const fams = DEFAULT_STATES.map((s) => stateFamily(s)!);
  assert.ok(fams.every(Boolean));
  const chromatic = fams.filter((f) => f.sat >= 0.5);
  assert.equal(chromatic.length, DEFAULT_STATES.length - 1); // Backlog is the one gray
  for (const a of chromatic) for (const b of chromatic) if (a !== b) assert.ok(hueGap(a.hue, b.hue) >= 40, `${a.hue} vs ${b.hue}`);
  assert.equal(stateFamily("Working"), stateFamily("working"));
  assert.equal(stateFamily("Shipping"), null);
  assert.equal(stateFamily(null), null);
  assert.equal(stateFamily(""), null);
});

test("the repository's own blocked label takes the Blocked family", () => {
  assert.equal(stateFamily("NeedsUser", "NeedsUser"), stateFamily("Blocked"));
  assert.equal(stateFamily("NeedsUser", null), null);
});

test("review columns share the family of the state they hold; pending merge has its own", () => {
  assert.equal(columnFamily("review"), stateFamily("PendingReview"));
  assert.equal(columnFamily("working"), stateFamily("Working"));
  const merge = columnFamily("merge")!;
  assert.ok(merge);
  assert.ok(DEFAULT_STATES.every((s) => stateFamily(s) !== merge));
  const cols = ["review", "working", "merge"].map((c) => columnFamily(c)!);
  for (const a of cols) for (const b of cols) if (a !== b) assert.ok(hueGap(a.hue, b.hue) >= 40);
  assert.equal(columnFamily("other"), null);
});

test("colors parse from hex and rgb(); anything else leaves the board neutral", () => {
  assert.deepEqual(parse("#fff"), [255, 255, 255]);
  assert.deepEqual(parse(" #181B1A "), [24, 27, 26]);
  assert.deepEqual(parse("rgb(1, 2, 3)"), [1, 2, 3]);
  assert.deepEqual(parse("rgb(1 2 3)"), [1, 2, 3]);
  assert.equal(parse("rgb(300, 0, 0)"), null);
  assert.equal(parse("hsl(0 0% 100%)"), null);
  assert.equal(parse("#ffffff80"), null);
  assert.equal(tone({ ...LIGHT, surface1: "var(--x)" }, stateFamily("Working")), null);
  assert.equal(tone(LIGHT, null), null);
});

test("cards are clearly colored per column, soft, and keep text readable, in light and dark", () => {
  for (const theme of [LIGHT, DARK]) {
    const cards: string[] = [];
    for (const s of DEFAULT_STATES) {
      const t = tone(theme, stateFamily(s))!;
      const [r, g, b] = parse(t.card)!;
      // Soft: a pastel (light) or a muted deep tone (dark), never a strong color.
      assert.ok(Math.max(r, g, b) - Math.min(r, g, b) <= 60, `${s} card ${t.card} is too saturated`);
      for (const bg of [t.lane, t.card, t.chip, t.strong]) {
        assert.ok(contrast(parse(t.muted)!, parse(bg)!) >= 4.5, `${s}: muted ${t.muted} on ${bg}`);
        // Titles sit on lanes and cards: AAA there; pills and chips at least AA.
        const min = bg === t.lane || bg === t.card ? 7 : 4.5;
        assert.ok(contrast(parse(theme.foreground)!, parse(bg)!) >= min, `${s}: text on ${bg}`);
      }
      for (const st of [t.success, t.warning, t.danger]) for (const bg of [t.card, t.chip]) {
        assert.ok(contrast(parse(st)!, parse(bg)!) >= 4.5, `${s}: status ${st} on ${bg}`);
      }
      cards.push(t.card);
    }
    // Clearly not the neutral card, and clearly not each other's: the card tells its column.
    for (const card of cards) assert.ok(channelGap(card, theme.surface1) >= 10, `${card} too close to neutral`);
    for (let i = 0; i < cards.length; i++) for (let j = i + 1; j < cards.length; j++) {
      assert.ok(channelGap(cards[i], cards[j]) >= 10, `${DEFAULT_STATES[i]} ${cards[i]} vs ${DEFAULT_STATES[j]} ${cards[j]}`);
    }
  }
});

test("each theme's tint stays on its own side: light cards stay light, dark cards stay dark", () => {
  for (const theme of [LIGHT, DARK]) {
    const card = parse(tone(theme, stateFamily("Working"))!.card)!;
    assert.ok(contrast(card, parse(theme.foreground)!) > 9);
  }
});

test("a tone is computed once per theme and family, so a column's cards share it", () => {
  const theme = { ...LIGHT };
  const working = stateFamily("Working");
  assert.equal(cachedTone(theme, working), cachedTone(theme, working));
  assert.deepEqual(cachedTone(theme, working), tone(LIGHT, working));
  assert.notEqual(cachedTone(theme, working), cachedTone({ ...DARK }, working));
  assert.equal(cachedTone({ ...LIGHT }, working), cachedTone(theme, working)); // a rebuilt colors object still hits
  assert.equal(cachedTone(theme, null), null);
});

test("a repository's own state labels get the spare families, so every Tasks column still has its own", () => {
  const cols = ["Ready", "Working", "Shipping", "NeedsUser", "Backlog", "Verify", "QA"];
  const fams = boardFamilies(cols, ["Blocked", "NeedsUser"]);
  assert.equal(fams.get("Ready"), stateFamily("Ready"));
  assert.equal(fams.get("NeedsUser"), stateFamily("Blocked")); // a second repository's blocked label
  const used = cols.map((c) => fams.get(c)!);
  assert.equal(new Set(used).size, cols.length);
  // Each spare sits in a gap of the kit's wheel, at least 25 degrees from every kit family.
  for (const c of ["Shipping", "Verify", "QA"]) {
    const f = fams.get(c)!;
    for (const s of DEFAULT_STATES) if (stateFamily(s)!.sat) assert.ok(hueGap(f.hue, stateFamily(s)!.hue) >= 25, `${c} vs ${s}`);
  }
  assert.equal(boardFamilies([]).size, 0);
});

test("hoverStep moves a fill one step towards the target and leaves unreadable colors alone", () => {
  assert.equal(hoverStep("#000000", "#ffffff", 0.5), "#808080");
  assert.equal(hoverStep("#ffffff", "#ffffff"), "#ffffff");
  assert.equal(hoverStep("hsl(0, 0%, 50%)", "#ffffff"), null);
  assert.equal(hoverStep("#000000", "papayawhip"), null);
});
