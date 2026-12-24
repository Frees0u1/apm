// The visual foundation of the board (docs/design.md "Design direction" and 1.2): spacing, radius, type, tabular numerals, the lift.
// Colors are not here: they stay the host tokens and client/tint.ts. Compact and touch variants come from `Ui` (kit.tsx).
import type { TextStyle, ViewStyle } from "react-native";
import { isDarkSurface, parse } from "./tint.ts";

// A 4-point scale.
export const space = { 1: 4, 2: 8, 3: 12, 4: 16, 5: 20, 6: 24, 7: 32 } as const;

// The one off-scale gap: 2 px between a title and its meta line, or a tag and its text, where 4 reads as a gap too many.
export const optical = 2;

// control: buttons, inputs. card: cards, slots, alerts. panel: panels, KPI tiles, settings groups, the wide sheet.
// pill: tags, chips, the engine badge. sheetTop: the top corners of the compact sheet.
export const radius = { control: 6, card: 8, panel: 12, pill: 999, sheetTop: 16 } as const;

// Content widths (docs/board.md "Content width"). Boards and split views are full width; panel is the one centred column
// of the panels and forms (APM, Agents › Lite, Stats, Settings and its pages); reader is the Docs prose measure in the split view.
export const contentWidth = { panel: 960, reader: 760 } as const;

// Agent avatar sizes (Agents.tsx): sm on compact cards, md on touch cards and in the agents list, lg in the profile.
export const avatar = { sm: 24, md: 28, lg: 40 } as const;

type Role = { fontSize: number; lineHeight: number; fontWeight: NonNullable<TextStyle["fontWeight"]> };
export const type = {
  display: { fontSize: 28, lineHeight: 32, fontWeight: "600" },
  heading: { fontSize: 20, lineHeight: 26, fontWeight: "600" },
  section: { fontSize: 15, lineHeight: 20, fontWeight: "600" },
  title: { fontSize: 14, lineHeight: 20, fontWeight: "500" },
  body: { fontSize: 13, lineHeight: 18, fontWeight: "400" },
  meta: { fontSize: 12, lineHeight: 16, fontWeight: "400" },
  caption: { fontSize: 11, lineHeight: 14, fontWeight: "500" },
} as const satisfies Record<string, Role>;

export const TABULAR = ["tabular-nums"] as ["tabular-nums"];

// MONO stays in kit.tsx: it needs react-native at runtime, and this module loads in plain node tests.

// The one lift shadow, the prototype's --lift verbatim (two layers), as the same `boxShadow` on web, iOS and Android (React Native 0.81).
// The light or dark one follows the host's surface0. A surface0 that cannot be read (hsl(), rgba(), 8-digit hex) gets the dark lift:
// it still shows on a light canvas, while the light lift is invisible on a dark one.
const LIFT_LIGHT = "0 1px 2px rgba(16,18,20,.06), 0 6px 16px rgba(16,18,20,.08)";
const LIFT_DARK = "0 1px 2px rgba(0,0,0,.4), 0 8px 20px rgba(0,0,0,.35)";
export function lift(surface0: string): Pick<ViewStyle, "boxShadow"> {
  return { boxShadow: parse(surface0) && !isDarkSurface(surface0) ? LIFT_LIGHT : LIFT_DARK };
}

// The tab a key moves to in a row of `count` tabs: Left and Right step and wrap, Home and End jump. Null for any other key.
export const tabStep = (count: number, index: number, key: string): number | null =>
  count < 1 ? null
    : key === "ArrowRight" ? (index + 1) % count
    : key === "ArrowLeft" ? (index - 1 + count) % count
    : key === "Home" ? 0
    : key === "End" ? count - 1
    : null;

// The board's two surfaces (docs/design.md "Design direction", Color): the canvas columns sit on and the cards one step up.
// A light theme draws the canvas on surface2 and the cards on surface0; a dark one the canvas on surface0 and the cards on surface1.
export function boardSurfaces(c: { surface0: string; surface1: string; surface2: string }): { canvas: string; card: string } {
  return isDarkSurface(c.surface0) ? { canvas: c.surface0, card: c.surface1 } : { canvas: c.surface2, card: c.surface0 };
}

// Where an anchored menu opens (docs/design.md 9.4.2): below its trigger with the menu's right edge on the trigger's right
// edge, flipped above when it would pass the window's bottom and there is room above, then clamped inside the window.
// `from` is the corner it grows from, for the scale-in.
type Box = { x: number; y: number; width: number; height: number };
export function menuPlacement(trigger: Box, menu: { width: number; height: number }, win: { width: number; height: number }, gap = 4, margin = 8): { left: number; top: number; from: "top" | "bottom" } {
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, Math.max(lo, hi)));
  const below = trigger.y + trigger.height + gap;
  const above = trigger.y - gap - menu.height;
  const flip = below + menu.height > win.height - margin && above >= margin;
  const top = clamp(flip ? above : below, margin, win.height - margin - menu.height);
  const left = clamp(trigger.x + trigger.width - menu.width, margin, win.width - margin - menu.width);
  return { left, top, from: flip ? "bottom" : "top" };
}
