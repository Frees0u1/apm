// The visual foundation of the board (docs/design.md "Design direction" and 1.2): spacing, radius, type, tabular numerals, the lift.
// Colors are not here: they stay the host tokens and client/tint.ts. Compact and touch variants come from `Ui` (kit.tsx).
import type { TextStyle, ViewStyle } from "react-native";
import { isDarkSurface } from "./tint.ts";

// A 4-point scale.
export const space = { 1: 4, 2: 8, 3: 12, 4: 16, 5: 20, 6: 24, 7: 32 } as const;

// control: buttons, inputs. card: cards, slots, alerts. panel: panels, KPI tiles, settings groups, the wide sheet.
// pill: tags, chips, the engine badge. sheetTop: the top corners of the compact sheet.
export const radius = { control: 6, card: 8, panel: 12, pill: 999, sheetTop: 16 } as const;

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

// The one lift shadow (the prototype's --lift), chosen by the host's surface0 so a custom theme gets the right one.
// React Native draws one shadow layer, so this is the prototype's larger layer; Android takes elevation instead.
export function lift(surface0: string): Pick<ViewStyle, "shadowColor" | "shadowOpacity" | "shadowRadius" | "shadowOffset" | "elevation"> {
  return isDarkSurface(surface0)
    ? { shadowColor: "#000", shadowOpacity: 0.35, shadowRadius: 20, shadowOffset: { width: 0, height: 8 }, elevation: 6 }
    : { shadowColor: "#101214", shadowOpacity: 0.08, shadowRadius: 16, shadowOffset: { width: 0, height: 6 }, elevation: 4 };
}
