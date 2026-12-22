// The pure half of the Stats view's KPI tiles (docs/design.md section 8): tile values, change figures, the trend path and
// which state the view shows. No React, so tests load it directly.
import type { AgentStats, DeliveryStats } from "../shared/stats.ts";
import { age } from "./format.ts";

export type KpiKey = "merged" | "cycleMedianMs" | "firstPassRate" | "findingsPerPr";
export type Kpi = { key: KpiKey; label: string; value: number | null; text: string; change: string | null; good: boolean | null; trend: (number | null)[] };

const num = (n: number) => String(Math.round(n * 10) / 10);
const hours = (ms: number) => (ms < 36e5 ? `${Math.round(ms / 6e4)}m` : `${num(ms / 36e5)}h`);
const percent = (x: number) => `${Math.round(x * 100)}%`;
const signed = (d: number, f: (x: number) => string) => `${d > 0 ? "+" : d < 0 ? "−" : "±"}${f(Math.abs(d))}`;

// step: the smallest change the tile can show (1 PR, 1 minute, 1 point, 0.1 finding). A smaller change rounds to zero.
const SPEC: Record<KpiKey, { label: string; text(v: number): string; diff(d: number): string; step: number; lowerIsBetter: boolean }> = {
  merged: { label: "Merged PRs", text: (v) => String(v), diff: (d) => String(d), step: 1, lowerIsBetter: false },
  cycleMedianMs: { label: "Median cycle time", text: hours, diff: hours, step: 30_000, lowerIsBetter: true },
  firstPassRate: { label: "First-pass verifier", text: percent, diff: (d) => `${Math.round(d * 100)} pts`, step: 0.005, lowerIsBetter: false },
  findingsPerPr: { label: "Reviewer findings", text: (v) => `${num(v)} / PR`, diff: num, step: 0.05, lowerIsBetter: true },
};
export const KPI_KEYS = Object.keys(SPEC) as KpiKey[];

// useAnimatedNumber returns integers, so a tile animates a scaled value (PRs, minutes, percent, tenths) and formats it
// after: kpiScaled turns a figure into that integer, kpiText turns the integer back into the tile's text.
const SCALE: Record<KpiKey, number> = { merged: 1, cycleMedianMs: 1 / 6e4, firstPassRate: 100, findingsPerPr: 10 };
export const kpiScaled = (key: KpiKey, value: number) => Math.round(value * SCALE[key]);
export const kpiText = (key: KpiKey, scaled: number) => SPEC[key].text(scaled / SCALE[key]);

// The four tiles. A change figure is hidden when the previous window has no merged PR (its runs may be pruned, so every
// merge would read as growth) and when either side is null. `good` is null for no change or no figure.
export function kpis(d: DeliveryStats): Kpi[] {
  const showChange = d.previous.merged > 0;
  return KPI_KEYS.map((key) => {
    const s = SPEC[key];
    const value = d[key];
    const delta = showChange ? d.change[key] : null;
    const zero = delta !== null && Math.abs(delta) < s.step;
    return {
      key, label: s.label, value, text: value === null ? "–" : s.text(value),
      change: delta === null ? null : zero ? "±0" : signed(delta, s.diff),
      good: delta === null || zero ? null : s.lowerIsBetter ? delta < 0 : delta > 0,
      trend: d.series.map((x) => x[key]),
    };
  });
}

const DOT = 0.75;

// The age line: "Updated just now" under one minute, else "Updated 2m ago".
export const updatedText = (iso: string, now = Date.now()) => (now - Date.parse(iso) < 60_000 ? "Updated just now" : `Updated ${age(iso, now)} ago`);

// The trend as an SVG path in a w×h box. Days with null are skipped: the line breaks there, it never dips to 0. A lone
// point is a dot. An empty or flat series is "" (nothing drawn) or a middle line.
export function trendPath(points: (number | null)[], w: number, h: number): string {
  const vals = points.filter((v): v is number => v !== null);
  if (!vals.length) return "";
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = 2;
  const x = (i: number) => (points.length === 1 ? w / 2 : pad + (i * (w - 2 * pad)) / (points.length - 1));
  const y = (v: number) => (hi === lo ? h / 2 : h - pad - ((v - lo) * (h - 2 * pad)) / (hi - lo));
  const f = (n: number) => Number(n.toFixed(2));
  let out = "";
  let pen = false;
  points.forEach((v, i) => {
    if (v === null) { pen = false; return; }
    const alone = (points[i - 1] ?? null) === null && (points[i + 1] ?? null) === null;
    // A lone day is a closed circle of radius DOT. With the 1.5 round stroke it fills to a dot about 3 px across.
    out += alone ? `M${f(x(i) - DOT)} ${f(y(v))} a${DOT} ${DOT} 0 1 0 ${2 * DOT} 0 a${DOT} ${DOT} 0 1 0 ${-2 * DOT} 0 ` : `${pen ? "L" : "M"}${f(x(i))} ${f(y(v))} `;
    pen = true;
  });
  return out.trim();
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
