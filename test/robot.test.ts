import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { BOOTH_ROBOT_H, FACTORY, lineGeometry } from "../client/agents-line.ts";
import { BADGE, bobPhase, BULB, BULB_MIN_H, ROBOT, ROBOT_INK, robotBadge, robotBox, VISOR } from "../client/robot-geometry.ts";
import { PAUSED_EYE, PAUSED_OPACITY, ROBOT_LOOPS, ROBOT_MOTION, robotLoops, robotMode } from "../client/motion-tokens.ts";
import { contrast, parse } from "../client/tint.ts";
import { avatar } from "../client/tokens.ts";
import { PROVIDER_COLOR } from "../shared/agents.ts";

const ratio = (a: string, b: string) => contrast(parse(a)!, parse(b)!);

// Every size the board draws the robot at: the riders row on a phone and on wide, the booth, the card avatars and the
// run avatar (client/run-ui.tsx), whose size is read from its source.
const runUi = readFileSync(new URL("../client/run-ui.tsx", import.meta.url), "utf8");
const runAvatarSize = /function RunAvatar[\s\S]*?size=\{avatar\.(sm|md|lg)\}/.exec(runUi)?.[1] as keyof typeof avatar | undefined;
const SIZES: [string, number][] = [
  ["phone rider", lineGeometry(true, 390).riderH],
  ["wide rider", lineGeometry(false, 1280).riderH],
  ["booth", BOOTH_ROBOT_H],
  ["avatar.sm", avatar.sm],
  ["avatar.md", avatar.md],
  ["avatar.lg", avatar.lg],
  ["run avatar", runAvatarSize ? avatar[runAvatarSize] : NaN],
];

test("the run avatar draws at a token size, avatar.md", () => {
  assert.equal(runAvatarSize, "md", "RunAvatar passes size={avatar.md} to ProviderAvatar");
});

test("at every board size the robot, its ring and its bob range fit inside its box, and the bob is 4% of its height", () => {
  const { ring } = ROBOT;
  for (const [name, h] of SIZES) {
    const b = robotBox(h);
    for (const dy of [-b.bob, 0, b.bob]) {
      const top = b.top + dy;
      // The ring at its top and bottom, the antenna lamp (y 0) and the body's foot (y 46).
      assert.ok(top + (ring.cy - ring.r - ring.stroke / 2) * b.u >= -1e-9, `${name}: the ring leaves the box at the top (bob ${dy})`);
      assert.ok(top + (ring.cy + ring.r + ring.stroke / 2) * b.u <= h + 1e-9, `${name}: the ring leaves the box at the bottom (bob ${dy})`);
      assert.ok(top >= 0 && top + ROBOT.h * b.u <= h + 1e-9, `${name}: the robot leaves the box (bob ${dy})`);
    }
    assert.ok(Math.abs(b.ringW - (2 * ring.r + ring.stroke) * b.u) < 1e-9, `${name}: ringW is the ring's width`);
    assert.ok(b.ringW <= h + 1e-9, `${name}: the ring is ${b.ringW.toFixed(2)} px wide in a ${h} px box`);
    assert.ok(Math.abs(b.bob - 0.04 * ROBOT.h * b.u) < 1e-9, `${name}: the bob is 4% of the robot's height`);
  }
  // On the line the robot stays readable: at least 20 px tall in the riders rows and the booth.
  for (const [name, h] of SIZES.slice(0, 3)) assert.ok(ROBOT.h * robotBox(h).u >= 20, `${name}: the robot is at least 20 px tall`);
});

test("the bulb holds the stem, the bulb and the 8-unit mark square, and the box fits the bulb at both bob ends", () => {
  assert.deepEqual(BULB.stem, { x: 19, y: 5, w: 2, h: 4 });
  assert.equal(BULB.cx, 20);
  assert.equal(BULB.cy, 0.2);
  assert.equal(BULB.r, 6.2);
  assert.equal(BULB.mark, 8);
  assert.equal(BULB_MIN_H, 32);
  const bulbTop = BULB.cy - BULB.r;
  assert.ok(Math.abs(bulbTop + 6) < 1e-9, `the bulb top sits at -6.0 drawing units, not ${bulbTop}`);
  for (const [name, h] of SIZES) {
    const b = robotBox(h);
    for (const dy of [-b.bob, 0, b.bob]) {
      const top = b.top + dy;
      assert.ok(top + bulbTop * b.u >= -1e-9, `${name}: the bulb leaves the box at the top (bob ${dy})`);
    }
  }
  assert.equal(ROBOT_INK.markOff, "#c9ced6");
});

test("below 32 px the robot keeps the round lamp and shows the provider badge, at 32 px and more it shows the bulb", () => {
  const source = readFileSync(new URL("../client/Robot.tsx", import.meta.url), "utf8");
  assert.match(source, /BULB_MIN_H/);
  assert.match(source, /h >= BULB_MIN_H/);
  assert.match(source, /provider !== "other"/);
  assert.match(source, /vendorMark\(provider as Vendor/);
  assert.match(source, /vendorIcon\(provider as Vendor, false\)/);
  assert.match(source, /showProv \? ROBOT_INK\.icon : fill/);
  // Small robots draw the provider badge and no role badge; `other` keeps the role badge rule.
  assert.match(source, /showRole = badge && !showProv/);
  // The asking pulse moves the bulb and the mark as one unit.
  assert.match(source, /motion\.pulse/);
  // The mark sits in an 8-unit square centred on the bulb.
  assert.match(source, /BULB\.mark/);
  assert.match(source, /BULB\.cx - BULB\.mark \/ 2/);
});

test("the role badge is one rule: its centre is the drawing's bottom-right corner, it never shrinks, holds its icon and keeps off the visor", () => {
  const sorted = [...SIZES].sort((a, b) => a[1] - b[1]);
  let last = 0;
  for (const [name, h] of sorted) {
    const { u } = robotBox(h);
    const g = robotBadge(h);
    // The same point of the drawing at every size.
    assert.ok(Math.abs(g.x / u - BADGE.cx) < 1e-9 && Math.abs(g.y / u - BADGE.cy) < 1e-9, `${name}: the badge centre moved on the drawing`);
    assert.ok(g.d >= last, `${name}: the badge shrank from ${last} to ${g.d} px`);
    last = g.d;
    assert.ok(g.d >= BADGE.min && g.icon >= BADGE.iconMin && g.icon < g.d, `${name}: a ${g.d} px badge with a ${g.icon} px icon`);
    // The badge with its cut ring stays off the visor: the distance from its centre to the visor's rectangle is at least its radius.
    const r = g.d / 2 + BADGE.cut;
    const vx = [VISOR.x * u, (VISOR.x + VISOR.w) * u];
    const vy = [VISOR.y * u, (VISOR.y + VISOR.h) * u];
    const dx = Math.max(vx[0] - g.x, 0, g.x - vx[1]);
    const dy = Math.max(vy[0] - g.y, 0, g.y - vy[1]);
    assert.ok(Math.hypot(dx, dy) >= r, `${name}: the badge (radius ${r} px) covers the visor`);
  }
  // Between the sizes too: the diameter never drops as the box grows.
  for (let h = 10; h < 80; h++) assert.ok(robotBadge(h + 1).d >= robotBadge(h).d, `badge at ${h + 1} px`);
});

test("the robot's inks: the eyes read on the visor at 4.5:1, warning eyes at 3:1 in the factory and host themes, the visor on every fill at 3:1", () => {
  assert.ok(ratio(ROBOT_INK.eye, ROBOT_INK.visor) >= 4.5, `eye on visor: ${ratio(ROBOT_INK.eye, ROBOT_INK.visor).toFixed(2)}`);
  // The warning color of the factory floor and of Paseo's light and dark themes (docs/design.md 1.1, test/tint.test.ts).
  for (const warn of [FACTORY.warn, "#7b5d39", "#c09664"]) {
    assert.ok(ratio(warn, ROBOT_INK.visor) >= 3, `warning ${warn} on visor: ${ratio(warn, ROBOT_INK.visor).toFixed(2)}`);
  }
  for (const [provider, fill] of Object.entries(PROVIDER_COLOR)) {
    assert.ok(ratio(ROBOT_INK.visor, fill) >= 3, `visor on ${provider}: ${ratio(ROBOT_INK.visor, fill).toFixed(2)}`);
  }
  // The inks keep the factory values the Agents tab drew before the robot was shared, so the tab does not change.
  assert.deepEqual([ROBOT_INK.visor, ROBOT_INK.eye, ROBOT_INK.off], ["#0e1114", "#e8f1ff", FACTORY.roller]);
});

test("the robot's fill is the provider's color alone: the role does not select it", () => {
  const source = readFileSync(new URL("../client/Robot.tsx", import.meta.url), "utf8");
  assert.match(source, /const fill = PROVIDER_COLOR\[provider\];/);
  assert.equal(typeof PROVIDER_COLOR.claude, "string");
  assert.notEqual(PROVIDER_COLOR.claude, PROVIDER_COLOR.codex);
});

test("the shared robot draws no color of its own: its inks come from ROBOT_INK and its state colors from the theme", () => {
  const source = readFileSync(new URL("../client/Robot.tsx", import.meta.url), "utf8");
  assert.deepEqual(source.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(/g), null, "client/Robot.tsx draws a color that is not in ROBOT_INK or the theme");
  assert.doesNotMatch(source, /FACTORY|agents-line/, "client/Robot.tsx depends on the factory palette");
  assert.doesNotMatch(readFileSync(new URL("../client/robot-geometry.ts", import.meta.url), "utf8"), /FACTORY|agents-line/, "client/robot-geometry.ts depends on the factory palette");
});

test("each robot state maps to its own motion: running bobs, idle blinks, asking pulses the lamp and turns the ring, paused has no loop", () => {
  assert.equal(robotMode("running", false), "running");
  assert.equal(robotMode("idle", false), "idle");
  assert.equal(robotMode("attention", false), "asking");
  assert.equal(robotMode("running", true), "paused");
  assert.equal(robotMode("idle", true), "paused");
  assert.equal(robotMode("attention", true), "asking", "an asking robot does not dim: asking wins over paused");
  assert.deepEqual(Object.fromEntries(Object.entries(ROBOT_MOTION).map(([m, s]) => [m, [...s.loops]])), {
    running: ["bob"], idle: ["blink"], asking: ["pulse", "spin"], paused: [],
  });
  // Each loop name is a shared clock.
  for (const s of Object.values(ROBOT_MOTION)) for (const l of s.loops) assert.ok(ROBOT_LOOPS.includes(l));
});

test("the four still looks differ from each other, and reduce motion runs no loop and keeps them", () => {
  const modes = Object.keys(ROBOT_MOTION) as (keyof typeof ROBOT_MOTION)[];
  for (let i = 0; i < modes.length; i++) for (let j = i + 1; j < modes.length; j++) {
    assert.notDeepEqual(ROBOT_MOTION[modes[i]].still, ROBOT_MOTION[modes[j]].still, `${modes[i]} and ${modes[j]} look the same when still`);
  }
  for (const m of modes) {
    assert.deepEqual(robotLoops(m, true), [], `${m} loops under reduce motion`);
    assert.deepEqual(robotLoops(m, false), ROBOT_MOTION[m].loops);
  }
  // The running and asking robots keep the look the Agents tab drew before: lit lamp with a glow, light or warning eyes, the ring only while it asks.
  assert.deepEqual(ROBOT_MOTION.running.still, { lamp: "success", glow: true, eyeInk: "light", eyeOpen: 1, ring: false, opacity: 1 });
  assert.deepEqual(ROBOT_MOTION.asking.still, { lamp: "warning", glow: true, eyeInk: "warning", eyeOpen: 1, ring: true, opacity: 1 });
  assert.deepEqual(ROBOT_MOTION.paused.still, { lamp: "off", glow: false, eyeInk: "light", eyeOpen: PAUSED_EYE, ring: false, opacity: PAUSED_OPACITY });
});

test("the shared robot runs no loop of its own: its motion comes from the shared clocks", () => {
  const source = readFileSync(new URL("../client/Robot.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /Animated\.(loop|spring)/, "client/Robot.tsx starts a loop of its own");
  assert.match(source, /Animated\.timing\(fade, \{ toValue: 1, duration: 200/, "the bulb color crosses in about 200 ms");
  assert.match(source, /useRobotClock\(/);
  const motion = readFileSync(new URL("../client/motion.ts", import.meta.url), "utf8");
  assert.doesNotMatch(motion, /\buseBob\b/, "the per-robot bob loop is back");
  // On web a timing is an interaction by default; a clock that loops for good would block runAfterInteractions (a FlatList's next batch).
  const clock = /const robotClocks = createClockRegistry[\s\S]*?\n\}\);/.exec(motion)?.[0] ?? "";
  assert.match(clock, /Animated\.loop\(Animated\.timing\([^)]*isInteraction: false/, "the shared robot clock's timing is an interaction");
});

test("no two modules in client/ or shared/ differ only in letter case, so an import without an extension finds one file on every file system", () => {
  for (const dir of ["../client/", "../shared/"]) {
    const seen = new Map<string, string>();
    for (const file of readdirSync(new URL(dir, import.meta.url))) {
      const m = /^(.+)\.(?:ts|tsx|mts|mjs|js)$/.exec(file);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const other = seen.get(key);
      // The same name with another extension (a .mjs and its .d.mts) is one module; only a case difference counts.
      assert.ok(other === undefined || other === m[1], `${dir}${file} and ${dir}${other}.* differ only in letter case`);
      seen.set(key, m[1]);
    }
  }
});

test("each lane bobs in its own phase: neighbouring issues are far apart on the cycle, and a phase is always the same", () => {
  const gap = (a: number, b: number) => { const d = Math.abs(a - b); return Math.min(d, 1 - d); };
  for (let n = 1; n < 2000; n++) {
    const p = bobPhase(n);
    assert.ok(p >= 0 && p < 1, `phase of ${n}`);
    assert.ok(gap(p, bobPhase(n + 1)) >= 0.3, `#${n} and #${n + 1}: ${gap(p, bobPhase(n + 1)).toFixed(2)}`);
  }
  assert.equal(bobPhase(1702), bobPhase(1702));
  assert.equal(bobPhase("agent-a"), bobPhase("agent-a"));
  assert.notEqual(bobPhase("agent-a"), bobPhase("agent-b"));
});
