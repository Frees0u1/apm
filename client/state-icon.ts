// The state icon of a Tasks column and card (docs/design.md "Design direction", Color; issue #291): the shape alone tells the
// state, the family's hue (client/tint.ts) only adds to it, so state never relies on color alone.
import type { PluginSvgIcon } from "@getpaseo/plugin";
import { iconColor, type Family } from "./tint.ts";

export type StateShape = "dashed" | "ring" | "half" | "threeQuarter" | "blocked" | "dotted";

// `blocked` lists the repositories' own blocked labels. Any other state (a repository's own, or no state) is a plain ring.
export function stateShape(state: string | null | undefined, blocked: readonly string[] = []): StateShape {
  if (!state) return "ring";
  if (blocked.includes(state)) return "blocked";
  switch (state.toLowerCase()) {
    case "triage": return "dashed";
    case "working": case "pendingdesign": return "half";
    case "pendingreview": return "threeQuarter";
    case "blocked": return "blocked";
    case "backlog": return "dotted";
    default: return "ring";
  }
}

// The plain column name of a kit state; every other state keeps its own name.
const TITLES: Record<string, string> = { pendingpick: "Ready", working: "In progress", pendingreview: "In review" };
export const columnTitle = (state: string): string => TITLES[state.toLowerCase()] ?? state;

// Drawn in a 16 x 16 box. The colors are baked in: the host draws an inline SVG as it is.
const RING = (color: string, extra = "") => `<circle cx="8" cy="8" r="6.25" fill="none" stroke="${color}" stroke-width="1.5"${extra}/>`;
const PIE = (color: string, d: string) => `<path d="${d}" fill="${color}"/>`;
function body(shape: StateShape, color: string): string {
  switch (shape) {
    case "dashed": return RING(color, ' stroke-dasharray="3.27 3.27"');
    case "ring": return RING(color);
    case "half": return RING(color) + PIE(color, "M8 8 L8 4.25 A3.75 3.75 0 0 1 8 11.75 Z");
    case "threeQuarter": return RING(color) + PIE(color, "M8 8 L8 4.25 A3.75 3.75 0 1 1 4.25 8 Z");
    // The bar is cut out of the disc, so it shows whatever is behind the icon (a pill's fill included).
    case "blocked": return `<path fill-rule="evenodd" fill="${color}" d="M1 8a7 7 0 1 0 14 0A7 7 0 1 0 1 8ZM4.5 7.25v1.5h7v-1.5Z"/>`;
    case "dotted": return `<circle cx="8" cy="8" r="6.25" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-dasharray="0 3.27"/>`;
  }
}

const cache = new Map<string, PluginSvgIcon>();
// The icon of a shape in a family's hue; `dark` is the theme's side (isDarkSurface). A given color wins over the family, for a
// theme whose surfaces cannot be read.
export function stateIcon(shape: StateShape, family: Family | null, dark: boolean, color?: string): PluginSvgIcon {
  const fill = color ?? iconColor(family, dark);
  const key = `${shape}:${fill}:${dark}`;
  let icon = cache.get(key);
  if (!icon) cache.set(key, (icon = { svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${body(shape, fill)}</svg>` }));
  return icon;
}
