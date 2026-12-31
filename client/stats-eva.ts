// The pure half of the Eva group of the Stats view (docs/design.md 13.5, 13.7): the figures of the five sections, their
// denominators and changes, the empty decisions and the state of the group. No React, so tests load it directly.
import { z } from "zod";
import { EVA_WINDOWS, evaStatsOk, type agentEva, type EvaStats, type StatsBounds } from "../shared/stats.ts";
import { minutes } from "../shared/stats-view.mjs";
import { age } from "./format.ts";
import type { MessageKey, Translate } from "./i18n/index.ts";
import { takesReply, type ViewWindow } from "./stats-bounds.ts";

export type EvaResult = z.infer<typeof agentEva.output>;
type Eva = EvaStats;

// The kept answer of `apm.eva` (client/kept-read.ts): one window per repository, stored with its figures, as Stats keeps its own.
export const keptEvaSchema = z.object({ window: z.enum(EVA_WINDOWS), data: evaStatsOk });

/* ---------- Freshness (13.4 item 5) ---------- */

// A fresh answer is worth keeping when it is a whole read that is no saved read and echoes the bounds that were asked for.
export const evaKeepsFresh = (r: EvaResult, bounds: StatsBounds | undefined): boolean => r.status === "ok" && !r.stale && r.complete && takesReply(bounds, r.bounds);

// A kept entry seeds the group only for the same window and zone and, for Last day, the same day. A rolling window never meets its
// own bounds again, so the entry of the same window and zone stands in, marked old until the new answer replaces it.
export const picksKeptEva = <S extends { window: ViewWindow; data: { bounds: StatsBounds } }>(kept: S, window: ViewWindow, bounds: StatsBounds | undefined): S["data"] | null => {
  if (kept.window !== window || !bounds) return null;
  if (window === "yesterday") return Date.parse(kept.data.bounds.since) === Date.parse(bounds.since) && kept.data.bounds.timeZone === bounds.timeZone ? kept.data : null;
  return kept.data.bounds.timeZone === bounds.timeZone ? kept.data : null;
};

// The last figures stay under a failed read only for the same selection: the same repository, window, zone and, for Last day, day.
export const evaSelection = (repo: string, window: ViewWindow, bounds: StatsBounds | undefined): string =>
  `${repo} ${window} ${bounds?.timeZone ?? ""} ${window === "yesterday" ? bounds?.since ?? "" : ""}`;

/* ---------- Number formats ---------- */

const num = (n: number | null | undefined): number => (typeof n === "number" ? n : 0);
const known = (n: number | null | undefined): n is number => typeof n === "number";
const percent = (x: number) => `${Math.round(x * 100)}%`;
function signed(d: number, f: (x: number) => string): string {
  if (d > 0) return `+${f(d)}`;
  return d < 0 ? `−${f(-d)}` : `±${f(0)}`;
}
// A change as text: none for an unknown change, "±0" for no change, else the signed figure.
const deltaText = (d: number | null, f: (x: number) => string): string | null => {
  if (d === null) return null;
  return d === 0 ? "±0" : signed(d, f);
};
const twoDecimals = (x: number) => (Math.round(x * 100) / 100).toFixed(2);

export type EvaFigure = { key: string; label: string; value: string; denom: string | null; change: string | null; good: boolean | null; warn: boolean };

// A change figure of 8.2 item 2: hidden when the previous denominator is 0 or when either side is unknown.
type Row = NonNullable<EvaStats["change"]>["ciRecovery"][number];
const rowOf = (rows: Row[] | undefined, measure: string): Row | undefined => rows?.find((r) => r.measure === measure);
const rateChange = (row: Row | undefined): number | null =>
  row && row.change !== null && num(row.previous.denominator) > 0 && num(row.current.denominator) > 0 && known(row.previous.value) && known(row.current.value) ? row.change : null;
// The count rows of CI recovery: the two numerators subtract. `change` of such a row compares rates, so 3 of 4 to 5 of 6 gives +2.
const countChange = (row: Row | undefined, previousChains: number | null | undefined): number | null =>
  row && num(previousChains) > 0 && known(row.previous.numerator) && known(row.current.numerator) ? row.current.numerator - row.previous.numerator : null;

function tone(delta: number | null, lowerIsBetter: boolean): boolean | null {
  if (delta === null || delta === 0) return null;
  return lowerIsBetter ? delta < 0 : delta > 0;
}
const countText = (delta: number | null) => deltaText(delta, String);

/* ---------- 2. Quality ---------- */

const QUALITY_OUTCOMES = ["firstPass", "rework", "blocked", "abandoned", "open", "unknown"] as const;
type QualityOutcome = (typeof QUALITY_OUTCOMES)[number];
const OUTCOME_LABEL: Record<QualityOutcome, MessageKey> = {
  firstPass: "stats.eva.outcome.firstPass", rework: "stats.eva.outcome.rework", blocked: "stats.eva.outcome.blocked",
  abandoned: "stats.eva.outcome.abandoned", open: "stats.eva.outcome.open", unknown: "stats.eva.outcome.unknown",
};
const OUTCOME_TONE: Record<QualityOutcome, "success" | "warning" | "danger" | "muted"> = { firstPass: "success", rework: "warning", blocked: "danger", abandoned: "danger", open: "muted", unknown: "muted" };

const RATE_LABEL = {
  firstPass: "stats.eva.quality.firstPass", rework: "stats.eva.quality.rework", blocked: "stats.eva.quality.blocked", abandoned: "stats.eva.quality.abandoned",
} as const satisfies Record<string, MessageKey>;
const QUALITY_RATES = [
  { key: "firstPass", merged: true, lowerIsBetter: false },
  { key: "rework", merged: true, lowerIsBetter: true },
  { key: "blocked", merged: false, lowerIsBetter: true },
  { key: "abandoned", merged: false, lowerIsBetter: true },
] as const;

export type QualityModel = {
  cohort: number; cohortText: string; segments: { key: QualityOutcome; label: string; count: number; tone: "success" | "warning" | "danger" | "muted" }[]; a11y: string; rates: EvaFigure[];
};

// A change in points; less than half a point reads as no change.
const pointsText = (d: number, t: Translate): string | null => deltaText(Math.abs(d) * 100 < 0.5 ? 0 : d, (x) => t("stats.kpi.points", { n: Math.round(x * 100) }));

export function qualityModel(eva: Eva, t: Translate): QualityModel | null {
  const q = eva.quality;
  if (!q) return null;
  const cohort = num(q.cohort);
  const segments = QUALITY_OUTCOMES.map((key) => ({ key, label: t(OUTCOME_LABEL[key]), count: num(q.outcomes[key]), tone: OUTCOME_TONE[key] })).filter((s) => s.count > 0);
  const all = QUALITY_OUTCOMES.map((key) => `${t(OUTCOME_LABEL[key])} ${num(q.outcomes[key])}`).join(", ");
  const rows = eva.change?.quality.rows;
  const rates = QUALITY_RATES.map((r): EvaFigure => {
    const rate = q.rates[r.key];
    const n = num(q.denominators[r.key]);
    const delta = rate === null || rate === undefined || n === 0 ? null : rateChange(rowOf(rows, r.key));
    return {
      key: r.key, label: t(RATE_LABEL[r.key]), value: known(rate) && n > 0 ? percent(rate) : "–",
      denom: t(r.merged ? "stats.eva.quality.ofMerged" : "stats.eva.quality.ofStarted", { count: n }),
      change: delta === null ? null : pointsText(delta, t), good: tone(delta === null || Math.abs(delta) * 100 < 0.5 ? null : delta, r.lowerIsBetter), warn: false,
    };
  });
  return { cohort, cohortText: t("stats.eva.quality.cohort", { count: cohort }), segments, a11y: t("stats.eva.quality.barA11y", { count: cohort, outcomes: all }), rates };
}

/* ---------- 3. Review outcomes ---------- */

export type ReviewCell = { key: string; label: string; count: number; warn: boolean };
type ReviewModel = { reviewer: ReviewCell[]; verifier: ReviewCell[]; missing: number; denom: string };

export function reviewModel(eva: Eva, t: Translate): ReviewModel | null {
  const r = eva.reviews;
  if (!r) return null;
  const cell = (key: string, label: MessageKey, warn = false): ReviewCell => ({ key, label: t(label), count: num(r.byClass[key]), warn: warn && num(r.byClass[key]) > 0 });
  return {
    reviewer: [cell("review-findings", "stats.eva.review.findings", true), cell("review-clean", "stats.eva.review.clean"), cell("review-failed", "stats.eva.review.failed")],
    verifier: [cell("verify-pass", "stats.eva.review.pass"), cell("verify-fail", "stats.eva.review.fail", true), cell("verify-needs-user", "stats.eva.review.needsPerson"), cell("verify-failed", "stats.eva.review.failed")],
    missing: num(r.byClass["report-missing"]),
    denom: t("stats.eva.review.denom", { count: num(r.samples), excluded: num(r.excluded) + num(r.unclassifiable) }),
  };
}

/* ---------- 4. CI recovery ---------- */

type CiModel = { figures: EvaFigure[]; counts: string };

export function ciModel(eva: Eva, t: Translate): CiModel | null {
  const c = eva.ci;
  if (!c) return null;
  const rows = eva.change?.ciRecovery;
  const chains = num(c.chains);
  const merged = num(c.outcomes["subsequent-success"]);
  const unresolved = num(c.outcomes.unresolved);
  const prevChains = rowOf(rows, "chains")?.previous.numerator;
  const dChains = countChange(rowOf(rows, "chains"), prevChains);
  const dMerged = countChange(rowOf(rows, "outcome:subsequent-success"), prevChains);
  const dUnresolved = countChange(rowOf(rows, "outcome:unresolved"), prevChains);
  // The median change needs a time sample on both sides: the denominator of the row is the count of chains with a merge time.
  const med = rowOf(rows, "elapsedMs.median");
  const dTime = med && num(med.previous.denominator) > 0 && num(med.current.denominator) > 0 && med.change !== null ? med.change : null;
  const time = c.elapsedMs;
  const timed = num(time.count) > 0 && known(time.median);
  return {
    figures: [
      { key: "chains", label: t("stats.eva.ci.chains"), value: String(chains), denom: t("stats.eva.ci.onPrs", { count: num(c.affectedPrs) }), change: countText(dChains), good: tone(dChains, true), warn: false },
      { key: "merged", label: t("stats.eva.ci.merged"), value: String(merged), denom: t("stats.eva.ci.of", { count: chains }), change: countText(dMerged), good: tone(dMerged, false), warn: false },
      { key: "unresolved", label: t("stats.eva.ci.unresolved"), value: String(unresolved), denom: t("stats.eva.ci.of", { count: chains }), change: countText(dUnresolved), good: tone(dUnresolved, true), warn: unresolved > 0 },
      {
        key: "time", label: t("stats.eva.ci.time"), value: timed ? minutes(time.median!) : "–",
        denom: timed ? t("stats.eva.ci.timeDenom", { count: num(time.count), p90: known(time.p90) ? minutes(time.p90) : "–" }) : null,
        change: deltaText(dTime, minutes), good: tone(dTime, true), warn: false,
      },
    ],
    counts: [t("stats.eva.ci.repairs", { count: num(c.repairs) }), t("stats.eva.ci.reruns", { count: num(c.events.rerun) }), t("stats.eva.ci.repeated", { count: num(c.repeatedChains) })].join(" · "),
  };
}

/* ---------- 5. Person work ---------- */

export type PersonRow = { key: "cards" | "asks"; label: string; cells: { key: string; label: string; count: number }[] };
type PersonModel = { ratio: EvaFigure; table: PersonRow[]; recovery: EvaFigure[] };

const BUCKETS = [["person", "stats.eva.person.person"], ["automatic", "stats.eva.person.automatic"], ["dismissed", "stats.eva.person.dismissed"], ["open", "stats.eva.person.open"]] as const satisfies readonly (readonly [string, MessageKey])[];

export function personModel(eva: Eva, t: Translate): PersonModel | null {
  const p = eva.person;
  if (!p) return null;
  const req = p.personRequired;
  const per = req.perAdmittedIssue;
  const row = rowOf(eva.change?.intervention, "personRequired");
  const raw = known(per) ? rateChange(row) : null;
  // Less than a hundredth reads as no change.
  const delta = raw !== null && Math.abs(raw) < 0.005 ? 0 : raw;
  const ratio: EvaFigure = {
    key: "ratio", label: t("stats.eva.person.ratio"), value: known(per) ? twoDecimals(per) : "–",
    denom: known(per) ? [t("stats.eva.person.decisions", { count: num(req.count) }), t("stats.eva.person.admitted", { count: num(req.denominator) })].join(" · ") : null,
    change: deltaText(delta, twoDecimals), good: tone(delta, true), warn: false,
  };
  const table: PersonRow[] = [];
  const add = (key: PersonRow["key"], label: MessageKey, b: Record<string, number | null> | undefined) => {
    if (b) table.push({ key, label: t(label), cells: BUCKETS.map(([k, l]) => ({ key: k, label: t(l), count: num(b[k]) })) });
  };
  add("cards", "stats.eva.person.cards", p.decisionCards);
  add("asks", "stats.eva.person.asks", p.permissionAsks);
  return { ratio, table, recovery: recoveryFigures(p.recovery, t) };
}

const plain = (key: string, label: string, value: string, denom: string | null, warn = false): EvaFigure => ({ key, label, value, denom, change: null, good: null, warn });

// The four recovery figures. A sample with no mature outcome, no recovery or no full 24-hour check shows a dash with no
// denominator line (13.5 item 5).
function recoveryFigures(rec: NonNullable<Eva["person"]>["recovery"], t: Translate): EvaFigure[] {
  const recovered = rec.recovered;
  const again = rec.repeatedFailures;
  const recoveredOk = known(recovered.count) && num(recovered.denominator) > 0;
  const againOk = known(again.count) && num(again.denominator) > 0;
  const medianOk = num(rec.durationMs.count) > 0 && known(rec.durationMs.median);
  return [
    plain("failures", t("stats.eva.person.failures"), String(num(rec.failures)), num(rec.immature) > 0 ? t("stats.eva.person.inCheck", { count: num(rec.immature) }) : null),
    plain("recovered", t("stats.eva.person.recovered"), recoveredOk ? String(recovered.count) : "–", recoveredOk ? t("stats.eva.person.withOutcome", { count: num(recovered.denominator) }) : null),
    plain("median", t("stats.eva.person.median"), medianOk ? minutes(rec.durationMs.median!) : "–", null),
    plain("again", t("stats.eva.person.again"), againOk ? String(again.count) : "–", againOk ? t("stats.eva.person.checked", { count: num(again.denominator) }) : null, againOk && num(again.count) > 0),
  ];
}

/* ---------- 6. Failure ranking ---------- */

export const FAILURE_CLASSES = [
  "regression", "rework", "verify-fail", "verify-failed", "review-findings", "review-failed", "report-missing", "human-intervention", "intervention-unknown-actor",
  "unrecovered-failure", "repeated-failure", "unknown-failure-outcome", "stall-delay", "open-decision-wait", "ci-unresolved", "ci-repeated", "ci-rerun",
] as const;
export const FAILURE_TIERS = ["quality", "intervention", "delay"] as const;
const MAX_CLASSES = 5;
const MAX_LINKS = 3;

// The label of a class or tier from the catalog; a name that has no entry shows as it is.
export const classLabel = (name: string, t: Translate): string => ((FAILURE_CLASSES as readonly string[]).includes(name) ? t(`stats.eva.class.${name}` as MessageKey) : name);
export const tierLabel = (name: string, t: Translate): string => ((FAILURE_TIERS as readonly string[]).includes(name) ? t(`stats.eva.tier.${name}` as MessageKey) : name);

export type FailureRow = {
  key: string; label: string; tier: string; affected: number; exposed: number; share: number; rateText: string; recurring: boolean; unknownCause: boolean;
  links: { issue: number; title: string | null }[]; more: number;
};
type FailuresModel = { header: string; rows: FailureRow[] };

export function failuresModel(eva: Eva, t: Translate): FailuresModel | null {
  const f = eva.failures;
  if (!f) return null;
  const rows = f.candidates.slice(0, MAX_CLASSES).map((c): FailureRow => {
    const affected = num(c.affected);
    const exposed = num(c.exposed);
    const links = c.issues.slice(0, MAX_LINKS).map((issue) => ({ issue, title: eva.titles[String(issue)] ?? null }));
    return {
      key: c.class, label: classLabel(c.class, t), tier: tierLabel(c.tier, t), affected, exposed, share: exposed > 0 ? Math.min(1, affected / exposed) : 0,
      rateText: t("stats.eva.failures.of", { n: affected, count: exposed }), recurring: c.recurring, unknownCause: c.cause === "unknown",
      links, more: Math.max(0, affected - links.length),
    };
  });
  return { header: t("stats.eva.failures.header", { n: rows.length, count: f.candidates.length }), rows };
}

/* ---------- Empty ---------- */

export type EvaSection = "quality" | "reviews" | "ci" | "person" | "failures";
// A section is empty when its dataset holds nothing of its subject (13.7): no issue started, no verdict, no CI chain, no decision,
// admitted issue or failure episode, no failure class. A dataset that the read did not send is empty too.
export function emptySections(eva: Eva): Record<EvaSection, boolean> {
  const byClass = eva.reviews ? Object.values(eva.reviews.byClass).reduce<number>((n, v) => n + num(v), 0) : 0;
  const p = eva.person;
  return {
    quality: num(eva.quality?.cohort) === 0,
    reviews: num(eva.reviews?.samples) === 0 && byClass === 0,
    ci: num(eva.ci?.chains) === 0,
    person: !p || (num(p.admittedIssues) === 0 && num(p.decisionCards?.total) === 0 && num(p.permissionAsks?.total) === 0 && num(p.recovery.failures) === 0),
    failures: (eva.failures?.candidates.length ?? 0) === 0,
  };
}
export const allEmpty = (eva: Eva): boolean => Object.values(emptySections(eva)).every(Boolean);

/* ---------- The group ---------- */

// What the group shows. `hidden`: no checkout on this host, or no bounds to ask with. `unavailable`: a host CLI with no `eva` command.
// `partial`: the read stopped at a limit and has no figures. `figures`: a whole read; `error` is a failed read that left earlier figures.
export type EvaView =
  | { kind: "hidden" }
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "failed"; error: string }
  | { kind: "partial"; reason: string; error: string | null }
  | { kind: "figures"; eva: Eva; error: string | null; empty: boolean };

// `data`: the answer of the read. `last`: the last whole figures read for this selection. `error`: the failure of the read (the
// text of an error answer, or of a thrown read). A failed read never takes away earlier figures, and never touches another section
// of the view: the group is the only one that reads this state.
export function evaView(i: { bounds: StatsBounds | undefined; data: EvaResult | undefined; last: Eva | null; error: string | null }): EvaView {
  if (!i.bounds) return { kind: "hidden" };
  const d = i.data;
  if (d?.status === "unavailable") return d.reason === "cli" ? { kind: "unavailable" } : { kind: "hidden" };
  const error = d?.status === "error" ? d.message : i.error;
  const fallback = error ? i.last : null;
  const eva = d?.status === "ok" ? d : fallback;
  if (eva && !eva.complete) return { kind: "partial", reason: eva.reason ?? "limit", error };
  if (eva) return { kind: "figures", eva, error, empty: allEmpty(eva) };
  if (error) return { kind: "failed", error };
  return { kind: "loading" };
}

// Whether the group shows beside a failed stats read: only when the board already has figures (or a partial notice) to show.
export const evaKnownFigures = (view: EvaView): boolean => view.kind === "figures" || view.kind === "partial";

// The error row above the figures. A partial view has its own row with its own Retry (`partialText`), so it gets none here.
export const evaTopError = (view: EvaView): string | null =>
  (view.kind === "failed" || view.kind === "figures") ? view.error : null;

// The row of a read that stopped at its limit. A later failed read puts its error in the same row, so the group has one Retry.
export function partialText(view: Extract<EvaView, { kind: "partial" }>, t: Translate): string {
  const stop = t("stats.eva.partial", { reason: view.reason });
  return view.error ? `${t("stats.eva.failed", { error: view.error })} ${stop}` : stop;
}

// The "Eva · updated 3h ago" of the group heading: from `computedAt`, with the same wording as the view's own age line.
export const evaUpdated = (computedAt: string, t: Translate, now = Date.now()): string =>
  now - Date.parse(computedAt) < 60_000 ? t("stats.eva.updated.now") : t("stats.eva.updated.ago", { age: age(computedAt, now) });

// The coverage line of the group tip (13.8): the records read and cut of the current window.
export function coverageText(eva: Eva | null, t: Translate): string {
  const c = eva?.coverage.current;
  if (!c) return t("stats.eva.coverage.none");
  return t("stats.eva.coverage", { runs: num(c.runs.read), events: num(c.events.read), decisions: num(c.decisions.read), cut: c.recordsCut });
}
