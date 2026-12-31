// The Eva group of the Stats view (client/stats-eva.ts, docs/design.md 13.5 and 13.7): figures, denominators, change rules and states.
import assert from "node:assert/strict";
import { test } from "node:test";
import { t } from "../client/i18n/index.ts";
import { resolveStatsBounds } from "../client/stats-bounds.ts";
import {
  allEmpty, ciModel, classLabel, coverageText, emptySections, evaKeepsFresh, evaKnownFigures, evaSelection, evaTopError, evaView, partialText, failuresModel, FAILURE_CLASSES, FAILURE_TIERS, personModel,
  picksKeptEva, qualityModel, reviewModel, tierLabel, type EvaResult,
} from "../client/stats-eva.ts";
import { evaStatsOk, type EvaStats } from "../shared/stats.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import enCatalog from "../client/i18n/catalogs/en.ts";
import zh from "../client/i18n/zh-CN/stats.ts";

const NOW = Date.parse("2026-12-28T05:00:00Z");
const week = resolveStatsBounds("7d", NOW, "Asia/Singapore");
const other = resolveStatsBounds("7d", NOW + 60_000, "Asia/Singapore");
const nil = null;
const rate0 = { count: nil, denominator: nil, rate: nil };
const stat0 = { count: nil, median: nil, p90: nil };
const part = { read: 10, cut: 0 };
const side = { runs: part, events: part, decisions: part, recordsCut: 0 };
const row = (measure: string, previous: [number | null, number | null, number | null], current: [number | null, number | null, number | null], change: number | null) => ({
  measure, previous: { numerator: previous[0], denominator: previous[1], value: previous[2] }, current: { numerator: current[0], denominator: current[1], value: current[2] }, change,
});

function eva(over: Partial<EvaStats> = {}): EvaStats {
  return evaStatsOk.parse({
    status: "ok", computedAt: "2026-12-28T05:00:00Z", bounds: week, complete: true, coverage: { current: side, previous: side },
    quality: { cohort: 23, outcomes: { firstPass: 7, rework: 2, blocked: 1, abandoned: 0, open: 12, unknown: 1 }, regressions: {}, rates: { firstPass: 7 / 9, rework: 2 / 9, blocked: 1 / 23, abandoned: 0 }, denominators: { firstPass: 9, rework: 9, blocked: 23, abandoned: 23 }, groups: {}, omittedGroups: 0 },
    reviews: { runs: 50, samples: 41, excluded: 2, unclassifiable: 1, noRevision: 0, duplicates: 0, outsideWindow: 0, byClass: { "review-findings": 5, "review-clean": 12, "review-failed": 0, "verify-pass": 14, "verify-fail": 3, "verify-needs-user": 1, "verify-failed": 0, "report-missing": 2 } },
    ci: { affectedIssues: 5, affectedPrs: 5, chains: 6, repairs: 7, repeatedChains: 1, outcomes: { "subsequent-success": 5, unresolved: 1 }, events: { "initial-failure": 6, rerun: 1 }, attempts: {}, elapsedMs: { count: 5, median: 38 * 60_000, p90: 130 * 60_000 }, ambiguous: 0 },
    person: {
      admittedIssues: 23, personRequired: { count: 10, denominator: 23, perAdmittedIssue: 10 / 23, outsideAdmitted: 0 },
      decisionCards: { total: 6, person: 3, automatic: 1, dismissed: 1, open: 1 }, permissionAsks: { total: 4, person: 1, automatic: 2, dismissed: 0, open: 1 },
      recovery: { failures: 9, mature: 8, immature: 1, unknown: 0, closedWithoutRecovery: 0, attempts: rate0, manualAttempts: rate0, recovered: { count: 7, denominator: 8, rate: 0.875 }, unrecovered: rate0, durationMs: { count: 7, median: 12 * 60_000, p90: nil }, repeatedFailures: { count: 1, denominator: 6, rate: 1 / 6, immature: 0 } },
    },
    failures: { affectedIssues: 9, candidates: [{ class: "rework", tier: "quality", cause: "attributed", affected: 7, exposed: 20, rate: { count: 7, denominator: 20, rate: 0.35 }, recurring: true, issues: [1, 2, 3, 4, 5] }, { class: "made-up", tier: "weird", cause: "unknown", affected: 1, exposed: 4, rate: rate0, recurring: false, issues: [9] }] },
    change: {
      quality: { rows: [row("firstPass", [3, 6, 0.5], [7, 9, 7 / 9], 7 / 9 - 0.5), row("blocked", [0, 0, nil], [1, 23, 1 / 23], nil)], groups: {} },
      intervention: [row("personRequired", [6, 20, 0.3], [10, 23, 10 / 23], 10 / 23 - 0.3)],
      ciRecovery: [row("chains", [4, nil, 4], [6, nil, 6], 2), row("outcome:subsequent-success", [3, 4, 0.75], [5, 6, 5 / 6], 0.08), row("outcome:unresolved", [1, 4, 0.25], [1, 6, 1 / 6], -0.08), row("elapsedMs.median", [nil, 3, 3_600_000], [nil, 5, 38 * 60_000], -1_320_000)],
      failures: [],
    },
    titles: { "1": "First issue", "2": "Second issue" },
    ...over,
  });
}

test("quality: cohort, six-outcome bar, four rates with their denominators, and a change in points", () => {
  const m = qualityModel(eva(), t)!;
  assert.equal(m.cohortText, "23 issues started");
  assert.deepEqual(m.segments.map((s) => [s.key, s.count]), [["firstPass", 7], ["rework", 2], ["blocked", 1], ["open", 12], ["unknown", 1]], "an outcome with no count has no segment");
  assert.match(m.a11y, /First pass 7.*Abandoned 0.*Unknown 1/);
  assert.deepEqual(m.rates.map((r) => [r.label, r.value, r.denom]), [["Merged first pass", "78%", "of 9 merged"], ["Rework", "22%", "of 9 merged"], ["Blocked", "4%", "of 23"], ["Abandoned", "0%", "of 23"]]);
  assert.equal(m.rates[0].change, "+28 pts");
  assert.equal(m.rates[0].good, true);
  assert.equal(m.rates[2].change, null, "the previous denominator is 0");
});

test("quality: a rate with no denominator shows a dash", () => {
  const e = eva();
  const q = { ...e.quality!, denominators: { ...e.quality!.denominators, firstPass: 0 }, rates: { ...e.quality!.rates, firstPass: null } };
  const m = qualityModel({ ...e, quality: q }, t)!;
  assert.equal(m.rates[0].value, "–");
  assert.equal(m.rates[0].change, null);
});

test("reviews: reviewer and verifier cells, Report missing above 0, the distinct-outcome denominator and no change figure", () => {
  const m = reviewModel(eva(), t)!;
  assert.deepEqual(m.reviewer.map((c) => [c.label, c.count, c.warn]), [["Findings", 5, true], ["Clean", 12, false], ["Failed", 0, false]]);
  assert.deepEqual(m.verifier.map((c) => [c.label, c.count, c.warn]), [["Pass", 14, false], ["Fail", 3, true], ["Needs a person", 1, false], ["Failed", 0, false]]);
  assert.equal(m.missing, 2);
  assert.equal(m.denom, "41 distinct outcomes · 3 excluded");
  assert.equal("change" in m, false);
});

test("ci: four figures, the counts line, and changes from the difference of numerators", () => {
  const m = ciModel(eva(), t)!;
  assert.deepEqual(m.figures.map((f) => [f.label, f.value, f.denom]), [["Failure chains", "6", "on 5 PRs"], ["Merged after the failure", "5", "of 6"], ["Unresolved", "1", "of 6"], ["Time to merge", "38m", "median of 5 · p90 2h10m"]]);
  assert.equal(m.counts, "7 repairs · 1 rerun · 1 repeated chain");
  assert.equal(m.figures[0].change, "+2");
  assert.equal(m.figures[1].change, "+2", "3 of 4 to 5 of 6 is +2 merges, not the change of the rates");
  assert.equal(m.figures[2].change, "±0");
  assert.equal(m.figures[3].change, "−22m");
  assert.equal(m.figures[2].warn, true);
});

test("ci: no change without chains before, and none for the median when a time sample is empty", () => {
  const e = eva();
  const noPrev = { ...e.change!, ciRecovery: [row("chains", [0, nil, 0], [6, nil, 6], 6), row("outcome:subsequent-success", [0, 0, nil], [5, 6, 5 / 6], nil), row("elapsedMs.median", [nil, 3, 1], [nil, 5, 2], 1)] };
  assert.ok(ciModel({ ...e, change: noPrev }, t)!.figures.slice(0, 3).every((f) => f.change === null));
  const empty = { ...e.change!, ciRecovery: [...e.change!.ciRecovery.slice(0, 3), row("elapsedMs.median", [nil, 0, nil], [nil, 5, 38 * 60_000], nil)] };
  assert.equal(ciModel({ ...e, change: empty }, t)!.figures[3].change, null);
  const noTime = { ...e.ci!, elapsedMs: stat0 };
  const m = ciModel({ ...e, ci: noTime }, t)!;
  assert.deepEqual([m.figures[3].value, m.figures[3].denom], ["–", null]);
});

test("person: ratio with its change, the cards and asks table, and dashes with no denominator line for an empty sample", () => {
  const m = personModel(eva(), t)!;
  assert.equal(m.ratio.value, "0.43");
  assert.equal(m.ratio.denom, "10 decisions · 23 admitted issues");
  assert.equal(m.ratio.change, "+0.13");
  assert.equal(m.ratio.good, false, "more person decisions is worse");
  assert.deepEqual(m.table.map((r) => [r.key, r.cells.map((c) => c.count)]), [["cards", [3, 1, 1, 1]], ["asks", [1, 2, 0, 1]]]);
  assert.deepEqual(m.recovery.map((f) => [f.value, f.denom]), [["9", "1 in the 24-hour check"], ["7", "of 8 with an outcome"], ["12m", null], ["1", "of 6 checked"]]);
  assert.equal(m.recovery[3].warn, true);
  const e = eva();
  const bare = { ...e.person!, decisionCards: undefined, permissionAsks: undefined, recovery: { ...e.person!.recovery, recovered: rate0, durationMs: stat0, repeatedFailures: { ...rate0, immature: 0 }, immature: 0 } };
  const d = personModel({ ...e, person: bare }, t)!;
  assert.equal(d.table.length, 0, "no buckets from an older CLI: no table");
  assert.deepEqual(d.recovery.slice(1).map((f) => [f.value, f.denom]), [["–", null], ["–", null], ["–", null]]);
  assert.equal(d.recovery[0].denom, null);
});

test("person: a ratio with no admitted issue is a dash", () => {
  const e = eva();
  const m = personModel({ ...e, person: { ...e.person!, personRequired: { count: 0, denominator: 0, perAdmittedIssue: null, outsideAdmitted: 0 } } }, t)!;
  assert.deepEqual([m.ratio.value, m.ratio.denom, m.ratio.change], ["–", null, null]);
});

test("failures: classes with tier, rate, Recurring, up to 3 links with titles, +N more, and unknown names shown as they are", () => {
  const m = failuresModel(eva(), t)!;
  assert.equal(m.header, "2 of 2 classes");
  const [a, b] = m.rows;
  assert.deepEqual([a.label, a.tier, a.rateText, a.recurring, a.unknownCause], ["Rework", "quality", "7 of 20 issues", true, false]);
  assert.deepEqual(a.links, [{ issue: 1, title: "First issue" }, { issue: 2, title: "Second issue" }, { issue: 3, title: null }], "a missing title is null: the link shows Title not loaded");
  assert.equal(a.more, 4);
  assert.equal(a.share, 0.35);
  assert.deepEqual([b.label, b.tier, b.unknownCause, b.more], ["made-up", "weird", true, 0]);
});

test("failures: at most five classes", () => {
  const e = eva();
  const c = e.failures!.candidates[0];
  const many = { ...e.failures!, candidates: Array.from({ length: 7 }, () => c) };
  const m = failuresModel({ ...e, failures: many }, t)!;
  assert.equal(m.rows.length, 5);
  assert.equal(m.header, "5 of 7 classes");
});

test("catalogs: every failure class and tier has an English and a zh-CN label, and the list matches the collector's", () => {
  // The classes the CLI can print: the list of the public report (workflow/lib/eva-public.mjs), read as text so the test needs no typed import.
  const source = readFileSync(join(import.meta.dirname, "..", "workflow", "lib", "eva-public.mjs"), "utf8");
  const list = /FAILURE_CLASSES = \[([^\]]*)\]/.exec(source)?.[1] ?? "";
  const server = [...list.matchAll(/"([a-z-]+)"/g)].map((m) => m[1]);
  assert.ok(server.length > 10);
  assert.deepEqual([...FAILURE_CLASSES].sort(), server.sort());
  assert.deepEqual([...FAILURE_TIERS].sort(), ["delay", "intervention", "quality"]);
  const zhMessages = zh as Record<string, unknown>;
  for (const c of FAILURE_CLASSES) {
    assert.ok((enCatalog.messages as Record<string, unknown>)[`stats.eva.class.${c}`], `en ${c}`);
    assert.ok(zhMessages[`stats.eva.class.${c}`], `zh-CN ${c}`);
    assert.notEqual(classLabel(c, t), c);
  }
  for (const k of FAILURE_TIERS) {
    assert.ok((enCatalog.messages as Record<string, unknown>)[`stats.eva.tier.${k}`] && zhMessages[`stats.eva.tier.${k}`], k);
  }
  assert.equal(tierLabel("intervention", t), "person");
  assert.equal(tierLabel("odd", t), "odd");
  assert.equal(classLabel("made-up", t), "made-up");
});

test("empty: each section decides on its own, and one failure episode keeps Person work visible", () => {
  const e = eva();
  assert.equal(allEmpty(e), false);
  const bare = eva({
    quality: { ...e.quality!, cohort: 0 }, reviews: { ...e.reviews!, samples: 0, byClass: {} }, ci: { ...e.ci!, chains: 0 }, failures: { affectedIssues: 0, candidates: [] },
    person: { ...e.person!, admittedIssues: 0, decisionCards: undefined, permissionAsks: undefined, recovery: { ...e.person!.recovery, failures: 0 } },
  });
  assert.equal(allEmpty(bare), true);
  const one = eva({ ...bare, person: { ...bare.person!, recovery: { ...bare.person!.recovery, failures: 1 } } });
  assert.deepEqual(emptySections(one), { quality: true, reviews: true, ci: true, person: false, failures: true });
  assert.equal(allEmpty(one), false);
});

test("state: failure isolation, kept figures under a failed read, partial, unavailable and hidden", () => {
  const ok = eva();
  assert.equal(evaView({ bounds: undefined, data: ok, last: null, error: null }).kind, "hidden", "no bounds, no read");
  assert.equal(evaView({ bounds: week, data: undefined, last: null, error: null }).kind, "loading");
  assert.equal(evaView({ bounds: week, data: { status: "unavailable", reason: "cli" }, last: null, error: null }).kind, "unavailable");
  assert.equal(evaView({ bounds: week, data: { status: "unavailable", reason: "checkout" }, last: null, error: null }).kind, "hidden");
  const failed = evaView({ bounds: week, data: { status: "error", message: "The Eva read failed." }, last: null, error: null });
  assert.deepEqual(failed, { kind: "failed", error: "The Eva read failed." });
  const kept = evaView({ bounds: week, data: undefined, last: ok, error: "boom" });
  assert.equal(kept.kind, "figures");
  assert.equal(kept.kind === "figures" ? kept.error : "", "boom", "the earlier figures stay under the error");
  assert.deepEqual(evaView({ bounds: week, data: undefined, last: null, error: "boom" }), { kind: "failed", error: "boom" });
  const partial = evaView({ bounds: week, data: { ...ok, complete: false, reason: "maxRecords", quality: null, reviews: null, ci: null, person: null, failures: null, change: null }, last: null, error: null });
  assert.deepEqual(partial, { kind: "partial", reason: "maxRecords", error: null });
  assert.equal(evaView({ bounds: week, data: ok, last: null, error: null }).kind, "figures");
});

test("a partial read that a later read failed shows one row with one Retry: the top error row is left out and the partial row holds the error", () => {
  const ok = eva();
  const stopped = { ...ok, complete: false, reason: "maxRecords", quality: null, reviews: null, ci: null, person: null, failures: null, change: null };
  const both = evaView({ bounds: week, data: undefined, last: stopped, error: "boom" });
  assert.equal(both.kind, "partial");
  assert.equal(evaTopError(both), null, "no second error row, so no second Retry");
  if (both.kind !== "partial") return;
  const text = partialText(both, t);
  assert.match(text, /boom/, "the partial row names the failed read");
  assert.match(text, /maxRecords/, "and the limit");
  const clean = evaView({ bounds: week, data: stopped, last: null, error: null });
  assert.equal(clean.kind === "partial" ? partialText(clean, t) : "", t("stats.eva.partial", { reason: "maxRecords" }), "no error, only the limit notice");
  assert.equal(evaTopError(evaView({ bounds: week, data: undefined, last: ok, error: "boom" })), "boom", "a whole read keeps its error row");
  assert.equal(evaTopError(evaView({ bounds: week, data: undefined, last: null, error: "boom" })), "boom");
});

test("isolation:a failed stats read keeps the Eva figures the board has, and a failed Eva read leaves the state of the stats alone", () => {
  const ok = eva();
  // The stats read failed: the view asks only evaView, which never reads the stats state.
  assert.equal(evaKnownFigures(evaView({ bounds: week, data: ok, last: null, error: null })), true, "figures show beside a failed stats read");
  assert.equal(evaKnownFigures(evaView({ bounds: week, data: undefined, last: ok, error: "boom" })), true, "kept figures show too");
  assert.equal(evaKnownFigures(evaView({ bounds: week, data: { ...ok, complete: false, reason: "maxRecords", quality: null, reviews: null, ci: null, person: null, failures: null, change: null }, last: null, error: null })), true);
  assert.equal(evaKnownFigures(evaView({ bounds: week, data: undefined, last: null, error: null })), false, "nothing known: no group beside the Banner");
  assert.equal(evaKnownFigures(evaView({ bounds: week, data: undefined, last: null, error: "boom" })), false);
  assert.equal(evaKnownFigures(evaView({ bounds: week, data: { status: "unavailable", reason: "cli" }, last: null, error: null })), false);
});

test("freshness: a reply that echoes other bounds is not kept, a saved read is not kept, and a kept entry needs the same window and zone", () => {
  const ok = eva();
  assert.equal(evaKeepsFresh(ok, week), true);
  assert.equal(evaKeepsFresh({ ...ok, bounds: other }, week), false, "other bounds");
  assert.equal(evaKeepsFresh({ ...ok, stale: true }, week), false);
  assert.equal(evaKeepsFresh({ ...ok, complete: false }, week), false, "a partial read has no figures to keep");
  assert.equal(evaKeepsFresh({ status: "error", message: "x" } as EvaResult, week), false);
  const entry = { window: "7d" as const, data: ok };
  assert.equal(picksKeptEva(entry, "7d", other), ok, "a rolling window never meets its own bounds: the same zone stands in");
  assert.equal(picksKeptEva(entry, "30d", other), null);
  assert.equal(picksKeptEva(entry, "7d", { ...other, timeZone: "Europe/Berlin" }), null);
  assert.equal(picksKeptEva(entry, "7d", undefined), null);
  const day = resolveStatsBounds("yesterday", NOW, "Asia/Singapore");
  const dayLater = resolveStatsBounds("yesterday", NOW + 864e5, "Asia/Singapore");
  const dayEntry = { window: "yesterday" as const, data: { ...ok, bounds: day } };
  assert.equal(picksKeptEva(dayEntry, "yesterday", day), dayEntry.data);
  assert.equal(picksKeptEva(dayEntry, "yesterday", dayLater), null, "an earlier day");
});

test("selection: the last figures stay only for the same repository, window, zone and, for Last day, day", () => {
  assert.equal(evaSelection("a/b", "7d", week), evaSelection("a/b", "7d", other));
  assert.notEqual(evaSelection("a/b", "7d", week), evaSelection("c/d", "7d", week));
  assert.notEqual(evaSelection("a/b", "7d", week), evaSelection("a/b", "30d", week));
  assert.notEqual(evaSelection("a/b", "7d", week), evaSelection("a/b", "7d", { ...week, timeZone: "Europe/Berlin" }));
  const d1 = resolveStatsBounds("yesterday", NOW, "Asia/Singapore");
  const d2 = resolveStatsBounds("yesterday", NOW + 864e5, "Asia/Singapore");
  assert.notEqual(evaSelection("a/b", "yesterday", d1), evaSelection("a/b", "yesterday", d2));
});

test("coverage: the group tip names the records read and cut", () => {
  assert.equal(coverageText(eva(), t), "10 runs, 10 events, 10 decisions. 0 truncated.");
  assert.equal(coverageText(null, t), "No coverage figures.");
});
