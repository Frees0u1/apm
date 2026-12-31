// The pure parts of the provider card thresholds (docs/design.md 14): the slider steps, the source text and the colors
// of the Auto switch. No react-native here, so test/provider-thresholds.test.ts runs them in node.
import type { ThresholdSource, Thresholds } from "../shared/panel.ts";
import type { ThresholdField } from "./answered.ts";
import type { Translate } from "./engine-text.ts";
import { edgeOn, isDarkSurface } from "./tint.ts";

export const THRESHOLD_FIELDS: readonly ThresholdField[] = ["pausePercent", "weeklyAskPercent"];
export const PERCENT_MIN = 1;
export const PERCENT_MAX = 100;
// A screen reader's increment and decrement actions: ±5, so a change from 90 to 50 takes 8 swipes, not 40.
export const PERCENT_ACTION_STEP = 5;
export const SLIDER_THUMB = 20;

export const clampPercent = (n: number) => Math.min(PERCENT_MAX, Math.max(PERCENT_MIN, Math.round(n)));

// The value after a key press on the slider (web): arrows ±1, PageUp and PageDown ±10, Home 1, End 100. null: not a slider key.
export function percentStep(value: number, key: string): number | null {
  const by: Record<string, number> = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 10, PageDown: -10 };
  if (key === "Home") return PERCENT_MIN;
  if (key === "End") return PERCENT_MAX;
  return key in by ? clampPercent(value + by[key]) : null;
}

// The value under a pointer at `x` on a track `width` wide. The thumb center stays inside the track.
export function percentAt(x: number, width: number): number {
  const span = width - SLIDER_THUMB;
  if (span <= 0) return PERCENT_MIN;
  return clampPercent(PERCENT_MIN + ((x - SLIDER_THUMB / 2) / span) * (PERCENT_MAX - PERCENT_MIN));
}

// The thumb center of a value on a track `width` wide (the inverse of percentAt).
export const thumbCenter = (value: number, width: number) =>
  SLIDER_THUMB / 2 + ((clampPercent(value) - PERCENT_MIN) / (PERCENT_MAX - PERCENT_MIN)) * Math.max(0, width - SLIDER_THUMB);


// The name of a source mark (its tooltip and accessible name), or the hint `this provider` for an own value.
export function sourceText(source: ThresholdSource, t: Translate, time: (iso: string) => string): string {
  switch (source.kind) {
    case "base": return t("engine.thresholds.base", { key: source.key ?? "" });
    case "global": return t("engine.thresholds.global");
    case "kit": return t("engine.thresholds.kit");
    case "override": return source.until ? t("engine.thresholds.overrideUntil", { time: time(source.until) }) : t("engine.thresholds.override");
    default: return t("engine.thresholds.own");
  }
}

// The mark of a source: none for an own value, a dotted ring for an inherited one, a lock for an override.
export function sourceMark(source: ThresholdSource): "none" | "inherited" | "lock" {
  if (source.kind === "override") return "lock";
  return ["base", "global", "kit"].includes(source.kind) ? "inherited" : "none";
}

// The values that Done sends: only the fields that differ from the saved values.
export function changedValues(draft: Record<ThresholdField, number>, saved: Record<ThresholdField, number>): Partial<Record<ThresholdField, number>> {
  return Object.fromEntries(THRESHOLD_FIELDS.filter((f) => draft[f] !== saved[f]).map((f) => [f, draft[f]]));
}

export const savedValues = (th: Thresholds): Record<ThresholdField, number> => ({ pausePercent: th.pausePercent, weeklyAskPercent: th.weeklyAskPercent });

// The colors of the Auto switch (docs/design.md 14.2). On: the green track, moved towards `foreground` until the word
// `Auto` (surface1) reads at 4.5:1 on it. Off: the track reads at 3:1 against the card and against the thumb (WCAG
// 1.4.11). The off thumb is surface0 in light and foreground in dark.
export function autoSwitchColors(c: { border: string; foreground: string; surface0: string; surface1: string; statusSuccess: string }) {
  const offThumb = isDarkSurface(c.surface0) ? c.foreground : c.surface0;
  return { on: edgeOn(c.statusSuccess, c.foreground, [c.surface1], 4.5), onInk: c.surface1, off: edgeOn(c.border, c.foreground, [c.surface1, offThumb]), offThumb };
}
