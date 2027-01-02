// The pure half of the Stats view's KPI tiles (docs/design.md section 8): tile values, change figures, the trend path and
// which state the view shows. No React, so tests load it directly.
import { tokenTotal, type AgentStats, type DeliveryStats, type IssueRow } from "../shared/stats.ts";
import { human, minutes, money } from "../shared/stats-view.mjs";
import { age } from "./format.ts";
import type { MessageKey, Translate } from "./i18n/index.ts";
import type { InfoTipContent } from "./info-tip.ts";
import type { ViewWindow } from "./stats-bounds.ts";

export type KpiKey = "merged" | "cycleMedianMs" | "firstPassRate" | "findingsPerPr";
type Kpi = { key: KpiKey; label: string; value: number | null; text: string; change: string | null; good: boolean | null; trend: (number | null)[] };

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

// The four delivery figures. A change figure is hidden when the previous window has no merged PR (its runs may be pruned, so every
// merge would read as growth) and when either side is null. `good` is null for no change or no figure. The trend is the zone days
// of `delivery.days`; an older CLI sends none, and UTC days (`series`) are not shown as zone days, so the trend is empty.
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
      trend: d.days?.rows.map((x) => x[key]) ?? [],
    };
  });
}

/* ---------- The hero row (docs/design.md 13.2) ---------- */

type TileKey = "merged" | "cycleMedianMs" | "firstPassRate" | "cost";
export type TipId = "merged" | "cycle" | "firstPass" | "cost" | "delivery" | "eva" | "quality" | "reviews" | "ci" | "person" | "failures" | "byAgent" | "byRoleModel" | "permissions" | "costWent";
// A hero tile: a delivery figure with its denominator line, or the cost tile (value in dollars, `sub` its muted line, no change).
export type HeroTile = Omit<Kpi, "key"> & { key: TileKey; denom: string; sub: string | null; tip: TipId; unpriced: boolean };

const TILE_TIP: Record<TileKey, TipId> = { merged: "merged", cycleMedianMs: "cycle", firstPassRate: "firstPass", cost: "cost" };

// The denominator line of a delivery tile: the window for a count; for the others the merged PRs they use, or why there are none.
function denominator(key: KpiKey, d: DeliveryStats, window: ViewWindow, t: Translate): string {
  if (key === "merged") return t(`stats.window.last.${window}`);
  if (d.merged === 0) return t("stats.denom.noMerged");
  if (key === "cycleMedianMs" && d.cycleN < d.merged) return t("stats.denom.startedPrs", { count: d.cycleN });
  return t("stats.denom.mergedPrs", { count: d.merged });
}

// The four tiles: Merged PRs, Median cycle time, First-pass verifier from `delivery` (null with an older CLI: those three are
// then left out), and Est. cost from `totals`. A missing figure is "–" with its reason in the denominator line, never 0.
export function heroTiles(data: AgentStats, window: ViewWindow, t: Translate): HeroTile[] {
  const d = data.delivery;
  const tiles: HeroTile[] = [];
  if (d) {
    for (const k of kpis(d, t).filter((x) => x.key !== "findingsPerPr")) {
      tiles.push({ ...k, key: k.key as TileKey, denom: denominator(k.key, d, window, t), sub: null, tip: TILE_TIP[k.key as TileKey], unpriced: false });
    }
  }
  const tot = data.totals;
  const runs = tot.runs > 0;
  tiles.push({
    key: "cost", label: t("stats.tile.cost"), value: runs ? tot.costUsd : null, text: runs ? money(tot.costUsd, tot.unpriced) : "–", change: null, good: null, trend: [],
    denom: runs ? t("stats.runs", { count: tot.runs }) : t("stats.denom.noRuns"),
    sub: runs ? t("stats.tile.costSub", { tokens: human(tokenTotal(tot)), time: minutes(tot.activeMs) }) : null, tip: "cost", unpriced: tot.unpriced,
  });
  return tiles;
}

/* ---------- Delivery by day (13.3 item 1) ---------- */

export type DayRow = { key: KpiKey; label: string; text: string; change: string | null; good: boolean | null; points: (number | null)[]; chart: "bars" | "line" | null };
type DeliveryDays = { rows: DayRow[]; days: string[]; empty: boolean };

function chartOf(key: KpiKey, window: ViewWindow): DayRow["chart"] {
  if (window === "yesterday") return null;
  return key === "merged" ? "bars" : "line";
}

// The rows of Delivery by day, or null with an older CLI (no `days`): the section is then not shown. Last day keeps only the
// Reviewer findings row, with no chart. `empty`: no merged PR, so the panel shows one line in place of the rows.
export function deliveryDays(d: DeliveryStats, window: ViewWindow, t: Translate): DeliveryDays | null {
  if (!d.days) return null;
  const figures = kpis(d, t);
  const keys: KpiKey[] = window === "yesterday" ? ["findingsPerPr"] : ["merged", "cycleMedianMs", "firstPassRate", "findingsPerPr"];
  const rows = keys.map((key): DayRow => {
    const k = figures.find((x) => x.key === key)!;
    const chart = chartOf(key, window);
    return { key, label: k.label, text: k.text, change: k.change, good: k.good, points: k.trend, chart };
  });
  return { rows, days: d.days.rows.map((r) => r.day), empty: d.merged === 0 };
}

// "Dec 23" for the zone day `2026-12-23`. The day is a calendar date, so it is read as UTC and shown as UTC.
export const dayLabel = (day: string, locale: string): string => new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone: "UTC" }).format(Date.parse(`${day}T00:00:00Z`));

// What a screen reader reads for the bars: every day with its count ("Dec 23 1, Dec 24 0").
export const barsText = (days: string[], points: (number | null)[], locale: string): string => days.map((day, i) => `${dayLabel(day, locale)} ${points[i] ?? 0}`).join(", ");

/* ---------- Where the cost went: By issue paging (13.3 item 9) ---------- */

// The issue rows of the first page and the rows that Show more added. Every page ends with the "No issue" row when it has runs,
// so the rows of the numbered issues are joined and "No issue" (the newest one) goes last.
export function mergeIssueRows(first: IssueRow[], more: IssueRow[]): IssueRow[] {
  const all = [...first, ...more];
  const none = [...all].reverse().find((r) => r.issue === null);
  return [...all.filter((r) => r.issue !== null), ...(none ? [none] : [])];
}
// How many numbered issues the list shows: the offset of the next page, and whether Show more has anything left.
export const issuesShown = (rows: IssueRow[]): number => rows.filter((r) => r.issue !== null).length;

/* ---------- Info tips (13.8) ---------- */

type WindowKind = "change" | "selected" | "activity" | "days";
const TIP_WINDOW: Record<TipId, WindowKind> = {
  merged: "change", cycle: "change", firstPass: "change", cost: "activity", delivery: "days", eva: "change", quality: "change", reviews: "selected", ci: "change", person: "change", failures: "selected",
  byAgent: "selected", byRoleModel: "selected", permissions: "selected", costWent: "activity",
};
const TIP_TITLE: Record<TipId, MessageKey> = {
  merged: "stats.kpi.merged", cycle: "stats.kpi.cycle", firstPass: "stats.kpi.firstPass", cost: "stats.tile.cost", delivery: "stats.delivery", eva: "stats.eva", quality: "stats.eva.quality", reviews: "stats.eva.reviews",
  ci: "stats.eva.ci", person: "stats.eva.person", failures: "stats.eva.failures", byAgent: "stats.byAgent", byRoleModel: "stats.byRoleModel", permissions: "stats.permissionFlow.heading", costWent: "stats.costWent",
};

// The info tip of a tile or section. The Window line names the selected window. `coverage` is the line of the Eva group tip: the
// records the read took and cut (stats-eva.ts coverageText).
export function tipContent(id: TipId, window: ViewWindow, t: Translate, coverage = ""): InfoTipContent {
  return { title: t(TIP_TITLE[id]), counts: t(`stats.tip.${id}.counts`), source: t(`stats.tip.${id}.source`, { coverage }), window: windowLine(TIP_WINDOW[id], window, t), denominator: t(`stats.tip.${id}.denominator`) };
}

function windowLine(kind: WindowKind, window: ViewWindow, t: Translate): string {
  const span = t(`stats.tip.span.${window}`);
  if (kind === "change") return t("stats.tip.window.change", { span, previous: t(`stats.tip.previous.${window}`) });
  if (kind === "selected") return t("stats.tip.window.selected", { span });
  if (kind === "activity") return t("stats.tip.window.activity", { span });
  return t("stats.tip.window.days");
}

// The definition as one text, for the accessible label of a figure and the accessible description of a section.
export const tipText = (c: InfoTipContent, t: Translate): string => t("stats.tip.text", { counts: c.counts, source: c.source, window: c.window, denominator: c.denominator });

// The accessible label of one figure (docs/design.md 13.8): its own text, then the definition of its tip. A By agent row and the
// permission flow use it, as the tiles and day rows do.
export const labelWithDefinition = (text: string, tip: TipId, window: ViewWindow, t: Translate): string =>
  t("stats.a11y.withDefinition", { text, definition: tipText(tipContent(tip, window, t), t) });

// The age line: "Updated just now" under one minute, else "Updated 2m ago".
export const updatedText = (iso: string, t: Translate, now = Date.now()) => (now - Date.parse(iso) < 60_000 ? t("stats.updated.now") : t("stats.updated.ago", { age: age(iso, now) }));

// The trend as an SVG path in a w×h box. Non-null observations connect at their day x-positions into one continuous
// line across null gaps without dipping to 0. Fewer than two non-null points return "" so no isolated dot renders.
// `slots`: each point sits at the middle of its own slot of w / n, so a line over day bars meets the bar of its day.
export function trendPath(points: (number | null)[], w: number, h: number, slots = false): string {
  const observed: { i: number; v: number }[] = [];
  points.forEach((v, i) => { if (v !== null) observed.push({ i, v }); });
  if (observed.length < 2) return "";
  const vals = observed.map((p) => p.v);
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = 2;
  const x = (i: number) => (slots ? ((i + 0.5) * w) / points.length : pad + (i * (w - 2 * pad)) / (points.length - 1));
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

/* ---------- By role · model (docs/design.md 8.2 item 4a) ---------- */

export type RoleModelRow = NonNullable<DeliveryStats["byRoleModel"]>[number];
export type RoleKey = RoleModelRow["role"];
type CountedRate = { rate: number | null; n: number };

// A rate over fewer samples than this shows its count, "2/3", not the percentage.
export const SMALL_SAMPLE = 5;

// n = 0 or no rate: "–". A small sample: the count the rate stands for ("2/3"). Otherwise the rate with its sample count ("80% · 10").
// A mean (findings per review) is a number, not a percentage; its small-sample form is the total over the samples.
export function rateCell(r: CountedRate | undefined, mean = false, compact = false): string {
  if (!r || r.n === 0 || r.rate === null) return "–";
  if (r.n < SMALL_SAMPLE) return `${num(r.rate * r.n)}/${r.n}`;
  const value = mean ? num(r.rate) : percent(r.rate);
  return compact ? `${value} (${r.n})` : `${value} · ${r.n}`;
}

// Whether By role · model is shown: an older CLI sends no field (hidden), an empty array has no row (empty).
export function roleModelState(d: Pick<DeliveryStats, "byRoleModel">): "hidden" | "empty" | "rows" {
  if (d.byRoleModel === undefined) return "hidden";
  return d.byRoleModel.length === 0 ? "empty" : "rows";
}

type CountField = "runs" | "plans" | "prs" | "merged" | "reviseRounds" | "reviews" | "findings" | "verifications" | "blocking";
type CostField = "costUsd" | "costPerPlan" | "costPerMerged" | "costPerFinding" | "costPerBlocking";
type RateField = "firstPass" | "rework" | "findingsPerReview" | "firstVerdictFail";
// The id names the message keys stats.rm.col.<id> (the head) and stats.rm.say.<id> (the spoken name).
type ColId = "runs" | "plans" | "prs" | "merged" | "cost" | "costPerPlan" | "costPerMerged" | "costPerFinding" | "costPerBlocking" | "firstPass" | "rework" | "revise" | "reviews" | "findings" | "perReview" | "verifications" | "blocking" | "failRate";
type RoleCol =
  | { id: ColId; kind: "count"; field: CountField }
  | { id: ColId; kind: "cost"; field: CostField }
  | { id: ColId; kind: "rate"; field: RateField; mean?: boolean };

const C = (id: ColId, field: CountField): RoleCol => ({ id, kind: "count", field });
const M = (id: ColId, field: CostField): RoleCol => ({ id, kind: "cost", field });
const R = (id: ColId, field: RateField, mean = false): RoleCol => ({ id, kind: "rate", field, mean });

// The figures of each role, in order. The implementer has no regression rate (d-584).
export const ROLE_COLUMNS: Record<RoleKey, RoleCol[]> = {
  planner: [C("plans", "plans"), M("cost", "costUsd"), M("costPerPlan", "costPerPlan"), R("firstPass", "firstPass"), R("rework", "rework")],
  implementer: [C("prs", "prs"), C("merged", "merged"), M("cost", "costUsd"), M("costPerMerged", "costPerMerged"), R("firstPass", "firstPass"), R("rework", "rework"), C("revise", "reviseRounds")],
  reviewer: [C("reviews", "reviews"), M("cost", "costUsd"), M("costPerFinding", "costPerFinding"), C("findings", "findings"), R("perReview", "findingsPerReview", true)],
  verifier: [C("verifications", "verifications"), M("cost", "costUsd"), M("costPerBlocking", "costPerBlocking"), C("blocking", "blocking"), R("failRate", "firstVerdictFail")],
  unknown: [C("runs", "runs"), M("cost", "costUsd")],
};
const ROLE_ORDER: RoleKey[] = ["planner", "implementer", "reviewer", "verifier", "unknown"];

// The CLI counts Blocking items only over the verdicts that report a number (blockingN). None: the figure is unknown, not 0.
// Fewer than all verifications: the count covers part of them.
const blockingUnknown = (r: RoleModelRow) => r.blockingN === 0;
const blockingPartial = (r: RoleModelRow) => r.blockingN !== undefined && r.blockingN > 0 && r.blockingN < (r.verifications ?? 0);

// One cell. A null cost is "–", never $0.00; an unpriced row carries the star. `compact` is the phone line, where " · " joins
// the figures, so a sample count reads "71% (7)" there.
export function roleCell(col: RoleCol, r: RoleModelRow, compact = false): string {
  if (col.kind === "count") {
    if (col.field === "blocking" && blockingUnknown(r)) return "–";
    if (r[col.field] === undefined) return "–";
    return col.field === "blocking" && blockingPartial(r) ? `${r.blocking} (${r.blockingN}/${r.verifications})` : String(r[col.field]);
  }
  if (col.kind === "cost") {
    const v = r[col.field];
    return v == null || (col.field === "costPerBlocking" && blockingUnknown(r)) ? "–" : money(v, r.unpriced);
  }
  return rateCell(r[col.field], col.mean, compact);
}

// The same figure for a screen reader: a rate names its sample count, a partly priced cost and a partial count say so, a missing figure is "none".
function roleSpoken(col: RoleCol, r: RoleModelRow, t: Translate): string {
  const text = roleCell(col, r);
  if (text === "–") return t("stats.agent.none");
  if (col.kind === "count") return col.field === "blocking" && blockingPartial(r) ? t("stats.rm.blockingPartial", { count: r.blocking ?? 0, n: r.blockingN ?? 0, total: r.verifications ?? 0 }) : text;
  if (col.kind === "cost") return r.unpriced ? t("stats.rm.partly", { cost: text.replace("*", "") }) : text;
  const rate = r[col.field];
  if (!rate || rate.n === 0 || rate.rate === null) return t("stats.agent.none");
  return t("stats.rm.rateSpoken", { value: col.mean ? num(rate.rate) : percent(rate.rate), count: rate.n });
}

// What a screen reader reads for one row: role, provider, model, every figure, and the shared PRs.
export function roleModelLabel(r: RoleModelRow, t: Translate): string {
  const parts = ROLE_COLUMNS[r.role].map((col) => `${t(`stats.rm.say.${col.id}`)} ${roleSpoken(col, r, t)}`);
  if (r.sharedPrs) parts.push(t("stats.rm.sharedSpoken", { count: r.sharedPrs }));
  return t("stats.rm.a11y", { role: t(`stats.rm.role.${r.role}`), provider: r.provider, model: r.model, parts: parts.join(", ") });
}

// The rows by role, in the fixed role order; a role with no row is left out. Rows keep the order the CLI sent.
export function roleGroups(rows: RoleModelRow[]): { role: RoleKey; rows: RoleModelRow[] }[] {
  return ROLE_ORDER.map((role) => ({ role, rows: rows.filter((r) => r.role === role) })).filter((g) => g.rows.length > 0);
}
