// The agent's robot (docs/design.md 10.3): its drawing, its inks, the box it fits and its role badge. Pure, so the tests
// cover every size the board draws it at. The component is client/Robot.tsx; the Agents tab and every avatar site use it.

// The robot of the promo video, in drawing units: a 40 x 46 box with the antenna and its lamp, a rounded head, a dark
// visor with two eyes, and the body. While the agent waits on you a dashed ring (radius 26 around 20,22) surrounds it,
// and while it works it bobs up and down by `bob` of its height.
export const ROBOT = { w: 40, h: 46, headW: 32, ring: { cx: 20, cy: 22, r: 26, stroke: 1.6 }, bob: 0.04 } as const;
// The visor in drawing units (x, y, width, height). The role badge never covers it.
export const VISOR = { x: 9, y: 14, w: 22, h: 11 } as const;
// The two round eyes in drawing units: their left edges, their top edge and their diameter.
export const EYES = { x: [12.6, 22.6], y: 17.1, d: 4.8 } as const;

// The inks that do not change with the theme: the dark visor, the light eyes, the unlit lamp of an idle agent, the
// role icon on the badge and the mark on an unlit bulb. The lit lamp, the amber eyes and the ring take the theme's status colors.
export const ROBOT_INK = { visor: "#0e1114", eye: "#e8f1ff", off: "#4c525c", icon: "#ffffff", markOff: "#c9ced6" } as const;

// The antenna bulb with the provider mark (docs/design.md 10.3): the stem, the bulb's centre and radius, and the square
// that the mark fills, all in drawing units. Below `BULB_MIN_H` px the robot keeps the round lamp and shows the provider
// in a badge instead.
export const BULB = { stem: { x: 19, y: 5, w: 2, h: 4 }, cx: 20, cy: 0.2, r: 6.2, mark: 8 } as const;
export const BULB_MIN_H = 32;
const BULB_TOP = BULB.cy - BULB.r;

// The robot in a box `h` px tall: `u` is px per drawing unit, the largest that keeps the bulb, the ring and the bob range
// inside the box. `top`: the drawing's top at rest. `bob`: the px it moves each way. `w`: the drawing's width (the ring
// stands out of it at the sides). `ringW`: the ring's width. `step`: how far the next robot on a crate starts, so the
// heads stand side by side.
export function robotBox(h: number) {
  const { ring } = ROBOT;
  const bob = ROBOT.bob * ROBOT.h;
  const above = Math.max(ring.r + ring.stroke / 2 - ring.cy, -BULB_TOP) + bob;
  const below = ring.cy + ring.r + ring.stroke / 2 - ROBOT.h + bob;
  const u = h / (above + ROBOT.h + below);
  return { u, h, w: ROBOT.w * u, top: above * u, bob: bob * u, ringW: (2 * ring.r + ring.stroke) * u, step: ROBOT.headW * u };
}

// The role badge: a disc in the robot's fill with the role icon, cut out of the surface behind it by a ring `cut` px wide.
// Its centre is the drawing's bottom-right corner at every size, so it moves with the bob and never covers the visor.
// `min`: the smallest disc that holds the smallest icon (`iconMin`), the size of the card avatars' badge. Above that the
// disc grows with the box (`perH`), so it never shrinks as the robot grows.
export const BADGE = { cx: ROBOT.w, cy: ROBOT.h, min: 14, perH: 0.4, cut: 2, iconMin: 10, iconPerD: 0.7 } as const;
// The badge of a robot in a box `h` px tall: `d` the disc's diameter, `icon` the icon's size, and `x`, `y` its centre in px
// from the drawing's top-left corner. The ring adds `BADGE.cut` px around the disc.
export function robotBadge(h: number) {
  const { u } = robotBox(h);
  const d = Math.max(BADGE.min, Math.round(BADGE.perH * h));
  return { d, icon: Math.max(BADGE.iconMin, Math.round(BADGE.iconPerD * d)), x: BADGE.cx * u, y: BADGE.cy * u };
}

// The phase (0..1) of a robot's bob: one per lane (the issue number) or per booth robot (its agent id), so robots do not
// move in step. The golden ratio puts neighbouring numbers far apart on the cycle.
export function bobPhase(key: number | string): number {
  let n = typeof key === "number" ? key : 0;
  if (typeof key === "string") for (let i = 0; i < key.length; i++) n = (n * 31 + key.charCodeAt(i)) >>> 0;
  const f = (n * 0.6180339887) % 1;
  return f < 0 ? f + 1 : f;
}
