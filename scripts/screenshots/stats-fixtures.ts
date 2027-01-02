// The Stats view's fixture data: a week of runs and the manual permission review figures, and the answer to one `apm.stats` request
// (docs/design.md 13.7: loading, empty, error and stale reach the Stats view as well as the board).
const TOKENS = { input: 4_000_000, output: 900_000, cacheRead: 90_000_000, cacheWrite: 3_000_000, cacheWrite1h: 0 };
const row = (key: string, runs: number, costUsd: number) => ({ key, runs, activeMs: runs * 1_500_000, messages: runs * 40, tokens: TOKENS, costUsd, unpriced: false });
const rate = (requests: number, manual: number, runs: number, manualRuns: number) => ({
  requests, rule: requests - manual - 1, denied: 1, pending: manual - 1, unattended: 1, manual,
  manualRate: requests ? manual / requests : null, runs, manualRuns, runRate: runs ? manualRuns / runs : null,
});
const gap = { merged: 0, cycleMedianMs: null, firstPassRate: null, findingsPerPr: null };

export function statsFixture(scenario: string) {
  const stale = scenario === "pr-agents-stale";
  const roles = [row("supervisor", 6, 20), row("implementer", 14, 89.9), row("verifier", 9, 31.5)];
  return {
    status: "ok", checkout: "/work/widgets", computedAt: new Date(Date.now() - (stale ? 3 * 60_000 : 0)).toISOString(), since: "2026-12-04T00:00:00Z",
    ...(stale ? { stale: true } : {}),
    totals: row("total", 29, 141.4), byRole: roles,
    byIssue: {
      rows: [
        { ...row("#203", 5, 27.1), issue: 203, title: "Board: show merge queue rows" },
        { ...row("#214", 4, 22.4), issue: 214, title: "Board: notifications page with history" },
        { ...row("#198", 3, 18.9), issue: 198, title: "Which provider should take the retry?" },
        { ...row("#207", 2, 12.6), issue: 207, title: "Settings: one place for the Live updates flow" },
        { ...row("#225", 1, 6.2), issue: 225, title: null },
        { ...row("-", 3, 9.4), issue: null, title: null },
      ],
      total: 23,
    },
    unpriced: false,
    delivery: (() => {
      const win = { since: "2026-12-04T00:00:00.000Z", until: "2026-12-11T00:00:00.000Z" };
      const prev = { since: "2026-11-27T00:00:00.000Z", until: "2026-12-04T00:00:00.000Z" };
      return {
        window: win, previous: { ...prev, merged: 6, cycleMedianMs: 5_400_000, cycleN: 6, firstPassRate: 0.5, findingsPerPr: 2 },
        merged: 9, cycleMedianMs: 3_600_000, cycleN: 9, firstPassRate: 0.667, findingsPerPr: 1.1,
        change: { merged: 3, cycleMedianMs: -1_800_000, firstPassRate: 0.167, findingsPerPr: -0.9 },
        series: [
          { day: "2026-12-04", merged: 2, cycleMedianMs: 4_200_000, firstPassRate: 0.5, findingsPerPr: 1.5 },
          { day: "2026-12-05", ...gap },
          { day: "2026-12-06", merged: 3, cycleMedianMs: 3_000_000, firstPassRate: 1, findingsPerPr: 1 },
          { day: "2026-12-07", merged: 1, cycleMedianMs: 5_100_000, firstPassRate: 1, findingsPerPr: 0 },
          { day: "2026-12-08", merged: 2, cycleMedianMs: 2_400_000, firstPassRate: 0.5, findingsPerPr: 2 },
          { day: "2026-12-09", ...gap },
          { day: "2026-12-10", merged: 1, cycleMedianMs: 2_700_000, firstPassRate: 1, findingsPerPr: 0.5 },
        ],
        // The zone days of the window: the first and the last day are partial, so a week has 8 rows.
        days: {
          timeZone: "Asia/Tokyo",
          rows: [
            { day: "2026-12-04", merged: 1, cycleMedianMs: 4_800_000, firstPassRate: 0, findingsPerPr: 2 },
            { day: "2026-12-05", merged: 1, cycleMedianMs: 3_600_000, firstPassRate: 1, findingsPerPr: 1 },
            { day: "2026-12-06", ...gap },
            { day: "2026-12-07", merged: 3, cycleMedianMs: 3_000_000, firstPassRate: 1, findingsPerPr: 1 },
            { day: "2026-12-08", merged: 1, cycleMedianMs: 5_100_000, firstPassRate: 1, findingsPerPr: 0 },
            { day: "2026-12-09", merged: 2, cycleMedianMs: 2_400_000, firstPassRate: 0.5, findingsPerPr: 2 },
            { day: "2026-12-10", ...gap },
            { day: "2026-12-11", merged: 1, cycleMedianMs: 2_700_000, firstPassRate: 1, findingsPerPr: 0.5 },
          ],
        },
        byAgent: [
          { agent: "claude-only", prs: 7, merged: 7, reviseRounds: 2, medianMs: 3_600_000, costUsd: 98.4, tokens: 612_000_000, unpriced: false },
          { agent: "codex", prs: 2, merged: 2, reviseRounds: 0, medianMs: 2_700_000, costUsd: 31.2, tokens: 188_000_000, unpriced: true },
          { agent: "agy", prs: 1, merged: 0, reviseRounds: 1, medianMs: null, costUsd: null, tokens: null, unpriced: null },
        ],
        // Every role; a shared PR (codex), a small sample (claude planner rework 2/3), a null cost (agy) and an unpriced cost (codex).
        byRoleModel: [
          { role: "planner", provider: "claude", model: "opus", runs: 10, costUsd: 14.2, unpriced: false, plans: 10, costPerPlan: 1.42, firstPass: { rate: 0.8, n: 10 }, rework: { rate: 2 / 3, n: 3 } },
          { role: "implementer", provider: "claude", model: "sonnet", runs: 14, costUsd: 98.4, unpriced: false, prs: 7, merged: 7, sharedPrs: 0, reviseRounds: 2, costPerMerged: 14.06, firstPass: { rate: 0.71, n: 7 }, rework: { rate: 0.29, n: 7 } },
          { role: "implementer", provider: "codex", model: "gpt-5", runs: 4, costUsd: 31.2, unpriced: true, prs: 2, merged: 2, sharedPrs: 2, reviseRounds: 0, costPerMerged: 15.6, firstPass: { rate: 1, n: 2 }, rework: { rate: 0, n: 2 } },
          { role: "implementer", provider: "agy", model: "gemini", runs: 1, costUsd: null, unpriced: false, prs: 1, merged: 0, sharedPrs: 0, reviseRounds: 1, costPerMerged: null, firstPass: { rate: null, n: 0 }, rework: { rate: null, n: 0 } },
          { role: "reviewer", provider: "claude", model: "opus", runs: 9, costUsd: 21.5, unpriced: false, reviews: 9, findings: 14, findingsPerReview: { rate: 14 / 9, n: 9 }, costPerFinding: 1.54 },
          { role: "verifier", provider: "claude", model: "sonnet", runs: 8, costUsd: 9.6, unpriced: false, verifications: 8, blocking: 3, blockingN: 2, firstVerdictFail: { rate: 0.25, n: 8 }, costPerBlocking: 3.2 },
          { role: "unknown", provider: "codex", model: "gpt-5", runs: 2, costUsd: 1.1, unpriced: false },
        ],
      };
    })(),
    permissions: {
      from: "2026-12-04T00:00:00Z", total: rate(120, 18, 29, 9),
      // 101 whitelist + 1 blacklist + 18 escalated; every end node of the chart has requests.
      flow: {
        requests: 120, whitelist: 101, blacklist: 1, escalated: 18, autopilot: 4,
        human: { once: 5, always: 2, denied: 1, answered: 1, advance: 1 }, later: { allowed: 1, denied: 0 }, unrecorded: { closed: 2, open: 1 },
      },
      byDay: [{ day: "2026-12-10", ...rate(70, 8, 15, 4) }, { day: "2026-12-11", ...rate(50, 10, 14, 5) }],
      byRole: [{ role: "implementer", ...rate(80, 12, 14, 6) }, { role: "verifier", ...rate(40, 6, 9, 3) }],
      top: [{ command: "git push", count: 6, example: "git push origin agent/issue-203" }, { command: "gh api", count: 4, example: "gh api repos/acme/widgets/pulls" }],
    },
  };
}

type StatsInput = { bounds?: unknown; issues?: { offset: number; limit: number } } | undefined;

// The Stats read follows the request: it echoes the bounds and answers the page of By issue that was asked for. The scenarios
// loading (never answers), empty (no runs, no merges), error (the CLI fails) and stale (a saved read while a fresh one is read)
// reach the Stats view as well as the board.
export function statsAnswer(scenario: string, base: ReturnType<typeof statsFixture>, input: StatsInput): unknown {
  if (scenario === "loading") return new Promise(() => {});
  if (scenario === "error") throw new Error("apm-flow stats exited 1");
  const bounds = input?.bounds ? { bounds: input.bounds } : null;
  if (scenario === "empty") {
    const totals = { ...base.totals, runs: 0, activeMs: 0, messages: 0, costUsd: 0 };
    const delivery = {
      ...base.delivery, merged: 0, cycleMedianMs: null, cycleN: 0, firstPassRate: null, findingsPerPr: null, byAgent: [], byRoleModel: [],
      previous: { ...base.delivery.previous, merged: 0 }, change: { ...gap }, days: { timeZone: "Asia/Tokyo", rows: [] },
    };
    return { ...base, ...bounds, totals, byRole: [], byIssue: { rows: [], total: 0 }, permissions: null, delivery };
  }
  // Show more asks for the page after the first five: two more issues, and the "No issue" row again.
  const next = [{ ...base.byRole[1], key: "#190", issue: 190, title: "Stats: keep the kept read when the window changes" }, { ...base.byRole[2], key: "#188", issue: 188, title: "Verifier: pass a PR with no checks" }];
  const byIssue = input?.issues && input.issues.offset > 0 ? { rows: [...next, base.byIssue.rows.at(-1)!], total: base.byIssue.total } : base.byIssue;
  const saved = scenario === "stale" ? { stale: true, computedAt: new Date(Date.now() - 3 * 60_000).toISOString() } : null;
  return { ...base, ...bounds, byIssue, ...saved };
}

/* ---------- The Eva group (docs/design.md 13.5, 13.7) ---------- */

const nil = null;
const rate0 = { count: nil, denominator: nil, rate: nil };
const side = { runs: { read: 1204, cut: 0 }, events: { read: 311, cut: 0 }, decisions: { read: 88, cut: 0 }, recordsCut: 0 };
type Trio = [number | null, number | null, number | null];
const pair = (measure: string, previous: Trio, current: Trio, change: number | null) => ({
  measure, previous: { numerator: previous[0], denominator: previous[1], value: previous[2] }, current: { numerator: current[0], denominator: current[1], value: current[2] }, change,
});
const candidate = (cls: string, tier: string, n: { affected: number; exposed: number; recurring?: boolean; issues: number[]; cause?: string }) =>
  ({ class: cls, tier, cause: n.cause ?? "attributed", affected: n.affected, exposed: n.exposed, rate: { count: n.affected, denominator: n.exposed, rate: n.affected / n.exposed }, recurring: n.recurring ?? false, issues: n.issues });

// The Eva read for the bounds of the request: the five datasets with their change rows and the titles of the ranked issues.
function evaFigures(bounds: unknown, computedAt: string) {
  return {
    status: "ok", computedAt, bounds, complete: true, coverage: { current: side, previous: side },
    quality: { cohort: 23, outcomes: { firstPass: 7, rework: 2, blocked: 1, abandoned: 0, open: 12, unknown: 1 }, regressions: {}, rates: { firstPass: 7 / 9, rework: 2 / 9, blocked: 1 / 23, abandoned: 0 }, denominators: { firstPass: 9, rework: 9, blocked: 23, abandoned: 23 }, groups: {}, omittedGroups: 0 },
    reviews: { runs: 52, samples: 41, excluded: 2, unclassifiable: 1, noRevision: 0, duplicates: 0, outsideWindow: 0, byClass: { "review-findings": 9, "review-clean": 12, "review-failed": 0, "verify-pass": 14, "verify-fail": 3, "verify-needs-user": 1, "verify-failed": 0, "report-missing": 2 } },
    ci: { affectedIssues: 5, affectedPrs: 5, chains: 6, repairs: 7, repeatedChains: 1, outcomes: { "subsequent-success": 5, unresolved: 1 }, events: { "initial-failure": 6, rerun: 1 }, attempts: {}, elapsedMs: { count: 5, median: 38 * 60_000, p90: 130 * 60_000 }, ambiguous: 0 },
    person: {
      admittedIssues: 23, personRequired: { count: 10, denominator: 23, perAdmittedIssue: 10 / 23, outsideAdmitted: 0 },
      decisionCards: { total: 6, person: 3, automatic: 1, dismissed: 1, open: 1 }, permissionAsks: { total: 18, person: 4, automatic: 12, dismissed: 1, open: 1 },
      recovery: {
        failures: 9, mature: 8, immature: 1, unknown: 0, closedWithoutRecovery: 0, attempts: rate0, manualAttempts: rate0, recovered: { count: 7, denominator: 8, rate: 0.875 }, unrecovered: rate0,
        durationMs: { count: 7, median: 12 * 60_000, p90: nil }, repeatedFailures: { count: 1, denominator: 6, rate: 1 / 6, immature: 0 },
      },
    },
    failures: {
      affectedIssues: 9,
      candidates: [
        candidate("rework", "quality", { affected: 7, exposed: 20, recurring: true, issues: [203, 214, 198, 207, 225] }), candidate("verify-fail", "quality", { affected: 3, exposed: 20, recurring: true, issues: [190, 188, 203] }),
        candidate("ci-unresolved", "delay", { affected: 1, exposed: 6, issues: [225] }), candidate("stall-delay", "delay", { affected: 2, exposed: 23, issues: [214, 207], cause: "unknown" }),
        candidate("human-intervention", "intervention", { affected: 2, exposed: 23, issues: [198, 190] }),
      ],
    },
    change: {
      quality: { rows: [pair("firstPass", [3, 6, 0.5], [7, 9, 7 / 9], 7 / 9 - 0.5), pair("rework", [3, 6, 0.5], [2, 9, 2 / 9], 2 / 9 - 0.5), pair("blocked", [2, 20, 0.1], [1, 23, 1 / 23], 1 / 23 - 0.1), pair("abandoned", [0, 20, 0], [0, 23, 0], 0)], groups: {} },
      intervention: [pair("personRequired", [6, 20, 0.3], [10, 23, 10 / 23], 10 / 23 - 0.3)],
      ciRecovery: [pair("chains", [4, nil, 4], [6, nil, 6], 2), pair("outcome:subsequent-success", [3, 4, 0.75], [5, 6, 5 / 6], 0.08), pair("outcome:unresolved", [1, 4, 0.25], [1, 6, 1 / 6], -0.08), pair("elapsedMs.median", [nil, 3, 3_600_000], [nil, 5, 38 * 60_000], -1_320_000)],
      failures: [],
    },
    titles: { 203: "Board: show merge queue rows", 214: "Board: notifications page with history", 198: "Which provider should take the retry?", 207: "Settings: one place for the Live updates flow", 190: "Stats: keep the kept read when the window changes" },
  };
}

// A read with no records. `recovery`: one failure episode, so Person work stays visible.
function evaEmpty(bounds: unknown, computedAt: string, recovery: boolean) {
  const b = evaFigures(bounds, computedAt);
  return {
    ...b,
    quality: { ...b.quality, cohort: 0, outcomes: {}, rates: {}, denominators: {} }, reviews: { ...b.reviews, samples: 0, byClass: {} },
    ci: { ...b.ci, chains: 0, repairs: 0, repeatedChains: 0, outcomes: {}, events: {}, elapsedMs: { count: 0, median: nil, p90: nil } },
    person: {
      ...b.person, admittedIssues: 0, personRequired: { count: 0, denominator: 0, perAdmittedIssue: nil, outsideAdmitted: 0 }, decisionCards: undefined, permissionAsks: undefined,
      recovery: { ...b.person.recovery, failures: recovery ? 1 : 0, mature: 0, immature: recovery ? 1 : 0, recovered: rate0, durationMs: { count: 0, median: nil, p90: nil }, repeatedFailures: { ...rate0, immature: 0 } },
    },
    failures: { affectedIssues: 0, candidates: [] }, change: nil, titles: {},
  };
}

// The Eva read follows the request and echoes its bounds. The scenarios of the stats read reach the group too: loading never answers,
// error fails, empty has no records, stale is a saved read. The others give an Eva state while the stats read answers as usual:
// eva-error (only Eva fails), eva-partial (stopped at its limit), eva-sections (only Quality has records), eva-recovery (one failure
// episode and nothing else), eva-cli (an older apm-flow) and eva-checkout (no checkout).
export function evaAnswer(scenario: string, input: { bounds?: unknown } | undefined): unknown {
  const bounds = input?.bounds;
  if (!bounds || scenario === "eva-cli") return { status: "unavailable", reason: "cli" };
  const now = new Date().toISOString();
  if (scenario === "loading") return new Promise(() => {});
  if (scenario === "eva-error" || scenario === "error") throw new Error("The Eva read failed.");
  if (scenario === "eva-checkout") return { status: "unavailable", reason: "checkout" };
  if (scenario === "eva-partial") return { status: "ok", computedAt: now, bounds, complete: false, reason: "maxRecords", coverage: { current: side, previous: side }, quality: nil, reviews: nil, ci: nil, person: nil, failures: nil, change: nil, titles: {} };
  if (scenario === "empty") return evaEmpty(bounds, now, false);
  if (scenario === "eva-recovery") return evaEmpty(bounds, now, true);
  if (scenario === "eva-sections") return { ...evaEmpty(bounds, now, false), quality: evaFigures(bounds, now).quality };
  if (scenario === "stale") return { ...evaFigures(bounds, new Date(Date.now() - 3 * 3_600_000).toISOString()), stale: true };
  return evaFigures(bounds, now);
}
