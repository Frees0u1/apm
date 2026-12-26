// The pure half of the Stats view's KPI tiles (docs/design.md section 8): tile values, change figures, the trend path and
// which state the view shows. No React, so tests load it directly.
import type { AgentStats, DeliveryStats } from "../shared/stats.ts";
import { age } from "./format.ts";
import type { MessageKey, Translate } from "./i18n/index.ts";

export type KpiKey = "merged" | "cycleMedianMs" | "firstPassRate" | "findingsPerPr";
export type Kpi = { key: KpiKey; label: string; value: number | null; text: string; change: string | null; good: boolean | null; trend: (number | null)[] };

const num = (n: number) => String(Math.round(n * 10) / 10);
const hours = (ms: number) => (ms < 36e5 ? `${Math.round(ms / 6e4)}m` : `${num(ms / 36e5)}h`);
const percent = (x: number) => `${Math.round(x * 100)}%`;
const signed = (d: number, f: (x: number) => string) => `${d > 0 ? "+" : d < 0 ? "−" : "±"}${f(Math.abs(d))}`;

// step: the smallest change the tile can show (1 PR, 1 minute, 1 point, 0.1 finding). A smaller change rounds to zero.
const SPEC: Record<KpiKey, { labelKey: MessageKey; text(v: number, t: Translate): string; diff(d: number, t: Translate): string; step: number; lowerIsBetter: boolean }> = {
  merged: { labelKey: "stats.kpi.merged", text: (v) => String(v), diff: (d) => String(d), step: 1, lowerIsBetter: false },
  cycleMedianMs: { labelKey: "stats.kpi.cycle", text: hours, diff: hours, step: 30_000, lowerIsBetter: true },
  firstPassRate: { labelKey: "stats.kpi.firstPass", text: percent, diff: (d, t) => t("stats.kpi.points", { n: Math.round(d * 100) }), step: 0.005, lowerIsBetter: false },
  findingsPerPr: { labelKey: "stats.kpi.findings", text: (v, t) => t("stats.kpi.perPr", { n: num(v) }), diff: num, step: 0.05, lowerIsBetter: true },
};
export const KPI_KEYS = Object.keys(SPEC) as KpiKey[];

// useAnimatedNumber returns integers, so a tile animates a scaled value (PRs, minutes, percent, tenths) and formats it
// after: kpiScaled turns a figure into that integer, kpiText turns the integer back into the tile's text.
const SCALE: Record<KpiKey, number> = { merged: 1, cycleMedianMs: 1 / 6e4, firstPassRate: 100, findingsPerPr: 10 };
export const kpiScaled = (key: KpiKey, value: number) => Math.round(value * SCALE[key]);
export const kpiText = (key: KpiKey, scaled: number, t: Translate) => SPEC[key].text(scaled / SCALE[key], t);

// The four tiles. A change figure is hidden when the previous window has no merged PR (its runs may be pruned, so every
// merge would read as growth) and when either side is null. `good` is null for no change or no figure.
export function kpis(d: DeliveryStats, t: Translate): Kpi[] {
  const showChange = d.previous.merged > 0;
  return KPI_KEYS.map((key) => {
    const s = SPEC[key];
    const value = d[key];
    const delta = showChange ? d.change[key] : null;
    const zero = delta !== null && Math.abs(delta) < s.step;
    return {
      key, label: t(s.labelKey), value, text: value === null ? "–" : s.text(value, t),
      change: delta === null ? null : zero ? "±0" : signed(delta, (x) => s.diff(x, t)),
      good: delta === null || zero ? null : s.lowerIsBetter ? delta < 0 : delta > 0,
      trend: d.series.map((x) => x[key]),
    };
  });
}

// The age line: "Updated just now" under one minute, else "Updated 2m ago".
export const updatedText = (iso: string, t: Translate, now = Date.now()) => (now - Date.parse(iso) < 60_000 ? t("stats.updated.now") : t("stats.updated.ago", { age: age(iso, now) }));

// The trend as an SVG path in a w×h box. Non-null observations connect at their day x-positions into one continuous
// line across null gaps without dipping to 0. Fewer than two non-null points return "" so no isolated dot renders.
export function trendPath(points: (number | null)[], w: number, h: number): string {
  const observed: { i: number; v: number }[] = [];
  points.forEach((v, i) => { if (v !== null) observed.push({ i, v }); });
  if (observed.length < 2) return "";
  const vals = observed.map((p) => p.v);
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = 2;
  const x = (i: number) => pad + (i * (w - 2 * pad)) / (points.length - 1);
  const y = (v: number) => (hi === lo ? h / 2 : h - pad - ((v - lo) * (h - 2 * pad)) / (hi - lo));
  const f = (n: number) => Number(n.toFixed(2));
  return observed.map((p, idx) => `${idx === 0 ? "M" : "L"}${f(x(p.i))} ${f(y(p.v))}`).join(" ");
}

// The line under a repository's checkout in Stats: which checkout is in use and how it was found.
export function checkoutSourceText(found: { path: string | null; source: "settings" | "registry" | "workspace" | null } | undefined, t: Translate): string {
  if (!found?.path) return t("stats.checkout.source.none");
  return t(`stats.checkout.source.${found.source ?? "workspace"}`);
}

export type StatsState = "ready" | "empty" | "all-time" | "no-delivery";

// delivery is null for All time by contract (the figures have no start, since is null), and for a CLI that prints none
// (older, with a window). "empty" is only when there are neither transcript runs nor delivery activity: agy runs have no
// transcripts, so merges still show.
export function statsState(data: AgentStats): StatsState {
  const d = data.delivery;
  // All time has no delivery figures, so it cannot tell "no runs" from "merges without transcripts" (agy): it never says empty.
  if (!d && data.since === null) return "all-time";
  const activity = d && (d.merged > 0 || d.previous.merged > 0 || d.byAgent.length > 0);
  if (data.totals.runs === 0 && !activity) return "empty";
  return d ? "ready" : "no-delivery";
}
