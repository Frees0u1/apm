// The recommendation bubble of a decision card (docs/design.md 9.3.1): pure helpers, no react-native, so `node --test` runs them.
import { contrast, parse, tone } from "./tint.ts";

export type Rec = { option: string; why: string; by: string | null; at: string };

// Who recommends: the overseer or supervisor is "Supervisor"; any other role is named; nobody named gives "Recommended".
export function recAttribution(by: string | null): string {
  if (!by) return "Recommended";
  const who = by.startsWith("overseer") || by.startsWith("supervisor") ? "Supervisor" : by[0].toUpperCase() + by.slice(1);
  return `${who} recommends`;
}

// The label the card's button shows for the recommended option; the raw option id when the card has no such option.
export function recOptionLabel(options: readonly { id: string; label: string }[], option: string): string {
  return options.find((o) => o.id === option)?.label ?? option;
}

// One identity per recommendation, so a refresh of the same one never replays the entrance.
export const recKey = (r: Rec) => `${r.option}\u0000${r.why}\u0000${r.at}`;

type Tokens = { surface0: string; surface1: string; surface2: string; border: string; foreground: string; foregroundMuted: string; accent: string; accentForeground: string;
  statusSuccess: string; statusWarning: string; statusDanger: string };
export type BubbleColors = { bg: string; border: string; chipBg: string; chipText: string; text: string; muted: string; icon: string };

// Blue family of "ready" states: a calm callout hue that reads apart from the amber and red status colors.
const HUE = { hue: 205, sat: 1 };

// The bubble's colors, mixed from the host theme so light and dark both read at 4.5:1; a theme whose tokens do not parse
// falls back to the host's own surface2, border and accent.
export function bubbleColors(c: Tokens): BubbleColors {
  const t = tone(c, HUE);
  if (!t) return { bg: c.surface2, border: c.border, chipBg: c.accent, chipText: c.accentForeground, text: c.foreground, muted: c.foregroundMuted, icon: c.accent };
  return { bg: t.card, border: t.border, chipBg: t.strong, chipText: c.foreground, text: c.foreground, muted: t.muted, icon: t.dot };
}

// Text contrast on its surface, for the tests and for a guard in the card.
export function textContrast(fg: string, bg: string): number | null {
  const a = parse(fg), b = parse(bg);
  return a && b ? contrast(a, b) : null;
}
